// livekit_meeting Phase 0 - Token Service
// 作用：
//   1) 为前端签发 LiveKit Access Token（用户名 + room）。
//   2) /api/qa —— 会议纪要问答/总结：把前端传来的转写记录 + 问题发给 LLM
//      （复用 jitsi/silan-asr-service 的 SiLAN 网关 OpenAI 兼容 chat/completions 与提示词）。
// SSO/OIDC 后置到 Phase 5-B，本服务做最小签发 + join token 验签鉴权。
//
// 鉴权模型（LiveKit 权限化第一步）:
//   - /api/token 签发时决定 roomAdmin(乐观授予, 见 issueTokenFor 注释);
//   - 特权接口(moderate / recording 启停 / room-state 的 claimHost)一律验签
//     Authorization: Bearer <join token> 取 identity —— 请求体里的 caller 不再可信;
//   - 主持人操作需双条件: token 带 roomAdmin(签发时授予) 且 identity === meta.host
//     (第一轮 claimHost 成功者)。签发竞态下即便多人拿到 admin, 能实际操作的仍只有
//     一人, 无需 LiveKit 不支持的 metadata CAS。
import { AccessToken, RoomServiceClient, DataPacket_Kind, TokenVerifier } from "livekit-server-sdk";
import { ProxyAgent } from "undici";
import { createServer } from "node:http";
import { randomUUID, randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { installShutdown, runSteps } from "../../../shared/shutdown.mjs";
import {
  buildChunks,
  pickChunks,
  coverageGaps,
  compileCapByBudget,
  nextCompileEta,
  buildExtractUserPrompt,
  buildCompileUserPrompt,
  parseExtraction,
  planQaBudget,
  buildQaUserPrompt,
  formatLine,
  hhmmss,
  msOf,
  endMsOf,
  EXTRACT_SYSTEM_PROMPT,
  COMPILE_SYSTEM_PROMPT,
} from "./aiExtract.js";
// 会议室三页直连门户库: 数据访问层与取数后处理(判据的源头见各自文件头)
import {
  RoomBookingStore,
  RoomLedgerParamError,
  portalDbConfig,
  missingPortalDbKeys,
  normalizeRoomLocal,
} from "./roomBookingStore.js";
import {
  RoomBookingParamError,
  normalizeRange,
  parsePersonId,
  buildOccurrences,
  normalizeBookingForm,
  bookingRowForExpansion,
  planFreeDays,
  minutesToClock,
  QUERY_ROW_LIMIT,
  SCENE_CALENDAR,
  SCENE_MINE,
} from "./roomBookingLogic.js";

// 加载 .env（LLM_API_KEY 等，密钥复用 jitsi/silan-asr-service）
// 先读本服务目录, 再读仓库根: 根 .env 放跨服务共享配置(INTERNAL_TOKEN), 避免三处重复。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
(function loadDotenv() {
  for (const f of [
    path.join(__dirname, "..", ".env"),
    path.join(__dirname, "..", "..", "..", ".env"),
  ]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  }
})();

// ---- LLM 配置（与 jitsi/silan-asr-service/app/llm_service 保持一致） ----
const LLM_API_KEY = process.env.LLM_API_KEY ?? "";
const LLM_BASE_URL = process.env.LLM_BASE_URL ?? "https://slapi.silan.com.cn/v1";
const LLM_MODEL = process.env.LLM_MODEL ?? "deepseek-v4-flash";
const LLM_TEMPERATURE = Number(process.env.LLM_TEMPERATURE ?? 0.3);
const LLM_MAX_TOKENS = Number(process.env.LLM_MAX_TOKENS ?? 4096);
// 单次请求超时(毫秒); 旧名 LLM_TIMEOUT(单位秒)不再支持, 误配会静默偏离三个数量级
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 60000);
// 输入文本最大字符数（约 2 万汉字，留足输出空间）
const LLM_MAX_INPUT_CHARS = Number(process.env.LLM_MAX_INPUT_CHARS ?? 60000);
// 转写条数低于此值(个位数)时, 服务端直接返回"内容较少"兜底, 不调 LLM
const QA_MIN_SEGMENTS = Number(process.env.QA_MIN_SEGMENTS ?? 10);
// LLM 网关偶发 5xx/网络抖动, 失败后重试次数(含首次)与退避
const LLM_RETRIES = Number(process.env.LLM_RETRIES ?? 2);
const LLM_RETRY_DELAY_MS = Number(process.env.LLM_RETRY_DELAY_MS ?? 800);
// ---- 深度思考(reasoning)开关: 默认关闭 ----
// 这个网关上的模型默认会"先思考再作答", 而思考 token 与正文**共用** max_tokens 预算。
// 实测(一场 115 段、prompt 仅 6185 字的会议总结): 思考模式吐了 5408 字 reasoning 后
// 预算就被吃光 —— finish_reason=length、completion_tokens=4096 全是 reasoning_tokens、
// 正文一个字都没有。对用户表现为"思考中…"转到天荒地老也不出字, 且完全没有重试机会。
// 关掉后同一请求 646ms 出首字、3s 收尾。
// 另外思考内容走的是非标准字段 delta.reasoning, 而 consumeLlmSse 只认 delta.content,
// 所以那段"思考"既不能展示给用户、也不能提前结束等待 —— 只能从源头关掉。
// 需要恢复思考时设 LLM_ENABLE_THINKING=1(届时应同时调大 LLM_MAX_TOKENS)。
const LLM_ENABLE_THINKING = /^(1|true|yes|on)$/i.test((process.env.LLM_ENABLE_THINKING ?? "").trim());
/** 思考开关的请求体片段: 关闭时经 vLLM 的 chat_template_kwargs 在模板层不生成思考段 */
const LLM_THINKING_BODY = LLM_ENABLE_THINKING ? {} : { chat_template_kwargs: { enable_thinking: false } };

// ---- LLM 出网代理(可选) ----
// 背景: 某些内网 LLM 网关对"非宿主机来源"的 TLS 连接做 SNI 级重置 —— 本机实测容器到
// slapi.silan.com.cn 的 TCP 能建立、TLS 握手被断, 而宿主机直连正常。配 LLM_PROXY_URL
// (如 http://host.docker.internal:18899, 宿主机上跑一个 CONNECT 代理)后, 所有 LLM 出站
// 改经该代理由宿主机代为拨号, 握手即为宿主机路径。生产能直连时**不配**, 零影响。
const LLM_PROXY_URL = (process.env.LLM_PROXY_URL ?? "").trim();
const llmDispatcher = LLM_PROXY_URL ? new ProxyAgent(LLM_PROXY_URL) : undefined;
/** LLM 出站统一入口: 配了代理走代理, 否则直连 */
const llmFetch = (url, init) =>
  llmDispatcher ? fetch(url, { ...init, dispatcher: llmDispatcher }) : fetch(url, init);

// ---- 长会议上下文(见 docs/技术方案.md §11 4.4) ----
// 单次 LLM 调用的**正文**字符预算(不含提示词与标注)。刻意远小于 LLM_MAX_INPUT_CHARS:
// 那个值是整个 user prompt 的总预算, 而分块/组装还要往里塞摘要、标注行与系统提示词,
// 两处共用一个数会让"算好的预算"实际超窗 —— 超窗的表现不是报错, 是模型悄悄少看内容。
const LLM_CHUNK_CHARS = Number(process.env.LLM_CHUNK_CHARS ?? 30000);
// 问答上下文里"最近原文"的占比上限, 其余预算给此前各轮的摘要(见 planQaBudget)
const QA_TAIL_RATIO = Number(process.env.QA_TAIL_RATIO ?? 0.7);
// 向 gateway 一次最多要多少条尾巴。**只是传输量封顶**, 不决定覆盖范围(那交给 QA_TAIL_SEC)。
const QA_TAIL_SEGS = Number(process.env.QA_TAIL_SEGS ?? 400);
// 尾巴的**时长**窗口(秒, 默认 45 分钟), 由 gateway 按转写的 StartMs 筛。
// 为什么窗口要落在时长上而不是条数: 一段转写有多长由 ASR 的攒段策略决定, 不是会议的性质
// 决定的 —— 攒段改成按句间静音落刀后同一场会的段数翻倍以上, "最近 400 条"会从大约 70 分钟
// 悄悄缩成 30 分钟, 而症状只是"答案变短", 不报错。45 分钟的依据: 滚动摘要一轮 20 分钟,
// 尾巴 = "最后一轮摘要之后还没摘的部分", 正常只需覆盖一轮多; 留到 45 分钟是为了摘要连着
// 失败两轮时原文仍能直接进上下文(再长就该靠摘要覆盖, 而不是靠把原文塞进一次调用)。
const QA_TAIL_SEC = Number(process.env.QA_TAIL_SEC ?? 2700);
// 按发言人过滤时向 gateway 索取的尾巴上限(=gateway 的硬上限): 单人条数远小于全场,
// 放宽它才能让"观点总结某人"基于其**全部**发言(而非最后 400 条), 从 0 起取时尤其需要。
const QA_SPEAKER_TAIL_SEGS = Number(process.env.QA_SPEAKER_TAIL_SEGS ?? 2000);
// map-reduce 的 map 步最多压多少个片段。超限即放弃压缩、退回"只用摘要 + 最近原文"并如实
// 标注范围 —— 不设上限的话, 一场五小时的会能排二十几次串行 LLM 调用, 问答会等到用户放弃
// 且费用随会议时长线性膨胀(那已经不是"问答", 是后台批处理该做的事)。
const QA_MAX_COMPILES = Number(process.env.QA_MAX_COMPILES ?? 6);
// 问答 map 步的**单块**超时。刻意不用 LLM_TIMEOUT_MS(60s): 问答是人在会议室里等的交互,
// 而压缩只是"让答案更完整"的增益步骤 —— 一块卡 60s 意味着用户为一个可能少一段笔记的片段
// 干等一分钟。超时即跳过这块并入缺口声明(gapText), 比等下去划算。
const QA_COMPILE_TIMEOUT_MS = Number(process.env.QA_COMPILE_TIMEOUT_MS ?? 25_000);
// 问答 map 步的**总**墙钟预算。QA_MAX_COMPILES 只说"愿意压几块", 不知道网关今天多慢:
// 6 块 × 25s = 150s 才是最坏等待, 而实测均值慢起来没有上限。这里由剩余预算反推实际敢开
// 几块(compileCapByBudget)、每压完一块用实测均值重算(nextCompileEta), 不够就主动刹车。
// 与正文生成的 MINUTE_GEN_* 那套是同一道算术题, 只是这边刹车不是为了不死在 deadline 上,
// 而是为了"别让人干等" —— 所以预算给得比那边紧得多。
const QA_COMPILE_BUDGET_MS = Number(process.env.QA_COMPILE_BUDGET_MS ?? 60_000);
// 单块压缩的经验耗时初值(只会因实测而上调, 不会下调)
const QA_COMPILE_ETA_MS = Number(process.env.QA_COMPILE_ETA_MS ?? 8_000);

// audio-gateway HTTP(转写持久化查询); 前端跨端口不可直连, 统一经本服务代理
const GATEWAY_HTTP = (process.env.GATEWAY_HTTP ?? "http://localhost:18882").replace(/\/$/, "");
// egress-ctl HTTP(录制控制/录制列表); 同样经本服务代理, 并在启停接口上做主持人校验
const EGRESS_CTL_HTTP = (process.env.EGRESS_CTL_HTTP ?? "http://localhost:18889").replace(/\/$/, "");
// 返回给前端的最大历史条数(与问答上下文窗口一致量级)
const HISTORY_MAX = Number(process.env.HISTORY_MAX ?? 500);

// ===========================================================================
// 「会议纪要管理平台」公开 API 层(/api/platform/*)的配置
// ---------------------------------------------------------------------------
// 这一层的定位是**适配层 + 信任边界**: 权限判定(谁能读哪一篇)在 audio-gateway 的 SQL 里
// (见其 minuteVisExpr), 本服务负责的是另一件事 —— 决定"谁是 viewer、他是不是管理员"。
// 那两个值是 gateway 侧**调用方自报**的(它没有会话、也没有签名密钥), 全系统只有本服务
// 能可信地回答它们, 所以绝不允许浏览器把同名字段透进来。
//
// 管理员名单(逗号分隔; 比对 join token 的 identity 或门户的 userName/nickName)。
// 大小写与首尾空白归一: 门户给的 userName 常是全小写拼音, 而会议里输入的 identity 可能是
// "ZhangSan" —— 不归一就会出现"名单里明明有他, 点进去还是普通成员"这种查半天的表现。
// **名单为空 => 谁都不是管理员**(fail-closed)。刻意不给默认值: 漏配的表现是"管理员功能
// 打不开", 而给一个默认身份的表现是"多了一个没人知道的管理员"。
const ADMIN_IDENTITIES = (process.env.ADMIN_IDENTITIES ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// 门户身份快照的登记时长。取值与 join token 的 TTL(签发处 "6h")同量级并略放宽到 12h:
// 门户嵌入模式下用户是"从门户点进来待半小时", 12h 覆盖一个工作日; 超过就该重新兑票。
const PORTAL_SESSION_TTL_MS = Number(process.env.PORTAL_SESSION_TTL_HOURS ?? 12) * 3600_000;
// 登记上限: 防着"有人拿脚本反复兑票"把这张 Map 撑爆。到顶即淘汰最旧的一条(FIFO),
// 表现为"最早那个标签页退回匿名", 而不是进程 OOM。
const PORTAL_SESSION_MAX = Number(process.env.PORTAL_SESSION_MAX ?? 5000);

// ---------------------------------------------------------------------------
// 「会议室三页」直连内部门户库(SilanPortalTest)
// ---------------------------------------------------------------------------
// 预约日历 / 我的会议 / 会议室管理三条读与台账两条写，全部由本服务直连门户库的
// meeting_room(+_local) 与 meeting_booking(+_member) 四张表完成，判据见 roomBookingStore.js
// 与 roomBookingLogic.js 的文件头。曾经经由 silan-public-page 的 /meeting/* 代理 + 身份断言换票
// 那一条链路已整体退役：它把本平台的可用性绑在对端的部署节奏上，而对端今天没有任何一个
// 部署实例可指（测试栈未起），三页因此只能指向本机桩。
//
// 表的所有权不因此改变：四张表的 DDL 仍归 silan-public-page 的 sql/system/meeting/ 与 Bytebase
// 工单，本服务运行期对门户库只产出查询与 meeting_room_local 的写入，不产出任何 DDL；
// 仓内的 sql/portal-meeting-schema.sql 是那份结构的灾备副本，只在门户库整体重建或新搭一套
// 联调库时用，平时不作为变更单去动共享库。镜像列仍由本仓的同步脚本单向搬运。
//
// 必填项刻意不给默认值(照 PORTAL_EXCHANGE_URL / PORTAL_DIRECTORY_URL 的 fail-closed 口径):
// 漏配的表现必须是"这三页明确说未配置并点名缺哪个变量"，而不是静默连到一个没人认领的实例上、
// 表现为"接口时好时坏"。
/** 门户库直连的数据访问层(懒建: 漏配时进程照常起，五端点各自回 503 点名缺哪个变量) */
const portalDbCfg = portalDbConfig();
let roomBookingStoreInstance = null;
function roomBookingStore() {
  if (!roomBookingStoreInstance) {
    roomBookingStoreInstance = new RoomBookingStore(portalDbCfg, {
      info: (fmt, ...a) => console.log(`[room-booking] ${fmtOf(fmt, a)}`),
      warn: (fmt, ...a) => console.warn(`[room-booking] ${fmtOf(fmt, a)}`),
      error: (fmt, ...a) => console.error(`[room-booking] ${fmtOf(fmt, a)}`),
    });
  }
  return roomBookingStoreInstance;
}
/** 缺配置时的 503 报文: 点名缺哪几个变量, 与 PORTAL_DIRECTORY_URL 的 fail-closed 口径同一方向 */
function portalDbMissing() {
  const miss = missingPortalDbKeys(portalDbCfg);
  if (!miss.length) return null;
  return { status: 503, data: { error: `会议室数据源未配置, 缺少 ${miss.join(" / ")}` } };
}
/** `{}` 占位符日志的取数: 与 Java 侧 slf4j 同一形态，便于两份实现的对拍逐行读得通 */
function fmtOf(fmt, args) {
  let i = 0;
  return String(fmt).replace(/\{\}/g, () => String(args[i++] ?? ""));
}

// 「重新生成」对浏览器的同步等待上限。必须 < 前端 api.js 里 regenerateMinute 的 60s 超时,
// 否则浏览器先 abort、用户看到"失败", 而正文几十秒后悄悄落库 —— 是最容易误判成"接口不稳"
// 的一种错位。留 5s 给响应回程。超时不代表生成失败: 任务继续在后台跑完并回写。
const MINUTE_GEN_WAIT_MS = Number(process.env.MINUTE_GEN_WAIT_MS ?? 55_000);
// 生成本身的硬截止。**必须 < gateway 侧投递超时(MINUTE_GEN_TIMEOUT_MS)**, 好让本服务在
// 调用方放弃之前还能把 GenStatus 打成 failed 并写明原因; 否则那一轮会永远停在 running,
// 只能等 claim 的 30 分钟 stale 例外才解得开。
// 取值从 100s 抬到 9min: 超长转写的降级档(见 MINUTE_GEN_DEGRADE_COMPILES)最坏要串行跑
// 二十几次 map 调用, 每次十几秒 —— 沿用 100s 等于把"拒绝出稿"换成"超时失败", 白改一层。
// 浏览器的同步等待仍由上面的 MINUTE_GEN_WAIT_MS(55s)封顶, 超了就是"后台继续跑完再回写",
// 那条既有语义正好接上, 不需要为长生成另开进度接口。
const MINUTE_GEN_DEADLINE_MS = Number(process.env.MINUTE_GEN_DEADLINE_MS ?? 540_000);
// 超长转写的分段压缩(map 步)最多多少块。比问答的 QA_MAX_COMPILES(6)宽: 问答是
// "人在等一个回复", 慢就是失败; 正文生成是"这篇迟早要有", 多花几十秒换全覆盖划算。
// 这个数拦的**不是上下文窗口**而是墙钟与费用(reduce 步吃的是笔记, 12 块约 5 千字, 远没
// 到预算)。超上限不再直接判失败, 而是走 L1 摊薄 → L2 均匀采样 两级降级, 见 compileMinuteInput。
const MINUTE_GEN_MAX_COMPILES = Number(process.env.MINUTE_GEN_MAX_COMPILES ?? 12);
// L1: 摊薄时每块正文的字符上限。刻意不贴着 LLM_MAX_INPUT_CHARS 给: 一次 map 调用的 prompt
// = 这块正文 + buildCompileUserPrompt 的标注 + COMPILE_SYSTEM_PROMPT(约 600 字), 留不出
// 余量就会"算好的预算实际超窗" —— 与 LLM_CHUNK_CHARS 上方注释记的是同一个坑。
const MINUTE_GEN_CHUNK_CHARS_MAX = Number(process.env.MINUTE_GEN_CHUNK_CHARS_MAX ?? 52_000);
// L2: 摊薄到顶仍然超, 降级稿愿意多等几块。**与上面那个数分开记是刻意的**:
// 12 是"值得为一篇正文等多久", 24 是"愿意为一篇标注了覆盖不全的稿子多等多久"。
const MINUTE_GEN_DEGRADE_COMPILES = Number(process.env.MINUTE_GEN_DEGRADE_COMPILES ?? 24);
// 降级档**实际敢开几块**还要由剩余墙钟说了算, 不能只看上面那个数。15s 是单块压缩的经验耗时
// (即 MINUTE_GEN_DEADLINE_MS 注释里那句"每次十几秒"), 只用于开计划; 跑到中途会换成实测均值,
// 且**只上调不下调**(见 compileMinuteInput)。拿 LLM_TIMEOUT_MS(60s) 当均值会把可跑块数算得
// 过分保守(540s 的预算里只敢排 6 块), 那等于把 L2 这一档废掉一半。
const MINUTE_GEN_COMPILE_ETA_MS = Number(process.env.MINUTE_GEN_COMPILE_ETA_MS ?? 15_000);
// 压缩步结束后必须留给"整篇正文那一次调用 + 回写"的时间。算法照抄那边最坏的一圈:
// callLlmRaw 内部带一轮重试 → LLM_TIMEOUT_MS × LLM_RETRIES + 退避 ≈ 121s, 再加 gen-result /
// background / merge-attendees 三次往返 ≈ 28s, 取整 150s。留少了的症状是"笔记全压缩齐了,
// 正文那一次调用被自己的硬截止掐死" —— 白花几十秒 LLM 钱, 还是一篇没有稿子。
const MINUTE_GEN_REDUCE_RESERVE_MS = Number(process.env.MINUTE_GEN_REDUCE_RESERVE_MS ?? 150_000);
// 跨纪要问答一次最多读几篇的正文。每篇一次详情往返, 且正文是几 KB 量级的 token 消耗;
// 检索召回的 top-N 里第 7 篇往后对答案的边际贡献远小于这两项代价。
const PLATFORM_QA_MAX_MINUTES = Number(process.env.PLATFORM_QA_MAX_MINUTES ?? 6);
// 正文生成的字数上限(Content 列是 NVARCHAR(MAX), 这个值是止损而非裁剪: 模型跑飞
// 刷出几十万字时宁可失败重来, 也不要把一页永远渲染不完的"纪要"落进台账)。
const MINUTE_MAX_CONTENT_CHARS = Number(process.env.MINUTE_MAX_CONTENT_CHARS ?? 120_000);
// 概览统计里"可读正文篇数"的扫描步长与上限(见 countVisibleFull 的注释: gateway 没有
// 按计算列 Vis 过滤的参数, 只能拉行回来数)。
const PLATFORM_SCAN_PAGE_SIZE = Number(process.env.PLATFORM_SCAN_PAGE_SIZE ?? 200);
const PLATFORM_SCAN_MAX_ROWS = Number(process.env.PLATFORM_SCAN_MAX_ROWS ?? 1000);
// 附件直传对象的 key 前缀与大小上限(上限只在响应里回给前端做提示, 真正的拦截在 MinIO
// 与浏览器两侧 —— 预签名 URL 无法限制 body 大小, 除非签 Content-Length, 而那样一来
// 客户端必须逐字节对上, 常见于分片上传的直接 403)。
const ATTACH_KEY_PREFIX = (process.env.ATTACH_KEY_PREFIX ?? "attachments").replace(/^\/+|\/+$/g, "");
const ATTACH_MAX_MB = Number(process.env.ATTACH_MAX_MB ?? 50);
// 预签名地址有效期: 上传要给"几十 MB 在内网传完"留够(默认 15 分钟), 下载给一次点开即可。
const ATTACH_PUT_TTL_SEC = Number(process.env.ATTACH_PUT_TTL_SEC ?? 900);
const ATTACH_GET_TTL_SEC = Number(process.env.ATTACH_GET_TTL_SEC ?? 600);

const PORT = Number(process.env.TOKEN_SERVICE_PORT ?? 18890); // 18881 留给 LiveKit RTC TCP

// ---- P1: 门户身份票(qiankun 嵌入模式)的兑换配置 ----
// 门户(qiankun 主应用)把用户送进本系统的 iframe 时, 首载 URL 带 ?ticket=<一次性票>。
// 前端把票转交本端点, 由本端点携 appSecret 找门户后端兑换成 PortalIdentity 快照回给前端
// —— secret 只在本服务端, 前端/浏览器永远摸不到门户登录态(协议: qiankun 仓库
// docs/subapp-identity.md; 接入指南: docs/subapp-integration-identity.md)。
// 两项(URL + appKey)齐才启用; 缺任一项 = 端点 503(fail-closed), 与 AUDIT_VIEW_TOKEN 同一口径。
// PORTAL_EXCHANGE_URL 是门户后端兑换端点的**完整 URL**。
// ⚠ 本服务在容器里跑(infra/app/docker-compose.yml), 此处绝不能写 localhost:8080 ——
//   那是容器自己。宿主机上的门户后端要用 http://host.docker.internal:<端口>/...
const PORTAL_EXCHANGE_URL = (process.env.PORTAL_EXCHANGE_URL ?? "").trim();
// PORTAL_APP_KEY(S) 取的是门户那一侧的**入口标识**(portal_menu 分组行的 entry_id, 门户按它签票),
// 不是应用标识 meeting —— 这个号会被门户**换掉**且界面上创建后不可改: 09-29 从
// meeting-sys 改成 meeting_summary, 10-16 门户把「会议纪要」重建为新应用后又换成 meeting_summary_v1,
// 11-24 门户把这套系统(10010)上的 meeting_summary_v1 与遗留的 summary 两个号统一收敛回 meeting_summary
// (改库脚本见门户仓 infra/migration/rename-entry-unify-meeting-summary.mjs)。
// 两边必须逐字相同, 否则兑换一律被拒、嵌入模式静默退化成匿名态。两种拒法值得分清:
// 号在门户查无此入口 → portalCode=40103; 号有效但手上这张票是别的入口号签的 → 40102
// 「appKey 与票据绑定不符」(40102 不烧票, 换对号仍可兑)。
//
// **PORTAL_APP_KEYS(逗号多值)是 10-16 加的换号缓冲**: 门户换号那一刻线上必然先 401, 而症状
// 只是"用户名没自动填", 等发现时已经 anonymous 了好几小时。配成 `新号,旧号` 就能先让新号上线、
// 观察几天再摘旧号, 不必挑窗口两边同时改。兑换时按配置顺序逐个试, 撞到"号相关"的拒法
// (40102/40103/401)才换下一个 —— 票本身无效(40101)或门户故障时不重复敲门户。常态只配一个号,
// 请求次数与单值时代完全一致。secret 仍只有一个: 多号并存期间这些号要么都免凭证、要么同 secret。
// 两个变量都认, 显式的 KEYS 优先; 故意**不给默认值**: 配了错号的表现是 401, 没配的表现是
// 下面那句 503「未配置」—— 让报错和真实原因对齐, 比兜一个可能过期的号更好排查。
// 值写在 backend/token-service/.env（compose 的 env_file 会先读仓库根 .env 再读这份, 后者优先）。
const PORTAL_APP_KEYS = [
  ...new Set(
    String(
      (process.env.PORTAL_APP_KEYS ?? "").trim() || (process.env.PORTAL_APP_KEY ?? "")
    )
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];
// secret **可选**: 门户把本入口登记成免凭证档(现值 meeting_summary 既走 portal_menu 自动登记,
// 也已在门户测试后端 PORTAL_IDENTITY_APPS 里以裸号登记 —— 两层命中任意一层即可), 该头门户不校验。
// 早期这里要求三项齐(即必须配一个占位 secret), 表现是
// "照文档配完仍 503 未配置"—— 与门户口径不符, 已于 2026-10-14 放宽成两项。将来门户若给本入口
// 改回 `appKey:appSecret`, 填上此值即可, 非空才发头(见兑换处), 空则一个头都不带 —— 免凭证档下
// "不带头"才是准确的表现。
const PORTAL_APP_SECRET = (process.env.PORTAL_APP_SECRET ?? "").trim();
// PORTAL_DIRECTORY_URL 是门户后端组织架构目录端点(/portal/auth/directory)的**完整 URL**。
// 「邀请他人」弹窗用它拉部门树 + 在职用户清单; 留空 = 邀请通知选人功能关闭(端点回 503 并说明)。
// 凭证复用同一张入口注册表(PORTAL_APP_KEYS[0] + PORTAL_APP_SECRET), 与身份兑换同源。
const PORTAL_DIRECTORY_URL = (process.env.PORTAL_DIRECTORY_URL ?? "").trim();
// MEETING_PUBLIC_URL 是会议前端的**公网来源**(仅 origin, 如 https://dify.silan.com:18443)。
// 邀请通知的入会链接由本服务用它拼出 —— 刻意不接受前端提交的 URL: 收件箱会显示给别的
// 用户, 接受任意 URL 等于往同事的消息中心里塞钓鱼链接。留空 = 邀请通知功能关闭(fail-closed)。
const MEETING_PUBLIC_URL = (process.env.MEETING_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
// ---- 兑换端点的来源校验白名单(接入方硬约束, 门户文档 §5) ----
// 门户 2026-09-28 起把各家入口登记为**免凭证**: 兑换只认 appKey + 票, 多带的
// X-App-Secret 被忽略。于是本端点唯一还能区分"自家前端 vs 内网任意调用方"的信号,
// 只剩浏览器必然携带的 Origin(缺失时退到 Referer 的源)。漏了这道校验的后果是
// "谁捡到一张泄漏的票, POST 到本端口就能换出那个用户的身份档案" —— 而票会出现在
// iframe 首载 URL 里, 泄漏面比想象中大(日志、误粘贴、第三方脚本读 location.search)。
// 取值 = 用户实际访问本系统用的 scheme://host(页面与 /api 同源, 经 plain-frontend 反代):
//   9444 是门户 iframe 用的地址, 18443 是直连生产入口, 18080 是本机/服务器自测,
//   18173 是 vite dev server(frontend/vite.config.js 固定端口; 有 mkcert 证书时是
//   https, 证书缺失退化为 http, 两种都要放行 —— 漏配的症状与漏配 9444 同款:
//   开发机上每一次兑换静默 403, "用户名没自动填")。
// 换对外域名改这个环境变量即可, 不必动代码。
// 刻意不拿 Host 头比对: 反代把 host 改写成了 localhost:18890(见 plain-frontend.cjs), 比了恒假。
// 用 `||` 而非 `??`: 把变量配成空串= 用内置默认, 不是"关掉校验"—— 白名单为空会让
// 每一次兑换都静默 403, 而症状只是"用户名没自动填", 极难归因到配置。
const PORTAL_IDENTITY_ORIGINS = (
  (process.env.PORTAL_IDENTITY_ORIGINS ?? "").trim()
  || "https://192.168.65.86:9444,https://dify.silan.com:18443,http://localhost:18080,http://127.0.0.1:18080"
    + ",http://localhost:18173,https://localhost:18173,http://127.0.0.1:18173,https://127.0.0.1:18173"
)
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// ---- 平台公开 API 的第二个身份来源: 门户身份快照的**服务端登记** ----
// 为什么必须有: 门户嵌入模式(生产主用法)下, 用户是从门户点进平台页面的, 那一路上
// **没有任何 join token** —— 令牌只在 /join 入会时签发, 而平台页面根本不入会。
// 只认令牌的话, 生产上的每一次平台读取都会以 viewer=NULL 落到 gateway 的权限表达式里,
// 结果是全库只剩 visibility='open' 的纪要可读、其余一律上锁 —— 平台等于没上线。
//
// 做法: /api/portal-identity 兑换成功那一刻(那是唯一一次本服务**从门户后端**而不是从
// 浏览器拿到身份的时刻)登记一份快照, 回一枚随机、HttpOnly、SameSite=Lax 的 Cookie。
// 浏览器之后每次同源调用自动带上它, 本服务据此还原 viewer —— 关键在于: 快照的**内容**
// 从未经过浏览器之手, 它只是拿着一个不透明句柄来查。所以这不是"接受浏览器自报身份"
// (那正是 viewer 参数被禁的原因), 而是把一次性票的兑换结果延长成一个短期会话。
//
// 与 Phase 5-B(正式 SSO 会话)的关系: 这是内存态、单实例、重启即失效的最小版本, 不提供
// 登出与单人撤销。刻意不做持久化 —— 那等于在本服务里长出第二个会话存储。
const PORTAL_SESSION_COOKIE = "lm_portal";
const portalSessions = new Map(); // sessionToken -> { userName, nickName, deptName, employeeId, oaId, roles, at }

/**
 * 门户角色数组的净化: 只收字符串元素、逐个 trim 限长、总量封顶。
 * 门户约定 roles 是 role_key 列表(超管为 "admin"), 出现别的形状就是契约变了。
 *
 * ⚠ 这份 roles **不参与** isAdmin 判定, 也**不**随 /api/platform/me 下发 —— 本系统的管理员
 *   只认 ADMIN_IDENTITIES 名单与超级管理员账号(登录号 admin, 见 platformActor)。它留在快照里
 *   只是为了让"兑票结果"这份外部数据在本服务内保持完整(便于诊断与日后做一次**显式评审过**
 *   的角色映射), 不是授权凭据。别照这个字段名把"门户 roles 含 admin 即本系统管理员"的等价
 *   加回去 —— 理由写在 platformActor 里。
 */
function sanitizeRoles(v) {
  return Array.isArray(v)
    ? v.map((r) => String(r ?? "").trim().slice(0, 64)).filter(Boolean).slice(0, 32)
    : [];
}

/** 登记一份门户身份快照, 返回句柄(写进 Cookie) */
function portalSessionPut(snap) {
  // 惰性清扫: 兑票是低频动作, 不值得为它单开一个定时器(多一处要在 shutdown 里收尾的东西)
  const now = Date.now();
  for (const [k, v] of portalSessions) if (now - v.at > PORTAL_SESSION_TTL_MS) portalSessions.delete(k);
  while (portalSessions.size >= PORTAL_SESSION_MAX) {
    const oldest = portalSessions.keys().next();
    if (oldest.done) break;
    portalSessions.delete(oldest.value);
  }
  const sid = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  portalSessions.set(sid, {
    userName: String(snap?.userName ?? "").trim().slice(0, 128),
    nickName: String(snap?.nickName ?? "").trim().slice(0, 128),
    deptName: String(snap?.deptName ?? "").trim().slice(0, 128),
    // 工号是门户里唯一可信的人键(user_name 会重名, nick_name 当前无重复但无保证)。
    // 存进快照后, 建档/审批等写入点据此把工号一并落库, 读侧权限据此按工号判人。
    employeeId: String(snap?.employeeId ?? "").trim().slice(0, 64),
    // 泛微人员编号(门户 sys_user.oa_id 的原文, 兑票载荷里本来就带): 「我的会议」按它归户。
    // 它与 employeeId 是两套编号, 不可互相替代 —— 预约镜像里的 creater_id / person_id 存的是
    // 泛微 hrmresource 的数字编号, 拿工号去比会把所有人的会议查成空(而且空得看不出原因)。
    // 留空 = 该账号未绑定泛微编号, 读侧按空集合处理(不报错), 口径见 roomBookingStore 的 mine。
    // 刻意不随 /api/platform/me 下发: 那是本服务归户用的内部键, 前端不需要、也不该拿它拼参数 ——
    // 一旦这个字段能被请求指定, 「我的会议」就变成了「任意人的日程」查询口子。
    oaId: String(snap?.oaId ?? "").trim().slice(0, 32),
    // 角色(兑票结果的一部分, 浏览器经手不了内容): roles 含 "admin" 即门户超级管理员。
    // 只是**存起来备查**, 不参与本系统的 isAdmin 判定, 也不随 /api/platform/me 下发 ——
    // 门户 roles 字段不自动等于会议平台管理员; 超管只认登录号为 'admin' 的账号本身,
    // 口径见 platformActor isAdmin 那段。
    roles: sanitizeRoles(snap?.roles),
    at: now,
  });
  return sid;
}

/** 由请求 Cookie 取回快照(未登记/已过期 => null) */
function portalSessionGet(req) {
  const raw = String(req.headers.cookie ?? "");
  if (!raw) return null;
  let sid = "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === PORTAL_SESSION_COOKIE) {
      sid = part.slice(i + 1).trim();
      break;
    }
  }
  if (!sid) return null;
  const s = portalSessions.get(sid);
  if (!s) return null;
  if (Date.now() - s.at > PORTAL_SESSION_TTL_MS) {
    portalSessions.delete(sid);
    return null;
  }
  return s;
}

/** Cookie 属性串(与 /api/portal-identity 的响应头共用一份, 免得两处口径漂) */
function portalSessionCookie(sid) {
  return `${PORTAL_SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(
    PORTAL_SESSION_TTL_MS / 1000
  )}`;
}

/**
 * 从请求头取"发起页的源"(scheme://host, 小写)。取不到返回空串。
 * 只回源、绝不回原样的 Referer —— 那是完整 URL, 可能带着用户没清干净的 ?ticket=,
 * 一旦进日志就等于留了一份可用副本。
 */
function requestOrigin(req) {
  const o = String(req.headers.origin ?? "").trim().toLowerCase();
  if (o) return o;
  const ref = String(req.headers.referer ?? "").trim();
  if (!ref) return "";
  try {
    return new URL(ref).origin.toLowerCase();
  } catch {
    return ""; // 畸形 Referer 按"无来源"处理
  }
}

// ---- Phase 5-A: 调用内部服务(:18882 / :18889)时附带的共享密钥 ----
// 两端服务已改为"除 /health、/webhook 外必须带 x-internal-token"。
// 本服务是它们的唯一合法调用方(代理 + 权限层), 故所有出站请求统一走 gwFetch。
// 未配置时不带头, 由服务端(同样未配置)放行 => 本机开发零改动。
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN ?? "").trim();
const AUTH_HEADER = "x-internal-token";

// ---- Phase 5.4: Prometheus 指标注册表 ----
//
// 为什么手写而不是引 prom-client: 本服务只有十几个计数器, 换来的是一个依赖与一套
// 默认指标(它自带 nodejs_* 一堆, 与 gateway 手写的口径不一致)。gateway 的
// /metrics 已经是手写的, 两边保持同一套约定, 抓取端只需一份 relabel 规则。
//
// 三条刻意的约束(都是 gateway 那边踩过的 Prometheus 语义坑):
//   1. 值必须是有限数 —— 一个 NaN/Infinity 会让 Prometheus 拒绝**整份**文本而非只丢
//      一行, 于是"某个指标算崩了"表现为"这个服务全量指标消失"。故统一过 num()。
//   2. counter 必须单调递增 —— 中途回退会被判定为目标重启过而丢点告警。所以"上一轮
//      删除数"这类可减小的量必须另立 gauge, 不能塞进 _total。
//   3. 标签取值必须来自**固定枚举**(代码里的调用点), 绝不能拿房间名/identity/URL 当
//      标签 —— 那会让时间序列数量随会议数无界增长(Prometheus 的高基数事故)。
const counters = new Map(); // name -> { help, samples: Map<labelKey, value> }

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * 最近一次事件的时刻(ms)。刻意只记"最后一次"而不是维护计数/集合:
 * 本服务无状态, 任何"当前有哪些会议"的视图都要么依赖 gateway(那边已有指标)、
 * 要么得自己维护一个不知道何时清理的 Map。时间戳足够回答唯一值得告警的问题:
 * "这套系统还有人在用吗 / LLM 最近还调得通吗"。
 *
 * join 只认"入会令牌签发成功"这一个信号: 它是本服务唯一必然先于任何会议活动发生、
 * 且不会误计的事件。room-state 之类的只读轮询不能算活动(每问必拉, 会把"有人挂着页面
 * 没动"记成"有人在用")。
 */
const metrics = { lastJoinAt: 0, lastLlmAt: 0 };

function counter(name, { help = "", labels = "", by = 1 } = {}) {
  let c = counters.get(name);
  if (!c) {
    c = { help, samples: new Map() };
    counters.set(name, c);
  }
  c.samples.set(labels, num((c.samples.get(labels) ?? 0) + by));
}

/**
 * 时长类观测: 吐成 _sum + _count 两条 counter(而不是 histogram)。
 * 单个 CPU 服务不需要分位数, rate(sum)/rate(count) 就能算窗口平均耗时;
 * 真要 P95 再换 histogram —— 直方图要事先定桶, 而桶宽在没数据前先定都是猜。
 */
function observe(name, seconds, { help = "" } = {}) {
  const s = Math.max(0, num(seconds));
  counter(`${name}_sum`, { help: `${help} Sum.`, labels: "", by: s });
  counter(`${name}_count`, { help: `${help} Count of observations.`, labels: "", by: 1 });
}

function renderCounters(out) {
  for (const [name, c] of counters) {
    if (!c.help) continue;
    out.push(`# HELP ${name} ${c.help}`, `# TYPE ${name} counter`);
    for (const [labels, v] of c.samples) {
      out.push(`${name}${labels ? `{${labels}}` : ""} ${v}`);
    }
  }
}

// 端点标签的固定映射。刻意不直接用 pathname: 未匹配的一律归 "other", 保证标签取值
// 集合恒定(见上面第 3 条)。新增路由时在这里补一行, 漏了也只是并进 other 不会失控。
const ENDPOINT_OF = {
  "/api/token": "token",
  "/api/room-status": "room_status",
  "/api/room-state": "room_state",
  "/api/moderate": "moderate",
  "/api/recording/start": "recording_start",
  "/api/recording/stop": "recording_stop",
  "/api/recording": "recording_list",
  "/api/transcript-history": "transcript_history",
  "/api/meetings": "meetings",
  "/api/audit-logs": "audit_logs",
  "/api/capture-report": "capture_report",
  "/api/qa": "qa",
  "/api/portal-identity": "portal_identity",
  "/api/qa-history": "qa_history",
  "/api/chat": "chat",
  "/api/chat-history": "chat_history",
  // 平台路由只登记**不含路径参数**的那些。带 :code/:id 的(纪要详情/修订/重生成/附件)
  // 并进 other —— 与既有的 /api/recording/:id/url 同一口径: 标签取值必须是代码里写死的
  // 有限集合, 拿 pathname 当标签就等于让任意 URL 无界地造新时间序列。
  "/api/platform/companies": "platform_companies",
  "/api/platform/categories": "platform_categories",
  "/api/platform/stats": "platform_stats",
  "/api/platform/minutes": "platform_minutes",
  "/api/platform/search": "platform_search",
  "/api/platform/qa": "platform_qa",
  "/api/platform/qa-history": "platform_qa_history",
  "/api/platform/access-requests": "platform_access_requests",
  "/api/platform/access-grants": "platform_access_grants",
  "/api/platform/access-grants/revoke": "platform_grant_revoke",
  "/api/platform/notifications": "platform_notifications",
  "/api/platform/notifications/seen": "platform_notifications_seen",
  "/api/platform/attachments/upload-url": "platform_attach_upload",
  // 会议室预约的四条只读代理(均为固定路径、不含路径参数，故可登记)
  "/api/platform/room-bookings/rooms": "platform_room_list",
  "/api/platform/room-bookings/occupancy": "platform_room_occupancy",
  "/api/platform/room-bookings/mine": "platform_room_mine",
  "/api/platform/room-resources": "platform_room_resources",
};

function gwFetch(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (INTERNAL_TOKEN) headers[AUTH_HEADER] = INTERNAL_TOKEN;
  // 只统计**网络级**失败(连不上/超时/TLS), 不含 HTTP 4xx/5xx —— 后者由各接口自己的
  // outcome 指标与日志承担。这一条专门盯"gateway 进程活着但一次都调不通"这类故障:
  // 它在 /health 上完全看不出来, 只在用户侧表现为"历史/审计永远转圈"。
  const target = url.includes(":18889") ? "egress" : "gateway";
  return fetch(url, { ...opts, headers }).catch((err) => {
    counter("livekit_token_upstream_errors_total", {
      help: "Outbound calls to internal services that failed at network level (unreachable/timeout).",
      labels: `target="${target}"`,
    });
    throw err;
  });
}

// ---- Phase 5: 审计日志 ----
// 只记"对会议内容或他人有影响"的动作, 不记 /api/token 这类高频只读调用 —— 审计的价值
// 在于能被翻出来读, 掺进大量正常入会记录反而会把真正要查的那条埋掉。
//
// 落库经 gateway 的 POST /audit(见该端点注释: 为何不给本服务装 mssql)。这里刻意
// **不 await**: 审计是旁路, DB 抖动时不该让用户的删除/录制请求跟着变慢或失败。
// 代价是失败无重试 —— 故落库失败时退回本地日志, 至少留一条时间线。
/** 取操作者 IP: 经 plain-frontend 反代, 真实来源在 XFF 链最左侧一段 */
function clientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  return req.socket?.remoteAddress ?? null;
}

/**
 * @param {object} req    原始请求(取 IP / UA)
 * @param {object} e      { action, room?, target?, detail?, result?, actor?, actorKnown? }
 *   actorKnown 必须由调用方按"身份是否来自验签通过的 join token"如实填写:
 *   true = verifyJoinToken 返回的 identity; false = 客户端自报或无从校验。
 */
function audit(req, e) {
  const entry = {
    action: e.action,
    room: e.room ?? null,
    target: e.target ?? null,
    detail: e.detail ?? null,
    result: e.result ?? "ok",
    actor: e.actor ?? null,
    actorKnown: e.actorKnown === true,
    ip: clientIp(req),
    userAgent: req.headers["user-agent"] ?? null,
  };
  gwFetch(`${GATEWAY_HTTP}/audit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(entry),
    signal: AbortSignal.timeout(4000),
  })
    .then(async (r) => {
      if (r.ok) return;
      // 503 = gateway 在但库写不进; 4xx = 我们的载荷有问题。两种都要显式报出来,
      // 否则"审计静默丢失"会一直无人知晓(这正是加审计之前那行的老毛病)。
      console.error(`[audit] 落库失败 action=${entry.action} HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
      console.log(`[audit:local] ${JSON.stringify(entry)}`);
    })
    .catch((err) => {
      console.error(`[audit] 投递失败 action=${entry.action}: ${err.message}`);
      console.log(`[audit:local] ${JSON.stringify(entry)}`);
    });
}

/**
 * 问答留档(问题 + 答案正文)落库, 经 gateway 的 POST /qa。
 *
 * 与 audit() 同为旁路: 刻意不 await, 且**只在答案已经生成之后**调用 —— 留档失败绝不该
 * 让一个用户已经等了几十秒的答案回不去。区别在于失败后果: 审计丢了只是一条流水缺失,
 * 问答丢了会后翻不到内容, 因此这里把失败打得比审计更响(带问题摘要, 便于人工补记)。
 *
 * 走 POST 而非像审计那样并入: 载荷含几千字的 Markdown, 且需要 gateway 侧的 MeetingId
 * 解析与 MeetingQa 表(见该端点注释 —— 为何不给本服务装 mssql)。
 */
function saveQa(e) {
  gwFetch(`${GATEWAY_HTTP}/qa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(e),
    signal: AbortSignal.timeout(6000),
  })
    .then(async (r) => {
      if (r.ok) return;
      console.error(
        `[qa-persist] 落库失败 room=${e.room} HTTP ${r.status} ${(await r.text()).slice(0, 200)}` +
          `｜问题: ${String(e.question ?? "").slice(0, 60)}`
      );
    })
    .catch((err) => {
      console.error(`[qa-persist] 投递失败 room=${e.room}: ${err.message}`);
    });
}

/**
 * 聊天消息落库, 经 gateway 的 POST /chat(见该端点注释)。
 *
 * 与 saveQa 同为旁路(不 await): 实时的聊天走 LiveKit DataChannel 广播, 本请求只是
 * 把消息抄一份存档 —— 存档失败绝不能让一条已经发出去的消息在任何人界面上消失,
 * 因此前端也是 fire-and-forget, 这里失败只打日志。
 * 刻意不写审计: 正常聊天是高频动作, 记进去会把真正要查的那几条淹没
 * (与 transcript-history 高频只读不记审计同一取舍)。
 */
function saveChat(e) {
  // 补人场权威值 peersLive(与入会探询同一口径, 见 room-state 的 listParticipants):
  // gateway 落聊天也要过"续场还是开新场"的裁决, 此前它只看得到链路A —— 转写关闭的
  // 纯聊天会里链路A 恒为 0, 两条消息间隔超过 10s 宽限, 第二条就被判成"上一场已散"
  // 而劈出新场次(内容半截、问答/回看只看到尾巴)。旁路本来就是异步的, 多一次
  // listParticipants 不压用户感知的消息延迟; 查不到就**不带该字段** → gateway 按 0
  // 处理, 退化成修复前的保守窗口判定, 不阻断落库。
  // ⚠ 刻意**不**剔除发信人自己(与入会探询的 peersLive 不同): 能发出这条聊天的人就坐在
  // 会里, 他本人就是"会还活着"的证据 —— 单人会里"排除自己=0 人"会把唯一在场者判成空房。
  const fwd = { ...e };
  const attach = countLiveHumans(e.room)
    .then((n) => { if (n != null) fwd.peersLive = n; })
    .catch(() => {});
  // 给人数查询 1.5s 预算: LiveKit 侧异常时不等它, 直接按"无证据"投递(退化同旧行为),
  // 存档旁路不该因为一次 listParticipants 慢就积压。
  const budget = new Promise((r) => setTimeout(r, 1500));
  Promise.race([attach, budget]).finally(() => {
    gwFetch(`${GATEWAY_HTTP}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fwd),
      signal: AbortSignal.timeout(6000),
    })
      .then(async (r) => {
        if (r.ok) return;
        console.error(
          `[chat-persist] 落库失败 room=${e.room} HTTP ${r.status} ${(await r.text()).slice(0, 200)}` +
            `｜消息: ${String(e.text ?? "").slice(0, 60)}`
        );
      })
      .catch((err) => {
        console.error(`[chat-persist] 投递失败 room=${e.room}: ${err.message}`);
      });
  });
}

// ---- Phase 5: 审计日志查看口令 ----
// 为什么不是"验 join token + 身份白名单": join token 不能当访问凭证。它是**入会**凭据,
// 且 identity 由申请人自报 —— /api/token 虽有准入判定(见 admissionOfJoin), 但拿到邀请
// 凭证的人仍能把 identity 写成任何名字, 台账不可用时更是只校验"有没有门户身份"。
// 用它当审计门槛, 等于把"我是管理员"这句话交给浏览器说。
// 唯一诚实的做法是先假定本服务给不出可信身份, 改用一个独立的共享口令。
//
// 未配置 => 审计查询功能整体禁用(fail-closed)。刻意不是"默认开放":
// 查得到"谁删了录音"这件事本身就有价值, 不该在没人显式决策时就能被读到。
//
// 已知局限(必须让部署方知情): 这是**共享口令**, 无逐人认证、无法撤销单人。它挡住的是
// "顺手就能翻到", 挡不住拿到口令的离职同事。真正的逐人审计要等 5-B 的 SSO 会话。
const AUDIT_VIEW_TOKEN = (process.env.AUDIT_VIEW_TOKEN ?? "").trim();

/** 常数时间比较; 长度不等直接短路(timingSafeEqual 对不等长会抛) */
function auditViewOk(presented) {
  if (!AUDIT_VIEW_TOKEN) return false;
  if (typeof presented !== "string" || !presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(AUDIT_VIEW_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 从 X-Audit-Token 头取口令(不走 query: query 会进 access log 与浏览器历史) */
const auditTokenOf = (req) => {
  const h = req.headers["x-audit-token"];
  return Array.isArray(h) ? h[0] : typeof h === "string" ? h : "";
};

/**
 * UA → 内核族。上报里的 `browser` 字段是**完整 UA**(任意长字符串), 直接当标签会同时
 * 踩两个坑: ① 高基数(每个小版本/每台设备一条时间序列); ② UA 里含引号与反斜杠, 会破坏
 * Prometheus 文本格式的 label 值, 导致整份抓取失败。
 * 归一到固定六类, 顺序有意义: Edge 的 UA 同时含 Chrome 与 Safari, 必须先判 Edge;
 * Chrome 14+ 的 UA 也含 "Safari", 故 Chrome 要判在 Safari 之前。
 */
function uaFamily(ua) {
  const s = String(ua ?? "");
  if (/Edg(A|IOS)?\//i.test(s)) return "edge";
  if (/OPR\/|Opera/i.test(s)) return "opera";
  if (/Firefox|FxiOS\//i.test(s)) return "firefox";
  if (/Chrome|CriOS\//i.test(s)) return "chrome";
  if (/Safari|iPhone|iPad/i.test(s)) return "safari";
  return "other";
}

/**
 * 内部指标端点的闸门: 只认 INTERNAL_TOKEN, 常数时间比较。
 *
 * 为什么本服务此前不需要"入站鉴权"这个函数: INTERNAL_TOKEN 在这里只用于**出站**
 * (gwFetch 调 gateway / egress-ctl)。而 /metrics 是本服务第一个"带运营数据、又不该
 * 给浏览器读"的入站端点 —— 面向浏览器的接口里只有 /api/token 在自入会收紧后带准入判定
 * (见 admissionOfJoin), 其余端点(如 /api/room-state、/api/recordings)仍靠各自令牌把关。
 * /metrics 谁都不该读: 它暴露问答量、LLM 失败率、有多少会议在录。
 * 敏感度与 gateway 的 /metrics 同级, 故同样放在鉴权之后。
 */
function internalOk(req) {
  if (!INTERNAL_TOKEN) return true; // 未配置 => 本机开发模式, 与 gateway 行为一致
  const h = req.headers[AUTH_HEADER];
  const presented = Array.isArray(h) ? h[0] : typeof h === "string" ? h : "";
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(INTERNAL_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

// 「谁查看了审计」要记, 但**不能每查一次记一次**: 一次排查往往是连续翻页 + 反复改筛选,
// 十几条 audit.view 会把这次排查本身淹掉 —— 正是本文件顶部"不记高频只读调用"那条规矩
// 要防的情形。所以按"查看会话"记: 同一来源在窗口内只留第一条。
//
// key 只用客户端 IP, 不含自报的 viewer: 那是任意长字符串, 进 key 等于让外部输入无界地
// 撑大这个 Map。已知代价: 同一 NAT 后两个人先后查看, 第二个人不会另起一条 —— 但口令本来
// 就是共享的, 本系统本就分不出个体(所以才把 actorKnown 记成 false)。
const AUDIT_VIEW_WINDOW_MS = Number(process.env.AUDIT_VIEW_AUDIT_WINDOW_MS ?? 10 * 60_000);
const lastAuditViewAt = new Map();

/** 该来源是否应记一条 audit.view(并顺手登记本次时间) */
function shouldAuditView(ip) {
  const now = Date.now();
  // 顺带清扫过期项: 查看审计是低频操作, 无需独立定时器
  for (const [k, t] of lastAuditViewAt) if (now - t > AUDIT_VIEW_WINDOW_MS) lastAuditViewAt.delete(k);
  const prev = lastAuditViewAt.get(ip);
  if (prev != null && now - prev < AUDIT_VIEW_WINDOW_MS) return false;
  lastAuditViewAt.set(ip, now);
  return true;
}

// 允许的浏览器来源(收紧 CORS; 默认只允许本机开发源)。
// 生产应通过 ALLOWED_ORIGINS 显式配置对外域名, 逗号分隔。
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
function allowOrigin(origin) {
  if (!origin) return true; // 非浏览器调用(服务端/命令行)无 Origin 头
  if (ALLOWED_ORIGINS.length === 0) return true; // 未配置 => 保持开发可用
  return ALLOWED_ORIGINS.includes(origin);
}

const API_KEY = process.env.LIVEKIT_API_KEY ?? "devkey";
const API_SECRET = process.env.LIVEKIT_API_SECRET ?? "devsecret_please_change_in_production";
// 默认 serverUrl (HTTPS 客户端): 经 wss 代理终结 TLS
//
// ⚠ LIVEKIT_URL / LIVEKIT_INSECURE_URL 只给**浏览器**用(是 /api/token 响应里的 serverUrl)，
// 必须是客户端可达的地址; 本服务自己调 LiveKit API 走 LIVEKIT_API_URL。
// 容器化之前两者必然同值，所以历史上只有一个变量; 现在混用会定向失败 ——
// 浏览器拿到 ws://livekit:18880 这种容器内名字根本连不通，而服务端拿宿主机 IP 则可能
// 绕一圈出容器。症状是「入会失败」或「房间状态接口超时」，而 /health 一切正常。
// 三个 URL 都用 `||` 而不是 `??`: 写 `LIVEKIT_URL=`(清空某项的常见写法)在 `??` 下是
// 合法的非空回退条件，于是 serverUrl 会变成空串 —— 客户端表现为"入会失败"且日志无异常。
// 容器编排里"变量存在但留空"更是常态(compose 的 ${VAR:-} 就产生空串)。
const LIVEKIT_URL = process.env.LIVEKIT_URL || "ws://localhost:18880";
// 明文 ws serverUrl (免 CA 隧道客户端): 请求带 X-Livekit-Insecure: 1 时返回。
// 兜底默认值里的 IP 是死值, 本机局域网 IP 漂移后必须同步改这里或用 LIVEKIT_INSECURE_URL
// 覆盖(infra/app/.env) —— 否则远端客户端拿到一个连不上/连到别人机器的地址(见 .trae/rules/project_rules.md)。
const LIVEKIT_INSECURE_URL =
  process.env.LIVEKIT_INSECURE_URL || "ws://192.0.38.73:18880";
// 服务端调用 RoomServiceClient 的地址。未配置时回退 LIVEKIT_URL，
// 这样宿主机部署(两者本来就相同)无需新增配置。
const LIVEKIT_API_URL =
  (process.env.LIVEKIT_API_URL ?? "").trim() || LIVEKIT_URL;

// ---- 特权接口鉴权: 验签 join token(LiveKit AccessToken) 取代 body 自报 caller ----
// join token 的 payload 本来就带着 identity 与 video grant, 用本服务自持的
// API_SECRET 即可验签 —— LiveKit 服务端也是这么验的, 不引入额外信任锚。
// 返回 { identity, room, admin }; 验签失败/过期返回 null。
const tokenVerifier = new TokenVerifier(API_KEY, API_SECRET);

/**
 * 验签 join token 并返回 { identity, room, admin } 或 null(验签失败/过期/无 Bearer)。
 * 不校验"令牌房间是否等于本次操作的房间" —— 那是 verifyJoinToken 的职责。
 * 单独拆出来是为了给只读接口做审计归属: 读转写不需要房间匹配(本来就要按 query 里的
 * room/meetingId 取数), 但审计仍然需要知道是谁在读。
 */
async function readIdentity(req) {
  const h = String(req.headers.authorization ?? "");
  if (!h.startsWith("Bearer ")) return null;
  try {
    const grants = await tokenVerifier.verify(h.slice(7).trim());
    const v = grants.video ?? {};
    // 实测 livekit-server-sdk 2.18: verify() 返回体里 identity 在 JWT 的 sub 字段,
    // 没有 grants.identity —— 写错这里会让全部特权接口静默 401。
    const identity = grants.sub ?? grants.identity ?? "";
    if (!identity) return null;
    return { identity, room: v.room ?? "", admin: v.roomAdmin === true };
  } catch {
    return null;
  }
}

// 返回 { identity, room, admin }; 验签失败/过期/跨房 一律 null。
async function verifyJoinToken(req, room) {
  const id = await readIdentity(req);
  return id && id.room === room ? id : null; // 跨房 token 不通用
}

// ===========================================================================
// 入会准入(邀请凭证 + 房间可见性)
//
// 为什么要有这一段: /api/token 此前对任何人裸签 `{room, identity}` —— 门槛只是"知道房间名"。
// 而房间名曾经随纪要列表一起下发给全体登录用户(见 shapeMinuteRow 的 roomName 收口), 于是
// "任何同事都能走进别人的会议室"是可达的。本段把签发从"知道门票"改成"证明有权进"。
//
// 四种合法来路(顺序即优先级, 见 admissionOfJoin):
//   内部令牌旁路 → 已在会中续期 → 主持人邀请凭证 → 该场 vis=full → 未建档房间+可信身份
//   (未开过场的房间, 邀请凭证只有邀请人本人的**验签身份**能用来开局 —— 开局权收归创建者)
// ===========================================================================

// 邀请凭证的签名密钥: 默认复用 API_SECRET(LiveKit 服务端那对), 允许独立轮换。
// 刻意留空兜底而不 fail-closed 报错: 与 INTERNAL_TOKEN 一致 —— 未配置时退回本机开发。
const INVITE_SECRET = (process.env.INVITE_SECRET ?? "").trim() || API_SECRET;
const INVITE_TTL_SEC = clampNum(process.env.INVITE_TTL_SEC, 12 * 3600, 60, 7 * 24 * 3600);

/** 数值型 env 的安全解析: 未配/空/非法一律取默认, 越界钳到边界。
 *  ⚠ 不能写成 Number(String(raw ?? "").trim()) 后直接判 finite —— Number("") 是 **0** 而不是
 *  NaN, "没配置"会被静默钳到 min(2026-11-04 实发: INVITE_TTL_SEC 未配的现网拿到的默认值
 *  不是 12h 而是 60s, 主持人发出去超过一分钟的邀请链接全部 403, 表现为"链接时好时坏")。 */
function clampNum(raw, dflt, min, max) {
  const s = String(raw ?? "").trim();
  if (!s) return dflt;
  const n = Number(s);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * 签一枚房间级邀请凭证: `<base64url(json)>.<hmac>`。
 *
 * 为什么不用 LiveKit AccessToken 承载邀请: 那把令牌本身就够连进房间, 一旦被转发/落进
 * 聊天记录就是"免登录直入"; 而本凭证只能换回一枚**按受邀人身份签发**的令牌, 谁用都能
 * 在审计里看到是谁(门户验签身份), 且 TTL 独立可控。
 * 为什么是无状态自签而非内存句柄: 邀请链接要经微信/邮件在**服务重启后**仍然可用,
 * 内存表(portalSessions)撑不过重启, 而"重启后同事点不开主持人上午发的链接"会被当成事故。
 * 为什么不是"一次性": 主持人复制一次链接往往发给整组人, 单次消费会把功能做成逐个私发。
 * 因此语义是**短时、房间级、可复用**, 撤销只能靠过期或换密钥。
 */
function issueInvite(room, inviter) {
  const payload = Buffer.from(
    JSON.stringify({
      r: String(room).slice(0, 128),
      i: String(inviter ?? "").slice(0, 128),
      e: Math.floor(Date.now() / 1000) + INVITE_TTL_SEC,
      n: randomBytes(8).toString("hex"),
    })
  ).toString("base64url");
  const sig = createHmac("sha256", INVITE_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

/**
 * 验签邀请凭证并核对房间。返回 { inviter, expiresAt } 或 null(格式错/签名不符/过期/跨房)。
 * 签名比较走常数时间: 这里比对的是攻击者可任意构造的字符串, 用 === 会把"逐字节猜签名"
 * 变成一条可行的旁路(虽然 HMAC 实际不可行, 但成本只是一个 timingSafeEqual)。
 */
function verifyInvite(token, room) {
  const t = String(token ?? "").trim();
  const dot = t.lastIndexOf(".");
  if (dot <= 0 || dot === t.length - 1) return null;
  const payload = t.slice(0, dot);
  const sig = t.slice(dot + 1);
  const want = createHmac("sha256", INVITE_SECRET).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let body;
  try {
    body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  if (String(body.r ?? "") !== String(room ?? "")) return null; // 跨房不通用
  const exp = Number(body.e);
  if (!Number.isFinite(exp) || exp * 1000 <= Date.now()) return null;
  return { inviter: String(body.i ?? ""), expiresAt: exp * 1000 };
}

/**
 * 问 gateway: 这个房间对这个人是什么可见性。
 * 三种状态必须分开, 因为降级方向不同:
 *   ok          正常裁决
 *   unavailable 台账根本不可用(DB 挂 / 本机 DB_ENABLED=false 内存模式)
 *   error       其它(4xx 等, 说明调用本身有问题)
 *
 * unavailable 时的取舍(重要): **降级为"要求可信身份"而非一律拒绝**。
 * 一律拒绝的后果是"数据库抖一下, 全公司开不了会" —— 本系统对持久层故障的既有口径一直是
 * 降级不阻断(正文生成失败留 pending 兜底、审计落库失败只记 error)。而放开的那一步是有底线的:
 * 仍然要求门户验签身份或邀请凭证, 匿名裸签在任何分支下都过不去。
 * 每次降级都打 warn + 记审计, 使"准入被跳过"这件事在日志里看得见。
 *
 * 第三个参数是**归属钥匙**(而不是位置化的 meetingId), 因为读/删录音还需要第二个钥匙 `atMs`:
 *   meetingId  这条录音/这场会议明确归属的场次 —— 有它就按它判, 不再猜"最新一场"
 *   atMs       这条录音的起录时刻, 只在 meetingId 缺席(孤儿行)时参与选场
 * 入会路径两个都不带, 判的还是"该房间最新一场", 行为逐字不变(选场规则的改动理由见 store)。
 */
async function roomAccessOf(room, actor, { meetingId = null, atMs = null } = {}) {
  const qs = platformQs(actor, new URLSearchParams(), {
    room,
    meetingId: meetingId ?? undefined,
    atMs: atMs ?? undefined,
  });
  try {
    const r = await gwPlatform(`/room-access?${qs.toString()}`, { timeout: 5000 });
    if (r.status === 200 && r.data && typeof r.data === "object") return { state: "ok", access: r.data };
    if (r.status === 503) return { state: "unavailable" };
    return { state: "error", status: r.status, error: String(r.data?.error ?? "") };
  } catch (e) {
    console.warn(`[admission] room-access 查询异常 room=${room}: ${e.message}`);
    return { state: "unavailable", error: e.message };
  }
}

/**
 * 入会准入的**旁路**判定: 只有真正出示了正确 INTERNAL_TOKEN 才算。
 *
 * 刻意不复用上面的 internalOk —— 那个函数在 INTERNAL_TOKEN 未配置时返回 true(本机开发
 * 便利), 而这条旁路若继承该默认, 后果是"漏配一个环境变量的生产服务器, 入会准入静默退回
 * 人人可裸签", 且症状是"一切正常"。准入相关的开关一律 fail-closed。
 */
function internalBearerOk(req) {
  if (!INTERNAL_TOKEN) return false;
  const h = req.headers[AUTH_HEADER];
  const presented = Array.isArray(h) ? h[0] : typeof h === "string" ? h : "";
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(INTERNAL_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * 散会锁: 这间房的会已经结束 => 拒绝再入, 凭证未过期也不行。
 *
 * 邀请凭证/名单资格/join token 只证明"曾被允许进这场会", 不证明"这场会还开着" ——
 * 散会后凭证常仍在有效期内, 放它进去就是 LiveKit 重建房间 + gateway 开新场次
 * (未命名会议脏数据, 2026-10-21 实发两例)。
 *
 * 两级证据, 顺序即成本顺序(台账便宜, LiveKit 查询只在台账说"已结束"后才付):
 *   1) 台账最新一场在开(active=true)      => 速通放行;
 *   2) 台账最新一场已结束(active=false)   => 再看房间本体分辨两种"ended":
 *        - 房间还在且元数据没写 ended: 全员音频链路瞬断触发的 endMeeting 也会把行标成
 *          ended, 但 10s 宽限内的重连是「续场」而非散会(见 gateway roomLastEmptyAt /
 *          store._meetingForJoin, 重连会把行翻回 active) —— 放行, 由后续开轮裁决;
 *        - 房间还在且 ended=true(主持人点结束/主持人离会强散, 见 forceEndMeeting):
 *          落锁 —— 房间销毁延迟窗口(ROOM_DELETE_DELAY_MS)内就靠它拦;
 *        - 房间已不在(empty_timeout 回收/延迟销毁): 落锁 —— 防 LiveKit 按同名重建。
 * 台账不可用(acc.state != "ok")时保持既有的降级放行方向, 不在此加码。
 *
 * @param {Awaited<ReturnType<roomAccessOf>>} acc 调用方已取好的台账查询结果(免重查)
 */
async function endedGateOf(room, acc) {
  if (acc.state !== "ok") return null;
  const a = acc.access ?? {};
  if (!a.found || a.active !== false) return null;
  const meta = await readRoomMeta(
    new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET),
    room
  ).catch(() => null);
  if (meta && meta.ended !== true) return null;
  return {
    ok: false,
    status: 403,
    error: "该会议已结束(主持人已离会), 不能再加入; 请到纪要库回看, 或重新发起一场会议",
  };
}

/**
 * 「这个请求能不能进这间房」的唯一裁决。返回 { ok, via, identity } 或 { ok:false, status, error }。
 *
 * 顺序即优先级, internal 之外的所有来路先过散会锁(endedGateOf, 台账故障时它放行,
 * 故障不影响这三类人的既有来路):
 *   internal  内网脚本/发布探针/回归用例(须显式带 INTERNAL_TOKEN) —— 唯一免检的来路
 *   renew     已经在会中(手里握着本房间的合法 join token) —— 刷新、断线重连、令牌到期续签
 *   invite    主持人邀请凭证有效(台账查无此房时, 开局权只属于邀请人本人的验签身份,
 *             见 invite 分支内注释)
 * 之后才问台账(vis 判定; 散会锁已经问过一次, 这里是重复查询的由来 —— 换取锁与
 * vis 解耦):
 *   member    该场对本人的 vis=full(主持人 / 名单内 / 已授权 / 公开 / 管理员)
 *   new       那间房**从来没有过场次**(台账里查无此房) => 放行, 但**要求可信身份**
 *   degraded  台账不可用 => 降级为"要求可信身份"(理由见 roomAccessOf)
 *
 * ⚠ "没有档案"绝不等于"可以进": 会议在散会前常常**还没有 Minute 行**(建档只发生在平台
 *   发起或散会生成时), 此时 vis 无从计算。若把它当成 new 放行, 就等于"任何登录用户知道
 *   房间名就能闯进正在开的会" —— 正是本轮收紧要堵的那个洞。
 *   因此 new 只认 `found === false`: **台账里存在这个房间的任意场次**(哪怕已 ended 且从未
 *   建档)都必须走 vis=full 或邀请凭证。主持人不会被这一支误伤 —— minuteVisExpr 的第一条
 *   人形匹配就是 `m.Host`, 他在未建档的场次上照样拿到 vis=full(走 member)。
 *
 * 身份口径: 除 internal/renew/invite 三种来路外, identity **一律取验签结果**, 不接受请求体
 * 自报 —— 自报身份会把字幕说话人、主持人判定、录制归属全部变成可伪造的。invite 来路的
 * 入会名仍可自报(受邀人未必有门户会话), 但"邀请人本人"的认定只认验签身份, 见 invite 分支。
 */
async function admissionOfJoin(req, { room, bodyIdentity, invite, actor }) {
  if (internalBearerOk(req)) {
    return { ok: true, via: "internal", identity: bodyIdentity || "internal-probe" };
  }

  // 散会锁对 internal 之外的所有来路(renew/invite/member)一并生效:
  // 手里的 join token/邀请凭证只证明"曾被允许进这场会", 不证明"这场会还开着"。
  // 台账查询只做这一次, 结果同时喂给散会锁与后面的 vis 判定。
  const acc = await roomAccessOf(room, actor);
  const gate = await endedGateOf(room, acc);
  if (gate) return gate;

  const renewed = await verifyJoinToken(req, room);
  if (renewed?.identity) return { ok: true, via: "renew", identity: renewed.identity };

  const invited = verifyInvite(invite, room);
  if (invited) {
    const who = actor.viewer || bodyIdentity || "";
    if (!who) return { ok: false, status: 400, error: "邀请链接有效, 但需要一个可识别的入会名称" };
    // 开局权收归邀请人本人: 台账查无此房(found===false)说明这场会**从未开起来**, 而邀请
    // 凭证只证明"被允许参会", 不证明"可以替主持人开局" —— 否则链接被转发后, 先点进去的
    // 受邀人反而成了那场会的主人(2026-11 实发: 主持人还没进场, 房间已被别人开成另一场)。
    // 且"是邀请人"必须以**验签身份**认定(门户快照或 join token): 载荷里的 i 字段人人可解码,
    // 认请求体自报名等于零成本冒充。台账不可用(acc.state != "ok")时无从判断, 沿用既有的
    // 降级放行方向, 不在此加码。
    if (acc.state === "ok" && acc.access?.found === false &&
        (!invited.inviter || actor.viewer !== invited.inviter)) {
      return { ok: false, status: 403, error: "会议还未开始, 请等主持人到场后再加入" };
    }
    return { ok: true, via: "invite", identity: who, inviter: invited.inviter, inviteExp: invited.expiresAt };
  }

  if (!actor.viewer) {
    return {
      ok: false,
      status: 403,
      error: "入会需要门户登录身份或主持人邀请链接; 仅凭会议号或房间名不能进入",
    };
  }

  if (acc.state === "ok") {
    const a = acc.access ?? {};
    // (散会锁已统一判定 —— 台账行是 ended 但房间还在宽限续场窗口的情形, 只有配合
    //  房间元数据才能分辨, 见 endedGateOf 的两级证据。)
    if (a.found && a.vis === "full") return { ok: true, via: "member", identity: actor.viewer };
    if (a.found) {
      // 台账里**有**这个房间 = 那是块有主的场地, 一律要求 vis=full 或邀请凭证。四种情形:
      //   正在开且未建档    vis 恒为 meta(没有名单可比), 但它绝不是"空房间"
      //   已结束且未建档    原主持人重开自己的会 => vis=full(认 m.Host); 旁人 => meta
      //   已建档不开放      meta(普通会) / none(涉密)
      // ⚠ 判据不能只看 minuteExists/active: 实测过"ended 且无 Minute 行"的场次若落到下面
      //   的 new, 就成了"任何人拿历史页里的旧房名都能占住那间房重开一场"。
      // 话术: none 与"查无档案"的场次连"存在这间会议室"都不确认(与 requireReadable 同口径),
      // 只有确有档案的 meta 才承认它存在并指路去要邀请。
      return {
        ok: false,
        status: 403,
        error:
          a.minuteExists && a.vis !== "none"
            ? "该会议未对你开放, 请向主持人索取邀请链接(或请主持人把你加入参会名单)"
            : "无法加入该会议",
      };
    }
    // 走到这里 = 台账里根本没有这个房间名: 全新场地, 可信身份即可开一场。
    return { ok: true, via: "new", identity: actor.viewer };
  }
  if (acc.state === "unavailable") {
    return { ok: true, via: "degraded", identity: actor.viewer };
  }
  console.error(`[admission] room-access 返回异常 room=${room}: HTTP ${acc.status} ${acc.error}`);
  return { ok: false, status: 503, error: "暂时无法校验入会权限, 请稍后重试" };
}

/**
 * 「这个调用方能不能读这间房留下来的录音」。
 *
 * 判据与 admissionOfJoin 同源, 但语义不同, 所以刻意不复用它:
 *   - 不放行 invite: 邀请凭证是"来开会"的授权, 不等于"事后可以反复取这场的音频"。
 *     散会后要听的人应当本来就在参会名单里(生成纪要时会把真实入会者并进去) => vis=full。
 *   - 没有 new 这一支: 有录音说明这间房开过会, 台账里必然有行, 判不出归属就是没权限。
 * 三条来路:
 *   internal  内网脚本/发布探针(回归脚本靠这条继续跑)
 *   token     手里握着**本房间**的有效 join token —— 本场成员(含刚散会还没过期的人),
 *             这一条只是本地验签, 不打内网, 所以会中每 5s 轮询列表不会变成每 5s 查一次库
 *   member    台账里该场对本人 vis=full(主持人 / 名单内 / 已授权 / 公开会 / 管理员)
 * 台账不可用时**放行**, 与入会侧同一个降级方向(宁可少挡, 别把本场成员关在门外)。
 *
 * ⚠ 第三参数 `owner`(recordingOwnerOf 的产物)是**这条录音自己的归属**, 判 member 那一档时
 *   必须带着它。只按房间问台账 = 拿"这间房最新一场"的归属裁决一条更早的录音, 而房间名会被
 *   复用: 已实测到的事故是主持人散会后 26 秒重进同一个房间(自动起录 → 那一路的 MeetingId
 *   只能留空, 一分钟后的新场次 Host 为空), 于是她**自己那场**的第二段录音被判给那个空场次
 *   → vis=meta → 403, 而同页正文(按 Minute Code 归到她自己那场)读得好好的。
 *   口径应当是"页面上把这条录音画进哪一场的时间轴, 就按那一场判权" —— 传 meetingId/atMs
 *   给台账正是为了这一条(选场谓词与画时间轴用的同一条, 见 sqlServerStore.getRoomAccess)。
 *   列表接口(/api/recordings?room=)没有"某一条"可言, 传空 owner, 维持按房间判。
 */
async function mayReadRoomMedia(req, room, actor, owner = {}) {
  const r = String(room ?? "").trim();
  if (!r) return false;
  if (internalBearerOk(req)) return true;
  if (await verifyJoinToken(req, r)) return true;
  if (!actor.viewer) return false;
  const acc = await roomAccessOf(r, actor, { meetingId: owner.meetingId ?? null, atMs: owner.atMs ?? null });
  if (acc.state === "unavailable") return true;
  if (acc.state !== "ok") {
    console.error(`[recording] room-access 返回异常 room=${r}: HTTP ${acc.status} ${acc.error}`);
    return false;
  }
  return (acc.access?.vis ?? "") === "full";
}

/**
 * 按录音 id 反查它**真正属于哪一场**(egress-ctl 的内部元数据接口, 不含签名地址)。
 *
 * 为什么不能拿调用方 query 里的 ?room= 当判据: 试听/删除都是按 id 操作的, 攻击者把 id
 * 配上一个自己有权限的房名, 就能借那道权限签走(甚至删掉)别人那场的音频。也不能从
 * filePath 里的目录名反推 —— 那是 safeRoomName 洗过的(连字符/大小写/中文都被改写),
 * 映射不是一一对应的。
 *
 * meetingId / atMs 一并带出是给判权用的(试听与删除都要): 房间名会被复用, 同名房间上一场
 * 可能是另一个主持人, 只按房间判就留了口子(而且会把本人早场次的录音算给后来那个空场次)。
 * 有 meetingId 就按那一场判; 为 NULL(孤儿行)时只能拿 atMs 去问台账"这条录音落在哪一场的
 * 时间窗里" —— 两处都必须与"页面上把它画进哪一场"同源, 否则就是"看得见听不见"。
 *
 * @returns {Promise<{room:string,meetingId:number|null,atMs:number|null,operator:string|null}|{status:number,error:string}>}
 */
async function recordingOwnerOf(id) {
  let r;
  try {
    r = await gwFetch(`${EGRESS_CTL_HTTP}/api/recordings/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    return { status: 502, error: `录制服务不可用: ${e.message}` };
  }
  const data = await r.json().catch(() => null);
  if (r.status === 404) return { status: 404, error: "录音不存在" };
  if (!r.ok) return { status: 502, error: `录制服务返回 HTTP ${r.status}` };
  const room = String(data?.recording?.roomName ?? "").trim();
  // 查不到归属就一律不发地址: 宁可让调用方看到"读不到", 也不能默认放行。
  // 真出现这种行说明库里有孤儿数据(录音行没有房间), 那是数据问题, 该在这里暴露出来。
  if (!room) return { status: 409, error: "该录音缺少房间归属, 无法校验播放权限" };
  const mid = Number(data?.recording?.meetingId);
  // 起录时刻: meetingId 为 NULL 的孤儿行靠它反查"这条录音落在哪一场的场次时间窗里"
  // (见 mayReadRoomMedia 的 ⚠)。取不到就是 null, 由台账退回按房间最新一场判。
  const started = Date.parse(String(data?.recording?.startedAt ?? ""));
  return {
    room,
    meetingId: Number.isFinite(mid) && mid > 0 ? mid : null,
    atMs: Number.isFinite(started) ? started : null,
    // 录制发起人: 由服务端在启动录制时按**验签后的身份**写入(见 /api/recording/start 与
    // 转写开关联动那两条路), 浏览器改不了。没有场次的录音只能靠它认归属, 见下面。
    operator: String(data?.recording?.operator ?? "").trim() || null,
  };
}

/**
 * 「这个调用方能不能**删**这条录音」。门槛以 mayReadRoomMedia 的 vis=full 为底
 * (该场主持人 / 参会名单内 / 公开会 / 被授权者 / 门户超管), 差异有三处, 都是刻意的:
 *   1) 台账不可用时**拒绝并回 503**, 不像读路径那样降级放行。读路径降级是为了"别把本场
 *      成员锁在自己刚开的会外面"; 删除不可恢复, 拿"库查不到"当放行理由两边都站不住。
 *   2) 台账答不出归属时回落到录音行自己的 Operator(见下), 而不是直接拒。
 *   3) **认授权的等级**: vis=full 若只是靠一份只读授权成立, 这里拒绝(见下面 FullBy 那段)。
 *      读路径不分级是合理的(给了读就能读), 删除分的是"外人能毁掉这份档案吗"。
 *
 * ⚠ vis=full 比 /api/meetings/delete 的"仅该场主持人"**宽**, 这是一条已知的不对称:
 *   同场成员现在能删走本场录音, 却删不掉那场会议。是用户明确拍的口径(2026-10), 不是漏改。
 *   带来的实际后果有两个, 换人时容易被忘掉:
 *     - isAdmin(即 ADMIN_IDENTITIES 名单里的人, 或登录号为 admin 的超级管理员账号)可以删任意一场的录音;
 *     - Visibility='open' 的会让**任何有身份的人**都能删。
 *   要收回主持人口径: 把下面那次判定从"看 vis"改成"看同一份 access 里的 isHost"即可
 *   (isHost 与 vis 同源于 personMatch, 见 sqlServerStore.getRoomAccess)。
 *
 * @param {{room:string,meetingId:number|null,operator:string|null}} owner recordingOwnerOf 的结果
 * @returns {Promise<{ok:true}|{ok:false,status:number,error:string}>}
 */
async function mayDeleteRoomMedia(req, owner, actor) {
  if (internalBearerOk(req)) return { ok: true };
  // 到这一步还没有 viewer 的, 上面就该被 401 挡下; 这里再兜一次, 不给"空串比中空 host"的机会。
  if (!actor.viewer) return { ok: false, status: 401, error: "需要可识别的身份才能删除录音" };
  const acc = await roomAccessOf(owner.room, actor, { meetingId: owner.meetingId, atMs: owner.atMs });
  if (acc.state === "unavailable") {
    return { ok: false, status: 503, error: "权限台账暂不可用，为避免误删本次删除未执行，请稍后重试" };
  }
  if (acc.state !== "ok") {
    console.error(`[recording] room-access 返回异常 room=${owner.room}: HTTP ${acc.status} ${acc.error}`);
    return { ok: false, status: 502, error: "权限校验失败，本次删除未执行" };
  }
  if (acc.access?.found) {
    if (acc.access.vis !== "full") {
      return { ok: false, status: 403, error: "只有本场成员(主持人或参会名单内)可以删除本场录音" };
    }
    // vis=full 有五条来路(见 gateway 的 FullBy), 其中**只有 'grant' 这一条是外人**:
    // 拿一份只读查阅权的人能读正文、能下载附件, 却绝不该能删掉那场录音 —— 删除不可恢复,
    // 而"我只被给了读"与"我能毁掉这份档案"之间的距离, 比 vis 这一列看起来大得多。
    // 此前判据只看 vis, 所以给同事开一份只读, 同事就把整场录音删了(本次一并收口)。
    // 'write' 授权放行删除是既定口径的边界: 读写=能改这份稿子, 与毁掉它仍是两件事,
    // 但它是申请单/授权页上明确写着的"可修订", 且发放人随时能收回, 故维持现状不额外收紧。
    if (acc.access.fullBy === "grant" && acc.access.grantLevel !== "write") {
      return { ok: false, status: 403, error: "你拿到的是本篇的只读查阅权，不能删除本场录音" };
    }
    return { ok: true };
  }
  // 台账里查不到这一场 —— 两种真实来源: 走运维口子手工起的录音从未注册 Meeting 场次,
  // 或场次已被删。这时唯一还能指向某个具体人的可信数据就是 Operator(服务端写的),
  // 拿它兜一层, 否则"没开 AI 转写的会"就永远删不掉自己的录音(只剩等保留策略清理)。
  // 注意这只在台账**答不出**时启用; 台账说"有这场而你 vis≠full"时绝不回落到这里。
  if (owner.operator && owner.operator === actor.viewer) return { ok: true };
  return { ok: false, status: 403, error: "无法确认你是本场录音的发起人，删除未执行" };
}

/**
 * 删除录音的公共把关(单条与批量都走这里)。**返回 true 表示已经写好拒绝响应, 调用方必须
 * 立即停止; 返回 false 表示放行。**
 *
 * ⚠ 返回值必须是自造的布尔, 绝不能图省事写成 `return send(...)` 再把调用方的真值判断当闸门:
 *   本文件里每个 `send` 都是**无返回值**的箭头函数, `return send(403, ...)` 交出去的是
 *   undefined —— 于是 `const denied = await deny(); if (denied) return;` 永远不成立,
 *   403 响应发完之后**照旧往下删**。这条已经真实发生过(非主持人的删除请求回了 403
 *   却把录音删掉了), 而它极难从响应状态码上看出来: 调用方拿到的就是 403。
 *
 * 两步的顺序是"先会中、后权限": 会议还活着时删除**对任何人**都不该发生, 这条规则与身份
 * 无关, 所以先答它; 而且两个分支都回 403, 换过来也不会给调用方多透一个可枚举的信号。
 *
 * 拒绝要落审计(与读路径的拒绝相反, 那边刻意只打日志): 删除被拒是"有人试图毁掉内容"的
 * 事实, 频次又远低于轮询, 不会把审计表埋掉。真删成时的那条由调用方在转发后补记。
 *
 * @param {(code:number,obj:object)=>void} send
 * @param {{live?:Map<string,any>,access?:Map<string,any>}} [cache] 批量删除时跨条复用的
 *   两份查询结果(见下): 一次删 20 条同场录音不该打 20 次 LiveKit 与 20 次台账。
 * @returns {Promise<boolean>} true = 已拒绝(响应已发出)
 */
async function denyRecordingDelete(req, owner, actor, send, action, target, cache = {}) {
  const liveCache = cache.live ?? new Map();
  const accCache = cache.access ?? new Map();
  let meta;
  if (liveCache.has(owner.room)) {
    meta = liveCache.get(owner.room);
  } else {
    try {
      meta = await readRoomMeta(new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET), owner.room);
    } catch (e) {
      // LiveKit 不可达**不能**当成"房间已消失"而放行 —— 那样断一次网就开一道门(与旧版一致回 409)
      send(409, { error: `校验失败: ${e.message}` });
      return true;
    }
    liveCache.set(owner.room, meta);
  }
  if (meta) {
    send(403, { error: "会议进行中不允许删除本场录音，请在会议结束后到历史页处理" });
    return true;
  }

  // 缓存键带上 at: 两条 meetingId 都为 NULL 的孤儿录音若落在**不同**场次的时间窗里
  // (同房间连开两场时常见), 裁决就是两回事, 不能复用第一次的结果。
  const accKey = `${owner.room}|${owner.meetingId ?? ""}|${owner.atMs ?? ""}`;
  let verdict = accCache.get(accKey);
  if (!verdict) {
    verdict = await mayDeleteRoomMedia(req, owner, actor);
    accCache.set(accKey, verdict);
  }
  if (verdict.ok) return false;
  audit(req, {
    action,
    room: owner.room,
    target,
    detail: `拒绝: ${verdict.error}`,
    result: "denied",
    actor: actor.viewer,
    actorKnown: Boolean(actor.viewer),
  });
  send(verdict.status, { error: verdict.error });
  return true;
}


/** 取 LiveKit 房间 metadata(解析失败按空对象); 房间不存在返回 null */
async function readRoomMeta(rsc, room) {
  const rooms = await rsc.listRooms([room]);
  if (!rooms.length) return null;
  try { return JSON.parse(rooms[0].metadata || "{}"); } catch { return {}; }
}

// 房内参与者里混着"机器": 录一场会时 LiveKit 会以 kind=EGRESS 的身份(实测
// identity=EG_xxx, grant 带 Hidden+Recorder)把 RoomCompositeEgress 合成器拉进房,
// 且在**全员离开后它还留着收尾** —— 实测 SL-20261021-6f5fd042: 主持人 07:14:27 离房,
// EG_E8sHdDegwTzh 07:14:39 才走, 中间 12s 房里只剩它一个。
// 凡是拿"房里有没有参与者"回答"会不会还在开/还有几个人"的地方都必须先剔掉它,
// 否则主持人刚点完「结束会议」回到创建页, 探测照样答 active=true。
// 判据用服务端按 grant 打的 kind(客户端伪造不了); kind 缺失(旧版 server)时按人处理,
// 退化成修复前的行为, 不会把真人漏掉。SIP 是话机拨进来的人, 算人; INGRESS 是
// 推拉流的媒体进程(它与配对的 SIP 参与者同场), 不算人。
const KIND_INGRESS = 1;
const KIND_EGRESS = 2;
const KIND_AGENT = 4;
const KIND_CONNECTOR = 7;
const KIND_BRIDGE = 8;
const MACHINE_KINDS = new Set([KIND_INGRESS, KIND_EGRESS, KIND_AGENT, KIND_CONNECTOR, KIND_BRIDGE]);
function isHumanParticipant(p) {
  return !MACHINE_KINDS.has(p?.kind);
}

/**
 * 数房间里"在线的真人"(剔除机器合成身份与自己)。
 * 返回 null 表示 LiveKit 查不到 —— 调用方必须按"未知"处理, **不得**把失败当 0 人:
 * 这些调用全部站在"要不要把会议判散"的一侧, 把网络抖动读成空房就是误杀进行中的会
 * (与 confirmHostGone 对 listParticipants 失败同一判据)。
 */
async function countLiveHumans(room, excludeIdentity) {
  if (!room) return null;
  try {
    const parts = await new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET).listParticipants(room);
    return parts.filter((p) => isHumanParticipant(p) && p.identity !== excludeIdentity).length;
  } catch {
    return null;
  }
}

// 签发时决定 roomAdmin: 房间无 host(本次签发者可能是主持人) 或 host 就是本人(主持人重连)
//   => 授予; host 是别人 => 不授予。
// 为何不校验"本人第一个连上 LiveKit": claimHost 发生在 connect 之后, 若以
// listParticipants 为准, 第一个入会者(自己即主持人)也会被判为普通成员, 反而破坏
// 现有流程。真正的仲裁发生在主持人判定(admin ∧ identity === meta.host):
// claimHost 先到先得只认一个, 签发竞态不影响实际权限归属。
//
// 必须带上 "host === identity" 这一支: 主持人刷新页面/断线重连时房间已有 host(=本人),
// 只看"房间有没有 host"会让重连的主持人拿不到 admin, 而 claimHost 又不会覆盖自己
// —— 结果主持人永久失去闭麦/录制/结束会议的能力(实测: 重连后一律 403)。
// 这不会放大权限面: 握着 admin 令牌但 identity !== meta.host 的人, 双条件第二步照样 403。
async function shouldGrantAdmin(rsc, room, identity) {
  const meta = await readRoomMeta(rsc, room);
  return !meta?.host || meta.host === identity;
}

// 结束会议后销毁房间的延迟: 必须 > 前端"会议已结束"提示的展示时长(1.8s),
// 否则 deleteRoom 掐断连接会让全员错过退出提示(房间一销毁, metadata 无法再送达)。
const ROOM_DELETE_DELAY_MS = 5000;
// 主持人控制帧的 data channel topic(前端按 topic 分流, 与聊天帧隔离)
const MODERATE_TOPIC = "lk.moderate";
// 结束会议销毁房间前, 给进行中录制留出的收尾宽限(见 stopRecordingBeforeDeleteRoom)。
// egress stop 后文件落盘通常秒级, 但 MinIO/网络抖动时可能更久 —— 超时则兜底强制销毁
// (此时大概率已在落盘途中, egress_ended webhook 或对账仍会补 completed)。
const RECORDING_SETTLE_TIMEOUT_MS = 15000;
// 录制"进行中"状态集合: 与 egress-ctl 状态机一致(starting/recording/stopping 未完)
const LIVE_RECORDING_STATUSES = new Set(["starting", "recording", "stopping"]);

/**
 * 结束会议(deleteRoom)前, 先停掉该房间进行中的录制并等它收尾, 确保录音必保。
 *
 * 为什么必须: 录制是 RoomCompositeEgress, 绑在房间上。房间销毁会连带掐断 egress,
 * 若文件还没落盘就销毁, 这段录音就永久丢了(对账也只会标 failed)。
 * 现在正常只有"跟随转写开关"的那一路在跑, 但仍走 stop-all 一次停干净:
 * 旧模型(每人一路)留下的多路历史行、以及极端情况下并发留下的 stopping 中之路,
 * 都不能被"只停一路"漏掉 —— 漏掉的那路会随房间销毁永久丢音。
 *
 * 容错: egress-ctl 不可用(404/网络失败/超时)一律不阻塞结束会议 —— 录制收尾有
 * webhook 与对账兜底, 结束会议本身不该因录制服务抖动而失败。
 * @returns {Promise<{hadRecording: boolean, settled: boolean}>}
 */
async function stopRecordingBeforeDeleteRoom(room) {
  const hadRecording = await (async () => {
    try {
      const r = await gwFetch(`${EGRESS_CTL_HTTP}/api/recording/stop-all`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ room }),
        signal: AbortSignal.timeout(6000),
      });
      if (!r.ok && r.status !== 404) {
        const j = await r.json().catch(() => ({}));
        console.warn(`[moderate] 停录制失败(忽略, 依赖 webhook/对账) room=${room}: ${j.error || `HTTP ${r.status}`}`);
        return false;
      }
      // 只要真的停掉了至少一路, 才需要等收尾; stopped=0 说明本来就没有进行中录制
      const j = await r.json().catch(() => ({}));
      return Number(j.stopped ?? 0) > 0;
    } catch (e) {
      console.warn(`[moderate] 停录制请求异常(忽略) room=${room}: ${e.message}`);
      return false;
    }
  })();
  if (!hadRecording) return { hadRecording: false, settled: true };

  // 有录制: 轮询直到收敛为终态或超时。
  const deadline = Date.now() + RECORDING_SETTLE_TIMEOUT_MS;
  for (;;) {
    let live = false;
    try {
      const r = await gwFetch(
        `${EGRESS_CTL_HTTP}/api/recordings?room=${encodeURIComponent(room)}`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (r.ok) {
        const j = await r.json().catch(() => ({}));
        live = (j.recordings || []).some((rec) => LIVE_RECORDING_STATUSES.has(rec.status));
      }
    } catch (e) {
      // 列表不可用: 结束会议已尽力, 兜底超时后放行(不因轮询卡死销毁)
      console.warn(`[moderate] 录制收尾轮询失败(忽略) room=${room}: ${e.message}`);
      break;
    }
    if (!live) return { hadRecording: true, settled: true };
    if (Date.now() >= deadline) {
      console.warn(`[moderate] 录制收尾超时(${RECORDING_SETTLE_TIMEOUT_MS}ms), 兜底销毁房间 room=${room}`);
      return { hadRecording: true, settled: false };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { hadRecording: true, settled: false };
}

/**
 * 强制散会: 元数据 ended=true 广播全员 -> 审计 -> gateway 关场(台账落 ended + 触发
 * 正文生成) -> 延迟(ROOM_DELETE_DELAY_MS)先停录制收尾再销毁房间。
 *
 * 两个入口共用:
 *   1. /api/moderate end:true —— 主持人主动点「结束会议」(reason: host-end);
 *   2. /api/internal/participant-left 的确认分支 —— 主持人离会确认成立后的自动散会
 *      (reason: host-left)。
 *
 * 房间此刻已不存在(readRoomMeta 为 null)时静默返回 false: 离会确认与 empty_timeout
 * 回收、显式结束之间存在天然竞争, 后到者视作「已散会」, 不算错误 —— 内部端点不会
 * 为一个已消失的房间 500, gateway 侧也不会打出误导性的错误日志。
 *
 * @returns {Promise<boolean>} 是否实际执行了广播 + 销毁排程(false=房间本就不在)
 */
async function forceEndMeeting(room, actor, req, { reason = "host-end" } = {}) {
  const rsc = new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET);
  const meta = await readRoomMeta(rsc, room);
  if (meta === null) return false;
  meta.ended = true;
  await rsc.updateRoomMetadata(room, JSON.stringify(meta));
  // 记在广播之后: 元数据写失败(抛异常)时不该留下一条"某人结束了会议"的假记录
  audit(req, {
    action: "meeting.end",
    room,
    actor,
    actorKnown: true,
    detail: reason === "host-left" ? "主持人离会, 会议自动结束" : undefined,
  });
  // 显式关掉持久层里进行中的场次行(fire-and-forget): 探询建的会议行没有链路A
  // (入会从未开转写), 不显式关就要等网关的运行期对账兜底(空闲 600s + 5min 轮询),
  // 用户点了结束、历史页仍会显示"未结束"一刻钟。失败不重试不阻塞 —— 兜底照常。
  // 必须走 gwFetch 而不是手搓 fetch: 这个常量此前写成不存在的 AUDIO_GATEWAY_HTTP,
  // ReferenceError 落在下面的 try 里 -> 被外层 catch 成 409「操作失败」, 于是
  // 紧随其后的 setTimeout 根本没排定 —— 停录制与销毁房间这两步从未执行过。
  gwFetch(`${GATEWAY_HTTP}/meeting/end`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room }),
    signal: AbortSignal.timeout(5000),
  }).catch((e) => console.error(`[moderate] 结束会议关场投递失败 room=${room}: ${e.message}`));
  setTimeout(async () => {
    // 先停掉进行中的录制并等它落盘收尾, 再销毁房间 —— 录制是 RoomCompositeEgress,
    // 绑在房间上, 不先停就销毁会把还没落盘的文件掐断, 这段录音就永久丢了。
    // (内部全容错: 无录制/egress-ctl 不可用都不阻塞结束会议)
    try {
      const r = await stopRecordingBeforeDeleteRoom(room);
      console.log(`[moderate] 结束会议录制收尾: room=${room} hadRecording=${r.hadRecording} settled=${r.settled}`);
    } catch (e) {
      console.warn(`[moderate] 结束会议录制收尾异常(忽略) room=${room}: ${e.message}`);
    }
    try {
      await rsc.deleteRoom(room);
      console.log(`[moderate] ${reason === "host-left" ? "主持人离会自动散会" : actor + " 结束会议"}, 已销毁房间 ${room}`);
    } catch (e) {
      // 房间已被 empty_timeout 回收等场景, 无正确性影响
      console.warn(`[moderate] 销毁房间失败(将由 empty_timeout 回收): ${e.message}`);
    }
  }, ROOM_DELETE_DELAY_MS);
  return true;
}

// 主持人离会确认的防抖表: room -> timer。同一房间接连的 participant_left 只排一次;
// 确认跑完(或确认主持人已回流)即清, 之后的离会事件可再排。
const hostLeftChecks = new Map();
// 触发后先等这么久再核实, 就是为了给"刷新"让路: 页面重载先断线再重进, 内网通常
// 数秒内完成。取 8s(略小于 gateway 的 10s 续场宽限), 兼顾"刷新不被误杀"与"离会尽快散"。
const HOST_LEFT_CONFIRM_MS = Number(process.env.HOST_LEFT_CONFIRM_MS ?? 8000);

/** 确认主持人真的不在会中(而非刷新中的短暂掉线) => forceEndMeeting。见内部端点注释。 */
async function confirmHostGone(room, host, req) {
  hostLeftChecks.delete(room);
  const rsc = new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET);
  const meta = await readRoomMeta(rsc, room).catch(() => null);
  if (meta === null || meta.host !== host || meta.ended === true) return;
  let present = false;
  try {
    const parts = await rsc.listParticipants(room);
    present = parts.some((p) => p.identity === host);
  } catch {
    // 查不到就按"不在"处理? 不 —— 查询失败说明 LiveKit 侧异常, 宁可漏杀(走既有
    // empty_timeout/对账兜底)也不误杀正在开的会。
    return;
  }
  if (present) return;
  console.log(`[host-left] 确认主持人离会 room=${room} host=${host}, 自动散会`);
  await forceEndMeeting(room, host, req, { reason: "host-left" });
}

/**
 * 会议级自动录音: 录音跟随 AI 实时转写开关启停(开转写=开录音, 关转写=停录音)。
 *
 * 为什么做在服务端而不是前端: aiTranscribe 是**会议级**共享状态, 每个客户端都会因
 * RoomMetadataChanged 收到同一个值。联动放前端就得解决"谁的这一次切换才算数"——
 * 全员都会跑一遍 start, 靠 409 去重既刷错误提示、又让最后一个收敛的客户端决定归属。
 * 而开关变更本来就必须经本服务写房间元数据(唯一的收口点), 在这里顺手驱动 egress-ctl
 * 就天然只有一次调用、一个触发人。
 *
 * 权限(只有主持人的开关算数)由调用方判定, 见 /api/room-state 里的 isHost。
 *
 * 容错: 录音起不来**不能**让转写开关失败。转写是主链路(字幕/纪要), 录音是附件;
 * 元数据此刻已经写下去了, 回滚开关只会让"字幕在跑但界面显示没开"更糟。
 * 因此这里只返回结果, 由前端把失败原样 toast 出来。
 *
 * @param {"start"|"stop"} action
 * @returns {Promise<{action:string, ok:boolean, status?:string, error?:string}>}
 */
async function driveRecording({ action, room, operator }) {
  try {
    const r = await gwFetch(`${EGRESS_CTL_HTTP}/api/recording/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // reuseActive: 主持人反复开关转写会重复投递 start; 房间已有在跑的那一路时
      // egress-ctl 复用返回而非 409(否则每开一次都弹一条"已有进行中录制")。
      body: JSON.stringify(action === "start" ? { room, operator, reuseActive: true } : { room }),
      signal: AbortSignal.timeout(20000),
    });
    const d = await r.json().catch(() => ({}));
    // 关转写时本场从没起过录音(egress-ctl 回 404 "没有进行中的录制"): 目标状态本就达成
    if (r.ok || (action === "stop" && r.status === 404)) {
      // reused: egress-ctl 发现房间已有在跑的一路而复用返回(没真起第二路)。
      // 调用方(离会重进补开)据此区分"真起了一路"与"本来就录着", 只给前者写审计。
      return { action, ok: true, status: d.status, reused: d.reused === true };
    }
    return { action, ok: false, error: d?.error || `egress-ctl HTTP ${r.status}` };
  } catch (e) {
    return { action, ok: false, error: e.message };
  }
}

const server = createServer((req, res) => {
  // 错误边界。处理器是 async 函数, 里面任何一处抛错(某个 handler 的 try 没包住、
  // 某个指标埋点写错、某个 await 之外的分支)都会变成**未捕获的 Promise rejection**,
  // 而 node 默认直接退出进程。后果不是"这个请求 500", 而是正在开的所有会议一起失去
  // 签发/主持人/录制控制能力 —— 与"一条畸形 WS 帧打死 gateway"同一类事故。
  // 2026-09-07 加指标时就是在这里踩实的: /metrics 里一个未定义变量, 一次 curl 打崩进程。
  handleRequest(req, res).catch((err) => {
    console.error(`[token] 请求处理异常 ${req.method} ${req.url}: ${err?.stack ?? err}`);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
    }
    res.end(JSON.stringify({ error: "internal error" }));
  });
});

async function handleRequest(req, res) {
  // CORS: 原先固定 "*"。改为仅对白名单来源回显 Origin(同源部署下浏览器不发跨源请求,
  // 白名单为空时保持开发可用)。注意本服务无凭据类 header, 故不需要 Allow-Credentials。
  const origin = req.headers.origin;
  if (origin && allowOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    // Authorization: 特权接口经 Bearer <join token> 验签(见 verifyJoinToken),
    // 浏览器跨源携带该头需要在此显式放行, 否则预检直接失败
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Audit-Token");
  }
  if (req.method === "OPTIONS") {
    res.writeHead(origin && allowOrigin(origin) ? 204 : 403);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  // ---- 存活探针 ----
  // 与 gateway / egress-ctl 的 /health 对齐, 让运维能用同一条探活命令覆盖全部服务
  // (此前本服务没有 /health, status.sh 只能靠 PID + 端口判断进程是否还活着)。
  // 刻意只报"进程在跑", 不做 LLM / LiveKit / 上游连通性检查: 那些依赖挂掉时本服务
  // 仍然健康、仍能签发令牌与转发, 把探针写成 503 会让编排系统重启一个本来没问题的进程。
  // 放在 CORS 之后、鉴权之前: 探针不含业务数据, 且 k8s/kubelet 不会带内部 token。
  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      // 本服务是纯转发方, 没有任何"要加载/要预热"的阶段(不持模型、不持连接池),
      // 因此进程活着 == 就绪, 无需另开 /readyz —— 另开一个把同一件事再说一遍的端点,
      // 只会多一个"两者不一致时该信谁"的悬案。依赖(LLM/LiveKit/gateway)不可达**不**
      // 计入 ready: 那时本服务依旧能签令牌、能转发, 摘掉它只会把局部故障放大成全站不可用。
      ready: true,
      uptimeSec: Math.round(process.uptime()),
      auth: ALLOWED_ORIGINS.length > 0,
      internalAuth: INTERNAL_TOKEN.length > 0,
      llm: Boolean(LLM_API_KEY),
      // 审计查询是否启用(未配 AUDIT_VIEW_TOKEN 即整体禁用) —— 部署后据此确认功能开关
      auditView: AUDIT_VIEW_TOKEN.length > 0,
    }));
    return;
  }

  // ---- Phase 5.4: Prometheus 指标 ----
  // 鉴权自理(不并进主鉴权块): 本服务对浏览器的接口一律零鉴权, 只有这个端点需要内部
  // token —— 见 internalOk 注释。抓取方必须配 x-internal-token, 这是有意的。
  //
  // 只收录**本服务自己**的指标。房间数/参与者/转写条数等属于 gateway 的事实, 那边已经
  // 有 livekit_rooms / livekit_participants / livekit_store_segments_total; 在这里重复
  // 导出等于同一事实两个来源, 二者对不上时没人知道该信哪个。
  if (url.pathname === "/metrics") {
    if (!internalOk(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal token required" }));
      return;
    }
    const mem = process.memoryUsage();
    const out = [];
    const gauge = (name, help, value, labels = "") => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
      out.push(`${name}${labels ? `{${labels}}` : ""} ${num(value)}`);
    };

    gauge("livekit_token_service_up", "Always 1 when this service serves metrics.", 1);
    gauge("livekit_token_service_uptime_seconds", "Process uptime.", process.uptime());
    gauge("livekit_token_service_process_resident_bytes", "Resident set size.", mem.rss);
    gauge("livekit_token_service_heap_used_bytes", "V8 heap currently in use.", mem.heapUsed);

    // 配置开关(0/1): 部署后据此确认功能是否启用, 不必去翻日志或猜 .env。
    // 只报"有没有配", 永不报配了什么 —— 值本身是机密。
    gauge("livekit_token_llm_configured", "1 when LLM_API_KEY is set (qa can run).", LLM_API_KEY ? 1 : 0);
    gauge("livekit_token_audit_view_enabled", "1 when AUDIT_VIEW_TOKEN is set (audit query enabled).", AUDIT_VIEW_TOKEN ? 1 : 0);
    gauge("livekit_token_internal_auth", "1 when INTERNAL_TOKEN is set (/metrics requires it).", INTERNAL_TOKEN ? 1 : 0);
    gauge("livekit_token_cors_restricted", "1 when ALLOWED_ORIGINS is non-empty.", ALLOWED_ORIGINS.length > 0 ? 1 : 0);

    // "最近一次入会"距今多久, 而不是"现在有几场会"。本服务是无状态的转发方,
    // 只有经手令牌签发时才看见会议 —— 用时间差表达活跃度, 既不需要维护房间集合
    // (那会是个无界 Map 且永远不知道什么时候该清), 又能直接写告警规则
    // (超过 N 小时无人入会 = 这套系统大概没在用)。从未发生过时是 0, 由看板自行判读。
    gauge(
      "livekit_token_last_join_timestamp_seconds",
      "Unix time of the most recent successful join-token issue (0 = never).",
      metrics.lastJoinAt ? metrics.lastJoinAt / 1000 : 0
    );
    gauge(
      "livekit_token_last_llm_timestamp_seconds",
      "Unix time of the most recent LLM call (0 = never).",
      metrics.lastLlmAt ? metrics.lastLlmAt / 1000 : 0
    );

    renderCounters(out);
    res.writeHead(200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(out.join("\n") + "\n");
    return;
  }

  // 端点调用计数: 放在鉴权之前, 这样 401/口令错/兜底 404 也计入"被调用过" ——
  // 这些恰恰是排查时最想看的量(例如 401 突增意味着有个前端没带上口令)。
  // 按 status 记 outcome, 标签取值仍是固定枚举(2xx/3xx/4xx/5xx)。
  {
    const ep = ENDPOINT_OF[url.pathname];
    if (ep) {
      const end = res.end.bind(res);
      res.end = ((chunk, ...rest) => {
        const cls = res.statusCode >= 500 ? "5xx" : res.statusCode >= 400 ? "4xx"
          : res.statusCode >= 300 ? "3xx" : "2xx";
        counter("livekit_token_requests_total", {
          help: "Requests per API endpoint, by response class.",
          labels: `endpoint="${ep}",outcome="${cls}"`,
        });
        return end(chunk, ...rest);
      });
    }
  }

  // ---- 会议纪要管理平台(对浏览器的唯一公开面) ----
  // 整段前缀收在一个分发函数里, 而不是铺在 handleRequest 中: 这十九个路由共用同一份
  // 可信身份推导(viewer/isAdmin)、同一套 send/降级口径, 分散写必然出现"某条忘了验签"。
  if (url.pathname === "/api/platform" || url.pathname.startsWith("/api/platform/")) {
    return handlePlatform(req, res, url);
  }

  if (url.pathname === "/api/token" && req.method === "POST") {
    // body: { room: string, identity?: string, invite?: string }
    //   identity 是**候选**显示名, 不是可信输入: 除内网旁路/会中续期/邀请三种来路外,
    //   最终写进令牌的 identity 一律取验签结果(见 admissionOfJoin 的身份口径说明)。
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      payload = {};
    }

    const room = String(payload.room ?? "").trim().slice(0, 128);
    const bodyIdentity = String(payload.identity ?? "").trim().slice(0, 128);
    if (!room) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "room is required" }));
      return;
    }

    // ---- 准入判定: 从"知道房间名就能进"改成"证明有权进才签" ----
    const actor = await platformActor(req);
    const adm = await admissionOfJoin(req, {
      room,
      bodyIdentity,
      invite: payload.invite,
      actor,
    });
    if (!adm.ok) {
      // 拒绝必须留痕: 否则"有人拿脚本猜房间名"与"权限判定误伤真人"在日志里长得一模一样,
      // 出事后既无法定性, 也没法判断该收紧哪一支。
      audit(req, {
        action: "join.deny",
        room,
        actor: bodyIdentity || actor.viewer || null,
        detail: `status=${adm.status}${actor.viewer ? ` viewer=${actor.viewer}` : " anonymous"}`,
        result: "denied",
      });
      console.warn(`[token] 拒绝入会签发 room=${room} via-deny status=${adm.status}`);
      res.writeHead(adm.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: adm.error ?? "无权进入该会议室" }));
      return;
    }

    const identity = String(adm.identity ?? "").trim().slice(0, 128);
    if (!identity) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "identity is required" }));
      return;
    }
    if (adm.via === "degraded") {
      console.warn(`[token] ⚠ 准入降级签发(台账不可用) room=${room} identity=${identity}: 仅校验收了"须可信身份"`);
    }

    // 主持人授予(乐观): 房间无 host => 本次签发即主持人 token(见 shouldGrantAdmin)
    let admin = false;
    try {
      admin = await shouldGrantAdmin(
        new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET),
        room,
        identity
      );
    } catch (e) {
      // 房间状态读不到(服务重启窗口等)时退回"普通成员"; 主持人操作有
      // admin ∧ meta.host 双条件, 少授予只会暂时无法管控, 不会放大权限。
      console.warn(`[token] 读取房间状态失败(退回普通成员签发) room=${room}: ${e.message}`);
    }

    const at = new AccessToken(API_KEY, API_SECRET, {
      identity,
      // Phase 0: 允许订阅/发布音视频与数据
      ttl: "6h",
    });
    at.addGrant({
      room,
      roomJoin: true,
      canPublish: true,
      canPublishData: true,
      canSubscribe: true,
      // canUpdateOwnMetadata: 前端 setAttributes({handRaised/sharingAt}) 依赖,
      // 此前靠 SDK/服务端默认放行, 显式声明避免行为随版本漂移
      canUpdateOwnMetadata: true,
      ...(admin ? { roomAdmin: true } : {}),
    });

    const token = await at.toJwt();
    // 入会即一次会议活动。记在签发成功后: 失败(缺参/房间读不到)不该算活动,
    // 否则"有人拿脚本狂试房间名"会被误记成系统在被人使用。
    metrics.lastJoinAt = Date.now();
    // 「谁进了哪间房、凭什么进的」是本次收紧的核心留痕。
    // renew(会中令牌到期重签)刻意不记: 那是同一个人继续留在房里, 一次 6h TTL 的重签
    // 不该在审计里长得像"有人新入会一次"; 真新入会一定会以 invite/member/new 的身份出现。
    if (adm.via !== "renew") {
      audit(req, {
        action: "join.grant",
        room,
        actor: identity,
        actorKnown: adm.via !== "internal" && adm.via !== "invite",
        detail: `via=${adm.via}${adm.inviter ? ` inviter=${adm.inviter}` : ""}`,
      });
    }
    // 免 CA 隧道(localhost 纯 HTTP)客户端无法用 wss(证书不可信), 由 plain-frontend 转发时
    // 带上 X-Livekit-Insecure: 1, 这里改回明文 ws 直连 LiveKit
    const serverUrl =
      String(req.headers["x-livekit-insecure"] ?? "") === "1"
        ? LIVEKIT_INSECURE_URL
        : LIVEKIT_URL;
    res.writeHead(200, { "Content-Type": "application/json" });
    // 不回传 isHost: UI 上的主持人身份以 /api/room-state 的 claimHost 结果(meta.host)
    // 为准 —— 那才是本轮会议的最终仲裁。签发时的 admin 授予存在并发窗口, 若直接据此
    // 渲染 UI, 会出现"两个客户端都显示自己是主持人、但其中一个操作全被 403"的错觉。
    res.end(JSON.stringify({ token, serverUrl, identity, room }));
    return;
  }

  // ---- 创建页预探测: 房间是否正在开会(GET /api/room-status?room=xxx) ----
  // 前端据此把按钮从「创建会议」切成「加入会议」并显示在场人数, 避免第二、三个
  // 用户对着"创建会议"发懵。无需令牌: 只暴露"是否在开 + 人数", 与视频会议软件的
  // 入会前预检同等量级。人数用 listParticipants 而非 listRooms.numParticipants
  // (v1.9 按房间名过滤查询时该字段虚高, 见下方 room-state 的同款注释)。
  // 人数与 active 都只数**人**(isHumanParticipant): 录制收尾窗口(全员已走、合成器
  // 还在房里落盘)约占 12s, 按"有没有参与者"判会让刚散会的主持人照样看到
  // 「你有一场进行中的会议」横幅, 点进去又被准入闸 403。
  if (url.pathname === "/api/room-status" && req.method === "GET") {
    const room = String(url.searchParams.get("room") ?? "").trim();
    let active = false;
    let participants = 0;
    if (room) {
      try {
        const rsc = new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET);
        if ((await rsc.listRooms([room])).length) {
          participants = (await rsc.listParticipants(room)).filter(isHumanParticipant).length;
          active = participants > 0;
        }
      } catch (e) {
        // 查不到按"没在开"处理: 最坏情况只是按钮文案没切换, 不阻塞入会
        console.warn(`[room-status] 查询失败 room=${room}: ${e.message}`);
      }
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ active, participants }));
    return;
  }

  // ---- 会议共享状态(房间级, 经 LiveKit 房间元数据广播全员) ----
  // body 支持部分更新: { room, aiTranscribe?: bool, asrModel?: string, claimHost?: identity }
  //   claimHost: 主持人声明, 先到先得(房间已有 host 则不覆盖; 台账已落主时以台账
  //   为权威, 声明者不符会被拒绝 —— 见下方 claimHost 分支的台账仲裁)。
  //   必须验签 join token 且 token identity === claimHost: 此前任何人都能把 host 声明成
  //   任意名字(冒名顶替主持人只需先抢注), 现在只能代表自己声明。
  //   aiTranscribe: 除写元数据外还**驱动本场录音自动启停**(true=开录, false=停录),
  //   但该联动只认主持人 —— 见下方 driveRecording 的双条件判定。
  // 房间内所有客户端通过 RoomEvent.RoomMetadataChanged 实时同步(含之后入会者)。
  if (url.pathname === "/api/room-state" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }
    const room = String(payload.room ?? "").trim();
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (!room) return send(400, { error: "room is required" });
    // 写会议共享状态需要有效的本房 join token(状态广播影响全员)
    const auth = await verifyJoinToken(req, room);
    if (!auth) return send(401, { error: "需要有效的会议令牌" });
    if (payload.claimHost !== undefined && String(payload.claimHost).trim() !== auth.identity) {
      return send(403, { error: "只能以本人身份声明主持人" });
    }
    try {
      const rsc = new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET);
      // 读取现有元数据并合并(避免各字段互相覆盖)
      const rooms = await rsc.listRooms([room]);
      if (!rooms.length) return send(409, { error: "房间不存在(可能已无人)" });
      let meta = {};
      try { meta = JSON.parse(rooms[0].metadata || "{}"); } catch { meta = {}; }
      // ---- 新一轮会议判定 ----
      // 只在「入会请求」(带 seed/claimHost) 上判定: 会中改开关的请求也走这个接口,
      // 若也参与判定会把刚设的状态当场清掉。
      //
      // 判据不能只看 meta.ended —— 那份标记只有主持人点「结束会议」才会写。
      // 全员直接关页面/离开时, 房间要等 empty_timeout(300s) 才销毁, 期间元数据整份留在
      // 房里; 重开同名会议就被当成同一场继续, 于是上一场的 aiTranscribe/spkVoiceprint
      // 直接透进新会议(症状: 新建会议 AI 转写默认就是开的, 与前端 useState(false) 相反)。
      //
      // 「房内是否还有别人」用 listParticipants 判定。注意**不能**用
      // listRooms()[0].numParticipants: 实测 LiveKit v1.9 在按房间名过滤查询时该字段
      // 恒为 0(连接 800ms 后仍为 0), 拿它判空会让每次入会都误判成新一轮, 把别人刚设的
      // 会议级开关冲掉。listParticipants 则准确, 且本端已计入(故比对 identity 排除自己),
      // 并且只数**人**(isHumanParticipant): 开着录制的场次房里恒有 EG_* 合成器陪住,
      // 不剔掉它则"只剩自己"永远为假, 下面 resetSwitches 这条兜底形同虚设。
      //
      // 两个判据分开是因为代价不同(都源自下面向 gateway 的"开轮裁决"探询):
      //   openedNew      —— store 判定"确实开了新轮"。据此清 meta.ended/host 并重置
      //                     sessionStart(录音列表的本轮分界); 绝不能只看「房内只剩自己」
      //                     就当新轮 —— 单人会议中途刷新会把分界推到刷新时刻, 反而过滤
      //                     掉本场更早的录音。
      //   resetSwitches  —— 额外接受「房内只剩自己」。会议级开关属易失的会中偏好, 代价只是
      //                     单人刷新后需重新点一次开, 换来不再泄漏上一场状态。
      const isJoin = Boolean(payload.seed || payload.claimHost);
      let aloneInRoom = false;
      // LiveKit 房里的其他活人数(剔除 EG_* 等合成器与自己)。不只用于 aloneInRoom:
      // 下面把它作为 peersLive 交给开轮裁决 —— 链路A 计数只覆盖"浏览器麦直传"的人,
      // 没给麦克风权限/静音入会的人在音频链上是隐形的(2026-11-04 实发: 三人在线但
      // LinkA=0, 安静 6 分钟后第四人入会, 进行中的会被判成新轮, 主持人被入会者顶替),
      // "房里有人"的权威判据只能是 LiveKit。
      let peersLive = 0;
      if (isJoin) {
        const peers = await rsc.listParticipants(room);
        peersLive = peers.filter((p) => isHumanParticipant(p) && p.identity !== auth.identity).length;
        aloneInRoom = peersLive === 0;
      }
      // 房间创建时刻(毫秒): LiveKit 侧的权威值, 元数据被抹/写竞态都影响不到它。
      // 进响应给前端做本轮录音分界。
      const createdAtMs = Number(rooms[0].creationTimeMs ?? 0);
      // ---- 是否新一轮: 问持久层, 不在这里判 ----
      // 宽限期"是否同一场"的判定只长在 gateway 的写路径(链路A 注册/发聊天)上, 读路径
      // (问答/摘要/历史)永远取"该房间最近一场"。AI 转写默认关闭后, 新会议入会不触发任何
      // 写动作, 问答于是整场读到上一场内容(症状: 报告上一场的"93 条发言")。
      // 本服务没有判据: 只能看房间元数据 —— 它会**残留**("没点结束直接离开"时 host
      // 永远留在房里 => 漏判, 残留继续)也会**丢失**(LiveKit 重启 / room-state 并发写
      // 竞态抹掉 host => 误判, 进行中的会议被拦腰切场)。gateway 的 store 同时握有最后
      // 落库时间与房内链路计数, 裁决只能在那里(见其 POST /meeting/new-round 与
      // startNewMeeting)。这里只出两个只有本服务知道的事实:
      //   force —— meta.ended 是用户点过「结束会议」的明确标记, 让 store 无条件开新轮;
      //   否则 —— probe: "房里有我(可能还有别人)入会, 这是续场还是开轮?" 由 store 判。
      // store 回答 openedNew, 下面的元数据变更(清 ended/host、重置 sessionStart、强制
      // 关开关)都只在"真开了新轮"时发生 —— 判成续场(断线重连/刷新)就原样保留, 免得
      // 把重连当重开、把主持人和本轮录音分界弄丢。
      let openedNew = false;
      let newMeetingId = null;
      // 台账权威召集人(仅 isJoin 且 gateway 可达时有值): { host, hostEmployeeId } | null
      let roomHost = null;
      if (isJoin) {
        try {
          const r = await gwFetch(`${GATEWAY_HTTP}/meeting/new-round`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ room, force: Boolean(meta.ended), peersLive }),
            signal: AbortSignal.timeout(5000),
          });
          const j = await r.json().catch(() => ({}));
          if (r.ok) {
            openedNew = j.openedNew === true;
            // 续场也要带 meetingId: 前端问答/历史需以**当前场次**定位, 而不是让服务端
            // 按 room 猜"最新一场"(那会命中 StartedAt 最新但可能 0 条的空场次)。
            if (Number.isFinite(Number(j.meetingId))) newMeetingId = Number(j.meetingId);
            if (j.roomHost && typeof j.roomHost.host === "string" && j.roomHost.host) {
              roomHost = { host: String(j.roomHost.host).slice(0, 128) };
            }
            // 出席台账: 进会即出席(2026-11-11 实发 5 人入会只记 3 人 —— 台账原本只记
            // 发链路A REGISTER 的"开了转写的人", 闭麦/不开转写的人整行缺失)。isJoin
            // 是每个客户端入会必经点且身份已验签, 在这里把人补进台账。
            // fire-and-forget: 台账缺失有 REGISTER/转写兜底, 不该拖住入会响应。
            if (newMeetingId != null) {
              gwFetch(`${GATEWAY_HTTP}/meeting/participant-upsert`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ meetingId: newMeetingId, participant: auth.identity, displayName: auth.identity }),
                signal: AbortSignal.timeout(5000),
              }).catch((e) => console.error(`[room-state] 出席台账投递失败 room=${room}: ${e.message}`));
            }
          } else {
            console.error(`[room-state] 开轮探询失败 room=${room}: HTTP ${r.status} ${JSON.stringify(j).slice(0, 120)}`);
          }
        } catch (e) {
          // gateway 不可达 -> 保守判"续场": 宁可让持久层等第一条转写/聊天按宽限期开轮
          // (症状: 开场几分钟内问答可能读到旧场次), 也绝不在证据缺失时切进行中的会议。
          // meta.ended 是唯一例外: 用户意图明确且不依赖持久层证据, 照常清掉并强制关开关。
          console.error(`[room-state] 开轮探询投递失败 room=${room}: ${e.message}`);
          if (meta.ended) openedNew = true;
        }
      }
      const resetSwitches = isJoin && (openedNew || aloneInRoom);
      if (openedNew) {
        delete meta.ended;
        delete meta.host;
        delete meta.sessionStart; // 会话起点随新一轮重置(随后 claimHost 分支重新写入)
      }
      if (resetSwitches) {
        // 新一轮会议: 开关**强制关**, 写成 false 而不是 delete+seed。
        // 这正是此前"delete 后由 seed 重播种"漏掉的洞: 前端入会时会先 applyRoomMeta 把
        // 房间元数据(可能是上一场的残留)应用到本地, 再拿"本地当前值"当 seed 发过来 ——
        // 于是 delete 掉的旧 true 经由被污染的 seed 原地复活, 修复等于没生效。
        // 服务端无法分辨 seed 里哪个值是"默认"哪个是"污染", 索性不依赖它:
        // 新轮会议开关必关, 与任何客户端行为无关(旧版前端缓存同样被兜住)。
        meta.aiTranscribe = false;
        meta.spkVoiceprint = false;
        // asrModel 不同: 它是本机偏好(localStorage)而非会议状态, seed 是其正当来源。
        delete meta.asrModel;
      }
      if (typeof payload.aiTranscribe === "boolean") meta.aiTranscribe = payload.aiTranscribe;
      if (typeof payload.asrModel === "string" && payload.asrModel) meta.asrModel = payload.asrModel.slice(0, 64);
      if (typeof payload.spkVoiceprint === "boolean") meta.spkVoiceprint = payload.spkVoiceprint;
      if (payload.claimHost && !meta.host) {
        // 台账仲裁: meta.host 只是个易失缓存(LiveKit 重启/room-state 并发写竞态都会丢),
        // 持久台账才是权威。续场(openedNew=false)且台账已落主时, 声明者不符 => 拒绝顶替,
        // 把权威值修回 meta; 台账无主或刚开的新轮(openedNew=true, 本轮行 Host 还是 NULL,
        // getRoomHost 会跳过它查到上一场, 不能拿来当本轮权威)才允许先到先得。
        const claim = String(payload.claimHost).slice(0, 128);
        const ledgerHost = !openedNew && roomHost ? roomHost.host : null;
        if (ledgerHost && ledgerHost !== claim) {
          console.warn(
            `[room-state] 拒绝主持人顶替 room=${room} claimer=${claim} ledgerHost=${ledgerHost}`
          );
          meta.host = ledgerHost;
        } else {
          meta.host = claim;
        }
      }
      // 召集人落库: meta.host 随房间销毁即消失, 历史会议页要永久展示"谁召开的"
      // 只能抄一份进 Meeting.Host。放在 claimHost 请求收尾**统一**投递, 而不是只在
      // "首次 claim 成功"分支里 —— 顶替被拒(权威值修回 meta)与主人重连(meta 已定)
      // 这两条路径若不投, 开新轮后本轮行的 Host 会永远是 NULL, 历史页"召集人"空列
      // (2026-11-11 多人回归 test_multiplayer_invite_flow D3b 钉住的缺口)。
      // 幂等在 gateway 侧(WHERE Host IS NULL), 重复投递/重复 claimHost 都覆盖不了
      // 第一次, 只填空行; 失败只记日志 —— 历史页少一列信息, 不能代价是入会链路
      // 多一个失败点。
      if (payload.claimHost && meta.host && newMeetingId != null) {
        gwFetch(`${GATEWAY_HTTP}/meeting/host`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ meetingId: newMeetingId, host: meta.host }),
          signal: AbortSignal.timeout(5000),
        }).catch((e) => console.error(`[room-state] 召集人落库投递失败 room=${room}: ${e.message}`));
      }
      // 本轮会话起点: 仅在"新一轮会议"开始时写(房间新建 / 上一场已结束后重开)。
      // 注意不能每次入会都刷新 —— 中途入会者会把分界推到当前时间, 反而把本场
      // 更早的录音过滤掉。房间在 empty_timeout(300s)内不销毁, 所以还需要
      // 响应里的 roomCreatedAt(房间重建即刷新)一起作为前端分界依据。
      if (payload.claimHost && openedNew) meta.sessionStart = new Date().toISOString();
      // seed: 新入会者的本地默认值, 仅在房间尚未设置时生效(不覆盖已有会议状态)
      if (payload.seed && typeof payload.seed === "object") {
        if (typeof meta.aiTranscribe !== "boolean" && typeof payload.seed.aiTranscribe === "boolean") meta.aiTranscribe = payload.seed.aiTranscribe;
        if (!meta.asrModel && typeof payload.seed.asrModel === "string" && payload.seed.asrModel) meta.asrModel = payload.seed.asrModel.slice(0, 64);
        if (typeof meta.spkVoiceprint !== "boolean" && typeof payload.seed.spkVoiceprint === "boolean") meta.spkVoiceprint = payload.seed.spkVoiceprint;
      }
      await rsc.updateRoomMetadata(room, JSON.stringify(meta));
      // ---- 录音跟随转写开关(只认主持人) ----
      // 判定必须放在上面 claimHost 之后: 主持人"入会即开转写"的那一次请求同时带
      // claimHost 与 aiTranscribe, 早判会因 meta.host 尚未写入而漏掉这次联动。
      // admin ∧ host === identity 是系统里统一的主持人双条件(见 /api/moderate)。
      //
      // 只看 payload.aiTranscribe(客户端显式改开关)而不看合并后的 meta.aiTranscribe:
      // resetSwitches 会把新轮的开关强制写成 false, 那是清残留、不是"主持人关掉了转写",
      // 据此去停录音会在断线重连/刷新时误伤正在录的那一路。
      let recordingOut = null;
      if (typeof payload.aiTranscribe === "boolean" && auth.admin && meta.host === auth.identity) {
        recordingOut = await driveRecording({
          action: payload.aiTranscribe ? "start" : "stop",
          room,
          operator: auth.identity,
        });
        audit(req, {
          action: payload.aiTranscribe ? "recording.start" : "recording.stop",
          room,
          target: `meeting:${room}`,
          detail: recordingOut.ok
            ? `自动联动 AI 转写开关${payload.aiTranscribe ? "开启" : "关闭"}${recordingOut.status ? ` (${recordingOut.status})` : ""}`
            : `自动联动失败: ${recordingOut.error}`,
          result: recordingOut.ok ? "ok" : "fail",
          actor: auth.identity,
          actorKnown: true,
        });
        if (!recordingOut.ok) {
          console.error(`[room-state] 录音自动${payload.aiTranscribe ? "开启" : "停止"}失败 room=${room}: ${recordingOut.error}`);
        }
      }
      // ---- 离会重进自动补开录制(2026-11-13 实发 SL-20261113-1f083a24) ----
      // 场景: 最后一个开转写的人真离场(关页面/断网超过 gateway 的归零宽限) -> 录制被
      // recordingFinalize 停掉; 其后回来转写续上(场次在重join宽限内), 但 egress 已
      // completed 是终态, 录音不会自己复活 —— 表现为"转写在转、录音没录"(32 分钟的
      // 会只录到 1 分半)。
      // 修法: 入会请求(isJoin 是每个客户端入会必经点)发现"会议级转写开关仍开着"
      // 就驱动一次 start。幂等由 egress-ctl 的 reuseActive 承担: 房间已有
      // starting/recording 的一路时复用返回(reused:true)不起第二路, stopping 才另起
      // —— 多人同时重连并发到这里也不会出两路重复录音。
      // 刻意 fire-and-forget: egress 起一路要 1~2s, await 会把这段加到每次入会的关键
      // 路径上; 前端本就轮询录音列表, 晚两秒可见无妨。也正因此, 只在"真的新起了一路"
      // 或失败时才写审计 —— 否则每次刷新都会多一条对账噪音。
      // 主持人当次显式带了 aiTranscribe 的请求不走这里: 上面那个联动分支已经驱动过
      // start, 再来一次只是对 egress-ctl 白打一跳。
      if (isJoin && meta.aiTranscribe === true) {
        const hostDriving = typeof payload.aiTranscribe === "boolean" && auth.admin && meta.host === auth.identity;
        if (!hostDriving) {
          driveRecording({ action: "start", room, operator: auth.identity })
            .then((out) => {
              if (!out.ok) {
                console.error(`[room-state] 离会重进补开录制失败 room=${room}: ${out.error}`);
                audit(req, {
                  action: "recording.start",
                  room,
                  target: `meeting:${room}`,
                  detail: `离会重进补开录制失败: ${out.error}`,
                  result: "fail",
                  actor: auth.identity,
                  actorKnown: true,
                });
                return;
              }
              if (out.reused) {
                console.log(`[room-state] 补开跳过 room=${room}: 已有进行中录制`);
                return;
              }
              console.log(`[room-state] 离会重进补开录制 room=${room} status=${out.status ?? "recording"}`);
              audit(req, {
                action: "recording.start",
                room,
                target: `meeting:${room}`,
                detail: "离会重进自动补开(会议转写开关仍开启且无进行中录制)",
                actor: auth.identity,
                actorKnown: true,
              });
            })
            .catch((e) => console.error(`[room-state] 补开录制投递异常 room=${room}: ${e.message}`));
        }
      }
      // roomCreatedAt: 房间创建时刻(ISO)。房间因 empty_timeout 销毁后重建即刷新,
      // 与 meta.host/sessionStart 是否残留无关 —— 是"本轮会议"最权威、全员一致的分界,
      // 前端据此把"本房间录音"限定到本轮(同名房间复用不再携带上一场录音)。
      return send(200, {
        ok: true,
        room,
        roomCreatedAt: Number.isFinite(createdAtMs) && createdAtMs > 0
          ? new Date(createdAtMs).toISOString()
          : null,
        // freshRound/meetingId: 前端据此在新一轮开始时重拉历史(修正入会并发拉到的旧场次)
        freshRound: openedNew,
        ...(newMeetingId != null ? { meetingId: newMeetingId } : {}),
        // recording: 本次开关引发的自动录音结果(null = 未联动, 因为改开关的不是主持人)
        ...(recordingOut ? { recording: recordingOut } : {}),
        ...meta,
      });
    } catch (e) {
      console.error(`[room-state] 更新失败 room=${room}: ${e.message}`);
      return send(409, { error: `房间不可用(可能无人): ${e.message}` });
    }
  }

  // ---- 主持人离会即散会(LiveKit webhook participant_left 经 egress-ctl 转发) ----
  // 为什么由 egress-ctl 转发而不是靠 gateway 的音频 WS close 判定: 链路A 只在开转写的
  // 会议里存在, 不开转写的会主持人关页后端收不到任何信号; 而 LiveKit 的
  // participant_left 对每名参与者必然送达(egress-ctl 本就靠它停 track egress)。
  //
  // 为什么不立刻散会: participant_left 在**刷新**时同样触发 —— 页面重载先断线再重进,
  // 立刻散会把"刷新一下"变成"会议当场解散", 宽限续场就此失效。因此只做防抖登记,
  // HOST_LEFT_CONFIRM_MS 后核实: 期间主持人经 LiveKit 重连回来就取消; 确认不在了
  // 才 forceEndMeeting(广播 ended -> 关场落库 -> 停录制 -> 销毁房间)。
  //   POST body: { room, participant }  (participant = 离会者 identity)
  //   -> { ok, hostLeft }  hostLeft=true 表示已触发自动散会
  if (url.pathname === "/api/internal/participant-left" && req.method === "POST") {
    if (!internalBearerOk(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal token required" }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }
    const room = String(payload.room ?? "").trim();
    const participant = String(payload.participant ?? "").trim();
    if (!room || !participant) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "room and participant are required" }));
      return;
    }
    const done = (obj, code = 200) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    try {
      const rsc = new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET);
      const meta = await readRoomMeta(rsc, room).catch(() => null);
      if (meta === null || meta.host !== participant || meta.ended === true) {
        // 离会的不是主持人 / 房间已不在 / 已散会: 无事可做(对非主持人一律不回错误,
        // 否则每名普通参会者离会都会在 egress-ctl 日志里堆一条失败)
        return done({ ok: true, hostLeft: false });
      }
      if (hostLeftChecks.has(room)) return done({ ok: true, pending: true });
      const timer = setTimeout(() => {
        confirmHostGone(room, participant, req).catch((e) =>
          console.error(`[host-left] 确认散会失败 room=${room}: ${e?.stack ?? e}`)
        );
      }, HOST_LEFT_CONFIRM_MS);
      hostLeftChecks.set(room, timer);
      return done({ ok: true, confirmInMs: HOST_LEFT_CONFIRM_MS });
    } catch (e) {
      return done({ error: e.message }, 500);
    }
  }

  // ---- 房内真人头数(gateway 运行期对账用) GET /api/internal/room-presence?room= ----
  // 运行期对账(见 audio-gateway)靠"最后一条转写时刻"判孤儿场次, 但纯录音/全员静音的
  // 长会没有转写落库 —— 只看空闲会把正在进行、房里有人的会误判散场。gateway 没有
  // LiveKit SDK, 只能问本服务(它才是 listParticipants 的持有者)。返回 { humans } 为
  // 剔除机器身份后的在线人数; LiveKit 不可达时 humans=null 且 ok:false —— gateway
  // 侧据此**跳过本轮结场**(宁漏勿误杀, 与 countLiveHumans 同一判据)。
  if (url.pathname === "/api/internal/room-presence" && req.method === "GET") {
    if (!internalBearerOk(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal token required" }));
      return;
    }
    const room = String(url.searchParams.get("room") ?? "").trim();
    if (!room) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "room is required" }));
      return;
    }
    const humans = await countLiveHumans(room);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: humans != null, room, humans: humans ?? null }));
    return;
  }

  // ---- 主持人管控(验签 join token; 主持人 = grant 带 roomAdmin ∧ identity === meta.host) ----
  // body: { room, target, muteAudio?: bool, muteVideo?: bool, end?: bool }
  //   (旧字段 caller 已废弃: 操作者身份一律取自 Authorization 里 join token 的 identity,
  //    客户端自报字符串不再参与鉴权判定)
  //   muteAudio/muteVideo: true=强制关闭目标麦/摄像头, false=允许目标自行开启
  //     (经 RoomServiceClient.mutePublishedTrack; livekit-client 收到后静默关轨并
  //      触发 TrackMuted/TrackUnmuted, 被控端与其余人 UI 自动同步)
  //   end: 主持人结束会议 -> 元数据 ended=true 广播全员退出, 随后真正销毁房间
  if (url.pathname === "/api/moderate" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }
    const room = String(payload.room ?? "").trim();
    const target = String(payload.target ?? "").trim();
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (!room) return send(400, { error: "room is required" });
    const auth = await verifyJoinToken(req, room);
    if (!auth) return send(401, { error: "需要有效的会议令牌" });
    const caller = auth.identity;
    try {
      const rsc = new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET);
      const meta = await readRoomMeta(rsc, room);
      if (meta === null) return send(409, { error: "房间不存在(可能已无人)" });
      // 双条件缺一不可: admin grant 只是签发时的乐观授予(存在并发窗口),
      // meta.host 才是本轮会议先到先得的最终仲裁 —— 伪造 caller 无法顶替主持人,
      // 拿 admin token 不改 host 也无法操作(host 不匹配仍 403)。
      if (!auth.admin || meta.host !== caller) return send(403, { error: "仅主持人可执行此操作" });

      // 结束会议: 先标记元数据广播(全员经 RoomMetadataChanged 感知后退出),
      // 再延迟销毁房间。LiveKit 权限化第一步: 房间销毁后 empty_timeout 的 5 分钟
      // 残留窗口消失, 主持人/ended/sessionStart 等状态天然归零,
      // "重开同名会议需手动清遗留标记"那类补丁不再依赖时序兜底。
      // 延迟必须 > 前端退出提示展示时长(见 ROOM_DELETE_DELAY_MS), 且不能 await:
      // 房间销毁会掐断所有人的连接, 早于广播送达就会有人错过提示直接被踢。
      if (payload.end === true) {
        try {
          await forceEndMeeting(room, caller, req);
        } catch (e) {
          return send(409, { error: `操作失败: ${e.message}` });
        }
        return send(200, { ok: true, ended: true });
      }

      if (!target) return send(400, { error: "target is required" });
      if (target === caller) return send(400, { error: "不能管控自己" });
      const wantAudio = typeof payload.muteAudio === "boolean" ? payload.muteAudio : null;
      const wantVideo = typeof payload.muteVideo === "boolean" ? payload.muteVideo : null;
      if (wantAudio === null && wantVideo === null) return send(400, { error: "muteAudio or muteVideo is required" });

      const participants = await rsc.listParticipants(room);
      const tp = participants.find((p) => p.identity === target);
      if (!tp) return send(404, { error: `目标不在会议中: ${target}` });

      const done = [];
      const cmds = [];
      // 实测: livekit-server-sdk 的 TrackInfo 直接属性访问时 type/source 为数字枚举
      // (kind 字段不存在=undefined; toJSON 时才会转成 "AUDIO"/"UNKNOWN" 字符串)。
      //   TrackType:  AUDIO=0  VIDEO=1  DATA=2
      //   TrackSource: UNKNOWN=0 CAMERA=1 MICROPHONE=2 SCREEN_SHARE=3 SCREEN_SHARE_AUDIO=4
      // 浏览器发布常不带 source(=UNKNOWN), 故按 type 判定, 再显式排除屏幕共享。
      const TYPES = ["AUDIO", "VIDEO", "DATA"];
      const SRCS = ["UNKNOWN", "CAMERA", "MICROPHONE", "SCREEN_SHARE", "SCREEN_SHARE_AUDIO"];
      const asName = (v, names) =>
        typeof v === "number" ? (names[v] ?? "UNKNOWN") : String(v ?? "UNKNOWN").toUpperCase();
      for (const trk of tp.tracks || []) {
        if (!trk.sid) continue;
        const type = asName(trk.type, TYPES);
        const source = asName(trk.source, SRCS);
        if (wantAudio !== null && type === "AUDIO" && source !== "SCREEN_SHARE_AUDIO") {
          await rsc.mutePublishedTrack(room, target, trk.sid, wantAudio);
          done.push({ sid: trk.sid, kind: "audio", muted: wantAudio });
          cmds.push({ kind: "audio", muted: wantAudio });
        } else if (wantVideo !== null && type === "VIDEO" && source !== "SCREEN_SHARE") {
          await rsc.mutePublishedTrack(room, target, trk.sid, wantVideo);
          done.push({ sid: trk.sid, kind: "video", muted: wantVideo });
          cmds.push({ kind: "video", muted: wantVideo });
        }
      }
      if (!done.length) return send(404, { error: "未找到目标的对应轨道(可能未发布麦克风/摄像头)" });

      // mutePublishedTrack 只让服务端停止转发, 被控端本地轨道状态/UI 不会变化,
      // 因此再定向下发一条控制帧, 由被控端真正执行 track.mute()/unmute() 并同步 UI。
      // (LiveKit 不会替客户端静音本地轨, 这条帧不是重复劳动; 加 topic 便于前端分流)
      if (cmds.length) {
        try {
          await rsc.sendData(
            room,
            new TextEncoder().encode(JSON.stringify({ type: "moderate", cmds })),
            DataPacket_Kind.RELIABLE,
            { destinationSids: [tp.sid], topic: MODERATE_TOPIC }
          );
        } catch (e) {
          console.warn(`[moderate] 下发控制帧失败(已由服务端静音轨道): ${e.message}`);
        }
      }
      console.log(`[moderate] ${caller} -> ${target}: ${JSON.stringify(done)}`);
      // 强制静音是"对他人"的操作, 且被控端 UI 只会显示"被主持人静音"却看不到是谁 ——
      // 服务端不留这条, 事后就无从对证。detail 记具体轨与方向(mute/unmute 都是管控)。
      audit(req, {
        action: "moderate.mute", room, target,
        detail: JSON.stringify(done), actor: caller, actorKnown: true,
      });
      return send(200, { ok: true, done });
    } catch (e) {
      console.error(`[moderate] 失败 room=${room}: ${e.message}`);
      return send(409, { error: `操作失败: ${e.message}` });
    }
  }

  // ---- 会议录制(代理 egress-ctl; 录音是**会议级共享资产**) ----
  // 浏览器只与 token-service 同源通信, 由本服务转发到 egress-ctl(:18889):
  //   POST /api/recording/start|stop  -> 仅主持人; 正常路径下前端**不再调它**
  //       (录音跟随主持人的 AI 转写开关在 /api/room-state 里自动启停), 保留是给
  //       运维/自动化与"联动失败时人工补一路"的逃生口, 口径与自动联动完全一致。
  //   GET  /api/recordings[?room]     -> 本场全员可见(不再按发起人过滤); 需可信身份 + 该房读取权
  //   GET  /api/recordings/:id/url    -> 本场全员可试听; 归属按**录音自己的房间**判定, 不信自报
  //   DELETE /api/recordings/:id      -> 需可信身份 + 对该场 vis=full; 会议进行中一律 403(会中不删录音)
  //   POST   /api/recordings/bulk-delete -> 同上, 逐条判权且 all-or-nothing
  // 转发时透传 egress-ctl 的原始状态码与 JSON(404 无进行中 / 409 已有录制等语义由前端处理)。
  //
  // 旧模型是"每人一路的私有录制"(全员可启停 + 只认发起人可见/可听/可删), 那套 operator
  // 注入与归属校验已随产品规则一并移除: 现在录音由主持人的转写开关统一产生, 再按 Operator
  // 圈可见性会让成员看不见本场录音。Operator 列仍写库, 只作"谁触发的"审计标注。
  if (url.pathname.startsWith("/api/recording")) {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }

    // 启停: 与"主持人开关转写才联动录音"同一条权限线 —— 只有主持人能动本场录音。
    // 客户端自报的 caller/operator 一律丢弃; operator 换成验签身份纯为落库审计。
    const isControl =
      req.method === "POST" &&
      (url.pathname === "/api/recording/start" || url.pathname === "/api/recording/stop");
    let forwardBody = payload;
    // 审计要记操作者, 但 auth 是下面 if 块里的局部量 —— 提到外层保存身份,
    // 否则转发处的审计会拿到一个不存在的变量(ReferenceError)。
    let controlActor = null;
    if (isControl) {
      const room = String(payload.room ?? "").trim();
      if (!room) return send(400, { error: "room is required" });
      const auth = await verifyJoinToken(req, room);
      if (!auth) return send(401, { error: "需要有效的会议令牌" });
      const meta = await readRoomMeta(new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET), room)
        .catch(() => null);
      if (!auth.admin || meta?.host !== auth.identity) {
        return send(403, { error: "只有主持人可以启停本场录音" });
      }
      controlActor = auth.identity;
      // room 之外的控制字段透传; 旧客户端可能仍带 caller, 一并丢弃(不参与鉴权)。
      const { caller: _drop, operator: _op, ...rest } = payload;
      forwardBody = { ...rest, operator: auth.identity };
    }

    // 删除: DELETE /api/recordings/:id
    //   收口前这条只问了一句"会开完了没", **完全不看是谁**: 拿别人的录音 id 配一个已经
    //   不存在的房间名(?room= 是调用方自报的), 护栏就当"会散了"放行 —— 等于任何摸到
    //   18890 的人都能逐个 id 清空全库录音。现在四道, 顺序即理由:
    //     1) 身份   匿名一律 401(与读路径同一句问法)
    //     2) 归属   房间与场次一律按 id 从库里反查(recordingOwnerOf), 自报的 ?room= 不再参与
    //     3) 会中   那间房还活着就一律 403(不分身份: 误删等于删掉全场的录音)
    //     4) 权限   对该场 vis=full(mayDeleteRoomMedia; 台账不可用回 503, 不降级放行)
    const mDel = url.pathname.match(/^\/api\/recordings\/(\d+)$/);
    let delAudit = null;
    // 转发给 egress-ctl 的最终 URL: 默认原样; 删除链路重写为不带自报 room 的路径。
    let forwardUrl = req.url;
    if (req.method === "DELETE" && mDel) {
      const actor = await platformActor(req);
      if (!actor.viewer && !internalBearerOk(req)) {
        return send(401, { error: "需要可识别的身份(门户登录或入会令牌)才能删除录音" });
      }
      const owner = await recordingOwnerOf(mDel[1]);
      if (owner.error) return send(owner.status, { error: owner.error });
      if (await denyRecordingDelete(req, owner, actor, send, "recording.delete", mDel[1])) return;
      delAudit = {
        action: "recording.delete",
        room: owner.room,
        target: `recording:${mDel[1]}`,
        detail: `会议已结束; 归属场次=${owner.meetingId ?? "无(按发起人判定)"}`,
        actor: actor.viewer,
        actorKnown: Boolean(actor.viewer),
      };
      // 不带原 query 转发: ?room= 已经证明"信它就等于没这道闸门", 留着只会让人以为上游会看。
      forwardUrl = url.pathname;
    }

    // 只读接口(列表 / 试听): 不再注入 operator 做归属过滤 —— 本场录音全员可见可听。
    // 但客户端传来的 operator 仍要丢弃: 留着它只会让 egress-ctl 收到一个无意义的参数,
    // 且哪天有人恢复"按 operator 过滤"时, 前端自报身份就能左右过滤结果。
    //
    // 闸门(收口前这里是**零鉴权**: 匿名 GET 直接回全库录音, id 又是自增整数,
    // 挨个试就能把别人会议的音频签出来 —— 与"知道房间名才能进"是同一类漏洞):
    //   列表  必须带 ?room= 且对该房有读取权; 不接受无房间的"全库列举"
    //   试听  按 id 反查该录音**真正的**归属房, 再判权; 不信调用方自报的 ?room=
    // 判定用 mayReadRoomMedia(join token / 台账 vis=full / 内部令牌), 不用 admissionOfJoin
    // —— 邀请凭证是"来开会"的授权, 不该等于"事后可反复取这场的音频"。
    const isList = req.method === "GET" && url.pathname === "/api/recordings";
    const mUrl = req.method === "GET" ? url.pathname.match(/^\/api\/recordings\/(\d+)\/url$/) : null;
    const isUrl = Boolean(mUrl);
    // 只读链路最终判定用的房间, 以及"这一条录音自己的归属": 后面的响应裁剪、日志与判权都要
    // 用到它, 所以提到外层。mediaOwner 只有试听路有值(列表是"一整间房", 无单条归属可言)
    // —— 保持空对象即等于退回"按房间最新一场判"这个旧口径。
    let mediaRoom = "";
    let mediaOwner = {};
    if (isList || isUrl) {
      const q = new URLSearchParams(url.search);
      q.delete("operator");
      // withUrl 是上游"逐条 presign"的旋钮, 等于在列表里直接塞满可播放地址。
      // 地址一旦随列表发出去就不再经过任何判定(而且会按 completed 条数线性做 S3 签名),
      // 所以浏览器侧一律不给带 —— 试听只能按 id 走 :id/url 那一条被把关的路。
      q.delete("withUrl");
      mediaRoom = String(q.get("room") ?? "").trim();
      const actor = await platformActor(req);
      const internal = internalBearerOk(req);
      // 顺序有意: 先问"你是谁", 再问"你要哪一间"。匿名请求若先撞到"缺 room"或"录音不存在",
      // 就等于从状态码里学到了本接口的参数形状与 id 空间 —— 那正是枚举的前半程。
      if (!actor.viewer && !internal) {
        return send(401, { error: "需要可识别的身份(门户登录或入会令牌)才能读取录音" });
      }
      if (isUrl) {
        const found = await recordingOwnerOf(mUrl[1]);
        if (found.error) return send(found.status, { error: found.error });
        mediaRoom = found.room;
        mediaOwner = found; // 判权时带上这条录音自己的场次/起录时刻, 见 mayReadRoomMedia 的 ⚠
        q.delete("room"); // 转发的 :id/url 不吃 room, 少一个可能被上游重新启用的参数
      }
      // 「不带房间 = 全库列举」只对浏览器侧禁; 内部令牌本来就是运维/回归的口子
      // (它直连 egress-ctl 也一样能拖全库, 在这里装严格没有意义)。
      // 注: 前端 listRecordings 永远带 room, 走不到这一支。
      if (!mediaRoom && !internal) {
        return send(400, { error: "查询录音需要带 ?room=(录音按房间归属, 不提供全库列举)" });
      }
      if (mediaRoom && !(await mayReadRoomMedia(req, mediaRoom, actor, mediaOwner))) {
        // 不打审计表: 会中面板每 5~15s 轮询一次, 令牌过期/权限变更时会瞬间刷屏,
        // 把真正要查的那几条(谁删了录音)埋掉。留服务端日志足够定位。
        // 带上 rec/meeting/at: 这条闸门判的是"某一场对某个人"的可见性, 只报房间名的话,
        // 下次再出现"房间里有好几场"的误挡(2026-10-19 那次)就无从对齐到底判了哪一场。
        console.warn(`[recording] 拒绝读取 room=${mediaRoom} rec=${mUrl?.[1] ?? "(列表)"}`
          + ` meeting=${mediaOwner.meetingId ?? "无(按时间窗/房间判)"} at=${mediaOwner.atMs ?? "无"}`
          + ` viewer=${actor.viewer || "(匿名)"} source=${actor.source || "none"}`);
        return send(403, { error: "你没有收听本场录音的权限(仅主持人与参会成员可听)" });
      }
      const qs = q.toString();
      forwardUrl = url.pathname + (qs ? `?${qs}` : "");
    }

    // 批量删除: POST /api/recordings/bulk-delete  body {ids}
    //   与单条 DELETE 同一套闸门(见上面的四条), 区别只在"逐条判、且 all-or-nothing":
    //     - ids 里每一条都按自己的 id 反查归属再判权 —— 自报的 room 同样不参与。
    //       否则"夹带一条别人的录音"就能跟着整批一起被删掉。
    //     - 任何一条不过, 整批不做任何删除并原样回该条的错误。"删掉能删的那半、剩下的
    //       悄悄失败"是最难核对的一种结果, 宁可让调用方重发一次。
    //   结束会议时的级联删除走内部端口直连 egress-ctl, 不经过这里。
    const isBulk = req.method === "POST" && url.pathname === "/api/recordings/bulk-delete";
    if (isBulk) {
      const actor = await platformActor(req);
      if (!actor.viewer && !internalBearerOk(req)) {
        return send(401, { error: "需要可识别的身份(门户登录或入会令牌)才能删除录音" });
      }
      const ids = (Array.isArray(payload.ids) ? payload.ids : []).map(Number).filter(Number.isFinite);
      if (!ids.length) return send(400, { error: "ids is required" });
      const cache = { live: new Map(), access: new Map() };
      const owners = [];
      for (const id of ids) {
        const owner = await recordingOwnerOf(String(id));
        if (owner.error) return send(owner.status, { error: `录音 ${id}: ${owner.error}` });
        if (await denyRecordingDelete(
          req, owner, actor, (code, obj) => send(code, { ...obj, failedId: id }),
          "recording.bulk_delete", `recordings:${id}`, cache,
        )) return;
        owners.push(owner);
      }
      // room 取这批的真实归属(已通过同一间房的校验); 混房间的批量删除按第一间的房记审计,
      // 具体每条的 target 在上面被拒时已单独落过, 事后能对上号。
      const { operator: _op, caller: _c, room: _r, ...rest } = payload;
      forwardBody = rest;
      delAudit = {
        action: "recording.bulk_delete",
        room: owners[0].room,
        target: `recordings:${ids.join(",")}`,
        detail: `会议已结束; ${owners.length} 条按各自归属场次逐条验过权`,
        actor: actor.viewer,
        actorKnown: Boolean(actor.viewer),
      };
    }

    const target = EGRESS_CTL_HTTP + forwardUrl;
    try {
      const r = await gwFetch(target, {
        method: req.method,
        // 只带 Content-Type, 不透传 req.headers: 原始头里的 host/connection/content-length
        // 会与新 body 冲突(转发时 body 被重写过), 而 Authorization 是本服务自持的 join token,
        // 不该发给内部录制服务。
        headers: req.method === "POST" ? { "Content-Type": "application/json" } : undefined,
        body: req.method === "POST" ? JSON.stringify(forwardBody) : undefined,
        signal: AbortSignal.timeout(20000),
      });
      const text = await r.text();
      // 审计记"转发后的真实结果": 上游 409(已有录制)/404(无进行中)同样是发生过一次
      // 尝试的事实 —— 只记成功会漏掉"谁在什么时候试过但没成功"这半个问题。
      const result = r.ok ? "ok" : "fail";
      // 单条删与批量删都走 delAudit(两条都带 room 校验, 到这里的必定是"会议已结束")
      if (delAudit) audit(req, { ...delAudit, detail: `${delAudit.detail}; 上游 HTTP ${r.status}`, result });
      else if (isControl) {
        audit(req, {
          action: url.pathname === "/api/recording/start" ? "recording.start" : "recording.stop",
          room: String(payload.room ?? "") || null,
          detail: `上游 HTTP ${r.status}`,
          result,
          // 能走到这里的必然过了主持人双条件校验, 身份来自验签 => actorKnown 恒真
          actor: controlActor,
          actorKnown: Boolean(controlActor),
        });
      }
      res.writeHead(r.status, { "Content-Type": "application/json" });
      // 只读链路的响应要过一遍裁剪(剥 roomName / filePath / downloadUrl, 换成 playable)。
      // 只在上游成功时裁: 4xx/5xx 的 error 载荷里没有录音行, 硬解析会把上游原文弄丢。
      let out = text;
      if ((isList || isUrl) && r.ok) {
        out = shapeRecordingRead(isList ? "list" : "url", text) ?? text;
      }
      res.end(out || JSON.stringify({ error: `egress-ctl 返回空响应 (HTTP ${r.status})` }));
    } catch (e) {
      console.error(`[recording] 转发失败 ${req.method} ${url.pathname}: ${e.message}`);
      return send(502, { error: `录制服务不可用: ${e.message}` });
    }
    return;
  }

  // ---- 会议转写历史(代理 audio-gateway 持久化查询) ----
  // 前端实时字幕只含"本页面打开后"收到的事件, 总结/问答需整场记录时向本接口取。
  // 支持两种定位: ?room=X(该房间最近一场) / ?meetingId=N(指定历史场次, 历史会议页)
  // ?all=1 关掉 HISTORY_MAX 截断: 该上限是为 LLM 问答上下文设的, 问答/导出都需要整场
  //   完整数据 —— 否则长会议会被悄悄截掉开头, 而模型把残缺当成全貌(见 §11 的 4.4)。
  // ?export=1 声明"这是导出"才记 transcript.export 审计。问答上下文每问必拉一次,
  //   只是读全量(也是 all=1)却不能当导出记 —— 高频只读不该淹没审计(见 §11 5.3)。
  // resp: { room, count, segments: [{ participant, speaker, text, startMs, endMs }] }
  if (url.pathname === "/api/transcript-history" && req.method === "GET") {
    const room = String(url.searchParams.get("room") ?? "").trim();
    const meetingId = String(url.searchParams.get("meetingId") ?? "").trim();
    const all = url.searchParams.get("all") === "1";
    // 只有显式声明导出才触发导出审计; 与 all 解耦, 让问答上下文也能拉全量数据
    const isExport = url.searchParams.get("export") === "1";
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (!room && !meetingId) return send(400, { error: "room or meetingId is required" });
    // 导出(=export=1)才记审计: 问答每问一次就会拉一次历史, 那是高频正常调用,
    // 记进去只会把真正要查的那几条淹没。导出是"整场内容离开了会议边界"这个动作,
    // 才是要留痕的。身份用 readIdentity 而不是 verifyJoinToken —— 按 meetingId 取数时
    // 令牌房间与被读场次本就可能不同(历史页就是跨房读), 强行房间匹配会把身份丢成 null。
    const who = isExport ? await readIdentity(req) : null;
    if (isExport) {
      audit(req, {
        action: "transcript.export",
        room: room || (who?.room ?? null) || null,
        target: meetingId ? `meeting:${meetingId}` : `room:${room}`,
        detail: meetingId ? "整场导出" : "整场导出(按房间最近一场)",
        actor: who?.identity ?? null,
        actorKnown: Boolean(who),
      });
    }
    // 只取链路A(真实 ASR); 链路B 是 A/B 对照用的 Fake, 不应混进纪要上下文
    const pick = (data) => (Array.isArray(data?.segments) ? data.segments : [])
      .filter((s) => String(s.link ?? "A") === "A")
      .slice(all ? 0 : -HISTORY_MAX)
      .map((s) => ({
        participant: s.participant ?? "",
        speaker: s.speaker ?? s.participant ?? "",
        speakerLabel: s.speakerLabel ?? null,
        text: String(s.text ?? ""),
        startMs: Number(s.startMs) || 0,
        endMs: Number(s.endMs) || 0,
        createdAt: s.createdAt ?? null,
      }));
    try {
      if (meetingId) {
        const r = await gwFetch(`${GATEWAY_HTTP}/transcript?meetingId=${encodeURIComponent(meetingId)}`, {
          signal: AbortSignal.timeout(8000),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) return send(r.status === 404 ? 404 : 502, { error: data?.error ?? `gateway HTTP ${r.status}` });
        const segments = pick(data);
        // 按 meetingId 查时不回显房间名(见 stripRoomName): 调用方手里只有一个自增 id,
        // 响应里的 room 就成了**凭 id 反查门票**的那道门 —— 列表侧刚剥掉的东西不该在这还回去。
        return send(200, {
          room: room || null, meetingId: data.meetingId, meeting: stripRoomName(data.meeting),
          count: segments.length, segments,
        });
      }
      const r = await gwFetch(`${GATEWAY_HTTP}/transcript?room=${encodeURIComponent(room)}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) return send(502, { error: `gateway HTTP ${r.status}` });
      const data = await r.json().catch(() => ({}));
      const segments = pick(data);
      // meeting(当前场次 id/startedAt)一并透传: 前端录制面板用它把"本房间录音"
      // 限定到本场会议, 复用房间名的新场次不再携带上一场的录音。
      // roomName 同样摘掉 —— 这里的 room 是调用方自己报的, 不必再替他复述一遍。
      return send(200, { room, meeting: stripRoomName(data.meeting), count: segments.length, segments });
    } catch (e) {
      console.error(`[transcript-history] 拉取失败 room=${room} meeting=${meetingId}: ${e.message}`);
      return send(502, { error: `转写历史不可用: ${e.message}` });
    }
  }

  // ---- 历史会议列表(代理 audio-gateway /meetings) ----
  // 无参数: { meetings: [{ id, title, status, startedAt, endedAt, segmentCount }] }
  // 带分页参数(?page=&pageSize=&from=&to=&q=): { total, page, pageSize, rows: [...] }
  //   —— 会议场次与"仅录音"房间的混排行集, 排序/分页/孤儿判定都在 gateway 的 SQL 里做。
  //
  // 这一层自入会收紧起做两件事, 不再是纯透传:
  //   1. 身份闸门(匿名 401)。此前它"全员可看"连可信身份都不要求 —— 任何摸到 :18890
  //      或走 plain-frontend 同源代理的人都能列出全公司每场会议的标题、主持人、时间线。
  //   2. 剥掉门票与内部路径(见 stripHistoryTicket)。
  // 为什么不在 gateway 侧按 vis 三档收口: /meetings 的行集是 Meeting + 无档录音房间的
  // 混排(listHistoryRows), 那一套 SQL 里根本没有 Minute 概念, 逐行问一遍 room-access
  // 会变成一页 50 次内网往返。而历史页的产品口径本来就是"会开完了才进这里", 全文级
  // 的可见性判定归平台纪要库(/api/platform/minutes), 两件事不必在这一条链上合起来做。
  if (url.pathname === "/api/meetings" && req.method === "GET") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const actor = await platformActor(req);
    // 内部令牌同样是一条合法来路(与 mayReadRoomMedia / admissionOfJoin 一致): 回归脚本、
    // 运维取数都走 18890 同源入口, 它们没有门户会话也没有 join token。
    // 少了这一支, "带 x-internal-token 的调用方"会被自己的闸门挡在门外 —— 表现为
    // 脚本里"列表 0 场"这种最难查的假空态。
    if (!actor.viewer && !internalBearerOk(req)) {
      return send(401, { error: "需要可识别的身份(门户登录或入会令牌); 匿名请求不能查看会议列表" });
    }
    // 转发时把**验过签的身份**附加上去(gateway 据此算行上的 isHost → 前端才知道哪些行
    // 该画删除框)。浏览器自报的 viewer/viewerEmployeeId/isAdmin 一律先删: 那两个参数
    // 只能来自 platformActor, 否则任何人都能在 query 里写 isAdmin=1 让每一行都"是我主持的"。
    const q = new URLSearchParams(url.search);
    for (const k of ["viewer", "viewerEmployeeId", "isAdmin", "companyScope"]) q.delete(k);
    for (const [k, v] of platformQs(actor, q)) q.set(k, v);
    try {
      const r = await gwFetch(`${GATEWAY_HTTP}/meetings?${q.toString()}`, { signal: AbortSignal.timeout(8000) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return send(502, { error: data?.error ?? `gateway HTTP ${r.status}` });
      const out = { ...data };
      if (Array.isArray(out.rows)) out.rows = out.rows.map(stripHistoryTicket);
      if (Array.isArray(out.meetings)) out.meetings = out.meetings.map(stripHistoryTicket);
      return send(200, out);
    } catch (e) {
      console.error(`[meetings] 拉取失败: ${e.message}`);
      return send(502, { error: `会议列表不可用: ${e.message}` });
    }
  }

  // ---- 删除会议场次(整场连数据一起删): 仅该场主持人 ----
  // body: { meetingIds: number[] }
  // 权限口径(2026-10 收紧, 之前这条通道对任何调用方放行、只把 ActorKnown=0 记进审计):
  //   删一场 = 物理删掉转写/纪要正文/出席名单/查阅授权/问答留档 + MinIO 里的录音文件,
  //   不可恢复。所以"谁删"必须是**可信身份**，且该场主持人只有一个人能删 ——
  //   可信身份有两条来路: 会中的 join token, 或从门户进来的会话 Cookie(platformActor)。
  //   两条都没有 → 401, 不再像以前那样"记一笔无主审计然后照删"。
  //   管理员也不豁免: 产品口径就是"只有主持人"。
  // 流程: 1) 认身份(401 闸门) -> 2) 转 gateway 级联删(主持人闸门在它的事务里)
  //       -> 3) 用返回的 recordingIds 转 egress-ctl 删 MinIO 文件。
  // 旧「历史会议」抽屉的批量删除走的就是这条通道, 因此它同样受此约束(浏览器会自动带上
  // 门户 Cookie; 完全没有身份时删不掉, 提示改从平台的纪要管理库操作)。
  if (url.pathname === "/api/meetings/delete" && req.method === "POST") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }
    const ids = (Array.isArray(payload.meetingIds) ? payload.meetingIds : [])
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!ids.length) return send(400, { error: "meetingIds is required" });
    // 「只有该场主持人能删」—— 身份在这里认(join token 或门户会话 Cookie 两条来路),
    // 但**判定不在这里做**: 把 viewer/employeeId/isAdmin 一起交给 gateway, 由它在删除所在的
    // 同一个事务里复判(见 sqlServerStore.deleteMeetings)。在这里比一遍、那里再删一遍的写法
    // 会留下竞态; 而"完全不在 SQL 里判、只信这里"又会让内部端点变成免检通道。
    // 管理员(ADMIN_IDENTITIES 名单或超管账号)是 2026-10-20 产品口径新增的豁免:
    // 全库删除权汇聚到总管一处, 归属判定仍由 gateway 在 SQL 里收口。
    const actor = await platformActor(req);
    if (!actor.viewer) {
      return send(401, { error: "请先从门户进入平台（或删除时携带有效入会身份）：只有该场主持人能删除会议" });
    }
    try {
      // 1) 级联删会议数据(gateway 持久层, 主持人/管理员闸门在那边的 SQL 内)
      const r = await gwFetch(`${GATEWAY_HTTP}/meeting/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ meetingIds: ids, actor: actor.viewer, actorEmployeeId: actor.employeeId ?? "", isAdmin: actor.isAdmin === true }),
        signal: AbortSignal.timeout(15000),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return send(r.status === 503 ? 503 : 502, { error: d?.error ?? `gateway HTTP ${r.status}` });
      const forbidden = Array.isArray(d.forbidden) ? d.forbidden.map(Number) : [];
      // 一场都没删成且原因是"不是您主持的" —— 这才是真正的拒绝(403), 不能回 200 让前端
      // 把"没删掉"当成成功而把行从列表里抹掉。
      if (!Number(d.deleted) && forbidden.length) {
        audit(req, {
          action: "meeting.delete",
          room: null,
          target: `meeting:${forbidden.join(",")}`,
          detail: `拒绝: 仅该场主持人或管理员可删(请求 ${ids.length} 场, 其中 ${forbidden.length} 场无权)`,
          result: "denied",
          actor: actor.viewer,
          actorKnown: true,
        });
        return send(403, { error: "只有该场主持人（或管理员）可以删除这场会议", forbidden });
      }
      // 2) 删该场次名下的录音(含 MinIO 文件); 无录音则跳过
      let recResult = null;
      const recIds = Array.isArray(d.recordingIds) ? d.recordingIds : [];
      if (recIds.length) {
        const rr = await gwFetch(`${EGRESS_CTL_HTTP}/api/recordings/bulk-delete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: recIds }),
          signal: AbortSignal.timeout(20000),
        });
        recResult = await rr.json().catch(() => ({}));
        if (!rr.ok) {
          console.error(`[meetings/delete] 录音删除失败(会议数据已删) meetingIds=${ids.join(",")}: HTTP ${rr.status} ${JSON.stringify(recResult).slice(0, 200)}`);
        }
      }
      audit(req, {
        action: "meeting.delete",
        room: null,
        target: `meeting:${ids.join(",")}`,
        detail: [
          recIds.length
            ? `删除 ${d.deleted} 场会议 + ${recIds.length} 段录音(egress 删 ${recResult?.deleted ?? 0} 条, 失败 ${recResult?.failed?.length ?? 0} 条)`
            : `删除 ${d.deleted} 场会议(无录音)`,
          // 部分成功也要留痕: 请求 3 场删掉 2 场这种事, 事后只按"成功"那条日志查是查不到的
          ...(forbidden.length ? [`其中 ${forbidden.length} 场非本人主持未删: ${forbidden.join(",")}`] : []),
          ...(Array.isArray(d.notFound) && d.notFound.length ? [`${d.notFound.length} 场不存在`] : []),
        ].join("; "),
        result: "ok",
        actor: actor.viewer,
        actorKnown: true,
      });
      return send(200, { ...d, recordingResult: recResult });
    } catch (e) {
      console.error(`[meetings/delete] 删除失败 meetingIds=${ids.join(",")}: ${e.message}`);
      return send(502, { error: `删除会议不可用: ${e.message}` });
    }
  }

  // ---- 会议聊天落库(会中每条消息旁路上报一份; 实时收发仍走 LiveKit DataChannel) ----
  // body: { room, text }
  // 为什么由浏览器专门上报一次: gateway 看不到 LiveKit 房间里的 DataChannel 流量,
  // 而本服务验过 join token —— 这里落库的 Actor 才是可信的发言人身份。
  // 返回 202 且 fire-and-forget: 存档失败不回传浏览器(消息早已广播出去), 只在服务端
  // 日志里留下失败痕迹。身份验签失败不拒绝: 与 qa 不同, 聊天是人人高频的动作,
  // token 过期窗口内的消息照常存档, 只是 ActorKnown=0。
  if (url.pathname === "/api/chat" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      payload = {};
    }
    const text = String(payload.text ?? "").trim().slice(0, 2000);
    if (!text) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "text is required" }));
      return;
    }
    const who = await readIdentity(req);
    saveChat({
      room: String(payload.room ?? "") || who?.room || null,
      text,
      actor: who?.identity ?? null,
      actorKnown: Boolean(who),
    });
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ---- 问答记录回看(历史会议页; 代理 audio-gateway /qa) ----
  // 两种口径: ?meetingId=N 看当场; ?room=X 聚合该房间全部场次(「历史问答」页签 ——
  // 同名房间每场是一行新 Meeting, "这个房间最近问过什么"要跨场次聚合)。
  // 与 /api/transcript-history 同一口径: 全员可看、不额外要口令 —— 问答内容是那场会议
  // 转写的衍生, 能看到转写的人就能看到它, 在这里加一道闸门只会造成"转写看得见、
  // 总结看不见"这种无法解释的割裂。
  // 也刻意**不写审计**: 与问答态的 transcript-history 同理(见其注释), 高频只读浏览
  // 记进去只会把真正要查的那几条淹没; 发起问答本身已经有 qa.ask 一条。
  //
  // 可见性(2026-10-15 收紧): 问答是**个人数据** —— 只返回提问者本人的行, 同事即便能看
  // 这场纪要也看不到彼此问过什么(与工作台「我的问答留档」同一口径)。身份取验签来路
  // (join token / 门户会话), 认不出可信身份直接 401 —— 绝不能放行匿名, 否则拿
  // ?meetingId= 挨个猜就把全公司的提问捞走了。带 actor 后 gateway 走按人过滤的分支
  // (它另有"不传 actor=全场"的口径, 只供提问上下文注入这类服务端内部消费)。
  if (url.pathname === "/api/qa-history" && req.method === "GET") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const actor = await platformActor(req).catch(() => null);
    if (!actor?.viewer) return send(401, { error: "请先从门户进入平台（或携带入会身份）后查看问答留档" });
    const meetingId = String(url.searchParams.get("meetingId") ?? "").trim();
    const roomQ = String(url.searchParams.get("room") ?? "").trim();
    if (!/^\d+$/.test(meetingId) && !roomQ) return send(400, { error: "meetingId or room is required" });
    const who = `actor=${encodeURIComponent(actor.viewer)}`;
    const qs = (/^\d+$/.test(meetingId)
      ? `meetingId=${encodeURIComponent(meetingId)}`
      : `room=${encodeURIComponent(roomQ)}`) + `&${who}`;
    try {
      const r = await gwFetch(`${GATEWAY_HTTP}/qa?${qs}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return send(r.status === 404 ? 404 : 502, { error: data?.error ?? `gateway HTTP ${r.status}` });
      return send(200, data);
    } catch (e) {
      console.error(`[qa-history] 拉取失败 ${qs}: ${e.message}`);
      return send(502, { error: `问答记录不可用: ${e.message}` });
    }
  }

  // ---- 某一场的 AI 纪要(决议/待办)读取与人工维护 ----
  // 代理 gateway 的同名端点(见其注释: 为什么写入分「覆盖式」与「追加式」两条路)。
  // 这里只鉴"参数形状"不动语义 —— 语义(去重、状态取值)在 gateway 的 store 里, 两处
  // 各校验一遍迟早会写成两套口径。
  //
  // 刻意不校验"提问人是不是本场参会者": 与 /api/qa-history 同口径(能看到转写的人就能
  // 看到它的衍生内容), 在这里加闸门只会造成"转写改不了、待办改得了"这类说不清的差异。
  // 真正的越权控制等 5.1 SSO + 5.2 RBAC, 现在自研只会是假安全(见 5.3 口令那段推论)。
  if (url.pathname === "/api/meeting-ai" && req.method === "GET") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const meetingId = String(url.searchParams.get("meetingId") ?? "").trim();
    if (!/^\d+$/.test(meetingId)) return send(400, { error: "meetingId is required" });
    try {
      const r = await gwFetch(`${GATEWAY_HTTP}/meeting/${meetingId}/ai`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await r.json().catch(() => ({}));
      // 503 原样透传: 内存模式"查不到"与"这场确实没有纪要"必须能被界面区分
      if (!r.ok) return send(r.ok ? 200 : r.status === 404 ? 404 : r.status === 503 ? 503 : 502, data?.error ? data : { error: `gateway HTTP ${r.status}` });
      return send(200, data);
    } catch (e) {
      console.error(`[meeting-ai] 拉取失败 meeting=${meetingId}: ${e.message}`);
      return send(502, { error: `会议纪要不可用: ${e.message}` });
    }
  }

  //   PUT /api/meeting-ai/:meetingId/(todos|decisions)/:itemId
  //       body { op:"status", status:"open"|"done" } | { op:"delete" }
  const aiItemMatch = url.pathname.match(/^\/api\/meeting-ai\/(\d+)\/(todos|decisions)\/(\d+)$/);
  if (aiItemMatch && req.method === "PUT") {
    const [, meetingId, kind, itemId] = aiItemMatch;
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let payload = {};
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      payload = {};
    }
    try {
      const r = await gwFetch(
        `${GATEWAY_HTTP}/meeting/${meetingId}/ai/${kind}/${itemId}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ op: payload.op, status: payload.status }),
          signal: AbortSignal.timeout(8000),
        }
      );
      const data = await r.json().catch(() => ({}));
      // 404 必须原样透传而不是并成 502: 它的含义是"这条已经不属于这场了"(被人删过或
      // 场次换过), 界面要据此提示刷新, 而不是报"服务不可用"让用户反复重试同一个操作。
      return send(r.ok ? 200 : r.status === 400 ? 400 : r.status === 404 ? 404 : 502, data);
    } catch (e) {
      console.error(`[meeting-ai] 更新失败 meeting=${meetingId} ${kind}/${itemId}: ${e.message}`);
      return send(502, { error: `会议纪要更新失败: ${e.message}` });
    }
  }

  // ---- 某一场的聊天消息(历史会议页回看; 代理 audio-gateway /chat) ----
  // 口径与 /api/qa-history 完全一致: 全员可看、不写审计 —— 聊天同样是那场比赛的衍生内容。
  if (url.pathname === "/api/chat-history" && req.method === "GET") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const meetingId = String(url.searchParams.get("meetingId") ?? "").trim();
    if (!/^\d+$/.test(meetingId)) return send(400, { error: "meetingId is required" });
    try {
      const r = await gwFetch(`${GATEWAY_HTTP}/chat?meetingId=${encodeURIComponent(meetingId)}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return send(r.status === 404 ? 404 : 502, { error: data?.error ?? `gateway HTTP ${r.status}` });
      return send(200, data);
    } catch (e) {
      console.error(`[chat-history] 拉取失败 meeting=${meetingId}: ${e.message}`);
      return send(502, { error: `聊天记录不可用: ${e.message}` });
    }
  }

  // ---- Phase 5: 审计日志查询(面向浏览器, 需查看口令) ----
  // 闸门见文件顶部 AUDIT_VIEW_TOKEN 注释。口令错/未配置一律 401 —— 不回"功能未开启"
  // 之类的区分信息, 免得给探测者免费提示本部署有没有启用这个功能。
  if (url.pathname === "/api/audit-logs" && req.method === "GET") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (!auditViewOk(auditTokenOf(req))) {
      return send(401, { error: "查看口令无效或未配置(AUDIT_VIEW_TOKEN)" });
    }

    // 「谁查看了审计」本身是一次需要留痕的访问 —— 审计日志的读取权限就是它自己的价值所在。
    // 但按查看会话节流(见 shouldAuditView), 否则一次排查的十几次翻页会把审计自己埋掉。
    // actorKnown 刻意填 false: 口令是共享的, 我们只知道"某个持票人", 无法区分个体;
    // 填 true 会谎称本系统能识别到具体某个人。viewer 由调用方自报, 仅作线索。
    const viewer = String(url.searchParams.get("viewer") ?? "").trim().slice(0, 128);
    if (shouldAuditView(clientIp(req) ?? "unknown")) {
      audit(req, {
        action: "audit.view",
        target: url.searchParams.get("action") ? `action=${url.searchParams.get("action")}` : null,
        detail: `查看审计日志｜查询者自报: ${viewer || "(未填)"}｜凭共享查看口令(个体不可区分)`,
        actor: viewer || null,
        actorKnown: false,
      });
    }

    try {
      const r = await gwFetch(`${GATEWAY_HTTP}/audit-logs${url.search}`, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await r.json().catch(() => ({}));
      // 503 原样透传: "库不可用/内存模式查不到"与"查到了但零条"必须由界面区分展示
      return send(r.ok ? 200 : r.status === 503 ? 503 : 502, r.ok ? data : { error: data?.error ?? `gateway HTTP ${r.status}` });
    } catch (e) {
      console.error(`[audit-logs] 查询失败: ${e.message}`);
      return send(502, { error: `审计日志不可用: ${e.message}` });
    }
  }

  // ---- 采集能力/实际生效设置上报(排障用) ----
  // body: { room, identity, browser, echoCancellation, noiseSuppression,
  //         autoGainControl, channelCount, sampleRate, ctxFallback, ctxState,
  //         deviceId, deviceLabel }
  // 仅落服务端日志: getUserMedia 的约束只是请求, 各内核满足方式不同, 出问题时
  // 需要知道"这台设备本次真正生效了什么"(例如外放假字幕到底是没做 AEC 还是网关门控在压)。
  // deviceId/label 用来判定是不是换了输入设备 —— Safari 不回报 NS/AGC, 只能靠输入源比对。
  if (url.pathname === "/api/capture-report" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let p = {};
    try {
      p = JSON.parse(body || "{}");
    } catch {
      p = {};
    }
    const pick = (v) => (typeof v === "boolean" || typeof v === "number" ? v : null);
    // 单行日志: 换行/制表会截断字段; deviceId 是长哈希, 只留前缀即可区分
    const str = (v, max) =>
      String(v ?? "?").replace(/[\r\n\t]+/g, " ").slice(0, max);
    console.log(
      `[capture-report] room=${str(p.room, 80)} participant=${str(p.identity, 60)} ` +
        `AEC=${pick(p.echoCancellation)} NS=${pick(p.noiseSuppression)} AGC=${pick(p.autoGainControl)} ` +
        `ch=${pick(p.channelCount)} ctx=${pick(p.sampleRate)}Hz fallback=${p.ctxFallback ? 1 : 0} ` +
        `state=${str(p.ctxState, 12)} input=${str(p.deviceLabel, 60)}#${str(p.deviceId, 12)} ` +
        `ua=${str(p.browser, 200)}`
    );
    // 按浏览器累计"AEC 请求了却没生效"的次数。刻意只记这一件事、且不带 room/identity:
    // 那些都在上面的单行日志里(人读的), 指标只要回答"这个部署里到底有没有设备 AEC 失效、
    // 集中在哪个内核" —— 外放假字幕到底是 AEC 没生效还是网关门控在压, 看这条就够。
    // 标签取 browser(前端探测出的固定几种), 不取 deviceId/label(高基数, 见注册表注释)。
    if (p.echoCancellationRequested === true && p.echoCancellation === false) {
      counter("livekit_token_capture_aec_ineffective_total", {
        help: "Reports where echoCancellation was requested but the browser did not apply it.",
        labels: `browser="${uaFamily(p.browser)}"`,
      });
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ---- 会议纪要问答/总结 ----
  // body: { room?, meetingId?, question, speaker? }
  // resp: { answer, coverage:{ totalSegs, coveredSegs, coveredFromMs, tailSegs,
  //         tailDropped, compiledChunks, summaryRounds } }
  //
  // 上下文**全部由服务端组装**(不再接收前端上传的 messages)。改动前是前端把最近 500 条
  // 转写打包上传(≈45 KB/问), 而 500 条只约等于 77 分钟 —— 一小时的会就丢前半段, 且
  // prompt 里写着"仅保留最近 N 条", 模型以为整场就这么多, 于是把两小时的会自信地总结成
  // 后半段。详见 docs/技术方案.md §11 4.4。
  //
  // 组装策略: 已摘好的滚动摘要(覆盖全场) + 游标之后的最近原文。窗口装不下时,
  // 把未覆盖部分按轮次分块压成笔记(map)再合成(reduce), 而不是默默丢掉开头。
  if (url.pathname === "/api/qa" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      payload = {};
    }
    // ---- OpenAI 标准输入参数(messages / model / stream) + 项目扩展字段 ----
    // messages 与 /v1/chat/completions 同构: 取最后一条 user 消息正文作为问题;
    // 旧字段 question 仍兼容(外部脚本还在用)。
    const question = String(
      payload.question ?? lastUserMessage(payload.messages) ?? ""
    ).trim();
    const speaker = String(payload.speaker ?? "").trim();
    const room = String(payload.room ?? "").trim();
    const meetingId = String(payload.meetingId ?? "").trim();
    // stream 决定流式(SSE)还是非流式(JSON); 前端恒为 true, 不传时默认流式(保持旧行为)
    const stream = payload.stream !== false;
    // persist=false 时问答正文不落 MeetingQa(历史抽屉的当场提问是"回看这场的会话态
    // 内容", 关抽屉即弃, 不必永久存档)。默认 true —— 会中问答与外部脚本行为不变。
    // 刻意不影响 qa.ask 审计: 提问把整场转写送出系统边界, 谁问的必须照常留痕。
    const persist = payload.persist !== false;
    // model 只在客户端与配置一致时被采纳: 本端点零鉴权, 不能被拿去当"任意模型代理"
    const requestedModel = String(payload.model ?? "").trim();
    if (requestedModel && requestedModel !== LLM_MODEL) {
      console.warn(`[qa] 忽略客户端 model="${requestedModel}", 使用配置 ${LLM_MODEL}`);
    }
    const model = LLM_MODEL;

    // 错误一律 OpenAI 对象形态 { error: { message, type, code } }(流开始前的失败走 JSON)
    const sendErr = (code, message, type = "invalid_request_error") => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message, type, code } }));
    };
    if (!room && !meetingId) return sendErr(400, "room or meetingId is required");
    if (!LLM_API_KEY) return sendErr(500, "LLM_API_KEY 未配置（backend/token-service/.env）", "server_error");
    if (!question) return sendErr(400, "question is required（messages 最后一条 user 消息或 question 字段）");

    // 身份: 问答会把整场转写发给**外部** LLM 网关, 这是会议内容离开系统边界的动作,
    // 值得留痕(与导出同源)。身份在组装上下文之前就读好 —— 组装失败也要知道是谁在问。
    const who = await readIdentity(req);

    /**
     * 留档归属(actor)另算一条, 不直接复用上面的 `who`。
     *
     * `who` 只认 join token, 而 join token 是**入会**凭证: 会中必然有, 会后从平台进来的人必然没有。
     * 可 MeetingQa.Actor 这个字段的真正用途是给**读侧**过滤 —— /api/qa-history 用 platformActor
     * 认身份(门户会话 Cookie 优先、join token 兜底), 再把 actor= 下推给 gateway。写侧只认 join
     * token 的话, 在平台「提问」页签问出的记录会以 ActorKnown=0 入库, 随即被读侧那条 actor 条件
     * 滤掉, 表现为"答是答出来了, 但问答记录里永远没有它", 并且库里堆起一批谁也认领不走的孤儿行。
     * 写与读必须用同一个身份口径, 所以这里按读侧的口径补认一次门户身份。
     */
    // 只在真要落库时才补认一次身份: 门户 Cookie 拿不到时会退化成再验一遍 join token,
    // 那是白做的活 —— 而它排在流式第一个 token 之前, 会把"不落库"的历史页问答整体拖慢一截。
    const qaActor = persist
      ? who?.identity ?? (await platformActor(req).catch(() => null))?.viewer ?? null
      : null;

    // ---- 取上下文(经 gateway /qa-context 一次取全) ----
    // speaker 必须在这里就交给 gateway: 过滤(以及 totalSegs/tailTotal 的分母)在 SQL
    // 侧做。先按全场取尾巴再自己筛, 会让「观点总结 · Alice」实际只覆盖她最后几句话,
    // 而返回的覆盖数字仍是全场口径 —— 假覆盖范围(见 gateway 该端点的注释)。
    let ctx;
    try {
      const qs = meetingId
        ? `meetingId=${encodeURIComponent(meetingId)}`
        : `room=${encodeURIComponent(room)}`;
      // 时长窗口只加在全场口径上。「观点总结 · Alice」刻意不带 tailSec: 那条路从第 1 段起取
      // 该人**全部**发言(见 gateway 的 tailFrom 注释), 给它套一个"最近 45 分钟"等于把窗口
      // 又缩回去 —— 那正是"总结某人"最容易答得片面的地方。
      const tailParam = speaker ? QA_SPEAKER_TAIL_SEGS : QA_TAIL_SEGS;
      const r = await gwFetch(
        `${GATEWAY_HTTP}/qa-context?${qs}&tail=${tailParam}&tailSec=${speaker ? 0 : QA_TAIL_SEC}` +
          (speaker ? `&speaker=${encodeURIComponent(speaker)}` : ""),
        { signal: AbortSignal.timeout(10_000) }
      );
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        // gateway 明确说"没这场次"时不要报 502: 前端据此区分"会还没开始"和"服务挂了"
        const msg = data?.error ?? `gateway HTTP ${r.status}`;
        return sendErr(r.status === 404 ? 404 : 502, msg, "upstream_error");
      }
      ctx = data;
    } catch (e) {
      console.error(`[qa] 取上下文失败 room=${room} meeting=${meetingId}: ${e.message}`);
      return sendErr(502, `转写上下文不可用: ${e.message}`, "upstream_error");
    }

    // 发言人过滤在 gateway 的 SQL 侧做(见 /qa-context 的 speaker 参数注释): 先按全场取满
    // 尾巴再筛人, 会让"观点总结"实际只覆盖该人最后几句话, 而覆盖范围数字仍是全场口径。
    // 链路A 的筛选同样在那边完成(两个 store 实现都只查 Link='A'), 这里不再重复一遍口径。
    const tail = Array.isArray(ctx.tail) ? ctx.tail : [];
    const totalSegs = Number(ctx.totalSegs) || 0;
    const coverageIn = {
      // 必须带上: map 步要靠它回 gateway 取被丢掉的原文。漏了不会报错, 只会让
      // fetchDroppedSegments 静默返回空数组 —— 于是"该压缩的没压缩"而无人察觉。
      meetingId: ctx.meetingId,
      totalSegs,
      coveredToSegId: Number(ctx.coveredToSegId) || 0,
      tailTotal: Number(ctx.tailTotal) || 0,
      tailDropped: Number(ctx.tailDropped) || 0,
      firstSegMs: Number(ctx.firstSegMs) || 0,
      // 场次事实(gateway 从 Meeting 行带出): 总结「时间范围/参与人数」的权威来源。
      // 会议进行中 EndedAt 为 null -> 组装器回退到"最后一条原文时间/提问时刻"。
      meetingStartedMs: ctx.startedAt ? new Date(ctx.startedAt).getTime() : 0,
      meetingEndedMs: ctx.endedAt ? new Date(ctx.endedAt).getTime() : 0,
      participantCount: Number(ctx.participantCount) || 0,
      questionAtMs: Date.now(),
    };

    // 兜底文案(不调 LLM): 无转写 / 条数个位数。当作"完整答案"正常流出, 不记 MeetingQa。
    let fallback = null;
    if (!totalSegs && !tail.length) fallback = "本次会议暂无转写内容，无法回答。";
    else if (totalSegs && totalSegs < QA_MIN_SEGMENTS) fallback = "本次会议转写内容较少，无法生成有效总结。";

    audit(req, {
      action: "qa.ask",
      room: ctx.room || room || who?.room || null,
      // 欠摘要(tailTotal)跟着游标一起记: 光有游标要换算才知道"这一问漏听了多少",
      // 而事后从 MeetingQa 里翻出"那几周答复普遍不全"时, 这一列就是直接的证据。
      // 带 speaker 时它是"此人从第 1 段起的条数", 不是欠账 —— 那里恒记 0, 不跨口径凑数。
      detail: `问题: ${question.slice(0, 300)}｜本场 ${totalSegs} 段｜游标 ${ctx.coveredToSegId}` +
        `｜欠摘要 ${speaker ? 0 : Number(ctx.tailTotal) || 0}`,
      actor: who?.identity ?? null,
      actorKnown: Boolean(who),
    });

    // ---- OpenAI 标准输出(流式与 /v1/chat/completions 的 SSE 同构; 非流式为 chat.completion) ----
    const streamId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);
    const openStream = () => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        // 防中间层缓冲: plain-frontend 是 pipe 透传, 这行主要防未来引入 nginx 之类的代理
        "X-Accel-Buffering": "no",
      });
    };
    // 一个 chunk 事件: { id, object:"chat.completion.chunk", created, model,
    //   choices:[{ index:0, delta, finish_reason }] }。首个 chunk 的 delta 带 role:"assistant";
    // 内容增量在 delta.content; 收尾 chunk 的 delta 为空对象、finish_reason:"stop",
    // 项目扩展字段 coverage 挂在同层(标准客户端忽略未知字段, 解析不受影响)。
    const sseChunk = (delta, extra = {}) =>
      res.write(`data: ${JSON.stringify({
        id: streamId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: null }],
        ...extra,
      })}\n\n`);
    // 流正常收尾: 空 delta + finish_reason:stop, 然后 [DONE]
    const sseFinish = (coverage) => {
      sseChunk({}, {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        ...(coverage ? { coverage } : {}),
      });
      res.write("data: [DONE]\n\n");
    };
    // 流开始后的失败无法回滚成 JSON(响应头已是 text/event-stream), 只能发 error 事件就地
    // 终止; OpenAI 兼容网关(vLLM 等)同样用 { error: {...} } 表达流中错误, 前端按此识别。
    const sseAbort = (message) => {
      res.write(`data: ${JSON.stringify({
        error: { message, type: "llm_stream_error", code: "llm_failed" },
      })}\n\n`);
      res.write("data: [DONE]\n\n");
    };

    // ---- 兜底答案(无转写/条数不足): 不做 LLM 调用, 直接把结论当完整答案 ----
    if (fallback) {
      if (!stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(completionObject({ id: streamId, created, model, text: fallback, coverage: null })));
      } else {
        openStream();
        sseChunk({ role: "assistant", content: "" });
        sseChunk({ content: fallback });
        sseFinish(null);
        res.end();
      }
      return;
    }

    if (!stream) {
      // 非流式: 一次性返回 chat.completion 对象(内部仍走流式生成, 只是不外发增量)
      try {
        const answer = await answerQuestion({
          question,
          speaker,
          tail,
          summaries: Array.isArray(ctx.summaries) ? ctx.summaries : [],
          coverage: coverageIn,
          onDelta: () => {},
        });
        if (persist) {
          saveQa({
            room: ctx.room || room || who?.room || null,
            meetingId: ctx.meetingId ?? (meetingId || null),
            question,
            answer: answer.text,
            actor: qaActor,
            actorKnown: Boolean(qaActor),
            speakerFilter: speaker || null,
            contextSegs: answer.coverage.coveredSegs,
            totalSegs: answer.coverage.totalSegs,
            coveredFromMs: answer.coverage.coveredFromMs,
          });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(completionObject({ id: streamId, created, model, text: answer.text, coverage: answer.coverage })));
      } catch (e) {
        console.error(`[qa] LLM 调用失败: ${e.message}`);
        sendErr(500, e.message, "server_error");
      }
      return;
    }

    // ---- 流式: 标准 OpenAI SSE 输出 ----
    openStream();
    sseChunk({ role: "assistant", content: "" });
    try {
      const answer = await answerQuestion({
        question,
        speaker,
        tail,
        summaries: Array.isArray(ctx.summaries) ? ctx.summaries : [],
        coverage: coverageIn,
        // 内容增量 -> chunk 的 delta.content
        onDelta: (t) => sseChunk({ content: t }),
      });
      // 留档在答案生成后、流结束前(不阻塞返回): 只持久化真正产出正文的问答。
      // coverage 一并落库: 翻记录的人必须能看出"这个答案不是全场的" —— 只有已用条数
      // 没有分母, 120 条既可能是"整场就 120 条"也可能是"3 小时会议的最后 120 条"。
      if (persist) {
        saveQa({
          room: ctx.room || room || who?.room || null,
          meetingId: ctx.meetingId ?? (meetingId || null),
          question,
          answer: answer.text,
          actor: qaActor,
          actorKnown: Boolean(qaActor),
          speakerFilter: speaker || null,
          contextSegs: answer.coverage.coveredSegs,
          totalSegs: answer.coverage.totalSegs,
          coveredFromMs: answer.coverage.coveredFromMs,
        });
      }
      sseFinish(answer.coverage);
    } catch (e) {
      // 流开始后的失败只能发 error 事件就地终止(见 sseAbort 注释)
      console.error(`[qa] LLM 调用失败: ${e.message}`);
      sseAbort(e.message);
    } finally {
      res.end();
    }
    // 已写 SSE 响应头并 end, 必须显式 return —— 否则 handleRequest 继续走到
    // 兜底 404 的 send(), 对已结束的响应写头 -> ERR_HTTP_HEADERS_SENT。
    return;
  }

  // ---- 会中滚动摘要的**抽取端点**(仅供 audio-gateway 内网调用) ----
  // body: { meetingId, room?, fromSegId }
  // resp: { coveredToSegId, segCount, decisionsAdded, todosAdded,
  //         decisionsSkipped, todosSkipped }   (字段名与 rollingSummary.js 的日志对齐)
  //
  // 为什么抽取动作在这里而触发在 gateway: 只有本服务持有 LLM 配置, 出网面维持在单一进程
  // (gateway 因此继续不需要 egress 白名单)。取原文与落库都经 gateway 回传 —— 它是唯一
  // 持有数据库连接的进程, 本服务不装 mssql(理由同 saveQa 注释)。
  //
  // 一次 LLM 调用**同时**产出「摘要 + 决议 + 待办」: 摘要是给问答续读用的, 决议/待办是给
  // 纪要面板用的, 两者读的是同一段转写。拆成两次调用不会更准, 只会让同一批内容出网两遍。
  if (url.pathname === "/internal/summarize" && req.method === "POST") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (!internalOk(req)) return send(401, { error: "internal token required" });
    if (!LLM_API_KEY) return send(500, { error: "LLM_API_KEY not configured" });

    let raw = "";
    for await (const chunk of req) raw += chunk;
    let payload = {};
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      payload = {};
    }
    const meetingId = Number(payload.meetingId);
    const fromSegId = Number(payload.fromSegId) || 0;
    if (!Number.isFinite(meetingId) || meetingId <= 0) return send(400, { error: "meetingId is required" });

    try {
      const result = await runSummaryRound({ meetingId, fromSegId });
      return send(200, result);
    } catch (e) {
      // 状态码由 runSummaryRound 挂在 err.status 上; 没挂的一律 502(下游/模型问题),
      // 让 gateway 那边的日志区分得出来"是我们没配好"还是"这一轮该重试"
      console.error(`[summarize] #${meetingId} 抽取失败: ${e.message}`);
      return send(e.status ?? 502, { error: e.message });
    }
  }

  // ---- 纪要正文生成(仅供 audio-gateway 内网调用) ----
  // body: { code, meetingId?, room? }   code 是档案号, 也是本流程的唯一主键
  // 触发方有两处: 会议结束时的即时投递, 与 GenStatus 兜底扫描的补投。两条都打到这里,
  // 因此这里必须自己解决并发互斥(见 runMinuteGeneration 的 gen-claim)。
  //
  // 状态码口径与 /internal/summarize **刻意不同**, 这点必须写清:
  // 投递方 minuteGenerate.postGenerate 对非 2xx 一律 throw 并计一次"投递失败",
  // 兜底扫描随后还会按 maxAttempts 重试。而"生成失败"这件事早已由 gen-result 落到
  // GenStatus=failed 并被扫描按业务规则重排 —— 再用 HTTP 层报一遍只会让同一篇被
  // 重复投递, 且日志里分不清"没送到"和"送到了但没生成出来"。
  // 所以: 只要抢占成功跑完流程(无论成/败)一律 200, 让路(没抢到)也一律 200;
  // 只有"请求本身不成立"(缺 code / 该档案不存在)才回 4xx 让投递方知道自己发错了。
  if (url.pathname === "/internal/generate-minute" && req.method === "POST") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (!internalOk(req)) return send(401, { error: "internal token required" });
    if (!LLM_API_KEY) return send(500, { error: "LLM_API_KEY not configured" });

    let raw = "";
    for await (const chunk of req) raw += chunk;
    let payload = {};
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      payload = {};
    }
    const code = String(payload.code ?? "").trim();
    const meetingId = Number(payload.meetingId) || 0;
    const room = String(payload.room ?? "").trim();
    if (!code && !meetingId && !room) return send(400, { error: "code or meetingId is required" });
    // source=manual 是给「批量回填历史纪要」的运维脚本用的: 只有 manual 才会把过长的旧背景
    // 判为待压缩(见 compileMinuteInput 与 finishMinuteGen 的 manual+过长 条件)。散会即时触发
    // 与兜底扫描都不带这个字段, 依旧走 auto —— 自动生成永远没资格覆盖人工填的背景。
    const source = payload.source === "manual" ? "manual" : "auto";

    const r = await runMinuteGeneration({ code, meetingId, room, source });
    const preClaimFail = r.ok === false && (r.status === 400 || r.status === 404);
    return send(preClaimFail ? r.status : 200, r);
  }

  // ---- P1: 门户身份票兑换(浏览器 → 本服务 → 门户后端) ----
  // 前端从 URL 收到 ?ticket= 后转交这里; 本端点携 appSecret 找门户兑换。
  // appKey/secret 错、票过期/已用、门户停用该应用……对前端一律 401 + portalCode,
  // 不区分细节 —— 细节门户侧日志里有, 这里区分只会帮探测者画像。
  if (url.pathname === "/api/portal-identity" && req.method === "POST") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    // fail-closed: 兑换地址与入口号缺一即拒。未配置的表现是前端拿不到身份、停在匿名态,
    // 而不是拿假票也能换出档案 —— 与 AUDIT_VIEW_TOKEN 的开关语义一致。
    // (appSecret 不在门槛里: 本入口门户按免凭证登记, 详见 PORTAL_APP_SECRET 注释)
    if (!PORTAL_EXCHANGE_URL || !PORTAL_APP_KEYS.length) {
      return send(503, { error: "门户身份未配置(PORTAL_EXCHANGE_URL/PORTAL_APP_KEY[S])" });
    }
    // 来源校验排在读 body 之前: 非自家前端的调用连"这张票有效吗"都不该被告知。
    // 门户把本入口登记为免凭证后, 这道校验是本端点唯一的一次防线(见上面白名单注释)。
    // 服务器上的自测要模拟它: curl -H 'Origin: http://localhost:18080' ...
    const src = requestOrigin(req);
    if (!PORTAL_IDENTITY_ORIGINS.includes(src)) {
      console.warn(`[portal-identity] 拒绝来源不明的兑换请求 src=${src || "(无 Origin/Referer)"}`);
      return send(403, { error: "forbidden" });
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      payload = {};
    }
    const ticket = String(payload.ticket ?? "").trim();
    if (!ticket) return send(400, { error: "ticket is required" });
    // 按配置顺序逐个入口号试。常态只配一个号 → 只敲门户一次, 与单值时代完全一致;
    // 多号并存只出现在门户换号的窗口期(见 PORTAL_APP_KEYS 注释)。
    // 循环必然在最后一轮 return: 上面的 503 门槛保证 KEYS 非空, 而最后一轮 hasRetry 恒 false。
    for (let i = 0; i < PORTAL_APP_KEYS.length; i++) {
      const appKey = PORTAL_APP_KEYS[i];
      // 只有"换个号才可能变好"的拒法才继续试: 40102 这张票是别的入口号签的、40103 这个号
      // 门户已不认(旧号被摘掉后的形态)、401 该号是带凭证档而 secret 不对。
      // 反过来, 票本身无效(40101)或门户故障时换号毫无意义 —— 不做无谓的重试, 免得一次
      // 过期票打出 N 条门户请求、还把限流(42901)提前撞出来。
      const hasRetry = i < PORTAL_APP_KEYS.length - 1;
      let r, j;
      try {
        r = await fetch(PORTAL_EXCHANGE_URL, {
          method: "POST",
          // secret 非空才发这个头: 免凭证档下"根本不发"比"发一个占位值"更贴近真实契约
          headers: {
            "Content-Type": "application/json",
            ...(PORTAL_APP_SECRET ? { "X-App-Secret": PORTAL_APP_SECRET } : {}),
          },
          body: JSON.stringify({ appKey, ticket }),
          signal: AbortSignal.timeout(8000),
        });
        j = await r.json().catch(() => ({}));
      } catch (e) {
        console.error(`[portal-identity] 兑换异常: ${e.message}`);
        return send(502, { error: `门户不可达: ${e.message}` });
      }
      // 门户约定: HTTP 200 + body.code===200 才算成功, 档案在 data 里
      if (r.ok && j.code === 200 && j.data) {
        // 不记 ticket 本身(一次性凭证, 落日志等于留了一份可用副本)
        console.log(
          `[portal-identity] 兑换成功 user=${j.data.userName} dept=${j.data.deptName ?? "-"}`
          + (PORTAL_APP_KEYS.length > 1 ? ` key=${appKey}` : ""),
        );
        // 顺手把这份快照登记成一个短期会话, 供 /api/platform/* 还原 viewer(见
        // portalSessionPut 的注释)。刻意只在**兑换成功**时下发: 失败还发 Cookie 就是
        // 给探测者一个"这台服务认这个 Cookie"的信号, 也把匿名请求变成了带凭据请求。
        const sid = portalSessionPut(j.data);
        res.setHeader("Set-Cookie", portalSessionCookie(sid));
        return send(200, j.data);
      }
      if (hasRetry && (j.code === 40102 || j.code === 40103 || j.code === 401)) {
        console.warn(
          `[portal-identity] 入口号 ${appKey} 被拒 portalCode=${j.code}, 试下一个`
          + `(第 ${i + 1}/${PORTAL_APP_KEYS.length} 个)`,
        );
        continue;
      }
      // 业务拒绝(40101票无效/40102 key不匹配/40103停用/42901限流) → 401 + portalCode 原样透传;
      // HTTP 层异常(5xx/网关页/解析不出 body) → 502: 那是门户侧故障, 不该和"票被拒"混为一谈
      if (j.code && r.ok) {
        console.warn(`[portal-identity] 兑换被拒 portalCode=${j.code}${PORTAL_APP_KEYS.length > 1 ? ` (已试完 ${PORTAL_APP_KEYS.length} 个入口号)` : ""}`);
        return send(401, { error: "门户票据兑换失败", portalCode: j.code });
      }
      console.warn(`[portal-identity] 门户响应异常 http=${r.status} body.code=${j.code ?? "?"}`);
      return send(502, { error: `门户响应异常(HTTP ${r.status})` });
    }
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
}

// ---- 会议总结系统提示词（复用 jitsi/silan-asr-service/app/llm_service） ----
const SYSTEM_PROMPT_BASE = `你是一个专业的会议纪要助手。你可以：
1. 根据会议的转写文本，回答关于会议内容的任何问题（谁说了什么、某个议题的结论、待办事项等）。
2. 当用户请求总结时，生成**简短、忠实于转写原文**的会议总结。

## 总结时的输出格式（Markdown）

### 会议概览
- **时间范围**：[开始时间] - [结束时间]
- **参与设备**：[N] 台
- **发言条数**：[N] 条

以上三项**必须以用户消息里的【会议元信息】与【本场会议转写规模】为准**，不要用转写行的时间戳推断：
- 时间范围：开始时间取【会议元信息】的会议开始时刻；结束时间取所依据内容覆盖到的最后时刻（提问之后不再发生新发言）。转写原文只覆盖会议的最近部分，更早的讨论以无时间戳的摘要/笔记形式给出——它们同属会议内容，不要因为那些段落没有时间戳就把时间范围截短到原文起始处。
- 参与设备：取【会议元信息】的"共 N 台设备加入"（若未提供，再按转写中出现的说话人计数）。
- 发言条数：取【本场会议转写规模】的条数构成，写明总量与本次依据的范围（如"共 443 条，本回答基于其中 270 条"）；不要自行清点转写行数。

### 讨论要点
（按讨论顺序列出主要议题，每个议题一条、至多两句话；只写转写里真实讨论过的内容）

### 结论与待办
（合并为一节：达成的决定和需要跟进的任务各用一行列出，任务能确定负责人时标 @负责人，否则省略；两类都没有就整节省略）

## 总结篇幅与忠实度（重要）
- **宁短勿长**：概览之外控制在 10 行以内；内容本来就少的短会，三五行讲完即可，不要为凑结构把一句话能说完的事拆成多段。
- **措辞尽量贴紧转写原文**：保留发言人原本的说法与用词，优先直接摘引原话中的关键短语；不做文学化改写、不替换同义词、不扩写成更"正式"的表述。
- **只提炼，不加工**：不补充背景解释、不推断意图、不添加转写中没有的信息；没有结论/待办的部分不要硬造小节。

## 注意事项
1. 只基于转写内容回答，不要编造未提及的信息；转写中没有的内容请明确说明"会议记录中未提及"
2. 保持客观中立的语气
3. 转写来自实时语音识别，断句破碎、口语化、个别识别错误（错字/谐音字）是完全可容忍的——请容忍这类噪声，尽最大可能从可辨认内容中提炼总结，不要因此拒答。仅当内容确实极少、或通篇破碎到完全无法归纳出任何话题与结论时，才回复"本次会议转写内容较少，无法生成有效总结。"
4. 回答简洁，用 Markdown 格式`;

// ---- 术语表(热词)注入: 仅问答/总结时生效, 不改写转写原文 ----
// ASR 侧已做词表级确定性纠错(server.py apply_hotwords), 但同音错词千变万化
// (如"光刻"听成"光克"), 词表覆盖不全。这里把正确术语交给 LLM 做语义层纠错:
// 总结/回答时用规范写法, 而不是照抄转写里的错词。
// 词表两节: 裸词行=规范术语列表; "错误=正确"行=纠错映射(ASR 侧只用后者)。
const HOTWORD_FILE =
  process.env.HOTWORD_FILE ??
  path.join(__dirname, "..", "..", "..", "resources", "semiconductor_vocab.txt");

let _glossary = null; // null=未加载; ""=不可用(不重复尝试读盘)
function glossarySection() {
  if (_glossary === null) {
    try {
      const lines = readFileSync(HOTWORD_FILE, "utf8").split("\n");
      const terms = new Set();
      const fixes = [];
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const i = line.indexOf("=");
        if (i < 0) {
          terms.add(line); // 规范术语列表(裸词行)
          continue;
        }
        const wrong = line.slice(0, i).trim();
        const right = line.slice(i + 1).trim();
        if (!right) continue;
        terms.add(right);
        if (wrong && wrong !== right) fixes.push(`${wrong}→${right}`);
      }
      const parts = [];
      if (terms.size) parts.push(`规范术语：${[...terms].join("、")}`);
      if (fixes.length) parts.push(`常见识别错误纠正：${fixes.join("，")}`);
      _glossary = parts.length
        ? `\n\n## 行业术语参考（半导体）\n转写中的专业术语常被听成同音/近音错词（示例："光克"应为"光刻"、"co boss"应为"CoWoS"，实际映射以下方词表为准）。涉及下列术语时优先采用规范写法，但仅在你确信是同一术语的误写时才替换，拿不准就保留原文；不得借纠错改变语义或添加未提及的信息。\n${parts.join("\n")}`
        : "";
      console.log(`[qa] 术语表已加载: ${terms.size} 个术语, ${fixes.length} 条纠错映射`);
    } catch (e) {
      console.warn(`[qa] 术语表不可用(跳过注入): ${e.message}`);
      _glossary = "";
    }
  }
  return _glossary;
}

function systemPrompt() {
  return SYSTEM_PROMPT_BASE + glossarySection();
}

/**
 * OpenAI 标准输入: 从 messages 数组取最后一条 user 消息的文本内容。
 * content 可以是字符串, 也可以是 content part 数组(取各 part 的 text 拼合)。
 * 没有 user 消息或取不到文本时返回空串。
 */
function lastUserMessage(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "user") {
      const c = m.content;
      if (typeof c === "string" && c.trim()) return c;
      if (Array.isArray(c)) {
        const text = c
          .map((p) => (p && typeof p.text === "string" ? p.text : ""))
          .join("")
          .trim();
        if (text) return text;
      }
    }
  }
  return "";
}

/**
 * 从"一整句话"里取候选关键词。
 *
 * 为什么必须有这一层: gateway 的检索是单条 `LIKE %词%`(见其 searchMinutesForQa), 把整句
 * 问题当关键词, 语义就成了"这句话必须在纪要里原样出现过" —— 实测问「产品评审流程的触发
 * 规则最后怎么定的」命中 0 篇, 而正文里逐字写着「产品评审流程触发规则优化」。表现是
 * 「AI 检索永远回答没有检索到相关纪要」, 而库里明明有 —— 功能等于没做。
 *
 * 做法是"去停用词 + 按标点/空白切", 不引中文分词依赖: 问答要的只是几个能进 LIKE 的实词,
 * 不是词性标注。取最长的一小撮(长的更像专名、也更能收敛结果), 上限 3 个是成本闸 ——
 * 每个词在 gateway 那边最多带一个 TranscriptSegment 的 EXISTS 相关子查询, 开销随词数线性涨。
 * 切完什么都不剩(纯停用词的问题)时退回整串, 保持"原样搜这句话"的老行为而不是返回全部。
 */
const QA_STOPWORDS = [
  "什么", "怎么", "怎样", "如何", "为什么", "为何", "哪些", "哪个", "哪里", "多少", "是否",
  "有没有", "请问", "帮我", "我想知道", "介绍一下", "讲讲", "说一下", "以及", "还有", "或者",
  "因为", "所以", "如果", "但是", "这个", "那个", "这些", "那些", "我们", "你们", "他们",
  "一下", "时候", "进行", "通过", "关于", "对于", "需要", "可以", "应该", "已经", "正在",
  "然后", "最后", "主要", "分别", "其中", "有没有人", "大家", "谁",
];

function searchKeywords(text, max = 3) {
  const raw = String(text ?? "").trim().slice(0, 128);
  if (!raw) return [];
  let s = raw.toLowerCase();
  for (const w of QA_STOPWORDS) s = s.split(w).join(" ");
  s = s.replace(/[\s，。、；：？！,.;:!?"'“”()（）【】\[\]《》<>~`@#$%^&*_+=|\\/-]+/g, " ");
  const terms = s
    .split(" ")
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length)
    .slice(0, max);
  return terms.length ? terms : [raw];
}

/**
 * 多关键词的检索结果按档案号合并。
 *
 * termCount(命中了几个词)是"关键词检索"能给出的最接近相关性的信号: 两个词都命中的那篇
 * 几乎总比只命中一个词的更相关, 所以按它降序、再以日期降序兜底。同 code 只留**第一个带
 * snippet 的**命中 —— snippet 是按该词算出来的上下文, 前端只显示一条。
 */
function mergeSearchHits(lists, max = 8) {
  const by = new Map();
  for (const hits of lists) {
    for (const h of hits ?? []) {
      if (!h?.code) continue;
      const cur = by.get(h.code);
      if (!cur) by.set(h.code, { ...h, termCount: 1 });
      else {
        cur.termCount += 1;
        if (!cur.snippet && h.snippet) {
          cur.snippet = h.snippet;
          cur.aiSummary = h.aiSummary ?? cur.aiSummary;
        }
      }
    }
  }
  return [...by.values()]
    .sort(
      (a, b) =>
        b.termCount - a.termCount ||
        String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? ""))
    )
    .slice(0, max);
}

/**
 * 逐关键词并行检索。
 * @param {string[]} terms @param {(term:string)=>Promise<Array|null>} one 单个词的取命中函数
 *   返回 null = 这一路失败(区别于返回空数组 = 这个词确实没命中任何东西)。
 * @returns {{hits:Array, allFailed:boolean, failed:number}} hits 已按 code 合并并按 termCount 排序
 *
 * "只有全挂才算失败"是有意的: 部分词失败时继续用其余词的命中(并在调用方打日志), 因为
 * 少一个词只是召回变窄, 而把一次抖动报成"检索失败"会让用户以为平台坏了 —— 症状是列表页
 * 那个红色错误条, 比"少了几条命中"恶劣得多。
 */
async function searchByTerms(terms, one, max = 8) {
  const rs = await Promise.all(terms.map((t) => one(t).catch(() => null)));
  const failed = rs.filter((x) => x === null).length;
  if (failed === rs.length) return { hits: [], allFailed: true, failed };
  if (failed) console.warn(`[platform] 关键词检索有 ${failed}/${rs.length} 路失败, 命中数会偏小`);
  return { hits: mergeSearchHits(rs.filter((x) => Array.isArray(x)), max), allFailed: false, failed };
}

/** 非流式(stream:false)的 OpenAI 兼容应答体: chat.completion 对象 */
function completionObject({ id, created, model, text, coverage }) {
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
    ],
    // coverage 是项目扩展字段(标准客户端忽略未知字段); 无覆盖信息时不下发
    ...(coverage ? { coverage } : {}),
  };
}

/**
 * 组装上下文并回答一个问题(含超窗口的 map-reduce)。
 *
 * 三级降级, 依次放宽:
 *   1. 滚动摘要 + 最近原文能塞进窗口 -> 一次调用。绝大多数会议走这条。
 *   2. 塞不下 -> 把"摘要没覆盖、又装不进窗口"的那部分原文按轮次分块, 各压成笔记(map),
 *      再连同摘要一起合成答案(reduce)。map 步串行而非常见并发, 见下方注释。
 *   3. map 步跑不完(块数超 QA_MAX_COMPILES / 墙钟预算只够开几块 / 某几块调用失败) ->
 *      **少压几块继续答题**, 并把没压的时段作为 gapText 同时告诉模型与用户。
 *      三种成因都不构成整问失败: 压缩是增益步骤, 它没跑完只是让答案少一段依据。
 *      **绝不**假装覆盖了全场。
 *
 * @param {object} p.coverage 覆盖范围(来自 /qa-context)
 * @param {(chunk:string)=>void} [p.onDelta] 最终答案的 content 增量回调(流式输出用)
 * @returns {Promise<{text:string, coverage:object}>}
 */
async function answerQuestion({ question, speaker, tail, summaries, coverage, onDelta }) {
  const totalSegs = coverage.totalSegs;
  // 「观点总结 · 某人」: 全场滚动摘要整体出局。摘要没有发言人颗粒度 —— 塞进来只会
  // 挤占这个人自己的原文预算, 模型被迫拿"全场会议纪要"去凑个人的观点(片面),
  // 还得靠提示词提醒"区分是谁说的"(模型物理上做不到)。个人分支只用此人自己的料:
  // 原文(按人从会议第一条起取, 见 gateway /qa-context 的 tailFrom) + 超预算时
  // 压缩此人更早的发言。
  const useSummaries = speaker ? [] : summaries;
  const summaryLens = useSummaries.map((s) => String(s.summary ?? "").length);
  const tailLines = tail.map(formatLine);

  const plan = planQaBudget({
    summaryLens,
    tailLines,
    maxChars: LLM_MAX_INPUT_CHARS,
    // 个人分支没有摘要参与竞价: 预算几乎全给此人原文(留 10% 给问题与标注行)
    tailRatio: speaker ? 0.9 : QA_TAIL_RATIO,
  });
  const keptSummaries = useSummaries.slice(Math.max(0, useSummaries.length - plan.keptSummaries));
  const summaryBlocks = keptSummaries.map((s) => `[摘要段] ${s.summary}`);

  // ---- 判定是否需要 map 步 ----
  // 需要压缩的不是"摘要没覆盖的部分"，而是"摘要没覆盖、且**也装不进本次窗口**的部分"。
  // 只看游标会误判: 游标为 0(从未摘过)的会议里, 若全部原文本来就装得进窗口, 那一次调用
  // 就是完整的, 再跑一遍压缩只会引入失真与信息损失。
  // 判据: 游标之后的总条数(tailTotal) 减去实际纳入窗口的条数, 差值就是被丢掉的数量。
  const keptTail = plan.tail;
  const tailSegsUsed = keptTail.length;
  const missingSegs = Math.max(0, (coverage.tailTotal || 0) - tailSegsUsed);

  let compiled = [];
  let compiledChunks = 0;
  let compressedSegs = 0;
  let compiledFromMs = 0;
  let gaps = [];
  let braked = false;
  if (missingSegs > 0) {
    // 被压缩段的下界: 全场分支是"摘要游标之后"(游标前已被摘要覆盖, 再压就重复);
    // 个人分支的材料从会议第一条起算(gateway 对 speaker 从 0 起取尾巴), 压缩必须
    // 同起点才不重不漏 —— 且带 speaker 过滤: 拿全场片段压出来的笔记会混进别人的
    // 发言, 那比"少一段笔记"糟得多(这正是历史上个人分支跳过压缩的原因, 如今
    // /transcript/tail 支持按人过滤, 障碍已消除)。
    const droppedFrom = speaker ? 0 : coverage.coveredToSegId;
    const dropped = await fetchDroppedSegments(coverage.meetingId, droppedFrom, missingSegs, speaker);
    const chunks = buildChunks(dropped, { maxChars: LLM_CHUNK_CHARS });
    // 块数上限之外还有一道墙钟: QA_COMPILE_BUDGET_MS 是"愿意为一段更完整的答案让提问者
    // 多等多久"。计划块数由它反推, 每压完一块再用实测均值重算能否塞得下下一块, 不够就
    // 主动刹车 —— 剩下的块连同区间一起进缺口声明。
    const stopAt = Date.now() + QA_COMPILE_BUDGET_MS;
    let compileEta = QA_COMPILE_ETA_MS;
    const cap = compileCapByBudget({ availableMs: stopAt - Date.now(), etaMs: compileEta, max: QA_MAX_COMPILES });
    if (cap < QA_MAX_COMPILES) {
      console.warn(`[qa] 压缩块数 ${QA_MAX_COMPILES}→${cap}: 预算 ${QA_COMPILE_BUDGET_MS}ms ÷ 单块 ${compileEta}ms`);
    }
    // 块数超上限时**均匀采样, 而不是整体跳过**。旧行为是"压不动就全弃", 于是摘要严重
    // 落后的长会里, 模型只剩下滚动摘要 + 最近 400 条 —— 覆盖面比采 6 块窄得多, 而两种
    // 做法同样会标注"部分覆盖", 没有理由选那个更空的。
    const { picked } = pickChunks(chunks, cap);
    // 串行而不是并发: LLM 网关的 429 就发生在我们对它并发的时候, 而这一层的失败代价不对称
    // —— 少压一个片段等于答案少一段内容, 而慢几秒只是用户多等一会儿(总等待由上面的
    // QA_COMPILE_BUDGET_MS 兜着, 不会因为串行就退化成"等不完")。
    // 单块失败(超时/5xx)一律跳过并计入缺口, **绝不让整问失败**。摘要 + 最近原文本来可以
    // 答出七成, 而一次网关抖动会把这七成一起抹掉 —— 这是最坏的结果。fetchDroppedSegments
    // 的注释早就写了这个立场("压缩是增益步骤, 它挂了应当退回而不是让整个问答失败"), 但 map
    // 循环此前连 try/catch 都没有: 异常一路冒到 /api/qa 的 catch, 流刚开了头就 sseAbort,
    // 用户盯着一个空答案。相应地单块**不重试** —— 重试把最坏等待翻倍, 而这里失败的代价
    // 只是少一段笔记, 两边不对称。
    const taken = [];
    let spentSum = 0;
    for (const c of picked) {
      if (Date.now() + compileEta > stopAt) {
        braked = true;
        break;
      }
      const t0 = Date.now();
      try {
        const note = await callLlmRaw({
          system: COMPILE_SYSTEM_PROMPT + glossarySection(),
          user: buildCompileUserPrompt(c.text, `${hhmmss(c.fromMs)} - ${hhmmss(c.toMs)}`),
          task: "compile",
          timeoutMs: QA_COMPILE_TIMEOUT_MS,
          retries: 1,
        });
        spentSum += Date.now() - t0;
        taken.push(c);
        compiled.push(`【${hhmmss(c.fromMs)} 前后${speaker ? `·${speaker} 的更早发言` : ""}】${note}`);
        compiledChunks += 1;
        compressedSegs += Number(c.count) || 0;
        if (!compiledFromMs) compiledFromMs = Number(c.fromMs) || 0;
      } catch (e) {
        console.warn(`[qa] 片段压缩失败(${hhmmss(c.fromMs)}-${hhmmss(c.toMs)}, ${c.count} 段), 跳过: ${e.message}`);
      }
      compileEta = nextCompileEta({ floorMs: QA_COMPILE_ETA_MS, spentSum, done: taken.length });
    }
    // 缺口按**实际压过的块**算: 采样跳过的、失败跳过的、刹车没跑到的, 三类成因在这个数字
    // 面前是同一件事 —— 模型都没看到。pickChunks 带的计划 gaps 只说了第一类, 拿它当全部
    // 会把后两类瞒下来(声明与实喂对不上, 比不声明更糟)。
    gaps = coverageGaps(chunks, taken);
    // 还有一处不在任何块里的洞: fetchDroppedSegments 单次最多取 2000 条, 差额那段既没进
    // dropped 也不在尾巴里, 上面的块根本不知道它存在 —— 只能按"少取回多少条"这个事实补上。
    const unfetched = Math.max(0, missingSegs - dropped.length);
    if (unfetched > 0 && dropped.length) {
      gaps.push({
        fromMs: Number(dropped[dropped.length - 1].endMs) || 0,
        toMs: tail.length ? Number(tail[0].startMs) || 0 : 0,
        count: unfetched,
      });
      gaps.sort((a, b) => (Number(a.fromMs) || 0) - (Number(b.fromMs) || 0));
    }
    if (gaps.length) {
      console.warn(
        `[qa] 存在未纳入片段: 待压 ${chunks.length} 块 → 实压 ${taken.length} 块` +
          `${braked ? "(墙钟刹车)" : ""}｜缺口 ${gaps.reduce((n, g) => n + (Number(g.count) || 0), 0)} 段`
      );
    }
  }
  // 只报端点齐全的区间: 时刻缺失的缺口(取数失败等)写进 gapText 会变成"08:00:00-…"这种假钟点,
  // 而那正是这一套声明要消灭的东西。这类缺口仍按条数体现(coveredSegs 少算)。
  const gapText = gaps
    .filter((g) => Number(g.fromMs) > 0 && Number(g.toMs) > 0)
    .map((g) => `${hhmmss(g.fromMs)}-${hhmmss(g.toMs)}`)
    .join("、");
  const gapSegs = gaps.reduce((n, g) => n + (Number(g.count) || 0), 0);

  // 覆盖数字与起点各算一次就够(下面发给模型的声明、返回给前端的 coverage 必须同源,
  // 两处分别现算迟早会漂开 —— 漂开的表现是"界面说 700 条, 模型看到的是 550 条")
  const coveredSegs = coveredSegsOf({
    summaries: keptSummaries, tailSegs: tailSegsUsed, speaker, compressedSegs,
  });
  const coveredFromMs = coveredFromMsOf({ keptSummaries, tail, coverage, compiledFromMs });

  const user = buildQaUserPrompt({
    question,
    speaker,
    summaryBlocks,
    compiled,
    tail: keptTail,
    coverage: {
      totalSegs,
      coveredSegs,
      coveredFromMs,
      // speaker 分支是"刻意不用摘要", 不是"摘要装不下被丢弃" —— 不该向模型播报丢弃
      droppedSummaries: speaker ? 0 : summaries.length - keptSummaries.length,
      // 未纳入的**中间**时段(采样跳过 / 单块压缩失败 / 墙钟刹车 / 取数上限四类成因合并)
      gapText,
      // 以下供【会议元信息】与条数构成使用(缺省即不渲染): 组装器知道但模型
      // 从内容里读不到的事实 —— 没有它们, 总结的时间范围会从原文尾巴开始、
      // 发言条数会变成对行数的清点(13widpq8ee 实测两处都错)。
      meetingStartedMs: coverage.meetingStartedMs || 0,
      meetingEndedMs: coverage.meetingEndedMs || 0,
      questionAtMs: coverage.questionAtMs || 0,
      participantCount: coverage.participantCount || 0,
      // 条数构成里的"压缩记录"来源: 全场分支是滚动摘要; 个人分支是此人自己的
      // 压缩笔记(同样该计入构成 —— 同一份过滤口径, 不会造出跨口径谎数)
      summarySegs: speaker ? compressedSegs : keptSummaries.reduce((n, s) => n + (Number(s.segCount) || 0), 0),
      // 全场分支还多一路料: map 步压出来的更早讨论笔记。它必须单列, 否则
      // "包含其中 700 条"与"150 条摘要 + 400 条原文"这两个数在模型眼里对不上账。
      compiledSegs: speaker ? 0 : compressedSegs,
      tailSegs: tailSegsUsed,
      // planQaBudget 从后往前装且保持时序 -> 纳入的正是 tail 末尾的 N 条, 首末即覆盖端点
      tailFromMs: keptTail.length ? msOf(tail[tail.length - tailSegsUsed]) : 0,
      tailToMs: keptTail.length ? endMsOf(tail[tail.length - 1]) : 0,
    },
  });

  const promptChars = user.length;
  if (promptChars > LLM_MAX_INPUT_CHARS) {
    // 预算函数算出来的东西超了自己的预算 = 算法有 bug, 不是"会议太长"。
    // 必须打出来: 沉默地发给模型, 表现是"模型悄悄少看了内容", 正是这一整套改动要消灭的东西。
    console.warn(`[qa] 上下文 ${promptChars} 超出预算 ${LLM_MAX_INPUT_CHARS}(组装逻辑异常, 本次结果可能不完整)`);
  }

  // 最终答案走流式(标准 OpenAI stream:true), 增量即时上抛给 /api/qa 转发给浏览器。
  const text = await callLlmRawStream({ system: systemPrompt(), user, task: "qa", onDelta });

  const complete = coveredSegs >= totalSegs && totalSegs > 0;
  // 摘要欠账 = 游标之后还没被任何一轮滚动摘要吃掉的段数(gateway 的 tailTotal 就是这个数,
  // 不必另算一次)。注意它是"最近的那些段"——游标本就是按 Id 往后推进的。
  // speaker 分支恒 0: 那条链路从第 1 段起取原文、压根不用摘要, 拿全场游标报"欠了几段"
  // 是跨口径的假数(与 /qa-context 里 tailFrom 对 speaker 归零同一立场)。
  const summaryLagSegs = speaker ? 0 : (coverage.tailTotal || 0);
  // 覆盖不全的成因在这里必须分开看: 欠账为 0 却仍不完整, 是"原文装不进窗口"(预算问题,
  // 只能靠压缩兜底); 欠账很大, 是摘要没跟上(链路问题, 会随会议推进/散会补偿自愈);
  // 还有缺口(gapSegs)时, 是压缩这一步没跑完 —— 采样上限、墙钟刹车、单块失败三种。
  // 前端只回一句"基于 X/Y 条", 这几种情况看起来一模一样 —— 所以现场日志要说清是哪一种。
  if (!complete) {
    console.warn(
      `[qa] 覆盖不全 room=${coverage.meetingId ?? "-"}: 全场 ${totalSegs} 段｜入窗原文 ${tailSegsUsed} 段` +
        `｜压缩 ${compiledChunks} 块(${compressedSegs} 段)｜摘要 ${keptSummaries.length} 轮` +
        `｜摘要欠 ${summaryLagSegs} 段` +
        `${gapSegs ? `｜缺口 ${gapSegs} 段${braked ? "(墙钟刹车)" : ""}${gapText ? `: ${gapText}` : ""}` : ""}`
    );
  }
  return {
    text,
    coverage: {
      totalSegs,
      coveredSegs,
      coveredFromMs,
      summaryRounds: keptSummaries.length,
      tailSegs: tailSegsUsed,
      tailDropped: coverage.tailDropped || 0,
      compiledChunks,
      summaryLagSegs,
      // 未纳入的中间时段: 前端与正文生成降级稿说同一句话(见 QaCoverageNote / gapNotice),
      // 只报条数不报区间, 用户无法判断"缺的那段"是不是他正要问的那段。
      gapText,
      gapSegs,
      promptChars,
      // 前端据此在答案下标注"本回答基于 xx:xx 起的 N 条发言"。complete 时不必标注。
      complete,
    },
  };
}

/**
 * 已覆盖条数 = 摘要覆盖条数 + 压缩笔记覆盖条数 + 本次纳入的原文条数。
 *
 * 摘要表的 SegCount 是**每轮各自**的条数; 各轮区间无缝衔接且从第 0 条起, 所以求和就是
 * 覆盖条数 —— 不需要 Id 到序号的映射(那要额外查一次库, 而这个数字只用于展示覆盖范围)。
 * 传入的必须是**实际进入上下文**的摘要(keptSummaries): 用被丢弃的那些算分母, 等于把
 * "没给模型看的内容"也算成覆盖 —— 那正是本次改动要消灭的谎报。
 *
 * compressedSegs 两边都要算: 它是"游标之后、又装不进窗口"那一段被压成笔记的条数, 与摘要
 * 区间和尾巴区间都互不重叠(fetchDroppedSegments 取的就是与尾巴互补的最旧 N 条)。
 * 从前全场分支漏算它, 后果是把"全压完了"的一次问答永远标成"未覆盖全场" —— 一个天天说谎
 * 的警告和一个从不说话的警告一样没用, 所以这个数必须准。
 *
 * 「观点总结 · 某人」走另一条口径: 分母(totalSegs)是按该发言人过滤后的条数,
 * 全场摘要与这个分母毫无关系(相加会算出"覆盖了 300/80 条"这种荒谬数字), 所以
 * speaker 分支**不碰 summaries** —— 覆盖 = 纳入的原文 + 压缩过的该口径片段(两者
 * 同一份过滤口径, 相加合法)。压缩失败/跳过时宁可少报, 由 complete=false 逼出界面提示。
 */
function coveredSegsOf({ summaries, tailSegs, speaker, compressedSegs = 0 }) {
  if (speaker) return tailSegs + compressedSegs;
  return summaries.reduce((n, s) => n + (Number(s.segCount) || 0), 0) + tailSegs + compressedSegs;
}

/**
 * 覆盖起点: 用了摘要就是全场首条; 否则取"本次纳入的最早一条原文"与"最早一段压缩笔记"
 * 里更靠前的那个。
 *
 * 压缩笔记必须参与计算: 它记的正是**比尾巴更早**的讨论, 只看 tail 会把起点报晚一大截,
 * 于是发给模型的声明成了"本次输入最早的内容始于 15:40" —— 而 14:10 那段其实压成笔记给过
 * 它了。少报覆盖范围与多报一样是假话(它会让模型把已看到的早段内容当成不存在)。
 */
function coveredFromMsOf({ keptSummaries, tail, coverage, compiledFromMs = 0 }) {
  if (keptSummaries.length) return coverage.firstSegMs || 0;
  const candidates = [
    tail.length ? Number(tail[0].startMs) || 0 : 0,
    Number(compiledFromMs) || 0,
  ].filter((n) => n > 0);
  if (candidates.length) return Math.min(...candidates);
  return coverage.firstSegMs || 0;
}

/**
 * 取"被窗口预算丢掉"的那段原文: 游标之后**最旧**的 count 条。
 *
 * 不需要额外的上界: 本次窗口纳入的是游标之后**最新**的 tailSegs 条, 而
 * count == tailTotal - tailSegs, 所以"最旧的 count 条"与"最新的 tailSegs 条"正好互补 ——
 * 既不重叠也不留空洞。反过来给它加个 Id 上界, 就是把这个算术关系抄第二遍, 抄错一次
 * 就是一片内容被压缩两遍或一遍都没压。
 *
 * 失败一律退回空数组(而不是抛出): 压缩是"让答案更完整"的增益步骤, 它挂了应当退回到
 * "只用摘要 + 最近原文并如实标注覆盖不全", 而不是让整个问答失败。
 */
async function fetchDroppedSegments(meetingId, afterSegId, count, speaker = "") {
  if (!meetingId) return [];
  const lim = Math.min(2000, Math.max(1, Math.trunc(count) || 200));
  try {
    const r = await gwFetch(
      `${GATEWAY_HTTP}/transcript/tail?meetingId=${encodeURIComponent(meetingId)}` +
        `&afterSegId=${Math.max(0, Number(afterSegId) || 0)}&limit=${lim}` +
        (speaker ? `&speaker=${encodeURIComponent(speaker)}` : ""),
      { signal: AbortSignal.timeout(10_000) }
    );
    if (!r.ok) {
      console.warn(`[qa] 取被丢弃片段失败(#${meetingId}, HTTP ${r.status}): 跳过压缩`);
      return [];
    }
    const data = await r.json().catch(() => ({}));
    return Array.isArray(data.segments) ? data.segments : [];
  } catch (e) {
    console.warn(`[qa] 取被丢弃片段异常(#${meetingId}): ${e.message}, 跳过压缩`);
    return [];
  }
}

/**
 * 跑一轮会中滚动摘要: 取增量原文 -> 一次 LLM 抽取 -> 回传落库。
 *
 * 失败时**不推进游标**(异常抛出, gateway 侧的 inflight 释放后下一轮自然重试) ——
 * 这是整套设计能自愈的关键: 摘要失败只是"这一轮的摘要还没做", 不是"这段会议记录丢了",
 * 原文始终在库里, 下一轮会连着这段一起重摘。
 */
async function runSummaryRound({ meetingId, fromSegId }) {
  // 取增量原文。上限与触发阈值(默认 150)同一量级, 收尾 flush 时可能超过一轮,
  // 由 limit 截断; 被截掉的部分留在下一轮(游标只推进到**实际摘掉**的那条)。
  const r = await gwFetch(
    `${GATEWAY_HTTP}/transcript/tail?meetingId=${meetingId}&afterSegId=${fromSegId}&limit=400`,
    { signal: AbortSignal.timeout(10_000) }
  );
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data?.error ?? `gateway HTTP ${r.status}`), { status: r.status });
  const segments = Array.isArray(data.segments) ? data.segments : [];
  if (!segments.length) {
    // 游标之后没有新转写: 说明上一轮已覆盖到位(gateway 的计数与本查询之间的正常竞态)。
    // 返回成功且不落库, 免得 gateway 把"没有活要干"计成一次失败。
    return {
      coveredToSegId: Number(data.coveredToSegId ?? fromSegId),
      segCount: 0,
      decisionsAdded: 0, todosAdded: 0, decisionsSkipped: 0, todosSkipped: 0,
      skipped: "no new segments",
    };
  }

  const chunks = buildChunks(segments, { maxChars: LLM_CHUNK_CHARS });
  let coveredToSegId = fromSegId;
  let segCount = 0;
  const totals = { decisionsAdded: 0, todosAdded: 0, decisionsSkipped: 0, todosSkipped: 0 };

  for (const chunk of chunks) {
    if (!Number.isFinite(chunk.toId) || chunk.toId <= coveredToSegId) continue;
    const raw = await callLlmRaw({
      system: EXTRACT_SYSTEM_PROMPT + glossarySection(),
      user: buildExtractUserPrompt(chunk.text, `${hhmmss(chunk.fromMs)} - ${hhmmss(chunk.toMs)}`),
      task: "extract",
    });
    const parsed = parseExtraction(raw);
    // 解析失败必须抛出而非跳过这一块: 跳过等于"这段没摘但游标照推", 那部分内容就永久
    // 进不了摘要了。抛出去 -> 本轮整段不推进 -> 下一轮连这段一起重摘。
    if (!parsed.ok) throw Object.assign(new Error(`抽取结果不可用: ${parsed.error}`), { status: 502 });

    // 顺序很关键: **先落纪要、再落摘要**。摘要一落库游标就前移, 若这之后纪要写失败,
    // 这段转写再也不会被重摘 -> 决议/待办永久缺失。反过来最坏是"同一批条目被摘两遍",
    // 而 appendMeetingAi 按 TextKey 去重, 后果只是多几条可人工删除的重复。
    const ai = await postGateway("/meeting", meetingId, "/ai/append", {
      decisions: parsed.decisions,
      todos: parsed.todos.map((t) => ({ ...t, status: "open" })),
    });
    totals.decisionsAdded += ai.decisionsAdded;
    totals.decisionsSkipped += ai.decisionsSkipped;
    totals.todosAdded += ai.todosAdded;
    totals.todosSkipped += ai.todosSkipped;

    const sum = await postGateway("/summary", null, "", {
      meetingId,
      fromSegId: chunk.fromId ?? coveredToSegId,
      toSegId: chunk.toId,
      segCount: chunk.count,
      summary: parsed.summary,
    });
    if (!sum.ok) throw Object.assign(new Error(sum.error ?? "摘要落库失败"), { status: 503 });

    coveredToSegId = chunk.toId;
    segCount += chunk.count;
  }

  return { meetingId, coveredToSegId, segCount, ...totals };
}

/**
 * 经 gateway 写库(POST)。base + /:id + suffix 三段拼出路径, 只在这里统一处理
 * "HTTP 不 ok 时怎么报错", 免得 /summary 与 /ai/append 两处各写一遍状态码判断。
 */
async function postGateway(base, id, suffix, payload) {
  const url = `${GATEWAY_HTTP}${base}${id != null ? `/${id}` : ""}${suffix}`;
  const r = await gwFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  }).catch((err) => {
    throw Object.assign(new Error(`gateway 不可达: ${err.message}`), { status: 502 });
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data?.error ?? `gateway HTTP ${r.status}`), { status: r.status });
  return data;
}

/**
 * 一次 LLM 调用(不重试)。提示词由调用方给全, 本函数只负责出网、超时与耗时指标。
 *
 * 为什么改成"调用方给完整 prompt"而不是继续传 (question, messages): 现在同一个模型
 * 要跑三类任务 —— 问答、结构化抽取、片段压缩。它们的系统提示词与输入格式都不同, 若都
 * 挤进 buildUserPrompt, 就得在里面按 task 分叉; 而这三条路径的**预算算法**也各不相同
 * (问答要留摘要 + 尾巴, 抽取按块, 压缩按片段)。把"怎么拼"留在各调用点、"怎么调"收在
 * 这里, 才不会出现问答改一处、抽取照着抄一遍却抄漏重试的处境。
 */
async function callLlmRawOnce({ system, user, timeoutMs = LLM_TIMEOUT_MS }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1, Number(timeoutMs) || LLM_TIMEOUT_MS));
  const startedAt = process.hrtime.bigint();
  try {
    const resp = await llmFetch(`${LLM_BASE_URL}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${LLM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: LLM_TEMPERATURE,
        max_tokens: LLM_MAX_TOKENS,
        ...LLM_THINKING_BODY,
      }),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw Object.assign(new Error(`HTTP ${resp.status} ${text.slice(0, 200)}`), { status: resp.status });
    }
    const data = await resp.json();
    return String(data?.choices?.[0]?.message?.content ?? "").trim() || "（模型未返回内容）";
  } finally {
    clearTimeout(timer);
    // 单次尝试(含失败/超时)都计入耗时: 网关 5xx 往往也是拖满超时的, 只记成功会把
    // "每次都卡 60s 然后失败"这种最该告警的形态显示成"平均耗时 0"。
    observe("livekit_token_llm_call_duration_seconds",
      Number(process.hrtime.bigint() - startedAt) / 1e9,
      { help: "Duration of one LLM gateway attempt (any outcome)." });
  }
}

/**
 * 带退避重试的 LLM 调用。5xx、429 与网络类错误重试; 4xx 直接失败。
 * @param {object} p
 * @param {string} p.system 系统提示词(已含术语表, 由调用方拼好)
 * @param {string} p.user   用户消息全文
 * @param {string} p.task   固定枚举: qa | extract | compile —— 只用于指标标签
 * @param {number} [p.timeoutMs] 本次调用的超时(覆盖 LLM_TIMEOUT_MS) —— 问答的 map 步用短得多
 * @param {number} [p.retries] 本次调用的尝试次数(覆盖 LLM_RETRIES); 传 1 即"不重试, 失败就地认"
 */
async function callLlmRaw({ system, user, task = "qa", timeoutMs, retries }) {
  const attempts = Math.max(1, Number(retries) || Math.max(1, LLM_RETRIES));
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const out = await callLlmRawOnce({ system, user, timeoutMs });
      metrics.lastLlmAt = Date.now();
      counter("livekit_token_llm_results_total", {
        help: 'LLM calls by final outcome (after retries). Labels: qa|extract|compile.',
        labels: `outcome="ok",task="${task}"`,
      });
      return out;
    } catch (e) {
      lastErr = e;
      const retryable = !e.status || e.status >= 500 || e.status === 429;
      if (!retryable || i === attempts - 1) break;
      console.warn(`[llm:${task}] 调用失败(第 ${i + 1} 次), 退避后重试: ${e.message}`);
      await new Promise((r) => setTimeout(r, LLM_RETRY_DELAY_MS * (i + 1)));
    }
  }
  // 按**最终**结果计一次(不是每次尝试): 重试次数已经体现在耗时指标的样本数里,
  // 结果计数若跟着重试走, "ok 很多但 error 也不少"就分不清是网关抖了一下还是真持续坏了。
  metrics.lastLlmAt = Date.now();
  counter("livekit_token_llm_results_total", {
    help: 'LLM calls by final outcome (after retries). Labels: qa|extract|compile.',
    labels: `outcome="error",task="${task}"`,
  });
  throw lastErr;
}

// ---- OpenAI 标准流式输出(stream: true, SSE) ----
// 参考 /v1/chat/completions 的流式协议:
//   请求体加 stream:true(其余参数不变), 响应为 text/event-stream,
//   每个事件一行 `data: {...}`, 事件间以空行分隔; 内容增量在 choices[0].delta.content;
//   流结束时收到 `data: [DONE]`。
// 只用于问答最终答案的**对外**响应; 抽取/压缩(map)仍是内部前置步骤, 继续走非流式。
// 与标准 /v1/chat/completions 的差异刻意只发生在"我们发给浏览器"的那一侧:
// 本服务内部调 LLM 的请求体、SSE 事件格式均与 OpenAI 完全一致。

/** 解析 LLM 的 SSE 流式响应, 把每个 content 增量交给 onContent; 返回累计全文 */
async function consumeLlmSse(resp, onContent) {
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let full = "";
  const feed = (data) => {
    if (!data || data === "[DONE]") return;
    try {
      const obj = JSON.parse(data);
      const delta = obj?.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) {
        full += delta;
        onContent(delta);
      }
    } catch {
      // 非 JSON 的 data 行(如 keep-alive)直接忽略
    }
  };
  const splitEvents = () => {
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of raw.split("\n")) {
        if (line.startsWith("data:")) feed(line.slice(5).trim());
      }
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    splitEvents();
  }
  buf += decoder.decode();
  splitEvents();
  return full;
}

/** 单次流式 LLM 调用(标准 OpenAI 请求体, stream:true) */
async function callLlmRawStreamOnce({ system, user, onDelta }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);
  const startedAt = process.hrtime.bigint();
  try {
    const resp = await llmFetch(`${LLM_BASE_URL}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${LLM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: LLM_TEMPERATURE,
        max_tokens: LLM_MAX_TOKENS,
        stream: true,
        ...LLM_THINKING_BODY,
      }),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw Object.assign(new Error(`HTTP ${resp.status} ${text.slice(0, 200)}`), { status: resp.status });
    }
    const full = await consumeLlmSse(resp, onDelta);
    return full.trim() || "（模型未返回内容）";
  } finally {
    clearTimeout(timer);
    observe("livekit_token_llm_call_duration_seconds",
      Number(process.hrtime.bigint() - startedAt) / 1e9,
      { help: "Duration of one LLM gateway attempt (any outcome)." });
  }
}

/**
 * 带退避重试的流式 LLM 调用(只用于问答最终答案)。
 * 重试语义与非流式不同: **首个 content 增量发出前**失败仍可整轮重试;
 * 一旦发过增量, 客户端已收到半段答案, 中途失败只能就地终止(重放会造成内容重复)。
 * 实现: 增量攒到首个 chunk 到达那一刻才外发 —— 恰好在"可重试窗口"关闭前下单点切换。
 */
async function callLlmRawStream({ system, user, task = "qa", onDelta }) {
  let lastErr;
  for (let i = 0; i < Math.max(1, LLM_RETRIES); i++) {
    const held = [];
    let started = false;
    const emit = (chunk) => {
      if (started) { onDelta(chunk); return; }
      held.push(chunk);
      if (held.length === 1) {
        started = true;
        for (const c of held) onDelta(c);
        held.length = 0;
      }
    };
    try {
      const out = await callLlmRawStreamOnce({ system, user, onDelta: emit });
      metrics.lastLlmAt = Date.now();
      counter("livekit_token_llm_results_total", {
        help: 'LLM calls by final outcome (after retries). Labels: qa|extract|compile.',
        labels: `outcome="ok",task="${task}"`,
      });
      return out;
    } catch (e) {
      lastErr = e;
      const retryable = !e.status || e.status >= 500 || e.status === 429;
      if (started || !retryable || i === LLM_RETRIES - 1) {
        if (started) console.warn(`[llm:${task}] 流式中途失败(已输出部分内容, 无法重试): ${e.message}`);
        break;
      }
      console.warn(`[llm:${task}] 流式调用失败(第 ${i + 1} 次, 尚未输出内容, 可整轮重试): ${e.message}`);
      await new Promise((r) => setTimeout(r, LLM_RETRY_DELAY_MS * (i + 1)));
    }
  }
  metrics.lastLlmAt = Date.now();
  counter("livekit_token_llm_results_total", {
    help: 'LLM calls by final outcome (after retries). Labels: qa|extract|compile.',
    labels: `outcome="error",task="${task}"`,
  });
  throw lastErr;
}

// ===========================================================================
// 「会议纪要管理平台」公开 API 层
// -------------------------------------------------------------------------
// 定位: **适配层 + 信任边界**。两件事, 缺一不可:
//
//   1) 信任边界 —— viewer / isAdmin 只可能由本文件推导出来(见 platformActor)。
//      audio-gateway 的那 22 个平台端点把这两个值当**调用方自报**参数(它没有会话、
//      也没有签名密钥, 复验 JWT 等于把凭据扩散到第二个进程), 所以整条链路上只有
//      本服务能回答"你是谁"。浏览器传来的同名参数一律丢弃: 那是越权的唯一入口 ——
//      只要放过一个 viewer=isAdmin 的 query, 上面所有的权限设计就同时作废, 而且
//      症状是"看起来一切正常"(谁能读出别人的涉密纪要, 不会有任何日志说他不该读)。
//
//   2) 适配 —— 前端的字段名与 gateway 的列名不是一套(api.js 是唯一契约, 逐字照它
//      实现), 差异全部收在下面这一小片 shape* 函数里。宁可在这里多写十行映射,
//      也不要在 gateway 再加一套别名或在前端各页就地兜字段: 那两处都会长出第二套口径。
//
// 组合调用的往返次数: gateway 刻意不做"按人聚合"(platformStats 只有全库口径 —— 它
// 每次查询都得带身份, 而"工作台上下两段讲的是两件事"是前端的产品口径, 不该沉进 SQL)。
// 所以 /stats 由本层并行发 6~7 次 gateway 查询凑出来, 见 buildPlatformStats 的注释。
// 代价是多几次内网往返(都命中同一个 SQL 连接池, 实测单查 ~20ms); 换来的是 gateway 侧
// 一份行集 SQL、一个权限表达式, 不会出现"概览 15 篇、列表 12 行"那种分裂。
// ===========================================================================

/** 与前端 MinutesContext 的 SCOPE_ALL 同值: scope 传这个(或空)表示"全集团", 不下推过滤 */
const SCOPE_ALL = "all";
/** 字典缺色时的中性值, 与前端 MinutesContext 里的 fallback 逐字相同(两边不能各猜一个) */
const DICT_FALLBACK_COLOR = "#8d97a8";
const DICT_FALLBACK_BG = "#f1f3f7";
/** 趋势图要几个点(月)。写进契约的是"近 6 个月连续", 不是"有数据的月份" */
const TREND_MONTHS = 6;
// 平台请求体的上限。人工修订一篇纪要的正文最多数万字, 2MB 已是十倍余量;
// 有这个数在, 一次误贴(或恶意)的超大 body 会在读完时立刻 413, 而不是把堆吃掉。
const MAX_PLATFORM_BODY_BYTES = 2_000_000;

const isOk = (s) => s >= 200 && s < 300;
const normIdent = (v) => String(v ?? "").trim().toLowerCase();

/**
 * 平台请求的可信身份。**只**从两个来源推导, 且有明确的优先级:
 *   1) 门户身份快照(portalSessionGet) —— 服务端验签回来的 SSO 身份, 有它就用它;
 *   2) join token 验签出的 identity —— 仅在**没有**门户会话时兜底(旧 /join 卡片
 *      进来的用户等)。
 * 为什么门户必须优先: join token 里的 identity 是"那场会入会时自报的显示名", 签发后
 * 6h 内一直有效, 且前端离会后会保留(sessionStorage, 历史页验签归属要用)。不排优先级的
 * 实际事故: 用户上午用测试名"Alice"开过会, 下午从门户带票进来(会话是真人魏楚洁),
 * 平台每个请求都捎着 Alice 的 token → 工作台问候、"我主持的"、可见范围全体按 Alice 算,
 * 真人的纪要一篇都看不见。自报名不可能比验签过的 SSO 快照更可信。
 * query 与 body 里的 viewer/isAdmin/operator/requester 一律不进这里 —— 见文件头。
 */
async function platformActor(req) {
  let viewer = "";
  let alias = ""; // 同一自然人的另一个可信标识(门户的 userName / nickName 是两个值)
  let employeeId = ""; // 工号只有门户验签快照才给得出; join token 的 identity 只是自报姓名
  let oaId = "";       // 泛微人员编号同上, 只有门户载荷给得出; 会议室预约按它归户
  let source = "";
  const snap = portalSessionGet(req);
  if (snap) {
    // nickName 优先: 门单(MinuteAttendee.Name)与 Meeting.Host 存的是入会时输入的
    // 显示名, 拿登录号 userName 去比对会把真人判成"不在场" —— 那是最容易漏测的一种
    // 权限错(表现为"我参加的会还要申请查阅")。
    viewer = snap.nickName || snap.userName || "";
    alias = snap.nickName ? snap.userName : "";
    employeeId = snap.employeeId || "";
    oaId = snap.oaId || "";
    source = "portal";
  } else {
    const id = await readIdentity(req);
    viewer = id?.identity ?? "";
    if (viewer) source = "token";
  }
  viewer = String(viewer).trim().slice(0, 128);
  const names = [viewer, alias].map(normIdent).filter(Boolean);
  return {
    viewer: viewer || null,
    // 门户登录号: 与 viewer 的区别是它**只可能是门户给的**、不含会中自报的入会名。
    // 凡"拿本系统之外的账号身份去对东西"的链路只能用它(会议室三页的会话判据就是这一条) ——
    // 拿 viewer 去映射账号，会把"入会时手敲的名字"当成人事系统里的登录号。
    loginName: (snap?.userName ? String(snap.userName) : null),
    // 工号与 viewer 同性质(可信、不可自报), 缺席就是空 —— gateway 侧会回落姓名匹配
    employeeId: employeeId || null,
    // 泛微人员编号: 「我的会议」归户用的唯一键, 只可能是门户给的(同 loginName, 不含会中自报名)。
    // 未经请求指定这条来路, 任何"按他人编号看日程"的写法都无从注入 —— 与对侧曾从会话里自取
    // sys_user.oa_id 是同一件事, 只是现在取数的进程换成了本服务。
    oaId: oaId || null,
    // 管理员有两条来路(并列, 命中其一即可):
    // 1) ADMIN_IDENTITIES 名单(与 viewer 及门户别名逐一比对, 均已归一)。名单留空 = 这条路
    //    谁都不是(fail-closed)。换人只改配置重启, 可见、可审计。
    // 2) 超级管理员账号: 门户登录号(userName)恰为 'admin' 的那一个 —— 公司总管理员,
    //    免配置即拥有全库可见(vis=full)与全库授权审批权; 各场的主持人照旧保有本场审批权,
    //    两路审批互不排斥(产品 2026-10-20 拍板的既定口径)。
    //
    // 与曾被撤掉的 portalAdminSnapshot("门户 roles 含 admin 即管理员")的区别: 那条按**角色
    //   字段**等价整平台权限, 语义不可跨系统平移(门户的 admin 管的是门户的用户/菜单/部门);
    //   这条只认**总管账号的登录号本身**, 与把 'admin' 写进名单是同一语义, 只是免去配置
    //   漏配的隐患。roles 字段依旧只是备查快照、不参与判定(见 portalSessionPut 注释)。
    // join token 来源没有门户快照可用, 自然也走不到第 2 条, 只能走名单(它本来就不该有别的后门)。
    isAdmin: normIdent(snap?.userName) === "admin" ||
      (names.length > 0 && names.some((n) => ADMIN_IDENTITIES.includes(n))),
    source,
  };
}

/**
 * 数据范围 -> gateway 的 companyScope。'all'/空 = 不收窄; 非法字符一律剔除
 *
 * ⚠ scope 与 company 是**两个不同语义**, 绝不能合并成一个条件:
 *   - scope  = 页头「数据范围」切换器, 收敛的是**这个人这次能看见哪些目录**(权限的输入);
 *   - company = 列表页的筛选器, 只在**已经可见的那批里**再挑一家公司(查询条件)。
 * 合并的后果不是查错几行, 而是权限被放宽或收紧到错的那个: 比如把 company 当 scope 下推,
 * 用户在"全集团"范围下按某家公司过滤时, 概览的分母会跟着变成那一家的分母(工作台上的
 * "可见总数"当场对不上列表行数)。两者在 gateway 上也确实是两个参数
 * (companyScope 是 IN 列表、companyKey 是单值等值), 这里保持一比一。
 */
function scopeKeyOf(sp) {
  const raw = String(sp.get("scope") ?? "").trim();
  if (!raw || raw.toLowerCase() === SCOPE_ALL) return "";
  const key = raw.split(",")[0].trim().replace(/[^\w.\-]/g, "").slice(0, 32);
  return key;
}

/**
 * 读列表/检索/统计上的一个筛选参数, 同时接受**正名**与**历史别名**。
 *
 * 正名以 `frontend/src/platform/api.js` 为准: 对外只有 `company` / `cat`。
 * `companyKey` / `categoryKey` 是 gateway 的**列名**, 早期手工 curl 与个别运维脚本照列名
 * 传过, 删掉就会让那些调用静默"筛不到东西", 所以留一层别名。
 * 兼容期: 到 **v2.9.0**(当前 2.7.0 起算两个发版周期)为止, 期间靠下面这条 warn 看是否
 * 还有真实调用方; 届时把 aliases 入参清空即可, 不要长成永久双份逻辑。
 * 规则: 显式写了正名就以正名为准(含正名为空串 = 不筛), 只有正名整个缺席才回退别名。
 */
function spFilter(sp, canonical, ...aliases) {
  if (sp.has(canonical)) return String(sp.get(canonical) ?? "").trim();
  for (const a of aliases) {
    if (!sp.has(a)) continue;
    const v = String(sp.get(a) ?? "").trim();
    if (!v) continue;
    console.warn(`[platform] 参数名 ${a} 已废弃(正名 ${canonical}), 本次仍按 ${a} 生效`);
    return v;
  }
  return "";
}

/**
 * 身份 + 范围 + 附加条件 -> gateway 的 query。
 * 之所以集中成一个函数: /minutes、/platform-stats、/minutes/search 三处必须**同源**
 * (gateway 那边共用一份行集 SQL, 这里只要有一处漏传 viewer, 概览与列表就开始互相打脸)。
 */
function platformQs(actor, sp, over = {}) {
  const p = new URLSearchParams();
  if (actor.viewer) p.set("viewer", actor.viewer);
  if (actor.employeeId) p.set("viewerEmployeeId", actor.employeeId);
  if (actor.isAdmin) p.set("isAdmin", "1");
  const scope = scopeKeyOf(sp);
  if (scope) p.set("companyScope", scope);
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined || v === null || v === "") continue;
    p.set(k, String(v));
  }
  return p;
}

/**
 * 日期筛选值 -> 毫秒时间戳(gateway 的 qpTs 只认数字毫秒)。
 * 前端能给的形态不止一种, 这里全部收口: 'YYYY-MM-DD'(date 控件)、
 * 'YYYY-MM-DDTHH:mm'(datetime-local)、13 位毫秒(RANGE_PRESETS 自己算好的边界)。
 *
 * 不带时区的日期/日期时间一律按**北京时间**解释: 场次时间是 UTC 存储、北京时间展示的,
 * 而本服务跑在 TZ=UTC 的容器里 —— 直接 Date.parse('2026-10-13T08:00') 会把它当成 UTC
 * 零点, 用户选的"13 日 08:00"漂成"13 日 16:00"; 裸日期更糟, 圈进的其实是前一天。
 * 已经带 Z 或 ±HH:MM 的 ISO 串尊重原样(时区是调用方明确指定的, 不该再猜)。
 * to 还要补到当天 23:59:59.999 —— gateway 判的是 StartedAt <= @to, 给零点等于把当天排除。
 *
 * 认不出来返回 null, 由调用方 warn 后**丢掉这一条筛选**: 坏日期只该让那一栏不生效,
 * 既不该 500(整页挂掉), 更不该悄悄当成 1970(表现是"一篇都查不到", 没人会怀疑到参数写错)。
 * 纯数字只认 ≥13 位: 10 位是秒级时间戳, 擅自 ×1000 是猜; 11~12 位对应 1973~2001 年,
 * 不可能是本平台的会议时间 —— 判非法比把它们当毫秒解释更安全。
 */
function toMs(v, { end = false } = {}) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return s.length >= 13 ? Number(s) : null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const t = Date.parse(`${s}T${end ? "23:59:59.999" : "00:00:00.000"}+08:00`);
    return Number.isFinite(t) ? t : null;
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    const t = Date.parse(`${s.replace(" ", "T")}+08:00`);
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/** 取一个日期筛选参数; 缺省或非法都返回"不加这条筛选", 非法时留一条 warn 便于定位 */
function rangeMs(sp, key, { end = false } = {}) {
  const raw = sp.get(key);
  if (raw == null || !String(raw).trim()) return null;
  const ms = toMs(raw, { end });
  if (ms === null) console.warn(`[platform] 无法解析的日期筛选 ${key}=${raw}, 本次忽略该条件(支持 YYYY-MM-DD / YYYY-MM-DDTHH:mm / 毫秒)`);
  return ms;
}

/**
 * 调 audio-gateway 的平台端点。永不 reject。
 * 网络级失败并成 502 是本层唯一的"谎报"(把"连不上"报成上游错误), 但状态码类别没变、
 * 文案里带原因, 且 gwFetch 已经把这类失败计进 upstream_errors_total。
 */
async function gwPlatform(path, { method = "GET", body, timeout = 12_000 } = {}) {
  try {
    const r = await gwFetch(`${GATEWAY_HTTP}${path}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  } catch (e) {
    console.error(`[platform] gateway ${method} ${path} 调用失败: ${e.message}`);
    return { status: 502, data: { error: `服务不可达: ${e.message}` } };
  }
}

/**
 * 拉门户组织架构目录(部门树 + 在职用户)。返回与 gwPlatform 同形的 {status, data}。
 * 凭证 = 入口注册表里的第一个 appKey + PORTAL_APP_SECRET: 门户侧 /portal/auth/directory
 * 的校验口径与 exchange 完全一致, 免凭证档连 secret 都可以不带。
 * RuoYi AjaxResult 的成功载荷在 data 字段下: {code:200, data:{depts, users}}。
 */
async function fetchPortalDirectory() {
  if (!PORTAL_DIRECTORY_URL) {
    return { status: 503, data: { error: "组织架构目录未配置(PORTAL_DIRECTORY_URL), 请联系管理员" } };
  }
  if (!PORTAL_APP_KEYS.length) {
    return { status: 503, data: { error: "门户入口未配置(PORTAL_APP_KEY[S]), 无法调用组织架构目录" } };
  }
  try {
    const r = await fetch(PORTAL_DIRECTORY_URL, {
      headers: {
        "X-App-Key": PORTAL_APP_KEYS[0],
        ...(PORTAL_APP_SECRET ? { "X-App-Secret": PORTAL_APP_SECRET } : {}),
      },
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && Number(j?.code) === 200) {
      // 剔掉门户里的**非真人账号**(内置管理员 userId=1/admin 昵称"超级管理员"、testNN 测试号)。
      // 它们都没有工号, 而邀请通知按"工号优先、姓名兜底"匹配收件人(见 invite-notify) —— 选中了
      // 也发不到任何人手里, 只是白占名单前排。口径刻意保守: 只认登录名的 admin/test 形态与
      // "测试账号"字样, 不用"无工号"一刀切, 免得把工号还没同步进来的新同事一起剔掉。
      // 在这一处剔, 弹窗与以后任何目录消费方同口径。
      const isNonPerson = (u) => {
        if (Number(u?.userId) === 1) return true;
        const login = String(u?.userName || "").toLowerCase();
        return login === "admin" || /^test\d*$/.test(login) || String(u?.nickName || "").includes("测试账号");
      };
      const users = (Array.isArray(j.data?.users) ? j.data.users : []).filter((u) => !isNonPerson(u));
      return {
        status: 200,
        data: { depts: Array.isArray(j.data?.depts) ? j.data.depts : [], users },
      };
    }
    console.warn(`[platform] 门户目录响应异常: HTTP ${r.status} code=${j?.code} msg=${j?.msg ?? ""}`);
    return { status: 502, data: { error: "组织架构目录暂不可用" } };
  } catch (e) {
    console.error(`[platform] 门户目录调用失败: ${e.message}`);
    return { status: 502, data: { error: `组织架构目录不可达: ${e.message}` } };
  }
}


/**
 * 台账表单入参的白名单整形：只取页面该有这几项，文本按后端实体登记的列宽截断，容量收成整数或 null。
 *
 * 在这一层收口而不是把请求体原样转发: 上游是对侧生产库的写入口，多一个字段、超长一个字段
 * 换回来的是框架层的绑定异常或一句看不懂的 SQL 报错，而这里能直接给出"名称超长"这种可执行的提示。
 * 编号只在修改时有值，新增一律不带(带了也不取用，由服务端分配)。
 */
function shapeRoomForm(raw, { withRoomId }) {
  const text = (v, max) => String(v ?? "").trim().slice(0, max);
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  };
  const body = {
    roomName: text(raw?.roomName, 200),
    areaName: text(raw?.areaName, 100),
    roomTypeName: text(raw?.roomTypeName, 100),
    allowMaxNum: num(raw?.allowMaxNum),
    equipment: text(raw?.equipment, 500),
    roomDesc: text(raw?.roomDesc, 500),
    activeFlag: text(raw?.activeFlag, 1) || "1",
    imageUrls: text(raw?.imageUrls, 2000),
    remark: text(raw?.remark, 500),
  };
  if (withRoomId) {
    const id = num(raw?.oaRoomId);
    if (id === null) return null;
    body.oaRoomId = id;
  }
  return body;
}

/**
 * 上游非 2xx -> 浏览器响应。状态码尽量原样透传(见 gateway 平台段的统一口径注释)
 */
function replyUpstream(send, r) {
  if (isOk(r.status)) return send(200, r.data);
  const st = [400, 401, 403, 404, 409, 413, 503].includes(r.status) ? r.status : 502;
  const msg =
    typeof r.data?.error === "string" ? r.data.error
      : typeof r.data?.message === "string" ? r.data.message
        : `gateway HTTP ${r.status}`;
  return send(st, { error: msg });
}

/**
 * 泛微 e-cology 会议室镜像行 → 预约日历既有的房间清单形态。
 * 字段名沿用门户侧 MeetingRoomVo(id / name / groupName / capacity)，日历页因此不必随数据源改动：
 * 它按 `it.deviceId === r.id` 把占用条目归到房间上，两侧必须是同一种编号文本
 * (门户镜像接口下发的是会议室编号的字符串形态，预约条目侧同样是字符串)，
 * 故此处显式 String() 而不是原样透出——台账页要的是可直接比对的数值，两边取法不同。
 * 容量补「人」字: 镜像列是纯人数上限(如 "12")，日历把它当房间名后的一枚小胶囊显示，
 * 单摆一个数字会被读成编号；未登记容量时保持空串，页面按空串不渲染该胶囊。
 * 另带一个 desc(台账的说明列): 实测 130 间在用房里只有 21 间登记了数字容量，而有 113 间在说明里
 * 写着「人数上限7人」这类文本，容量列因此常空。把它一并下发，页面才不至于给九成房间空着第二行。
 * 下发原文而不在此解析出人数: 说明列是自由文本(还见「仅供接待外来访客」「仅限政府、客户使用」)，
 * 拿正则从里面抠数字会把使用限制当成容量。
 * imageUrls 原样透出(逗号分隔的直链文本，拆分归前端一处做): 台账那条路把上游 JSON 整行透出，
 * 本条整形后也给出同名同形的字段，两页才不必各按一种结构取值 —— 一边是字符串一边是数组，
 * 迟早有一页在自己的渲染分支里悄悄 split 一次，然后在那一页上照片永远显示不出来。
 */
function shapeBookingRoom(r) {
  const capacity = String(r?.capacity ?? "").trim();
  return {
    id: String(r?.id ?? ""),
    name: String(r?.name ?? ""),
    groupName: String(r?.area ?? ""),
    capacity: capacity ? `${capacity} 人` : "",
    desc: String(r?.description ?? "").trim(),
    imageUrls: String(r?.imageUrls ?? ""),
  };
}

// ---------------- 会议室三页的三条读与两条写(直连门户库) ----------------
// 停用房间不下发: 日历按房成组画占用，而泛微侧停用的房间仍留着停用前的历史预约，
// 跟着下发等于把一间已经不用的房摆回页面上，且那一格永远只有旧数据。
// 台账一次取全(语句不带 TOP)，因此不存在"被分页切短、静默画出一张缺半边的日历"那种形态。

/**
 * 数据访问层抛出的异常 -> 浏览器可见的 { status, data }
 *
 * 门户库是别人维护的库，它的报错原文是英文的 SQL Server 消息。把
 * 「Invalid object name 'dbo.meeting_room_local'」直接拼进提示语，用户看到的是天书，
 * 而这句话里真正 actionable 的部分（结构不归本仓、该找谁）一个字都没有。故分三档：
 *   400  表单或参数形态不符，原因出自本仓判据，原样递到表单上
 *   503  错误号 208（对象名无效）/ 207（列名无效）—— 表结构与本仓语句依赖的不一致，
 *        即缺表或门户侧改了列名。这不是"网络抖一下"，重试多少次都一样，所以与不可达分开报
 *   502  其余（连不上、超时、查询失败）
 * 后两档的用户话术只说"发生了什么、该做什么"，根因放 detail 随报文下发但不展示给用户：
 * 排障的人从 DevTools 直接取原文，不必翻服务端日志。错误号出自实测（mssql 11 的
 * RequestError 上 number=208/207、code='EREQUEST'），不是照文档猜的。
 */
function mapRoomDbError(e) {
  if (e instanceof RoomBookingParamError || e instanceof RoomLedgerParamError) {
    return { status: 400, data: { error: e.message } };
  }
  const msg = String(e?.message ?? e ?? "").slice(0, 300);
  const num = Number(e?.number ?? e?.originalError?.number ?? 0);
  if (num === 208 || num === 207) {
    console.error(`[room-booking] 门户库表结构与本服务依赖不一致 错误号:${num} ${msg}`);
    return {
      status: 503,
      data: {
        error: "会议室数据表结构与本服务所依赖的不一致（表缺失或列已改名），重试无效，本服务不会自行改动门户库，请联系管理员核对表结构",
        detail: `${msg}｜本仓结构副本与消费方清单见 backend/token-service/sql/portal-meeting-schema.sql`,
      },
    };
  }
  console.error(`[room-booking] 门户库调用失败${num ? ` 错误号:${num}` : ""}: ${msg}`);
  return {
    status: 502,
    data: { error: "会议室数据暂不可达，请稍后重试；持续不可用请联系管理员", detail: msg },
  };
}

/** 台账清单(含停用项) -> 日历要用的房间清单; 停用房间不下发的理由见本节开头的说明 */
async function dbRoomList() {
  const miss = portalDbMissing();
  if (miss) return miss;
  try {
    const store = roomBookingStore();
    const rows = await store.listRooms();
    return {
      status: 200,
      data: rows.filter((r) => String(r?.active ?? "") === "1").map((r) => shapeBookingRoom(r)),
    };
  } catch (e) {
    return mapRoomDbError(e);
  }
}

/** 台账清单原样(含停用项) -> 台账页的 { total, rows } 信封(与对侧 TableDataInfo 同形) */
async function dbRoomLedger() {
  const miss = portalDbMissing();
  if (miss) return miss;
  try {
    const rows = await roomBookingStore().listRooms();
    return { status: 200, data: { total: rows.length, rows } };
  } catch (e) {
    return mapRoomDbError(e);
  }
}

/**
 * 区间内的预约日条目。
 * @param {"occupancy"|"mine"} kind 前者看全体占用(personId 传 null)，后者按本人泛微编号收窄
 */
async function dbBookingOccurrences(kind, actor, from, to) {
  const miss = portalDbMissing();
  if (miss) return miss;
  const store = roomBookingStore();
  const log = {
    info: (fmt, ...a) => console.log(`[room-booking] ${fmtOf(fmt, a)}`),
    warn: (fmt, ...a) => console.warn(`[room-booking] ${fmtOf(fmt, a)}`),
  };
  try {
    const range = normalizeRange(from, to, log);
    if (kind === "mine") {
      const personId = parsePersonId(actor?.oaId, log);
      if (personId === null) {
        // 「这一页为什么是空的」是会被问到的问题，日志里没有这一行就得靠复现去猜。
        // 对外仍是 200 + 空数组: 未绑定泛微编号是既有口径，报 401 会让日历之外的位置
        // 渲染成一张带重试按钮的失败卡，而重试多少次都一样。
        log.warn("{}查询无法归户、返回空列表: 起始日期:{}, 截止日期:{}, 人员编号原文:{}",
          SCENE_MINE, range.fromDate, range.toDate, trimOr(String(actor?.oaId ?? ""), "(未维护)"));
        return { status: 200, data: [] };
      }
      const rows = await store.listMyBookingRows({
        from: range.fromDate, to: range.toDate, personId, rowLimit: QUERY_ROW_LIMIT,
      });
      return { status: 200, data: buildOccurrences(SCENE_MINE, rows, range, personId, log) };
    }
    const rows = await store.listBookingRows({
      from: range.fromDate, to: range.toDate, rowLimit: QUERY_ROW_LIMIT,
    });
    return { status: 200, data: buildOccurrences(SCENE_CALENDAR, rows, range, null, log) };
  } catch (e) {
    return mapRoomDbError(e);
  }
}

/** 空白回落一个占位串(只用于日志回显，不参与任何判定) */
const trimOr = (v, dflt) => (String(v ?? "").trim() ? String(v).trim() : dflt);

/**
 * 台账的新增与修改: 只写 meeting_room_local，不改泛微登记、不改镜像列。
 * 判据移植自对侧 EcologyRoomServiceImpl（那份实现与两条读接口、两份 Mapper XML 已一并摘除，
 * 这里是唯一版本）——形态不符即拒绝，禁止猜测与静默修正:
 * 这一行的值会被日历、我的会议与预约选单三条读链路同时读到，一行猜出来的登记比一次报错难查得多。
 */
async function dbRoomSave(actor, method, form) {
  const miss = portalDbMissing();
  if (miss) return miss;
  const store = roomBookingStore();
  const audit = {
    updatedBy: String(actor?.viewer ?? "").trim().slice(0, 64),
    updatedById: String(actor?.employeeId ?? "").trim().slice(0, 64),
  };
  try {
    if (method === "POST") {
      const row = normalizeRoomLocal(form, { requireArea: true });
      // 重名判定先于分配编号: 判重不过就不该占用一个负数编号(编号一旦发出去就是这一间的凭据，
      // 而本表按 MIN-1 递减，白占一次会让下一间拿到更小的号，两间之间的先后关系变得无法解释)。
      await requireNameAvailable(store, row.roomName, null);
      // 编号由服务端按本表最小值减一递减分配: 它是本页与日历认这一间的唯一凭据，
      // 允许前端指定就能让一次保存把本侧登记挂到别人的泛微编号上。
      row.oaRoomId = (await store.minLocalRoomId()) - 1;
      console.log(`[room-booking] 会议室本侧新增开始: 泛微编号:${row.oaRoomId} 名称=${row.roomName} 区域=${row.areaName} 操作人=${audit.updatedBy}`);
      try {
        await store.insertLocal(row, audit);
      } catch (e) {
        // 并发新增撞 uk_local_oa_room_id: 不静默重试(重试要重新分配编号，而两人都以为建了自己那一间)，
        // 直接把冲突说给人听，让他刷新后重填——刷新即可看到对方刚建出来的那一间。
        if (isUniqueViolation(e)) return { status: 409, data: { error: "两人同时新增会议室，请刷新后重试" } };
        throw e;
      }
      console.log(`[room-booking] 会议室本侧新增完成: 泛微编号=${row.oaRoomId} 名称=${row.roomName}`);
      return { status: 200, data: {} };
    }
    if (form.oaRoomId === null || form.oaRoomId === undefined) {
      return { status: 400, data: { error: "缺少会议室编号，无法保存" } };
    }
    const row = normalizeRoomLocal(form, { requireArea: false });
    row.oaRoomId = Number(form.oaRoomId);
    const localRow = (await store.countLocalRoom(row.oaRoomId)) > 0;
    if (!localRow && (await store.countMirrorRoom(row.oaRoomId)) <= 0) {
      return { status: 400, data: { error: "该会议室既不在泛微台账镜像中、本侧也未登记过，无法保存" } };
    }
    await requireNameAvailable(store, row.roomName, row.oaRoomId);
    if (localRow) {
      if ((await store.updateLocal(row, audit)) <= 0) {
        return { status: 400, data: { error: "该会议室的本侧登记已被删除，请刷新后重试" } };
      }
    } else {
      await store.insertLocal({ ...row }, audit);
    }
    console.log(`[room-booking] 会议室本侧修改完成: 泛微编号=${row.oaRoomId} 名称=${row.roomName} ${localRow ? "覆盖既有行" : "新建覆盖行"}`);
    return { status: 200, data: {} };
  } catch (e) {
    return mapRoomDbError(e);
  }
}

/** SQL Server 唯一索引冲突(2601 违反唯一索引 / 2627 违反主键或唯一约束) */
function isUniqueViolation(e) {
  const n = Number(e?.number ?? e?.originalError?.number ?? 0);
  return n === 2601 || n === 2627;
}

/** 台账内不允许两间同名(镜像行 + 本侧登记行合并判重): 房名是页面上认房间的第一依据 */
async function requireNameAvailable(store, roomName, excludeRoomId) {
  if ((await store.countRoomByName(roomName, excludeRoomId ?? null)) > 0) {
    throw new RoomLedgerParamError(`台账里已有同名会议室「${roomName}」，请换一个名称或改已有的那一间`);
  }
}

/**
 * 把一份登记表单跑到"能算出哪几天订得上"为止，预检端点与登记写侧共用它。
 *
 * 六道校验依次收口在这里与 normalizeBookingForm 里，顺序是有讲究的:
 *   1. 本人须绑定泛微人员编号 —— 它是这场会的归属键，也是取消时唯一的凭据；
 *   2. 表单形态(名称、周期、房间、日期时刻、时段不得已经过去、名单上限) —— 纯函数判定，无库；
 *      其中"已经过去"这条原先只有前端挡，实测服务端照收，绕进去的行在界面上取消不掉；
 *   3. 房间在册且启用 —— 停用房间画在日历上只会有历史占用，不该成为新的去处；
 *   4. 与会人员逐个反查门户目录 —— 只收工号、姓名与编号都由服务端取，查不到人就整单拒绝，
 *      绝不静默把某人从名单里抹掉(名单少一个人，那个人自己不会知道)；
 *   5. 时段占用闸口 —— 与日历同一套展开判据(planFreeDays 内部就是 findOccupancyConflicts)，
 *      逐日给出"这天订不订得上"，撞上时点名是哪一场会、谁登记的。
 *
 * 两个入口共用这一个是刻意的: 预检说"这天空着"而真登记时又说占用，人就会认定页面在骗他。
 * 判据只要有一份住在 handler 里，另一份就迟早会长歪。
 *
 * @returns {Promise<{status:number, data:object} | {store:object, form:object, members:Array, plan:object}>}
 *          前一种是要直接回给调用方的错误信封；后一种带着落库要用的全部材料
 */
async function resolveBookingPlan(actor, raw) {
  const miss = portalDbMissing();
  if (miss) return miss;
  const store = roomBookingStore();
  const log = {
    info: (fmt, ...a) => console.log(`[room-booking] ${fmtOf(fmt, a)}`),
    warn: (fmt, ...a) => console.warn(`[room-booking] ${fmtOf(fmt, a)}`),
  };
  try {
    const personId = parsePersonId(actor?.oaId, log);
    if (personId === null) {
      return {
        status: 400,
        data: { error: "你的门户账号还没有绑定泛微人员编号，无法登记会议。请先在门户「个人中心」补全工号对应关系后重试" },
      };
    }
    // 当前时间取门户库钟: "时段是否已经过去"这条判据必须与那些日期落库用的是同一把钟，
    // 取进程钟会把东八区墙钟的预约按 UTC 判，八小时的偏差足以拦掉正当的登记
    const nowText = await store.portalNowText();
    const form = normalizeBookingForm(raw, {
      personId, bookerName: actor?.viewer, selfEmployeeId: actor?.employeeId, nowText, log,
    });
    if ((await store.countActiveRoom(form.roomId)) <= 0) {
      return { status: 400, data: { error: "这间会议室不在册或已停用，请刷新页面后重新选择" } };
    }
    const members = await resolveJoinerMembers(store, form.joiners, personId, log);
    if (members.error) return { status: 400, data: { error: members.error } };

    const range = normalizeRange(form.beginDate, form.endDate, log);
    const rows = await store.listBookingRows({
      from: range.fromDate, to: range.toDate, roomId: String(form.roomId), rowLimit: QUERY_ROW_LIMIT,
    });
    // 既有占用与本次要占的日段都出自同一个 buildOccurrences —— 判据与页面画的那一格必须同一个来源，
    // 否则"看着空、提交却报占用"的分歧迟早会出现(取数与拆段本身的完成日志由前一条读记，这里不再重复记)
    const existing = buildOccurrences(SCENE_CALENDAR, rows, range, null, {});
    const own = buildOccurrences(SCENE_CALENDAR, [bookingRowForExpansion(form)], range, null, {});
    return { store, log, form, members: members.list, plan: planFreeDays(own, existing) };
  } catch (e) {
    return mapRoomDbError(e);
  }
}

/** 冲突日段的点名文案: 最多列三处就收，全列会把弹窗撑成一面清单，而人要改的从来是第一处 */
function conflictText(hits) {
  const one = (f) => `${f.date} ${minutesToClock(f.startMin)}–${minutesToClock(f.endMin)} 被「${f.title || "未命名会议"}」`
    + `（${f.booker || "登记人未同步"}）占用`;
  const head = hits.slice(0, 3).map(one).join("；");
  return hits.length > 3 ? `${head}；等 ${hits.length} 处` : head;
}

/**
 * 登记前的占用预检(只读，不落库)。
 *
 * 「按天」的预约撞上一部分日子已被占用时，页面上要能逐日看清哪几天订得上、哪几天被谁占，
 * 再由人决定"只订订得上的那几天"还是"回去改日期" —— 口径照 silan-public-page 的高低温箱预约。
 * 返回的 days 是**每一天**一条(含订得上的)，前端据此画那张表，不需要自己再判一次。
 *
 * @returns {Promise<{status:number, data:object}>}
 */
async function dbBookingConflicts(actor, raw) {
  const r = await resolveBookingPlan(actor, raw);
  if (r.status) return r;
  const { form, plan } = r;
  return {
    status: 200,
    data: {
      cycle: form.cycle,
      roomId: form.roomId,
      beginDate: form.beginDate,
      endDate: form.endDate,
      beginTime: form.beginTime,
      endTime: form.endTime,
      totalDays: plan.days.length,
      freeDays: plan.freeDays,
      occupiedDays: plan.occupiedDays,
      allFree: plan.occupiedDays === 0,
      days: plan.days.map((d) => ({
        date: d.date,
        free: d.free,
        hits: d.hits.map((h) => ({
          title: h.title, booker: h.booker,
          beginTime: minutesToClock(h.startMin), endTime: minutesToClock(h.endMin),
        })),
      })),
      freeSegments: plan.freeSegments,
    },
  };
}

/**
 * 登记一场会议(写 meeting_booking + meeting_booking_member)。
 *
 * 编号由服务端在事务里取(本表最小负号减一): 允许前端指定就等于允许把会挂到别人的单号上，
 * 而取号与插入不同事务则会让并发两发分到同一个号，那两行会随后被一次取消一起带走。
 * 判据与闸口见 resolveBookingPlan。
 *
 * skipOccupied 只由「看过预检、确认只登记订得上的那几天」这个动作置真。默认 false 时
 * 任一冲突即整单拒绝 —— 静默挑日子是拿人的预期换一个自作主张的结果，必须他点头。
 * 真跳天时一次登记会落成多行(每个连续空闲段一行)，各自可单独取消，这一点由页面上那句
 * "将按连续日期登记为 N 条预约"事先说清。
 *
 * @param {object} actor platformActor 的产物(须带门户会话)
 * @param {object} raw 请求体
 * @returns {{status:number, data:object}}
 */
async function dbBookingAdd(actor, raw) {
  const r = await resolveBookingPlan(actor, raw);
  if (r.status) return r;
  const { store, log, form, members, plan } = r;
  const skipOccupied = raw?.skipOccupied === true || raw?.skipOccupied === "true";

  let segments = [{ beginDate: form.beginDate, endDate: form.endDate }];
  if (plan.occupiedDays > 0) {
    const hits = plan.days.flatMap((d) => d.hits);
    if (!skipOccupied) {
      return {
        status: 409,
        data: {
          error: `${conflictText(hits)}，请换个时段或另选会议室`,
          detail: `冲突日段 ${hits.length} 处`,
        },
      };
    }
    if (!plan.freeDays) {
      return {
        status: 409,
        data: { error: "这些日子的该时段都已被占用，一天也订不上，请换个时段、改日期或另选会议室" },
      };
    }
    segments = plan.freeSegments;
  }

  const audit = {
    updatedBy: String(actor?.viewer ?? "").trim().slice(0, 64),
    updatedById: String(actor?.employeeId ?? "").trim().slice(0, 64),
  };
  log.info("会议登记开始: 会议室:{}, 区间:{} ~ {}, 时刻:{} ~ {}, 周期:{}, 段落:{} 段, 登记人:{}, 与会:{} 人",
    form.roomId, form.beginDate, form.endDate, form.beginTime, form.endTime, form.cycle,
    segments.length, audit.updatedBy, members.length);
  // 取号在 store 的事务里做(与本条预约、与会名单同提交同回滚)，返回的就是分配到的那些负编号
  const registeredDays = segments.reduce((n, s) => n + segmentDayCount(s), 0);
  let ids;
  try {
    ids = await store.insertBooking({
      oaRoomId: form.roomId,
      topic: form.topic,
      beginTime: form.beginTime,
      endTime: form.endTime,
      createrId: form.createrId,
      bookerName: form.bookerName,
      memberCount: form.memberCount,
      repeatType: form.repeatType,
      remark: form.remark,
    }, segments, members, audit);
  } catch (e) {
    // 走到这里事务已回滚，库里不会留下"会议行在、名单没在"的半条预约，也不会留下前几段
    if (!isUniqueViolation(e)) return mapRoomDbError(e);
    return { status: 409, data: { error: "两人同时登记这场会议，请刷新后重试" } };
  }
  log.info("会议登记完成: 预约编号:{}, 会议室:{}, 名称:{}, 登记天数:{}, 跳过天数:{}",
    ids.join(","), form.roomId, form.topic, registeredDays, plan.occupiedDays);
  return {
    status: 200,
    data: {
      bookingId: ids[0],
      bookingIds: ids,
      registeredDays,
      skippedDays: plan.occupiedDays,
    },
  };
}

/** 一个连续日期段含首尾的天数(段两端都是 'YYYY-MM-DD'，比字典序比不出天数，故换算成时刻) */
function segmentDayCount(seg) {
  const a = Date.parse(`${seg.beginDate}T00:00:00Z`);
  const b = Date.parse(`${seg.endDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 1;
  return Math.round((b - a) / 86400000) + 1;
}

/**
 * 逐个把与会工号换成落库要用的泛微人员编号与姓名快照。
 *
 * 两类失败分开报，因为该做的事不同: 「查无此人」是让登记的人回去核对选人结果，
 * 「未绑定泛微编号」是让管理员补门户账号数据 —— 混成一句"人员无效"，两方都不知道找谁。
 *
 * @returns {{list:Array<{personId:number,personName:string}>} | {error:string}}
 */
async function resolveJoinerMembers(store, employeeIds, personId, log) {
  if (!employeeIds.length) return { list: [] };
  const map = await store.resolvePersons(employeeIds);
  const unknown = [];
  const unbound = [];
  const list = [];
  for (const emp of employeeIds) {
    const hit = map.get(emp);
    if (!hit) { unknown.push(emp); continue; }
    const pid = parsePersonId(hit.oaId, log);
    if (pid === null) { unbound.push(hit.personName || emp); continue; }
    if (pid === personId) continue; // 本人已在登记人位上，不再进名单
    list.push({ personId: pid, personName: (hit.personName || "").slice(0, 200) || `（未同步姓名 ${emp}）` });
  }
  if (unknown.length) {
    return { error: `以下人员在门户里查不到在职账号，请重新选择：${unknown.join("、")}` };
  }
  if (unbound.length) {
    return { error: `以下人员未绑定泛微人员编号，无法记入会议名单：${unbound.join("、")}` };
  }
  return { list };
}

/**
 * 取消本人登记的一场会议(软删，行留库)。
 *
 * 只放开本平台自己登记的行: 泛微镜像行每轮被同步整行覆盖，在这里改它的删除标志，
 * 下一轮同步又会按源侧在册状态把它置回 '0' —— 表现为"取消了又自己回来"，比不给取消更糟。
 * 归属与"是本平台登记的"两条判据同时焊在 SQL 的 WHERE 里(见 SQL_CANCEL_BOOKING)，
 * 因此凭他人单号或泛微单号调用只会得到 0 行影响，不存在"先删了再判断该不该删"的窗口。
 */
async function dbBookingCancel(actor, raw) {
  const miss = portalDbMissing();
  if (miss) return miss;
  const store = roomBookingStore();
  const log = {
    info: (fmt, ...a) => console.log(`[room-booking] ${fmtOf(fmt, a)}`),
    warn: (fmt, ...a) => console.warn(`[room-booking] ${fmtOf(fmt, a)}`),
  };
  try {
    const id = Number(raw?.bookingId);
    if (!Number.isSafeInteger(id) || id >= 0) {
      return { status: 400, data: { error: "只能取消本平台登记的会议；在泛微里订的会请回泛微改期或取消" } };
    }
    const personId = parsePersonId(actor?.oaId, log);
    if (personId === null) {
      return { status: 400, data: { error: "你的门户账号还没有绑定泛微人员编号，无法确认这场会是否由你登记" } };
    }
    const audit = {
      updatedBy: String(actor?.viewer ?? "").trim().slice(0, 64),
      updatedById: String(actor?.employeeId ?? "").trim().slice(0, 64),
    };
    const n = await store.cancelBooking(id, personId, audit);
    if (n <= 0) {
      return { status: 409, data: { error: "这场会不是由你登记的，或已经取消过了，请刷新后重试" } };
    }
    log.info("会议取消完成: 预约编号:{}, 操作人:{}", id, audit.updatedBy);
    return { status: 200, data: {} };
  } catch (e) {
    return mapRoomDbError(e);
  }
}

/** 读 JSON body; 失败时已自行响应并返回 null(调用方 `if (!p) return;`) */
async function readPlatformBody(req, send) {
  let raw = "";
  try {
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_PLATFORM_BODY_BYTES) {
        send(413, { error: "请求体过大" });
        return null;
      }
    }
  } catch (e) {
    send(400, { error: `读取请求体失败: ${e.message}` });
    return null;
  }
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      send(400, { error: "请求体必须是 JSON 对象" });
      return null;
    }
    return v;
  } catch {
    send(400, { error: "invalid json" });
    return null;
  }
}

// ---------------- shape*: gateway 列名 -> 前端契约 ----------------

/** 集团组织字典: companyKey/description/bgColor -> key/desc/bg(前端 api.js 逐字在用) */
function shapeCompany(c) {
  return {
    key: c.companyKey ?? c.key ?? "",
    name: c.name ?? c.companyKey ?? "",
    color: c.color || DICT_FALLBACK_COLOR,
    bg: c.bgColor || c.bg || DICT_FALLBACK_BG,
    desc: c.description ?? c.desc ?? "",
  };
}

/** 类别字典: 同上; codePrefix 一并留给建档表单预览档案号 */
function shapeCategory(c) {
  return {
    key: c.categoryKey ?? c.key ?? "",
    name: c.name ?? c.categoryKey ?? "",
    color: c.color || DICT_FALLBACK_COLOR,
    bg: c.bgColor || c.bg || DICT_FALLBACK_BG,
    codePrefix: c.codePrefix ?? "",
  };
}

/** 场次起止 -> 时长(分钟)。未结束的场次(EndedAt 为空)一律 0, 不猜"到现在为止" */
function durationMinOf(startedAt, endedAt) {
  const s = new Date(startedAt).getTime();
  const e = endedAt == null ? NaN : new Date(endedAt).getTime();
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return 0;
  return Math.round((e - s) / 60000);
}

/** 摘掉一个对象上的 roomName(gateway 的 _mapMeeting / 明细行都带它), 其余字段原样透传。 */
function stripRoomName(row) {
  if (!row || typeof row !== "object") return row ?? null;
  const { roomName, ...rest } = row;
  return rest;
}

/**
 * 录音行 -> 浏览器可见的行。
 * roomName 不发(它就是入会门票); filePath 也不发 —— 它形如 `recordings/<房间名>/<时间戳>-<人>.mp3`,
 * 只删 roomName 等于把房间名藏在路径里照样发出去。两者换成一个 playable 布尔:
 * 浏览器要试听是按 id 走 /api/recordings/:id/url, 拿着路径本身既没用也不该拿。
 * downloadUrl 一并剥: 上游支持 ?withUrl=1 逐条签好地址, 那是内部/运维旋钮(转发时已删该参数,
 * 这里再兜一层, 免得哪天有人从别的口子把 withUrl 带回来)。
 */
function stripRecordingTicket(r) {
  if (!r || typeof r !== "object") return r;
  const { roomName, filePath, downloadUrl, ...rest } = r;
  return { ...rest, playable: String(r.status ?? "") === "completed" && Boolean(filePath) };
}

/**
 * 录音只读接口(list / url)的响应裁剪。解析不出预期结构时返回 null, 由调用方原样透传
 * —— 与其把一个看不懂的响应拍平成空列表(前端会显示"本场没有录音", 于是故障被伪装成
 * 正常空态), 不如把原文发出去让它在控制台里报错。
 *
 * @param {"list" | "url"} kind
 * @returns {string | null} 裁剪后的 JSON 文本
 */
function shapeRecordingRead(kind, text) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data || typeof data !== "object") return null;
  if (kind === "list") {
    if (!Array.isArray(data.recordings)) return null;
    return JSON.stringify({ ...data, recordings: data.recordings.map(stripRecordingTicket) });
  }
  if (typeof data.url !== "string") return null;
  // 试听响应里唯一要摘的是 filePath —— 它内含房间名; url/id/status/ttlSec 正是播放器要用的。
  const { filePath, ...rest } = data;
  return JSON.stringify(rest);
}

/**
 * 历史列表行 -> 下发给浏览器的行: 把「门票」与内部存储路径摘掉。
 *
 * 房间名就是入会地址, 所以它和 join token 是同一类东西 —— 谁拿到就能试着进。列表页
 * 既不需要显示它, 也不需要拿它去取任何东西(录音试听按 id 签、抽屉里的转写/问答/聊天
 * 按 meetingId 取), 于是这里一律不发。gateway 侧保持原样: 它是内网层, 收口只做在这一层。
 *
 * orphan 行的 RowKey 是 `room:<房间名>`, 不改写就等于把房间名换个字段名又发一遍;
 * 换成稳定摘要(同房间恒等, 前端拿它做 React key 与抽屉定位, 不解析其内容)。
 */
function stripHistoryTicket(row) {
  if (!row || typeof row !== "object") return row;
  const out = { ...stripRoomName(row) };
  if (typeof row.key === "string" && row.key.startsWith("room:")) {
    out.key = `orphan:${createHmac("sha256", API_SECRET).update(row.key.slice(5)).digest("hex").slice(0, 16)}`;
  }
  if (Array.isArray(row.recordings)) {
    // filePath 是对象存储里的内部路径, 对浏览器毫无用处(签名按 id 走), 而且它**按房间名
    // 分目录**(recordings/<房名>/<时间戳>-<人>.mp3) —— 只删 roomName 等于把房名藏在路径里
    // 照样发出去。摘掉路径的同时必须把"这条能不能播"替出来, 否则整列录音变灰。
    out.recordings = row.recordings.map((r) => {
      if (!r || typeof r !== "object") return r;
      const { roomName, filePath, ...rest } = r;
      return { ...rest, playable: String(r.status ?? "") === "completed" && Boolean(filePath) };
    });
  }
  return out;
}

/**
 * 列表行(gateway 的 _mapMinuteListRow) -> 前端的 rows。
 * 三个字段是**派生**的, gateway 给不出:
 *   durationMin  —— 行上只有 startedAt/endedAt(时长口径必须是场次墙钟, 不是 audioSec:
 *                   没开录制的会也有真实时长);
 *   myRole       —— 需要"我在这不在", 见 probeMineIds(行上没有名单, 那是逐行子查询);
 *   contentMasked —— 与 vis 同一事实的两种说法, 前端两个都在用, 这里由 vis 算死,
 *                   免得两处判断哪天漂开。
 */
function shapeMinuteRow(row, actor, mineIds) {
  const vis = row.vis ?? "meta";
  const full = vis === "full";
  const viewer = actor.viewer;
  let myRole = "";
  if (viewer) {
    if (row.host && row.host === viewer) myRole = "host";
    else if (mineIds?.has(Number(row.minuteId))) myRole = "attendee";
  }
  return {
    code: row.code ?? null,
    title: row.title ?? "",
    startedAt: row.startedAt ?? null,
    durationMin: durationMinOf(row.startedAt, row.endedAt),
    companyKey: row.companyKey ?? null,
    categoryKey: row.categoryKey ?? null,
    hostName: row.host ?? null,
    attendeeCount: Number(row.attendeeCount) || 0,
    // 出席名单由 gateway 随列表行一并给出(它已经在同一批里查过当页的 MinuteAttendee)。
    // 这里只透传不改写: meta 行 gateway 给的就是 null, 本层若"顺手补个 []"就把上锁
    // 与"确实没人"这两种状态抹成同一种了(口径同下面的 keywords)。
    attendees: Array.isArray(row.attendees)
      ? row.attendees.map((a) => ({ name: a?.name ?? "", role: a?.role === "host" ? "host" : "attendee" }))
      : null,
    myRole,
    // "这行是我主持的": gateway 在列表 SQL 里用 personMatch(姓名+工号双路)算好(见
    // sqlServerStore.buildMinuteScopeSql 的 IsHost)。管理库据此画删除按钮。不复用
    // myRole —— 它按姓名单路比对口径较旧, 而删除闸门在 SQL 里复判的正是 IsHost 这套。
    isHost: row.isHost === true,
    transcriptCount: Number(row.transcriptCount) || 0,
    audioSec: Number(row.audioSec) || 0,
    // 录音段数: 会中反复开关「语音转文字」会在 Recording 里留下多行。gateway 用与 audioSec
    // **同一条归属谓词**算出这个数(见 sqlServerStore.minuteRecordingScopeSql), 所以
    // "0 秒却有 3 段"这种自相矛盾的行不可能出现。列表页据此直说"分 N 段录制", 不再拿
    // audioSec 与会议时长的比值去猜段数(那套反推在多次开关时给出的文案是错的)。
    recCount: Number(row.recCount) || 0,
    // completed 录音的资产总时长(秒, 不与墙钟求交): 净覆盖 audioSec=0 而确有录音时
    // (尾巴段落盘在散会后), 列表的「音频资产」格靠它把整列单位统一成时长。
    recSumSec: Number(row.recSumSec) || 0,
    qaCount: Number(row.qaCount) || 0,
    summary: row.aiSummary ?? null,
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
    vis,
    contentMasked: !full,
    // —— 以下为详情页/后续页面要用的稳定标识(前端按需取, 不参与现有渲染) ——
    meetingId: row.meetingId ?? null,
    minuteId: row.minuteId ?? null,
    // 房间名 = 入会门票, 只在 full 时下发(见 admissionOfJoin 的说明)。
    // 曾经这里是裸透传: 于是"扫一眼纪要库列表"就能拿到别人正在开的会议室地址。
    // 界面不展示它(列表标题刻意不回退房间名、详情 meta 行隐藏归属), 所以收掉零副作用,
    // 唯一使用者是「加入会议」的编号兑换 —— 它已改走 join-ticket。
    roomName: full ? row.roomName ?? null : null,
    endedAt: row.endedAt ?? null,
    status: row.status ?? null,
    host: row.host ?? null,
    dept: row.dept ?? null,
    location: row.location ?? null,
    recorder: row.recorder ?? null,
    creator: row.creator ?? null,
    background: row.background ?? null,
    visibility: row.visibility ?? null,
    contentSource: row.contentSource ?? null,
    contentRev: Number(row.contentRev) || 0,
    genStatus: row.genStatus ?? null,
    archived: row.archived === true,
    generatedAt: row.generatedAt ?? null,
    updatedAt: row.updatedAt ?? null,
    speakerCount: Number(row.speakerCount) || 0,
  };
}

/**
 * 探"这一页里哪些篇我是参与者"。
 * 行上没有出席名单(那是逐行的子查询, gateway 刻意不带), 但有 role=mine 过滤 +
 * minuteIds 收敛 —— 组合起来一次往返就能给整页定 myRole。
 * 失败退回空集: myRole 只是列表上的一个角标, 不该因为一次抖动把整页打死。
 */
async function probeMineIds(actor, sp, rows) {
  const ids = (rows ?? []).map((r) => Number(r.minuteId)).filter((n) => Number.isFinite(n) && n > 0);
  if (!actor.viewer || !ids.length) return new Set();
  const q = platformQs(actor, sp, {
    role: "mine",
    minuteIds: ids.join(","),
    page: 1,
    pageSize: Math.min(PLATFORM_SCAN_PAGE_SIZE, ids.length),
  }).toString();
  const r = await gwPlatform(`/minutes?${q}`, { timeout: 8000 });
  if (!isOk(r.status)) return new Set();
  const items = Array.isArray(r.data?.items) ? r.data.items : [];
  return new Set(items.map((x) => Number(x.minuteId)));
}

/** 查阅申请行: requester/approver/title -> applicant/decidedBy/minuteTitle */
function shapeAccessRequestRow(r, actor) {
  const attendees = Array.isArray(r.attendees) ? r.attendees : [];
  const viewer = actor.viewer;
  return {
    id: r.id,
    code: r.code ?? null,
    minuteTitle: r.title ?? r.roomName ?? "",
    applicant: r.requester ?? "",
    // ⚠ 近似值: AccessRequest 表没有"申请人所属公司"这一列, 这里给的是**该篇纪要的归属
    //   分区**(r.companyKey = Minute.CompanyKey)。逐人公司只在 MinuteAttendee.CompanyKey
    //   里, 而那要按篇拉详情才能取到(N 次往返换一列展示, 不值)。前端目前只用它做副标题,
    //   真要精确值应在 gateway 给申请行补一列, 而不是在这里拼调用。
    applicantCompany: r.companyKey ?? "",
    reason: r.reason ?? "",
    // 申请时勾的级别(诉求) + 当前生效级别(null = 还没批/授权已撤销), 前端据此显示
    // "申请:读写"与"已批准 · 可修订"
    accessLevel: accessLevelWord(r.accessLevel),
    grantedLevel: r.grantedLevel == null ? null : accessLevelWord(r.grantedLevel),
    status: r.status,
    createdAt: r.createdAt ?? null,
    decidedBy: r.approver ?? null,
    decidedAt: r.decidedAt ?? null,
    approveComment: r.approveComment ?? null,
    // 审批权: 管理员, 或该场主持人, 或该场名单内的人(与 gateway decide 里的复验同源)
    canDecide:
      actor.isAdmin ||
      (Boolean(viewer) && (r.host === viewer || attendees.includes(viewer))),
    minuteId: r.minuteId ?? null,
    host: r.host ?? null,
    roomName: r.roomName ?? null,
    startedAt: r.startedAt ?? null,
    attendees,
  };
}

// ---------------- 概览统计的组合 ----------------

/** 本周一 00:00(UTC)的毫秒数。与 gateway platformStats 的"本周"取同一瞬间, 两处才能对上 */
function utcWeekStartMs() {
  const now = new Date();
  const dow = (now.getUTCDay() + 6) % 7;
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - dow);
}

/**
 * 'YYYYMM' -> 'YYYY-MM'。前端契约里趋势的键就叫 **month**(不是 gateway 的 period/date),
 * 因为 DashboardPage 拿去喂 fmtMonth, 而 fmtMonth 是按 '2026-09' 这种 7 字符切 slice(5,7)。
 * 用 date 会把"9 月"渲染成"NaN 月"且只在有数据的那几个月才看得出来 —— 补出来的 0 月点
 * 少了标签, 折线就整体错位。
 * 不做本地时区换算: period 是 gateway 按 UTC 的 StartedAt 分月的既成事实, 这里改口径
 * 只会让趋势图与列表按日期筛选互相矛盾。
 */
const periodToMonth = (p) => {
  const s = String(p ?? "");
  return /^\d{6}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}` : s;
};

/**
 * 趋势补齐成**连续的 6 个月**, 缺月给 0。
 * gateway 的 platformStats 已经在它自己的 JS 侧补过一轮, 这里再兜一层有两个理由:
 *   1) 补零是**展示契约**而不是数据口径 —— 折线图必须等距, 只回"有数据的月份"会让
 *      9 月和 11 月成为相邻两点, 读图的人看到的是"连续两个月"; 前端不做补零。
 *   2) 线上镜像可能还是旧版 gateway(只回非连续的分组结果), 少补一次就画错一条线。
 * 分月走的是 UTC 月序, 与 gateway 那一圈 Date.UTC(y, m-i, 1) 完全同式, 不会两处漂开。
 * 上游一条都没有时保持空数组: 那是"这个范围里没有纪要", 画六根 0 柱子反而像统计挂了。
 */
function fillTrendMonths(trend, months = TREND_MONTHS) {
  if (!trend.length) return [];
  const byMonth = new Map(trend.map((t) => [t.month, t.count]));
  const now = new Date();
  return Array.from({ length: months }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1 - i), 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    return { month: key, count: byMonth.get(key) ?? 0 };
  });
}

/** 字典响应 -> 「key → 颜色」表(取不到就是空表, 由 DICT_FALLBACK_COLOR 兜底) */
function dictColorMap(r, listField, keyField) {
  const list = isOk(r.status) && Array.isArray(r.data?.[listField]) ? r.data[listField] : [];
  return new Map(list.map((x) => [x[keyField] ?? "", x.color || DICT_FALLBACK_COLOR]));
}

/**
 * /stats 的实现: 并行 10 次 gateway 调用凑出前端要的三组数。
 *   [1] platform-stats      全库 KPI + byCompany/byCategory/trend
 *   [2] companies           给"按公司"分布图补字典色(聚合结果只有 key/name/count)
 *   [3] categories          给"按类别"分布图补字典色(同上, 与 [2] 并行, 不多花一次串行往返)
 *   [4] minutes?role=host   hostTotal
 *   [5] minutes?role=host&from=周初   hostWeek
 *   [6] minutes?role=mine&from=周初   attendedWeek
 *   [7] minutes(扫描取行)   visibleTotal(=total) 与 visibleFull(数 vis==='full')
 *   [8] access-requests?status=pending  minePending 与 pendingApproval
 *   [9] minutes?role=mine   attendedTotal(参会名单内的篇数, 含主持 —— 与 [6] 只差一个
 *       from, 同一条 SQL 谓词就是"我在名单内"这件事的第二种时间范围, 不在本层再推一遍)
 *  [10] access-requests?requester=我   mineTotal(我提过的全部申请, 含已处理)
 * 任何一路失败都只把**它自己那格**降级成 0/空数组: 工作台的四张 KPI 卡缺一张仍能读出
 * "另外三张是多少", 而整页 500 只会让人以为平台挂了。降级会打进日志, 不静默。
 * [7] 的代价见 countFromScan。
 */
async function buildPlatformStats(actor, sp) {
  const base = (over) => platformQs(actor, sp, over).toString();
  const weekStart = utcWeekStartMs();
  const scanSize = PLATFORM_SCAN_PAGE_SIZE;
  const [
    statsR, companiesR, categoriesR, hostTotalR, hostWeekR, attendedWeekR, visibleR,
    requestsR, attendedTotalR, myRequestsR, grantStatsR,
  ] = await Promise.all([
    gwPlatform(`/platform-stats?${base({})}`),
    gwPlatform(`/companies`, { timeout: 6000 }),
    gwPlatform(`/categories`, { timeout: 6000 }),
    gwPlatform(`/minutes?${base({ role: "host", page: 1, pageSize: 1 })}`, { timeout: 8000 }),
    gwPlatform(`/minutes?${base({ role: "host", from: weekStart, page: 1, pageSize: 1 })}`, { timeout: 8000 }),
    gwPlatform(`/minutes?${base({ role: "mine", from: weekStart, page: 1, pageSize: 1 })}`, { timeout: 8000 }),
    gwPlatform(`/minutes?${base({ page: 1, pageSize: scanSize })}`, { timeout: 12_000 }),
    gwPlatform(`/access-requests?${base({ status: "pending", page: 1, pageSize: scanSize })}`, { timeout: 8000 }),
    gwPlatform(`/minutes?${base({ role: "mine", page: 1, pageSize: 1 })}`, { timeout: 8000 }),
    // requester 这一路只在有可信身份时发: 没有身份时"我提的申请"这个集合无从定义。
    // 不带 requester 去问 = 拿到全库申请数并把它报成某个匿名用户的数字, 那比 0 更糟。
    actor.viewer
      ? gwPlatform(`/access-requests?${base({ requester: actor.viewer, page: 1, pageSize: 1 })}`, { timeout: 8000 })
      : Promise.resolve(null),
    // 全库授权计数(集团概览的「查阅授权」卡): gateway 侧刻意不带 viewer 谓词, 回的是
    // 四个聚合数字而非单子明细 —— 明细仍由上面 requestsR 那一路按个人口径收敛。
    gwPlatform(`/access-request-stats`, { timeout: 8000 }),
  ]);

  const zero = {
    mine: {
      hostTotal: 0, hostWeek: 0, attendedWeek: 0, attendedTotal: 0, visibleTotal: 0, visibleFull: 0,
    },
    requests: { minePending: 0, mineTotal: 0, pendingApproval: 0 },
    byCompany: [],
    byCategory: [],
    trend: [],
  };
  const degraded = [];
  const totalOf = (r, name) => {
    // r 为 null = 这一路压根没发出去(见上面 requester 那一路的条件), 不是失败, 不打降级
    if (!r) return 0;
    if (!isOk(r.status)) {
      degraded.push(`${name}(HTTP ${r.status})`);
      return 0;
    }
    return Number(r.data?.total ?? 0);
  };

  // 可见总数直接取扫描那一趟的 total(它就是"权限过滤后的行数"), 不必再查一次
  const visibleTotal = totalOf(visibleR, "visibleTotal");
  let visibleFull = 0;
  if (isOk(visibleR.status)) {
    const items = Array.isArray(visibleR.data?.items) ? visibleR.data.items : [];
    visibleFull += items.filter((x) => x.vis === "full").length;
    visibleFull += await countFullBeyondFirstPage(actor, sp, visibleR.data, items.length);
  }

  // 分布图的颜色只存在于字典里(聚合结果只有 key/name/count), 而"未确认集团组织"这一栏
  // 在 gateway 侧是被 GROUP BY 出来的**空串行**(CompanyKey IS NULL, 存量会议全落在这里):
  // 它必须拿中性色而不是任何一家组织的颜色 —— 上色成某家的颜色, 图上就会出现"这家
  // 组织有一坨没人认领的会", 那是会让人去追问的假信号。
  const companyColor = dictColorMap(companiesR, "companies", "companyKey");
  const categoryColor = dictColorMap(categoriesR, "categories", "categoryKey");
  if (!isOk(companiesR.status)) degraded.push(`byCompany-color(HTTP ${companiesR.status})`);
  if (!isOk(categoriesR.status)) degraded.push(`byCategory-color(HTTP ${categoriesR.status})`);
  const bucket = (key, name, colors, count) => ({
    key: key ?? "",
    name: name ?? "",
    color: key ? (colors.get(key) ?? DICT_FALLBACK_COLOR) : DICT_FALLBACK_COLOR,
    count: Number(count) || 0,
  });

  const reqRows = isOk(requestsR.status) && Array.isArray(requestsR.data?.items)
    ? requestsR.data.items.map((r) => shapeAccessRequestRow(r, actor))
    : [];
  if (!isOk(requestsR.status)) degraded.push(`requests(HTTP ${requestsR.status})`);

  const st = isOk(statsR.status) ? statsR.data : null;
  if (!st) degraded.push(`platform-stats(HTTP ${statsR.status})`);
  if (!isOk(grantStatsR.status)) degraded.push(`grant-stats(HTTP ${grantStatsR.status})`);

  return {
    stats: {
      mine: {
        hostTotal: totalOf(hostTotalR, "hostTotal"),
        hostWeek: totalOf(hostWeekR, "hostWeek"),
        attendedWeek: totalOf(attendedWeekR, "attendedWeek"),
        attendedTotal: totalOf(attendedTotalR, "attendedTotal"),
        visibleTotal,
        visibleFull,
      },
      requests: {
        minePending: actor.viewer ? reqRows.filter((r) => r.applicant === actor.viewer).length : 0,
        // 走 gateway 的 requester 过滤拿 total, 而不是像 minePending 那样在扫描回来的
        // 一页里筛: 那个口径是"待批的"(行数天然少, 一页装得下), 而"我提过的全部申请"
        // 会随时间只增不减, 拉一页自己数必然在攒够 scanSize 之后悄悄偏小 —— KPI 偏小
        // 是没人报 bug 的那种错。
        mineTotal: totalOf(myRequestsR, "mineTotal"),
        pendingApproval: reqRows.filter((r) => r.canDecide).length,
      },
      byCompany: (st?.byCompany ?? []).map((x) => bucket(x.companyKey, x.name, companyColor, x.count)),
      byCategory: (st?.byCategory ?? []).map((x) => bucket(x.categoryKey, x.name, categoryColor, x.count)),
      // 上游的月份列名不是一份(period/旧版还叫过 date), 对外只有一份 month(见 periodToMonth)
      trend: fillTrendMonths(
        (st?.trend ?? []).map((x) => ({
          month: periodToMonth(x.period ?? x.month ?? x.date),
          count: Number(x.count) || 0,
        }))
      ),
      // 上游全崩时给 zero(而不是缺字段), 保证 api.js 的 ?? 0 兜得住
      weekNew: Number(st?.weekNew ?? 0),
      pendingArchived: Number(st?.pendingArchived ?? 0),
      uncoded: Number(st?.uncoded ?? 0),
      avgDurationSec: Number(st?.avgDurationSec ?? 0),
      // 全库授权计数: 单路挂了照旧只降级自己这一格(给 0 + degraded), 不拖垮整份 stats
      grantStats: isOk(grantStatsR.status)
        ? {
            pending: Number(grantStatsR.data?.pending ?? 0),
            approved: Number(grantStatsR.data?.approved ?? 0),
            rejected: Number(grantStatsR.data?.rejected ?? 0),
            total: Number(grantStatsR.data?.total ?? 0),
          }
        : { pending: 0, approved: 0, rejected: 0, total: 0 },
    },
    degraded,
    zero,
    allFailed: !st && !isOk(visibleR.status),
  };
}

/**
 * 数"可读正文的篇数"(vis==='full')。
 * gateway 的 Vis 是**计算列**(见其 minuteVisExpr), 列表没有按它过滤的参数, 只能把行拉
 * 回来数。第一页已经在 /stats 的扫描里取回, 这里只补剩下的页, 且封顶
 * PLATFORM_SCAN_MAX_ROWS —— 超出部分不再翻(每翻一页都是一次带权限计算的整表扫描),
 * 代价是"可读正文"在超大规模库里偏小。宁可偏小也不报一个更大的谎:
 * 少算只会让人多点一次列表, 多算会让人以为自己有权限读到其实读不到的东西。
 */
async function countFullBeyondFirstPage(actor, sp, firstPageData, firstPageRows) {
  const total = Number(firstPageData?.total ?? 0);
  if (total <= firstPageRows) return 0;
  const cap = Math.min(total, PLATFORM_SCAN_MAX_ROWS);
  const per = PLATFORM_SCAN_PAGE_SIZE;
  const pages = [];
  for (let p = 2; (p - 1) * per < cap; p++) pages.push(p);
  if (!pages.length) return 0;
  const rs = await Promise.all(
    pages.map((p) =>
      gwPlatform(`/minutes?${platformQs(actor, sp, { page: p, pageSize: per }).toString()}`, { timeout: 12_000 })
    )
  );
  let n = 0;
  for (const r of rs) {
    if (!isOk(r.status)) {
      console.warn(`[platform] 统计可读正文时翻页失败(HTTP ${r.status}), 该数将偏小`);
      continue;
    }
    n += (r.data?.items ?? []).filter((x) => x.vis === "full").length;
  }
  if (total > PLATFORM_SCAN_MAX_ROWS) {
    console.warn(
      `[platform] 可见纪要 ${total} 篇超过扫描上限 ${PLATFORM_SCAN_MAX_ROWS}, ` +
        `visibleFull 只数了前 ${PLATFORM_SCAN_MAX_ROWS} 篇(可调 PLATFORM_SCAN_MAX_ROWS)`
    );
  }
  return n;
}

// ---------------- 正文 HTML 白名单清洗 ----------------

/**
 * 生成正文允许的标签。刻意不含 <h2>/<h3>/<table>/<a>/<img>/<br>:
 * 纪要是要进台账并被别人转发阅读的, 允许链接就等于允许"把内部结论点到外部站点",
 * 允许 img 就等于允许一个带外请求(阅读者是谁, 一次 1x1 的 src 就回传了)。
 */
const MINUTE_ALLOWED_TAGS = new Set(["p", "h4", "ul", "li", "strong", "span"]);
// span 只放行这些 class: hl=AI 标的关键数字/结论; fs-lg/fs-sm=正文行内编辑的加大/减小字号
// (2026-10-15 随工具栏加入)。必须枚举而不是"任意 class 都留": 正文里能带任意 class 名,
// 等于允许内容方反向劫持前端以后新增的任何样式类。
const MINUTE_SPAN_CLASSES = new Set(["hl", "fs-lg", "fs-sm"]);
/** 整段(含内容)丢弃的标签: 只剥标签会把代码变成"看得见的正文" */
const MINUTE_STRIP_WITH_CONTENT = "script|style|iframe|object|embed|link|meta|svg|math|form|input|button|template";

/** 标签间的裸文本转义: 只处理 < > 与不构成实体的 &(模型输出的合法实体保持原样) */
function escapeTextNode(s) {
  return String(s).replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/&(?![a-zA-Z]+;|#\d+;)/g, "&amp;");
}

/**
 * 服务端白名单清洗(LLM 产出的正文落库前必过)。不用第三方库: 本服务没有任何 HTML 解析
 * 依赖, 为一个"已知形状的骨架"引整套 DOM(还要赌它的宽松模式不被畸形输入绕过)不划算。
 *
 * 立场是**默认丢弃**: 认不出的标签一律只保留其文本内容, 属性一律不带过(唯一例外是
 * span 的 class, 且取值只能是 MINUTE_SPAN_CLASSES 名单内)。模型被注入后刷出
 * <img onerror=...> 也只是少个标签。
 *
 * 三条容易漏的真实坑, 都在这份实现里:
 *   1) 注释与 CDATA 先整段删 —— <!-- --><script> 这类历史绕过全靠这一步;
 *   2) 未配对的闭合标签直接丢, 未闭合的在结尾补上 —— 否则一段残缺 HTML 会让前端
 *      整棵 DOM 错位, 表现为"纪要页面样式全乱"而看不出是内容的问题;
 *   3) <p>/<h4>/<li> 允许"隐式闭合"(<p><p>), 这里按同样规则处理, 不把它当成嵌套。
 */
function sanitizeMinuteHtml(raw) {
  let s = String(raw ?? "");
  if (!s.trim()) return "";
  // 模型把整段 HTML 实体化时(&lt;p&gt;…)先解一层再清洗, 否则清洗后留下一屏转义文本 ——
  // 症状是"纪要正文显示成一堆标签代码", 而且只在模型状态不好时复现, 最难归因。
  if (!/<(p|h4|ul|li|strong|span)\b/i.test(s) && /&lt;\s*(p|h4|ul|li|strong|span)\b/i.test(s)) {
    s = s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
  }
  s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, "");
  s = s
    .replace(new RegExp(`<(${MINUTE_STRIP_WITH_CONTENT})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, "gi"), "")
    .replace(new RegExp(`</?(${MINUTE_STRIP_WITH_CONTENT})\\b[^>]*>`, "gi"), "");

  const out = [];
  const stack = [];
  const closeTop = (name) => {
    const i = stack.lastIndexOf(name);
    if (i < 0) return false; // 没人开的闭合标签: 丢
    for (let k = stack.length - 1; k > i; k--) out.push(`</${stack[k]}>`);
    stack.length = i;
    out.push(`</${name}>`);
    return true;
  };
  let last = 0;
  // 只认"看起来像标签"的片段; 认不出的 < 会被当成文本转义掉
  for (const m of s.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]*)/g)) {
    const piece = m[0];
    if (m[3] !== undefined) continue; // 纯文本片段: 由结尾的 slice 统一处理
    out.push(escapeTextNode(s.slice(last, m.index)));
    last = m.index + piece.length;
    const name = m[1].toLowerCase();
    if (!MINUTE_ALLOWED_TAGS.has(name)) continue; // 白名单外: 丢标签, 留内容
    if (piece[1] === "/") {
      closeTop(name);
      continue;
    }
    const selfClosed = /\/\s*$/.test(m[2] ?? "");
    if (name === "p" || name === "h4" || name === "ul" || name === "li") {
      // 块级开标签先把还开着的 p/h4 就地闭合(规则与浏览器 HTML 解析一致)。只认同标签
      // 隐式闭合不够: 编辑器 docHtml 的 div→p 会产出 <p><h4>…<ul>… 的形状, ul 不闭合
      // 开着的 h4 就被吞进标题里(2026-11-11 实发: 保存后整篇变成 <h4><ul>, 页面小节
      // 样式全丢)。嵌套列表(li 里再开 ul)合法, 不受影响 —— 这里只闭合 p/h4。
      while (stack[stack.length - 1] === "p" || stack[stack.length - 1] === "h4") {
        closeTop(stack[stack.length - 1]);
      }
    }
    if (name === "p" || name === "h4") {
      // 同标签相邻(<p><p>)沿用旧的隐式闭合语义 —— while 已覆盖, 保留分支只为可读
      if (stack[stack.length - 1] === name) closeTop(name);
    } else if (name === "li") {
      if (stack[stack.length - 1] === "li") closeTop("li");
      // 裸 <li>(模型偶尔漏掉 <ul>): 补一个 ul 包起来, 比丢弃结构更好读
      if (!stack.includes("ul")) {
        out.push("<ul>");
        stack.push("ul");
      }
    } else if (name === "span") {
      const cls = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(m[2] ?? "");
      const v = (cls?.[1] ?? cls?.[2] ?? cls?.[3] ?? "").trim().toLowerCase();
      if (!MINUTE_SPAN_CLASSES.has(v)) continue; // 名单外的 span 不带任何语义, 连标签一起丢
      // 必须把 class 一起放行: 提示词就是让模型用 <span class="hl"> 标关键数字/结论,
      // 前端按 .hl 上底色。这里若退化成裸 <span>, 清洗"通过"了但高亮全丢,
      // 表现是"纪要里那些重点一个都没标出来", 而内容看起来完全正常 —— 没人会怀疑清洗层。
      out.push(`<span class="${v}">`);
      stack.push(name);
      if (selfClosed) closeTop(name);
      continue;
    }
    out.push(`<${name}>`);
    stack.push(name);
    if (selfClosed) closeTop(name);
  }
  out.push(escapeTextNode(s.slice(last)));
  while (stack.length) out.push(`</${stack.pop()}>`);
  let html = out.join("").replace(/<(p|h4|ul|li|strong)>\s*<\/\1>/g, "").trim();
  if (html.length > MINUTE_MAX_CONTENT_CHARS) {
    // 截在最后一个完整标签之后: 半截标签会被下一轮的转义变成可见文本, 比少一段内容糟
    const cut = html.lastIndexOf(">", MINUTE_MAX_CONTENT_CHARS);
    html = html.slice(0, cut > 0 ? cut + 1 : MINUTE_MAX_CONTENT_CHARS);
  }
  return html;
}

/** 正文 -> 纯文本(跨纪要问答的取材用: 提示词里给 HTML 只会白烧 token 并诱导模型模仿) */
function htmlToText(html) {
  return String(html ?? "")
    .replace(/<\s*(h4)\b[^>]*>/gi, "\n## ")
    .replace(/<\s*li\b[^>]*>/gi, "\n- ")
    .replace(/<\s*\/?\w[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/** 宽松解析"模型只输出 JSON 对象"的返回(容忍 ```json 包裹与前后寒暄) */
function parseJsonBlock(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return { ok: false, error: "模型未返回内容" };
  const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return { ok: false, error: `返回中未找到 JSON 对象: ${raw.slice(0, 120)}` };
  try {
    return { ok: true, obj: JSON.parse(stripped.slice(start, end + 1)) };
  } catch (e) {
    return { ok: false, error: `JSON 解析失败: ${e.message}` };
  }
}

// ---------------- 纪要正文生成 ----------------

const MINUTE_GEN_SYSTEM_PROMPT = `你是企业会议纪要撰写人。输入是一场会议的转写原文(或其分段压缩笔记)与该场的既有台账信息。只输出一个 JSON 对象，不要输出其它文字，也不要用 Markdown 代码块包裹。

JSON 结构：
{
  "content": "纪要正文，HTML",
  "aiSummary": "一句话摘要，不超过 80 字，纯文本，不要出现标签",
  "background": "会议背景，两句话以内",
  "keywords": ["关键词", "……"]
}

content 是纪要唯一正文，**所有条目的文字合计尽量不超过 150 字**(小标题不计)。最多两个小节，各以一个 <h4> 开头，确实没有内容的小节整节省略：
<h4>结论与待办</h4><ul><li>至多 5 条，每条一句话(不超过 20 字)，写"定了什么"或"谁做什么（期限）"，不写"讨论了"</li></ul>
<h4>讨论要点</h4><ul><li>至多 3 条，每条不超过 20 字，只留有信息量的过程结论</li></ul>
装不下时**删条目**，而不是把每条写长：会议越长、议题越多，越只保留全局性的结论，单点技术细节与重复表述一律不写。
不要写"会议概况"这类小节(时间、主持人、参会人已有台账)，也不要写"其他/风险/下次安排"这类兜底小节。

HTML 白名单：只允许 <p> <h4> <ul> <li> <strong> 与 <span class="hl">(hl 只用来标关键数字、日期、结论)。
任何其它标签、任何属性、任何 Markdown 记号(#、**、行首 - )都会被服务端丢弃，不要用。

硬性要求：
1. 只写输入里实际出现的事实。人名、数字、日期、型号一律照原文，不得推断、补全或换算。
2. 没达成的事不能进"结论与待办"；"再看看""回头同步"这类直接不写。
3. 转写来自实时语音识别，有断句破碎与同音错字：可以顺句，不能改义。拿不准的专有名词保留原文。
4. keywords 至多 3 个，每个不超过 12 字，是这篇纪要的主题词(项目名、器件名、议题类别)，不是"会议/讨论"这类空词。
   转写由语音识别生成，专名里混着同音错听词：keywords 只收你**确信含义正确**的词 —— 与上方术语表能对上、
   或上下文里反复印证过的。拿不准的词宁缺毋滥直接不收(少给一两个没有任何问题)，
   更不许把疑似错听词自行"修正"成别的词再收进来。
5. background：输入里【会议背景】已有内容时**原样返回那句话**(不要改写、不要扩写)；
   标注为"空"或"旧稿过长已废弃"时，按会议内容另写新背景 —— **两句话以内**，只概括议题与目的，
   不复述结论细节(那是正文的事)、不罗列决策内容。
6. 不复述原话、不写"讨论热烈/一致同意/圆满成功"这类无信息量的话；同一件事不能既进
   "结论与待办"又进"讨论要点"。字数按 content 那条预算执行：转写原文短就写得更短，
   原文长、议题多可以略多写一两条，但不能成倍超出去。`;

/**
 * 背景是否「旧长文」: 句末标点 >2 个, 或整段 >100 字。
 * 2 句以内的正常背景都不会命中; 命中即按"该被压缩"处理(判取材与判回写共用同一口径)。
 */
function bgIsOverlong(s) {
  const t = String(s ?? "");
  return (t.match(/[。！？；]/g) || []).length > 2 || t.length > 100;
}

/** 取该场的转写原文(只留链路A: 链路B 是 AEC 对照用的 Fake, 混进来就是假发言) */
async function fetchTranscriptForGen({ meetingId, room }) {
  const q = meetingId
    ? `meetingId=${encodeURIComponent(meetingId)}`
    : `room=${encodeURIComponent(room)}`;
  const r = await gwPlatform(`/transcript?${q}`, { timeout: 15_000 });
  if (!isOk(r.status)) throw Object.assign(new Error(r.data?.error ?? `取转写失败 HTTP ${r.status}`), { status: r.status });
  return (Array.isArray(r.data?.segments) ? r.data.segments : [])
    .filter((s) => String(s.link ?? "A") === "A")
    .map((s) => ({
      participant: s.participant ?? "",
      speaker: s.speaker ?? s.participant ?? "",
      speakerLabel: s.speakerLabel ?? null,
      text: String(s.text ?? ""),
      startMs: Number(s.startMs) || 0,
      endMs: Number(s.endMs) || 0,
    }));
}

/**
 * 组装一次"多件套"生成的输入。
 *
 * 超长转写走**分段压缩 + 全量合成**, 不是截断: 与 /api/qa 的 map-reduce 同一套思路
 * (buildChunks 按说话人轮次切块, 切点绝不落在半句话中间)。块数超上限时分三级:
 *   L1 摊薄每块预算(质量换覆盖, 一段不丢) → L2 均匀采样块数(覆盖换"能出稿", 缺口显式)
 *   → L3 连一块都取不出来才判失败。
 *
 * L2 是对旧"直接判失败"立场的**有意改口**。原来的理由(纪要少了一半内容却标着"生成成功",
 * 比生成失败难发现得多)依旧成立, 但解法不该是拒发 —— 拒发的下场是这篇永远空白着, 而
 * 读者只知道"生成失败", 不知道其实有 60% 的内容本可以救回来。所以降级的前提是缺口必须
 * 出现在三处: 给模型的输入里(禁止它推断)、正文首段(gapNotice 拼的声明)、台账的 GenError
 * (partial-coverage 标记, 供详情页提示与后续人工判断)。缺任何一处, 这一档就不该开。
 */
async function compileMinuteInput({ code, meetingId, meta, segments, summaries, decisions, todos, deadlineAt, source = "auto" }) {
  const tail = (v) => (Date.now() > v ? "生成超时(已达本轮硬截止), 提前终止取材" : "取材失败");
  const facts = [
    `【档案号】${code || "(未编号)"}`,
    `【会议标题】${meta.title || "(无标题)"}`,
    meta.roomName ? `【房间名】${meta.roomName}` : "",
    `【开始时间】${meta.startedAt || "未知"}`,
    meta.endedAt ? `【结束时间】${meta.endedAt}` : "【结束时间】未结束",
    meta.companyName ? `【归属集团组织】${meta.companyName}` : "",
    meta.categoryName ? `【会议类别】${meta.categoryName}` : "",
    meta.host ? `【主持人】${meta.host}` : "",
    meta.attendees?.length
      ? `【参会名单】${meta.attendees.map((a) => (a.role === "host" ? `${a.name}(主持)` : a.name)).join("、")}`
      : "",
    meta.dept ? `【承办部门】${meta.dept}` : "",
    meta.location ? `【地点】${meta.location}` : "",
    meta.recorder ? `【记录人】${meta.recorder}` : "",
    meta.background
      ? (source === "manual" && bgIsOverlong(meta.background)
        // 不给模型照抄的机会: 旧长文直接不进输入, 要求按内容重写(回写侧 manual+过长 会覆盖旧值)
        ? "【会议背景】(旧稿过长已废弃: 请据会议内容另写至多 2 句的新背景)"
        : `【会议背景】${meta.background}`)
      : "【会议背景】(空)",
  ].filter(Boolean).join("\n");

  const aiBlock = [
    decisions?.length ? `【已有决议】\n${decisions.map((d) => `- ${d.text}${d.owner ? `(负责人 ${d.owner})` : ""}`).join("\n")}` : "",
    todos?.length ? `【已有待办】\n${todos.map((t) => `- ${t.text}${t.owner ? `(负责人 ${t.owner})` : ""}${t.status === "done" ? "[已完成]" : ""}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");

  const summaryBlock = summaries?.length
    ? `【会中滚动摘要】\n${summaries.map((s) => `- ${String(s.summary ?? "").trim()}`).join("\n")}`
    : "";

  const overhead = facts.length + aiBlock.length + summaryBlock.length + 1200; // 1200: 系统提示词的余量
  const budget = Math.max(4000, LLM_MAX_INPUT_CHARS - overhead);
  const lines = segments.map(formatLine);
  const joined = lines.join("\n");

  if (joined.length <= budget) {
    // 一次调用就装得下: 这是绝大多数会议的常态, 覆盖天然完整
    return {
      facts, aiBlock, summaryBlock,
      body: `【会议转写原文(${segments.length} 段)】\n${joined}`,
      segs: segments.length, notes: 0,
      coverage: { partial: false, totalSegs: segments.length, pickedSegs: segments.length, notes: 0, gaps: [], gapText: "", spread: false },
    };
  }

  const chunks = buildChunks(segments, { maxChars: LLM_CHUNK_CHARS });
  if (!chunks.length) throw new Error(tail(deadlineAt));

  // ---- L1 摊薄: 只超一点点时, 把每块正文预算抬到"刚好落在块数上限内" ----
  // 块数 = 总长 / 每块预算, 所以想少开几次 map 调用就把分母放大。代价是每次 map 要压缩
  // 更多原文(笔记粒度变粗) —— 这是"质量换覆盖", 但仍**一段没丢**, 比下面 L2 划算得多。
  let use = chunks;
  if (chunks.length > MINUTE_GEN_MAX_COMPILES) {
    const need = Math.ceil(joined.length / MINUTE_GEN_MAX_COMPILES);
    if (need <= MINUTE_GEN_CHUNK_CHARS_MAX) {
      console.log(
        `[minute-gen] code=${code} 摊薄分块预算 ${LLM_CHUNK_CHARS}->${need}` +
          `(块数 ${chunks.length}->待定, 仍保全覆盖全部 ${segments.length} 段)`
      );
      const spread = buildChunks(segments, { maxChars: need });
      if (spread.length) use = spread;
    }
  }

  // ---- L2 均匀采样: 摊薄到顶还超, 才放弃"全覆盖"换取"能出稿" ----
  // 判失败的旧做法会把整篇正文推给人工(而记录人多半不会去点), 换成分级降级后缺口必须
  // 变成看得见的东西: gaps 既写进给模型的输入(禁止它推断未纳入区间), 也由调用方拼成
  // 正文首段的声明(见 gapNotice)。取"前 N 块"是这里最危险的写法 —— 那份稿子长得像完整的。
  //
  // 块数不只由 MINUTE_GEN_DEGRADE_COMPILES 决定, 还要被**剩余墙钟**再卡一道。24 块 × 单块
  // 十几秒只是纸面账: callLlmRaw 内部还带一轮重试, 网关抖起来单块能吃掉一分多钟, 于是固定
  // 24 的真实下场是跑到第十几块被 deadline 掐死 —— 而那一掐是 throw, 前面十几块的笔记白压缩、
  // 整篇仍推给人工。所以先按"距墙钟刹车线还剩多久"算出敢开几块, 中途不够就当场停下并把后面
  // 的区间并进 gaps(变成读者看得见的声明)。宁可少覆盖一段并写明, 也不要什么稿子都没有。
  const compileEnd = deadlineAt - MINUTE_GEN_REDUCE_RESERVE_MS;
  let compileEta = MINUTE_GEN_COMPILE_ETA_MS;
  const cap = compileCapByBudget({
    availableMs: compileEnd - Date.now(), etaMs: compileEta, max: MINUTE_GEN_DEGRADE_COMPILES,
  });
  if (cap < MINUTE_GEN_DEGRADE_COMPILES) {
    console.warn(
      `[minute-gen] code=${code} 降级档块数 ${MINUTE_GEN_DEGRADE_COMPILES}→${cap}: ` +
        `距墙钟刹车线只剩 ${compileEnd - Date.now()}ms(单块按 ${compileEta}ms 估, 已给正文生成留 ${MINUTE_GEN_REDUCE_RESERVE_MS}ms)`
    );
  }
  const sel = pickChunks(use, cap);
  if (!sel.picked.length) throw new Error(tail(deadlineAt));

  const notes = [];
  const taken = [];
  let spentSum = 0;
  let braked = false;
  for (const c of sel.picked) {
    // 每一块都重算一次能不能塞下下一块: 计划是开局按经验值做的, 网关实际的快慢要跑起来才知道。
    if (Date.now() + compileEta > compileEnd) { braked = true; break; }
    const t0 = Date.now();
    const note = await callLlmRaw({
      system: COMPILE_SYSTEM_PROMPT + glossarySection(),
      user: buildCompileUserPrompt(c.text, `${hhmmss(c.fromMs)} - ${hhmmss(c.toMs)}`),
      task: "compile",
    });
    const spent = Date.now() - t0;
    spentSum += spent;
    taken.push(c);
    notes.push(`【${hhmmss(c.fromMs)} - ${hhmmss(c.toMs)}】${note}`);
    // 实测均值只上调、不下调(配置值在这里是**托底**而非上限), 理由见 nextCompileEta。
    compileEta = nextCompileEta({ floorMs: MINUTE_GEN_COMPILE_ETA_MS, spentSum, done: taken.length });
  }
  if (!notes.length) {
    // 一块都没压缩成: 不是"覆盖不全", 而是这一轮根本来不及做事(通常是取材就吃掉了截止时间)。
    // 这时候交出一份零笔记的稿子比判失败更糟, 因为 gapNotice 会写成"只依据 0 段生成"。
    throw new Error(
      `生成超时: 距硬截止已不足以压缩任何一块(留给正文的 ${MINUTE_GEN_REDUCE_RESERVE_MS}ms 之外只剩 ` +
        `${Math.max(0, compileEnd - Date.now())}ms, 单块实测 ${compileEta}ms)`
    );
  }
  // 主动刹车后必须按**实际压过的块**重算缺口与条数: sel.gaps 说的是"计划取 cap 块"时的缺口,
  // 而计划内没跑完的那几块此刻也变成了缺口。沿用旧 gaps 会让正文首段声明一组与喂给模型的
  // 笔记对不上的区间 —— 用过的没说、说了的没用, 那比缺口本身更糟(见 coverageGaps 注释)。
  const gaps = braked ? coverageGaps(use, taken) : sel.gaps;
  const pickedSegs = braked ? taken.reduce((n, c) => n + (Number(c.count) || 0), 0) : sel.pickedSegs;
  const gapText = gaps.map((g) => `${hhmmss(g.fromMs)}-${hhmmss(g.toMs)}`).join("、");
  const coverage = {
    partial: gaps.length > 0,
    totalSegs: segments.length,
    pickedSegs,
    notes: notes.length,
    gaps,
    gapText,
    // 缺口是"墙钟不够"造成的还是"块数超上限采样"造成的: 两者的处置动作完全不同(前者加长
    // 截止或调小 RESERVE 就有, 后者只能加预算或接受粗粒度), 所以这个痕迹要一路带到台账。
    braked,
    // L1 有没有生效也带出去: 排查"这篇为什么比从前粗"时, 摊薄与采样是两种完全不同的原因
    spread: use !== chunks,
  };
  // 这一行是"这篇纪要凭什么只有六成内容"的唯一现场证据: GenError 里只留得下 500 字符的
  // 结论, 而块数/预算/摊薄与否这些过程量只有这里说得清。
  console.log(
    `[minute-gen] code=${code} 分块压缩 ${use.length} 块(预算 ${LLM_CHUNK_CHARS}${coverage.spread ? `→${MINUTE_GEN_CHUNK_CHARS_MAX} 摊薄` : ""}, ` +
      `上限 ${MINUTE_GEN_DEGRADE_COMPILES}${cap < MINUTE_GEN_DEGRADE_COMPILES ? `→墙钟只敢开 ${cap}` : ""})` +
      ` → 采纳 ${coverage.notes} 块 / 转写 ${coverage.pickedSegs}/${coverage.totalSegs} 段` +
      `${braked ? " **墙钟中途刹车**" : ""}` +
      `${coverage.partial ? ` **降级稿**, 未纳入 ${gaps.length} 段区间: ${gapText}` : ""}`
  );
  return {
    facts,
    aiBlock,
    summaryBlock,
    body:
      (coverage.partial
        ? `【会议内容: 全场 ${segments.length} 段转写，本次只压缩了其中 ${pickedSegs} 段（${notes.length} 段笔记）。`
          + `以下区间未纳入：${gapText}。这些区间里讨论过什么你完全不知道，禁止推断或补写，`
          + `也不要在正文里说"会议还讨论了其它议题"这类含糊话糊过去。】`
        : `【会议内容: 全场分 ${notes.length} 段压缩后的笔记(已覆盖全部 ${segments.length} 段转写)】`)
      + `\n${notes.join("\n\n")}`,
    segs: segments.length,
    notes: notes.length,
    coverage,
  };
}

/**
 * 降级稿正文首段的覆盖声明。**由服务端拼, 绝不指望模型自觉写**: 模型在少给材料时照样会
 * 产出一份读起来完整的纪要, 而且它不知道少了什么(见 compileMinuteInput 的 L2 注释)。
 *
 * 必须在 sanitizeMinuteHtml **之后**拼接 —— 那个清洗器按标签白名单工作, 先塞进去会被洗掉。
 * 但用的标签仍限白名单内、且**不带 class**: 清洗器的立场是"属性一律不带过, 唯一例外是
 * span 的 class 且在名单内"(见 sanitizeMinuteHtml 注释)。为这一条声明去放宽那个名单是
 * 拿注入面换排版 —— 不值。加粗 + 开头那个符号已经足够扎眼, 前端不必再认它的 class。
 */
function gapNotice(coverage) {
  if (!coverage?.partial) return "";
  return (
    `<p><strong>⚠ 覆盖不全：本场转写共 ${coverage.totalSegs} 段，本次只依据其中 `
    + `${coverage.pickedSegs} 段生成（分 ${coverage.notes} 个片段压缩）。未纳入的区间：${coverage.gapText}。`
    + `这一稿漏掉了上述时间的讨论，可点右上「重新生成」重试，或按该区间人工补录。</strong></p>`
  );
}

/**
 * 生成一篇纪要的正文并回写。
 * @returns {Promise<object>} 交给 /internal/generate-minute 与「重新生成」两条调用路径共用,
 *   保证"散会自动触发"与"人工点重新生成"跑的是**同一份**代码(两套必然漂开: 历史上
 *   自动出稿能看、手动重生成把 HTML 洗坏那类事故就是这么来的)。
 * @param {"auto"|"manual"} source "manual"=用户点「重新生成」。唯一允许它改写既有
 *   长背景的理由: 提示词要求背景至多 2 句, 旧稿的长段落只有人工重生成时模型才会
 *   给出压缩版; 散会自动触发依旧不碰(人工填写的背景 AI 没有资格覆盖)。
 */
async function runMinuteGeneration({ code, meetingId, room, source = "auto" }) {
  const key = String(code ?? "").trim() || String(meetingId ?? "").trim();
  if (!key) return { ok: false, status: 400, error: "code or meetingId is required" };

  // ---- 1) 抢占 ----
  const claim = await gwPlatform(`/minute/${encodeURIComponent(key)}/gen-claim`, {
    method: "POST",
    body: {},
    timeout: 8000,
  });
  if (!isOk(claim.status)) {
    return { ok: false, status: claim.status === 404 ? 404 : claim.status, error: claim.data?.error ?? `gen-claim HTTP ${claim.status}` };
  }
  const c = claim.data ?? {};
  if (!c.claimed) {
    // 抢不到是**预期内的让路**(重复点击 / 兜底扫描与即时触发撞车)。两条调用方都要 200:
    // gateway 的投递方与浏览器都不该把"别人正在生成"当故障重试 —— 重试的正是刚让开的那个任务。
    console.log(`[minute-gen] code=${c.code ?? key} 已有任务在生成(${c.currentStatus ?? "?"}), 本次让路`);
    return { skipped: true, claimed: false, code: c.code ?? code ?? null, currentStatus: c.currentStatus ?? null };
  }

  const mid = Number(c.meetingId) || Number(meetingId) || 0;
  const realCode = c.code || code;
  // probe 必须在 try 之前声明: 失败分支的 catch 也要用它回写 gen-result,
  // 写在 try 里会在 catch 里 ReferenceError —— 于是 GenStatus 卡在 running 解不开。
  const probe = encodeURIComponent(String(realCode || key));
  const deadlineAt = Date.now() + MINUTE_GEN_DEADLINE_MS;
  counter("livekit_token_minute_gen_total", {
    help: "Minute-content generation runs (one per claimed generation).",
    labels: `outcome="started"`,
  });

  try {
    // ---- 2) 取材(四路并行: 都是各自独立的只读查询) ----
    // isAdmin=1 只用在**取材**这一处且只对本服务内部: 素材本来就是这一篇自己的内容,
    // 回写的也是这一篇; 真正的读权限在每一次 GET /minute/:code 上判。若这里按 viewer
    // 收敛, 会出现"参与者点了重新生成, 却因为没有 background 而生成出残缺稿"——
    // 生成侧的可见性从来不是权限边界, 读侧才是。
    const [detailR, segments, aiR, sumR] = await Promise.all([
      gwPlatform(`/minute/${probe}?isAdmin=1`, { timeout: 10_000 }),
      mid ? fetchTranscriptForGen({ meetingId: mid }) : fetchTranscriptForGen({ room }),
      mid ? gwPlatform(`/meeting/${mid}/ai`, { timeout: 10_000 }) : Promise.resolve({ status: 404, data: {} }),
      mid ? gwPlatform(`/summary?meetingId=${mid}`, { timeout: 10_000 }) : Promise.resolve({ status: 404, data: {} }),
    ]);
    if (!isOk(detailR.status) && !segments.length) {
      throw Object.assign(new Error(`取材失败: ${detailR.data?.error ?? `minute HTTP ${detailR.status}`}`), { status: 502 });
    }
    const d = detailR.data ?? {};
    if (!segments.length) {
      throw Object.assign(new Error("该场次没有可用转写原文(链路A 为空), 无法生成正文"), { status: 409 });
    }
    const meta = {
      code: realCode ?? d.code ?? null,
      title: d.title ?? null,
      roomName: d.roomName ?? null,
      startedAt: d.startedAt ?? null,
      endedAt: d.endedAt ?? null,
      host: d.host ?? null,
      companyName: d.companyName ?? null,
      categoryName: d.categoryName ?? null,
      dept: d.dept ?? null,
      location: d.location ?? null,
      recorder: d.recorder ?? null,
      // 取材阶段专门要 background: 有值就照抄、为空才补写(见系统提示词第 5 条)
      background: d.background ?? null,
      attendees: Array.isArray(d.attendees) ? d.attendees : [],
    };
    const input = await compileMinuteInput({
      code: meta.code,
      meetingId: mid,
      meta,
      segments,
      summaries: Array.isArray(sumR.data?.items) ? sumR.data.items : [],
      decisions: Array.isArray(aiR.data?.decisions) ? aiR.data.decisions : [],
      todos: Array.isArray(aiR.data?.todos) ? aiR.data.todos : [],
      deadlineAt,
      source,
    });

    // ---- 3) 一次 LLM 调用产出多件套(沿用 /internal/summarize 的立场: 同一批内容
    //        出网一遍, 拆成四次调用不会更准, 只会贵四倍并让四处互相矛盾) ----
    const user = [
      input.facts,
      "",
      input.aiBlock,
      input.aiBlock ? "" : "",
      input.summaryBlock,
      input.summaryBlock ? "" : "",
      input.body,
      "",
      "请按要求只输出 JSON 对象。",
    ].filter((x) => x !== "").join("\n");
    const raw = await callLlmRaw({
      system: MINUTE_GEN_SYSTEM_PROMPT + glossarySection(),
      user,
      task: "compile",
    });
    const parsed = parseJsonBlock(raw);
    if (!parsed.ok) throw Object.assign(new Error(`生成结果不可用: ${parsed.error}`), { status: 502 });

    // ---- 4) 清洗 + 落库 ----
    // 降级声明必须拼在 sanitize **之后**: 清洗器按标签白名单工作, 先塞进去会被洗掉。
    const cov = input.coverage ?? { partial: false, totalSegs: input.segs, pickedSegs: input.segs, notes: input.notes, gapText: "" };
    const clean = sanitizeMinuteHtml(parsed.obj.content);
    if (!clean) throw Object.assign(new Error("模型给出的正文清洗后为空(多半是没按白名单写)"), { status: 502 });
    const content = gapNotice(cov) + clean;
    let aiSummary = String(parsed.obj.aiSummary ?? "").replace(/<[^>]*>/g, "").trim().slice(0, 120);
    // 摘要卡(纪要库列表、工作台)只显示这一行、不显示正文, 所以缺口在这儿也得跟着走一遍 ——
    // 只在正文里声明等于"点进去才知道少了, 列表上看不出来"。前缀放最前面, 截 120 字才切不掉。
    if (cov.partial) aiSummary = `（覆盖不全：仅依据 ${cov.pickedSegs}/${cov.totalSegs} 段转写）${aiSummary}`.slice(0, 120);
    const keywords = (Array.isArray(parsed.obj.keywords) ? parsed.obj.keywords : [])
      .map((k) => String(k ?? "").trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 3); // 与提示词第 4 条同一口径: 模型多给了也硬截到 3
    const wrote = await gwPlatform(`/minute/${probe}/gen-result`, {
      method: "POST",
      body: {
        ok: true, content, aiSummary: aiSummary || undefined, keywords,
        // 成功但带缺口时 GenError 不是"错误"而是**留痕**: 沿用 finishMinuteGen 里
        // kept-manual-content(...) 那个先例(提示写进这一列, 不另加列)。
        note: cov.partial
          ? `partial-coverage(segs=${cov.pickedSegs}/${cov.totalSegs} notes=${cov.notes}` +
            `${cov.spread ? " spread" : ""}${cov.braked ? " clock-brake" : ""})`
          : undefined,
      },
      timeout: 12_000,
    });
    if (!isOk(wrote.status) || wrote.data?.ok === false) {
      throw Object.assign(new Error(wrote.data?.error ?? `正文回写失败 HTTP ${wrote.status}`), { status: 503 });
    }
    // background 两种情况才写: ① 原本为空(补写); ② 手动重新生成且旧稿过长(压缩覆盖)。
    // 记录人手工填的 1-2 句背景属于人工判断, 自动生成没有资格改写它。
    const bg = String(parsed.obj.background ?? "").trim().slice(0, 1000);
    const writeBg = Boolean(bg && (!meta.background || (source === "manual" && bgIsOverlong(meta.background))));
    if (writeBg) {
      const bgPut = await gwPlatform(`/minute/${probe}`, {
        method: "PUT",
        body: { background: bg, updatedBy: "ai-generate" },
        timeout: 8000,
      });
      // 与合并名单同款: 背景是附属信息, 失败不回滚正文, 但必须留痕 ——
      // 没有这行日志时"背景压缩没生效"只能靠肉眼比对生产数据来定位(已踩过)。
      if (!isOk(bgPut.status)) {
        console.warn(`[minute-gen] code=${realCode} 背景回写失败(正文已落库): HTTP ${bgPut.status} ${bgPut.data?.error ?? ""}`);
      }
    } else if (source === "manual" && meta.background) {
      console.log(`[minute-gen] code=${realCode} 背景保持原样: 模型给${bg ? `${bg.length}字` : "空"}, 原${String(meta.background).length}字(未过长或模型未产出)`);
    }
    // 名单合并(把该场实际入会过的采集端并进门单): 门单是权限判定的基准集合,
    // 漏一个真人的代价是"他读不到自己参加的会"。失败不影响正文, 只打日志。
    const merged = await gwPlatform(`/minute/${probe}/merge-attendees`, { method: "POST", body: {}, timeout: 8000 });
    if (!isOk(merged.status)) {
      console.warn(`[minute-gen] code=${realCode} 合并参会名单失败(正文已落库): HTTP ${merged.status}`);
    }
    counter("livekit_token_minute_gen_total", {
      help: "Minute-content generation runs (one per claimed generation).",
      labels: `outcome="ok"`,
    });
    console.log(
      `[minute-gen] code=${realCode} meeting=${mid} 正文生成完成: ${content.length} 字` +
        `｜${input.notes ? `${input.notes} 段笔记` : `${input.segs} 段原文`}｜applied=${wrote.data?.applied}`
    );
    return {
      ok: true,
      claimed: true,
      code: realCode ?? null,
      meetingId: mid || null,
      genStatus: wrote.data?.genStatus ?? "ready",
      contentSource: wrote.data?.contentSource ?? null,
      applied: wrote.data?.applied !== false,
      contentChars: content.length,
      aiSummary,
      keywords,
      segments: input.segs,
      compiledNotes: input.notes,
    };
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 500);
    console.error(`[minute-gen] code=${realCode ?? key} 生成失败: ${msg}`);
    counter("livekit_token_minute_gen_total", {
      help: "Minute-content generation runs (one per claimed generation).",
      labels: `outcome="failed"`,
    });
    // 失败也必须回写: GenStatus 停在 running 的话, 只能等 claim 的 30 分钟 stale 例外
    // 才解得开, 而兜底扫描每 5 分钟一轮 —— 那几轮全都会因为"抢不到"而跳过这一篇。
    await gwPlatform(`/minute/${probe}/gen-result`, {
      method: "POST",
      body: { ok: false, error: msg },
      timeout: 8000,
    });
    return { ok: false, claimed: true, code: realCode ?? null, error: msg, status: e?.status ?? 502 };
  }
}

// ---------------- 跨纪要问答的取材与提示词 ----------------

const PLATFORM_QA_SYSTEM_PROMPT = `你是企业会议纪要库的检索问答助手。输入是按问题召回的若干篇纪要(或其摘要/片段)，请只依据这些材料回答。

要求：
1. 每条结论后面标注来源档案号，形如「(SL-20261015-874d95e1)」；材料里没有依据的话不要编。
2. 材料之间结论冲突时，把两边的说法与各自的档案号都列出来，并说明以较新的一场为准需要额外确认。
3. 材料里没有提到、或某篇被标注为「仅目录」而没有正文时，明确说这部分材料缺失 —— 说不知道比编一个答案有用。
4. 用 Markdown 组织答案(小标题 + 列表)，控制在 600 字以内，不复述整段材料。
5. 不复述材料里的人名清单来"凑字数"；被点名的人说了什么才算内容。`;

/**
 * 一次跨纪要问答的取材。
 * codes 非空 => 只读指定几篇(检索页的"聚焦某篇"); 否则先检索再取 top-N 详情。
 * 权限: 全部经 gateway 按 viewer 判, vis!=='full' 的**不进材料**(它给的就是 null 正文)。
 */
async function gatherQaMaterial(actor, sp, { question, codes, speaker }) {
  const base = (over) => platformQs(actor, sp, over).toString();
  let wanted = (Array.isArray(codes) ? codes : []).map((s) => String(s).trim()).filter(Boolean);
  let hits = [];
  if (!wanted.length) {
    const { hits: found, allFailed } = await searchByTerms(
      searchKeywords(question),
      (t) =>
        gwPlatform(`/minutes/search?${base({ q: t, limit: PLATFORM_QA_MAX_MINUTES })}`, { timeout: 12_000 })
          .then((r) => (isOk(r.status) ? (Array.isArray(r.data) ? r.data : []) : null)),
      PLATFORM_QA_MAX_MINUTES
    );
    if (allFailed) throw Object.assign(new Error("检索失败（gateway 不可达）"), { status: 502 });
    hits = found;
    wanted = hits.map((h) => h.code).filter(Boolean);
  }
  const details = await Promise.all(
    wanted.slice(0, PLATFORM_QA_MAX_MINUTES).map((code) =>
      gwPlatform(`/minute/${encodeURIComponent(code)}?${base({})}`, { timeout: 10_000 })
        .then((r) => ({ code, r }))
    )
  );
  const blocks = [];
  const locked = [];
  const usedCodes = [];
  for (const { code, r } of details) {
    if (!isOk(r.status) || !r.data) continue;
    const d = r.data;
    if (d.vis !== "full") {
      locked.push(code);
      continue;
    }
    usedCodes.push(d.code ?? code);
    // speaker 是**服务端过滤**: 指定发言人时改取该人的原文(SQL 侧按 Speaker 过滤),
    // 而不是把全场正文交给模型再叮嘱"只看某人" —— 后者会让模型拿全场纪要凑个人的观点。
    let body = "";
    let tailNote = "";
    // 这块材料要不要"截断时保尾": 按人取材是时间升序的发言流水, 结论几乎总在末尾
    let keepTail = false;
    if (speaker && d.meetingId) {
      // 必须走 /qa-context, 不能用 /transcript/tail: 后者的语义是"afterSegId 之后按 Id **升序**
      // 取前 N 条", 于是 limit=400 拿到的就是这个人的**最早** 400 条 —— 问"某某的观点"却只给他
      // 开场的自我介绍, 后面真正的表态一概不在, 而且原先连一句"取不全"都没说。
      // /qa-context 对 speaker 从第 1 段起取**最近** tail 条, 还带回 tailTotal/tailDropped
      // —— 与会议内问答同一份口径(那边为此专门放宽到 QA_SPEAKER_TAIL_SEGS, 理由见其注释)。
      const t = await gwPlatform(
        `/qa-context?meetingId=${encodeURIComponent(d.meetingId)}` +
          `&speaker=${encodeURIComponent(speaker)}&tail=${QA_SPEAKER_TAIL_SEGS}`,
        { timeout: 10_000 }
      );
      if (!isOk(t.status)) {
        // 取不到与"这个人没说话"是两件事, 写成后者会让模型理直气壮地说"该场他没有参与"
        body = `(该场 ${speaker} 的原文未取得: ${t.data?.error ?? `gateway HTTP ${t.status}`})`;
      } else {
        const segs = Array.isArray(t.data?.tail) ? t.data.tail : [];
        const total = Number(t.data?.tailTotal) || 0;
        const dropped = Number(t.data?.tailDropped) || 0;
        body = segs.length ? segs.map(formatLine).join("\n") : `(该场没有 ${speaker} 的发言记录)`;
        keepTail = segs.length > 0;
        // 截断事实写进块头: fitQaBlocks 之后正文可能被切, 但头一行不会被切 —— 依据范围
        // 这种话必须比材料本身更长寿。
        if (dropped > 0) tailNote = `｜${speaker} 发言 ${total} 条，此处只取最近 ${segs.length} 条（更早 ${dropped} 条未纳入）`;
      }
    } else {
      body = htmlToText(d.content) || d.aiSummary || "(该篇尚无正文)";
    }
    const head = `【${d.code ?? code}】${d.title ?? ""}｜${String(d.startedAt ?? "").slice(0, 10)}` +
      `${d.hostName || d.host ? `｜主持 ${d.hostName || d.host}` : ""}${tailNote}`;
    blocks.push({ code: d.code ?? code, head, text: body, keep: keepTail ? "tail" : "head" });
  }
  return { blocks, locked, usedCodes, hits };
}

/**
 * 把材料塞进预算。
 * 超预算时按篇**等比截断**并在提示词里写明哪几篇被截了 —— 这里不像正文生成那样
 * "超上限即失败": 问答是一次人在等的交互, 少一段内容但如实标注, 比不给答案有用;
 * 而纪要少一半却标成功, 没人会发现(所以那边选择了硬失败)。
 */
function fitQaBlocks(blocks, budget) {
  const total = blocks.reduce((n, b) => n + b.text.length, 0);
  if (total <= budget || !blocks.length) {
    return { blocks, truncated: [] };
  }
  const per = Math.max(600, Math.floor(budget / blocks.length));
  const truncated = [];
  const out = blocks.map((b) => {
    if (b.text.length <= per) return b;
    truncated.push(b.code);
    // 默认留头(纪要正文的"背景/议题"在前), 但按人取材的流水必须**留尾**: 那种块里
    // 开场的自我介绍最不值钱, 而刚费劲换成"取最近 N 条"的成果, 不该在下一层被
    // "从头部截"重新丢回去 —— 那等于这个改动什么都没修。
    return b.keep === "tail"
      ? { ...b, text: `(更早的内容因长度预算被省略)\n${b.text.slice(-per)}` }
      : { ...b, text: `${b.text.slice(0, per)}\n(以下内容因长度预算被省略)` };
  });
  return { blocks: out, truncated };
}

function buildPlatformQaPrompt({ question, speaker, blocks, truncated, locked }) {
  const head = [
    // 措辞如实: 服务端过滤的是"这一路采集端的原文"(见 sqlServerStore 的 speaker 条件),
    // 不是"这个人说过的每一句" —— 一台设备旁围坐多人时别人的话也在里面, 说成"已按人筛过"
    // 会让模型毫无保留地替这个署名背书。
    speaker ? `【发言人过滤】只依据各场中标为 ${speaker} 的发言回答(服务端按采集端筛过原文，同一设备旁他人的话可能混在其中)` : "",
    truncated.length ? `【注意】以下档案号的材料被截断过: ${truncated.join("、")}` : "",
    locked.length ? `【注意】以下档案号只有目录、正文对你上锁: ${locked.join("、")}` : "",
    `【召回材料】共 ${blocks.length} 篇`,
  ].filter(Boolean).join("\n");
  return [head, "", ...blocks.map((b) => `${b.head}\n${b.text}`), "", `【问题】${question}`].join("\n\n");
}

// ---------------- 附件 ----------------

/** 文件名清洗: 只留展示用的安全形态, 对象 key 里的路径段由本服务决定 */
function safeFileName(name) {
  const s = String(name ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().replace(/^\.+/, "").slice(0, 160);
  return s || "attachment";
}

/** 附件 key: 前缀/档案号/年月子目录 + 时间戳 + 随机段, 天然防撞且不暴露原始路径 */
function attachmentObjectKey(code, fileName) {
  const now = new Date();
  const ym = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const rand = randomUUID().replace(/-/g, "").slice(0, 8);
  const safe = safeFileName(fileName);
  return `${ATTACH_KEY_PREFIX}/${String(code).replace(/[^\w.\-]/g, "_")}/${ym}-${Date.now()}-${rand}-${safe}`;
}

/**
 * 附件 id → 归属档案号: 只认调用方显式带的 ?code=(正名, 已写进前端契约)。
 *
 * 为什么删掉"本服务签上传地址时顺手记下 id→code"那层进程内映射: 附件行在 SQL Server、
 * 文件本体在 MinIO, 两边都跨重启长期存在, 而那份映射只活到下一次进程重启 ——
 * 之后"按 id 删/下载"就再也答不出它属于哪一篇, 而权限判定(requireReadable)必须先知道
 * 是哪一篇。留着的表现是"测试环境全绿、线上发一次版就坏", 正是最该删的那类代码。
 * 归属因此改成每次请求显式带上, 而不是依赖某个进程恰好记得。
 * gateway 侧也没有 id→档案号 的反查端点(附件只能按 code 查列表), 所以缺 code 时只能
 * 400 说清缺什么参数 —— 猜一个、或回个语义含糊的 409, 都只会让调用方去翻后端源码。
 */
function normAttachmentCode(raw) {
  return String(raw ?? "").trim().replace(/[^\w.\-]/g, "").slice(0, 64);
}

/** 找出某篇纪要里某个附件行(带权限判定所需的一切) */
async function findAttachment(code, id) {
  const r = await gwPlatform(`/attachments?code=${encodeURIComponent(code)}`, { timeout: 8000 });
  if (!isOk(r.status)) return { error: r.data?.error ?? `gateway HTTP ${r.status}`, status: r.status };
  const list = Array.isArray(r.data?.attachments) ? r.data.attachments : [];
  const att = list.find((a) => Number(a.id) === Number(id));
  if (!att) return { error: `attachment ${id} 不在档案 ${code} 下`, status: 404 };
  return { att };
}

/** 经 egress-ctl 签 MinIO 预签名地址(本服务不持 S3 凭据, 见该端点注释) */
async function s3Presign({ key, expiresIn = ATTACH_GET_TTL_SEC, withDownload = false, contentType, downloadName }) {
  const r = await (async () => {
    try {
      const resp = await gwFetch(`${EGRESS_CTL_HTTP}/s3/presign-put`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, expiresIn, withDownload, contentType, downloadName }),
        signal: AbortSignal.timeout(8000),
      });
      const data = await resp.json().catch(() => ({}));
      return { status: resp.status, data };
    } catch (e) {
      console.error(`[platform] egress-ctl 签名失败 key=${key}: ${e.message}`);
      return { status: 502, data: { error: `对象存储签名服务不可达: ${e.message}` } };
    }
  })();
  if (!isOk(r.status)) return { error: r.data?.error ?? `egress-ctl HTTP ${r.status}`, status: r.status === 401 ? 500 : r.status };
  return { presigned: r.data };
}

// ---------------- /api/platform/* 路由分发 ----------------

/**
 * 平台公开 API 的总入口。放在 handleRequest 之外是为了: 一个前缀下十九条路由若全部
 * 内联, 那个函数会长到没人能通读; 而这里的每条路由都共用同一份身份推导与响应口径,
 * 集中一处才看得清"哪些动作用到了可信身份"。
 */
async function handlePlatform(req, res, url) {
  const send = (code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  const p = url.pathname;
  const sp = url.searchParams;
  const method = req.method;
  const actor = await platformActor(req);
  // 写动作一律要可信身份: 这一层的身份是权限判定的输入, 匿名写就等于把台账变成
  // 谁都能改的公共便签。门户模式有 Cookie 快照、会中有 join token, 正常路径不会撞 401。
  const needActor = () => {
    if (actor.viewer) return true;
    send(401, { error: "需要可识别的身份(门户登录或入会令牌); 匿名请求不能执行该操作" });
    return false;
  };

  // ---- 当前身份(侧栏按角色显隐用) ----
  //   GET /api/platform/me -> 200 {identity,isAdmin,role,portal}
  // 为什么要有这一条: isAdmin 只可能由本层推导出来(见 platformActor), 前端此前没有任何
  // 途径知道自己是什么角色 —— 而侧栏要按角色决定「集团概览」是否可见(普通成员看不到
  // 全集团数据)。让前端自己按身份名字猜角色, 就是在本层之外长出第二套权限口径。
  // ⚠ 只回**当前身份自己**的信息: 绝不接受 ?identity= / ?user= 之类的 query 去问别人 ——
  // 一个"只读的角色查询"接口一旦能指定他人, 就是枚举全公司谁有管理员权限的口子,
  // 而且它看起来无害到没人会给它加审计。
  // ADMIN_IDENTITIES 未配置(名单为空)时, 除超级管理员账号(admin)外 role 恒为 'member':
  // 与本层 isAdmin 名单那条来路的 fail-closed 一致。
  if (p === "/api/platform/me" && method === "GET") {
    const snap = portalSessionGet(req);
    return send(200, {
      identity: actor.viewer ?? "",
      isAdmin: actor.isAdmin,
      role: actor.isAdmin ? "admin" : "member",
      // 门户身份快照原样回给前端(没有门户 Cookie 时为 null): 前端可据此显示部门、判断
      // "我是从门户进来的还是只有入会令牌"。刻意不回 at —— 那是本进程的会话记账字段。
      portal: snap ? { userName: snap.userName, nickName: snap.nickName, deptName: snap.deptName } : null,
    });
  }

  // ---- 会议室(直连内部门户库) ----
  //   GET  /api/platform/room-resources           会议室台账(泛微 e-cology 镜像 + 本侧自管行的合并结果，含停用项)
  //   POST /api/platform/room-resources           台账新增(仅管理员；写本侧自管表，不改泛微登记)
  //   PUT  /api/platform/room-resources           台账修改(仅管理员；整表单覆写该间的本侧生效值)
  //   GET  /api/platform/room-bookings/rooms      会议室清单(预约日历成组用，同一份合并结果只留在用房间)
  //   GET  /api/platform/room-bookings/occupancy  区间内全部会议室预约(泛微 e-cology 预约镜像，按日展开)
  //   GET  /api/platform/room-bookings/mine       区间内我的会议室预约(同一条预约镜像，按人收窄后按日展开)
  //   POST /api/platform/room-bookings/add        登记一场会议(写本表内负数编号的行，全员可用，不回写泛微)
  //   POST /api/platform/room-bookings/cancel     取消本人登记的一场会议(仅本平台登记的行，软删)
  //
  // 四条读都在门户库的 e-cology 镜像上: 前两条读会议室镜像 dbo.meeting_room 并按 dbo.meeting_room_local
  // 合并(一百多间、区域与类型各有独立列)，台账要停用项、日历清单只留在用项，故同一条上游按两种信封分别整形；
  // 后两条读预约镜像 dbo.meeting_booking 与它的参与人表 dbo.meeting_booking_member。房间清单与预约条目必须同源:
  // 日历按 `条目.deviceId === 清单.id` 成组，两侧来自两套编号时页面只会得到一张全空的表。
  //
  // 「我的」这一条不传身份: 归户用的泛微人员编号取的是门户账号上的 sys_user.oa_id，由对侧从会话里
  // 自己取，本层不参与判定。两侧能对上是因为同一套编号——镜像表的预约人编号与参与人编号都是泛微
  // hrmresource 的数字编号，与 sys_user.oa_id 同源(实测 1828 个预约人编号里 451 个能对上门户账号、
  // 覆盖 4105 行预约，对上者的 booker_name 与 nick_name 仅 12 行不同)。仍刻意不按姓名兜底:
  // 实测 16 个姓名下挂了 2~3 个不同编号，按姓名归户会把别人的预约算到他名下。
  //
  // 四条读一律要身份 —— 不是为了防读，而是因为"我的"这个口径本身就依赖知道是谁，
  // 而台账的停用项清单也不是给匿名访客看的东西。needActor() 判的是 viewer(含会中自报名)，
  // 这里要的是更窄的门户会话(见 portalSessionGet)：只有门户载荷给得出泛微人员编号与部门，
  // 而"没有门户会话"这件事本身就是要告诉用户的那句话。两条写在此基础上另加一道 isAdmin 闸门。
  //
  // 区间参数在本层只做形态收窄(只放行补零的 YYYY-MM-DD，其余按空值下发)：
  // 空值、起止先后与 92 天跨度上限由 roomBookingLogic.normalizeRange 唯一收口，
  // 中文原因也由它给出 —— 在本层再判一遍会长出第二套判据，两处不一致时的表现是
  // "同样的参数从别的入口能查、从这里报区间超限"。
  if (p.startsWith("/api/platform/room-bookings/") || p === "/api/platform/room-resources") {
    const dateOnly = (v) => {
      const s = String(v ?? "").trim();
      // 只放行 YYYY-MM-DD: 把一个手打错地址的调试请求变成一次明确的 400(空值即必填未满足)，
      // 而不是让它带着怪值去和库上的日期列比。
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
    };
    // 没有门户登录号(platformActor.loginName 只在门户验签快照那条来路上有)就不读也不写:
    // 会中 join token 只有自报的入会名，独立直连则根本没有门户会话。
    // 这两种情况下按名字去查预约，等于"以某个猜出来的名字读别人的日程"。
    // 文案与状态码沿用代理时代的口径 —— 前端对 401 的处理与这句话的措辞都是照它定的，
    // 换成 403 会让"请从门户进入"这种用户本可自己解决的情形显示成"权限不足"。
    if (!String(actor?.loginName ?? "").trim()) {
      return send(401, { error: "会议室预约需要门户身份，请从内部门户进入后重试" });
    }
    if (p === "/api/platform/room-bookings/rooms" && method === "GET") {
      return replyUpstream(send, await dbRoomList());
    }
    if (p === "/api/platform/room-bookings/occupancy" && method === "GET") {
      // 预约数据读门户库里的 e-cology 预约镜像，与上面的房间清单同源。
      // 不下推 category: 镜像表一表只放会议室预约、没有"类别"这一列，
      // 判据同下面台账那一条注释。
      return replyUpstream(send,
        await dbBookingOccurrences("occupancy", actor, dateOnly(sp.get("from")), dateOnly(sp.get("to"))));
    }
    if (p === "/api/platform/room-bookings/mine" && method === "GET") {
      // 与上一条同读 e-cology 预约镜像，只多一道按人收窄；同样不下推 category
      // (镜像表一表只放会议室预约、没有"类别"这一列)。
      // 归户用的泛微人员编号取的是门户身份快照里的 oaId(见 portalSessionPut)，只可能是门户给的，
      // 一律不接受请求传参 —— 一旦这条路由能指定他人编号，它就从"看自己的会"变成了
      // "看任意人的日程"，而后者是一条没有登记的越权读人通道。
      return replyUpstream(send,
        await dbBookingOccurrences("mine", actor, dateOnly(sp.get("from")), dateOnly(sp.get("to"))));
    }
    // 会议的占用预检、登记与取消 —— 与上面四条读同一张 dbo.meeting_booking，因此登记完刷新即见，
    // 不需要第二条读链路。两条都不设 isAdmin 闸门: 订会议室是全员动作，不是管理动作，
    // 真正的约束在归属(只能取消自己登记的)与形态(服务端逐项判)上，判据见 dbBookingAdd 的注释。
    //
    // 本平台登记行不回写泛微(用户已裁定): 在这里订上的房在 e-cology 里不存在，
    // 页面上必须把这一句写给人看，否则会以为会议室已在泛微锁住。
    // 登记前的占用预检(只读，故与上面四条同档不写审计): 「按天」的区间撞上占用时，页面上要先
    // 逐日看清哪几天订得上、被占的那几天是哪一场占到几点，再由人决定跳天还是回去改日期。
    // 判据与下面的 add 共用 resolveBookingPlan —— 预检与登记两处的口径必须一字不差，
    // 否则"预检说空着、登记又报占用"会让人认定页面在骗他。
    if (p === "/api/platform/room-bookings/conflicts" && method === "POST") {
      const raw = await readPlatformBody(req, send);
      if (raw === null) return;
      return replyUpstream(send, await dbBookingConflicts(actor, raw));
    }
    if (p === "/api/platform/room-bookings/add" && method === "POST") {
      const raw = await readPlatformBody(req, send);
      if (raw === null) return;
      const up = await dbBookingAdd(actor, raw);
      audit(req, {
        action: "room_booking.create",
        room: String(raw?.roomName ?? "").trim() || String(raw?.roomId ?? ""),
        // 跳天登记一次会落成多行，审计里要把这一批负号全留下，只记第一条等于把其余几条记丢了
        target: String(up.data?.bookingIds?.join(",") ?? up.data?.bookingId ?? ""),
        actor: actor.viewer, actorKnown: true,
        detail: `名称=${String(raw?.topic ?? "").slice(0, 60)} 区间=${String(raw?.beginDate ?? "")}~${String(raw?.endDate ?? "")} 结果=${up.status}`,
      });
      if (!isOk(up.status)) {
        console.warn(`[room-booking] POST 登记失败 操作人=${actor.loginName ?? ""} 会议室=${raw?.roomId}: ${up.data?.error ?? up.status}`);
      }
      return replyUpstream(send, up);
    }
    if (p === "/api/platform/room-bookings/cancel" && method === "POST") {
      const raw = await readPlatformBody(req, send);
      if (raw === null) return;
      const up = await dbBookingCancel(actor, raw);
      audit(req, {
        action: "room_booking.cancel",
        room: String(raw?.roomName ?? "").trim(),
        target: String(raw?.bookingId ?? ""),
        actor: actor.viewer, actorKnown: true,
        detail: `结果=${up.status}`,
      });
      if (!isOk(up.status)) {
        console.warn(`[room-booking] POST 取消失败 操作人=${actor.loginName ?? ""} 预约编号=${raw?.bookingId}: ${up.data?.error ?? up.status}`);
      }
      return replyUpstream(send, up);
    }
    if (p === "/api/platform/room-resources" && method === "GET") {
      // 台账这一条与上面三条同读泛微 e-cology 在本库的镜像: 台账与房间清单同一张 dbo.meeting_room，
      // 占用与我的预约同读 dbo.meeting_booking —— 一套编号，四页才不会各说各话。
      // 镜像表一表只放会议室、没有"类别"这一列，故本条不下推 category：往一个不认该参数的路径上
      // 带它，框架会静默忽略，参数看着生效、实际什么都没筛，
      // 等设备台账真被翻出来时已经没人记得这里筛过没有。
      return replyUpstream(send, await dbRoomLedger());
    }
    // 台账的新增(POST)与修改(PUT) —— 写的是本侧自管表 meeting_room_local，不改泛微登记，
    // 也不改镜像列(镜像列每轮被同步整行覆盖，写进去等于没写)。
    //
    // 闸门只认 actor.isAdmin(名单见 ADMIN_IDENTITIES，判据见 platformActor)：会议室台账是全体员工
    // 选房与预约共同依赖的底座，一次误改会同时错在日历、我的会议与预约选单三处。
    // 这一条**刻意不只靠前端隐藏按钮** —— 浏览器自报的 isAdmin 在本层一律不采信(见文件头的信任边界)，
    // 前端不显示入口只是体验，真正的拒绝发生在这一行。
    //
    // 本层只判"能不能发出去"(名称必填、编号在修改时必须有)；区域必填、启用标志两档、容量区间、
    // 照片链接形态与重名判定收口在 roomBookingStore.normalizeRoomLocal，中文原因由它给出。
    if (p === "/api/platform/room-resources" && (method === "POST" || method === "PUT")) {
      if (!actor.isAdmin) return send(403, { error: "仅平台管理员可以新增或修改会议室台账" });
      const raw = await readPlatformBody(req, send);
      if (raw === null) return;
      const form = shapeRoomForm(raw, { withRoomId: method === "PUT" });
      if (!form) return send(400, { error: "缺少会议室编号，请刷新页面后重试" });
      if (!form.roomName) return send(400, { error: "会议室名称不能为空" });
      const up = await dbRoomSave(actor, method, form);
      audit(req, {
        action: method === "PUT" ? "room_ledger.update" : "room_ledger.create",
        room: form.roomName, actor: actor.viewer, actorKnown: true,
        detail: `id=${form.oaRoomId ?? "新分配"} 区域=${form.areaName} 启用=${form.activeFlag} 结果=${up.status}`,
      });
      if (!isOk(up.status)) {
        console.warn(`[room-ledger] ${method} 保存失败 操作人=${actor.loginName ?? ""} 名称=${form.roomName}: ${up.data?.error ?? up.status}`);
      }
      return replyUpstream(send, up);
    }
    return send(404, { error: "接口不存在" });
  }

  // ---- 字典 ----
  if (p === "/api/platform/companies" && method === "GET") {
    return replyUpstream(send, await gwPlatform("/companies", { timeout: 6000 })
      .then((r) => (isOk(r.status) ? { status: 200, data: { companies: (r.data?.companies ?? []).map(shapeCompany) } } : r)));
  }
  if (p === "/api/platform/categories" && method === "GET") {
    return replyUpstream(send, await gwPlatform("/categories", { timeout: 6000 })
      .then((r) => (isOk(r.status) ? { status: 200, data: { categories: (r.data?.categories ?? []).map(shapeCategory) } } : r)));
  }

  // ---- 概览统计 ----
  if (p === "/api/platform/stats" && method === "GET") {
    const built = await buildPlatformStats(actor, sp);
    if (built.allFailed) {
      // 全上游皆空才 503: 单路失败按降级处理(见 buildPlatformStats 注释)。
      // 报 500/200 都不行 —— 500 让人以为是本服务的 bug, 200 + 全 0 会被读成"你还没有纪要"。
      return send(503, { error: "统计服务暂不可用(上游全部失败)", degraded: built.degraded });
    }
    if (built.degraded.length) console.warn(`[platform] stats 降级: ${built.degraded.join(", ")}`);
    return send(200, built.stats);
  }

  // ---- 入会凭证(邀请链接 / 编号换门票) ----
  //   POST /api/platform/rooms/:room/invite        -> 200 {room,invite,expiresIn}
  //   POST /api/platform/minutes/:code/join-ticket -> 200 {room,invite,expiresIn}
  //
  // 这两个端点是"前端不再经手门票"的落点: 浏览器过去靠**列表里的 roomName**入会, 于是
  // 一次目录浏览就把门票摊开给全体登录用户。现在房间名只能从这两条**带权限判定**的路
  // 换出来, 且换的同时附上一枚邀请凭证 —— 后续 /api/token 因此能凭凭证放行, 不必再猜
  // 请求者的身份归属。
  //
  // 为什么邀请权比入会权宽(vis=full 而不是"仅主持人"): 名单内的参会者拉自己组里的人进来
  // 是常态, 而"必须由主持人转发"会把链接卡在一个人的剪贴板里。代价可控: full 的人本来
  // 就能进这间房, 他放进来的人还会以 invite=xxx 的身份留在审计里。
  if (p.startsWith("/api/platform/rooms/") && p.endsWith("/invite") && method === "POST") {
    if (!needActor()) return;
    const room = decodeURIComponent(p.slice("/api/platform/rooms/".length, -"/invite".length))
      .replace(/[^\w.\-]/g, "")
      .slice(0, 128);
    if (!room) return send(400, { error: "room is required" });
    const acc = await roomAccessOf(room, actor);
    // 台账不可用时不签: 邀请凭证等于"发门票", 判不准归属就不发 —— 与入会侧的降级方向
    // 刻意相反(那边少挡会误伤真人开不了会, 这边多放会主动扩大准入面)。
    if (acc.state !== "ok") {
      return send(503, { error: "暂时无法校验会议归属, 请稍后重试" });
    }
    const a = acc.access ?? {};
    // 只在"这个房间已有场次"时要求 full: 全新房间(台账里没有行)放行, 否则发起人连自己
    // 要开的会都邀请不了。而**正在开却还没建档**的场次也在这里被挡住 —— 它的 vis 是
    // meta(没有 Minute 行可比名单), 若按"仅 minuteExists 才判"就等于任何登录用户都能替
    // 别人的进行中会议发门票; 房主不受影响, 因为 minuteVisExpr 认 m.Host => full。
    // 但门单口径漏"会中的人": 中途入会者要等散会正文生成才被 merge 进门单, 只认 vis
    // 会让"参会者会中邀同事"必然 403(2026-11-04 实发) —— 故再加 joined 兜底: 入会台账
    // 实时有他这一行, 就按参会成员放行(见 gateway getRoomAccess 的 Joined)。
    if (a.found && a.vis !== "full" && !a.joined) {
      return send(403, { error: "仅该会议的参会成员可以生成邀请链接" });
    }
    const invite = issueInvite(room, actor.viewer);
    audit(req, { action: "invite.issue", room, actor: actor.viewer, actorKnown: true, detail: `ttl=${INVITE_TTL_SEC}s` });
    return send(200, { room, invite, expiresIn: INVITE_TTL_SEC });
  }

  // ---- 组织架构目录(「邀请他人」弹窗的数据源) ----
  //   GET /api/platform/org-directory -> 200 {depts, users}
  // 身份与其它平台端点同源(platformActor); 目录字段刻意取最小集(账号/昵称/工号/部门),
  // 与门户 /system/user/simpleList 的匿名口径同级, 不含手机号/邮箱等联系方式。
  if (p === "/api/platform/org-directory" && method === "GET") {
    if (!needActor()) return;
    return replyUpstream(send, await fetchPortalDirectory());
  }

  // ---- 邀请 -> 站内通知(收件人的「消息中心」) ----
  //   POST /api/platform/rooms/:room/invite-notify  body {recipients:[{name, employeeId}]}
  //     -> 200 {sent, room, invite, expiresIn}
  // 权限与「生成邀请链接」完全同源(vis=full / 全新房)。入会链接由**本服务现签现拼**:
  // 前端只提交收件人, host 取 MEETING_PUBLIC_URL 而非请求体 —— 通知会显示在收件人的
  // 消息中心里, 接受前端任意 URL 等于开了"往同事收件箱塞钓鱼链接"的口子。
  // 写入走 gateway 的 Meet_Notification(与授权动态同一张表), 门户消息中心按 personMatch
  // (工号优先、姓名兜底)只看得到自己的那几行。
  if (p.startsWith("/api/platform/rooms/") && p.endsWith("/invite-notify") && method === "POST") {
    if (!needActor()) return;
    const room = decodeURIComponent(p.slice("/api/platform/rooms/".length, -"/invite-notify".length))
      .replace(/[^\w.\-]/g, "")
      .slice(0, 128);
    if (!room) return send(400, { error: "room is required" });
    const body = await readPlatformBody(req, send);
    if (body === null) return;
    const seen = new Set();
    const recipients = (Array.isArray(body?.recipients) ? body.recipients : [])
      .map((r) => ({
        name: String(r?.name ?? "").trim().slice(0, 128),
        employeeId: String(r?.employeeId ?? "").trim().slice(0, 64),
      }))
      .filter((r) => r.name && !seen.has(r.employeeId || r.name) && seen.add(r.employeeId || r.name))
      .slice(0, 50); // 与批次写入上限同量级: 邀请是一次一个人点出来的, 50 已远超正常用法
    if (!recipients.length) return send(400, { error: "recipients is required" });
    if (!MEETING_PUBLIC_URL) {
      return send(503, { error: "会议公网地址未配置(MEETING_PUBLIC_URL), 邀请通知功能不可用" });
    }
    const acc = await roomAccessOf(room, actor);
    if (acc.state !== "ok") {
      return send(503, { error: "暂时无法校验会议归属, 请稍后重试" });
    }
    const a = acc.access ?? {};
    if (a.found && a.vis !== "full" && !a.joined) {
      return send(403, { error: "仅该会议的参会成员可以发送邀请" });
    }
    // 通知标题尽量带会议标题: 房间号是 SL-xxx 的才去台账反查, 手动房名直接用房名。
    // 查不到(未建档/非平台会)不挡发送 —— 标题只是展示口径。
    let title = room;
    if (/^SL-/i.test(room)) {
      try {
        const d = await gwPlatform(`/minute/${encodeURIComponent(room)}?${platformQs(actor, sp, {}).toString()}`, { timeout: 6000 });
        const t = String(d.data?.title ?? "").trim();
        if (isOk(d.status) && t) title = t.slice(0, 256);
      } catch { /* 标题拿不到就用房间号, 不影响发送 */ }
    }
    const invite = issueInvite(room, actor.viewer);
    const joinUrl = `${MEETING_PUBLIC_URL}/meeting?${new URLSearchParams({ room, invite })}`;
    const w = await gwPlatform("/notifications", {
      method: "POST",
      body: {
        rows: recipients.map((rcpt) => ({
          recipient: rcpt.name,
          recipientEmployeeId: rcpt.employeeId || null,
          type: "meeting_invited",
          code: room,
          title,
          actor: actor.viewer,
          detail: joinUrl,
        })),
      },
      timeout: 8000,
    });
    if (!isOk(w.status)) return replyUpstream(send, w);
    audit(req, { action: "invite.notify", room, actor: actor.viewer, actorKnown: true, detail: `站内邀请 ${recipients.length} 人` });
    return send(200, { sent: Number(w.data?.inserted ?? 0), room, invite, expiresIn: INVITE_TTL_SEC });
  }

  // 「加入会议」输编号: 服务端把 编号 -> 房间 这一步吃掉, 并且只有本来就能进的人才换得出票。
  // 换不出票时的话术刻意分两种: 涉密(none)与不存在同形(不确认存在), 普通会(meta)才提示去要链接。
  if (p.match(/^\/api\/platform\/minutes\/[^/]+\/join-ticket$/) && method === "POST") {
    if (!needActor()) return;
    // 与建档同一条口径: 超管是治理身份, 不以参会人身份入场(连换票都不行 —— 换出来就能进房)。
    if (actor.isAdmin) {
      audit(req, { action: "join.deny", room: null, target: p.split("/")[4], actor: actor.viewer, detail: "join-ticket isAdmin", result: "denied" });
      return send(403, { error: "超级管理员账号不参与会议的发起与加入，请使用普通成员账号" });
    }
    const code = decodeURIComponent(p.split("/")[4]).replace(/[^\w.\-]/g, "").slice(0, 64);
    /**
     * 「查无此档」与「涉密(none)」必须逐字同形 —— 不能向无权的人确认这篇存在(见下方 vis 分支
     * 与 gateway 的 minuteVisExpr)。两处共用这一句话，而不是各写一份近似的。
     *
     * 为什么要在这里改写而不是把上游原文抛给浏览器：gateway 找不到档案时给的是
     * `minute SL-xxx not found`(见 sqlServerStore.getMinuteDetail)，那是给排查日志用的
     * 英文，落在入会表单上用户只能看到一串自己看不懂的标识 —— 他需要的是"为什么进不去、
     * 下一步该做什么"。列的原因必须是**穷举且不分主次**的，任何一个说中就等于泄露了档案状态。
     */
    const denyMsg = `未找到会议编号 ${code}：请核对是否输错(建议直接走主持人发的邀请链接)，也可能是该会议尚未建档或未对你开放`;
    const d = await gwPlatform(`/minute/${encodeURIComponent(code)}?${platformQs(actor, sp, {}).toString()}`, { timeout: 8000 });
    // 上游 404 = 这个编号在库里根本没有档案行(未建档/输错)，换成上面那句中文；
    // 其余非 2xx(5xx/网关不可达)原样透传 —— 那不是用户改一栏能解决的事。
    if (d.status === 404) {
      audit(req, { action: "join.deny", room: null, target: code, actor: actor.viewer, detail: "join-ticket no minute row", result: "denied" });
      return send(404, { error: denyMsg });
    }
    if (!isOk(d.status)) return replyUpstream(send, d);
    if (d.data?.vis !== "full") {
      audit(req, { action: "join.deny", room: null, target: code, actor: actor.viewer, detail: "join-ticket vis!=full", result: "denied" });
      return send(403, {
        error:
          d.data?.vis === "none"
            ? denyMsg
            : "该会议未对你开放，请向主持人索取邀请链接",
      });
    }
    const room = String(d.data?.roomName ?? "").trim();
    if (!room) return send(404, { error: `会议编号 ${code} 还没有对应的会议室(会议尚未开始或已结束)` });
    // 已散场的会不发票: 票等于"放行重开那间房", 往一场已归档的会的房间里再开一路录音是
    // 污染档案, 不是走错了门。判据取台账的 Meeting.Status —— 原先这一步在前端读详情字段
    // 自己判, 于是"能不能加入"同时由服务端权限与客户端两个来源决定。
    if (String(d.data?.status ?? "").toLowerCase() === "ended") {
      return send(409, {
        error: `会议编号 ${code} 的这场会已于 ${String(d.data?.endedAt ?? "").slice(0, 16)} 结束，请到纪要库回看`,
        endedAt: d.data?.endedAt ?? null,
      });
    }
    const invite = issueInvite(room, actor.viewer);
    audit(req, { action: "invite.issue", room, target: code, actor: actor.viewer, actorKnown: true, detail: "via=join-ticket" });
    return send(200, { room, invite, expiresIn: INVITE_TTL_SEC });
  }

  // ---- 纪要列表 ----
  if (p === "/api/platform/minutes" && method === "GET") {
    // 左边的键是 **gateway 的参数名**, 右边读的是**对外的正名**(见 spFilter):
    // 两套名字在这里一次性换算完, gateway 与前端各自只认一套。
    const over = {
      companyKey: spFilter(sp, "company", "companyKey"),
      categoryKey: spFilter(sp, "cat", "categoryKey"),
      kw: sp.get("q") ?? "",
      role: sp.get("role") ?? "",
      sort: sp.get("sort") || "date_desc",
      page: Math.max(1, Number(sp.get("page")) || 1),
      pageSize: Math.min(200, Math.max(1, Number(sp.get("pageSize")) || 20)),
    };
    const from = rangeMs(sp, "from");
    const to = rangeMs(sp, "to", { end: true });
    if (from !== null) over.from = from;
    if (to !== null) over.to = to;
    // code / meetingId 两个"就点这一篇"的过滤器: gateway 的行集只认 Minute.Id,
    // 所以先经详情把钥匙换成 minuteId(详情同时会告诉我们那一篇存不存在)。
    const codeKey = String(sp.get("code") ?? "").trim() || String(sp.get("meetingId") ?? "").trim();
    if (codeKey) {
      const d = await gwPlatform(`/minute/${encodeURIComponent(codeKey)}?${platformQs(actor, sp, {}).toString()}`, { timeout: 8000 });
      // 404 必须降级成空集, 不能原样透传: 详情端点回 404 是对的("这一篇不存在"), 但这里是
      // **列表**端点, 一次筛选没有命中不是错误。透传的后果是档案号筛选框里打错一个字符、
      // 或历史页按一个已删除的场次过滤时, 页面弹"请求失败"而不是显示"无结果"。
      // 只吞 404 —— 502/503 要继续冒出来, 否则库挂了的时候这里显示"没有档案",
      // 用户会以为档案被删了, 而真相应是"现在查不到"。
      if (d.status === 404) return send(200, { total: 0, page: over.page, pageSize: over.pageSize, rows: [] });
      if (!isOk(d.status)) return replyUpstream(send, d);
      const mid = Number(d.data?.minuteId);
      if (!Number.isFinite(mid) || mid <= 0) {
        // 未建档的场次没有 Minute.Id, 也就无所谓"这一篇档案" —— 空集是正确答案而非失败
        return send(200, { total: 0, page: over.page, pageSize: over.pageSize, rows: [] });
      }
      over.minuteIds = mid;
    }
    const vis = ["full", "meta"].includes(sp.get("vis")) ? sp.get("vis") : "";
    if (vis) {
      // vis 是对**计算列** Vis 的过滤, gateway 没有这个参数(见 countFullBeyondFirstPage 同因),
      // 只能在这里拉行回来数完再分页。total 因此只在扫描窗口内准确, 超窗时按扫描结果给。
      const scan = await scanMinutesForVis(actor, sp, over, vis);
      return send(200, scan);
    }
    const r = await gwPlatform(`/minutes?${platformQs(actor, sp, over).toString()}`);
    if (!isOk(r.status)) return replyUpstream(send, r);
    const items = Array.isArray(r.data?.items) ? r.data.items : [];
    const mineIds = await probeMineIds(actor, sp, items);
    return send(200, {
      total: Number(r.data?.total ?? 0),
      page: Number(r.data?.page ?? over.page),
      pageSize: Number(r.data?.pageSize ?? over.pageSize),
      rows: items.map((row) => shapeMinuteRow(row, actor, mineIds)),
    });
  }

  // ---- 手工建档 ----
  if (p === "/api/platform/minutes" && method === "POST") {
    if (!needActor()) return;
    // 超管账号(登录号 admin)是治理身份, 不下场开会: 建档会把"超级管理员"写成某场会的
    // 主持人、把会议归进某家组织, 污染的全是真人的台账。前端隐藏入口只是体验, 这里才是闸门。
    if (actor.isAdmin) {
      return send(403, { error: "超级管理员账号不参与会议的发起与加入，请使用普通成员账号" });
    }
    const body = await readPlatformBody(req, send);
    if (!body) return;
    // creator 覆盖写: 建档人必须是验签身份, 前端传来的同名字段一并丢弃。
    // viewer/isAdmin 必须显式删掉而不是靠"gateway 不读它们"兜着: 这条 body 是整体透传的,
    // 只要 gateway 哪天给 createOrUpdateMinute 加一个按 viewer 收敛的分支, 这里就当场变成
    // 越权入口 —— 而症状是"看起来一切正常"。
    const payload = { ...body, creator: actor.viewer };
    delete payload.viewer;
    delete payload.isAdmin;
    // 主办部门 / 地点 / 参会名单三项**不再采集也不再落库**(产品口径): 建档入口一律丢掉,
    // 不给 gateway 透传。出席名单不受影响 —— 它由会中真实入会者自动合并, 不走这个字段。
    delete payload.dept;
    delete payload.location;
    delete payload.attendees;
    // 主持人 = 发起人: 建档时按验签身份强制写入(前端的主持人栏只读展示)。
    // store 侧 setMeetingHost 是 "WHERE Host IS NULL" 的先到先得写, 之后真正入会的人
    // 抢不走这个主持人 —— 这正是"谁发起谁主持"要的语义。客户端传来的同名字段一并作废。
    payload.host = actor.viewer;
    // 主持人工号: 与 host 同源(门户验签快照的 employeeId), 客户端自报的同名字段一并作废。
    // 这是"人名可能重、工号才唯一"的落点 —— gateway 会把它写进 Meeting.HostEmployeeId,
    // 并带进出席名单的 host 行(MinuteAttendee.EmployeeId)。
    payload.hostEmployeeId = actor.employeeId || undefined;
    // 房间号 = 会议编号: 不再在这里生成随机房名。不带 room 的建档请求交给 gateway,
    // 它建场后把 RoomName 直接写成会议编号并随响应的 room 字段回传, 前端用它跳 /join。
    if (payload.visibility && !["normal", "open", "restricted"].includes(payload.visibility)) {
      return send(400, { error: "visibility 只能是 normal / open / restricted" });
    }
    const r = await gwPlatform("/minute", { method: "POST", body: payload });
    if (isOk(r.status)) {
      audit(req, {
        action: "minute.create",
        room: String(r.data?.room ?? r.data?.roomName ?? "") || null,
        target: r.data?.code ?? null,
        detail: `建档: ${String(payload.title ?? "")}｜meeting=${r.data?.meetingId ?? "-"}`,
        actor: actor.viewer,
        actorKnown: true,
      });
    }
    return replyUpstream(send, r);
  }

  // ---- 单篇详情 / 人工修订 ----
  const minuteMatch = p.match(/^\/api\/platform\/minutes\/([^/]+)$/);
  if (minuteMatch) {
    const code = decodeURIComponent(minuteMatch[1]).replace(/[^\w.\-]/g, "").slice(0, 64);
    if (!code) return send(400, { error: "invalid minute code" });
    const qs = platformQs(actor, sp, {}).toString();
    if (method === "GET") {
      const r = await gwPlatform(`/minute/${encodeURIComponent(code)}?${qs}`);
      if (!isOk(r.status)) return replyUpstream(send, r);
      const d = r.data;
      // vis='none' 必须和"这篇不存在"给出**逐字相同**的答复(同一句 404 文案)。
      // gateway 的 vis 表达式里 none 的语义是"整行都不该出现", 列表那条 SQL 也确实把
      // none 筛掉了(Bob 按 ?code= 过滤得到 total:0); 但详情是另一条 SQL, 它对 none 只做
      // "正文列置 NULL", 标题/主持人/房间名/时间/参会名单照样返回。不补这一刀, 任何人只要
      // 见过或猜到档案号, 就能用详情确认"存在这么一场涉密会、谁主持、谁参加" ——
      // 而参会名单本身就是涉密会议最敏感的那一列。
      if (d.vis === "none") return send(404, { error: `minute ${code} not found` });
      // 审计只记"正文真的给了"的每一次读取。上锁的那一次不记: 打开列表页会连着点几行,
      // 全是 meta 的话审计里就多出十几条没有任何内容外泄的噪音 —— 而 minute.read 要回答
      // 的问题恰恰是"这篇涉密正文被谁看过"。(与 transcript-history 只在 export 才记同取舍)
      if (d.vis === "full") {
        audit(req, {
          action: "minute.read",
          room: d.roomName ?? null,
          target: d.code ?? code,
          detail: `读取正文: ${String(d.title ?? "")}｜${String(d.startedAt ?? "").slice(0, 10)}｜rev=${d.contentRev ?? 0}`,
          actor: actor.viewer,
          actorKnown: Boolean(actor.viewer),
        });
      }
      // 房间名 = 入会门票, 与列表同源收口(见 shapeMinuteRow 的 roomName): meta 行只给目录,
      // 不给"走进那间会议室的地址"。上面那段 none 的注释里"房间名照样返回"从此不再成立。
      const masked = d.vis !== "full";
      const minute = { ...d, durationMin: durationMinOf(d.startedAt, d.endedAt), hostName: d.host ?? null };
      if (masked) minute.roomName = null;
      // 前端挂不挂行内「修改」按钮, 用这面旗子: 与下方 PUT 写侧的准入**同源**算出
      // (editPermissionOf 那批人, 或被批了「读写」授权)。此前只读授权的人也看到按钮,
      // 点了保存才吃 403 —— 两层皮的界面比报错更让人糊涂。meta 行恒 false。
      const perm = editPermissionOf(d, actor);
      const canEditContent = !masked && (perm.can || accessLevelWord(d.grantAccessLevel) === "write");
      // 名单编辑的旗子与 canEditContent **不是一回事**: 后者还认"读写"授权与 recorder,
      // 而改名单只有超管/主持人(见 attendeeEditPermissionOf)。前端拿这两个位分别挂
      // 「修改正文」和「编辑出席」两个按钮, 合并成一个就会让人点了才吃 403。
      const canEditAttendees = attendeeEditPermissionOf(d, actor).can;
      // 发放权又是另一批人(超管/主持人/名单内 —— 不含 recorder 与建档人, 也不认"读写"
      // 授权: 被授权进来的外人拿到 read 就已经能再往下发一份 read, 那是链条而不是权利)。
      // 三个位分开下发、前端分开挂按钮, 合并任何一个都会让人点了才吃 403。
      const canGrantAccess = !masked && grantPermissionOf(d, actor).can;
      return send(200, {
        minute,
        vis: d.vis ?? "meta",
        contentMasked: masked,
        canEditContent,
        canEditAttendees,
        canGrantAccess,
      });
    }
    if (method === "PUT") {
      if (!needActor()) return;
      const body = await readPlatformBody(req, send);
      if (!body) return;
      const mine = await gwPlatform(`/minute/${encodeURIComponent(code)}?${qs}`, { timeout: 8000 });
      if (!isOk(mine.status)) return replyUpstream(send, mine);
      // vis='meta' 一律 403, 且这道判断排在 editPermissionOf **之前**:
      // gateway 的 vis 表达式只认 管理员/主持人/名单/授权, 而本层的可改名单还认 recorder
      // 与 creator。放过 meta 就等于给"从没读到过这篇正文的人"一个盲改通道 ——
      // 他能把 Visibility 从 restricted 改成 open、把 CompanyKey 挪到自己部门,
      // 那是把上锁的档案换成自己写得算的档案, 比读出去严重得多。
      if (mine.data?.vis === "none") return send(404, { error: `minute ${code} not found` });
      if (mine.data?.vis !== "full") return send(403, { error: "该篇正文对你上锁，请先申请查阅权限后再修订" });
      const perm = editPermissionOf(mine.data, actor);
      // 「读写」授权走这条路放行外人: vis 那道判据只回答"能不能读", 而 editPermissionOf
      // 压根不看 AccessGrant(它认的是主持人/名单/记录人/建档人 —— 都是"在场的人")。
      // 不在这里开一道口子, 申请单上那个"读写"选项就是个装饰。
      const grantWrite = accessLevelWord(mine.data?.grantAccessLevel) === "write";
      if (!perm.can && !grantWrite) return send(403, { error: perm.reason });
      // 只透传白名单列: 前端若多传 code/meetingId/vis 之类的字段, 到这里一律作废 ——
      // 档案号是台账的主键, 让它被一次修订改掉比多存一列危险得多。
      // dept/location 已下线(不采集不落库), 刻意不在白名单里。
      const patch = {};
      for (const k of [...MINUTE_CONTENT_FIELDS, ...MINUTE_ARCHIVE_FIELDS]) {
        if (body[k] !== undefined) patch[k] = body[k];
      }
      // 靠授权进来的人只能改稿, 改不了档案处置权(理由见 MINUTE_ARCHIVE_FIELDS)。
      // 报"是哪几个字段"而不是笼统一句"无权限": 他刚被 403 过一次的话, 需要的信息是
      // "我这次动的哪一格超了", 否则只能一个个试。
      if (!perm.can) {
        const blocked = Object.keys(patch).filter((k) => MINUTE_ARCHIVE_FIELDS.includes(k));
        if (blocked.length) {
          return send(403, {
            error: `你被授予的是本篇的修订权，改不了${blocked.map((k) => ARCHIVE_FIELD_LABELS[k] ?? k).join("、")}（这几项仍由该场主持人或管理员调整）`,
          });
        }
      }
      if (patch.visibility && !["normal", "open", "restricted"].includes(patch.visibility)) {
        return send(400, { error: "visibility 只能是 normal / open / restricted" });
      }
      // 人工稿的 ContentSource=manual 由 store 打上(那是 AI 覆盖保护的唯一开关),
      // 本层绝不代传 source —— 能指定 source 就等于能关掉自己的保护。
      patch.updatedBy = actor.viewer;
      if (patch.content !== undefined) patch.content = sanitizeMinuteHtml(patch.content);
      const r = await gwPlatform(`/minute/${encodeURIComponent(code)}`, { method: "PUT", body: patch });
      if (isOk(r.status)) {
        audit(req, {
          action: "minute.update",
          room: mine.data?.roomName ?? null,
          target: r.data?.code ?? code,
          detail: `修订字段: ${Object.keys(patch).filter((k) => k !== "updatedBy").join(",") || "无"}`,
          actor: actor.viewer,
          actorKnown: true,
        });
      }
      return replyUpstream(send, r);
    }
    return send(405, { error: "method not allowed" });
  }

  // ---- 编辑出席名单(只增删) ----
  // 用 POST 到 /:code/attendees: 与本层其它"带动作段的写"同形(/:code/regenerate、
  // /access-grants/revoke 都是 POST)，浏览器侧只有一种发法、也免去给"改名单"这种
  // 非幂等动作去猜 PUT/PATCH 语义。minuteMatch 那条是 $ 全锚定, 不会与本路冲突。
  const attMatch = p.match(/^\/api\/platform\/minutes\/([^/]+)\/attendees$/);
  if (attMatch && method === "POST") {
    if (!needActor()) return;
    const code = decodeURIComponent(attMatch[1]).replace(/[^\w.\-]/g, "").slice(0, 64);
    if (!code) return send(400, { error: "invalid minute code" });
    const body = await readPlatformBody(req, send);
    if (!body) return;
    const qs = platformQs(actor, sp, {}).toString();
    const mine = await gwPlatform(`/minute/${encodeURIComponent(code)}?${qs}`, { timeout: 8000 });
    if (!isOk(mine.status)) return replyUpstream(send, mine);
    if (mine.data?.vis === "none") return send(404, { error: `minute ${code} not found` });
    // 闸门排在 vis 之前(与 regenerate/PUT 那两条的顺序不同, 那里先挡 vis 是有理由的: 它们
    // 面向"所有名单内的人", 上锁提示对他们是有效信息)。这条只有超管/主持人能通过, 把
    // "有没有资格"先答清楚更有用, 也不会向外人泄露"这篇存在且上锁" —— 他们本来就 404 了。
    const perm = attendeeEditPermissionOf(mine.data, actor);
    if (!perm.can) return send(403, { error: perm.reason });
    if (mine.data?.vis !== "full") return send(403, { error: "该篇正文对你上锁，请先申请查阅权限后再修改名单" });

    // 新增的人必须能在门户目录里按工号对上, 且**姓名以目录为准**: 门单是授权基准集合,
    // 不核验就等于"自报一个姓名 + 编一个工号"就能给别人发正文阅读权。目录口径与邀请一致
    // (nickName 优先, 见 platformActor 的注释 —— 门单存的是显示名, 不是登录号)。
    const add = Array.isArray(body.add) ? body.add.slice(0, 200) : [];
    if (add.length) {
      const dir = await fetchPortalDirectory();
      if (!isOk(dir.status)) {
        // fail-closed: 目录拿不到就拒这次写。读侧不受任何影响, 而放宽这里等于把唯一的
        // 防伪校验关掉 —— "改不了名单"是可恢复的不便,"给错人发了正文权"不是。
        return send(503, { error: `组织架构目录暂不可用，无法核验新增的出席人：${dir.data?.error ?? dir.status}` });
      }
      const byEmp = new Map();
      for (const u of (dir.data?.users) ?? []) {
        const k = String(u?.employeeId ?? "").trim();
        if (k) byEmp.set(k, u);
      }
      for (const a of add) {
        const emp = String(a?.employeeId ?? "").trim();
        const u = byEmp.get(emp);
        if (!u) return send(400, { error: `工号「${emp || "(空)"}」不在组织架构目录里：出席人只能从组织架构中选` });
        const real = String(u.nickName ?? u.userName ?? "").trim();
        const want = String(a?.name ?? "").trim();
        if (want && real && want !== real) {
          return send(400, { error: `工号 ${emp} 在组织架构里的姓名是「${real}」，与提交的「${want}」不一致` });
        }
      }
    }
    // 只透传白名单字段: 前端多传的 role/source/meetingId 一律作废 —— Role 由服务端定
    // (加入者恒为 attendee), Source 是三态状态机的输出, 都不是调用方说了算的东西。
    // operator 是例外里的例外: 它不是调用方自报的, 是本层按会话验出来的操作人,
    // 透传给 gateway 写进留痕的 Actor(与下方 audit 的 actor 同源)。
    const patch = {
      add: add.map((a) => ({
        name: String(a?.name ?? "").trim(),
        employeeId: String(a?.employeeId ?? "").trim(),
        dept: a?.dept ?? null,
        companyKey: a?.companyKey ?? null,
        userId: a?.userId ?? null,
      })),
      removeIds: Array.isArray(body.removeIds) ? body.removeIds.slice(0, 500) : [],
      restoreIds: Array.isArray(body.restoreIds) ? body.restoreIds.slice(0, 500) : [],
      operator: actor.viewer,
    };
    const r = await gwPlatform(`/minute/${encodeURIComponent(code)}/attendees`, {
      method: "PUT", body: patch, timeout: 15_000,
    });
    if (isOk(r.status) && r.data?.ok) {
      // 审计必须记"改动了谁": 名单是权限判定的输入, 事后要能回答"这个人是什么时候被谁
      // 从名单里拿掉的、他的阅读权跟着没了吗"。撤权人数就在 revokedGrants 里。
      const rv = Array.isArray(r.data.revokedGrants) ? r.data.revokedGrants.length : 0;
      audit(req, {
        action: "minute.attendees.update",
        room: mine.data?.roomName ?? null,
        target: mine.data?.code ?? code,
        detail: `出席名单: 新增${r.data.added ?? 0} 剔除${r.data.removed ?? 0} 恢复${r.data.restored ?? 0}`
          + ` 撤权${rv}人` + (r.data.hostProtected ? ` 主持人行受保护${r.data.hostProtected}` : ""),
        actor: actor.viewer,
        actorKnown: true,
      });
    }
    return replyUpstream(send, r);
  }

  // ---- 重新生成正文 ----
  const regenMatch = p.match(/^\/api\/platform\/minutes\/([^/]+)\/regenerate$/);
  if (regenMatch && method === "POST") {
    if (!needActor()) return;
    const code = decodeURIComponent(regenMatch[1]).replace(/[^\w.\-]/g, "").slice(0, 64);
    if (!code) return send(400, { error: "invalid minute code" });
    const qs = platformQs(actor, sp, {}).toString();
    const mine = await gwPlatform(`/minute/${encodeURIComponent(code)}?${qs}`, { timeout: 8000 });
    if (!isOk(mine.status)) return replyUpstream(send, mine);
    // 与 PUT 同理(见 PUT 那段注释), 而且这里比 PUT 更要挡: 响应体里带 aiSummary / keywords,
    // 两者都是从正文提炼的 —— 只挡"读"侧而放过这个写侧, 等于给 vis 不是 full 的人留了一份
    // 摘要出口(他可以是该篇的 recorder: 有编辑资格却从没被授权读正文)。
    if (mine.data?.vis === "none") return send(404, { error: `minute ${code} not found` });
    if (mine.data?.vis !== "full") return send(403, { error: "该篇正文对你上锁，请先申请查阅权限后再重新生成" });
    const perm = editPermissionOf(mine.data, actor);
    // 刻意**不**像 PUT 那样给"读写授权"开口子: 重新生成是拿 AI 稿整篇覆盖, 会连带抹掉
    // 别人已经手改过的正文(ContentSource=manual 那道保护只对没被再次触发生效)。
    // 「帮着改稿」的授权不需要这个按钮, 需要它的人得是本来就能定这篇稿子的人。
    if (!perm.can) return send(403, { error: perm.reason });

    audit(req, {
      action: "minute.regenerate",
      room: mine.data?.roomName ?? null,
      target: mine.data?.code ?? code,
      detail: `触发正文重新生成: ${String(mine.data?.title ?? "")}`,
      actor: actor.viewer,
      actorKnown: true,
    });
    // 抢占在 runMinuteGeneration 内部完成, 抢不到就是 {skipped:true, claimed:false}。
    // 对浏览器同样回 200 而不是 409: 见 gateway gen-claim 的注释 —— 把"别人正在生成"
    // 报成错误, 前端就会重试, 而重试的正是刚让开的那个任务(结果是两个人抢同一篇, 白烧两份 LLM)。
    const gen = runMinuteGeneration({ code: mine.data?.code ?? code, meetingId: mine.data?.meetingId ?? null, room: mine.data?.roomName ?? "", source: "manual" });
    const raced = await Promise.race([
      gen,
      new Promise((r) => setTimeout(() => r(null), MINUTE_GEN_WAIT_MS)),
    ]);
    if (raced === null) {
      // 等待超时: 任务继续跑完并自行回写(它内部有 MINUTE_GEN_DEADLINE_MS 兜底)。
      // 这里必须显式说"还没完", 不能让前端把"没收到结果"读成"生成失败"。
      gen.catch((e) => console.error(`[minute-gen] code=${code} 后台收尾异常: ${e?.message ?? e}`));
      return send(200, { ok: true, pending: true, code: mine.data?.code ?? code, genStatus: "running", waitedMs: MINUTE_GEN_WAIT_MS });
    }
    if (raced.skipped) return send(200, { skipped: true, reason: "running", code: raced.code, currentStatus: raced.currentStatus });
    if (!raced.ok) return send(raced.status && raced.status < 500 ? raced.status : 502, { ok: false, error: raced.error, code: raced.code });
    return send(200, raced);
  }

  // ---- 某篇的附件清单 ----
  const attListMatch = p.match(/^\/api\/platform\/minutes\/([^/]+)\/attachments$/);
  if (attListMatch && method === "GET") {
    const code = decodeURIComponent(attListMatch[1]).replace(/[^\w.\-]/g, "").slice(0, 64);
    const gate = await requireReadable(code, actor, sp, send);
    if (!gate) return;
    return replyUpstream(send, await gwPlatform(`/attachments?code=${encodeURIComponent(code)}`, { timeout: 8000 }));
  }

  // ---- 纪要内容修订历史(「修改记录」页签): 背景/正文/关键词/附件的 from→to ----
  //   GET /api/platform/minutes/:code/revisions -> 200 {revisions:[{id,field,action,oldValue,newValue,actor,createdAt}]}
  // 可见性与详情同权(requireReadable): 能看正文的人才看得到"正文被谁改成过什么"。
  // 只读接口, 不需要 needActor —— 匿名但页面可见(公共纪要)同样能看历史。
  const revMatch = p.match(/^\/api\/platform\/minutes\/([^/]+)\/revisions$/);
  if (revMatch && method === "GET") {
    const code = decodeURIComponent(revMatch[1]).replace(/[^\w.\-]/g, "").slice(0, 64);
    const gate = await requireReadable(code, actor, sp, send);
    if (!gate) return;
    return replyUpstream(send, await gwPlatform(`/minute/${encodeURIComponent(code)}/revisions`, { timeout: 8000 }));
  }

  // ---- 附件: 直传签名(先签后登: 登记元数据在签名这一步一起做) ----
  if (p === "/api/platform/attachments/upload-url" && method === "POST") {
    if (!needActor()) return;
    const body = await readPlatformBody(req, send);
    if (!body) return;
    const code = String(body.code ?? "").trim().replace(/[^\w.\-]/g, "").slice(0, 64);
    const fileName = safeFileName(body.fileName);
    if (!code || !body.fileName) return send(400, { error: "code 与 fileName 必填" });
    const size = Number(body.size);
    if (Number.isFinite(size) && size > ATTACH_MAX_MB * 1024 * 1024) {
      return send(413, { error: `附件超过 ${ATTACH_MAX_MB}MB 上限` });
    }
    // 上传 = 改档案: 用编辑资格闸门(可读之外还须可编辑), 不再是"能看就能传"。
    const gate = await requireEditable(code, actor, sp, send);
    if (!gate) return;
    const objectKey = attachmentObjectKey(code, fileName);
    const signed = await s3Presign({ key: objectKey, expiresIn: ATTACH_PUT_TTL_SEC });
    if (signed.error) return send(signed.status ?? 502, { error: signed.error });
    // 登记元数据。gateway 那边的注释建议"先传成功再登记"(反了会留下一条点不开的坏行),
    // 但前端契约里只有 requestAttachmentUploadUrl 一个动作 —— 没有"上传完成"的回调,
    // 不在这里登记就永远不会登记。留下的坏行为可见、可删(列表里显示 0 字节/未上传完),
    // 比"上传成功但清单里没有"这种静默丢文件好。
    const reg = await gwPlatform("/attachments", {
      method: "POST",
      body: {
        code,
        fileName,
        objectKey,
        size: Number.isFinite(size) ? size : undefined,
        contentType: String(body.contentType ?? "").slice(0, 128) || undefined,
        uploader: actor.viewer,
      },
    });
    if (!isOk(reg.status)) return replyUpstream(send, reg);
    // 不在这里记 id→code 的进程内映射: 附件的行与对象都跨重启存在, 映射却不跨重启,
    // 记了等于埋一个"重启后才复现"的坑。删除/下载的归属由调用方带 ?code= 给出。
    audit(req, {
      action: "attachment.upload-url",
      target: reg.data?.code ?? code,
      detail: `登记附件 #${reg.data?.id} ${fileName}(${Number.isFinite(size) ? size : "?"}B)`,
      actor: actor.viewer,
      actorKnown: true,
    });
    return send(200, {
      uploadUrl: signed.presigned.uploadUrl,
      method: "PUT",
      expiresAt: signed.presigned.expiresAt,
      attachmentKey: objectKey,
      id: reg.data.id,
      code: reg.data.code,
      fileName: reg.data.fileName,
      maxBytes: ATTACH_MAX_MB * 1024 * 1024,
    });
  }

  // ---- 附件: 下载签名 ----
  //   GET /api/platform/attachments/:id/download-url?code=<档案号>
  //         -> 200 {downloadUrl,method,expiresAt,fileName,objectKey} | 400(缺 code)
  const attGetMatch = p.match(/^\/api\/platform\/attachments\/(\d+)\/download-url$/);
  if (attGetMatch && method === "GET") {
    const id = Number(attGetMatch[1]);
    const code = normAttachmentCode(sp.get("code"));
    if (!code) return send(400, { error: "缺少 code: 请按 ?code=<档案号> 带上该附件所属的纪要(权限判定要先知道是哪一篇)" });
    // 下载只泄露已授权可读的内容, 保持"可读即可下", 不进编辑资格闸门。
    const gate = await requireReadable(code, actor, sp, send);
    if (!gate) return;
    const found = await findAttachment(code, id);
    if (found.error) return send(found.status ?? 502, { error: found.error });
    const signed = await s3Presign({
      key: found.att.objectKey,
      expiresIn: ATTACH_GET_TTL_SEC,
      withDownload: true,
      // 带文件名下发: 不带的话浏览器按 key 的随机后缀命名, 用户拿到的是
      // "1698765432-a3f9c1b2-季度预算表.xlsx"这类没法归档的名字
      downloadName: found.att.fileName,
    });
    if (signed.error) return send(signed.status ?? 502, { error: signed.error });
    audit(req, {
      action: "attachment.download-url",
      target: code,
      detail: `取下载地址 #${id} ${found.att.fileName ?? ""}`,
      actor: actor.viewer,
      actorKnown: Boolean(actor.viewer),
    });
    return send(200, {
      downloadUrl: signed.presigned.downloadUrl ?? signed.presigned.uploadUrl,
      method: "GET",
      expiresAt: signed.presigned.expiresAt,
      fileName: found.att.fileName ?? null,
      objectKey: found.att.objectKey,
    });
  }

  // ---- 附件: 删除(只删元数据行, 见报告里的残留风险) ----
  //   DELETE /api/platform/attachments/:id?code=<档案号>
  //         -> 200 {ok,...} | 400(缺 code) | 403(非管理员且非上传者)
  const attDelMatch = p.match(/^\/api\/platform\/attachments\/(\d+)$/);
  if (attDelMatch && method === "DELETE") {
    if (!needActor()) return;
    const id = Number(attDelMatch[1]);
    const code = normAttachmentCode(sp.get("code"));
    if (!code) return send(400, { error: "缺少 code: 请按 ?code=<档案号> 带上该附件所属的纪要(权限判定要先知道是哪一篇)" });
    // 删除同样是改档案: 先过编辑资格(与 canEditContent 同源), 再看"管理员或上传者本人"。
    const gate = await requireEditable(code, actor, sp, send);
    if (!gate) return;
    const found = await findAttachment(code, id);
    if (found.error) return send(found.status ?? 502, { error: found.error });
    if (!(actor.isAdmin || (actor.viewer && found.att.uploader === actor.viewer))) {
      return send(403, { error: "仅管理员或上传者本人可删除该附件" });
    }
    // by= 一并转发给 gateway 进修订留痕(谁删的); gateway 侧旧调用方不带它时留 NULL
    const r = await gwPlatform(`/attachments/${id}?by=${encodeURIComponent(actor.viewer ?? "")}`, {
      method: "DELETE",
      timeout: 8000,
    });
    if (isOk(r.status)) {
      audit(req, {
        action: "attachment.delete",
        target: code,
        detail: `删除附件 #${id} ${found.att.fileName ?? ""}(对象键 ${r.data?.objectKey ?? found.att.objectKey})`,
        actor: actor.viewer,
        actorKnown: true,
      });
    }
    return replyUpstream(send, r);
  }

  // ---- 查阅申请: 列表 ----
  if (p === "/api/platform/access-requests" && method === "GET") {
    const over = {
      status: sp.get("status") ?? "",
      page: Math.max(1, Number(sp.get("page")) || 1),
      pageSize: Math.min(200, Math.max(1, Number(sp.get("pageSize")) || 20)),
    };
    // mine=1 只能在本层做: gateway 的可见范围是"我提的 ∨ 我能批的", 而 mine 的语义
    // 是前者。先用一次取回(已含 requester 列)再筛, 不必额外往返。
    // granted=1 同理: "我发出的授权" = 我批准放行的申请( decidedBy=me ), 强制
    // status=approved 再取 —— 被拒的单子不是授权, 不能混进这个页签。
    // 撤销删的是授权行, 申请单永远停在 approved; 删完后 grantedLevel 变 null, 前端把
    // 这样的卡渲染成灰色「授权已撤销」。所以这里**不能**按"仍有生效授权"过滤 ——
    // 否则撤销即抹账, 审批人在页签里看不出自己曾经放行过什么。
    const grantedMode = sp.get("granted") === "1";
    const fetchOver = grantedMode ? { ...over, status: "approved" } : over;
    const r = await gwPlatform(`/access-requests?${platformQs(actor, sp, fetchOver).toString()}`, { timeout: 10_000 });
    if (!isOk(r.status)) return replyUpstream(send, r);
    let rows = (Array.isArray(r.data?.items) ? r.data.items : []).map((x) => shapeAccessRequestRow(x, actor));
    if (sp.get("mine") === "1") {
      rows = actor.viewer ? rows.filter((x) => x.applicant === actor.viewer) : [];
      return send(200, { total: rows.length, page: over.page, pageSize: over.pageSize, rows });
    }
    if (grantedMode) {
      rows = actor.viewer ? rows.filter((x) => x.status === "approved" && x.decidedBy === actor.viewer) : [];
      return send(200, { total: rows.length, page: over.page, pageSize: over.pageSize, rows });
    }
    return send(200, {
      total: Number(r.data?.total ?? 0),
      page: Number(r.data?.page ?? over.page),
      pageSize: Number(r.data?.pageSize ?? over.pageSize),
      rows,
    });
  }

  // ---- 查阅申请: 提交 / 审批 ----
  if (p === "/api/platform/access-requests" && method === "POST") {
    if (!needActor()) return;
    const body = await readPlatformBody(req, send);
    if (!body) return;
    // 理由选填: 审批人有申请人身份与级别可看, 不强制附文, 空串照常落库。
    // `String(body.reason ?? "")` 防 undefined 被拼成字面量 "undefined" 落库。
    // level 是**诉求**, 不是权利: 只落到 AccessRequest.AccessLevel 给审批人看,
    // 批成什么级由审批人点哪颗按钮决定(见下面的 decision 分支)。缺省 read。
    const level = accessLevelWord(body.level);
    const r = await gwPlatform("/access-requests", {
      method: "POST",
      body: { code: String(body.code ?? "").trim().slice(0, 64), requester: actor.viewer, reason: String(body.reason ?? "").trim().slice(0, 500), level },
    });
    if (isOk(r.status)) {
      audit(req, {
        action: "access.request",
        target: r.data?.code ?? body.code ?? null,
        detail: `申请${level === "write" ? "读写" : "查阅"}: ${String(body.reason).slice(0, 120)}`,
        actor: actor.viewer,
        actorKnown: true,
      });
    }
    return replyUpstream(send, r);
  }
  const decisionMatch = p.match(/^\/api\/platform\/access-requests\/(\d+)\/decision$/);
  if (decisionMatch && method === "POST") {
    if (!needActor()) return;
    const body = await readPlatformBody(req, send);
    if (!body) return;
    // 前端说的是"结论"(approved/rejected, 与列表的 status 同词), gateway 要的是"动作"
    // (approve/reject)。归一在这里做, 且只认这两个值 —— 放过任意字符串就等于让前端
    // 直接把 store 的入参名当契约, 那以后 store 改词就要改前端。
    const word = String(body.decision ?? "").trim().toLowerCase();
    const action = /^(approved?|approve)$/.test(word) ? "approve" : /^(reject(ed)?|reject)$/.test(word) ? "reject" : "";
    if (!action) return send(400, { error: "decision 只能是 approved 或 rejected" });
    // 生效级别由**审批人**定, 不是照抄申请人的诉求: 前端给的是两颗按钮
    // (同意查阅 / 同意并可修订), 点了哪颗就传哪个 level。
    // 缺省 read 是这里唯一安全的默认 —— 漏传一个字段就白送一次改写权, 不可接受。
    const grantLevel = action === "approve" ? accessLevelWord(body.level) : undefined;
    const r = await gwPlatform(`/access-requests/${decisionMatch[1]}/decide`, {
      method: "POST",
      // grantee 缺省时由 store 取申请人本人; 不接受前端指定的第三人
      body: { approver: actor.viewer, approverEmployeeId: actor.employeeId || undefined, decision: action, comment: body.comment ? String(body.comment).slice(0, 500) : undefined, grantLevel, isAdmin: actor.isAdmin },
    });
    if (isOk(r.status)) {
      audit(req, {
        action: "access.decide",
        target: r.data?.code ?? null,
        detail: `审批申请 #${decisionMatch[1]} -> ${r.data?.status}`
          + `${r.data?.status === "approved" ? `｜级别=${r.data?.accessLevel ?? grantLevel}` : ""}`
          + `${body.comment ? `｜${String(body.comment).slice(0, 100)}` : ""}`,
        actor: actor.viewer,
        actorKnown: true,
      });
    }
    return replyUpstream(send, r);
  }

  // ---- 查阅申请: 撤回 ----
  // body 一律不读: 申请人只可能来自验签身份。接受前端传 requester 等于把"撤回"变成
  // 任何人删别人申请单的口子(gateway 那边还会按 actor 复判本人 + pending, 但那道判据
  // 的输入必须是本层给的可信身份)。
  // 状态码沿用 gateway 的: 404 = 不存在或不是本人提的(与列表的可见性同一说法, 不给
  // 枚举别人单号的侧信道), 409 = 已经批过/驳过(撤不回, 该走 revokeAccessGrant)。
  const withdrawMatch = p.match(/^\/api\/platform\/access-requests\/(\d+)\/withdraw$/);
  if (withdrawMatch && method === "POST") {
    if (!needActor()) return;
    const r = await gwPlatform(`/access-requests/${withdrawMatch[1]}/withdraw`, {
      method: "POST",
      body: { actor: actor.viewer },
    });
    if (isOk(r.status)) {
      audit(req, {
        action: "access.withdraw",
        target: r.data?.code ?? null,
        detail: `撤回申请 #${withdrawMatch[1]}(minuteId=${r.data?.minuteId ?? "?"})`,
        actor: actor.viewer,
        actorKnown: true,
      });
    }
    return replyUpstream(send, r);
  }

  // ---- 查这篇当前放行的查阅授权名单(纪要详情右栏「查阅授权」卡的数据源) ----
  // gateway 的 GET /access-grants 只按 code/grantee 过滤、不认身份(它是内网服务),
  // 把关全在本层: 先按验签身份取一次详情, 连正文都看不到的人(vis != full)不发名单。
  if (p === "/api/platform/access-grants" && method === "GET") {
    if (!needActor()) return;
    const code = String(sp.get("code") ?? "").trim().replace(/[^\w.\-]/g, "").slice(0, 64);
    if (!code) return send(400, { error: "code 必填" });
    const mine = await gwPlatform(`/minute/${encodeURIComponent(code)}?${platformQs(actor, sp, {}).toString()}`, { timeout: 8000 });
    if (!isOk(mine.status)) return replyUpstream(send, mine);
    if (mine.data?.vis !== "full") return send(403, { error: "无权查看该篇的授权名单" });
    // 身份一并下推: 每行的 revocableByMe 要认"该场主持人", 而工号优先的比对只存在于 SQL。
    // 不带身份也能拿到名单本身(上面那道 vis 已放行), 只是那列恒为 false。
    const r = await gwPlatform(`/access-grants?${platformQs(actor, sp, { code }).toString()}`, { timeout: 8000 });
    return replyUpstream(send, r);
  }

  // ---- 直接发放查阅授权(不经申请单) ----
  // 为什么允许"没有申请单也能给人开权限": 申请那条路要求**被授权人自己知道这篇存在、
  // 且找得到一个会批的人**。而真实需求常常反过来 —— 参会者想把这段讨论给某个同事看,
  // 同事既不知道档案号也不该去猜。少这个入口, 人们就把档案号粘进微信里发过去,
  // 那等于把鉴权变成一个谁都能转发的字符串。
  if (p === "/api/platform/access-grants" && method === "POST") {
    if (!needActor()) return;
    const body = await readPlatformBody(req, send);
    if (!body) return;
    const code = String(body.code ?? "").trim().replace(/[^\w.\-]/g, "").slice(0, 64);
    if (!code) return send(400, { error: "code 必填" });
    const raw = Array.isArray(body.grantees) ? body.grantees.slice(0, 50) : [];
    if (!raw.length) return send(400, { error: "请先选择要授权的人" });
    const lvl = accessLevelWord(body.accessLevel);
    const qs = platformQs(actor, sp, {}).toString();
    const mine = await gwPlatform(`/minute/${encodeURIComponent(code)}?${qs}`, { timeout: 8000 });
    if (!isOk(mine.status)) return replyUpstream(send, mine);
    if (mine.data?.vis === "none") return send(404, { error: `minute ${code} not found` });
    const perm = grantPermissionOf(mine.data, actor);
    if (!perm.can) return send(403, { error: perm.reason });

    // 与"改名单"同一条防伪校验(见那条的注释): 按工号反查门户目录, **姓名以目录为准**。
    // 授权落库的 Grantee 直接参与读侧判定(minuteVisExpr 按姓名等值放行正文), 不核验就等于
    // "自报一个姓名"就能把正文阅读权发给任意一个人 —— 包括发给一个不存在的同事或一个
    // 同名的人。目录不可用一律 503 fail-closed: "授不了权"是可恢复的不便, "给错人开了权"不是。
    const dir = await fetchPortalDirectory();
    if (!isOk(dir.status)) {
      return send(503, { error: `组织架构目录暂不可用，无法核验被授权人：${dir.data?.error ?? dir.status}` });
    }
    const byEmp = new Map();
    for (const u of (dir.data?.users) ?? []) {
      const k = String(u?.employeeId ?? "").trim();
      if (k) byEmp.set(k, u);
    }
    const grantees = [];
    for (const g of raw) {
      const emp = String(g?.employeeId ?? "").trim();
      const u = byEmp.get(emp);
      if (!u) return send(400, { error: `工号「${emp || "(空)"}」不在组织架构目录里：被授权人只能从组织架构中选` });
      const real = String(u.nickName ?? u.userName ?? "").trim();
      const want = String(g?.name ?? "").trim();
      if (want && real && want !== real) {
        return send(400, { error: `工号 ${emp} 在组织架构里的姓名是「${real}」，与提交的「${want}」不一致` });
      }
      if (!real) return send(400, { error: `工号 ${emp} 在组织架构里没有可用姓名，无法授权` });
      // 落库的是**目录里的显示名**: Grantee 与 @viewer 必须是同一个值才判得出权限,
      // 而 @viewer 来自门户快照的 nickName(见 platformActor)。前端传什么都不算数。
      if (!grantees.includes(real)) grantees.push(real);
    }

    // 只透传白名单字段: grantedBy 由服务端按验签身份写, 调用方无权指定"这行是谁发的" ——
    // 那一列现在是收回权的判据之一, 能自报就等于能把授权做成别人撤不掉的样子。
    const r = await gwPlatform("/access-grants", {
      method: "POST",
      body: {
        code,
        grantees,
        operator: actor.viewer,
        operatorEmployeeId: actor.employeeId,
        isAdmin: actor.isAdmin,
        accessLevel: lvl,
        reason: String(body.reason ?? "").trim().slice(0, 500) || null,
      },
      timeout: 15_000,
    });
    if (isOk(r.status)) {
      audit(req, {
        action: "access.grant.direct",
        room: mine.data?.roomName ?? null,
        target: mine.data?.code ?? code,
        detail: `直接授权 ${grantees.length} 人(${grantees.join("、")})：${lvl === "write" ? "读写" : "只读"}`,
        actor: actor.viewer,
        actorKnown: true,
      });
    }
    return replyUpstream(send, r);
  }

  // ---- 撤销已放行的查阅权 ----
  // 对外用 POST 而 gateway 用 DELETE+query: 撤销是"改权限"这个动作, 不是一次幂等的
  // 资源删除, 且要带审计与操作者。更要紧的是浏览器侧 —— fetch 的 DELETE 带 body 在
  // 部分代理上会被静默丢掉, 那正是权限体系里最坏的一类失败(点了没反应而界面显示成功)。
  // 用 POST + JSON 就把这条路堵死。
  //
  // 闸门在 gateway 的 SQL 里(发放人本人 ∨ 该场主持人 ∨ 超管), 本层**不再自己判**。
  // 原来这里用的是 editPermissionOf —— 它放行 recorder、建档人和名单里任意一个人, 于是
  // "任何参会者都能收回同事手里的查阅权", 而他自己的那份可能正是别人发的。谁能撤一行
  // 取决于那行是**谁发的**, 而 GrantedBy 只有 store 读得到, 在 JS 侧再算一遍必然不同源。
  // 本层只留两条与身份无关的前置: 这篇存在(否则 404, 不给探测档案号留侧信道)、
  // 且调用方至少看得见正文(连名单都看不到的人不该有撤的入口)。
  if (p === "/api/platform/access-grants/revoke" && method === "POST") {
    if (!needActor()) return;
    const body = await readPlatformBody(req, send);
    if (!body) return;
    const code = String(body.code ?? "").trim().replace(/[^\w.\-]/g, "").slice(0, 64);
    const grantee = String(body.grantee ?? "").trim().slice(0, 128);
    if (!code || !grantee) return send(400, { error: "code 与 grantee 必填" });
    const mine = await gwPlatform(`/minute/${encodeURIComponent(code)}?${platformQs(actor, sp, {}).toString()}`, { timeout: 8000 });
    if (!isOk(mine.status)) return replyUpstream(send, mine);
    if (mine.data?.vis === "none") return send(404, { error: `minute ${code} not found` });
    if (mine.data?.vis !== "full") return send(403, { error: "该篇正文对你上锁，无权管理它的查阅授权" });
    const q = new URLSearchParams({
      code,
      grantee,
      operator: actor.viewer ?? "",
      ...(actor.employeeId ? { operatorEmployeeId: actor.employeeId } : {}),
      ...(actor.isAdmin ? { isAdmin: "1" } : {}),
    }).toString();
    const r = await gwPlatform(`/access-grants?${q}`, { method: "DELETE", timeout: 8000 });
    if (isOk(r.status)) {
      audit(req, {
        action: "access.grant.revoke",
        target: code,
        detail: `撤销 ${grantee} 的查阅权(deleted=${r.data?.deleted})`,
        actor: actor.viewer,
        actorKnown: true,
      });
    }
    return replyUpstream(send, r);
  }

  // ---- 个人通知收件箱(门户消息中心的数据源, gateway 端点见其 8b 段注释) ----
  // GET: 列出我的最近通知。收件人判定在 gateway 侧按 viewer/employeeId 走
  // personMatch —— 与 access-requests 同源的身份, 前端传什么都不算数。
  if (p === "/api/platform/notifications" && method === "GET") {
    const r = await gwPlatform(`/notifications?${platformQs(actor, sp, {}).toString()}`, { timeout: 8000 });
    if (!isOk(r.status)) return replyUpstream(send, r);
    const rows = (Array.isArray(r.data?.items) ? r.data.items : []).map((x) => ({
      id: Number(x.id),
      type: String(x.type ?? ""),
      title: x.title ?? null,
      code: x.code ?? null,
      actor: x.actor ?? null,
      detail: x.detail ?? null,
      createdAt: x.createdAt ?? null,
      seen: x.seenAt != null,
    }));
    return send(200, { rows, unseen: Number(r.data?.unseen ?? 0) });
  }
  // POST: 已读回执。**只认验签身份**, 不读 body 里的任何人名 —— 与撤回同一取舍:
  // 接受前端指定收件人等于开了"帮别人标记已读"的口子。
  if (p === "/api/platform/notifications/seen" && method === "POST") {
    if (!needActor()) return;
    const r = await gwPlatform("/notifications/seen", {
      method: "POST",
      body: { viewer: actor.viewer, viewerEmployeeId: actor.employeeId || undefined },
    });
    return replyUpstream(send, r);
  }
  // DELETE: 删除自己收件箱里的单条通知。收件人判定在 gateway 侧按验签身份走
  // personMatch, 删别人的 id 只会得到 {deleted:false}; 指标标签并进 other,
  // 与其它带 :id 的平台路由同一口径(见 ENDPOINT_OF 的注释)。
  const notifDeleteMatch = p.match(/^\/api\/platform\/notifications\/(\d+)$/);
  if (notifDeleteMatch && method === "DELETE") {
    if (!needActor()) return;
    const r = await gwPlatform(
      `/notifications/${notifDeleteMatch[1]}?${platformQs(actor, sp, {}).toString()}`,
      { method: "DELETE", timeout: 8000 }
    );
    return replyUpstream(send, r);
  }

  // ---- 跨纪要检索 ----
  if (p === "/api/platform/search" && method === "GET") {
    const q = String(sp.get("q") ?? "").trim().slice(0, 128);
    if (!q) return send(400, { error: "q is required" });
    const limit = Math.min(20, Math.max(1, Number(sp.get("limit")) || 8));
    const cat = spFilter(sp, "cat", "categoryKey");
    // 关键词检索按**词**并行, 不按整串: gateway 那边是单条 LIKE %词%, 整串进来就等于要求
    // 这句话在纪要里原样出现过(详见 searchKeywords 的注释)。UI 的检索框同样受益 ——
    // 打「IGBT 封装」过去是 0 命中, 现在是两个词的并集且两词都命中的排最前。
    const terms = searchKeywords(q);
    // 每个词两路并行: search 给命中片段(snippet), 列表给目录列(companyKey/categoryKey)。
    // 二者是同一条行集 SQL、同一个 kw、同一个排序, 所以按 code 配对是可靠的 ——
    // 这也是"为什么不再多写一份检索 SQL": 检索端点刻意不给目录列, 而另起一份检索
    // 迟早会出现"列表上锁的正文从检索泄漏"那种事故(gateway 该端点的注释同样这么说)。
    const [hitRs, rowRs] = await Promise.all([
      Promise.all(
        terms.map((t) =>
          gwPlatform(`/minutes/search?${platformQs(actor, sp, { q: t, limit, categoryKey: cat }).toString()}`, { timeout: 12_000 })
        )
      ),
      Promise.all(
        terms.map((t) =>
          gwPlatform(`/minutes?${platformQs(actor, sp, { kw: t, categoryKey: cat, page: 1, pageSize: limit, sort: "date_desc" }).toString()}`, { timeout: 12_000 })
        )
      ),
    ]);
    const bad = hitRs.filter((r) => !isOk(r.status));
    // 只有全挂才算失败: 少一个词只是召回变窄, 而把一次抖动报成红色错误条会让用户以为平台坏了
    if (bad.length === hitRs.length) return replyUpstream(send, bad[0]);
    if (bad.length) console.warn(`[platform] 关键词检索有 ${bad.length}/${hitRs.length} 路失败, 命中数会偏小`);
    const rawHits = mergeSearchHits(
      hitRs.filter((r) => isOk(r.status)).map((r) => (Array.isArray(r.data) ? r.data : [])),
      limit
    );
    const rowBy = new Map();
    for (const r of rowRs) {
      for (const it of Array.isArray(r.data?.items) ? r.data.items : []) {
        if (it.code) rowBy.set(it.code, it);
      }
    }
    const hits = rawHits.map((h) => {
      const row = rowBy.get(h.code) ?? {};
      return {
        code: h.code ?? row.code ?? null,
        title: h.title ?? row.title ?? "",
        companyKey: row.companyKey ?? null,
        categoryKey: row.categoryKey ?? null,
        startedAt: h.startedAt ?? row.startedAt ?? null,
        snippet: h.snippet ?? null,
        aiSummary: h.aiSummary ?? null,
        vis: row.vis ?? (h.snippet ? "full" : "meta"),
        // score 是本层的粗排, 不是 BM25: 先看得中了几个词(这是"关键词检索"能给出的
        // 最接近相关性的信号), 再看命中位置(标题 > 摘要 > 正文片段), 最后加一点新鲜度。
        // 给这些数只为了前端能把"标题就叫这个"排在"正文里提过一次"前面;
        // 真要相关性排序得请 gateway 上全文检索, 那不是这一层能补的。
        score:
          (Number(h.termCount) || 1) * 2 +
          (terms.some((t) => String(h.title ?? "").toLowerCase().includes(t)) ? 3 : 0) +
          (h.aiSummary ? 2 : 0) +
          (h.snippet ? 1 : 0) +
          (Number.isFinite(new Date(h.startedAt ?? row.startedAt).getTime())
            ? Math.min(0.9, (new Date(h.startedAt ?? row.startedAt).getTime() - Date.UTC(2025, 0, 1)) / (3.2e10))
            : 0),
      };
    });
    return send(200, { hits });
  }

  // ---- 我最近的问答留档(只回当前验签身份本人提过的) ----
  //   GET /api/platform/qa-history?limit=4 -> 200 {items:[{question,answer,askedAt,refs[]}]}
  // 身份只从验签结果取, **不接受 ?actor=**: 与 /api/platform/me 同一条理由 —— 一个"看我
  // 自己的留档"的接口一旦能指定他人, 就成了翻别人问答的口子, 而问答正文往往正是会议内容
  // 里最敏感的那几句(它还带着 refs 的档案号, 等于连"谁在关注哪几篇"一起交出去)。
  // 没有可信身份 -> 401 而不是空数组: 空会被读成"你还没问过", 那是对一个身份没认出来的人
  // 撒谎; 而回全库问答是泄漏。两种都不该悄悄发生。
  // 刻意**不跟着 scope 收窄**: 这一张卡讲的是"我这个人问过什么", 与当前看的是哪个法人
  // 分区无关(按纪要列表那套 scope 去筛问答, 只会让人以为自己没问过)。
  if (p === "/api/platform/qa-history" && method === "GET") {
    if (!needActor()) return;
    const limit = Math.min(20, Math.max(1, Number(sp.get("limit")) || 4));
    const r = await gwPlatform(
      `/qa-history?${platformQs(actor, sp, { actor: actor.viewer, limit }).toString()}`,
      { timeout: 8000 }
    );
    if (!isOk(r.status)) return replyUpstream(send, r);
    return send(200, { items: Array.isArray(r.data?.items) ? r.data.items : [] });
  }

  // ---- 跨纪要问答(SSE, 协议与 /api/qa 逐字节相同) ----
  if (p === "/api/platform/qa" && method === "POST") {
    return platformQa(req, res, url, actor, send);
  }

  return send(404, { error: `unknown platform route: ${method} ${p}` });
}

/**
 * "能不能读这篇"的闸门 —— 判据完全交给 gateway(它的 vis 就是答案), 本层只回答
 * "vis 从哪来": 用可信身份去问, 而不是信前端传来的 vis。
 * 返回 false 表示已经响应过(403/404/503)。
 */
async function requireReadable(code, actor, sp, send) {
  if (!code) {
    send(400, { error: "code is required" });
    return false;
  }
  const r = await gwPlatform(`/minute/${encodeURIComponent(code)}?${platformQs(actor, sp, {}).toString()}`, { timeout: 8000 });
  if (!isOk(r.status)) {
    replyUpstream(send, r);
    return false;
  }
  if (r.data?.vis === "none") {
    // none 与不存在给同一个 404: 附件/上传/下载这些闸门若对 none 回 403, 就等于用状态码
    // 告诉无权者"这篇存在且是涉密的"。文案与 gateway 的 not found 逐字一致。
    send(404, { error: `minute ${code} not found` });
    return false;
  }
  if (r.data?.vis !== "full") {
    // 连"这一篇存在"都不确认(none 已在上面挡掉, 走到这里的一定是 meta)
    // —— 文案也只说"正文上锁", 不报归属、不报标题。
    send(403, { error: "该篇正文对你上锁，请先提交查阅申请" });
    return false;
  }
  return r.data;
}

/**
 * 编辑资格闸门: 与详情接口的 canEditContent / PUT 修订**同一套判定** ——
 * editPermissionOf 那批人(管理员/主持人/名单内/记录人/建档人), 或被批了「读写」授权。
 * 附件的上传/删除都是对档案的改动, 只读授权的人不该能传也不能删(下载仍只需可读)。
 * 命中时返回该篇详情(调用方还要用它的 code 等字段), 不命中时已把 4xx 发回。
 */
async function requireEditable(code, actor, sp, send) {
  const d = await requireReadable(code, actor, sp, send);
  if (!d) return false;
  const perm = editPermissionOf(d, actor);
  if (!perm.can && accessLevelWord(d.grantAccessLevel) !== "write") {
    send(403, { error: "你只有本篇的查阅权限，上传或删除附件需要编辑资格（该场主持人/参会人，或被批「读写」授权）" });
    return false;
  }
  return d;
}

/**
 * 查阅授权级别的唯一归一处(与 gateway 的 accessLevelOf 同语义, 两处必须同词):
 * 只有 'write' 给写权, 其余一切取值落到 'read'。
 * 刻意"不认识的值往小读": 这一列决定的是能不能改别人的纪要。
 */
const accessLevelWord = (v) => (String(v ?? "").trim().toLowerCase() === "write" ? "write" : "read");

/**
 * 修订接口能碰的字段, 分成两组 —— 这是「只读 / 读写」这个选项能不能成立的关键一刀。
 *
 * CONTENT 是稿子本身; ARCHIVE 是这份档案的**归属与处置权**。被授权进来的外人拿到
 * 'write' 只该是能帮着改稿: 若连 visibility 一起放开, 他能把一场 restricted 的会改成
 * 全集团公开可读, 再把 companyKey 挪进自己部门 —— 那是权利升级, 不是读写。
 * 密级/分区/类别/记录人 仍只认 editPermissionOf 那批人(主持人、名单内、记录人、建档人、管理员)。
 */
const MINUTE_CONTENT_FIELDS = ["content", "aiSummary", "keywords", "background"];
const MINUTE_ARCHIVE_FIELDS = ["companyKey", "categoryKey", "recorder", "visibility"];
const ARCHIVE_FIELD_LABELS = {
  visibility: "密级", companyKey: "集团组织", categoryKey: "会议类别", recorder: "记录人",
};

/** 修订/重生成/撤销授权的准入: 管理员、该场主持人、记录人或建档人、该场名单内 */
function editPermissionOf(detail, actor) {
  if (actor.isAdmin) return { can: true };
  const viewer = actor.viewer;
  if (!viewer) return { can: false, reason: "需要可识别的身份" };
  if (detail.host && detail.host === viewer) return { can: true };
  if (detail.creator && detail.creator === viewer) return { can: true };
  if (detail.recorder && detail.recorder === viewer) return { can: true };
  const names = Array.isArray(detail.attendees) ? detail.attendees.map((a) => a?.name) : [];
  if (names.includes(viewer)) return { can: true };
  return { can: false, reason: "仅管理员、该场主持人或参会成员可修订该纪要" };
}

/**
 * **名单编辑**的准入: 只有超管与该场主持人。与上面的 editPermissionOf 刻意不共用。
 *
 * 为什么必须比"修订正文"更窄: 门单本身就是阅读权的基准集合(gateway 的 minuteVisExpr 认它)。
 * editPermissionOf 还放行 creator / recorder / 名单里任意一个人 —— 让"名单里的人"改名单,
 * 等于让任何一个参会者给别人发正文阅读权、或把同事从名单里剔掉收回其权利。那是提权面,
 * 不是编辑便利。修订稿子可以宽, 定"谁算在场"必须窄。
 *
 * 主持人按**工号优先**比对: editPermissionOf 用的是 `detail.host === viewer` 的纯姓名等值,
 * 改名即失位; 而 #247 那次事故已经证明"姓名"这一列在库里会被写成半截(魏楚洁→魏)。
 * 两侧都有工号才敢按工号比, 任一侧缺席才回落姓名 —— 与 gateway 的 personMatch 同一口径。
 */
function attendeeEditPermissionOf(detail, actor) {
  if (actor.isAdmin) return { can: true };
  const viewer = actor.viewer;
  if (!viewer) return { can: false, reason: "需要可识别的身份" };
  const reason = "仅超管或该场主持人可修改出席名单";
  const emp = String(actor.employeeId ?? "").trim();
  const hostEmp = String(detail?.hostEmployeeId ?? "").trim();
  if (emp && hostEmp) return emp === hostEmp ? { can: true } : { can: false, reason };
  // 任一侧没有工号 -> 回落姓名比对, 与 gateway 的 personMatch 同口径。
  // 这一支不是"退而求其次"的兜底, 而是**生产上的主路径**: employeeId 只在门户验签快照里
  // 才有(见 platformActor), 而从会议室带出来的入会令牌身份不带它。少这一支的表现是
  // "我是主持人、正文也能改, 却看不到改名单的入口", 而且界面不给任何原因。
  if (detail?.host && detail.host === viewer) return { can: true };
  return { can: false, reason };
}

/**
 * 一个人的两种标识都齐了才敢按工号比 —— 与 gateway 的 personMatch 逐字同语义:
 * 两侧都有工号就**只**比工号, 任一侧缺席就**只**比姓名。
 *
 * 为什么不是"任一命中即可": 那是放宽。工号既然存在且不等于我的, 姓名恰好撞上了
 * 也只说明重名, 而这一列判的是"谁能读这篇纪要的正文"。
 */
function samePerson(row, actor) {
  const emp = String(row?.employeeId ?? "").trim();
  const mine = String(actor?.employeeId ?? "").trim();
  if (emp && mine) return emp === mine;
  const name = String(row?.name ?? "").trim();
  return !!name && name === String(actor?.viewer ?? "").trim();
}

/**
 * **直接发放查阅授权**的准入: 超管 ∨ 该场主持人 ∨ 该场**活跃**出席名单内的人。
 *
 * 为什么与名单编辑(attendeeEditPermissionOf)不是一批人: 改名单是在动"谁算在场"这个
 * 事实本身, 只能主持人做; 而发一份查阅授权不改任何归属, 只是把已经参加过的这场的内容
 * 给同事看一眼 —— 产品口径是参会者自己就该有这个便利, 否则每拉一个人看都要去敲主持人。
 * 这一批人与 gateway 的**审批权**(decideAccessRequest 的 Can)同源, 于是不会出现
 * "能批别人申请的却不能直接发"这种解释不通的缝隙。
 *
 * 发出去的级别只有 read / write 两档, 与申请单批下来的一样 —— 不给"主持人能给读写、
 * 参会者只能给只读"这种分级: 参会者能把人加进名单的那场会, 给他只读没有任何保密增量。
 *
 * 真正的闸门在 SQL 里(grantAccessDirect), 这里只为界面算旗子 + 提前给一句人话的 403。
 * 名单已被 gateway 滤掉 Source='excluded', 所以被剔除的人不会从这一支拿到发放权。
 */
function grantPermissionOf(detail, actor) {
  const reason = "仅超管、该场主持人或参会成员可直接发放该纪要的查阅授权";
  if (actor.isAdmin) return { can: true };
  if (!actor.viewer) return { can: false, reason: "需要可识别的身份" };
  if (samePerson({ name: detail?.host, employeeId: detail?.hostEmployeeId }, actor)) return { can: true };
  const list = Array.isArray(detail?.attendees) ? detail.attendees : [];
  if (list.some((a) => samePerson(a, actor))) return { can: true };
  return { can: false, reason };
}

/**
 * vis=full|meta 的列表过滤: 把行拉回来数完再分页(见 /minutes 分支里同样的取舍)。
 * 只扫 PLATFORM_SCAN_MAX_ROWS 行, 超窗时 total 按已扫到的给并在 detail 里标注扫描边界。
 */
async function scanMinutesForVis(actor, sp, over, vis) {
  const per = PLATFORM_SCAN_PAGE_SIZE;
  const first = await gwPlatform(
    `/minutes?${platformQs(actor, sp, { ...over, page: 1, pageSize: per }).toString()}`
  );
  if (!isOk(first.status)) return { total: 0, page: over.page, pageSize: over.pageSize, rows: [], error: first.data?.error };
  let items = Array.isArray(first.data?.items) ? [...first.data.items] : [];
  const total = Number(first.data?.total ?? items.length);
  for (let pg = 2; (pg - 1) * per < Math.min(total, PLATFORM_SCAN_MAX_ROWS); pg++) {
    const r = await gwPlatform(`/minutes?${platformQs(actor, sp, { ...over, page: pg, pageSize: per }).toString()}`);
    if (!isOk(r.status)) break;
    items = items.concat(Array.isArray(r.data?.items) ? r.data.items : []);
  }
  const mineIds = await probeMineIds(actor, sp, items);
  const rows = items
    .filter((x) => (vis === "full" ? x.vis === "full" : x.vis !== "full"))
    .map((x) => shapeMinuteRow(x, actor, mineIds));
  const size = over.pageSize;
  const start = (over.page - 1) * size;
  return { total: rows.length, page: over.page, pageSize: size, rows: rows.slice(start, start + size) };
}

/**
 * /api/platform/qa —— 跨纪要问答。
 * SSE 的输出形态与 /api/qa **逐字节相同**(前端复用同一个 postQaStream 解析, 见
 * core/api/qa.js 的注释): chunk 的 delta.content 是增量, 收尾带 coverage 扩展字段,
 * 流开始后的失败只能发 error 事件就地终止。
 */
async function platformQa(req, res, url, actor, send) {
  const payload = await readPlatformBody(req, send);
  if (!payload) return;
  const question = String(payload.question ?? lastUserMessage(payload.messages) ?? "").trim();
  const speaker = String(payload.speaker ?? "").trim().slice(0, 128);
  const codes = Array.isArray(payload.codes) ? payload.codes : [];
  const stream = payload.stream !== false;
  const model = LLM_MODEL;
  const sendErr = (code, message, type = "invalid_request_error") => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message, type, code } }));
  };
  if (!question) return sendErr(400, "question is required");
  if (!LLM_API_KEY) return sendErr(500, "LLM_API_KEY 未配置（backend/token-service/.env）", "server_error");

  // 审计在取材之前: 提问把整篇/整库内容送出系统边界, 取材失败也要知道是谁在问
  audit(req, {
    action: "platform.qa",
    target: codes.length ? `codes=${codes.slice(0, 6).join(",")}` : "全库检索",
    detail: `问题: ${question.slice(0, 300)}｜身份来源 ${actor.source || "匿名"}`,
    actor: actor.viewer,
    actorKnown: Boolean(actor.viewer),
  });

  let material;
  try {
    material = await gatherQaMaterial(actor, url.searchParams, { question, codes, speaker });
  } catch (e) {
    return sendErr(e.status ?? 502, e.message, "upstream_error");
  }
  const budget = Math.max(6000, LLM_MAX_INPUT_CHARS - question.length - 2000);
  const fitted = fitQaBlocks(material.blocks, budget);
  const coverage = {
    minutes: fitted.blocks.length,
    codes: fitted.blocks.map((b) => b.code),
    locked: material.locked,
    truncated: fitted.truncated,
    speaker: speaker || null,
    // 问答材料全来自**已生成正文/已按人过滤的原文**, 没有逐段覆盖概念;
    // 这两个字段留空是为了让复用同一解析的前端不至于拿到 undefined 之外的形态
    totalSegs: 0,
    coveredSegs: 0,
  };
  if (!fitted.blocks.length) {
    const text = material.locked.length
      ? "召回的纪要正文当前都对你上锁，无法作为回答依据。请先在详情页提交查阅申请。"
      : "没有检索到与这个问题相关的纪要（可能问题用词与纪要里的说法不同，换个提法试试）。";
    if (!stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(completionObject({ id: "chatcmpl-fallback", created: Math.floor(Date.now() / 1000), model, text, coverage })));
      return;
    }
    const sse = qaSse(res, model);
    sse.chunk({ role: "assistant", content: "" });
    sse.chunk({ content: text });
    sse.finish(coverage);
    res.end();
    return;
  }

  const user = buildPlatformQaPrompt({ question, speaker, ...fitted, locked: material.locked });
  const sse = qaSse(res, model);
  if (stream) {
    sse.open();
    sse.chunk({ role: "assistant", content: "" });
  }
  let answer = "";
  try {
    answer = await callLlmRawStream({
      system: PLATFORM_QA_SYSTEM_PROMPT + glossarySection(),
      user,
      task: "qa",
      onDelta: stream ? (t) => sse.chunk({ content: t }) : () => {},
    });
    if (!stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(completionObject({ id: sse.id, created: sse.created, model, text: answer, coverage })));
    } else {
      sse.finish(coverage);
    }
    // 留档在答案生成之后(与 saveQa 同一条理由: 存档失败不该让已到手的回答回不去)
    gwPlatform("/minute-qa", {
      method: "POST",
      body: {
        actor: actor.viewer,
        actorKnown: Boolean(actor.viewer),
        question,
        answer,
        hitCodes: coverage.codes,
      },
    }).then((r) => {
      if (!isOk(r.status)) console.error(`[platform-qa] 留档失败 HTTP ${r.status}: ${r.data?.error ?? ""}`);
    });
  } catch (e) {
    console.error(`[platform-qa] LLM 调用失败: ${e.message}`);
    if (stream) sse.abort(e.message);
    else sendErr(500, e.message, "server_error");
  } finally {
    if (stream) res.end();
  }
  return;
}

/**
 * 一套 OpenAI 风格的 SSE 写手。抽成函数是因为 /api/qa 与 /api/platform/qa 必须
 * 逐字节一致 —— 两处各写一份就是"改一处忘改另一处"的那次返工(见 core/api/qa.js 头)。
 */
function qaSse(res, model) {
  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const open = () => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
  };
  const chunk = (delta, extra = {}) =>
    res.write(`data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: null }],
      ...extra,
    })}\n\n`);
  const finish = (coverage) => {
    chunk({}, {
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(coverage ? { coverage } : {}),
    });
    res.write("data: [DONE]\n\n");
  };
  const abort = (message) => {
    res.write(`data: ${JSON.stringify({
      error: { message, type: "llm_stream_error", code: "llm_failed" },
    })}\n\n`);
    res.write("data: [DONE]\n\n");
  };
  return { id, created, open, chunk, finish, abort };
}

server.listen(PORT, () => {
  console.log(`[token-service] listening on http://localhost:${PORT} (livekit: ${LIVEKIT_URL})`);
});

// 优雅关闭: 停止接收新连接, 并断开空闲的 keep-alive 长连接。
// 必须显式 closeIdleConnections(): 浏览器/上游的 fetch 都复用长连接, 只 close()
// 的话回调要等这些空闲连接自己超时才触发, 会白等 5s 才被总超时兜底强杀。
// 本服务无长连接、无连接池, 请求都是短平快的转发, 在途请求会自然跑完。
installShutdown("token-service", async () => {
  await runSteps([
    [
      "http server",
      () => {
        server.closeIdleConnections?.();
        return new Promise((r) => server.close(r));
      },
    ],
  ]);
});

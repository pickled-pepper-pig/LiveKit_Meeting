// livekit_meeting Phase 0 - Audio Gateway 主入口
// 职责：
//   1) 订阅两条 per-track PCM 链路：
//       链路A: 浏览器 AudioWorklet 直接经 WebSocket 推 pcm_s16le
//       链路B: LiveKit Track Egress 输出的 PCM (同样走本网关)
//   2) 统一重采样/能量检测(模拟 VAD) + Fake ASR
//   3) 输出 "Speaker Transcript" 事件
//
// 帧协议（二进制消息）：
//   固定 256 字节(JSON header) + PCM payload
//   header: { link: "A"|"B", room, participant, track,
//             sampleRate, channels, bytesPerSample, seq }
//
// Phase 0 关键验收：确认两条链路都能稳定把
//   participant -> track -> PCM -> 可正确归属的 transcript 跑通。

import { WebSocketServer } from "ws";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeASR } from "./fake_asr.js";
import { EnergyVAD } from "./vad.js";
import { attachEgressSink } from "./egressSink.js";
import { AudioNormalizer } from "./normalizer.js";
import { AsrSessionManager } from "./asr/asrSessionManager.js";
import { GateObserver } from "./gateObserver.js";
import { MemoryTranscriptStore } from "./persistence/transcriptStore.js";
import { SqlServerTranscriptStore } from "./persistence/sqlServerStore.js";
import { createRollingSummary } from "./rollingSummary.js";
import { createMinuteGenerate } from "./minuteGenerate.js";
import { createRecordingFinalizer } from "./recordingFinalize.js";
import { installShutdown, runSteps } from "../../../shared/shutdown.mjs";

// 加载 .env(DB_* 等配置; 与 token-service 一致)
// 先读本服务目录, 再读仓库根: 根 .env 放跨服务共享配置(INTERNAL_TOKEN)。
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

const PORT = Number(process.env.AUDIO_GATEWAY_PORT ?? 18882);

// ---- Phase 5-A: 内部共享密钥鉴权 ----
// 本服务(:18882)与 egress-ctl(:18889) 一样属于内部服务, 只应由 token-service(代理+权限层)、
// plain-frontend / vite 反代与 egress-ctl 访问。历史上它零鉴权 + 全量开放,
// 任何能摸到该端口的人都能拉走任意会议全文转写(/transcript)。
// INTERNAL_TOKEN 未设置 => 退回全开放(仅本机开发可用), 启动时高亮告警。
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN ?? "").trim();
const AUTH_ENABLED = INTERNAL_TOKEN.length > 0;
const AUTH_HEADER = "x-internal-token";
// WS 握手只能带 query(egress 容器直连时无法自定义 header), 故 WS 两个路径都收 query token
const AUTH_QUERY = "internal_token";

/** 常数时间比较, 避免通过响应时延侧信道猜 token */
function safeEq(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** 从请求头(优先)或 query 中取内部 token */
function presentedToken(req, url) {
  const h = req.headers[AUTH_HEADER];
  if (typeof h === "string" && h) return h;
  const arr = Array.isArray(h) ? h : null;
  if (arr?.[0]) return arr[0];
  return url.searchParams?.get(AUTH_QUERY) ?? "";
}

/** 内部鉴权: 通过返回 true; 未通过时返回 false 并由调用方回 401/403 */
function internalOk(req, url) {
  if (!AUTH_ENABLED) return true;
  const got = presentedToken(req, url);
  return !!got && safeEq(got, INTERNAL_TOKEN);
}

// ---- Phase 5: 审计日志保留策略 ----
// 审计表只写不删会变成库里最大的表, 且其中含操作者身份与 IP —— 没有保留期限本身就是
// 一项合规问题。默认 365 天; AUDIT_RETENTION_DAYS=0 表示永久保留(须由部署方显式声明,
// 因为"永久"在多数合规框架里意味着更重的删除义务, 不该是随手配出来的默认)。
const AUDIT_RETENTION_DAYS = Number(process.env.AUDIT_RETENTION_DAYS ?? 365);
const AUDIT_PURGE_INTERVAL_MS = Number(process.env.AUDIT_PURGE_INTERVAL_MS ?? 6 * 3600_000);
// lastDeleted = 上一轮删除数, totalDeleted = 自启动累计。两个都要:
// 指标 livekit_audit_purge_deleted_total 是 counter(单调累计), 若拿 lastDeleted 去填,
// 第二轮删得比第一轮少就会**倒退**, 而 Prometheus 遇到 counter 回退会判定目标重启过、
// 直接丢弃该点并打出 counter-reset 告警 —— 一个假的重启信号。
const auditPurge = { lastAt: 0, lastDeleted: 0, totalDeleted: 0, failed: 0, lastError: "", runs: 0 };

async function purgeAuditNow(trigger = "timer") {
  if (!(AUDIT_RETENTION_DAYS > 0)) return;
  const r = await transcriptStore.purgeAuditOlderThan(AUDIT_RETENTION_DAYS);
  auditPurge.runs += 1;
  auditPurge.lastAt = Date.now();
  if (!r) {
    auditPurge.failed += 1;
    auditPurge.lastError = "清理失败(库不可用)";
    console.error(`[audit-purge] ${trigger} 清理失败: 数据库不可用, 下轮重试`);
    return;
  }
  auditPurge.lastError = "";
  auditPurge.lastDeleted = r.deleted;
  auditPurge.totalDeleted += r.deleted;
  if (r.deleted > 0) {
    console.log(`[audit-purge] ${trigger}: 删除 ${AUDIT_RETENTION_DAYS} 天前的审计 ${r.deleted} 条(表内余 ${r.remaining})`);
  }
}

// ASR 目标采样率: 无论上游(链路A/Egress)是多少, 统一归一到此值 (文档 §7)
const ASR_SAMPLE_RATE = Number(process.env.ASR_TARGET_SAMPLE_RATE ?? 16000);
const normalizer = new AudioNormalizer({ targetSampleRate: ASR_SAMPLE_RATE, channels: 1 });

// ---- Phase 1-A: 真实 ASR(backend/asr-service, 从 jitsi/silan-asr-service 迁移) 配置 ----
// 链路A 的 PCM 归一化后送 asr-service; 链路B 仍走 Fake(供 A/B 对照)。
// ASR_ENABLED=false 时完全回退到 Phase 0 的 Fake ASR 行为。
const ASR_ENABLED = (process.env.ASR_ENABLED ?? "true") !== "false";
// asr-service 原生 WebSocket 地址(双模型: paraformer-zh-streaming / SenseVoiceSmall)
const ASR_URL = process.env.ASR_URL ?? "ws://localhost:18891";
const ASR_CHUNK_SAMPLES = Number(process.env.ASR_CHUNK_SAMPLES ?? 9600);
const ASR_MAX_SESSIONS = Number(process.env.ASR_MAX_SESSIONS ?? 4);

// ---------- 每 participant 的状态 ----------
// key: `${link}:${room}:${participant}`
const participants = new Map();

// Track 1: 房间链路A 活跃连接计数(用于"最后一人离开 -> 会议结束"判定)
const roomALinks = new Map();
// room -> 该房间链路A 连接最近一次**归零**的时刻(ms)。宽限期判定的本意是给"断开重连/
// 刷新页面"这类短暂断开留的, 但 store 只能拿"最后一条转写落库时间"去估 —— 会议安静超
// 宽限后刷新就会被误开新场次、把一场会拦腰截断。故 REGISTER 时把"距离散不久"作为
// "会议正在进行中"的直接证据传给 store(见 _meetingForJoin 的 lastEmptyAt)。
// 只在归零时打点, 不做清理: 条目仅 room 数量级, 重启即清空。
const roomLastEmptyAt = new Map();

// 方案一空壳防护: room -> 链路A REGISTER "无活动证据"未建场(或结果尚未返回)的标记。
// 置位后首条真实音频(appendSegment)传 forceNew 兜底建场 —— 否则 REGISTER 不建场、
// 首条音频又会按"最近一场"挂到已结束的旧会上。任何路径证明场次存在(REGISTER 建场/
// 聊天/开轮/音频落库)即清除, 避免"场次其实已存在、只是静默超宽限"时首条音频仍
// forceNew 把一场会劈成两行。与 roomALinks/roomLastEmptyAt 同属进程内存, 重启即清。
const roomMeetingAbsent = new Map();

const fakeASR = createFakeASR(ASR_SAMPLE_RATE);
const vad = new EnergyVAD({ sampleRate: ASR_SAMPLE_RATE });

// ---- Phase 1-B: AEC 收敛窗口 + 远端回声风险门控(已启用, 非观察模式) ----
// 收敛窗口内且"远端最近说过话"时, 本帧以静音喂给 ASR(见 feedParticipant),
// 防止外放回声被识别成本端发言。已知局限: 远端信号来自其链路A 上行,
// 若远端关闭 AI 转写(无链路A), 其说话对本端不可见, 门控在该场景不生效。
const gateObserver = new GateObserver({ log: console.log });

// ---- Track 1: 转写持久化 ----
// DB_ENABLED=true 时落 SQL Server / Azure SQL Edge(连接参数见 .env 的 DB_*);
// 未配置时回退到内存实现(不持久化, 用于无 DB 的演示环境)。
const DB_ENABLED = (process.env.DB_ENABLED ?? "false") === "true";
// ---- 部署标识(可选) ----
// 多部署共用同一个库时用于纪要正文生成的归属判定: 本部署建场/收到链路A注册的场盖上它,
// 触发与兜底扫描只认"无主或归属本部署"的场, 避免异部署抢跑白烧 GenAttempts。
// 共库的每个部署必须配一个稳定且互不相同的值(如 local-docker / portal);
// 留空 = 不盖戳也不过滤(单部署原行为)。人工「重新生成」不受归属判定影响。
const GATEWAY_ID = (process.env.GATEWAY_ID ?? "").trim().slice(0, 64);
const transcriptStore = DB_ENABLED
  ? new SqlServerTranscriptStore({
      host: process.env.DB_HOST ?? "localhost",
      port: Number(process.env.DB_PORT ?? 18433),
      user: process.env.DB_USER ?? "sa",
      password: process.env.DB_PASSWORD ?? "",
      database: process.env.DB_NAME ?? "Framework_Silan",
      // 表名前缀: 服务器 "Meet_" (表名 dbo.Meet_X), 本地空 (表名 dbo.X)。
      // 本地与服务器共用同一套代码, 靠 DB_TABLE_PREFIX 区分表名, 增删改查自动适配。
      tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
      encrypt: (process.env.DB_ENCRYPT ?? "false") === "true",
      trustServerCertificate: (process.env.DB_TRUST_SERVER_CERTIFICATE ?? "true") === "true",
      servedBy: GATEWAY_ID,
    })
  : new MemoryTranscriptStore();

// ---- 环境变量取整的小工具(下面两组触发器的参数都过它) ----
// 直接 Number(process.env.X) 遇到写错的值会得到 NaN 并一路传下去: setInterval(NaN) 在
// Node 里被夹成 1ms(兜底扫描变成打满 CPU 与数据库的死循环), concurrency 的 NaN 则让并发
// 护栏直接失效(一轮打空所有待生成篇目, 顺带拖死会中问答)。两者都不报错, 只会表现为
// "网关突然很忙" —— 是最难从日志倒推回去的那类故障。
const envNum = (v, dflt, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  // 空串先当"没配": Number("") === 0 是有限数, 会被夹到 min 而不是退回默认值 —— 于是
  // "MINUTE_GEN_TIMEOUT_MS="(留了个空值)会变成"每次投递 1 秒超时", 全线静默失败。
  if (v === undefined || String(v).trim() === "") return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
};

// ---- 会中滚动摘要的触发器(见 rollingSummary.js) ----
// 触发在这里、抽取在 token-service: 本服务知道"哪场会议正在本机进行", 那边才持有 LLM。
// TOKEN_SERVICE_HTTP 留空即整体关闭(单机开发/未部署 token-service 时不必改代码)。
const TOKEN_SERVICE_HTTP = (process.env.TOKEN_SERVICE_HTTP ?? "").trim().replace(/\/$/, "");
// 摘要节奏按**时长**: 游标之后那批未覆盖转写, 从第一条到最后一条的时间跨度满了这么多分钟
// 就摘一轮。为什么不再是"每 150 条" —— 一段转写有多长由 ASR 的攒段策略决定, 不是会议的性质
// 决定的: 攒段从 15s 硬切改成按句间静音落刀之后, 同一场会的段数会翻倍以上, 于是"每 150 条"
// 会**悄悄**变成"每 12 分钟一轮", 摘要频率被一个毫不相关的改动改掉, 而且不报任何错。
const ROLLING_SUMMARY_EVERY_SEC = envNum(process.env.ROLLING_SUMMARY_EVERY_MIN, 20, { min: 0, max: 720 }) * 60;
// 条数退为**成本硬兜底**: 单位时间段数异常高(满屏"嗯""对")时它也拦一道, 不是主口径。
// 给到 600 是因为上面那段话 —— 段变短后按条数封顶等于变相缩短摘要窗口。
const ROLLING_SUMMARY_MAX_SEGS = envNum(process.env.ROLLING_SUMMARY_MAX_SEGS, 600, { min: 0, max: 5000 });
// ---- 摘要补偿扫描(见 rollingSummary.scanOnce: 散会后把摘失败的那几轮捞回来) ----
// 调度周期跟着下面正文兜底扫描那个 tick 走(理由见 listen 里的 scanBoth), 这里只配额度。
// 摘要一轮要跑几十秒且很重, 并发默认 1(串行)。
const SUMMARY_SCAN_LIMIT = envNum(process.env.ROLLING_SUMMARY_SCAN_LIMIT, 10, { min: 1, max: 100 });
const SUMMARY_SCAN_CONCURRENCY = envNum(process.env.ROLLING_SUMMARY_SCAN_CONCURRENCY, 1, { min: 1, max: 4 });
// 散会 5min 以内的交给 flushMeeting 那一次尽力(它就在归零回调里), 补偿不与之抢同一场
const SUMMARY_SCAN_OLDER_THAN_SEC = envNum(process.env.ROLLING_SUMMARY_SCAN_OLDER_THAN_SEC, 300, { min: 0 });
// 欠 50 条以内不补: 一次摘要调用要占住 LLM 通道几十秒, 而几十条原文问答本来就直接读得下,
// 补它省下的那点覆盖远不值这次调用的代价。
const SUMMARY_SCAN_MIN_LAG_SEGS = envNum(process.env.ROLLING_SUMMARY_SCAN_MIN_LAG_SEGS, 50, { min: 1 });
// 只碰最近 7 天的会。**这一条是钱**: 没有它, 进程每次重启都会为库里几百场陈年会议挨个
// 打一轮 LLM(与启动对账刻意不触发摘要是同一个立场)。
const SUMMARY_SCAN_WITHIN_DAYS = envNum(process.env.ROLLING_SUMMARY_SCAN_WITHIN_DAYS, 7, { min: 1, max: 90 });
const SUMMARY_MAX_ATTEMPTS = envNum(process.env.ROLLING_SUMMARY_MAX_ATTEMPTS, 3, { min: 1 });
const rollingSummary = createRollingSummary({
  store: transcriptStore,
  tokenServiceHttp: TOKEN_SERVICE_HTTP,
  internalToken: INTERNAL_TOKEN,
  everySec: ROLLING_SUMMARY_EVERY_SEC,
  everySegs: ROLLING_SUMMARY_MAX_SEGS,
  // 粗筛步长现在**只决定"每多少条问一次库"**, 不再决定触发点(触发点交给 everySec)。
  // 取 30 而不是继续按阈值的 1/3 推: 静默会上 20 分钟可能只出几十条转写, 步长太大就会
  // 出现"时间早到了、但还没攒够问库的条数" —— 摘要无声地落后于字幕。
  checkStride: 30,
  scanLimit: SUMMARY_SCAN_LIMIT,
  scanConcurrency: SUMMARY_SCAN_CONCURRENCY,
  scanOlderThanSec: SUMMARY_SCAN_OLDER_THAN_SEC,
  minLagSegs: SUMMARY_SCAN_MIN_LAG_SEGS,
  withinDays: SUMMARY_SCAN_WITHIN_DAYS,
  maxAttempts: SUMMARY_MAX_ATTEMPTS,
  // 本进程正在开这个房间 → 游标由实时路径盯着, 补偿扫描不许插进去摘同一区间
  isRoomActive: (room) => roomALinks.has(room),
});

// ---- 散会后「纪要正文」生成的触发器(见 minuteGenerate.js) ----
// 与滚动摘要同一套取舍: 触发在这里(它知道哪场会刚在本进程结束), 生成在 token-service。
// TOKEN_SERVICE_HTTP 留空即整体关闭; DB_ENABLED=false 时 store 没有 Minute 那套方法, 同样关闭。
// 超时给到 600s: 下游是"抢完就真跑一轮 LLM"的长调用, 掐太短会让它一边生成一边被我们判失败。
// 六个参数都过 envNum()(它定义在上面滚动摘要一节之前, 两组的入参都靠它挡 NaN)。
// ⚠ MINUTE_GEN_TIMEOUT_MS 必须 > token-service 的 MINUTE_GEN_DEADLINE_MS(默认 540s):
// 那侧超长转写要串行跑二十几次 map 调用, 这边提前 abort 只会让日志把"正在跑"记成"投递失败"。
const MINUTE_GEN_TIMEOUT_MS = envNum(process.env.MINUTE_GEN_TIMEOUT_MS, 600_000, { min: 1_000 });
// 5min 一轮: 再快对"事后补一篇正文"没有意义(用户不会守着), 再慢就是"散会半小时正文还空着"。
// 下限给到 30s, 是"想调快调试"与"手滑写成 5"之间不至于打爆数据库的距离。
const MINUTE_GEN_SCAN_INTERVAL_MS = envNum(process.env.MINUTE_GEN_SCAN_INTERVAL_MS, 300_000, { min: 30_000 });
const MINUTE_GEN_SCAN_LIMIT = envNum(process.env.MINUTE_GEN_SCAN_LIMIT, 20, { min: 1, max: 200 });
// 60s 以内的交给散会即时触发, 兜底不去抢(同 /minutes/pending-gen 的默认口径)
const MINUTE_GEN_SCAN_OLDER_THAN_SEC = envNum(process.env.MINUTE_GEN_SCAN_OLDER_THAN_SEC, 60, { min: 0 });
// 3 次是"网络/重启类偶发失败够自愈一次, 而内容本身有问题的那种不会再烧第 4 轮 LLM"的折中。
// 下限 1: 设成 0 等于"一篇都不许自动试", 那不是收紧重试, 那是关掉功能却没有任何提示。
const MINUTE_GEN_MAX_ATTEMPTS = envNum(process.env.MINUTE_GEN_MAX_ATTEMPTS, 3, { min: 1 });
// 并发 2: 生成正文是本服务里最重的出站调用, 而 llm-proxy 单点在宿主机 —— 一次打十几个
// 并发长请求会把同一条链路上的会中问答一起拖死。
const MINUTE_GEN_CONCURRENCY = envNum(process.env.MINUTE_GEN_CONCURRENCY, 2, { min: 1 });
// 「链路A 归零」后等多久才允许定稿。归零**不等于**散会: 刷新、网络抖动、以及历史上最要命的
// 一种 —— 房间里最后一个开转写的人按了静音(旧客户端静音真关 /ws/audio; 新前端已改为保连
// 不送帧)。在那一刻定稿, 症状就是
// "正文拿会前寒暄出稿、会开到一半就 ready、后面整半场讨论再也进不去"(实例 SL-20261113-1f083a24:
// 定稿后还落了 276/283 段)。比 recordingFinalize 的 12s 宽限更长, 是因为代价不对称:
// 录音切成两段用户能接受, 正文错着用户看不出来。0 = 关掉宽限期(回到归零即定稿)。
const MINUTE_GEN_GRACE_MS = envNum(process.env.MINUTE_GEN_GRACE_MS, 60_000, { min: 0, max: 600_000 });
// 正文定稿后又新增多少条链路A 转写才自动重生成。这是宽限期挡不住的那一类(静音九分钟才回来)
// 的唯一兜底, 也是"进程重启/别处收尾动作把会判早了"的统一补救。阈值取 20 段: 按句间静音落刀
// 后一段约 10~20s, 20 段 ≈ 三五分钟的真实发言 —— 会后寒暄几句不该重烧一轮 LLM, 半场真讨论
// 绝不能不进正文。0 = 关掉自动重生成(只剩纪要详情页的人工「重新生成」)。
const MINUTE_GEN_REGEN_MIN_SEGS = envNum(process.env.MINUTE_GEN_REGEN_MIN_SEGS, 20, { min: 0, max: 2000 });
const minuteGenerate = createMinuteGenerate({
  store: transcriptStore,
  tokenServiceHttp: TOKEN_SERVICE_HTTP,
  internalToken: INTERNAL_TOKEN,
  ownerId: GATEWAY_ID,
  timeoutMs: MINUTE_GEN_TIMEOUT_MS,
  scanLimit: MINUTE_GEN_SCAN_LIMIT,
  scanOlderThanSec: MINUTE_GEN_SCAN_OLDER_THAN_SEC,
  maxAttempts: MINUTE_GEN_MAX_ATTEMPTS,
  concurrency: MINUTE_GEN_CONCURRENCY,
  // 归零后宽限期结束时复核"会是不是真散了": 本进程又有该房间的链路A 就让路(与
  // recordingFinalize 同一个判据)。
  isRoomActive: (room) => roomALinks.has(room),
  graceMs: MINUTE_GEN_GRACE_MS,
  regenMinSegs: MINUTE_GEN_REGEN_MIN_SEGS,
});

// ---- 散会收尾音频资产(见 recordingFinalize.js) ----
// 与滚动摘要/正文生成同一个触发点(链路A 归零), 但出站对象是 egress-ctl 而非 token-service:
// 要停的录制本就由 egress-ctl 维护。默认值与 token-service 的 EGRESS_CTL_HTTP 同口径,
// 容器里由 compose 覆盖成 http://egress-ctl:18889。
const EGRESS_CTL_HTTP = (process.env.EGRESS_CTL_HTTP ?? "http://localhost:18889").trim().replace(/\/$/, "");
const recordingFinalize = createRecordingFinalizer({
  egressCtlHttp: EGRESS_CTL_HTTP,
  internalToken: INTERNAL_TOKEN,
  // 宽限期结束时若链路A 又有连接了(刷新/重连), 这场会还在进行, 不能停录制
  stillActive: (room) => roomALinks.has(room),
});

// ---- Phase 1-A: ASR Session Manager (链路A -> backend/asr-service) ----
const asrManager = ASR_ENABLED
  ? new AsrSessionManager({
      url: ASR_URL,
      chunkSamples: ASR_CHUNK_SAMPLES,
      maxSessions: ASR_MAX_SESSIONS,
      onTranscript: (seg) => broadcastTranscript(seg),
      onStatus: (evt) => broadcastStatus(evt),
      log: console.log,
    })
  : null;

// 链路统计（AEC 对照用）
const linkStats = {
  A: { bytes: 0, packets: 0, active: 0 },
  B: { bytes: 0, packets: 0, active: 0 },
};
// active 改为基于真实在连接集合统计, 避免多次重连/静音切换导致计数漂移
const activeLinks = { A: new Set(), B: new Set() };

function participantKey(link, room, participant) {
  return `${link}:${room}:${participant}`;
}

function feedParticipant(header, pcmBuffer) {
  // link 只认 A/B。注册帧已把它归一成 A|B, 但链路B 的 egressSink 与任何直连
  // /ws/audio 的客户端都能改写每帧 header —— 而 link 是 linkStats 的索引,
  // 一个 {"link":"C"} 会让 linkStats["C"] 取到 undefined, 下一行 += 直接抛
  // TypeError。此处收口而不是各调用点各自校验: 脏 link 按 A 处理并留一条告警。
  if (header.link !== "A" && header.link !== "B") {
    if (linkStats[header.link] === undefined) {
      console.warn(`[gateway] 忽略非法 link=${JSON.stringify(String(header.link).slice(0, 32))}, 按链路A 处理`);
    }
    header = { ...header, link: "A" };
  }
  const key = participantKey(header.link, header.room, header.participant);
  let p = participants.get(key);
  if (!p) {
    p = {
      key,
      link: header.link,
      room: header.room,
      participant: header.participant,
      track: header.track,
      sampleRate: header.sampleRate || ASR_SAMPLE_RATE,
      channels: header.channels || 1,
      bytesPerSample: header.bytesPerSample || 2,
      // Fake ASR 分段缓冲
      speechBuf: Buffer.alloc(0),
      speaking: false,
      segments: [],
      // 最近一次收到该参与者音频帧的时刻: 空闲回收判据(见 sweepIdleParticipants)。
      // 活跃链路约每 320ms 一帧, 与回收阈值(5min)相差三个数量级, 不会误杀。
      lastSeenAt: Date.now(),
    };
    participants.set(key, p);
  }
  p.lastSeenAt = Date.now();
  p.track = header.track;
  // 记录上游采样率(仅用于 stats/对照), 但 ASR 统一用归一化后的 16k mono
  p.inputSampleRate = header.sampleRate || p.inputSampleRate;
  linkStats[header.link].bytes += pcmBuffer.length;
  linkStats[header.link].packets += 1;

  // ---- Audio Normalizer: 任意上游采样率/声道 -> 16k mono PCM s16le ----
  const normalized = normalizer.process(
    pcmBuffer,
    header.sampleRate || 48000,
    header.channels || 1
  );
  p.normalizedSampleRate = ASR_SAMPLE_RATE;
  p.channels = 1;

  // ---- Phase 1-B: 链路A 门控判定(AEC 收敛窗口 + 远端 holdover) ----
  let gate = { gated: false };
  if (header.link === "A") {
    gate = gateObserver.update({ room: header.room, participant: header.participant, pcm16kS16le: normalized });
    // 门控开始/结束(收敛窗口边沿)广播给订阅者: 前端据此提示"你的语音暂时被回声防护拦下"。
    // 只在边沿发而不是每帧发 —— 这条链路约每 600ms 一帧, 逐帧广播会把订阅 WS 灌满噪音事件。
    if (gate.transition) {
      broadcastStatus({
        type: "asr_status",
        status: "aec_gating",
        phase: gate.transition,
        // 倒计时按"剩余时长"而非固定窗口: 断流重开会重置收敛起点, 固定值会少倒数
        convMs: gate.remainMs,
        room: header.room,
        participant: header.participant,
      });
    }
  }

  // ---- Phase 1-A: 链路A + 真实ASR -> 直接喂 funasr(服务端自带 VAD/分段), 不再走 Fake 2s 缓冲 ----
  if (asrManager && header.link === "A") {
    if (gate.gated) {
      // P1-B: 门控期喂静音(全0)给 funasr, 防止"Far 外放回声"被识别成 Alice 的话;
      //       不丢弃而是喂 0, 保持 session 连续性(VAD 不触发, 不会产生假字幕)
      asrManager.feed(header.room, header.participant, Buffer.alloc(normalized.length));
    } else {
      asrManager.feed(header.room, header.participant, normalized);
    }
    return { isSpeech: false };
  }

  // ---- 链路B(及 ASR 关闭时的链路A): 原有 能量VAD + Fake ASR ----
  // 模拟 VAD：在归一化后的 16k mono 上求能量
  const float = pcmToFloat(normalized);
  const isSpeech = vad.isSpeech(float);

  if (isSpeech) {
    p.speechBuf = Buffer.concat([p.speechBuf, normalized]);
    p.speaking = true;
    // 达到一定时长就把这一段交给 Fake ASR 出结果 (按归一化采样率计算)
    if (p.speechBuf.length >= ASR_SAMPLE_RATE * 2 * 1 * 2.0) {
      emitSegment(p);
    }
  } else if (p.speaking) {
    // 语音结束：把缓冲收尾出段
    emitSegment(p);
    p.speaking = false;
  }

  return { isSpeech };
}

function pcmToFloat(buf) {
  const n = Math.floor(buf.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = buf.readInt16LE(i * 2) / 32768;
  }
  return out;
}

/**
 * 回收"离场参与者"留下的进程内状态。
 *
 * participants 原先只增不删(全文没有任何 delete): 每个 key 一条记录、各自还挂着一个
 * 封顶 500 条的 segments 数组。房间名是复用的、参会名单在变, 于是长跑的网关按
 * "历史 (link, room, participant) 组合数"无界增长 —— 这是确定的内存泄漏, 且 /stats
 * 的响应体会跟着一起无界膨胀。同理 roomLastEmptyAt 也只在归零时打点、从不清理。
 *
 * 为什么不挂在 ws close 上删: close 钩子里的 participant 取自**注册帧**, 而每帧 header
 * 可以覆盖 participant(index.js 里 header.participant || identity.participant) —— 按
 * close 删会漏掉后者产生的条目; 链路B 的 egressSink 也不走同一个 close 路径。故统一
 * 用"多久没有新帧"判定, 与 gateObserver/sessionManager 的回收同一套判据。
 *
 * 阈值远大于任何合理的静音时长(活跃链路 ~320ms 一帧), 且被误清的后果只是"该参与者
 * 的 stats/对照数据丢失", 不影响后续音频与字幕(下一帧即重建条目)。
 *
 * 刻意不删 roomLastEmptyAt 里"最近 1 小时内"归零的房间: 它是"刚散会又重开算同一场"
 * 的直接证据(见其定义), 清得太急会把刷新页面误判成新会议。
 */
const PARTICIPANT_IDLE_MS = 5 * 60_000;
const ROOM_EMPTY_TTL_MS = 60 * 60_000;
function sweepIdleState() {
  const now = Date.now();
  let dropped = 0;
  for (const [key, p] of participants) {
    if (now - (p.lastSeenAt ?? 0) > PARTICIPANT_IDLE_MS) {
      participants.delete(key);
      dropped += 1;
    }
  }
  let roomsDropped = 0;
  for (const [room, at] of roomLastEmptyAt) {
    if (roomALinks.has(room)) {
      // 房间又有活跃链路了, 这条"归零时刻"已经作废
      roomLastEmptyAt.delete(room);
      roomsDropped += 1;
    } else if (now - at > ROOM_EMPTY_TTL_MS) {
      roomLastEmptyAt.delete(room);
      roomsDropped += 1;
    }
  }
  // roomMeetingAbsent 与 roomLastEmptyAt 同生命周期: 只在"房内还有活链路"(可能被在途
  // 首条音频消费)或"刚散不久"(短时间重连会重判, 见 REGISTER)时保留, 否则清掉。
  // 留过头无正确性影响 —— 下一次 REGISTER 会按最新证据重判重设; 这里只是防止
  // "曾经无证据注册过"的房间名在长跑网关里无限堆积。
  let absentDropped = 0;
  for (const room of roomMeetingAbsent.keys()) {
    if (roomALinks.has(room)) continue;
    const emptyAt = roomLastEmptyAt.get(room);
    if (emptyAt == null || now - emptyAt > ROOM_EMPTY_TTL_MS) {
      roomMeetingAbsent.delete(room);
      absentDropped += 1;
    }
  }
  const gate = gateObserver.sweep(PARTICIPANT_IDLE_MS);
  const asr = asrManager?.sweep() ?? 0;
  if (dropped || roomsDropped || gate || asr || absentDropped) {
    console.log(
      `[sweep] participants -${dropped} (rest=${participants.size})` +
      ` roomEmptyMarks -${roomsDropped} absentMarks -${absentDropped} gateStates -${gate} asrKeys -${asr}`
    );
  }
}

function emitSegment(p) {
  if (p.speechBuf.length < 1600) return; // 过短丢弃
  const seg = fakeASR.recognize(p.speechBuf, p);
  p.speechBuf = Buffer.alloc(0);
  if (seg && seg.text) {
    seg.link = p.link;
    seg.kind = "final"; // 与 ASR 的 partial/final 统一字段
    // Fake ASR 输出只有旧的 meetingId/participantId 字段, 不带 room/participant ——
    // 必须补齐, 否则 broadcastTranscript 的 seg.room 为 undefined, 首条音频会落进一个
    // 房间名为 "undefined" 的场次(空壳), 订阅广播/持久化全串不对房间。
    seg.room = p.room;
    seg.participant = p.participant;
    seg.inputSampleRate = p.inputSampleRate;
    p.segments.push(seg);
    if (p.segments.length > 500) p.segments.shift();
    // P1-A: 字幕只走链路A(真实ASR)。链路B 保留 P0 采集能力, 但不广播 Fake ASR 字幕,
    //       避免前端混入 B 的假字幕干扰实机验收。
    if (seg.link === "A") broadcastTranscript(seg);
  }
}

/**
 * 运行期对账的"房内有人"证据: 问 token-service 的 /api/internal/room-presence
 * (它持有 LiveKit listParticipants, 本服务没有 SDK 也不为对账新增一个)。
 * 返回 true = 本次跳过结场。三种情形都跳:
 *   - humans > 0            房内确有真人(静音的在线会, 正是本判据要救的对象);
 *   - 查询失败/超时/非200    "人场未知"—— 判据不可用时宁可让这一场多挂一轮(下一轮 5min
 *                            后再问, 真有主的会由 linkA-empty/new-round 正常收尾),
 *                            也不能把进行中的会结掉还顺手投出一份缺了后半程的纪要;
 *   - TOKEN_SERVICE_HTTP 未配 同上, 且留空本就等于对账增强关闭(单机开发语义不变)。
 * humans === 0(确定的空房)才放行结场。
 */
async function presenceRoomHasHumans(room) {
  if (!TOKEN_SERVICE_HTTP || !room) return !TOKEN_SERVICE_HTTP;
  try {
    const r = await fetch(`${TOKEN_SERVICE_HTTP}/api/internal/room-presence?room=${encodeURIComponent(room)}`, {
      headers: INTERNAL_TOKEN ? { [AUTH_HEADER]: INTERNAL_TOKEN } : {},
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return true;
    const j = await r.json().catch(() => null);
    if (!j || !Number.isFinite(Number(j.humans))) return true;
    return Number(j.humans) > 0;
  } catch {
    return true;
  }
}

// ---------- HTTP + WebSocket ----------

/** 读取请求体(JSON); 超过上限直接拒绝, 避免被超大 body 打爆内存 */
const MAX_BODY_BYTES = 256 * 1024;
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

// ---------- 「会议纪要管理平台」端点的入参装配 ----------
// 为什么要单独抽出来: 平台有 22 个端点、几十个可选查询参数, 而它们的容错口径必须一致 ——
// 任一处让 ?page=abc 抛异常, 症状都是"列表页偶发 500"(且裸 node:http 回调里的异常
// 会变成 unhandledRejection, 不是这一个请求失败那么简单)。
// 一律"非法即回默认值", 不回 400: 这些参数来自用户可直接编辑的地址栏/书签,
// 一次解析失败不该让整页数据消失; 真正的必填校验(缺 code/缺 requester)在 store 里做,
// 因为只有它知道"缺了这个字段这件事还成不成立"。

/** 整数查询参数(夹在 [min,max] 内); 非法值回默认 */
function qpInt(url, key, dft, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = url.searchParams.get(key);
  if (raw == null || String(raw).trim() === "") return dft;
  const n = Number(raw);
  if (!Number.isFinite(n)) return dft;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * 毫秒时间戳。空/非法必须回 null 而不是 0: 0 会被 store 换算成 1970-01-01,
 * "不限"当场变成"只要历史最古老的", 而页面看起来只是"筛出来是空的"。
 */
function qpTs(url, key) {
  const raw = url.searchParams.get(key);
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** 字符串查询参数: 去空白 + 截到列宽内(超长交给数据库会直接抛"将被截断"而让整个请求 503) */
function qpStr(url, key, max = 128) {
  const raw = url.searchParams.get(key);
  const s = String(raw ?? "").trim();
  return s ? s.slice(0, max) : null;
}

/** 布尔查询参数: 只认 1/true。"0"/"false"/"yes" 都不算真, 否则前端拼错参数就静默提权 */
function qpBool(url, key) {
  const raw = String(url.searchParams.get(key) ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** 逗号分隔列表(去空、去重、限长)。上限 500 与 store 的 toKeyList/toIdList 同口径 */
function qpList(url, key, itemMax = 64) {
  const raw = url.searchParams.get(key);
  if (!raw) return null;
  const seen = new Set();
  const out = [];
  for (const part of String(raw).split(",")) {
    const s = part.trim().slice(0, itemMax);
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
      if (out.length >= 500) break;
    }
  }
  return out.length ? out : null;
}

/**
 * 路径段(code / id)解码与白名单。
 * 必须校验: 这一段会进 SQL 参数与日志。放过控制字符等于允许在日志里伪造整行,
 * 放过超长串则是把一个 32 列的字段变成 DoS 面。不合法直接 400, 不进 SQL。
 */
function pathSeg(raw, max = 64) {
  let s;
  try {
    s = decodeURIComponent(String(raw ?? ""));
  } catch {
    return null; // 畸形的 %xx 序列: decodeURIComponent 会抛 URIError
  }
  s = s.trim().slice(0, max);
  return /^[\w.\-]{1,64}$/.test(s) ? s : null;
}

// 平台端点的路径前缀(见下方路由块)。用来在 DB_ENABLED=false 时统一回 503。
// qa-history 也在列: 它读的是 MinuteQa/MeetingQa 里只有 SQL 实现才有的聚合,
// 内存实现根本没这些方法 —— 漏登记就是一次 TypeError 打崩进程(见路由块注释)。
// room-access 同理(只有 SQL 实现有 getRoomAccess), 且它是入会签令牌的前置查询:
// 漏登记的后果不是 503, 而是"本机演示模式下一旦有人入会就把网关带崩"。
const PLATFORM_PATH_RE = /^\/(minute|minutes|minute-qa|qa-history|access-requests|access-request-stats|access-grants|notifications|attachments|platform-stats|companies|categories|room-access)(\/|$)/;

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const json = (code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (url.pathname === "/health") {
    json(200, { ok: true, participants: participants.size, auth: AUTH_ENABLED });
    return;
  }
  // 除 /health(存活探针, 不含业务数据)外, 全部接口需内部 token。
  if (!internalOk(req, url)) {
    json(401, { error: "internal token required" });
    return;
  }
  if (url.pathname === "/stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      linkStats: {
        A: { bytes: linkStats.A.bytes, packets: linkStats.A.packets, active: activeLinks.A.size },
        B: { bytes: linkStats.B.bytes, packets: linkStats.B.packets, active: activeLinks.B.size },
      },
      participants: [...participants.keys()],
      watchers: transcriptWatchers.size,
      asr: asrManager ? asrManager.stats() : { enabled: false },
      store: await transcriptStore.stats(),
    }));
    return;
  }
  // ---- Phase 5: Prometheus 指标 ----
  // 为什么放内部鉴权**之后**: 这些指标带会议名/参与人数(store.meetings、participants),
  // 敏感度与 /stats 同级。/health 才是唯一免鉴权的端点(它只有 ok 与计数)。
  // 代价: Prometheus 抓取方必须配 x-internal-token —— 这是有意的, 不该为了省一个
  // header 把会议规模暴露给任何能摸到 18882 端口的人。
  //
  // 命名遵循 Prometheus 约定(基础名 + _total/_seconds 后缀), 每个指标带 HELP/TYPE。
  // 值必须是裸数字: NaN/Infinity 会让整个抓取失败(Prometheus 拒绝整份文本而非单行),
  // 所以统一过 m() 归一到 0。
  if (url.pathname === "/metrics") {
    const m = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const store = await transcriptStore.stats();
    const asr = asrManager ? asrManager.stats() : { enabled: false, active: 0, capacity: 0 };
    const mem = process.memoryUsage();
    const rooms = new Set([...participants.values()].map((p) => p.room));
    const out = [];
    const line = (name, help, type, labels, value) => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      out.push(`${name}${labels ? `{${labels}}` : ""} ${m(value)}`);
    };

    line("livekit_gateway_up", "Always 1 when the gateway serves metrics.", "gauge", "", 1);
    line("livekit_gateway_uptime_seconds", "Process uptime.", "counter", "", process.uptime());
    line(
      "livekit_gateway_process_resident_bytes",
      "Resident set size of the gateway process.",
      "gauge",
      "",
      mem.rss
    );
    line(
      "livekit_gateway_heap_used_bytes",
      "V8 heap currently in use.",
      "gauge",
      "",
      mem.heapUsed
    );

    // 两条链路各自一份带 link 标签的序列(链路A=浏览器 Worklet, B=Egress)
    out.push(
      "# HELP livekit_audio_link_bytes_total PCM bytes received per link.",
      "# TYPE livekit_audio_link_bytes_total counter",
      "# HELP livekit_audio_link_packets_total PCM frames received per link.",
      "# TYPE livekit_audio_link_packets_total counter",
      "# HELP livekit_audio_link_active Active connections per link.",
      "# TYPE livekit_audio_link_active gauge"
    );
    for (const link of ["A", "B"]) {
      out.push(
        `livekit_audio_link_bytes_total{link="${link}"} ${m(linkStats[link].bytes)}`,
        `livekit_audio_link_packets_total{link="${link}"} ${m(linkStats[link].packets)}`,
        `livekit_audio_link_active{link="${link}"} ${m(activeLinks[link].size)}`
      );
    }

    line("livekit_participants", "Tracked participants across both links.", "gauge", "", participants.size);
    line("livekit_rooms", "Rooms with at least one tracked participant.", "gauge", "", rooms.size);
    line("livekit_transcript_watchers", "Subtitle subscribers (/ws/audio?subscribe).", "gauge", "", transcriptWatchers.size);

    line("livekit_asr_enabled", "1 when ASR forwarding is enabled.", "gauge", "", asr.enabled ? 1 : 0);
    line("livekit_asr_sessions_active", "Live ASR sessions.", "gauge", "", asr.active ?? 0);
    line("livekit_asr_sessions_capacity", "Max concurrent ASR sessions.", "gauge", "", asr.capacity ?? 0);

    line("livekit_store_meetings_total", "Meeting rows persisted.", "gauge", "", store.meetings);
    line("livekit_store_segments_total", "Transcript segments persisted.", "gauge", "", store.segments);
    line("livekit_store_audit_rows", "Rows currently in dbo.Meet_AuditLog.", "gauge", "", store.audit ?? -1);
    // 库不可用时 store.stats() 返回 -1: 直接把 -1 交给告警规则比伪装成 0 有用得多。
    line("livekit_store_available", "1 when the transcript store answers.", "gauge", "", store.error ? 0 : 1);

    // 滚动摘要: 只有 enabled / fired / failed 三个值得盯。
    // enabled=0 说明 TOKEN_SERVICE_HTTP 没配(功能整档关闭), 与"配了但一次都没触发"
    // 是两件必须能区分的事 —— 后者意味着长会议的问答又退化成只看最近几百条了。
    line("livekit_rolling_summary_enabled", "1 when rolling summary triggering is configured.", "gauge", "", rollingSummary.enabled ? 1 : 0);
    line("livekit_rolling_summary_fired_total", "Summary rounds dispatched since boot.", "counter", "", rollingSummary.stats.fired);
    line("livekit_rolling_summary_failed_total", "Summary rounds that failed (cursor unchanged, retried next round).", "counter", "", rollingSummary.stats.failed);
    line("livekit_rolling_summary_busy_total", "Checks skipped because a round was already in flight.", "counter", "", rollingSummary.stats.busy);
    line("livekit_rolling_summary_last_timestamp_seconds", "Unix time of the last dispatched round (0 = never).", "gauge", "", rollingSummary.stats.lastAt ? Math.floor(rollingSummary.stats.lastAt / 1000) : 0);

    // ---- 摘要补偿扫描(散会后把摘失败的轮次捞回来)----
    // failed_total 说不了的那个问题是"现在有没有一场会正卡着": 摘要卡的期间问答会安静地
    // 退化成"只看滚动摘要 + 最近 400 条", 答案照样给、措辞照样自信, 从这三个计数器里完全
    // 看不出来。lag / capped 这两个 gauge 就是把那种静默退化变成一个可告警的数。
    line("livekit_rolling_summary_scans_total", "Compensation sweeps performed since boot.", "counter", "", rollingSummary.stats.scans);
    line("livekit_rolling_summary_compensated_total", "Rounds recovered by the compensation sweep (not the live path).", "counter", "", rollingSummary.stats.compensated);
    // 最近一轮扫描见到的最大欠账(0 = 这轮没见到任何欠账; 扫描失败时保持上次的值, 所以
    // 它必须和 livekit_store_available 一起看)。阈值参考: 尾巴一次能装约 400 条, 超过它
    // 就意味着早半场会的内容只能靠摘要, 而摘要正卡着。
    line("livekit_rolling_summary_lag_segments", "Largest backlog (segments after the cursor) seen by the last sweep.", "gauge", "", rollingSummary.stats.lagMax);
    line("livekit_rolling_summary_capped_meetings", "Meetings whose compensation is paused after repeated failures (needs a look).", "gauge", "", rollingSummary.stats.cappedNow);

    line(
      "livekit_audit_purge_runs_total",
      "Audit retention sweeps performed since boot.",
      "counter",
      "",
      auditPurge.runs
    );
    line(
      "livekit_audit_purge_deleted_total",
      "Audit rows removed by the retention policy since boot.",
      "counter",
      "",
      auditPurge.totalDeleted
    );
    line(
      "livekit_audit_purge_last_deleted",
      "Audit rows removed by the most recent retention sweep.",
      "gauge",
      "",
      auditPurge.lastDeleted
    );
    line(
      "livekit_audit_purge_last_timestamp_seconds",
      "Unix time of the last retention sweep (0 = never).",
      "gauge",
      "",
      auditPurge.lastAt ? auditPurge.lastAt / 1000 : 0
    );
    line(
      "livekit_audit_purge_failures_total",
      "Retention sweeps that could not run (store unavailable).",
      "counter",
      "",
      auditPurge.failed
    );
    line(
      "livekit_audit_retention_days",
      "Configured audit retention window (0 = keep forever).",
      "gauge",
      "",
      AUDIT_RETENTION_DAYS
    );

    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
    res.end(out.join("\n") + "\n");
    return;
  }

  // ---- Track 1: 转写查询接口 ----
  // 两种用法:
  //   /transcript?room=X             该房间"最近一场"(实时问答上下文用)
  //   /transcript?meetingId=N        指定历史场次(历史会议页用); 返回该场 meeting + segments
  if (url.pathname === "/transcript") {
    const room = url.searchParams.get("room");
    const meetingId = url.searchParams.get("meetingId");
    if (!room && !meetingId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "missing room or meetingId" }));
      return;
    }
    if (meetingId) {
      const meeting = await transcriptStore.getMeetingById(Number(meetingId));
      if (!meeting) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `meeting ${meetingId} not found` }));
        return;
      }
      const segments = await transcriptStore.getSegments(meeting.roomName, { meetingId: meeting.id });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ room: meeting.roomName, meetingId: meeting.id, meeting, count: segments.length, segments }));
      return;
    }
    const meeting = await transcriptStore.getMeeting(room);
    const segments = await transcriptStore.getSegments(room);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ room, meeting, count: segments.length, segments }));
    return;
  }
  // ---- 历史会议列表 ----
  // 两种形态由"是否传分页参数"决定:
  //   无参数           -> { meetings: [...] }        旧形态(全量场次), 供既有脚本/测试用
  //   ?page=&pageSize= -> { total, page, pageSize, rows: [...] }
  //                       会议场次 + "仅录音"房间的混排行集, 服务端排序分页。
  // 混排与孤儿判定都必须在这里(SQL 侧)做, 不能由前端拉两个接口再拼: 见
  // sqlServerStore.listHistoryRows。
  // 可选: from/to(毫秒时间戳)、q(房间名/标题模糊词) —— 由 token-service 透传。
  if (url.pathname === "/meetings") {
    const page = url.searchParams.get("page");
    const pageSize = url.searchParams.get("pageSize");
    if (page == null && pageSize == null) {
      json(200, { meetings: await transcriptStore.listMeetings() });
      return;
    }
    const num = (v, dft) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : dft;
    };
    // 缺参时 searchParams.get 返回 null, 而 Number(null) === 0 —— 直接取数会把"不限"
    // 变成"1970-01-01", 时间筛选悄悄把所有行过滤掉。必须先挡掉空串/null。
    const ts = (v) => {
      if (v == null || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const kw = (url.searchParams.get("q") ?? "").trim();
    const size = Math.min(200, num(pageSize, 10));
    const cur = num(page, 1);
    // LIKE 的通配符要转义: 用户搜 "100%" 不该变成前缀匹配
    const q = kw ? `%${kw.replace(/[[\]%]/g, (c) => `[${c}]`)}%` : null;
    const { total, rows } = await transcriptStore.listHistoryRows({
      page: cur, pageSize: size, from: ts(url.searchParams.get("from")), to: ts(url.searchParams.get("to")), q,
      // 身份由 token-service 从可信来源(join token 验签 / 门户会话)附加, 不是浏览器自报:
      // 本端口只在内网可达, 且行上的 isHost 只是"画不画删除框"的提示, 真正的闸门在
      // /meeting/delete 的事务里。两者共用同一条 personMatch, 所以不会互相打脸。
      viewer: qpStr(url, "viewer", 128),
      viewerEmployeeId: qpStr(url, "viewerEmployeeId", 64),
    });
    json(200, { total, page: cur, pageSize: size, rows });
    return;
  }

  // ---- Phase 4: AI 纪要(决策/待办/标题)读写 ----
  // 前端只连同源 token-service(:18890), 这里由 token-service 服务端转调, 故无 CORS。
  //   POST /meeting/:id/ai   body { title?, decisions?:[{text,owner?,sourceStartMs?}],
  //                                todos?:[{text,owner?,status?,sourceStartMs?}] }
  //   GET  /meeting/:id/ai   -> { meetingId, roomName, title, decisions:[], todos:[] }
  // 覆盖式重写(同一场重复生成不产生重复行); title 仅在原为 NULL 时写入。
  const aiMatch = url.pathname.match(/^\/meeting\/(\d+)\/ai$/);
  if (aiMatch) {
    const meetingId = Number(aiMatch[1]);
    if (req.method === "GET") {
      const ai = await transcriptStore.getMeetingAi(meetingId);
      if (!ai) return json(404, { error: `meeting ${meetingId} not found` });
      return json(200, ai);
    }
    if (req.method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return json(e.statusCode ?? 400, { error: e.message });
      }
      const hasPayload = body.title != null || body.decisions != null || body.todos != null;
      if (!hasPayload) return json(400, { error: "empty payload: need title / decisions / todos" });
      const result = await transcriptStore.saveMeetingAi(meetingId, body);
      // store 永不 reject: 用 error/ok 字段映射状态码, 便于调用方区分"没这场次"和"库挂了"
      if (result.error) return json(404, result);
      if (!result.ok) return json(503, { ...result, error: "store unavailable" });
      return json(200, result);
    }
    return json(405, { error: "method not allowed" });
  }

  // ---- 纪要**追加**(供 token-service 的滚动摘要转调) ----
  // 与上面 POST /meeting/:id/ai 的区别不是"另一个写法", 而是语义对立:
  //   那个覆盖式重写(先删后插), 服务"用户点重新生成"这种一次性全量动作;
  //   这个只新增、按 TextKey 去重、绝不改动已有行, 服务每 20 分钟一轮的周期性抽取。
  // 两者必须并存: 滚动摘要若走覆盖式, 一场两小时的会议会把用户刚勾掉的待办清回
  // open 十几次(见 sqlServerStore.appendMeetingAi)。
  const aiAppendMatch = url.pathname.match(/^\/meeting\/(\d+)\/ai\/append$/);
  if (aiAppendMatch && req.method === "POST") {
    const meetingId = Number(aiAppendMatch[1]);
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return json(e.statusCode ?? 400, { error: e.message });
    }
    if (body.decisions == null && body.todos == null) {
      return json(400, { error: "empty payload: need decisions / todos" });
    }
    const result = await transcriptStore.appendMeetingAi(meetingId, body);
    if (result.error) return json(404, result);
    if (!result.ok) return json(503, { ...result, error: "store unavailable" });
    return json(200, result);
  }

  // ---- 人工维护单条纪要(勾选完成 / 删除) ----
  // 走窄口而不是放开整表重写: 滚动摘要是周期性写入, 任何整表入口都会与它互相覆盖。
  //   PUT /meeting/:id/ai/:kind/:itemId   body { op:"status", status:"open"|"done" }
  //                                     | { op:"delete" }
  const aiItemMatch = url.pathname.match(/^\/meeting\/(\d+)\/ai\/(todos|decisions)\/(\d+)$/);
  if (aiItemMatch) {
    if (req.method !== "PUT") return json(405, { error: "method not allowed" });
    const [, meetingId, kind, itemId] = aiItemMatch;
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return json(e.statusCode ?? 400, { error: e.message });
    }
    const result = await transcriptStore.updateMeetingAiItem(meetingId, kind, itemId, body.op, body.status);
    if (result.error) return json(400, result);
    if (!result.ok) return json(503, { error: "store unavailable" });
    // affected=0 不是错误(该条本就不属于这场 / 已被删), 但要如实回 404: 前端据此提示
    // 刷新, 而不是把一次什么都没发生的操作显示成"已保存"。
    if (result.affected === 0) return json(404, { error: "item not found in this meeting" });
    return json(200, result);
  }

  // ---- 会中滚动摘要 ----
  //   GET  /summary?meetingId=N   -> { coveredToSegId, items:[...] }(问答上下文用)
  //   POST /summary               body { meetingId, fromSegId, toSegId, segCount, summary }
  // POST 由 token-service 在抽取完成后回传: 摘要正文只有它生成得出, 但落库统一发生
  // 在本服务(它是唯一持有数据库连接的进程)。
  if (url.pathname === "/summary") {
    if (req.method === "GET") {
      const meetingId = Number(url.searchParams.get("meetingId"));
      if (!Number.isFinite(meetingId) || meetingId <= 0) return json(400, { error: "meetingId is required" });
      const view = await transcriptStore.getRollingSummary(meetingId);
      if (!view) return json(404, { error: `meeting ${meetingId} not found` });
      return json(200, view);
    }
    if (req.method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return json(e.statusCode ?? 400, { error: e.message });
      }
      const result = await transcriptStore.appendRollingSummary(body);
      if (result.error) return json(result.error.includes("not found") ? 404 : 400, result);
      if (!result.ok) return json(503, { ...result, error: "store unavailable" });
      return json(200, result);
    }
    return json(405, { error: "method not allowed" });
  }

  // ---- 取"上一轮摘要之后新增的转写"(供 token-service 的抽取端点) ----
  //   GET /transcript/tail?meetingId=N[&afterSegId=M][&limit=K][&speaker=X]
  // 单独一个端点而不是复用 /transcript: 后者按 EndMs 排序且返回整场, 而摘要要的恰好是
  // "按 Id 划出的增量区间" —— 语义正交, 塞进同一个端点会让两边各自多一段条件分支。
  if (url.pathname === "/transcript/tail" && req.method === "GET") {
    const meetingId = Number(url.searchParams.get("meetingId"));
    if (!Number.isFinite(meetingId) || meetingId <= 0) return json(400, { error: "meetingId is required" });
    const afterSegId = Number(url.searchParams.get("afterSegId")) || 0;
    const limit = Math.min(2000, Number(url.searchParams.get("limit")) || 400);
    // speaker: 按人过滤(口径与 /qa-context 完全一致)。供"观点总结某人"超预算时
    // 压缩**该人自己**的更早发言用 —— 不带过滤会把别人的发言压进"某某的观点笔记"。
    const speaker = (url.searchParams.get("speaker") ?? "").trim();
    const view = await transcriptStore.getRollingSummary(meetingId);
    if (!view) return json(404, { error: `meeting ${meetingId} not found` });
    const segments = await transcriptStore.listSegmentsAfter(meetingId, afterSegId, limit, speaker);
    return json(200, { meetingId, afterSegId, coveredToSegId: view.coveredToSegId, count: segments.length, segments });
  }

  // ---- 问答上下文(一次取全): 供 token-service 的 /api/qa 服务端组装 ----
  //   GET /qa-context?meetingId=N[&tail=K][&tailSec=S][&speaker=X]   或   ?room=X
  //   -> { meetingId, room, totalSegs, coveredToSegId, summaries[], tailTotal, tailSec,
  //        tailFromMs, tailDropped, firstSegMs, tail[] }
  //
  // 为什么要一个聚合端点，而不是让 token-service 串三次调用:
  // 那三次是**链式依赖** —— /transcript?room 拿 meetingId → /summary 拿 coveredToSegId
  // → 再按游标取尾巴。一次问答排队三次往返，且中间任何一次失败都得从头再来。
  // 本端点只聚合本服务已有的事实(场次、摘要、转写)，不引入任何新判定。
  //
  // 不复用 /transcript 的原因: 它返回**整场**原文(导出与历史页要的就是这个)，
  // 而问答要的是"游标之后的尾巴 + 总数 + 摘要"。长会议下前者每问一次就传一整场。
  //
  // speaker 必须由 SQL 侧过滤而不能让调用方自己筛: 「观点总结 · Alice」若先按全场取满
  // tail 条再筛人, Alice 发言占比低时真正进上下文的只有最后几句她的话, 而返回的
  // totalSegs/tailTotal 仍是全场口径 —— 覆盖范围就成了假数字(见 docs §11 4.4)。
  if (url.pathname === "/qa-context" && req.method === "GET") {
    const room = (url.searchParams.get("room") ?? "").trim();
    const speaker = (url.searchParams.get("speaker") ?? "").trim();
    const midParam = Number(url.searchParams.get("meetingId"));
    const tailWant = Math.min(2000, Number(url.searchParams.get("tail")) || 400);
    // tailSec: 尾巴的**时长**窗口(秒), 0/缺省 = 不设窗口(与引入本参数之前逐字同行为)。
    // 为什么窗口要按时长: "最近 400 条"覆盖的**时间**随段长变化 —— 攒段从 15s 硬切改成按
    // 句间静音落刀后段数翻倍以上, 同一个 400 条会从"最近 70 分钟"悄悄缩成"最近 30 分钟",
    // 而问答只是答案变短, 不报任何错。时长才是与攒段口径无关的稳定单位; 条数退为传输上限。
    const tailSec = Math.max(0, Number(url.searchParams.get("tailSec")) || 0);
    let meeting = null;
    if (Number.isFinite(midParam) && midParam > 0) meeting = await transcriptStore.getMeetingById(midParam);
    else if (room) meeting = await transcriptStore.getMeeting(room);
    else return json(400, { error: "room or meetingId is required" });
    if (!meeting) return json(404, { error: "meeting not found" });

    const mid = Number(meeting.id ?? meeting.meetingId);
    const view = (await transcriptStore.getRollingSummary(mid)) ?? { coveredToSegId: 0, items: [] };
    // 带 speaker 时, 尾巴与计数从 0 起取(不用全场摘要游标划界): 调用方对"某人观点"类
    // 提问**不使用**全场摘要 —— 摘要摘的是全场讨论、没有发言人颗粒度, 对它毫无价值
    // (见 token-service answerQuestion 的 speaker 分支)。若仍按游标截, 摘要每推进一轮
    // 游标就前移一次, 该人的早期发言会被永久挡在窗口外 —— "总结 X 的观点"就只剩他
    // 最后几句话(片面)。压缩兜底的下界同样是 0(fetchDroppedSegments 带 speaker)。
    const tailFrom = speaker ? 0 : view.coveredToSegId;
    let tail = await transcriptStore.listRecentSegmentsAfter(mid, tailFrom, tailWant, speaker);
    let tailFromMs = 0;
    if (tailSec > 0 && tail.length) {
      // 窗口锚在**本场最后一条转写的时间**上, 不是 Date.now(): 历史页的问答发生在散会后几小时,
      // 按当前时刻倒推会把整场全部滤掉(症状是"问答只会说没听到"), 而会中两种时刻又几乎重合。
      // 锚点就地取, 不加一次 MAX(StartMs) 查询: tail 是"游标之后按 Id 倒序截出的最近一批",
      // 批内必然含本场末条, 所以批内最大 StartMs 就是它。同理, 先截满 tailWant 条再按时长筛,
      // 与"库内按时长筛完再截断"取的是同一批(两条都是"最新的 ≤tailWant 条 ∩ 时长窗口")。
      const lastMs = tail.reduce((m, r) => Math.max(m, Number(r.startMs) || 0), 0);
      tailFromMs = lastMs - tailSec * 1000;
      if (tailFromMs > 0) tail = tail.filter((r) => (Number(r.startMs) || 0) >= tailFromMs);
    }
    const tailTotal = await transcriptStore.countSegmentsAfter(mid, tailFrom, speaker);
    const totalSegs = await transcriptStore.countSegmentsAfter(mid, 0, speaker);
    return json(200, {
      meetingId: mid,
      room: meeting.roomName ?? room,
      speaker: speaker || null,
      // 场次时刻与人数: 问答总结的「时间范围/参与人数」以此为准 —— 转写尾巴只覆盖最近
      // 部分, 让模型从行首时间戳推断会把 10:01 开始的会写成 10:32 开始(组装器知道事实,
      // 就必须把它写进 prompt, 见 buildQaUserPrompt 的【会议元信息】)。
      startedAt: meeting.startedAt ?? null,
      endedAt: meeting.endedAt ?? null,
      participantCount: Number(meeting.participantCount) || 0,
      // 口径与 tail 一致: 带 speaker 时这三个数都是"该发言人"的口径, 不是全场的。
      // summaries 仍原样返回(全场口径), 但 speaker 分支的调用方刻意不用它 ——
      // coveredToSegId 也保持全场游标语义(滚动摘要自己的进度), 与本端点 tail 的
      // 取数起点(tailFrom)在 speaker 时无关, 两边不要互相"对齐"。
      totalSegs,
      coveredToSegId: view.coveredToSegId,
      summaries: view.items,
      // 全场首条时间(不按 speaker 过滤): 摘要覆盖区间的左端点。
      firstSegMs: await transcriptStore.firstSegmentMs(mid),
      tailTotal,
      // 请求带来的时长窗口与它换算出的实际下界(墙上毫秒, 0=未设窗口): 调用方据此在答案里
      // 如实写"本次只依据最近 N 分钟的原文", 而不是让用户以为看的是整场。
      tailSec: tailSec || 0,
      tailFromMs,
      // 未覆盖部分被 tail 截掉时如实报告: token-service 据此在答案里写明范围(见 §11 4.4)。
      // 沉默地少给, 就是这一整套改动要消灭的那个"悄悄失忆"。
      // 时长窗口生效后这里的口径是"游标之后、没进本次上下文", 包含被窗口切掉的更早部分。
      tailDropped: Math.max(0, tailTotal - tail.length),
      tail,
    });
  }

  // ---- 会议问答留档(供 token-service 服务端转调) ----
  // 为什么由 token-service 发来: 与 POST /audit 同一条理由 —— 只有它做过 join token
  // 验签, 才有可信的提问人身份; 本服务看到的请求全部来自 token-service, 无从分辨是谁。
  //
  // 与审计分开两张表(见 sqlServerStore 的 MeetingQa 注释): 审计 Detail 只有 1024 且
  // 按保留期清理, 装不下也不该带走会议内容。
  //   POST /qa   body { room?, meetingId?, question, answer, actor?, actorKnown?,
  //                     speakerFilter?, contextSegs? }
  //   GET  /qa?meetingId=N  -> { meetingId, roomName, items:[...] }
  if (url.pathname === "/qa") {
    if (req.method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return json(e.statusCode ?? 400, { error: e.message });
      }
      const result = await transcriptStore.appendQa(body);
      // store 永不 reject: 用 error/ok 映射状态码, 让调用方能区分"没这场次"和"库挂了"
      if (result.error) return json(404, result);
      if (!result.ok) return json(503, { ...result, error: "store unavailable" });
      return json(200, result);
    }
    if (req.method === "GET") {
      // 两种口径: ?meetingId=N 只看当场; ?room=X 聚合该房间全部场次(跨会议的「历史问答」)。
      // 同给 meetingId 时以 meetingId 为准(调用方拿到了权威场次 id 就不会想要更宽的结果)。
      const meetingId = Number(url.searchParams.get("meetingId"));
      if (Number.isFinite(meetingId) && meetingId > 0) {
        // actor 有两种来路(与 x-actor 同一内部信任约定): 服务端内部消费(提问上下文注入)
        // 不传 → 全场口径; token-service 的浏览器路由必传验签身份 → 只看本人。
        const viewer = String(url.searchParams.get("actor") || req.headers["x-actor"] || "").trim();
        const qa = await transcriptStore.listQa(meetingId, { viewer });
        if (!qa) return json(404, { error: `meeting ${meetingId} not found` });
        return json(200, qa);
      }
      const room = String(url.searchParams.get("room") ?? "").trim();
      if (room) {
        // viewer 来路与 meetingId 分支相同: 浏览器路由必传(只看本人), 内部消费不传(全场)
        const qa = await transcriptStore.listQaByRoom(room, {
          viewer: String(url.searchParams.get("actor") || req.headers["x-actor"] || "").trim(),
        });
        if (!qa) return json(503, { error: "store unavailable" });
        return json(200, qa);
      }
      return json(400, { error: "meetingId or room is required" });
    }
    return json(405, { error: "method not allowed" });
  }

  // ---- 会议聊天留档(供 token-service 服务端转调) ----
  // 与 /qa 同一条理由: 只有 token-service 做过 join token 验签, 才有可信的发言人身份。
  // 与问答的区别在场次定位: 聊天没有场次时**自动建场次**(见 store 的 appendChat 注释),
  // 因为 AI 转写默认关闭, 若要求先有场次, 绝大多数会议的聊天将永远存不下来。
  //   POST /chat   body { room, text, actor?, actorKnown? }
  //   GET  /chat?meetingId=N  -> { meetingId, roomName, items:[...] }
  if (url.pathname === "/chat") {
    if (req.method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return json(e.statusCode ?? 400, { error: e.message });
      }
      // 会议进行中证据: 该房间此刻有活跃链路A(有人正在转写) -> 聊天不得因"静默超宽限"
      // 把同一场会议劈成两场(见 _meetingForJoin)。转写关闭的纯聊天会里链路A 恒为 0,
      // 单靠它会把"两条消息间隔超过 10s"的正常节奏误判成散会重开(2026-11-05 审计:
      // 同房间聊天被劈进相邻两个 meetingId)。token-service 落库前用 listParticipants
      // 数出房内真人并随 body.peersLive 带来(v2.26.5 起), 两个来源取较大值;
      // 它没带的调用方(旧版/直连)按 0 处理, 行为不变。
      const roomNow = String(body?.room ?? "");
      const peersLive = Math.max(0, Number(body?.peersLive) || 0);
      const result = await transcriptStore.appendChat(body, {
        peersAlive: Math.max(roomALinks.get(roomNow) ?? 0, peersLive),
        lastEmptyAt: roomLastEmptyAt.get(roomNow) ?? null,
      });
      if (result.error) return json(400, result);
      if (!result.ok) return json(503, { ...result, error: "store unavailable" });
      // 聊天已自动建/续场(appendChat 保留"超宽限必新建"语义), 首条音频无需再 forceNew
      roomMeetingAbsent.delete(String(body?.room ?? ""));
      return json(200, result);
    }
    if (req.method === "GET") {
      const meetingId = Number(url.searchParams.get("meetingId"));
      if (!Number.isFinite(meetingId) || meetingId <= 0) {
        return json(400, { error: "meetingId is required" });
      }
      const chat = await transcriptStore.listChat(meetingId);
      if (!chat) return json(404, { error: `meeting ${meetingId} not found` });
      return json(200, chat);
    }
    return json(405, { error: "method not allowed" });
  }

  // ---- 新一轮会议: 开轮/续场裁决(供 token-service 在入会时转调) ----
  // 为什么需要这个端点: 宽限期"是否同一场"的判定只长在写路径(链路A 注册/发聊天)上,
  // 而问答/摘要/历史等读路径永远取"该房间最近一场"。AI 转写默认关闭后, 新会议入会时
  // 没有任何写动作触发开轮, 读侧于是整场读到上一场内容(问答报"93 条发言"即此)。
  // 裁决放在这里(store)而不是 token-service: 只有本进程同时握有"最后落库时间"(store)
  // 与"房内是否还有活人"(roomALinks)两类证据, 而 token-service 只能看会残留/会丢失的
  // 房间元数据 —— 由它判要么漏(残留骗过去)要么误(丢失唬过去, 进行中的会议被切场)。
  // token-service 只负责把"入会 + 房内只剩自己 + 用户点过结束"这些只有它知道的事实送
  // 进来(见其 /api/room-state), 结论仍由这里下(见 startNewMeeting 的 force/probe)。
  //   POST /meeting/new-round  body { room, force? }  -> { ok, meetingId, openedNew }
  if (url.pathname === "/meeting/new-round" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return json(e.statusCode ?? 400, { error: e.message });
    }
    const room = String(body?.room ?? "").trim();
    if (!room) return json(400, { error: "room is required" });
    // "房内活人"取两个来源的较大值: roomALinks 只数链路A(浏览器麦直传), 没给麦克风
    // 权限/静音入会的人在那里是隐形的 —— 单靠它, "全员在线但安静"的会会被新入会者
    // 的探询判成新轮(2026-11-04 实发主持人被顶替)。peersLive 是 token-service 从
    // LiveKit listParticipants 数出来的人场权威值(它没传的调用方按 0 处理, 行为不变)。
    const peersLive = Math.max(0, Number(body?.peersLive) || 0);
    // "上一场"必须在 startNewMeeting **之前**取: 之后 getMeeting(room) 返回的就是刚开的
    // 新一轮, 拿它去判定"刚结束的场次"会把生成请求投给一场正在进行的会。
    // 只在触发器开着时才多这一次读 —— 关着的部署(未配 token-service / 内存模式)不该为它付往返。
    const prevId = minuteGenerate.enabled ? ((await transcriptStore.getMeeting?.(room))?.id ?? null) : null;
    const res = await transcriptStore.startNewMeeting(room, {
      force: body?.force === true,
      peersAlive: Math.max(roomALinks.get(room) ?? 0, peersLive),
      lastEmptyAt: roomLastEmptyAt.get(room) ?? null,
    });
    if (!res) return json(503, { ok: false, error: "store unavailable" });
    // 开轮/续场已确认场次(probe/force 都保留建场语义), 首条音频无需再 forceNew
    if (res.meetingId != null) roomMeetingAbsent.delete(room);
    // 声纹注册表与持久层同步换场: 只在真开了新轮时轮换(续场时轮换会让编号中途跳号,
    // 且把进行中的会话与上一场质心割裂)。判据不等价, 见 AsrSessionManager.rotateEpoch。
    if (res.openedNew) {
      asrManager?.rotateEpoch(room);
      // 开了新轮就意味着上一场被就地结束(force 直接关行, probe 走宽限期超时的内部关行),
      // 那一篇正文该生成了。续场时上一场还没结束, 不触发。
      if (prevId != null) minuteGenerate.onMeetingEnded(room, prevId, "new-round");
    }
    // 权威召集人(持久台账): 随裁决结果一并带回, token-service 用它做 claimHost 仲裁 ——
    // 台账有主则 meta.host 的先到先得只是"补位", 顶替者在此被拒(见 /api/room-state)。
    const roomHost = await transcriptStore.getRoomHost?.(room);
    return json(200, {
      ok: true,
      room,
      meetingId: res.meetingId,
      openedNew: res.openedNew,
      roomHost: roomHost ?? null,
    });
  }

  // ---- 会议召集人落库(供 token-service 在 claimHost 首次成功时转调) ----
  // "谁召开了这场会"= 房间元数据 meta.host 的先到先得裁决结果, 但元数据随房间销毁
  // 而丢失, 历史页要永久可见只能落库。幂等在 store 侧(SQL 的 WHERE Host IS NULL /
  // 内存的 null 判定): 主持人刷新重连、后来者重复 claimHost 都覆盖不了第一次的值。
  //   POST /meeting/host  body { meetingId, host }  -> { ok, written }
  if (url.pathname === "/meeting/host" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return json(e.statusCode ?? 400, { error: e.message });
    }
    const written = await transcriptStore.setMeetingHost(body?.meetingId, body?.host, body?.hostEmployeeId);
    return json(200, { ok: true, written });
  }

  // ---- 出席台账幂等 upsert(供 token-service 在 room-state 入会时转调) ----
  // 出席口径 = "进了会的人", 不是"开了转写的人": 链路A REGISTER 只在麦克风上行时发出,
  // 闭麦/不开转写的人在台账里整行缺失(2026-11-11 实发: 5 人入会只记 3 人)。room-state
  // 的 isJoin(带 seed/claimHost)是每个客户端入会必经点且已验签, token-service 在那里
  // 拿到场次 id 后转调本端点补齐台账。幂等由 UNIQUE(MeetingId, Participant) 承担。
  //   POST /meeting/participant-upsert  body { meetingId, participant, displayName? }
  if (url.pathname === "/meeting/participant-upsert" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return json(e.statusCode ?? 400, { error: e.message });
    }
    const meetingId = Number(body?.meetingId);
    const participant = String(body?.participant ?? "").trim().slice(0, 128);
    if (!Number.isFinite(meetingId) || meetingId <= 0 || !participant) {
      return json(400, { error: "meetingId and participant are required" });
    }
    if (typeof transcriptStore.upsertParticipant !== "function") {
      return json(503, { ok: false, error: "store unavailable" });
    }
    const displayName = String(body?.displayName ?? "").trim().slice(0, 128) || participant;
    await transcriptStore.upsertParticipant(meetingId, participant, displayName);
    return json(200, { ok: true });
  }

  // ---- 历史页/管理库删除会议场次 ----
  // 由 token-service 转发(认身份与审计在那边)。本端点只做持久层的级联删除:
  //   body { meetingIds: number[], actor: string, actorEmployeeId?: string }
  // 返回 { ok, deleted, recordingIds, notFound, forbidden } —— recordingIds 是受影响录音的 id,
  // 调用方(token-service)需再转 egress-ctl 删 MinIO 文件, 否则录音文件残留。
  //
  // actor 是**必填**的: 「只有主持人能删」这条规则的落地处就在持久层的 SQL 里(与删除同一个
  // 事务, 见 deleteMeetings)。这里把缺 actor 直接顶回去, 是为了堵住"内部端点被当成免检通道"
  // 的用法 —— 少这一句, 任何拿到 internal token 的脚本传个空身份就能全删。
  if (url.pathname === "/meeting/delete" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return json(e.statusCode ?? 400, { error: e.message });
    }
    const ids = (Array.isArray(body?.meetingIds) ? body.meetingIds : [])
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!ids.length) return json(400, { error: "meetingIds is required" });
    const viewer = String(body?.actor ?? "").trim();
    if (!viewer) return json(400, { error: "actor is required (仅该场主持人可删)" });
    // 这里刻意**不**挂正文触发: 删除是"这场会不要了", 紧接着去生成它的正文等于把刚删的
    // 东西再写回台账(而且是一次真金白银的 LLM 调用)。兜底扫描也不会误捞 —— 它按 Meeting
    // JOIN Minute 取数, 场次行已随级联删除消失。
    const res = await transcriptStore.deleteMeetings(ids, {
      viewer,
      employeeId: String(body?.actorEmployeeId ?? "").trim(),
      // isAdmin 由 token-service(信任边界)从验签身份推导后随内部调用下发, 与 actor 同一性质
      // —— 浏览器自报的同名字段到不了这里(平台删除走 token-service /api/meetings/delete)。
      isAdmin: body?.isAdmin === true,
    });
    if (!res) return json(503, { ok: false, error: "store unavailable" });
    return json(200, res);
  }

  // ---- 结束会议显式关场(供 token-service 在用户点「结束会议」时转调) ----
  // 为什么需要这个端点: "入会但从未开转写"的会议(探询建的行, 无链路A)在会议结束时
  // 没有任何显式关闭者 —— 链路A 归零的关路不会发生, 只能等运行期对账兜底
  // (空闲 600s + 5min 轮询), 用户点了结束、历史页却一刻钟还显示"未结束"。
  // 结束的权威裁决在 token-service(验签 + 主持人判定 + 写 meta.ended), 由它把
  // "结束了"这个事实送进来, 关行仍在这里(store 归本服务维护)。
  // 幂等: endMeeting 只关 active 行, 与链路A 断开时的关路重复触发无害。
  //   POST /meeting/end  body { room }  -> { ok }
  if (url.pathname === "/meeting/end" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return json(e.statusCode ?? 400, { error: e.message });
    }
    const room = String(body?.room ?? "").trim();
    if (!room) return json(400, { error: "room is required" });
    await transcriptStore.endMeeting(room);
    roomMeetingAbsent.delete(room); // 已显式结束, "未建场"标记随之作废
    // 散会即生成正文的触发点之一。刻意不 await(见 minuteGenerate.onMeetingEnded 的注释):
    // 这一行返回给 token-service 的就是"会议已结束", 不该为一次事后补正文的投递多等一趟库。
    // endMeeting 不回场次 id, 故交给触发器自己按 room 反查"该房间最近一场"。
    minuteGenerate.onMeetingEnded(room, null, "http-end");
    return json(200, { ok: true });
  }

  // ---- Phase 5: 审计日志写入(供 token-service 服务端转调) ----
  // 为什么审计由 token-service 发过来、而不是本服务自己记: 只有它做过 join token 验签,
  // 才有可信的操作者身份; 本服务看到的每个请求都是 token-service 转发的, 无从分辨是谁。
  // 为什么不干脆给 token-service 装个 mssql 直连: 那会把 DB 凭据扩散到第二个服务,
  // 而写审计本来就是 fire-and-forget, 不值得为此多一条连接串和一套建表逻辑。
  //
  // 本端点自身不再写审计 —— 否则一条审计会再生一条, 无限递归。
  // 返回 ok:false 表示没落库(库不可用), 调用方据此退回本地日志留痕。
  if (url.pathname === "/audit" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return json(e.statusCode ?? 400, { error: e.message });
    }
    if (!body.action) return json(400, { error: "action is required" });
    const ok = await transcriptStore.saveAudit({
      actor: body.actor,
      actorKnown: body.actorKnown === true,
      action: body.action,
      room: body.room,
      target: body.target,
      detail: body.detail,
      result: body.result,
      ip: body.ip,
      userAgent: body.userAgent,
    });
    return json(ok ? 200 : 503, { ok });
  }

  // ---- Phase 5: 审计日志查询(供 token-service 转调) ----
  // 与 POST /audit 一样落在内部鉴权之后: 本端点只被 token-service 调用, 面向浏览器的
  // 口令闸门在 token-service 那一层(见其 /api/audit-logs)。
  // 本端点自身不写审计 —— 否则每次查看审计都会再生一条查看记录, 无限递归。
  if (url.pathname === "/audit-logs" && req.method === "GET") {
    const num = (k, d) => {
      const v = url.searchParams.get(k);
      if (v == null || v === "") return d;
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    };
    const str = (k) => {
      const v = url.searchParams.get(k);
      return v && v.trim() ? v.trim() : null;
    };
    const out = await transcriptStore.listAuditLogs({
      page: num("page", 1),
      pageSize: num("pageSize", 50),
      action: str("action"),
      actor: str("actor"),
      room: str("room"),
      from: num("from", null),
      to: num("to", null),
      knownOnly: url.searchParams.get("knownOnly") === "1",
    });
    // total:-1 = 查不了(库不可用/内存模式)。必须与"查到了但零条"区分开,
    // 否则界面显示"没有操作记录", 那是假的安全感。
    if (out.total < 0) return json(503, { error: out.error ?? "audit store unavailable" });
    return json(200, out);
  }

  // ---- 审计保留策略: 立即执行一轮清理(运维排障/验证配置用) ----
  // 正常情况由启动 + 每 6h 的定时器代劳; 这个端点用于"改了 AUDIT_RETENTION_DAYS 后
  // 不想等下一个周期"。它只删已超期的行, 幂等, 反复调用无副作用。
  if (url.pathname === "/audit-purge" && req.method === "POST") {
    await purgeAuditNow("manual");
    if (auditPurge.lastError) return json(503, { error: auditPurge.lastError });
    return json(200, { ok: true, retentionDays: AUDIT_RETENTION_DAYS, lastDeleted: auditPurge.lastDeleted });
  }

  // =========================================================================
  // 「会议纪要管理平台」内部端点(由 token-service 服务端转调)
  // -------------------------------------------------------------------------
  // 与 /meetings、/audit-logs 完全同层: 只认内部 token、不配 CORS。浏览器永远只连同源的
  // token-service(:18890), 由它验完 JWT 再把身份翻译成 viewer / isAdmin 传进来。
  // 路径刻意不带 /api 前缀: /api/* 是 token-service 面向浏览器的命名空间, 这一层是
  // 服务之间的 —— 加前缀只会让"该由谁鉴权"在名字上变得含糊, 进而多出一种"两边都以为
  // 对方做过"的状态。
  //
  // ⚠ 信任边界(要说清楚这里在赌什么): viewer / isAdmin 是**调用方自报**的。持有
  //   INTERNAL_TOKEN 的进程可以 isAdmin=1 读走全部正文, 包括 restricted 的。这里不再
  //   复验用户 JWT: 本服务既没有会话也没有签名密钥, 复制一套验签等于把凭据扩散到第二个
  //   进程(同"为什么不干脆给 token-service 装 mssql 直连"的既有取舍)。代价是
  //   INTERNAL_TOKEN 一旦泄露, 处置动作必须是**立刻换 token 并重建容器**, 而不是
  //   "还有一层权限逻辑兜着" —— 那一层在这里确实不存在。
  //
  // 统一响应口径(见各条的理由):
  //   * store 永不 reject; 返回 null = "查不了" -> **503**。绝不回 200 + 空集: 那会把
  //     "库挂了"渲染成"你还没有任何纪要", 是最容易被当成正常状态的一种撒谎(同
  //     /audit-logs 用 total:-1 区分这两件事)。
  //   * store 返回 {error,httpStatus} -> 照它的状态码回。400/403/404/409 的判据只有
  //     摸到 SQL 结果的那一侧才知道, 在 HTTP 层重判一遍必然与它漂移。
  //   * 其余 200 原样透出。
  // =========================================================================

  // 内存实现(MemoryTranscriptStore)根本没有 Minute 这套方法。不挡住的话一次平台调用会
  // 抛 TypeError, 而这个裸 node:http 回调没有 try/catch —— 异常变成 unhandledRejection,
  // 症状是"打开平台页面把整个音频网关带崩", 连带所有在跑的会议断字幕。
  // 回 503 而不是 404: 404 会让调用方以为路径写错了, 真实原因却是这台实例没开持久层。
  if (!DB_ENABLED && PLATFORM_PATH_RE.test(url.pathname)) {
    return json(503, { ok: false, error: "minute store unavailable (DB_ENABLED=false)" });
  }

  /** store 返回值 -> HTTP(口径见上方注释块) */
  const reply = (r) => {
    if (r == null) return json(503, { ok: false, error: "store unavailable" });
    // 检索/兜底扫描这类端点成功时返回数组, 数组上不会挂 error 字段, 但仍要走 200
    if (!Array.isArray(r) && typeof r === "object" && r.error) return json(r.httpStatus ?? 400, r);
    return json(200, r);
  };

  /**
   * 读 JSON body。失败时已自行写好响应并返回 null, 调用方 `if (!body) return;` 即可。
   * 22 个端点里有 8 个要读 body, 逐个重抄 try/catch 迟早有一份漏掉 413 的状态码。
   */
  const readBody = async () => {
    try {
      return await readJsonBody(req);
    } catch (e) {
      json(e.statusCode ?? 400, { error: e.message });
      return null;
    }
  };

  /**
   * 列表 / 检索 / 概览共用的筛选与身份参数。
   * 三处必须同源: 概览显示 15 篇而列表只有 12 行时, 用户看到的是"平台在骗人"。
   * (SQL 侧同样是同一份 WHERE —— 见 sqlServerStore.buildMinuteScopeSql, 参数与行集
   * 两头都只有一份实现, 才对得上。)
   */
  const scopeOpts = () => ({
    from: qpTs(url, "from"),
    to: qpTs(url, "to"),
    kw: qpStr(url, "kw", 128),
    companyKey: qpStr(url, "companyKey", 32),
    categoryKey: qpStr(url, "categoryKey", 32),
    host: qpStr(url, "host", 128),
    visibility: qpStr(url, "visibility", 16),
    role: qpStr(url, "role", 8),
    onlyPending: qpBool(url, "onlyPending"),
    companyScope: qpList(url, "companyScope", 32),
    minuteIds: qpList(url, "minuteIds", 32),
    viewer: qpStr(url, "viewer", 128),
    viewerEmployeeId: qpStr(url, "viewerEmployeeId", 64),
    isAdmin: qpBool(url, "isAdmin"),
  });

  // ---- 1. 建档 / 给存量会议补档案 ----
  //   POST /minute  body {meetingId?|room?, title?, host?, companyKey?, categoryKey?,
  //                       dept?, location?, recorder?, creator?, background?, visibility?,
  //                       attendees?:[{name,role?,dept?,companyKey?}]}
  //         -> 200 {ok,id,code,meetingId,created} | 400 | 404(那一场不存在) | 503
  // 字段原样透传、不在这里做默认值填充: store 里 undefined 与 null 是两种语义
  // (不改 / 清空), 在这一层"顺手补个空串"会把清空意图吃掉, 表现为"改密级把分区抹了"。
  if (url.pathname === "/minute" && req.method === "POST") {
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.createOrUpdateMinute(body));
  }

  // ---- 2. 平台列表(服务端筛选/排序/分页/权限裁决) ----
  //   GET /minutes?page&pageSize&from&to&kw&companyKey&categoryKey&host&visibility
  //                &role=host|mine|attend|pending&sort=date_desc|date_asc|updated_desc|updated_asc
  //                |code_desc|code_asc|title_asc|title_desc&viewer&isAdmin&onlyPending
  //                &companyScope=a,b&minuteIds=1,2
  //         -> 200 {total,page,pageSize,items[]} | 503
  // 行上永不含 Content(正文只在详情给), vis=meta 的行连 aiSummary/keywords 都是 null:
  // 摘要是正文的压缩, 给了摘要等于给了正文。
  if (url.pathname === "/minutes" && req.method === "GET") {
    return reply(await transcriptStore.listMinuteRows({
      ...scopeOpts(),
      page: qpInt(url, "page", 1),
      pageSize: qpInt(url, "pageSize", 20, { max: 200 }),
      sort: qpStr(url, "sort", 16),
    }));
  }

  // ---- 3. 兜底扫描: 会已散、正文还没生成(或生成失败)的篇目 ----
  //   GET /minutes/pending-gen?limit=20&olderThanSec=60
  //         -> 200 [{code,meetingId,room,attempts}] | 503
  // 这个端点存在的意义: 即时生成触发是"散会时发一个 HTTP 调用"级别的尽力而为, token-service
  // 重启/网络抖一下就会丢。没有兜底扫描, 丢掉的正文就是永久空白, 而且没有任何地方显示"少了"。
  // olderThanSec 默认 60s 是把刚散会的那一分钟让给即时触发, 否则两条路径同秒各起一次 LLM
  // 调用 —— 两份钱、两份结果互相覆盖(抢占式 claim 也不会报错, 只是白跑一次)。
  if (url.pathname === "/minutes/pending-gen" && req.method === "GET") {
    return reply(await transcriptStore.listMinutesPendingGen({
      limit: qpInt(url, "limit", 20, { max: 200 }),
      olderThanSec: qpInt(url, "olderThanSec", 60, { min: 0, max: 86400 }),
    }));
  }

  // ---- 4. 跨纪要检索(问答「全库提问」的取材口) ----
  //   GET /minutes/search?q=&limit=8&viewer=&isAdmin=&companyScope=a,b
  //         -> 200 [{code,title,startedAt,aiSummary,snippet}] | 400(缺 q) | 503
  // snippet 会带出正文内容, 所以权限必须与列表**同源**(store 内部直接复用 listMinuteRows):
  // 若在这里另写一份检索 SQL, 迟早出现"列表上锁的正文, 从问答这条路被 snippet 吐出来"。
  // meta 行仍出现在结果里(标题/时间是目录信息), 但 aiSummary 与 snippet 一律为 null。
  if (url.pathname === "/minutes/search" && req.method === "GET") {
    const o = scopeOpts();
    return reply(await transcriptStore.searchMinutesForQa({
      // 检索词的主参数名是 q(问答就是这么调的), 但列表/概览那一套叫 kw —— 两个都收,
      // 否则这里会回 "q is required" 而调用方怎么看你都传了词, 是最容易卡半天的一种错。
      q: qpStr(url, "q", 128) ?? o.kw,
      viewer: o.viewer,
      viewerEmployeeId: o.viewerEmployeeId,
      isAdmin: o.isAdmin,
      companyScope: o.companyScope,
      limit: qpInt(url, "limit", 8, { max: 20 }),
    }));
  }

  // ---- 5. 单篇详情 / 人工修订 ----
  //   GET  /minute/:code?viewer=&isAdmin=
  //          -> 200 全量(含 content/attendees/decisions/todos/attachments/recordings/myRequest)
  //             vis=meta 时 contentMasked:true 且正文四件套为 null、recordings[].filePath 为 null
  //          -> 404 那一篇不存在 | 503
  //   PUT  /minute/:code  body {content?, aiSummary?, keywords?, background?, companyKey?,
  //                             categoryKey?, dept?, location?, recorder?, visibility?,
  //                             updatedBy?, source?}  -> 200 {ok,code,contentRev}
  // :code 同时接受档案号与 minuteId/meetingId —— 列表上"待归档"的行还没有 code,
  // 只认 code 的话点那一行就只能报错, 而它明明是列表里能看到的一行。
  const minuteMatch = url.pathname.match(/^\/minute\/([^/]+)$/);
  if (minuteMatch) {
    const code = pathSeg(minuteMatch[1], 64);
    if (!code) return json(400, { error: "invalid minute code" });
    if (req.method === "GET") {
      return reply(await transcriptStore.getMinuteDetail(code, {
        viewer: qpStr(url, "viewer", 128),
        viewerEmployeeId: qpStr(url, "viewerEmployeeId", 64),
        isAdmin: qpBool(url, "isAdmin"),
      }));
    }
    if (req.method === "PUT") {
      const body = await readBody();
      if (!body) return;
      // 传了 content 时 store 会把 ContentRev+1 并把 ContentSource 打成 manual,
      // 这是"人工已接管"的唯一标记 —— finishMinuteGen 靠它决定要不要覆盖正文。
      // HTTP 层不去猜这个标记: 让调用方能"顺手把 source 传成 ai"就等于没有这个保护。
      return reply(await transcriptStore.updateMinuteContent(code, body));
    }
    return json(405, { error: "method not allowed" });
  }

  // ---- 5.0b 纪要内容修订历史(「修改记录」页签) ----
  //   GET /minute/:code/revisions -> 200 {revisions:[{id,field,action,oldValue,newValue,actor,createdAt}]}
  //   可见性与内容修改同权由调用方(token-service requireReadable)把关, 这里只认 code。
  //   只读不改, 不挂 viewer 参数 —— 留痕行里的 Actor 已经是"当时是谁改的"。
  const minuteRevMatch = url.pathname.match(/^\/minute\/([^/]+)\/revisions$/);
  if (minuteRevMatch && req.method === "GET") {
    const code = pathSeg(minuteRevMatch[1], 64);
    if (!code) return json(400, { error: "invalid minute code" });
    return reply(await transcriptStore.listMinuteRevisions(code));
  }

  // ---- 5.1 房间准入裁决(入会签发令牌前问的一句"这人能进吗") ----
  //   GET /room-access?room=&viewer=&viewerEmployeeId=&isAdmin=1
  //         -> 200 {found:false} (那间房从未开过) | 200 {found:true,vis,isHost,...} | 400 | 503
  //   可选 &meetingId=N: 改按**具体某一场**裁决(删录音用)。房间名会被复用, 同名房间上一场
  //         可能是另一个主持人, 只按房间判就给"本场主持人删掉别人那场"留了口子。
  //   可选 &atMs=毫秒: 这是一条**录音的起录时刻**, 只在没有 meetingId 时参与选行 ——
  //         孤儿录音(Recording.MeetingId 为 NULL, 散会与再入会之间那几十秒起的那一路)按
  //         "房间最新一场"判权会把本人那场的录音算到后来那个空场次头上, 当场把人锁在自己的
  //         录音外面。带了 atMs 就改按"哪一场的时间窗罩得住这条录音"选场, 且优先本人有权的那场
  //         (与纪要详情画这条录音用的同一条谓词)。入会路径不传, 行为逐字不变。见 store 注释。
  // 存在的理由: 入会时刻浏览器只有房间名, 而详情接口的钥匙是 Code/Minute.Id/Meeting.Id。
  // 让 token-service 用"房间名去列表里筛"来判准入, 就等于给列表再加一条按 room 开放的入口
  // —— 那正是本端点要避免的泄露面。vis 与列表/详情共用 minuteVisExpr, 口径只有一处。
  if (url.pathname === "/room-access" && req.method === "GET") {
    const room = qpStr(url, "room", 128);
    const midRaw = Number(url.searchParams.get("meetingId"));
    const meetingId = Number.isFinite(midRaw) && midRaw > 0 ? Math.floor(midRaw) : null;
    if (!room && !meetingId) return json(400, { error: "room is required" });
    return reply(await transcriptStore.getRoomAccess(room, {
      viewer: qpStr(url, "viewer", 128),
      viewerEmployeeId: qpStr(url, "viewerEmployeeId", 64),
      isAdmin: qpBool(url, "isAdmin"),
      meetingId,
      atMs: qpTs(url, "atMs"),
    }));
  }

  // ---- 6. 正文生成的抢占 / 回写 / 名单合并 ----
  //   POST /minute/:code/gen-claim      -> 200 {claimed,code,meetingId,attempts,currentStatus}
  //        claimed:false 也回 200(不是 409): 这里的"抢不到"是**预期内的让路** ——
  //        重复点击、或兜底扫描与即时触发撞车。回 4xx 会让调用方把它当故障重试,
  //        而重试的正是它刚让开的那个任务。真正的判别在 store 的单语句 UPDATE 里。
  //   POST /minute/:code/gen-result     body {ok?,content?,aiSummary?,keywords?,error?,note?}
  //        -> 200 {ok,code,genStatus,contentSource,applied}
  //        applied:false = 回写成功但正文没落进去(那篇是人工稿, 按产品口径不许覆盖)。
  //        必须把这个位显出来, 否则上游只能记一条"成功", 事后没人知道内容是谁的。
  //        note 是**成功时**写进 GenError 的留痕(降级稿的 partial-coverage): 那一列平时为空,
  //        只在"稿子能看但不完整"时才用上 —— 详情页的降级提示读的就是它。
  //   POST /minute/:code/merge-attendees -> 200 {ok,code,added,skipped,merged}
  //        把该场实际入会过的采集端并进门单(Source='joined'), 匿名值(user-827 等)跳过:
  //        门单是权限判定的基准集合, 漏一个真人的代价是他读不到自己参加的会。
  const minuteActMatch = url.pathname.match(/^\/minute\/([^/]+)\/(gen-claim|gen-result|merge-attendees)$/);
  if (minuteActMatch && req.method === "POST") {
    const code = pathSeg(minuteActMatch[1], 64);
    if (!code) return json(400, { error: "invalid minute code" });
    const act = minuteActMatch[2];
    if (act === "gen-claim") return reply(await transcriptStore.claimMinuteGen(code));
    if (act === "merge-attendees") return reply(await transcriptStore.mergeMinuteAttendeesFromParticipants(code));
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.finishMinuteGen(code, body));
  }

  //   PUT /minute/:code/attendees  body {add[], removeIds[], restoreIds[]}
  //        -> 200 {ok,code,added,removed,restored,hostProtected,revokedGrants,attendees,
  //                attendeeCount,excludedAttendees} | 400(加入行缺工号) | 404
  //        编辑出席名单(只增删)。"剔除"是把 Source 置成 excluded 而不是删行, 同时收回该人
  //        在这篇上的显式授权 —— 语义见 store 的 setMinuteAttendees / attendeeActive。
  //        **这里不做权限判定**: 本层只认内部 token, "谁能改"由 token-service 的
  //        attendeeEditPermissionOf 决定后转白名单进来。网关若自己放宽判据, 等于任何拿到
  //        内部 token 的服务都能改别人的名单; 反过来把判据写在这里也不会让调用方更诚实。
  const minuteAttMatch = url.pathname.match(/^\/minute\/([^/]+)\/attendees$/);
  if (minuteAttMatch && req.method === "PUT") {
    const code = pathSeg(minuteAttMatch[1], 64);
    if (!code) return json(400, { error: "invalid minute code" });
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.setMinuteAttendees(code, {
      add: Array.isArray(body.add) ? body.add : [],
      removeIds: Array.isArray(body.removeIds) ? body.removeIds : [],
      restoreIds: Array.isArray(body.restoreIds) ? body.restoreIds : [],
      // 留痕的 Actor: token-service 已按会话验明操作人, 透传给 store 写进 MinuteRevision
      operator: typeof body.operator === "string" ? body.operator.slice(0, 128) : null,
    }));
  }

  // ---- 7. 查阅申请: 列表 / 提交 / 审批 ----
  //   GET  /access-requests?status=pending|approved|rejected|cancelled&requester=&page&pageSize&viewer&isAdmin=1
  //          -> 200 {total,page,pageSize,items[](含 attendees: 审批判断要用的当场名单)}
  //   POST /access-requests  body {code, requester, reason}
  //          -> 200 {ok,id,minuteId,code,status,reused} (reused:true = 已有一笔待批, 不重复插)
  //   POST /access-requests/:id/decide  body {approver, decision:"approve"|"reject",
  //                                          comment?, grantee?, isAdmin?}
  //          -> 200 {ok,id,status,grantee,granted} | 403(无权批) | 404 | 409(已被别人批过)
  //   POST /access-requests/:id/withdraw body {actor}
  //          -> 200 {ok,id,withdrawn,minuteId,code} | 404(不存在/不是本人提的) | 409(已处理)
  // 撤回只认 body.actor(由 token-service 从验签身份带来), 申请人一律不接受前端自报 ——
  // 否则"撤回"就成了任何人删别人申请单的口子。状态码的取舍见 store 同名方法。
  // 409 而不是幂等的 200: 第二个审批人必须知道自己那一下没生效, 否则会以为自己的结论
  // 落了库(两个审批人隔着电话给出相反结论, 就是这一刻的事)。
  // 审批权在 store 的 decide 里**再判一次**(管理员/该会主持人/该场名单内), 与这里的列表
  // 过滤是两件事: 列表是"给你看的视图", 不是访问控制。只靠列表过滤的话, 任何人直接
  // POST /access-requests/123/decide 就能给自己授权。
  if (url.pathname === "/access-requests" && req.method === "GET") {
    return reply(await transcriptStore.listAccessRequests({
      status: qpStr(url, "status", 16),
      requester: qpStr(url, "requester", 128),
      viewer: qpStr(url, "viewer", 128),
      viewerEmployeeId: qpStr(url, "viewerEmployeeId", 64),
      isAdmin: qpBool(url, "isAdmin"),
      page: qpInt(url, "page", 1),
      pageSize: qpInt(url, "pageSize", 20, { max: 200 }),
    }));
  }
  // GET /access-request-stats -> 200 {pending,approved,rejected,total}
  // 全库状态计数, 不带 viewer 谓词(集团概览要的是"所有人的数据")。只回数字不回明细,
  // 单子本身仍要走上面那条向个人收敛的列表。
  if (url.pathname === "/access-request-stats" && req.method === "GET") {
    return reply(await transcriptStore.accessRequestStats());
  }
  if (url.pathname === "/access-requests" && req.method === "POST") {
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.createAccessRequest(body));
  }
  const arDecideMatch = url.pathname.match(/^\/access-requests\/(\d+)\/decide$/);
  if (arDecideMatch && req.method === "POST") {
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.decideAccessRequest({
      ...body,
      id: Number(arDecideMatch[1]),
    }));
  }
  const arWithdrawMatch = url.pathname.match(/^\/access-requests\/(\d+)\/withdraw$/);
  if (arWithdrawMatch && req.method === "POST") {
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.withdrawAccessRequest({
      ...body,
      id: Number(arWithdrawMatch[1]),
    }));
  }

  // ---- 8. 已放行的查阅权: 查询 / 直接发放 / 撤销 ----
  //   GET    /access-grants?code=SL-20261015-874d95e1   或   ?grantee=张三
  //            [&viewer=&viewerEmployeeId=&isAdmin=1] -> 200 {grants[](含 effective 与
  //            revocableByMe: 后者要认主持人, 所以必须把身份传进来)}
  //   POST   /access-grants  body {code,grantees[],operator,operatorEmployeeId,isAdmin,
  //            accessLevel,reason} -> 200 {ok,granted,grantees,accessLevel} | 403 | 404
  //   DELETE /access-grants?code=&grantee=&operator=[&operatorEmployeeId=&isAdmin=]
  //            -> 200 {ok,deleted,grant} | 403(撤不动) | 400 | 503
  // 谁能发/谁能撤两条**不是一样的集合**, 所以两处都把身份交给 store 自己判:
  //   发: 超管 ∨ 主持人 ∨ 活跃名单内(与审批权同批人)
  //   撤: 超管 ∨ 主持人 ∨ **这一行的发放人**(名单里的人不能撤别人发的)
  // 权限的收口在 SQL 的谓词里而不是本层, 与 /access-requests 那条 decide 同一取舍:
  // 内网服务谁都能直连, 本层的判断只是"给个说法", store 才是闸门。
  // GET 必须带一个过滤条件: 无条件的全量授权名单等于把"谁能读什么"整张地图交出去,
  // 而带 code / 带 grantee 这两种查询已经覆盖授权管理页与排障的全部真实用法。
  // 撤销用 query 而不是 body: DELETE 带 body 会被一部分代理/客户端静默丢掉, 届时
  // "撤销"点了没反应而界面显示成功 —— 权限体系里最坏的一类失败(看着生效, 权还在)。
  // deleted:false 也回 200: 撤销天然幂等, 对已经不存在的授权再点一次撤销不是错误。
  if (url.pathname === "/access-grants" && req.method === "GET") {
    const code = qpStr(url, "code", 64);
    const grantee = qpStr(url, "grantee", 128);
    if (!code && !grantee) return json(400, { error: "code or grantee is required" });
    return reply(await transcriptStore.listAccessGrants({
      code,
      grantee,
      viewer: qpStr(url, "viewer", 128),
      viewerEmployeeId: qpStr(url, "viewerEmployeeId", 64),
      isAdmin: qpBool(url, "isAdmin"),
    }));
  }
  // 直接发放(不经申请单)。用 POST 而非 PUT: 它可能新建行也可能提级现有行, 而幂等地
  // 重放同一次点击的语义("这批人现在都有 read")由 upsert 保证, 不必让调用方先查一次。
  if (url.pathname === "/access-grants" && req.method === "POST") {
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.grantAccessDirect(body));
  }
  if (url.pathname === "/access-grants" && req.method === "DELETE") {
    return reply(await transcriptStore.revokeAccessGrant({
      code: qpStr(url, "code", 64),
      grantee: qpStr(url, "grantee", 128),
      operator: qpStr(url, "operator", 128),
      operatorEmployeeId: qpStr(url, "operatorEmployeeId", 64),
      isAdmin: qpBool(url, "isAdmin"),
    }));
  }

  // ---- 8b. 个人通知收件箱(门户「消息中心」的数据源, 表见 ensureSchema 的 Notification) ----
  //   GET  /notifications?viewer=&viewerEmployeeId=&limit=
  //          -> 200 {items[],unseen}   unseen = 返回行里 SeenAt IS NULL 的条数
  //   POST /notifications/seen  body {viewer, viewerEmployeeId}
  //          -> 200 {ok,seen}          seen = 本次打上已读的行数
  //   DELETE /notifications/:id?viewer=&viewerEmployeeId=
  //          -> 200 {ok,deleted}       deleted=false = 不是自己的/本来就不在(幂等)
  // 与 access-requests 的可看范围不同: 通知**只能看自己的**, viewer/employeeId 由
  // token-service 从验签身份带来, 这里不再有管理员统管全量的分支 —— 收件箱是
  // 个人的, 管理员也没有翻别人收件箱的诉求。
  if (url.pathname === "/notifications" && req.method === "GET") {
    return reply(await transcriptStore.listNotifications({
      viewer: qpStr(url, "viewer", 128),
      viewerEmployeeId: qpStr(url, "viewerEmployeeId", 64),
      limit: qpInt(url, "limit", 20, { max: 50 }),
    }));
  }
  const notifDelMatch = url.pathname.match(/^\/notifications\/(\d+)$/);
  if (notifDelMatch && req.method === "DELETE") {
    return reply(await transcriptStore.deleteNotification({
      id: Number(notifDelMatch[1]),
      viewer: qpStr(url, "viewer", 128),
      viewerEmployeeId: qpStr(url, "viewerEmployeeId", 64),
    }));
  }
  if (url.pathname === "/notifications/seen" && req.method === "POST") {
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.seenNotifications({
      viewer: qpStr(url, "viewer", 128) || body.viewer,
      viewerEmployeeId: qpStr(url, "viewerEmployeeId", 64) || body.viewerEmployeeId,
    }));
  }
  // 写入口(会议邀请等业务事件): 调用方只有 token-service(内网直连, 无独立鉴权, 与
  // gwPlatform 同一信任模型)。rows 的字段口径与列宽见 sqlServerStore.createNotifications。
  if (url.pathname === "/notifications" && req.method === "POST") {
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.createNotifications(Array.isArray(body.rows) ? body.rows : []));
  }

  // ---- 9. 附件(只存元数据, 文件本体在 MinIO) ----
  //   POST   /attachments  body {code, fileName, objectKey, size?, contentType?, uploader?}
  //          -> 200 {ok,id,code,objectKey,fileName,createdAt} | 400 | 404(那一篇不存在) | 503
  //   GET    /attachments?code=   -> 200 {attachments[]}
  //   DELETE /attachments/:id     -> 200 {ok,deleted:false=那行本来不在,objectKey,fileName}
  //                                  或 404
  // 本服务不持对象存储凭据(口径同 Recording.FilePath), 所以这里只动元数据行:
  // 上传由调用方先经 egress-ctl 做, 成功了再来登记 —— 顺序反了会在页面上留下一条
  // 永远点不开的坏附件。删除同理, 先删行、再把响应里的 objectKey 交给 egress-ctl:
  // 行没了就再没地方查这个键, 所以它必须出现在响应里(这也是 deleted:false 时回 404 的
  // 原因 —— 没有键可交给下游, 不该让调用方以为有活要干)。
  if (url.pathname === "/attachments" && req.method === "POST") {
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.addAttachment(body));
  }
  if (url.pathname === "/attachments" && req.method === "GET") {
    return reply(await transcriptStore.listAttachments(qpStr(url, "code", 64)));
  }
  const attMatch = url.pathname.match(/^\/attachments\/(\d+)$/);
  if (attMatch && req.method === "DELETE") {
    // by=发起删除者(token-service 传 actor.viewer), 进修订留痕; 旧调用方不带它时留 NULL
    const r = await transcriptStore.deleteAttachment(Number(attMatch[1]), qpStr(url, "by", 128));
    if (r && r.ok && r.deleted === false) return json(404, { ...r, error: "attachment not found" });
    return reply(r);
  }

  // ---- 10. 跨纪要问答留痕(不挂在任何一场会上) ----
  //   POST /minute-qa  body {actor?, actorKnown?, question, answer, hitCodes?}
  //          -> 200 {ok,id,hitCount,createdAt} | 400 | 503
  //   GET  /minute-qa?limit=50  -> 200 {items[]}
  // 为什么要单独一张表: 全库检索的问题没有 MeetingId 可挂, 硬塞进 MeetingQa 会让
  // "该场问答"这个既有口径失真(历史抽屉里凭空多出几个没参加过的会的内容)。
  if (url.pathname === "/minute-qa" && req.method === "POST") {
    const body = await readBody();
    if (!body) return;
    return reply(await transcriptStore.appendMinuteQa(body));
  }
  if (url.pathname === "/minute-qa" && req.method === "GET") {
    return reply(await transcriptStore.listMinuteQa({ limit: qpInt(url, "limit", 50, { max: 500 }) }));
  }

  //   GET /qa-history?actor=张三&limit=4  -> 200 {items[]} | 400(缺 actor) | 503
  // "这个人提过哪些问题"的聚合口。actor 必须由 token-service 传验签后的身份 ——
  // 本服务无从判断谁是谁, 而这一条的整个语义就是"只回本人提过的", 少了 actor 就
  // 等于把全站问答正文开放成任何人可读, 所以缺参数是 400 而不是"不加过滤"。
  // limit 上限 20: 调用方是工作台的一张卡(要 4 条), 放开只会让人拿它去整库翻问答。
  if (url.pathname === "/qa-history" && req.method === "GET") {
    return reply(await transcriptStore.qaHistory({
      actor: qpStr(url, "actor", 128),
      employeeId: qpStr(url, "viewerEmployeeId", 64),
      isAdmin: qpBool(url, "isAdmin"),
      limit: qpInt(url, "limit", 4, { max: 20 }),
    }));
  }

  // ---- 11. 概览页聚合 ----
  //   GET /platform-stats (与 /minutes 同一套筛选与身份参数, 只是不分页)
  //          -> 200 {total,weekNew,pendingArchived,uncoded,avgDurationSec,
  //                  byCompany[],byCategory[],trend[6]{period,count}} | 503
  // trend 固定 6 个点(缺月由 store 在 JS 侧补 0): 画折线必须有等距点, 但"补 0"是展示
  // 口径不是数据口径 —— 让 SQL 去造连续月份要引入数字表, 只为了几个 0 不值得。
  if (url.pathname === "/platform-stats" && req.method === "GET") {
    return reply(await transcriptStore.platformStats(scopeOpts()));
  }

  // ---- 12. 字典表(建档表单的下拉数据源) ----
  //   GET /companies  -> 200 {companies[]}
  //   GET /categories -> 200 {categories[](含 codePrefix: 档案号中段的预览要用它)}
  // 不过权限: 公司名/类别名本身就是目录级信息, 而且新建档案时还没有 code,
  // 拿"这篇能不能读"去筛字典表是无从谈起的。
  if (url.pathname === "/companies" && req.method === "GET") {
    return reply(await transcriptStore.listCompanies());
  }
  if (url.pathname === "/categories" && req.method === "GET") {
    return reply(await transcriptStore.listCategories());
  }

  json(404, { error: "not found" });
});

const wss = new WebSocketServer({ noServer: true });
const transcriptWatchers = new Set();

/**
 * 客户端连接后第一条消息必须是 JSON 注册帧：
 * { link:"A", room, participant, track?, sampleRate, channels }
 * 之后消息为: 固定 256 字节 header + PCM payload
 */
// 二进制帧协议: 固定 256 字节 JSON header + PCM payload
// header: { link, room, participant, track, sampleRate, channels, bytesPerSample, seq }
// (客户端/测试端按此固定长度填充, 不再受短 header 截断影响)
const HEADER_SIZE = 256;

/**
 * 必须给每个连接挂 error 监听器。
 *
 * ws 把协议错误(畸形帧、超长头、非法 opcode 等)emit 成 socket 上的 "error" 事件;
 * EventEmitter 在没有监听器时会把 error 当作 uncaught exception 抛出 —— 那就是
 * **整个进程退出**, 不是"这条连接断掉"。后果: 任何人连上端口随手发一帧畸形数据,
 * 就能让全服务器所有会议的转写与字幕一起断, 是一个随手可得的 DoS。
 *
 * (实测复现: 一个 opcode=13 的裸帧即 RangeError: Invalid WebSocket frame, gateway 退出)
 *
 * 这里只记日志 + 关连接, 不重连也不计入任何指标: 协议错误是**对端的错**, 本端无从恢复。
 * 用 terminate() 而非 close(): 对端帧已经非法, 再走正常关闭握手只会再次撞上同一个坏帧。
 */
function guardSocketErrors(ws, label, req) {
  ws.on("error", (err) => {
    const ip = req.socket?.remoteAddress ?? "?";
    const code = err?.code ?? err?.constructor?.name ?? "Error";
    console.error(`[gateway] ${label} 连接异常, 断开该对端(不影响其他会议) ip=${ip} code=${code}: ${err?.message ?? err}`);
    try { ws.terminate(); } catch { /* 已断开: 正是要的效果 */ }
  });
}

wss.on("connection", (ws, req) => {
  guardSocketErrors(ws, "audio", req);
  let identity = null;
  // feedParticipant 异常日志的节流时刻(每连接独立, 避免一条坏链路刷屏)
  let lastFeedErrAt = 0;

  ws.on("message", (data, isBinary) => {
    if (!identity) {
      // 首帧 JSON 注册
      try {
        identity = JSON.parse(data.toString("utf8"));
        identity.link = identity.link === "B" ? "B" : "A";
        identity.room = identity.room || "room-0";
        identity.participant = identity.participant || "anon";
        identity.track = identity.track || `TR_${Date.now()}`;
        linkStats[identity.link].active = activeLinks[identity.link].size;
        activeLinks[identity.link].add(ws);
        console.log(
          `[gateway] link ${identity.link} REGISTER room=${identity.room} participant=${identity.participant} track=${identity.track} inputSampleRate=${identity.sampleRate ?? "?"} channels=${identity.channels ?? 1} bytesPerSample=${identity.bytesPerSample ?? 2} (ASR 归一化为 ${ASR_SAMPLE_RATE}Hz mono)`
        );
        // Phase 1-A: 链路A REGISTER 即建 ASR session(start_session 等首个 chunk 后送音频)
        // asrModel 由客户端注册帧携带(首页选择): SenseVoiceSmall / paraformer-zh-streaming
        // spkVoiceprint 同样由注册帧携带(会议级"声纹识别"开关, 房间元数据同步全员)
        if (identity.link === "A") {
          asrManager?.getOrCreate({
            room: identity.room,
            participant: identity.participant,
            asrModel: identity.asrModel,
            // 旧客户端不发该字段 -> undefined -> manager 沿用最近值; 不可写 === false
            // 强推 self, 否则重连注册会把已开的声纹静默关掉
            ...(identity.spkVoiceprint === undefined
              ? null : { spkVoiceprint: identity.spkVoiceprint === true }),
          });
          // Track 1: 记录参会者加入 + 房间链路A 连接计数(用于会议结束判定)
          // "除自己外的活人"取两个来源的较大值:
          //   - roomALinks: 此刻尚未含本次连接, 其值即"除自己外的活跃链路A 数" —— 但
          //     只覆盖开了转写的人;
          //   - 注册帧 peers: 前端从 LiveKit 房间读的其他参会者数, 覆盖没开转写的人。
          // lastEmptyAt: 该房间链路A 最近一次归零时刻 —— 单人会议没有 peers 时,
          // "几秒前才断过"本身就是重连证据。两者都是"会议正在进行中"的直接证据,
          // 压过宽限期的间接估计(见 _meetingForJoin)。
          // 方案一(空壳防护): 无活动证据时 markParticipantJoined 返回 null 不建场。
          // 先乐观置位"未建场"标记(结果未返回前就可能来首条音频, 防竞态), 结果非空
          // 再清除; 标记在首条真实音频落库(appendSegment forceNew)前生效, 拦截
          // "旧场超宽限必新建"的旧语义, 又不影响 REGISTER 自身的建/续场。
          roomMeetingAbsent.set(identity.room, true);
          transcriptStore.markParticipantJoined(
            identity.room,
            identity.participant,
            undefined,
            {
              peersAlive: Math.max(roomALinks.get(identity.room) ?? 0, Number(identity.peers) || 0),
              lastEmptyAt: roomLastEmptyAt.get(identity.room) ?? null,
            }
          ).then((meetingId) => {
            if (meetingId != null) roomMeetingAbsent.delete(identity.room);
          }).catch(() => {});
          roomALinks.set(identity.room, (roomALinks.get(identity.room) ?? 0) + 1);
        }
      } catch {
        ws.close(1008, "invalid identity frame");
      }
      return;
    }

    // 文本控制帧(注册完成后):
    //   { type:"set_model", asrModel }         -> 以新模型重建该参与者 session
    //   { type:"set_voiceprint", enabled }     -> 开关声纹识别(同样重建 session, 见 manager)
    if (!isBinary) {
      try {
        const ctrl = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
        if (ctrl?.type === "set_model" && identity?.link === "A" && ctrl.asrModel) {
          console.log(`[gateway] set_model room=${identity.room} participant=${identity.participant} -> ${ctrl.asrModel}`);
          asrManager?.getOrCreate({
            room: identity.room,
            participant: identity.participant,
            asrModel: ctrl.asrModel,
          });
        }
        if (ctrl?.type === "set_voiceprint" && identity?.link === "A") {
          const on = ctrl.enabled === true;
          console.log(`[gateway] set_voiceprint room=${identity.room} participant=${identity.participant} -> ${on}`);
          asrManager?.getOrCreate({
            room: identity.room,
            participant: identity.participant,
            spkVoiceprint: on,
          });
        }
      } catch { /* 非 JSON 的杂帧忽略 */ }
      return;
    }

    // 二进制帧：固定 HEADER_SIZE 字节 header JSON + PCM payload
    if (Buffer.isBuffer(data) && data.length > HEADER_SIZE) {
      const headerRaw = data.subarray(0, HEADER_SIZE).toString("utf8").replace(/\0+$/, "").trim();
      let header;
      try {
        header = JSON.parse(headerRaw);
      } catch {
        header = {};
      }
      const pcm = data.subarray(HEADER_SIZE);
      // 整条音频处理链必须有兜底: guardSocketErrors 的注释把"未捕获异常打死于进程"
      // 定性成随手可得的 DoS(opcode=13 裸帧曾让整进程退出), 但那只挡住了 WS 层自己抛的
      // 错。归一化/门控/ASR 转发在 message 回调里同步抛出同样会逸出到 EventEmitter
      // —— 那正是"一帧脏数据打断全服务器所有会议"的形状。
      // 刻意只跳过这一帧而不关连接: 处理链的异常几乎都源自本帧内容, 后续帧大概率正常,
      // 断开反而把一次可恢复的异常放大成一次重连(重连期间的语音永久丢失)。
      try {
        feedParticipant({
          link: identity.link,
          room: identity.room,
          participant: header.participant || identity.participant,
          track: header.track || identity.track,
          sampleRate: header.sampleRate,
          channels: header.channels,
          bytesPerSample: header.bytesPerSample,
        }, pcm);
      } catch (err) {
        const now = Date.now();
        if (now - (lastFeedErrAt ?? 0) > 5000) {
          lastFeedErrAt = now;
          console.error(`[gateway] feedParticipant 异常(已丢弃该帧) room=${identity.room} participant=${identity.participant}: ${err?.stack ?? err}`);
        }
      }
    }
  });

  ws.on("close", () => {
    if (identity) {
      activeLinks[identity.link].delete(ws);
      linkStats[identity.link].active = activeLinks[identity.link].size;
      // Phase 1-A: 链路A 连接断开 -> 结束对应 ASR session(等 final 结果推完)
      if (identity.link === "A") {
        asrManager?.endParticipant(identity.room, identity.participant);
        // Track 1: 参会者离开; 房间链路A 清空则会议结束
        transcriptStore.markParticipantLeft(identity.room, identity.participant);
        const left = (roomALinks.get(identity.room) ?? 1) - 1;
        if (left <= 0) {
          roomALinks.delete(identity.room);
          // 打点"归零时刻": 宽限期内重连(刷新/网络抖动)时作为"会议正在进行中"的证据,
          // 防止安静超宽限后的刷新被误开新场次(见 roomLastEmptyAt 定义)
          roomLastEmptyAt.set(identity.room, Date.now());
          transcriptStore.endMeeting(identity.room);
          console.log(`[persist] meeting ended room=${identity.room}`);
          // 音频资产收尾: 这一路录制(RoomCompositeEgress)绑在房间上, 而房间还要等
          // empty_timeout 才销毁 —— 不在此刻主动停, 它就会被销毁动作中止、文件不落盘。
          // 「结束全员会议」有 token-service 那份 stop-all 兜着, 而「主持人点结束会议/全员
          // 关页面」这条最常见的路径后端收不到任何请求, 只有这里够得着(内含重连宽限期)。
          recordingFinalize.onMeetingEnded(identity.room);
          // 收尾摘要: 把最后不足一个阈值的尾巴也摘掉(会议尾声往往正是敲定决议的段落)。
          // 刻意**只**挂在这里, 不挂到启动时的孤儿场次对账循环 —— 那会在进程一起来就为
          // 一堆陈年会议打 LLM, 既贵又像"没人碰它它自己动了"的诡异行为。
          rollingSummary.flushMeeting(identity.room);
          // 正文生成与收尾摘要同挂此处(同一时刻"这场会真的说完了")。两者互不依赖:
          // 摘要摘的是会中增量、正文读的是一次性转写全量, 谁失败都不影响对方重试。
          // 但正文比录音更怕"判早了": 归零只说明"没人开着转写且没静音了", 而静音也会让它归零
          // —— 故这一路走宽限期(grace), 真散会会再走一次归零重新排单, 让路不丢东西。
          minuteGenerate.onMeetingEnded(identity.room, null, "linkA-empty", { grace: true });
        } else {
          roomALinks.set(identity.room, left);
        }
      }
    }
  });

  // 若该连接是 transcript 订阅者（query ?subscribe=1）
  // 订阅时可带 ?room=<name>: 广播按该房间过滤, 避免跨房间串字(见 broadcastTranscript)。
  // 不带 room 的订阅者(旧客户端/健康检查)收全部房间 —— 向后兼容。
  if (new URL(req.url, `http://${req.headers.host}`).searchParams.get("subscribe") === "1") {
    const subRoom = new URL(req.url, `http://${req.headers.host}`).searchParams.get("room") || "";
    transcriptWatchers.add({ ws, room: subRoom });
    console.log(`[gateway] subscribe +1 (watchers=${transcriptWatchers.size}) url=${req.url}`);
    ws.on("close", () => {
      for (const w of transcriptWatchers) if (w.ws === ws) transcriptWatchers.delete(w);
      console.log(`[gateway] subscribe -1 (watchers=${transcriptWatchers.size})`);
    });
  }
});

/**
 * 向一个订阅者发送一条广播消息, 并做两件事:
 *   1) 背压: 发送缓冲超限时直接丢弃该条(而不是继续堆进 Node 的 socket 缓冲)。
 *      字幕订阅者里包含 plain-frontend 这类跨机转发, 对端慢/卡在公网上时
 *      bufferedAmount 会持续增长; 逐条堆积 = 网关内存无界上涨, 且"终于发出去"的
 *      是一堆几分钟前的旧字幕, 对用户毫无价值。丢掉比堆堆更有用。
 *   2) 隔离: 单个 send 抛错绝不能中断整轮广播 —— 否则一个坏订阅者能让同房间
 *      所有人一起收不到这条字幕。
 *
 * @returns {boolean} 是否真的发出去了(计入日志的 sent 计数)
 */
const SEND_BUFFER_LIMIT = Number(process.env.TRANSPORT_BUFFER_LIMIT_BYTES ?? 1024 * 1024);
function safeSend(ws, msg) {
  if (ws.readyState !== 1) return false;
  if ((ws.bufferedAmount ?? 0) > SEND_BUFFER_LIMIT) {
    // 刻意不 close: 订阅通道断了前端会退避重连, 但"暂时丢几条字幕"不该升级成
    // 整个面板重连(重连期间字幕一条都收不到, 反而更糟)。
    if (ws._backpressureLogged !== true) {
      ws._backpressureLogged = true;
      console.warn(`[gateway] 订阅者发送缓冲超限(${ws.bufferedAmount}B > ${SEND_BUFFER_LIMIT}B), 开始丢弃其字幕`);
    }
    return false;
  }
  ws._backpressureLogged = false;
  try {
    ws.send(msg);
    return true;
  } catch (err) {
    console.warn(`[gateway] 订阅者 send 失败(已跳过该订阅者): ${err?.message ?? err}`);
    return false;
  }
}

function broadcastTranscript(seg) {
  const msg = JSON.stringify({ type: "transcript", ...seg });
  let n = 0;
  for (const w of transcriptWatchers) {
    // 房间级过滤: 订阅时带 ?room 的只收该房间; 不带(旧客户端)收全部。
    // 否则 A 房间的字幕会串到 B 房间的订阅者 —— 多人同时开多个会时, 各自面板
    // 会混进别的会的发言(本次 wangdi 切房后旧房仍出他字幕即此)。
    if (w.room && w.room !== seg.room) continue;
    if (safeSend(w.ws, msg)) n++;
  }
  const lat = seg.latencyMs != null ? ` | latency=${seg.latencyMs}ms` : "";
  console.log(`[transcript] [${seg.link}] ${seg.participant}: ${seg.text}${lat} (sent=${n}/${transcriptWatchers.size})`);

  // ---- Track 1: 只持久化 final(partial 是实时预览, 会被 final 覆盖) ----
  if (seg.kind === "final") {
    // 方案一: REGISTER 无活动证据未建场时, 首条真实音频 forceNew 兜底建场(见
    // _meetingForAppend); 场次一旦落定(meetingId 非空)即清除标记, 后续音频正常归属。
    const forceNew = roomMeetingAbsent.get(seg.room) === true;
    transcriptStore.appendSegment(seg, { forceNew }).then((row) => {
      if (row?.meetingId != null) roomMeetingAbsent.delete(seg.room);
      console.log(`[persist] ${seg.room} #${row.id} speaker=${row.speaker} over=${row.speakerOverridden ? 1 : 0} "${seg.text}"`);
      // 滚动摘要的判定挂在落库之后: 只有"这条真的进了库"才配拿去做摘要。
      // 刻意不 await(且 maybeFire 内部吞掉一切异常) —— 摘要慢到超时、token-service
      // 整个挂了, 都不该让已经识别出来的字幕晚一毫秒出现在用户面前。
      rollingSummary.maybeFire(row);
    }).catch((err) => {
      console.log(`[persist] ERROR ${err.message}`);
    });
  }
}

// 非 transcript 的 ASR 状态事件(如 capacity_exceeded / session_failed), 同样广播给订阅者
function broadcastStatus(evt) {
  const msg = JSON.stringify(evt);
  let n = 0;
  for (const w of transcriptWatchers) {
    if (w.room && w.room !== evt.room) continue;
    if (safeSend(w.ws, msg)) n++;
  }
  console.log(`[asr_status] ${evt.status}${evt.participant ? ` ${evt.participant}` : ""} (sent=${n}/${transcriptWatchers.size})`);
}

// ---- 链路B: Track Egress 接收端 (/ws/egress) ----
// LiveKit 官方 Track Egress 会把 per-track PCM (pcm_s16le) 实时推送到该端点。
// 通过 query ?room=&participant=&track= 标识来源。
// 使用 egressSink 模块的接收端，与链路A共用同一 feedParticipant / linkStats。
const egressWss = attachEgressSink(null, { feedParticipant, linkStats, activeLinks });
// 用显式 upgrade 分发两个 WS 路径
httpServer.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  // 内部鉴权: WS 无法自定义握手头(egress 容器直连), 故同时接受 query token。
  // 未通过时回 401 而非静默销毁: 客户端据此区分"永久鉴权失败"与网络抖动, 不做无谓重连。
  // 注意 upgrade 事件只有 (req, socket, head), 没有 res 对象, 需手写响应报文。
  if (!internalOk(req, url)) {
    console.warn(`[auth] 拒绝未授权 WS ${pathname} from ${req.socket.remoteAddress}`);
    socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nunauthorized");
    return;
  }
  if (pathname === "/ws/audio") {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  } else if (pathname === "/ws/egress") {
    egressWss.handleUpgrade(req, socket, head, (ws) => egressWss.emit("connection", ws, req));
  } else {
    socket.destroy();
  }
});

httpServer.listen(PORT, () => {
  console.log(`[audio-gateway] listening on http://localhost:${PORT} (ASR sampleRate=${ASR_SAMPLE_RATE})`);
  console.log(
    AUTH_ENABLED
      ? "[auth] 内部鉴权: 开 (INTERNAL_TOKEN 已配置; /health 除外)"
      : "[auth] ⚠ 内部鉴权: 关 (未设置 INTERNAL_TOKEN) — 本端口任何人可读全量转写, 生产必须配置"
  );
  console.log(`[audio-gateway] transcript store: ${DB_ENABLED ? "mssql" : "memory"}`);
  console.log(`[audio-gateway] ASR(Phase 1-A): enabled=${ASR_ENABLED} url=${ASR_URL} chunkSamples=${ASR_CHUNK_SAMPLES} maxSessions=${ASR_MAX_SESSIONS}`);
  console.log(`  ws path : /ws/audio        (链路A/订阅)`);
  console.log(`  ws path : /ws/egress       (链路B Track Egress)`);
  // 启动对账: 进程重启后库里残留的 active 场次连接必然已断, 结束它们,
  // 避免同名房间再次入会时"续"到上一次会话、问答上下文混入往期内容。
  transcriptStore.reconcileOrphanMeetings?.().then((n) => {
    if (n) console.log(`[persist] reconciled ${n} orphan active meeting(s) on boot`);
  });

  // 运行期对账(5min): 兜底"没走 close 钩子的孤儿场次"—— 例如客户端网络直接消失时
  // TCP 半开、close 事件迟迟不来。候选 = active 且最后活动(转写∪聊天)空闲超 10min;
  // 但 roomALinks 里有活跃链路A 的房间是本进程正在服务的会议, 必须跳过
  // (纯录音不开转写的长会议没有转写落库, 只看空闲会误杀)。
  // v2.26.5 补第二道闸: 问 token-service 房内是否还有真人(presenceRoomHasHumans)。
  // 链路A 只覆盖"开了转写且给了麦"的人 —— 全员静音/纯聊天的在线会在这里同样是隐形的,
  // 10 分钟一到就被结掉**并触发纪要生成**(会没散, 纪要先出来了)。
  setInterval(async () => {
    try {
      const stale = await transcriptStore.findStaleActiveMeetings?.(600);
      for (const m of stale ?? []) {
        if (roomALinks.get(m.roomName)) continue;
        if (await presenceRoomHasHumans(m.roomName)) {
          console.log(`[persist] 运行期对账: 跳过 #${m.id} room=${m.roomName} (房内有人或人场未知, 宁漏勿误杀)`);
          continue;
        }
        if (await transcriptStore.endMeetingById?.(m.id)) {
          console.log(`[persist] 运行期对账: 结束孤儿场次 #${m.id} room=${m.roomName}`);
          // 对账结掉的场次同样是"散会", 不触发就会出现"客户端网络直接消失的那几场永远没有
          // 正文"。真正的重复投递由 in-flight 去重与下游 claim 兜住, 这里宁多勿漏。
          minuteGenerate.onMeetingEnded(m.roomName, m.id, "stale-reconcile");
          // 同理收尾录制: 上面 `roomALinks.get(m.roomName) continue` 已经排除了"会还在开",
          // 故这里不必再等宽限期, 直接发。漏掉的下场与 close 钩子那条一样 —— egress 被
          // 房间销毁中止, 整场录音没了。
          recordingFinalize.finalizeNow(m.roomName);
        }
      }
    } catch (e) {
      console.error(`[persist] 运行期对账失败: ${e.message}`);
    }
  }, 5 * 60_000).unref();

  // 审计日志保留策略: 启动即清一次 + 每 AUDIT_PURGE_INTERVAL_MS 一轮。
  // 启动就清是因为进程可能长期不重启, 只靠定时器等第一轮要等到天亮;
  // 而"清得比写慢"就是这张表无限增长的成因。
  purgeAuditNow("boot");
  setInterval(() => purgeAuditNow("timer"), AUDIT_PURGE_INTERVAL_MS).unref();

  // 进程内状态回收(见 sweepIdleState): 与审计保留策略同因 —— 网关常年不重启,
  // 只增不删的 Map 就是确定性泄漏。周期取回收阈值的 1/5, 保证"离场 5~10 分钟"
  // 之间一定被清到, 又不必为每个空闲条目单独挂定时器。
  setInterval(sweepIdleState, 60_000).unref();

  // 正文生成的兜底扫描: 启动即跑一次 + 每 MINUTE_GEN_SCAN_INTERVAL_MS 一轮(与审计保留同法)。
  // 启动就跑是必要的: 上一次进程存活期间散掉的会, 它的即时触发可能随进程一起没了(投递是
  // fire-and-forget, 没有任何地方记账), 重启后没人会再替它投一次 —— 少了这一轮, 那几篇就
  // 永久停在 pending, 而界面上与"还没散会"长得一模一样。
  // 上面那处启动对账(reconcileOrphanMeetings)刻意**不**另挂即时触发: 它一次可能结掉几十场
  // 陈年会议, 挨个投就是"进程一起来先打几十轮 LLM"; 交给这里按 olderThanSec / limit /
  // 并发额度慢慢补, 代价只是那几篇晚几分钟。
  // 两条兜底扫描**共用同一个 tick、且串着跑**: 先摘要、后正文。
  // 为什么必须有先后: 滚动摘要是正文生成的素材之一(compileMinuteInput 的 summaryBlock),
  // 同一场既欠摘要又待出稿时, 先投正文等于用"缺一块素材"的输入生成一篇纪要 —— 而它生成完
  // 就不会再有人替它补。scanOnce 因此把"本轮真的补摘成功"的场次回传过来, 正文那侧对它们
  // 让路一轮(代价只是晚 5 分钟, 且只在摘要确实补齐时才让)。
  // 为什么共用一个周期: 拆开各配一个 interval 看着更灵活, 但两条链路一旦错开周期,
  // "摘要刚补好"与"正文正要投"就不再发生在同一轮里, 上面那个让路机制会退化成一封永远
  // 送不到的信。所以这里刻意不给 ROLLING_SUMMARY_SCAN_INTERVAL_MS —— 一个不能独立生效的
  // 开关比没有开关更坏。
  const scanBoth = async (trigger) => {
    const refreshed = await rollingSummary.scanOnce(trigger);
    minuteGenerate.scanOnce(trigger, { deferMeetings: refreshed });
  };
  scanBoth("boot");
  setInterval(() => void scanBoth("timer"), MINUTE_GEN_SCAN_INTERVAL_MS).unref();
  console.log(
    AUDIT_RETENTION_DAYS > 0
      ? `[audit] 保留策略: ${AUDIT_RETENTION_DAYS} 天 (每 ${Math.round(AUDIT_PURGE_INTERVAL_MS / 3600000)}h 清理一次)`
      : "[audit] ⚠ 保留策略: 永久保留 (AUDIT_RETENTION_DAYS=0) — 含身份与 IP 的流水不过期, 生产建议设上限"
  );
  // 触发器关着必须是"看得出来为什么关着": 只写"关"会让线上排查从"没生成"一路猜到手。
  console.log(
    minuteGenerate.enabled
      ? `[minute-gen] 正文生成触发器: 开 (投递超时 ${minuteGenerate.timeoutMs}ms; 兜底每 ` +
          `${Math.round(MINUTE_GEN_SCAN_INTERVAL_MS / 1000)}s 一轮, 每轮最多 ${minuteGenerate.scanLimit} 篇、` +
          `并发 ${minuteGenerate.concurrency}、散会 ${minuteGenerate.scanOlderThanSec}s 内让给即时触发; ` +
          `熔断 GenAttempts>=${minuteGenerate.maxAttempts}; ` +
          `归零后等 ${minuteGenerate.graceMs}ms 复核会是否真散; ` +
          `定稿后新增 >=${minuteGenerate.regenMinSegs} 段则自动重生成` +
          `${minuteGenerate.regenMinSegs > 0 ? "" : "(已关闭)"}; ` +
          `归属判定 ${minuteGenerate.ownerId ? `开(本部署=${minuteGenerate.ownerId})` : "关(未配 GATEWAY_ID, 不过滤)"})`
      : "[minute-gen] ⚠ 正文生成触发器: 关 (需同时配 TOKEN_SERVICE_HTTP 与 DB_ENABLED=true; " +
          "关着则散会后不会自动生成正文, 只能靠平台上的「重新生成」按钮)"
  );
  // 补偿扫描同样要把"额度"打在启动日志里: 它平时一言不发(没欠账就什么都不做), 出问题时
  // 唯一能核对的就是这几个数配成了什么 —— 排查"这场会的摘要怎么一直不补"不该靠猜环境变量。
  console.log(
    rollingSummary.enabled
      ? `[rolling-summary] 摘要补偿扫描: 开 (随正文兜底同一个 tick; 每轮最多 ${rollingSummary.scanLimit} 场、` +
          `并发 ${rollingSummary.scanConcurrency}、欠账 >=${rollingSummary.minLagSegs} 条才补、` +
          `散会 ${rollingSummary.scanOlderThanSec}s 内让给收尾、只碰最近 ${rollingSummary.withinDays} 天; ` +
          `连败 ${rollingSummary.maxAttempts} 轮熔断一天)`
      : "[rolling-summary] ⚠ 摘要补偿扫描: 关 (需配 TOKEN_SERVICE_HTTP; 关着则摘失败的轮次无人重试, " +
          "长会的问答会静默退化成只看最近尾巴)"
  );
});

// ---- 优雅关闭 ----
// 顺序有讲究, 且**不能**直接 await httpServer.close():
// 升级成 WebSocket 的 socket 不算在途请求, 只要还有一个客户端连着, close() 的回调
// 就永远不触发 —— 卡在这一步会让后面所有收尾(关 WS / 关 ASR / 落库)全被跳过。
// 所以: 先只「停止监听」(close() 本身立即返回), 再逐个断开, 最后才等它真正关掉。
//   1) 停监听 + 断开空闲 HTTP 长连接(keep-alive), 不再放新请求进来;
//   2) 给两个 WS 服务的所有对端发 1001, 让它们立刻重连到别处而不是等心跳超时;
//   3) 关 ASR 会话: 每个 session 背后是一条到 asr-service 的 WS, 显式 end() 让
//      对端立刻收到 end_session 并释放它的并发名额(否则要等它自己的超时);
//   4) 最后关 DB 连接池 —— 必须放最后: 转写落库是 appendSegment().then() 的 fire-and-forget,
//      池子提前关会把在途的 final 截断丢字。
installShutdown("audio-gateway", async () => {
  let listening;
  await runSteps([
    [
      "http listen",
      () => {
        httpServer.closeIdleConnections?.();
        listening = new Promise((r) => httpServer.close(r));
      },
    ],
    ["ws clients", () => { for (const c of wss.clients) c.close(1001, "server shutting down"); }],
    ["egress ws clients", () => { for (const c of egressWss.clients) c.close(1001, "server shutting down"); }],
    ["ws servers", () => Promise.all([new Promise((r) => wss.close(r)), new Promise((r) => egressWss.close(r))])],
    ["asr sessions", () => asrManager?.closeAll?.()],
    ["transcript store", () => transcriptStore.close?.()],
    // 此时 upgrade socket 已全部断开, 这一步才会真的 resolve
    ["http server", () => listening],
  ]);
}, 10_000);

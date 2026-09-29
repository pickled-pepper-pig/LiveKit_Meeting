// livikit_meeting Phase 0 - Token Service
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
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { installShutdown, runSteps } from "../../../shared/shutdown.mjs";
import {
  buildChunks,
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
// 向 gateway 一次最多要多少条尾巴。与预算解耦: 预算决定实际用多少, 这个值只封顶传输量。
const QA_TAIL_SEGS = Number(process.env.QA_TAIL_SEGS ?? 400);
// 按发言人过滤时向 gateway 索取的尾巴上限(=gateway 的硬上限): 单人条数远小于全场,
// 放宽它才能让"观点总结某人"基于其**全部**发言(而非最后 400 条), 从 0 起取时尤其需要。
const QA_SPEAKER_TAIL_SEGS = Number(process.env.QA_SPEAKER_TAIL_SEGS ?? 2000);
// map-reduce 的 map 步最多压多少个片段。超限即放弃压缩、退回"只用摘要 + 最近原文"并如实
// 标注范围 —— 不设上限的话, 一场五小时的会能排二十几次串行 LLM 调用, 问答会等到用户放弃
// 且费用随会议时长线性膨胀(那已经不是"问答", 是后台批处理该做的事)。
const QA_MAX_COMPILES = Number(process.env.QA_MAX_COMPILES ?? 6);

// audio-gateway HTTP(转写持久化查询); 前端跨端口不可直连, 统一经本服务代理
const GATEWAY_HTTP = (process.env.GATEWAY_HTTP ?? "http://localhost:18882").replace(/\/$/, "");
// egress-ctl HTTP(录制控制/录制列表); 同样经本服务代理, 并在启停接口上做主持人校验
const EGRESS_CTL_HTTP = (process.env.EGRESS_CTL_HTTP ?? "http://localhost:18889").replace(/\/$/, "");
// 返回给前端的最大历史条数(与问答上下文窗口一致量级)
const HISTORY_MAX = Number(process.env.HISTORY_MAX ?? 500);

const PORT = Number(process.env.TOKEN_SERVICE_PORT ?? 18890); // 18881 留给 LiveKit RTC TCP

// ---- P1: 门户身份票(qiankun 嵌入模式)的兑换配置 ----
// 门户(qiankun 主应用)把用户送进本系统的 iframe 时, 首载 URL 带 ?ticket=<一次性票>。
// 前端把票转交本端点, 由本端点携 appSecret 找门户后端兑换成 PortalIdentity 快照回给前端
// —— secret 只在本服务端, 前端/浏览器永远摸不到门户登录态(协议: qiankun 仓库
// docs/subapp-identity.md; 接入指南: docs/subapp-integration-identity.md)。
// 三项全配才启用; 缺任一项 = 端点 503(fail-closed), 与 AUDIT_VIEW_TOKEN 同一口径。
// PORTAL_EXCHANGE_URL 是门户后端兑换端点的**完整 URL**(含 /prod-api 前缀)。
const PORTAL_EXCHANGE_URL = (process.env.PORTAL_EXCHANGE_URL ?? "").trim();
// PORTAL_APP_KEY 取的是门户那一侧的**入口标识**(portal_menu 分组行的 entry_id, 门户按它签票),
// 不是应用标识 meeting —— 门户 2026-09-29 把会议纪要的入口号从 meeting-sys 改成了 meeting_summary,
// 两边必须逐字相同, 否则兑换一律被拒("应用未注册或未启用"), 嵌入模式静默退化成匿名态。
// 故意**不给默认值**: 配了错号的表现是 401「未注册」, 没配的表现是下面那句 503「未配置」——
// 让报错和真实原因对齐, 比兜一个可能过期的号更好排查。
// 值写在 backend/token-service/.env（compose 的 env_file 会先读仓库根 .env 再读这份, 后者优先）。
const PORTAL_APP_KEY = (process.env.PORTAL_APP_KEY ?? "").trim();
const PORTAL_APP_SECRET = (process.env.PORTAL_APP_SECRET ?? "").trim();
// ---- 兑换端点的来源校验白名单(接入方硬约束, 门户文档 §5) ----
// 门户 2026-09-28 起把各家入口登记为**免凭证**: 兑换只认 appKey + 票, 多带的
// X-App-Secret 被忽略。于是本端点唯一还能区分"自家前端 vs 内网任意调用方"的信号,
// 只剩浏览器必然携带的 Origin(缺失时退到 Referer 的源)。漏了这道校验的后果是
// "谁捡到一张泄漏的票, POST 到本端口就能换出那个用户的身份档案" —— 而票会出现在
// iframe 首载 URL 里, 泄漏面比想象中大(日志、误粘贴、第三方脚本读 location.search)。
// 取值 = 用户实际访问本系统用的 scheme://host(页面与 /api 同源, 经 plain-frontend 反代):
//   9444 是门户 iframe 用的地址, 18443 是直连生产入口, 18080 是本机/服务器自测。
// 换对外域名改这个环境变量即可, 不必动代码。
// 刻意不拿 Host 头比对: 反代把 host 改写成了 localhost:18890(见 plain-frontend.cjs), 比了恒假。
// 用 `||` 而非 `??`: 把变量配成空串= 用内置默认, 不是"关掉校验"—— 白名单为空会让
// 每一次兑换都静默 403, 而症状只是"用户名没自动填", 极难归因到配置。
const PORTAL_IDENTITY_ORIGINS = (
  (process.env.PORTAL_IDENTITY_ORIGINS ?? "").trim()
  || "https://192.168.65.25:9444,https://dify.silan.com:18443,http://localhost:18080,http://127.0.0.1:18080"
)
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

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
};

function gwFetch(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (INTERNAL_TOKEN) headers[AUTH_HEADER] = INTERNAL_TOKEN;
  // 只统计**网络级**失败(连不上/超时/TLS), 不含 HTTP 4xx/5xx —— 后者由各接口自己的
  // outcome 指标与日志承担。这一条专门盯"gateway 进程活着但一次都调不通"这类故障:
  // 它在 /health 上完全看不出来, 只在用户侧表现为"历史/审计永远转圈"。
  const target = url.includes(":18889") ? "egress" : "gateway";
  return fetch(url, { ...opts, headers }).catch((err) => {
    counter("livikit_token_upstream_errors_total", {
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
  gwFetch(`${GATEWAY_HTTP}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(e),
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
}

// ---- Phase 5: 审计日志查看口令 ----
// 为什么不是"验 join token + 身份白名单": 本服务的 /api/token 本身无鉴权(任何人都能
// 为任意 identity 签一枚合法令牌), 用它当访问凭证等于没有门槛 —— 攻击者自签一枚就绕过。
// 唯一诚实的做法是先假定本服务在 SSO(Phase 5-B)之前没有可信身份, 改用一个独立的共享口令。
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
 * 给浏览器读"的入站端点 —— 面向浏览器的 /api/token 等接口全都零鉴权(门槛只是"知道
 * 房间名")。若 /metrics 也跟着零鉴权, 任何摸到 :18890 的人都能看到问答量、LLM 失败率、
 * 有多少会议在录。敏感度与 gateway 的 /metrics 同级, 故同样放在鉴权之后。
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
// 明文 ws serverUrl (免 CA 隧道客户端): 请求带 X-Livekit-Insecure: 1 时返回
const LIVEKIT_INSECURE_URL =
  process.env.LIVEKIT_INSECURE_URL || "ws://192.0.36.195:18880";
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

/** 取 LiveKit 房间 metadata(解析失败按空对象); 房间不存在返回 null */
async function readRoomMeta(rsc, room) {
  const rooms = await rsc.listRooms([room]);
  if (!rooms.length) return null;
  try { return JSON.parse(rooms[0].metadata || "{}"); } catch { return {}; }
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
 * 录制已改为"每人一路", 同一房间可能同时有多路, 故走 stop-all 一次停干净
 * (原先的 /api/recording/stop 只停该房间任意一路, 会漏掉其余人的录音)。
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
  // 有 livikit_rooms / livikit_participants / livikit_store_segments_total; 在这里重复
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

    gauge("livikit_token_service_up", "Always 1 when this service serves metrics.", 1);
    gauge("livikit_token_service_uptime_seconds", "Process uptime.", process.uptime());
    gauge("livikit_token_service_process_resident_bytes", "Resident set size.", mem.rss);
    gauge("livikit_token_service_heap_used_bytes", "V8 heap currently in use.", mem.heapUsed);

    // 配置开关(0/1): 部署后据此确认功能是否启用, 不必去翻日志或猜 .env。
    // 只报"有没有配", 永不报配了什么 —— 值本身是机密。
    gauge("livikit_token_llm_configured", "1 when LLM_API_KEY is set (qa can run).", LLM_API_KEY ? 1 : 0);
    gauge("livikit_token_audit_view_enabled", "1 when AUDIT_VIEW_TOKEN is set (audit query enabled).", AUDIT_VIEW_TOKEN ? 1 : 0);
    gauge("livikit_token_internal_auth", "1 when INTERNAL_TOKEN is set (/metrics requires it).", INTERNAL_TOKEN ? 1 : 0);
    gauge("livikit_token_cors_restricted", "1 when ALLOWED_ORIGINS is non-empty.", ALLOWED_ORIGINS.length > 0 ? 1 : 0);

    // "最近一次入会"距今多久, 而不是"现在有几场会"。本服务是无状态的转发方,
    // 只有经手令牌签发时才看见会议 —— 用时间差表达活跃度, 既不需要维护房间集合
    // (那会是个无界 Map 且永远不知道什么时候该清), 又能直接写告警规则
    // (超过 N 小时无人入会 = 这套系统大概没在用)。从未发生过时是 0, 由看板自行判读。
    gauge(
      "livikit_token_last_join_timestamp_seconds",
      "Unix time of the most recent successful join-token issue (0 = never).",
      metrics.lastJoinAt ? metrics.lastJoinAt / 1000 : 0
    );
    gauge(
      "livikit_token_last_llm_timestamp_seconds",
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
        counter("livikit_token_requests_total", {
          help: "Requests per API endpoint, by response class.",
          labels: `endpoint="${ep}",outcome="${cls}"`,
        });
        return end(chunk, ...rest);
      });
    }
  }

  if (url.pathname === "/api/token" && req.method === "POST") {
    // body: { room: string, identity: string }
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      payload = {};
    }

    const room = String(payload.room ?? "").trim();
    const identity = String(payload.identity ?? "").trim();
    if (!room || !identity) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "room and identity are required" }));
      return;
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
  if (url.pathname === "/api/room-status" && req.method === "GET") {
    const room = String(url.searchParams.get("room") ?? "").trim();
    let active = false;
    let participants = 0;
    if (room) {
      try {
        const rsc = new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET);
        if ((await rsc.listRooms([room])).length) {
          participants = (await rsc.listParticipants(room)).length;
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
  //   claimHost: 主持人声明, 先到先得(房间已有 host 则不覆盖)。
  //   必须验签 join token 且 token identity === claimHost: 此前任何人都能把 host 声明成
  //   任意名字(冒名顶替主持人只需先抢注), 现在只能代表自己声明。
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
      // 会议级开关冲掉。listParticipants 则准确, 且本端已计入(故比对 identity 排除自己)。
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
      if (isJoin) {
        const peers = await rsc.listParticipants(room);
        aloneInRoom = peers.filter((p) => p.identity !== auth.identity).length === 0;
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
      if (isJoin) {
        try {
          const r = await gwFetch(`${GATEWAY_HTTP}/meeting/new-round`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ room, force: Boolean(meta.ended) }),
            signal: AbortSignal.timeout(5000),
          });
          const j = await r.json().catch(() => ({}));
          if (r.ok) {
            openedNew = j.openedNew === true;
            // 续场也要带 meetingId: 前端问答/历史需以**当前场次**定位, 而不是让服务端
            // 按 room 猜"最新一场"(那会命中 StartedAt 最新但可能 0 条的空场次)。
            if (Number.isFinite(Number(j.meetingId))) newMeetingId = Number(j.meetingId);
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
        meta.host = String(payload.claimHost).slice(0, 128);
        // 召集人落库: meta.host 随房间销毁即消失, 历史会议页要永久展示"谁召开的"
        // 只能在这里(裁决发生的现场)抄一份进 Meeting.Host。幂等在 gateway 侧
        // (WHERE Host IS NULL), 重复 claimHost 覆盖不了第一次; 失败只记日志 ——
        // 历史页少一列信息, 不能代价是入会链路多一个失败点。
        if (newMeetingId != null) {
          gwFetch(`${GATEWAY_HTTP}/meeting/host`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ meetingId: newMeetingId, host: meta.host }),
            signal: AbortSignal.timeout(5000),
          }).catch((e) => console.error(`[room-state] 召集人落库投递失败 room=${room}: ${e.message}`));
        }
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
        ...meta,
      });
    } catch (e) {
      console.error(`[room-state] 更新失败 room=${room}: ${e.message}`);
      return send(409, { error: `房间不可用(可能无人): ${e.message}` });
    }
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
        meta.ended = true;
        await rsc.updateRoomMetadata(room, JSON.stringify(meta));
        // 记在广播之后: 元数据写失败(抛异常)时不该留下一条"某人结束了会议"的假记录
        audit(req, { action: "meeting.end", room, actor: caller, actorKnown: true });
        // 显式关掉持久层里进行中的场次行(fire-and-forget): 探询建的会议行没有链路A
        // (入会从未开转写), 不显式关就要等网关的运行期对账兜底(空闲 600s + 5min 轮询),
        // 用户点了结束、历史页仍会显示"未结束"一刻钟。失败不重试不阻塞 —— 兜底照常。
        fetch(`${AUDIO_GATEWAY_HTTP}/meeting/end`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-internal-token": INTERNAL_TOKEN },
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
            console.log(`[moderate] ${caller} 结束会议, 已销毁房间 ${room}`);
          } catch (e) {
            // 房间已被 empty_timeout 回收等场景, 无正确性影响
            console.warn(`[moderate] 销毁房间失败(将由 empty_timeout 回收): ${e.message}`);
          }
        }, ROOM_DELETE_DELAY_MS);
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

  // ---- 会议录制(代理 egress-ctl, 录制是"每人一路"的私有操作) ----
  // 浏览器只与 token-service 同源通信, 由本服务转发到 egress-ctl(:18889):
  //   POST /api/recording/start|stop  -> 验签 join token 后注入 operator, 各自只管自己那一路
  //   GET  /api/recordings[?room]     -> 会中带令牌时只返回本人发起的录制
  //   GET  /api/recordings/:id/url    -> 同上, 仅发起人可试听
  // 转发时透传 egress-ctl 的原始状态码与 JSON(409 已有录制 / 404 无进行中等语义由前端处理)。
  //
  // operator 一律由本服务按验签身份注入, 绝不采信请求里自报的 operator/caller。
  // 拿不到令牌(历史会议页 —— 不在会中, 没有 join token)时不注入, 退回该接口原有语义:
  // 房间已消失则放行并记审计。这是"无可信身份可校验"的取舍, 由 Phase 5-B(session)关闭。
  if (url.pathname.startsWith("/api/recording")) {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }

    // 启停: 全员可操作(录制是整场混音, 任何成员发起内容都一样) —— 但身份必须验签,
    // 用于落库标注"谁录的"(operator)与审计。权限边界在归属而非入口: 试听/删除
    // 只认发起人本人(见下方 DELETE 分支与 egress-ctl 的 _assertOwner)。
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
      controlActor = auth.identity;
      // room 之外的控制字段透传; 旧客户端可能仍带 caller, 一并丢弃(不参与鉴权)。
      // operator 由本服务按验签身份注入 —— 前端自报的 operator 不可信, 直接覆盖。
      const { caller: _drop, operator: _op, ...rest } = payload;
      forwardBody = { ...rest, operator: auth.identity };
    }

    // 删除: DELETE /api/recordings/:id?room=
    //   录制是"每人一路"的私有内容 -> 会中删除只认发起人本人(不再限主持人):
    //   带 join token(会中删除): 取验签身份注入 operator, 由 egress-ctl 的归属校验判定
    //     "只能删自己发起的"(非发起人删别人的会拿 403);
    //   不带 token 但房间仍在(历史页删进行中会议的录音): 403 —— 会议进行中必须回会议室
    //     由发起人在会中删除, 不能让页面用自报身份绕过;
    //   不带 token 且房间已消失(历史页删已结束会议的录音): 无从可信识别访问者, 放行但记
    //     审计(ActorKnown=0) —— 由 Phase 5-B(session)关闭, 本步只覆盖"会中"场景。
    const mDel = url.pathname.match(/^\/api\/recordings\/(\d+)$/);
    let delAudit = null;
    // 转发给 egress-ctl 的最终 URL: 默认原样; 只读接口与"会中删除"会改写 query 注入 operator。
    // 提到 DELETE 分支之前声明 —— 删除分支需要写它, 而它在只读注入逻辑之前执行。
    let forwardUrl = req.url;
    if (req.method === "DELETE" && mDel) {
      const room = String(url.searchParams.get("room") ?? "").trim();
      let note = "无 join token 且房间已消失(历史录音), 未校验";
      const auth = room ? await verifyJoinToken(req, room) : null;
      let delActor = null;
      let delActorKnown = false;
      let meta = null;
      if (room) {
        try {
          meta = await readRoomMeta(new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET), room);
        } catch (e) {
          // LiveKit 不可达不能当"房间已消失"放行(与旧版一致回 409)
          return send(409, { error: `校验失败: ${e.message}` });
        }
      }
      if (auth && meta) {
        // 会议进行中: 必须带有效令牌, 身份透传给 egress-ctl 做归属校验(只能删自己录的)。
        note = `会中删除, 归属校验交由 egress-ctl(${auth.identity})`;
        delActor = auth.identity;
        delActorKnown = true;
        forwardUrl = `${url.pathname}?${new URLSearchParams({ ...Object.fromEntries(url.searchParams), operator: auth.identity })}`;
      } else if (!auth && meta) {
        return send(403, { error: "会议进行中，请在会议室内由录音发起人删除本场录音" });
      }
      // 403 分支在上面已经 return, 不会走到这里 —— 所以落到这里的删除要么校验通过,
      // 要么就是历史录音的"无从校验"路径(ActorKnown=0 如实标出)。
      // 原先这里是一行 console.log(全系统唯一的"审计"), 已由统一审计通道取代。
      delAudit = {
        action: "recording.delete",
        room: room || null,
        target: `recording:${mDel[1]}`,
        detail: note,
        actor: delActor,
        actorKnown: delActorKnown,
      };
    }

    // 只读接口(列表 / 试听): 注入可信发起人, 由 egress-ctl 在 SQL 侧只返回本人那几路。
    // 用 readIdentity 而非 verifyJoinToken —— 列表/试听本就是按 query 里的 room 取数,
    // 不要求令牌房间与之匹配(历史页 room 也可能指向已消失的房间); 而注入 operator 后
    // 最坏情况也只是"拿到自己在别的房间的录音", 别人的数据不会下发。
    // 客户端自带的 operator 一律丢弃, 否则前端可以随便改个身份绕过归属过滤。
    const isList = req.method === "GET" && url.pathname === "/api/recordings";
    const isUrl = req.method === "GET" && /^\/api\/recordings\/\d+\/url$/.test(url.pathname);
    if (isList || isUrl) {
      const who = await readIdentity(req);
      const q = new URLSearchParams(url.search);
      q.delete("operator");
      if (who) q.set("operator", who.identity);
      const qs = q.toString();
      forwardUrl = url.pathname + (qs ? `?${qs}` : "");
    }

    // 批量删除(历史页"孤儿(仅录音)"行多选删除): POST /api/recordings/bulk-delete
    //   body {ids}。原先本分支既不在 isControl 也不在 isList/isUrl 里, 请求体被原样
    //   转发、既不注入身份也不做归属校验, 而 egress-ctl 的 removeMany 也不校验 ——
    //   注释里写的"权限由 token-service 校验"当时并不成立, 任何人给个 id 就能删别人的
    //   录音 + MinIO 文件。现在与单条 DELETE 同口径: 身份由本服务按验签结果注入,
    //   由 egress-ctl 逐条判定"只能删自己发起的"。
    //   客户端自报的 operator 一律丢弃(与启停/只读分支一致), 否则改个身份就能绕过过滤。
    const isBulk = req.method === "POST" && url.pathname === "/api/recordings/bulk-delete";
    let bulkActor = null;
    if (isBulk) {
      const who = await readIdentity(req);
      const { operator: _op, caller: _c, ...rest } = payload;
      bulkActor = who?.identity ?? null;
      forwardBody = bulkActor ? { ...rest, operator: bulkActor } : rest;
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
      if (delAudit) audit(req, { ...delAudit, result });
      else if (isBulk) {
        // 批量删录音是不可恢复操作, 原先整条路径无任何审计(只有 /api/meetings/delete
        // 走 meeting.delete 时会记一笔)。与单条 recording.delete 同口径留痕。
        audit(req, {
          action: "recording.bulk_delete",
          room: null,
          target: `recordings:${(Array.isArray(payload.ids) ? payload.ids : []).join(",")}`,
          detail: `上游 HTTP ${r.status}`,
          result,
          actor: bulkActor,
          actorKnown: Boolean(bulkActor),
        });
      } else if (isControl) {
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
      res.end(text || JSON.stringify({ error: `egress-ctl 返回空响应 (HTTP ${r.status})` }));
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
        return send(200, { room: data.room, meetingId: data.meetingId, meeting: data.meeting ?? null, count: segments.length, segments });
      }
      const r = await gwFetch(`${GATEWAY_HTTP}/transcript?room=${encodeURIComponent(room)}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) return send(502, { error: `gateway HTTP ${r.status}` });
      const data = await r.json().catch(() => ({}));
      const segments = pick(data);
      // meeting(当前场次 id/startedAt)一并透传: 前端录制面板用它把"本房间录音"
      // 限定到本场会议, 复用房间名的新场次不再携带上一场的录音
      return send(200, { room, meeting: data.meeting ?? null, count: segments.length, segments });
    } catch (e) {
      console.error(`[transcript-history] 拉取失败 room=${room} meeting=${meetingId}: ${e.message}`);
      return send(502, { error: `转写历史不可用: ${e.message}` });
    }
  }

  // ---- 历史会议列表(代理 audio-gateway /meetings, 全员可看) ----
  // 无参数: { meetings: [{ id, roomName, title, status, startedAt, endedAt, segmentCount }] }
  // 带分页参数(?page=&pageSize=&from=&to=&q=): { total, page, pageSize, rows: [...] }
  //   —— 会议场次与"仅录音"房间的混排行集, 排序/分页/孤儿判定都在 gateway 的 SQL 里做。
  // 这里只做 query 透传, 不参与语义(参数含义见 gateway /meetings)。
  if (url.pathname === "/api/meetings" && req.method === "GET") {
    try {
      const r = await gwFetch(`${GATEWAY_HTTP}/meetings${url.search}`, { signal: AbortSignal.timeout(8000) });
      const data = await r.json().catch(() => ({}));
      res.writeHead(r.ok ? 200 : 502, { "Content-Type": "application/json" });
      res.end(JSON.stringify(r.ok ? data : { error: data?.error ?? `gateway HTTP ${r.status}` }));
    } catch (e) {
      console.error(`[meetings] 拉取失败: ${e.message}`);
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `会议列表不可用: ${e.message}` }));
    }
    return;
  }

  // ---- 历史页批量删除会议场次(整场连数据一起删) ----
  // body: { meetingIds: number[] }
  // 历史页没有 join token(用户不在会中), 无法验签身份 —— 但删除是破坏性动作, 不能
  // 因此放行。与单条录音删除的历史路径一致: 房间已消失(已结束会议)无从校验主持人,
  // 放行但记审计(ActorKnown=0 如实标注); 这里不区分单个房间, 直接按"无可信身份"处理,
  // 因为调用方(历史页)本就不持有任何房间的 token。
  // 流程: 1) 验签身份(有则记审计 actor) -> 2) 转 gateway 级联删会议数据 -> 3) 用返回的
  //       recordingIds 转 egress-ctl 删 MinIO 文件。两步都成功才算"整场删除完成"。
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
    // 身份: 历史页通常无 token; 有则记真实 actor, 无则 ActorKnown=0(与单条录音删除同口径)
    const who = await readIdentity(req);
    try {
      // 1) 级联删会议数据(gateway 持久层)
      const r = await gwFetch(`${GATEWAY_HTTP}/meeting/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ meetingIds: ids }),
        signal: AbortSignal.timeout(15000),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return send(r.status === 503 ? 503 : 502, { error: d?.error ?? `gateway HTTP ${r.status}` });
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
        detail: recIds.length
          ? `删除 ${d.deleted} 场会议 + ${recIds.length} 段录音(egress 删 ${recResult?.deleted ?? 0} 条, 失败 ${recResult?.failed?.length ?? 0} 条)`
          : `删除 ${d.deleted} 场会议(无录音)`,
        result: "ok",
        actor: who?.identity ?? null,
        actorKnown: Boolean(who),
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
  if (url.pathname === "/api/qa-history" && req.method === "GET") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const meetingId = String(url.searchParams.get("meetingId") ?? "").trim();
    const roomQ = String(url.searchParams.get("room") ?? "").trim();
    if (!/^\d+$/.test(meetingId) && !roomQ) return send(400, { error: "meetingId or room is required" });
    const qs = /^\d+$/.test(meetingId)
      ? `meetingId=${encodeURIComponent(meetingId)}`
      : `room=${encodeURIComponent(roomQ)}`;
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
      counter("livikit_token_capture_aec_ineffective_total", {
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

    // ---- 取上下文(经 gateway /qa-context 一次取全) ----
    // speaker 必须在这里就交给 gateway: 过滤(以及 totalSegs/tailTotal 的分母)在 SQL
    // 侧做。先按全场取尾巴再自己筛, 会让「观点总结 · Alice」实际只覆盖她最后几句话,
    // 而返回的覆盖数字仍是全场口径 —— 假覆盖范围(见 gateway 该端点的注释)。
    let ctx;
    try {
      const qs = meetingId
        ? `meetingId=${encodeURIComponent(meetingId)}`
        : `room=${encodeURIComponent(room)}`;
      const r = await gwFetch(
        `${GATEWAY_HTTP}/qa-context?${qs}&tail=${speaker ? QA_SPEAKER_TAIL_SEGS : QA_TAIL_SEGS}` +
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
      detail: `问题: ${question.slice(0, 300)}｜本场 ${totalSegs} 段｜游标 ${ctx.coveredToSegId}`,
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
            actor: who?.identity ?? null,
            actorKnown: Boolean(who),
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
          actor: who?.identity ?? null,
          actorKnown: Boolean(who),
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

  // ---- P1: 门户身份票兑换(浏览器 → 本服务 → 门户后端) ----
  // 前端从 URL 收到 ?ticket= 后转交这里; 本端点携 appSecret 找门户兑换。
  // appKey/secret 错、票过期/已用、门户停用该应用……对前端一律 401 + portalCode,
  // 不区分细节 —— 细节门户侧日志里有, 这里区分只会帮探测者画像。
  if (url.pathname === "/api/portal-identity" && req.method === "POST") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    // fail-closed: 三项配置缺一即拒。未配置的表现是前端拿不到身份、停在匿名态,
    // 而不是拿假票也能换出档案 —— 与 AUDIT_VIEW_TOKEN 的开关语义一致。
    if (!PORTAL_EXCHANGE_URL || !PORTAL_APP_KEY || !PORTAL_APP_SECRET) {
      return send(503, { error: "门户身份未配置(PORTAL_EXCHANGE_URL/PORTAL_APP_KEY/PORTAL_APP_SECRET)" });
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
    try {
      const r = await fetch(PORTAL_EXCHANGE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-App-Secret": PORTAL_APP_SECRET },
        body: JSON.stringify({ appKey: PORTAL_APP_KEY, ticket }),
        signal: AbortSignal.timeout(8000),
      });
      const j = await r.json().catch(() => ({}));
      // 门户约定: HTTP 200 + body.code===200 才算成功, 档案在 data 里
      if (r.ok && j.code === 200 && j.data) {
        // 不记 ticket 本身(一次性凭证, 落日志等于留了一份可用副本)
        console.log(`[portal-identity] 兑换成功 user=${j.data.userName} dept=${j.data.deptName ?? "-"}`);
        return send(200, j.data);
      }
      // 业务拒绝(40101票无效/40102 key不匹配/40103停用/42901限流) → 401 + portalCode 原样透传;
      // HTTP 层异常(5xx/网关页/解析不出 body) → 502: 那是门户侧故障, 不该和"票被拒"混为一谈
      if (j.code && r.ok) {
        console.warn(`[portal-identity] 兑换被拒 portalCode=${j.code}`);
        return send(401, { error: "门户票据兑换失败", portalCode: j.code });
      }
      console.warn(`[portal-identity] 门户响应异常 http=${r.status} body.code=${j.code ?? "?"}`);
      return send(502, { error: `门户响应异常(HTTP ${r.status})` });
    } catch (e) {
      console.error(`[portal-identity] 兑换异常: ${e.message}`);
      return send(502, { error: `门户不可达: ${e.message}` });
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
 *   3. 分块数超过 QA_MAX_COMPILES -> 放弃压缩, 只用摘要 + 最近原文, 并在答案里如实写明
 *      覆盖范围。**绝不**假装覆盖了全场。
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
  if (missingSegs > 0) {
    // 被压缩段的下界: 全场分支是"摘要游标之后"(游标前已被摘要覆盖, 再压就重复);
    // 个人分支的材料从会议第一条起算(gateway 对 speaker 从 0 起取尾巴), 压缩必须
    // 同起点才不重不漏 —— 且带 speaker 过滤: 拿全场片段压出来的笔记会混进别人的
    // 发言, 那比"少一段笔记"糟得多(这正是历史上个人分支跳过压缩的原因, 如今
    // /transcript/tail 支持按人过滤, 障碍已消除)。
    const droppedFrom = speaker ? 0 : coverage.coveredToSegId;
    const dropped = await fetchDroppedSegments(coverage.meetingId, droppedFrom, missingSegs, speaker);
    const chunks = buildChunks(dropped, { maxChars: LLM_CHUNK_CHARS });
    if (chunks.length && chunks.length <= QA_MAX_COMPILES) {
      // 串行而不是并发: LLM 网关的 429 就发生在我们对它并发的时候, 而这一层的失败
      // 代价不对称 —— 少压一个片段等于答案少一段内容, 而慢几秒只是用户多等一会儿。
      for (const c of chunks) {
        const note = await callLlmRaw({
          system: COMPILE_SYSTEM_PROMPT + glossarySection(),
          user: buildCompileUserPrompt(c.text, `${hhmmss(c.fromMs)} - ${hhmmss(c.toMs)}`),
          task: "compile",
        });
        compiled.push(`【${hhmmss(c.fromMs)} 前后${speaker ? `·${speaker} 的更早发言` : ""}】${note}`);
        compiledChunks += 1;
        compressedSegs += Number(c.count) || 0;
      }
    } else if (chunks.length) {
      console.warn(
        `[qa] 未覆盖片段 ${chunks.length} 块超过上限 ${QA_MAX_COMPILES}, ` +
          `跳过压缩(答案将标注为部分覆盖)`
      );
    }
  }

  const user = buildQaUserPrompt({
    question,
    speaker,
    summaryBlocks,
    compiled,
    tail: keptTail,
    coverage: {
      totalSegs,
      coveredSegs: coveredSegsOf({ summaries: keptSummaries, tailSegs: tailSegsUsed, speaker, compressedSegs }),
      coveredFromMs: coveredFromMsOf({ keptSummaries, tail, coverage }),
      // speaker 分支是"刻意不用摘要", 不是"摘要装不下被丢弃" —— 不该向模型播报丢弃
      droppedSummaries: speaker ? 0 : summaries.length - keptSummaries.length,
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

  const coveredSegs = coveredSegsOf({ summaries: keptSummaries, tailSegs: tailSegsUsed, speaker, compressedSegs });
  const complete = coveredSegs >= totalSegs && totalSegs > 0;
  return {
    text,
    coverage: {
      totalSegs,
      coveredSegs,
      coveredFromMs: coveredFromMsOf({ keptSummaries, tail, coverage }),
      summaryRounds: keptSummaries.length,
      tailSegs: tailSegsUsed,
      tailDropped: coverage.tailDropped || 0,
      compiledChunks,
      promptChars,
      // 前端据此在答案下标注"本回答基于 xx:xx 起的 N 条发言"。complete 时不必标注。
      complete,
    },
  };
}

/**
 * 已覆盖条数 = 摘要覆盖条数 + 本次纳入的原文条数。
 *
 * 摘要表的 SegCount 是**每轮各自**的条数; 各轮区间无缝衔接且从第 0 条起, 所以求和就是
 * 覆盖条数 —— 不需要 Id 到序号的映射(那要额外查一次库, 而这个数字只用于展示覆盖范围)。
 * 传入的必须是**实际进入上下文**的摘要(keptSummaries): 用被丢弃的那些算分母, 等于把
 * "没给模型看的内容"也算成覆盖 —— 那正是本次改动要消灭的谎报。
 *
 * 「观点总结 · 某人」走另一条口径: 分母(totalSegs)是按该发言人过滤后的条数,
 * 全场摘要与这个分母毫无关系(相加会算出"覆盖了 300/80 条"这种荒谬数字), 所以
 * speaker 分支**不碰 summaries** —— 覆盖 = 纳入的原文 + 压缩过的此人片段(两者
 * 同一份过滤口径, 相加合法)。压缩失败/跳过时宁可少报, 由 complete=false 逼出界面提示。
 */
function coveredSegsOf({ summaries, tailSegs, speaker, compressedSegs = 0 }) {
  if (speaker) return tailSegs + compressedSegs;
  return summaries.reduce((n, s) => n + (Number(s.segCount) || 0), 0) + tailSegs;
}

/** 覆盖起点: 用了摘要就是全场首条, 否则是本次纳入的第一条原文 */
function coveredFromMsOf({ keptSummaries, tail, coverage }) {
  if (keptSummaries.length) return coverage.firstSegMs || 0;
  return tail.length ? Number(tail[0].startMs) || 0 : coverage.firstSegMs || 0;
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
async function callLlmRawOnce({ system, user }) {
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
    observe("livikit_token_llm_call_duration_seconds",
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
 */
async function callLlmRaw({ system, user, task = "qa" }) {
  let lastErr;
  for (let i = 0; i < Math.max(1, LLM_RETRIES); i++) {
    try {
      const out = await callLlmRawOnce({ system, user });
      metrics.lastLlmAt = Date.now();
      counter("livikit_token_llm_results_total", {
        help: 'LLM calls by final outcome (after retries). Labels: qa|extract|compile.',
        labels: `outcome="ok",task="${task}"`,
      });
      return out;
    } catch (e) {
      lastErr = e;
      const retryable = !e.status || e.status >= 500 || e.status === 429;
      if (!retryable || i === LLM_RETRIES - 1) break;
      console.warn(`[llm:${task}] 调用失败(第 ${i + 1} 次), 退避后重试: ${e.message}`);
      await new Promise((r) => setTimeout(r, LLM_RETRY_DELAY_MS * (i + 1)));
    }
  }
  // 按**最终**结果计一次(不是每次尝试): 重试次数已经体现在耗时指标的样本数里,
  // 结果计数若跟着重试走, "ok 很多但 error 也不少"就分不清是网关抖了一下还是真持续坏了。
  metrics.lastLlmAt = Date.now();
  counter("livikit_token_llm_results_total", {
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
    observe("livikit_token_llm_call_duration_seconds",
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
      counter("livikit_token_llm_results_total", {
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
  counter("livikit_token_llm_results_total", {
    help: 'LLM calls by final outcome (after retries). Labels: qa|extract|compile.',
    labels: `outcome="error",task="${task}"`,
  });
  throw lastErr;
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

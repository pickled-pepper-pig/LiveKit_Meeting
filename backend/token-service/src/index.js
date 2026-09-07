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
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { installShutdown, runSteps } from "../../../shared/shutdown.mjs";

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

// audio-gateway HTTP(转写持久化查询); 前端跨端口不可直连, 统一经本服务代理
const GATEWAY_HTTP = (process.env.GATEWAY_HTTP ?? "http://localhost:7882").replace(/\/$/, "");
// egress-ctl HTTP(录制控制/录制列表); 同样经本服务代理, 并在启停接口上做主持人校验
const EGRESS_CTL_HTTP = (process.env.EGRESS_CTL_HTTP ?? "http://localhost:7889").replace(/\/$/, "");
// 返回给前端的最大历史条数(与问答上下文窗口一致量级)
const HISTORY_MAX = Number(process.env.HISTORY_MAX ?? 500);

const PORT = Number(process.env.TOKEN_SERVICE_PORT ?? 7890); // 7881 留给 LiveKit RTC TCP

// ---- Phase 5-A: 调用内部服务(:7882 / :7889)时附带的共享密钥 ----
// 两端服务已改为"除 /health、/webhook 外必须带 x-internal-token"。
// 本服务是它们的唯一合法调用方(代理 + 权限层), 故所有出站请求统一走 gwFetch。
// 未配置时不带头, 由服务端(同样未配置)放行 => 本机开发零改动。
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN ?? "").trim();
const AUTH_HEADER = "x-internal-token";
function gwFetch(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (INTERNAL_TOKEN) headers[AUTH_HEADER] = INTERNAL_TOKEN;
  return fetch(url, { ...opts, headers });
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
// 浏览器拿到 ws://livekit:7880 这种容器内名字根本连不通，而服务端拿宿主机 IP 则可能
// 绕一圈出容器。症状是「入会失败」或「房间状态接口超时」，而 /health 一切正常。
// 三个 URL 都用 `||` 而不是 `??`: 写 `LIVEKIT_URL=`(清空某项的常见写法)在 `??` 下是
// 合法的非空回退条件，于是 serverUrl 会变成空串 —— 客户端表现为"入会失败"且日志无异常。
// 容器编排里"变量存在但留空"更是常态(compose 的 ${VAR:-} 就产生空串)。
const LIVEKIT_URL = process.env.LIVEKIT_URL || "ws://localhost:7880";
// 明文 ws serverUrl (免 CA 隧道客户端): 请求带 X-Livekit-Insecure: 1 时返回
const LIVEKIT_INSECURE_URL =
  process.env.LIVEKIT_INSECURE_URL || "ws://192.0.36.195:7880";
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

const server = createServer(async (req, res) => {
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
      uptimeSec: Math.round(process.uptime()),
      auth: ALLOWED_ORIGINS.length > 0,
      internalAuth: INTERNAL_TOKEN.length > 0,
      llm: Boolean(LLM_API_KEY),
      // 审计查询是否启用(未配 AUDIT_VIEW_TOKEN 即整体禁用) —— 部署后据此确认功能开关
      auditView: AUDIT_VIEW_TOKEN.length > 0,
    }));
    return;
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
      // 新一轮会议(入会时带 seed/claimHost 的请求)清除上一场结束时遗留的标记,
      // 否则结束后 5 分钟内(房间未因 empty_timeout 销毁)重开同名会议会被立即踢出
      if (meta.ended && (payload.seed || payload.claimHost)) {
        delete meta.ended;
        delete meta.host;
        delete meta.sessionStart; // 会话起点随新一轮重置(随后 claimHost 分支重新写入)
      }
      if (typeof payload.aiTranscribe === "boolean") meta.aiTranscribe = payload.aiTranscribe;
      if (typeof payload.asrModel === "string" && payload.asrModel) meta.asrModel = payload.asrModel.slice(0, 64);
      if (typeof payload.spkVoiceprint === "boolean") meta.spkVoiceprint = payload.spkVoiceprint;
      const isNewRound = Boolean(meta.ended && (payload.seed || payload.claimHost)) || !meta.host;
      if (payload.claimHost && !meta.host) {
        meta.host = String(payload.claimHost).slice(0, 128);
      }
      // 本轮会话起点: 仅在"新一轮会议"开始时写(房间新建 / 上一场已结束后重开)。
      // 注意不能每次入会都刷新 —— 中途入会者会把分界推到当前时间, 反而把本场
      // 更早的录音过滤掉。房间在 empty_timeout(300s)内不销毁, 所以还需要
      // 响应里的 roomCreatedAt(房间重建即刷新)一起作为前端分界依据。
      if (payload.claimHost && isNewRound) meta.sessionStart = new Date().toISOString();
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
      const createdAtMs = Number(rooms[0].creationTimeMs ?? 0);
      return send(200, {
        ok: true,
        room,
        roomCreatedAt: Number.isFinite(createdAtMs) && createdAtMs > 0
          ? new Date(createdAtMs).toISOString()
          : null,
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
        setTimeout(async () => {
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

  // ---- 会议录制(代理 egress-ctl, 启停需主持人权限) ----
  // 浏览器只与 token-service 同源通信, 由本服务转发到 egress-ctl(:7889):
  //   POST /api/recording/start|stop  -> 验签 join token + 主持人双条件后转发(主持人专用)
  //   GET  /api/recordings[?room]     -> 全员可看(录制列表)
  //   GET  /api/recordings/:id/url    -> 全员可看(presigned 试听/下载)
  // 转发时透传 egress-ctl 的原始状态码与 JSON(409 已有录制 / 404 无进行中等语义由前端处理)。
  if (url.pathname.startsWith("/api/recording")) {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }

    // 启停: 仅主持人 —— 验签 join token 取操作者身份(自报 caller 已废弃),
    // 双条件判定与 /api/moderate 完全一致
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
      try {
        const meta = await readRoomMeta(new RoomServiceClient(LIVEKIT_API_URL, API_KEY, API_SECRET), room);
        if (meta === null) return send(409, { error: "房间不存在(可能已无人)" });
        if (!meta.host) return send(403, { error: "本场会议尚未指定主持人，暂时无法操作录制" });
        if (!auth.admin || meta.host !== auth.identity) return send(403, { error: "仅主持人可开始或停止录制" });
      } catch (e) {
        console.error(`[recording] 主持人校验失败 room=${room}: ${e.message}`);
        return send(409, { error: `校验失败: ${e.message}` });
      }
      // room 之外的控制字段透传; 旧客户端可能仍带 caller, 一并丢弃(不参与鉴权)
      const { caller: _drop, ...rest } = payload;
      forwardBody = rest;
    }

    // 删除: DELETE /api/recordings/:id?room=
    //   带 join token(会议室内的删除): 双条件主持人校验, 校验失败即拒;
    //   不带 token 但房间仍在(历史页删进行中会议的录音): 403 —— 原先靠自报 caller
    //   校验(虽可伪造但会拦截绝大多数误操作), 不能因"没有可信身份"反而直接放行;
    //   不带 token 且房间已消失(历史页删已结束会议的录音): host 只存在于 LiveKit
    //   房间 metadata, 无从校验, 放行但记审计日志 —— 由 Phase 5-B(session)关闭,
    //   本步(LiveKit 权限化)只覆盖"会中"场景。
    const mDel = url.pathname.match(/^\/api\/recordings\/(\d+)$/);
    let delAudit = null;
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
        if (!meta.host) return send(403, { error: "本场会议尚未指定主持人，暂时无法删除录音" });
        if (!auth.admin || meta.host !== auth.identity) return send(403, { error: "仅主持人可删除录音" });
        note = `主持人校验通过(${auth.identity})`;
        delActor = auth.identity;
        delActorKnown = true;
      } else if (!auth && meta) {
        return send(403, { error: "会议进行中，请在会议室内由主持人删除本场录音" });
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

    const target = EGRESS_CTL_HTTP + req.url;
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
  // ?all=1 关掉 HISTORY_MAX 截断: 该上限是为 LLM 问答上下文设的,
  //   转写导出需要整场完整数据, 否则长会议导出会被悄悄截掉开头。
  // resp: { room, count, segments: [{ participant, speaker, text, startMs, endMs }] }
  if (url.pathname === "/api/transcript-history" && req.method === "GET") {
    const room = String(url.searchParams.get("room") ?? "").trim();
    const meetingId = String(url.searchParams.get("meetingId") ?? "").trim();
    const all = url.searchParams.get("all") === "1";
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (!room && !meetingId) return send(400, { error: "room or meetingId is required" });
    // 导出(=all=1)才记审计: 问答每问一次就会拉一次历史, 那是高频正常调用,
    // 记进去只会把真正要查的那几条淹没。导出是"整场内容离开了会议边界"这个动作,
    // 才是要留痕的。身份用 readIdentity 而不是 verifyJoinToken —— 按 meetingId 取数时
    // 令牌房间与被读场次本就可能不同(历史页就是跨房读), 强行房间匹配会把身份丢成 null。
    const who = all ? await readIdentity(req) : null;
    if (all) {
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
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ---- 会议纪要问答/总结 ----
  // body: { room, question, messages: [{ sender, text, ts }] }
  // resp: { answer }  (Markdown 文本)
  if (url.pathname === "/api/qa" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      payload = {};
    }
    const question = String(payload.question ?? "").trim();
    const messages = Array.isArray(payload.messages) ? payload.messages : [];

    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (!messages.length) return send(200, { answer: "本次会议暂无转写内容，无法回答。" });
    // 转写条数为个位数(<QA_MIN_SEGMENTS): 信息量不足以支撑有效总结, 服务端直接兜底
    // (确定性判断, 不依赖模型自觉; 阈值可经 QA_MIN_SEGMENTS 调整)
    if (messages.length < QA_MIN_SEGMENTS) {
      return send(200, { answer: "本次会议转写内容较少，无法生成有效总结。" });
    }
    if (!LLM_API_KEY) return send(500, { error: "LLM_API_KEY 未配置（backend/token-service/.env）" });

    // 问答会把整场转写发给**外部** LLM 网关 —— 这是一次会议内容离开系统边界的动作,
    // 值得留痕(与导出同源)。放在所有兜底分支之后: 内容较少/无转写/无 key 这几种情况
    // 压根没调用 LLM, 记一条"某人提交了问答"反而是噪声。
    // 记的是问题本身而不是答案: 答案可能长达数千字且能从会话复现, 问题才是意图记录。
    const who = await readIdentity(req);
    audit(req, {
      action: "qa.ask",
      room: String(payload.room ?? "") || who?.room || null,
      detail: `问题: ${question.slice(0, 300)}｜上下文 ${messages.length} 段`,
      actor: who?.identity ?? null,
      actorKnown: Boolean(who),
    });

    try {
      const answer = await callLlm(question, messages);
      return send(200, { answer });
    } catch (e) {
      console.error(`[qa] LLM 调用失败: ${e.message}`);
      return send(502, { error: `LLM 调用失败: ${e.message}` });
    }
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

// ---- 会议总结系统提示词（复用 jitsi/silan-asr-service/app/llm_service） ----
const SYSTEM_PROMPT_BASE = `你是一个专业的会议纪要助手。你可以：
1. 根据会议的转写文本，回答关于会议内容的任何问题（谁说了什么、某个议题的结论、待办事项等）。
2. 当用户请求总结时，生成结构清晰的会议总结。

## 总结时的输出格式（Markdown）

### 会议概览
- **时间范围**：[开始时间] - [结束时间]
- **参与人数**：[N] 人
- **发言条数**：[N] 条

### 关键议题
（列出会议讨论的主要议题，每个议题 1-2 句话概括）

### 重要结论
（列出会议达成的共识或决定）

### 待办事项
（列出需要跟进的任务，格式：- [ ] 任务内容 @负责人）
如果无法确定负责人，省略 @负责人 部分。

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

// 将转写记录格式化为 LLM 输入；超长时从后往前保留最近的消息
function buildUserPrompt(question, messages) {
  let total = 0;
  let truncated = false;
  const selected = [];
  for (const msg of [...messages].reverse()) {
    const ts = Number(msg.ts) || Date.now();
    const line = `[${new Date(ts).toLocaleTimeString("zh-CN", { hour12: false })}] ${msg.sender || "unknown"}：${msg.text || ""}`;
    if (total + line.length > LLM_MAX_INPUT_CHARS) {
      truncated = true;
      // 一条都塞不下时仍保留最近一条(截断它自身): 否则模型只看到问题、
      // 看不到任何转写, 在"不要拒答"的系统提示下只能编造内容
      if (!selected.length) selected.push(line.slice(0, LLM_MAX_INPUT_CHARS));
      break;
    }
    total += line.length;
    selected.push(line);
  }
  selected.reverse();

  const parts = ["以下是会议的实时转写记录：\n"];
  if (truncated) parts.push(`（会议记录较长，仅保留最近 ${selected.length} 条发言）\n`);
  parts.push(selected.join("\n"));
  parts.push(`\n用户的问题：${question || "请生成本次会议的总结。"}`);
  return parts.join("\n");
}

async function callLlmOnce(question, messages) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);
  try {
    const resp = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${LLM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          { role: "system", content: systemPrompt() },
          { role: "user", content: buildUserPrompt(question, messages) },
        ],
        temperature: LLM_TEMPERATURE,
        max_tokens: LLM_MAX_TOKENS,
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
  }
}

// SiLAN 网关偶发 5xx / 网络抖动: 5xx、429 与网络类错误做退避重试; 4xx 直接失败
async function callLlm(question, messages) {
  let lastErr;
  for (let i = 0; i < Math.max(1, LLM_RETRIES); i++) {
    try {
      return await callLlmOnce(question, messages);
    } catch (e) {
      lastErr = e;
      const retryable = !e.status || e.status >= 500 || e.status === 429;
      if (!retryable || i === LLM_RETRIES - 1) break;
      console.warn(`[qa] LLM 调用失败(第 ${i + 1} 次), 退避后重试: ${e.message}`);
      await new Promise((r) => setTimeout(r, LLM_RETRY_DELAY_MS * (i + 1)));
    }
  }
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

// livekit_meeting Phase 0 - 链路B发起端 (事件驱动 / Webhook 版)
//
// 生产方向(文档 §六): 用 LiveKit Webhook 事件驱动 Track Egress,
//   而不是管理员手动 `--room` 轮询。
//
// 机制:
//   - 本服务暴露 /webhook 接收 LiveKit 的 webhook 事件。
//   - track_published(音频 track 由普通参会者发布) -> 发起 StartTrackEgress
//     websocket_url 指向 audio-gateway 的 /ws/egress?participant=&track=
//   - track_unpublished / participant_left -> 停止该 track 的 egress
//
// 前置: 在 livekit.yaml 配置 webhook 指向本服务:
//   webhook:
//     api_key: devkey
//     urls:
//       - http://host.docker.internal:18889/webhook
//
// 运行:
//   npm start
//   (可选) MIN_SEG_MS / EGRESS_GATEWAY_WS 见环境变量
import { WebhookReceiver, LiveKitAPI } from "livekit-server-sdk";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RecordingStore } from "./recordingStore.js";
import { RecordingService } from "./recordingService.js";
import { installShutdown, runSteps } from "../../../shared/shutdown.mjs";

// 加载 .env(DB_* / S3_* 等; 与 audio-gateway 一致)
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

const API_URL = process.env.LIVEKIT_SERVER_URL ?? "http://localhost:18880";
const API_KEY = process.env.LIVEKIT_API_KEY ?? "devkey";
const API_SECRET = process.env.LIVEKIT_API_SECRET ?? "devsecret_please_change_in_production";
const GATEWAY_WS = process.env.EGRESS_GATEWAY_WS ?? "ws://host.docker.internal:18882/ws/egress";
const PORT = Number(process.env.EGRESS_CTL_PORT ?? 18889);

// ---- Phase 5-A: 内部共享密钥鉴权 ----
// 本服务的 /api/recording/* 是危险口子(强杀录制/删录音/触发对账), 历史上零鉴权,
// 全靠"网络约定"认为 18889 不对客户端可达。现改为: 除 /webhook(由 LiveKit JWT 验签)
// 与 /health(存活探针)外, 全部要求内部 token。未配置 INTERNAL_TOKEN => 全开放(仅开发)。
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN ?? "").trim();
const AUTH_ENABLED = INTERNAL_TOKEN.length > 0;
const AUTH_HEADER = "x-internal-token";

/** 常数时间比较, 避免通过响应时延侧信道猜 token */
function tokenOk(req) {
  if (!AUTH_ENABLED) return true;
  const h = req.headers[AUTH_HEADER];
  const got = typeof h === "string" ? h : Array.isArray(h) ? h[0] : "";
  if (!got) return false;
  const a = Buffer.from(String(got));
  const b = Buffer.from(INTERNAL_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

// 浏览器不应直连本服务: 只允许同源/白名单来源的跨域, 默认不发 CORS 头。
const ALLOWED_ORIGINS = new Set(
  (process.env.EGRESS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

// 链路B(Track Egress -> Fake ASR)是 Phase 0 的 AEC 对照遗留: 录制已整体切到
// RoomComposite + 真实 ASR 后, 每场会议仍会为每条音轨白起一个 egress(产物直接丢弃)。
// 默认关闭; 需要重做 A/B 对照时 EGRESS_TRACK_AUTOSTART=true 打开即可。
const TRACK_AUTOSTART = (process.env.EGRESS_TRACK_AUTOSTART ?? "false") === "true";

// ---- Phase 1-E: 会议录制 (RoomCompositeEgress 混音音频 -> MinIO) ----
const DB = {
  host: process.env.DB_HOST ?? "localhost",
  port: Number(process.env.DB_PORT ?? 18433),
  user: process.env.DB_USER ?? "sa",
  password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
  database: process.env.DB_NAME ?? "Framework_Silan",
  // 表名前缀: 服务器 "Meet_" (表名 dbo.Meet_X), 本地空 (表名 dbo.X)。
  // 本地与服务器共用同一套代码, 靠 DB_TABLE_PREFIX 区分表名, 增删改查自动适配。
  tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
  encrypt: (process.env.DB_ENCRYPT ?? "false") === "true",
};
const S3 = {
  endpoint: process.env.S3_ENDPOINT ?? "http://localhost:18900",
  signEndpoint: process.env.S3_PUBLIC_ENDPOINT ?? "http://localhost:18900",
  accessKey: process.env.S3_ACCESS_KEY ?? "livikitmgmt",
  secretKey: process.env.S3_SECRET_KEY ?? "livikitmgmt_secret",
  bucket: process.env.S3_BUCKET ?? "egress",
  region: process.env.S3_REGION ?? "us-east-1",
};

// 状态机对账: webhook 是 fire-and-forget, 丢一条 egress_ended 就会让录制永久卡在
// 非终态(该房间开不了新录也删不掉)。周期对账 + 启动补扫是唯一的自愈路径。
const RECONCILE_INTERVAL_MS = Number(process.env.RECONCILE_INTERVAL_MS ?? 60_000);
const RECONCILE_GRACE_MS = Number(process.env.RECONCILE_GRACE_MS ?? 300_000);

// ---- 录音保留策略 ----
// 审计表有周期清理, 录音(MinIO 对象 + 账本行)此前只进不出 —— 会议音频是内网里
// 最敏感的数据形态之一, 无限期堆积本身就是合规负担(磁盘只会以可预见的速度填满)。
// 但"自动删用户内容"是影响面最大的操作, 所以默认 0 = 永久保留, 必须由部署方显式
// 声明天数才生效(与 audio-gateway 审计保留期的立场一致: "永久"应是显式选择,
// 而不是没人配置出来的默认结果)。
const RECORDING_RETENTION_DAYS = Number(process.env.RECORDING_RETENTION_DAYS ?? 0);
const RECORDING_PURGE_INTERVAL_MS = Number(process.env.RECORDING_PURGE_INTERVAL_MS ?? 6 * 3600_000);
// 状态供 /health 与手动触发回显: 运维要能回答"策略到底跑没跑、删了多少、有没有在失败"
const purgeState = { runs: 0, lastAt: 0, lastDeleted: 0, totalDeleted: 0, failed: 0, lastError: "" };

async function purgeRecordingsNow(trigger = "timer") {
  if (!(RECORDING_RETENTION_DAYS > 0)) {
    return { enabled: false, retentionDays: 0 };
  }
  try {
    const r = await recording.purgeExpired(RECORDING_RETENTION_DAYS);
    purgeState.runs += 1;
    purgeState.lastAt = Date.now();
    purgeState.lastDeleted = r.deleted;
    purgeState.totalDeleted += r.deleted;
    purgeState.failed += r.failed;
    purgeState.lastError = r.lastError || "";
    if (r.deleted || r.failed) {
      console.log(`[retention](${trigger}) 清理超 ${RECORDING_RETENTION_DAYS} 天录音: 删 ${r.deleted}, 失败 ${r.failed}${r.lastError ? ` (${r.lastError})` : ""}, 本批扫 ${r.scanned}`);
    }
    return { enabled: true, retentionDays: RECORDING_RETENTION_DAYS, ...r };
  } catch (err) {
    purgeState.failed += 1;
    purgeState.lastError = err?.message || String(err);
    console.error(`[retention](${trigger}) 清理失败(下轮重试):`, err?.message || err);
    return { enabled: true, retentionDays: RECORDING_RETENTION_DAYS, error: purgeState.lastError };
  }
}

const receiver = new WebhookReceiver(API_KEY, API_SECRET);
// 新版 livekit-server-sdk: LiveKitAPI 接受 options 对象 {host, apiKey, secret}
const api = new LiveKitAPI({
  host: API_URL,
  apiKey: API_KEY,
  secret: API_SECRET,
});

const recording = new RecordingService({
  egress: api.egress,
  store: new RecordingStore(DB),
  s3: S3,
  log: console.log,
  reconcileGraceMs: RECONCILE_GRACE_MS,
  tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
});

async function runReconcile(tag) {
  try {
    const r = await recording.reconcile();
    if (r.checked) console.log(`[reconcile](${tag}) 检查 ${r.checked} 条, 补收尾 ${r.finalized}, 判定失败 ${r.failed}`);
  } catch (err) {
    console.error(`[reconcile](${tag}) 失败:`, err?.message || err);
  }
}

// 已发起的 track egress: trackSid -> egressId
//   纯内存 map 在重启后失能(egress 还在跑却停不掉)。发起时 websocket_url 里本来就带了
//   track=<sid>, 重启后用 listEgress({active:true}) 从 URL 解析回来即可恢复。
//   恢复失败不影响正确性 —— 最坏退化成旧行为(停止时报 warn)。
const activeEgress = new Map();

// AEC 对照: 链路B 只对普通参会者发布的音频 track 发起,
// 不接管会议媒体本身。worker participant 即使误发音频也不处理。
//
// 用 LiveKit 的 ParticipantInfo.Kind 判定(STANDARD=0 / INGRESS=1 / EGRESS=2 /
// SIP=3 / AGENT=4), 取代原先按 identity 前缀("egress-"/"agent-")猜的做法 ——
// 前缀黑名单改个名字就失效, kind 是服务端在入会时按 grant 打的, 客户端伪造不了。
// kind 缺失(旧版 server 或 webhook 未带该字段)时退回前缀过滤,
// 保持"宁可漏一个内建 participant, 也不误把媒体当成员"的方向。
const KIND_STANDARD = 0;
const KIND_INGRESS = 1;
const KIND_EGRESS = 2;
const KIND_SIP = 3;
const KIND_AGENT = 4;
function isUserParticipantInfo(p) {
  const kind = p?.kind;
  if (typeof kind === "number") {
    return kind === KIND_STANDARD || kind === KIND_SIP || kind === KIND_INGRESS;
  }
  const id = (p?.identity || "").toLowerCase();
  return !(id.startsWith("egress-") || id.startsWith("agent-"));
}

function egressUrl(room, participant, trackSid) {
  // gateway 开了内部鉴权时, WS 握手只能靠 query 带 token(egress 容器无法自定义握手头)
  const auth = AUTH_ENABLED ? `&internal_token=${encodeURIComponent(INTERNAL_TOKEN)}` : "";
  return `${GATEWAY_WS}?room=${room}&participant=${encodeURIComponent(participant)}&track=${trackSid}${auth}`;
}

async function startTrackEgress(room, participant, trackSid) {
  if (activeEgress.has(trackSid)) return;
  const url = egressUrl(room, participant, trackSid);
  console.log(`[egress-ctl] + track ${trackSid}(${participant}) @ ${room} -> ${url}`);
  try {
    const info = await api.egress.startTrackEgress(room, url, trackSid);
    activeEgress.set(trackSid, info.egressId);
    console.log(`  => Egress ${info.egressId} (${info.status})`);
  } catch (err) {
    console.error(`  => 发起失败: ${err.message}`);
  }
}

async function stopTrackEgress(trackSid) {
  const egressId = activeEgress.get(trackSid);
  if (!egressId) return;
  try {
    await api.egress.stopEgress(egressId);
    console.log(`[egress-ctl] - track ${trackSid}: 停止 egress ${egressId}`);
  } catch (err) {
    console.warn(`[egress-ctl] 停止 ${trackSid} 失败: ${err.message}`);
  }
  activeEgress.delete(trackSid);
}

/** 重启后重扫活跃 track egress, 从 websocket_url 的 track= 参数恢复 trackSid -> egressId */
async function recoverActiveTrackEgress() {
  try {
    const infos = await api.egress.listEgress({ active: true });
    let n = 0;
    for (const info of infos || []) {
      // 只认本服务发起的 websocket track egress(发起时 URL 形如 .../ws/egress?...&track=<sid>);
      // 录制类(RoomComposite)由 recording 状态机自己管, 别抢
      if (info.request?.case !== "track" || info.request.value?.case !== "websocketUrl") continue;
      let sid = "";
      try {
        sid = new URL(info.request.value.value).searchParams.get("track") || "";
      } catch {
        continue;
      }
      if (sid && !activeEgress.has(sid)) {
        activeEgress.set(sid, info.egressId);
        n++;
      }
    }
    if (n) console.log(`[egress-ctl] 重启恢复 ${n} 个进行中的 track egress`);
  } catch (err) {
    console.warn(`[egress-ctl] track egress 恢复扫描失败(忽略): ${err.message}`);
  }
}

async function handleEvent(event) {
  const { event: name, participant, track, room } = event || {};

  // Phase 1-E: egress_ended 收尾录制记录(录制 egress 的 room 也走这里)
  if (name === "egress_ended" && event.egressInfo) {
    try {
      await recording.handleEgressEvent(name, event.egressInfo);
    } catch (err) {
      console.error("[recording] egress_ended 处理失败:", err?.message || err);
    }
    return;
  }

  if (!room) return;

  switch (name) {
    case "track_published": {
      // livekit webhook 的 track.type 是枚举数字: 0=AUDIO, 1=VIDEO (兼容字符串 "AUDIO")
      const isAudioTrack = track?.type === 0 || track?.type === "AUDIO";
      if (TRACK_AUTOSTART && isAudioTrack && isUserParticipantInfo(participant) && participant?.identity) {
        startTrackEgress(room.name, participant.identity, track.sid);
      }
      break;
    }
    case "track_unpublished":
      if (track?.sid) stopTrackEgress(track.sid);
      break;
    case "participant_left":
      // 释放该参与者名下所有 track 的 egress
      // (简化: Phase 0 依赖 track_unpublished；此处兜底清空所有已停止的)
      break;
    default:
      break;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 1e5) reject(new Error("body too large"));
    });
    req.on("end", () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch { reject(new Error("invalid json")); }
    });
    req.on("error", reject);
  });
}

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = createServer(async (req, res) => {
  // CORS: 不再无脑 "*"。仅对白名单来源回显 Origin(本服务只应由 token-service 服务端转调,
  // 白名单默认为空 => 不发任何 CORS 头 => 浏览器跨源直接失败)。
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, " + AUTH_HEADER);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  }
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "OPTIONS") {
    res.writeHead(origin && ALLOWED_ORIGINS.has(origin) ? 204 : 403);
    res.end();
    return;
  }

  if (req.method === "POST" && url.pathname === "/webhook") {
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const event = await receiver.receive(body, req.headers.authorization || "");
      try {
        await handleEvent(event);
      } catch (err) {
        console.error("[egress-ctl] handleEvent 异常:", err?.message || err);
      }
      res.writeHead(200);
      res.end("ok");
    } catch (err) {
      console.error("[egress-ctl] webhook 验签失败:", err.message);
      res.writeHead(401);
      res.end("unauthorized");
    }
    return;
  }

  // ---- 内部鉴权闸口 ----
  // 放在 /webhook(自带 LiveKit JWT 验签)之后、所有 /api/recording* 与运维口子之前。
  // /health 保持开放(存活探针, 不含业务数据)。
  // /s3/ 必须一并纳入: 该前缀下的 presign-put 能签出**可写的**直传地址, 是新增的
  // 第二个内部面。它不在 /api/ 前缀里, 若沿用旧条件就等于挂了个免鉴权的签名服务。
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/s3/")) {
    if (!tokenOk(req)) {
      console.warn(`[auth] 拒绝未授权 ${req.method} ${url.pathname} from ${req.socket.remoteAddress}`);
      json(res, 401, { error: "internal token required" });
      return;
    }
  }

  // ---- POST /s3/presign-put: 给附件签一个浏览器直传地址(供 token-service 转调) ----
  //   body { key, expiresIn?, contentType?, withDownload?, downloadName? }
  //   resp { key, bucket, ttlSec, expiresAt, uploadUrl, downloadUrl? }
  // 权限判定不在这里: 谁能对哪篇档案上传/下载附件由 token-service 按可信身份问
  // audio-gateway 得到, 本服务只回答"这个 key 的签名地址是多少"。因此这里既不查库
  // 也不认 viewer —— 多认一套身份只会和上游那套漂开。
  // expiresIn 的键名必须与 presignUpload 的形参逐字相同: 之前这里解构成 expiresSec
  // 再传成 expiresIn, 于是 TTL 恒为默认 900s —— 上游把 ATTACH_GET_TTL_SEC 调成 600
  // 也不会生效, 且没有任何报错, 是最难发现的一种"配了等于没配"。
  if (req.method === "POST" && url.pathname === "/s3/presign-put") {
    try {
      const { key, expiresIn, contentType, withDownload, downloadName } = await readJsonBody(req);
      json(res, 200, await recording.presignUpload({
        key,
        expiresIn,
        contentType,
        withDownload: withDownload === true,
        downloadName,
      }));
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }

  // ---- Phase 1-E: 录制控制 API ----
  // POST /api/recording/start   body {room, title?, operator?}
  //   operator 是录制发起人(token-service 验签 join token 后注入), 落库供标注"谁录的"。
  if (req.method === "POST" && url.pathname === "/api/recording/start") {
    try {
      const { room, title, operator } = await readJsonBody(req);
      const result = await recording.start({ room, title, operator });
      json(res, 200, result);
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // POST /api/recording/stop    body {room, operator?} 或 {egressId}
  //   operator 传入时只停该发起人自己发起的录制(录制是每人一路的私有操作)。
  if (req.method === "POST" && url.pathname === "/api/recording/stop") {
    try {
      const { room, egressId, operator } = await readJsonBody(req);
      const result = await recording.stop({ room, egressId, operator });
      json(res, 200, result);
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // POST /api/recording/stop-all  body {room}
  //   结束会议销毁房间前用: 录制是"每人一路", 该房间可能同时有多路, 必须全部收尾,
  //   否则 deleteRoom 会连带掐断其余几路、那些人的录音永久丢失。
  if (req.method === "POST" && url.pathname === "/api/recording/stop-all") {
    try {
      const { room } = await readJsonBody(req);
      if (!room) throw Object.assign(new Error("missing room"), { httpStatus: 400 });
      json(res, 200, await recording.stopAllInRoom(room));
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // GET /api/recordings[?room=&meetingId=&operator=&withUrl=1]
  //   默认不签 downloadUrl(轻量列表); 试听/下载走 GET /api/recordings/:id/url 按需签。
  //   ?operator= 由 token-service 按验签身份注入, 必须在 SQL 侧过滤: 录制是"每人一路"的
  //   私有内容, 别人的 recording 行本身(发起时间/时长/发起人)就不该下发。此前本处理器
  //   漏读该参数, 下游 store 的过滤能力完整但没人传, 界面又靠客户端二次过滤掩盖了泄漏。
  if (req.method === "GET" && url.pathname === "/api/recordings") {
    try {
      const room = url.searchParams.get("room") ?? undefined;
      const mid = url.searchParams.get("meetingId");
      const meetingId = mid != null && mid !== "" ? Number(mid) : undefined;
      const withUrl = url.searchParams.get("withUrl") === "1";
      const operator = url.searchParams.get("operator") || undefined;
      json(res, 200, { recordings: await recording.list({ room, meetingId, operator, withUrl }) });
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // GET /api/recordings/:id/url -> presigned 试听/下载 URL
  //   ?operator= 由 token-service 按验签身份注入: 录音仅发起人可听(空 = 无令牌的历史页路径)。
  const mUrl = url.pathname.match(/^\/api\/recordings\/(\d+)\/url$/);
  if (req.method === "GET" && mUrl) {
    try {
      json(res, 200, await recording.getUrl(mUrl[1], url.searchParams.get("operator") || undefined));
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // DELETE /api/recordings/:id -> 删除录制(含 MinIO 对象)。
  //   ?operator= 由 token-service 按验签身份注入: 非空时做归属校验(只能删自己发起的)。
  //   会中删除已改为"仅发起人可删"(录制是每人一路的私有内容, 主持人也不该删别人的),
  //   历史页(房间已消失)无令牌 -> operator 为空 -> 放行 + 审计(由 token-service 决定)。
  const mDel = url.pathname.match(/^\/api\/recordings\/(\d+)$/);
  if (req.method === "DELETE" && mDel) {
    try {
      json(res, 200, await recording.remove(mDel[1], url.searchParams.get("operator") || undefined));
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // POST /api/recordings/bulk-delete body {ids: number[], operator?}
  //   批量删除(历史页删整场会议时, 该场次名下的录音一起删; 以及"孤儿(仅录音)"行多选删除)。
  //   operator 由 token-service 按验签身份注入 -> 逐条做归属校验(只能删自己发起的);
  //   为空 = 历史页无令牌/结束会议的系统路径, 放行(归属无从可信识别, 审计由 token-service 记)。
  if (req.method === "POST" && url.pathname === "/api/recordings/bulk-delete") {
    try {
      const { ids, operator } = await readJsonBody(req);
      if (!Array.isArray(ids) || !ids.length) {
        throw Object.assign(new Error("missing ids"), { httpStatus: 400 });
      }
      json(res, 200, await recording.removeMany(ids, operator || undefined));
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }

  // POST /api/recording/force-fail  body {id, reason?}
  //   逃生口: 对账无法覆盖"LiveKit 仍在跑但业务上要放弃"(如录错房间)的情形
  if (req.method === "POST" && url.pathname === "/api/recording/force-fail") {
    try {
      const { id, reason } = await readJsonBody(req);
      if (!id) throw Object.assign(new Error("missing id"), { httpStatus: 400 });
      json(res, 200, await recording.forceFail(id, { reason: reason || "人工终止" }));
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // POST /api/recording/reconcile -> 手动触发一次对账(测试/运维排障用)
  if (req.method === "POST" && url.pathname === "/api/recording/reconcile") {
    try {
      json(res, 200, await recording.reconcile());
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // POST /api/recording/purge -> 手动触发一轮保留策略清理(未启用时回 enabled:false)。
  //   存在的意义: 调整 RECORDING_RETENTION_DAYS 后无需等下个调度周期即可验证效果。
  if (req.method === "POST" && url.pathname === "/api/recording/purge") {
    json(res, 200, await purgeRecordingsNow("manual"));
    return;
  }

  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      activeEgress: activeEgress.size,
      retention: {
        days: RECORDING_RETENTION_DAYS,
        ...purgeState,
        lastAt: purgeState.lastAt ? new Date(purgeState.lastAt).toISOString() : null,
      },
    }));
    return;
  }

  res.writeHead(404);
  res.end("not found");
});

server.listen(PORT, async () => {
  console.log(`[egress-ctl] webhook receiver on :${PORT}/webhook`);
  console.log(
    AUTH_ENABLED
      ? "[auth] 内部鉴权: 开 (INTERNAL_TOKEN 已配置; /webhook 走 LiveKit 验签, /health 开放)"
      : "[auth] ⚠ 内部鉴权: 关 (未设置 INTERNAL_TOKEN) — 本端口可被任意强杀录制/删除录音, 生产必须配置"
  );
  console.log(`  gateway(链路B) -> ${GATEWAY_WS} (track 自动发起: ${TRACK_AUTOSTART ? "开" : "关, EGRESS_TRACK_AUTOSTART=true 打开"})`);
  console.log(`  recording API  -> /api/recording/start|stop, /api/recordings (minio ${S3.endpoint} bucket=${S3.bucket})`);
  console.log(
    RECORDING_RETENTION_DAYS > 0
      ? `  retention      -> 录音保留 ${RECORDING_RETENTION_DAYS} 天, 每 ${Math.round(RECORDING_PURGE_INTERVAL_MS / 3600_000)}h 清理一批(≤500 条)`
      : "  retention      -> 录音永久保留 (RECORDING_RETENTION_DAYS>0 启用清理; 0 是显式选择, 磁盘与合规请自行权衡)"
  );
  // 启动时确保 bucket 存在(失败不阻塞服务)
  try { await recording.ensureBucket(); } catch (err) { console.error(`[recording] bucket 初始化失败: ${err.message}`); }
  // 启动自愈: 补扫 webhook 丢失遗留的非终态录制 + 恢复内存态 track egress 映射。
  // 延后几秒: 等 livekit-server 侧 egress 状态先稳定, 避免把刚结束的误判成消失。
  setTimeout(async () => {
    await runReconcile("startup");
    await recoverActiveTrackEgress();
  }, 5_000).unref();
  // 周期对账(兜底运行期丢 webhook)
  setInterval(() => runReconcile("interval"), RECONCILE_INTERVAL_MS).unref();
  // 保留策略调度(未启用不注册定时器)。启动首扫延后 20s: 不与启动对账抢
  // DB/S3, 且刚重启就大批删除不是好时机 —— 首轮安排在依赖都稳定之后。
  if (RECORDING_RETENTION_DAYS > 0) {
    setTimeout(() => purgeRecordingsNow("startup"), 20_000).unref();
    setInterval(() => purgeRecordingsNow("interval"), RECORDING_PURGE_INTERVAL_MS).unref();
  }
});

// ---- 优雅关闭 ----
// 顺序: 停 HTTP 监听 -> 关 DB 连接池 -> 等 HTTP 真正关掉。
// 连接池必须在不收新请求之后再关: 录制收尾(finalize)会写库, 提前关池会让在途的
// 收尾写失败, 记录卡在非终态 —— 该房间后续既开不了新录也删不掉, 只能等周期对账兜底。
// close() 的回调要等在途请求全部结束, 故放到最后一步等; 空闲 keep-alive 先断开。
// 对账定时器已 unref, 不阻止进程退出, 无需显式 clear。
installShutdown("egress-ctl", async () => {
  let listening;
  await runSteps([
    [
      "http listen",
      () => {
        server.closeIdleConnections?.();
        listening = new Promise((r) => server.close(r));
      },
    ],
    ["recording store", () => recording.store.close?.()],
    ["http server", () => listening],
  ]);
}, 10_000);

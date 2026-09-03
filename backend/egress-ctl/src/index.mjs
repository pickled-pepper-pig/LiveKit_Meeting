// livikit_meeting Phase 0 - 链路B发起端 (事件驱动 / Webhook 版)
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
//       - http://host.docker.internal:7889/webhook
//
// 运行:
//   npm start
//   (可选) MIN_SEG_MS / EGRESS_GATEWAY_WS 见环境变量
import { WebhookReceiver, LiveKitAPI } from "livekit-server-sdk";
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RecordingStore } from "./recordingStore.js";
import { RecordingService } from "./recordingService.js";

// 加载本服务目录下的 .env(DB_* / S3_* 等; 与 audio-gateway 一致)
const __dirname = path.dirname(fileURLToPath(import.meta.url));
(function loadDotenv() {
  const f = path.join(__dirname, "..", ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
})();

const API_URL = process.env.LIVEKIT_SERVER_URL ?? "http://localhost:7880";
const API_KEY = process.env.LIVEKIT_API_KEY ?? "devkey";
const API_SECRET = process.env.LIVEKIT_API_SECRET ?? "devsecret_please_change_in_production";
const GATEWAY_WS = process.env.EGRESS_GATEWAY_WS ?? "ws://host.docker.internal:7882/ws/egress";
const PORT = Number(process.env.EGRESS_CTL_PORT ?? 7889);
// 链路B(Track Egress -> Fake ASR)是 Phase 0 的 AEC 对照遗留: 录制已整体切到
// RoomComposite + 真实 ASR 后, 每场会议仍会为每条音轨白起一个 egress(产物直接丢弃)。
// 默认关闭; 需要重做 A/B 对照时 EGRESS_TRACK_AUTOSTART=true 打开即可。
const TRACK_AUTOSTART = (process.env.EGRESS_TRACK_AUTOSTART ?? "false") === "true";

// ---- Phase 1-E: 会议录制 (RoomCompositeEgress 混音音频 -> MinIO) ----
const DB = {
  host: process.env.DB_HOST ?? "localhost",
  port: Number(process.env.DB_PORT ?? 1433),
  user: process.env.DB_USER ?? "sa",
  password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
  database: process.env.DB_NAME ?? "livikit",
  encrypt: (process.env.DB_ENCRYPT ?? "false") === "true",
};
const S3 = {
  endpoint: process.env.S3_ENDPOINT ?? "http://localhost:9000",
  signEndpoint: process.env.S3_PUBLIC_ENDPOINT ?? "http://localhost:9000",
  accessKey: process.env.S3_ACCESS_KEY ?? "livikitmgmt",
  secretKey: process.env.S3_SECRET_KEY ?? "livikitmgmt_secret",
  bucket: process.env.S3_BUCKET ?? "egress",
  region: process.env.S3_REGION ?? "us-east-1",
};

// 状态机对账: webhook 是 fire-and-forget, 丢一条 egress_ended 就会让录制永久卡在
// 非终态(该房间开不了新录也删不掉)。周期对账 + 启动补扫是唯一的自愈路径。
const RECONCILE_INTERVAL_MS = Number(process.env.RECONCILE_INTERVAL_MS ?? 60_000);
const RECONCILE_GRACE_MS = Number(process.env.RECONCILE_GRACE_MS ?? 300_000);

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
function isUserParticipantInfo(p) {
  // LiveKit webhook 里, 人为参会者 identity 通常不是 internal agent。
  // 这里简单拒绝 egress-ctl 自身与明显 agent identity。
  const id = (p?.identity || "").toLowerCase();
  return !(id.startsWith("egress-") || id.startsWith("agent-"));
}

function egressUrl(room, participant, trackSid) {
  return `${GATEWAY_WS}?room=${room}&participant=${encodeURIComponent(participant)}&track=${trackSid}`;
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
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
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

  // ---- Phase 1-E: 录制控制 API ----
  // POST /api/recording/start   body {room, title?}
  if (req.method === "POST" && url.pathname === "/api/recording/start") {
    try {
      const { room, title } = await readJsonBody(req);
      const result = await recording.start({ room, title });
      json(res, 200, result);
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // POST /api/recording/stop    body {room} 或 {egressId}
  if (req.method === "POST" && url.pathname === "/api/recording/stop") {
    try {
      const { room, egressId } = await readJsonBody(req);
      const result = await recording.stop({ room, egressId });
      json(res, 200, result);
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // GET /api/recordings[?room=&meetingId=&withUrl=1]
  //   默认不签 downloadUrl(轻量列表); 试听/下载走 GET /api/recordings/:id/url 按需签。
  if (req.method === "GET" && url.pathname === "/api/recordings") {
    try {
      const room = url.searchParams.get("room") ?? undefined;
      const mid = url.searchParams.get("meetingId");
      const meetingId = mid != null && mid !== "" ? Number(mid) : undefined;
      const withUrl = url.searchParams.get("withUrl") === "1";
      json(res, 200, { recordings: await recording.list({ room, meetingId, withUrl }) });
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // GET /api/recordings/:id/url -> presigned 试听/下载 URL
  const mUrl = url.pathname.match(/^\/api\/recordings\/(\d+)\/url$/);
  if (req.method === "GET" && mUrl) {
    try {
      json(res, 200, await recording.getUrl(mUrl[1]));
    } catch (err) {
      json(res, err.httpStatus ?? 500, { error: err.message });
    }
    return;
  }
  // DELETE /api/recordings/:id -> 删除录制(含 MinIO 对象); 权限由 token-service 校验
  const mDel = url.pathname.match(/^\/api\/recordings\/(\d+)$/);
  if (req.method === "DELETE" && mDel) {
    try {
      json(res, 200, await recording.remove(mDel[1]));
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

  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, activeEgress: activeEgress.size }));
    return;
  }

  res.writeHead(404);
  res.end("not found");
});

server.listen(PORT, async () => {
  console.log(`[egress-ctl] webhook receiver on :${PORT}/webhook`);
  console.log(`  gateway(链路B) -> ${GATEWAY_WS} (track 自动发起: ${TRACK_AUTOSTART ? "开" : "关, EGRESS_TRACK_AUTOSTART=true 打开"})`);
  console.log(`  recording API  -> /api/recording/start|stop, /api/recordings (minio ${S3.endpoint} bucket=${S3.bucket})`);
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
});

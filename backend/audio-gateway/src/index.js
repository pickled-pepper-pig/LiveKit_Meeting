// livikit_meeting Phase 0 - Audio Gateway 主入口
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
// 指标 livikit_audit_purge_deleted_total 是 counter(单调累计), 若拿 lastDeleted 去填,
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
    })
  : new MemoryTranscriptStore();

// ---- 会中滚动摘要的触发器(见 rollingSummary.js) ----
// 触发在这里、抽取在 token-service: 本服务知道"哪场会议正在本机进行", 那边才持有 LLM。
// TOKEN_SERVICE_HTTP 留空即整体关闭(单机开发/未部署 token-service 时不必改代码)。
const TOKEN_SERVICE_HTTP = (process.env.TOKEN_SERVICE_HTTP ?? "").trim().replace(/\/$/, "");
const ROLLING_SUMMARY_EVERY = Number(process.env.ROLLING_SUMMARY_EVERY_SEGS ?? 150);
const rollingSummary = createRollingSummary({
  store: transcriptStore,
  tokenServiceHttp: TOKEN_SERVICE_HTTP,
  internalToken: INTERNAL_TOKEN,
  everySegs: ROLLING_SUMMARY_EVERY,
  // 粗筛步长取阈值的 1/3: 触发点最多比阈值晚 1/3 个周期, 而问库的次数降到 1/50 条一次
  checkStride: Math.max(1, Math.round(ROLLING_SUMMARY_EVERY / 3)),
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

    line("livikit_gateway_up", "Always 1 when the gateway serves metrics.", "gauge", "", 1);
    line("livikit_gateway_uptime_seconds", "Process uptime.", "counter", "", process.uptime());
    line(
      "livikit_gateway_process_resident_bytes",
      "Resident set size of the gateway process.",
      "gauge",
      "",
      mem.rss
    );
    line(
      "livikit_gateway_heap_used_bytes",
      "V8 heap currently in use.",
      "gauge",
      "",
      mem.heapUsed
    );

    // 两条链路各自一份带 link 标签的序列(链路A=浏览器 Worklet, B=Egress)
    out.push(
      "# HELP livikit_audio_link_bytes_total PCM bytes received per link.",
      "# TYPE livikit_audio_link_bytes_total counter",
      "# HELP livikit_audio_link_packets_total PCM frames received per link.",
      "# TYPE livikit_audio_link_packets_total counter",
      "# HELP livikit_audio_link_active Active connections per link.",
      "# TYPE livikit_audio_link_active gauge"
    );
    for (const link of ["A", "B"]) {
      out.push(
        `livikit_audio_link_bytes_total{link="${link}"} ${m(linkStats[link].bytes)}`,
        `livikit_audio_link_packets_total{link="${link}"} ${m(linkStats[link].packets)}`,
        `livikit_audio_link_active{link="${link}"} ${m(activeLinks[link].size)}`
      );
    }

    line("livikit_participants", "Tracked participants across both links.", "gauge", "", participants.size);
    line("livikit_rooms", "Rooms with at least one tracked participant.", "gauge", "", rooms.size);
    line("livikit_transcript_watchers", "Subtitle subscribers (/ws/audio?subscribe).", "gauge", "", transcriptWatchers.size);

    line("livikit_asr_enabled", "1 when ASR forwarding is enabled.", "gauge", "", asr.enabled ? 1 : 0);
    line("livikit_asr_sessions_active", "Live ASR sessions.", "gauge", "", asr.active ?? 0);
    line("livikit_asr_sessions_capacity", "Max concurrent ASR sessions.", "gauge", "", asr.capacity ?? 0);

    line("livikit_store_meetings_total", "Meeting rows persisted.", "gauge", "", store.meetings);
    line("livikit_store_segments_total", "Transcript segments persisted.", "gauge", "", store.segments);
    line("livikit_store_audit_rows", "Rows currently in dbo.Meet_AuditLog.", "gauge", "", store.audit ?? -1);
    // 库不可用时 store.stats() 返回 -1: 直接把 -1 交给告警规则比伪装成 0 有用得多。
    line("livikit_store_available", "1 when the transcript store answers.", "gauge", "", store.error ? 0 : 1);

    // 滚动摘要: 只有 enabled / fired / failed 三个值得盯。
    // enabled=0 说明 TOKEN_SERVICE_HTTP 没配(功能整档关闭), 与"配了但一次都没触发"
    // 是两件必须能区分的事 —— 后者意味着长会议的问答又退化成只看最近几百条了。
    line("livikit_rolling_summary_enabled", "1 when rolling summary triggering is configured.", "gauge", "", rollingSummary.enabled ? 1 : 0);
    line("livikit_rolling_summary_fired_total", "Summary rounds dispatched since boot.", "counter", "", rollingSummary.stats.fired);
    line("livikit_rolling_summary_failed_total", "Summary rounds that failed (cursor unchanged, retried next round).", "counter", "", rollingSummary.stats.failed);
    line("livikit_rolling_summary_busy_total", "Checks skipped because a round was already in flight.", "counter", "", rollingSummary.stats.busy);
    line("livikit_rolling_summary_last_timestamp_seconds", "Unix time of the last dispatched round (0 = never).", "gauge", "", rollingSummary.stats.lastAt ? Math.floor(rollingSummary.stats.lastAt / 1000) : 0);

    line(
      "livikit_audit_purge_runs_total",
      "Audit retention sweeps performed since boot.",
      "counter",
      "",
      auditPurge.runs
    );
    line(
      "livikit_audit_purge_deleted_total",
      "Audit rows removed by the retention policy since boot.",
      "counter",
      "",
      auditPurge.totalDeleted
    );
    line(
      "livikit_audit_purge_last_deleted",
      "Audit rows removed by the most recent retention sweep.",
      "gauge",
      "",
      auditPurge.lastDeleted
    );
    line(
      "livikit_audit_purge_last_timestamp_seconds",
      "Unix time of the last retention sweep (0 = never).",
      "gauge",
      "",
      auditPurge.lastAt ? auditPurge.lastAt / 1000 : 0
    );
    line(
      "livikit_audit_purge_failures_total",
      "Retention sweeps that could not run (store unavailable).",
      "counter",
      "",
      auditPurge.failed
    );
    line(
      "livikit_audit_retention_days",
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
  //   这个只新增、按 TextKey 去重、绝不改动已有行, 服务每 150 条一轮的周期性抽取。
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
  //   GET /qa-context?meetingId=N[&tail=K][&speaker=X]   或   ?room=X
  //   -> { meetingId, room, totalSegs, coveredToSegId, summaries[], tailTotal,
  //        tailDropped, firstSegMs, tail[] }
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
    const tail = await transcriptStore.listRecentSegmentsAfter(mid, tailFrom, tailWant, speaker);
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
      // 未覆盖部分被 tail 截掉时如实报告: token-service 据此在答案里写明范围(见 §11 4.4)。
      // 沉默地少给, 就是这一整套改动要消灭的那个"悄悄失忆"。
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
        const qa = await transcriptStore.listQa(meetingId);
        if (!qa) return json(404, { error: `meeting ${meetingId} not found` });
        return json(200, qa);
      }
      const room = String(url.searchParams.get("room") ?? "").trim();
      if (room) {
        const qa = await transcriptStore.listQaByRoom(room);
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
      // 把同一场会议劈成两场(见 _meetingForJoin)。纯聊天不开转写的会议 gateway 没有
      // 房间存活信号, 只能依赖"上一条聊天在宽限内"—— 聊天本身会刷新最后活动时间,
      // 只有连续静默超宽限后的第一条聊天会被切场, 这是该场景下可接受的残留边界。
      const result = await transcriptStore.appendChat(body, {
        peersAlive: roomALinks.get(String(body?.room ?? "")) ?? 0,
        lastEmptyAt: roomLastEmptyAt.get(String(body?.room ?? "")) ?? null,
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
    const res = await transcriptStore.startNewMeeting(room, {
      force: body?.force === true,
      peersAlive: roomALinks.get(room) ?? 0,
      lastEmptyAt: roomLastEmptyAt.get(room) ?? null,
    });
    if (!res) return json(503, { ok: false, error: "store unavailable" });
    // 开轮/续场已确认场次(probe/force 都保留建场语义), 首条音频无需再 forceNew
    if (res.meetingId != null) roomMeetingAbsent.delete(room);
    // 声纹注册表与持久层同步换场: 只在真开了新轮时轮换(续场时轮换会让编号中途跳号,
    // 且把进行中的会话与上一场质心割裂)。判据不等价, 见 AsrSessionManager.rotateEpoch。
    if (res.openedNew) asrManager?.rotateEpoch(room);
    return json(200, { ok: true, room, meetingId: res.meetingId, openedNew: res.openedNew });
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
    const written = await transcriptStore.setMeetingHost(body?.meetingId, body?.host);
    return json(200, { ok: true, written });
  }

  // ---- 历史页批量删除会议场次 ----
  // 由 token-service 转发(鉴权+审计在那边)。本端点只做持久层的级联删除:
  //   body { meetingIds: number[] }
  // 返回 { ok, deleted, recordingIds, notFound } —— recordingIds 是受影响录音的 id,
  // 调用方(token-service)需再转 egress-ctl 删 MinIO 文件, 否则录音文件残留。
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
    const res = await transcriptStore.deleteMeetings(ids);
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
          // 收尾摘要: 把最后不足一个阈值的尾巴也摘掉(会议尾声往往正是敲定决议的段落)。
          // 刻意**只**挂在这里, 不挂到启动时的孤儿场次对账循环 —— 那会在进程一起来就为
          // 一堆陈年会议打 LLM, 既贵又像"没人碰它它自己动了"的诡异行为。
          rollingSummary.flushMeeting(identity.room);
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
  // TCP 半开、close 事件迟迟不来。候选 = active 且最后活动空闲超 10min;
  // 但 roomALinks 里有活跃链路A 的房间是本进程正在服务的会议, 必须跳过
  // (纯录音不开转写的长会议没有转写落库, 只看空闲会误杀)。
  setInterval(async () => {
    try {
      const stale = await transcriptStore.findStaleActiveMeetings?.(600);
      for (const m of stale ?? []) {
        if (roomALinks.get(m.roomName)) continue;
        if (await transcriptStore.endMeetingById?.(m.id)) {
          console.log(`[persist] 运行期对账: 结束孤儿场次 #${m.id} room=${m.roomName}`);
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
  console.log(
    AUDIT_RETENTION_DAYS > 0
      ? `[audit] 保留策略: ${AUDIT_RETENTION_DAYS} 天 (每 ${Math.round(AUDIT_PURGE_INTERVAL_MS / 3600000)}h 清理一次)`
      : "[audit] ⚠ 保留策略: 永久保留 (AUDIT_RETENTION_DAYS=0) — 含身份与 IP 的流水不过期, 生产建议设上限"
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

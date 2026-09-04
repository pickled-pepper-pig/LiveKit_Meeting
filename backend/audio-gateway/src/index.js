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

const PORT = Number(process.env.AUDIO_GATEWAY_PORT ?? 7882);

// ---- Phase 5-A: 内部共享密钥鉴权 ----
// 本服务(:7882)与 egress-ctl(:7889) 一样属于内部服务, 只应由 token-service(代理+权限层)、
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

// ASR 目标采样率: 无论上游(链路A/Egress)是多少, 统一归一到此值 (文档 §7)
const ASR_SAMPLE_RATE = Number(process.env.ASR_TARGET_SAMPLE_RATE ?? 16000);
const normalizer = new AudioNormalizer({ targetSampleRate: ASR_SAMPLE_RATE, channels: 1 });

// ---- Phase 1-A: 真实 ASR(backend/asr-service, 从 jitsi/silan-asr-service 迁移) 配置 ----
// 链路A 的 PCM 归一化后送 asr-service; 链路B 仍走 Fake(供 A/B 对照)。
// ASR_ENABLED=false 时完全回退到 Phase 0 的 Fake ASR 行为。
const ASR_ENABLED = (process.env.ASR_ENABLED ?? "true") !== "false";
// asr-service 原生 WebSocket 地址(双模型: paraformer-zh-streaming / SenseVoiceSmall)
const ASR_URL = process.env.ASR_URL ?? "ws://localhost:7891";
const ASR_CHUNK_SAMPLES = Number(process.env.ASR_CHUNK_SAMPLES ?? 9600);
const ASR_MAX_SESSIONS = Number(process.env.ASR_MAX_SESSIONS ?? 4);

// ---------- 每 participant 的状态 ----------
// key: `${link}:${room}:${participant}`
const participants = new Map();

// Track 1: 房间链路A 活跃连接计数(用于"最后一人离开 -> 会议结束"判定)
const roomALinks = new Map();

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
      port: Number(process.env.DB_PORT ?? 1433),
      user: process.env.DB_USER ?? "sa",
      password: process.env.DB_PASSWORD ?? "",
      database: process.env.DB_NAME ?? "livikit",
      encrypt: (process.env.DB_ENCRYPT ?? "false") === "true",
      trustServerCertificate: (process.env.DB_TRUST_SERVER_CERTIFICATE ?? "true") === "true",
    })
  : new MemoryTranscriptStore();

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
    };
    participants.set(key, p);
  }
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

  // ---- 临时调试: 链路A 振幅 ----
  p.dbgPkts = (p.dbgPkts || 0) + 1;
  if (header.link === "A" && p.dbgPkts % 100 === 0) {
    let maxRaw = 0;
    for (let i = 0; i < pcmBuffer.length; i += 2) {
      const a = Math.abs(pcmBuffer.readInt16LE(i));
      if (a > maxRaw) maxRaw = a;
    }
    let maxNorm = 0;
    for (let i = 0; i < normalized.length; i += 2) {
      const a = Math.abs(normalized.readInt16LE(i));
      if (a > maxNorm) maxNorm = a;
    }
    console.log(`[dbg-A] ${header.participant} pkt=${p.dbgPkts} rawMax=${maxRaw} normMax=${maxNorm}`);
  }

  // ---- Phase 1-B: 链路A 门控判定(AEC 收敛窗口 + 远端 holdover) ----
  let gate = { gated: false };
  if (header.link === "A") {
    gate = gateObserver.update({ room: header.room, participant: header.participant, pcm16kS16le: normalized });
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

function emitSegment(p) {
  if (p.speechBuf.length < 1600) return; // 过短丢弃
  const seg = fakeASR.recognize(p.speechBuf, p);
  p.speechBuf = Buffer.alloc(0);
  if (seg && seg.text) {
    seg.link = p.link;
    seg.kind = "final"; // 与 ASR 的 partial/final 统一字段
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
  if (url.pathname === "/meetings") {
    json(200, { meetings: await transcriptStore.listMeetings() });
    return;
  }

  // ---- Phase 4: AI 纪要(决策/待办/标题)读写 ----
  // 前端只连同源 token-service(:7890), 这里由 token-service 服务端转调, 故无 CORS。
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

wss.on("connection", (ws, req) => {
  let identity = null;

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
        if (identity.link === "A") {
          asrManager?.getOrCreate({
            room: identity.room,
            participant: identity.participant,
            asrModel: identity.asrModel,
          });
          // Track 1: 记录参会者加入 + 房间链路A 连接计数(用于会议结束判定)
          transcriptStore.markParticipantJoined(identity.room, identity.participant);
          roomALinks.set(identity.room, (roomALinks.get(identity.room) ?? 0) + 1);
        }
      } catch {
        ws.close(1008, "invalid identity frame");
      }
      return;
    }

    // 文本控制帧(注册完成后): { type:"set_model", asrModel } -> 以新模型重建该参与者 session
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
      feedParticipant({
        link: identity.link,
        room: identity.room,
        participant: header.participant || identity.participant,
        track: header.track || identity.track,
        sampleRate: header.sampleRate,
        channels: header.channels,
        bytesPerSample: header.bytesPerSample,
      }, pcm);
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
          transcriptStore.endMeeting(identity.room);
          console.log(`[persist] meeting ended room=${identity.room}`);
        } else {
          roomALinks.set(identity.room, left);
        }
      }
    }
  });

  // 若该连接是 transcript 订阅者（query ?subscribe=1）
  if (new URL(req.url, `http://${req.headers.host}`).searchParams.get("subscribe") === "1") {
    transcriptWatchers.add(ws);
    console.log(`[gateway] subscribe +1 (watchers=${transcriptWatchers.size}) url=${req.url}`);
    ws.on("close", () => {
      transcriptWatchers.delete(ws);
      console.log(`[gateway] subscribe -1 (watchers=${transcriptWatchers.size})`);
    });
  }
});

function broadcastTranscript(seg) {
  const msg = JSON.stringify({ type: "transcript", ...seg });
  let n = 0;
  for (const ws of transcriptWatchers) {
    if (ws.readyState === 1) { ws.send(msg); n++; }
  }
  const lat = seg.latencyMs != null ? ` | latency=${seg.latencyMs}ms` : "";
  console.log(`[transcript] [${seg.link}] ${seg.participant}: ${seg.text}${lat} (sent=${n}/${transcriptWatchers.size})`);

  // ---- Track 1: 只持久化 final(partial 是实时预览, 会被 final 覆盖) ----
  if (seg.kind === "final") {
    transcriptStore.appendSegment(seg).then((row) => {
      console.log(`[persist] ${seg.room} #${row.id} speaker=${row.speaker} over=${row.speakerOverridden ? 1 : 0} "${seg.text}"`);
    }).catch((err) => {
      console.log(`[persist] ERROR ${err.message}`);
    });
  }
}

// 非 transcript 的 ASR 状态事件(如 capacity_exceeded / session_failed), 同样广播给订阅者
function broadcastStatus(evt) {
  const msg = JSON.stringify(evt);
  let n = 0;
  for (const ws of transcriptWatchers) {
    if (ws.readyState === 1) { ws.send(msg); n++; }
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

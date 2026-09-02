// ASR Session 管理 (backend/asr-service 原生 WebSocket)
//
// 以 `${room}:${participant}`(忽略 link, 避免 A/B 双路重复送音频) 为 key
// 维护每个 participant 的 ASR session, 并做:
//   1) 容量限制(ASR_MAX_SESSIONS), 超限发 asr_status: capacity_exceeded
//   2) partial/final/status 事件统一回调给 gateway(index.js) 广播
//   3) asrModel 透传: 首个 link A 连接的注册帧决定该 participant session 的模型
//
// 说明: "one participant -> one active ASR session"。

import { ParticipantAsrSession, END_FLUSH_MS } from "./participantAsrSession.js";

export class AsrSessionManager {
  constructor({ url, chunkSamples, maxSessions, onTranscript, onStatus, log }) {
    this.url = url;
    this.chunkSamples = chunkSamples;
    this.maxSessions = maxSessions;
    this.onTranscript = onTranscript; // (seg) => void
    this.onStatus = onStatus;         // (statusEvt) => void
    this.log = log || (() => {});
    this.sessions = new Map(); // `${room}:${participant}` -> ParticipantAsrSession
  }

  key(room, participant) {
    return `${room}:${participant}`;
  }

  getOrCreate({ room, participant, asrModel }) {
    const key = this.key(room, participant);
    const model = asrModel || "SenseVoiceSmall";
    const existing = this.sessions.get(key);
    // closing(收尾中)的 session 不可复用: 客户端断开后 15s 内重连(如刷新页面)
    // 必须新建 session, 否则音频会被永久丢弃
    if (existing && existing.state !== "closed" && existing.state !== "closing") {
      // 模型未变 -> 复用现有 session
      if (existing.asrModel === model) return existing;
      // 会议内切换了识别模型 -> 结束旧 session, 用新模型重建
      this.log(`[asr] model changed ${existing.asrModel} -> ${model} for ${key}, restarting session`);
      existing.end();
    }

    if (this.sessions.size >= this.maxSessions) {
      const evt = { type: "asr_status", status: "capacity_exceeded", room, participant, capacity: this.maxSessions };
      this.log(`[asr] capacity_exceeded (max=${this.maxSessions}) for ${key}`);
      this.onStatus?.(evt);
      return null;
    }

    const session = new ParticipantAsrSession({
      room,
      participant,
      url: this.url,
      chunkSamples: this.chunkSamples,
      asrModel: model,
      onEvent: (evt) => {
        if (evt.type === "transcript") this.onTranscript?.(evt);
        else this.onStatus?.(evt);
      },
      log: this.log,
    });
    this.sessions.set(key, session);
    session.start();
    return session;
  }

  feed(room, participant, pcm16kS16le) {
    const s = this.sessions.get(this.key(room, participant));
    if (!s || s.state === "closed") return;
    s.feedPcm(pcm16kS16le);
  }

  endParticipant(room, participant) {
    const key = this.key(room, participant);
    const s = this.sessions.get(key);
    if (!s) { this.log(`[asr] endParticipant: no session for ${key}`); return; }
    this.log(`[asr] endParticipant ${key} state=${s.state}`);
    s.end();
    // 等 end_session finalize 结果推完、session 真正销毁后再清理(map 删除), 避免与新 session 连接并发
    setTimeout(() => {
      if (this.sessions.get(key) === s && s.state === "closed") this.sessions.delete(key);
      else if (this.sessions.get(key) === s) this.log(`[asr] endParticipant cleanup skipped ${key} state=${s.state}`);
    }, END_FLUSH_MS + 1000);
  }

  stats() {
    return {
      enabled: true,
      capacity: this.maxSessions,
      active: this.sessions.size,
      sessions: [...this.sessions.values()].map((s) => s.stats()),
    };
  }

  closeAll() {
    for (const s of this.sessions.values()) s.end();
    this.sessions.clear();
  }
}

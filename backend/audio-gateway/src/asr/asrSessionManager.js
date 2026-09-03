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
    this._rebuildAt = new Map(); // key -> 上次由音频帧触发重建的时刻(5s 冷却)
    this._lastModel = new Map(); // key -> 最近一次请求的模型(自动重建时沿用)
  }

  key(room, participant) {
    return `${room}:${participant}`;
  }

  getOrCreate({ room, participant, asrModel }) {
    const key = this.key(room, participant);
    const model = asrModel || "SenseVoiceSmall";
    this._lastModel.set(key, model);
    const existing = this.sessions.get(key);
    // closed/closing 的 session 不可复用:
    //   - closing: 客户端断开后 15s 内重连(如刷新页面)必须新建, 否则音频被永久丢弃
    //   - closed:  重连耗尽 give_up 后 WS 已死; 若仍"复用"它, feed 静默丢弃、
    //              字幕永久死亡且不再重连 —— 必须重建
    if (existing && existing.state !== "closed" && existing.state !== "closing") {
      // 模型未变 -> 复用现有 session
      if (existing.asrModel === model) return existing;
      // 会议内切换了识别模型:
      //   1) 送完不足一个 chunk 的残余音频 -> end_session 冲刷时一并识别, 旧模型文本不丢
      //   2) end() 触发 asr-service end_session: 旧模型已积累话段立即出 final(带旧 asrModel)
      //   3) 分割线事件(model_switching)必须等旧 session 销毁(其冲刷 final 全部广播完,
      //      SenseVoice 尾段 API 识别可能耗时数秒)后再发 -> 前端先见旧文本、再见分割线
      this.log(`[asr] model changed ${existing.asrModel} -> ${model} for ${key}, restarting session`);
      existing.flushResidual();
      existing.onFlushed = (s) => {
        this.onStatus?.({
          type: "asr_status",
          status: "model_switching",
          room,
          participant,
          fromModel: s.asrModel,
          toModel: model,
        });
      };
      existing.end();
    }

    // 同 key 的旧 session(closing/closed)即将被新 session 替换: 不占新增名额。
    // (模型热切全员重建时, 若按 map.size 判定会误报 capacity_exceeded 导致切换失败)
    const sizeIfReplaced = this.sessions.size - (this.sessions.has(key) ? 1 : 0);
    if (sizeIfReplaced >= this.maxSessions) {
      // 满员时先回收已死的占位行(重连耗尽/收尾完成但清理定时器未到), 避免死占用
      for (const [k, s] of this.sessions) {
        if (s.state === "closed") this.sessions.delete(k);
      }
      const nowSize = this.sessions.size - (this.sessions.has(key) ? 1 : 0);
      if (nowSize < this.maxSessions) {
        this.log(`[asr] ${key} 满员回收后获得名额 (now=${this.sessions.size}/${this.maxSessions})`);
      } else {
        const evt = { type: "asr_status", status: "capacity_exceeded", room, participant, capacity: this.maxSessions };
        this.log(`[asr] capacity_exceeded (max=${this.maxSessions}) for ${key}`);
        this.onStatus?.(evt);
        return null;
      }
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
      onClosed: (s) => {
        // 从 map 摘除释放容量名额(仅限 map 里仍是这个 session 时, 防误删重建后的新 session)
        if (this.sessions.get(key) === s) {
          this.sessions.delete(key);
          this.log(`[asr] session removed from manager ${key} (capacity released)`);
        }
      },
      log: this.log,
    });
    this.sessions.set(key, session);
    session.start();
    return session;
  }

  feed(room, participant, pcm16kS16le) {
    const key = this.key(room, participant);
    let s = this.sessions.get(key);
    if (!s || s.state === "closed") {
      // session 没了(启动时 asr-service 不可达 / 重连耗尽 give_up 被摘除):
      // 旧行为是静默丢音频, 字幕永久死亡。这里由后续音频帧自动重建,
      // 5s 冷却防 asr-service 长时间宕机时逐帧打日志/刷 capacity 事件。
      const last = this._rebuildAt.get(key) ?? 0;
      if (Date.now() - last < 5000) return;
      this._rebuildAt.set(key, Date.now());
      this.log(`[asr] ${key} session 缺失(state=${s?.state ?? "none"}), 由音频帧触发重建`);
      s = this.getOrCreate({ room, participant, asrModel: this._lastModel.get(key) });
      if (!s) return;
    }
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
    this._rebuildAt.clear();
    this._lastModel.clear();
  }
}

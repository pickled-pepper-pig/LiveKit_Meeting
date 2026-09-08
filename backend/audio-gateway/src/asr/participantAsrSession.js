// 单个 participant 的 ASR Session 状态机 (backend/asr-service 原生 WebSocket 协议)
//
// 职责:
//   1) 持有 asr-service 的一个 WS 连接(一个连接=一个 session)
//   2) 16k mono s16le PCM -> 按 chunkSamples 攒包 -> base64 audio_chunk
//   3) partial/final/processing 归一化为可广播的 transcript 事件(onEvent);
//      final 上的 seg.spk_sim_self 归一化为 evt.spkSim.self(声纹观测值, 见下方注释)
//   4) 断线重连: 记录 session_id / disconnect_time / reconnect_time / lost_audio_duration,
//      断线期间缓冲音频(上限 RECONNECT_BUFFER_MS), 重连后补发
//
// 生命周期: start() -> (connecting -> connected) -> feedPcm()* -> end() -> closed
// 状态: idle / connecting / connected / reconnecting / closing / closed

import { createAsrAdapter } from "./asrAdapter.js";

const CHUNK_SAMPLES_DEFAULT = 9600; // 600ms @16k, 与 paraformer chunk_stride(10*960) 对齐
const RECONNECT_BUFFER_MS = 2000;   // 断线期间最多缓冲 2s 音频
const RECONNECT_DELAYS = [1000, 2000, 4000, 8000];
export const END_FLUSH_MS = 15000;  // end_session 后等待 finalize 结果的时间(SenseVoice 尾段 API 识别可能耗时 10s+)

export class ParticipantAsrSession {
  constructor({ room, participant, url, chunkSamples, asrModel, spkMode, diarEpoch, onEvent, onClosed, onFlushed, log }) {
    this.room = room;
    this.participant = participant;
    this.url = url;
    this.chunkSamples = chunkSamples || CHUNK_SAMPLES_DEFAULT;
    this.asrModel = asrModel || "SenseVoiceSmall";
    // "self"(默认, 只观测) | "diarize"(单采集端多人分离); 与 asrModel 同为会话级属性,
    // 变化时由 manager 重建 session(与模型热切同一路径)
    this.spkMode = spkMode === "diarize" ? "diarize" : "self";
    // 场次代号(asr-service 侧说话人注册表的键). 由 manager 在建 session 时给定并在
    // 重连时复用: 一场会议中途换值会让说话人编号重排, 屏幕上已有的标签集体跳号。
    this.diarEpoch = diarEpoch || "";
    this.onEvent = onEvent; // (evt) => void, evt 直接可广播给订阅者
    // 进入 closed 时回调(含重连耗尽的 give_up): manager 借它从 map 摘除、释放容量名额
    this.onClosed = onClosed || (() => {});
    // 收尾(final 冲刷)完成后回调: 模型热切时借它在"旧模型文本全部推完"后发分割线事件
    this.onFlushed = onFlushed || (() => {});
    this.log = log || (() => {});

    this.state = "idle";
    this.adapter = null;
    this.sessionId = null;
    this.connected = false;
    this.sessionStartWallMs = 0;
    this.disconnectTime = 0;
    this.reconnectAttempt = 0;
    this.closed = false;
    this.timer = null;
    this.lastInterimText = "";

    this.chunkBuf = Buffer.alloc(0);
    this.pendingAudio = [];
    this.pendingSamples = 0;
    // 最近一次实际送达到 ASR 的 PCM 时刻(实机联调测 首字/partial/final 延迟)
    this.lastPcmMs = 0;
  }

  start() {
    if (this.state !== "idle") return;
    this.closed = false;
    this._connect();
  }

  _connect() {
    if (this.closed) return;
    this.state = "connecting";
    this.adapter = createAsrAdapter({
      url: this.url,
      onOpen: () => {
        this.adapter.startSession({
          room: this.room,
          participant: this.participant,
          speakerName: this.participant,
          asrModel: this.asrModel,
          spkMode: this.spkMode,
          diarEpoch: this.diarEpoch,
        });
        this.sessionStartWallMs = Date.now();
      },
      onMessage: (data) => this._onMessage(data),
      onError: (err) => this.log(`[asr:${this.room}:${this.participant}] connect_error ${err.message}`),
      onClose: (code) => this._onDisconnected(`ws_close_${code}`),
    });
  }

  _onMessage(data) {
    if (!data || typeof data !== "object") return;

    // start_session ack
    if (data.session_started) {
      this.sessionId = data.session_id;
      this.state = "connected";
      this.connected = true;

      if (this.pendingSamples > 0 || this.disconnectTime > 0) {
        const lostMs = this.disconnectTime ? Date.now() - this.disconnectTime : 0;
        this.log(
          `[asr:${this.room}:${this.participant}] RECONNECTED session=${this.sessionId} lost_audio_ms=${Math.round(lostMs)} flush_pending_ms=${Math.round(this.pendingSamples / 16)}`
        );
        this._flushPending();
      } else {
        this.log(`[asr:${this.room}:${this.participant}] CONNECTED session=${this.sessionId} model=${this.asrModel}`);
      }
      this.disconnectTime = 0;
      this.reconnectAttempt = 0;
      return;
    }

    // SenseVoice 识别中信号(有人在说话, 音频积累中还没触发整段识别)
    if (data.processing) {
      this.onEvent(this._evt("partial", {
        text: "",
        isProcessing: true,
        startMs: this.sessionStartWallMs,
        endMs: Date.now(),
        isFinal: false,
        asrModel: this.asrModel,
        latencyMs: this._latencyMs(),
      }));
      return;
    }

    // interim partial(paraformer 流式累积全文)
    if (typeof data.text === "string" && data.text) {
      if (data.text !== this.lastInterimText) {
        this.lastInterimText = data.text;
        this.onEvent(this._evt("partial", {
          text: data.text,
          startMs: this.sessionStartWallMs,
          endMs: Date.now(),
          isFinal: false,
          asrModel: this.asrModel,
          latencyMs: this._latencyMs(),
        }));
      }
      return;
    }

    // final segments (audio_chunk 回推 或 end_session 回推)
    if (Array.isArray(data.segments)) {
      for (const seg of data.segments) {
        if (!seg || !seg.text) continue;
        this.onEvent(this._evt("final", {
          text: seg.text,
          // 必须取整: seg.start 是 samples/16000 的浮点秒, *1000 可能出现小数
          // (实测 1788401310132.25) -> sql.BigInt 拒收导致整条转写落库失败(2026-09-03)
          startMs: Math.round(this.sessionStartWallMs + (seg.start || 0) * 1000),
          endMs: Math.round(this.sessionStartWallMs + (seg.end || 0) * 1000),
          isFinal: true,
          asrModel: this.asrModel,
          latencyMs: this._latencyMs(),
          seg: { start: seg.start, end: seg.end },
          participantName: this.participant,
          // 声纹观测值(asr-service 的 CAM++ 算好下发, 见 asr-service SPK_ENABLED)。
          // 只在拿到有限数值时才挂 spkSim: 存储层按 seg.spkSim?.self 落库, 缺字段即 NULL,
          // 挂了 {self: undefined} 反而让"没算"与"算了但值异常"分不清。
          ...(Number.isFinite(seg.spk_sim_self) ? { spkSim: { self: seg.spk_sim_self } } : null),
          // 说话人分离标签(spk_mode=diarize): 会话内临时标注, 仅透传给展示层。
          // 刻意不写进 participantName/Speaker —— 那是审计口径的真实归属, 且标签
          // 是进程内存聚类结果(重启可能重排), 落库会造出无法复现的"说话人"记录。
          ...(typeof seg.spk_label === "string" && seg.spk_label
            ? { speakerLabel: seg.spk_label, ...(seg.spk_overlap ? { speakerOverlap: true } : null) }
            : null),
        }));
      }
      // end_session 的 finalize 响应(带 transcript 字段): 结果已收, 立即销毁, 不必等满冲洗窗口
      if (this.state === "closing") {
        this._destroy();
      }
      return;
    }

    // 本场已识别出的说话人数(asr-service 在数量变化时下发): 归并到 asr_status 广播给
    // 展示层。与 speakerLabel 同理只进展示、不落库。
    // 注意这是**事实**(注册了几个人), 不是"能不能分开发言人"的结论 —— 服务端刻意只报
    // 数量: 实测证明无法从声纹分布可靠区分"确实只有一个人在说"与"多人声纹相近分不开",
    // 猜错的代价是把正确的标签扣掉并弹出假警告。两种可能性交给前端一并说明。
    if (Number.isInteger(data.spk_count) && data.spk_count >= 0) {
      this.onEvent({
        type: "asr_status",
        status: "spk_count",
        count: data.spk_count,
        room: this.room,
        participant: this.participant,
      });
      return;
    }

    if (data.error) {
      this.log(`[asr:${this.room}:${this.participant}] error ${data.error}`);
    }
  }

  _evt(kind, extra) {
    return {
      type: "transcript",
      kind,
      link: "A",
      room: this.room,
      participant: this.participant,
      participantName: this.participant,
      trackId: `asr-${this.sessionId ?? "?"}`,
      engineSessionId: this.sessionId,
      ...extra,
    };
  }

  // 音频进网关(送达 ASR)到结果产出的延迟
  _latencyMs() {
    if (!this.lastPcmMs) return 0;
    return Math.max(0, Date.now() - this.lastPcmMs);
  }

  feedPcm(pcm16kS16le) {
    if (this.state === "closing" || this.state === "closed") return;

    if (!this.connected) {
      // 断线期间缓冲(上限 RECONNECT_BUFFER_MS), 超出丢弃
      if (this.pendingSamples < (RECONNECT_BUFFER_MS / 1000) * 16000) {
        this.pendingAudio.push(pcm16kS16le);
        this.pendingSamples += pcm16kS16le.length / 2;
      }
      return;
    }

    this.chunkBuf = Buffer.concat([this.chunkBuf, pcm16kS16le]);
    const chunkBytes = this.chunkSamples * 2;
    while (this.chunkBuf.length >= chunkBytes) {
      const chunk = this.chunkBuf.subarray(0, chunkBytes);
      this.chunkBuf = this.chunkBuf.subarray(chunkBytes);
      this.adapter.sendAudio(chunk.toString("base64"));
      this.lastPcmMs = Date.now();
    }
  }

  _flushPending() {
    for (const b of this.pendingAudio) {
      this.adapter.sendAudio(b.toString("base64"));
      this.lastPcmMs = Date.now();
    }
    this.pendingAudio = [];
    this.pendingSamples = 0;
  }

  _onDisconnected(reason) {
    this.connected = false;
    this.disconnectTime = Date.now();
    this.sessionId = null;
    this.lastInterimText = "";

    if (this.closed || this.state === "closing" || this.state === "closed") return;

    this.log(`[asr:${this.room}:${this.participant}] DISCONNECTED reason=${reason}`);

    if (this.reconnectAttempt >= RECONNECT_DELAYS.length) {
      this.log(`[asr:${this.room}:${this.participant}] RECONNECT_FAILED give_up`);
      this.onEvent({ type: "asr_status", status: "session_failed", room: this.room, participant: this.participant });
      this._destroy();
      return;
    }

    const delay = RECONNECT_DELAYS[this.reconnectAttempt++];
    this.log(`[asr:${this.room}:${this.participant}] RECONNECTING in ${delay}ms (attempt ${this.reconnectAttempt})`);
    this.state = "reconnecting";
    this.timer = setTimeout(() => this._connect(), delay);
  }

  /**
   * 模型热切时把不足一个 chunk 的残余音频(含断线缓冲)立即送达 asr-service,
   * 随后 end_session 的 flush/tail 会连同这段一起识别 -> 旧模型的话尾不丢。
   */
  flushResidual() {
    if (!this.connected || !this.adapter) return;
    if (this.chunkBuf.length > 0) {
      this.adapter.sendAudio(this.chunkBuf.toString("base64"));
      this.chunkBuf = Buffer.alloc(0);
      this.lastPcmMs = Date.now();
    }
    this._flushPending();
  }

  end() {
    if (this.state === "closing" || this.state === "closed") return;
    this.state = "closing";
    if (this.adapter && this.connected) {
      try {
        this.adapter.endSession();
      } catch {}
    }
    // 等待 end_session 的 final 结果推完后再销毁
    this.timer = setTimeout(() => this._destroy(), END_FLUSH_MS);
  }

  _destroy() {
    if (this.state === "closed") return;
    this.state = "closed";
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.adapter) {
      try {
        this.adapter.close();
      } catch {}
      this.adapter = null;
    }
    this.log(`[asr:${this.room}:${this.participant}] session closed`);
    // 必须回调: 否则重连耗尽的 session 会永远留在 manager 的 map 里占着
    // ASR_MAX_SESSIONS 名额, 后续参与者全部 capacity_exceeded
    this.onClosed(this);
    // 冲刷收尾完成(模型热切场景: manager 借此在旧模型 final 全部广播后发分割线事件)
    this.onFlushed(this);
  }

  stats() {
    return {
      room: this.room,
      participant: this.participant,
      state: this.state,
      sessionId: this.sessionId,
      connected: this.connected,
      asrModel: this.asrModel,
    };
  }
}

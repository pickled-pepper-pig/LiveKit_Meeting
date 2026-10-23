// 单个 participant 的 ASR Session 状态机 (backend/asr-service 原生 WebSocket 协议)
//
// 职责:
//   1) 持有 asr-service 的一个 WS 连接(一个连接=一个 session)
//   2) 16k mono s16le PCM -> 按 chunkSamples 攒包 -> base64 audio_chunk
//   3) partial/final/processing 归一化为可广播的 transcript 事件(onEvent);
//      final 上的 seg.spk_sim_self 归一化为 evt.spkSim.self(声纹观测值, 见下方注释)
//   4) 断线重连: 记录 session_id / disconnect_time / reconnect_time / lost_audio_duration,
//      断线期间缓冲音频(上限 RECONNECT_BUFFER_MS), 重连后补发
//   5) 转写时间戳: 按"音频帧到达本 session 的墙钟"锚定(见 _noteStreamClock),
//      而不是"会话建立时刻 + 段在音频流里的偏移"
//
// 生命周期: start() -> (connecting -> connected) -> feedPcm()* -> end() -> closed
// 状态: idle / connecting / connected / reconnecting / closing / closed

import { createAsrAdapter } from "./asrAdapter.js";

const CHUNK_SAMPLES_DEFAULT = 9600; // 600ms @16k, 与 paraformer chunk_stride(10*960) 对齐
const RECONNECT_BUFFER_MS = 2000;   // 断线期间最多缓冲 2s 音频
const RECONNECT_DELAYS = [1000, 2000, 4000, 8000];
export const END_FLUSH_MS = 15000;  // end_session 后等待 finalize 结果的时间(SenseVoice 尾段 API 识别可能耗时 10s+)

// 音频流位置每推进多少秒记一个"到达时刻"锚点(见 _noteStreamClock)。
// 1s 足够: 需要吸收的是"每秒千分之几"的累积漂移与断线造成的秒级台阶, 而锚点之间的
// 网络抖动本就期望为 0, 记密了只会把抖动写进时间戳。
const STREAM_ANCHOR_SEC = 1;
// 锚点上限(≈ 5.5 小时会议)。超出即从头部裁剪: 那时头部的音频早已识别完、final 也已发出。
const STREAM_ANCHOR_MAX = 20000;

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
    // ---- 音频流位置 → 墙钟 的对照表(转写时间戳的唯一依据, 见 _noteStreamClock) ----
    // 已喂入本 session 的 16k 样本数(= ASR 眼里那段音频时间轴的总长)
    this.streamSamples = 0;
    // [{s: 流内秒, w: 该位置起点的墙钟 ms}], 按 s 递增
    this.streamAnchors = [];
    // 最后一帧的(流末尾秒, 到达墙钟): 表尾到"现在"这段没有整秒锚点, 靠它补上
    this.streamEndSec = 0;
    this.streamEndWallMs = 0;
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
          // 墙钟由"该段音频到达本 session 的时刻"插值得来, 不是会话起点+偏移(见 _noteStreamClock)
          startMs: Math.round(this._wallMsOfStreamSec(seg.start || 0)),
          endMs: Math.round(this._wallMsOfStreamSec(seg.end || 0)),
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

  /**
   * 记账"这一帧音频是什么时候到达的" —— 转写时间戳的唯一依据。
   *
   * 为什么不能用 sessionStartWallMs + seg.start 那条直线: 它隐含一个假设 —— ASR 眼里的
   * 音频流严格按墙钟 1:1 推进。实测这个假设不成立(2026-10-22 会议 170 / SL-20261022-9da44e81:
   * 取 egress 录音 3784.92s 做语音活动包络, 与库里 385 段的 StartMs/EndMs 按 3 分钟滑窗
   * 拟合 IoU, 偏移从开场 +2.26s 线性涨到 60 分钟 +8.0s, 斜率 5.64s/小时 ≈ 1567ppm)。
   * 后果是**字幕高亮一路跑到声音前面, 越到会后半段越偏**: 用户实测"播放头 16:17 时听到的
   * 是标注 16:09 那句话", 与拟合出的 ~6.6s 偏移吻合。
   *
   * 再给一条**不依赖音频**的纯账面对照: 同场会主流会话(EngineSessionId f33ef49e…)的 373 条
   * final, 首末两段的 EndMs 之差 = 音频流推进了 3467.40s, 两条 CreatedAt 之差 = 墙钟过了
   * 3471.82s —— 进流音频比墙钟少 4.42s/57.9 分钟 ≈ 1273ppm, 与拟合的 1567ppm 同量级同方向。
   *
   * 至于"谁吃掉了这千分之一点几", 没有定论, 所以这里不写机制断言。只说已排除的:
   * normalizer.js 逐帧重采样按 floor 取整**不是**原因 —— 采集端每帧 chunkSize=floor(sr*0.02)
   * (48k 下 960, 44.1k 下 882), 换算到 16k 都正好是 320 个样本, 无残余可截。剩下的候选(采集
   * 时钟与服务器墙钟的偏差、WS 未 OPEN 时 audioCaptureLinkA._sendFrame 整帧丢弃)对本修复同等
   * 成立: 锚点表只对"真的进了流的音频"记账, 音频被谁少送/丢掉的不重要。
   *
   * 断线重连比漂移更极端: 缓冲上限只有 RECONNECT_BUFFER_MS=2s, 缺口期间的音频从未进流, 而
   * sessionStartWallMs 又在重连 onOpen 时被刷成新的 Date.now() —— 同一场会里重连后那 12 段
   * 的 CreatedAt−EndMs 从 7s 直接跳到 38s, 并留下 12s 的字幕空洞(那是**内容**丢失, 时间戳
   * 重新可信也补不回丢掉的字)。
   *
   * 按到达时刻锚定后, 慢速丢样与断线缺口被同一张表吸收: 表里存 (流位置, 该位置起点的墙钟
   * 估计), 取用时线性插值。帧起点用"到达时刻 − 帧时长"估计, 稳态的管道延迟(采集→postMessage
   * →WS→网关, 几十 ms)会被相邻锚点差分掉, 只在开场那一刻残留(对应拟合出的 +2.26s 截距)。
   */
  _noteStreamClock(samples, arrivalMs) {
    if (!(samples > 0) || !Number.isFinite(arrivalMs)) return;
    const sec = this.streamSamples / 16000;
    const startWallMs = arrivalMs - (samples / 16000) * 1000;
    const last = this.streamAnchors[this.streamAnchors.length - 1];
    if ((!last || sec - last.s >= STREAM_ANCHOR_SEC) && (!last || startWallMs > last.w)) {
      // 墙钟倒走(系统对时/NTP 回拨)时不写倒退锚点: 插值表必须单调, 否则时间戳会打乱顺序
      this.streamAnchors.push({ s: sec, w: startWallMs });
      if (this.streamAnchors.length > STREAM_ANCHOR_MAX) this.streamAnchors.splice(0, 1000);
    }
    this.streamSamples += samples;
    this.streamEndSec = this.streamSamples / 16000;
    this.streamEndWallMs = arrivalMs;
  }

  /** 流内秒(ASR 给的 seg.start/seg.end) -> 墙钟 ms */
  _wallMsOfStreamSec(streamSec) {
    const s = Number(streamSec) || 0;
    const a = this.streamAnchors;
    // 表还没建立(首帧之前)才退回旧算法; final 必然在若干秒音频之后回来, 正常走不到这行
    if (a.length === 0) return this.sessionStartWallMs + s * 1000;
    if (s <= a[0].s) return a[0].w + (s - a[0].s) * 1000;
    const last = a[a.length - 1];
    if (s >= last.s) {
      const tailWall = Math.max(this.streamEndWallMs, last.w);
      const span = this.streamEndSec - last.s;
      if (s <= this.streamEndSec && span > 0) return last.w + ((s - last.s) / span) * (tailWall - last.w);
      return tailWall + (s - this.streamEndSec) * 1000;
    }
    let lo = 0, hi = a.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (a[mid].s <= s) lo = mid;
      else hi = mid;
    }
    const p = a[lo], q = a[hi];
    const span = q.s - p.s;
    return span > 0 ? p.w + ((s - p.s) / span) * (q.w - p.w) : p.w;
  }

  feedPcm(pcm16kS16le, arrivalMs = Date.now()) {
    if (this.state === "closing" || this.state === "closed") return;
    const samples = pcm16kS16le.length / 2;

    if (!this.connected) {
      // 断线期间缓冲(上限 RECONNECT_BUFFER_MS), 超出丢弃
      if (this.pendingSamples < (RECONNECT_BUFFER_MS / 1000) * 16000) {
        this.pendingAudio.push(pcm16kS16le);
        this.pendingSamples += samples;
        // 只在音频真的会进流时记账: 被丢弃的帧 ASR 根本没见过, 记进去就等于凭空把
        // 流位置往前推, 后面所有时间戳跟着一起错
        this._noteStreamClock(samples, arrivalMs);
      }
      return;
    }

    this._noteStreamClock(samples, arrivalMs);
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

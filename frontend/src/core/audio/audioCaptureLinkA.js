// livikit_meeting Phase 0 - 链路A: 客户端 WebSocket 直推 PCM
//
// 关键设计(对应技术方案 §7.3 / 2.1):
//   保证 ASR 消费的正是经过浏览器 AEC/NS/AGC 处理、且与 LiveKit 发布一致的
//   Local Audio Track。我们直接对"要发布给 LiveKit 的同一路 MediaStreamTrack"
//   采集 PCM，避免复制原始未经过 AEC 的麦克风流。
//
// 链路:
//   getUserMedia(AEC/NS/AGC) -> localTrack
//        ├─> LiveKit publish (room.localParticipant.publishTrack)
//        └─> AudioContext(mediaStreamTrack) -> AudioWorklet -> Int16 PCM
//                 -> WebSocket -> audio-gateway

export class AudioCaptureLinkA {
  /**
   * @param {MediaStreamTrack} localAudioTrack 已处理、将发布的音轨
   * @param {object} opts { room, participant, gatewayWsUrl }
   */
  constructor(localAudioTrack, opts) {
    this.track = localAudioTrack;
    this.room = opts.room;
    this.participant = opts.participant;
    this.gatewayWsUrl = opts.gatewayWsUrl;
    // 首页选择的识别模型: SenseVoiceSmall | paraformer-zh-streaming (透传给 gateway)
    this.asrModel = opts.asrModel || "SenseVoiceSmall";
    this._ws = null;
    this._ctx = null;
    this._node = null;
    this._running = false;
    this._seq = 0;
    this._headers = {
      link: "A",
      room: this.room,
      participant: this.participant,
      track: "client-aec", // 由浏览器 AEC 处理后的本地音轨
    };
    // 采样率可从 ?sr= 指定(默认 48000)，用于真机验证 48k/44.1k 归一化到 16k
    this._sr = parseInt(new URLSearchParams(location.search).get("sr"), 10) || 48000;
  }

  static wsUrlFromLocation() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/ws/audio`;
  }

  /** 是否正在采集(start 后 / stop 前) */
  get isRunning() {
    return this._running;
  }

  /**
   * 会议内切换识别模型: 在已建立的 WS 上发控制帧(不断开连接, 网关侧重建 ASR session)。
   * 未连接时只更新模型, 下次注册生效。
   */
  async setAsrModel(model) {
    this.asrModel = model || "SenseVoiceSmall";
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify({ type: "set_model", asrModel: this.asrModel }));
    }
  }

  async start() {
    if (this._running) return;
    await this._connect();
    await this._startWorklet();
    this._running = true;
    console.log("[linkA] capture started");
  }

  _connect() {
    return new Promise((resolve, reject) => {
      // 关闭可能残留的旧连接, 避免孤儿 WS 让 gateway active 计数虚高
      if (this._ws) {
        try {
          this._ws.onclose = null;
          this._ws.close();
        } catch {}
      }
      const ws = new WebSocket(this.gatewayWsUrl);
      this._ws = ws; // 立即持有, stop() 也能关闭 CONNECTING 中的连接
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        // 首帧: JSON 注册
        ws.send(JSON.stringify({
          link: this._headers.link,
          room: this._headers.room,
          participant: this._headers.participant,
          track: this._headers.track,
          sampleRate: this._sr,
          channels: 1,
          asrModel: this.asrModel,
        }));
        resolve();
      };
      ws.onerror = (e) => reject(new Error("ws linkA error"));
      ws.onclose = () => {
        if (this._ws === ws) {
          this._ws = null;
          this._running = false;
        }
      };
    });
  }

  async _startWorklet() {
    // 复用与 LiveKit 相同的已处理音轨
    const stream = new MediaStream([this.track]);
    const ctx = new AudioContext({ sampleRate: this._sr });
    await ctx.audioWorklet.addModule(
      new URL("./pcm-capture-processor.js", import.meta.url)
    );
    const src = ctx.createMediaStreamSource(stream);
    this._node = new AudioWorkletNode(ctx, "pcm-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      // 注意: 处理器无输出通道, 不能同时设置 outputChannelCount
      // (规范要求 outputChannelCount 长度必须等于 numberOfOutputs)
    });
    src.connect(this._node);

    this._node.port.onmessage = (evt) => {
      if (evt.data && evt.data.type === "pcm") {
        const int16 = new Int16Array(evt.data.data);
        this._sendFrame(int16, evt.data.sampleRate);
      }
    };
    this._ctx = ctx;
  }

  /**
   * 更换底层音轨(设备切换 / 降噪开关变化)。
   * 先停止旧采集链路, 再用新轨道重建; 若当前未在采集(如静音时链路已停),
   * 只更新轨道引用, 待后续 start() 被调用时以新轨道启动。
   * @param {MediaStreamTrack} newTrack
   */
  async replaceTrack(newTrack) {
    const wasRunning = this._running;
    this.stop();
    this.track = newTrack;
    if (wasRunning) await this.start();
  }

  _sendFrame(int16, sampleRate) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
    const header = JSON.stringify({
      link: "A",
      room: this.room,
      participant: this.participant,
      track: this._headers.track,
      sampleRate,
      channels: 1,
      bytesPerSample: 2,
      seq: ++this._seq,
    });
    // 固定 256 字节 header(JSON 左对齐, 尾部 0 填充) + int16 PCM, 与网关解析一致
    const HEADER_SIZE = 256;
    const headerBuf = new ArrayBuffer(HEADER_SIZE);
    const view = new Uint8Array(headerBuf);
    const enc = new TextEncoder().encode(header);
    view.set(enc.subarray(0, HEADER_SIZE - 1), 0); // 最多 HEADER_SIZE-1 字节, 末位保留 0
    const msg = new ArrayBuffer(HEADER_SIZE + int16.byteLength);
    const msgView = new Uint8Array(msg);
    msgView.set(new Uint8Array(headerBuf), 0);
    msgView.set(new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength), HEADER_SIZE);
    this._ws.send(msg);
    this._lastSend = Date.now();
  }

  stop() {
    this._running = false;
    if (this._node) {
      try {
        this._node.port.postMessage("flush");
        this._node.disconnect();
      } catch {}
    }
    if (this._ctx) this._ctx.close().catch(() => {});
    if (this._ws) this._ws.close();
    this._node = null;
    this._ctx = null;
    this._ws = null;
  }
}

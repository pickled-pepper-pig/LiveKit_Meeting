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
   * @param {object} opts { room, participant, gatewayWsUrl, onStatus }
   *   onStatus(state): "connected" | "reconnecting" | "down" —— 供 UI 提示字幕上行状态
   */
  constructor(localAudioTrack, opts) {
    this.track = localAudioTrack;
    this.room = opts.room;
    this.participant = opts.participant;
    this.gatewayWsUrl = opts.gatewayWsUrl;
    // 首页选择的识别模型: SenseVoiceSmall | paraformer-zh-streaming (透传给 gateway)
    this.asrModel = opts.asrModel || "SenseVoiceSmall";
    this.onStatus = opts.onStatus || (() => {});
    this._ws = null;
    this._ctx = null;
    this._node = null;
    this._running = false;
    this._seq = 0;
    // WS 断线重连: 指数退避 1s/2s/4s/8s, 之后保持 8s 无限重试。
    // 网关重启/网络抖动都会掐断 WS, 不重连则本端字幕从此静默死亡
    // (音频仍在采集, 但没人接收, 用户完全无感知)。
    this._RECONNECT_DELAYS = [1000, 2000, 4000, 8000];
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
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
    await this._connect(true);
    await this._startWorklet();
    this._running = true;
    console.log("[linkA] capture started");
  }

  /**
   * @param {boolean} first 首次连接(start 内): 失败走 reject;
   *   重连路径: 失败等下次退避重试, 不抛出。
   */
  _connect(first = false) {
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
      let settled = false;
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        // 首帧: JSON 注册(重连后 gateway 侧会重建 ASR session)
        ws.send(JSON.stringify({
          link: this._headers.link,
          room: this._headers.room,
          participant: this._headers.participant,
          track: this._headers.track,
          sampleRate: this._sr,
          channels: 1,
          asrModel: this.asrModel,
        }));
        settled = true;
        this._reconnectAttempt = 0;
        this.onStatus("connected");
        resolve();
      };
      ws.onerror = () => {
        if (first && !settled) { settled = true; reject(new Error("ws linkA error")); }
        // 重连路径: 紧随其后会触发 onclose, 统一在那里调度下次重试
      };
      ws.onclose = () => {
        if (this._ws === ws) this._ws = null;
        if (first && !settled) { settled = true; reject(new Error("ws linkA closed")); }
        this._scheduleReconnect();
      };
    });
  }

  /** 采集运行中且连接意外断开 -> 退避重连; stop() 后不再重连 */
  _scheduleReconnect() {
    if (!this._running || this._reconnectTimer) return;
    const delay = this._RECONNECT_DELAYS[Math.min(this._reconnectAttempt, this._RECONNECT_DELAYS.length - 1)];
    this._reconnectAttempt++;
    // 前几次重试只提示"重连中"; 连续多轮仍不回来升级成 down, 让用户明确知道字幕已中断
    this.onStatus(this._reconnectAttempt > this._RECONNECT_DELAYS.length ? "down" : "reconnecting");
    console.warn(`[linkA] WS closed, reconnect in ${delay}ms (attempt ${this._reconnectAttempt})`);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._running) return;
      this._connect(false).catch(() => {}); // 失败会在 onclose 里再次调度
    }, delay);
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
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._reconnectAttempt = 0;
    if (this._node) {
      try {
        this._node.port.postMessage("flush");
        this._node.disconnect();
      } catch {}
    }
    if (this._ctx) this._ctx.close().catch(() => {});
    if (this._ws) {
      // 主动关闭: 摘掉 onclose, 否则会把 stop 当成意外断线去重连
      this._ws.onclose = null;
      this._ws.close();
    }
    this._node = null;
    this._ctx = null;
    this._ws = null;
    this.onStatus("connected"); // 非采集态: 不再提示断线
  }
}

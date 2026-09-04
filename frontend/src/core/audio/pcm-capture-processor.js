// livikit_meeting Phase 0 - PcmCapture Processor (AudioWorklet)
// 在 AudioWorklet 线程内把输入音频(Int16/Float32)收集为 Int16 PCM 帧,
// 通过 port.postMessage 发回主线程 -> WebSocket 直推 audio-gateway(链路A)。
//
// 注意: Web Audio 中 AudioWorklet 输入通常是 Float32。
// 这里统一转成 Int16 LE 以匹配网关协议(与 Egress PCM 一致,便于 A/B 对照)。

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.sampleRate = sampleRate; // AudioContext 的采样率(通常 48000)
    this.chunkSeconds = 0.02; // 20ms / 帧
    this.chunkSize = Math.floor(this.sampleRate * this.chunkSeconds);
    this.buffer = new Int16Array(0);
    this.frameCount = 0;
    // 只测电平模式: AI 转写关闭时采集图仍常驻(判定本端是否正在说话), 但不产出 PCM。
    // 默认 true —— 先建图后按需升级为推流, 避免为切模式重建 worklet 节点。
    this.levelOnly = true;

    // 电平统计: 每 ~100ms 向主线程报一次窗口 RMS。
    // 用途不是音频处理, 而是让 UI 能区分"没人说话/输入音过小"与"链路坏了":
    // 输入音过小时片段会被 ASR 侧的质量过滤整段丢弃, 用户看到的只是"字幕永远不出来"。
    // 同时它也是本端"正在说话"描边的唯一依据(服务端判定对低电平设备失灵)。
    // 100ms 这一档同时满足两点: 高亮切换不迟钝, 且 UI 取的窗口峰值更接近真实瞬时电平。
    this.levelWindowSamples = Math.max(1, Math.round(this.sampleRate * 0.1));
    this._sumSq = 0;
    this._samples = 0;

    this.port.onmessage = (evt) => {
      const d = evt.data;
      if (d === "flush") {
        this.flush();
      } else if (d && d.type === "mode") {
        // 模式切换由主线程下发, 而不是重建节点:
        // 重建要重跑 addModule/连接, 且会打断正在进行的采集
        this.levelOnly = !!d.levelOnly;
        if (this.levelOnly) this.buffer = new Int16Array(0);
      }
    };
  }

  flush() {
    if (this.buffer.length > 0) {
      this.postFrame();
    }
  }

  postFrame() {
    if (this.buffer.length < this.chunkSize) return;
    const n = Math.min(this.buffer.length, this.chunkSize * 16);
    const out = new Int16Array(n);
    for (let i = 0; i < n; i++) out[i] = this.buffer[i];
    // 把剩余部分前移
    const rest = new Int16Array(this.buffer.length - n);
    for (let i = 0; i < rest.length; i++) rest[i] = this.buffer[i + n];
    this.buffer = rest;
    this.frameCount++;

    this.port.postMessage({
      type: "pcm",
      seq: this.frameCount,
      sampleRate: this.sampleRate,
      channels: 1,
      data: out.buffer, // transfer Int16Array buffer
    }, [out.buffer]);
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const ch = input[0]; // Float32Array

    // 只测电平: 直接在 Float32 上累加能量就返回, 不做 Int16 转换、不分配数组
    if (this.levelOnly) {
      for (let i = 0; i < ch.length; i++) {
        const v = ch[i];
        const s = v < -1 ? -1 : v > 1 ? 1 : v;
        this._sumSq += s * s;
      }
      this._samples += ch.length;
      if (this._samples >= this.levelWindowSamples) {
        this.port.postMessage({ type: "level", rms: Math.sqrt(this._sumSq / this._samples) });
        this._sumSq = 0;
        this._samples = 0;
      }
      return true;
    }

    const append = new Int16Array(ch.length);
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      const s = v < -1 ? -1 : v > 1 ? 1 : v;
      append[i] = (s * 32767) | 0;
      this._sumSq += s * s;
    }
    this._samples += ch.length;
    if (this._samples >= this.levelWindowSamples) {
      this.port.postMessage({ type: "level", rms: Math.sqrt(this._sumSq / this._samples) });
      this._sumSq = 0;
      this._samples = 0;
    }
    const merged = new Int16Array(this.buffer.length + append.length);
    merged.set(this.buffer, 0);
    merged.set(append, this.buffer.length);
    this.buffer = merged;
    this.postFrame();
    return true;
  }
}

registerProcessor("pcm-capture", PcmCaptureProcessor);

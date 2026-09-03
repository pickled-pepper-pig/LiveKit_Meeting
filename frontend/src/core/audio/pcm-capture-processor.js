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

    // 电平统计: 每 ~100ms 向主线程报一次窗口 RMS。
    // 用途不是音频处理, 而是让 UI 能区分"没人说话/输入音过小"与"链路坏了":
    // 输入音过小时片段会被 ASR 侧的质量过滤整段丢弃, 用户看到的只是"字幕永远不出来"。
    // 100ms(10Hz)是按"驱动头像动画"定的: 500ms 一档动画会明显跟不上嘴。
    // UI 侧(inputLevelRef)取的是窗口内峰值, 报得勤只会让它更准。
    this.levelWindowSamples = Math.max(1, Math.round(this.sampleRate * 0.1));
    this._sumSq = 0;
    this._samples = 0;

    this.port.onmessage = (evt) => {
      if (evt.data === "flush") {
        this.flush();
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
    if (input && input[0] && input[0].length > 0) {
      const ch = input[0]; // Float32Array
      const append = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        const v = ch[i];
        const s = v < -1 ? -1 : v > 1 ? 1 : v;
        append[i] = (s * 32767) | 0;
        this._sumSq += s * s;
      }
      this._samples += ch.length;
      if (this._samples >= this.levelWindowSamples) {
        this.port.postMessage({
          type: "level",
          rms: Math.sqrt(this._sumSq / this._samples),
        });
        this._sumSq = 0;
        this._samples = 0;
      }
      const merged = new Int16Array(this.buffer.length + append.length);
      merged.set(this.buffer, 0);
      merged.set(append, this.buffer.length);
      this.buffer = merged;
      this.postFrame();
    }
    return true;
  }
}

registerProcessor("pcm-capture", PcmCaptureProcessor);

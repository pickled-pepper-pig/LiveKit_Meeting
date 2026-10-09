// livekit_meeting Phase 0 - 极简能量 VAD (模拟)
// Phase 0 只验证媒体链路，不追求真实 VAD 精度。
// 真实 VAD (FunASR/Silero) 在 Phase 1 接入。
// 返回: 该帧是否有语音（基于短时能量阈值 + 简单噪声底）。

export class EnergyVAD {
  constructor({ sampleRate = 48000, frameMs = 20 } = {}) {
    this.sampleRate = sampleRate;
    this.frameSize = Math.floor((sampleRate * frameMs) / 1000);
    this.threshold = 0.02;         // 相对能量阈值
    this.noiseFloor = 0.005;
  }

  /**
   * @param {Float32Array} float PCM in [-1,1]
   * @returns {boolean}
   */
  isSpeech(float) {
    if (!float || float.length === 0) return false;
    let sum = 0;
    const n = Math.min(float.length, this.frameSize * 8);
    for (let i = 0; i < n; i += 1) {
      sum += float[i] * float[i];
    }
    const rms = Math.sqrt(sum / n);
    // 越过阈值即为语音（可叠加噪声底自适应，Phase 0 从简）
    return rms > this.threshold;
  }
}

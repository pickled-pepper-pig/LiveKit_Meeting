// livekit_meeting Phase 0 - Audio Normalizer
// 解耦采集端采样率: 无论 链路A(浏览器 48k/44.1k) 还是 链路B(Egress 48k),
// 都统一归一为 ASR 需要的 16kHz mono PCM s16le。
//
// 步骤:
//   1) Int16 -> Float32
//   2) 多声道 -> 单声道 (取平均)
//   3) 线性插值重采样 -> targetSampleRate
//   4) Float32 -> Int16
//
// 这样以后 ASR pipeline 只依赖一个固定输入格式, 不受上游采样率影响。
//
// 注意: 线性插值对语音足够(Phase 0 已可), 需要更高质量可替换为多相对滤波/库。

export class AudioNormalizer {
  constructor({ targetSampleRate = 16000, channels = 1 } = {}) {
    this.targetSampleRate = targetSampleRate;
    this.channels = channels;
  }

  /**
   * 把 PCM (Int16 LE) 归一为 16k mono Int16。
   * @param {Buffer} buf       输入 PCM
   * @param {number} sampleRate 输入采样率
   * @param {number} inChannels 输入声道数
   * @returns {Buffer} 16k mono Int16 LE
   */
  process(buf, sampleRate, inChannels = 1) {
    const nSamples = Math.floor(buf.length / 2); // 所有声道样本
    if (nSamples === 0) return Buffer.alloc(0);

    // 1) 转 Float32 并折合单声道
    const monoFloat = new Float32Array(nSamples / inChannels);
    for (let i = 0; i < monoFloat.length; i++) {
      let sum = 0;
      for (let c = 0; c < inChannels; c++) {
        sum += buf.readInt16LE((i * inChannels + c) * 2) / 32768;
      }
      monoFloat[i] = sum / inChannels;
    }

    const srcRate = sampleRate || 48000;
    if (Math.abs(srcRate - this.targetSampleRate) < 1) {
      // 无需重采样
      return floatToInt16(monoFloat);
    }

    // 2) 线性插值重采样
    const ratio = this.targetSampleRate / srcRate;
    const outLen = Math.max(1, Math.floor(monoFloat.length * ratio));
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const srcPos = i / ratio; // 对齐中心
      const idx = Math.floor(srcPos);
      const frac = srcPos - idx;
      const v0 = monoFloat[Math.min(idx, monoFloat.length - 1)];
      const v1 = monoFloat[Math.min(idx + 1, monoFloat.length - 1)];
      out[i] = v0 * (1 - frac) + v1 * frac;
    }
    return floatToInt16(out);
  }
}

function floatToInt16(float) {
  const out = Buffer.alloc(float.length * 2);
  for (let i = 0; i < float.length; i++) {
    const s = float[i] < -1 ? -1 : float[i] > 1 ? 1 : float[i];
    out.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  return out;
}

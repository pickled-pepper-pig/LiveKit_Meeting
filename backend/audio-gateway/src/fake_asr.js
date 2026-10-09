// livekit_meeting Phase 0 - Fake ASR
// 目的：验证媒体链路（participant -> track -> PCM -> transcript），
//       不承担真实语音识别。真实 ASR (Paraformer-zh-streaming) Phase 1 接入。
//
// 行为：接收一段"语音" PCM，返回带 participant 归属、时间戳的 transcript 段。
//       为便于人工核对 AEC 是否有效，这里按能量峰值给一个占位文本，
//       并计算该段平均电平，供 AEC 对照(远端泄漏应表现为低电平/失真)。

export function createFakeASR(sampleRate) {
  return {
    sampleRate,
    /**
     * @param {Buffer} pcmBuf Int16 LE PCM
     * @param {object} p     participant state
     */
    recognize(pcmBuf, p) {
      const bytesPerSample = p.bytesPerSample || 2;
      const n = Math.floor(pcmBuf.length / bytesPerSample);
      if (n < 80) return null;
      let sumAbs = 0;
      let peak = 0;
      for (let i = 0; i < n; i++) {
        const v = Math.abs(pcmBuf.readInt16LE(i * 2));
        sumAbs += v;
        if (v > peak) peak = v;
      }
      const avg = sumAbs / n;
      const now = Date.now();
      const levelDb = 20 * Math.log10(Math.max(avg / 32768, 1e-6) + 1e-6);

      return {
        type: "transcript",
        meetingId: p.room,
        participantId: p.participant,
        participantName: p.participant,
        trackId: p.track,
        startMs: now - Math.round((pcmBuf.length / bytesPerSample / this.sampleRate) * 1000),
        endMs: now,
        text: `[FakeASR:link${p.link}] ${p.participant} 检测到语音峰值=${peak} 平均电平=${levelDb.toFixed(1)}dB`,
        inputSampleRate: p.inputSampleRate,
        isFinal: true,
        asrModel: "fake-asr-phase0",
        confidence: 1.0,
        // AEC 对照指标
        avgAmplitude: avg / 32768,
        peakAmplitude: peak / 32768,
        levelDb: Math.round(levelDb),
      };
    },
  };
}

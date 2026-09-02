// Phase 1-B: AEC 收敛窗口 + 远端 holdover 门控
//
// 规则(基于真机观测数据):
//   在 participant 链路A 连接后的 AEC 收敛窗口内(默认 15s),
//   若"远端最近说过话"(远端 VAD 在近 REMOTE_HOLDOVER_MS 内触发过),
//   则 gate 本地 ASR 输入 —— 防止"Far 外放 -> Alice 麦克风"被识别成 Alice 的话。
//
// 观测数据依据:
//   - Far 实况说话(09:07:46-52) -> Alice 麦克风被污染在 09:07:53-56(外放滞后 ~4-7s)
//   - 污染时刻远端已静音(remoteActive=[]), 所以必须用"远端最近说过话"的 holdover,
//     而不是"远端当前活跃"的巧合匹配
//   - 收敛窗口结束后 AEC 已收敛, 远端外放本就消不掉, 直接放行
//
// 被 gate 时, index.js 会喂静音(全 0)给 funasr, 而不是丢弃, 保持 session 连续性。

const SAMPLE_RATE = 16000;
// VAD 阈值与 funasr streaming_asr_engine 完全对齐(chunk 级 RMS):
//   未在说话: rms > SPEECH_THRESHOLD 起音; 在说话: rms > SILENCE_THRESHOLD 维持
const SPEECH_THRESHOLD = 0.015;
const SILENCE_THRESHOLD = 0.008;
const HOLDOVER_MS = 1200;          // 语音结束后仍视为"活跃"的保持时间(防 VAD 抖动)
const LOG_INTERVAL_MS = 500;       // 每个 participant 日志节流(500ms, 便于回声关联观察)
const CONVERGENCE_WINDOW_MS = 15000; // AEC 收敛窗口: 链路A 连接后这段时间内最易漏回声
const REMOTE_HOLDOVER_MS = 5000;   // "远端最近说过话"保持时间, 覆盖外放滞后(~4-7s)
const RESUME_GAP_MS = 3000;        // 断流后恢复(如 mute/unmute)视为新一轮 AEC 收敛

export class GateObserver {
  constructor({ log = console.log } = {}) {
    this.log = log;
    this.rooms = new Map();      // room -> Map<participant, state>
    this.lastLogAt = new Map();  // "room:participant" -> 上次日志时间
  }

  update({ room, participant, pcm16kS16le }) {
    let roomMap = this.rooms.get(room);
    if (!roomMap) {
      roomMap = new Map();
      this.rooms.set(room, roomMap);
    }
    let st = roomMap.get(participant);
    if (!st) {
      st = {
        talking: false,
        silenceMs: 0,
        lastSpeechAt: 0,
        lastUpdateAt: 0,
        firstSeenAt: 0,
      };
      roomMap.set(participant, st);
    }

    const now = Date.now();
    // 断流后恢复(mute/unmute) => AEC 重新收敛, 重新计时收敛窗口
    if (st.lastUpdateAt > 0 && now - st.lastUpdateAt > RESUME_GAP_MS) {
      st.firstSeenAt = now;
    }
    st.lastUpdateAt = now;
    if (!st.firstSeenAt) st.firstSeenAt = now;

    // chunk 级 RMS(与 funasr _rms_energy 同口径: 整个 16k chunk 的均方根)
    const n = Math.floor(pcm16kS16le.length / 2);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = pcm16kS16le.readInt16LE(i * 2) / 32768;
      sum += v * v;
    }
    const rms = n > 0 ? Math.sqrt(sum / n) : 0;

    // 迟滞起音/维持, 与 funasr 一致
    const isSpeech = st.talking ? rms > SILENCE_THRESHOLD : rms > SPEECH_THRESHOLD;
    if (isSpeech) {
      st.talking = true;
      st.silenceMs = 0;
      st.lastSpeechAt = now;
    } else {
      st.silenceMs += Math.floor((n / SAMPLE_RATE) * 1000);
      if (st.silenceMs >= HOLDOVER_MS) st.talking = false;
    }

    // ---- 门控判定 ----
    const inConvWindow = now - st.firstSeenAt <= CONVERGENCE_WINDOW_MS;
    // 远端"最近说过话": 用 lastSpeechAt(实际最后语音时刻), 而非 talking —— 覆盖外放滞后
    const remoteRecent = [];
    for (const [p, s] of roomMap) {
      if (p === participant) continue;
      if (s.lastSpeechAt > 0 && now - s.lastSpeechAt <= REMOTE_HOLDOVER_MS) remoteRecent.push(p);
    }
    const gated = inConvWindow && remoteRecent.length > 0;

    const key = `${room}:${participant}`;
    if (now - (this.lastLogAt.get(key) || 0) >= LOG_INTERVAL_MS) {
      this.lastLogAt.set(key, now);
      this.log(
        `[gate] ${new Date(now).toLocaleTimeString("zh-CN", { hour12: false })} ` +
          `room=${room} self=${participant} rms=${rms.toFixed(4)} selfVAD=${isSpeech} ` +
          `convWin=${inConvWindow} remoteRecent=[${remoteRecent.join(",")}] ` +
          `decision=${gated ? "GATED" : "OPEN"}`
      );
    }

    return { gated, reason: gated ? `convWin+remote(${remoteRecent.join(",")})` : "" };
  }
}

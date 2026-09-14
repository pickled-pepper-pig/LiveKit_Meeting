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

/**
 * 读一个数值型环境变量。刻意不用裸 Number(process.env.X ?? d): 这几个阈值是**判据**,
 * 写成 GATE_SPEECH_THRESHOLD=abc 会得到 NaN, 而 `rms > NaN` 恒为 false —— 症状不是
 * "启动失败"而是"门控永久判定为静音, 回声一个也挡不住", 且日志里看着一切正常。
 * 因此非有限数一律退回默认值并告警(宁可跑默认值, 也不能静默失效)。
 * lo/hi 只在**该量确实存在越界即错**的地方设限: 归一化 RMS 不可能 > 1、窗口不可能为负。
 * 它挡不住"1200ms 填成 1.2"这类量级错误 —— HOLDOVER_MS=0 是合法配置(关掉保持),
 * 所以没有下界可设。这种错只能靠启动时打的那行生效参数看出来。
 */
function num(name, dflt, lo, hi) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return dflt;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < lo || v > hi) {
    console.warn(`[gate] ${name}=${raw} 非法(需在 ${lo}~${hi}), 已退回默认 ${dflt}`);
    return dflt;
  }
  return v;
}

// VAD 阈值与 funasr streaming_asr_engine 完全对齐(chunk 级 RMS):
//   未在说话: rms > SPEECH_THRESHOLD 起音; 在说话: rms > SILENCE_THRESHOLD 维持
// 上限 1 是 s16le 归一化后的物理边界; 迟滞要求 SILENCE < SPEECH, 见下方启动日志。
const SPEECH_THRESHOLD = num("GATE_SPEECH_THRESHOLD", 0.015, 0.0001, 1);
const SILENCE_THRESHOLD = num("GATE_SILENCE_THRESHOLD", 0.008, 0.0001, 1);
const HOLDOVER_MS = num("GATE_HOLDOVER_MS", 1200, 0, 60000);            // 语音结束后仍视为"活跃"的保持时间(防 VAD 抖动)
const LOG_INTERVAL_MS = num("GATE_LOG_INTERVAL_MS", 500, 0, 60000);     // 每个 participant 日志节流(便于回声关联观察)
const CONVERGENCE_WINDOW_MS = num("GATE_AEC_CONVERGENCE_MS", 15000, 0, 600000); // AEC 收敛窗口: 链路A 连接后这段时间内最易漏回声
const REMOTE_HOLDOVER_MS = num("GATE_REMOTE_HOLDOVER_MS", 5000, 0, 600000);     // "远端最近说过话"保持时间, 覆盖外放滞后(~4-7s)
const RESUME_GAP_MS = num("GATE_RESUME_GAP_MS", 3000, 100, 60000);      // 断流后恢复(如 mute/unmute)视为新一轮 AEC 收敛

export class GateObserver {
  constructor({ log = console.log } = {}) {
    this.log = log;
    this.rooms = new Map();      // room -> Map<participant, state>
    this.lastLogAt = new Map();  // "room:participant" -> 上次日志时间
    // 迟滞判据一旦反向(维持阈值 >= 起音阈值), "在说话"分支就永远比"起音"更容易满足,
    // talking 永不落回 false -> 全员恒判说话 -> 远端恒"最近说过话" -> 收敛窗口内永久 GATED。
    // 这是配置错误唯一会造出"字幕整场出不来"的组合, 必须在启动时说明。
    if (SILENCE_THRESHOLD >= SPEECH_THRESHOLD) {
      log(`[gate] ⚠ GATE_SILENCE_THRESHOLD(${SILENCE_THRESHOLD}) >= GATE_SPEECH_THRESHOLD(${SPEECH_THRESHOLD})` +
        ` —— 迟滞反向, 会被恒判为"正在说话"并在收敛窗口内永久门控。两个阈值必须维持 静音 < 起音`);
    }
    log(
      `[gate] 门控参数 speech>${SPEECH_THRESHOLD} silence>${SILENCE_THRESHOLD} ` +
      `holdover=${HOLDOVER_MS}ms convWin=${CONVERGENCE_WINDOW_MS}ms ` +
      `remoteHoldover=${REMOTE_HOLDOVER_MS}ms resumeGap=${RESUME_GAP_MS}ms`
    );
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
        gatedNotified: false, // 本轮收敛是否已发过 aec_gating(决定 start/end 边沿)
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

    // 前端提示用的边沿事件: 只在「开始门控」与「收敛窗口结束且不再门控」两个时刻产生。
    // 窗口内 gated 的抖动(取决于远端最近是否说过话)刻意不发 —— 否则提示会一闪一闪;
    // 用户视角里整个收敛窗口都是"语音可能被暂停"的状态, 提示就该常驻到窗口结束。
    let transition = null;
    if (gated && !st.gatedNotified) {
      st.gatedNotified = true;
      transition = "start";
    } else if (!gated && st.gatedNotified && !inConvWindow) {
      st.gatedNotified = false;
      transition = "end";
    }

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

    return {
      gated,
      transition,
      convWindowMs: CONVERGENCE_WINDOW_MS,
      // 收敛窗口还剩多久(断流重开会重置 firstSeenAt, 前端倒计时须按剩余值而非固定窗口)
      remainMs: Math.max(0, CONVERGENCE_WINDOW_MS - (now - st.firstSeenAt)),
      reason: gated ? `convWin+remote(${remoteRecent.join(",")})` : "",
    };
  }

  /**
   * 回收长时间没有新音频帧的 participant 状态。
   *
   * 必须有: rooms/lastLogAt 原先只增不删 —— 参与者离开、会议结束、房间名复用都不会
   * 抹掉条目, 于是长跑的网关按"历史 (room, participant) 组合数"无界增长。
   *
   * 判据取 lastUpdateAt(最后一次真正被 update 的时刻) 而非 ws close 事件: 帧到达是
   * 唯一可靠的"这个键还活着"的证据, 而 close 钩子里的 participant 取自注册帧, 与
   * 每帧 header 可覆盖的 participant 未必同值(见 index.js 的 header.participant),
   * 按 close 删会漏掉后者留下的条目。
   *
   * 误杀的代价很小: 条目只是几毫秒的门控状态, 下一帧到达即重建(firstSeenAt 归零 ->
   * 重新走收敛窗口), 而这正是"离开很久再回来"应有的行为。
   *
   * @param {number} maxIdleMs 空闲超过该时长的条目被清除
   * @returns {number} 清除的 participant 条目数
   */
  sweep(maxIdleMs = 5 * 60_000) {
    const now = Date.now();
    let removed = 0;
    for (const [room, roomMap] of this.rooms) {
      for (const [participant, st] of roomMap) {
        if (now - st.lastUpdateAt > maxIdleMs) {
          roomMap.delete(participant);
          this.lastLogAt.delete(`${room}:${participant}`);
          removed += 1;
        }
      }
      if (roomMap.size === 0) this.rooms.delete(room);
    }
    // lastLogAt 里可能有房间条目已空但键残留的(理论上随 participant 一起删了,
    // 这里兜底扫一遍, 防历史遗留条目常驻)
    for (const [key, at] of this.lastLogAt) {
      if (now - at > maxIdleMs) this.lastLogAt.delete(key);
    }
    return removed;
  }
}

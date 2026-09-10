// 自适应"正在说话"判定(本端与远端共用, 两处必须同一口径, 否则同一场会里两种表现)。
//
// 为什么不用固定 RMS 门限: 同一句话经不同麦克风/系统输入音量后, 100ms 窗的绝对 RMS 能差一个
// 数量级(实测有设备静音 0.0009、说话只有 0.003~0.006)。固定门限等于按某台设备做校准, 换设备
// 或改系统音量就整体失灵 —— 表现为"说话描边/说话提示永远不出来"。
//
// 做法: 跟踪一个「噪声本底」, 门限 = 本底 × 倍率, 再夹进绝对区间。
//   · 判为说话期间(含保持窗)冻结本底: 说话声绝不能参与抬升本底, 否则门限会一路贴上语音自身
//     电平, 后半句再也不亮 —— 任何 VAD 都会踩的坑, 只能靠"只在静音窗学习"绕开。
//   · 本底跟踪不对称: 上行极慢(环境缓慢变吵才跟得上)、下行稍快(约 5s 收敛)。
//   · rms 远低于本底(< 本底/4)视为环境突然安静, 直接重设不留滞。
//   · 坏方向是"门限偏高导致不亮", 所以一切参数偏向更快变灵敏。
//   · 首次上报以实测值起底。若那一刻正说着话, 门限会暂时偏高, 停顿到 rms < 本底/4 即自愈
//     (表现为"说一句、停一下, 之后一切正常")。

export const SPEAK_HOLD_MS = 900; // 停说后维持时长: 避免句间停顿让状态一闪一闪

const FLOOR_UP = 5e-5;      // 噪声上行泄漏(每上报窗)
const FLOOR_DOWN = 0.02;    // 噪声下行泄漏: 时间常数约 5s
const FLOOR_RESEED = 4;     // rms < 本底/4 -> 直接重设
const FLOOR_MULT = 3;       // 门限 = 本底 × 3
const GATE_MIN = 0.002;     // 下限: 防安静环境里的呼吸声/电流声误亮
const GATE_MAX = 0.03;      // 上限: 防极端嘈杂环境把状态钉成常亮

export const speakGateOf = (floor) =>
  Math.min(GATE_MAX, Math.max(GATE_MIN, floor * FLOOR_MULT));

/**
 * 创建一个说话判定器。逐窗喂 push(rms, now), 再用 speakingAt(now) 读状态。
 * snapshot() 供 UI 展示诊断(噪声本底 / 当前门限), 排障时能一眼看出是"没信号"还是"门限没过"。
 */
export function createSpeechGate() {
  let floor = 0;
  let lastLoudAt = 0;
  let gate = speakGateOf(0);

  return {
    /** 喂入一个 RMS 窗口, 返回该窗是否判定为说话 */
    push(rms, now = Date.now()) {
      const holding = now - lastLoudAt < SPEAK_HOLD_MS;
      if (!holding) {
        if (floor === 0 || rms < floor / FLOOR_RESEED) floor = rms;
        else if (rms < floor) floor += (rms - floor) * FLOOR_DOWN;
        else floor += (rms - floor) * FLOOR_UP;
        gate = speakGateOf(floor);
      }
      const on = rms >= gate;
      if (on) lastLoudAt = now;
      return on;
    },
    /** 当前是否处于"正在说话"(含保持窗) */
    speakingAt(now = Date.now()) {
      return now - lastLoudAt < SPEAK_HOLD_MS;
    },
    snapshot() {
      return { floor, gate };
    },
    /** 长时间收不到上报时清态(轨道静音/失订阅/离会), 避免状态卡在"正在说话" */
    reset() {
      lastLoudAt = 0;
    },
  };
}

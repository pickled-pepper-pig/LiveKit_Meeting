// 转写 ↔ 录音 时间轴联动（纯函数，不依赖 DOM，可被 node 测试直接 import）
//
// 为什么需要专门换算：录音是 RoomComposite 混音，文件起点 = 主持人点「开始录制」那一刻；
// 转写的 StartMs 是**墙上时间戳**（各参会者 ASR 会话起点 + 段内偏移）。两者不同源，
// 唯一可靠的关联是它们处在同一条墙上时间轴上，于是：
//
//     audioTime(秒) = (segment.startMs - recording.startMs) / 1000
//
// 已实测校验（2026-09-03）：
//   - Recording.StartedAt 由 SYSUTCDATETIME() 写入，mssql 驱动按 UTC 解析，
//     与 MinIO 文件名内嵌的 Date.now() 仅差 88ms -> 墙上时间可信；
//   - 转写 seg0.startMs 与 Meeting.StartedAt 相差 21ms -> 转写时间戳可信。
//
// 但**归属可信度是另一回事**：Recording.MeetingId 可能挂错（见 recordingService
// ._currentMeetingId 只取"该房间最近一场"，不校验是否仍在进行），一旦挂错，
// 换算出的偏移会整体漂移到几十分钟外。因此这里必须给出对齐体检结论，
// 让 UI 在明显对不上时拒绝联动，而不是默默 seek 到错误位置。

/** 段落缺少有效 endMs 时兜出的最短时长，避免 0 长度段落无法命中 */
const MIN_TURN_MS = 600;

/** 命中判定的边界容差：audio.currentTime 推进粒度与段落边界常有几百毫秒抖动 */
const EDGE_TOL_S = 0.35;

const toMs = (v) => {
  if (typeof v === "number") return v;
  const t = Date.parse(v ?? "");
  return Number.isFinite(t) ? t : NaN;
};

/**
 * 录音文件覆盖的墙上时间窗。
 * @param {object} rec 录音（含 startedAt / durationMs）
 * @param {number} [audioDurationSec] 音频元素真实时长（比库里 durationMs 更准，优先用）
 * @returns {{startMs:number,endMs:number|null}|null} endMs 为 null 表示时长未知（只限制左边界）
 */
export function recWindowMs(rec, audioDurationSec) {
  const startMs = toMs(rec?.startedAt);
  if (!Number.isFinite(startMs)) return null;
  const durSec = Number(audioDurationSec);
  if (Number.isFinite(durSec) && durSec > 0) return { startMs, endMs: startMs + durSec * 1000 };
  const durMs = Number(rec?.durationMs);
  return { startMs, endMs: Number.isFinite(durMs) && durMs > 0 ? startMs + durMs : null };
}

/**
 * 为每条转写算出它在**当前录音文件内**的起止秒数。
 * 返回数组与入参 segments 等长同序（便于按原下标渲染），落在录音窗口外的标 playable=false。
 *
 * @param {Array<{startMs?:number,endMs?:number}>} segments 需已按 startMs 升序
 * @param {object|null} rec 当前联动的录音
 * @param {number} [audioDurationSec] 音频元素真实时长
 * @returns {{ cues: Array<{t0:number,t1:number,playable:boolean}>, verdict: string, playableCount: number }}
 *   verdict: no-rec(没联动录音) | bad-window(录音时间不可用) |
 *            no-overlap(整场转写与录音完全不相交 -> 多半是归属挂错) | ok
 */
export function buildTimeline(segments = [], rec = null, audioDurationSec) {
  if (!rec) return { cues: [], verdict: "no-rec", playableCount: 0 };
  const w = recWindowMs(rec, audioDurationSec);
  if (!w) return { cues: [], verdict: "bad-window", playableCount: 0 };

  const cues = [];
  let playableCount = 0;
  for (const s of segments ?? []) {
    const startMs = toMs(s?.startMs);
    if (!Number.isFinite(startMs)) {
      cues.push({ t0: NaN, t1: NaN, playable: false });
      continue;
    }
    const endMs = toMs(s?.endMs);
    const effEnd = Number.isFinite(endMs) && endMs > startMs ? endMs : startMs + MIN_TURN_MS;

    // 整句都在录音开始之前 / 之后 -> 本文件里没有这段声音
    if (effEnd <= w.startMs || (w.endMs != null && startMs >= w.endMs)) {
      cues.push({ t0: NaN, t1: NaN, playable: false });
      continue;
    }
    // 跨边界的句子钳进窗口：录音是从会议中途开始的，前半句本就不在文件里
    const t0 = Math.max(0, (startMs - w.startMs) / 1000);
    const t1 = w.endMs != null
      ? Math.min((effEnd - w.startMs) / 1000, (w.endMs - w.startMs) / 1000)
      : (effEnd - w.startMs) / 1000;
    if (!(t1 > 0)) {
      cues.push({ t0: NaN, t1: NaN, playable: false });
      continue;
    }
    cues.push({ t0, t1: Math.max(t1, t0), playable: true });
    playableCount++;
  }

  // 一条都落不进录音 -> 时间轴整体不相交。正常会议不会这样（录制总在会议进行中开启），
  // 出现即说明 Recording.MeetingId 挂到了别的场次，联动只会跳到错误位置，必须拒绝。
  const verdict = segments?.length && playableCount === 0 ? "no-overlap" : "ok";
  return { cues, verdict, playableCount };
}

/**
 * 播放到 sec 秒时应当高亮哪一条（返回下标，无则 -1）。
 * 取"最后一条 t0 <= sec"——句间静音时保持上一条高亮，读起来才不会忽闪。
 */
export function findActiveIndex(cues = [], sec) {
  const s = Number(sec);
  if (!Number.isFinite(s)) return -1;
  let hit = -1;
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (!c?.playable) continue;
    if (c.t0 <= s + EDGE_TOL_S) hit = i;
    else break; // cues 随 segments 升序，后面只会更晚
  }
  return hit;
}

/** 某条转写下标被哪一段录音覆盖（用于提示"这句在第 2 段录音里"） */
export function findCoveringRecording(recordings = [], startMs) {
  const ms = toMs(startMs);
  if (!Number.isFinite(ms)) return null;
  for (const r of recordings ?? []) {
    const w = recWindowMs(r);
    if (w && ms >= w.startMs && (w.endMs == null || ms < w.endMs)) return r;
  }
  return null;
}

/** 墙上时间戳 -> 相对某录音的 mm:ss 文本（钳掉负数：录制是从会议中途开始的） */
export function offsetLabel(startMs, rec, totalSec) {
  const w = recWindowMs(rec);
  const ms = toMs(startMs);
  if (!w || !Number.isFinite(ms)) return "";
  let sec = Math.max(0, (ms - w.startMs) / 1000);
  const max = Number(totalSec);
  if (Number.isFinite(max) && max > 0) sec = Math.min(sec, max);
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

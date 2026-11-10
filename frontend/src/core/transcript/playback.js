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
 * 录音的逐场校准值（egress-ctl finalize 时用能量包络↔转写窗实测, 见后端
 * skewCalibrate.js）。校准是**仿射**而不只是平移：同一场 78 分钟实测偏差从开场 0ms
 * 漂到结尾 +2.4s（egress 写文件时钟与 ASR 墙钟的速率差），单个常量钉不住全场。
 *
 * 令 f=文件内秒, w=相对录音 StartedAt 的墙上秒, b=skewMs/1000, α=skewRatePpm/1e6：
 *     w = f·(1-α) - b        f = (w + b)/(1-α)
 * skewRatePpm 缺省/为 0 时退化为纯平移（2026-11-09 之前的模型）。
 * 没校准过(旧数据/校准被守门拒绝)时 b=0、α=0，行为与引入前完全一致。
 */
export function recSkewMs(rec) {
  const n = Number(rec?.skewMs);
  return Number.isFinite(n) ? n : 0;
}

/** (1-α)：文件秒推进 1, 墙上秒推进多少。|α| 异常(>=10%)时按 0 处理, 宁可退化成常量 */
export function recRate(rec) {
  const ppm = Number(rec?.skewRatePpm);
  if (!Number.isFinite(ppm) || Math.abs(ppm) > 100000) return 1;
  return 1 - ppm / 1e6;
}

/** 文件内秒 -> 相对 StartedAt 的墙上秒 */
export function fileToWallSec(rec, fileSec) {
  return fileSec * recRate(rec) - recSkewMs(rec) / 1000;
}

/** 相对 StartedAt 的墙上秒 -> 文件内秒（seek 换算用） */
export function wallToFileSec(rec, wallSec) {
  return (wallSec + recSkewMs(rec) / 1000) / recRate(rec);
}

/**
 * 录音文件覆盖的墙上时间窗。
 * @param {object} rec 录音（含 startedAt / durationMs / skewMs? / skewRatePpm?）
 * @param {number} [audioDurationSec] 音频元素真实时长（比库里 durationMs 更准，优先用）
 * @returns {{startMs:number,endMs:number|null}|null} endMs 为 null 表示时长未知（只限制左边界）
 */
export function recWindowMs(rec, audioDurationSec) {
  const baseMs = toMs(rec?.startedAt);
  if (!Number.isFinite(baseMs)) return null;
  const startMs = baseMs - recSkewMs(rec);
  const rate = recRate(rec);
  const durSec = Number(audioDurationSec);
  if (Number.isFinite(durSec) && durSec > 0) return { startMs, endMs: startMs + durSec * rate * 1000 };
  const durMs = Number(rec?.durationMs);
  return { startMs, endMs: Number.isFinite(durMs) && durMs > 0 ? startMs + durMs * rate : null };
}

/** 墙上时间戳 -> 相对轴零点的秒数（钳负为零：早于会议开始的时刻轴上没有负刻度） */
export function wallOffsetSec(ms, originMs) {
  const a = toMs(ms), o = toMs(originMs);
  if (!Number.isFinite(a) || !Number.isFinite(o)) return NaN;
  return Math.max(0, (a - o) / 1000);
}

/**
 * 多段录音 -> 一条「会议真实时间」轴上的区间集合。
 *
 * 为什么不再是首尾相接压平（旧 PlayerCard 的做法）: 压平后轴上的读数与转写时间列的读数
 * 不是同一把尺 —— 转写列相对会议零点, 轴相对"录音累计秒", 主持人中途开关过转文字就会差出
 * 几分钟, 于是"点一句转写跳过去, 播放器显示的时刻与那一行写着的时刻不一致"。改成墙上时间后
 * 两者同源同尺; 代价是轴上必须显式露出没录的那几分钟 —— 而那正是本次要让人看见的事实。
 *
 * 相邻段允许有 1~2 秒重叠（上一路 egress 还在收尾、新一路已起, 见 egress-ctl 的 stopping
 * 语义）: 后段的显示起点被钳到前段终点, 重叠部分不重复铺在轴上（轴是给人读的, 不是给人听两遍的）。
 *
 * @param {Array} recordings 可播段（调用方先过滤）；用到 id/startedAt/endedAt/durationMs
 * @param {{originMs?:number|string, totalSec?:number, durations?:object}} [opt]
 *   originMs  轴零点（墙上毫秒）, 必须与转写时间列同一个零点, 否则读数又对不上
 *   totalSec  轴的总长（会议时长）; 取不到时退到最后一段终点
 *   durations recId -> <audio> 实测秒数（比库里 durationMs 准, 拿到后回传重算）
 * @returns {{spans: Array<{rec,fromSec,toSec,localFromSec,durSec,rate,gapBeforeSec}>, coveredSec:number, totalSec:number, gapSec:number}}
 *   localFromSec: 该段音频文件里应当从第几秒开始播（轴上被削掉的开头, 主要用于前段重叠钳制）
 *   rate: 文件秒→轴上秒的斜率（漂移校准, 1=无漂移）；轴上换算见 gsecFor
 */
export function buildPlaybackAxis(recordings, { originMs, totalSec, durations = {} } = {}) {
  const o = toMs(originMs);
  if (!Number.isFinite(o)) return { spans: [], coveredSec: 0, totalSec: 0, gapSec: 0 };
  const raw = [];
  for (const rec of recordings ?? []) {
    // 校准平移与 recWindowMs 同源(见 recSkewMs): 轴上的落点与文件内换算必须用同一个起点,
    // 否则轴摆对了、点句跳转又按裸 StartedAt 算, 两处差出恰好一个 skew。
    const startMs = toMs(rec?.startedAt) - recSkewMs(rec);
    if (!Number.isFinite(startMs)) continue;
    const rate = recRate(rec);
    // 文件真实秒数(不是墙上秒): recWindowMs 的 endMs 已乘 rate, 这里要除回来,
    // 否则漂移场的文件时长会被系统性算短/算长, 末段轴长与 <audio> 实际长度对不上。
    const w = recWindowMs(rec, Number(durations[rec?.id]));
    const wallDur = w?.endMs != null ? (w.endMs - w.startMs) / 1000 : NaN;
    const fileSec = Number.isFinite(wallDur)
      ? wallDur / rate
      : Number(rec?.durationMs) > 0 ? Number(rec.durationMs) / 1000 : 0;
    // A0 = 文件第 0 秒落在轴上的位置。这里**不能**钳负: 录音早于零点(转写比录音晚开始)
    // 时那几分钟要靠 localFromSec 从文件里跳过, 钳成 0 就等于把整段音频往右平移。
    raw.push({ rec, rate, A0: (startMs - o) / 1000, fileSec });
  }
  raw.sort((a, b) => a.A0 - b.A0);

  const spans = [];
  let cursor = 0;   // 从零点起算, 所以 A0<0 的段自然被截到零点
  for (const s of raw) {
    // 轴上起点被会议零点/前段重叠削掉后, 等价的文件内起点(漂移场两者不再是简单相减)
    const fromSec = Math.max(s.A0, cursor);
    const localFromSec = Math.max(0, (fromSec - s.A0) / s.rate);
    const toSec = Math.max(fromSec, s.A0 + s.rate * s.fileSec);
    spans.push({
      rec: s.rec,
      fromSec,
      toSec,
      localFromSec,
      durSec: s.fileSec,
      rate: s.rate,
      gapBeforeSec: Math.max(0, fromSec - cursor),
    });
    cursor = toSec;
  }

  const coveredSec = spans.reduce((n, s) => n + Math.max(0, s.toSec - s.fromSec), 0);
  const lastTo = spans.length ? spans[spans.length - 1].toSec : 0;
  const tot = Math.max(Number(totalSec) || 0, lastTo);
  return { spans, coveredSec, totalSec: tot, gapSec: Math.max(0, tot - coveredSec) };
}

/** 文件内已播秒(相对 localFromSec 的 audio.currentTime 换算入口): 文件秒 -> 轴上秒 */
export function gsecFor(span, fileCur) {
  if (!span) return 0;
  return Math.min(span.toSec, span.fromSec + Math.max(0, fileCur - span.localFromSec) * span.rate);
}

/** 轴上秒 -> 该段文件内应拨到的秒（seek 换算） */
export function localSecFor(span, axisSec) {
  if (!span) return 0;
  return span.localFromSec + Math.max(0, axisSec - span.fromSec) / span.rate;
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
    // 跨边界的句子钳进窗口：录音是从会议中途开始的，前半句本就不在文件里。
    // 窗口起点已平移 -b，这里只剩速率换算：相对平移后起点的墙上秒 /rate = 文件秒。
    const rate = recRate(rec);
    const t0 = Math.max(0, (startMs - w.startMs) / 1000 / rate);
    const winFile = (w.endMs - w.startMs) / 1000 / rate;
    const t1 = w.endMs != null
      ? Math.min((effEnd - w.startMs) / 1000 / rate, winFile)
      : (effEnd - w.startMs) / 1000 / rate;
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

/**
 * 「点击行内某个字符 -> 该跳到轴上的第几秒」，即 spokenFrac 的逆运算。
 *
 * 为什么需要它：一段转写只有一个 StartMs/EndMs（没有词级时间戳），旧行为是点整行一律
 * 跳到段首。于是一行越长偏得越多 —— 一行 12 秒 70 字，点在末尾却从第 0 秒开始播，
 * 读到的字和听到的话差一整句，看起来就像"声音和文字对不上"。
 *
 * 估算是把点击处折算成段内比例（与深色"已播"进度同一个假设：段内匀速），并且
 * **往前多让两个字**（LEAD_BACK_CHARS）：中文语速约 4~5 字/秒，一个字在段内只占几十毫秒，
 * 而匀速假设本身有系统偏差（举例、停顿、被打断都会让真实进度落后于比例）。从被点的
 * 那个字正好起播，听感上几乎总是"半个字已经被吃掉了"，所以宁可早一点、不要晚。
 *
 * 估不出来（缺 endMs、段长为 0、没给字符位置）时返回段首 t0，与引入本函数之前逐字同行为
 * —— 这是"跳到段首"与"跳到段内"共用一条出口的原因：调用方不必分辨两种失败。
 *
 * @param {{startMs?:number|string,endMs?:number|string}} seg 被点的那条转写
 * @param {number|string} originMs 轴零点（必须与转写时间列同一个零点，否则读数又对不上）
 * @param {number} [charIdx] 点击处落在行内第几个字符（0 起）；负数/非数 = 不知道
 * @param {number} [textLen] 该行正文的字符数（必须与 DOM 里渲染的那份同口径）
 * @returns {number} 轴上秒数（NaN = 连段首都算不出来，调用方据此放弃联动）
 */
export function seekSecAtChar(seg, originMs, charIdx, textLen) {
  const t0 = wallOffsetSec(Number(seg?.startMs), originMs);
  if (!Number.isFinite(t0)) return NaN;
  const t1 = wallOffsetSec(Number(seg?.endMs), originMs);
  const n = Number(textLen);
  const k = Number(charIdx);
  if (!Number.isFinite(t1) || t1 <= t0 || !(n > 0) || !Number.isFinite(k) || k < 0) return t0;
  const LEAD_BACK_CHARS = 2;
  // 钳进 [0,1]: 正常情况下 charIdx 来自命中测试必然在文本内, 这道钳是给"调用方传错了数"
  // 兜底的 —— 不钳就会算出段尾之后的时刻, 表现为"点这句却开始播下一句"。
  const frac = Math.min(1, Math.max(0, (k - LEAD_BACK_CHARS) / n));
  return t0 + frac * (t1 - t0);
}

/** 墙上时间戳 -> 相对某录音的 mm:ss 文本（文件内秒口径, 与点句 seek 一致; 钳掉负数） */
export function offsetLabel(startMs, rec, totalSec) {
  const baseMs = toMs(rec?.startedAt);
  const ms = toMs(startMs);
  if (!Number.isFinite(baseMs) || !Number.isFinite(ms)) return "";
  let sec = Math.max(0, wallToFileSec(rec, (ms - baseMs) / 1000));
  const max = Number(totalSec);
  if (Number.isFinite(max) && max > 0) sec = Math.min(sec, max);
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// 录音 ↔ 转写 逐场校准（互相关求偏移）。2026-11-09 实测：校准前全场恒差 +0.9s，
// v2.23.1 把转写锚到"帧到达墙钟"后，残余的 ASR/攒段管线延迟成了常量，每场不同。
// 同日更深一层的取证（#117，78 分钟）发现：偏差**不是常量而是线性漂移**——开场 0ms、
// 结尾 +2.4s（≈546ppm），全场互相关只给出折中值 +0.8s，于是前段、尾段各差一秒多。
// 成因是 egress 混音写文件的时钟与 ASR 墙钟存在速率差（编码/采样率管线），只能实测。
//
// 模型（f=文件内秒, w=相对录音 StartedAt 的墙上秒, b=起点偏移秒, α=速率差）：
//     f = (w + b) / (1 - α)        等价   k(f) = f - w = b + α·f
//     SkewMs = round(b*1000)       SkewRatePpm = round(α*1e6)
// α=0 时退化成早先的纯常量模型 f = w + SkewMs/1000。
//
// 方法：10Hz RMS 能量包络（-40dBFS 语音指示）↔ 转写活动窗。先把录音均分成 16 段，
// 每段独立互相关求局部 k（±8s），再对 (f_center, k) 做加权最小二乘拟合 b、α；
// 每段相关低于门槛的点丢弃，拟合后中位相关不足则整场拒绝（宁可不校准）。

import { MPEGDecoder } from "mpg123-decoder";

/** 包络分辨率 10Hz（bucket = 100ms）——seek 精度极限即 ±0.1s，远小于句间间隔 */
export const ENV_HZ = 10;
/** 语音门限（dBFS，浮点 PCM 与 int16/32768 同尺度）。定死的理由见 2026-11-05 取证记录 */
export const SPEECH_DBFS = -40;
/** 互相关搜索半宽：钟已同源（v2.24.1~3），正常残差 <2s；±15s 是给异常场次留的网 */
export const SEARCH_HALF_S = 15;
/** 分段漂移拟合的局部搜索半宽（段内只需容纳"该段中点处的偏移"，±8s 足够） */
const SECTION_SEARCH_HALF_S = 8;
/** 拟合分段数：16 段对 1h 会议 ≈ 每 4 分钟一个观测，密到能钉住斜率、疏到每段语音够相关 */
const FIT_SECTIONS = 16;
/** 单段相关低于此值不进拟合（该段静音/串话，局部峰不可信） */
const MIN_SECTION_CORR = 0.25;
/** 可信分段少于这个数 -> 不拟合（短会/纯静音） */
const MIN_FIT_POINTS = 6;
/** 速率差合理上限 100000ppm（10%）：超过说明根本不是时钟漂移（错峰/挂错），拒绝 */
const MAX_RATE_PPM = 100000;
/**
 * 漂移必须显著到值得引入: 仿射预测的"结尾-开头"偏移差小于此值时, 常量模型已足够,
 * 强行写 rate 只会放大分段噪声（短会上几个点的斜率抖动会被当成"漂移"）。
 */
const MIN_END_DRIFT_MS = 500;
/**
 * 仿射拟合的最大允许残差: 超过它说明该场偏差根本不是线性（变速漂移/分段错配/归属混乱）,
 * 线性模型会把局部错误外推到全场, 比常量更糟 —— 此时拒绝漂移、回落常量。
 */
const MAX_FIT_RES_MS = 1500;
/** 校准可信门槛：低于它说明包络与转写根本对不上（归属挂错/空转写），不落库 */
const MIN_CORR = 0.25;
/** 转写太少的场（短会/纯静音）统计不可靠 */
export const MIN_SEGMENTS = 20;

/** 墙钟入参归一（Date | ISO 字符串 | epoch ms）→ epoch 毫秒 */
export function toMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number") return v;
  const t = Date.parse(v ?? "");
  return Number.isFinite(t) ? t : NaN;
}

/**
 * MP3 字节流 → 10Hz RMS 包络（流式解码，内存 O(1)，78 分钟 37MB 实测数秒完成）。
 * @returns {{env: Float32Array, sampleRate: number, durationSec: number}}
 */
export async function envelopeFromMp3(buffer, log = () => {}) {
  const decoder = new MPEGDecoder();
  await decoder.ready;
  const env = [];
  let carry = [];
  let sampleRate = 0;
  let samples = 0;
  try {
    const step = 1 << 20;
    for (let off = 0; off < buffer.length; off += step) {
      const r = decoder.decode(buffer.subarray(off, Math.min(buffer.length, off + step)));
      if (r.samplesDecoded <= 0) continue;
      if (!sampleRate) sampleRate = r.sampleRate;
      const ch = r.channelData[0]; // 混音单声道；多声道取第一路即可（能量统计）
      for (let i = 0; i < ch.length; i++) {
        carry.push(ch[i]);
        if (carry.length >= sampleRate / ENV_HZ) {
          let s = 0;
          for (const v of carry) s += v * v;
          env.push(Math.sqrt(s / carry.length));
          carry = [];
        }
      }
      samples += r.samplesDecoded;
    }
  } finally {
    decoder.free();
  }
  log(`[skew] decoded ${samples} samples @${sampleRate}Hz -> ${env.length} envelope buckets`);
  return { env: Float32Array.from(env), sampleRate, durationSec: samples / sampleRate };
}

/** 包络(dB) → 0/1 语音指示 */
export function speechMask(env) {
  const out = new Float32Array(env.length);
  for (let i = 0; i < env.length; i++) out[i] = 20 * Math.log10(env[i] + 1e-10) > SPEECH_DBFS ? 1 : 0;
  return out;
}

/**
 * 转写活动窗 → 与包络同分辨率的 0/1 序列。
 * @param {Array<{startMs:number,endMs:number}>} windows 墙钟毫秒
 * @param {number} recStartMs Recording.StartedAt（epoch ms）
 */
export function transcriptMask(windows, recStartMs, length) {
  const T = new Float32Array(length);
  for (const w of windows) {
    const i0 = Math.max(0, Math.floor((w.startMs - recStartMs) / 1000 * ENV_HZ));
    const i1 = Math.min(length, Math.ceil((w.endMs - recStartMs) / 1000 * ENV_HZ));
    if (i1 > i0) T.fill(1, i0, i1);
  }
  return T;
}

/**
 * 互相关求最优平移：把转写序列整体后移 s ∈ [-15,+15]s，与音频语音指示逐点对齐，
 * 皮尔逊相关最大者即 skew。正号 = 转写窗需后移（转写时间戳偏早）。
 * @returns {{skewMs:number, corr:number}|{skewMs:null, corr:number, reason:string}}
 */
export function bestShift(audioMask, transcriptMaskArr) {
  const N = audioMask.length;
  const kHalf = SEARCH_HALF_S * ENV_HZ;
  const a = audioMask;
  const aC = a.reduce((s, v) => s + v, 0) / N;
  const aD = Float32Array.from(a, (v) => v - aC);
  const aNorm = Math.sqrt(aD.reduce((s, v) => s + v * v, 0));
  let best = { skewMs: null, corr: -1 };
  for (let k = -kHalf; k <= kHalf; k++) {
    // Ts[i] = T[i-k]（后移 k 桶）
    let dot = 0, tSum = 0, tSq = 0, n = 0;
    const i0 = Math.max(0, k), i1 = Math.min(N, N + k);
    for (let i = i0; i < i1; i++) {
      const t = transcriptMaskArr[i - k];
      dot += aD[i] * t; tSum += t; tSq += t * t; n++;
    }
    if (n < kHalf) continue; // 平移过大导致重叠区太小，不可信
    const tm = tSum / n;
    const tv = tSq - tSum * tm;
    const denom = aNorm * Math.sqrt(Math.max(1e-9, tv));
    const c = denom < 1e-9 ? 0 : dot / denom;
    if (c > best.corr) best = { skewMs: Math.round((k / ENV_HZ) * 1000), corr: c };
  }
  if (best.corr < MIN_CORR) return { skewMs: null, corr: best.corr, reason: `corr ${best.corr.toFixed(2)} < ${MIN_CORR}` };
  return best;
}

/**
 * 指定桶区间 [b0,b1) 内的逐平移相关（皮尔逊，中心化只按该区间的音频均值）。
 * 分段拟合时每个段都要算一遍，单独抽出来避免重复构造全场中心化序列。
 * @returns {Array<{k:number,c:number}>} k 单位为桶
 */
function shiftCurveRange(A, T, b0, b1, kHalf) {
  let aSum = 0;
  for (let i = b0; i < b1; i++) aSum += A[i];
  const n0 = b1 - b0;
  const aC = aSum / n0;
  let aSq = 0;
  for (let i = b0; i < b1; i++) aSq += (A[i] - aC) ** 2;
  const aNorm = Math.sqrt(aSq);
  const curve = [];
  for (let k = -kHalf; k <= kHalf; k++) {
    let dot = 0, tSum = 0, tSq = 0, n = 0;
    const i0 = Math.max(b0, k);
    const i1 = Math.min(b1, A.length, A.length + k);
    for (let i = i0; i < i1; i++) {
      const t = T[i - k];
      dot += (A[i] - aC) * t; tSum += t; tSq += t * t; n++;
    }
    if (n < n0 * 0.6) continue; // 边界平移把重叠区削掉太多时不可信
    const tm = tSum / n;
    const tv = tSq - tSum * tm;
    const c = aNorm < 1e-9 ? 0 : dot / (aNorm * Math.sqrt(Math.max(1e-9, tv)));
    curve.push({ k, c });
  }
  return curve;
}

/**
 * 分段局部偏移：粗搜（0.5s 步长）定大峰 → 细搜（0.1s）定到包络分辨率。
 * @returns {{centerSec:number, skewSec:number, corr:number}}
 */
function sectionShift(A, T, b0, b1) {
  const kHalf = SECTION_SEARCH_HALF_S * ENV_HZ;
  const curve = shiftCurveRange(A, T, b0, b1, kHalf);
  if (!curve.length) return null;
  let bk = curve[0].k, bc = curve[0].c;
  for (const p of curve) if (p.c > bc) { bc = p.c; bk = p.k; }
  if (bc < MIN_SECTION_CORR) return { centerSec: (b0 + b1) / 2 / ENV_HZ, skewSec: bk / ENV_HZ, corr: bc, weak: true };
  return { centerSec: (b0 + b1) / 2 / ENV_HZ, skewSec: bk / ENV_HZ, corr: bc };
}

/**
 * 对分段观测做加权最小二乘 skewSec = bSec + rate*fSec（权重 = 相关值）。
 * @returns {{bMs:number, ratePpm:number, medianCorr:number, maxResMs:number, points:number}}
 */
export function fitAffine(observations) {
  const pts = observations.filter((p) => p && !p.weak);
  let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const p of pts) {
    const w = Math.max(0.05, p.corr);
    sw += w; sx += w * p.centerSec; sy += w * p.skewSec;
    sxx += w * p.centerSec * p.centerSec; sxy += w * p.centerSec * p.skewSec;
  }
  const rate = (sw * sxy - sx * sy) / (sw * sxx - sx * sx);
  const bSec = (sy - rate * sx) / sw;
  const corrs = pts.map((p) => p.corr).sort((a, b) => a - b);
  const medianCorr = corrs[Math.floor(corrs.length / 2)] ?? 0;
  let maxRes = 0;
  for (const p of pts) maxRes = Math.max(maxRes, Math.abs(p.skewSec - (bSec + rate * p.centerSec)));
  return {
    bMs: Math.round(bSec * 1000),
    ratePpm: Math.round(rate * 1e6),
    medianCorr,
    maxResMs: Math.round(maxRes * 1000),
    points: pts.length,
  };
}

/**
 * 一场录音的完整校准（解码 → 包络 → 分段互相关 → 仿射拟合）。
 * @param {object} p
 * @param {Buffer} p.mp3Buffer 录音对象全量字节
 * @param {Array<{startMs:number,endMs:number}>} p.windows 转写窗（墙钟 ms）
 * @param {number} p.recStartMs Recording.StartedAt（epoch ms）
 * @returns {{skewMs:number|null, skewRatePpm:number|null, corr:number, durationSec:number, reason?:string}}
 *   skewMs=起点偏移；skewRatePpm=漂移率（0 表示纯常量）；两者皆 null=不可信不落库
 */
export async function calibrateSkew({ mp3Buffer, windows, recStartMs, log = () => {} }) {
  if (!windows || windows.length < MIN_SEGMENTS) return { skewMs: null, skewRatePpm: null, corr: 0, durationSec: 0, reason: `转写窗不足(<${MIN_SEGMENTS})` };
  const { env, durationSec } = await envelopeFromMp3(mp3Buffer, log);
  const A = speechMask(env);
  const T = transcriptMask(windows, recStartMs, A.length);

  const secLen = Math.max(ENV_HZ * 30, Math.floor(A.length / FIT_SECTIONS)); // 段长至少 30s
  const obs = [];
  for (let b0 = 0; b0 < A.length; b0 += secLen) {
    const b1 = Math.min(A.length, b0 + secLen);
    if (b1 - b0 < ENV_HZ * 20) break; // 末尾不足 20s 的零头不单独成段
    obs.push(sectionShift(A, T, b0, b1));
  }
  const fit = fitAffine(obs);
  /**
   * 三层回落，宁可校准得保守也不硬套模型:
   *   1) 观测点太少/中位相关太低 -> 分段测不准, 退回全场常量
   *   2) 拟合残差 >1.5s        -> 偏差不是线性(变速/错配), 线性外推会更糟, 退回常量
   *   3) 全场预测漂移 <0.5s    -> 常量已足够, rate 只会放大噪声, 退回常量
   * 常量本身也不可信(全场相关<门槛)时才整场拒绝。
   */
  const endDriftMs = Math.abs(fit.ratePpm) * durationSec / 1e3; // ppm*s/1e6*1000 = /1e3
  const affineTrusted = fit.points >= MIN_FIT_POINTS
    && fit.medianCorr >= MIN_CORR
    && fit.maxResMs <= MAX_FIT_RES_MS
    && Math.abs(fit.ratePpm) <= MAX_RATE_PPM
    && endDriftMs >= MIN_END_DRIFT_MS;
  if (!affineTrusted) {
    const r = bestShift(A, T);
    const why = fit.points < MIN_FIT_POINTS ? `points=${fit.points}`
      : fit.medianCorr < MIN_CORR ? `medCorr=${fit.medianCorr.toFixed(2)}`
      : fit.maxResMs > MAX_FIT_RES_MS ? `非线性(maxRes=${fit.maxResMs}ms)`
      : Math.abs(fit.ratePpm) > MAX_RATE_PPM ? `rate=${fit.ratePpm}ppm 越界`
      : `漂移不显著(端到端仅 ${endDriftMs.toFixed(0)}ms)`;
    log(`[skew] 仿射不采用(${why}) 回落全场常量: skew=${r.skewMs}ms corr=${r.corr.toFixed(3)}`);
    if (r.skewMs == null) return { skewMs: null, skewRatePpm: null, corr: r.corr, durationSec, reason: r.reason };
    return { skewMs: r.skewMs, skewRatePpm: 0, corr: r.corr, durationSec };
  }
  log(`[skew] buckets=${A.length} windows=${windows.length} sections=${obs.length} -> b=${fit.bMs}ms rate=${fit.ratePpm}ppm endDrift=${endDriftMs.toFixed(0)}ms medCorr=${fit.medianCorr.toFixed(3)} maxRes=${fit.maxResMs}ms`);
  return { skewMs: fit.bMs, skewRatePpm: fit.ratePpm, corr: fit.medianCorr, durationSec };
}

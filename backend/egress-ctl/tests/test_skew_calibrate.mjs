// skewCalibrate 纯函数单测：合成包络信号验证互相关符号约定与守门逻辑。
// 本机直跑：cd backend/egress-ctl && node tests/test_skew_calibrate.mjs
import { speechMask, transcriptMask, bestShift, fitAffine, toMs } from "../src/skewCalibrate.js";

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`FAIL  ${name}`); }
}

const HZ = 10;
// 合成 100s 的世界: 转写说 5 句话, �句 4s, 句间 6s 静音
const WIN = [];
for (let k = 0; k < 5; k++) WIN.push({ startMs: (10 + k * 10) * 1000, endMs: (14 + k * 10) * 1000 });

// "音频": 转写窗整体推迟 skew 秒才响(即转写时间戳偏早), 每句内再挖两个 0.3s 的停顿洞
function buildAudio(skewSec) {
  const N = 100 * HZ;
  const a = new Float32Array(N);
  for (const w of WIN) {
    const s = Math.round((w.startMs / 1000 + skewSec) * HZ);
    const e = Math.round((w.endMs / 1000 + skewSec) * HZ);
    for (let i = s; i < e; i++) if (i % HZ >= 3 || i % HZ < 2) a[i] = 1; // 每秒头 0.2s 静音, 造纹理
  }
  return a;
}

// 1. 零偏差: 声音就按转写时刻响 → skew≈0
{
  const T = transcriptMask(WIN, 0, 100 * HZ);
  const r = bestShift(buildAudio(0), T);
  check(`零偏差 → skewMs≈0 (得 ${r.skewMs}, corr ${r.corr.toFixed(2)})`, Math.abs(r.skewMs) <= 100 && r.corr > 0.5);
}
// 2. 转写偏早 0.9s: 声音晚 0.9s 才响 → skewMs≈+900 (2026-11-09 实测客诉场的形态)
{
  const T = transcriptMask(WIN, 0, 100 * HZ);
  const r = bestShift(buildAudio(0.9), T);
  check(`转写偏早 0.9s → skewMs≈+900 (得 ${r.skewMs}, corr ${r.corr.toFixed(2)})`, Math.abs(r.skewMs - 900) <= 200 && r.corr > 0.5);
}
// 3. 转写偏晚 2s → skewMs≈-2000
{
  const T = transcriptMask(WIN, 0, 100 * HZ);
  const r = bestShift(buildAudio(-2), T);
  check(`转写偏晚 2s → skewMs≈-2000 (得 ${r.skewMs}, corr ${r.corr.toFixed(2)})`, Math.abs(r.skewMs + 2000) <= 300 && r.corr > 0.5);
}
// 4. 超出搜索带(±15s) → 不可信拒绝
{
  const T = transcriptMask(WIN, 0, 100 * HZ);
  const r = bestShift(buildAudio(40), T);
  check(`偏 40s 超出 ±15s → skewMs=null (corr ${r.corr.toFixed(2)})`, r.skewMs === null);
}
// 5. 全静音音频 → 相关退化, 拒绝
{
  const T = transcriptMask(WIN, 0, 100 * HZ);
  const r = bestShift(new Float32Array(100 * HZ), T);
  check("全静音 → skewMs=null", r.skewMs === null);
}
// 6. speechMask 阈值: -40dBFS
{
  const env = Float32Array.from([0.02, 0.001, 0.015, 1e-5]); // -34, -60, -30.5, -100 dBFS
  const m = speechMask(env);
  check("speechMask: -34dB 与 -30.5dB 为语音, 其余静音", m[0] === 1 && m[1] === 0 && m[2] === 1 && m[3] === 0);
}
// 7. toMs 三态归一
{
  const now = Date.now();
  check("toMs: Date/number/ISO 归一", toMs(new Date(now)) === now && toMs(now) === now && toMs("1970-01-01T00:00:01Z") === 1000);
}
// 8. fitAffine: 完美线性点(无噪声)必须还原斜率与截距
{
  // skew = -0.3s + 0.0005·f（500ppm 漂移），8 个点从 0 到 3500s
  const obs = [];
  for (let k = 0; k < 8; k++) {
    const f = k * 500;
    obs.push({ centerSec: f, skewSec: -0.3 + 0.0005 * f, corr: 0.6 });
  }
  const fit = fitAffine(obs);
  check(`完美线性还原 b≈-300ms/rate≈500ppm (得 b=${fit.bMs} rate=${fit.ratePpm} res=${fit.maxResMs}ms)`,
    Math.abs(fit.bMs + 300) <= 30 && Math.abs(fit.ratePpm - 500) <= 10 && fit.maxResMs <= 50 && fit.points === 8);
}
// 9. fitAffine: 弱相关点(corr<0.25)被剔除，不参与拟合
{
  const obs = [];
  for (let k = 0; k < 8; k++) {
    const f = k * 500;
    obs.push({ centerSec: f, skewSec: 0.001 * f, corr: k % 3 === 0 ? 0.1 : 0.5, weak: k % 3 === 0 });
  }
  const fit = fitAffine(obs);
  check("弱相关点被剔除(剩 5 点)", fit.points === 5, `points=${fit.points}`);
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

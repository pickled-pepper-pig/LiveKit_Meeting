// 转写↔录音时间轴联动纯函数单测
//
// 用法: node frontend/tests/test_transcript_playback.mjs
//
// 覆盖: 墙上时间换算 / 录音窗口钳制 / 窗口外段落判不可播 / 整场不相交(归属挂错)拒绝
//      / 缺 endMs 兜底 / 高亮命中(句间静音保持上一条) / 跨段录音归属 / 时长来源优先级
//      / 会议真实时间轴(多段 + 空洞 + 重叠 + 实测校正)
import {
  recWindowMs,
  recSkewMs,
  recRate,
  fileToWallSec,
  wallToFileSec,
  gsecFor,
  localSecFor,
  buildTimeline,
  findActiveIndex,
  findCoveringRecording,
  offsetLabel,
  wallOffsetSec,
  buildPlaybackAxis,
  seekSecAtChar,
} from "../src/core/transcript/playback.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

// 会议 10:00:00 开始, 录制 10:02:00 才点(中间 120s 不在音频里)
const MEET = Date.parse("2026-09-03T10:00:00.000Z");
const REC_START = MEET + 120_000;
const rec = { id: 1, startedAt: new Date(REC_START).toISOString(), durationMs: 60_000 };

const seg = (offMs, dur = 3000) => ({
  startMs: MEET + offMs,
  endMs: MEET + offMs + dur,
});

console.log("\n== recWindowMs ==");
const w = recWindowMs(rec);
ok("起点取录音 StartedAt", w.startMs === REC_START);
ok("终点由 durationMs 推出", w.endMs === REC_START + 60_000);
ok("音频元素真实时长优先于 durationMs",
  recWindowMs(rec, 30).endMs === REC_START + 30_000,
  JSON.stringify(recWindowMs(rec, 30)));
ok("无时长时 endMs 为 null(只限制左边界)", recWindowMs({ startedAt: rec.startedAt }).endMs === null);
ok("StartedAt 无效返回 null", recWindowMs({ startedAt: null }) === null);

console.log("\n== skewMs 逐场校准平移 ==");
// skewMs>0 = 转写时间戳偏早: 标 wallMs 的那句话要在文件里晚 skewMs 才听得到,
// 换算上等价于把录音窗口起点平移 -skewMs。2026-11-09 客诉场实测 skew=+800ms。
const skewed = { ...rec, skewMs: 800 };
const ws = recWindowMs(skewed);
ok("recWindowMs 起点平移 -skewMs", ws.startMs === REC_START - 800, `startMs=${ws.startMs}`);
ok("窗口时长不受平移影响", ws.endMs === REC_START - 800 + 60_000);
// 转写句标注在 StartedAt+10s, 实际声音在文件里 10.8s 处: 平移后 t0=10.8 而非 10
const cueSkew = buildTimeline([seg(REC_START - MEET + 10_000)], skewed).cues[0];
ok("buildTimeline 高亮 t0 跟着平移(+0.8s)", cueSkew.playable && Math.abs(cueSkew.t0 - 10.8) < 1e-6, `t0=${cueSkew.t0}`);
// 轴落点同步: rawFrom 也用平移后的起点(轴位置与句表必须同一把尺)
const axis = buildPlaybackAxis([skewed], { originMs: MEET, totalSec: 200 });
ok("buildPlaybackAxis 轴落点同步平移", Math.abs(axis.spans[0].fromSec - (120 - 0.8)) < 1e-6, `fromSec=${axis.spans[0].fromSec}`);
ok("无 skewMs 字段回落现状(不平移)", recWindowMs(rec).startMs === REC_START);
ok("skewMs 非数值回落 0", recWindowMs({ ...rec, skewMs: "abc" }).startMs === REC_START);
// skew 平移后 fromSec 可能比未校准时更早(客诉场正是如此): 平移 -0.8s 后 rawFrom=119.2
ok("recSkewMs 导出值正确", recSkewMs(skewed) === 800 && recSkewMs(rec) === 0);

console.log("\n== buildTimeline 基本换算 ==");
// 转写偏移(相对会议开始): 60s 在录制前 -> 不可播; 120s 正好录制起点; 150s 在录制中; 200s 在录制后
const segs = [seg(60_000), seg(120_000), seg(150_000), seg(200_000)];
const { cues, verdict, playableCount } = buildTimeline(segs, rec);
ok("verdict=ok", verdict === "ok");
ok("录制开始前的句子不可播", cues[0].playable === false);
ok("正好落在录制起点的句子可播且 t0=0", cues[1].playable && cues[1].t0 === 0, `t0=${cues[1].t0}`);
ok("录制中 30s 处的句子 t0=30", cues[2].playable && cues[2].t0 === 30, `t0=${cues[2].t0}`);
ok("录制结束后的句子不可播", cues[3].playable === false);
ok("可播条数=2", playableCount === 2, `实际=${playableCount}`);
ok("返回数组与入参等长同序", cues.length === segs.length);

console.log("\n== 跨边界钳制 ==");
// 115s~118s 整句在录制前; 118s~125s 前半句在录制前(录音从中途开始, 前半句本就不在文件里)
const cross = buildTimeline([seg(118_000, 7000)], rec).cues[0];
ok("跨录音起点的句子钳到 t0=0", cross.playable && cross.t0 === 0, `t0=${cross.t0}`);
ok("钳制后时长缩短(125s 处即录音第 5 秒)", Math.abs(cross.t1 - 5) < 1e-6, `t1=${cross.t1}`);

const tail = buildTimeline([seg(178_000, 20_000)], rec).cues[0];
ok("跨录音终点的句子钳到窗口末尾", tail.playable && tail.t1 === 60, `t1=${tail.t1}`);

console.log("\n== 缺 endMs 兜底 ==");
const noEnd = buildTimeline([{ startMs: MEET + 150_000 }], rec).cues[0];
ok("缺 endMs 时兜出正时长", noEnd.playable && noEnd.t1 > noEnd.t0, `${noEnd.t0}->${noEnd.t1}`);
ok("endMs<=startMs 同样兜底",
  buildTimeline([{ startMs: MEET + 150_000, endMs: MEET + 150_000 }], rec).cues[0].t1 > 0);

console.log("\n== 归属体检(关键防呆) ==");
// 整场转写都早于录音 -> 说明 Recording.MeetingId 多半挂错, 必须拒绝联动
const far = buildTimeline([seg(0), seg(5_000), seg(10_000)], rec);
ok("整场不相交时 verdict=no-overlap", far.verdict === "no-overlap", far.verdict);
ok("不相交时无一条可播", far.playableCount === 0);
ok("未联动录音时 verdict=no-rec", buildTimeline(segs, null).verdict === "no-rec");
ok("录音时间不可用时 verdict=bad-window",
  buildTimeline(segs, { startedAt: null }).verdict === "bad-window");

console.log("\n== findActiveIndex 高亮命中 ==");
// 转写相对会议 120/130/150s, 录音起点在 120s -> cues 落在音频的 0s / 10s / 30s
const cs = buildTimeline([seg(120_000), seg(130_000), seg(150_000)], rec).cues;
ok("cues 起点符合预期", cs[1].t0 === 10 && cs[2].t0 === 30, `${cs.map((c) => c.t0).join("/")}`);
ok("播放到第一条内命中 0", findActiveIndex(cs, 2) === 0);
ok("句间静音保持上一条(不忽闪)", findActiveIndex(cs, 8) === 0, `idx=${findActiveIndex(cs, 8)}`);
ok("进入第二条命中 1", findActiveIndex(cs, 12) === 1);
ok("进入第三条命中 2", findActiveIndex(cs, 32) === 2);
ok("录制开始前无高亮", findActiveIndex(cs, -1) === -1);
ok("边界容差内算命中", findActiveIndex(cs, 29.8) === 2, `idx=${findActiveIndex(cs, 29.8)}`);
ok("容差之外仍是上一条", findActiveIndex(cs, 29.0) === 1, `idx=${findActiveIndex(cs, 29.0)}`);
ok("空 cues 返回 -1", findActiveIndex([], 5) === -1);
ok("NaN 时间返回 -1", findActiveIndex(cs, NaN) === -1);

console.log("\n== 跨段录音归属 ==");
const r2 = { id: 2, startedAt: new Date(REC_START + 60_000).toISOString(), durationMs: 60_000 };
ok("落在第一段内", findCoveringRecording([rec, r2], MEET + 150_000)?.id === 1);
ok("落在第二段内", findCoveringRecording([rec, r2], MEET + 200_000)?.id === 2);
ok("两段都不覆盖返回 null", findCoveringRecording([rec, r2], MEET + 10_000) === null);

console.log("\n== offsetLabel ==");
ok("相对录音起点的 mm:ss", offsetLabel(MEET + 150_000, rec) === "00:30", offsetLabel(MEET + 150_000, rec));
ok("早于录音起点的钳到 00:00", offsetLabel(MEET + 60_000, rec) === "00:00", offsetLabel(MEET + 60_000, rec));
ok("超出音频时长钳到末尾", offsetLabel(MEET + 999_000, rec, 60) === "01:00", offsetLabel(MEET + 999_000, rec, 60));
ok("无录音时给空串", offsetLabel(MEET, null) === "");

// ------------------------------------------------------------------
// 会议真实时间轴: 纪要详情页播放器与「转写原文」时间列共用这一把尺。
// 与上面 buildTimeline 的区别是刻意的 —— 那个按"相对某一路录音"给段内秒数(历史抽屉在用),
// 这个把所有段摆回同一条墙上时间轴, 中途关转写的空洞必须留在轴上, 不能首尾相接压平。
// 反复开关转文字(主持人关一会儿再开)攒出的多段录音就是靠它对齐的。
// ------------------------------------------------------------------
console.log("\n== wallOffsetSec(墙上 -> 轴上秒数) ==");
ok("相对零点换算", wallOffsetSec(MEET + 90_000, MEET) === 90);
ok("早于零点钳到 0", wallOffsetSec(MEET - 5_000, MEET) === 0);
ok("零点缺失给 NaN(调用方据此放弃联动)", Number.isNaN(wallOffsetSec(MEET, null)));
ok("字符串时间戳同样可用", wallOffsetSec(new Date(MEET + 10_000).toISOString(), MEET) === 10);

const recAt = (offSec, durSec, id) => ({
  id,
  startedAt: new Date(MEET + offSec * 1000).toISOString(),
  durationMs: durSec * 1000,
});

console.log("\n== buildPlaybackAxis 两段之间留空洞 ==");
// 第 1 段: 会议第 0 分钟起录 2 分钟; 主持人关了转写 3 分钟; 第 2 段从第 5 分钟起再录 2 分钟
const gapAxis = buildPlaybackAxis([recAt(0, 120, 1), recAt(300, 120, 2)], { originMs: MEET, totalSec: 600 });
ok("段序按开始时间正序", gapAxis.spans.map((s) => s.rec.id).join() === "1,2");
ok("第 1 段占轴 0→120", gapAxis.spans[0].fromSec === 0 && gapAxis.spans[0].toSec === 120);
ok("第 2 段占轴 300→420(不贴着第 1 段画)", gapAxis.spans[1].fromSec === 300 && gapAxis.spans[1].toSec === 420);
ok("第 2 段段内从 0 播起(localFromSec)", gapAxis.spans[1].localFromSec === 0);
ok("空洞 180s 记在段前", gapAxis.spans[1].gapBeforeSec === 180);
ok("累计有声 240s 而非墙钟 420s", gapAxis.coveredSec === 240, `covered=${gapAxis.coveredSec}`);
ok("整轴 600s 里有 360s 是空的", gapAxis.totalSec === 600 && gapAxis.gapSec === 360);

console.log("\n== 缺时长的段先坍缩, 实测回传后校正 ==");
const three = [recAt(0, 60, 1), recAt(90, 0, 2), recAt(200, 50, 3)];
const a1 = buildPlaybackAxis(three, { originMs: MEET, totalSec: 300 });
ok("库里 DurationMs=0 时该段画成长度 0", a1.spans[1].fromSec === 90 && a1.spans[1].toSec === 90);
const a2 = buildPlaybackAxis(three, { originMs: MEET, totalSec: 300, durations: { 2: 40 } });
ok("播放器实测 40s 后该段补上", a2.spans[1].toSec === 130, `to=${a2.spans[1].toSec}`);
ok("校正后第 3 段前空洞从 110s 缩到 70s",
  a1.spans[2].gapBeforeSec === 110 && a2.spans[2].gapBeforeSec === 70);

console.log("\n== 相邻两段重叠(收尾比下一段开头晚几秒) ==");
const ov = buildPlaybackAxis([recAt(0, 120, 1), recAt(117, 60, 2)], { originMs: MEET, totalSec: 200 });
ok("第 2 段显示区间被削到第 1 段末尾", ov.spans[1].fromSec === 120, `from=${ov.spans[1].fromSec}`);
ok("削掉的 3s 从文件里跳过(localFromSec=3)", Math.abs(ov.spans[1].localFromSec - 3) < 1e-6);
ok("累计有声不重复计重叠", ov.coveredSec === 177, `covered=${ov.coveredSec}`);

console.log("\n== 录音早于轴零点(首句转写晚于录音启动) ==");
// 轴零点取首句转写; 而 egress 是在转写开关写元数据那一刻起的, 完全可能早几十秒甚至几分钟。
// 此时**不能**把段起点钳成 0 —— 那等于整段右移, 轴与转写又对不上(本次修掉的正是这个)。
const early = buildPlaybackAxis([recAt(-50, 100, 1)], { originMs: MEET, totalSec: 300 });
ok("显示区间从零点开", early.spans[0].fromSec === 0 && early.spans[0].toSec === 50);
ok("文件前 50s 跳过后再播", Math.abs(early.spans[0].localFromSec - 50) < 1e-6, `local=${early.spans[0].localFromSec}`);
ok("跳过后不谎报有声时长", early.coveredSec === 50, `covered=${early.coveredSec}`);

console.log("\n== 轴的其他边界 ==");
ok("零点不可用时给空轴", buildPlaybackAxis([recAt(0, 60, 1)], { originMs: null, totalSec: 300 }).spans.length === 0);
ok("没有录音时轴仍是会议全长(整条都是空的)",
  (() => {
    const e = buildPlaybackAxis([], { originMs: MEET, totalSec: 300 });
    return e.spans.length === 0 && e.coveredSec === 0 && e.totalSec === 300 && e.gapSec === 300;
  })());
const shortTotal = buildPlaybackAxis([recAt(0, 300, 1)], { originMs: MEET, totalSec: 120 });
ok("库里的会议时长短于录音末尾时以轴为准", shortTotal.totalSec === 300, `total=${shortTotal.totalSec}`);
ok("startedAt 缺失的行不参与排轴",
  buildPlaybackAxis([{ id: 9 }, recAt(0, 60, 1)], { originMs: MEET, totalSec: 300 }).spans.length === 1);

// ------------------------------------------------------------------
// 点到行内某个字 -> 跳到段内那一刻（spokenFrac 的逆运算）。
// 这一组钉的是"跳到段首"改成"跳到段内"之后最容易悄悄坏掉的三件事：估算落点越界、
// 估不出来时不退回段首、以及段首那条老路径被改坏（长行一律回开头仍是可接受的旧行为）。
// ------------------------------------------------------------------
console.log("\n== seekSecAtChar(段内定位) ==");
// 会议第 100s 起的一句，说 10s、共 50 字
const s50 = { startMs: MEET + 100_000, endMs: MEET + 110_000 };
ok("点第一个字回到段首", seekSecAtChar(s50, MEET, 0, 50) === 100);
ok("点中间的字按比例落在段内", Math.abs(seekSecAtChar(s50, MEET, 27, 50) - 105) < 1e-9,
  `sec=${seekSecAtChar(s50, MEET, 27, 50)}`);
// 往前多让两个字：否则匀速估算的系统偏差会让被点的字头正好被吃掉
ok("落点比纯比例早两个字", seekSecAtChar(s50, MEET, 30, 50) === 105.6,
  `sec=${seekSecAtChar(s50, MEET, 30, 50)}`);
ok("点最后一个字不越过段尾", seekSecAtChar(s50, MEET, 49, 50) < 110,
  `sec=${seekSecAtChar(s50, MEET, 49, 50)}`);
ok("越界的字符下标钳在段尾内", seekSecAtChar(s50, MEET, 900, 50) === 110
  && seekSecAtChar(s50, MEET, -3, 50) === 100, `越界=${seekSecAtChar(s50, MEET, 900, 50)}`);
// 估不出就必须退回段首 —— 段首是"对得上"的承诺，乱插值是"对不上"的承诺
ok("charIdx 为负(点到空白)退回段首", seekSecAtChar(s50, MEET, -1, 50) === 100);
ok("缺 endMs 退回段首", seekSecAtChar({ startMs: MEET + 100_000 }, MEET, 30, 50) === 100);
ok("零长段退回段首", seekSecAtChar({ startMs: MEET + 100_000, endMs: MEET + 100_000 }, MEET, 30, 50) === 100);
ok("textLen 缺失/为 0 退回段首",
  seekSecAtChar(s50, MEET, 30, 0) === 100 && seekSecAtChar(s50, MEET, 30, undefined) === 100);
ok("startMs 无效时给 NaN(调用方据此放弃联动)", Number.isNaN(seekSecAtChar({}, MEET, 5, 50)));
// 与 spokenFrac 必须互逆：同一个 frac 走回去要落在同一时刻，否则"深色进度到哪儿"与
// "点那儿听到哪儿"是两套估算，用户一眼就能看出自相矛盾。
const fracBack = 0.4;
ok("与 spokenFrac 同一把尺(比例位置可逆)",
  Math.abs(seekSecAtChar(s50, MEET, fracBack * 50 + 2, 50) - (100 + fracBack * 10)) < 1e-9);

// ------------------------------------------------------------------
// 线性漂移校准（2026-11-09 客诉场 #117：78 分钟偏差 0→+2.4s，常量校准钉不住全场）。
// 模型: w = f·rate - b/1000，rate = 1 - skewRatePpm/1e6。
// ------------------------------------------------------------------
console.log("\n== skewRatePpm 线性漂移 ==");
// 录音在会议起点开始，b=0、漂移 +100000ppm(=0.1，故意放大便于断言)
const driftRec = { id: 7, startedAt: new Date(MEET).toISOString(), durationMs: 600_000, skewMs: 0, skewRatePpm: 100000 };
ok("rate=0.9", Math.abs(recRate(driftRec) - 0.9) < 1e-12);
ok("rate 缺省回落 1", recRate({ skewMs: 800 }) === 1);
ok("rate 异常(|ppm|>100000)回落 1", recRate({ skewRatePpm: 150000 }) === 1 && recRate({ skewRatePpm: -150000 }) === 1);
// 文件第 100s -> 墙上第 90s；墙上第 90s -> 文件第 100s
ok("fileToWallSec 乘速率", Math.abs(fileToWallSec(driftRec, 100) - 90) < 1e-9);
ok("wallToFileSec 除速率", Math.abs(wallToFileSec(driftRec, 90) - 100) < 1e-9);
ok("b 与 rate 叠加: skewMs=900, 文件100s -> 墙89.1s",
  Math.abs(fileToWallSec({ ...driftRec, skewMs: 900 }, 100) - 89.1) < 1e-9);
// 轴换算: 文件从 0 播到 100s, 轴上应走到 90s
const driftAxis = buildPlaybackAxis([driftRec], { originMs: MEET, totalSec: 700 });
const ds0 = driftAxis.spans[0];
ok("漂移段轴长 = 文件长×rate(540s)", Math.abs(ds0.toSec - 540) < 1e-9, `to=${ds0.toSec}`);
ok("gsecFor: 文件100s → 轴90s", Math.abs(gsecFor(ds0, 100) - 90) < 1e-9);
ok("localSecFor: 轴90s → 文件100s", Math.abs(localSecFor(ds0, 90) - 100) < 1e-9);
// seek 往返一致: 任意轴位置换算成文件位置再回来必须落在原处
let roundtrip = true;
for (const a of [0, 50.5, 300, 539.9]) {
  const back = gsecFor(ds0, localSecFor(ds0, a));
  if (Math.abs(back - a) > 1e-6) roundtrip = false;
}
ok("轴→文件→轴 往返一致", roundtrip);
// buildTimeline 也按速率: 墙上第 90s 的句子在文件第 100s
const driftCue = buildTimeline([seg(90_000, 2000)], driftRec).cues[0];
ok("buildTimeline t0 除速率(100s)", Math.abs(driftCue.t0 - 100) < 1e-9, `t0=${driftCue.t0}`);
// offsetLabel 与 seek 同口径: 墙上 90s 标成文件 01:40
ok("offsetLabel 按文件秒(01:40)", offsetLabel(MEET + 90_000, driftRec) === "01:40", offsetLabel(MEET + 90_000, driftRec));
// 无漂移时所有换算与旧模型逐字节一致(回归保护)
const plain = buildPlaybackAxis([{ ...driftRec, skewMs: 0, skewRatePpm: 0 }], { originMs: MEET, totalSec: 700 }).spans[0];
ok("ppm=0 退化: 轴长=文件长", plain.toSec === 600 && plain.rate === 1);
ok("ppm=0 退化: gsec/local 恒等", gsecFor(plain, 123) === 123 && localSecFor(plain, 123) === 123);

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
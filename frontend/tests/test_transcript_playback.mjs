// 转写↔录音时间轴联动纯函数单测
//
// 用法: node frontend/tests/test_transcript_playback.mjs
//
// 覆盖: 墙上时间换算 / 录音窗口钳制 / 窗口外段落判不可播 / 整场不相交(归属挂错)拒绝
//      / 缺 endMs 兜底 / 高亮命中(句间静音保持上一条) / 跨段录音归属 / 时长来源优先级
import {
  recWindowMs,
  buildTimeline,
  findActiveIndex,
  findCoveringRecording,
  offsetLabel,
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

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

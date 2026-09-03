// 转写导出格式单测(纯函数, 不依赖浏览器)
//
// 用法: node frontend/tests/test_transcript_export.mjs
//
// 覆盖: 时间原点归零 / 升序 / 重叠收缩 / 空文本与脏数据过滤 / 时间戳格式(SRT 逗号 vs VTT 点)
//      / 序号连续 / WEBVTT 头 / 转义 / BOM 与换行风格 / 文件名清洗 / 空场次
import {
  normalizeSegments,
  formatTimestamp,
  formatClock,
  buildTxt,
  buildVtt,
  buildSrt,
  buildFilename,
} from "../src/core/transcript/export.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const T0 = Date.parse("2026-09-03T10:00:00.000Z");
// 相对 T0 的毫秒偏移 -> 墙上时间戳
const at = (ms) => T0 + ms;

// 真实形态: startMs/endMs 是墙上时间戳, 多人交错, 含脏数据
const segments = [
  { speaker: "Alice", text: "大家好，我们开始。", startMs: at(0), endMs: at(2500), createdAt: "2026-09-03T10:00:02.500Z" },
  { speaker: "Bob", text: "好的。", startMs: at(3000), endMs: at(3800) },
  // 与前一条重叠(Alice 还没结束 Bob 就插话) -> 前一条应收缩
  { speaker: "Alice", text: "第二个议题 <方案A> & 预算", startMs: at(3500), endMs: at(7200) },
  { speaker: "Carol", text: "多行\n文本", startMs: at(8000), endMs: at(65_321) },
  { speaker: "Dave", text: "没有 endMs", startMs: at(70_000) },          // endMs 缺失 -> +MIN_CUE
  { speaker: "", text: "回退 participant", participant: "Eve", startMs: at(75_000), endMs: at(76_000) },
  { speaker: "Frank", text: "   ", startMs: at(1000), endMs: at(2000) },  // 空白 -> 丢弃
  { speaker: "Gwen", text: "", startMs: at(1000), endMs: at(2000) },      // 空文本 -> 丢弃
  { speaker: "Heidi", text: "没有时间信息", startMs: 0, endMs: 0 },        // 无 startMs 无 createdAt -> 丢弃
];

console.log("\n== normalizeSegments ==");
const { items, originMs } = normalizeSegments(segments);
ok("脏数据过滤后剩 6 条", items.length === 6, `实际=${items.length}`);
ok("时间原点取最早一条", originMs === at(0));
ok("首条 t0 归零", items[0].t0 === 0, `t0=${items[0].t0}`);
ok("按时间升序", items.every((it, i) => i === 0 || it.t0 >= items[i - 1].t0));
ok("第一条文本正确", items[0].text === "大家好，我们开始。");
ok("speaker 缺失回退 participant", items.some((it) => it.speaker === "Eve" && it.text === "回退 participant"));
ok("丢弃无时间信息的段", !items.some((it) => it.text === "没有时间信息"));

console.log("\n== 时间轴收缩与兜底 ==");
const overlapIdx = items.findIndex((it) => it.text.startsWith("第二个议题"));
ok("重叠时前一条被收缩到后一条起点", items[1].t1 <= items[overlapIdx].t0, `${items[1].t1} <= ${items[overlapIdx].t0}`);
ok("重叠区间确实存在过(原数据 3000-3800 与 3500 交叠)", items[1].t0 === 3000);
const noEnd = items.find((it) => it.text === "没有 endMs");
ok("endMs 缺失时兜出正时长", noEnd && noEnd.t1 > noEnd.t0, `${noEnd?.t0}->${noEnd?.t1}`);
ok("所有 cue 时长非负", items.every((it) => it.t1 >= it.t0));
ok("cue 之间不重叠(播放器不会互相截断)",
  items.every((it, i) => i === 0 || it.t0 >= items[i - 1].t1),
  items.map((it) => `${it.t0}-${it.t1}`).join(" "));

console.log("\n== 时间戳格式 ==");
ok("VTT 用点分隔毫秒", formatTimestamp(3_725_000) === "01:02:05.000", formatTimestamp(3_725_000));
ok("SRT 用逗号分隔毫秒", formatTimestamp(1_234, { comma: true }) === "00:00:01,234", formatTimestamp(1_234, { comma: true }));
ok("毫秒零填充 3 位", formatTimestamp(5) === "00:00:00.005", formatTimestamp(5));
ok("负数钳到 0", formatTimestamp(-1000) === "00:00:00.000");
ok("formatClock 只到秒", formatClock(7_000_000) === "01:56:40", formatClock(7_000_000));

console.log("\n== VTT ==");
const vtt = buildVtt({ segments, room: "seminar-aec", title: "周会", meetingId: 16, startedAt: "2026-09-03T10:00:00.000Z" });
ok("以 WEBVTT 开头且头后空行", vtt.text.startsWith("WEBVTT\n\n"));
ok("cue 数与条数一致", vtt.text.split("\n\n").length - 1 === items.length, `cue=${vtt.text.split("\n\n").length - 1}`);
ok("箭头格式正确", vtt.text.includes("00:00:00.000 --> 00:00:02.500"), vtt.text.split("\n\n")[1]?.split("\n")[0]);
ok("尖括号已转义", vtt.text.includes("&lt;方案A&gt;") && !vtt.text.includes(" <方案A> "));
ok("& 已转义", vtt.text.includes("&amp; 预算"));
ok("说话人以 <b> 标注", vtt.text.includes("<b>Alice:</b>"));
ok("mime/ext 正确", vtt.mime.startsWith("text/vtt") && vtt.ext === "vtt");

console.log("\n== SRT ==");
const srt = buildSrt({ segments, room: "seminar-aec", meetingId: 16 });
const blocks = srt.text.replace(/^\ufeff/, "").trim().split("\n\n");
ok("块数与条数一致", blocks.length === items.length, `块=${blocks.length}`);
ok("序号从 1 连续递增", blocks.every((b, i) => Number(b.split("\n")[0]) === i + 1));
ok("时间行用逗号", /\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/.test(blocks[0]));
ok("SRT 不转义 HTML", srt.text.includes("<方案A>"));
ok("带 BOM(播放器编码兼容)", srt.text.charCodeAt(0) === 0xfeff);
ok("以空行收尾", srt.text.endsWith("\n\n"));

console.log("\n== TXT ==");
const txt = buildTxt({ segments, room: "seminar-aec", title: "周会", meetingId: 16, startedAt: "2026-09-03T10:00:00.000Z" });
ok("头部含房间/主题/场次", txt.text.includes("房间: seminar-aec") && txt.text.includes("主题: 周会") && txt.text.includes("场次: #16"));
ok("带 BOM(记事本不乱码)", txt.text.charCodeAt(0) === 0xfeff);
ok("CRLF 换行", txt.text.includes("\r\n"));
ok("正文形如 [hh:mm:ss] 说话人: 文本", /\[\d{2}:\d{2}:\d{2}\] Alice: 大家好，我们开始。/.test(txt.text));
ok("条数与内容一致", items.every((it) => txt.text.includes(`${it.speaker}: `) && txt.text.includes(it.text.split("\n")[0])));

console.log("\n== 边界 ==");
const empty = buildVtt({ segments: [], room: "x" });
ok("空场次 VTT 仍是合法文件", empty.text === "WEBVTT\n\n", JSON.stringify(empty.text));
const emptyTxt = buildTxt({ segments: [], room: "x" });
ok("空场次 TXT 给出说明", emptyTxt.text.includes("(本场会议没有转写记录)"));
ok("normalizeSegments 容忍 null", normalizeSegments(null).items.length === 0);
ok("normalizeSegments 容忍缺字段", normalizeSegments([{ text: "只有文本" }]).items.length === 0);
ok("只有 createdAt 也能定位",
  normalizeSegments([{ text: "x", createdAt: "2026-09-03T10:00:00.000Z" }]).items[0].t0 === 0);

console.log("\n== 文件名 ==");
ok("清洗非法字符 + 带场次",
  buildFilename({ room: "seminar/aec: 周会", startedAt: "2026-09-03T08:15:00", meetingId: 16 }, "vtt") === "seminar_aec_周会-20260903-0815-meeting16.vtt",
  buildFilename({ room: "seminar/aec: 周会", startedAt: "2026-09-03T08:15:00", meetingId: 16 }, "vtt"));
ok("无 startedAt 时退化为房间名+扩展名",
  buildFilename({ room: "room-1" }, "txt") === "room-1.txt",
  buildFilename({ room: "room-1" }, "txt"));

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

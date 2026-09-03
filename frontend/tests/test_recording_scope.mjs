// 录音归属过滤(filterCurrentMeet)单测: 房间名复用场景下, 新会议不该看到上一场的录音
//
// 分界 = max(roomCreatedAtMs, sessionStartMs) —— 两者都只在"本轮会议开始"时产生:
//   roomCreatedAtMs: LiveKit 房间创建时刻(房间销毁重建即刷新)
//   sessionStartMs : 服务端在新一轮首位入会者声明主持人时写入房间元数据
// 都不传 -> 无本轮依据 -> 不过滤(退回全量)。
// 注意 meeting.startedAt(AI 转写场次开始时间)不参与分界, 只用于 meetingId 精确匹配。
//
// 用法: node frontend/tests/test_recording_scope.mjs
import { filterCurrentMeet } from "../src/core/api/recording.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const T = (min) => new Date(Date.parse("2026-09-03T10:00:00.000Z") + min * 60_000).toISOString();
const rec = (id, min, extra = {}) => ({ id, startedAt: T(min), status: "completed", ...extra });
const ids = (list) => list.map((r) => r.id).join(",");

const prevMeet = rec(1, -60);              // 上一场(1 小时前)
const thisMeet = rec(2, 10);               // 本场开始后 10 分钟
const meet = { id: 100, status: "active", startedAt: T(0) };
const born = Date.parse(T(0));             // 房间创建时刻 = 本场 10:00

console.log("\n== 有分界(roomCreatedAtMs) ==");
ok("过滤掉上一场录音",
  ids(filterCurrentMeet([prevMeet, thisMeet], { roomCreatedAtMs: born })) === "2",
  ids(filterCurrentMeet([prevMeet, thisMeet], { roomCreatedAtMs: born })));
ok("meetingId 精确命中即保留(即便时间偏早于分界)",
  filterCurrentMeet([rec(3, -30, { meetingId: 100 })], { roomCreatedAtMs: born, meeting: meet }).length === 1);
ok("进行中的录制始终保留(别人先开的必须可见)",
  filterCurrentMeet([rec(4, -30, { status: "recording" })], { roomCreatedAtMs: born }).length === 1);
ok("分界容差 1 分钟内保留(录制早于房间创建几十秒)",
  filterCurrentMeet([rec(5, -0.5)], { roomCreatedAtMs: born }).length === 1);

console.log("\n== sessionStartMs 单独 / 与 roomCreatedAt 取较新 ==");
ok("sessionStartMs 单独生效划界",
  ids(filterCurrentMeet([prevMeet, thisMeet], { sessionStartMs: born })) === "2");
ok("两者都已知时取较新者(sessionStart 晚于房间创建 -> 用 sessionStart)",
  ids(filterCurrentMeet(
    [rec(6, 2), rec(7, 30)],
    { roomCreatedAtMs: born, sessionStartMs: Date.parse(T(20)) }
  )) === "7",
  ids(filterCurrentMeet(
    [rec(6, 2), rec(7, 30)],
    { roomCreatedAtMs: born, sessionStartMs: Date.parse(T(20)) }
  )));

console.log("\n== meeting.startedAt 不参与分界 ==");
ok("仅给 meeting(无分界) -> 无本轮依据, 退回全量",
  ids(filterCurrentMeet([prevMeet, thisMeet], { meeting: meet })) === "1,2");
ok("场次 ended 但 sessionStart 存在 -> 仍按重开时刻划界",
  ids(filterCurrentMeet([prevMeet, thisMeet],
    { meeting: { ...meet, status: "ended" }, sessionStartMs: born })) === "2");
ok("AI 转写场次晚于本场录音也不误过滤(靠 roomCreatedAt 划界, 不用 startedAt)",
  ids(filterCurrentMeet(
    [prevMeet, thisMeet],
    { roomCreatedAtMs: Date.parse(T(-5)), meeting: { id: 101, status: "active", startedAt: T(50) } }
  )) === "2",
  ids(filterCurrentMeet(
    [prevMeet, thisMeet],
    { roomCreatedAtMs: Date.parse(T(-5)), meeting: { id: 101, status: "active", startedAt: T(50) } }
  )));

console.log("\n== 边界 ==");
ok("空列表不报错", filterCurrentMeet([], { roomCreatedAtMs: born }).length === 0);
ok("缺 startedAt 的行在有分界时不保留(无法判归属)",
  filterCurrentMeet([{ id: 8, status: "completed" }], { roomCreatedAtMs: born }).length === 0);
ok("无任何分界时缺 startedAt 的行仍保留(退回全量)",
  filterCurrentMeet([{ id: 8, status: "completed" }], {}).length === 1);

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

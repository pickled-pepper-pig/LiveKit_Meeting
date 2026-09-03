// 录音归属过滤(filterCurrentMeet)单测: 房间名复用场景下, 新会议不该看到上一场的录音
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
const meeting = { id: 100, status: "active", startedAt: T(0) };

console.log("\n== 有当前场次 ==");
ok("过滤掉上一场录音",
  ids(filterCurrentMeet([prevMeet, thisMeet], { meeting })) === "2",
  ids(filterCurrentMeet([prevMeet, thisMeet], { meeting })));
ok("meetingId 精确命中即保留(即便时间偏早)",
  filterCurrentMeet([rec(3, -30, { meetingId: 100 })], { meeting }).length === 1);
ok("进行中的录制始终保留(别人先开的必须可见)",
  filterCurrentMeet([rec(4, -30, { status: "recording" })], { meeting }).length === 1);
ok("分界容差 1 分钟内保留(录制早于场次注册几百秒)",
  filterCurrentMeet([rec(5, -0.5)], { meeting }).length === 1);

console.log("\n== 场次已结束 / 缺失 ==");
ok("场次 ended 且无 sessionStart -> 无本轮依据, 按设计退回全量",
  ids(filterCurrentMeet([prevMeet, thisMeet], { meeting: { ...meeting, status: "ended" } })) === "1,2");
ok("场次 ended 但有 sessionStart -> 仍按重开时刻划界",
  ids(filterCurrentMeet([prevMeet, thisMeet],
    { meeting: { ...meeting, status: "ended" }, sessionStartMs: Date.parse(T(0)) })) === "2");
ok("无场次但无 sessionStart -> 不过滤(退回全量)",
  ids(filterCurrentMeet([prevMeet, thisMeet], {})) === "1,2");

console.log("\n== sessionStart(房间元数据) ==");
ok("无场次信息时用 sessionStart 划界",
  ids(filterCurrentMeet([prevMeet, thisMeet], { sessionStartMs: Date.parse(T(0)) })) === "2");
ok("两者都已知时取较新者(上一场 10:00 后重开, 取重开时刻)",
  ids(filterCurrentMeet(
    [rec(6, 2), rec(7, 30)],
    { meeting: { id: 101, status: "ended", startedAt: T(0) }, sessionStartMs: Date.parse(T(20)) }
  )) === "7",
  ids(filterCurrentMeet(
    [rec(6, 2), rec(7, 30)],
    { meeting: { id: 101, status: "ended", startedAt: T(0) }, sessionStartMs: Date.parse(T(20)) }
  )));

console.log("\n== 边界 ==");
ok("空列表不报错", filterCurrentMeet([], { meeting }).length === 0);
ok("缺 startedAt 的行不保留(无法判归属)",
  filterCurrentMeet([{ id: 8, status: "completed" }], { meeting }).length === 0);

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

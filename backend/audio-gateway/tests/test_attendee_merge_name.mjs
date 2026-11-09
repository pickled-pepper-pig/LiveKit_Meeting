// 参会名单合并: 同一个采集端不得因为"显示名与名单已有姓名不同"而多出一行
//
// 背景(2026-10-22 会议 170 / SL-20261022-9da44e81 实测): 该场只有 1 个采集端
//   (Meet_MeetingParticipant 只有 1 行 {Participant:'过申', DisplayName:'过'}),
//   门单里却有两行 —— 手填的 '过申'(host, 工号 SL101234) 与合并新增的 '过'
//   (attendee, UserId='过申')。于是详情页显示"出席(2)", 用户据此报"另一路没转写"。
//   根因: mergeMinuteAttendeesFromParticipants 无条件取 DisplayName 当姓名, 而
//   _upsertAttendees 判"这个人是否已在名单"只看 Name —— 单字显示名直接绕过判重。
//   名单是权限判定的基准集合(工号缺席时按姓名判), 多一个假人比少一个更糟。
//
// 本测试锁住 pickAttendeeName 的取值口径(纯函数, 无库)。合并落库那半段是 SQL,
// 无库跑不了, 因此另有一条源码断言保证 merge 真的在用这个函数、且把折叠数报出来。
//
// 用法: node tests/test_attendee_merge_name.mjs
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { pickAttendeeName } from "../src/persistence/sqlServerStore.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const here = path.dirname(fileURLToPath(import.meta.url));

console.log("\n[1] 实测事故: 显示名单字, 名单里已有同一人的全名 -> 折回既有行");
{
  const roster = ["过申", "魏楚洁"];
  ok(
    "过/过申 折叠成 '过申'(不再新增行)",
    pickAttendeeName({ displayName: "过", participant: "过申", rosterNames: roster }) === "过申",
    `实际=${pickAttendeeName({ displayName: "过", participant: "过申", rosterNames: roster })}`,
  );
  ok("rosterNames 传 Set 同样生效", pickAttendeeName({ displayName: "过", participant: "过申", rosterNames: new Set(roster) }) === "过申");
}

console.log("\n[2] 口径主体: 采集端标识优先, 显示名只作兜底(2026-11-06 起)");
ok("空名单 -> 用标识(不再用截断的显示名)", pickAttendeeName({ displayName: "过", participant: "过申", rosterNames: [] }) === "过申");
ok("显示名与名单一致 -> 仍是它(不算折叠)", pickAttendeeName({ displayName: "过申", participant: "过申", rosterNames: ["过申"] }) === "过申");
ok("无显示名 -> 用采集端标识", pickAttendeeName({ displayName: null, participant: "王狄", rosterNames: [] }) === "王狄");
ok("空白显示名视同没有", pickAttendeeName({ displayName: "   ", participant: "王狄", rosterNames: [] }) === "王狄");
ok("两个候选都不在名单 -> 用标识", pickAttendeeName({ displayName: "Alice", participant: "alice-01", rosterNames: ["魏楚洁"] }) === "alice-01");
ok("标识匿名 -> 退回显示名", pickAttendeeName({ displayName: "过申", participant: "user-827", rosterNames: [] }) === "过申");

console.log("\n[2b] 实测事故 #247(SL-20261104-f68ce9fd): 三个采集端的显示名全被写成姓名首字");
{
  // 门单原有: host '魏楚洁'(手填, 工号 SL108143) + '王婷凤'。台账三行的 DisplayName 均为库外写来的截断值。
  const roster = ["魏楚洁", "王婷凤"];
  const pick = (participant, displayName) => pickAttendeeName({ displayName, participant, rosterNames: roster });
  ok("魏楚洁/魏 -> 魏楚洁(折回既有行)", pick("魏楚洁", "魏") === "魏楚洁");
  ok("王婷凤/王 -> 王婷凤(折回既有行)", pick("王婷凤", "王") === "王婷凤");
  // 旧口径下这一条取显示名 '王', 与王婷凤的 '王' 撞成同一个姓名 -> 两个真人在名单上塌成一行,
  // 而该行没有工号, 当事人会后读不到自己参加的纪要。标识优先后各归各。
  ok("王狄/王 -> 王狄(不再与王婷凤塌成同一个'王')", pick("王狄", "王") === "王狄");
  ok("GS/G -> GS(拉丁缩写同样以标识为准)", pickAttendeeName({ displayName: "G", participant: "GS", rosterNames: [] }) === "GS");
}

console.log("\n[3] 匿名值仍然不得进名单(旧口径的 fail-closed 一侧)");
ok("显示名与标识都匿名 -> null(跳过)", pickAttendeeName({ displayName: "user-827", participant: "guest-9", rosterNames: [] }) === null);
ok("纯数字标识 -> null", pickAttendeeName({ displayName: "12345", participant: "6789", rosterNames: [] }) === null);
ok(
  "显示名匿名但标识是人名 -> 用标识(旧口径会把这人整个漏掉)",
  pickAttendeeName({ displayName: "user-827", participant: "张三", rosterNames: [] }) === "张三",
);
ok("名单里的匿名行不诱导折叠", pickAttendeeName({ displayName: "guest-x", participant: "user-1", rosterNames: ["guest-x"] }) === null);

console.log("\n[4] merge 侧接线(无库可跑, 锁源码口径)");
{
  const src = readFileSync(path.join(here, "..", "src", "persistence", "sqlServerStore.js"), "utf8");
  const mergeBlock = src.slice(src.indexOf("async mergeMinuteAttendeesFromParticipants"), src.indexOf("async mergeMinuteAttendeesFromParticipants") + 6000);
  ok("merge 用 pickAttendeeName 取名", /pickAttendeeName\(/.test(mergeBlock));
  ok("merge 先把名单现有姓名查出来(折叠的依据)", /SELECT Name FROM dbo\.\$\{this\._tbl\('MinuteAttendee'\)\}/.test(mergeBlock));
  ok("merge 不再无条件取 DisplayName", !/clip\(p\.DisplayName, 128\) \?\? clip\(p\.Participant, 128\)/.test(mergeBlock));
  ok("折叠条数随结果回传(不静默)", /return \{ ok: true,[^}]*folded/.test(mergeBlock));
  ok("折叠有日志留痕", /\[attendee-merge\][\s\S]*折叠/.test(mergeBlock));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

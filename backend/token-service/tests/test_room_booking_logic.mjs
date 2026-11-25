// roomBookingLogic.js 的纯函数回归(不连库、不起服务)。
//
// 为什么必须有这一份: 直连门户库后「一条预约怎么变成日历上的日条目」这套判据从 Java 搬到了
// Node，而它的表现全是**页面上少了什么**而不是报错 —— 跨天预约漏摊一天、24:00 被当成零时长、
// 参与人名单里混进登记人本人，症状都一样是"日历看着是空的/不对"。
// 这些用例的期望值当初逐条对照判据来源
//   silan-public-page/src/main/java/com/silan/project/meeting/service/impl/EcologyBookingServiceImpl.java
// 定出（该文件与那仓的两条读接口、两份 Mapper XML 已于 2026-11-24 摘除，期望值因此以本文件为准）。
//
// 用法: cd backend/token-service && node tests/test_room_booking_logic.mjs
import {
  normalizeRange,
  buildOccurrences,
  parsePersonId,
  RoomBookingParamError,
  MAX_RANGE_DAYS,
  SCENE_CALENDAR,
  SCENE_MINE,
} from "../src/roomBookingLogic.js";
// 台账写侧的形态判定与读侧同处"纯函数"这一档(它不碰库)，故一并放在本文件断言;
// 引入该模块不会建连——RoomBookingStore 的池在构造期不连接。
import { normalizeRoomLocal } from "../src/roomBookingStore.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want),
  JSON.stringify(got) === JSON.stringify(want) ? "" : `\n        得到 ${JSON.stringify(got)}\n        期望 ${JSON.stringify(want)}`);

/** 造一条预约原始行(Mapper 的返回形态): 只写与拆段相关的列，其余取镜像里最常见的形态 */
const row = (over = {}) => ({
  bookingId: 1, oaBookingId: 100, oaRoomId: 1501, roomName: "12A301", areaName: "厦门区",
  topic: "周会", beginDate: "2026-11-23", endDate: "2026-11-23",
  beginTime: "09:00", endTime: "10:00", bookerName: "张三", memberCount: 3,
  createrId: null, memberNames: null, requestId: null, ...over,
});

const range = (from, to) => normalizeRange(from, to);
const occ = (rows, from, to, personId = null, scene = SCENE_CALENDAR) =>
  buildOccurrences(scene, rows, range(from, to), personId, {});

console.log("\n[1] 区间校验: 四条拒绝各有明确的中文原因(表单与失败卡直接显示这句话)");
for (const [label, args, want] of [
  ["起始为空", ["", "2026-11-23"], "起始日期不能为空"],
  ["截止为空", ["2026-11-23", "  "], "截止日期不能为空"],
  ["非补零写法被拒(定宽 yyyy-MM-dd)", ["2026-1-5", "2026-1-6"], "起始日期格式必须为 yyyy-MM-dd"],
  ["月越界", ["2026-13-01", "2026-13-02"], "起始日期格式必须为 yyyy-MM-dd"],
  ["日越界", ["2026-11-32", "2026-11-33"], "起始日期格式必须为 yyyy-MM-dd"],
  ["起始晚于截止", ["2026-11-24", "2026-11-23"], "起始日期不能晚于截止日期"],
  [`跨度超 ${MAX_RANGE_DAYS} 天`, ["2026-01-01", "2026-05-01"], `查询区间跨度不得超过 ${MAX_RANGE_DAYS} 天`],
]) {
  let msg = "(未抛错)";
  try { normalizeRange(args[0], args[1]); } catch (e) {
    msg = e instanceof RoomBookingParamError ? e.message : `wrong-type:${e.name}`;
  }
  ok(label, msg === want, msg === want ? "" : `实际「${msg}」`);
}
ok("边界: 恰好 92 天放行", (() => { try { return range("2026-01-01", "2026-04-02").spanDays === 92; } catch { return false; } })());
eq("补零重排后下发给 SQL", range("2026-11-05", "2026-11-06"),
  { beginDays: range("2026-11-05", "2026-11-06").beginDays, endDays: range("2026-11-05", "2026-11-06").endDays, fromDate: "2026-11-05", toDate: "2026-11-06", spanDays: 2 });
ok("SMART 档: 不存在的日子夹到月末(与 LocalDate.parse 同档)", range("2026-02-30", "2026-02-30").fromDate === "2026-02-28");

console.log("\n[2] 单日预约: 左闭右开的分钟数与全套字段形态");
{
  const list = occ([row()], "2026-11-23", "2026-11-29");
  eq("一条", list.length, 1);
  eq("整条目", list[0], {
    id: 100, deviceId: "1501", deviceName: "12A301", location: "厦门区", title: "周会",
    date: "2026-11-23", startMin: 540, endMin: 600, booker: "张三", users: [], joiners: [],
    remark: "", cycle: "无", relation: "", memberCount: 3, requestNo: "",
  });
  ok("deviceId 是数字**字符串**(与房间清单同形，日历按它成组)", list[0].deviceId === "1501");
  ok("relation 空串(日历链路没有「我」，不猜一个身份标签)", list[0].relation === "");
  ok("users/joiners 是空数组而不是空串", Array.isArray(list[0].users) && list[0].users.length === 0);
}
{
  const list = occ([row({ oaRoomId: null })], "2026-11-23", "2026-11-23");
  ok("房间编号缺失时 deviceId 为空串而不是 null", list[0].deviceId === "");
}
{
  const list = occ([row({ memberCount: null })], "2026-11-23", "2026-11-23");
  ok("源侧未统计人数保持 null(不当成 0 人)", list[0].memberCount === null);
}

console.log("\n[3] 跨天预约: 首日取到当日结束时刻、中间日整日、末日 00:00 起");
{
  const list = occ([row({ beginDate: "2026-11-23", endDate: "2026-11-26", beginTime: "22:00", endTime: "06:00" })],
    "2026-11-23", "2026-11-29");
  eq("摊成 4 天", list.map((o) => o.date), ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26"]);
  eq("各日时段", list.map((o) => [o.startMin, o.endMin]), [[1320, 1440], [0, 1440], [0, 1440], [0, 360]]);
}
{
  // 查询区间只盖住后半段: 起止日期夹到区间上，否则月视图首尾会多画几天
  const list = occ([row({ beginDate: "2026-11-20", endDate: "2026-11-26", beginTime: "09:00", endTime: "18:00" })],
    "2026-11-24", "2026-11-25");
  eq("夹到区间", list.map((o) => [o.date, o.startMin, o.endMin]), [["2026-11-24", 0, 1440], ["2026-11-25", 0, 1440]]);
  ok("区间外的日子一条不出", list.length === 2);
}
{
  const list = occ([row({ beginDate: "2026-11-30", endDate: "2026-12-03", beginTime: "08:00", endTime: "09:30" })],
    "2026-11-28", "2026-12-01");
  // 末日那条取 0..1440 而不是夹到查询区间右界: dayRange 判的是**记录自己的**首末日，
  // 查询区间只决定「摊哪几天」，不参与「那天占几小时」——被区间切短的尾巴因此是整日占用，
  // 这与泛微侧「这一天这间房确实被整日占着」的语义一致(记录到 12-03 才结束)。
  eq("跨月且跨查询区间右界", list.map((o) => [o.date, o.startMin, o.endMin]),
    [["2026-11-30", 480, 1440], ["2026-12-01", 0, 1440]]);
}
{
  // 单日预约的首末同一天: 两端都取登记时刻，不因为 firstDay 就摊到 24:00
  const list = occ([row({ beginDate: "2026-11-23", endDate: "2026-11-23", beginTime: "09:00", endTime: "10:00" })],
    "2026-11-23", "2026-11-23");
  eq("同一天两端取登记时刻", list.map((o) => [o.startMin, o.endMin]), [[540, 600]]);
}

console.log("\n[4] 时刻列的容错与丢弃(一次脏数据不该打断整页日历)");
{
  const list = occ([row({ beginTime: "24:00", endTime: "24:00" })], "2026-11-23", "2026-11-23");
  eq("24:00 越界(小时 < 24)整条丢弃", list.length, 0);
}
{
  const list = occ([row({ beginTime: "23:00", endTime: "23:00" })], "2026-11-23", "2026-11-23");
  eq("零时长丢弃", list.length, 0);
}
{
  const list = occ([row({ beginTime: "", endTime: "10:00" })], "2026-11-23", "2026-11-23");
  eq("起始时刻为空丢弃(镜像该列空时落空串)", list.length, 0);
}
{
  const list = occ([row({ beginTime: "9:00", endTime: "10:00" })], "2026-11-23", "2026-11-23");
  eq("单位数小时仍可读(拆两段取时分)", list.map((o) => [o.startMin, o.endMin]), [[540, 600]]);
}
{
  const list = occ([row({ beginTime: "09:00:00", endTime: "10:00" })], "2026-11-23", "2026-11-23");
  eq("带秒的取值按三段解析失败而丢弃(源实现的 split 判据是恰好两段)", list.length, 0);
}
{
  const list = occ([row({ beginTime: "9abc", endTime: "10:00" })], "2026-11-23", "2026-11-23");
  eq("半截数字不算数字(Integer.parseInt 的口径)", list.length, 0);
}
{
  const list = occ([row({ beginDate: "2026-11-26", endDate: "2026-11-23" })], "2026-11-23", "2026-11-29");
  eq("截止日期早于起始日期的行丢弃", list.length, 0);
}
{
  const list = occ([row({ beginDate: "2026-11-31" })], "2026-11-23", "2026-11-29");
  eq("日期列格式非法丢弃", list.length, 0);
}

console.log("\n[5] 脏行只丢自己: 一条不规整不该让同批其它预约一起消失");
{
  const list = occ([
    row({ oaBookingId: 1, beginTime: "bad" }),
    row({ oaBookingId: 2, beginDate: "2026-11-24", endDate: "2026-11-24", beginTime: "14:00", endTime: "15:00" }),
    row({ oaBookingId: 3, beginDate: "2026-11-23", beginTime: "08:00", endTime: "09:00" }),
  ], "2026-11-23", "2026-11-29");
  eq("余两条按日期与起始时刻升序", list.map((o) => [o.id, o.date, o.startMin]),
    [[3, "2026-11-23", 480], [2, "2026-11-24", 840]]);
}
{
  const list = occ([
    row({ oaBookingId: 1, beginDate: "2026-11-23", beginTime: "09:00", endTime: "10:00" }),
    row({ oaBookingId: 2, beginDate: "2026-11-23", beginTime: "08:00", endTime: "09:00" }),
  ], "2026-11-23", "2026-11-23");
  eq("同日按起始时刻升序", list.map((o) => o.id), [2, 1]);
}
ok("空结果返回空数组而不是 null", occ([], "2026-11-23", "2026-11-23").length === 0);
ok("rows 为 null 时同样给空数组", buildOccurrences(SCENE_CALENDAR, null, range("2026-11-23", "2026-11-23"), null, {}).length === 0);

console.log("\n[6] 「我的会议」: 归户、关系与名单三件事都在这一档");
{
  const list = occ([row({ createrId: 51995, memberNames: "李四, 王五 ,,（姓名未同步）", requestId: 16681650, memberCount: 4 })],
    "2026-11-23", "2026-11-23", 51995, SCENE_MINE);
  eq("登记人本人", list[0].relation, "登记人");
  eq("名单逐项去空白并丢空项", list[0].joiners, ["李四", "王五", "（姓名未同步）"]);
  eq("流程单号原样转文本", list[0].requestNo, "16681650");
}
{
  const list = occ([row({ createrId: 111 })], "2026-11-23", "2026-11-23", 51995, SCENE_MINE);
  eq("只在名单里 → 参与人", list[0].relation, "参与人");
}
{
  const list = occ([row({ createrId: null })], "2026-11-23", "2026-11-23", 51995, SCENE_MINE);
  eq("登记人编号缺失 → 参与人(不等于本人)", list[0].relation, "参与人");
}
for (const [label, v, want] of [["requestId=0", 0], ["requestId=null", null]]) {
  const list = occ([row({ requestId: v })], "2026-11-23", "2026-11-23", 51995, SCENE_MINE);
  eq(`${label} → 空串(泛微侧两种「没有流程」的写法)`, list[0].requestNo, "");
}
{
  const list = occ([row({ memberNames: null })], "2026-11-23", "2026-11-23", 51995, SCENE_MINE);
  eq("源侧没登记名单 → 空数组", list[0].joiners, []);
}

console.log("\n[7] 泛微人员编号的取数前换算(拿字符串比整数列会让索引失效)");
eq("纯数字", parsePersonId("51995"), 51995);
eq("带空白", parsePersonId(" 51995 "), 51995);
eq("带正号", parsePersonId("+7"), 7);
eq("负数编号", parsePersonId("-3"), -3);
eq("空串", parsePersonId(""), null);
eq("null", parsePersonId(null), null);
eq("非数字", parsePersonId("E1024"), null);
eq("混入字母", parsePersonId("12a"), null);
eq("小数", parsePersonId("1.5"), null);

console.log("\n[8] 台账写侧的形态判定(normalizeRoomLocal，纯函数、不连库)");
{
  const base = { roomName: "自检-一间", areaName: "杭州区", roomTypeName: "对内", allowMaxNum: 12,
    equipment: "投影仪", roomDesc: "靠窗", activeFlag: "1",
    imageUrls: "https://a.invalid/x.png", remark: "r" };
  const bad = (over, want, requireArea = true) => {
    let msg = "(未抛错)";
    try { normalizeRoomLocal({ ...base, ...over }, { requireArea }); } catch (e) { msg = e.message; }
    ok(want[0], msg !== "(未抛错)" && msg.includes(want[1]), `「${msg}」`);
  };
  bad({ roomName: "   " }, ["空名称被拒", "会议室名称不能为空"]);
  bad({ areaName: "  " }, ["新增必须有区域", "归属区域不能为空"]);
  ok("修改时区域可空(泛微侧那间的区域由台账镜像给出，本侧留空表示不覆盖)", (() => {
    try { return normalizeRoomLocal({ ...base, areaName: "" }, { requireArea: false }).areaName === ""; } catch { return false; }
  })());
  bad({ activeFlag: "2" }, ["启用标志第三值被拒", "启用标志只能填"]);
  bad({ activeFlag: "true" }, ["布尔字面量不是该列的取值", "启用标志只能填"]);
  bad({ allowMaxNum: -1 }, ["容量负数被拒", "需为 0 到 999"]);
  bad({ allowMaxNum: 1000 }, ["容量越界被拒", "需为 0 到 999"]);
  bad({ allowMaxNum: "abc" }, ["容量非数字被拒", "需为 0 到 999"]);
  bad({ imageUrls: "/img/a.png" }, ["相对路径照片被拒", "必须是以 http:// 或 https:// 开头"]);
  bad({ imageUrls: "javascript:alert(1)" }, ["脚本协议被拒(该列直接进 <img> 的 src)", "必须是以 http:// 或 https:// 开头"]);
  ok("未给启用标志按启用落('1' 而不是留空)", normalizeRoomLocal({ ...base, activeFlag: "" }, { requireArea: true }).activeFlag === "1");
  ok("未给容量按 0 落(0 = 源侧「未登记」，读侧折算成空串)", normalizeRoomLocal({ ...base, allowMaxNum: "" }, { requireArea: true }).allowMaxNum === 0);
  ok("容量字符串收成整数", normalizeRoomLocal({ ...base, allowMaxNum: "18" }, { requireArea: true }).allowMaxNum === 18);
  ok("名称去首尾空白", normalizeRoomLocal({ ...base, roomName: "  新登记会议室  " }, { requireArea: true }).roomName === "新登记会议室");
  ok("名称按列宽截断(超长在库里只会换来一句看不懂的截断报错)",
    normalizeRoomLocal({ ...base, roomName: "名".repeat(300) }, { requireArea: true }).roomName.length === 200);
  ok("照片多段按逗号重拼并丢空段",
    normalizeRoomLocal({ ...base, imageUrls: " https://a.invalid/1.png ,,https://a.invalid/2.png," }, { requireArea: true }).imageUrls
      === "https://a.invalid/1.png,https://a.invalid/2.png");
  ok("协议大小写混写的绝对地址放行(对侧先转小写再比前缀)",
    normalizeRoomLocal({ ...base, imageUrls: "HTTP://a.invalid/1.png" }, { requireArea: true }).imageUrls === "HTTP://a.invalid/1.png");
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

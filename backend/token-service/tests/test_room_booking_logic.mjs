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
  normalizeBookingForm,
  bookingRowForExpansion,
  findOccupancyConflicts,
  planFreeDays,
  weekdayIndex,
  recurrenceOf,
  RoomBookingParamError,
  MAX_RANGE_DAYS,
  REPEAT_MARKER,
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
    remark: "", cycle: "无", weekdays: [], relation: "", memberCount: 3, requestNo: "",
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

// ---------------------------------------------------------------------------
// 9. 登记会议的表单归一与占用判定(写侧的纯函数部分)
// ---------------------------------------------------------------------------
// 为什么单独测这一段: 写侧的失败形态与读侧一样是"页面上看不见"而不是报错 ——
// 24:00 落进库里会让这条预约在日历上整条消失，跨天登记少摊一天会让某天被双重预订。
// 这些用例钉的是"什么形态根本不该落库"与"该摊成哪几天"。
console.log("\n[9] 登记会议: 表单归一");
// nowText 由服务端从门户库取（portalNowText），单测里显式钉死一个"当前时间"——
// 判"时段是否已经过去"这条不能用进程钟，否则用例结果会随跑测试的当天时间漂移。
const ctx = { personId: 43358, bookerName: "戴佳佳", selfEmployeeId: "SL100001", nowText: "2026-11-25 09:00" };
const form = (over = {}) => ({
  roomId: 1501, topic: "产品评审会", beginDate: "2026-12-01", endDate: "2026-12-01",
  beginTime: "09:00", endTime: "10:00", joiners: [], remark: "", ...over,
});
const reject = (over, want) => {
  let msg = "(未抛错)";
  try { normalizeBookingForm(form(over), ctx); } catch (e) { msg = e.message; }
  ok(want[0], msg !== "(未抛错)" && msg.includes(want[1]), `「${msg}」`);
};
// 已经过去的时段服务端必须自己挡一次（2026-11-25 实测这条原先只有前端挡，
// 绕开前端订出来的行在「我的会议」里看得见却没有取消入口）。
reject({ beginDate: "2026-11-20", endDate: "2026-11-20", endTime: "10:00" }, ["过去整天被拒", "已经过去"]);
reject({ beginDate: "2026-11-25", endDate: "2026-11-25", beginTime: "08:00", endTime: "08:59" },
  ["末日结束时刻早于当前时间被拒", "已经过去"]);
ok("末日结束时刻正好等于当前时间仍放行", (() => {
  try {
    normalizeBookingForm(form({ beginDate: "2026-11-25", endDate: "2026-11-25", beginTime: "08:00", endTime: "09:00" }), ctx);
    return true;
  } catch { return false; }
})());
ok("跨天预约看的是末日而不是首日", (() => {
  try {
    // 必须显式给「按天」: 「无」周期下截止日期不参与(见下面的 cycle 用例)，
    // 不带 cycle 的这份表单会被收口成 11-24 单日，那条判据根本走不到
    normalizeBookingForm(form({ cycle: "daily", beginDate: "2026-11-24", endDate: "2026-11-26", endTime: "10:00" }), ctx);
    return true;
  } catch { return false; }
})());
ok("取不到库钟时不猜、直接拒单", (() => {
  try {
    normalizeBookingForm(form(), { ...ctx, nowText: "" });
    return false;
  } catch (e) { return String(e.message).includes("当前时间"); }
})());
reject({ topic: "   " }, ["空名称被拒", "会议名称不能为空"]);
reject({ topic: "题".repeat(201) }, ["名称超长被拒", "不能超过 200 个字"]);
reject({ roomId: "" }, ["未选房间被拒", "请选择要预约的会议室"]);
reject({ roomId: 0 }, ["房间编号 0 被拒(负数是本侧登记行的标记，0 不是任何一间的编号)", "请选择"]);
reject({ roomId: 1.5 }, ["房间编号非整数被拒", "请选择"]);
reject({ beginDate: "2026-12-1" }, ["非补零日期被拒(与读侧同一档定宽判据)", "格式必须为 yyyy-MM-dd"]);
reject({ beginDate: "2026-12-32" }, ["月内不存在的日子被拒(定宽之外还校验真实日数，不给夹到月末)", "格式必须为 yyyy-MM-dd"]);
// 这两条判据只在「按天」下才够得到: 「无」周期会把截止日期收口成起始日期，
// 于是"截止早于起始"与"跨度超限"在单日预约里根本不成立。给它们带上 cycle 才是钉住本来的判据。
reject({ cycle: "daily", beginDate: "2026-12-10", endDate: "2026-12-09" }, ["截止早于起始被拒", "截止日期不能早于起始日期"]);
reject({ cycle: "daily", beginDate: "2026-12-01", endDate: "2027-06-01" }, ["跨度超限被拒", "不得超过 92 天"]);
reject({ beginTime: "9:00" }, ["单位数时刻被拒(库里是 char(5) 定宽)", "格式必须为 HH:mm"]);
reject({ endTime: "24:00" }, ["24:00 被拒(读侧解析限定小时 0..23，落库会让这条预约在日历上消失)", "00:00 到 23:59"]);
reject({ endTime: "00:00" }, ["跨零点被拒并给出可执行的下一步", "23:59 为止"]);
reject({ endTime: "09:00" }, ["零时长被拒", "结束时刻必须晚于开始时刻"]);
reject({ endTime: "08:00" }, ["结束早于开始被拒", "结束时刻必须晚于开始时刻"]);
reject({ joiners: Array.from({ length: 51 }, (_, i) => `SL${i}`) }, ["与会人超上限被拒", "最多 50 人"]);

ok("结束日期省略即按单日落", normalizeBookingForm({ ...form(), endDate: "" }, ctx).endDate === "2026-12-01");
eq("与会人按工号去重且剔除本人",
  normalizeBookingForm(form({ joiners: ["SL100001", "SL2", "", "SL2", "SL3 "] }), ctx).joiners, ["SL2", "SL3"]);
ok("应到人数 = 与会人 + 登记人本人",
  normalizeBookingForm(form({ joiners: ["SL2", "SL3"] }), ctx).memberCount === 3);
ok("登记人姓名与编号取自会话而非表单(请求体里塞 createrId 不生效)",
  (() => {
    const r = normalizeBookingForm(form({ createrId: 999, bookerName: "冒名者" }), ctx);
    return r.createrId === 43358 && r.bookerName === "戴佳佳";
  })());
ok("备注按上限截断前先拒(超长给的是中文原因而不是 SQL 报错)",
  normalizeBookingForm(form({ remark: "备".repeat(500) }), ctx).remark.length === 500);

console.log("\n[9b] 登记会议: 要占的日段与既有占用同源于读侧展开");
{
  const range3 = normalizeRange("2026-12-01", "2026-12-03");
  // 一条行按"无"周期铺 = 连续占用摊平(首日到 24:00、中间整日、末日到结束时刻)；按"按天"铺 =
  // 每天各占同一时段。这两种形态现在是同一张表里的两档，判据只差在 repeat_type 上。
  // 这里不能再用 normalizeBookingForm 造跨天的"无"行(它会把截止日期收口成起始日期)，
  // 故直接按 Mapper 出来的行形态造，顺带把"仅负号行才认按天"那条闸门也钉住。
  const rowLike = (over) => ({
    oaBookingId: -1, oaRoomId: 1501, roomName: "", areaName: "", topic: "产品评审会",
    beginDate: "2026-12-01", endDate: "2026-12-03", beginTime: "09:00", endTime: "10:00",
    bookerName: "戴佳佳", memberCount: 1, repeatType: 0, ...over,
  });
  const flat = buildOccurrences(SCENE_CALENDAR, [rowLike()], range3, null, {});
  // 「无 + 跨天」的行在界面上已造不出来，但库里与镜像侧都有这种形态，读侧那条摊平判据不能松:
  // 它是泛微搬来的单行多天预约在日历上的唯一正确画法。
  eq("无周期的跨天行仍按连续占用摊成三条日段(首日 09:00 起、中间整日、末日 10:00 止)",
    flat.map((o) => `${o.date}|${o.startMin}-${o.endMin}`),
    ["2026-12-01|540-1440", "2026-12-02|0-1440", "2026-12-03|0-600"]);
  eq("本侧负号行 + repeat_type=1 即按天: 三天各占 09:00–10:00",
    buildOccurrences(SCENE_CALENDAR, [rowLike({ repeatType: 1 })], range3, null, {})
      .map((o) => `${o.date}|${o.startMin}-${o.endMin}`),
    ["2026-12-01|540-600", "2026-12-02|540-600", "2026-12-03|540-600"]);
  // 泛微镜像行的 repeat_type 不归本平台解释(源侧那是另一套重复语义)。哪天同步搬来一个非 0 的行，
  // 这条闸门保证它仍按连续占用画 —— 放宽它的后果是日历上凭空多出几十格没人订过的占用。
  eq("镜像行(正号)带着 repeat_type=1 仍按连续占用摊平",
    buildOccurrences(SCENE_CALENDAR, [rowLike({ oaBookingId: 8891, repeatType: 1 })], range3, null, {})
      .map((o) => `${o.date}|${o.startMin}-${o.endMin}`),
    ["2026-12-01|540-1440", "2026-12-02|0-1440", "2026-12-03|0-600"]);
  const own = buildOccurrences(SCENE_CALENDAR,
    [bookingRowForExpansion(normalizeBookingForm(form({ cycle: "daily", beginDate: "2026-12-01", endDate: "2026-12-03" }), ctx))],
    range3, null, {});
  eq("表单走「按天」时待登记行也铺成三条同段日段(与落库后的画法同源)",
    own.map((o) => `${o.date}|${o.startMin}-${o.endMin}`),
    ["2026-12-01|540-600", "2026-12-02|540-600", "2026-12-03|540-600"]);
  ok("日条目上的周期原文跟着行走(页面据此区分整段取消与逐日取消)",
    flat[0].cycle === "无" && own[0].cycle === "按天");
  ok("房间编号保持数字字符串形态(与清单侧成组靠它)", own.every((o) => o.deviceId === "1501"));

  // 单日会议才谈得上"首尾相接"，先把跨天那条放回去: 09:00–10:00 一天
  const one = buildOccurrences(SCENE_CALENDAR,
    [bookingRowForExpansion(normalizeBookingForm(form(), ctx))],
    normalizeRange("2026-12-01", "2026-12-01"), null, {});
  eq("单日会议展开就是一条 540–600 的日段", one.map((o) => `${o.date}|${o.startMin}-${o.endMin}`), ["2026-12-01|540-600"]);
  const hitsSame = findOccupancyConflicts(one, [{ date: "2026-12-01", startMin: 570, endMin: 660, title: "周例会", booker: "李四" }]);
  ok("同一天时段相交即命中并点名占用方", hitsSame.length === 1 && hitsSame[0].title === "周例会");
  const hitsAfter = findOccupancyConflicts(one, [{ date: "2026-12-01", startMin: 600, endMin: 660, title: "下一场", booker: "李四" }]);
  ok("紧接在其后的占用不算冲突(左闭右开)", hitsAfter.length === 0);
  const hitsBefore = findOccupancyConflicts(one, [{ date: "2026-12-01", startMin: 480, endMin: 540, title: "上一场", booker: "李四" }]);
  ok("紧接在其前的占用不算冲突", hitsBefore.length === 0);
  const hitsInside = findOccupancyConflicts(one, [{ date: "2026-12-01", startMin: 480, endMin: 1440, title: "全天布置", booker: "王五" }]);
  ok("被整日占用完全盖住同样只命中一次", hitsInside.length === 1);
  const hitsOtherDay = findOccupancyConflicts(one, [{ date: "2026-12-02", startMin: 540, endMin: 600, title: "次日", booker: "李四" }]);
  ok("区间外的同日段不误判(取数已按房间与区间收窄，这里再按日比对)", hitsOtherDay.length === 0);
  // 跨天会议撞上的既有占用分布在多天: 中间日与末日各一处(首日 540 起、既有 480–510 相接不撞)
  const hitsSpan = findOccupancyConflicts(own, [
    { date: "2026-12-01", startMin: 480, endMin: 510, title: "早会", booker: "王五" },
    { date: "2026-12-02", startMin: 540, endMin: 600, title: "中间日", booker: "赵六" },
    { date: "2026-12-03", startMin: 570, endMin: 720, title: "末日内", booker: "钱七" },
  ]);
  ok("跨天占用可与多日的既有预约分别撞上(报第一处，计数进 detail)", hitsSpan.length === 2);
  const wholeDay = buildOccurrences(SCENE_CALENDAR, [bookingRowForExpansion(
    normalizeBookingForm(form({ beginTime: "00:00", endTime: "23:59" }), ctx))], range3, null, {});
  ok("占到当日最后一分钟仍可表达(00:00 起、23:59 止)",
    wholeDay[0].startMin === 0 && wholeDay[0].endMin === 1439);
}

console.log("\n[9c] 登记会议: 周期归一与跳天登记的空闲段归并");
{
  const f = (over) => normalizeBookingForm(form(over), ctx);
  ok("缺省周期是「无」(加这一栏之前的请求体不带 cycle，行为必须不变)", f().cycle === "none");
  ok("「无」→ repeat_type 0", f().repeatType === 0);
  ok("「按天」→ repeat_type 1", f({ cycle: "daily", endDate: "2026-12-05" }).repeatType === 1);
  ok("「无」把截止日期收口成起始日期(页面上那一栏是灰的，服务端也收一次)",
    f({ beginDate: "2026-12-01", endDate: "2026-12-09" }).endDate === "2026-12-01");
  ok("「按天」保留截止日期", f({ cycle: "daily", endDate: "2026-12-09" }).endDate === "2026-12-09");
  let cycMsg = "(未抛错)";
  // 取「monthly」而不是「weekly」: 后者从这一版起是合法周期，拿它当反例等于把新档位判成错值
  try { f({ cycle: "monthly" }); } catch (e) { cycMsg = e.message; }
  ok("周期认错值不回落成「无」(拼错的人想订的是每天，收成单日等于替他改了主意)",
    cycMsg !== "(未抛错)" && cycMsg.includes("预约周期"), `「${cycMsg}」`);
  ok("旧前端送的 'daily' 仍认(v2.35.0/v2.36.0 的静态包会与新版后端并存一段时间)，且等价于全选",
    f({ cycle: "daily", endDate: "2026-12-05" }).repeatType === 1);

  // 空闲日要归并成连续段: 一条行本就代表一段连续日期，订得上的 5 天落一条行而不是五条，
  // 取消才是一键取消整段。判据与 findOccupancyConflicts 同源，这里只钉归并与逐日打标。
  const days5 = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]
    .map((date) => ({ date, startMin: 540, endMin: 600 }));
  const allFree = planFreeDays(days5, []);
  eq("全空闲归并成一段", allFree.freeSegments, [{ beginDate: "2026-12-07", endDate: "2026-12-11" }]);
  ok("全空闲时 occupiedDays 为 0", allFree.occupiedDays === 0 && allFree.freeDays === 5);
  const partly = planFreeDays(days5, [
    { date: "2026-12-08", startMin: 570, endMin: 660, title: "周例会", booker: "李四" },
    { date: "2026-12-11", startMin: 480, endMin: 510, title: "早会", booker: "王五" },
  ]);
  eq("中间被占一天即拆成两段，末日那场在本场开始前就结束的算订得上",
    partly.freeSegments,
    [{ beginDate: "2026-12-07", endDate: "2026-12-07" }, { beginDate: "2026-12-09", endDate: "2026-12-11" }]);
  ok("空闲/占用天数分别计数(页面那两句「共 N 天，其中 K 天订不上」用的就是这两个数)",
    partly.freeDays === 4 && partly.occupiedDays === 1);
  eq("逐日清单给到每一天且写明被谁占(预检弹窗逐日显示就靠它)",
    partly.days.map((d) => `${d.date}:${d.free ? "空" : d.hits[0].booker}`),
    ["2026-12-07:空", "2026-12-08:李四", "2026-12-09:空", "2026-12-10:空", "2026-12-11:空"]);
  const none = planFreeDays(days5, days5.map((d) => ({ ...d, title: "全天", booker: "赵六" })));
  ok("一天都不空时不产出任何段(登记侧据此拒单，而不是写一条空区间)",
    none.freeSegments.length === 0 && none.occupiedDays === 5);
}

console.log("\n[9d] 按星期几重复: 下标锚点、编码、展开与各类拒绝");
{
  const ed = (s) => Date.parse(`${s}T00:00:00Z`) / 86_400_000;
  // 锚点只有一个事实: 1970-01-01 是周四。剩下的全是模运算，但偏移写错会整档错位一天，
  // 而错位的表现在日历上完全正常(周一的会画到周二)，只有跟人核对才发现，故用一整周钉死。
  eq("weekdayIndex: 2026-11-23 那一周依次是 0..6(0 = 周一，与前端 WEEK_HEADS 同序)",
    ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"]
      .map((s) => weekdayIndex(ed(s))),
    [0, 1, 2, 3, 4, 5, 6]);

  const wf = (over) => normalizeBookingForm(
    form({ beginDate: "2026-11-30", endDate: "2026-12-26", cycle: "repeat", ...over }), ctx);
  const refuse = (over, want) => {
    let msg = "(未抛错)";
    try { wf(over); } catch (e) { msg = e.message; }
    ok(want[0], msg !== "(未抛错)" && msg.includes(want[1]), `「${msg}」`);
  };

  const mwf = wf({ weekdays: [4, 0, 0, 2] });
  eq("勾选清单去重并升序: [4,0,0,2] → [0,2,4]", mwf.weekdays, [0, 2, 4]);
  ok("周一三五 → 128|21 = 149(标记位 + 星期掩码)", mwf.repeatType === (REPEAT_MARKER | 21));
  ok("七个全选归一成 1 而不是 255 —— 与 v2.35.0 以来那批老行同形，一页之内看不出两代前端的差别",
    wf({ weekdays: [0, 1, 2, 3, 4, 5, 6] }).repeatType === 1);
  {
    const single = normalizeBookingForm(form(), ctx);
    ok("「无」不编码星期: repeat_type 0 且星期清单为空",
      single.repeatType === 0 && single.weekdays.length === 0);
  }
  refuse({ weekdays: [] }, ["一个星期都没勾就被拒(否则会落一条永远不占房的隐形行)", "至少勾选"]);
  refuse({ weekdays: [7] }, ["下标越界被拒", "0(周一)"]);
  refuse({ weekdays: [1.5] }, ["非整数下标被拒", "整数"]);
  refuse({ beginDate: "2026-11-29", endDate: "2026-11-29", weekdays: [0] },
    ["区间里一个勾选日都没有 → 拒(起始=截止=周日却只勾了周一)", "一天都没有"]);
  ok("区间末尾那个没勾选的周日不作数: 最后一场(周五 11-27)已过就拒(拿截止日期判会放行一条全是过去的行)",
    (() => {
      let msg = "(未抛错)";
      // 11-26 周四是起始、11-29 周日是截止，只勾周五 → 全场只有 11-27 那一场;
      // 此刻已是 11-28 中午，那一场的 09:00–10:00 早过了，但"截止日期 + 结束时刻"还没过 —— 判据必须落在最后一场上
      try {
        normalizeBookingForm(form({ beginDate: "2026-11-26", endDate: "2026-11-29",
          cycle: "repeat", weekdays: [4] }), { ...ctx, nowText: "2026-11-28 12:00" });
      } catch (e) { msg = e.message; }
      return msg.includes("已经过去");
    })());

  const like = (over = {}) => ({
    oaBookingId: -1, oaRoomId: 1501, roomName: "", areaName: "", topic: "周例会",
    beginDate: "2026-11-30", endDate: "2026-12-07", beginTime: "09:00", endTime: "10:00",
    bookerName: "戴佳佳", memberCount: 1, repeatType: 0, ...over,
  });
  eq("149 那行在 11-30~12-07 里只落周一三五(没勾选的日期一个条目都不产出)",
    occ([like({ repeatType: 149 })], "2026-11-30", "2026-12-07").map((o) => o.date),
    ["2026-11-30", "2026-12-02", "2026-12-04", "2026-12-07"]);
  eq("按周的条目带「按周」+ 勾选的星期; 全选那档仍是「按天」+ 空清单(页面的措辞就分这两档)",
    (() => {
      const w = occ([like({ repeatType: 149 })], "2026-11-30", "2026-12-07")[0];
      const d = occ([like({ repeatType: 1 })], "2026-11-30", "2026-12-07")[0];
      return [w.cycle, w.weekdays, d.cycle, d.weekdays];
    })(),
    ["按周", [0, 2, 4], "按天", []]);
  eq("镜像行(正编号)带着 149 仍按连续占用摊平 —— 「仅负号行才认周期」那道闸门没有为新档位放宽",
    occ([like({ oaBookingId: 100, repeatType: 149 })], "2026-11-30", "2026-12-07")
      .map((o) => `${o.date}|${o.startMin}-${o.endMin}`).slice(0, 2),
    ["2026-11-30|540-1440", "2026-12-01|0-1440"]);
  eq("本侧行上认不出的 repeat_type(2..127)一律按「无」处理: 宁可多占也不能凭空少占",
    recurrenceOf({ oaBookingId: -1, repeatType: 5 }), { kind: "none", weekdays: [] });
  eq("待登记虚拟行与落库后的行铺出同一批日子(不同源就会出现「日历看着空、提交却说占用」)",
    buildOccurrences(SCENE_CALENDAR, [bookingRowForExpansion(mwf)],
      range("2026-11-30", "2026-12-26"), null, {}).map((o) => o.date),
    occ([like({ repeatType: 149, endDate: "2026-12-26" })], "2026-11-30", "2026-12-26").map((o) => o.date));

  // 归并判据从「自然日相邻」换成「上一个要占的日子订得上」。按周重复的勾选日天然隔三天，
  // 沿用旧判据会把一次登记拆成一天一条行，「一键取消整段」随之退化成逐日取消十几回。
  const wk = occ([like({ repeatType: 149 })], "2026-11-30", "2026-12-07")
    .map((o) => ({ date: o.date, startMin: o.startMin, endMin: o.endMin }));
  eq("12-02 被占 → 只拆两段，且后段跨过周六日照并成一段(那些天本就不占，不构成冲突)",
    planFreeDays(wk, [{ date: "2026-12-02", startMin: 540, endMin: 600, title: "别人的会", booker: "李四" }]).freeSegments,
    [{ beginDate: "2026-11-30", endDate: "2026-11-30" }, { beginDate: "2026-12-04", endDate: "2026-12-07" }]);
  ok("逐日清单只列勾选的那些天(预检弹窗因此不会摆一堆不占的周末给人看)",
    planFreeDays(wk, []).days.length === 4);
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

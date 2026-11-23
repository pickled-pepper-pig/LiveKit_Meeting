// 纪要出席名单「可编辑」回归: 剔除 = 收回阅读权, 但行不删、绝不复活、绝不撞唯一索引
//
// 被测口径(2026-11-06 实现):
//   * 门单(MinuteAttendee)是阅读权的**基准集合** —— minuteVisExpr 认它, 所以"把人从名单里
//     删掉"必须等价于"收回他对这篇的阅读权", 否则删人只是个装饰。
//   * 剔除 = 把 Source 置 'excluded'(不物理删), 行留着才带姓名/工号/部门, "恢复"才不必重新查人。
//     于是"活跃"这条判据被收成一个谓词函数 attendeeActive(a), 落在 10 处 SQL(授权/计数/role=mine/
//     role=attend/列表当页名单/申请单可见范围/随单名单/审批权 Can)。任何一处漏掉, 症状都不是报错而是
//     "删了人他却还读得到正文 / 还能自批自己的查阅申请" —— 静默的权限残留, 本文件把它钉死。
//   * 最大的坑: mergeMinuteAttendeesFromParticipants **刻意不过滤** excluded。被剔除者的姓名必须
//     继续留在 rosterNames 里, 否则 pickAttendeeName 认定"名单里没此人" -> 走 INSERT ->
//     撞 UQ_MA_Minute_Name -> 该端点 500, 而调用方(正文生成收尾)只 warn 不回滚,
//     最终退化成"每次生成完新入会者全体没有阅读权"。所以既有 A2 的反向源码断言, 也有 B6 的真库断言。
//
// 用法(宿主机直跑必须带 DB_HOST/DB_PORT, 见脚本里的 fail-loud 守卫):
//   cd backend/audio-gateway && set -a; . ./.env; set +a; \
//     DB_HOST=127.0.0.1 DB_PORT=18434 node tests/test_attendee_exclude.mjs
//   前置: scripts/status.sh 里 db-relay 在跑。
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "mssql";
import { SqlServerTranscriptStore } from "../src/persistence/sqlServerStore.js";

const here = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const oneLine = (v) => JSON.stringify(v)?.replace(/\s+/g, " ")?.slice(0, 220) ?? "";

// =====================================================================
// A. 免库源码断言: 那条判据有没有长到 7 个地方之外、有没有在 merge 里冒出来
// =====================================================================
console.log("\n[A] 免库源码断言(src/persistence/sqlServerStore.js)");
const src = readFileSync(path.join(here, "..", "src", "persistence", "sqlServerStore.js"), "utf8");
const countAll = (re) => (src.match(re) ?? []).length;
// 方法体 = 从签名到**下一个方法签名**(行首两空格 + async)。别用 indexOf("async ") 找边界：
// 方法体里到处是 `this._run(async (pool) => {`, 那会让 body 在第一条 SQL 之前就被截断,
// 于是 A2/A3 判的是半截片段(实测就是这样假失败过一轮)。
const methodRange = (name) => {
  const sig = src.indexOf(`async ${name}(`);
  if (sig < 0) return null;
  const next = src.slice(sig + 1).match(/^ {2}async [A-Za-z_$]/m);
  return [sig, next ? sig + 1 + next.index : src.length];
};

console.log("\n[A1] attendeeActive 的定义与 10 处使用点");
ok("`attendeeActive` 的定义恰好 1 处", countAll(/^const\s+attendeeActive\s*=/gm) === 1,
  `实际=${countAll(/^const\s+attendeeActive\s*=/gm)}`);
// 别名 -> 期望次数:
//   va=授权(minuteVisExpr) + 房间准入的 FullBy(删录音判「这人的 full 是不是只靠授权成立」)
//   ta=计数, ra=role=mine, aa=role=attend(「我参与的」= 名单内且非主持)
//   a =列表名单/申请可见范围/随单名单/审批Can + 直接授权的 Can
// 2026-11-06 从 7 涨到 9: 新增的两处都是**发权/收权的闸门**(grantAccessDirect 的 Can、
// getRoomAccess 的 FullBy)。它们若漏掉这一判据, 症状与原来那七处一模一样 —— 被主持人剔除
// 的人还能自己给别人发授权、或还能删走本场录音。所以同样计入这条不变式, 不是巧合。
// 2026-11-23 到 10: role=attend 是 role=mine 的子集(切掉主持那一档), 剔除的人同样不该在
// 「我参与的」里冒出来, 所以这条闸门必须一起带上判据。
for (const [alias, want] of [["va", 2], ["ta", 1], ["ra", 1], ["aa", 1], ["a", 5]]) {
  const n = countAll(new RegExp(`attendeeActive\\("${alias}"\\)`, "g"));
  ok(`attendeeActive("${alias}") 出现 ${want} 次`, n === want, `实际=${n}`);
}
ok("合计 10 处使用点(漏一处就是一条静默的权限残留)", countAll(/attendeeActive\("/g) === 10,
  `实际=${countAll(/attendeeActive\("/g)}`);

console.log("\n[A2] 反向断言: merge 里那条 roster 姓名查询绝不能过滤 excluded");
{
  const rg = methodRange("mergeMinuteAttendeesFromParticipants");
  ok("merge 方法存在", !!rg);
  const body = rg ? src.slice(...rg) : "";
  const at = body.indexOf("SELECT Name FROM");
  ok("merge 仍先把名单现有姓名整批查出来(折叠的依据)", at >= 0);
  // 只取**那一条语句**(模板串到下一个反引号为止): 方法体注释里合法地写着 "Source<>'excluded'"
  // 六个字, 拿整段去判 "不含 Source" 会假失败。
  const stmt = body.slice(at, body.indexOf("`", at));
  ok("该语句确实打在 MinuteAttendee 上并按 @mid2 收敛", /MinuteAttendee/.test(stmt) && /@mid2/.test(stmt), oneLine(stmt));
  ok("该语句不含 Source 字样(不能在这里把人藏起来)", !!stmt && !/Source/.test(stmt), oneLine(stmt));
  ok("该语句不引用 attendeeActive(同上, 换个写法也不许)", !!stmt && !/attendeeActive/.test(stmt), oneLine(stmt));
}

console.log("\n[A3] 全文件写 Source = N'excluded' 的地方只允许在 setMinuteAttendees 里");
{
  const rg = methodRange("setMinuteAttendees");
  ok("setMinuteAttendees 方法存在", !!rg);
  const [s, e] = rg ?? [0, 0];
  const re = /Source\s*=\s*N'excluded'/g;
  const outside = [];
  let n = 0, m;
  while ((m = re.exec(src))) {
    n += 1;
    if (!(m.index > s && m.index < e)) outside.push(oneLine(src.slice(Math.max(0, m.index - 60), m.index + 40)));
  }
  ok("确有写入点(>0)且全部落在 setMinuteAttendees 内", n > 0 && outside.length === 0,
    `共${n}处${outside.length ? " | 越界: " + outside.join(" ;; ") : ""}`);
}

// =====================================================================
// B. 连库断言: 真库上的状态机与读权/审批权联动
// =====================================================================
// 只补 process.env 里没有的键 —— 命令行显式给的 DB_HOST=127.0.0.1 必须能压过 .env 里那个
// 容器内才解析得了的 host.docker.internal(否则就是"异常被 finally 的 process.exit 吞掉、
// 只剩一行 N passed"的那种假绿)。
for (const dir of [path.join(here, "..")]) {
  const f = path.join(dir, ".env");
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const kv = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (kv && process.env[kv[1]] === undefined) process.env[kv[1]] = kv[2];
  }
}
const cfg = {
  host: process.env.DB_HOST ?? "127.0.0.1",
  port: Number(process.env.DB_PORT ?? 18434),
  user: process.env.DB_USER ?? "sa",
  password: process.env.DB_PASSWORD ?? "",
  database: process.env.DB_NAME ?? "Framework_Silan",
  tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
  encrypt: (process.env.DB_ENCRYPT ?? "false") === "true",
  trustServerCertificate: true,
};
const pfx = cfg.tablePrefix;

if (/docker\.internal/i.test(String(cfg.host))) {
  console.error(`\n[fatal] DB_HOST=${cfg.host} 是容器内地址, 宿主机进程解析不了它。`);
  console.error("        正确姿势: DB_HOST=127.0.0.1 DB_PORT=18434 node tests/test_attendee_exclude.mjs");
  console.error("        (中继端口见 scripts/status.sh 的 db-relay)");
  process.exit(2);
}

const TS = Date.now().toString(36);
const ROOM = `att-excl-${TS}`;
const HOST_NAME = "剔除测试主持人";
const HOST_EMP = "T990000";
const GUY = "剔除测试甲";
const GUY_EMP = "T990001";
const GIRL = "剔除测试乙";
const GIRL_EMP = "T990002";
const namesInTest = new Set([HOST_NAME, GUY, GIRL]);

const store = new SqlServerTranscriptStore(cfg);
let pool = null;
let meetingId = null;
let minuteId = null;
let code = null;

const q = async (text, bindings = {}) => {
  const r = pool.request();
  for (const [k, v] of Object.entries(bindings)) {
    r.input(k, typeof v === "number" ? sql.BigInt : sql.NVarChar, v);
  }
  return (await r.query(text)).recordset;
};
const countOf = async (text, bindings = {}) => Number((await q(text, bindings))[0]?.c ?? -1);
const attendeeRowOf = async (name) =>
  (await q(`SELECT Id, Name, Role, Source, EmployeeId FROM dbo.${pfx}MinuteAttendee `
    + `WHERE MinuteId = @mid AND Name = @n`, { mid: minuteId, n: name }))[0] ?? null;
const findAtt = (list, name) => (list ?? []).find((a) => a.name === name) ?? null;

async function main() {
  // 连不上库就大声退出: _run 会把 SQL 异常吞成 fallback(null / error 字段), 若跟着往下跑,
  // 每个断言都只是"拿 null 比较" —— 最后打印一行 "0 passed" 看着像没测。
  const st = await store.stats();
  if (!st || st.error) {
    console.error(`\n[fatal] 连不上数据库 ${cfg.host}:${cfg.port}/${cfg.database} (${st?.error ?? "null"})`);
    console.error("        先确认 scripts/status.sh 里 db-relay 在跑, 并带上 DB_HOST=127.0.0.1 DB_PORT=18434。");
    process.exit(2);
  }
  pool = await new sql.ConnectionPool({
    server: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: cfg.password,
    options: { encrypt: cfg.encrypt, trustServerCertificate: true, enableArithAbort: true },
  }).connect();

  console.log("\n[B0] 建档: 主持人带验签工号, 出席名单可增删");
  const created = await store.createOrUpdateMinute({
    room: ROOM,
    title: `名单可编辑回归 ${TS}`,
    host: HOST_NAME,
    hostEmployeeId: HOST_EMP,
    creator: HOST_NAME,
  });
  ok("createOrUpdateMinute 建档成功", created?.ok === true && !!created.code, oneLine(created));
  if (created?.ok !== true) return;
  code = created.code;
  meetingId = Number(created.meetingId);
  minuteId = Number(created.id);

  const dHost0 = await store.getMinuteDetail(code, { viewer: HOST_NAME, viewerEmployeeId: HOST_EMP, isAdmin: false });
  ok("主持人对自己那场 vis=full", dHost0?.vis === "full", `vis=${dHost0?.vis}`);
  const hostRow = findAtt(dHost0?.attendees, HOST_NAME);
  ok("建档时主持人行自动进名单且 Role=host", hostRow?.role === "host", oneLine(hostRow));
  ok("主持人行带上建档时的工号", hostRow?.employeeId === HOST_EMP, `employeeId=${hostRow?.employeeId}`);

  console.log("\n[B1] add: 从组织架构选人加入名单");
  const rAdd = await store.setMinuteAttendees(code, { add: [{ name: GUY, employeeId: GUY_EMP }] });
  ok("setMinuteAttendees 加入成功且计数为 1", rAdd?.ok === true && rAdd.added === 1, oneLine(rAdd));
  ok("attendeeCount 含新加入者", rAdd?.attendeeCount === 2, `attendeeCount=${rAdd?.attendeeCount}`);
  ok("attendeeCount 与 attendees 长度恒等", rAdd?.attendeeCount === (rAdd?.attendees?.length ?? -1));
  ok("新加入者在 attendees 里", !!findAtt(rAdd?.attendees, GUY));

  console.log("\n[B2] 名单 = 授权基准(正证)");
  const dIn = await store.getMinuteDetail(code, { viewer: GUY, viewerEmployeeId: GUY_EMP, isAdmin: false });
  ok("名单内的人 vis=full", dIn?.vis === "full", `vis=${dIn?.vis}`);
  ok("此时 excludedAttendees 为空", (dIn?.excludedAttendees ?? []).length === 0);
  const guyId = Number(findAtt(dIn?.attendees, GUY)?.id ?? 0);
  ok("拿得到被剔除者的行主键(剔除按 Id, 不按姓名)", guyId > 0, `id=${guyId}`);

  console.log("\n[B2b] role=attend(「我参与的」)= 名单内且非主持");
  const lrAttGuy = await store.listMinuteRows({ role: "attend", minuteIds: [minuteId], viewer: GUY, viewerEmployeeId: GUY_EMP });
  ok("列席者能从 role=attend 查到这篇", (lrAttGuy?.items ?? []).length === 1, `命中=${(lrAttGuy?.items ?? []).length}`);
  const lrAttHost = await store.listMinuteRows({ role: "attend", minuteIds: [minuteId], viewer: HOST_NAME, viewerEmployeeId: HOST_EMP });
  ok("主持人不在 role=attend 里(他的那场只在 role=host / role=mine)", (lrAttHost?.items ?? []).length === 0,
    `命中=${(lrAttHost?.items ?? []).length}`);
  // 反证: 上一条的 0 不是"这一档永远查不出来" —— 同一个人换 role=mine 必须命中(主持也算名单内)
  const lrMineHost0 = await store.listMinuteRows({ role: "mine", minuteIds: [minuteId], viewer: HOST_NAME, viewerEmployeeId: HOST_EMP });
  ok("同一个人 role=mine 仍命中(host ⊆ mine)", (lrMineHost0?.items ?? []).length === 1,
    `命中=${(lrMineHost0?.items ?? []).length}`);

  console.log("\n[B3] 剔除 = 收回阅读权(本功能的核心)");
  const rRm = await store.setMinuteAttendees(code, { removeIds: [guyId] });
  ok("removed=1", rRm?.removed === 1, `removed=${rRm?.removed}`);
  ok("attendees 里没他", !findAtt(rRm?.attendees, GUY));
  ok("excludedAttendees 里有他", !!findAtt(rRm?.excludedAttendees, GUY), oneLine(findAtt(rRm?.excludedAttendees, GUY)));
  ok("attendeeCount 仍与 attendees 长度恒等", rRm?.attendeeCount === (rRm?.attendees?.length ?? -1),
    `count=${rRm?.attendeeCount}`);
  ok("没有授权行可撤时 revokedGrants 为空", (rRm?.revokedGrants ?? []).length === 0);
  ok("主持人行未被误挡 hostProtected=0", rRm?.hostProtected === 0, `hostProtected=${rRm?.hostProtected}`);
  const rowAfterRm = await attendeeRowOf(GUY);
  ok("行没有被物理删(只是 Source 变了)", rowAfterRm?.Source === "excluded", oneLine(rowAfterRm));

  const dOut = await store.getMinuteDetail(code, { viewer: GUY, viewerEmployeeId: GUY_EMP, isAdmin: false });
  ok("【核心】剔除后他对自己参加过的那篇不再 vis=full", dOut && dOut.vis !== "full",
    `vis=${dOut?.vis} contentMasked=${dOut?.contentMasked}`);
  ok("剔除后正文确实被上锁(contentMasked)", dOut?.contentMasked === true);
  const dHostAfter = await store.getMinuteDetail(code, { viewer: HOST_NAME, viewerEmployeeId: HOST_EMP, isAdmin: false });
  ok("被剔除的是别人, 主持人不受影响仍 vis=full", dHostAfter?.vis === "full", `vis=${dHostAfter?.vis}`);
  ok("主持人视角下 attendees 已不含他", !findAtt(dHostAfter?.attendees, GUY));

  console.log("\n[B4] 列表侧同口径(当页名单 / AttendeeCount / role=mine / role=attend)");
  const lr = await store.listMinuteRows({ minuteIds: [minuteId], viewer: HOST_NAME, viewerEmployeeId: HOST_EMP });
  const rowHost = (lr?.items ?? []).find((x) => Number(x.minuteId) === minuteId);
  ok("列表行 attendeeCount=1(只剩主持人)", rowHost?.attendeeCount === 1, `attendeeCount=${rowHost?.attendeeCount}`);
  ok("列表悬浮名单不含被剔除者", Array.isArray(rowHost?.attendees) && !findAtt(rowHost.attendees, GUY),
    oneLine(rowHost?.attendees));
  const lrMine = await store.listMinuteRows({ role: "mine", minuteIds: [minuteId], viewer: GUY, viewerEmployeeId: GUY_EMP });
  ok("role=mine 不再把这篇算成他的会", (lrMine?.items ?? []).length === 0, `命中=${(lrMine?.items ?? []).length}`);
  const lrMineHost = await store.listMinuteRows({ role: "mine", minuteIds: [minuteId], viewer: HOST_NAME, viewerEmployeeId: HOST_EMP });
  ok("role=mine 对主持人照样命中(上一条不是永远查不出来)", (lrMineHost?.items ?? []).length === 1,
    `命中=${(lrMineHost?.items ?? []).length}`);
  const lrAttOut = await store.listMinuteRows({ role: "attend", minuteIds: [minuteId], viewer: GUY, viewerEmployeeId: GUY_EMP });
  ok("剔除后 role=attend 也查不到这篇(B2b 的正证没被这次剔除抵消)", (lrAttOut?.items ?? []).length === 0,
    `命中=${(lrAttOut?.items ?? []).length}`);

  console.log("\n[B5] 剔除即撤权: 显式授权那条路也要一起收掉");
  const ar1 = await store.createAccessRequest({ code, requester: GUY, reason: "回归: 走显式授权进来", level: "read" });
  ok("申请人提交查阅申请成功", ar1?.ok === true && Number(ar1?.id) > 0, oneLine(ar1));
  const dec1 = await store.decideAccessRequest({
    id: Number(ar1?.id), approver: HOST_NAME, approverEmployeeId: HOST_EMP,
    decision: "approve", grantee: GUY, grantLevel: "read",
  });
  ok("主持人批准 -> 授权落库", dec1?.ok === true && dec1?.granted === true, oneLine(dec1));
  const dGranted = await store.getMinuteDetail(code, { viewer: GUY, viewerEmployeeId: GUY_EMP, isAdmin: false });
  ok("名单外但持授权 -> vis=full(说明下一条的撤销是真在起作用)", dGranted?.vis === "full", `vis=${dGranted?.vis}`);

  const rReadd = await store.setMinuteAttendees(code, { add: [{ name: GUY, employeeId: GUY_EMP }] });
  ok("重新加入命中既有行(added=0 而不是插出第二行)", rReadd?.added === 0 && rReadd?.ok === true, oneLine(rReadd));
  ok("重新加入后他回到活跃名单", !!findAtt(rReadd?.attendees, GUY) && (rReadd?.excludedAttendees ?? []).length === 0);
  const rRm2 = await store.setMinuteAttendees(code, { removeIds: [guyId] });
  ok("再剔除一次 removed=1", rRm2?.removed === 1, `removed=${rRm2?.removed}`);
  ok("【撤权】revokedGrants 至少 1 人", (rRm2?.revokedGrants ?? []).length >= 1, oneLine(rRm2?.revokedGrants));
  const grantLeft = await countOf(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}AccessGrant WHERE MinuteId = @mid AND Grantee = @n`,
    { mid: minuteId, n: GUY });
  ok("Meet_AccessGrant 里查不到他的行", grantLeft === 0, `残留授权行=${grantLeft}`);
  const notif = await countOf(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}Notification WHERE Code = @code AND Recipient = @n AND Type = N'access_revoked'`,
    { code, n: GUY });
  ok("被撤的人收到 access_revoked 收件", notif >= 1, `条数=${notif}`);
  const dAfterRevoke = await store.getMinuteDetail(code, { viewer: GUY, viewerEmployeeId: GUY_EMP, isAdmin: false });
  ok("撤权后他重新变成读不到(两条路都关了)", dAfterRevoke && dAfterRevoke.vis !== "full", `vis=${dAfterRevoke?.vis}`);

  console.log("\n[B6] 剔除后不得自批自己的查阅申请(decideAccessRequest 的 Can)");
  const ar2 = await store.createAccessRequest({ code, requester: GUY, reason: "回归: 自批", level: "read" });
  ok("他还能再提一笔申请(提单不设门槛, 挡的是审批)", ar2?.ok === true && Number(ar2?.id) > 0, oneLine(ar2));
  const ar2Id = Number(ar2?.id);
  const decSelf = await store.decideAccessRequest({
    id: ar2Id, approver: GUY, approverEmployeeId: GUY_EMP, decision: "approve", grantee: GUY,
  });
  ok("【Can=假】被剔除者自批 -> 403", decSelf?.ok !== true && decSelf?.httpStatus === 403, oneLine(decSelf));
  const grantAfterSelf = await countOf(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}AccessGrant WHERE MinuteId = @mid AND Grantee = @n`,
    { mid: minuteId, n: GUY });
  ok("被拒后没有偷偷生成授权行", grantAfterSelf === 0, `授权行=${grantAfterSelf}`);
  // 申请单可见范围(listAccessRequests 的第 5 处使用点): 同场另一个活跃成员本来能看见这张单
  await store.setMinuteAttendees(code, { add: [{ name: GIRL, employeeId: GIRL_EMP }] });
  const seeAsGirl = await store.listAccessRequests({ viewer: GIRL, viewerEmployeeId: GIRL_EMP, status: "pending" });
  const girlSees = (seeAsGirl?.items ?? []).filter((x) => Number(x.minuteId) === minuteId);
  ok("活跃名单内成员能看见这篇的待批单(可见范围的正证)", girlSees.length >= 1, `命中=${girlSees.length}`);
  const girlRow = await attendeeRowOf(GIRL);
  const rRmGirl = await store.setMinuteAttendees(code, { removeIds: [Number(girlRow?.Id ?? 0)] });
  ok("剔除第二个测试成员成功", rRmGirl?.removed === 1, `removed=${rRmGirl?.removed}`);
  const seeAsGirl2 = await store.listAccessRequests({ viewer: GIRL, viewerEmployeeId: GIRL_EMP, status: "pending" });
  const girlSees2 = (seeAsGirl2?.items ?? []).filter((x) => Number(x.minuteId) === minuteId);
  ok("被剔除后连别人的申请单也不可见(申请单可见范围同口径)", girlSees2.length === 0, `命中=${girlSees2.length}`);
  const seeAsHost = await store.listAccessRequests({ viewer: HOST_NAME, viewerEmployeeId: HOST_EMP, status: "pending" });
  const hostRowItem = (seeAsHost?.items ?? []).find((x) => Number(x.minuteId) === minuteId);
  ok("随单带回的名单不含被剔除者(第 6 处使用点)", Array.isArray(hostRowItem?.attendees)
    && !hostRowItem.attendees.some((n) => namesInTest.has(String(n)) && String(n) !== HOST_NAME),
    oneLine(hostRowItem?.attendees));

  console.log("\n[B7] 合并入会台账: 不得复活他, 也不得撞唯一索引 500");
  const pid = await store.markParticipantJoined(ROOM, GUY);
  ok("入会台账写上他(归到本场, 没有另起空壳)", Number(pid) === Number(meetingId), `meetingId=${pid}`);
  const merged = await store.mergeMinuteAttendeesFromParticipants(code);
  ok("【500 防线】merge 正常返回 ok:true", merged?.ok === true, oneLine(merged));
  ok("merge 没有新增行(added=0)", merged?.added === 0, `added=${merged?.added}`);
  const rowMerge = await attendeeRowOf(GUY);
  ok("他在该纪要下恰好还有 1 行(没被插成第二行)", await countOf(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}MinuteAttendee WHERE MinuteId = @mid AND Name = @n`,
    { mid: minuteId, n: GUY }) === 1, oneLine(rowMerge));
  ok("那一行仍是 excluded(没有被 merge 复活)", rowMerge?.Source === "excluded", `Source=${rowMerge?.Source}`);
  const dPostMerge = await store.getMinuteDetail(code, { viewer: GUY, viewerEmployeeId: GUY_EMP, isAdmin: false });
  ok("merge 之后他依旧读不到", dPostMerge && dPostMerge.vis !== "full", `vis=${dPostMerge?.vis}`);

  console.log("\n[B8] 恢复: excluded -> manual, 阅读权跟着回来");
  const rRestore = await store.setMinuteAttendees(code, { restoreIds: [guyId] });
  ok("restored=1", rRestore?.restored === 1, `restored=${rRestore?.restored}`);
  ok("他回到 attendees, excludedAttendees 清空", !!findAtt(rRestore?.attendees, GUY)
    && !findAtt(rRestore?.excludedAttendees, GUY));
  const dRestored = await store.getMinuteDetail(code, { viewer: GUY, viewerEmployeeId: GUY_EMP, isAdmin: false });
  ok("恢复后 vis 又是 full", dRestored?.vis === "full", `vis=${dRestored?.vis}`);
  // 反证: B6 那笔 403 不是因为"这条路本来就永远拒绝", 而是 Source='excluded' 挡的
  const decAfterRestore = await store.decideAccessRequest({
    id: ar2Id, approver: GUY, approverEmployeeId: GUY_EMP, decision: "approve", grantee: GUY,
  });
  ok("【反证】恢复后再自批 -> 放行(B6 的 403 只可能来自剔除态)", decAfterRestore?.ok === true,
    oneLine(decAfterRestore));

  console.log("\n[B9] 主持人行不可删 / 入参校验");
  const rHost = await store.setMinuteAttendees(code, { removeIds: [Number(hostRow?.id ?? 0)] });
  ok("剔除主持人行被硬挡: hostProtected>=1", (rHost?.hostProtected ?? 0) >= 1, `hostProtected=${rHost?.hostProtected}`);
  ok("剔除主持人行: removed=0", rHost?.removed === 0, `removed=${rHost?.removed}`);
  const hostStillThere = findAtt(rHost?.attendees, HOST_NAME);
  ok("主持人仍在 attendees 且 Role=host", hostStillThere?.role === "host", oneLine(hostStillThere));

  const rGhost = await store.setMinuteAttendees(code, { removeIds: [999999999] });
  // hostProtected 必须数"这场里 Role=host 的真行", 不能用"请求数 - 实改行数"倒推 ——
  // 后者会把一个**根本不存在**(或属于别人那场)的 Id 也说成"主持人行受保护", 而这个数字会
  // 原样进审计 detail。审计里出现一句没发生过的事, 比不记更糟(浏览器实测曾拿到
  // {hostProtected:1, removed:0} 这种自相矛盾的条目)。
  ok("不存在的行 id 不算 hostProtected(审计不撒谎)",
    rGhost?.hostProtected === 0 && rGhost?.removed === 0,
    oneLine({ hostProtected: rGhost?.hostProtected, removed: rGhost?.removed }));

  const rBad = await store.setMinuteAttendees(code, { add: [{ name: "剔除测试丙" }] });
  ok("add 缺工号 -> 400", rBad?.httpStatus === 400 && rBad?.ok !== true, oneLine(rBad));
  ok("400 里带回是哪几行不合格", Array.isArray(rBad?.invalid) && rBad.invalid.length === 1, oneLine(rBad?.invalid));
  ok("校验失败没有半行动库(丙没被插进去)", await countOf(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}MinuteAttendee WHERE MinuteId = @mid AND Name = @n`,
    { mid: minuteId, n: "剔除测试丙" }) === 0);
  const r404 = await store.setMinuteAttendees(`NO-SUCH-CODE-${TS}`, { add: [{ name: GUY, employeeId: GUY_EMP }] });
  ok("不存在的档案号 -> 404", r404?.httpStatus === 404, oneLine(r404));
}

await main().catch((e) => {
  ok("用例执行无异常", false, e?.stack?.split("\n").slice(0, 3).join(" | ") ?? String(e));
});

// ---------------------------------------------------------------- 收尾: 共享库不留垃圾
console.log("\n[Z] 清理与残留自查");
try {
  await store.endMeeting(ROOM);
  if (meetingId) {
    const del = await store.deleteMeetings([meetingId], { isAdmin: true });
    ok("deleteMeetings 删掉本场(级联 Minute/名单/授权/申请)", del?.deleted === 1, oneLine(del));
  }
  if (code && pool) {
    // Notification 不在 deleteMeetings 的级联清单里(它没有 FK, 只是快照收件箱), 自己删干净。
    await pool.request().input("code", sql.NVarChar(32), code)
      .query(`DELETE FROM dbo.${pfx}Notification WHERE Code = @code;`);
  }
  if (pool) {
    const residue = {};
    residue.meeting = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}Meeting WHERE RoomName = @r`, { r: ROOM });
    residue.minute = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}Minute WHERE Code = @c`, { c: code ?? "-" });
    residue.attendee = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}MinuteAttendee WHERE MinuteId = @m`, { m: minuteId ?? 0 });
    residue.grant = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}AccessGrant WHERE MinuteId = @m`, { m: minuteId ?? 0 });
    residue.request = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}AccessRequest WHERE MinuteId = @m`, { m: minuteId ?? 0 });
    residue.notif = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}Notification WHERE Code = @c`, { c: code ?? "-" });
    residue.participant = await countOf(
      `SELECT COUNT(*) AS c FROM dbo.${pfx}MeetingParticipant WHERE MeetingId = @m`, { m: meetingId ?? 0 });
    ok("无残留(Meeting/Minute/名单/授权/申请/收件/入会台账 全为 0)",
      Object.values(residue).every((v) => v === 0), JSON.stringify(residue));
  }
} catch (e) {
  ok("收尾清理未抛异常", false, String(e?.message ?? e));
}

console.log(`\n结果: ${pass} passed, ${fail} failed  (room=${ROOM} code=${code ?? "-"})`);
try { await pool?.close(); } catch {}
try { await store.close(); } catch {}
process.exit(fail ? 1 : 0);

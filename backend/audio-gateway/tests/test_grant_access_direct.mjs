// 查阅授权「直接发放」的存储层回归(gateway store 真库)
//
// 测的是什么: Meet_AccessGrant 现在有两个来路 —— 申请单批出来(decideAccessRequest)与
// 别人直接发(grantAccessDirect)。权利形态必须完全一致(同一张表、同一个 upsert、同一套
// 读侧判定), 而**闸门不同**:
//   * 发: 超管 ∨ 该场主持人 ∨ 该场活跃名单内的人(= 审批权那批人)
//   * 撤: 超管 ∨ 该场主持人 ∨ **这一行的发放人**(名单里的人撤不动别人发的)
// "撤"那一半是本次新加的语义, 也是本文件最要紧的部分: 它以前借用 editPermissionOf,
// 等于任何参会者都能收回同事手里的权限。这条只能在 SQL 的谓词里验, 所以必须连真库。
//
// 另外两处顺带被本文件守住的既有行为:
//   * getRoomAccess 的 FullBy / GrantLevel: token-service 的 mayDeleteRoomMedia 靠它把
//     "只读授权进来的外人"挡在删录音之外。这里验的是**数据层给出的判据正确**, HTTP 层
//     那句"只读不能删"是拿这两个字段做的等值判断, 没有额外分支值得再起一套 e2e。
//   * attendeeActive 落在直接授权闸门上: 被主持人剔除的人不得还能给别人发权。
//
// 用法(宿主机直跑必须带 DB_HOST/DB_PORT, 见下面的 fail-loud 守卫):
//   cd backend/audio-gateway && set -a; . ./.env; set +a; \
//     DB_HOST=127.0.0.1 DB_PORT=18434 node tests/test_grant_access_direct.mjs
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
const oneLine = (v) => JSON.stringify(v)?.replace(/\s+/g, " ")?.slice(0, 240) ?? "";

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
  console.error("        正确姿势: DB_HOST=127.0.0.1 DB_PORT=18434 node tests/test_grant_access_direct.mjs");
  process.exit(2);
}

// 每次跑都用一组全新的姓名/工号: Grantee 与 personMatch 都是**按姓名/工号等值**判的,
// 复用固定值会被上一轮留下的行干扰(而授权行没有过期时间, 不会自己消失)。
const TS = Date.now().toString(36).toUpperCase();
const ROOM = `grant-dir-${TS}`;
const HOST = `授权主持人${TS}`;
const HOST_EMP = `H${TS}`;
const MEMBER = `授权成员${TS}`;   // 活跃名单里的人 —— 本次新获的"能发不能撤别人的"主角
const MEMBER_EMP = `M${TS}`;
const STRANGER = `授权外人${TS}`; // 名单外, 靠直接授权进来
const STRANGER_EMP = `S${TS}`;
const EXCLUDED = `授权剔除${TS}`; // 发过权后被主持人踢出名单
const EXCLUDED_EMP = `E${TS}`;
const MEMBER2 = `授权成员二${TS}`; // 同为活跃成员, 但**不是**发放人 —— 旧闸门会让他撤得动
const MEMBER2_EMP = `N${TS}`;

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
const grantRow = async (who) => (await q(
  `SELECT Id, Grantee, GrantedBy, Reason, SourceRequestId, AccessLevel, ExpiresAt, CreatedAt
     FROM dbo.${pfx}AccessGrant WHERE MinuteId = @mid AND Grantee = @n`,
  { mid: minuteId, n: who },
))[0] ?? null;
const grantCount = async (who) => countOf(
  `SELECT COUNT(*) AS c FROM dbo.${pfx}AccessGrant WHERE MinuteId = @mid AND Grantee = @n`,
  { mid: minuteId, n: who },
);
const idOf = async (name) => {
  const r = await q(`SELECT Id FROM dbo.${pfx}MinuteAttendee WHERE MinuteId = @mid AND Name = @n`,
    { mid: minuteId, n: name });
  return Number(r[0]?.Id ?? 0);
};
const grant = (opts) => store.grantAccessDirect({ code, ...opts });
const seeGrants = (viewer, emp, isAdmin = false) =>
  store.listAccessGrants({ code, viewer, viewerEmployeeId: emp, isAdmin });
const roomAccess = (viewer, emp, isAdmin = false) =>
  store.getRoomAccess(ROOM, { viewer, viewerEmployeeId: emp, isAdmin });

async function main() {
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

  console.log("\n[B0] 建档: 主持人 + 两名出席者");
  const created = await store.createOrUpdateMinute({
    room: ROOM, title: `直接发放授权回归 ${TS}`, host: HOST, hostEmployeeId: HOST_EMP, creator: HOST,
  });
  ok("建档成功", created?.ok === true && !!created.code, oneLine(created));
  if (created?.ok !== true) return;
  code = created.code;
  meetingId = Number(created.meetingId);
  minuteId = Number(created.id);
  const rAdd = await store.setMinuteAttendees(code, {
    add: [
      { name: MEMBER, employeeId: MEMBER_EMP },
      { name: EXCLUDED, employeeId: EXCLUDED_EMP },
      { name: MEMBER2, employeeId: MEMBER2_EMP },
    ],
  });
  ok("三名出席者入名单", rAdd?.ok === true && rAdd?.attendeeCount === 4, `attendeeCount=${rAdd?.attendeeCount}`);
  ok("外人此时读不到", (await store.getMinuteDetail(code, { viewer: STRANGER, viewerEmployeeId: STRANGER_EMP }))?.vis !== "full");

  console.log("\n[B1] 出席名单里的人(非主持人)可直接发放 —— 这是本次新增的能力");
  const g1 = await grant({
    grantees: [STRANGER], operator: MEMBER, operatorEmployeeId: MEMBER_EMP,
    accessLevel: "read", reason: "交付评审需要引用",
  });
  ok("成员发只读 -> ok", g1?.ok === true && g1?.granted === 1, oneLine(g1));
  const row1 = await grantRow(STRANGER);
  ok("授权行落库且 GrantedBy=发放人本人", row1?.GrantedBy === MEMBER, oneLine(row1));
  ok("级别 read 落库", row1?.AccessLevel === "read", `AccessLevel=${row1?.AccessLevel}`);
  ok("ExpiresAt 恒 NULL(长期有效)", row1?.ExpiresAt === null);
  ok("SourceRequestId 为 NULL(不是申请单批出来的)", row1?.SourceRequestId === null);
  ok("Reason 原样留档", row1?.Reason === "交付评审需要引用", `Reason=${row1?.Reason}`);
  ok("【权利生效】被授权人 vis=full",
    (await store.getMinuteDetail(code, { viewer: STRANGER, viewerEmployeeId: STRANGER_EMP }))?.vis === "full");
  const dStranger = await store.getMinuteDetail(code, { viewer: STRANGER, viewerEmployeeId: STRANGER_EMP });
  ok("详情带回生效级别 grantAccessLevel=read", dStranger?.grantAccessLevel === "read",
    `grantAccessLevel=${dStranger?.grantAccessLevel}`);
  const notif = await countOf(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}Notification WHERE Code = @c AND Recipient = @n AND Type = N'access_granted'`,
    { c: code, n: STRANGER });
  ok("被授权人收到 access_granted 收件", notif === 1, `条数=${notif}`);

  console.log("\n[B2] getRoomAccess 解释 vis 从哪来 —— 只读授权不得被当成「本场成员」");
  const ra = await roomAccess(STRANGER, STRANGER_EMP);
  ok("vis=full 且 fullBy='grant'", ra?.vis === "full" && ra?.fullBy === "grant",
    `vis=${ra?.vis} fullBy=${ra?.fullBy}`);
  ok("grantLevel='read'(token-service 据此拒绝删录音)", ra?.grantLevel === "read",
    `grantLevel=${ra?.grantLevel}`);
  ok("主持人不落在 grant 这一支(他被当成 member 类)",
    (await roomAccess(HOST, HOST_EMP))?.fullBy === "host");
  ok("出席者走 'attendee' 那一支", (await roomAccess(MEMBER, MEMBER_EMP))?.fullBy === "attendee");
  ok("超管优先于一切分支", (await roomAccess(HOST, HOST_EMP, true))?.fullBy === "admin");
  ok("发放人本人不是被授权人(他 fullBy 不是 grant)", (await roomAccess(MEMBER, MEMBER_EMP))?.grantLevel === null);

  console.log("\n[B3] 闸门拒绝面: 与这篇无关的人发不出权");
  const gOut = await grant({ grantees: [STRANGER], operator: "无关人员" + TS, operatorEmployeeId: "X" + TS });
  ok("旁人 -> 403", gOut?.ok !== true && gOut?.httpStatus === 403, oneLine(gOut));
  const gName = await grant({ grantees: [STRANGER], operator: HOST, operatorEmployeeId: "WRONG" + TS });
  ok("同名不同工号冒名主持人 -> 403(工号优先, 与 personMatch 同口径)",
    gName?.ok !== true && gName?.httpStatus === 403, oneLine(gName));
  ok("两次拒绝都没有多出授权行", await grantCount(STRANGER) === 1, `行数=${await grantCount(STRANGER)}`);
  const gNone = await grant({ grantees: [STRANGER], operator: "谁也不是" + TS });
  ok("连姓名都对不上 -> 403", gNone?.httpStatus === 403, oneLine(gNone));

  console.log("\n[B4] 被主持人剔除后不得再发权(闸门只认活跃名单)");
  const rRm = await store.setMinuteAttendees(code, { removeIds: [await idOf(EXCLUDED)] });
  ok("剔除成功", rRm?.removed === 1, `removed=${rRm?.removed}`);
  const gEx = await grant({ grantees: [STRANGER], operator: EXCLUDED, operatorEmployeeId: EXCLUDED_EMP });
  ok("【attendeeActive】被剔除者发权 -> 403", gEx?.ok !== true && gEx?.httpStatus === 403, oneLine(gEx));
  ok("403 时授权行仍是原来那一行(没有偷偷 upsert)", await grantCount(STRANGER) === 1);
  const gHost = await grant({ grantees: [STRANGER], operator: HOST, operatorEmployeeId: HOST_EMP, accessLevel: "write" });
  ok("【反证】同一篇主持人来发 -> 放行(上一条的 403 只可能来自剔除态)", gHost?.ok === true, oneLine(gHost));
  const rowHost = await grantRow(STRANGER);
  ok("重发命中同一行(没插出第二行)", await grantCount(STRANGER) === 1 && Number(rowHost?.Id) === Number(row1?.Id),
    `Id=${rowHost?.Id} vs ${row1?.Id}`);
  ok("级别被改成 write", rowHost?.AccessLevel === "write", `AccessLevel=${rowHost?.AccessLevel}`);
  ok("GrantedBy 改写为新发放人(收回权归属随最后一次发放转移)", rowHost?.GrantedBy === HOST);
  const raWrite = await roomAccess(STRANGER, STRANGER_EMP);
  ok("room-access 认到 write(此时删录音判据放行)",
    raWrite?.fullBy === "grant" && raWrite?.grantLevel === "write", oneLine({ b: raWrite?.fullBy, l: raWrite?.grantLevel }));

  console.log("\n[B5] 收回: 只有发放人本人 / 主持人 / 超管撤得动");
  // 发一份"成员给外人"的授权, 作为收回判据的靶子
  await grant({ grantees: [`${STRANGER}乙`], operator: MEMBER, operatorEmployeeId: MEMBER_EMP });
  const rvGuy = await store.revokeAccessGrant({
    code, grantee: `${STRANGER}乙`, operator: MEMBER2, operatorEmployeeId: MEMBER2_EMP,
  });
  ok("【本次修掉的越权】同为活跃出席者但不是发放人 -> 撤不动(旧闸门 editPermissionOf 会放行)",
    rvGuy?.ok !== true && rvGuy?.httpStatus === 403, oneLine(rvGuy));
  ok("【撤不动就不许静默成功】403 时行还在", await grantCount(`${STRANGER}乙`) === 1);
  const rvEx = await store.revokeAccessGrant({
    code, grantee: `${STRANGER}乙`, operator: EXCLUDED, operatorEmployeeId: EXCLUDED_EMP,
  });
  ok("被剔除的成员同样撤不动", rvEx?.ok !== true && rvEx?.httpStatus === 403, oneLine(rvEx));
  const rvSelf = await store.revokeAccessGrant({
    code, grantee: `${STRANGER}乙`, operator: `${STRANGER}乙`, operatorEmployeeId: STRANGER_EMP + "2",
  });
  ok("被授权人自己撤别人的行 -> 403(他不因「拿到过权限」而有权管它)",
    rvSelf?.ok !== true && rvSelf?.httpStatus === 403, oneLine(rvSelf));
  const rvHost = await store.revokeAccessGrant({
    code, grantee: `${STRANGER}乙`, operator: HOST, operatorEmployeeId: HOST_EMP,
  });
  ok("主持人撤成员发的行 -> 删得动", rvHost?.ok === true && rvHost?.deleted === true, oneLine(rvHost));
  ok("收回即物理删行", await grantCount(`${STRANGER}乙`) === 0);
  const rvAgain = await store.revokeAccessGrant({ code, grantee: `${STRANGER}乙`, operator: HOST, operatorEmployeeId: HOST_EMP });
  ok("对不存在的授权再撤一次 -> 幂等 200 + deleted:false",
    rvAgain?.ok === true && rvAgain?.deleted === false, oneLine(rvAgain));
  const rvAdmin = await store.revokeAccessGrant({ code, grantee: STRANGER, operator: "超管" + TS, isAdmin: true });
  ok("超管撤主持人发的行 -> 删得动", rvAdmin?.ok === true && rvAdmin?.deleted === true, oneLine(rvAdmin));
  const rvNoOp = await store.revokeAccessGrant({ code, grantee: STRANGER });
  ok("缺 operator -> 400(闸门没有「匿名也能撤」这条路)", rvNoOp?.httpStatus === 400, oneLine(rvNoOp));
  ok("清场: 本篇已无授权行", await countOf(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}AccessGrant WHERE MinuteId = @mid`, { mid: minuteId }) === 0);

  console.log("\n[B6] revocableByMe 与收回闸门同源(前端按钮不挂错人)");
  await grant({ grantees: [STRANGER], operator: MEMBER, operatorEmployeeId: MEMBER_EMP });
  const asMember = await seeGrants(MEMBER, MEMBER_EMP);
  ok("发放人看到 revocableByMe=true", asMember?.grants?.[0]?.revocableByMe === true,
    oneLine(asMember?.grants?.[0]));
  ok("不带身份查列表时恒 false(没有身份就没有「你的」)",
    (await seeGrants(null, null)).grants?.[0]?.revocableByMe === false);
  ok("主持人即使不是发放人也 true",
    (await seeGrants(HOST, HOST_EMP)).grants?.[0]?.revocableByMe === true);
  ok("被授权人本人 false(他不能自己收自己的发放记录)",
    (await seeGrants(STRANGER, STRANGER_EMP)).grants?.[0]?.revocableByMe === false);
  ok("超管恒 true", (await seeGrants("超管" + TS, null, true)).grants?.[0]?.revocableByMe === true);

  console.log("\n[B7] 与申请单共用一张表: 出处不被直接发放抹掉");
  const ar = await store.createAccessRequest({ code, requester: `${STRANGER}丙`, reason: "回归: 申请单", level: "read" });
  const dec = await store.decideAccessRequest({
    id: Number(ar?.id), approver: HOST, approverEmployeeId: HOST_EMP,
    decision: "approve", grantee: `${STRANGER}丙`, grantLevel: "read",
  });
  ok("申请单批准 -> 授权落库", dec?.ok === true && dec?.granted === true, oneLine(dec));
  const rowDec = await grantRow(`${STRANGER}丙`);
  ok("出处记着 SourceRequestId", Number(rowDec?.SourceRequestId) === Number(ar?.id),
    `reqId=${rowDec?.SourceRequestId}`);
  await grant({ grantees: [`${STRANGER}丙`], operator: HOST, operatorEmployeeId: HOST_EMP, accessLevel: "write" });
  const rowAfter = await grantRow(`${STRANGER}丙`);
  ok("直接提级后仍是一行、级别变 write",
    await grantCount(`${STRANGER}丙`) === 1 && rowAfter?.AccessLevel === "write", oneLine(rowAfter));
  ok("【出处不被销毁】SourceRequestId 保持不变",
    Number(rowAfter?.SourceRequestId) === Number(ar?.id), `reqId=${rowAfter?.SourceRequestId}`);

  console.log("\n[B8] 入参校验");
  ok("空 grantees -> 400", (await grant({ grantees: [], operator: HOST }))?.httpStatus === 400);
  ok("51 人 -> 400(与选人上限一致)",
    (await grant({ grantees: Array.from({ length: 51 }, (_, i) => `路人${TS}${i}`), operator: HOST }))?.httpStatus === 400);
  ok("缺 operator -> 400", (await grant({ grantees: [STRANGER] }))?.httpStatus === 400);
  ok("不存在的档案号 -> 404",
    (await store.grantAccessDirect({ code: `NO-SUCH-${TS}`, grantees: [STRANGER], operator: HOST }))?.httpStatus === 404);
  ok("校验/404 全程没有生成任何新行", await countOf(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}AccessGrant WHERE MinuteId = @mid`, { mid: minuteId }) === 2,
    `行数=${await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}AccessGrant WHERE MinuteId = @mid`, { mid: minuteId })}`);
  ok("级别取值不认识时往小读成 read", (await grant({
    grantees: [STRANGER], operator: HOST, accessLevel: "ADMIN_EVERYTHING",
  }))?.accessLevel === "read");
}

await main().catch((e) => {
  ok("用例执行无异常", false, e?.stack?.split("\n").slice(0, 3).join(" | ") ?? String(e));
});

console.log("\n[Z] 清理与残留自查");
try {
  await store.endMeeting(ROOM);
  if (meetingId) {
    const del = await store.deleteMeetings([meetingId], { isAdmin: true });
    ok("deleteMeetings 删掉本场(级联 Minute/名单/授权/申请)", del?.deleted === 1, oneLine(del));
  }
  if (code && pool) {
    await pool.request().input("code", sql.NVarChar(32), code)
      .query(`DELETE FROM dbo.${pfx}Notification WHERE Code = @code;`);
  }
  if (pool) {
    const residue = {};
    residue.meeting = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}Meeting WHERE RoomName = @r`, { r: ROOM });
    residue.minute = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}Minute WHERE Code = @c`, { c: code ?? "-" });
    residue.grant = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}AccessGrant WHERE MinuteId = @m`, { m: minuteId ?? 0 });
    residue.request = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}AccessRequest WHERE MinuteId = @m`, { m: minuteId ?? 0 });
    residue.attendee = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}MinuteAttendee WHERE MinuteId = @m`, { m: minuteId ?? 0 });
    residue.notif = await countOf(`SELECT COUNT(*) AS c FROM dbo.${pfx}Notification WHERE Code = @c`, { c: code ?? "-" });
    ok("无残留(场次/纪要/授权/申请/名单/收件 全为 0)",
      Object.values(residue).every((v) => v === 0), JSON.stringify(residue));
  }
} catch (e) {
  ok("收尾清理未抛异常", false, String(e?.message ?? e));
}

console.log(`\n结果: ${pass} passed, ${fail} failed  (room=${ROOM} code=${code ?? "-"})`);
try { await pool?.close(); } catch {}
try { await store.close(); } catch {}
process.exit(fail ? 1 : 0);

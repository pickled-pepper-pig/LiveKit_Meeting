// 修改记录留痕的存储层回归(真库): 密级 / 出席 / 授权 三类新留痕
//
// 背景与口径见 MinuteRevision 表注释(buildDDL): 背景/正文/关键词/附件的 from→to 留痕
// 早已存在, 本次把「密级变更 / 出席名单变更 / 查阅授权发放与收回」也纳入同一张表,
// 前端「修改记录」页签按 内容修订 / 密级变更 / 出席与授权 三个子页签分组展示。
// 本文件守住的数据层契约:
//   * visibility 变更落 field=visibility/update, 值是枚举原文(翻译归前端), Actor=updatedBy
//   * 出席的加入/移出/重新加入各一行(attendees), 只补资料的同名行不留痕
//   * 剔除名单联动收回显式授权时, access_grant/remove 也落一行(否则权限审计断链)
//   * 直接发放授权: 新开=add, 重发/提降级=update; 可修订标记拼进 NewValue(留痕表没有级别列)
//   * 撤销授权: access_grant/remove, OldValue=被撤人, Actor=操作人
//
// 用法(宿主机直跑必须带 DB_HOST/DB_PORT, 见 fail-loud 守卫):
//   cd backend/audio-gateway && set -a; . ./.env; set +a; \
//     DB_HOST=127.0.0.1 DB_PORT=18434 node tests/test_minute_revision_trace.mjs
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
  console.error("        正确姿势: DB_HOST=127.0.0.1 DB_PORT=18434 node tests/test_minute_revision_trace.mjs");
  process.exit(2);
}

const TS = Date.now().toString(36).toUpperCase();
const ROOM = `rev-trace-${TS}`;
const HOST = `留痕主持人${TS}`;
const HOST_EMP = `H${TS}`;
const GUEST = `留痕外人${TS}`;
const MEMBER = `留痕成员${TS}`;
const MEMBER_EMP = `M${TS}`;

const store = new SqlServerTranscriptStore(cfg);
let pool = null;
let code = null;
let meetingId = null;
let minuteId = null;

const q = async (text, bindings = {}) => {
  const r = pool.request();
  for (const [k, v] of Object.entries(bindings)) {
    r.input(k, typeof v === "number" ? sql.BigInt : sql.NVarChar, v);
  }
  return (await r.query(text)).recordset;
};
/** 该篇最新的 visibility 留痕行 */
const revRows = async (field, who = null) => q(
  who
    ? `SELECT TOP (20) Field, [Action], OldValue, NewValue, Actor
         FROM dbo.${pfx}MinuteRevision WHERE MinuteId = @mid AND Field = @f AND Actor = @n ORDER BY Id DESC`
    : `SELECT TOP (20) Field, [Action], OldValue, NewValue, Actor
         FROM dbo.${pfx}MinuteRevision WHERE MinuteId = @mid AND Field = @f ORDER BY Id DESC`,
  { mid: minuteId, f: field, n: who },
);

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

  console.log("\n[B0] 建档");
  const created = await store.createOrUpdateMinute({
    room: ROOM, title: `修改记录留痕回归 ${TS}`, host: HOST, hostEmployeeId: HOST_EMP, creator: HOST,
  });
  ok("建档成功", created?.ok === true && !!created.code, oneLine(created));
  if (created?.ok !== true) return;
  code = created.code;
  meetingId = Number(created.meetingId);
  minuteId = Number(created.id);

  console.log("\n[B1] 密级变更留痕");
  const before = await revRows("visibility");
  ok("建档初始没有密级留痕", before.length === 0, `行数=${before.length}`);
  const setVis = await store.updateMinuteContent(code, { visibility: "restricted", updatedBy: HOST });
  ok("设为涉密 -> ok", setVis?.ok === true, oneLine(setVis));
  const v1 = (await revRows("visibility", HOST))[0];
  ok("落一行 visibility/update", v1?.Action === "update", oneLine(v1));
  ok("OldValue=normal / NewValue=restricted(枚举原文, 翻译归前端)",
    v1?.OldValue === "normal" && v1?.NewValue === "restricted", `old=${v1?.OldValue} new=${v1?.NewValue}`);
  ok("Actor=updatedBy", v1?.Actor === HOST, `Actor=${v1?.Actor}`);
  await store.updateMinuteContent(code, { visibility: "normal", updatedBy: HOST });
  const v2 = (await revRows("visibility", HOST))[0];
  ok("改回常规再落一行(旧值是 restricted)", v2?.OldValue === "restricted" && v2?.NewValue === "normal", oneLine(v2));
  const vCount = (await q(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}MinuteRevision WHERE MinuteId = @mid AND Field = N'visibility'`,
    { mid: minuteId },
  ))[0]?.c;
  ok("密级没动时(PATCH 不带 visibility)不多落行", vCount === 2, `行数=${vCount}`);
  await store.updateMinuteContent(code, { aiSummary: `无关改动${TS}` });
  const vCount2 = (await q(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}MinuteRevision WHERE MinuteId = @mid AND Field = N'visibility'`,
    { mid: minuteId },
  ))[0]?.c;
  ok("无关 PATCH 后仍是 2 行", vCount2 === 2, `行数=${vCount2}`);

  console.log("\n[B2] 出席变更留痕(加入/移出/重新加入)");
  await store.setMinuteAttendees(code, { add: [{ name: MEMBER, employeeId: MEMBER_EMP }], operator: HOST });
  const a1 = (await revRows("attendees", HOST))[0];
  ok("加入落 attendees/add 且 NewValue=姓名", a1?.Action === "add" && a1?.NewValue === MEMBER, oneLine(a1));
  const rm = await store.setMinuteAttendees(code, { removeIds: [Number((await q(
    `SELECT Id FROM dbo.${pfx}MinuteAttendee WHERE MinuteId = @mid AND Name = @n`, { mid: minuteId, n: MEMBER },
  ))[0]?.Id)], operator: HOST });
  ok("移出 -> ok", rm?.removed === 1, oneLine(rm));
  const a2 = (await revRows("attendees", HOST))[0];
  ok("移出落 attendees/remove 且 OldValue=姓名", a2?.Action === "remove" && a2?.OldValue === MEMBER, oneLine(a2));
  await store.setMinuteAttendees(code, { restoreIds: [Number((await q(
    `SELECT Id FROM dbo.${pfx}MinuteAttendee WHERE MinuteId = @mid AND Name = @n`, { mid: minuteId, n: MEMBER },
  ))[0]?.Id)], operator: HOST });
  const a3 = (await revRows("attendees", HOST))[0];
  ok("重新加入落 attendees/restore", a3?.Action === "restore" && a3?.NewValue === MEMBER, oneLine(a3));
  // 同名活跃行只补字段 —— 名单成员资格没变, 不该再多出留痕
  await store.setMinuteAttendees(code, { add: [{ name: MEMBER, employeeId: MEMBER_EMP, dept: `补充${TS}` }], operator: HOST });
  const aCount = (await q(
    `SELECT COUNT(*) AS c FROM dbo.${pfx}MinuteRevision WHERE MinuteId = @mid AND Field = N'attendees'`,
    { mid: minuteId },
  ))[0]?.c;
  ok("同名活跃行只补资料不留痕", aCount === 3, `行数=${aCount}(add+remove+restore)`);

  console.log("\n[B3] 授权留痕: 发放/重发/收回, 以及剔除联动撤权");
  const g1 = await store.grantAccessDirect({
    code, grantees: [GUEST], operator: HOST, operatorEmployeeId: HOST_EMP, accessLevel: "read", reason: "留痕回归",
  });
  ok("直接发放 -> ok", g1?.ok === true, oneLine(g1));
  const g1row = (await revRows("access_grant", HOST))[0];
  ok("新开授权落 access_grant/add", g1row?.Action === "add", oneLine(g1row));
  ok("NewValue=姓名(read 无级别后缀)", g1row?.NewValue === GUEST, `NewValue=${g1row?.NewValue}`);
  await store.grantAccessDirect({
    code, grantees: [GUEST], operator: HOST, operatorEmployeeId: HOST_EMP, accessLevel: "write", reason: "提级",
  });
  const g2row = (await revRows("access_grant", HOST))[0];
  ok("重发落 access_grant/update", g2row?.Action === "update", oneLine(g2row));
  ok("可修订标记拼进 NewValue", g2row?.NewValue === `${GUEST}（可修订）`, `NewValue=${g2row?.NewValue}`);
  // 剔除名单联动撤权: MEMBER 名下没有显式授权, 先给一份再踢
  await store.grantAccessDirect({
    code, grantees: [MEMBER], operator: HOST, operatorEmployeeId: HOST_EMP, accessLevel: "read",
  });
  await store.setMinuteAttendees(code, { removeIds: [Number((await q(
    `SELECT Id FROM dbo.${pfx}MinuteAttendee WHERE MinuteId = @mid AND Name = @n`, { mid: minuteId, n: MEMBER },
  ))[0]?.Id)], operator: HOST });
  const g3row = (await revRows("access_grant", HOST))[0];
  ok("剔除联动撤权也落 access_grant/remove", g3row?.Action === "remove" && g3row?.OldValue === MEMBER, oneLine(g3row));
  const rv = await store.revokeAccessGrant({ code, grantee: GUEST, operator: HOST, operatorEmployeeId: HOST_EMP });
  ok("撤销授权 -> 删得动", rv?.ok === true && rv?.deleted === true, oneLine(rv));
  const g4row = (await revRows("access_grant", HOST))[0];
  ok("撤销落 access_grant/remove 且 OldValue=被撤人", g4row?.Action === "remove" && g4row?.OldValue === GUEST, oneLine(g4row));
}

await main().catch((e) => {
  ok("用例执行无异常", false, e?.stack?.split("\n").slice(0, 3).join(" | ") ?? String(e));
});

console.log("\n[Z] 清理与残留自查");
try {
  await store.endMeeting(ROOM);
  if (meetingId) {
    const del = await store.deleteMeetings([meetingId], { isAdmin: true });
    ok("deleteMeetings 删掉本场(级联留痕)", del?.deleted === 1, oneLine(del));
  }
  if (pool && minuteId) {
    const residue = await countOfLocal(`SELECT COUNT(*) AS c FROM dbo.${pfx}MinuteRevision WHERE MinuteId = @m`, { m: minuteId });
    ok("MinuteRevision 无残留", residue === 0, `行数=${residue}`);
  }
} catch (e) {
  ok("清理无异常", false, String(e?.message ?? e));
}
console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

async function countOfLocal(text, bindings = {}) {
  const r = pool.request();
  for (const [k, v] of Object.entries(bindings)) {
    r.input(k, typeof v === "number" ? sql.BigInt : sql.NVarChar, v);
  }
  return Number((await r.query(text)).recordset[0]?.c ?? -1);
}

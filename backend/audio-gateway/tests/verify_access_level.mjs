// 一次性验证「查阅申请只读/读写级别」全链路(真实库), 跑完即删, 不留测试数据。
// 用法: cd backend/audio-gateway && DB_HOST=127.0.0.1 node tests/verify_access_level.mjs
import fs from "node:fs";
import path from "node:path";
import { SqlServerTranscriptStore, accessLevelOf } from "../src/persistence/sqlServerStore.js";

const ROOT = path.resolve(process.cwd(), "../..");
const env = Object.fromEntries(
  fs.readFileSync(path.join(ROOT, "backend/audio-gateway/.env"), "utf8")
    .split(/\r?\n/).filter((l) => l && !l.startsWith("#") && l.includes("="))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);

const store = new SqlServerTranscriptStore({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || env.DB_PORT || 18434),
  user: env.DB_USER,
  password: env.DB_PASSWORD,
  database: env.DB_NAME,
  tablePrefix: env.DB_TABLE_PREFIX,
});

const CODE = "SL-20261016-16a82d1a"; // 测试会议(已存在, 别改它内容)
const REQ = "__test_access_level__";
let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? `  (${extra})` : ""}`);
  cond ? pass++ : fail++;
};

try {
  ok("accessLevelOf 归一", accessLevelOf("WRITE") === "write" && accessLevelOf("") === "read" && accessLevelOf(null) === "read");

  // 1. 申请(诉求=write)
  const cre = await store.createAccessRequest({ code: CODE, requester: REQ, reason: "验证读写级别-e2e", level: "write" });
  ok("createAccessRequest level=write", cre.ok && cre.level === "write", `id=${cre.id}`);
  // 幂等复用 + 改诉求
  const re = await store.createAccessRequest({ code: CODE, requester: REQ, reason: "验证读写级别-e2e", level: "read" });
  ok("重复申请复用并改写诉求", re.reused && re.level === "read", `id=${re.id}`);

  // 2. 审批人最终定级别: 给 write(高于诉求 read)
  const dec = await store.decideAccessRequest({ id: re.id, approver: "__test_admin__", decision: "approve", grantLevel: "write", isAdmin: true });
  ok("decide approve grantLevel=write", dec.ok && dec.accessLevel === "write" && dec.granted, JSON.stringify(dec));

  // 3. 详情: 被授权人 vis=full 且 grantAccessLevel=write
  const d = await store.getMinuteDetail(CODE, { viewer: REQ });
  ok("详情 vis=full", d.vis === "full", d.vis);
  ok("详情 grantAccessLevel=write", d.grantAccessLevel === "write", String(d.grantAccessLevel));
  ok("myRequest.accessLevel=read(诉求)", d.myRequest?.accessLevel === "read", String(d.myRequest?.accessLevel));

  // 4. 列表回显两级别
  const list = await store.listAccessRequests({ isAdmin: true, status: "approved" });
  const row = (list.items ?? []).find((x) => x.requester === REQ);
  ok("列表 accessLevel/grantedLevel", row?.accessLevel === "read" && row?.grantedLevel === "write", JSON.stringify({ a: row?.accessLevel, g: row?.grantedLevel }));

  // 5. grants 列表
  const grants = await store.listAccessGrants({ code: CODE, grantee: REQ });
  ok("listAccessGrants accessLevel=write", grants.grants?.[0]?.accessLevel === "write");

  // 6. 降级复批: 再申请一次并只批 read, 生效级别应被改回 read
  const r2 = await store.createAccessRequest({ code: CODE, requester: REQ, reason: "验证降级", level: "write" });
  const dec2 = await store.decideAccessRequest({ id: r2.id, approver: "__test_admin__", decision: "approve", grantLevel: "read", isAdmin: true });
  const d2 = await store.getMinuteDetail(CODE, { viewer: REQ });
  ok("降级复批后 grantAccessLevel=read", dec2.ok && d2.grantAccessLevel === "read", String(d2.grantAccessLevel));
} catch (e) {
  fail++;
  console.log("FAIL  异常:", e.message);
} finally {
  // 清场: 只删本次测试产生的两行
  try {
    const m = await import("mssql");
    const MSSQL = m.default ?? m;
    const pool = await new MSSQL.ConnectionPool({
      server: store.cfg.host, port: store.cfg.port, user: store.cfg.user, password: store.cfg.password,
      database: store.cfg.database, options: { encrypt: false, trustServerCertificate: true },
    }).connect();
    await pool.request().query(`DELETE FROM dbo.Meet_AccessGrant WHERE Grantee = N'${REQ}';`);
    await pool.request().query(`DELETE FROM dbo.Meet_AccessRequest WHERE Requester = N'${REQ}';`);
    await pool.close();
    console.log("cleanup done");
  } catch (e) {
    console.log("CLEANUP FAILED:", e.message, "(残留: Requester=", `${REQ})`);
  }
  await store.close?.();
}
console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

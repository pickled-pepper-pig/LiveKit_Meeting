// 回填工号: 会议库里的"人"只有中文名(Meeting.Host / MinuteAttendee.Name), 门户的
// user_name 有重名(登录名维度), 但 **nick_name(中文姓名)在职用户实测零重复**, 且
// employee_id(工号)才是全局唯一键。本脚本按姓名反查门户 sys_user, 把工号补进:
//   - Meet_Meeting.HostEmployeeId   (仅当该列还是 NULL)
//   - Meet_MinuteAttendee.EmployeeId(仅当该列还是 NULL)
// 只在"姓名 -> 恰好一个工号"时回填; 重名歧义、查无此人(离职未入库/外协)一律跳过并报告,
// 宁可留 NULL 让权限判定回落姓名, 也不能猜一个错工号把人锁在门外。
//
// 用法(在仓库内任意目录):
//   node scripts/backfill-employee-ids.mjs            # 预览(不写库)
//   node scripts/backfill-employee-ids.mjs --apply    # 真正回填
// 幂等: 只碰工号列为 NULL 的行, 可反复跑; 会中入会产生的新名单行靠重跑本脚本补齐。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "../backend/audio-gateway/node_modules/mssql/index.js";

const APPLY = process.argv.includes("--apply");

// ---- 两侧连接: 会议库(Framework_Silan@.127) 与 门户用户库(SilanPortalTest@.161) ----
// 会议库参数读 gateway 的 .env(与线上服务同一份口径, 不在此另抄一份值)。
const here = path.dirname(fileURLToPath(import.meta.url));
// 去首尾成对引号: .env 里含 # 或特殊字符的值惯用单引号包裹(docker compose 认这个),
// 但这里是我们自己正则裸解析 —— 不去引号就会把 `'xxx'` 连引号当值传进连接参数,
// 症状是"连上了但库不对/查无此表"的玄学错误(实测排查半小时, 故留此注释)。
const unquote = (v) => String(v ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
const env = fs.readFileSync(path.join(here, "../backend/audio-gateway/.env"), "utf8");
const g = (k) => unquote((env.match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1]);
const COMMON = { options: { encrypt: false, trustServerCertificate: true } };

// 注意: 必须用 new sql.ConnectionPool() —— sql.connect() 是 mssql 的**全局单例**,
// 第二次调用会无视传入 config 直接返回第一个池, 症状是"门户池连到了会议库服务器上"
// 且登录还成功(同一套口令策略), 自证日志里 sys_user 不存在才暴露出来。
const meetingPool = await new sql.ConnectionPool({
  server: g("DB_HOST_OVERRIDE") || "192.168.65.127", port: 1433,
  database: g("DB_NAME"), user: g("DB_USER"), password: g("DB_PASSWORD"), ...COMMON,
}).connect();
// 门户库: 刻意不在代码里抄口令, 从 silan-portal 的 infra/.env 读(两处仓库同机开发才跑得动,
// 生产上这条回填由运维用同一份参数手工执行)。
const portalEnvPath = path.join(here, "../../silan-portal/infra/.env");
let portal = null;
try {
  const penv = fs.readFileSync(portalEnvPath, "utf8");
  const pg = (k) => unquote((penv.match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1]);
  portal = {
    host: pg("MSSQL_HOST") || "192.168.65.161",
    port: Number(pg("MSSQL_PORT") || 1433),
    user: pg("MSSQL_USER"),
    password: pg("MSSQL_PASSWORD"),
    database: pg("MSSQL_DB") || pg("MSSQL_DB_TEST") || "SilanPortalTest",
  };
} catch {
  console.error(`❌ 读不到门户连接信息(${portalEnvPath})。可改用环境变量: PORTAL_MSSQL_*`);
}
if (!portal?.user && process.env.PORTAL_MSSQL_USER) {
  portal = {
    host: process.env.PORTAL_MSSQL_HOST || "192.168.65.161",
    port: Number(process.env.PORTAL_MSSQL_PORT || 1433),
    user: process.env.PORTAL_MSSQL_USER,
    password: process.env.PORTAL_MSSQL_PASSWORD,
    database: process.env.PORTAL_MSSQL_DB || "SilanPortalTest",
  };
}
if (!portal?.user) { await meetingPool.close(); process.exit(1); }
const portalPool = await new sql.ConnectionPool({ server: portal.host, port: portal.port, database: portal.database, user: portal.user, password: portal.password, ...COMMON }).connect();
// 自证: 后面所有查询都假定这是门户库(BJSQL-NODE1)。一旦连错, "Invalid object sys_user"
// 会被当成网络问题排查半天(本机 1433 上有个转会议库的中继, 连错也是"成功"的)。
{
  const idRow = (await portalPool.request().query("SELECT @@SERVERNAME AS srv, DB_NAME() AS db, OBJECT_ID('dbo.sys_user') AS oid")).recordset[0];
  console.log(`[conn] 门户池: ${idRow.srv}/${idRow.db} sys_user=${idRow.oid ?? "不存在!"}`);
  if (idRow.oid == null) { await portalPool.close(); await meetingPool.close(); process.exit(1); }
}

const PFX = `${g("DB_TABLE_PREFIX") || "Meet_"}`;

// ---- 1) 门户姓名 -> 工号 映射(全库含离职: 历史会议的出席者可能已离职) ----
const users = (await portalPool.request().query(`
  SELECT LTRIM(RTRIM(nick_name)) AS name, LTRIM(RTRIM(employee_id)) AS emp
    FROM dbo.sys_user
   WHERE nick_name IS NOT NULL AND LTRIM(RTRIM(nick_name)) <> ''
     AND employee_id IS NOT NULL AND LTRIM(RTRIM(employee_id)) <> ''`)).recordset;
const byName = new Map(); // name -> Set<emp>
for (const u of users) {
  const n = u.name, e = u.emp;
  if (!byName.has(n)) byName.set(n, new Set());
  byName.get(n).add(e);
}
const uniqueEmp = (name) => {
  const s = byName.get(name);
  return s && s.size === 1 ? [...s][0] : undefined; // 0 个=查无, >1 个=歧义, 都不回填
};

// ---- 2) 会议库缺工号的姓名清单 ----
const hosts = (await meetingPool.request().query(`
  SELECT DISTINCT LTRIM(RTRIM(Host)) AS name
    FROM dbo.${PFX}Meeting
   WHERE Host IS NOT NULL AND LTRIM(RTRIM(Host)) <> '' AND HostEmployeeId IS NULL`)).recordset
  .map((r) => r.name);
const atts = (await meetingPool.request().query(`
  SELECT DISTINCT LTRIM(RTRIM(Name)) AS name
    FROM dbo.${PFX}MinuteAttendee
   WHERE EmployeeId IS NULL`)).recordset.map((r) => r.name);

// ---- 3) 逐名回填(只动工号列为 NULL 的行, 天然幂等) ----
let filled = 0;
const skipped = []; // {name, reason}
async function fillNames(names, applyOne) {
  for (const name of names) {
    const s = byName.get(name);
    if (!s) { skipped.push({ name, reason: "门户查无此人" }); continue; }
    if (s.size > 1) { skipped.push({ name, reason: `重名歧义(${[...s].join("/")})` }); continue; }
    const emp = [...s][0];
    if (APPLY) filled += await applyOne(name, emp);
    else console.log(`  [预览] ${name} -> ${emp}`), (filled += 1);
  }
}
await fillNames(hosts, async (name, emp) => {
  const r = await meetingPool.request()
    .input("n", sql.NVarChar(128), name).input("e", sql.NVarChar(64), emp)
    .query(`UPDATE dbo.${PFX}Meeting SET HostEmployeeId = @e
             WHERE Host = @n AND HostEmployeeId IS NULL; SELECT @@ROWCOUNT AS n;`);
  return Number(r.recordset[0].n);
});
await fillNames(atts, async (name, emp) => {
  const r = await meetingPool.request()
    .input("n", sql.NVarChar(128), name).input("e", sql.NVarChar(64), emp)
    .query(`UPDATE dbo.${PFX}MinuteAttendee SET EmployeeId = @e
             WHERE Name = @n AND EmployeeId IS NULL; SELECT @@ROWCOUNT AS n;`);
  return Number(r.recordset[0].n);
});

console.log(`\n${APPLY ? "✅ 已回填" : "🔍 预览(未写库, 加 --apply 生效)"}: 姓名命中 ${filled} 个待回填来源`);
if (skipped.length) {
  console.log(`⚠ 跳过 ${skipped.length} 个(维持按姓名匹配, 不猜工号):`);
  for (const s of skipped) console.log(`   - ${s.name}: ${s.reason}`);
}
await meetingPool.close();
await portalPool.close();

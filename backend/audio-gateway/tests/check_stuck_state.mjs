// 验证核查结论: 是否有 Recording 长期卡在 starting/recording/stopping
import sql from "mssql";
// SQL Server 表名前缀: 服务器(公司库)为 "Meet_", 本地库为 ""
const pfx = process.env.DB_TABLE_PREFIX ?? "";
const pool = await new sql.ConnectionPool({
  server: "localhost", port: 18433, user: "sa",
  password: process.env.MSSQL_SA_PASSWORD ?? "YourStrong@Passw0rd",
  database: process.env.DB_NAME ?? "Framework_Silan",
  tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
  options: { encrypt: false, trustServerCertificate: true },
  pool: { max: 2 },
}).connect();

const r = async (s) => (await pool.request().query(s)).recordset;

console.log("== Recording 状态分布 ==");
console.table(await r(`SELECT Status, COUNT(*) AS n FROM ${pfx}Recording GROUP BY Status`));

console.log("\n== 非终态的 Recording（= 可能卡死） ==");
const stuck = await r(`
  SELECT Id, RoomName, Status, EgressId, StartedAt
  FROM ${pfx}Recording
  WHERE Status IN ('starting','recording','stopping')
  ORDER BY Id DESC
`);
if (!stuck.length) console.log("  (无)");
for (const s of stuck) {
  const ageMin = ((Date.now() - new Date(s.StartedAt).getTime()) / 60000).toFixed(1);
  console.log(`  #${s.Id} room=${s.RoomName} status=${s.Status} 已存在 ${ageMin} 分钟 egress=${s.EgressId}`);
}

console.log("\n== Meeting 状态分布 ==");
console.table(await r(`SELECT Status, COUNT(*) AS n FROM ${pfx}Meeting GROUP BY Status`));
console.log("\n== active 超过 1 小时的 Meeting ==");
const active = await r(`SELECT Id, RoomName, StartedAt, CreatedAt FROM ${pfx}Meeting WHERE Status='active' ORDER BY Id DESC`);
if (!active.length) console.log("  (无)");
for (const m of active) {
  const ageMin = ((Date.now() - new Date(m.StartedAt).getTime()) / 60000).toFixed(1);
  console.log(`  #${m.Id} room=${m.RoomName} started=${m.StartedAt} 已过 ${ageMin} 分钟`);
}

console.log("\n== aborted 录音的失败原因 ==");
const ab = await r(`SELECT Id, RoomName, Status, Error, FilePath, DurationMs, StartedAt FROM ${pfx}Recording WHERE Status='aborted' ORDER BY Id`);
for (const a of ab) {
  console.log(`  #${a.Id} room=${a.RoomName} filePath=${a.FilePath ?? "(NULL)"} dur=${a.DurationMs ?? "-"} err=${a.Error ?? "(NULL)"}`);
}
void ab;

console.log("\n== Meeting 字段实际填充率 ==");
console.table(await r(`
  SELECT COUNT(*) AS total,
         SUM(CASE WHEN Title IS NULL THEN 1 ELSE 0 END) AS Title为NULL,
         SUM(CASE WHEN EndedAt IS NULL THEN 1 ELSE 0 END) AS EndedAt为NULL
  FROM ${pfx}Meeting
`));
await pool.close();

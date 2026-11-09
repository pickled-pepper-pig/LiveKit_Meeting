// 一次性清洗: 入会台账里被写成"姓名首字"的 DisplayName，以及由它带偏的门单姓名行
//
// 背景(2026-11-06 取证，结论推翻了此前"ASR 说话人标签写坏"的归因):
//   Meet_MeetingParticipant.DisplayName 不由本系统维护 —— 链路上唯一传值的地方
//   (index.js 的 REGISTER → markParticipantJoined)第三参恒为 undefined，落库走
//   ISNULL 等于不写；appendSegment 虽然每条 final 都会把该列刷成 participantName，
//   而线上 participantName 恒等于 participant(全库 Speaker<>Participant 的转写段 0 条)。
//   所以"Participant 是全名、DisplayName 是首字"这种组合本系统写不出来，只能是库外写入方
//   (Meet_* 建在公司门户库 Framework_Silan 内，同库另有门户自己的会议/员工表)。
//   实测脏行 7 条: #247(魏楚洁→魏、王婷凤→王、王狄→王)、#170/#49(过申→过)、#26/#24(GS→G)。
//
// 后果分两层:
//   1) 门单(Meet_MinuteAttendee)里由旧版合并逻辑(显示名优先)带出来的**截断姓名行** ——
//      同一场会里 王狄 与 王婷凤 塌成同一个"王"，那一行没有工号，当事人会后读不到自己
//      参加的纪要。读侧已于 2026-11-06 改为"采集端标识优先"(pickAttendeeName)，本脚本负责
//      把存量行洗对。
//   2) 台账列本身清成 NULL: 该列既然不由我们维护，留着半截姓名只会继续误导读它的人。
//
// 判据刻意收窄到"可证明"的两类，其余一律只报告不动:
//   A. 台账: DisplayName 是 Participant 的**严格前缀**(且更短) => 置 NULL。
//      同长度却不相等的行(疑为库外写入时带的不可见字符)不在本脚本范围内 —— 读侧已不再
//      依赖该列，去猜一个库外系统的写法比留着它风险更大，脚本末尾会把它们打出来供人工核。
//   B. 门单: Source='joined' 且 UserId 非空且 UserId 以 Name 开头(Name 是 UserId 的截断)，
//      并且该场台账里确有 Participant=UserId 的行 => 这条"短名"就是那个人的错并写法。
//      同分钟里已有 Name=UserId 的行 -> 删掉短名行(避免"出席(N)"虚高)；
//      还没有 -> 把短名行**改名**成 UserId(保住 Role 与已回填的工号，优先于删了再并)。
//      UserId 为 NULL 的短名行不动: 没有任何证据说明它是谁，宁可留给人工。
//
// 用法(在仓库内任意目录；宿主机直跑必须带 DB_HOST，见 .trae/rules 第 7 条):
//   set -a; . backend/audio-gateway/.env; set +a
//   DB_HOST=127.0.0.1 DB_PORT=18434 node scripts/fix-truncated-participant-names.mjs          # 预览(不写库)
//   DB_HOST=127.0.0.1 DB_PORT=18434 node scripts/fix-truncated-participant-names.mjs --apply  # 真正清洗
// 写库前把受影响行整行备份到 /tmp/truncated-names-backup-<时间>.json；幂等: 洗过的行不再命中判据。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "../backend/audio-gateway/node_modules/mssql/index.js";

const APPLY = process.argv.includes("--apply");
const here = path.dirname(fileURLToPath(import.meta.url));
const unquote = (v) => String(v ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
const env = fs.readFileSync(path.join(here, "../backend/audio-gateway/.env"), "utf8");
const g = (k) => unquote((env.match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1]);
const PFX = g("DB_TABLE_PREFIX") || "Meet_";

const pool = await new sql.ConnectionPool({
  server: process.env.DB_HOST || "192.168.65.127",
  port: Number(process.env.DB_PORT || 1433),
  database: g("DB_NAME"), user: g("DB_USER"), password: g("DB_PASSWORD"),
  options: { encrypt: false, trustServerCertificate: true },
  connectionTimeout: 15000, requestTimeout: 30000,
}).connect();
{
  const id = (await pool.request().query("SELECT @@SERVERNAME AS srv, DB_NAME() AS db")).recordset[0];
  console.log(`[conn] 会议池: ${id.srv}/${id.db} 前缀=${PFX} ${APPLY ? ">>> 写库" : ">>> 预览"}`);
}

// ---- A. 台账: 严格前缀的截断 DisplayName ----
const led = await pool.request().query(`
  SELECT mp.Id, mp.MeetingId, m.RoomName, mp.Participant, mp.DisplayName
    FROM dbo.${PFX}MeetingParticipant mp
    JOIN dbo.${PFX}Meeting m ON m.Id = mp.MeetingId
   WHERE mp.DisplayName IS NOT NULL
     AND LEN(mp.DisplayName) < LEN(mp.Participant)
     AND mp.Participant LIKE mp.DisplayName + N'%'
   ORDER BY mp.MeetingId DESC, mp.Id;`);
console.log(`\n[A] 台账截断行 ${led.recordset.length} 条 -> DisplayName 置 NULL`);
console.table(led.recordset);

// 只报告: 非空、与标识不等、但也不是严格前缀(同长度/含不可见字符)
const odd = await pool.request().query(`
  SELECT mp.MeetingId, mp.Participant, mp.DisplayName,
         DATALENGTH(mp.Participant)/2 AS pChars, DATALENGTH(mp.DisplayName)/2 AS dChars
    FROM dbo.${PFX}MeetingParticipant mp
   WHERE mp.DisplayName IS NOT NULL AND mp.DisplayName <> mp.Participant
     AND NOT (LEN(mp.DisplayName) < LEN(mp.Participant) AND mp.Participant LIKE mp.DisplayName + N'%')
   ORDER BY mp.MeetingId DESC;`);
if (odd.recordset.length) {
  console.log(`\n[A?] 与标识不等但**不是截断**的行 ${odd.recordset.length} 条 —— 本脚本不动，交人工核:`);
  console.table(odd.recordset);
}

// ---- B. 门单: 由截断姓名带出来的 joined 行 ----
const att = await pool.request().query(`
  SELECT a.Id AS AttendeeId, a.MinuteId, mn.MeetingId, mn.Code, a.Name, a.Role, a.UserId, a.EmployeeId, a.Source,
         -- 同纪要里是否已经存在"全名那一行"(有则短名行是重复行，删；无则改名)
         (SELECT COUNT(*) FROM dbo.${PFX}MinuteAttendee b
            WHERE b.MinuteId = a.MinuteId AND b.Name = a.UserId) AS SameAsUserId,
         -- 该场台账里确有这个采集端(证明 UserId 不是凭空来的)
         (SELECT COUNT(*) FROM dbo.${PFX}MeetingParticipant mp
            WHERE mp.MeetingId = mn.MeetingId AND mp.Participant = a.UserId) AS LedgerHit
    FROM dbo.${PFX}MinuteAttendee a
    JOIN dbo.${PFX}Minute mn ON mn.Id = a.MinuteId
   WHERE a.Source = N'joined' AND a.UserId IS NOT NULL AND a.UserId <> a.Name
     AND a.UserId LIKE a.Name + N'%'
   ORDER BY mn.MeetingId DESC, a.Id;`);
const fix = att.recordset.filter((r) => Number(r.LedgerHit) > 0);
console.log(`\n[B] 门单错并行 ${att.recordset.length} 条，其中台账可对上、要动的 ${fix.length} 条:`);
console.table(fix.map((r) => ({
  AttendeeId: r.AttendeeId, MeetingId: r.MeetingId, Code: r.Code,
  现名: r.Name, 真实身份: r.UserId, Role: r.Role, 工号: r.EmployeeId,
  动作: Number(r.SameAsUserId) > 0 ? "删除(全名行已存在)" : "改名为真实身份",
})));
const unverifiable = att.recordset.filter((r) => Number(r.LedgerHit) === 0);
if (unverifiable.length) {
  console.log(`\n[B?] 短名行但台账对不上(不动) ${unverifiable.length} 条:`);
  console.table(unverifiable);
}

if (!APPLY) {
  console.log(`\n预览结束: 命中 ${led.recordset.length} 条台账行 + ${fix.length} 条门单行。加 --apply 才写库。`);
  await pool.close();
  process.exit(0);
}

// ---- 备份 ----
const backupPath = `/tmp/truncated-names-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
const ids = (rows, col) => rows.map((r) => r[col]).join(",");
const bak = {
  at: new Date().toISOString(), prefix: PFX,
  participants: ids(led.recordset, "Id")
    ? (await pool.request().query(`SELECT * FROM dbo.${PFX}MeetingParticipant WHERE Id IN (${ids(led.recordset, "Id")})`)).recordset
    : [],
  attendees: fix.length
    ? (await pool.request().query(`SELECT * FROM dbo.${PFX}MinuteAttendee WHERE Id IN (${ids(fix, "AttendeeId")})`)).recordset
    : [],
};
fs.writeFileSync(backupPath, JSON.stringify(bak, null, 2));
console.log(`\n[backup] ${backupPath} (台账 ${bak.participants.length} 行 / 门单 ${bak.attendees.length} 行)`);

// ---- 写库 ----
let nLed = 0;
for (const r of led.recordset) {
  await pool.request()
    .input("id", sql.BigInt, Number(r.Id))
    .query(`UPDATE dbo.${PFX}MeetingParticipant SET DisplayName = NULL WHERE Id = @id;`);
  nLed += 1;
}
let nDel = 0, nRen = 0;
for (const r of fix) {
  if (Number(r.SameAsUserId) > 0) {
    await pool.request().input("id", sql.BigInt, Number(r.AttendeeId))
      .query(`DELETE FROM dbo.${PFX}MinuteAttendee WHERE Id = @id;`);
    nDel += 1;
  } else {
    await pool.request().input("id", sql.BigInt, Number(r.AttendeeId)).input("n", sql.NVarChar(128), String(r.UserId))
      .query(`UPDATE dbo.${PFX}MinuteAttendee SET Name = @n WHERE Id = @id;`);
    nRen += 1;
  }
}
console.log(`\n[done] 台账置 NULL ${nLed} 行；门单删除 ${nDel} 行、改名 ${nRen} 行。`);
console.log("下一步: node scripts/backfill-employee-ids.mjs --apply 给改名出来的行补工号。");
await pool.close();

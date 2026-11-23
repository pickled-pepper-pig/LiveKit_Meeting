// 同步泛微 e-cology 会议室台账 → 门户库镜像表 dbo.meeting_room
//
// 源: SQL Server 192.168.65.131/Framework_Silan 上的 FWOA 链接服务器(Oracle e-cology,
//     登录账号 SLWOA)，读 SLECOLOGY.MEETINGROOM 全 31 列，并左连两张字典把外键翻成中文名:
//       SLECOLOGY.HRMSUBCOMPANY.SUBCOMPANYNAME  -> area_name
//       SLECOLOGY.MEETINGROOM_TYPE.NAME         -> room_type_name
//     (目标库 161 上也有名为 FWOA 的链接服务器，但实测报 "Cannot initialize the data
//      source object"，SLECOLOGY 则不存在，故只能在 131 侧取数、本机中转写入。)
// 标: 门户库 SilanPortalTest.dbo.meeting_room(建表见 silan-public-page 的 sql/system/meeting/)
//
// 用法(在仓库内任意目录):
//   node scripts/sync-ecology-rooms.mjs            # 预览: 只比对，输出将新增/更新/下架的行数
//   node scripts/sync-ecology-rooms.mjs --apply    # 真正写入
// 幂等: 按 oa_room_id 逐行比对，只在源侧取值与库内取值不同时才写库并刷 updated_time，可反复跑。
// 源侧撤销的会议室不物理删: 置 del_flag='2' 保留，历史会议的引用不悬空。
//
// 写库语句形态(由 COLS 拼接，此处为还原示例，评审比对用):
//   UPDATE dbo.meeting_room SET [room_name] = @p1, [room_desc] = @p2, ..., updated_by = @app,
//     updated_by_id = @appId, updated_time = GETDATE(), del_flag = '0' WHERE oa_room_id = @p0;
//   INSERT INTO dbo.meeting_room (oa_room_id, [room_name], ..., created_by, created_by_id,
//     created_time, updated_by, updated_by_id) VALUES (@p0, @p1, ..., @app, @appId, GETDATE(), @app, @appId);
// 参数一律经 request.input 绑定，列名只取本文件内登记的 COLS 字面量，不引入任何外部输入。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "../backend/audio-gateway/node_modules/mssql/index.js";

const APPLY = process.argv.includes("--apply");
const APP_NAME = "silan-public-page";

// 列清单: src = 源查询结果属性名(小写), col = 目标列名, t = 参数类型(int/nvarchar/decimal)
const COLS = [
  { src: "name", col: "room_name", t: "nvarchar" },
  { src: "roomdesc", col: "room_desc", t: "nvarchar" },
  { src: "hrmid", col: "manager_id", t: "int" },
  { src: "subcompanyid", col: "subcompany_id", t: "int" },
  { src: "status", col: "oa_status", t: "nvarchar" },
  { src: "equipment", col: "equipment", t: "nvarchar" },
  { src: "dsporder", col: "dsp_order", t: "decimal" },
  // images 只搬源侧的图片编号；镜像表另有一列 image_urls 存本侧对象存储的照片直链，
  // 它**不在本列清单内**、因而逐轮同步都不会被覆盖 —— 那是本仓自管列，写入方是照片搬运的一次性回填，
  // 不是泛微。两列同序并列: images 记「泛微有什么」，image_urls 记「本侧能给出什么图」。
  { src: "images", col: "images", t: "nvarchar" },
  { src: "hrmids", col: "manager_ids", t: "nvarchar" },
  { src: "mrtype", col: "room_type_id", t: "int" },
  { src: "screenshowtype", col: "screen_show_type", t: "int" },
  { src: "arrangeseat", col: "arrange_seat", t: "int" },
  { src: "beforeshowmeetingtime", col: "before_show_meeting_time", t: "int" },
  { src: "isshowqrcode", col: "show_qrcode_flag", t: "int" },
  { src: "ewsemail", col: "ewsemail", t: "nvarchar" },
  { src: "roomattribute", col: "room_attribute", t: "int" },
  { src: "vrmcheck", col: "vrm_check", t: "int" },
  { src: "slaverrooms", col: "slaver_rooms", t: "nvarchar" },
  { src: "mycity", col: "city_id", t: "int" },
  { src: "mybuilding", col: "building", t: "nvarchar" },
  { src: "myfloor", col: "floor_name", t: "nvarchar" },
  { src: "allowminnum", col: "allow_min_num", t: "int" },
  { src: "allowmaxnum", col: "allow_max_num", t: "int" },
  { src: "minnumchk", col: "min_num_check", t: "int" },
  { src: "maxnumchk", col: "max_num_check", t: "int" },
  { src: "minnumchktype", col: "min_num_check_type", t: "int" },
  { src: "maxnumchktype", col: "max_num_check_type", t: "int" },
  { src: "canorderday", col: "can_order_day", t: "int" },
  { src: "maxorderday", col: "max_order_day", t: "int" },
  { src: "onlyworkday", col: "only_workday", t: "int" },
  { src: "subcompanyname", col: "area_name", t: "nvarchar" },
  { src: "roomtypename", col: "room_type_name", t: "nvarchar" },
];

const here = path.dirname(fileURLToPath(import.meta.url));
const unquote = (v) => String(v ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
const penvPath = path.join(here, "../../silan-portal/infra/.env");
let penv = "";
try {
  penv = fs.readFileSync(penvPath, "utf8");
} catch {
  console.error(`❌ 读不到 ${penvPath}，改用环境变量 OA_MSSQL_* / PORTAL_MSSQL_*`);
}
const pg = (k) => unquote((penv.match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1]);

// OA 取数侧: 沿用门户统一待办的 131 库参数(FWOA 链接服务器挂在该实例上)
const oaUrl = pg("PORTAL_TODO_DB_URL") || process.env.OA_MSSQL_URL || "";
const [, oaHost = "192.168.65.131", oaPort = "1433", oaDb = "Framework_Silan"] =
  oaUrl.match(/jdbc:sqlserver:\/\/([^:;]+):(\d+);databaseName=([^;]+)/i) || [];
const oa = {
  host: process.env.OA_MSSQL_HOST || oaHost,
  port: Number(process.env.OA_MSSQL_PORT || oaPort),
  database: process.env.OA_MSSQL_DB || oaDb,
  user: process.env.OA_MSSQL_USER || pg("PORTAL_TODO_DB_USERNAME"),
  password: process.env.OA_MSSQL_PASSWORD || pg("PORTAL_TODO_DB_PASSWORD"),
};
// 目标门户库
const portal = {
  host: process.env.PORTAL_MSSQL_HOST || pg("MSSQL_HOST") || "192.168.65.161",
  port: Number(process.env.PORTAL_MSSQL_PORT || pg("MSSQL_PORT") || 1433),
  database: process.env.PORTAL_MSSQL_DB || pg("MSSQL_DB") || "SilanPortalTest",
  user: process.env.PORTAL_MSSQL_USER || pg("MSSQL_USER"),
  password: process.env.PORTAL_MSSQL_PASSWORD || pg("MSSQL_PASSWORD"),
};
if (!oa.user || !portal.user) {
  console.error("❌ 缺少 OA 侧或门户侧连接凭据(OA_MSSQL_* / PORTAL_MSSQL_*)，终止。");
  process.exit(1);
}

const COMMON = { options: { encrypt: false, trustServerCertificate: true }, connectionTimeout: 20000, requestTimeout: 300000 };
// 必须用 new sql.ConnectionPool(): sql.connect() 是 mssql 的全局单例，
// 第二次调用会无视入参直接返回第一个池，症状是"门户池连到了 OA 库服务器上"。
const oaPool = await new sql.ConnectionPool({ server: oa.host, port: oa.port, database: oa.database, user: oa.user, password: oa.password, ...COMMON }).connect();
const tgtPool = await new sql.ConnectionPool({ server: portal.host, port: portal.port, database: portal.database, user: portal.user, password: portal.password, ...COMMON }).connect();
{
  const id = (await tgtPool.request().query("SELECT @@SERVERNAME AS srv, DB_NAME() AS db, OBJECT_ID(N'dbo.meeting_room') AS oid")).recordset[0];
  console.log(`[conn] 源: ${oa.host}/${oa.database}  目标: ${id.srv}/${id.db} meeting_room=${id.oid ?? "不存在!"}`);
  if (!id.oid) { await oaPool.close(); await tgtPool.close(); console.error("❌ 目标表不存在，先执行建表脚本。"); process.exit(1); }
}

// 源侧取数：Oracle 方言经 openquery 整串下发，串内的单引号一律双写
const SRC_SQL = `SELECT * FROM openquery(FWOA, '
  select r.id, r.name, r.roomdesc, r.hrmid, r.subcompanyid, r.status, r.equipment, r.dsporder,
         r.images, r.hrmids, r.mrtype, r.screenshowtype, r.arrangeseat, r.beforeshowmeetingtime,
         r.isshowqrcode, r.ewsemail, r.roomattribute, r.vrmcheck, r.slaverrooms, r.mycity,
         r.mybuilding, r.myfloor, r.allowminnum, r.allowmaxnum, r.minnumchk, r.maxnumchk,
         r.minnumchktype, r.maxnumchktype, r.canorderday, r.maxorderday, r.onlyworkday,
         s.subcompanyname, t.name as roomtypename
  from slecology.meetingroom r
  left join slecology.hrmsubcompany s on s.id = r.subcompanyid
  left join slecology.meetingroom_type t on t.id = r.mrtype')`;
const rows = (await oaPool.request().query(SRC_SQL)).recordset;
console.log(`[src] 取到 ${rows.length} 行会议室`);
await oaPool.close();

const srcIds = rows.map((r) => Number(r.ID ?? r.id));
if (srcIds.some((v) => !Number.isFinite(v))) { console.error("❌ 源数据存在空主键，终止。"); process.exit(1); }

const colsList = COLS.map((c) => `[${c.col}]`).join(", ");
const paramList = COLS.map((c, i) => `@p${i + 1}`).join(", ");
const SET_CLAUSE = COLS.map((c) => `[${c.col}] = @p${COLS.indexOf(c) + 1}`).join(", ");
const APPEND_COLS = "created_by, created_by_id, created_time, updated_by, updated_by_id";

// 归一化后在 JS 侧比对：本表仅百级行量，一次读全比逐行发 MERGE 更易核对，
// 且只有真变化的行才刷 updated_time（与列说明「源侧无变化的行保持原值」一致）。
const norm = (v, t) => {
  if (v === undefined || v === null || v === "") return null;
  if (t === "int" || t === "decimal") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return String(v);
};

const live = await tgtPool.request().query(`SELECT oa_room_id, ${colsList}, del_flag FROM dbo.meeting_room`);
const byId = new Map(live.recordset.map((r) => [Number(r.oa_room_id), r]));
console.log(`[tgt] 表内现有 ${live.recordset.length} 行`);

let inserted = 0;
let updated = 0;
let unchanged = 0;
for (const r of rows) {
  // openquery 回传的列名是 Oracle 的大写形态，统一按大小写不敏感取
  const pick = (k) => r[k] ?? r[k.toUpperCase()];
  const id = norm(pick("id"), "int");
  const vals = COLS.map((c) => norm(pick(c.src), c.t));
  const old = byId.get(id);
  const bind = () => {
    const req = tgtPool.request();
    req.input("p0", sql.Int, id);
    req.input("app", sql.NVarChar(64), APP_NAME);
    req.input("appId", sql.NVarChar(64), "");
    COLS.forEach((c, i) => req.input(`p${i + 1}`, c.t === "int" ? sql.Int : c.t === "decimal" ? sql.DECIMAL(4, 1) : sql.NVarChar(1000), vals[i]));
    return req;
  };
  if (!old) {
    if (APPLY) await bind().query(`INSERT INTO dbo.meeting_room (oa_room_id, ${colsList}, ${APPEND_COLS}) VALUES (@p0, ${paramList}, @app, @appId, GETDATE(), @app, @appId);`);
    inserted++;
    continue;
  }
  const dirty = String(old.del_flag).trim() !== "0" || COLS.some((c, i) => norm(old[c.col], c.t) !== vals[i]);
  if (!dirty) { unchanged++; continue; }
  if (APPLY) await bind().query(`UPDATE dbo.meeting_room SET ${SET_CLAUSE}, updated_by = @app, updated_by_id = @appId, updated_time = GETDATE(), del_flag = '0' WHERE oa_room_id = @p0;`);
  updated++;
}

if (APPLY) {
  let retired = 0;
  if (srcIds.length) {
    const req = tgtPool.request();
    req.input("app", sql.NVarChar(64), APP_NAME);
    srcIds.forEach((v, i) => req.input(`k${i}`, sql.Int, v));
    const res = await req.query(
      `UPDATE dbo.meeting_room SET del_flag = '2', updated_by = @app, updated_time = GETDATE()
       WHERE del_flag = '0' AND oa_room_id NOT IN (${srcIds.map((_, i) => `@k${i}`).join(", ")}); SELECT @@ROWCOUNT AS n;`);
    retired = res.recordset[0].n;
  }
  const stat = await tgtPool.request().query(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN del_flag = '0' THEN 1 ELSE 0 END) AS live FROM dbo.meeting_room`).then((r) => r.recordset[0]);
  console.log(`[apply] 新增 ${inserted} 行，更新 ${updated} 行，未变 ${unchanged} 行，置下架 ${retired} 行`);
  console.log(`[verify] 表内共 ${stat.total} 行，在用 ${stat.live} 行`);
} else {
  console.log(`[preview] 源侧 ${rows.length} 行: 将新增 ${inserted} 行、将更新 ${updated} 行、无变化 ${unchanged} 行；未加 --apply 不写库`);
}
await tgtPool.close();

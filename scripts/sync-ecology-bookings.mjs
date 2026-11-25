// 同步泛微 e-cology 会议预约 → 门户库镜像表 dbo.meeting_booking 与 dbo.meeting_booking_member
//
// 源: SQL Server 192.168.65.131/Framework_Silan 上的 FWOA 链接服务器(Oracle e-cology,
//     登录账号 SLWOA)，读 SLECOLOGY.MEETING 的滚动窗口行，并取一张人员表把人员编号翻成中文名:
//       SLECOLOGY.HRMRESOURCE.LASTNAME -> meeting_booking.booker_name(按预约人编号左连取)
//                                      -> meeting_booking_member.person_name(整表取回后按参与人编号查)
//     两处同源同名，页面上"登记人"与"与会人"因此不会是两套称呼。
//     预约人走 LEFT JOIN 随源查询一次带出、参与人走整表取名，是因为两者的量级不同: 前者每条预约
//     只要一个编号、连接在 Oracle 侧就做完了；后者涉及的编号要靠拆串后才知道，而拆串在本机做，
//     拿两万多个编号回 Oracle 逐个问不现实，整表取回(HRMRESOURCE 实测 54509 行、7966ms)在 JS 里
//     建映射只留名单需要的人，反而比按编号往返便宜。
//     (目标库 161 上也有名为 FWOA 的链接服务器，但实测报 "Cannot initialize the data
//      source object"，SLECOLOGY 则不存在，故只能在 131 侧取数、本机中转写入。)
// 标: 门户库 SilanPortalTest.dbo.meeting_booking(按房拆行的占用镜像)
//     门户库 SilanPortalTest.dbo.meeting_booking_member(按人拆行的参与人镜像)
//     两张表的建脚本见 silan-public-page 的 sql/system/meeting/
//
// 为什么要有第二张「按人拆行」的表: 预约镜像表只落了预约人(CREATER)一列，而「我的会议」要答的是
//   "这个人名下有哪些会"，一个人作为**参与人**出现的那大半答不出来。泛微把与会名单登记在
//   MEETING.HRMMEMBERS 这一列里(逗号分隔的人员编号串)，逐人拆成一行才能按人检索——
//   拿逗号串做 LIKE '%,123,%' 既走不了索引，又会把 1234 误配进 123。
//
// 用法(在仓库内任意目录):
//   node scripts/sync-ecology-bookings.mjs            # 预演: 在事务内真跑六条语句后回滚，报本轮各表会改多少行
//   node scripts/sync-ecology-bookings.mjs --apply    # 真正写入
//   node scripts/sync-ecology-bookings.mjs --months=3 # 把窗口起点改成当天往前 3 个自然月
//
// 为什么预演不另写一套比对: 预演与落库走的是同一段 SQL(把整轮数据经参数递入 OPENJSON、六条语句)，
// 差别只有收尾那句 COMMIT / ROLLBACK。两套比对迟早会在某轮给出两个不同的"将更新 N 行"，
// 而那时没人能说出哪一个才对。
//
// 搬运范围的三条实测依据(2026-11-20 在 131 侧只读取证，窗口 = begindate >= 2026-09-20 共 20,098 行):
//   1) 只搬 repeattype = 0: 泛微把循环预约的**每一次召开都另落成一条 repeattype=0 的单日行**，
//      主行(repeattype 1/2/3)不对应任何具体某天。实测主行「zeta系统驻场开发」
//      2026-09-20~2027-02-01 在区间内有 135 条单日实例、实例末日 = 主行的 repeatenddate；
//      422 条按周循环主行的 rptweekdays 实测就是那些实例行的星期分布(1=周一…7=周日)。
//      主行一旦搬进来，日历上会出现一根横跨数月的整块占用，而它每一天都已另有实例行 —— 双计。
//   2) 窗口外的历史预约不搬: 全表 357,860 行、最早 2019-12-13，日历页最多问 92 天，
//      往前两个自然月已足够回答"最近两个月开过什么"。滚出窗口的行由下架语句置 del_flag='2'。
//   3) address 为空的 11 行不搬: 没有房间的预约在房间占用矩阵上无从画起，
//      与其造一行 oa_room_id 为空的记录让唯一键与连接口径都出现特例，不如这一屏先不出现。
//
// 参与人拆行的三条实测依据(2026-11-20 在 131 侧只读取证，同一窗口 19,656 行源预约):
//   1) HRMMEMBERS 是 CLOB，取串只能经 dbms_lob.substr(m.hrmmembers, 1000, 1) —— openquery 把 Oracle
//      的 CLOB 直递过来会变成不可读的对象引用。1000 这个上限按实测取值定: 该列非空行最长 173 字符、
//      均值 6.25、单人最多挂 32 个编号，取 1000 已留近六倍余量；同一串的长度另经
//      nvl(dbms_lob.getlength(...), 0) 递回来核对，真有超 1000 的那一轮直接终止而不是静默截断，
//      因为截断的表现是"某人查自己的会议少了两场"，谁也不会往截断上想。
//   2) 串内恒包含预约人本人(样本 {ID:117445117,CREATER:51995,HRMMEMBERS:"51995,5433,5587,23940",
//      TOTALMEMBER:4})，故成员表不必另存"这行是不是预约人"的标志位。
//   3) 窗口内该列非空 12890 行 = 66%，其余 34% 无名单可落;另一列 OTHERMEMBERS 窗口内 0 行非空，
//      不采用。这 34% 的预约在「我的会议」页上只能按"我登记的"归户，页面空态文案据此写。
//   4) 编号要配上姓名才有阅读价值(HRMRESOURCE.LASTNAME 实测 54509 行零空值)。曾考虑不新增列、
//      读取时按 sys_user.oa_id 反查 nick_name，实测只覆盖成员行的 46%(11019 / 23934)——
//      一半场合点开会显示不出人名，那比不展示更糟，故仍随同步把姓名落到本表。
//
// 幂等: 预约表按 (oa_booking_id, oa_room_id)、成员表按 (oa_booking_id, person_id) 逐行比对，
//       两张表都只在源侧取值与库内取值不同时才改写并刷 updated_time，可反复跑。
//       一条预约登记了多间房时按房拆成多行(实测窗口内 19 条多房预约)，
//       但成员是**按预约**而不是按房登记的，故多房预约的成员行不随房重复。
// 源侧撤销/滚出窗口的行不物理删: 置 del_flag='2' 保留，历史日历的"这天为什么少一条"仍可回溯。
//
// 写库语句形态(两表各三条、收在一条请求里，整轮数据经 @rows / @keys / @mkeys 三个 nvarchar(max)
// 参数递入 OPENJSON；逐行 UPDATE 在两万行量级上要发四万次往返，故一律集合化):
//   ;WITH s AS (SELECT * FROM OPENJSON(@rows) WITH (...))
//     UPDATE b SET [topic] = s.[topic], ..., del_flag = '0', updated_time = GETDATE()
//       FROM dbo.meeting_booking AS b INNER JOIN s ON <两列键相等> WHERE <任一比对列不等 或 该行已是下架态>;
//   ;WITH s AS (...) INSERT INTO dbo.meeting_booking (<全列>, <审计列>)
//     SELECT <s 同序列>, @app, GETDATE(), '0' FROM s WHERE NOT EXISTS (按键回查目标表);
//   ;WITH k AS (SELECT * FROM OPENJSON(@keys) WITH (oa_booking_id int, oa_room_id int))
//     UPDATE b SET del_flag = '2' FROM dbo.meeting_booking AS b
//       WHERE b.del_flag = '0' AND NOT EXISTS (按键回查 k);
//   成员表同此三条，取值列只有 person_name 一个(该人叫什么)，键列仍是两列:
//   "更新"那条因此有两种情形——姓名变了要改写、该人曾被移出名单这一轮又回来要重新上架，
//   updated_time 也只在这两种情形真发生时才刷，源侧名单与姓名都没变的行不会被每轮刷成"刚刚更新过"。
// 参数一律经 request.input 绑定（含整轮数据本身），列名只取本文件内登记的 COLS / MKEY_COLS /
// MVAL_COLS 字面量，不引入任何外部输入。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "../backend/audio-gateway/node_modules/mssql/index.js";

const APPLY = process.argv.includes("--apply");
const APP_NAME = "silan-public-page";
const DEFAULT_WINDOW_MONTHS = 2;
const MAX_WINDOW_MONTHS = 24;

// 列清单: src = 源查询结果属性名(小写), col = 目标列名, t = 目标列类型(int/nvarchar/nchar/date)
// key = true 的两列构成唯一键，其余列都是"源侧变了就要改写"的比对列。
const COLS = [
  { src: "id", col: "oa_booking_id", t: "int", key: true },
  { src: "(address 拆分)", col: "oa_room_id", t: "int", key: true },
  { src: "name", col: "topic", t: "nvarchar", len: 1000 },
  { src: "begindate", col: "begin_date", t: "date" },
  { src: "enddate", col: "end_date", t: "date" },
  { src: "begintime", col: "begin_time", t: "nchar", len: 5 },
  { src: "endtime", col: "end_time", t: "nchar", len: 5 },
  { src: "creater", col: "creater_id", t: "int" },
  { src: "lastname", col: "booker_name", t: "nvarchar", len: 200 },
  { src: "totalmember", col: "member_count", t: "int" },
  { src: "meetingstatus", col: "oa_status", t: "int" },
  { src: "cancel", col: "oa_cancel_flag", t: "nchar", len: 1 },
  { src: "repeattype", col: "repeat_type", t: "int" },
  { src: "requestid", col: "request_id", t: "int" },
  { src: "address", col: "room_address_raw", t: "nvarchar", len: 1000 },
  { src: "modifydatetime", col: "src_modify_time", t: "nvarchar", len: 20 },
];
const VAL_COLS = COLS.filter((c) => !c.key);

// 成员表的键列: 构成唯一键的两列，比对、插入与下架全部按这两列进行
const MKEY_COLS = [
  { col: "oa_booking_id", t: "int" },
  { col: "person_id", t: "int" },
];
// 成员表唯一的取值列: 源侧人员表按 person_id 查出的姓名。列宽 200 与预约表的 booker_name 同档
// (同一张 HRMRESOURCE.LASTNAME，两处不该长出两个宽度)，比对与改写只认这一列。
const MVAL_COLS = [
  { src: "(人员编号→姓名映射)", col: "person_name", t: "nvarchar", len: 200 },
];
/** HRMMEMBERS 经 dbms_lob.substr 一次取出的字符上限。实测窗口内该列最长 173 字符(判据见文件头)，
 *  取 1000 已留近六倍余量；长度另经 getlength 递回核对，超限即终止而不是静默截断 */
const HRMMEM_CAP = 1000;

/** 目标列的 SQL 类型文本(OPENJSON 的 WITH 子句与比对表达式共用，两处必须同形) */
function sqlType(c) {
  if (c.t === "int") return "int";
  if (c.t === "date") return "date";
  if (c.t === "nvarchar") return `nvarchar(${c.len})`;
  return `nchar(${c.len})`;
}
/** 比对两个可空列是否等价: 数值列拿 -1 当"空"的哨兵、文本列拿空串当哨兵；
 *  日期列两侧都是非空(源侧已按真实日历校验)，直接比而不套 ISNULL —— 拿 N'' 去 ISNULL 一个 date
 *  是把一个转不成日期的串塞进日期类型的表达式里，本机 SQL Server 2017 恰好因首参非空而不去转换它，
 *  不该把这当成可依的语义。
 *  @param alias 目标表在该条语句里的别名(预约表用 b、成员表用 m)，两侧比对必须同一个别名，
 *         写死一个的话成员表那条 UPDATE 会引用一个它 FROM 里没有的表名 */
function differs(c, alias = "b") {
  if (c.t === "date") return `${alias}.[${c.col}] <> s.[${c.col}]`;
  const blank = c.t === "int" ? "-1" : "N''";
  return `ISNULL(${alias}.[${c.col}], ${blank}) <> ISNULL(s.[${c.col}], ${blank})`;
}

// ---------------------------------------------------------------- 窗口起点
const argMonths = ((process.argv.find((a) => a.startsWith("--months=")) || "").split("=")[1]) ?? "";
let windowMonths = DEFAULT_WINDOW_MONTHS;
if (argMonths !== "") {
  const n = Number(argMonths);
  if (!Number.isInteger(n) || n < 1 || n > MAX_WINDOW_MONTHS) {
    console.error(`❌ --months 只接受 1 ~ ${MAX_WINDOW_MONTHS} 的整数，收到 "${argMonths}"，终止。`);
    process.exit(1);
  }
  windowMonths = n;
}
/** 当天往前 N 个自然月; 同日号在目标月不存在时取该月最后一日(3 月 31 日往前两个月是 1 月 31 日) */
function windowStart(base, months) {
  const target = new Date(base.getFullYear(), base.getMonth() - months, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  const day = Math.min(base.getDate(), lastDay);
  const p = (n) => String(n).padStart(2, "0");
  return `${target.getFullYear()}-${p(target.getMonth() + 1)}-${p(day)}`;
}
// 取数基准日按本机(东八区)日历取: 源侧 BEGINDATE 是 'yyyy-MM-dd' 的日期串、不带时区，
// 用 UTC 的"今天"会在每天 0~8 点把窗口少切一天。
const fromDay = windowStart(new Date(), windowMonths);
if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDay)) { console.error(`❌ 窗口起点算出非法串 "${fromDay}"，终止。`); process.exit(1); }
console.log(`[window] 搬运窗口起点 ${fromDay}（当天往前 ${windowMonths} 个自然月）`);

// ---------------------------------------------------------------- 连接参数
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

const COMMON = { options: { encrypt: false, trustServerCertificate: true }, connectionTimeout: 20000, requestTimeout: 600000 };
// 必须用 new sql.ConnectionPool(): sql.connect() 是 mssql 的全局单例，
// 第二次调用会无视入参直接返回第一个池，症状是"门户池连到了 OA 库服务器上"。
const oaPool = await new sql.ConnectionPool({ server: oa.host, port: oa.port, database: oa.database, user: oa.user, password: oa.password, ...COMMON }).connect();
const tgtPool = await new sql.ConnectionPool({ server: portal.host, port: portal.port, database: portal.database, user: portal.user, password: portal.password, ...COMMON }).connect();
{
  const id = (await tgtPool.request().query(`SELECT @@SERVERNAME AS srv, DB_NAME() AS db,
             OBJECT_ID(N'dbo.meeting_booking') AS oid,
             OBJECT_ID(N'dbo.meeting_booking_member') AS moid,
             COL_LENGTH(N'dbo.meeting_booking_member', N'person_name') AS pc`)).recordset[0];
  console.log(`[conn] 源: ${oa.host}/${oa.database}  目标: ${id.srv}/${id.db} meeting_booking=${id.oid ?? "不存在!"} meeting_booking_member=${id.moid ?? "不存在!"} person_name=${id.pc ? `有(${id.pc}字节)` : "不存在!"}`);
  if (!id.oid || !id.moid) { await oaPool.close(); await tgtPool.close(); console.error("❌ 目标表不存在（预约镜像表与参与人镜像表要同时在），先执行两张表的建表脚本。"); process.exit(1); }
  // 缺列的检查放在取数之前而不是靠写入语句报错: 六条语句收在一个事务里，缺列会整批回滚，
  // 而报错由 OPENJSON 那一段抛出，看不出"只差一列"。这里先验，增列脚本没跑就当场停，一轮源侧取数都不发。
  if (!id.pc) { await oaPool.close(); await tgtPool.close(); console.error("❌ 目标库的 meeting_booking_member 缺 person_name 列，先执行该表的增列脚本(sql/system/meeting/)再同步。"); process.exit(1); }
}

// ---------------------------------------------------------------- 源侧取数
// Oracle 方言经 openquery 整串下发，串内的单引号一律双写
const SRC_SQL = `SELECT * FROM openquery(FWOA, '
  select m.id, m.name, m.address, m.begindate, m.begintime, m.enddate, m.endtime,
         m.creater, h.lastname, m.meetingstatus, m.cancel, m.repeattype,
         m.totalmember, m.requestid, m.modifydatetime,
         dbms_lob.substr(m.hrmmembers, ${HRMMEM_CAP}, 1) as hrmmembers,
         nvl(dbms_lob.getlength(m.hrmmembers), 0) as hrmmem_len
  from slecology.meeting m
  left join slecology.hrmresource h on h.id = m.creater
  where m.begindate >= ''${fromDay}''
    and nvl(m.repeattype, 0) = 0
    and length(m.begindate) = 10
    and length(m.enddate) = 10
    and m.address is not null')`;
const t0 = Date.now();
const raws = (await oaPool.request().query(SRC_SQL)).recordset;
console.log(`[src] 取到 ${raws.length} 行预约，用时 ${Math.round((Date.now() - t0) / 1000)}s`);

// 人员编号 → 姓名: 整表取回后在内存建映射(判据与"为何不逐个编号回 Oracle 问"见文件头)。
// 这份映射同时是参与人姓名的唯一来源，故它取空了不能让成员行静默落成 NULL —— 那种表现是
// "详情页的与会人整列空白"，看不出生意上是没取到名还是这人真没名字，故取到多少行必须打出来。
const NAME_SQL = `SELECT * FROM openquery(FWOA, 'select id, lastname from slecology.hrmresource')`;
const tName = Date.now();
const nameRaws = (await oaPool.request().query(NAME_SQL)).recordset;
await oaPool.close();
const pick = (r, k) => r[k] ?? r[k.toUpperCase()];
/** 超过 person_name 列宽(200)的姓名条数: 与 topic / address 那两处不同，这里不终止而是截断——
 *  一行的宽度问题不该让整轮同步回滚，那会让所有人的「我的会议」停在上一轮；而姓名超 200 字符
 *  在真人身上不会发生，真出现就是源侧数据本身异常，截断显示远好于整批失败 */
let nameOverLen = 0;
const nameOf = new Map();
for (const r of nameRaws) {
  const pid = Number(pick(r, "id"));
  let nm = String(pick(r, "lastname") ?? "").trim();
  if (!Number.isInteger(pid) || pid <= 0 || !nm) continue;
  if (nm.length > 200) { nm = nm.slice(0, 200); nameOverLen++; }
  nameOf.set(pid, nm);
}
console.log(`[src] 取到 ${nameRaws.length} 行人员姓名、可用 ${nameOf.size} 条（超长截断 ${nameOverLen} 条），用时 ${Math.round((Date.now() - tName) / 1000)}s`);

// ---------------------------------------------------------------- 拆行与归一
const pad5 = (v) => { const s = String(v ?? "").trim(); return s.length >= 5 ? s.slice(0, 5) : s; };
/** 'yyyy-MM-dd' 的真伪判定: 只看形状的校验放得过 2026-02-30 这类源侧脏值，
 *  那种值到 SQL Server 转 date 时才炸，且炸法是整批回滚、报错只给一个行号，认不出是哪条预约。
 *  这里按真实日历判掉，并把编号打出来。 */
function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  const days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[m - 1];
}
const norm = (v, t) => {
  if (v === undefined || v === null) return null;
  const s = typeof v === "string" ? v.trim() : v;
  if (s === "") return null;
  if (t === "int") { const n = Number(s); return Number.isFinite(n) ? n : null; }
  return String(s);
};

const rows = [];
/** 参与人行: 一条预约 × 一个人。与 rows 不同粒度(那条按房拆)，故单独收 */
const memberRows = [];
let droppedNoRoom = 0;
let droppedBadDate = 0;
/** 取串长度与源侧 getlength 对不上的条数(不截断，只报数): 差值可能只是源串首尾的空格，
 *  为它终止整轮同步代价太大，但它必须可见——见文末"一条参与人也没拆出来即终止"的判据 */
let memLenMismatch = 0;
/** 拆出的人数与源侧 totalmember 不等的条数(同上，只报数不终止) */
let memCountMismatch = 0;
/** 名单里在 HRMRESOURCE 查不到姓名的**人次**(只报数不终止): 查不到就落 NULL，
 *  读取侧折成占位文案显示，宁可让人看见"这个人没名字"也不要整轮同步失败 */
let memNameMissing = 0;
/** 日期不合规的样本条数上限: 只为一眼看出脏在哪一列，不把两万行全打出来 */
const BAD_DATE_SAMPLES = 10;
const badDateSample = [];
const seen = new Set();
const seenBooking = new Set();
for (const r of raws) {
  const bookingId = norm(pick(r, "id"), "int");
  const address = String(pick(r, "address") ?? "");
  const roomIds = [...new Set(address.split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0))];
  if (!roomIds.length) { droppedNoRoom++; continue; }
  const beginDate = String(pick(r, "begindate") ?? "").trim();
  const endDate = String(pick(r, "enddate") ?? "").trim();
  if (!isRealDate(beginDate) || !isRealDate(endDate) || endDate < beginDate) {
    droppedBadDate++;
    if (badDateSample.length < BAD_DATE_SAMPLES) badDateSample.push(`${bookingId}:${beginDate}~${endDate}`);
    continue;
  }
  if (address.length > 1000) { console.error(`❌ 预约 ${bookingId} 的 address 长 ${address.length} 字符，超出 room_address_raw 的 1000，请先加宽列。`); process.exit(1); }
  const topic = String(pick(r, "name") ?? "").trim();
  if (topic.length > 1000) { console.error(`❌ 预约 ${bookingId} 的 name 长 ${topic.length} 字符，超出 topic 的 1000，请先加宽列。`); process.exit(1); }
  // 参与人拆行收在拆房循环之外: 泛微的名单是挂在**预约**上的，一条预约订三间房时那串人只登记了一份，
  // 放进循环里就会按房翻三倍，"我参与的会有几场"当场变成"我参与的会有几间房"。
  const memLen = Number(pick(r, "hrmmem_len")) || 0;
  const memStr = String(pick(r, "hrmmembers") ?? "");
  if (memLen > HRMMEM_CAP) {
    console.error(`❌ 预约 ${bookingId} 的 hrmmembers 原文长 ${memLen} 字符，超出 dbms_lob.substr 取的 ${HRMMEM_CAP}。` +
      `加宽本文件的 HRMMEM_CAP 后重跑——本轮终止而不写入，否则会落下一份缺人的名单，` +
      `而那在页面上的表现是"某人查自己的会议少了两场"，谁也不会想到是截断。`);
    process.exit(1);
  }
  const memTrimmed = memStr.trim();
  if (memTrimmed.length !== memLen) memLenMismatch++;
  if (!seenBooking.has(bookingId) && memTrimmed) {
    seenBooking.add(bookingId);
    const ids = [...new Set(memTrimmed.split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0))];
    const declared = norm(pick(r, "totalmember"), "int");
    if (declared !== null && declared !== ids.length) memCountMismatch++;
    for (const pid of ids) {
      const nm = nameOf.get(pid) ?? null;
      if (nm === null) memNameMissing++;
      memberRows.push({ oa_booking_id: bookingId, person_id: pid, person_name: nm });
    }
  }
  for (const roomId of roomIds) {
    const key = `${bookingId}|${roomId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      oa_booking_id: bookingId,
      oa_room_id: roomId,
      topic,
      begin_date: beginDate,
      end_date: endDate,
      begin_time: pad5(pick(r, "begintime")),
      end_time: pad5(pick(r, "endtime")),
      creater_id: norm(pick(r, "creater"), "int"),
      booker_name: norm(pick(r, "lastname"), "nvarchar"),
      member_count: norm(pick(r, "totalmember"), "int"),
      oa_status: norm(pick(r, "meetingstatus"), "int"),
      oa_cancel_flag: norm(pick(r, "cancel"), "nvarchar") ?? "0",
      repeat_type: norm(pick(r, "repeattype"), "int") ?? 0,
      request_id: norm(pick(r, "requestid"), "int"),
      room_address_raw: address.trim(),
      src_modify_time: norm(pick(r, "modifydatetime"), "nvarchar"),
    });
  }
}
console.log(`[norm] 拆房后待写 ${rows.length} 行（源 ${raws.length} 行，无可用房间 ${droppedNoRoom} 行，日期不合规 ${droppedBadDate} 行）`);
console.log(`[norm] 拆人后待写 ${memberRows.length} 行，覆盖 ${seenBooking.size} 条预约（取串长度不符 ${memLenMismatch} 条，人数与源侧 totalmember 不符 ${memCountMismatch} 条，姓名查无 ${memNameMissing} 人次）`);
if (badDateSample.length) console.log(`[norm] 日期不合规样本 预约编号:起止日期 → ${badDateSample.join("  ")}`);
// 一条参与人也没拆出来 = 取串这一环整段坏了(列名改动、CLOB 经链接服务器递成不可读对象等)，
// 而六条语句里的下架那条会照着这份空名单把成员表**全部**置成 del_flag='2'——
// 表现是所有人的「我的会议」一夜清空，且报错一条也不会出。宁可这一轮什么都不写。
if (rows.length && !memberRows.length) {
  await tgtPool.close();
  console.error("❌ 本轮一条参与人也没拆出来，为避免把成员表整表下架，终止且不改动目标表。先查 hrmmembers 两列的取数形态。");
  process.exit(1);
}
// 同上的一条判据，落在姓名那一路: 人员表整表取空(链接服务器换了账号、HRMRESOURCE 改名等)时，
// 本轮会把库里**已有**的 person_name 逐行改写成 NULL —— 那种"更新"比不更新更坏，
// 且下一轮若源侧恢复，updated_time 会被刷成一片，看起来像名单刚动过。宁可这一轮什么都不写。
if (memberRows.length && !nameOf.size) {
  await tgtPool.close();
  console.error("❌ 有参与人却一条姓名也没取到，为避免把库里已有的 person_name 整列清空，终止且不改动目标表。先查 slecology.hrmresource 的取数形态。");
  process.exit(1);
}
if (!rows.length) { await tgtPool.close(); console.error("❌ 本轮无一行可写，终止且不改动目标表。"); process.exit(1); }

// ---------------------------------------------------------------- 本轮写入
// 载荷形态选 OPENJSON 而不是会话级临时表: 实测本机的 mssql/tedious 在同一个 SPID 上，
// 上一条请求里 CREATE 的 #temp 到下一条请求就报「Invalid object name」(驱动在请求间复位了会话)，
// 而"建暂存表 → 分批灌数 → 六条语句"天然是多条请求。改成把整轮数据经 request.input 作为
// 一个 nvarchar(max) 参数递进去，全部语句就收在一条请求里，事务、计数、回滚都只有一份实现。
// 目标库实测为 SQL Server 2017 / 兼容级 140，OPENJSON 可用。
const KEY_COLS = COLS.filter((c) => c.key);
const ON_B_S = KEY_COLS.map((c) => `b.[${c.col}] = s.[${c.col}]`).join(" AND ");
const ON_K_B = KEY_COLS.map((c) => `k.[${c.col}] = b.[${c.col}]`).join(" AND ");
const SET_CLAUSE = VAL_COLS.map((c) => `b.[${c.col}] = s.[${c.col}]`).join(", ");
const WHERE_DIFF = `${VAL_COLS.map((c) => differs(c, "b")).join(" OR ")} OR b.[del_flag] <> '0'`;
const TARGET_COLS = COLS.map((c) => `[${c.col}]`).join(", ");
const SELECT_LIST = COLS.map((c) => `s.[${c.col}]`).join(", ");
const AUDIT_COLS = "[created_by], [created_by_id], [created_time], [updated_by], [updated_by_id], [del_flag]";
const AUDIT_VALUES = "@app, @appId, GETDATE(), @app, @appId, '0'";
const SCHEMA = COLS.map((c) => `[${c.col}] ${sqlType(c)}`).join(", ");
const KEY_SCHEMA = KEY_COLS.map((c) => `[${c.col}] ${sqlType(c)}`).join(", ");

// 成员表唯一的取值列是 person_name，故 @mkeys 一个参数仍同时充当"要写什么"与"哪些该留着"——
// 预约表那对 @rows / @keys 在这里塌成一个，少递一份与键列同宽的重复载荷。
// 下架那条的 OPENJSON 只声明键列(MKEY_SCHEMA)而不是全列: 它不读姓名，多声明一列等于把
// 两万多个姓名在语句里再解析一遍。
const MKEY_SCHEMA = MKEY_COLS.map((c) => `[${c.col}] ${sqlType(c)}`).join(", ");
const M_FULL_COLS = [...MKEY_COLS, ...MVAL_COLS];
const M_SCHEMA = M_FULL_COLS.map((c) => `[${c.col}] ${sqlType(c)}`).join(", ");
const M_TARGET_COLS = M_FULL_COLS.map((c) => `[${c.col}]`).join(", ");
const M_SELECT_LIST = M_FULL_COLS.map((c) => `s.[${c.col}]`).join(", ");
const M_SET_CLAUSE = MVAL_COLS.map((c) => `m.[${c.col}] = s.[${c.col}]`).join(", ");
const M_WHERE_DIFF = `${MVAL_COLS.map((c) => differs(c, "m")).join(" OR ")} OR m.[del_flag] <> '0'`;
const ON_M_S = MKEY_COLS.map((c) => `m.[${c.col}] = s.[${c.col}]`).join(" AND ");
const ON_M_K = MKEY_COLS.map((c) => `m.[${c.col}] = k.[${c.col}]`).join(" AND ");

const payload = JSON.stringify(rows);
const keyPayload = JSON.stringify(rows.map((r) => Object.fromEntries(KEY_COLS.map((c) => [c.col, r[c.col]]))));
const memberPayload = JSON.stringify(memberRows);
console.log(`[payload] 预约全列 ${Math.round(payload.length / 1024)} KB、键列 ${Math.round(keyPayload.length / 1024)} KB、参与人 ${Math.round(memberPayload.length / 1024)} KB（单请求递交，本轮 ${rows.length} + ${memberRows.length} 行）`);

const SCRIPT = `
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRAN;
DECLARE @u bigint = 0, @i bigint = 0, @r bigint = 0;
DECLARE @mu bigint = 0, @mi bigint = 0, @mr bigint = 0;

;WITH s AS (SELECT * FROM OPENJSON(@rows) WITH (${SCHEMA}))
UPDATE b SET ${SET_CLAUSE}, b.[del_flag] = '0', b.[updated_by] = @app, b.[updated_by_id] = @appId, b.[updated_time] = GETDATE()
  FROM dbo.meeting_booking AS b INNER JOIN s ON ${ON_B_S}
  WHERE ${WHERE_DIFF};
SET @u = @@ROWCOUNT;

;WITH s AS (SELECT * FROM OPENJSON(@rows) WITH (${SCHEMA}))
INSERT INTO dbo.meeting_booking (${TARGET_COLS}, ${AUDIT_COLS})
  SELECT ${SELECT_LIST}, ${AUDIT_VALUES}
  FROM s
  WHERE NOT EXISTS (SELECT 1 FROM dbo.meeting_booking AS b WHERE ${ON_B_S});
SET @i = @@ROWCOUNT;

;WITH k AS (SELECT * FROM OPENJSON(@keys) WITH (${KEY_SCHEMA}))
UPDATE b SET b.[del_flag] = '2', b.[updated_by] = @app, b.[updated_by_id] = @appId, b.[updated_time] = GETDATE()
  FROM dbo.meeting_booking AS b
  -- oa_booking_id > 0: 负数编号是本平台自己在页面上登记的会议(见 token-service 的
  -- roomBookingStore.SQL_INSERT_BOOKING)，它们永远不出现在本轮泛微载荷里，
  -- 不加这一道守卫就会被当成"泛微那边已经删掉了"而静默下架，用户在日历上看到的是自己的会凭空消失。
  WHERE b.[del_flag] = '0' AND b.[oa_booking_id] > 0 AND NOT EXISTS (SELECT 1 FROM k WHERE ${ON_K_B});
SET @r = @@ROWCOUNT;

-- 成员表的"更新"有两种情形: 该人的姓名变了要改写、该人曾被移出名单这一轮又回来要重新上架，
-- 故 WHERE 里既有取值比对也有 del_flag 判定；名单与姓名都没变的行不会被每轮刷成"刚刚更新过"
;WITH s AS (SELECT * FROM OPENJSON(@mkeys) WITH (${M_SCHEMA}))
UPDATE m SET ${M_SET_CLAUSE}, m.[del_flag] = '0', m.[updated_by] = @app, m.[updated_by_id] = @appId, m.[updated_time] = GETDATE()
  FROM dbo.meeting_booking_member AS m INNER JOIN s ON ${ON_M_S}
  WHERE ${M_WHERE_DIFF};
SET @mu = @@ROWCOUNT;

;WITH s AS (SELECT * FROM OPENJSON(@mkeys) WITH (${M_SCHEMA}))
INSERT INTO dbo.meeting_booking_member (${M_TARGET_COLS}, ${AUDIT_COLS})
  SELECT ${M_SELECT_LIST}, ${AUDIT_VALUES}
  FROM s
  WHERE NOT EXISTS (SELECT 1 FROM dbo.meeting_booking_member AS m WHERE ${ON_M_S});
SET @mi = @@ROWCOUNT;

;WITH k AS (SELECT * FROM OPENJSON(@mkeys) WITH (${MKEY_SCHEMA}))
UPDATE m SET m.[del_flag] = '2', m.[updated_by] = @app, m.[updated_by_id] = @appId, m.[updated_time] = GETDATE()
  FROM dbo.meeting_booking_member AS m
  -- 与上面预约表同一道守卫: 本平台登记的会议(负编号)的与会名单同样不在泛微载荷里
  WHERE m.[del_flag] = '0' AND m.[oa_booking_id] > 0 AND NOT EXISTS (SELECT 1 FROM k WHERE ${ON_M_K});
SET @mr = @@ROWCOUNT;

SELECT @u AS updated, @i AS inserted, @r AS retired, @mu AS mUpdated, @mi AS mInserted, @mr AS mRetired;
${APPLY ? "COMMIT TRAN;" : "ROLLBACK TRAN;"}
`;

const t1 = Date.now();
const res = await tgtPool.request()
  .input("app", sql.NVarChar(64), APP_NAME)
  .input("appId", sql.NVarChar(64), "")
  .input("rows", sql.NVarChar(sql.Max), payload)
  .input("keys", sql.NVarChar(sql.Max), keyPayload)
  .input("mkeys", sql.NVarChar(sql.Max), memberPayload)
  .query(SCRIPT);
const stat = res.recordset?.[0] ?? {};
console.log(`[${APPLY ? "apply" : "preview"}] 预约: 更新 ${stat.updated ?? 0} / 新增 ${stat.inserted ?? 0} / 下架 ${stat.retired ?? 0} 行；` +
  `参与人: 更新 ${stat.mUpdated ?? 0} / 新增 ${stat.mInserted ?? 0} / 下架 ${stat.mRetired ?? 0} 行；` +
  `用时 ${Math.round((Date.now() - t1) / 1000)}s${APPLY ? "" : "（事务已回滚，未写库）"}`);

const ymd = (v) => (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}` : String(v ?? ""));
if (APPLY) {
  const after = await tgtPool.request().query(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN del_flag = '0' THEN 1 ELSE 0 END) AS live,
            MIN(begin_date) AS first_day, MAX(end_date) AS last_day
     FROM dbo.meeting_booking`).then((r) => r.recordset[0]);
  console.log(`[verify] meeting_booking 共 ${after.total} 行，在册 ${after.live} 行，覆盖 ${ymd(after.first_day)} ~ ${ymd(after.last_day)}`);
  const mAfter = await tgtPool.request().query(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN del_flag = '0' THEN 1 ELSE 0 END) AS live,
            COUNT(DISTINCT person_id) AS persons, COUNT(DISTINCT oa_booking_id) AS bookings,
            SUM(CASE WHEN del_flag = '0' AND person_name IS NOT NULL THEN 1 ELSE 0 END) AS named
     FROM dbo.meeting_booking_member`).then((r) => r.recordset[0]);
  console.log(`[verify] meeting_booking_member 共 ${mAfter.total} 行，在册 ${mAfter.live} 行（带姓名 ${mAfter.named} 行），涉及 ${mAfter.persons} 人 / ${mAfter.bookings} 条预约`);
}
await tgtPool.close();

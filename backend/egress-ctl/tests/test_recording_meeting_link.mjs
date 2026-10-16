// Recording.MeetingId 回填验证
//
// 背景: Meeting 场次由 audio-gateway 在链路A 注册参会者时创建。完整验证需要浏览器入会
// 并开 AI 转写; 本脚本在无头环境下等价模拟 —— 直接向 Meeting 表插入一行, 再走
// token-service 开始录制, 断言 egress-ctl 把该 Meeting.Id 写进了 Recording.MeetingId。
//
// 前置: livekit + token-service(18890) + egress-ctl(18889) + mssql-dev
// 用法: node tests/test_recording_meeting_link.mjs
// /api/token 已带准入判定: 本脚本用随机房名 + 自报 identity, 靠内部令牌走旁路(见该 lib 注释)
import "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "mssql";

// 与 src/index.mjs 相同的 .env 加载方式(不引入额外依赖)
const here = path.dirname(fileURLToPath(import.meta.url));
(function loadDotenv() {
  const f = path.join(here, "..", ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
})();

// SQL Server 表名前缀: 服务器(公司库)为 "Meet_", 本地库为 ""
const pfx = process.env.DB_TABLE_PREFIX ?? "";

const API = "http://localhost:18890";
const ROOM = `room-link-${Date.now()}`;

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, p, body, token) => {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(API + p, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 120000);

const botPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "audio_bot.mjs");
// 录制启停需验签 join token; bot 用同一枚令牌入会保持身份一致
const hostToken = (await call("POST", "/api/token", { room: ROOM, identity: "Host" })).json.token ?? "";
const bot = spawn("node", [botPath, ROOM, "Host", "60", "440"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, LK_TOKEN: hostToken },
});
bot.stderr.on("data", (d) => process.stdout.write(`    [bot!] ${d}`));
await sleep(4000);

let pool, meetingId;
try {
  await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" }, hostToken);

  // 模拟"该房间已有一场 AI 转写会议": 插入 Meeting 行(与 audio-gateway 同表同结构)
  pool = await new sql.ConnectionPool({
    server: process.env.DB_HOST ?? "localhost",
    port: Number(process.env.DB_PORT ?? 18433),
    database: process.env.DB_NAME ?? "Framework_Silan",
    tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
    user: process.env.DB_USER ?? "sa",
    password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
    options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
  }).connect();
  const ins = await pool.request()
    .input("room", sql.NVarChar, ROOM)
    .query(`INSERT INTO dbo.${pfx}Meeting (RoomName, Status) OUTPUT inserted.Id VALUES (@room, N'active');`);
  meetingId = Number(ins.recordset[0].Id);
  ok("准备 Meeting 场次", Number.isFinite(meetingId), `meetingId=${meetingId}`);

  // 开始录制 -> egress-ctl 应查到并回填该场次
  const r = await call("POST", "/api/recording/start", { room: ROOM, title: "场次关联" }, hostToken);
  ok("开始录制 -> 200", r.status === 200, `status=${r.json.status} ${r.json.error ?? ""}`);
  ok("start 响应回填 meetingId", r.json.meetingId === meetingId, `响应=${r.json.meetingId} 期望=${meetingId}`);

  const row = await pool.request()
    .input("room", sql.NVarChar, ROOM)
    .query(`SELECT TOP 1 MeetingId, Status FROM dbo.${pfx}Recording WHERE RoomName=@room ORDER BY Id DESC;`);
  ok("Recording 表落库带 MeetingId", Number(row.recordset[0]?.MeetingId) === meetingId,
    `落库=${row.recordset[0]?.MeetingId}`);

  // 按 meetingId 过滤应能查到这条录音(历史会议页的精确关联路径)
  const list = await call("GET", `/api/recordings?meetingId=${meetingId}`);
  ok("按 meetingId 过滤录音命中", (list.json.recordings ?? []).length === 1,
    `命中=${(list.json.recordings ?? []).length}`);

  await call("POST", "/api/recording/stop", { room: ROOM }, hostToken);

  // ---- 回归: 上一场已 ended 时不得把新录制错归到它 ----
  // 真实成因: 录制早于 AI 转写开启时, 本场还没有 active 场次, 若只按 StartedAt 取
  // 最近一场, 录制就挂到了已结束的上一场(实测错开 51 分钟)。正确行为是留 NULL。
  await pool.request()
    .input("room", sql.NVarChar, ROOM)
    .query(`UPDATE dbo.${pfx}Meeting SET Status = N'ended' WHERE RoomName = @room;`);
  // 等上一段录制收敛(否则 409 已有进行中录制)
  for (let i = 0; i < 40; i++) {
    const l = await call("GET", `/api/recordings?room=${ROOM}`);
    const busy = (l.json.recordings ?? []).some((r) => ["starting", "recording", "stopping"].includes(r.status));
    if (!busy) break;
    await sleep(1000);
  }

  const r2 = await call("POST", "/api/recording/start", { room: ROOM, title: "无进行中场次" }, hostToken);
  ok("上一场 ended 后仍可开始录制", r2.status === 200, `status=${r2.status} ${r2.json.error ?? ""}`);
  ok("错归防护: ended 场次不得被回填, meetingId 留 NULL",
    r2.json.meetingId == null, `meetingId=${r2.json.meetingId}`);
  await call("POST", "/api/recording/stop", { room: ROOM }, hostToken);

  // 清理本脚本造出的场次(Meeting 表无外键引用它; Recording 行保留作为演示数据)
  await pool.request()
    .input("room", sql.NVarChar, ROOM)
    .query(`DELETE FROM dbo.${pfx}Meeting WHERE RoomName = @room;`);
} finally {
  try { await pool?.close(); } catch {}
  bot.kill();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

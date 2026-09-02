// Recording.MeetingId 回填验证
//
// 背景: Meeting 场次由 audio-gateway 在链路A 注册参会者时创建。完整验证需要浏览器入会
// 并开 AI 转写; 本脚本在无头环境下等价模拟 —— 直接向 Meeting 表插入一行, 再走
// token-service 开始录制, 断言 egress-ctl 把该 Meeting.Id 写进了 Recording.MeetingId。
//
// 前置: livekit + token-service(7890) + egress-ctl(7889) + mssql-dev
// 用法: node tests/test_recording_meeting_link.mjs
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

const API = "http://localhost:7890";
const ROOM = `room-link-${Date.now()}`;

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, p, body) => {
  const r = await fetch(API + p, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 120000);

const botPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "audio_bot.mjs");
const bot = spawn("node", [botPath, ROOM, "Host", "60", "440"], { stdio: ["ignore", "pipe", "pipe"] });
bot.stderr.on("data", (d) => process.stdout.write(`    [bot!] ${d}`));
await sleep(4000);

let pool, meetingId;
try {
  await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" });

  // 模拟"该房间已有一场 AI 转写会议": 插入 Meeting 行(与 audio-gateway 同表同结构)
  pool = await new sql.ConnectionPool({
    server: process.env.DB_HOST ?? "localhost",
    port: Number(process.env.DB_PORT ?? 1433),
    database: process.env.DB_NAME ?? "livikit",
    user: process.env.DB_USER ?? "sa",
    password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
    options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
  }).connect();
  const ins = await pool.request()
    .input("room", sql.NVarChar, ROOM)
    .query(`INSERT INTO dbo.Meeting (RoomName, Status) OUTPUT inserted.Id VALUES (@room, N'active');`);
  meetingId = Number(ins.recordset[0].Id);
  ok("准备 Meeting 场次", Number.isFinite(meetingId), `meetingId=${meetingId}`);

  // 开始录制 -> egress-ctl 应查到并回填该场次
  const r = await call("POST", "/api/recording/start", { room: ROOM, caller: "Host", title: "场次关联" });
  ok("开始录制 -> 200", r.status === 200, `status=${r.json.status} ${r.json.error ?? ""}`);
  ok("start 响应回填 meetingId", r.json.meetingId === meetingId, `响应=${r.json.meetingId} 期望=${meetingId}`);

  const row = await pool.request()
    .input("room", sql.NVarChar, ROOM)
    .query(`SELECT TOP 1 MeetingId, Status FROM dbo.Recording WHERE RoomName=@room ORDER BY Id DESC;`);
  ok("Recording 表落库带 MeetingId", Number(row.recordset[0]?.MeetingId) === meetingId,
    `落库=${row.recordset[0]?.MeetingId}`);

  // 按 meetingId 过滤应能查到这条录音(历史会议页的精确关联路径)
  const list = await call("GET", `/api/recordings?meetingId=${meetingId}`);
  ok("按 meetingId 过滤录音命中", (list.json.recordings ?? []).length === 1,
    `命中=${(list.json.recordings ?? []).length}`);

  await call("POST", "/api/recording/stop", { room: ROOM, caller: "Host" });

  // 清理本脚本造出的场次(Meeting 表无外键引用它; Recording 行保留作为演示数据)
  await pool.request()
    .input("room", sql.NVarChar, ROOM)
    .query(`DELETE FROM dbo.Meeting WHERE RoomName = @room;`);
} finally {
  try { await pool?.close(); } catch {}
  bot.kill();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

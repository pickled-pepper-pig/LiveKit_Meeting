// 录音删除功能端到端验证
//
// 覆盖:
//   1. 进行中录音删除 -> 409(需先停止)
//   2. 房间内非主持人删除 -> 403(token-service 严格校验)
//   3. 房间内主持人删除 -> 放行(到 egress-ctl 后因进行中仍 409)
//   4. completed 录音(房间已消失)删除 -> 200, MinIO 对象与 DB 行都被清掉
//   5. 再删同一条 -> 404
//
// 前置: livekit + token-service(18890) + egress-ctl(18889) + mssql-dev + minio
// 用法: node tests/test_recording_delete.mjs
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "mssql";
import { S3Client, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..", "..");
function loadDotenv(dir) {
  const f = path.join(dir, ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadDotenv(path.join(ROOT, "backend", "egress-ctl"));

// SQL Server 表名前缀: 服务器(公司库)为 "Meet_", 本地库为 ""
const pfx = process.env.DB_TABLE_PREFIX ?? "";

const API = "http://localhost:18890";
const ROOM = `room-del-${Date.now()}`;

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, p, body, token) => {
  const isPost = method === "POST";
  const headers = {};
  if (isPost) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(API + p, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: isPost ? JSON.stringify(body ?? {}) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const post = (p, body, token) => call("POST", p, body, token);

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 180000);

const botPath = path.join(here, "audio_bot.mjs");
// 主持人权限现在取自 join token(验签 + identity 取 JWT sub), 令牌在房间创建前签发
// -> 两人都拿到乐观授予的 roomAdmin, 最终仲裁仍是 meta.host === identity。
const hostToken = (await post("/api/token", { room: ROOM, identity: "Host" })).json.token ?? "";
const guestToken = (await post("/api/token", { room: ROOM, identity: "Guest" })).json.token ?? "";
const bot = spawn("node", [botPath, ROOM, "Host", "120", "440"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, LK_TOKEN: hostToken },
});
bot.stderr.on("data", (d) => process.stdout.write(`    [bot!] ${d}`));
await sleep(4000);

let pool, s3;
try {
  await post("/api/room-state", { room: ROOM, claimHost: "Host" }, hostToken);
  const started = await post("/api/recording/start", { room: ROOM, title: "删除测试" }, hostToken);
  ok("开始录制 -> 200", started.status === 200, `status=${started.status} ${started.json.error ?? ""}`);
  const recId = started.json.id;

  await sleep(8000);

  // 1. 录制中直接删 -> 409(egress-ctl 拒绝)
  const delLive = await call("DELETE", `/api/recordings/${recId}?room=${ROOM}`, null, hostToken);
  ok("录制中删除 -> 409", delLive.status === 409, `status=${delLive.status} ${delLive.json.error ?? ""}`);

  // 2. 房间内非主持人删除 -> 403(token-service 拦截)
  const delGuest = await call("DELETE", `/api/recordings/${recId}?room=${ROOM}`, null, guestToken);
  ok("非主持人删除 -> 403", delGuest.status === 403, `status=${delGuest.status} ${delGuest.json.error ?? ""}`);

  // 2b. 房间内无令牌删除 -> 403(会议进行中不接受无凭据请求)
  const delNoAuth = await call("DELETE", `/api/recordings/${recId}?room=${ROOM}`);
  ok("会中无令牌删除 -> 403", delNoAuth.status === 403, `status=${delNoAuth.status} ${delNoAuth.json.error ?? ""}`);

  await post("/api/recording/stop", { room: ROOM }, hostToken);

  // 等 webhook 收尾到 completed
  pool = await new sql.ConnectionPool({
    server: process.env.DB_HOST ?? "localhost",
    port: Number(process.env.DB_PORT ?? 18433),
    database: process.env.DB_NAME ?? "Framework_Silan",
    tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
    user: process.env.DB_USER ?? "sa",
    password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
    options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
  }).connect();

  let filePath = null, status = "";
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const row = await pool.request().input("id", sql.BigInt, recId)
      .query(`SELECT Status, FilePath FROM dbo.${pfx}Recording WHERE Id=@id;`);
    status = row.recordset[0]?.Status ?? "";
    filePath = row.recordset[0]?.FilePath ?? null;
    if (["completed", "failed", "aborted"].includes(status)) break;
  }
  ok("录音收尾到 completed", status === "completed", `status=${status}`);

  // 4. 历史页场景: 房间早已消失 -> token-service 无从校验主持人 => 放行(记审计日志)。
  //    (房间内非主持人 403 已由用例 2 覆盖; 真实空房间 GC 需数分钟, 这里用不存在的房间名等价模拟。
  //     这条口子由 Phase 5-B(session)关闭, 本轮 LiveKit 权限化只覆盖"会中"场景)
  bot.kill();
  await sleep(1000);
  const delDone = await call("DELETE", `/api/recordings/${recId}?room=room-gone-${Date.now()}`);
  ok("历史录音删除 -> 200", delDone.status === 200, `status=${delDone.status} ${delDone.json.error ?? ""}`);
  ok("delete 响应回显 id", Number(delDone.json.id) === Number(recId), `id=${delDone.json.id}`);

  const row2 = await pool.request().input("id", sql.BigInt, recId)
    .query(`SELECT COUNT(*) AS c FROM dbo.${pfx}Recording WHERE Id=@id;`);
  ok("DB 行已删除", Number(row2.recordset[0].c) === 0);

  // MinIO 对象已删除(HeadObject -> NotFound)
  s3 = new S3Client({
    endpoint: process.env.S3_ENDPOINT ?? "http://localhost:18900",
    region: process.env.S3_REGION ?? "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? "livikitmgmt",
      secretAccessKey: process.env.S3_SECRET_KEY ?? "livikitmgmt_secret",
    },
  });
  const bucket = process.env.S3_BUCKET ?? "egress";
  let gone = false;
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: filePath }));
  } catch (e) {
    gone = ["NotFound", "NoSuchKey"].includes(e.name) || e.$metadata?.httpStatusCode === 404;
  }
  ok("MinIO 对象已删除", !!filePath && gone, `key=${filePath}`);

  // 5. 重复删除(记录已不存在) -> 404; 用不存在的房间名走历史页放行路径直达 egress-ctl
  const delAgain = await call("DELETE", `/api/recordings/${recId}?room=room-gone-${Date.now()}`);
  ok("重复删除 -> 404", delAgain.status === 404, `status=${delAgain.status}`);
} finally {
  try { await pool?.close(); } catch {}
  bot.kill();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

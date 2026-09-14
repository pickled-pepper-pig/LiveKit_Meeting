// bulk-delete / 录音列表归属的**真实链路**端到端验证
//
// 与 test_operator_scope.mjs 的分工: 那个用 fakeStore 在单进程里锁死判定逻辑与参数透传
// (能进 CI, 但证明不了"HTTP 上真的拦住了")。本脚本补的是另一半 —— 经 token-service
// (:18890 前端同源入口) 真实签发/验签 join token, 真实落库到 SQL Server, 真实起两路
// RoomComposite 录制。
//
// 覆盖(全是本仓库曾经真实存在过的洞):
//   1. GET /api/recordings 按发起人过滤 —— 别人的 recording 行(发起时间/时长/发起人)
//      不该下发。此前 egress-ctl 的处理器漏读 ?operator, 界面又靠客户端二次过滤掩盖。
//   2. 无令牌(历史页路径)仍可见全部 —— 归属过滤不能把"房间已消失"的正常用法堵死。
//   3. bulk-delete 跨归属 -> denied, 且**不删**. 此前 removeMany 一条都不校验,
//      任何人拿到 id 就能删别人的录音 + MinIO 文件。
//   4. 客户端自报 operator 被丢弃 -> 改个身份绕不过去。
//   5. 无令牌 bulk-delete 放行(与单条 DELETE 同口径, 由 Phase 5-B 关闭)。
//   6. 审计留痕: 整条 bulk-delete 路径原先一个字都不记。
//
// 前置: livekit-server + egress + MinIO + mssql-dev
//       + token-service(18890) + egress-ctl(18889) + audio-gateway(18882) 已启动,
//       且**这两个后端服务跑的是被测代码**(容器部署需先 docker compose build+up)。
// 用法: node tests/test_bulk_delete_e2e.mjs
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "mssql";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..", "..");

// 逐个加载既有 .env(只补缺失项, 不覆盖已有环境变量)。
// 为什么要三份: DB 凭据历史上只在 audio-gateway/.env 里(egress-ctl 没有 .env,
// 靠代码默认值跑, 而那份默认库名是 Framework_Silan —— 本机根本不存在这个库)。
for (const d of [
  ".",
  "backend/audio-gateway",
  "backend/egress-ctl",
  "backend/token-service",
]) {
  loadDotenv(path.join(ROOT, d));
}
function loadDotenv(dir) {
  const f = path.join(dir, ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const pfx = process.env.DB_TABLE_PREFIX ?? "";
const API = "http://localhost:18890";
const ROOM = `room-bulk-${Date.now()}`;
const ALICE = "Alice";
const BOB = "Bob";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 经前端同源入口调用; token 为 join token(不传即模拟历史页无凭据访问) */
async function call(method, p, body, token, extraHeaders) {
  const headers = { ...(extraHeaders ?? {}) };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(API + p, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

const idsOf = (list) => list.map((r) => Number(r.id));
const has = (list, id) => idsOf(list).includes(Number(id));
// removeMany 的 denied/skipped 是**裸 id 数组**(不是对象数组), 别和 idsOf 混用
const hasId = (ids, id) => (Array.isArray(ids) ? ids : []).map(Number).includes(Number(id));

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 300000);

// ---------------------------------------------------------------- 准备
const botPath = path.join(here, "audio_bot.mjs");

// RoomComposite 录制要有媒体可录, 房间里得真有人。Bob 不必入会:
// 录制启停只验签 join token(identity 取 JWT sub), 不要求发起人此刻在房间内。
const aliceToken = (await call("POST", "/api/token", { room: ROOM, identity: ALICE })).json.token ?? "";
const bobToken = (await call("POST", "/api/token", { room: ROOM, identity: BOB })).json.token ?? "";
ok("两枚 join token 签发成功", !!aliceToken && !!bobToken);

const bot = spawn("node", [botPath, ROOM, ALICE, "150", "440"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, LK_TOKEN: aliceToken },
});
bot.stderr.on("data", (d) => process.stdout.write(`    [bot!] ${d}`));
await sleep(4000);

let pool = null;
try {
  pool = await new sql.ConnectionPool({
    server: process.env.DB_HOST ?? "localhost",
    port: Number(process.env.DB_PORT ?? 18433),
    database: process.env.DB_NAME ?? "livikit",
    user: process.env.DB_USER ?? "sa",
    password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
    options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
  }).connect();
  const q = (s) => pool.request().query(s);

  // ---- 同房间两路录制(录制是"每人一路"的私有内容, 这是归属校验成立的前提) ----
  const sA = await call("POST", "/api/recording/start", { room: ROOM, title: "Alice 的路" }, aliceToken);
  ok("Alice 开始录制 -> 200", sA.status === 200, `status=${sA.status} ${sA.json.error ?? ""}`);
  const sB = await call("POST", "/api/recording/start", { room: ROOM, title: "Bob 的路" }, bobToken);
  ok("Bob 同房间另起一路 -> 200", sB.status === 200, `status=${sB.status} ${sB.json.error ?? ""}`);
  const recA = sA.json.id, recB = sB.json.id;
  ok("两路是不同的 recording", !!recA && !!recB && Number(recA) !== Number(recB), `A=${recA} B=${recB}`);

  await sleep(8000);

  const stA = await call("POST", "/api/recording/stop", { room: ROOM }, aliceToken);
  const stB = await call("POST", "/api/recording/stop", { room: ROOM }, bobToken);
  ok("各自停各自那路 -> 200", stA.status === 200 && stB.status === 200, `A=${stA.status} B=${stB.status}`);

  // 收尾靠 webhook, 两路并发等终态
  let doneA = "", doneB = "";
  for (let i = 0; i < 30 && !(["completed", "failed", "aborted"].includes(doneA) && ["completed", "failed", "aborted"].includes(doneB)); i++) {
    await sleep(2000);
    const r = await q(`SELECT Id, Status FROM dbo.${pfx}Recording WHERE Id IN (${Number(recA)}, ${Number(recB)});`);
    doneA = r.recordset.find((x) => Number(x.Id) === Number(recA))?.Status ?? "";
    doneB = r.recordset.find((x) => Number(x.Id) === Number(recB))?.Status ?? "";
  }
  ok("Alice 那路收尾到 completed", doneA === "completed", `status=${doneA}`);
  ok("Bob 那路收尾到 completed", doneB === "completed", `status=${doneB}`);

  // ---- 1/2. 列表归属过滤(本用例修的那个漏读 ?operator) ----
  const listA = (await call("GET", `/api/recordings?room=${ROOM}`, undefined, aliceToken)).json.recordings ?? [];
  const listB = (await call("GET", `/api/recordings?room=${ROOM}`, undefined, bobToken)).json.recordings ?? [];
  ok("带 Alice 令牌只见 Alice 那路", has(listA, recA) && !has(listA, recB), `ids=${JSON.stringify(idsOf(listA))}`);
  ok("带 Bob 令牌只见 Bob 那路", has(listB, recB) && !has(listB, recA), `ids=${JSON.stringify(idsOf(listB))}`);
  ok("列表不回显他人 operator 字段", !listA.some((r) => r.operator === BOB));

  const listAnon = (await call("GET", `/api/recordings?room=${ROOM}`)).json.recordings ?? [];
  ok("无令牌(历史页路径)两条都在", has(listAnon, recA) && has(listAnon, recB), `ids=${JSON.stringify(idsOf(listAnon))}`);

  // 自报 operator 必须被 token-service 丢弃, 否则前端改个身份就绕过过滤
  const spoof = (await call("GET", `/api/recordings?room=${ROOM}&operator=${BOB}`, undefined, aliceToken)).json.recordings ?? [];
  ok("自报 ?operator=Bob 不生效(仍只见自己的)", !has(spoof, recB), `ids=${JSON.stringify(idsOf(spoof))}`);

  // ---- 3. bulk-delete 跨归属 -> denied 且确实没删 ----
  const cross = await call("POST", "/api/recordings/bulk-delete", { ids: [recB] }, aliceToken);
  ok("Alice 批量删 Bob 的录音 -> HTTP 200 但逐条拒绝",
    cross.status === 200 && cross.json.deleted === 0 && hasId(cross.json.denied, recB),
    `status=${cross.status} ${JSON.stringify(cross.json)}`);
  const stillThere = await q(`SELECT COUNT(*) AS c FROM dbo.${pfx}Recording WHERE Id=${Number(recB)};`);
  ok("被拒的那条仍在库(未产生任何删除)", Number(stillThere.recordset[0].c) === 1);

  // ---- 4. 伪造身份绕不过去 ----
  const forged = await call("POST", "/api/recordings/bulk-delete", { ids: [recB], operator: BOB }, aliceToken);
  ok("body 自报 operator=Bob 仍被拒",
    forged.json.deleted === 0 && hasId(forged.json.denied, recB),
    JSON.stringify(forged.json));

  // 混合一批: 自己的删掉、别人的进 denied, 整批不该失败
  const mixed = await call("POST", "/api/recordings/bulk-delete", { ids: [recA, recB] }, aliceToken);
  ok("混合批次: 本人的删掉 + 他人的 denied",
    mixed.json.deleted === 1 && hasId(mixed.json.denied, recB),
    JSON.stringify(mixed.json));
  const afterMixed = await q(`SELECT Id FROM dbo.${pfx}Recording WHERE Id IN (${Number(recA)}, ${Number(recB)});`);
  const left = afterMixed.recordset.map((r) => Number(r.Id));
  ok("库中只剩 Bob 那条(Alice 的已真删)", !left.includes(Number(recA)) && left.includes(Number(recB)), `left=${JSON.stringify(left)}`);

  // ---- 5. 无令牌(历史页多选删除)仍放行 ----
  const anon = await call("POST", "/api/recordings/bulk-delete", { ids: [recB] });
  ok("无令牌批量删(历史页) -> 放行", anon.status === 200 && anon.json.deleted === 1, JSON.stringify(anon.json));
  const gone = await q(`SELECT COUNT(*) AS c FROM dbo.${pfx}Recording WHERE Id=${Number(recB)};`);
  ok("无令牌删除确实生效", Number(gone.recordset[0].c) === 0);

  // ---- 6. 审计留痕(这条路径原先完全无审计) ----
  const viewToken = process.env.AUDIT_VIEW_TOKEN ?? "";
  if (!viewToken) {
    console.log("  SKIP  审计断言(未配置 AUDIT_VIEW_TOKEN)");
  } else {
    await sleep(1500);
    // 口令走 X-Audit-Token 头(见 token-service 的 auditTokenOf: query 会进 access log)
    const logs = (await call("GET", "/api/audit-logs?action=recording.bulk_delete&pageSize=100", undefined, undefined, {
      "X-Audit-Token": viewToken,
    })).json;
    // 本路径的审计刻意记 room: null(批量删除跨房间, 没有单一归属), 只能按 target 里的 id 认
    const mine = (logs.rows ?? []).filter(
      (l) => String(l.target ?? "").includes(String(recA)) || String(l.target ?? "").includes(String(recB))
    );
    ok("bulk_delete 写入了审计日志", mine.length >= 3, `条数=${mine.length}/${logs.total}`);
    ok("审计记录了真实操作者", mine.some((l) => l.actor === ALICE), `actor=${mine.map((l) => l.actor).join(",")}`);
    ok("无令牌那次审计标记 actorKnown=false", mine.some((l) => l.actorKnown === false),
      `样例=${JSON.stringify(mine.slice(0, 2).map((l) => ({ a: l.actor, k: l.actorKnown, t: l.target })))}`);
    ok("审计 detail 记录了转发后的上游结果", mine.some((l) => /HTTP \d+/.test(String(l.detail))),
      `detail=${mine.map((l) => l.detail).join(" | ")}`);
  }
} catch (err) {
  ok("用例执行无异常", false, err?.stack?.split("\n").slice(0, 3).join(" | ") ?? String(err));
} finally {
  // 房间里的 bot 收尾(房间本身留给 LiveKit 的 GC, 不主动销毁)
  try { bot.kill(); } catch {}
  try { await pool?.close(); } catch {}
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

// 出席台账「进会即出席」回归 —— 2026-11-11 实发: 5 人入会(含主持人)出席只记 3 人。
// 根因: MeetingParticipant 行原先只由链路A REGISTER(麦克风上行 WS)与转写落库写入,
// 闭麦/不开转写的人整行缺失, 散会合并门单后页面"出席"随之少人。
// 修法: room-state 的 isJoin(带 seed/claimHost, 每个客户端入会必经且已验签)统一
// fire-and-forget 转调 gateway /meeting/participant-upsert 幂等补行。
//
// 本测试的关键姿势: **只调 room-state, 从不连音频 WS** —— �确确是此前会丢人的那类人
// (闭麦入会/不开转写)。断言不连 WS 也在台账里。
//
// 用法(本机栈需在跑: token-service:18890 / gateway:18882 / LiveKit:18880, 且两个容器
// 为本次改动后的构建), 断言直查真库(中继 18434):
//   cd backend/audio-gateway && DB_HOST=127.0.0.1 node tests/test_attendee_upsert.mjs
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "mssql";
import { Room } from "@livekit/rtc-node";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const TS_API = "http://localhost:18890";
const GW_API = "http://localhost:18882";
const LK_WS = "ws://localhost:18880";

for (const f of [path.join(REPO_ROOT, ".env"), path.join(HERE, "..", ".env")]) {
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN ?? "").trim();
if (!INTERNAL_TOKEN) {
  console.error("需要 INTERNAL_TOKEN(仓库根 .env)");
  process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const ROOM = `att-${Date.now()}`;
const HOST = "出席回归主持人";
const P1 = "闭麦人一";
const P2 = "不开转写人二";
const meetingIdsToClean = [];

const mintToken = (identity) => fetch(`${TS_API}/api/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
  body: JSON.stringify({ room: ROOM, identity }),
}).then(async (r) => {
  const j = await r.json().catch(() => ({}));
  if (!j.token) throw new Error(`mint token 失败: ${r.status}`);
  return j.token;
});

async function roomState(token, payload) {
  const r = await fetch(`${TS_API}/api/room-state`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ room: ROOM, ...payload }),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

async function dbRows() {
  const pool = await new sql.ConnectionPool({
    server: "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 18434),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: { encrypt: false, trustServerCertificate: true },
  }).connect();
  try {
    const r = await pool.request()
      .input("m", sql.BigInt, meetingIdsToClean[0])
      .query(`SELECT Participant, DisplayName, LeftAt FROM dbo.Meet_MeetingParticipant
              WHERE MeetingId = @m ORDER BY Participant`);
    return r.recordset;
  } finally {
    await pool.close().catch(() => {});
  }
}

async function cleanup() {
  for (const id of meetingIdsToClean) {
    await fetch(`${GW_API}/meeting/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
      body: JSON.stringify({ meetingIds: [id], actor: HOST, isAdmin: true }),
    }).catch(() => {});
  }
}

try {
  // 主持人真人入会建档(房间由连接创建)
  const tokH = await mintToken(HOST);
  const bot = new Room({ autoDispose: false });
  await bot.connect(LK_WS, tokH);
  const rs1 = await roomState(tokH, { claimHost: HOST });
  const m1 = rs1.json.meetingId;
  if (!Number.isFinite(m1)) throw new Error(`开局失败: ${JSON.stringify(rs1.json).slice(0, 200)}`);
  meetingIdsToClean.push(m1);
  console.log(`场次 meetingId=${m1}\n`);

  console.log("== 核心口径: 只调 room-state(真实入会必经点), 从不连音频 WS ==");
  // P1: 普通成员入会(seed), 等 fire-and-forget 落库
  const tokP1 = await mintToken(P1);
  const r1 = await roomState(tokP1, { seed: {} });
  ok("A1 闭麦成员 room-state 正常返回", r1.status === 200 && Number(r1.json.meetingId) === m1, `HTTP=${r1.status}`);
  await sleep(1500);
  let rows = await dbRows();
  ok("A2 未连音频 WS 的成员也在出席台账", rows.some((x) => x.Participant === P1),
    `行=${rows.map((x) => x.Participant).join("/")}`);
  ok("A3 DisplayName 由验签身份补齐(不再是 null)", rows.find((x) => x.Participant === P1)?.DisplayName === P1);

  // P2: 主持人身份的 room-state(claimHost 分支)同样要记台账 —— 这里用第二房员验证
  const tokP2 = await mintToken(P2);
  await roomState(tokP2, { seed: {} });
  await sleep(1500);
  rows = await dbRows();
  ok("A4 第二位未连 WS 的成员同样入账", rows.some((x) => x.Participant === P2),
    `行=${rows.map((x) => x.Participant).join("/")}`);

  console.log("\n== 幂等与重入 ==");
  await roomState(tokP1, { seed: {} }); // 刷新/重连: 同一人重复 room-state
  await sleep(1500);
  rows = await dbRows();
  ok("B1 重复入会不产生重复行(UNIQUE 幂等)", rows.filter((x) => x.Participant === P1).length === 1,
    `P1 行数=${rows.filter((x) => x.Participant === P1).length}`);
  ok("B2 台账共 3 行(主持人与两位未连 WS 成员)", rows.length === 3,
    `行数=${rows.length}: ${rows.map((x) => x.Participant).join("/")}`);

  console.log("\n== 入参防线 ==");
  const bad = await fetch(`${GW_API}/meeting/participant-upsert`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
    body: JSON.stringify({ meetingId: m1 }),
  });
  ok("C1 缺 participant 被拒(400)", bad.status === 400, `HTTP=${bad.status}`);
  bot.disconnect().catch(() => {});
} catch (e) {
  console.error("测试异常:", e);
  fail++;
} finally {
  await cleanup();
}
console.log(`\n结果: ${pass} passed, ${fail} failed  (房间: ${ROOM})`);
process.exit(fail ? 1 : 0);

// 长静置窗口入会回归: 复刻 2026-11-04 16:48 事故的**真实时间条件** ——
// "会议开了、有内容、之后**好几分钟没人说话**、然后有人新进来"。
//
// 与 test_concurrent_join.mjs 的分工: 那个用例覆盖并发风暴 + 刚过 10s 宽限的窗口;
// 本文件把静置拉长到**超过 300s 重连宽限**(E1=375s, 事故当时静音约 6 分钟), 验证
// _meetingForJoin 的第一道闸(peersAlive>0 无条件续场, 不看时间)真的成立 ——
// 时间窗只在房里确实没人时才会被走到。
//
// E2 同时验证相反端(修复没把"该开新场"判成续场): 全员**真的都离开**超过重连宽限后,
// 再进来的人必须开新场、并成为新房主 —— 这是正确语义, 若被误续回旧场同样是串会。
//
// 用法(本机栈三件套 + LiveKit 需在跑; 全程约 7 分钟, 两组场景并行):
//   cd backend/egress-ctl && node tests/test_idle_then_join.mjs
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  console.error("需要 INTERNAL_TOKEN, 见文件头");
  process.exit(1);
}

const TS0 = Date.now();
const ROOM_E = `ijt-e-${TS0}`; // E1: 有人静音 375s(>重连宽限300s) 后新人入会
const ROOM_F = `ijt-f-${TS0}`; // E2: 全员真离开 315s 后新人入会 = 应当开新场
const HOST = "主持人E";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mintToken(room, identity) {
  const r = await fetch(`${TS_API}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
    body: JSON.stringify({ room, identity }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.token) throw new Error(`mint token 失败 ${room}/${identity}: ${r.status} ${JSON.stringify(j).slice(0, 120)}`);
  return j.token;
}

async function roomStateJoin(room, identity, token) {
  const r = await fetch(`${TS_API}/api/room-state`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ room, ...(identity ? { claimHost: identity } : {}), seed: { asrModel: "sensevoice" } }),
  });
  return { status: r.status, j: await r.json().catch(() => ({})) };
}

const bots = [];
async function joinBot(token) {
  const roomObj = new Room({ autoDispose: false });
  await roomObj.connect(LK_WS, token);
  bots.push(roomObj);
  return roomObj;
}

async function postChat(room, actor, text) {
  const r = await fetch(`${GW_API}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
    body: JSON.stringify({ room, actor, text, actorKnown: true }),
  });
  return r.json().catch(() => ({}));
}

/** 入会一整套: 铸票 -> 进 LiveKit -> room-state claimHost */
async function joiner(room, identity) {
  const tok = await mintToken(room, identity);
  const bot = await joinBot(tok);
  const res = await roomStateJoin(room, identity, tok);
  return { bot, res };
}

async function main() {
  // 开局公共动作: 进人 + 发一条聊天制造"有内容的进行中场次"
  const e1 = await joiner(ROOM_E, HOST);
  const mE = e1.res.j.meetingId;
  const cE = await postChat(ROOM_E, HOST, "开会第一件事");
  ok("E1 开局: host/场次/聊天就绪", e1.res.j.host === HOST && Number.isFinite(mE) && cE.meetingId === mE, `mE=${mE}`);
  const f0 = await joiner(ROOM_F, "主持人F");
  const mF = f0.res.j.meetingId;
  const cF = await postChat(ROOM_F, "主持人F", "F 的第一句话");
  ok("E2 开局: host/场次/聊天就绪", f0.res.j.host === "主持人F" && Number.isFinite(mF) && cF.meetingId === mF, `mF=${mF}`);
  const e1b = await joiner(ROOM_E, "同事二");
  ok("E1 第二人入会(给房内凑够'多人也静音'的形状)", e1b.res.j.host === HOST && e1b.res.j.meetingId === mE, `host=${e1b.res.j.host}`);

  const T0 = Date.now();
  // E2: 全员**真的离开** —— 断开 LiveKit(房间空掉, 与"有人但静音"正好相反)
  await Promise.all([e1b, f0].flatMap((x) => [x.bot.disconnect().catch(() => {})]) );
  console.log(`  (静置中: E=${((Date.now() - T0) / 1000).toFixed(0)}s 已过, E1 需 375s、E2 需 315s)`);

  // E1 静置期间什么都不做(人留在房里, 不聊天不发帧) -> 375s 后新人入会
  const e1Wait = (async () => {
    await sleep(375000 - (Date.now() - T0));
    const late = await joiner(ROOM_E, "晚来者");
    return late;
  })();
  // E2 静置 315s(>重连宽限300s, 且房里确实 0 人) -> 新人入会应开新场
  const e2Wait = (async () => {
    await sleep(315000 - (Date.now() - T0));
    const late = await joiner(ROOM_F, "接盘者");
    return late;
  })();

  const late1 = await e1Wait;
  ok("E1 静音375s(>重连宽限)后入会: 主持人没被顶替(症状1)", late1.res.j.host === HOST, `host=${late1.res.j.host}`);
  ok("E1 静音375s后入会: 仍续在同一场次(症状2)", late1.res.j.meetingId === mE && late1.res.j.freshRound === false, `meetingId=${late1.res.j.meetingId} expect=${mE} freshRound=${late1.res.j.freshRound}`);
  const chE = await fetch(`${GW_API}/chat?meetingId=${mE}`, { headers: { "x-internal-token": INTERNAL_TOKEN } }).then((r) => r.json());
  ok("E1 旧聊天仍在原场次(内容没劈走)", (chE?.items ?? []).length === 1, `items=${(chE?.items ?? []).length}`);

  const late2 = await e2Wait;
  ok("E2 全员离开315s后入会: 正确开新场(freshRound=true)", late2.res.j.freshRound === true && Number.isFinite(late2.res.j.meetingId) && late2.res.j.meetingId !== mF, `meetingId=${late2.res.j.meetingId} 旧=${mF}`);
  ok("E2 新场主持人=接盘者(无人可继承, 先到先得恢复语义)", late2.res.j.host === "接盘者", `host=${late2.res.j.host}`);

  await Promise.all(bots.map((b) => b.disconnect().catch(() => {})));
  console.log(`\n结果: ${pass} passed, ${fail} failed  (房间: ${ROOM_E} / ${ROOM_F}, 全程约 ${((Date.now() - TS0) / 1000 / 60).toFixed(1)} 分钟)`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("测试异常:", e);
  Promise.all(bots.map((b) => b.disconnect().catch(() => {}))).finally(() => process.exit(2));
});

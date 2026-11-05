// 并发入会模拟回归: 一次进来 N 个人会不会出事 —— 针对 2026-11-04 16:48 事故族。
// 三个用户可感症状逐一对应用例:
//   症状1 主持人变人     -> S2/S3: 全员在 LiveKit 在场、会议安静超过 IDLE 宽限后,
//                            新一批人**同时**入会 claimHost, host 必须仍是第一人。
//                            (修复前: LinkA=0 的静音房会被劈新轮, 后进者先到先得)
//   症状2 后进者进了另一会议室 -> S2/S3: 所有并发 room-state 返回的 meetingId 必须与首场同一。
//   症状3 进的会议室有别的会议室的聊天 -> S4: 三间房并行各有聊天, 按场次读取不得互串。
// 对照组 S1: 全新空房第一人 claimHost 应当成为主持人 —— 证明"先到先得"在新房语义
//   未被改坏, 上面三条不是恒真绿。
//
// 为什么用聊天(/chat)而不是转写制造"场次内容": 链路B 的 Fake ASR 只采集不落库
// (index.js emitSegment 刻意只广播/持久化链路A)，链路A 走真实 ASR、对正弦波不保证
// 出字。聊天按 MeetingId 落库、按 meetingId 读取，正是症状3 用户看到的"聊天内容"本体。
//
// 用法(本机栈三件套 + LiveKit 需在跑, 场次/聊天落共享真库):
//   cd backend/egress-ctl && node tests/test_concurrent_join.mjs
// 依赖: @livekit/rtc-node 是本服务直接依赖，其余全部用 Node 内置(fetch/WebSocket 皆不需装包)。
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
  console.error("需要 INTERNAL_TOKEN(铸入会令牌/调 gateway 用), 见文件头");
  process.exit(1);
}

const TS0 = Date.now();
const ROOM_A = `cjt-a-${TS0}`;
const ROOM_B = `cjt-b-${TS0}`;
const ROOM_C = `cjt-c-${TS0}`;
const ROOM_D = `cjt-d-${TS0}`;
const HOST = "魏楚潔"; // 与现网人名无关, 任意非 ASCII 名都行, 用繁体是为了顺带过一遍非 ASCII 链路

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 借内部令牌旁路铸一枚与前端同形的 join token(浏览器视角的请求本身不带内部令牌) */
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

/** 复刻 MeetingRoom 入会时的那一发 room-state(所有人都带 claimHost, 服务端裁决) */
async function roomStateJoin(room, identity, token) {
  const r = await fetch(`${TS_API}/api/room-state`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ room, claimHost: identity, seed: { asrModel: "sensevoice" } }),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}

const bots = [];
/** 让一个"真人"进 LiveKit 房(rtc-node, 不发媒体, 只为 listParticipants 提供在场证据) */
async function joinBot(room, identity, token) {
  const roomObj = new Room({ autoDispose: false });
  await roomObj.connect(LK_WS, token);
  bots.push(roomObj);
}

/** 发一条会中聊天(等价前端"结束前发的消息"): 落库并带回它绑到的 meetingId */
async function postChat(room, actor, text) {
  const r = await fetch(`${GW_API}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
    body: JSON.stringify({ room, actor, text, actorKnown: true }),
  });
  return { status: r.status, j: await r.json().catch(() => ({})) };
}

/** 按场次回看聊天(历史页读法 —— 症状3 的检查面就是这里) */
async function listChat(meetingId) {
  const r = await fetch(`${GW_API}/chat?meetingId=${meetingId}`, {
    headers: { "x-internal-token": INTERNAL_TOKEN },
  });
  return r.json().catch(() => ({}));
}

async function transcript(room) {
  const r = await fetch(`${GW_API}/transcript?room=${encodeURIComponent(room)}`, {
    headers: { "x-internal-token": INTERNAL_TOKEN },
  });
  return r.json();
}

// 房间当前场次的权威口径: gateway 台账里该房 StartedAt 最新的一行。
// 作为 room-state 响应(meetingId/freshRound)之外的独立交叉校验。
async function currentMeetingId(room) {
  const t = await transcript(room);
  return t?.meeting?.id ?? null;
}

/** 并发入会 N 人: 铸票 -> 全部进 LiveKit -> 同时打 room-state(复刻"一次进来 N 多个") */
async function burst(room, names) {
  const toks = await Promise.all(names.map((n) => mintToken(room, n)));
  await Promise.all(names.map((n, i) => joinBot(room, n, toks[i])));
  return Promise.all(names.map((n, i) => roomStateJoin(room, n, toks[i])));
}

const actors = (chat) => new Set((chat?.items ?? []).map((x) => x.actor));

async function main() {
  // ---- S1 对照组: 全新房第一人 claimHost 应当上位(先到先得在新房仍是语义) ----
  {
    const tok = await mintToken(ROOM_C, "新房主");
    await joinBot(ROOM_C, "新房主", tok);
    const { status, j } = await roomStateJoin(ROOM_C, "新房主", tok);
    ok("S1 空房第一人 claimHost -> host=自己", status === 200 && j.host === "新房主", `status=${status} host=${j.host}`);
    ok("S1 空房第一人确实开了新轮(freshRound=true，证明该字段不是恒假)", j.freshRound === true, `freshRound=${j.freshRound}`);
  }

  // ---- S2 A 房开局: 主持人 + 6 人并发入会(房里有 7 个真人) ----
  const hostTok = await mintToken(ROOM_A, HOST);
  await joinBot(ROOM_A, HOST, hostTok);
  const r0 = await roomStateJoin(ROOM_A, HOST, hostTok);
  const m1 = r0.j.meetingId;
  ok("S2 主持人开局拿到 meetingId", r0.status === 200 && Number.isFinite(m1), `meetingId=${m1} host=${r0.j.host}`);
  const c0 = await postChat(ROOM_A, HOST, "开场：宣布会议开始");
  ok("S2 首场聊天落库并绑回同一场次(制造\"有内容\"的状态)", c0.j.ok === true && c0.j.meetingId === m1, `chat meetingId=${c0.j.meetingId} expect=${m1}`);

  const first6 = await burst(ROOM_A, Array.from({ length: 6 }, (_, i) => `成员${i + 1}`));
  ok("S2 并发 6 人入会后 host 仍=主持人(症状1)", first6.every((r) => r.j.host === HOST), first6.map((r) => r.j.host).join(","));
  ok("S2 并发 6 人 meetingId 与首场同一(症状2)", first6.every((r) => r.j.meetingId === m1), first6.map((r) => r.j.meetingId).join(","));
  ok("S2 并发 6 人无人触发新轮(freshRound)", first6.every((r) => r.j.freshRound === false), first6.map((r) => r.j.freshRound).join(","));

  // ---- S3 事故复刻窗口: 全员静音超过 IDLE(10s) 后, 再并发进 6 人 ----
  // 16:48 的触发条件正是"有内容的场次 + 静置超宽限 + 新入会者", 修复前这一步会劈出
  // 新轮且第一个到达的 claimHost 请求当场成为新房主(6 发并发甚至可能劈出多个轮)。
  await sleep(13000);
  const wave2 = await burst(ROOM_A, Array.from({ length: 6 }, (_, i) => `晚到${i + 1}`));
  const hosts2 = [...new Set(wave2.map((r) => r.j.host))];
  ok("S3 静置后并发 6 人: 主持人没有被顶替(症状1)", hosts2.length === 1 && hosts2[0] === HOST, `hosts=${hosts2.join(",")}`);
  ok("S3 静置后并发 6 人: 没有人被分进新场次(症状2)", wave2.every((r) => r.j.meetingId === m1), `ids=${[...new Set(wave2.map((r) => r.j.meetingId))].join(",")}`);
  ok("S3 静置后并发 6 人: 无人触发新轮(freshRound)", wave2.every((r) => r.j.freshRound === false), wave2.map((r) => r.j.freshRound).join(","));
  const mNow = await currentMeetingId(ROOM_A);
  ok("S3 gateway 台账当前场次仍=首场(交叉校验)", mNow === m1, `ledger=${mNow} expect=${m1}`);
  const chat1 = await listChat(m1);
  ok("S3 开场聊天仍在首场(内容没被劈走)", (chat1?.items ?? []).length === 1, `items=${(chat1?.items ?? []).length}`);

  // ---- S4 三房并行: 各自的聊天不得互串(症状3) ----
  const tokB = await mintToken(ROOM_B, "B房主");
  await joinBot(ROOM_B, "B房主", tokB);
  const rB = await roomStateJoin(ROOM_B, "B房主", tokB);
  const tokD = await mintToken(ROOM_D, "D房主");
  await joinBot(ROOM_D, "D房主", tokD);
  const rD = await roomStateJoin(ROOM_D, "D房主", tokD);
  const mB = rB.j.meetingId, mD = rD.j.meetingId;
  const cB = await postChat(ROOM_B, "B房主", "B房的机密讨论");
  const cD = await postChat(ROOM_D, "D房主", "D房的预算数字");
  ok("S4 三房场次互不相同", Number.isFinite(m1) && Number.isFinite(mB) && Number.isFinite(mD) && m1 !== mB && mB !== mD && m1 !== mD, `A=${m1} B=${mB} D=${mD}`);
  ok("S4 B 房聊天绑回 B 自己的场次", cB.j.ok === true && cB.j.meetingId === mB, `got=${cB.j.meetingId}`);
  ok("S4 D 房聊天绑回 D 自己的场次", cD.j.ok === true && cD.j.meetingId === mD, `got=${cD.j.meetingId}`);
  const [chB, chD, chA] = await Promise.all([listChat(mB), listChat(mD), listChat(m1)]);
  ok("S4 B 房场次里只有 B 房的人(症状3)", chB.roomName === ROOM_B && actors(chB).size === 1 && actors(chB).has("B房主"), `room=${chB.roomName} actors=[${[...actors(chB)]}]`);
  ok("S4 D 房场次里只有 D 房的人(症状3)", chD.roomName === ROOM_D && actors(chD).size === 1 && actors(chD).has("D房主"), `room=${chD.roomName} actors=[${[...actors(chD)]}]`);
  ok("S4 A 房场次里没有 B/D 房的聊天(症状3)", ![...actors(chB), ...actors(chD)].some((a) => actors(chA).has(a)) && chA.roomName === ROOM_A, `room=${chA.roomName} actors=[${[...actors(chA)]}]`);

  // ---- S5 迟到的第二波聊天(漏洞A形状): 距上一波活动超过 IDLE 宽限后, 13 人仍在线,
  // 聊天必须续回 m1 而不是劈出新场。走 token-service /api/chat(生产入口, 带真人计数)。
  const c3tok = await mintToken(ROOM_A, HOST);
  const c3 = await fetch(`${TS_API}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${c3tok}` },
    body: JSON.stringify({ room: ROOM_A, text: "迟到二十多秒的补充发言" }),
  });
  await sleep(1200); // /api/chat 是 202 旁路落库, 等一下再回读
  const ch1b = await listChat(m1);
  ok("S5 超宽限后的聊天仍续回原场次(漏洞A回归)", c3.status === 202 && (ch1b?.items ?? []).length === 2 && (await currentMeetingId(ROOM_A)) === m1, `items=${ch1b?.items?.length} 最新场=${await currentMeetingId(ROOM_A)} 期望=${m1}`);

  // ---- 收尾: 断开全部 bot(房间按 empty_timeout 自然回收) ----
  await Promise.all(bots.map((b) => b.disconnect().catch(() => {})));
  console.log(`\n结果: ${pass} passed, ${fail} failed  (房间: ${ROOM_A} / ${ROOM_B} / ${ROOM_C} / ${ROOM_D})`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("测试异常:", e);
  Promise.all(bots.map((b) => b.disconnect().catch(() => {}))).finally(() => process.exit(2));
});

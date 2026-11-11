// 多人会议「邀请 → 加入 → 同场/劈场 → 主持人归属」全链路回归。
// 2026-11-11 用户实测四类症状(本文件按此编排, 每组用例标注对应症状):
//   ① 直接加入 —— 正常路径, 固化为回归基线
//   ② 有人进入"独立会议"却能看到原房间的对话记录 —— 跨场聊天串场
//   ③ 有人进入"独立会议"后, 后续加入者进了这个人的会议室 —— 开轮/续场裁决时序
//   ④ 过了一段时间, ②中的人直接成为原会议室的"创建人" —— 主持人台账与 claim 仲裁
//
// 覆盖手段:
//   A 组走 /api/token 的真实准入闸门(除建档外不带内部令牌); 凭证与服务端
//   issueInvite 同格式自签。建档依赖 rtc-node 真连一次 —— 台账"查无此房"时受邀人
//   连换票都会被拒(admissionOfJoin 的开局权收归邀请人本人, 症状④的源场景), 这条
//   语义同样被 A6 钉住。
//   B/C/D 组用 rtc-node 真人入会 + room-state(claimHost/seed) 生产入口, 与
//   test_chat_continuity 同款姿势: mint join token 时带内部令牌旁路准入, 是为了
//   单独锤「场次归属/主持人归属」而不与 A 组的准入语义搅在一起。
//   room-state 只有带 seed 或 claimHost 才算"入会请求"(isJoin), 才触发开轮裁决 ——
//   普通成员入会时前端带 seed, 主持人(首位/重连)带 claimHost, 与生产一致。
//
// 用法(本机栈需在跑: token-service:18890 / gateway:18882 / LiveKit:18880):
//   cd backend/egress-ctl && node tests/test_multiplayer_invite_flow.mjs
// 真库口径经 gateway 落库, 无需直连 SQL; 全部测试数据用 /meeting/delete 级联清理。
import { readFileSync, existsSync } from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Room } from "@livekit/rtc-node";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const TS_API = "http://localhost:18890";
const GW_API = "http://localhost:18882";
const LK_WS = "ws://localhost:18880";
// LiveUntil = 最后活动 + MEETING_IDLE_GRACE_MS(默认 10s); 等过宽限即"劈场"窗口。
// 主持人离会另有 8s 防抖(HOST_LEFT_CONFIRM_MS), B4 的 5s 闪断刻意落在防抖+宽限双窗口内。
const IDLE_GRACE_MS = 10_000;

for (const f of [path.join(REPO_ROOT, ".env"), path.join(HERE, "..", ".env")]) {
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN ?? "").trim();
if (!INTERNAL_TOKEN) {
  console.error("需要 INTERNAL_TOKEN(仓库根 .env), 见文件头");
  process.exit(1);
}
const API_SECRET = (process.env.LIVEKIT_API_SECRET ?? "").trim() || "devsecret_please_change_in_production";
const INVITE_SECRET = (process.env.INVITE_SECRET ?? "").trim() || API_SECRET;

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TS = Date.now();
const ROOM = `mif-${TS}`;       // B/C/D 组真入会主房间
const ROOM_A = `mifa-${TS}`;    // A 组已建档房间(主持人甲先开局)
const ROOM_C = `mifc-${TS}`;    // A6 从未开局的房间(症状④源场景)
const HOST = "主持人甲";
const GUEST = "受邀人乙";
const LATE = "晚到人丙";
const NEWER = "重开局者丁";

const createdMeetingIds = []; // 清理清单

/** 与服务端 issueInvite 同格式的邀请凭证自签(测试侧密钥口径见文件头) */
function mintInvite(room, { inviter = HOST, ttlSec = 600, secret = INVITE_SECRET, sig } = {}) {
  const payload = Buffer.from(JSON.stringify({
    r: room,
    i: inviter,
    e: Math.floor(Date.now() / 1000) + ttlSec,
    n: randomBytes(8).toString("hex"),
  })).toString("base64url");
  return `${payload}.${sig ?? createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

/** 走 /api/token 真实准入闸门兑换 join token(可选带内部令牌旁路准入) */
async function exchangeToken(room, identity, invite, { internal = false } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (internal) headers["x-internal-token"] = INTERNAL_TOKEN;
  const r = await fetch(`${TS_API}/api/token`, {
    method: "POST",
    headers,
    body: JSON.stringify({ room, identity, ...(invite ? { invite } : {}) }),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const mintToken = (room, identity) => exchangeToken(room, identity, null, { internal: true })
  .then((r) => { if (!r.json.token) throw new Error(`mint token 失败: ${r.status}`); return r.json.token; });

/** room-state 生产入口: claimHost/seed 决定 isJoin(是否触发开轮裁决)。返回原始 JSON。 */
async function roomState(token, room, { claimHost, seed } = {}) {
  const r = await fetch(`${TS_API}/api/room-state`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      room,
      ...(claimHost ? { claimHost } : {}),
      ...(seed ? { seed } : {}),
    }),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

/** 真连一次 LiveKit 并以主持人身份建档(不开转写不发言, 纯为台账立行) */
async function openRound(room, host) {
  const tok = await mintToken(room, host);
  const bot = new Room({ autoDispose: false });
  await bot.connect(LK_WS, tok);
  const rs = await roomState(tok, room, { claimHost: host });
  if (!Number.isFinite(rs.json.meetingId)) throw new Error(`建档失败: ${JSON.stringify(rs.json).slice(0, 200)}`);
  createdMeetingIds.push(rs.json.meetingId);
  return { tok, bot, meetingId: rs.json.meetingId };
}

async function chat(token, room, text) {
  const r = await fetch(`${TS_API}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ room, text }),
  });
  if (r.status !== 202) throw new Error(`/api/chat 预期 202, 实得 ${r.status}`);
}

const gwGet = (p) => fetch(`${GW_API}${p}`, { headers: { "x-internal-token": INTERNAL_TOKEN } })
  .then((r) => r.json().catch(() => ({})));
const listChat = (meetingId) => gwGet(`/chat?meetingId=${meetingId}`).then((j) => j?.items ?? []);

/** 全量历史行里找本房间的场次(带 Host) */
async function meetingRow(meetingId) {
  const j = await gwGet("/meetings");
  return (j?.meetings ?? []).find((m) => Number(m.id) === Number(meetingId)) ?? null;
}

async function cleanup() {
  for (const id of [...new Set(createdMeetingIds)]) {
    const row = await meetingRow(id);
    await fetch(`${GW_API}/meeting/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
      body: JSON.stringify({ meetingIds: [id], actor: row?.host ?? HOST, isAdmin: true }),
    }).catch(() => {});
  }
}

// ================= A. 邀请凭证四态(链接/站内信共用同一 verifyInvite) =================
async function phaseA() {
  console.log("\n== A. 邀请凭证四态(症状①的前置: 受邀人要换得出票) ==");

  // 症状④的源场景先行: 台账"查无此房"(从未开局)时, 受邀人不得替主持人开局
  {
    const r = await exchangeToken(ROOM_C, GUEST, mintInvite(ROOM_C));
    ok("A6 会议从未开局 → 受邀人换票被拒(不能替主持人开新场)",
      r.status === 403 && /请等主持人/.test(r.json.error ?? ""), `HTTP=${r.status} ${r.json.error ?? ""}`);
  }

  // 主持人甲先把 ROOM_A 建档(A1-A5 的前提: 台账有行)
  await openRound(ROOM_A, HOST);

  {
    const r = await exchangeToken(ROOM_A, GUEST, mintInvite(ROOM_A));
    ok("A1 有效邀请(链接场景)受邀人换出 join token", r.status === 200 && Boolean(r.json.token), `HTTP=${r.status}`);
  }
  {
    const r = await exchangeToken(ROOM_A, GUEST, mintInvite(ROOM_A, { ttlSec: -5 }));
    ok("A2 过期邀请被拒", r.status === 403, `HTTP=${r.status}`);
  }
  {
    // 凭证绑房: room 字段(r)与兑换目标不一致等同没有凭证 —— 拿 A 房的票进 B 房是典型误发/钓鱼面
    const r = await exchangeToken(`mifb-${TS}`, GUEST, mintInvite(ROOM_A));
    ok("A3 跨房邀请被拒(凭证绑房)", r.status === 403, `HTTP=${r.status}`);
  }
  {
    const good = mintInvite(ROOM_A);
    const r = await exchangeToken(ROOM_A, GUEST, `${good.slice(0, -2)}xx`);
    ok("A4 篡改签名被拒", r.status === 403, `HTTP=${r.status}`);
  }
  {
    // 站内信场景: 通知正文里拼的入会链接中的 invite 必须能独立换票
    const invite = mintInvite(ROOM_A);
    const joinUrl = `http://meeting.example/meeting?room=${encodeURIComponent(ROOM_A)}&invite=${encodeURIComponent(invite)}`;
    const w = await fetch(`${GW_API}/notifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
      body: JSON.stringify({ rows: [{
        recipient: GUEST, recipientEmployeeId: null, type: "meeting_invited",
        code: ROOM_A, title: ROOM_A, actor: HOST, detail: joinUrl,
      }] }),
    });
    ok("A5a 邀请通知落 Meet_Notification", w.ok, `HTTP=${w.status}`);
    const inbox = await gwGet(`/notifications?viewer=${encodeURIComponent(GUEST)}&limit=20`);
    const hit = (inbox?.items ?? inbox ?? []).find((n) => n.type === "meeting_invited" && n.code === ROOM_A);
    ok("A5b 收件人消息中心能读到该邀请", Boolean(hit), hit ? "" : "(未查到 meeting_invited 行)");
    const fromUrl = new URL(hit?.detail ?? "http://x/?invite=");
    const r = await exchangeToken(ROOM_A, GUEST, fromUrl.searchParams.get("invite"));
    ok("A5c 通知内链接的 invite 换票成功(站内信全链路)", r.status === 200 && Boolean(r.json.token), `HTTP=${r.status}`);
  }
}

// ============ B. 开局与加入时序(症状①③) / C. 跨场隔离(症状②) / D. 主持人台账(症状④) ============
async function phaseBCD() {
  console.log("\n== B. 开局与加入时序 ==");
  // B1 开局: 主持人 claimHost 建场
  const tokH = await mintToken(ROOM, HOST);
  const botH = new Room({ autoDispose: false });
  await botH.connect(LK_WS, tokH);
  const rs1 = await roomState(tokH, ROOM, { claimHost: HOST });
  const m1 = rs1.json.meetingId;
  ok("B1 开局建场且 claim 生效", rs1.status === 200 && Number.isFinite(m1) && rs1.json.host === HOST,
    `meetingId=${m1} host=${rs1.json.host}`);
  createdMeetingIds.push(m1);
  const row1 = await meetingRow(m1);
  ok("B1b 召集人落库 Meeting.Host=主持人甲", row1?.host === HOST, `Host=${row1?.host}`);

  // B2 症状①: 会中(宽限内)第二人直接加入 → 必须续同一场
  const tokP = await mintToken(ROOM, GUEST);
  const botP = new Room({ autoDispose: false });
  await botP.connect(LK_WS, tokP);
  const rs2 = await roomState(tokP, ROOM, { seed: {} });
  ok("B2 会中第二人加入 → 续同一场(症状①)", rs2.json.meetingId === m1 && rs2.json.freshRound === false,
    `meetingId=${rs2.json.meetingId} freshRound=${rs2.json.freshRound}`);

  // B3 症状④·顶替方向: 晚到者用自己的身份 claim 冒认主持人 → 被台账拒绝。
  // (若替别人声明 claimHost, 服务端另有"只能以本人身份声明"403 一道闸, 与本用例互补)
  const tokL = await mintToken(ROOM, LATE);
  const rs3 = await roomState(tokL, ROOM, { claimHost: LATE });
  ok("B3 晚到者 claimHost 顶替被拒, 主持人仍是甲", rs3.json.host === HOST,
    `host=${rs3.json.host}(声明者=${LATE})`);

  // 聊天两条落旧场(供 C 组做隔离断言)
  await chat(tokH, ROOM, "旧场消息1(甲)");
  await chat(tokP, ROOM, "旧场消息2(乙)");
  await sleep(1200);
  const oldCnt = (await listChat(m1)).length;
  ok("B3b 旧场聊天两条落位", oldCnt === 2, `条数=${oldCnt}`);

  // B4 症状①衍生: 主持人闪断(5s < 离会防抖8s 且 < 宽限10s)重连 → 续回同一场, host 不变
  await botH.disconnect();
  await sleep(5000);
  const tokH2 = await mintToken(ROOM, HOST);
  await botH.connect(LK_WS, tokH2);
  const rs4 = await roomState(tokH2, ROOM, { claimHost: HOST });
  ok("B4 主持人闪断5s重连 → 续回同一场", rs4.json.meetingId === m1 && rs4.json.freshRound === false,
    `meetingId=${rs4.json.meetingId} freshRound=${rs4.json.freshRound}`);
  ok("B4b 重连后 host 仍是甲", rs4.json.host === HOST, `host=${rs4.json.host}`);

  // B5 症状③: 全员离开超过宽限 → 后来者开的是"独立会议"(freshRound), 不是混进旧场
  await botH.disconnect();
  await botP.disconnect();
  await sleep(IDLE_GRACE_MS + 3000); // 13s > 宽限10s; > 防抖8s(旧场会被落定结束)
  const tokX = await mintToken(ROOM, NEWER);
  const botX = new Room({ autoDispose: false });
  await botX.connect(LK_WS, tokX);
  const rs5 = await roomState(tokX, ROOM, { seed: {} }); // 普通成员姿势入会(不带 claim)
  const m2 = rs5.json.meetingId;
  ok("B5 超宽限后来者 → 开新场(独立会议, 症状③语义)",
    Number.isFinite(m2) && m2 !== m1 && rs5.json.freshRound === true,
    `新场=${m2} 旧场=${m1} freshRound=${rs5.json.freshRound}`);
  createdMeetingIds.push(m2);

  console.log("\n== C. 跨场隔离(症状②: 独立会议不许看到原房间对话) ==");
  const freshCnt = (await listChat(m2)).length;
  ok("C1 新场读不到旧场聊天(串场回归)", freshCnt === 0, `新场条数=${freshCnt}`);
  await chat(tokX, ROOM, "新场消息(丁)");
  await sleep(1200);
  const c2new = (await listChat(m2)).length;
  const c2old = (await listChat(m1)).length;
  ok("C2 新场聊天归新场", c2new === 1, `新场条数=${c2new}`);
  ok("C2b 旧场聊天不被并入新场(旧场保持2条)", c2old === 2, `旧场条数=${c2old}`);

  console.log("\n== D. 主持人台账(症状④: 别人不能静悄悄变成创建人) ==");
  // D1 开轮后新场行 Host 还是 NULL, 台账(getRoomHost 跳过 NULL 往前查)必须仍指向甲 —— 防冒认
  const nr = await fetch(`${GW_API}/meeting/new-round`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
    body: JSON.stringify({ room: ROOM, peersLive: 1 }),
  }).then((r) => r.json().catch(() => ({})));
  ok("D1 开轮后房间台账仍指向原主持人甲(防冒认)", nr.roomHost?.host === HOST,
    `roomHost=${JSON.stringify(nr.roomHost)}`);
  // D2 症状④主体: 新场里晚到者丁 claim → 台账有主(甲) → 拒绝顶替
  const rs6 = await roomState(tokX, ROOM, { claimHost: NEWER });
  ok("D2 新场里他人 claimHost 被拒(房间主人仍是甲)", rs6.json.host === HOST,
    `host=${rs6.json.host}(声明者=${NEWER})`);
  // 修复后语义: 顶替被拒的同一请求收尾会把权威召集人幂等补进本轮台账(WHERE Host IS NULL),
  // 否则主人本人稍后 claim 会因 meta.host 已修回而跳过落库, 新场"召集人"永远空列
  await sleep(1500); // 落库是 fire-and-forget 投递, 略等再验台账
  const row2 = await meetingRow(m2);
  const row1b = await meetingRow(m1);
  ok("D2b 顶替被拒的同时, 权威召集人甲被幂等补进新场台账", row2?.host === HOST, `新场Host=${row2?.host}`);
  ok("D2c 旧场 Meeting.Host 仍是甲(幂等闸门不被新轮冲掉)", row1b?.host === HOST, `旧场Host=${row1b?.host}`);
  // D3 原主持人回来 → 台账认他 → claim 成功且落到**当前场**
  const tokH3 = await mintToken(ROOM, HOST);
  await botH.connect(LK_WS, tokH3);
  const rs7 = await roomState(tokH3, ROOM, { claimHost: HOST });
  ok("D3 原主持人甲在新场 claim 成功", rs7.json.host === HOST, `host=${rs7.json.host}`);
  await sleep(1500); // 召集人落库是 fire-and-forget 投递, 略等再验台账
  const row2b = await meetingRow(m2);
  ok("D3b 新场 Meeting.Host 落为甲(幂等闸门放行首次)", row2b?.host === HOST, `新场Host=${row2b?.host}`);
  await botH.disconnect();
  await botX.disconnect();
}

try {
  await phaseA();
  await phaseBCD();
} catch (e) {
  console.error("测试异常:", e);
  await cleanup();
  process.exit(2);
}
console.log(`\n结果: ${pass} passed, ${fail} failed  (房间: ${ROOM} / ${ROOM_A} / ${ROOM_C})`);
await cleanup();
process.exit(fail ? 1 : 0);

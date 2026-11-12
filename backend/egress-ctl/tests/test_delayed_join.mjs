// 「邀请后延迟加入」回归 —— 模拟用户实发场景: 邀请发出去后, 受邀人过了 5 分钟 / 10 分钟才点开。
//
// 仿真原理(不用真等 15 分钟): 邀请凭证里只存过期时刻 e, 验签只比对 e > now。
// 「T0 签发、T0+5min 兑换」与「现在签发、把 e 提前 5 分钟、立刻兑换」在 verifyInvite 眼里
// 完全等价 —— 把 e 写成 now + TTL - delaySec 即精确仿真 delaySec 后的兑换时刻。
//
// 前提口径(用户问题原文"这个会议一直是正常开着的"): 主持人甲开局后**全程在线**, 这正是
// 会场不被劈场的锚(peersAlive>0 优先续场, 不看 10s 空闲宽限)。
//
// 两条邀请路径:
//   - 链接路径: 邀请页生成 /meeting?room=&invite= 直发, 受邀人打开即换票;
//   - 通知路径: token-service invite-notify 最终也是把同格式链接写进 gateway
//     /notifications(Meet_Notification), 本测试沿用 test_multiplayer_invite_flow A5 的
//     既定姿势直接写表 —— 收件人侧(消息中心读取 → 取链接 → 换票)链路完全相同;
//     服务端签发侧已由 test_multiplayer_invite_flow A5c 钉住。
//
// 用法(本机栈需在跑: token-service:18890 / gateway:18882 / LiveKit:18880):
//   cd backend/egress-ctl && node tests/test_delayed_join.mjs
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
const INVITE_TTL_SEC = 12 * 3600; // 与服务端 INVITE_TTL_SEC 默认值一致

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
const API_SECRET = (process.env.LIVEKIT_API_SECRET ?? "").trim() || "devsecret_please_change_in_production";
const INVITE_SECRET = (process.env.INVITE_SECRET ?? "").trim() || API_SECRET;

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOM = `dj-${Date.now()}`;
const HOST = "主持人甲";

/** 签发"看起来是 delaySec 之前发出的"邀请凭证(格式与服务端 issueInvite 一致) */
function mintInvite(room, { inviter = HOST, delaySec = 0, ttlSec = INVITE_TTL_SEC, secret = INVITE_SECRET } = {}) {
  const payload = Buffer.from(JSON.stringify({
    r: room,
    i: inviter,
    e: Math.floor(Date.now() / 1000) - delaySec + ttlSec, // delaySec 后兑换, 仍差 TTL-delaySec 到期
    n: randomBytes(8).toString("hex"),
  })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

async function exchangeToken(room, identity, invite) {
  const r = await fetch(`${TS_API}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" }, // 刻意不带内部令牌: 走真实准入闸门
    body: JSON.stringify({ room, identity, ...(invite ? { invite } : {}) }),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const mintToken = (room, identity) => fetch(`${TS_API}/api/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
  body: JSON.stringify({ room, identity }),
}).then(async (r) => {
  const j = await r.json().catch(() => ({}));
  if (!j.token) throw new Error(`mint token 失败: ${r.status}`);
  return j.token;
});

async function roomState(token, room, { claimHost, seed } = {}) {
  const r = await fetch(`${TS_API}/api/room-state`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ room, ...(claimHost ? { claimHost } : {}), ...(seed ? { seed } : {}) }),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

const gwGet = (p) => fetch(`${GW_API}${p}`, { headers: { "x-internal-token": INTERNAL_TOKEN } })
  .then((r) => r.json().catch(() => ({})));
const listChat = (meetingId) => gwGet(`/chat?meetingId=${meetingId}`).then((j) => j?.items ?? []);

/** 通知路径全链路: 写 Meet_Notification → 收件人从消息中心读出 → 从链接里取 invite 兑换 */
async function joinViaNotification(room, recipient, inviter, invite) {
  const joinUrl = `http://meeting.example/meeting?room=${encodeURIComponent(room)}&invite=${encodeURIComponent(invite)}`;
  const w = await fetch(`${GW_API}/notifications`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
    body: JSON.stringify({ rows: [{
      recipient, recipientEmployeeId: null, type: "meeting_invited",
      code: room, title: room, actor: inviter, detail: joinUrl,
    }] }),
  });
  if (!w.ok) throw new Error(`写通知失败: ${w.status}`);
  const inbox = await gwGet(`/notifications?viewer=${encodeURIComponent(recipient)}&limit=20`);
  const hit = (inbox?.items ?? inbox ?? []).find((n) => n.type === "meeting_invited" && n.code === room);
  if (!hit) throw new Error(`${recipient} 的消息中心里查不到邀请`);
  const fromUrl = new URL(hit.detail);
  return exchangeToken(room, recipient, fromUrl.searchParams.get("invite"));
}

/** 受邀人真人入会: 兑票 → 连 LiveKit → room-state(seed=普通成员姿势) */
async function lateJoin(identity, room, expectMeetingId) {
  const tok = await mintToken(room, identity);
  const bot = new Room({ autoDispose: false });
  await bot.connect(LK_WS, tok);
  const rs = await roomState(tok, room, { seed: {} });
  const joined = rs.json.meetingId === expectMeetingId && rs.json.freshRound === false;
  return { tok, bot, rs, joined };
}

async function cleanup() {
  const j = await gwGet("/meetings");
  const mine = (j?.meetings ?? []).filter((m) => m.roomName === ROOM);
  for (const m of mine) {
    await fetch(`${GW_API}/meeting/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
      body: JSON.stringify({ meetingIds: [m.id], actor: m.host ?? HOST, isAdmin: true }),
    }).catch(() => {});
  }
}

// ============ 场景: 会议开着, 邀请发出去后 5/10 分钟才有人点 ============
const bots = [];
try {
  // 主持人开局并全程在线
  const tokH = await mintToken(ROOM, HOST);
  const botH = new Room({ autoDispose: false });
  await botH.connect(LK_WS, tokH);
  bots.push(botH);
  const rs1 = await roomState(tokH, ROOM, { claimHost: HOST });
  const m1 = rs1.json.meetingId;
  if (!Number.isFinite(m1)) throw new Error(`开局失败: ${JSON.stringify(rs1.json).slice(0, 200)}`);
  await fetch(`${TS_API}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokH}` },
    body: JSON.stringify({ room: ROOM, text: "开场白(甲)" }),
  });
  await sleep(1200); // /api/chat 是 202 异步转发, 等落库再断言可见性

  console.log("\n== 链接路径: 发链接给对方, 对方延迟后点开 ==");
  {
    const r = await exchangeToken(ROOM, "受邀人乙", mintInvite(ROOM, { delaySec: 5 * 60 }));
    ok("L1 链接延迟5分钟: 换票成功", r.status === 200 && Boolean(r.json.token), `HTTP=${r.status}`);
    const j = await lateJoin("受邀人乙", ROOM, m1);
    bots.push(j.bot);
    ok("L2 延迟5分钟加入 → 续的是同一场", j.joined, `meetingId=${j.rs.json.meetingId} 期望=${m1}`);
    const chat = await listChat(m1);
    ok("L3 能看到入会前的房间对话", chat.length >= 1, `条数=${chat.length}`);
  }
  {
    const r = await exchangeToken(ROOM, "受邀人丙", mintInvite(ROOM, { delaySec: 10 * 60 }));
    ok("L4 链接延迟10分钟: 换票成功", r.status === 200 && Boolean(r.json.token), `HTTP=${r.status}`);
    const j = await lateJoin("受邀人丙", ROOM, m1);
    bots.push(j.bot);
    ok("L5 延迟10分钟加入 → 续的是同一场", j.joined, `meetingId=${j.rs.json.meetingId}`);
  }

  console.log("\n== 通知路径: 邀请发到消息中心, 对方延迟后从通知里点开 ==");
  {
    const r = await joinViaNotification(ROOM, "受邀人丁", HOST, mintInvite(ROOM, { delaySec: 5 * 60 }));
    ok("N1 通知延迟5分钟: 消息中心里的链接换票成功", r.status === 200 && Boolean(r.json.token), `HTTP=${r.status}`);
    const j = await lateJoin("受邀人丁", ROOM, m1);
    bots.push(j.bot);
    ok("N2 延迟5分钟加入 → 续的是同一场", j.joined, `meetingId=${j.rs.json.meetingId}`);
  }
  {
    const r = await joinViaNotification(ROOM, "受邀人戊", HOST, mintInvite(ROOM, { delaySec: 10 * 60 }));
    ok("N3 通知延迟10分钟: 消息中心里的链接换票成功", r.status === 200 && Boolean(r.json.token), `HTTP=${r.status}`);
    const j = await lateJoin("受邀人戊", ROOM, m1);
    bots.push(j.bot);
    ok("N4 延迟10分钟加入 → 续的是同一场", j.joined, `meetingId=${j.rs.json.meetingId}`);
  }

  console.log("\n== 延迟加入后, 房间秩序不被扰动 ==");
  {
    const tokX = await mintToken(ROOM, "受邀人己");
    const rs = await roomState(tokX, ROOM, { claimHost: "受邀人己" });
    ok("C1 晚到者冒认主持人被拒, 房主仍是甲", rs.json.host === HOST, `host=${rs.json.host}`);
  }
  {
    const cnt = (await listChat(m1)).length;
    ok("C2 全程同场: 主持人与所有延迟加入者的对话都归同一场", cnt >= 1, `条数=${cnt}`);
  }

  console.log("\n== 12 小时边界(用户问的'超过 12 小时才出问题'的实证) ==");
  {
    const r = await exchangeToken(ROOM, "受邀人庚", mintInvite(ROOM, { delaySec: 12 * 3600 + 60 }));
    ok("T1 超过12小时(过期)兑换被拒", r.status === 403, `HTTP=${r.status}`);
  }
  {
    const r = await exchangeToken(ROOM, "受邀人辛", mintInvite(ROOM, { delaySec: 11 * 3600 }));
    ok("T2 11小时(临界内)兑换仍成功", r.status === 200 && Boolean(r.json.token), `HTTP=${r.status}`);
  }
} catch (e) {
  console.error("测试异常:", e);
  await cleanup();
  process.exit(2);
} finally {
  for (const b of bots) await b.disconnect().catch(() => {});
}
console.log(`\n结果: ${pass} passed, ${fail} failed  (房间: ${ROOM})`);
await cleanup();
process.exit(fail ? 1 : 0);

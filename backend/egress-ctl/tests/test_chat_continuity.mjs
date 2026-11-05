// 聊天连续性回归: 转写关闭、房内只有 LiveKit 真人(链路A 恒 0)时, 两条聊天间隔超过
// IDLE 宽限(10s)仍必须落在**同一场次** —— 2026-11-05 审计发现的"漏洞A"固化用例。
// 修复前: gateway /chat 的"房内活人"只看链路A, 纯聊天会里每条超宽限的新消息都会把
// 会议劈成两场(症状: 回看/问答只看到尾巴、历史列表同房间凭空多一场)。
//
// ⚠ 必须走 token-service 的 /api/chat —— 那才是生产入口(验签 Actor + 数真人附
//   peersLive 再转投 gateway); 直连 gateway /chat 等于绕开人场证据, 测不到修复本体。
//
// 用法(本机栈三件套 + LiveKit 需在跑):
//   cd backend/egress-ctl && node tests/test_chat_continuity.mjs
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

const ROOM = `cct-${Date.now()}`;
const HOST = "独聊人";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mintToken(identity) {
  const r = await fetch(`${TS_API}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
    body: JSON.stringify({ room: ROOM, identity }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.token) throw new Error(`mint token 失败: ${r.status} ${JSON.stringify(j).slice(0, 120)}`);
  return j.token;
}

/** 生产入口发一条聊天(202 旁路落库, 所以调用后要等一小段再回读) */
async function chat(token, text) {
  const r = await fetch(`${TS_API}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ room: ROOM, text }),
  });
  if (r.status !== 202) throw new Error(`/api/chat 预期 202, 实得 ${r.status}`);
}

async function listChat(meetingId) {
  const r = await fetch(`${GW_API}/chat?meetingId=${meetingId}`, {
    headers: { "x-internal-token": INTERNAL_TOKEN },
  });
  return r.json().catch(() => ({}));
}

async function currentMeetingId() {
  const r = await fetch(`${GW_API}/transcript?room=${encodeURIComponent(ROOM)}`, {
    headers: { "x-internal-token": INTERNAL_TOKEN },
  });
  return (await r.json())?.meeting?.id ?? null;
}

async function main() {
  // 开局: 真人进 LiveKit + room-state(claimHost) 建场 —— 全程不开转写(链路A=0)
  const tok = await mintToken(HOST);
  const bot = new Room({ autoDispose: false });
  await bot.connect(LK_WS, tok);
  const r0 = await fetch(`${TS_API}/api/room-state`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
    body: JSON.stringify({ room: ROOM, claimHost: HOST }),
  }).then((r) => r.json());
  const m1 = r0.meetingId;
  ok("开局建场", Number.isFinite(m1) && r0.host === HOST, `meetingId=${m1}`);

  await chat(tok, "第一句");
  await sleep(1200);
  ok("聊天1 落在开局场", (await listChat(m1))?.items?.length === 1);

  // 关键窗口: 静置超过 10s 宽限(人全程在线, 只是没说话/没打字)
  await sleep(21000);
  await chat(tok, "第二句(静置21s后)");
  await sleep(1200);

  const ch1 = await listChat(m1);
  ok("静默21s后的聊天仍续在同一场次(漏洞A回归)", (ch1?.items ?? []).length === 2, `开局场条数=${ch1?.items?.length}`);
  const cur = await currentMeetingId();
  ok("房间没有因此多出新场次", cur === m1, `最新场=${cur} 期望=${m1}`);

  // 反向语义没被修过头: 全员离开后房间空掉, 再来人入会照常开新场(由 E2/空房语义兜底,
  // 这里只验"断开后人场计数确实归 0", 证明上一条的"续场"靠的是真人证据而非恒续)。
  await bot.disconnect();
  const pres = await fetch(`${TS_API}/api/internal/room-presence?room=${encodeURIComponent(ROOM)}`, {
    headers: { "x-internal-token": INTERNAL_TOKEN },
  }).then((r) => r.json()).catch(() => ({}));
  ok("断开后 presence 计数归 0(证据真实, 非恒大于 0)", pres.ok === true && pres.humans === 0, JSON.stringify(pres));

  console.log(`\n结果: ${pass} passed, ${fail} failed  (房间: ${ROOM})`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("测试异常:", e);
  process.exit(2);
});

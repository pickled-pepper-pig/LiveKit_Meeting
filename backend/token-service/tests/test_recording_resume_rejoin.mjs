// 「离会重进自动补开录制」端到端回归(2026-11-13 事故 SL-20261113-1f083a24)
//
// 事故: 最后一个开转写的人真离场 -> gateway 的 recordingFinalize 停掉录制; 其后回来
//       转写续上, 但 egress 已 completed 是终态 —— 表现为"转写几十分钟、录音 1 分半"。
// 修复: /api/room-state 的 isJoin 请求发现"会议级转写开关仍开着"就驱动一次
//       egress-ctl start(reuseActive 幂等: 已有在跑的一路复用, 不起第二路)。
//
// 链路: bot 入会 -> room-state(claimHost + aiTranscribe:true) 联动开录
//      -> 直打 egress-ctl stop-all 模拟"gateway 判定散会停录"
//      -> Guest 重进(仅 claimHost, 不带 aiTranscribe) -> 断言自动补出第二路
//      -> 再重进 -> 断言不重复起路 -> 主持人关转写 -> 重进 -> 断言不再补开
//
// 前置: livekit-server(18880) + token-service(18890) + egress-ctl(18889) + audio-gateway(18882)
// 用法: node backend/token-service/tests/test_recording_resume_rejoin.mjs
import "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const API = process.env.API_BASE ?? "http://localhost:18890";
const EGRESS = process.env.EGRESS_BASE ?? "http://localhost:18889";
const BOT = path.join(here, "..", "..", "egress-ctl", "tests", "audio_bot.mjs");
const ROOM = `room-rec-resume-${Date.now()}`;
const BOT_SEC = 90;
const LIVE = new Set(["starting", "recording", "stopping"]);

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 240000);

async function call(method, p, body, token) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(API + p, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

async function joinToken(identity) {
  const r = await call("POST", "/api/token", { room: ROOM, identity });
  return r.json.token ?? "";
}

function startBot(identity, token) {
  return spawn("node", [BOT, ROOM, identity, String(BOT_SEC), "440"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LK_TOKEN: token },
  });
}

/** 本房间录音行(token-service 同源代理, Bearer 验签), 形状兼容两种包装 */
async function recordings(token) {
  const r = await call("GET", `/api/recordings?room=${encodeURIComponent(ROOM)}`, null, token);
  return r.json.recordings ?? r.json ?? [];
}

/** 轮询直到条件成立或超时(补录是 fire-and-forget, egress 起一路要 1~2s) */
async function waitFor(name, fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(500);
  }
  ok(name, false, "超时");
  return null;
}

console.log(`\n== 离会重进补开录制 ${ROOM} ==`);
const hostToken = await joinToken("Host");
const guestToken = await joinToken("Guest");
ok("令牌签发成功", !!hostToken && !!guestToken);

const host = startBot("Host", hostToken);
const guest = startBot("Guest", guestToken);
await sleep(6000); // 等两个 bot 入会(房间必须存在, room-state 对空房 409)

try {
  // 1. 主持人入会并开转写: 走既有的"显式开关"联动, 应起出第 1 路录音
  let r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host", aiTranscribe: true }, hostToken);
  ok("主持人入会+开转写 -> 200", r.status === 200, `status=${r.status}`);
  ok("联动返回录音成功", r.json.recording?.ok === true, JSON.stringify(r.json.recording ?? {}));

  const seg1 = await waitFor("第 1 路录音出现", async () => {
    const rows = await recordings(hostToken);
    return rows.length === 1 ? rows[0] : null;
  });
  ok("第 1 路为进行中", !!seg1 && LIVE.has(seg1.status), `status=${seg1?.status}`);

  // 2. 模拟"最后一个开转写的人离场": gateway 的 recordingFinalize 就是打这个口子
  r = await fetch(`${EGRESS}/api/recording/stop-all`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room: ROOM }),
  });
  ok("stop-all 模拟散会停录 -> 200", r.status === 200, `HTTP ${r.status}`);
  await waitFor("第 1 路进入收尾/终态", async () => {
    const rows = await recordings(hostToken);
    return rows.length === 1 && !LIVE.has(rows[0].status) ? rows[0] : null;
  });

  // 3. Guest 重进(普通重连请求只带 claimHost, 不带 aiTranscribe): 应自动补出第 2 路
  r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Guest" }, guestToken);
  ok("Guest 重进 -> 200", r.status === 200, `status=${r.status}`);
  const seg2 = await waitFor("自动补出第 2 路录音", async () => {
    const rows = await recordings(hostToken);
    return rows.length === 2 ? rows.find((x) => LIVE.has(x.status)) : null;
  });
  ok("第 2 路为进行中", !!seg2 && LIVE.has(seg2.status), `status=${seg2?.status}`);
  ok("第 2 路归属同一场次", !!seg2 && Number(seg2.meetingId) === Number(seg1.meetingId),
    `seg1=${seg1?.meetingId} seg2=${seg2?.meetingId}`);

  // 4. 幂等: 再来一次重连(room-state isJoin), 已有在跑的一路必须复用而不是起第三路
  r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" }, hostToken);
  ok("Host 再次重进 -> 200", r.status === 200, `status=${r.status}`);
  await sleep(3000); // 若实现有误, 这里足以多起出一路
  const rows4 = await recordings(hostToken);
  ok("重复重进不起第二路(幂等复用)", rows4.length === 2, `rows=${rows4.length}`);

  // 5. 反例: 主持人关掉转写(联动停录)后, 重进不得再补开
  r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host", aiTranscribe: false }, hostToken);
  ok("主持人关转写 -> 200", r.status === 200, `status=${r.status}`);
  await waitFor("第 2 路进入收尾/终态", async () => {
    const rows = await recordings(hostToken);
    return rows.length === 2 && rows.every((x) => !LIVE.has(x.status)) ? true : null;
  });
  r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Guest" }, guestToken);
  ok("关转写后 Guest 重进 -> 200", r.status === 200, `status=${r.status}`);
  await sleep(3000);
  const rows5 = await recordings(hostToken);
  ok("转写开关关闭时重进不补开", rows5.length === 2, `rows=${rows5.length}`);
} finally {
  // 收尾: 停掉可能还在录的一路, 避免测试房间在开发库里留进行中状态
  await fetch(`${EGRESS}/api/recording/stop-all`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room: ROOM }),
  }).catch(() => {});
  host?.kill?.();
  guest?.kill?.();
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

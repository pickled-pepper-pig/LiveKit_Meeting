// 「AI 转写等会议级开关不得泄漏到新一轮会议」回归
//
// 症状: 前端 useState(false) 明明默认关，新建会议却顶上次的「已开启」。
// 根因: 全员直接关页面/离开(不点「结束会议」)时，房间要等 empty_timeout(300s) 才销毁，
//       期间元数据整份残留；而 /api/room-state 判「新一轮」只看 meta.ended(只有显式结束
//       才会写)，于是重开同名会议被当成同一场继续，残留的 aiTranscribe 直接透进来。
//
// 两个方向都要锁:
//   场景1 单人重开 -> 必须重置回本地默认(seed 生效)
//   场景2 中途入会 -> 必须跟随会议已有状态(不得被新成员的默认值冲掉)
//   外加 sessionStart 不漂移: 它一旦被推到中途入会时刻，录音列表会过滤掉本场更早的录音。
//
// 前置: livekit-server(18880) 已启动
// 用法: node backend/egress-ctl/tests/test_ai_transcribe_reset.mjs
//
// 放在 egress-ctl/tests 下(而非 token-service/tests): 本脚本要直接扮演浏览器端入会，
// 需要 @livekit/rtc-node，而该依赖只装在 egress-ctl(token-service 侧靠 spawn audio_bot)。
// /api/token 已带准入判定: 本脚本用随机房名 + 自报 identity, 靠内部令牌走旁路(见该 lib 注释)
import "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Room } from "@livekit/rtc-node";
import { RoomServiceClient } from "livekit-server-sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const API = process.env.TOKEN_API ?? "http://localhost:18899";
const PORT = new URL(API).port;
const LK = process.env.LIVEKIT_WS ?? "ws://localhost:18880";
const KEY = process.env.LK_API_KEY ?? "devkey";
const SEC = process.env.LK_API_SECRET ?? "devsecret_please_change_in_production";
const RSC = new RoomServiceClient(LK, KEY, SEC);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (n, c, e = "") => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ` — ${e}` : ""}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ` — ${e}` : ""}`); }
};

async function call(method, p, body, token) {
  const h = {};
  if (body) h["Content-Type"] = "application/json";
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(API + p, {
    method,
    headers: Object.keys(h).length ? h : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

const SEED_OFF = { aiTranscribe: false, asrModel: "SenseVoiceSmall", spkVoiceprint: false };

/** 复刻前端入会顺序: /api/token -> room.connect -> /api/room-state(seed + claimHost) */
async function join(room, identity, seed = SEED_OFF) {
  const t = await call("POST", "/api/token", { room, identity });
  const token = t.json.token;
  const roomObj = new Room({ autoDispose: false });
  await roomObj.connect(LK, token);
  const r = await call("POST", "/api/room-state", { room, claimHost: identity, seed }, token);
  return { roomObj, token, res: r.json };
}

/** 会中改开关(不带 seed/claimHost —— 这类请求不得参与"新一轮"判定) */
const setSwitch = (room, token, patch) => call("POST", "/api/room-state", { room, ...patch }, token);

const readMeta = async (room) => {
  const rooms = await RSC.listRooms([room]);
  return JSON.parse(rooms[0]?.metadata || "{}");
};

// 被测服务用独立端口现起，避免依赖开发者本机是否已在 18890 跑着同一份代码
const svc = spawn("node", [path.join(here, "..", "..", "token-service", "src", "index.js")], {
  env: { ...process.env, TOKEN_SERVICE_PORT: PORT, LIVEKIT_API_URL: LK, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SEC },
  stdio: ["ignore", "pipe", "inherit"],
});
svc.stdout.resume();
for (let i = 0; i < 40; i++) {
  await sleep(250);
  if (await call("POST", "/api/token", {}).catch(() => null)) break;
}

const stamp = Date.now();
try {
  console.log(`\n[场景1] 单人会议: 开着转写直接离开 -> 立刻重开同名会议`);
  const roomA = `regress-reset-solo-${stamp}`;
  const a1 = await join(roomA, "Alice");
  ok("首次入会 seed 生效(默认关)", a1.res.aiTranscribe === false, `aiTranscribe=${a1.res.aiTranscribe}`);

  await setSwitch(roomA, a1.token, { aiTranscribe: true });
  ok("会中打开转写已写入房间元数据", (await readMeta(roomA)).aiTranscribe === true);

  await a1.roomObj.disconnect(true);
  await sleep(1200);
  const alive = await RSC.listRooms([roomA]);
  ok("离开后房间仍存活(元数据残留的前提)", alive.length === 1);
  ok("残留元数据里 aiTranscribe 仍为 true", JSON.parse(alive[0]?.metadata || "{}").aiTranscribe === true);

  const a2 = await join(roomA, "Alice");
  ok("★ 重开会议不带上一场的 true", a2.res.aiTranscribe === false, `aiTranscribe=${a2.res.aiTranscribe}`);
  ok("★ 落库元数据同步重置", (await readMeta(roomA)).aiTranscribe === false);
  await a2.roomObj.disconnect(true);
  await sleep(800);

  console.log(`\n[场景3] 单人重开 + seed 被上一场元数据污染(旧版前端缓存)`);
  // 复现真实污染路径: 前端入会先 applyRoomMeta 读到上一场残留的 aiTranscribe=true,
  // 再拿"本地当前值"当 seed 上传。服务端若靠 seed 重播种(旧实现)会让 true 原地复活;
  // 现在 resetSwitches 强制写 false, 必须顶住这个 true。
  const roomC = `regress-reset-polluted-${stamp}`;
  const e1 = await join(roomC, "Eve");
  ok("首次入会默认关", e1.res.aiTranscribe === false);
  await setSwitch(roomC, e1.token, { aiTranscribe: true });
  await e1.roomObj.disconnect(true);
  await sleep(1200);
  const e2 = await join(roomC, "Eve", { ...SEED_OFF, aiTranscribe: true });
  ok("★ seed 虽带 true, 新一轮仍强制关", e2.res.aiTranscribe === false, `aiTranscribe=${e2.res.aiTranscribe}`);
  ok("★ 落库元数据同步为 false", (await readMeta(roomC)).aiTranscribe === false);
  await e2.roomObj.disconnect(true);
  await sleep(800);

  console.log(`\n[场景2] 多人会议: 他人已开转写, 新成员中途入会不得冲掉`);
  const roomB = `regress-reset-multi-${stamp}`;
  const b1 = await join(roomB, "Bob");
  await setSwitch(roomB, b1.token, { aiTranscribe: true });
  ok("Bob 打开转写", (await readMeta(roomB)).aiTranscribe === true);

  const c1 = await join(roomB, "Carol");
  ok("★ 中途入会者跟随会议已有状态", c1.res.aiTranscribe === true, `aiTranscribe=${c1.res.aiTranscribe}`);

  const before = await readMeta(roomB);
  await join(roomB, "Dave");
  const after = await readMeta(roomB);
  ok("★ 中途入会不重置 sessionStart(录音分界稳定)",
    before.sessionStart === after.sessionStart, `${before.sessionStart} -> ${after.sessionStart}`);
  ok("★ 中途入会不重置 host", before.host === after.host, `${before.host} -> ${after.host}`);
} finally {
  svc.kill("SIGKILL");
}

console.log(`\n结果: pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);

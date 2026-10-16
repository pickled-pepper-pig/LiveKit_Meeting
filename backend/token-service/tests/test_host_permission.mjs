// 主持人权限化(JWT 验签)专项回归
//
// 覆盖本轮"权限搬到服务端"的核心不变式:
//   1. 特权接口必须有本房有效 join token —— 缺失/伪造/跨房 一律 401
//   2. 操作者身份取自 JWT sub, body 里自报 caller 完全无效
//   3. 主持人 = token 带 roomAdmin ∧ identity === meta.host(双条件)
//   4. 结束会议后房间被真正销毁(listRooms 查不到)
//
// 用法: node backend/token-service/tests/test_host_permission.mjs
// 前置: livekit-server(18880) + token-service(18890) 已启动
// /api/token 已带准入判定: 本脚本用随机房名 + 自报 identity, 靠内部令牌走旁路(见该 lib 注释)
import "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AccessToken, RoomServiceClient } from "livekit-server-sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const API = process.env.API_BASE ?? "http://localhost:18890";
const BOT = path.join(here, "..", "..", "egress-ctl", "tests", "audio_bot.mjs");
const TS = Date.now();
const ROOM = `perma-${TS}`;
const OTHER_ROOM = `permb-${TS}`;
const LK_URL = process.env.LIVEKIT_WS ?? "ws://localhost:18880";
const KEY = process.env.LK_API_KEY ?? "devkey";
const SECRET = process.env.LK_API_SECRET ?? "devsecret_please_change_in_production";
const RSC = new RoomServiceClient(LK_URL, KEY, SECRET);

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** 解出 JWT payload 里的 video grant(断言签发时授予了哪些权限) */
function grantOf(jwt) {
  try {
    let b64 = String(jwt).split(".")[1] ?? "";
    b64 = b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(b64, "base64").toString()).video ?? {};
  } catch {
    return {};
  }
}

/** 用错误密钥自签: LiveKit 验签必然失败, 服务端应拒绝而非降级放行 */
async function rogueToken(identity, room = ROOM) {
  const at = new AccessToken(KEY, "wrong_secret_for_signature_check", { identity, ttl: "10m" });
  at.addGrant({ room, roomJoin: true, roomAdmin: true, canPublish: true, canSubscribe: true });
  return at.toJwt();
}

/** 自签一枚结构合法但密钥正确的"他房"令牌: 验签通过, 但 video.room 与请求 room 不符 */
async function otherRoomToken(identity) {
  const at = new AccessToken(KEY, SECRET, { identity, ttl: "10m" });
  at.addGrant({ room: OTHER_ROOM, roomJoin: true, roomAdmin: true, canPublish: true, canSubscribe: true });
  return at.toJwt();
}

function startBot(identity, token) {
  const p = spawn("node", [BOT, ROOM, identity, "60", "440"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LK_TOKEN: token },
  });
  p.stdout.on("data", () => {});
  p.stderr.on("data", () => {});
  return p;
}

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 150000);

console.log(`\n== 权限化 ${ROOM} ==`);
const hostToken = (await call("POST", "/api/token", { room: ROOM, identity: "Host" })).json.token ?? "";
const guestToken = (await call("POST", "/api/token", { room: ROOM, identity: "Guest" })).json.token ?? "";
const bots = [startBot("Host", hostToken), startBot("Guest", guestToken)];
await sleep(5000);

try {
  ok("Host 令牌签发成功", !!hostToken);
  ok("Guest 令牌签发成功", !!guestToken);

  let r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" }, hostToken);
  ok("claimHost 成功(host=Host)", r.status === 200 && r.json.host === "Host", `host=${r.json.host}`);

  // ---- 1. 无凭据 / 伪签名 / 跨房: 一律 401 ----
  r = await call("POST", "/api/moderate", { room: ROOM, caller: "Host", target: "Guest", muteAudio: true });
  ok("无令牌 + 伪造 caller -> 401", r.status === 401, `status=${r.status} ${r.json.error || ""}`);

  r = await call("POST", "/api/moderate", { room: ROOM, target: "Guest", muteAudio: true },
    await rogueToken("Host"));
  ok("错误密钥自签的令牌 -> 401", r.status === 401, `status=${r.status} ${r.json.error || ""}`);

  r = await call("POST", "/api/moderate", { room: ROOM, target: "Guest", muteAudio: true },
    await otherRoomToken("Host"));
  ok("跨房令牌(签的其他房间) -> 401", r.status === 401, `status=${r.status} ${r.json.error || ""}`);

  r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" });
  ok("无令牌写会议状态 -> 401", r.status === 401, `status=${r.status} ${r.json.error || ""}`);

  // ---- 2. 有令牌但非主持人: 403 ----
  r = await call("POST", "/api/moderate", { room: ROOM, caller: "Host", target: "Guest", muteAudio: true }, guestToken);
  ok("Guest 令牌伪造 caller=Host 管控 -> 403", r.status === 403, `status=${r.status} ${r.json.error || ""}`);

  r = await call("POST", "/api/moderate", { room: ROOM, caller: "Host", end: true }, guestToken);
  ok("Guest 令牌伪造 caller=Host 结束会议 -> 403", r.status === 403, `status=${r.status}`);

  // 上面的 403 均不得产生副作用
  const metaAfterAbuse = JSON.parse((await RSC.listRooms([ROOM]))[0]?.metadata || "{}");
  ok("越权调用未改动房间状态(无 ended)", metaAfterAbuse.ended !== true && metaAfterAbuse.host === "Host",
    JSON.stringify(metaAfterAbuse));

  // ---- 2b. 录音: 会议级资产, 启停权归主持人(2026-10 改) ----
  // 旧口径是"每人一路、全员可自录", 故当年这里断言的恰好相反(Guest 启录 200)。
  // 现在录音跟随**会议级** AI 转写开关自动启停, 一次启停影响全场 -> 必须只有主持人算数:
  //   * 手动启停端点仍保留(运维/兜底), 但普通成员 403、无凭据 401;
  //   * 落库 operator 取验签身份, 自报 caller 无效(本文件不变式 2 的另一半);
  //   * 会中一律禁止删除本场录音。
  r = await call("POST", "/api/recording/start", { room: ROOM, caller: "Host" }, guestToken);
  ok("Guest 令牌启动录制 -> 403(仅主持人可动全场录音)", r.status === 403, `status=${r.status} ${r.json.error || ""}`);
  r = await call("POST", "/api/recording/start", { room: ROOM });
  ok("无令牌启动录制 -> 401", r.status === 401, `status=${r.status} ${r.json.error || ""}`);

  r = await call("POST", "/api/recording/start", { room: ROOM, caller: "SomeoneElse" }, hostToken);
  ok("主持人启动录制 -> 200", r.status === 200, `status=${r.status} ${r.json.error || ""}`);
  const hostRecId = r.json.id;
  // 走 18890 同源入口而非直连 18889: 本文件不加载 .env, 没有 INTERNAL_TOKEN。
  // 无令牌 GET 现在**照样**回全量 —— 本场录音全员可见, 不再按 operator 过滤。
  const hostRow = ((await call("GET", `/api/recordings?room=${ROOM}`)).json.recordings ?? [])
    .find((x) => x.id === hostRecId);
  ok("落库 operator=Host(自报 caller=SomeoneElse 无效)", hostRow?.operator === "Host",
    `operator=${hostRow?.operator}`);

  r = await call("DELETE", `/api/recordings/${hostRecId}?room=${ROOM}`, undefined, hostToken);
  ok("会议进行中删除录音 -> 403", r.status === 403, `status=${r.status} ${r.json.error || ""}`);

  // ---- 2c. 转写开关 → 录音联动: 只有主持人的开关会驱动录音 ----
  // 这里不断言 recording.ok(本文件前置没起 egress-ctl/MinIO 时它可能为 false),
  // 只锁住"该不该触发"这半边权限: 响应里出现 recording 字段 = 服务端去驱动了录音。
  r = await call("POST", "/api/room-state", { room: ROOM, aiTranscribe: true }, guestToken);
  ok("Guest 改转写开关 -> 开关本身可广播但不动录音", r.status === 200 && r.json.recording === undefined,
    JSON.stringify({ s: r.status, rec: r.json.recording }));
  r = await call("POST", "/api/room-state", { room: ROOM, aiTranscribe: true }, hostToken);
  ok("主持人开转写 -> 服务端联动录音(响应回传 recording)", r.status === 200 && !!r.json.recording,
    JSON.stringify(r.json.recording));
  // 关掉转写 = 停录, 且幂等重开不该冒出第二路(reuseActive)
  await call("POST", "/api/room-state", { room: ROOM, aiTranscribe: false }, hostToken);
  await sleep(3000); // 等 egress_ended 落定, 避免下一路 RoomComposite 抢同一个 egress worker

  // ---- 3. 主持人正常路径仍然可用 ----
  r = await call("POST", "/api/moderate", { room: ROOM, target: "Guest", muteAudio: true }, hostToken);
  ok("主持人闭麦 -> 200", r.status === 200 && Array.isArray(r.json.done), `status=${r.status} ${r.json.error || ""}`);

  // ---- 3b. 主持人刷新页面/断线重连(重新签发同 identity)后不得失去主持人权限 ----
  // 回归护栏: 签发时若只看"房间有没有 host", 重连的主持人会拿不到 roomAdmin,
  // 而 claimHost 又不覆盖自己 => 主持人永久无法闭麦/录制/结束会议(实测全 403)。
  const rejoinToken = (await call("POST", "/api/token", { room: ROOM, identity: "Host" })).json.token ?? "";
  ok("主持人重连再签发: 仍授予 roomAdmin", grantOf(rejoinToken).roomAdmin === true,
    JSON.stringify(grantOf(rejoinToken)));
  r = await call("POST", "/api/moderate", { room: ROOM, target: "Guest", muteAudio: false }, rejoinToken);
  ok("主持人重连令牌仍可闭麦 -> 200", r.status === 200, `status=${r.status} ${r.json.error || ""}`);
  r = await call("POST", "/api/recording/start", { room: ROOM }, rejoinToken);
  ok("主持人重连令牌仍可启录制(非 403)", r.status !== 403, `status=${r.status} ${r.json.error || ""}`);
  if (r.status === 200) await call("POST", "/api/recording/stop", { room: ROOM }, rejoinToken);

  // 对称面: 普通成员重连仍不授予, 且照样 403(证明上面那一支没把权限面放大)
  const guestAgain = (await call("POST", "/api/token", { room: ROOM, identity: "Guest" })).json.token ?? "";
  ok("普通成员重连: 不授予 roomAdmin", grantOf(guestAgain).roomAdmin !== true);
  r = await call("POST", "/api/moderate", { room: ROOM, target: "Host", muteAudio: true }, guestAgain);
  ok("普通成员重连后调特权 -> 403", r.status === 403, `status=${r.status} ${r.json.error || ""}`);

  // ---- 4. 结束会议后房间真的消失 ----
  r = await call("POST", "/api/moderate", { room: ROOM, end: true }, hostToken);
  ok("主持人结束会议 -> 200 ended", r.status === 200 && r.json.ended === true, `status=${r.status}`);
  await sleep(7000); // > ROOM_DELETE_DELAY_MS(5s)
  const rooms = await RSC.listRooms([ROOM]).catch(() => null);
  ok("结束后房间被 deleteRoom 销毁", Array.isArray(rooms) && rooms.length === 0,
    rooms ? `rooms=${rooms.length}` : "listRooms 查询异常");
} finally {
  for (const b of bots) { try { b.kill("SIGTERM"); } catch {} }
  await sleep(500);
  try { await RSC.deleteRoom(ROOM); } catch {}
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

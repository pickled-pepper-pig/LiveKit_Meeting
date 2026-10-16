// 「主持人结束全员会议」端到端回归
//
// 前端入口: 工具栏「更多」-> 结束全员会议 -> 二次确认 -> POST /api/moderate {end:true}
// 链路: token-service 验签 join token + 双条件主持人判定 -> 房间元数据 ended=true
//      -> 广播 RoomMetadataChanged -> 各客户端 applyRoomMeta 命中 ended -> endMeeting()
//      -> 延迟 5s 后 deleteRoom 真正销毁房间
//
// 前置: livekit-server(18880) + token-service(18890) 已启动
// 用法: node backend/token-service/tests/test_end_meeting.mjs
//
// 与旧版差异: 特权接口不再接受 body 里自报的 caller, 一律要求 Authorization: Bearer <join token>
// (identity 取自 JWT sub)。因此本测试先经 /api/token 拿真实令牌, 再带着令牌调用。
// /api/token 已带准入判定: 本脚本用随机房名 + 自报 identity, 靠内部令牌走旁路(见该 lib 注释)
import "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RoomServiceClient } from "livekit-server-sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const API = process.env.API_BASE ?? "http://localhost:18890";
const BOT = path.join(here, "..", "..", "egress-ctl", "tests", "audio_bot.mjs");
const ROOM = `room-end-${Date.now()}`;
const BOT_SEC = 45; // 覆盖整个测试窗口
const LK_URL = process.env.LIVEKIT_WS ?? "ws://localhost:18880";
const RSC = new RoomServiceClient(
  LK_URL,
  process.env.LK_API_KEY ?? "devkey",
  process.env.LK_API_SECRET ?? "devsecret_please_change_in_production"
);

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

/** 经产品链路签发入会令牌(/api/token 内部按"房间无 host"乐观授予 roomAdmin) */
async function joinToken(identity) {
  const r = await call("POST", "/api/token", { room: ROOM, identity });
  return r.json.token ?? "";
}

/** 启动 bot; token 通过 LK_TOKEN 传入, 保证 bot 的参会身份与令牌身份一致 */
function startBot(identity, token) {
  const p = spawn("node", [BOT, ROOM, identity, String(BOT_SEC), "440"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ENDED_DETECT: "1", LK_TOKEN: token },
  });
  const buf = { out: "" };
  p.stdout.on("data", (d) => { buf.out += d.toString(); });
  p.stderr.on("data", (d) => { buf.out += d.toString(); });
  return { proc: p, buf };
}

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 180000);

console.log(`\n== 结束全员会议 ${ROOM} ==`);
// 两人都在房间创建前签发, 因此都会拿到乐观授予的 roomAdmin —— 这正是"双条件"存在的理由:
// 真正的主持人判定还要 meta.host === token identity, 只有先 claimHost 的 Host 能通过。
const hostToken = await joinToken("Host");
const guestToken = await joinToken("Guest");
ok("主持人令牌签发成功", !!hostToken);
ok("非主持人令牌签发成功", !!guestToken);

const host = startBot("Host", hostToken);
const guest = startBot("Guest", guestToken);
await sleep(6000); // 等两个 bot 入会

try {
  // 1. 主持人声明(需本人令牌)
  let r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" }, hostToken);
  ok("claimHost -> host=Host", r.status === 200 && r.json.host === "Host", `host=${r.json.host}`);

  // 1b. 无令牌调用 -> 401
  r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" });
  ok("无令牌写会议状态 -> 401", r.status === 401, `status=${r.status} ${r.json.error || ""}`);

  // 1c. 用 Guest 令牌替 Host 声明 -> 403(冒名顶替被关死)
  r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" }, guestToken);
  ok("冒名声明他人为主持人 -> 403", r.status === 403, `status=${r.status} ${r.json.error || ""}`);

  // 2. 非主持人尝试结束 -> 403(且不应写入 ended)
  r = await call("POST", "/api/moderate", { room: ROOM, caller: "Host", end: true }, guestToken);
  ok("非主持人结束会议 -> 403(伪造 caller 无效)", r.status === 403, `status=${r.status} ${r.json.error || ""}`);
  ok("403 响应带错误说明", !!r.json.error, r.json.error ?? "");
  ok("房间未被标记 ended", !/ENDED_SEEN/.test(host.buf.out + guest.buf.out));

  // 3. 主持人结束 -> 200 + ended=true
  r = await call("POST", "/api/moderate", { room: ROOM, end: true }, hostToken);
  ok("主持人结束会议 -> 200 {ended:true}", r.status === 200 && r.json.ended === true, `status=${r.status}`);

  // 4. 广播真的到达每个客户端(bot 在 RoomMetadataChanged 里打印 ENDED_SEEN)
  await sleep(3000);
  ok("参会者收到 ended 广播(Guest)", /ENDED_SEEN by=Guest/.test(guest.buf.out));
  ok("主持人自己也收到 ended 广播(与全员同步退出)", /ENDED_SEEN by=Host/.test(host.buf.out));

  // 5. 房间真的被销毁(不再等 empty_timeout)。服务端延迟 ROOM_DELETE_DELAY_MS=5s,
  //    上面已等 3s, 这里再等 4s 后断言。
  await sleep(4000);
  const after = await RSC.listRooms([ROOM]).catch(() => null);
  ok("会议结束后房间被真正销毁(listRooms 查不到)", Array.isArray(after) && after.length === 0,
    after ? `rooms=${after.length}` : "listRooms 查询异常");
} finally {
  for (const b of [host, guest]) { try { b.proc.kill(); } catch {} }
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

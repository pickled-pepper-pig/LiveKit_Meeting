// 主持人管控 /api/moderate 回归验证
// 用法: node tests/test_host_control.mjs
// 前置: livekit-server(18880) + token-service(18890) 已启动
//
// 与旧版差异: 操作者身份一律取自 Authorization 里的 join token(JWT sub),
// body 里自报的 caller 已废弃。令牌经产品链路 /api/token 签发, bot 用同一枚令牌入会。
// /api/token 已带准入判定: 本脚本用随机房名 + 自报 identity, 靠内部令牌走旁路(见该 lib 注释)
import "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { RoomServiceClient } from "livekit-server-sdk";

const ROOM = `hosttest-${Date.now().toString(36)}`;
const API = "http://localhost:18890";
const RSC = new RoomServiceClient(
  "ws://localhost:18880",
  "devkey",
  "devsecret_please_change_in_production"
);

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const botPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "audio_bot.mjs");
function startBot(identity, secs, freq, token, env = {}) {
  const p = spawn("node", [botPath, ROOM, identity, String(secs), String(freq)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LK_TOKEN: token, ...env },
  });
  const out = []; // 捕获 stdout 供断言(如主持人控制帧接收)
  p.stdout.on("data", (d) => { out.push(String(d)); process.stdout.write(`    [${identity}] ${d}`); });
  p.stderr.on("data", (d) => process.stdout.write(`    [${identity}!] ${d}`));
  return { p, text: () => out.join("") };
}
const post = async (p, body, token) => {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(API + p, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const trackMuted = async (identity, source) => {
  const ps = await RSC.listParticipants(ROOM);
  const p = ps.find((x) => x.identity === identity);
  const t = (p?.tracks || []).find((x) => x.source === source);
  return t ? t.muted : null;
};

// 令牌在房间创建前签发 -> 两人都拿到乐观授予的 roomAdmin。
// 主持人判定靠双条件(admin ∧ meta.host === identity), 未 claimHost 的 Guest 仍会被拒。
const hostToken = (await post("/api/token", { room: ROOM, identity: "Host" })).json.token ?? "";
const guestToken = (await post("/api/token", { room: ROOM, identity: "Guest" })).json.token ?? "";
ok("主持人令牌签发成功", !!hostToken);
ok("参会者令牌签发成功", !!guestToken);

const botHost = startBot("Host", 60, 440, hostToken);
const botGuest = startBot("Guest", 60, 700, guestToken, { MODERATE_DETECT: "1" });
await sleep(4000);

try {
  console.log(`\n== 房间 ${ROOM} ==`);

  // 1. 主持人声明
  let r = await post("/api/room-state", { room: ROOM, claimHost: "Host" }, hostToken);
  ok("room-state claimHost -> host=Host", r.status === 200 && r.json.host === "Host", `host=${r.json.host}`);
  r = await post("/api/room-state", { room: ROOM, claimHost: "Guest" }, guestToken);
  ok("第二个 claimHost 不覆盖", r.json.host === "Host", `host=${r.json.host}`);

  // 2. 非主持人管控 -> 403(即便 body 伪造 caller=Host)
  r = await post("/api/moderate", { room: ROOM, caller: "Host", target: "Guest", muteAudio: true }, guestToken);
  ok("非主持人调用 -> 403(伪造 caller 无效)", r.status === 403, `status=${r.status} ${r.json.error || ""}`);

  // 2b. 无令牌调用 -> 401
  r = await post("/api/moderate", { room: ROOM, caller: "Host", target: "Guest", muteAudio: true });
  ok("无令牌调用 -> 401", r.status === 401, `status=${r.status} ${r.json.error || ""}`);

  // 3. 主持人闭麦 Guest
  ok("闭麦前 Guest 音频未静音", (await trackMuted("Guest", 0)) === false);
  r = await post("/api/moderate", { room: ROOM, target: "Guest", muteAudio: true }, hostToken);
  ok("主持人闭麦 -> 200", r.status === 200 && r.json.done?.some((d) => d.kind === "audio" && d.muted === true), JSON.stringify(r.json));
  await sleep(300);
  ok("服务端可见 Guest 音频已静音", (await trackMuted("Guest", 0)) === true);
  await sleep(300);
  ok("被控端收到定向控制帧(用于本地真正静音)", /MODERATE_FRAME .*"muted":true/.test(botGuest.text()), botGuest.text().includes("MODERATE_FRAME") ? "" : "未见 MODERATE_FRAME");

  // 4. 主持人允许 Guest 开麦
  r = await post("/api/moderate", { room: ROOM, target: "Guest", muteAudio: false }, hostToken);
  ok("主持人开麦 -> 200", r.status === 200 && r.json.done?.[0]?.muted === false, JSON.stringify(r.json));
  await sleep(300);
  ok("服务端可见 Guest 音频未静音", (await trackMuted("Guest", 0)) === false);
  await sleep(300);
  ok("被控端收到开麦控制帧", /MODERATE_FRAME .*"muted":false/.test(botGuest.text()));

  // 5. 关摄像头(Guest 为纯音频 bot, 应 404)
  r = await post("/api/moderate", { room: ROOM, target: "Guest", muteVideo: true }, hostToken);
  ok("无摄像头轨道 -> 404", r.status === 404, `status=${r.status} ${r.json.error || ""}`);

  // 6. 管控自己 -> 400
  r = await post("/api/moderate", { room: ROOM, target: "Host", muteAudio: true }, hostToken);
  ok("管控自己 -> 400", r.status === 400, `status=${r.status} ${r.json.error || ""}`);

  // 7. 不存在的目标 -> 404
  r = await post("/api/moderate", { room: ROOM, target: "Nobody", muteAudio: true }, hostToken);
  ok("目标不在会 -> 404", r.status === 404, `status=${r.status} ${r.json.error || ""}`);

  // 8. 结束会议 -> 元数据 ended(房间销毁由 deleteRoom 延迟执行, 断言见 test_end_meeting)
  r = await post("/api/moderate", { room: ROOM, end: true }, hostToken);
  ok("主持人结束会议 -> 200 ended", r.status === 200 && r.json.ended === true, JSON.stringify(r.json));
  const rooms = await RSC.listRooms([ROOM]);
  const meta = JSON.parse(rooms[0]?.metadata || "{}");
  ok("房间元数据 ended=true", meta.ended === true, JSON.stringify(meta));
  r = await post("/api/moderate", { room: ROOM, end: true }, guestToken);
  ok("非主持人结束会议 -> 403", r.status === 403, `status=${r.status}`);
} finally {
  botHost.p.kill("SIGTERM");
  botGuest.p.kill("SIGTERM");
  await sleep(500);
  // 测试自清理: 上面已触发 end, 服务端 5s 后会自行 deleteRoom; 这里主动销毁避免残留
  await sleep(5200);
  try { await RSC.deleteRoom(ROOM); } catch {}
}

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);

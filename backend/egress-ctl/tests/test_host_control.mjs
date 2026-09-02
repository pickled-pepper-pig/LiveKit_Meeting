// 主持人管控 /api/moderate 回归验证
// 用法: node tests/test_host_control.mjs
// 前置: livekit-server(7880) + token-service(7890) 已启动
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { RoomServiceClient } from "livekit-server-sdk";

const ROOM = `hosttest-${Date.now().toString(36)}`;
const API = "http://localhost:7890";
const RSC = new RoomServiceClient(
  "ws://localhost:7880",
  "devkey",
  "devsecret_please_change_in_production"
);

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const botPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "audio_bot.mjs");
function startBot(identity, secs, freq, env = {}) {
  const p = spawn("node", [botPath, ROOM, identity, String(secs), String(freq)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const out = []; // 捕获 stdout 供断言(如主持人控制帧接收)
  p.stdout.on("data", (d) => { out.push(String(d)); process.stdout.write(`    [${identity}] ${d}`); });
  p.stderr.on("data", (d) => process.stdout.write(`    [${identity}!] ${d}`));
  return { p, text: () => out.join("") };
}
const post = async (p, body) => {
  const r = await fetch(API + p, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const trackMuted = async (identity, source) => {
  const ps = await RSC.listParticipants(ROOM);
  const p = ps.find((x) => x.identity === identity);
  const t = (p?.tracks || []).find((x) => x.source === source);
  return t ? t.muted : null;
};

const botHost = startBot("Host", 60, 440);
const botGuest = startBot("Guest", 60, 700, { MODERATE_DETECT: "1" });
await sleep(4000);

try {
  console.log(`\n== 房间 ${ROOM} ==`);

  // 1. 主持人声明
  let r = await post("/api/room-state", { room: ROOM, claimHost: "Host" });
  ok("room-state claimHost -> host=Host", r.status === 200 && r.json.host === "Host", `host=${r.json.host}`);
  r = await post("/api/room-state", { room: ROOM, claimHost: "Guest" });
  ok("第二个 claimHost 不覆盖", r.json.host === "Host", `host=${r.json.host}`);

  // 2. 非主持人管控 -> 403
  r = await post("/api/moderate", { room: ROOM, caller: "Guest", target: "Host", muteAudio: true });
  ok("非主持人调用 -> 403", r.status === 403, `status=${r.status} ${r.json.error || ""}`);

  // 3. 主持人闭麦 Guest
  ok("闭麦前 Guest 音频未静音", (await trackMuted("Guest", 0)) === false);
  r = await post("/api/moderate", { room: ROOM, caller: "Host", target: "Guest", muteAudio: true });
  ok("主持人闭麦 -> 200", r.status === 200 && r.json.done?.some((d) => d.kind === "audio" && d.muted === true), JSON.stringify(r.json));
  await sleep(300);
  ok("服务端可见 Guest 音频已静音", (await trackMuted("Guest", 0)) === true);
  await sleep(300);
  ok("被控端收到定向控制帧(用于本地真正静音)", /MODERATE_FRAME .*"muted":true/.test(botGuest.text()), botGuest.text().includes("MODERATE_FRAME") ? "" : "未见 MODERATE_FRAME");

  // 4. 主持人允许 Guest 开麦
  r = await post("/api/moderate", { room: ROOM, caller: "Host", target: "Guest", muteAudio: false });
  ok("主持人开麦 -> 200", r.status === 200 && r.json.done?.[0]?.muted === false, JSON.stringify(r.json));
  await sleep(300);
  ok("服务端可见 Guest 音频未静音", (await trackMuted("Guest", 0)) === false);
  await sleep(300);
  ok("被控端收到开麦控制帧", /MODERATE_FRAME .*"muted":false/.test(botGuest.text()));

  // 5. 关摄像头(Guest 为纯音频 bot, 应 404)
  r = await post("/api/moderate", { room: ROOM, caller: "Host", target: "Guest", muteVideo: true });
  ok("无摄像头轨道 -> 404", r.status === 404, `status=${r.status} ${r.json.error || ""}`);

  // 6. 管控自己 -> 400
  r = await post("/api/moderate", { room: ROOM, caller: "Host", target: "Host", muteAudio: true });
  ok("管控自己 -> 400", r.status === 400, `status=${r.status} ${r.json.error || ""}`);

  // 7. 不存在的目标 -> 404
  r = await post("/api/moderate", { room: ROOM, caller: "Host", target: "Nobody", muteAudio: true });
  ok("目标不在会 -> 404", r.status === 404, `status=${r.status} ${r.json.error || ""}`);

  // 8. 结束会议 -> 元数据 ended
  r = await post("/api/moderate", { room: ROOM, caller: "Host", end: true });
  ok("主持人结束会议 -> 200 ended", r.status === 200 && r.json.ended === true, JSON.stringify(r.json));
  const rooms = await RSC.listRooms([ROOM]);
  const meta = JSON.parse(rooms[0]?.metadata || "{}");
  ok("房间元数据 ended=true", meta.ended === true, JSON.stringify(meta));
  r = await post("/api/moderate", { room: ROOM, caller: "Guest", end: true });
  ok("非主持人结束会议 -> 403", r.status === 403, `status=${r.status}`);
} finally {
  botHost.p.kill("SIGTERM");
  botGuest.p.kill("SIGTERM");
  await sleep(500);
}

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);

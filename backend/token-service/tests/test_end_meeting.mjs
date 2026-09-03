// 「主持人结束全员会议」端到端回归
//
// 前端入口: 工具栏「更多」-> 结束全员会议 -> 二次确认 -> POST /api/moderate {end:true}
// 链路: token-service 校验 host -> 房间元数据 ended=true -> 广播 RoomMetadataChanged
//      -> 各客户端 applyRoomMeta 命中 ended -> endMeeting() -> 回创建页
//
// 前置: livekit-server(7880) + token-service(7890) 已启动
// 用法: node backend/token-service/tests/test_end_meeting.mjs
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const API = process.env.API_BASE ?? "http://localhost:7890";
const BOT = path.join(here, "..", "..", "egress-ctl", "tests", "audio_bot.mjs");
const ROOM = `room-end-${Date.now()}`;
const BOT_SEC = 45; // 覆盖整个测试窗口

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, p, body) {
  const r = await fetch(API + p, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

/** 启动一个开了 ENDED_DETECT 的 bot, 返回其 stdout 缓冲 */
function startBot(identity) {
  const p = spawn("node", [BOT, ROOM, identity, String(BOT_SEC), "440"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ENDED_DETECT: "1" },
  });
  const buf = { out: "" };
  p.stdout.on("data", (d) => { buf.out += d.toString(); });
  p.stderr.on("data", (d) => { buf.out += d.toString(); });
  return { proc: p, buf };
}

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 120000);

console.log(`\n== 结束全员会议 ${ROOM} ==`);
const host = startBot("Host");
const guest = startBot("Guest");
await sleep(6000); // 等两个 bot 入会

try {
  // 1. 主持人声明
  let r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" });
  ok("claimHost -> host=Host", r.status === 200 && r.json.host === "Host", `host=${r.json.host}`);

  // 2. 非主持人尝试结束 -> 403(且不应写入 ended)
  r = await call("POST", "/api/moderate", { room: ROOM, caller: "Guest", end: true });
  ok("非主持人结束会议 -> 403", r.status === 403, `status=${r.status} ${r.json.error || ""}`);
  ok("403 响应带错误说明", !!r.json.error, r.json.error ?? "");
  ok("房间未被标记 ended", !/ENDED_SEEN/.test(host.buf.out + guest.buf.out));

  // 3. 主持人结束 -> 200 + ended=true
  r = await call("POST", "/api/moderate", { room: ROOM, caller: "Host", end: true });
  ok("主持人结束会议 -> 200 {ended:true}", r.status === 200 && r.json.ended === true, `status=${r.status}`);

  // 4. 广播真的到达每个客户端(bot 在 RoomMetadataChanged 里打印 ENDED_SEEN)
  await sleep(3000);
  ok("参会者收到 ended 广播(Guest)", /ENDED_SEEN by=Guest/.test(guest.buf.out));
  ok("主持人自己也收到 ended 广播(与全员同步退出)", /ENDED_SEEN by=Host/.test(host.buf.out));

  // 5. 会议结束后重开同名会议: 入会时的 seed/claimHost 应清掉遗留 ended 标记,
  //    否则结束后房间销毁前(empty_timeout 内)重开会被立即踢出
  r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host", seed: { aiTranscribe: true } });
  ok("重开会议请求 -> 200", r.status === 200, `status=${r.status}`);
  ok("重开响应不再带 ended", r.json.ended === undefined, `ended=${r.json.ended}`);
  const before = (host.buf.out.match(/ENDED_SEEN/g) || []).length;
  await sleep(2000);
  ok("重开后客户端不会再次被踢",
    (host.buf.out.match(/ENDED_SEEN/g) || []).length === before,
    `${before} -> ${(host.buf.out.match(/ENDED_SEEN/g) || []).length}`);
} finally {
  for (const b of [host, guest]) { try { b.proc.kill(); } catch {} }
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

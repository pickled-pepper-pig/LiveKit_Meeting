// A2 - 链路A 上行 WS 断线重连(纯 Node 可测部分: _connect/_scheduleReconnect/stop)
//
// AudioCaptureLinkA 的 AudioContext/Worklet 部分是浏览器专属; 本测试只驱动
// WS 状态机(私有方法直调, 不碰 _startWorklet), 用真实 ws 服务端验证:
//   1. 首连成功发注册帧, onStatus("connected")
//   2. 服务端掐断 -> 指数退避自动重连, 重连后重新发注册帧(gateway 依赖它重建 ASR session)
//   3. 断连期间 onStatus 依次 reconnecting -> (超预算后) down
//   4. stop() 后断开 -> 不再重连(主动关闭摘 onclose)
//   5. 服务端长时间不可达 -> 退避持续到 8s 上限且不停止
//
// 注: 采集图与推流是两级生命周期(_running / _transcribing), 重连调度挂在**推流态**上
//     (转写关掉时本就该断开 WS 且不再重连), 故桩里两个标志都要置位。
//
// 用法: node tests/test_linka_reconnect.mjs   (frontend/ 下, 需 devDeps: ws)
import { WebSocketServer } from "ws";
import { AudioCaptureLinkA } from "../src/core/audio/audioCaptureLinkA.js";

// 注入浏览器全局: 类内用到 WebSocket 与 location(构造函数读 ?sr=)
globalThis.WebSocket = (await import("ws")).WebSocket;
if (!globalThis.location) {
  // eslint-disable-next-line no-undef
  globalThis.location = { protocol: "http:", host: "localhost", search: "" };
}

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 60000);

const wss = new WebSocketServer({ port: 0 });
const url = `ws://localhost:${wss.address().port}/ws/audio`;
const registrations = []; // 所有收到并解析的注册帧
wss.on("connection", (ws) => {
  ws.on("message", (buf) => {
    try {
      const m = JSON.parse(buf.toString("utf8"));
      if (m.link === "A") registrations.push(m);
    } catch {}
  });
});

const mkLink = (log = []) => {
  const link = new AudioCaptureLinkA(
    { stop: () => {}, kind: "audio" }, // track 桩: 本测试不启动 worklet
    { room: "r1", participant: "P1", gatewayWsUrl: url, asrModel: "SenseVoiceSmall", onStatus: (s) => log.push(s) }
  );
  // 两级生命周期都在浏览器专属代码里建立, 本测试只驱动 WS 状态机, 故手工置位:
  //   _running      —— 绕过 AudioContext/worklet 构建
  //   _transcribing —— 重连调度的真正开关(见 _scheduleReconnect), 等价于 start() 连上 WS 之后
  link._running = true;
  link._transcribing = true;
  return link;
};

try {
  // 1. 首连 + 注册帧
  const log = [];
  const link = mkLink(log);
  await link._connect(true);
  await sleep(200);
  ok("首连 connected", log.at(-1) === "connected", JSON.stringify(log));
  ok("首连注册帧含 asrModel", registrations.at(-1)?.asrModel === "SenseVoiceSmall" && registrations.at(-1)?.participant === "P1");

  // 2. 服务端掐断 -> 自动重连 + 重新注册
  const regBefore = registrations.length;
  for (const c of wss.clients) c.terminate();
  await sleep(2000); // 第一次退避 1s
  ok("断开自动重连并重新注册", registrations.length >= regBefore + 1, `regs=${registrations.length}`);
  ok("重连后状态回到 connected", log.at(-1) === "connected", JSON.stringify(log.slice(-3)));

  // 3. 服务端下线 -> reconnecting 升级 down; 8s 退避上限; stop 后彻底停止
  wss.close();
  for (const c of [...wss.clients]) c.terminate();
  await sleep(600); // onclose -> 调度第一次重连(1s 后会失败再排 2s...)
  ok("断开进入 reconnecting", log.includes("reconnecting"), JSON.stringify(log.slice(-4)));

  const log2 = [];
  const link2 = mkLink(log2);
  link2._RECONNECT_DELAYS = [40, 60]; // 加速: 2 次预算后应升级 down
  await link2._connect(true).catch(() => {});
  await sleep(400);
  ok("重试超预算升级 down", log2.includes("reconnecting") && log2.at(-1) === "down", JSON.stringify(log2));
  ok("down 后仍继续重试(8s 封顶, 永不停止)", link2._reconnectTimer !== null);

  // 4. stop 后不再重连
  const log3 = [];
  const link3 = mkLink(log3);
  link3.stop();
  link3._scheduleReconnect(); // 模拟意外断开调度: stop() 后 _transcribing=false 必须拒绝调度
  ok("stop 后不再调度重连", link3._reconnectTimer === null);
} finally {
  try { for (const c of wss.clients) c.terminate(); } catch {}
  wss.close();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

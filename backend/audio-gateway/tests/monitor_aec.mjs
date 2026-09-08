// livikit_meeting Phase 0 - AEC 对照实验实时监控
// 用途:
//   1) 订阅 /ws/audio?subscribe=1 实时打印每条 transcript(谁在说, 电平多少)
//   2) 每 2s 轮询 /stats 显示链路A/B 的 bytes/active
// 用法: node tests/monitor_aec.mjs
// 判断 AEC 是否生效:
//   外放场景下, 只有 Alice 说话时, Bob 的链路A 不应产生 transcript(或电平极低);
//   若 Bob 的链路A 频繁出 transcript 且电平较高 -> 远端声音被误识别为本地语音(AEC 泄漏)。
// gateway(:18882) 已启用内部鉴权: WS 握手加 x-internal-token
import RawWebSocket from "ws";
import { patchWebSocket } from "../../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);

const BASE = "http://localhost:18882";
const WS = "ws://localhost:18882/ws/audio";

const sub = new WebSocket(`${WS}?subscribe=1`);
let lastStats = { A: 0, B: 0 };
const start = Date.now();

function ts() {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

sub.on("message", (d) => {
  try {
    const m = JSON.parse(d.toString());
    if (m.type !== "transcript") return;
    const t = ts();
    console.log(
      `[${t}] [link${m.link}] ${m.participantName.padEnd(10)} 电平=${String(m.levelDb).padStart(6)}dB 峰值=${String(m.peakAmplitude).padStart(8)}  inputSr=${m.inputSampleRate ?? "?"}  ${m.text}`
    );
  } catch {}
});

sub.on("close", () => { console.log("(monitor) 订阅断开"); process.exit(0); });

// 每 2s 轮询 stats, 观察链路活跃度与字节增长
setInterval(async () => {
  try {
    const res = await fetch(`${BASE}/stats`);
    const s = await res.json();
    const a = s.linkStats.A;
    const b = s.linkStats.B;
    const dA = a.bytes - lastStats.A;
    const dB = b.bytes - lastStats.B;
    lastStats.A = a.bytes;
    lastStats.B = b.bytes;
    const active = a.active + b.active;
    console.log(
      `[${ts()}] (stats) A: +${String(dA).padStart(8)}B active=${a.active} | B: +${String(dB).padStart(8)}B active=${b.active} | 在线链路=${active}`
    );
  } catch {}
}, 2000);

console.log(`[${ts()}] AEC 监控已启动。等待说话/外放...`);
setInterval(() => {
  if (Date.now() - start > 60 * 60 * 1000) process.exit(0);
}, 1000);

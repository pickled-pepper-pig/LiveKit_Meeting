// livekit_meeting Phase 0 - 链路B(egress sink) 自测
// 模拟 LiveKit Track Egress 客户端:
//   1) 连接 /ws/egress?room=&participant=&track=
//   2) 发送文本帧 {muted:true/false} 与 二进制 PCM 帧(pcm_s16le 48k mono)
// 验证 gateway 能正确归属 participant 并产出 transcript。
// 用法: node tests/e2e_egress.mjs
// gateway(:18882) 已启用内部鉴权: WS 握手加 x-internal-token, /stats 的 fetch 也自动带
import RawWebSocket from "ws";
import { patchWebSocket } from "../../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);
import { createServer } from "node:http";

const GATEWAY = "ws://localhost:18882";

async function fetchJson(path) {
  const res = await fetch(`http://localhost:18882${path}`);
  return res.json();
}

function synthPcm(durationMs, freq, sampleRate = 48000) {
  const n = Math.floor((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const v = Math.round(Math.sin(2 * Math.PI * freq * t) * 0.5 * 32767);
    buf.writeInt16LE(v, i * 2);
  }
  return buf;
}

function runEgress(participant, track, freq, count) {
  return new Promise((resolve) => {
    const url = `${GATEWAY}/ws/egress?room=room-aec&participant=${participant}&track=${track}`;
    const ws = new WebSocket(url);
    ws.on("open", () => {
      ws.send(JSON.stringify({ muted: false }));
      const pcm = synthPcm(200, freq);
      let sent = 0;
      const timer = setInterval(() => {
        if (sent >= count) {
          clearInterval(timer);
          ws.send(JSON.stringify({ muted: true }));
          setTimeout(() => { ws.close(); resolve(); }, 100);
          return;
        }
        ws.send(pcm, { binary: true });
        sent++;
      }, 160);
    });
  });
}

function subscribe() {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${GATEWAY}/ws/audio?subscribe=1`);
    const got = [];
    ws.on("message", (d) => got.push(JSON.parse(d.toString())));
    ws.on("open", () => setTimeout(() => { ws.close(); resolve(got); }, 11000));
  });
}

console.log("=== 链路B: 模拟 LiveKit Egress 推送 Charlie/David 音轨 ===");
const subPromise = subscribe();
await Promise.all([
  runEgress("Charlie", "TR_charlie", 440, 16),
  runEgress("David", "TR_david", 550, 16),
]);
const transcripts = await subPromise;
console.log(`收到 ${transcripts.length} 条 transcript：`);
for (const t of transcripts) {
  console.log(`  [link ${t.link}] ${t.participantName}: ${t.text} (levelDb=${t.levelDb})`);
}

const charlie = transcripts.filter((t) => t.participantName === "Charlie" && t.link === "B").length;
const david = transcripts.filter((t) => t.participantName === "David" && t.link === "B").length;
console.log(`\n链路B Charlie segments=${charlie}, David segments=${david}`);
const stats = await fetchJson("/stats");
console.log("gateway linkStats:", JSON.stringify(stats.linkStats));
if (charlie > 0 && david > 0) {
  console.log("PASS: 链路B(Track Egress)透过 gateway 按 participant 独立产出 transcript。");
} else {
  console.log("FAIL: 链路B归属异常。");
}
process.exit(0);

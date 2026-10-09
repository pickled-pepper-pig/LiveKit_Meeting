// livekit_meeting Phase 0 - audio-gateway 自测脚本
// 模拟链路A：以 WebSocket 把合成的正弦波 PCM 推给 gateway，
// 验证 Fake ASR 能正确归属 participant 并产出 transcript。
// 用法: node tests/e2e_gateway.mjs
// gateway(:18882) 已启用内部鉴权: WS 握手加 x-internal-token
import RawWebSocket from "ws";
import { patchWebSocket } from "../../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);
import { createServer } from "node:http";

const GATEWAY = "ws://localhost:18882/ws/audio";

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

function frame(partial, freq) {
  // 固定 256 字节 header(JSON 左对齐, 尾部 0 填充) + PCM, 与网关解析一致
  const header = Buffer.alloc(256);
  Buffer.from(JSON.stringify(partial)).copy(header, 0);
  const pcm = synthPcm(200, freq); // 200ms 语音帧
  return { header, pcm };
}

function runLink(link, participant, freq, count) {
  return new Promise((resolve) => {
    const ws = new WebSocket(GATEWAY);
    ws.on("open", () => {
      // 注册帧
      ws.send(JSON.stringify({ link, room: "room-aec", participant, track: `TR_${participant}`, sampleRate: 48000, channels: 1 }));
      // 推 count 个语音帧（共 count*200ms，触发 2s 分段）
      const f = frame({ participant, track: `TR_${participant}`, sampleRate: 48000, channels: 1 }, freq);
      let sent = 0;
      const timer = setInterval(() => {
        if (sent >= count) {
          clearInterval(timer);
          ws.close();
          resolve();
          return;
        }
        const msg = Buffer.concat([f.header, f.pcm]);
        ws.send(msg, { binary: true });
        sent++;
      }, 160); // 略小于 200ms，制造连续流
    });
  });
}

const server = createServer((req, res) => {
  res.writeHead(404);
  res.end();
});

// 订阅 transcript
function subscribe() {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${GATEWAY}?subscribe=1`);
    const got = [];
    ws.on("message", (d) => got.push(JSON.parse(d.toString())));
    ws.on("open", () => setTimeout(() => {
      ws.close();
      resolve(got);
    }, 10000));
  });
}

const link = "A";
console.log("=== 推送 Alice(链路A) 与 Bob(链路A) 合成语音 ===");
const subPromise = subscribe();
await Promise.all([
  runLink(link, "Alice", 220, 16), // ~3.2s
  runLink(link, "Bob", 330, 16),
]);
const transcripts = await subPromise;
console.log(`\n收到 ${transcripts.length} 条 transcript：`);
for (const t of transcripts) {
  console.log(`  [${t.link}] ${t.participantName}: ${t.text}  (levelDb=${t.levelDb})`);
}

// 检查归属是否正确
const alice = transcripts.filter((t) => t.participantName === "Alice").length;
const bob = transcripts.filter((t) => t.participantName === "Bob").length;
console.log(`\nAlice segments=${alice}, Bob segments=${bob}`);
if (alice > 0 && bob > 0) {
  console.log("PASS: participant 归属正确，链路A透过 gateway 产出独立 transcript。");
} else {
  console.log("FAIL: participant 归属异常。");
}
process.exit(0);

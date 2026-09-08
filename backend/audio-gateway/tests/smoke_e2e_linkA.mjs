// 端到端冒烟: 模拟链路A(注册帧带 asrModel + 256B header PCM) -> gateway -> asr-service -> transcript 广播
// gateway(:18882) 已启用内部鉴权: WS 握手加 x-internal-token
import RawWebSocket from "ws";
import { patchWebSocket } from "../../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);
import fs from "node:fs";

const pcm = fs.readFileSync("/tmp/sv_test.wav").subarray(44); // 16k s16le mono
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) 订阅者
const sub = new WebSocket("ws://localhost:18882/ws/audio?subscribe=1");
const events = [];
sub.on("message", (b) => {
  try { events.push(JSON.parse(b.toString())); } catch {}
});
await new Promise((r) => sub.on("open", r));

// 2) 链路A 发布者
const pub = new WebSocket("ws://localhost:18882/ws/audio");
await new Promise((r) => pub.on("open", r));
pub.send(JSON.stringify({
  link: "A", room: "e2e-room", participant: "alice", track: "client-aec",
  sampleRate: 16000, channels: 1, asrModel: "paraformer-zh-streaming",
}));
await sleep(500);

function sendFrame(chunk) {
  const header = JSON.stringify({
    link: "A", room: "e2e-room", participant: "alice", track: "client-aec",
    sampleRate: 16000, channels: 1, bytesPerSample: 2, seq: 1,
  });
  const hb = Buffer.alloc(256);
  Buffer.from(header, "utf8").copy(hb, 0, 0, 255);
  pub.send(Buffer.concat([hb, chunk]));
}

for (let off = 0; off + 32000 <= pcm.length; off += 32000) {
  sendFrame(pcm.subarray(off, off + 32000)); // 1s/帧
  await sleep(200);
}
for (let i = 0; i < 6; i++) { sendFrame(Buffer.alloc(32000)); await sleep(200); }
await sleep(6000);

const finals = events.filter((e) => e.type === "transcript" && e.kind === "final");
const partials = events.filter((e) => e.type === "transcript" && e.kind === "partial");
pub.close(); sub.close();
console.log(`partials=${partials.length} finals=${JSON.stringify(finals.map((f) => f.text))}`);
if (!finals.length) { console.error("E2E FAIL"); process.exit(1); }
console.log("E2E OK");

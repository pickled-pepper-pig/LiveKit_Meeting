// P1-A 端到端验证: 合成中文语音 -> 链路A -> gateway -> funasr -> partial/final -> 订阅者
// 用法: node test_p1a_asr.js <wav路径> <participant> [link]
// gateway(:18882) 已启用内部鉴权: WS 握手加 x-internal-token
import { WebSocket as RawWebSocket } from "ws";
import { patchWebSocket } from "../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);
import { readFileSync } from "node:fs";

const WAV = process.argv[2] || "/tmp/asr_test_16k.wav";
const PARTICIPANT = process.argv[3] || "test-user";
const LINK = process.argv[4] || "A";
const GATEWAY = "ws://localhost:18882/ws/audio";
const CHUNK_BYTES = 9600 * 2; // 9600 samples * s16le
const HEADER_SIZE = 256;

// 全局看门狗: 40s 内必须结束, 防止残留进程
setTimeout(() => {
  console.log("[test] WATCHDOG timeout, force exit");
  process.exit(2);
}, 40000);

// 解析 16k mono s16le wav
const buf = readFileSync(WAV);
const sampleRate = buf.readUInt32LE(24);
const channels = buf.readUInt16LE(22);
const bits = buf.readUInt16LE(34);
let dataOffset = 44;
// 找 data chunk(有些 wav 有 extra fmt)
let i = 12;
while (i < buf.length) {
  const id = buf.toString("ascii", i, i + 4);
  const size = buf.readUInt32LE(i + 4);
  if (id === "data") { dataOffset = i + 8; break; }
  i += 8 + size;
}
const pcm = buf.subarray(dataOffset);
console.log(`[test] wav=${WAV} sr=${sampleRate} ch=${channels} bits=${bits} pcmBytes=${pcm.length} (~${(pcm.length / sampleRate / 2).toFixed(1)}s)`);

// 尾部补 ~1.5s 静音: 让 funasr 的 VAD 检测到"语音结束" -> 流式中就产出 final(而非等 end_session 离线精修)
const SILENCE_MS = 1500;
const pcmWithSilence = Buffer.concat([pcm, Buffer.alloc((sampleRate * SILENCE_MS) / 1000 * 2)]);

function padHeader(obj) {
  const s = JSON.stringify(obj);
  return Buffer.concat([Buffer.from(s), Buffer.alloc(HEADER_SIZE - s.length)]);
}

// 订阅者
const sub = new WebSocket(`${GATEWAY}?subscribe=1`);
const seen = { partial: 0, final: 0 };
sub.on("message", (d) => {
  const evt = JSON.parse(d.toString());
  if (evt.type === "asr_status") {
    console.log(`[SUB] asr_status: ${evt.status}${evt.participant ? ` ${evt.participant}` : ""}`);
    return;
  }
  if (evt.type === "transcript") {
    if (evt.kind === "partial") seen.partial++;
    else seen.final++;
    console.log(`[SUB] ${evt.kind} [${evt.link}] ${evt.participantName}: ${evt.text}${evt.asrModel ? ` (${evt.asrModel})` : ""}`);
  }
});

// 链路A/B 推流端
const ws = new WebSocket(GATEWAY);
ws.on("open", () => {
  ws.send(JSON.stringify({
    link: LINK, room: "room-p1a", participant: PARTICIPANT,
    track: `TR_TEST_${Date.now()}`, sampleRate, channels, bytesPerSample: 2,
  }));
  console.log(`[test] REGISTER link=${LINK} participant=${PARTICIPANT}`);

  // 按 9600 samples 攒包推送(与网关 chunk 对齐), 间隔模拟实时流
  let off = 0;
  const timer = setInterval(() => {
    if (off >= pcmWithSilence.length) {
      clearInterval(timer);
      console.log("[test] audio push done, 等 final...");
      setTimeout(() => ws.close(), 4000);
      return;
    }
    const chunk = pcmWithSilence.subarray(off, off + CHUNK_BYTES);
    off += chunk.length;
    ws.send(Buffer.concat([padHeader({ participant: PARTICIPANT, track: "TR_TEST", sampleRate, channels, bytesPerSample: 2 }), chunk]));
  }, 60);
});

ws.on("close", (code, reason) => {
  console.log(`[test] sender closed code=${code}`);
  setTimeout(() => {
    console.log(`[test] RESULT: partial=${seen.partial} final=${seen.final}`);
    process.exit(0);
  }, 1000);
});
ws.on("error", (e) => { console.error("[test] sender error", e.message); process.exit(1); });
sub.on("error", (e) => { console.error("[test] sub error", e.message); process.exit(1); });

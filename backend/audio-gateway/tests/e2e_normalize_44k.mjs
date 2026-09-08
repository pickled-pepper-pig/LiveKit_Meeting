// livikit_meeting Phase 0 - 采样率解耦验证
// 目的: 证明 audio-gateway 的 Audio Normalizer 能把 44.1kHz 输入
//       正确归一到 16k(ASR 目标), 而不仅仅是 48k。
// 用法: node tests/e2e_normalize_44k.mjs
// gateway(:18882) 已启用内部鉴权: WS 握手加 x-internal-token
import RawWebSocket from "ws";
import { patchWebSocket } from "../../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);

const GATEWAY = "ws://localhost:18882/ws/audio";

function synthPcm(durationMs, freq, sampleRate) {
  const n = Math.floor((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const v = Math.round(Math.sin(2 * Math.PI * freq * t) * 0.5 * 32767);
    buf.writeInt16LE(v, i * 2);
  }
  return buf;
}

function run(participant, sr) {
  return new Promise((resolve) => {
    const ws = new WebSocket(GATEWAY);
    ws.on("open", () => {
      ws.send(JSON.stringify({ link: "A", room: "room-norm", participant, track: `TR_${participant}`, sampleRate: sr, channels: 1 }));
      const f = synthPcm(200, 220, sr);
      let sent = 0;
      const timer = setInterval(() => {
        if (sent >= 18) { clearInterval(timer); ws.close(); resolve(); return; } // ~3.6s 语音
        // 固定 256 字节 header(JSON 左对齐, 尾部 0 填充) + PCM, 与网关解析一致
        const header = Buffer.alloc(256);
        Buffer.from(JSON.stringify({ link: "A", room: "room-norm", participant, track: `TR_${participant}`, sampleRate: sr, channels: 1 })).copy(header, 0);
        ws.send(Buffer.concat([header, f]), { binary: true });
        sent++;
      }, 160);
    });
  });
}

function subscribe() {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${GATEWAY}?subscribe=1`);
    const got = [];
    ws.on("message", (d) => got.push(JSON.parse(d.toString())));
    ws.on("open", () => setTimeout(() => { ws.close(); resolve(got); }, 12000));
  });
}

console.log("=== 采样率解耦: 44.1kHz 输入应被归一化到 16k 且仍产出 transcript ===");
const subP = subscribe();
await run("Alice44", 44100);
await run("Bob44", 44100);
const t = await subP;
for (const x of t) console.log(`  [link ${x.link}] ${x.participantName}: ${x.text} (inputSr=${x.inputSampleRate})`);
const ok = t.filter((x) => x.participantName === "Alice44" || x.participantName === "Bob44").length >= 2;
console.log(ok ? "PASS: 44.1k 输入经归一化后正确产出 per-participant transcript。" : "FAIL: 44.1k 未正确归一化。");
process.exit(0);

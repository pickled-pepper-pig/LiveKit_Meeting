// livekit_meeting Phase 0 - AEC 对照自动模拟
// 说明:
//   真实 AEC 回声消除必须用真实外放/麦克风才能测(见 README 验证清单)。
//   本脚本用于验证"判断管线"可用:
//   同时给链路A 推两路合成语音:
//     Alice: 正常说话电平(≈-6dB)   -> 应触发 transcript
//     Bob  : 模拟"AEC 残留泄漏"(≈-33dB, 远端声音漏进本地麦克风的水平) -> 应低电平或不触发
//   以此演示 AEC 对照实验里"谁在说话/谁是泄漏"如何从电平区分。
// 用法: node tests/simulate_aec.mjs
// gateway(:18882) 已启用内部鉴权: WS 握手加 x-internal-token
import RawWebSocket from "ws";
import { patchWebSocket } from "../../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);

const GATEWAY = "ws://localhost:18882/ws/audio";

function synthPcm(durationMs, freq, amp, sampleRate = 48000) {
  const n = Math.floor((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const v = Math.round(Math.sin(2 * Math.PI * freq * t) * amp * 32767);
    buf.writeInt16LE(v, i * 2);
  }
  return buf;
}

function run(participant, amp, freq, count) {
  return new Promise((resolve) => {
    const ws = new WebSocket(GATEWAY);
    ws.on("open", () => {
      ws.send(JSON.stringify({ link: "A", room: "room-aec", participant, track: `TR_${participant}`, sampleRate: 48000, channels: 1 }));
      const f = synthPcm(200, freq, amp);
      let sent = 0;
      const timer = setInterval(() => {
        if (sent >= count) {
          clearInterval(timer);
          ws.close();
          resolve();
          return;
        }
        const header = Buffer.alloc(256);
        Buffer.from(JSON.stringify({ link: "A", room: "room-aec", participant, track: `TR_${participant}`, sampleRate: 48000, channels: 1 })).copy(header, 0);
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
    ws.on("open", () => setTimeout(() => { ws.close(); resolve(got); }, 9000));
  });
}

console.log("=== AEC 对照模拟 ===");
console.log("Alice: 正常说话电平(amp=0.5, ≈-6dB)  -> 应触发 transcript");
console.log("Bob  : 模拟 AEC 残留泄漏(amp=0.02, ≈-34dB, 远端声音漏进麦克风的水平) -> 应低电平或不触发\n");
const subP = subscribe();
await Promise.all([
  run("AliceSpeak", 0.5, 220, 16),
  run("BobEcho", 0.02, 330, 16),
]);
const t = await subP;
const alice = t.filter((x) => x.participantName === "AliceSpeak");
const bob = t.filter((x) => x.participantName === "BobEcho");
console.log(`Alice(正常说话) transcripts=${alice.length}:`);
for (const x of alice) console.log(`  [link${x.link}] ${x.participantName} 电平=${x.levelDb}dB 峰值=${x.peakAmplitude}`);
console.log(`Bob(AEC泄漏)   transcripts=${bob.length}:`);
for (const x of bob) console.log(`  [link${x.link}] ${x.participantName} 电平=${x.levelDb}dB 峰值=${x.peakAmplitude}`);

const ok = alice.length > 0 && bob.length === 0;
console.log(`\n结论: ${ok
  ? "AEC 对照判断管线可用: 正常说话触发, 泄漏不触发(或电平极低被 VAD 阈值过滤)。真实回声消除仍需物理外放验证。"
  : "观察: 泄漏也触发了 -> 若为真实场景说明 AEC 未滤净; 模拟中可通过调低 VAD 阈值改进。"}`);
process.exit(0);

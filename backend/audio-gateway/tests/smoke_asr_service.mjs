// 冒烟: 协议握手 + 空音频 end_session 收尾(paraformer 与 SenseVoice 两种模型)
import WebSocket from "ws";
import crypto from "node:crypto";

const SR = 16000;
const CHUNK = 9600;

function silenceChunk() {
  return Buffer.alloc(CHUNK * 2).toString("base64");
}

async function runModel(model) {
  const ws = new WebSocket("ws://localhost:18891");
  await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  ws.send(JSON.stringify({ action: "start_session", room: "smoke", participant: "p1", speaker_name: "p1", asr_model: model }));

  const got = await new Promise((res) => {
    let started = false, final = null;
    const timer = setTimeout(() => res({ started, final }), 6000);
    ws.on("message", (buf) => {
      const d = JSON.parse(buf.toString());
      if (d.session_started) {
        started = true;
        // 送 3 包静音 + 结束
        for (let i = 0; i < 3; i++) ws.send(JSON.stringify({ action: "audio_chunk", audio: silenceChunk() }));
        ws.send(JSON.stringify({ action: "end_session" }));
      } else if (Array.isArray(d.segments) || typeof d.transcript === "string") {
        final = d;
        clearTimeout(timer);
        res({ started, final });
      }
    });
  });
  ws.close();
  console.log(`[${model}] started=${got.started} final=${JSON.stringify(got.final)}`);
  if (!got.started || !got.final) { console.error(`[${model}] FAIL`); process.exit(1); }
}

await runModel("paraformer-zh-streaming");
await runModel("SenseVoiceSmall");
console.log("SMOKE OK");

// 真音冒烟: 用 macOS say 生成的 16k wav 推给 asr-service, 验证两种模型出字
import WebSocket from "ws";
import fs from "node:fs";

const SR = 16000, CHUNK = 9600;
const wav = fs.readFileSync("/tmp/sv_test.wav");
// 跳 44 字节 WAV 头 -> s16le
const pcm = wav.subarray(44);

async function runModel(model) {
  const ws = new WebSocket("ws://localhost:18891");
  await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  ws.send(JSON.stringify({ action: "start_session", room: "smoke", participant: "p1", speaker_name: "p1", asr_model: model }));
  const events = [];
  ws.on("message", (buf) => events.push(JSON.parse(buf.toString())));
  await new Promise((r) => setTimeout(r, 300));

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let off = 0; off + CHUNK * 2 <= pcm.length; off += CHUNK * 2) {
    ws.send(JSON.stringify({ action: "audio_chunk", audio: pcm.subarray(off, off + CHUNK * 2).toString("base64") }));
    await sleep(120); // 近似实时
  }
  // 静音触发句尾
  for (let i = 0; i < 8; i++) { ws.send(JSON.stringify({ action: "audio_chunk", audio: Buffer.alloc(CHUNK * 2).toString("base64") })); await sleep(120); }
  ws.send(JSON.stringify({ action: "end_session" }));
  // end_session 的 flush 含标点恢复推理, 可能耗时数秒
  await sleep(8000);
  ws.close();
  const finals = events.filter((e) => Array.isArray(e.segments)).flatMap((e) => e.segments.map((s) => s.text));
  const partials = events.filter((e) => typeof e.text === "string" && e.text).map((e) => e.text);
  const processing = events.some((e) => e.processing);
  console.log(`[${model}] partials=${partials.slice(-1)[0] ?? "-"} | finals=${JSON.stringify(finals)} | processing=${processing}`);
  if (!finals.length) { console.error(`[${model}] FAIL: 无 final`); process.exit(1); }
}

await runModel("paraformer-zh-streaming");
await runModel("SenseVoiceSmall");
console.log("REAL-AUDIO OK");

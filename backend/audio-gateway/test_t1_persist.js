// Track 1 - 转写持久化自检:
//   1) 推一段真实录音(链路A) -> funasr -> final 落库
//   2) 断开连接 -> 触发参会者离开 + 会议结束
//   3) 查询 /transcript?room= 与 /meetings 验证持久化结果
// 用法: node test_t1_persist.js <wav> <participant> [room]
// gateway(:18882) 已启用内部鉴权: WS 握手加 header, 本脚本用 http.get 故手工带 token
import { WebSocket as RawWebSocket } from "ws";
import { patchWebSocket, authHeaders } from "../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);
import { readFileSync } from "node:fs";
import http from "node:http";

const WAV = process.argv[2] || "/tmp/p1c/alice.wav";
const PARTICIPANT = process.argv[3] || "Alice";
const ROOM = process.argv[4] || `room-t1`;
const GATEWAY = "ws://localhost:18882/ws/audio";
const HTTP = "http://localhost:18882";
const CHUNK_BYTES = 9600 * 2;
const HEADER_SIZE = 256;

setTimeout(() => { console.log("[t1] WATCHDOG timeout"); process.exit(2); }, 45000);

const buf = readFileSync(WAV);
const sampleRate = buf.readUInt32LE(24);
const channels = buf.readUInt16LE(22);
let dataOffset = 44;
let i = 12;
while (i < buf.length) {
  const id = buf.toString("ascii", i, i + 4);
  const size = buf.readUInt32LE(i + 4);
  if (id === "data") { dataOffset = i + 8; break; }
  i += 8 + size;
}
const pcm = buf.subarray(dataOffset);
console.log(`[t1] wav=${WAV} pcmBytes=${pcm.length} (~${(pcm.length / sampleRate / 2).toFixed(1)}s)`);
const pcmWithSilence = Buffer.concat([pcm, Buffer.alloc((sampleRate * 1500) / 1000 * 2)]);

function padHeader(obj) {
  const s = JSON.stringify(obj);
  return Buffer.concat([Buffer.from(s), Buffer.alloc(HEADER_SIZE - s.length)]);
}

function httpGet(path) {
  return new Promise((resolve, reject) => {
    http.get(HTTP + path, { headers: authHeaders() }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => resolve(JSON.parse(d)));
    }).on("error", reject);
  });
}

const seen = { partial: 0, final: 0 };
const sub = new WebSocket(`${GATEWAY}?subscribe=1`);
sub.on("message", (d) => {
  const evt = JSON.parse(d.toString());
  if (evt.type === "transcript") {
    if (evt.kind === "partial") seen.partial++;
    else seen.final++;
    console.log(`[SUB] ${evt.kind} ${evt.participantName}: ${evt.text}`);
  }
});

const ws = new WebSocket(GATEWAY);
ws.on("open", () => {
  ws.send(JSON.stringify({ link: "A", room: ROOM, participant: PARTICIPANT, track: `TR_T1_${Date.now()}`, sampleRate, channels, bytesPerSample: 2 }));
  console.log(`[t1] REGISTER room=${ROOM} participant=${PARTICIPANT}`);

  let off = 0;
  const timer = setInterval(() => {
    if (off >= pcmWithSilence.length) {
      clearInterval(timer);
      console.log("[t1] audio push done, 等 final...");
      setTimeout(() => ws.close(), 4000);
      return;
    }
    const chunk = pcmWithSilence.subarray(off, off + CHUNK_BYTES);
    off += chunk.length;
    ws.send(Buffer.concat([padHeader({ participant: PARTICIPANT, track: "TR_T1", sampleRate, channels, bytesPerSample: 2 }), chunk]));
  }, 60);
});

ws.on("close", async () => {
  console.log("[t1] sender closed, 等 end_session finalize 回推(~8s)...");
  // 等 endParticipant 的 finalize(离线精修) + 落库完成, 窗口 END_FLUSH_MS=8000ms
  await new Promise((r) => setTimeout(r, 9000));
  const t = await httpGet(`/transcript?room=${ROOM}`);
  const m = await httpGet("/meetings");

  console.log(`[t1] == transcript room=${ROOM} count=${t.count} ==`);
  for (const s of t.segments) {
    console.log(`[t1]   #${s.id} ${s.speaker}${s.speakerOverridden ? "(覆盖)" : ""}: ${s.text} [${s.endMs}ms lat=${s.latencyMs}]`);
  }
  console.log(`[t1] meeting=${JSON.stringify({ status: t.meeting?.status, participants: t.meeting?.participantCount }) }`);
  const myMeeting = m.meetings.find((x) => x.roomName === ROOM);
  console.log(`[t1] listMeetings: room=${myMeeting?.roomName} status=${myMeeting?.status} segments=${myMeeting?.segmentCount}`);
  console.log(`[t1] RESULT: final=${seen.final} persisted=${t.count} meetingStatus=${t.meeting?.status}`);
  process.exit(0);
});
ws.on("error", (e) => { console.error("[t1] sender error", e.message); process.exit(1); });
sub.on("error", (e) => { console.error("[t1] sub error", e.message); process.exit(1); });

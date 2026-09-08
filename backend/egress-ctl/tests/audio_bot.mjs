// Phase 1-E 验证辅助: 音频 bot —— 用 rtc-node 模拟参会者入会并持续发布音频
// (无头环境没有真麦克风, 用正弦波合成音频; 用于验证 RoomComposite 录制能拿到真实媒体)
//
// 用法: node tests/audio_bot.mjs <room> <identity> <durationSec> [freqHz]
//   例: node tests/audio_bot.mjs seminar-aec BotA 30 440
import {
  Room, RoomEvent, LocalAudioTrack, AudioSource, AudioFrame, TrackSource,
} from "@livekit/rtc-node";
import { AccessToken } from "livekit-server-sdk";

const [ROOM, IDENTITY, DUR_SEC, FREQ] = [
  process.argv[2] ?? "seminar-aec",
  process.argv[3] ?? "BotA",
  Number(process.argv[4] ?? 30),
  Number(process.argv[5] ?? 440),
];
// 令牌来源(优先级从高到低):
//   LK_TOKEN=...           外部签好的 join token(回归用: 由被测服务 /api/token 签发,
//                          这样 token 里的 identity/roomAdmin 与产品链路完全一致)
//   LK_ADMIN=1             自行签发并带上 roomAdmin(仅需服务端管控权限的场景)
//   默认                    自行签发普通成员令牌
// 注: 特权接口(/api/moderate 等)现在只认 join token, bot 若走默认分支将无法测试主持人路径。
const URL = process.env.LIVEKIT_WS ?? "ws://localhost:18880";
const KEY = "devkey";
const SECRET = "devsecret_please_change_in_production";
const SAMPLE_RATE = 48000;

const externalToken = String(process.env.LK_TOKEN ?? "").trim();
let token;
if (externalToken) {
  token = externalToken;
} else {
  const tok = new AccessToken(KEY, SECRET, { identity: IDENTITY, ttl: 60 * 60 });
  tok.addGrant({
    roomJoin: true,
    room: ROOM,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
    canUpdateOwnMetadata: true,
    ...(process.env.LK_ADMIN === "1" ? { roomAdmin: true } : {}),
  });
  token = await tok.toJwt();
}

const room = new Room({ autoDispose: false });
room.on(RoomEvent.Disconnected, () => console.log(`[bot:${IDENTITY}] disconnected`));

// MODERATE_DETECT=1: 监听服务端定向下发的主持人控制帧并打印(供回归断言)
if (process.env.MODERATE_DETECT === "1") {
  room.on(RoomEvent.DataReceived, (payload, participant) => {
    try {
      const msg = JSON.parse(new TextDecoder().decode(payload));
      if (msg?.type === "moderate") console.log(`MODERATE_FRAME ${JSON.stringify(msg.cmds)} fromServer=${!participant}`);
    } catch {}
  });
}

// ENDED_DETECT=1: 监听房间元数据里的 ended 标记(主持人结束全员会议的广播终点,
// 前端就是靠这个事件把全员退回创建页的)
let seeEnded = () => {};
if (process.env.ENDED_DETECT === "1") {
  seeEnded = (metadata, who) => {
    try {
      const m = JSON.parse(metadata || "{}");
      if (m.ended === true) console.log(`ENDED_SEEN by=${who} host=${m.host ?? "-"}`);
    } catch {}
  };
  room.on(RoomEvent.RoomMetadataChanged, (metadata) => seeEnded(metadata, IDENTITY));
}

await room.connect(URL, token);
seeEnded(room.metadata, IDENTITY); // 入会时已存在的标记也算收到
console.log(`[bot:${IDENTITY}] connected to ${ROOM}`);

const source = new AudioSource(SAMPLE_RATE, 1);
const track = LocalAudioTrack.createAudioTrack("microphone", source);
await room.localParticipant.publishTrack(track, { source: TrackSource.Microphone });
console.log(`[bot:${IDENTITY}] audio track published (${DUR_SEC}s, ${FREQ}Hz)`);

// 20ms 一帧持续推正弦波
const frameSamples = Math.floor(SAMPLE_RATE * 0.02);
const total = Math.floor(SAMPLE_RATE * DUR_SEC);
let sent = 0;
let phase = 0;
const step = (2 * Math.PI * FREQ) / SAMPLE_RATE;
while (sent < total) {
  const n = Math.min(frameSamples, total - sent);
  const data = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    data[i] = Math.round(Math.sin(phase) * 0.3 * 32767);
    phase += step;
  }
  await source.captureFrame(new AudioFrame(data, SAMPLE_RATE, 1, 16));
  sent += n;
  if (sent % (SAMPLE_RATE) === 0) console.log(`[bot:${IDENTITY}] ${sent / SAMPLE_RATE}s sent`);
  await new Promise((r) => setTimeout(r, 18)); // 略快于实时
}

await new Promise((r) => setTimeout(r, 500));
await room.disconnect(true);
console.log(`[bot:${IDENTITY}] done`);
process.exit(0);

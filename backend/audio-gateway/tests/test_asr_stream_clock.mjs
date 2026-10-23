// 转写时间戳的墙钟锚定: 音频流位置 -> 墙钟 必须由"帧到达时刻"决定
//
// 背景(2026-10-22 会议 170 / SL-20261022-9da44e81 实测): 原先 startMs/endMs =
//   "ASR 会话建立的墙钟 + 段在音频流里的偏移", 隐含"音频流严格按墙钟 1:1 推进"。
//   拿 egress 录音做语音活动包络、与库里 385 段按 3 分钟滑窗拟合 IoU 后可见:
//   偏移从开场 +2.26s 线性涨到 60 分钟 +8.0s (5.64s/小时), 用户侧的表现是
//   "播放头 16:17 时听到的是标注 16:09 那句话" —— 字幕高亮跑到声音前面。
//   同一批库内时间戳的纯账面算法也印证了方向: 主流会话 373 条 final 的 EndMs 差
//   (=音频流推进) 3467.40s 对 CreatedAt 差(=墙钟) 3471.82s, 少 1273ppm。
//   "谁吃掉的时间"没有定论(已排除 normalizer 逐帧 floor: 20ms 帧换算到 16k 正好 320 个
//   样本, 无残余可截), 但本修复不依赖成因 —— 锚点表只承认"真的进了流的音频"。
//
// 本测试用可控的"到达时刻"复现两类偏差, 断言时间戳贴着墙钟走:
//   A) 稳态丢样: 每 20ms 音频晚 1ms 到达 -> 一万帧后累计 5s
//   B) 断线缺口: 未连接期间只缓冲 2s、其余整帧丢弃 -> 墙钟比流位置多走 3s
// 两类场景同时断言"旧算法(会话起点+偏移)确实会错开 ≥2s", 否则测试形同虚设。
//
// 用法: node tests/test_asr_stream_clock.mjs
import { WebSocketServer } from "ws";
import { AsrSessionManager } from "../src/asr/asrSessionManager.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 60000);

const SAMPLES_PER_CHUNK = 320;   // 20ms @16k
const FINAL_EVERY = 50;          // 每 50 包(=1s 音频)回一条 final

// ---- 假 asr-service: 段位置完全按"实际收到的采样数"计算, 与真 asr-service 口径一致 ----
// (不硬编码脚本, 这样"未连接期间被丢弃的帧"会自然反映在流位置上, 正是场景 B 要考的)
const wss = new WebSocketServer({ port: 0 });
wss.on("connection", (ws) => {
  let chunks = 0;
  let samples = 0;
  ws.on("message", (buf) => {
    let m;
    try { m = JSON.parse(buf.toString("utf8")); } catch { return; }
    if (m.action === "start_session") {
      ws.send(JSON.stringify({ session_started: true, session_id: `S${Math.random().toString(36).slice(2, 8)}` }));
      return;
    }
    if (m.action !== "audio_chunk") return;
    const n = Buffer.from(m.audio, "base64").length / 2;
    const startSec = samples / 16000;
    samples += n;
    chunks += 1;
    if (chunks % FINAL_EVERY !== 0) return;
    ws.send(JSON.stringify({
      segments: [{ text: `段@${startSec.toFixed(2)}`, start: startSec, end: samples / 16000 }],
    }));
  });
});
const url = `ws://localhost:${wss.address().port}`;

const finals = [];
const mgr = new AsrSessionManager({
  url,
  chunkSamples: SAMPLES_PER_CHUNK,
  maxSessions: 4,
  onTranscript: (t) => { if (t.kind === "final") finals.push(t); },
  onStatus: () => {},
  log: () => {},
});

const pcm = Buffer.alloc(SAMPLES_PER_CHUNK * 2, 1);
// 旧算法会给出的时间戳(用来证明本测试确实有区分度)
const legacyStamp = (s, streamSec) => s.sessionStartWallMs + streamSec * 1000;
const maxAbsErr = (rows, expect) => rows.reduce((mx, r) => Math.max(mx, Math.abs(r.startMs - expect(r))), 0);

try {
  // ================= 场景 A: 稳态丢样(流时钟每秒比墙钟慢 5%) =================
  const T0 = Date.now();
  const sA = mgr.getOrCreate({ room: "clock-room", participant: "Alice", asrModel: "SenseVoiceSmall" });
  for (let i = 0; i < 50 && sA.state !== "connected"; i++) await sleep(100);
  ok("A 会话已建立", sA.state === "connected", `state=${sA.state}`);

  const N_A = 5000; // 100s 音频, 每帧到达间隔 21ms(合成时间轴)
  for (let i = 0; i < N_A; i++) sA.feedPcm(pcm, T0 + (i + 1) * 21);
  const wantA = N_A / FINAL_EVERY;
  for (let i = 0; i < 100 && finals.length < wantA; i++) await sleep(100);
  ok(`A 收满 ${wantA} 条 final`, finals.length === wantA, `got=${finals.length}`);

  // 帧 i 承载 20ms 音频、每 21ms 到一帧 -> 流位置 sec 对应墙钟 T0+1+sec*1.05
  const expectA = (r) => T0 + 1 + r.seg.start * 1000 * (21 / 20);
  const errA = maxAbsErr(finals, expectA);
  ok("A 时间戳贴合墙钟(累计漂移被吸收)", errA <= 80, `最大偏差=${errA.toFixed(1)}ms`);
  const legacyErrA = finals.reduce((mx, r) => Math.max(mx, Math.abs(legacyStamp(sA, r.seg.start) - expectA(r))), 0);
  ok("A 旧算法确实会错开 ≥3s(否则测试无区分度)", legacyErrA >= 3000, `旧算法最大偏差=${(legacyErrA / 1000).toFixed(2)}s`);
  const lastA = finals[finals.length - 1];
  ok("A 末段偏差方向正确(不再一路提前)", Math.abs(lastA.startMs - expectA(lastA)) <= 80,
    `末段 流=${lastA.seg.start.toFixed(1)}s 标注=${new Date(lastA.startMs).toISOString().slice(14, 23)} 应为=${new Date(expectA(lastA)).toISOString().slice(14, 23)}`);

  // ================= 场景 B: 未连接期间的音频缺口 =================
  const finalsB0 = finals.length;
  // 用真实当前时刻起算: 假 asr-service 的 onOpen 落在"断线故事"的开头, 与线上重连时
  // sessionStartWallMs 被刷成 Date.now() 的情形同构(旧算法因此把缺口算成了"还没说到")
  const T1 = Date.now();
  const sB = mgr.getOrCreate({ room: "clock-room", participant: "Bob", asrModel: "SenseVoiceSmall" });
  ok("B 会话尚未连接(才能复现断线缓冲语义)", sB.state === "connecting", `state=${sB.state}`);

  // 断线 5s: 只有前 2s 进缓冲(=会进流), 后 3s 整帧丢弃; 恢复后墙钟比流位置多走 3s
  for (let i = 0; i < 150; i++) sB.feedPcm(pcm, T1 + (i + 1) * 20);          // 0~3s
  for (let i = 150; i < 350; i++) sB.feedPcm(pcm, T1 + (i + 1) * 20);         // 3~7s(全部超限丢弃)
  for (let i = 0; i < 100 && sB.state !== "connected"; i++) await sleep(100);
  ok("B 会话已建立", sB.state === "connected", `state=${sB.state}`);
  const bufferedSec = sB.streamEndSec;
  ok("B 缓冲上限生效(只留下 2s 音频, 丢弃的帧不进流)", Math.abs(bufferedSec - 2.0) <= 0.02,
    `进流=${bufferedSec.toFixed(3)}s / 断线=${(350 * 20 / 1000).toFixed(1)}s`);

  // 恢复推送: 流位置从 2s 继续, 但墙钟已经在 T1+7s
  for (let j = 0; j < 200; j++) sB.feedPcm(pcm, T1 + 7_000 + (j + 1) * 20);
  // 假 asr-service 按"连接内累计采样"每 1s 回一条: 补发的 2s 也占两条, 共 (100+200)/50
  const wantB = 300 / FINAL_EVERY;
  for (let i = 0; i < 100 && finals.length < finalsB0 + wantB; i++) await sleep(100);
  const rowsB = finals.slice(finalsB0);
  ok(`B 收满 ${wantB} 条 final`, rowsB.length === wantB, `got=${rowsB.length}`);

  // 缺口之后的段: 流位置 sec(≥2) 对应墙钟 T1+7000+(sec−2)*1000
  const tailB = rowsB.filter((r) => r.seg.start >= bufferedSec + 1.0);
  const expectB = (r) => T1 + 7_000 + (r.seg.start - bufferedSec) * 1000;
  ok("B 缺口后的时间戳跟着墙钟跳(不留在旧偏移上)", tailB.length > 0 && maxAbsErr(tailB, expectB) <= 120,
    `样本=${tailB.length} 最大偏差=${tailB.length ? maxAbsErr(tailB, expectB).toFixed(1) : "—"}ms`);
  const legacyErrB = tailB.length ? Math.abs(legacyStamp(sB, tailB[0].seg.start) - expectB(tailB[0])) : 0;
  ok("B 旧算法在缺口处确实错开 ≥2s(重连跳变的成因)", legacyErrB >= 2000, `旧算法偏差≈${(legacyErrB / 1000).toFixed(2)}s`);
  ok("B 时间戳仍是整数(落库 sql.BigInt 的硬要求)", rowsB.every((r) => Number.isInteger(r.startMs) && Number.isInteger(r.endMs)));
  ok("B 段起止单调不倒退", rowsB.every((r) => r.endMs > r.startMs) &&
    rowsB.every((r, i) => i === 0 || r.startMs >= rowsB[i - 1].startMs));
} finally {
  mgr.closeAll();
  wss.close();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

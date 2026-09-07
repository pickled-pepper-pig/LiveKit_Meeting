// 声纹观测值 spkSim 透传: asr-service final -> gateway transcript 事件 -> 落库行
//
// 背景: asr-service(SPK_ENABLED=true)在 final 段上附带 spk_sim_self(与该采集端既往声纹的
//   cosine)。gateway 的存储层(transcriptStore/sqlServerStore)早已按 seg.spkSim?.self 落库,
//   但 participantAsrSession 的 final 分支从来没把这个字段搬进事件 —— 于是 SpkSimSelf 恒 NULL,
//   声纹功能"跑起来了但数据一个字没落"。本测试锁住这条链路的三段:
//     1) 协议 -> 事件: seg.spk_sim_self -> evt.spkSim.self
//     2) 事件 -> 落库: evt.spkSim.self -> row.spkSimSelf(其余两列恒 NULL)
//     3) 脏数据: 缺字段/非数值/NaN 一律不挂 spkSim(落 NULL), 不能挂出 {self: undefined}
//
// 覆盖两条 final 来源: audio_chunk 回推 与 end_session 收尾回推(后者走 state=closing 销毁分支)。
//
// 用法: node tests/test_spk_sim_passthrough.mjs
import { WebSocketServer } from "ws";
import { AsrSessionManager } from "../src/asr/asrSessionManager.js";
import { MemoryTranscriptStore } from "../src/persistence/transcriptStore.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 30000);

// ---- 假 asr-service ----
// 收到第 N 个 audio_chunk 就按 scripted 下发一条 final, 便于精确控制"哪些段带声纹值"。
// scripted 由每个连接建立时重置(见 currentScript), end_session 则回放 tailScript。
let currentScript = [];
const tailScript = [{ text: "收尾段带声纹", start: 9.0, end: 9.8, spk_sim_self: 0.66 }];

const wss = new WebSocketServer({ port: 0 });
wss.on("connection", (ws) => {
  let chunks = 0;
  ws.on("message", (buf) => {
    let m;
    try { m = JSON.parse(buf.toString("utf8")); } catch { return; }
    if (m.action === "start_session") {
      ws.send(JSON.stringify({ session_started: true, session_id: `S${Math.random().toString(36).slice(2, 8)}` }));
      return;
    }
    if (m.action === "audio_chunk") {
      const seg = currentScript[chunks++];
      if (!seg) return;
      if (seg.__partial) { ws.send(JSON.stringify({ text: seg.__partial })); return; }
      ws.send(JSON.stringify({ segments: [seg] }));
      return;
    }
    if (m.action === "end_session") {
      ws.send(JSON.stringify({ transcript: tailScript.map((s) => s.text).join(""), segments: tailScript }));
    }
  });
});
const url = `ws://localhost:${wss.address().port}`;

const transcripts = [];
const store = new MemoryTranscriptStore();
const mgr = new AsrSessionManager({
  url,
  chunkSamples: 320, // 20ms/包, 一次 feed 正好触发一个 audio_chunk
  maxSessions: 4,
  onTranscript: (t) => {
    transcripts.push(t);
    if (t.kind === "final") store.appendSegment(t); // 与 index.js broadcastTranscript 一致
  },
  onStatus: () => {},
  log: () => {},
});

const pcm = Buffer.alloc(640, 1); // 20ms @16k mono s16le

try {
  const s = mgr.getOrCreate({ room: "spk-room", participant: "Alice", asrModel: "SenseVoiceSmall" });
  for (let i = 0; i < 30 && s.state !== "connected"; i++) await sleep(100);
  ok("session connected", s.state === "connected", `state=${s.state}`);

  // 1. 四种段: 带相似度 / 不带(asr-service 未开启或历史不足) / 脏字符串 / NaN
  currentScript = [
    { text: "第一句带声纹", start: 1.0, end: 2.0, spk_sim_self: 0.8123 },
    { text: "第二句没声纹", start: 2.5, end: 3.0 },
    { text: "第三句脏数据", start: 3.5, end: 4.0, spk_sim_self: "0.9" },
    { text: "第四句NaN", start: 4.5, end: 5.0, spk_sim_self: Number.NaN },
  ];
  for (let i = 0; i < 4; i++) mgr.feed("spk-room", "Alice", pcm);
  for (let i = 0; i < 30 && transcripts.filter((t) => t.kind === "final").length < 4; i++) await sleep(100);

  const finals = transcripts.filter((t) => t.kind === "final");
  ok("4 条 final 全部到达", finals.length === 4, `count=${finals.length}`);

  ok("spk_sim_self -> evt.spkSim.self", finals[0]?.spkSim?.self === 0.8123, JSON.stringify(finals[0]?.spkSim));
  ok("事件仍是可广播的 transcript", finals[0]?.type === "transcript" && finals[0]?.room === "spk-room" && finals[0]?.participant === "Alice");
  ok("原有字段未被破坏(text/startMs/isFinal)", finals[0]?.text === "第一句带声纹" && finals[0]?.isFinal === true && Number.isInteger(finals[0]?.startMs));

  ok("服务端未下发时不挂 spkSim(不能是 {self: undefined})",
    "spkSim" in finals[1] === false, `spkSim=${JSON.stringify(finals[1]?.spkSim)}`);
  ok("字符串相似度不采纳(类型未校验会被 JSON 序列化成落库脏值)",
    "spkSim" in finals[2] === false, `spkSim=${JSON.stringify(finals[2]?.spkSim)}`);
  ok("NaN 不采纳(SQL FLOAT 会存成 NaN 而不可比较)",
    "spkSim" in finals[3] === false, `spkSim=${JSON.stringify(finals[3]?.spkSim)}`);

  // 2. 落库映射
  await sleep(200);
  const rows = store.segments.get("spk-room") ?? [];
  ok("4 条 final 落库", rows.length === 4, `rows=${rows.length}`);
  ok("row.spkSimSelf 落库正确", rows[0]?.spkSimSelf === 0.8123, `spkSimSelf=${rows[0]?.spkSimSelf}`);
  ok("无相似度时 spkSimSelf 为 NULL(不是 undefined/0)",
    rows[1]?.spkSimSelf === null && rows[2]?.spkSimSelf === null && rows[3]?.spkSimSelf === null,
    `[${rows.slice(1).map((r) => String(r.spkSimSelf)).join(", ")}]`);
  ok("第一档不改写归属: speaker 仍是采集端本人", rows[0]?.speaker === "Alice" && rows[0]?.speakerOverridden === false);
  ok("第二档字段保持 NULL(other/otherName 服务端不下发)",
    rows[0]?.spkSimOther === null && rows[0]?.spkSimOtherName === null);

  // 3. end_session 收尾回推的 final 同样要带(这条走 state=closing 分支)
  currentScript = [];
  mgr.endParticipant("spk-room", "Alice");
  for (let i = 0; i < 30 && transcripts.filter((t) => t.kind === "final").length < 5; i++) await sleep(100);
  const tail = transcripts.filter((t) => t.kind === "final").at(-1);
  ok("end_session 收尾 final 也带 spkSim", tail?.text === "收尾段带声纹" && tail?.spkSim?.self === 0.66, JSON.stringify(tail?.spkSim));

  // 4. partial 不该混进声纹(partial 没有音频段, 服务端本来也算不出来)
  currentScript = [{ __partial: "说了一半" }];
  const s2 = mgr.getOrCreate({ room: "spk-room", participant: "Bob", asrModel: "SenseVoiceSmall" });
  for (let i = 0; i < 30 && s2.state !== "connected"; i++) await sleep(100);
  mgr.feed("spk-room", "Bob", pcm);
  await sleep(300);
  const partials = transcripts.filter((t) => t.kind === "partial");
  ok("partial 不产生 spkSim", partials.length > 0 && partials.every((p) => !("spkSim" in p)), `partials=${partials.length}`);
} finally {
  mgr.closeAll();
  wss.close();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

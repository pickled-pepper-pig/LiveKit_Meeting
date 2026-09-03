// 识别模型热切换 -> 字幕分割线
//
// 需求: 切换模型时, 旧模型已积累的语音必须先出 final(字幕上仍是旧模型文本),
//   全部推完后才出现"分割线"(model_switching 事件), 之后是新模型文本。
//
// 覆盖(真实 ParticipantAsrSession + 真实 ws 假 asr-service):
//   1. 模型未变 -> 复用 session(不产生 model_switching)
//   2. 模型变化 -> 旧 session end() 冲刷: 尾句 final 先广播, 之后才有 model_switching(顺序!)
//   3. model_switching 事件携带 fromModel/toModel/participant
//   4. 新 session 以新模型建立并 connected
//   5. flushResidual: 不足一个 chunk 的残余音频在切换时送达 asr-service(旧模型话尾不丢)
//   6. 同 key 模型切换不触发 capacity_exceeded(max=1 全员热切场景)
//
// 用法: node tests/test_model_switch_divider.mjs
import { WebSocketServer } from "ws";
import { AsrSessionManager } from "../src/asr/asrSessionManager.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 30000);

// ---- 假 asr-service ----
// 约定: SenseVoiceSmall 的 end_session 先(300ms 模拟 API 尾段识别延迟)回冲刷 final,
//       再回 finalize 响应; 其他模型立即回空。audio_chunk 按 session 计数。
const wss = new WebSocketServer({ port: 0 });
const chunkCountBySid = new Map();
let sidSeq = 0;
wss.on("connection", (ws) => {
  let model = null, sid = null;
  ws.on("message", (buf) => {
    let m;
    try { m = JSON.parse(buf.toString("utf8")); } catch { return; }
    if (m.action === "start_session") {
      model = m.asr_model;
      sid = `S${++sidSeq}`;
      chunkCountBySid.set(sid, 0);
      ws.send(JSON.stringify({ session_started: true, session_id: sid }));
    } else if (m.action === "audio_chunk") {
      chunkCountBySid.set(sid, (chunkCountBySid.get(sid) || 0) + 1);
    } else if (m.action === "end_session") {
      if (model === "SenseVoiceSmall") {
        setTimeout(() => { try { ws.send(JSON.stringify({ segments: [{ text: "旧模型的尾句", start: 0, end: 1 }] })); } catch {} }, 300);
        setTimeout(() => { try { ws.send(JSON.stringify({ transcript: "旧模型的尾句", segments: [{ text: "旧模型的尾句", start: 0, end: 1 }], session_id: sid })); } catch {} }, 600);
      } else {
        ws.send(JSON.stringify({ transcript: "", segments: [], session_id: sid }));
      }
    }
  });
});
const url = `ws://localhost:${wss.address().port}`;

// 事件时间线: transcript 与 status 统一按到达时刻记录, 供顺序断言
const timeline = []; // {t, kind: "final"|"status", ...}
const mgr = new AsrSessionManager({
  url,
  chunkSamples: 320, // 测试用小块(640 bytes), 便于制造"不足一块"的残余
  maxSessions: 1,
  onTranscript: (t) => timeline.push({ t: Date.now(), kind: "final", text: t.text, asrModel: t.asrModel }),
  onStatus: (s) => timeline.push({ t: Date.now(), kind: "status", status: s.status, ...s }),
  log: () => {},
});

const waitConnected = async (s) => {
  for (let i = 0; i < 30 && s && s.state !== "connected"; i++) await sleep(50);
  return s?.state === "connected";
};

try {
  // 1. 建 SV session + 同模型 getOrCreate -> 复用, 无切换事件
  const s1 = mgr.getOrCreate({ room: "r1", participant: "Alice", asrModel: "SenseVoiceSmall" });
  ok("初始 session 建立", !!s1 && (await waitConnected(s1)));
  const s1b = mgr.getOrCreate({ room: "r1", participant: "Alice", asrModel: "SenseVoiceSmall" });
  ok("模型未变复用同一 session", s1b === s1);
  ok("模型未变不发 model_switching", !timeline.some((e) => e.status === "model_switching"));

  // 5(前半). 制造"不足一个 chunk"的残余音频: feed 160 samples(< chunkSamples=320)
  mgr.feed("r1", "Alice", Buffer.alloc(320, 1)); // 160 samples = 320 bytes
  const sid1 = s1.sessionId;
  const chunksBefore = chunkCountBySid.get(sid1) || 0;

  // 2/3/4/6. 切到 paraformer
  const s2 = mgr.getOrCreate({ room: "r1", participant: "Alice", asrModel: "paraformer-zh-streaming" });
  ok("同 key 模型切换拿到新 session(未被 capacity_exceeded 挡住)", !!s2 && s2 !== s1);
  ok("新 session 携带新模型", s2.asrModel === "paraformer-zh-streaming");
  await waitConnected(s2);
  ok("新 session connected", s2.state === "connected");

  // 等旧 session 冲刷完成(SenseVoice 尾段 300ms + finalize)
  await sleep(1200);

  const iFinal = timeline.findIndex((e) => e.kind === "final" && e.text === "旧模型的尾句");
  const iDiv = timeline.findIndex((e) => e.status === "model_switching");
  ok("旧模型冲刷 final 已广播", iFinal >= 0);
  ok("冲刷 final 携带旧模型名", iFinal >= 0 && timeline[iFinal].asrModel === "SenseVoiceSmall");
  ok("model_switching 事件已发出", iDiv >= 0);
  ok("顺序: 冲刷 final 先于分割线", iFinal >= 0 && iDiv >= 0 && timeline[iFinal].t <= timeline[iDiv].t,
    `final@${timeline[iFinal]?.t} div@${timeline[iDiv]?.t}`);
  const div = iDiv >= 0 ? timeline[iDiv] : {};
  ok("分割线事件字段完整(from/to/participant)",
    div.fromModel === "SenseVoiceSmall" && div.toModel === "paraformer-zh-streaming" && div.participant === "Alice",
    JSON.stringify({ f: div.fromModel, t: div.toModel, p: div.participant }));

  // 5(后半). 残余音频在切换时被送达旧 session 的 asr-service 连接
  const chunksAfter = chunkCountBySid.get(sid1) || 0;
  ok("切换时残余音频已冲刷(flushResidual)", chunksAfter > chunksBefore, `chunks ${chunksBefore}->${chunksAfter}`);

  // 分割线之后新模型文本继续产出(新 session 的 final 排在 div 之后)
  ok("容量语义未破坏(同 key 切换全程无 capacity_exceeded)", !timeline.some((e) => e.status === "capacity_exceeded"));
} finally {
  mgr.closeAll();
  wss.close();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

// A3 - ASR session 死亡后的名额回收与自动重建
//
// 原缺陷: 重连耗尽 give_up 后 session 进入 closed 但仍留在 manager.sessions 里,
//   既占着 ASR_MAX_SESSIONS 名额(后续参与者永远 capacity_exceeded),
//   又因 getOrCreate/feed 对 closed 的复用/忽略而让字幕永久静默死亡。
//
// 覆盖(真实 ParticipantAsrSession + 真实 ws 假 asr-service, 不 mock 类):
//   1. 容量语义未破坏: max=1 时第二名参与者 -> capacity_exceeded
//   2. give_up(session_failed 事件)后: 名额立即释放, 新参与者可建 session
//   3. closed session 不被复用: 同参与者再次 getOrCreate 得到全新 session
//   4. feed 自动重建: session 死亡后音频帧触发重建, 恢复推字
//   5. 重建 5s 冷却: 冷却期内后续帧不重复重建(不刷屏)
//
// 用法: node tests/test_asr_session_recovery.mjs
import { WebSocketServer } from "ws";
import { AsrSessionManager } from "../src/asr/asrSessionManager.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 60000);

// ---- 假 asr-service: start_session -> session_started; dropNext 控制逐连接立即断开 ----
const wss = new WebSocketServer({ port: 0 });
let connSeq = 0;
wss.on("connection", (ws) => {
  const n = ++connSeq;
  ws.on("message", (buf) => {
    let m; try { m = JSON.parse(buf.toString("utf8")); } catch { return; }
    if (m.action === "start_session") ws.send(JSON.stringify({ session_started: true, session_id: `S${n}` }));
    if (m.action === "end_session") ws.send(JSON.stringify({ transcript: "", segments: [] }));
  });
});
const url = `ws://localhost:${wss.address().port}`;
/** 让下一个建立连接的 session 在对端被强制 close(配合 reconnectAttempt 拉满 => 立即 give_up) */
const killSession = (session) => {
  session.reconnectAttempt = 999; // 超过 RECONNECT_DELAYS.length => 下次 close 直接 give_up
  session.adapter.close = () => {}; // 屏蔽本端 close(closedByUs 会吞掉 onClose, 测不到外部断开)
  // 从服务端侧断开
  for (const ws of wss.clients) ws.terminate();
};

const statuses = [];
const transcripts = [];
const mgr = new AsrSessionManager({
  url,
  chunkSamples: 320,
  maxSessions: 1,
  onTranscript: (t) => transcripts.push(t),
  onStatus: (s) => statuses.push(s),
  log: (m) => console.log(`    ${m}`),
});

try {
  // 1. 建 session P1 成功
  const s1 = mgr.getOrCreate({ room: "r1", participant: "P1", asrModel: "SenseVoiceSmall" });
  ok("P1 建 session", !!s1);
  for (let i = 0; i < 20 && s1.state !== "connected"; i++) await sleep(100);
  ok("P1 session connected", s1.state === "connected", `state=${s1.state}`);

  // 容量语义: max=1, P2 应被拒
  const s2 = mgr.getOrCreate({ room: "r1", participant: "P2" });
  ok("max=1 时 P2 -> capacity_exceeded(正常容量语义)", s2 === null && statuses.some((e) => e.status === "capacity_exceeded" && e.participant === "P2"));

  // 2. P1 give_up -> session_failed 事件 + 名额释放
  killSession(s1);
  for (let i = 0; i < 30 && s1.state !== "closed"; i++) await sleep(100);
  ok("give_up 后 session closed", s1.state === "closed", `state=${s1.state}`);
  ok("give_up 发出 session_failed 事件", statuses.some((e) => e.status === "session_failed" && e.participant === "P1"));
  ok("give_up 后名额立即释放", mgr.stats().active === 0, `active=${mgr.stats().active}`);

  const s3 = mgr.getOrCreate({ room: "r1", participant: "P2" });
  ok("名额释放后 P2 可建 session(级联 capacity_exceeded 已修)", !!s3 && s3 !== s1);
  for (let i = 0; i < 20 && s3.state !== "connected"; i++) await sleep(100);
  ok("P2 session connected", s3.state === "connected", `state=${s3.state}`);

  // 3. closed 不被复用: P2 give_up 后再次 getOrCreate 必须拿到新对象
  const oldId = s3.sessionId;
  killSession(s3);
  for (let i = 0; i < 30 && s3.state !== "closed"; i++) await sleep(100);
  const s4 = mgr.getOrCreate({ room: "r1", participant: "P2" });
  ok("closed session 不被复用(新建对象)", !!s4 && s4 !== s3);
  for (let i = 0; i < 20 && s4.state !== "connected"; i++) await sleep(100);
  ok("重建 session connected(新 session_id)", s4.state === "connected" && s4.sessionId !== oldId, `sid=${s4.sessionId} old=${oldId}`);

  // 4. feed 自动重建: 让 s4 give_up 后被摘除, 之后来的音频帧应自动重建 session
  killSession(s4);
  for (let i = 0; i < 30 && s4.state !== "closed"; i++) await sleep(100);
  ok("s4 已死且摘除", s4.state === "closed" && mgr.stats().active === 0);
  const pcm = Buffer.alloc(640, 1); // 20ms @16k mono s16le
  mgr.feed("r1", "P2", pcm);
  const s5 = mgr.getOrCreate({ room: "r1", participant: "P2" }); // 取出 feed 触发重建的那个(同 key)
  ok("音频帧触发自动重建 session", !!s5 && s5.state !== "closed", `state=${s5?.state}`);
  const activeAfterRebuild = mgr.stats().active;
  for (let i = 0; i < 20 && !s5?.connected; i++) await sleep(100);
  ok("重建 session 恢复 connected(字幕链路复活)", s5?.state === "connected", `state=${s5?.state}`);

  // 5. 冷却: 重建被容量挡住时, 连续 feed 只在冷却(5s)内尝试一次 => capacity 事件不刷屏
  const capBefore = statuses.filter((e) => e.status === "capacity_exceeded" && e.participant === "P3").length;
  for (let i = 0; i < 10; i++) mgr.feed("r1", "P3", pcm); // P3 无 session, 名额被 P2 占满
  await sleep(200);
  const capAfter = statuses.filter((e) => e.status === "capacity_exceeded" && e.participant === "P3").length;
  ok("重建被容量挡住时连续 feed 只尝试一次(5s 冷却)", capAfter === capBefore + 1, `events=${capAfter}`);
  ok("冷却期内连续 feed 不产生多余 session", mgr.stats().active === activeAfterRebuild, `active=${mgr.stats().active}`);

  // 收尾: end 正常走 finalize
  mgr.endParticipant("r1", "P2");
  await sleep(500);
  ok("endParticipant 正常收尾", ["closed", "closing"].includes(mgr.sessions.get("r1:P2")?.state ?? "closed"));
} finally {
  mgr.closeAll();
  wss.close();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

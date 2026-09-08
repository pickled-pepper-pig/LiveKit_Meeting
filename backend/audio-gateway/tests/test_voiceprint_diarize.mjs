// 声纹识别(spk_mode=diarize): 开关下发 + 说话人标签透传
//
// 需求: 会议界面「AI转写」旁加「声纹识别」开关, 开启后同一台设备前不同发言人的字幕
// 各自带上「说话人N」标签。链路上有四个易断点, 本测试逐个锁住:
//   1) 开关 -> 协议: spkVoiceprint=true 必须让 start_session 带上 spk_mode="diarize"
//   2) 会议内热切: set_voiceprint 控制帧重建 session, 且新 session 带 diarize;
//      模型热切与声纹热切互不覆盖(共用 getOrCreate, 漏一层就会静默关掉另一个)
//   3) 标签 -> 事件: seg.spk_label/spk_overlap -> evt.speakerLabel/speakerOverlap;
//      脏数据(空串/非字符串)不挂
//   4) 审计边界: 标签只进展示层, participantName 与落库 Speaker 必须仍是设备主人
//   5) 场次边界: start_session 带 diar_epoch, 同房间全员同值、会议中途重建不换值,
//      空场超过宽限才换(否则新一场会继承上一场的质心 -> 2026-09-04 全场"说话人1")
//
// 用法: node tests/test_voiceprint_diarize.mjs
// 空闲宽限压到 300ms: 换场的判据本身就是这个常量, 用默认 5min 没法测(且必须早于
// import 生效 —— 常量在 sqlServerStore 模块加载时求值, 所以走动态 import)。
process.env.MEETING_IDLE_GRACE_MS = "300";
const { WebSocketServer } = await import("ws");
const { AsrSessionManager } = await import("../src/asr/asrSessionManager.js");
const { MemoryTranscriptStore } = await import("../src/persistence/transcriptStore.js");

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 40000);

// ---- 假 asr-service: 记录每个连接收到的 start_session, 并按脚本回推 final ----
const sessions = [];   // 每个连接一条 {spk_mode, asr_model, participant, diar_epoch}
let currentScript = [];
let endCount = 0;

const wss = new WebSocketServer({ port: 0 });
wss.on("connection", (ws) => {
  let chunks = 0;
  let self = null;
  ws.on("message", (buf) => {
    let m;
    try { m = JSON.parse(buf.toString("utf8")); } catch { return; }
    if (m.action === "start_session") {
      self = {
        spk_mode: m.spk_mode, asr_model: m.asr_model,
        room: m.room, participant: m.participant, diar_epoch: m.diar_epoch,
      };
      sessions.push(self);
      ws.send(JSON.stringify({ session_started: true, session_id: `S${sessions.length}` }));
      return;
    }
    if (m.action === "audio_chunk") {
      const seg = currentScript[chunks++];
      if (seg) ws.send(JSON.stringify({ segments: [seg] }));
      return;
    }
    if (m.action === "end_session") {
      endCount++;
      ws.send(JSON.stringify({ transcript: "", segments: [] }));
    }
  });
});
const url = `ws://localhost:${wss.address().port}`;

const transcripts = [];
const statuses = [];
const store = new MemoryTranscriptStore();
const mgr = new AsrSessionManager({
  url,
  chunkSamples: 320,
  maxSessions: 6,
  onTranscript: (t) => {
    transcripts.push(t);
    if (t.kind === "final") store.appendSegment(t);
  },
  onStatus: (e) => statuses.push(e),
  log: () => {},
});
const pcm = Buffer.alloc(640, 1);

const waitFinal = async (n) => {
  for (let i = 0; i < 40 && transcripts.filter((t) => t.kind === "final").length < n; i++) await sleep(100);
};

try {
  // ===== 1. 注册帧的开关决定 start_session 的 spk_mode =====
  const a = mgr.getOrCreate({ room: "vp", participant: "Alice", asrModel: "SenseVoiceSmall", spkVoiceprint: true });
  for (let i = 0; i < 30 && a.state !== "connected"; i++) await sleep(100);
  ok("开关开启 -> start_session 带 spk_mode=diarize", sessions[0]?.spk_mode === "diarize", JSON.stringify(sessions[0]));

  const b = mgr.getOrCreate({ room: "vp", participant: "Bob", asrModel: "SenseVoiceSmall" });
  for (let i = 0; i < 30 && b.state !== "connected"; i++) await sleep(100);
  ok("未带开关(旧客户端) -> 绝非 diarize(服务端按 self 处理)",
    sessions[1]?.spk_mode !== "diarize", `spk_mode=${sessions[1]?.spk_mode}`);

  // ===== 2. final 段的标签透传 =====
  currentScript = [
    { text: "甲说的话", start: 1.0, end: 2.0, spk_sim_self: 0.91, spk_label: "Alice·说话人1" },
    { text: "乙说的话", start: 2.5, end: 3.4, spk_sim_self: 0.22, spk_label: "Alice·说话人2", spk_overlap: true },
    { text: "空标签脏数据", start: 3.5, end: 4.0, spk_label: "" },
    { text: "非字符串脏数据", start: 4.5, end: 5.0, spk_label: 7 },
  ];
  for (let i = 0; i < 4; i++) mgr.feed("vp", "Alice", pcm);
  await waitFinal(4);
  const f = transcripts.filter((t) => t.kind === "final");
  ok("4 条 final 到达", f.length === 4, `count=${f.length}`);
  ok("spk_label -> evt.speakerLabel", f[0]?.speakerLabel === "Alice·说话人1", String(f[0]?.speakerLabel));
  ok("spk_overlap -> evt.speakerOverlap", f[1]?.speakerOverlap === true && f[0]?.speakerOverlap === undefined);
  ok("overlap 段仍带标签(前端要显示'最像谁'+问号)", f[1]?.speakerLabel === "Alice·说话人2");
  ok("空串标签不挂", "speakerLabel" in f[2] === false, JSON.stringify(f[2]?.speakerLabel));
  ok("非字符串标签不挂", "speakerLabel" in f[3] === false, JSON.stringify(f[3]?.speakerLabel));
  ok("spkSim 与标签可共存(同一段两个用途不同的声纹字段)",
    f[0]?.spkSim?.self === 0.91 && f[0]?.speakerLabel === "Alice·说话人1");

  // ===== 3. 审计边界: 标签不改写归属 =====
  await sleep(250);
  const rows = store.segments.get("vp") ?? [];
  ok("落库 Speaker 仍是设备主人(标签只在展示层)",
    rows.length === 4 && rows.every((r) => r.speaker === "Alice" && r.speakerOverridden === false),
    rows.map((r) => `${r.speaker}/${r.speakerOverridden}`).join(" "));

  // ===== 4. 会议内热切: 开关变化重建 session 并发状态事件 =====
  const endBefore = endCount;
  mgr.getOrCreate({ room: "vp", participant: "Alice", spkVoiceprint: false });
  for (let i = 0; i < 40 && endCount <= endBefore; i++) await sleep(100);
  for (let i = 0; i < 40 && mgr.sessions.get("vp:Alice")?.state !== "connected"; i++) await sleep(100);
  ok("关闭声纹会冲刷旧会话(end_session)", endCount > endBefore, `endCount=${endCount}`);
  ok("重建后的 start_session 是 spk_mode=self",
    sessions.at(-1)?.participant === "Alice" && sessions.at(-1)?.spk_mode === "self",
    JSON.stringify(sessions.at(-1)));
  ok("发 voiceprint_off 状态事件(前端据此插分割线)",
    statuses.some((s) => s.status === "voiceprint_off" && s.room === "vp" && s.participant === "Alice"),
    JSON.stringify(statuses.map((s) => s.status)));

  // ===== 5. 两维配置互不覆盖(共用 getOrCreate, 漏一层就静默失效) =====
  mgr.getOrCreate({ room: "vp", participant: "Alice", spkVoiceprint: true });   // 只改声纹
  for (let i = 0; i < 40 && mgr.sessions.get("vp:Alice")?.state !== "connected"; i++) await sleep(100);
  ok("set_voiceprint 不带模型时沿用最近模型(不能退回默认 SenseVoice)",
    sessions.at(-1)?.spk_mode === "diarize" && sessions.at(-1)?.asr_model === "SenseVoiceSmall",
    JSON.stringify(sessions.at(-1)));

  mgr.getOrCreate({ room: "vp", participant: "Alice", asrModel: "paraformer-zh-streaming" }); // 只改模型
  for (let i = 0; i < 40 && mgr.sessions.get("vp:Alice")?.state !== "connected"; i++) await sleep(100);
  ok("set_model 不带开关时保持声纹已开启(这是最容易写错的一向)",
    sessions.at(-1)?.asr_model === "paraformer-zh-streaming" && sessions.at(-1)?.spk_mode === "diarize",
    JSON.stringify(sessions.at(-1)));
  ok("模型变化时发的是 model_switching 而非 voiceprint_*",
    statuses.at(-1)?.status === "model_switching", JSON.stringify(statuses.at(-1)));

  // ===== 6. 音频帧触发的自动重建也要带最近配置 =====
  const dead = mgr.sessions.get("vp:Alice");
  mgr.sessions.delete("vp:Alice");          // 模拟 session 被摘除(重连耗尽等)
  void dead;
  mgr.feed("vp", "Alice", pcm);
  await sleep(150);
  ok("由音频帧自动重建时沿用 diarize(否则字幕标签会莫名消失)",
    sessions.at(-1)?.spk_mode === "diarize", JSON.stringify(sessions.at(-1)));

  // ===== 7. 场次代号 diar_epoch(跨会议泄漏的服务端隔离靠它) =====
  // 用第二个 manager: 上面几节把 vp 房间折腾得很脏, 而换场判据看的是"该房间还有没有
  // 活跃 session", 混在一起测出来的结果说不清是谁造成的。
  const mgr2 = new AsrSessionManager({
    url, chunkSamples: 320, maxSessions: 6,
    onTranscript: () => {}, onStatus: () => {}, log: () => {},
  });
  const waitConn = async (key) => {
    for (let i = 0; i < 40 && mgr2.sessions.get(key)?.state !== "connected"; i++) await sleep(50);
  };
  const epochOf = (room, who) =>
    sessions.filter((s) => s.room === room && s.participant === who).at(-1)?.diar_epoch;
  try {
    mgr2.getOrCreate({ room: "meet", participant: "Alice", spkVoiceprint: true });
    await waitConn("meet:Alice");
    mgr2.getOrCreate({ room: "meet", participant: "Bob", spkVoiceprint: true });
    await waitConn("meet:Bob");
    const e1 = epochOf("meet", "Alice");
    ok("start_session 带非空 diar_epoch", typeof e1 === "string" && e1.length > 0, String(e1));
    ok("同一场会议内全员共用同一个 epoch(多个麦克风看到的同一人才能拿到同一编号)",
      epochOf("meet", "Bob") === e1, `${epochOf("meet", "Bob")} vs ${e1}`);
    mgr2.getOrCreate({ room: "another", participant: "Alice", spkVoiceprint: true });
    await waitConn("another:Alice");
    ok("不同房间是不同场次", epochOf("another", "Alice") !== e1,
      `${epochOf("another", "Alice")} vs ${e1}`);

    // 会议中途重建 session(切模型/开关声纹都会走重建)绝不能换 epoch: 换了就等于
    // 一场会议被切成两册, 屏幕上已有的说话人编号会集体跳号。
    mgr2.sessions.get("meet:Alice")?._destroy();   // 立即销毁, 模拟重建路径的极端情形
    mgr2.getOrCreate({ room: "meet", participant: "Alice", spkVoiceprint: true });
    await waitConn("meet:Alice");
    ok("会议中途 session 重建不换 epoch(同房间仍有其他人在线)",
      epochOf("meet", "Alice") === e1, `${epochOf("meet", "Alice")} vs ${e1}`);

    // 换场: 该房间最后一个 session 销毁, 且空窗超过宽限(本文件压到 300ms)
    mgr2.sessions.get("meet:Alice")?._destroy();
    mgr2.sessions.get("meet:Bob")?._destroy();
    await sleep(600);
    mgr2.getOrCreate({ room: "meet", participant: "Alice", spkVoiceprint: true });
    await waitConn("meet:Alice");
    const e2 = epochOf("meet", "Alice");
    ok("空场超过宽限 -> 换新 epoch(新一场不再继承上一场的说话人注册表)",
      e2 !== e1, `${e2} vs ${e1}`);

    // 反例: 空窗未超过宽限(刷新页面、关掉再开 AI 转写)必须仍是同一场
    mgr2.sessions.get("meet:Alice")?._destroy();
    await sleep(80);
    mgr2.getOrCreate({ room: "meet", participant: "Alice", spkVoiceprint: true });
    await waitConn("meet:Alice");
    ok("短暂空场(未超过宽限)仍是同一场, 不换 epoch",
      epochOf("meet", "Alice") === e2, `${epochOf("meet", "Alice")} vs ${e2}`);
  } finally {
    mgr2.closeAll();
  }

  // ===== 8. 说话人数透传: {"spk_count": n} -> asr_status 事件 =====
  // 服务端把"本场注册了几个人"下发给展示层。网关必须转成前端认得的事件, 否则字幕面板
  // 上那句"目前识别出 N 人"永远出不来。
  const mgr3 = new AsrSessionManager({
    url, chunkSamples: 320, maxSessions: 6,
    onTranscript: () => {}, onStatus: (e) => statuses.push(e), log: () => {},
  });
  try {
    mgr3.getOrCreate({ room: "sep", participant: "Alice", spkVoiceprint: true });
    for (let i = 0; i < 40 && mgr3.sessions.get("sep:Alice")?.state !== "connected"; i++) await sleep(50);
    const ws3 = [...wss.clients].at(-1);
    ws3.send(JSON.stringify({ spk_count: 3 }));
    await sleep(150);
    const c3 = statuses.at(-1);
    ok("spk_count -> asr_status(spk_count)",
      c3?.status === "spk_count" && c3?.count === 3, JSON.stringify(c3));
    ok("事件带 room/participant(前端按会议归属展示)",
      c3?.room === "sep" && c3?.participant === "Alice", JSON.stringify(c3));

    ws3.send(JSON.stringify({ spk_count: 0 }));
    await sleep(150);
    ok("人数回到 0 同样透传(前端要收起提示)",
      statuses.at(-1)?.status === "spk_count" && statuses.at(-1)?.count === 0,
      JSON.stringify(statuses.at(-1)));

    // 非整数/负数(脏数据或旧版本服务端的别的字段)不得误触发提示
    const before = statuses.length;
    ws3.send(JSON.stringify({ spk_count: "3" }));
    ws3.send(JSON.stringify({ spk_count: null }));
    ws3.send(JSON.stringify({ spk_count: -1 }));
    await sleep(150);
    ok("非合法人数的 spk_count 不产生事件", statuses.length === before,
      JSON.stringify(statuses.slice(before)));
  } finally {
    mgr3.closeAll();
  }
} finally {
  mgr.closeAll();
  wss.close();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

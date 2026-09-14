// 长跑状态回收 + 容量事件节流
//
// 两件事都属于"跑几秒看不出来、跑几天才炸"的那一类, 因此必须有自动化断言:
//
//   [回收] participants / roomLastEmptyAt / gateObserver.rooms / sessionManager 的
//     _lastModel·_lastSpkMode·_rebuildAt·_roomEpoch 此前只增不删。单个条目很小, 但
//     网关常年不重启 + 房间名复用 + 参会名单在变 -> 按"历史 (room, participant) 组合数"
//     无界增长; /stats 的响应体也跟着无界膨胀。
//     刻意按"多久没有新帧"判定而非 ws close: close 钩子里的 participant 取自注册帧,
//     而每帧 header 可覆盖 participant, 按 close 删会漏掉后者留下的条目。
//
//   [容量节流] 满员时的 capacity_exceeded 此前会在每次 getOrCreate 时无条件广播, 而
//     音频帧的自愈重建每 5s 就来一次 -> 每人每 5s 一条重复告警(全员满员即事件风暴)。
//     同时修掉"满员回收只清 closed、漏了 closing": closing 持续 END_FLUSH_MS(15s),
//     于是全员同时切模型的那 15s 里每个人都把自己那个正在收尾的旧 session 当名额占用,
//     集体 capacity_exceeded、切换失败。
//
// 用法: node tests/test_memory_sweep.mjs

import { WebSocketServer } from "ws";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { GateObserver } from "../src/gateObserver.js";
import { AsrSessionManager } from "../src/asr/asrSessionManager.js";

const here = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 60000);

/** 最小可用的假 asr-service: 立即 ack、end_session 立即 finalize */
function fakeAsr() {
  const wss = new WebSocketServer({ port: 0 });
  let seq = 0;
  wss.on("connection", (ws) => {
    let sid = null;
    ws.on("message", (buf) => {
      let m;
      try { m = JSON.parse(buf.toString("utf8")); } catch { return; }
      if (m.action === "start_session") {
        sid = `S${++seq}`;
        ws.send(JSON.stringify({ session_started: true, session_id: sid }));
      } else if (m.action === "end_session") {
        try { ws.send(JSON.stringify({ transcript: "", segments: [], session_id: sid })); } catch {}
      }
    });
  });
  return { wss, url: `ws://localhost:${wss.address().port}` };
}

const silence = (samples = 320) => Buffer.alloc(samples * 2);
const waitState = async (s, want) => {
  for (let i = 0; i < 40 && s && s.state !== want; i++) await sleep(50);
  return s?.state === want;
};

// ============================================================ 1. gateObserver 回收
{
  console.log("\n[1] GateObserver.sweep 回收离场 participant 状态");
  const gate = new GateObserver({ log: () => {} });

  gate.update({ room: "r1", participant: "Alice", pcm16kS16le: silence() });
  gate.update({ room: "r1", participant: "Bob", pcm16kS16le: silence() });
  gate.update({ room: "r2", participant: "Carol", pcm16kS16le: silence() });
  ok("update 建出 2 房间 / 3 参与者状态", gate.rooms.size === 2 && gate.rooms.get("r1").size === 2);

  // 只让 Bob 保持"新鲜", 其余三个假装已离场(把 lastUpdateAt 推到 1 小时前)
  gate.rooms.get("r1").get("Alice").lastUpdateAt = Date.now() - 3600_000;
  gate.rooms.get("r2").get("Carol").lastUpdateAt = Date.now() - 3600_000;

  const removed = gate.sweep(5 * 60_000);
  ok("空闲条目被清除", removed === 2, `removed=${removed}`);
  ok("活跃条目保留", gate.rooms.get("r1")?.has("Bob") === true);
  ok("空房间整体删掉(不留空 Map)", !gate.rooms.has("r2"), [...gate.rooms.keys()].join(","));
  ok("lastLogAt 同步回收", !gate.lastLogAt.has("r2:Carol") && !gate.lastLogAt.has("r1:Alice"));

  // 回收后再来音频必须能自愈(重建条目), 否则 sweep 就成了"清完就永久坏"
  const r = gate.update({ room: "r2", participant: "Carol", pcm16kS16le: silence() });
  ok("被回收的参与者再送音频可自动重建", gate.rooms.get("r2")?.has("Carol") === true && typeof r.gated === "boolean");

  // 空实现必须是幂等且无副作用的
  ok("重复 sweep 不再清任何东西", gate.sweep(5 * 60_000) === 0);
}

// ================================================= 2. sessionManager 侧表回收
{
  console.log("\n[2] AsrSessionManager.sweep 回收侧表与陈旧 epoch");
  const { wss, url } = fakeAsr();
  const mgr = new AsrSessionManager({
    url,
    chunkSamples: 320,
    maxSessions: 4,
    onTranscript: () => {},
    onStatus: () => {},
    log: () => {},
  });

  const s = mgr.getOrCreate({ room: "r1", participant: "Alice", asrModel: "paraformer-zh-streaming" });
  await waitState(s, "connected");
  const key = mgr.key("r1", "Alice");
  const epoch0 = mgr._roomEpoch.get("r1").epoch;
  ok("建 session 时记录 model/spkMode/touched", mgr._lastModel.has(key) && mgr._lastSpkMode.has(key) && mgr._touchedAt.has(key));
  ok("epoch 表记录房间", mgr._roomEpoch.has("r1"));

  // 进行中的会议绝不能被回收: lastLive 只在 session 建立/销毁时刷新, 一场长会里它就停在
  // 一小时前; 若 sweep 按陈旧处理, 会议中途就会换 epoch -> 说话人编号跳号。
  s.sessionStartWallMs = Date.now() - 3600_000; // 等价模拟: 该房间已服务很久
  mgr._roomEpoch.set("r1", { epoch: epoch0, lastLive: Date.now() - 3600_000 });
  mgr._touchedAt.set(key, Date.now() - 3600_000);
  mgr.sweep(30 * 60_000);
  ok("进行中房间的 epoch 不被回收", mgr._roomEpoch.get("r1")?.epoch === epoch0);
  ok("活跃 session 的侧表键不被回收", mgr._lastModel.has(key) && mgr._lastSpkMode.has(key));

  // 参与者离场(session 摘除)且时间推老之后, 才允许回收
  mgr.sessions.delete(key);
  mgr._touchedAt.set(key, Date.now() - 3600_000);
  mgr._roomEpoch.set("r1", { epoch: epoch0, lastLive: Date.now() - 3600_000 });
  const removed = mgr.sweep(30 * 60_000);
  ok("离场参与者的侧表条目被回收", removed >= 2, `removed=${removed}`);
  ok("_lastModel/_lastSpkMode/_touchedAt 已清", !mgr._lastModel.has(key) && !mgr._lastSpkMode.has(key) && !mgr._touchedAt.has(key));
  ok("陈旧房间 epoch 已清", !mgr._roomEpoch.has("r1"));
  ok("回收后重复 sweep 无残留", mgr.sweep(30 * 60_000) === 0);

  mgr.closeAll();
  wss.close();
}

// ====================================== 3. capacity_exceeded 节流 + closing 让出名额
{
  console.log("\n[3] 容量: closing 让出名额 + capacity_exceeded 节流");
  const { wss, url } = fakeAsr();
  const statuses = [];
  const mgr = new AsrSessionManager({
    url,
    chunkSamples: 320,
    maxSessions: 1,
    onTranscript: () => {},
    onStatus: (e) => statuses.push(e.status),
    log: () => {},
  });

  const a = mgr.getOrCreate({ room: "r1", participant: "Alice", asrModel: "paraformer-zh-streaming" });
  await waitState(a, "connected");

  // 满员 -> 首次 capacity_exceeded
  const b1 = mgr.getOrCreate({ room: "r1", participant: "Bob", asrModel: "paraformer-zh-streaming" });
  ok("满员时新参与者拿不到 session", b1 === null);
  ok("首次满员会广播 capacity_exceeded", statuses.filter((s) => s === "capacity_exceeded").length === 1, statuses.join(","));

  // 反复请求(模拟音频帧自愈重建)不得重复广播
  for (let i = 0; i < 5; i++) mgr.getOrCreate({ room: "r1", participant: "Bob", asrModel: "paraformer-zh-streaming" });
  ok("30s 内重复满员不再重复广播", statuses.filter((s) => s === "capacity_exceeded").length === 1, statuses.join(","));

  // 节流窗口过了以后必须重新告知(否则前端"并发已满"永远不再刷新)
  mgr._capacityAt.set(mgr.key("r1", "Bob"), Date.now() - 31_000);
  mgr.getOrCreate({ room: "r1", participant: "Bob", asrModel: "paraformer-zh-streaming" });
  ok("节流窗口过后重新广播一次", statuses.filter((s) => s === "capacity_exceeded").length === 2, statuses.join(","));

  // Alice 离开 -> session 进入 closing(等 finalize, 最长 END_FLUSH_MS)。
  // 此刻名额必须立刻让出: 否则"全员同时切模型"的那 15s 会集体 capacity_exceeded。
  a.end();
  await waitState(a, "closing");
  ok("旧 session 处于 closing(未销毁)", a.state === "closing", `state=${a.state}`);
  const b2 = mgr.getOrCreate({ room: "r1", participant: "Bob", asrModel: "paraformer-zh-streaming" });
  ok("closing 态不再占用名额", b2 !== null, `got=${b2?.state ?? "null"}`);
  await waitState(b2, "connected");
  ok("新 session 正常建立", b2?.state === "connected");
  ok("成功拿到名额后清除节流标记", !mgr._capacityAt.has(mgr.key("r1", "Bob")));

  mgr.closeAll();
  await sleep(200);
  wss.close();
}

// ============================================ 4. gateway 侧回收的源码契约
{
  console.log("\n[4] gateway 的回收确实被挂上(跨模块契约)");
  // sweepIdleState 是 index.js 的模块内函数, 不导出; 而它的全部价值就在于"真的被周期
  // 调用"。挂漏一次的后果是"泄漏修复了但没生效", 且不会有任何报错 —— 故在此锁死。
  const src = readFileSync(path.join(here, "..", "src", "index.js"), "utf8");
  ok("存在 participants.delete", /participants\.delete\(/.test(src));
  ok("sweepIdleState 已定义", /function sweepIdleState\(/.test(src));
  ok("sweepIdleState 已挂定时器", /setInterval\(sweepIdleState/.test(src));
  ok("同时驱动 gateObserver 与 sessionManager 的回收", /gateObserver\.sweep\(/.test(src) && /asrManager\?\.sweep\(/.test(src));
  ok("participants 条目带 lastSeenAt(空闲判据)", /lastSeenAt:\s*Date\.now\(\)/.test(src));
  ok("[dbg-A] 临时调试日志已清除", !src.includes("[dbg-A]"));
  ok("广播有背压与异常隔离(safeSend)", /function safeSend\(/.test(src) && /bufferedAmount/.test(src));
  ok("广播循环改走 safeSend", (src.match(/safeSend\(w\.ws, msg\)/g) || []).length === 2);
  ok("feedParticipant 调用点有兜底", /catch[\s\S]{0,200}feedParticipant 异常/.test(src));
}

// ============================================ 5. 双实现的行为对齐(内存侧可直接断言)
{
  console.log("\n[5] getSegments(limit) 与 listMeetings 的双实现口径");
  // 曾经 SQL 版 getSegments 的 limit 取"最早 N 条"、内存版取"最近 N 条" —— 语义相反。
  // 长会议一旦用上 limit, 问答看到的是开场寒暄而不是刚说的话。SQL 侧无库时无法真跑,
  // 故这里锁内存侧 + SQL 侧的源码契约, 两侧任意一侧被改回旧行为都会红。
  const { MemoryTranscriptStore } = await import("../src/persistence/transcriptStore.js");
  const st = new MemoryTranscriptStore();
  for (let i = 1; i <= 5; i++) {
    await st.appendSegment({
      room: "r1", participant: "Alice", text: `第${i}句`,
      startMs: 1000 * i, endMs: 1000 * i + 500, link: "A", kind: "final",
    });
  }
  const all = await st.getSegments("r1");
  ok("无 limit 返回整场", all.length === 5, `n=${all.length}`);
  const tail = await st.getSegments("r1", { limit: 2 });
  ok("limit 取最近 N 条而非最早", tail.length === 2 && tail[0].text === "第4句" && tail[1].text === "第5句", tail.map((x) => x.text).join(","));
  ok("limit 结果仍按时间升序", tail[0].endMs < tail[1].endMs);
  ok("limit=0 返回空(而非全部)", (await st.getSegments("r1", { limit: 0 })).length === 0);
  ok("limit=NaN 视为不限制", (await st.getSegments("r1", { limit: NaN })).length === 5);

  await st.markParticipantJoined("r1", "Alice");
  await st.markParticipantJoined("r1", "Bob");
  const [m] = await st.listMeetings();
  ok("listMeetings 带 participantCount", m.participantCount === 2, `pc=${m.participantCount}`);
  ok("listMeetings 带 host(召集人字段)", "host" in m, `host=${m.host}`);

  // SQL 侧: 无库时 _run 返回 fallback([] / null), 不能真跑, 但可以把关键口径锁在源码上
  const sqlSrc = readFileSync(path.join(here, "..", "src", "persistence", "sqlServerStore.js"), "utf8");
  const segBlock = sqlSrc.slice(sqlSrc.indexOf("async getSegments(room"), sqlSrc.indexOf("async getSegments(room") + 1600);
  ok("SQL getSegments 用 TOP(@limit)+DESC 取最近", /TOP \(@limit\)[\s\S]*ORDER BY s\.EndMs DESC/.test(segBlock));
  ok("SQL getSegments 的 limit 已参数化(不再拼进 SQL)", !/FETCH NEXT \$\{/.test(segBlock) && /\.input\("limit", sql\.Int/.test(segBlock));
  ok("SQL listMeetings SELECT 了 Host 列", /SELECT TOP \(@limit\) m\.Id, m\.RoomName, m\.Title, m\.Host/.test(sqlSrc));
  ok("_mapMeeting 统一带出 host", /_mapMeeting[\s\S]{0,400}?host:\s*row\.Host \?\? null/.test(sqlSrc));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

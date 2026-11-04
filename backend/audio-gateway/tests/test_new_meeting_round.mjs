// 「同名房间重开必须开新场次, 重连不得被劈成两场」回归
//
// 症状1(漏判): 新建同名会议后, 问答面板报告"当前这场会议共有 93 条发言"(全是上一场内容),
//       即使本场 AI 转写从未开启。根因: 宽限期"是否同一场"的判定只长在写路径(链路A
//       REGISTER / 发聊天)上, 而问答/摘要/历史等读路径永远取"该房间最近一场"。AI 转写
//       默认关闭 => 新会议入会不触发任何写动作 => 读侧在第一条转写/聊天前一直指向上一场。
// 症状2(误判, 由症状1的修复引入): 若"是否新轮"由 token-service 看房间元数据判, 元数据
//       会残留(没点结束直接离开时 host 永留 => 漏判继续)也会丢失(LiveKit 重启 => 把进行
//       中的会议拦腰切场); 而宽限期(最后一条转写落库时间)会因会议安静超 5 分钟, 把
//       "中途刷新/断线重连"误判成重开、把一场会劈成两场。
// 修复: 裁决收进持久层 startNewMeeting(probe 与 _meetingForJoin 同一套判据; force 仅
//       对应 meta.ended 明确结束意图)。token-service 只在入会时探询, 按 openedNew 决定
//       元数据重置; gateway 把"房内活人/链路刚断"两类进行中的直接证据喂给判据。
//
// 覆盖:
//   1. MemoryTranscriptStore 裁决语义(probe/force) + 1b 重连证据
//   2. SqlServerTranscriptStore 同构实现(真实 SQL Server; 不可达则整段 SKIP)
//   3. AsrSessionManager.rotateEpoch
//   4. gateway HTTP: POST /meeting/new-round(probe/force) 与 /qa-context 读指向
//   5. gateway 端到端: 断线重连 vs 断开重开(短宽限使时间可控)
//
// 关键语义(两个 store 实现必须一致):
//   - probe: 与 _meetingForJoin 同判据 —— 最后活动在宽限内或有进行证据 -> 续场; 否则开轮
//   - force: 无条件结束旧场次并开新轮(对应 meta.ended 的明确意图)
//   - 旧场次数据不删: 仍可按 meetingId 查(历史页要能翻到)
//
// 隔离: 独立 spawn gateway(DB_ENABLED=false, ASR 关); SQL 段用一次性房间名。
//
// 用法: node tests/test_new_meeting_round.mjs
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { WebSocket as RawWebSocket } from "ws";
import { MemoryTranscriptStore } from "../src/persistence/transcriptStore.js";
import { SqlServerTranscriptStore } from "../src/persistence/sqlServerStore.js";
import { AsrSessionManager } from "../src/asr/asrSessionManager.js";
// gateway(:端口) 内部鉴权: WS 握手加 header, fetch 自动带 token(import 即 patch 全局 fetch)
import { markInternalPort, patchWebSocket } from "../../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);

// SQL Server 表名前缀: 服务器(公司库)为 "Meet_", 本地库为 ""
const pfx = process.env.DB_TABLE_PREFIX ?? "";

let pass = 0, fail = 0, skip = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 合成正弦波 PCM(s16le)+ 固定 256B header 的二进制帧, 与网关解析格式一致(见 e2e_gateway.mjs)
const synthPcm = (durationMs, freq, sampleRate = 16000) => {
  const n = Math.floor((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin(2 * Math.PI * freq * (i / sampleRate)) * 0.5 * 32767);
    buf.writeInt16LE(v, i * 2);
  }
  return buf;
};
const audioFrame = (participant, freq) => {
  const header = Buffer.alloc(256);
  Buffer.from(JSON.stringify({ participant, track: `TR_${participant}`, sampleRate: 16000, channels: 1 })).copy(header, 0);
  return Buffer.concat([header, synthPcm(200, freq)]); // 200ms 语音帧
};
setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 90000);

const SRC = new URL("..", import.meta.url).pathname;
const GW_PORT = 18083;
markInternalPort(GW_PORT);
const GW_HTTP = `http://127.0.0.1:${GW_PORT}`;
const GW_WS = `ws://127.0.0.1:${GW_PORT}/ws/audio`;

// ---------------- 1. 内存 store: probe/force 裁决语义 ----------------
console.log("\n== MemoryTranscriptStore.startNewMeeting ==");
{
  const s = new MemoryTranscriptStore();
  await s.appendSegment({ room: "nr-mem", participant: "p1", text: "上一场的话", startMs: 1, endMs: 2 });
  const mid1 = (await s.getMeeting("nr-mem")).id;
  await s.endMeeting("nr-mem");
  // 把场次活动拨到宽限外(最后活动 = max(startedAt, 转写落库时间), 两处都要拨):
  // "散会很久再回来" -> probe 应判开新轮
  const old = Date.now() - 10 * 60 * 1000;
  s.current.get("nr-mem").startedAt = new Date(old);
  for (const list of s.segments.values()) for (const r of list) r.createdAt = new Date(old);

  const r1 = await s.startNewMeeting("nr-mem");
  ok("散会超宽限 -> probe 开新轮", r1.openedNew === true && r1.meetingId !== mid1, JSON.stringify(r1));
  ok("新轮 status=active", (await s.getMeeting("nr-mem")).status === "active");
  ok("旧场次被置 ended", (await s.getMeetingById(mid1)).status === "ended");
  ok("读路径(getSegments)指向新场次(0 条)", (await s.getSegments("nr-mem")).length === 0);
  const segsOld = await s.getSegments("nr-mem", { meetingId: mid1 });
  ok("旧场次数据按 meetingId 仍可见", segsOld.length === 1 && segsOld[0].text === "上一场的话");

  const r2 = await s.startNewMeeting("nr-mem");
  ok("probe 幂等: 刚开的轮(最后活动=现在) -> 续场不开轮",
    r2.openedNew === false && r2.meetingId === r1.meetingId, JSON.stringify(r2));

  // force(meta.ended 明确结束意图): 哪怕当前场次正在进行中也无条件切
  const r3 = await s.startNewMeeting("nr-mem", { force: true });
  ok("force -> 无条件开新轮", r3.openedNew === true && r3.meetingId !== r2.meetingId, JSON.stringify(r3));
  ok("force 后旧场次 ended", (await s.getMeetingById(r2.meetingId)).status === "ended");
}

// ---------------- 1b. 重连保护: "会议进行中"的直接证据压过宽限期 ----------------
console.log("\n== _meetingForJoin: 重连不被宽限期劈开 ==");
{
  const s = new MemoryTranscriptStore();
  const room = "nr-reconnect";
  await s.appendSegment({ room, participant: "p1", text: "前半段的话", startMs: 1, endMs: 2 });
  const mid = (await s.getMeeting(room)).id;
  // 模拟"会议开了很久、且已经安静超过宽限期"(把开场与最后活动都推回 10 分钟前)
  const old = Date.now() - 10 * 60 * 1000;
  s.current.get(room).startedAt = new Date(old);
  for (const list of s.segments.values()) for (const r of list) r.createdAt = new Date(old);

  // 场景A: 房间里还有别人(peersAlive>0)的刷新 -> 必须复用, 不许劈场
  await s.endMeeting(room); // 该人链路断开 -> close 钩子会先 endMeeting
  await s.markParticipantJoined(room, "p1", null, { peersAlive: 1 });
  ok("peersAlive>0 压过超宽限 -> 复用同一场", (await s.getMeeting(room)).id === mid);
  ok("复用时 ended 续回 active", (await s.getMeeting(room)).status === "active");

  // 场景B: 单人会议(无 peers), 但"上一条链路几秒前才断" -> 复用
  // (场景A 的复用把最后活动刷回场内, 这里重新拨回宽限外, 让"仅靠 lastEmptyAt 证据"
  //  单独成立 —— 否则宽限本身就够了, 测不到目标分支)
  const midB = (await s.getMeeting(room)).id;
  await s.endMeeting(room);
  for (const list of s.segments.values()) for (const r of list) r.createdAt = new Date(old);
  await s.markParticipantJoined(room, "p1", null, { lastEmptyAt: Date.now() - 3000 });
  ok("lastEmptyAt 很近 -> 复用同一场(单人重连)", (await s.getMeeting(room)).id === midB);

  // 场景C: 无任何进行证据、最后活动超宽限 -> 方案一: REGISTER 不建场(空壳防护),
  // 场次推迟到首条真实音频(appendSegment forceNew)落库时才建 —— 这正是"gateway 重启
  // 丢失内存证据后, 每个已散场房间在重连时不断堆零时长空壳"的根治判据。
  await s.endMeeting(room);
  const joinedC = await s.markParticipantJoined(room, "p9", null, { lastEmptyAt: Date.now() - 10 * 60 * 1000 });
  ok("无证据 + 超宽限 REGISTER -> 返回 null 不建场", joinedC === null, `joined=${joinedC}`);
  ok("场次仍停在旧场(未新增空壳)", (await s.getMeeting(room)).id === midB);
  const segC = await s.appendSegment({ room, participant: "p9", text: "新场的话", startMs: 1, endMs: 2 }, { forceNew: true });
  ok("★ 首条真实音频 forceNew -> 建出新场次", segC.meetingId !== midB, `meetingId=${segC.meetingId}`);
  ok("新场次是干净的(旧转写不跟随)", (await s.getSegments(room)).length === 1 && (await s.getSegments(room))[0].text === "新场的话");
  const segC2 = await s.appendSegment({ room, participant: "p9", text: "继续说", startMs: 3, endMs: 4 });
  ok("后续音频(forceNew=false)归属同一新场不劈场", segC2.meetingId === segC.meetingId);

  // 场景D: probe 与 _meetingForJoin 判据一致 —— 把当前场次的活动拨回宽限外后:
  //   "刚断开的 probe"(lastEmptyAt 很近)必须续场(重连不被切场的核心);
  //   无证据的 probe 则开新轮(修掉问答残留的入口)。
  // (场景C 已给新场次落过转写, 最后活动=转写落库时间, 开场时间与转写时间都要拨回)
  s.current.get(room).startedAt = new Date(old);
  for (const list of s.segments.values()) for (const r of list) r.createdAt = new Date(old);
  const rD1 = await s.startNewMeeting(room, { lastEmptyAt: Date.now() - 500 });
  ok("★ probe 带近期断开证据 -> 续场(重连不切场)", rD1.openedNew === false);
  await s.endMeeting(room);
  const rD2 = await s.startNewMeeting(room);
  ok("★ probe 无证据 + 超宽限 -> 开新轮(修掉问答残留)", rD2.openedNew === true);
}

// ---------------- 1c. 空壳收编: 无内容的场次不配占一行 ----------------
// 产品要求: 历史页一场会议就一行。probe 探询/注册建的 0 内容行(入会后没转写没聊天
// 就离开)在收编窗内被下次使用直接复用; 有内容的旧场永不收编(跨场隔离不受影响)。
console.log("\n== 空壳收编: 无内容场次不占新行 ==");
{
  const s = new MemoryTranscriptStore();
  const room = "nr-shell";
  const r0 = await s.startNewMeeting(room);
  const shellId = r0.meetingId;
  ok("首次 probe 建场", r0.openedNew === true && shellId > 0);
  // 入会者没开转写就离开(close 钩子 endMeeting), 过场 1 分钟后有人回来:
  // 拨出刷新窗(10s)、仍在收编窗(2h) -> probe 必须收编, 不许开第二行
  await s.endMeeting(room);
  s.current.get(room).startedAt = new Date(Date.now() - 60 * 1000);
  const r1 = await s.startNewMeeting(room);
  ok("★ 超刷新窗的 probe 再入会 -> 收编空壳(不开新行)",
    r1.openedNew === false && r1.meetingId === shellId, JSON.stringify(r1));
  ok("收编后续回 active", (await s.getMeeting(room)).status === "active");
  // 方案一入口(首条真实音频 forceNew)同样落在收编行上, 而不是裂出第三行
  await s.endMeeting(room);
  s.current.get(room).startedAt = new Date(Date.now() - 60 * 1000);
  const seg = await s.appendSegment({ room, participant: "p1", text: "终于开口", startMs: 1, endMs: 2 }, { forceNew: true });
  ok("★ 空壳上的首条音频 -> 落进同一行(不裂两行)", seg.meetingId === shellId, `meetingId=${seg.meetingId}`);
  ok("★ 历史页视角: 该房间只有一行",
    (await s.listMeetings()).filter((m) => m.roomName === room).length === 1);
  // 有内容之后不再收编: 结束并拨出刷新窗 -> probe 必须开新轮(跨场隔离的本职)
  await s.endMeeting(room);
  const old = Date.now() - 60 * 1000;
  s.current.get(room).startedAt = new Date(old);
  for (const list of s.segments.values()) for (const r of list) r.createdAt = new Date(old);
  const r2 = await s.startNewMeeting(room);
  ok("★ 有内容的场次不被收编 -> 开新轮(跨场隔离)", r2.openedNew === true && r2.meetingId !== shellId);
  // force(meta.ended) 永不收编: 最新行虽是空壳也必须真开新行(openedNew 契约)
  await s.endMeeting(room);
  const r3 = await s.startNewMeeting(room, { force: true });
  ok("force 不收编空壳(openedNew 恒 true)", r3.openedNew === true && r3.meetingId !== r2.meetingId);
}

// ---------------- 2. SQL Server store(真实库, 不可达则 SKIP) ----------------
console.log("\n== SqlServerTranscriptStore.startNewMeeting (真实 SQL Server) ==");
{
  const envFiles = [`${SRC}/.env`, `${SRC}/../../.env`];
  const env = {};
  for (const f of envFiles) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
      if (m && env[m[1]] === undefined) env[m[1]] = m[2];
    }
  }
  const cfg = {
    host: env.DB_HOST || "localhost",
    port: Number(env.DB_PORT || 18433),
    user: env.DB_USER || "sa",
    password: env.DB_PASSWORD || "",
    database: env.DB_NAME || "Framework_Silan",
    tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
    encrypt: env.DB_ENCRYPT === "true",
    trustServerCertificate: env.DB_TRUST_SERVER_CERTIFICATE !== "false",
  };
  const store = new SqlServerTranscriptStore(cfg);
  const room = `nr-verify-${Date.now()}`;
  try {
    await store.appendSegment({ room, participant: "p1", text: "上一场的话", startMs: 1, endMs: 2 });
    const mid1 = (await store.getMeeting(room))?.id;
    if (!mid1) throw new Error("unreachable");

    // SQL 版没有内存版"拨时钟"的后门, 用短宽限 store 实例模拟"散会超宽限":
    // 宽限期是 store 构造时读环境变量, 这里改不了单例 -> 直接走 force 验证"明确结束"路径,
    // probe 的宽限分支由端到端段(短宽限 spawn)覆盖。
    await store.endMeeting(room);
    const r1 = await store.startNewMeeting(room, { force: true });
    ok("SQL: force -> 开新轮", r1.openedNew === true && r1.meetingId !== mid1, JSON.stringify(r1));
    ok("SQL: 新轮 status=active", (await store.getMeetingById(r1.meetingId)).status === "active");
    ok("SQL: 旧场次被置 ended", (await store.getMeetingById(mid1)).status === "ended");
    ok("SQL: 读路径指向新场次(0 条)", (await store.getSegments(room)).length === 0);
    const oldSegs = await store.getSegments(room, { meetingId: mid1 });
    ok("SQL: 旧场次数据按 meetingId 仍可见", oldSegs.length === 1 && oldSegs[0].text === "上一场的话");

    // probe(刚开轮, 最后活动=现在) -> 续场
    const r2 = await store.startNewMeeting(room);
    ok("SQL: probe 幂等(新轮刚开) -> 续场", r2.openedNew === false && r2.meetingId === r1.meetingId,
      JSON.stringify(r2));

    // 会中落转写后再 probe -> 仍续场
    await store.appendSegment({ room, participant: "p2", text: "本场的话", startMs: 3, endMs: 4 });
    const r3 = await store.startNewMeeting(room);
    ok("SQL: 会中 probe 复用当前场次", r3.openedNew === false && r3.meetingId === r1.meetingId);

    // 重连证据: 场次 ended(模拟 close 钩子已跑) + 刚断开 -> probe 必须续场不劈场
    await store.endMeeting(room);
    const r4 = await store.startNewMeeting(room, { lastEmptyAt: Date.now() - 1000 });
    ok("SQL: ★ ended + 刚断开 -> probe 续场(重连保护)",
      r4.openedNew === false && r4.meetingId === r1.meetingId &&
      (await store.getMeetingById(r1.meetingId)).status === "active", JSON.stringify(r4));
  } catch (e) {
    skip++;
    console.log(`  SKIP  SQL Server 不可达(启动 mssql-dev 后重跑可覆盖本段): ${e.message}`);
  }
  await store.pool?.close?.().catch(() => {});
}

// ---------------- 3. 声纹注册表强制换场 ----------------
console.log("\n== AsrSessionManager.rotateEpoch ==");
{
  const mgr = new AsrSessionManager({
    url: "ws://127.0.0.1:1/ws", chunkSamples: 160, maxSessions: 1,
    onTranscript: () => {}, onStatus: () => {}, log: () => {},
  });
  const e1 = mgr._epochForRoom("nr-vp");
  const e2 = mgr.rotateEpoch("nr-vp");
  ok("rotateEpoch 换出新 epoch", typeof e2 === "string" && e2 !== e1);
  ok("后续取值固定为新 epoch", mgr._epochForRoom("nr-vp") === e2);
  const other = mgr._epochForRoom("nr-vp-other");
  ok("不影响其它房间", other !== e2 && other !== e1);
}

// ---------------- 4. gateway HTTP 路由 ----------------
console.log("\n== gateway HTTP: POST /meeting/new-round + /qa-context 读指向 ==");
let gwChild = null;
async function spawnGw() {
  gwChild = spawn("node", ["src/index.js"], {
    cwd: SRC,
    env: { ...process.env, AUDIO_GATEWAY_PORT: String(GW_PORT), DB_ENABLED: "false", ASR_ENABLED: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  gwChild.stderr.on("data", (b) => process.env.E2E_VERBOSE && process.stderr.write(`    [gw:err] ${b}`));
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(`${GW_HTTP}/health`)).ok) return; } catch {}
    await sleep(150);
  }
  throw new Error("gateway health timeout");
}
const stopGw = () => { gwChild?.kill("SIGKILL"); gwChild = null; };

try {
  await spawnGw();
  const room = "nr-route";
  // 用真实 REGISTER 链路造"上一场"
  const ws = new WebSocket(GW_WS);
  await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  ws.send(JSON.stringify({ link: "A", room, participant: "p1", sampleRate: 16000 }));
  await sleep(600);
  const meetings = await (await fetch(`${GW_HTTP}/meetings`)).json();
  const mid1 = meetings.meetings.find((x) => x.roomName === room)?.id;
  ok("REGISTER 造出上一场", mid1 > 0, `mid1=${mid1}`);

  const newRound = (body) => fetch(`${GW_HTTP}/meeting/new-round`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  // WS 连接中: peersAlive 证据 -> probe 续场(入会者就是会中人, 不许切)
  let r = await newRound({ room });
  let j = await r.json();
  ok("会中 probe -> 续场(不切场)", r.status === 200 && j.ok && j.openedNew === false && j.meetingId === mid1,
    `${r.status} ${JSON.stringify(j)}`);

  // 断开 REGISTER 链路 -> close 钩子 endMeeting + 打点归零时刻
  ws.close();
  await sleep(400);

  // 断开后宽限内 probe = "重连"语义 -> 续场(误判切场的 HTTP 层守卫)
  r = await newRound({ room });
  j = await r.json();
  ok("★ 断开宽限内 probe -> 续场(重连不被切)",
    r.status === 200 && j.openedNew === false && j.meetingId === mid1, JSON.stringify(j));

  // force(meta.ended 明确结束) -> 无条件开新轮
  r = await newRound({ room, force: true });
  j = await r.json();
  ok("★ force -> 开新轮(修掉问答残留的入口)",
    r.status === 200 && j.openedNew === true && j.meetingId > 0 && j.meetingId !== mid1, JSON.stringify(j));
  const mid2 = j.meetingId;

  // 读路径(问答上下文)必须立刻指向新场次 —— 这是"93 条发言残留"的直接对应断言
  r = await fetch(`${GW_HTTP}/qa-context?room=${encodeURIComponent(room)}&tail=10`);
  j = await r.json();
  ok("qa-context 读指向切到新场次", r.status === 200 && j.meetingId === mid2 && j.totalSegs === 0,
    `meeting=${j.meetingId} segs=${j.totalSegs}`);
  ok("qa-context 新场次摘要为空(不带上场压缩记录)", Array.isArray(j.summaries) && j.summaries.length === 0);

  // 旧场次没有被删除, 按 meetingId 仍可查(历史页语义)
  r = await fetch(`${GW_HTTP}/qa-context?meetingId=${mid1}`);
  ok("旧场次按 meetingId 仍可查", r.status === 200);

  // 新轮进行中再 probe -> 续场
  r = await newRound({ room });
  j = await r.json();
  ok("新轮进行中 probe -> 续场", r.status === 200 && j.openedNew === false && j.meetingId === mid2,
    `again=${j.meetingId}`);

  const meetings2 = await (await fetch(`${GW_HTTP}/meetings`)).json();
  const oldRow = meetings2.meetings.find((x) => x.id === mid1);
  ok("旧场次行标记 ended 且仍在列表中", oldRow?.status === "ended");

  ok("缺 room -> 400", (await newRound({})).status === 400);
  ok("非法 JSON -> 400", (await fetch(`${GW_HTTP}/meeting/new-round`, { method: "POST", body: "{" })).status === 400);
} catch (e) {
  fail++;
  console.log(`  FAIL  gateway 路由段异常 — ${e.message}`);
} finally {
  stopGw();
}

// ---------------- 5. 端到端: 会议中途断线重连不得被误判成新场次 ----------------
// 用短宽限(MEETING_IDLE_GRACE_MS=MEETING_REJOIN_GRACE_MS=1s)把"安静超宽限"压到秒级,
// 复现真实现场的"安静 6 分钟后刷新"。两条断言方向相反, 必须同时成立:
//   宽限内重连(哪怕中间安静超宽限) -> 同一场次(重连保护);
//   断开超过宽限再连               -> 新场次(跨场隔离的本职)。
console.log("\n== gateway 端到端: 断线重连 vs 断开重开 ==");
{
  const GRACE_PORT = 18084;
  markInternalPort(GRACE_PORT);
  const HTTP = `http://127.0.0.1:${GRACE_PORT}`;
  const WS = `ws://127.0.0.1:${GRACE_PORT}/ws/audio`;
  const child = spawn("node", ["src/index.js"], {
    cwd: SRC,
    env: {
      ...process.env, AUDIO_GATEWAY_PORT: String(GRACE_PORT),
      DB_ENABLED: "false", ASR_ENABLED: "false", MEETING_IDLE_GRACE_MS: "1000",
      MEETING_REJOIN_GRACE_MS: "1000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (b) => process.env.E2E_VERBOSE && process.stderr.write(`    [gw:err] ${b}`));
  try {
    for (let i = 0; i < 40; i++) {
      try { if ((await fetch(`${HTTP}/health`)).ok) break; } catch {}
      await sleep(150);
    }
    const room = "nr-reconnect-e2e";
    const link = async (participant) => {
      const w = new WebSocket(WS);
      await new Promise((res, rej) => { w.on("open", res); w.on("error", rej); });
      w.send(JSON.stringify({ link: "A", room, participant, sampleRate: 16000 }));
      await sleep(300);
      return w;
    };
    const latest = async () => {
      const ms = await (await fetch(`${HTTP}/meetings`)).json();
      return ms.meetings.filter((x) => x.roomName === room);
    };

    let w = await link("p1");
    const rows1 = await latest();
    const mid1 = rows1[0]?.id;
    ok("链路A 注册开出场次", mid1 > 0, `mid=${mid1}`);

    // 断开 -> 宽限内重连(REGISTER): 靠 lastEmptyAt 证据保住在同一场
    w.close();
    await sleep(300);           // close 处理完(endMeeting + 打点归零时刻), 距归零 300ms < 宽限(1s)
    w = await link("p1");
    let rows = await latest();
    ok("★ 断开宽限内重连 -> 仍是同一场次(未被劈开)",
      rows.length === 1 && rows[0].id === mid1, `rows=${rows.map((r) => r.id).join(",")}`);
    ok("★ 重连后场次续回 active", rows[0]?.status === "active");

    // 断开且**超过**宽限再连: REGISTER 无活动证据 -> 方案一不建场(空壳防护),
    // 场次推迟到首条真实音频落库时才建。
    w.close();
    await sleep(1500);          // > 宽限(1s)
    w = await link("p1");
    rows = await latest();
    ok("★ 断开超宽限再连 REGISTER -> 不建空场(rows 仍 1)",
      rows.length === 1 && rows[0].id === mid1, `rows=${rows.map((r) => r.id).join(",")}`);
    ok("★ 旧场次保持 ended(未被续活)", rows[0]?.status === "ended");

    // 推真实语音: 链路A + ASR_ENABLED=false -> 能量 VAD + Fake ASR; 攒够 2s 语音出
    // 首条 final。该场从未有过内容 -> forceNew 走"空壳收编": 落进原行续活, 历史页
    // 自始至终只有一行(一场会议一条记录)。
    const frames = 12;          // 200ms/帧 * 12 = 2.4s 语音(分段阈值 2s)
    for (let i = 0; i < frames; i++) {
      w.send(audioFrame("p1", 440), { binary: true });
      await sleep(160);
    }
    await sleep(800);           // 等 VAD 分段 + 落库
    rows = await latest();
    ok("★ 首条真实音频 -> 收编空壳续活, 历史页始终只有一行",
      rows.length === 1 && rows[0].id === mid1 && rows[0].status === "active",
      `rows=${rows.map((r) => `${r.id}:${r.status}`).join(",")}`);
    const tr = await (await fetch(`${HTTP}/transcript?meetingId=${mid1}`)).json();
    ok("★ 转写落进被收编的原行(不裂新行)",
      Array.isArray(tr.segments) && tr.segments.length >= 1, `segs=${tr.segments?.length}`);

    // 该行上再问一次 probe(token-service 入会探询的等价请求): 不得再切
    const rr = await (await fetch(`${HTTP}/meeting/new-round`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ room }),
    })).json();
    ok("★ 收编后 probe -> 续场(不连环切场)", rr.openedNew === false && rr.meetingId === mid1,
      JSON.stringify(rr));
    w.close();
  } catch (e) {
    fail++;
    console.log(`  FAIL  重连端到端段异常 — ${e.message}`);
  } finally {
    child.kill("SIGKILL");
  }
}

console.log(`\n结果: ${pass} passed, ${fail} failed${skip ? `, ${skip} skipped` : ""}`);
process.exit(fail ? 1 : 0);

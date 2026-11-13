// minuteGenerate.js 触发器逻辑回归(归零宽限期 / 定稿后新增转写的自动重生成 / 两条路共用阈值)
//
// 不 spawn 服务、不打外部 LLM: 触发器唯一的外部依赖是 token-service 的
// /internal/generate-minute, 这里用 stub fetch 扮演; store 用内存假实现, 只暴露触发器用到的四个方法。
//
// 为什么值得有测试(实例 SL-20261113-1f083a24): 这两个缺陷在界面上**完全没有症状** ——
// 正文正常出稿、GenStatus=ready、谁都不会去点重新生成, 而它只写了会前七分钟的寒暄,
// 会上真正讨论的 276/283 段一条都没进去。"生成链路没错, 生成得太早"这类错只有断言挡得住。
//
// 用法: node backend/audio-gateway/tests/test_minute_generate.mjs
import { createMinuteGenerate } from "../src/minuteGenerate.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 假 store: 一次配齐触发器用到的读口, 并可按需改派生值 ----
function fakeStore(opt = {}) {
  const st = {
    exists: true, code: "SL-1", genStatus: "pending", archived: false,
    attempts: 0, servedBy: null, generatedAt: null, newSegs: 0, contentSource: null,
  };
  const meeting = { id: 101, status: "ended" };
  const calls = { genState: [], list: [], hasT: [], getMeeting: 0 };
  const fired = [];
  return {
    st, meeting, calls, fired,
    store: {
      async getMinuteGenStateByMeeting(mid) {
        calls.genState.push(mid);
        return { ...st };
      },
      async listMinutesPendingGen(p) {
        calls.list.push(p);
        return (opt.scanRows ?? []).map((r) => ({ code: "SL-1", meetingId: 101, room: "r", attempts: 0, genStatus: "pending", ...r }));
      },
      async hasLinkATranscript(mid) { calls.hasT.push(mid); return true; },
      async getMeeting() { calls.getMeeting += 1; return { ...meeting }; },
    },
    // stub fetch: 记录每次投递, 并回一个"已抢占并完成"的响应
    installFetch() {
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init?.body ?? "{}");
        fired.push({ url: String(url), reasonHeader: String(init?.headers?.["x-internal-token"] ?? ""), ...body });
        return { ok: true, status: 200, json: async () => ({ claimed: true, status: "ready" }) };
      };
    },
  };
}

const GRACE = 40;
const mk = (f, over = {}) => createMinuteGenerate({
  store: f.store,
  tokenServiceHttp: "http://token.test",
  internalToken: "t",
  graceMs: GRACE,
  regenMinSegs: 20,
  ...over,
});

console.log("\n== ① 链路A 归零 ≠ 散会: 定稿前的宽限期 ==");
{
  const f = fakeStore();
  f.installFetch();
  const active = new Set();
  const mg = mk(f, { isRoomActive: (room) => active.has(room) });

  mg.onMeetingEnded("r1", null, "linkA-empty", { grace: true });
  await sleep(10);
  ok("宽限期内不投递", f.fired.length === 0, `fired=${f.fired.length}`);

  active.add("r1"); // 有人在宽限期内回到链路A(刷新/重连/取消静音)
  await sleep(GRACE + 40);
  ok("宽限期结束时链路A 又有人 → 让路, 不投", f.fired.length === 0 && mg.stats.resumed === 1, `fired=${f.fired.length} resumed=${mg.stats.resumed}`);

  // 真散会: 再归零一次, 这次没人回来 → 应当投
  active.delete("r1");
  mg.onMeetingEnded("r1", null, "linkA-empty", { grace: true });
  await sleep(GRACE + 60);
  ok("真散会(再归零且无人回来)会投", f.fired.length === 1, `fired=${f.fired.length}`);
  ok("让路不丢东西: 场次 id 在排单前就已解析", f.calls.genState[0] === 101, `mid=${f.calls.genState[0]}`);
  ok("投递带上 code/room", f.fired[0].code === "SL-1" && f.fired[0].room === "r1");
  delete globalThis.fetch;
}
{
  // 同一房间反复归零只保留最后一单(定时器总数上限 = 房间数, 不是一人一单)
  const f = fakeStore();
  f.installFetch();
  const mg = mk(f, { isRoomActive: () => false });
  for (let i = 0; i < 5; i += 1) mg.onMeetingEnded("r2", null, "linkA-empty", { grace: true });
  await sleep(5); // 排单前要先反查一次场次(fire-and-forget), 等它落进 pending
  ok("同房间重复归零只排一单", mg.pending.size === 1, `pending=${mg.pending.size}`);
  await sleep(GRACE + 60);
  ok("只投一次", f.fired.length === 1, `fired=${f.fired.length}`);
  ok("单子结算后从 pending 摘掉(不泄漏)", mg.pending.size === 0);
  delete globalThis.fetch;
}
{
  // 场次被"续用": store 把同一场 Status 改回 active → 这场会还在开, 不能定稿
  const f = fakeStore();
  f.installFetch();
  f.meeting.status = "active";
  const mg = mk(f, { isRoomActive: () => false });
  mg.onMeetingEnded("r3", null, "linkA-empty", { grace: true });
  await sleep(GRACE + 60);
  ok("同场次回到 active(续场)→ 让路", f.fired.length === 0 && mg.stats.resumed === 1, `fired=${f.fired.length} resumed=${mg.stats.resumed}`);
  delete globalThis.fetch;
}
{
  // 宽限期内"有人回来"分两种, 结局都是让路, 但理由不同, 各钉一枚:
  //  a) 本进程又有该房间的链路A → 让路。此刻房间里可能已是**新的一轮**(重连时开了新场),
  //     而上一场由 new-round 那条即时触发替它投, 这一单不必抢。
  const f = fakeStore();
  f.installFetch();
  f.meeting.id = 202;
  f.meeting.status = "active";
  const mg = mk(f, { isRoomActive: () => true });
  mg.onMeetingEnded("r4", 101, "linkA-empty", { grace: true });
  await sleep(GRACE + 60);
  ok("链路A 又有人 → 让路(哪怕反查出的已是新的一轮)", f.fired.length === 0 && mg.stats.resumed === 1, `fired=${f.fired.length} resumed=${mg.stats.resumed}`);
  //  b) 房间已真空闲, 但反查回来的场次是**新开的一轮**(不是我们这一场) → 我们这一场确实
  //     结束了, 照投, 且必须投**排单时那个** meetingId。
  const g = fakeStore();
  g.installFetch();
  g.meeting.id = 202;
  g.meeting.status = "active";
  const mg2 = mk(g, { isRoomActive: () => false });
  mg2.onMeetingEnded("r4", 101, "linkA-empty", { grace: true });
  await sleep(GRACE + 60);
  ok("反查出的是新的一轮 → 旧场照投, 且带排单时的 meetingId",
    g.fired.length === 1 && g.fired[0].meetingId === 101, JSON.stringify(g.fired[0] ?? null));
  delete globalThis.fetch;
}
{
  // 不该等的触发点: new-round(新开一轮时上一场确已结束, 而此刻房间里**一定**有人)
  const f = fakeStore();
  f.installFetch();
  const mg = mk(f, { isRoomActive: () => true });
  mg.onMeetingEnded("r5", 101, "new-round");
  await sleep(10);
  ok("new-round 不等宽限期(否则永远被 isRoomActive 让掉)", f.fired.length === 1, `fired=${f.fired.length}`);
  mg.onMeetingEnded("r5", 102, "http-end");
  await sleep(10);
  ok("http-end 显式关场同样立即投", f.fired.length === 2, `fired=${f.fired.length}`);
  mg.onMeetingEnded("r5", 103, "stale-reconcile");
  await sleep(10);
  ok("stale-reconcile 判据本就更严, 立即投", f.fired.length === 3, `fired=${f.fired.length}`);
  delete globalThis.fetch;
}
{
  // graceMs=0 退回原行为(归零即定稿)
  const f = fakeStore();
  f.installFetch();
  const mg = mk(f, { isRoomActive: () => true, graceMs: 0 });
  mg.onMeetingEnded("r6", null, "linkA-empty", { grace: true });
  await sleep(10);
  ok("MINUTE_GEN_GRACE_MS=0 即关闭宽限期", f.fired.length === 1, `fired=${f.fired.length}`);
  delete globalThis.fetch;
}

console.log("\n== ② 定稿后又有实质新增转写 → 自动重生成 ==");
{
  const f = fakeStore();
  f.installFetch();
  f.st.genStatus = "ready";
  f.st.archived = true;   // finishMinuteGen 会同时置 Archived=1
  f.st.generatedAt = new Date("2026-11-13T00:56:28Z");
  f.st.newSegs = 276;
  const mg = mk(f, { graceMs: 0 });
  // reason 是唯一能区分"首稿"与"重生成"的痕迹(库里只有 GenAttempts 那个数字), 排障全靠它,
  // 所以把它当契约钉住: 丢掉 +regen 标记, 线上就只能靠猜"这篇 ready 的怎么又被打了"。
  const logs = [];
  const realLog = console.log;
  console.log = (...a) => { logs.push(a.join(" ")); };
  await mg.triggerForMeeting(101, "r1", "linkA-empty");
  console.log = realLog;
  ok("ready + 新增过阈值 → 投递", f.fired.length === 1, `fired=${f.fired.length}`);
  ok("投递 URL 指向 token-service", /\/internal\/generate-minute$/.test(f.fired[0].url), f.fired[0].url);
  ok("日志带 +regen 标记", logs.some((l) => l.includes("linkA-empty+regen")), logs.join(" | ").slice(0, 160));
  ok("stats.regen 计数", mg.stats.regen === 1, `regen=${mg.stats.regen}`);
  delete globalThis.fetch;
}
{
  const f = fakeStore();
  f.installFetch();
  f.st.genStatus = "ready";
  f.st.archived = true;
  f.st.newSegs = 3;
  const mg = mk(f, { graceMs: 0 });
  await mg.triggerForMeeting(101, "r1", "linkA-empty");
  ok("新增不足阈值 → 不重生(会后寒暄不该重烧 LLM)", f.fired.length === 0 && mg.stats.skipped === 1, `fired=${f.fired.length}`);
  delete globalThis.fetch;
}
{
  // Archived=1 不得再被当成无条件 skip: 它与 ready 同义, 必须一起进重生判定
  const f = fakeStore();
  f.installFetch();
  f.st.genStatus = "pending";
  f.st.archived = true; // 罕见但合法: 定稿过后人工重新生成中/又置回 pending
  f.st.newSegs = 999;
  const mg = mk(f, { graceMs: 0 });
  await mg.triggerForMeeting(101, "r1", "linkA-empty");
  ok("archived 不再无条件挡在重生之前", f.fired.length === 1, `fired=${f.fired.length}`);
  delete globalThis.fetch;
}
{
  // 重生成照样占 GenAttempts → 必须受熔断约束, 否则一篇会无限烧钱
  const f = fakeStore();
  f.installFetch();
  f.st.genStatus = "ready";
  f.st.archived = true;
  f.st.newSegs = 500;
  f.st.attempts = 3;
  const mg = mk(f, { graceMs: 0, maxAttempts: 3 });
  await mg.triggerForMeeting(101, "r1", "linkA-empty");
  ok("重生成受 maxAttempts 熔断", f.fired.length === 0 && mg.stats.capped === 1, `fired=${f.fired.length} capped=${mg.stats.capped}`);
  delete globalThis.fetch;
}
{
  // running 优先让路(人工重新生成正在跑时, 自动路不许插队)
  const f = fakeStore();
  f.installFetch();
  f.st.genStatus = "running";
  f.st.archived = true;
  f.st.newSegs = 500;
  const mg = mk(f, { graceMs: 0 });
  await mg.triggerForMeeting(101, "r1", "linkA-empty");
  ok("GenStatus=running 一律让路", f.fired.length === 0);
  delete globalThis.fetch;
}
{
  // 人工稿: finishMinuteGen 不覆盖 ContentSource='manual', 自动重生就是白烧一次 LLM
  // + 白加一次 GenAttempts(而 GenAttempts 是熔断的分母) —— 两条路都必须不碰它。
  const f = fakeStore();
  f.installFetch();
  f.st.genStatus = "ready";
  f.st.archived = true;
  f.st.newSegs = 338;
  f.st.contentSource = "manual";
  const mg = mk(f, { graceMs: 0 });
  await mg.triggerForMeeting(101, "r1", "linkA-empty");
  ok("人工稿不参与自动重生成", f.fired.length === 0);
  delete globalThis.fetch;
}
{
  // 阈值 0 = 关掉自动重生成(只剩人工)
  const f = fakeStore();
  f.installFetch();
  f.st.genStatus = "ready";
  f.st.archived = true;
  f.st.newSegs = 5000;
  const mg = mk(f, { graceMs: 0, regenMinSegs: 0 });
  await mg.triggerForMeeting(101, "r1", "linkA-empty");
  ok("regenMinSegs=0 关闭自动重生成", f.fired.length === 0);
  delete globalThis.fetch;
}
{
  // 兜底扫描那条路: 阈值必须透传给 SQL, 且 ready 行要带 regen 标记
  const f = fakeStore({ scanRows: [{ code: "SL-A", genStatus: "ready", attempts: 1 }, { code: "SL-B", genStatus: "failed", attempts: 0 }] });
  f.installFetch();
  const mg = mk(f, { ownerId: "gw-1" });
  await mg.scanOnce("timer");
  await sleep(30);
  ok("扫描把阈值透传给 listMinutesPendingGen", f.calls.list[0]?.regenMinSegs === 20, JSON.stringify(f.calls.list[0]));
  ok("扫描同样带 owner", f.calls.list[0]?.owner === "gw-1");
  const codes = f.fired.map((x) => x.code).sort();
  ok("两条都投", codes.join(",") === "SL-A,SL-B", codes.join(","));
  ok("ready 行计一次 regen", mg.stats.regen === 1, `regen=${mg.stats.regen}`);
  delete globalThis.fetch;
}

console.log("\n== 跨层源码契约(改坏时这里立刻红, 端到端看不出来) ==");
{
  const { readFileSync } = await import("node:fs");
  const ROOT = new URL("../../../", import.meta.url); // backend/audio-gateway/tests → 仓库根
  const read = (...p) => readFileSync(new URL(p.join("/"), ROOT), "utf8");
  const gwIdx = read("backend", "audio-gateway", "src", "index.js");
  const sql = read("backend", "audio-gateway", "src", "persistence", "sqlServerStore.js");
  const fe = read("frontend", "src", "meeting", "MeetingRoom.jsx");

  // --- ① 的落点: 只有"推断出来的散会"该等宽限期。挂在 new-round 上等于永远让路,
  //     挂漏在 linkA-empty 上就是本次事故原样复发。
  ok("linkA-empty 走宽限期", /onMeetingEnded\(identity\.room, null, "linkA-empty", \{ grace: true \}\)/.test(gwIdx));
  ok("new-round 不走宽限期", !/onMeetingEnded\(room, prevId, "new-round", \{/.test(gwIdx));
  ok("宽限期结束时按 room 复查场次(不沿用排单前的 status 快照)",
    /store\.getMeeting\?\.\(room\)/.test(read("backend", "audio-gateway", "src", "minuteGenerate.js")));

  // --- ② 的水位线: 必须取 GeneratedAt 之后的段数。取"最后一条转写的时间差"之类的写法
  //     会让每场静默超过 X 分钟的会都触发重生, 端到端只看到"LLM 调用莫名变多"。
  ok("即时口用 GeneratedAt 之后的段数作水位线", /ts\.CreatedAt > mn\.GeneratedAt/.test(sql));
  ok("兜底口 Archived=0 只约束 pending 分支",
    /\(mn\.Archived = 0 AND mn\.GenStatus IN \(N'pending', N'failed'\)\)/.test(sql));
  ok("兜底口有 ready 重生分支且阈值参数化", /@regenSegs/.test(sql) && /GenStatus = N'ready'/.test(sql));
  ok("两条路共用同一个阈值", /regenMinSegs,/.test(read("backend", "audio-gateway", "src", "minuteGenerate.js")));
  ok("人工稿两条路都不自动重生",
    /ISNULL\(mn\.ContentSource, N''\) <> N'manual'/.test(sql) && /st\.contentSource === "manual"/.test(read("backend", "audio-gateway", "src", "minuteGenerate.js")));

  // --- ③ 前端: 自检不得解开"会中主动静音"。这一条写在源码契约里是因为它只会在
  //     "静音后又冒出这个人的转写"时才被发现, 而那已经是几个小时后的纪要了。
  ok("selfCheckMic 尊重会中主动静音", /mutedUnexpectedly = pub\.track\.isMuted && micOnInit && !explicitMuteRef\.current/.test(fe));
  ok("用户点静音时置位 explicitMute", /await pub\.track\.mute\(\);\s*\n\s*explicitMuteRef\.current = true/.test(fe));
  ok("主持人管控静音同样置位", /explicitMuteRef\.current = !!c\.muted/.test(fe));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

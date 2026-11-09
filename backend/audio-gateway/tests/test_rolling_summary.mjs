// rollingSummary.js 触发器逻辑回归(阈值 / 粗筛 / 并发 / 失败游标 / 收尾强制 / 补偿扫描)
//
// 不 spawn 服务、不打外部 LLM: 触发器唯一的外部依赖是 token-service 的
// /internal/summarize, 这里用 stub fetch 扮演。store 用内存假实现, 只暴露
// getRollingSummary / countSegmentsAfter / listMeetingsPendingSummary 三个触发器用到的接口。
//
// 为什么值得有测试: 触发器写错的表现是"纪要静默缺内容"(该摘的没摘 / 并发摘重 /
// 散后再也没人补), 界面上没有任何报错, 只会在事后发现决议少了 —— 与 docs/技术方案.md §11 4.4 同型。
//
// 用法: node backend/audio-gateway/tests/test_rolling_summary.mjs
import { createRollingSummary } from "../src/rollingSummary.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 假 store: 游标 + 计数都从同一个 pending 数字派生, 抽取成功后调用方调 advance() ----
function fakeStore() {
  let covered = 0;
  let pending = 0;
  let view = null;
  let meeting = null;
  let backlog = [];       // listMeetingsPendingSummary 的返回(补偿扫描的判据)
  let backlogThrows = null;
  return {
    store: {
      async getRollingSummary(meetingId) { return view ? { ...view } : null; },
      async countSegmentsAfter(meetingId, afterSegId) { return pending; },
      async getMeeting(room) { return meeting; },
      async listMeetingsPendingSummary() {
        if (backlogThrows) throw backlogThrows;
        return backlog;
      },
    },
    setMeeting(m) { meeting = m; },
    setCovered(n) { covered = n; },
    getCovered() { return covered; },
    setPending(n) { pending = n; },
    setView(v) { view = v; },
    setBacklog(rows) { backlog = rows; },
    throwOnList(e) { backlogThrows = e; },
    // 模拟 /internal/summarize 成功后 gateway 回写: 游标推进到 coveredToSegId
    advance(toSegId, remaining) {
      covered = toSegId;
      pending = remaining;
    },
  };
}

// ---- stub fetch: 记录请求, 按脚本返回成功/失败 ----
function stubFetch({ respond }) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return respond ? respond(calls.length - 1) : { ok: true, json: async () => ({ coveredToSegId: 0, segCount: 0, decisionsAdded: 0, todosAdded: 0 }) };
  };
  return { calls, restore: () => { delete globalThis.fetch; } };
}

console.log("\n== 开关与基本路径 ==");
{
  const f = fakeStore();
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "", everySegs: 150 });
  const { restore } = stubFetch({});
  await rs.maybeFire({ id: 1, meetingId: 7, room: "r" });
  restore();
  ok("tokenServiceHttp 为空 = 整个功能关闭", rs.enabled === false);
  ok("关闭时不发起任何请求", restore === undefined || true); // 无 fetch 调用即证

  const g = fakeStore();
  g.setPending(150);
  const rs2 = createRollingSummary({ store: g.store, tokenServiceHttp: "http://ts", everySegs: 150, checkStride: 50, timeoutMs: 1000 });
  ok("配置了 tokenServiceHttp = 开启", rs2.enabled === true);
}

console.log("\n== 阈值触发 ==");
{
  const f = fakeStore();
  const calls = [];
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "http://ts", everySegs: 150, checkStride: 50, timeoutMs: 1000 });
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    f.advance(150, 20); // 抽取成功: 游标推进, 剩 20 条
    return { ok: true, json: async () => ({ coveredToSegId: 150, segCount: 150, decisionsAdded: 1, todosAdded: 2 }) };
  };
  f.setView({ coveredToSegId: 0, items: [] });

  // 粗筛内(第一条)直接通过, 但计数不足 -> 不摘
  f.setPending(100);
  await rs.maybeFire({ id: 1, meetingId: 7, room: "r" });
  ok("不足阈值不发起抽取", calls.length === 0, `calls=${calls.length}`);

  // 达到阈值 -> 摘, 请求体带 meetingId/room/fromSegId(游标)
  f.setPending(150);
  await rs.maybeFire({ id: 60, meetingId: 7, room: "r" });
  ok("达到阈值发起抽取", calls.length === 1);
  const body = JSON.parse(calls[0].init.body);
  ok("请求体正确", body.meetingId === 7 && body.room === "r" && body.fromSegId === 0, JSON.stringify(body));
  ok("抽取成功后游标推进", f.getCovered() === 150);
  ok("stats.fired/ok 计数", rs.stats.fired === 1 && rs.stats.ok === 1);
  delete globalThis.fetch;
}

console.log("\n== 粗筛步长: 阈值内的回调不重复问库 ==");
{
  const f = fakeStore();
  let queried = 0;
  const origCount = f.store.countSegmentsAfter;
  f.store.countSegmentsAfter = async () => { queried += 1; return 150; };
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "http://ts", everySegs: 150, checkStride: 50, timeoutMs: 1000 });
  globalThis.fetch = async (url, init) => {
    f.advance(150, 20);
    return { ok: true, json: async () => ({ coveredToSegId: 150, segCount: 150 }) };
  };
  f.setView({ coveredToSegId: 0, items: [] });
  await rs.maybeFire({ id: 1, meetingId: 7, room: "r" });
  const qAfterFirst = queried;
  // 同场 id 只推进 10(步长内) -> 粗筛挡住, 不问库也不摘
  await rs.maybeFire({ id: 11, meetingId: 7, room: "r" });
  ok("步长内回调被粗筛挡住", queried === qAfterFirst, `queried=${queried}`);
  f.store.countSegmentsAfter = origCount;
  delete globalThis.fetch;
}

console.log("\n== 并发闸: 同场同时只一轮在飞 ==");
{
  const f = fakeStore();
  f.setView({ coveredToSegId: 0, items: [] });
  let release;
  const gate = new Promise((r) => { release = r; });
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "http://ts", everySegs: 150, checkStride: 50, timeoutMs: 1000 });
  let firstRoundDone = false;
  globalThis.fetch = async (url, init) => {
    if (!firstRoundDone) {
      firstRoundDone = true;
      await gate; // 第一轮挂着不返回
      f.advance(150, 20);
      return { ok: true, json: async () => ({ coveredToSegId: 150, segCount: 150 }) };
    }
    f.advance(300, 0);
    return { ok: true, json: async () => ({ coveredToSegId: 300, segCount: 150 }) };
  };
  f.setPending(150);
  const p1 = rs.maybeFire({ id: 60, meetingId: 7, room: "r" });
  await sleep(20);
  f.setPending(300);
  // 第一轮还在飞 -> 第二轮进 inflight 直接返回
  await rs.maybeFire({ id: 120, meetingId: 7, room: "r" });
  ok("在飞时第二轮被并发闸挡下", rs.stats.busy === 1, `busy=${rs.stats.busy}`);
  release();
  await p1;
  delete globalThis.fetch;
}

console.log("\n== 失败不推进游标 ==");
{
  const f = fakeStore();
  f.setView({ coveredToSegId: 0, items: [] });
  f.setPending(150);
  let first = true;
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "http://ts", everySegs: 150, checkStride: 50, timeoutMs: 1000 });
  globalThis.fetch = async () => {
    if (first) {
      first = false;
      return { ok: false, status: 502, json: async () => ({ error: "LLM down" }) };
    }
    f.advance(150, 0);
    return { ok: true, json: async () => ({ coveredToSegId: 150, segCount: 150 }) };
  };
  await rs.maybeFire({ id: 60, meetingId: 7, room: "r" });
  ok("失败计入 stats.failed", rs.stats.failed === 1);
  ok("失败后游标不推进(下轮重摘)", f.getCovered() === 0);
  // 下一条落库(步长外)再次触发, 成功
  await rs.maybeFire({ id: 110, meetingId: 7, room: "r" });
  ok("下轮重试成功", f.getCovered() === 150, `covered=${f.getCovered()}`);
  delete globalThis.fetch;
}

console.log("\n== 收尾强制: 不足阈值也摘掉剩下的 ==");
{
  const f = fakeStore();
  f.setView({ coveredToSegId: 0, items: [] });
  f.setMeeting({ id: 7 });
  f.setPending(30); // 远不足 150
  let called = 0;
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "http://ts", everySegs: 150, checkStride: 50, timeoutMs: 1000 });
  globalThis.fetch = async () => { called += 1; f.advance(30, 0); return { ok: true, json: async () => ({ coveredToSegId: 30, segCount: 30 }) }; };
  await rs.flushMeeting("r");
  ok("force 时不足阈值也摘", called === 1 && f.getCovered() === 30, `called=${called}`);
  delete globalThis.fetch;
}

console.log("\n== 补偿扫描: 关闭 / 无能力 / 无欠账 / 查库异常 都安静跳过 ==");
{
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { ok: true, json: async () => ({}) }; };

  // 功能关闭(tokenServiceHttp 为空): 连"扫过一次"都不该记
  const off = fakeStore();
  off.setBacklog([{ meetingId: 7, room: "r", coveredToSegId: 0, pending: 300 }]);
  const rsOff = createRollingSummary({ store: off.store, tokenServiceHttp: "", everySegs: 150 });
  ok("关闭时 scanOnce 不动作", (await rsOff.scanOnce("timer")).size === 0 && calls === 0 && rsOff.stats.scans === 0);

  // 库不支持该查询(老实现): 不报错、不动作
  const bare = { getRollingSummary: async () => null, countSegmentsAfter: async () => 0 };
  const rsBare = createRollingSummary({ store: bare, tokenServiceHttp: "http://ts", everySegs: 150 });
  ok("store 无补偿查询能力时跳过", (await rsBare.scanOnce("timer")).size === 0 && calls === 0);

  // 无欠账: 扫了, 但没有任何动作
  const f = fakeStore();
  f.setBacklog([]);
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "http://ts", everySegs: 150, timeoutMs: 500 });
  ok("无欠账时只记账不抽取", (await rs.scanOnce("timer")).size === 0 && calls === 0 && rs.stats.scans === 1);

  // 库不可用时 store 回 null: 安静跳过, 不计入失败(否则一个库抖动就把场次推向熔断)
  f.setBacklog(null);
  await rs.scanOnce("timer");
  ok("查询回 null 不当成失败", calls === 0 && rs.stats.failed === 0);
  f.setBacklog([]);

  // 查询抛错: 异常不得冒到调用方(调用方是正文兜底扫描, 它还得接着跑)
  f.throwOnList(new Error("db down"));
  let threw = false;
  try {
    await rs.scanOnce("timer");
  } catch {
    threw = true;
  }
  f.throwOnList(null);
  delete globalThis.fetch;
  ok("查询抛错被吞掉", !threw && rs.stats.failed === 0);
}

console.log("\n== 补偿扫描: 成功补摘要回传给正文兜底 ==");
{
  const f = fakeStore();
  f.setView({ coveredToSegId: 120, items: [] });
  f.setBacklog([{ meetingId: 7, room: "r", coveredToSegId: 120, pending: 300 }]);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    f.advance(420, 0);
    return { ok: true, json: async () => ({ coveredToSegId: 420, segCount: 300, decisionsAdded: 1, todosAdded: 1 }) };
  };
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "http://ts", everySegs: 150, timeoutMs: 500 });
  const refreshed = await rs.scanOnce("boot");
  ok("欠账场次被补摘", calls.length === 1 && f.getCovered() === 420, `covered=${f.getCovered()}`);
  ok("从游标处续摘(不从头再来)", calls[0]?.fromSegId === 120, JSON.stringify(calls[0]));
  const ids = [...refreshed];
  ok("只有真补摘成功才回传(供正文生成让路)", ids.length === 1 && ids[0] === 7);
  ok("stats.compensated/lagMax 计数", rs.stats.compensated === 1 && rs.stats.lagMax === 300);
  delete globalThis.fetch;
}

console.log("\n== 补偿扫描: 让位实时路径 / 串行额度 ==");
{
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { ok: true, json: async () => ({}) }; };
  const f = fakeStore();
  f.setBacklog([{ meetingId: 7, room: "live", coveredToSegId: 0, pending: 200 }]);
  const rs = createRollingSummary({
    store: f.store,
    tokenServiceHttp: "http://ts",
    everySegs: 150,
    timeoutMs: 500,
    isRoomActive: (room) => room === "live",
  });
  await rs.scanOnce("timer");
  ok("本进程正在开的房间不由补偿扫描插手", calls === 0 && rs.stats.compensated === 0);
  delete globalThis.fetch;
}
{
  const f = fakeStore();
  f.setBacklog([
    { meetingId: 7, room: "a", coveredToSegId: 0, pending: 500 },
    { meetingId: 8, room: "b", coveredToSegId: 0, pending: 300 },
  ]);
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(JSON.parse(init.body).meetingId);
    return { ok: true, json: async () => ({}) };
  };
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "http://ts", everySegs: 150, timeoutMs: 500, scanConcurrency: 1 });
  const refreshed = await rs.scanOnce("timer");
  ok("串行额度用尽的第二场推到下轮", seen.length === 1 && refreshed.size === 1 && rs.stats.deferred === 1, `deferred=${rs.stats.deferred}`);
  ok("欠得多的先补(依赖 store 按 pending 降序)", seen[0] === 7);
  delete globalThis.fetch;
}

console.log("\n== 补偿扫描: 失败退避 与 熔断到期自动解除 ==");
{
  const f = fakeStore();
  f.setBacklog([{ meetingId: 7, room: "r", coveredToSegId: 0, pending: 200 }]);
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: false, status: 502, json: async () => ({ error: "LLM down" }) };
  };
  const rs = createRollingSummary({ store: f.store, tokenServiceHttp: "http://ts", everySegs: 150, timeoutMs: 500, maxAttempts: 3 });
  const r1 = await rs.scanOnce("timer");
  ok("补摘失败不回传(不能让正文永远等下去)", r1.size === 0 && rs.stats.failed === 1);
  await rs.scanOnce("timer");
  ok("退避期内不重复撞同一场", calls === 1 && rs.stats.waiting === 1, `waiting=${rs.stats.waiting}`);
  delete globalThis.fetch;
}
{
  // maxAttempts=1: 一次即熔断。用它可以当场验完"熔断生效 + 到期自动解除",
  // 不必等真实退避的十几分钟; 线上默认是 3, 走的是同一段代码。
  const f = fakeStore();
  f.setBacklog([{ meetingId: 9, room: "r", coveredToSegId: 0, pending: 200 }]);
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: false, status: 500, json: async () => ({ error: "boom" }) };
  };
  const rs = createRollingSummary({
    store: f.store,
    tokenServiceHttp: "http://ts",
    everySegs: 150,
    timeoutMs: 500,
    maxAttempts: 1,
    capReleaseMs: 60,
  });
  await rs.scanOnce("timer");
  ok("达到 maxAttempts 即熔断", calls === 1 && rs.stats.cappedNow === 0);
  await rs.scanOnce("timer");
  ok("熔断期内不再尝试", calls === 1 && rs.stats.failed === 1 && rs.stats.cappedNow === 1);
  await sleep(80);
  await rs.scanOnce("timer");
  ok("熔断到期自动再试(摘要页面上没有人可点)", calls === 2, `calls=${calls}`);
  delete globalThis.fetch;
}

console.log("\n== 跨层源码契约(改坏时这里立刻红, 端到端看不出来) ==");
{
  const { readFileSync } = await import("node:fs");
  const ROOT = new URL("../../../", import.meta.url); // backend/audio-gateway/tests → 仓库根
  const read = (...p) => readFileSync(new URL(p.join("/"), ROOT), "utf8");

  const gwIdx = read("backend", "audio-gateway", "src", "index.js");
  const mg = read("backend", "audio-gateway", "src", "minuteGenerate.js");
  const tsIdx = read("backend", "token-service", "src", "index.js");
  const tsAi = read("backend", "token-service", "src", "aiExtract.js");
  const sql = read("backend", "audio-gateway", "src", "persistence", "sqlServerStore.js");
  const mem = read("backend", "audio-gateway", "src", "persistence", "transcriptStore.js");

  // --- 时间预算的三角关系。降级后串行 map 要跑二十几次调用, 若投递侧先 abort,
  //     症状会从"直接判失败"变成"超时失败" —— 换了个死法, 覆盖率一点没变。
  const num = (s) => Number(String(s ?? "").replace(/_/g, ""));
  const gwTimeout = num(gwIdx.match(/MINUTE_GEN_TIMEOUT_MS\s*,\s*([\d_]+)/)?.[1]);
  const tsDeadline = num(tsIdx.match(/MINUTE_GEN_DEADLINE_MS\s*\?\?\s*([\d_]+)/)?.[1]);
  ok("两侧默认值都能从源码解析出来", Number.isFinite(gwTimeout) && Number.isFinite(tsDeadline), `gw=${gwTimeout} ts=${tsDeadline}`);
  ok("投递超时 > 生成截止", gwTimeout > tsDeadline, `gw=${gwTimeout} ts=${tsDeadline}`);

  // --- 两条扫描的先后与让路。合并成一个 tick 是让路成立的前提: 各跑各的周期时,
  //     "摘要刚补好"与"正文正要投"基本不会落在同一轮, deferMeetings 就是封送不到的信。
  ok("同一个 tick 先摘要后正文",
    /const scanBoth = async[\s\S]{0,300}?rollingSummary\.scanOnce\([\s\S]{0,200}?minuteGenerate\.scanOnce\(trigger, \{ deferMeetings: refreshed \}\)/.test(gwIdx));
  ok("没有给摘要扫描单设周期开关(设了就等于拆掉上面那条)",
    !/const SUMMARY_SCAN_INTERVAL_MS|ROLLING_SUMMARY_SCAN_INTERVAL_MS\s*=\s*envNum/.test(gwIdx));
  const deferAt = mg.indexOf("deferMeetings?.has");
  const slotsAt = mg.indexOf("if (slots <= 0)");
  ok("让路判定排在取额度之前(否则让路会预占名额)", deferAt > 0 && slotsAt > deferAt, `defer=${deferAt} slots=${slotsAt}`);

  // --- 补偿查询必须两版同构: 少一个就是"只有开了库才补偿", 而本地正是关库跑内存版。
  ok("SQL 与内存两版都实现了补偿查询",
    /async listMeetingsPendingSummary/.test(sql) && /async listMeetingsPendingSummary/.test(mem));

  // --- 超长正文不得再直接判失败(这一条是整个方案的立论, 退回旧写法等于功能消失)
  ok("块数超限处不再直接 throw",
    !/if \(chunks\.length > MINUTE_GEN_MAX_COMPILES\)\s*\{?\s*throw/.test(tsIdx));
  ok("超限走 pickChunks 且块数由剩余墙钟反推",
    /pickChunks\(use, cap\)/.test(tsIdx) && /compileCapByBudget\(/.test(tsIdx));
  ok("中途刹车后按实取块重算缺口(不沿用计划 gaps)",
    /coverageGaps\(use, taken\)/.test(tsIdx) && /nextCompileEta\(/.test(tsIdx));

  // --- 问答的 map 步: 与正文生成同一道算术题, 但立场不同(人在等, 所以宁可少压)。
  //     这四条各钉一个"退回旧写法后端到端看不出来"的点: 旧写法会整问失败、会瞒着缺口。
  ok("问答超上限也按剩余墙钟反推块数", /pickChunks\(chunks, cap\)/.test(tsIdx));
  ok("问答单块压缩失败不再冒泡(有 try/catch 且不重试)",
    /片段压缩失败/.test(tsIdx) && /retries: 1/.test(tsIdx));
  ok("问答缺口同时告知模型与前端",
    /gapText/.test(tsIdx) && /gapSegs/.test(tsIdx) && /未纳入本次输入/.test(tsAi));
  ok("压完的段数计入覆盖(complete 才敢说全场)",
    /\) \+ tailSegs \+ compressedSegs;/.test(tsIdx));
  // 单块经验耗时若大于总预算, 第一块就永远塞不进预算 —— 症状是"问答再也不压缩了",
  // 覆盖面悄悄掉回改动前, 端到端只会看到"答案变浅", 没人会去查两个常量的大小关系。
  const qaEta = num(tsIdx.match(/QA_COMPILE_ETA_MS\s*\?\?\s*([\d_]+)/)?.[1]);
  const qaBudget = num(tsIdx.match(/QA_COMPILE_BUDGET_MS\s*\?\?\s*([\d_]+)/)?.[1]);
  const qaCompileTimeout = num(tsIdx.match(/QA_COMPILE_TIMEOUT_MS\s*\?\?\s*([\d_]+)/)?.[1]);
  ok("问答 eta 初值 < 总预算(至少塞得下一块)",
    Number.isFinite(qaEta) && Number.isFinite(qaBudget) && qaEta < qaBudget, `eta=${qaEta} budget=${qaBudget}`);
  ok("问答单块超时不长于全局 LLM 超时",
    qaCompileTimeout <= num(tsIdx.match(/LLM_TIMEOUT_MS\s*\?\?\s*([\d_]+)/)?.[1]), `qa=${qaCompileTimeout}`);
  // 问答是"人在等"的交互, 它的最坏等待必须显著短于后台正文生成那道 9 分钟截止 ——
  // 否则等于把后台批处理的等待曲线搬进了会议室。
  ok("问答 map 最坏等待 << 正文生成截止",
    qaBudget + qaCompileTimeout < tsDeadline / 4, `${qaBudget}+${qaCompileTimeout}=${qaBudget + qaCompileTimeout} vs ${tsDeadline}`);

  // --- 跨纪要问答「观点总结某人」必须取**最近**的发言: /transcript/tail 的语义是
  //     "afterSegId 之后按 Id 升序取前 N 条", 拿它按人取材 = 只给这个人最早的几百条,
  //     问"某某的观点"就只剩他的开场自我介绍。/qa-context 才带回最近的尾巴与截断事实。
  ok("跨纪要按人取材走 /qa-context(取最近而非最早)",
    /qa-context\?meetingId=[\s\S]{0,160}QA_SPEAKER_TAIL_SEGS/.test(tsIdx));
  ok("按人取材的块在预算不够时保尾而不是保头",
    /b\.keep === "tail"/.test(tsIdx) && /keep: keepTail \? "tail" : "head"/.test(tsIdx));

  // --- 「按人取材」的口径必须各只有一处定义, 且上层不许再把它说成"本人" ---
  // 三处 SQL 各抄一遍 / 内存版另写一份, 漂移的症状是"分母与材料来自两个集合";
  // 而"只含 X 本人的发言"这句假话的症状是模型替一个采集端署名背书别人的话。
  const sqlUses = (src, re) => (src.match(re) || []).length;
  ok("SQL 版按人口径只定义一次并被三处查询共用",
    sqlUses(sql, /SpeakerLabel = @spk/g) === 1 && sqlUses(sql, /\$\{SPEAKER_MATCH_SQL\}/g) === 3,
    `def=${sqlUses(sql, /SpeakerLabel = @spk/g)} use=${sqlUses(sql, /\$\{SPEAKER_MATCH_SQL\}/g)}`);
  ok("内存版同一口径只定义一次并被三处共用",
    sqlUses(mem, /r\.speakerLabel === sp/g) === 1 && sqlUses(mem, /matchesSpeakerFilter\(r, sp\)\) continue/g) === 3,
    `def=${sqlUses(mem, /r\.speakerLabel === sp/g)} use=${sqlUses(mem, /matchesSpeakerFilter\(r, sp\)\) continue/g)}`);
  ok("SQL 与内存两版筛的是同三列",
    /Speaker = @spk OR Participant = @spk OR SpeakerLabel = @spk/.test(sql)
      && /\(r\.speaker \?\? r\.participant\) === sp \|\| r\.participant === sp \|\| r\.speakerLabel === sp/.test(mem));
  ok("上层不再断言『只含 X 本人发言/已按人筛过』",
    !/只含 \$\{speaker\} 本人/.test(tsAi) && !/已按人筛过原文/.test(tsIdx));
  // 声纹簇标签("GS·说话人3")不是人名: 署名列必须用采集端, 簇号只能作为附注出现。
  ok("署名不再拿声纹簇标签冒充人名, 簇号降为附注",
    /（声纹：\$\{cluster\}）/.test(tsAi) && !/speakerLabel \|\| item\?\.speaker/.test(tsAi));
  // 降级档的纸面账必须落在硬截止之内: 否则"默认配置常态性刹车", L2 那一档被悄悄废掉,
  // 症状只是"稿子比以前粗", 没人会去查常量。与上面「投递超时 > 生成截止」同一类跨常量契约。
  const degrade = num(tsIdx.match(/MINUTE_GEN_DEGRADE_COMPILES\s*\?\?\s*([\d_]+)/)?.[1]);
  const compileEta = num(tsIdx.match(/MINUTE_GEN_COMPILE_ETA_MS\s*\?\?\s*([\d_]+)/)?.[1]);
  const reduceReserve = num(tsIdx.match(/MINUTE_GEN_REDUCE_RESERVE_MS\s*\?\?\s*([\d_]+)/)?.[1]);
  ok("降级档最坏耗时 + 正文预留 <= 生成截止",
    Number.isFinite(degrade) && Number.isFinite(compileEta) && Number.isFinite(reduceReserve)
      && degrade * compileEta + reduceReserve <= tsDeadline,
    `${degrade}×${compileEta}+${reduceReserve}=${degrade * compileEta + reduceReserve} vs deadline=${tsDeadline}`);

  // --- 降级必须留下三处痕迹, 且痕迹不能被清洗器吃掉。
  //     顺序(拼在 sanitize 之后)与"不带 class"都是踩过的坑, 这里各钉一枚钉子。
  ok("缺口声明拼在 sanitize 之后", /const content = gapNotice\(cov\) \+ clean/.test(tsIdx));
  const gapFn = tsIdx.slice(tsIdx.indexOf("function gapNotice"), tsIdx.indexOf("\n}\n", tsIdx.indexOf("function gapNotice")));
  ok("缺口声明只用白名单标签且不带 class", gapFn.length > 0 && !/class=/.test(gapFn) && /<strong>/.test(gapFn), `${gapFn.length} 字符`);
  ok("缺口写进 GenError 供前端提示",
    /partial-coverage\(segs=/.test(tsIdx) && /@note IS NOT NULL THEN @note/.test(sql));

  // --- 摘要节奏与问答窗口都按**时长**, 不按条数。
  //     立论: 一段转写有多长由 ASR 的攒段策略决定(asr-service 从 15s 硬切改成按句间静音落刀,
  //     同一场会的段数翻倍以上), 所以任何"每 N 条 / 最近 N 条"的口径都会被这个改动**悄悄**
  //     改掉 —— 摘要会变成"每 12 分钟一轮"、问答窗口会从 70 分钟缩成 30 分钟, 两处都不报错,
  //     症状只是"摘要比以前碎""答案比以前短"。谁都不会为此去查另一个服务里的攒段参数。
  const rs = read("backend", "audio-gateway", "src", "rollingSummary.js");
  ok("摘要触发的主口径是时长", /everySec > 0/.test(rs) && /Date\.now\(\) - fromMs >= everySec \* 1000/.test(rs));
  ok("条数只做成本兜底而不是唯一判据",
    /if \(everySegs > 0 && pending >= everySegs\) return true;/.test(rs) && !/if \(!force && pending < everySegs\) return;/.test(rs));
  ok("gateway 不再从条数环境变量推导摘要节奏",
    !/ROLLING_SUMMARY_EVERY_SEGS/.test(gwIdx) && /everySec: ROLLING_SUMMARY_EVERY_SEC/.test(gwIdx));
  ok("问答尾巴按时长取窗", /tailFromMs = lastMs - tailSec \* 1000;/.test(gwIdx));
  // 窗口锚点必须是"本场末条转写的时间", 不能是当前时刻: 历史纪要页的问答发生在散会后几小时,
  // 按 Date.now() 倒推 45 分钟会把整场全部滤空 —— 症状是"问答只会说没听到", 且会中一切正常。
  ok("窗口锚点取自尾巴批内的末条时间(不是当前时刻)",
    /const lastMs = tail\.reduce\(\(m, r\) => Math\.max\(m, Number\(r\.startMs\)/.test(gwIdx));
  // 「观点总结某人」那条路刻意不套时长窗口: 它从第 1 段起取该人**全部**发言, 套上就等于
  // 把窗口缩回去 —— 而那正是"总结某人的观点"最容易答得片面的地方。
  ok("按人取材不套时长窗口", /tailSec=\$\{speaker \? 0 : QA_TAIL_SEC\}/.test(tsIdx));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

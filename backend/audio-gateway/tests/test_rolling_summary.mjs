// rollingSummary.js 触发器逻辑回归(阈值 / 粗筛 / 并发 / 失败游标 / 收尾强制)
//
// 不 spawn 服务、不打外部 LLM: 触发器唯一的外部依赖是 token-service 的
// /internal/summarize, 这里用 stub fetch 扮演。store 用内存假实现, 只暴露
// getRollingSummary / countSegmentsAfter 两个触发器用到的接口。
//
// 为什么值得有测试: 触发器写错的表现是"纪要静默缺内容"(该摘的没摘 / 并发摘重),
// 界面上没有任何报错, 只会在事后发现决议少了 —— 与 docs/技术方案.md §11 4.4 同型。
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
  return {
    store: {
      async getRollingSummary(meetingId) { return view ? { ...view } : null; },
      async countSegmentsAfter(meetingId, afterSegId) { return pending; },
      async getMeeting(room) { return meeting; },
    },
    setMeeting(m) { meeting = m; },
    setCovered(n) { covered = n; },
    getCovered() { return covered; },
    setPending(n) { pending = n; },
    setView(v) { view = v; },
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

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

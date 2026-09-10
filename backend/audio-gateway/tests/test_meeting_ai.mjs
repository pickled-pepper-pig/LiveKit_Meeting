// Phase 4 块2/3 - AI 纪要(决策/待办/标题)落库与读写
//
// 覆盖三层:
//   1. normAiItems        : 入参归一(LLM 输出不可信, 空项丢弃/超长截断/status 收敛)
//   2. MemoryTranscriptStore.saveMeetingAi / getMeetingAi (DB_ENABLED=false)
//   3. SqlServerTranscriptStore 同构实现(真实 SQL Server; 库不可达则整段 SKIP)
//   4. gateway HTTP 路由    : POST/GET /meeting/:id/ai (状态码 200/400/404/405)
//
// 关键语义(两个 store 实现必须一致):
//   - 覆盖式重写: 同一场重复生成不产生重复行
//   - title 只在原值为 NULL 时写入(人工改过的标题不被 AI 覆盖)
//   - 传空数组 = 明确清空; 不传该字段 = 不动该字段
//   - 场次不存在 -> error + ok=false(路由映射 404)
//
// 隔离: 独立 spawn gateway(DB_ENABLED=false 不碰生产库, ASR 关闭);
//       SQL 段用一次性房间名 ai-verify-<ts>, 不污染既有会议数据。
//
// 用法: node tests/test_meeting_ai.mjs
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { WebSocket as RawWebSocket } from "ws";
import { MemoryTranscriptStore, normAiItems } from "../src/persistence/transcriptStore.js";
import { SqlServerTranscriptStore } from "../src/persistence/sqlServerStore.js";
// gateway(:18882) 已启用内部鉴权: WS 握手加 header, fetch 自动带 token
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
setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 90000);

const SRC = new URL("..", import.meta.url).pathname;
const GW_PORT = 18082;
markInternalPort(GW_PORT);
const GW_HTTP = `http://127.0.0.1:${GW_PORT}`;
const GW_WS = `ws://127.0.0.1:${GW_PORT}/ws/audio`;

// 一次性纪要样例(中文 + 边界值, 三层复用同一份便于比对)
const AI_PAYLOAD = {
  title: "硅光项目周会",
  decisions: [
    { text: "量产测试采用 T1 方案", owner: "张三", sourceStartMs: 1725000000000 },
    { text: "   " },                       // 应丢弃
  ],
  todos: [
    { text: "输出封测排期", owner: "李四" },
    { text: "已完成的历史项", status: "done" },
  ],
};

// ---------------- 1. 入参归一 ----------------
console.log("\n== normAiItems: LLM 输出归一 ==");
ok("丢弃空正文/非对象项", normAiItems([{ text: " x " }, { text: "  " }, null, { sourceStartMs: 5 }]).length === 1);
ok("owner 空串归一为 null", normAiItems([{ text: "y", owner: "  " }])[0].owner === null);
ok("sourceStartMs 字符串数字可用", normAiItems([{ text: "y", sourceStartMs: "123" }])[0].sourceStartMs === 123);
ok("sourceStartMs 非法归一 null", normAiItems([{ text: "y", sourceStartMs: "abc" }])[0].sourceStartMs === null);
ok("超长截断到列宽(正文1024/负责人128)", (() => {
  const r = normAiItems([{ text: "a".repeat(2000), owner: "b".repeat(300) }])[0];
  return r.text.length === 1024 && r.owner.length === 128;
})());
ok("status 收敛为 open/done", (() => {
  const r = normAiItems([{ text: "t", status: "done" }, { text: "u", status: "乱填" }], { withStatus: true });
  return r[0].status === "done" && r[1].status === "open";
})());
ok("非数组入参不抛异常", normAiItems(undefined).length === 0 && normAiItems("x").length === 0);

// ---------------- 2. 内存 store ----------------
console.log("\n== MemoryTranscriptStore (DB_ENABLED=false 同构实现) ==");
{
  const s = new MemoryTranscriptStore();
  await s.appendSegment({ room: "mem-ai", participant: "p1", text: "量产测试采用 T1 方案", startMs: 1, endMs: 2 });
  const mid = (await s.getMeeting("mem-ai")).id;

  let r = await s.saveMeetingAi(mid, AI_PAYLOAD);
  ok("写入计数正确(空正文被丢弃)", r.ok && r.decisions === 1 && r.todos === 2, JSON.stringify(r));
  ok("title 首次写入生效", r.titleUpdated === true);

  let ai = await s.getMeetingAi(mid);
  ok("回读 title", ai.title === "硅光项目周会");
  ok("回读决策字段齐全", ai.decisions[0].text === "量产测试采用 T1 方案"
    && ai.decisions[0].owner === "张三" && ai.decisions[0].sourceStartMs === 1725000000000);
  ok("待办默认 status=open", ai.todos.find((t) => t.text === "输出封测排期").status === "open");
  ok("待办显式 status=done 保留", ai.todos.find((t) => t.text === "已完成的历史项").status === "done");

  r = await s.saveMeetingAi(mid, { title: "AI 想覆盖标题", decisions: [{ text: "改用 T2" }], todos: [] });
  ok("title 已存在不被覆盖", r.titleUpdated === false);
  ai = await s.getMeetingAi(mid);
  ok("重复生成=覆盖式重写(不累积)", ai.decisions.length === 1 && ai.todos.length === 0,
    `d=${ai.decisions.length} t=${ai.todos.length}`);

  await s.saveMeetingAi(mid, { title: "只动标题" });
  ai = await s.getMeetingAi(mid);
  ok("不传 decisions/todos 则不动这两类", ai.decisions.length === 1);

  ok("场次不存在 -> error 且 ok=false", (await s.saveMeetingAi(999999, { title: "x" })).error?.includes("not found"));
  ok("场次不存在读取 -> null", (await s.getMeetingAi(999999)) === null);
  ok("stats 暴露 decisions/todos", (await s.stats()).decisions === 1);

  // ---- 窄口: 人工勾选/删除(滚动摘要是周期性写入, 只有窄口能改, 见 appendMeetingAi) ----
  await s.saveMeetingAi(mid, { decisions: [{ text: "决议A" }], todos: [{ text: "待办1" }, { text: "待办2" }] });
  ai = await s.getMeetingAi(mid);
  const t1 = ai.todos.find((t) => t.text === "待办1");
  ok("窄口: 待办 status->done", (await s.updateMeetingAiItem(mid, "todos", t1.id, "status", "done")).affected === 1);
  ai = await s.getMeetingAi(mid);
  ok("窄口: status 回读 done", ai.todos.find((t) => t.id === t1.id).status === "done");
  ok("窄口: 恢复 open", (await s.updateMeetingAiItem(mid, "todos", t1.id, "status", "open")).affected === 1);
  ok("窄口: 删除待办", (await s.updateMeetingAiItem(mid, "todos", t1.id, "delete")).affected === 1);
  ok("窄口: 已删条目回读不存在", !(await s.getMeetingAi(mid)).todos.some((t) => t.id === t1.id));
  ok("窄口: 不存在的 itemId -> affected=0 不报错", (await s.updateMeetingAiItem(mid, "todos", 999999, "delete")).affected === 0);
  ok("窄口: decisions 不能改 status", (await s.updateMeetingAiItem(mid, "decisions", ai.decisions[0].id, "status", "done")).error?.includes("only todos"));
  ok("窄口: 非法 op -> error", (await s.updateMeetingAiItem(mid, "todos", 1, "bogus")).error?.includes("op must be"));
  ok("窄口: 非法 kind -> error", (await s.updateMeetingAiItem(mid, "xxx", 1, "delete")).error?.includes("kind must be"));
}

// ---------------- 3. SQL Server store(真实库, 不可达则 SKIP) ----------------
console.log("\n== SqlServerTranscriptStore (真实 SQL Server) ==");
{
  const envFile = `${SRC}/.env`;
  const env = existsSync(envFile)
    ? Object.fromEntries(readFileSync(envFile, "utf8").split("\n").map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]))
    : {};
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
  const room = `ai-verify-${Date.now()}`;
  await store.appendSegment({ room, participant: "p1", text: "量产测试采用 T1 方案", startMs: 1, endMs: 2 });
  const m = await store.getMeeting(room);

  if (!m) {
    skip++;
    console.log("  SKIP  SQL Server 不可达(启动 mssql-dev 后重跑可覆盖本段)");
  } else {
    const mid = m.id;
    const r = await store.saveMeetingAi(mid, AI_PAYLOAD);
    ok("SQL 写入成功", r.ok && r.decisions === 1 && r.todos === 2 && r.titleUpdated, JSON.stringify(r));

    let ai = await store.getMeetingAi(mid);
    ok("SQL 回读 title", ai.title === "硅光项目周会");
    ok("SQL 中文无损", ai.decisions[0].text === "量产测试采用 T1 方案");
    ok("SQL BIGINT 时间回读为 number", typeof ai.decisions[0].sourceStartMs === "number"
      && ai.decisions[0].sourceStartMs === 1725000000000);
    ok("SQL 待办 status 落库", ai.todos.find((t) => t.text === "已完成的历史项").status === "done");

    await store.saveMeetingAi(mid, { title: "重复标题", decisions: [{ text: "改用 T2" }, { text: "追加 T3" }], todos: [] });
    ai = await store.getMeetingAi(mid);
    ok("SQL 重复生成=覆盖(无残留)", ai.decisions.length === 2 && ai.todos.length === 0, `d=${ai.decisions.length}`);
    ok("SQL title 不被覆盖", ai.title === "硅光项目周会");
    ok("SQL 场次不存在 -> 404 语义", (await store.saveMeetingAi(9999999, { title: "x" })).error?.includes("not found"));
    ok("SQL stats 含 decisions/todos", Number.isFinite((await store.stats()).decisions));

    // ---- SQL 窄口: 人工勾选/删除(与内存实现同构) ----
    await store.saveMeetingAi(mid, { decisions: [{ text: "决议A" }], todos: [{ text: "待办1" }] });
    ai = await store.getMeetingAi(mid);
    const t1 = ai.todos[0];
    ok("SQL 窄口: 待办 status->done", (await store.updateMeetingAiItem(mid, "todos", t1.id, "status", "done")).affected === 1);
    ai = await store.getMeetingAi(mid);
    ok("SQL 窄口: status 回读 done", ai.todos[0].status === "done");
    ok("SQL 窄口: 恢复 open", (await store.updateMeetingAiItem(mid, "todos", t1.id, "status", "open")).affected === 1);
    ok("SQL 窄口: 删除待办", (await store.updateMeetingAiItem(mid, "todos", t1.id, "delete")).affected === 1);
    ok("SQL 窄口: 已删回读空", (await store.getMeetingAi(mid)).todos.length === 0);
    ok("SQL 窄口: 已删再删 -> affected=0", (await store.updateMeetingAiItem(mid, "todos", t1.id, "delete")).affected === 0);
    ok("SQL 窄口: decisions 不能改 status", (await store.updateMeetingAiItem(mid, "decisions", ai.decisions[0].id, "status", "done")).error?.includes("only todos"));
    ok("SQL 窄口: 非法 op -> error", (await store.updateMeetingAiItem(mid, "todos", 1, "bogus")).error?.includes("op must be"));
    ok("SQL 窄口: 非法 kind -> error", (await store.updateMeetingAiItem(mid, "xxx", 1, "delete")).error?.includes("kind must be"));
    ok("SQL 窄口: 非法 status -> error", (await store.updateMeetingAiItem(mid, "todos", 1, "status", "乱填")).error?.includes("status must be"));

    // 表结构(索引/外键)必须随幂等 DDL 建出来。
    // 4 个 = 每表两个: MeetingId 索引 + TextKey 去重索引(见 appendMeetingAi 的 NOT EXISTS)。
    const idx = await store.pool.request().query(`
      SELECT i.name FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id
      WHERE t.name IN ('${pfx}MeetingDecision','${pfx}MeetingTodo') AND i.name LIKE 'IX_%'`);
    ok("两表 MeetingId/TextKey 索引已建", idx.recordset.length === 4, idx.recordset.map((r) => r.name).join(","));
    const fk = await store.pool.request().query(`
      SELECT f.name FROM sys.foreign_keys f JOIN sys.tables t ON t.object_id = f.parent_object_id
      WHERE t.name IN ('${pfx}MeetingDecision','${pfx}MeetingTodo')`);
    ok("两表 MeetingId 外键已建", fk.recordset.length === 2, fk.recordset.map((r) => r.name).join(","));
  }
  await store.pool?.close?.().catch(() => {});
}

// ---------------- 4. gateway HTTP 路由 ----------------
console.log("\n== gateway HTTP: POST/GET /meeting/:id/ai ==");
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
  // 用真实 REGISTER 链路造一场会议(纪要必须挂在真实场次上)
  const ws = new WebSocket(GW_WS);
  await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  ws.send(JSON.stringify({ link: "A", room: "route-verify", participant: "p1", sampleRate: 16000 }));
  await sleep(600);
  const meetings = await (await fetch(`${GW_HTTP}/meetings`)).json();
  const mid = meetings.meetings.find((x) => x.roomName === "route-verify")?.id;
  ok("REGISTER 产生的场次可挂纪要", mid > 0, `mid=${mid}`);

  const post = (id, body) => fetch(`${GW_HTTP}/meeting/${id}/ai`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  let r = await post(mid, AI_PAYLOAD);
  let j = await r.json();
  ok("POST 200 + 计数正确", r.status === 200 && j.ok && j.decisions === 1 && j.todos === 2, `${r.status} ${JSON.stringify(j)}`);

  r = await fetch(`${GW_HTTP}/meeting/${mid}/ai`);
  j = await r.json();
  ok("GET 200 回读结构完整", r.status === 200 && j.title === "硅光项目周会"
    && j.roomName === "route-verify" && j.decisions[0].owner === "张三"
    && j.todos.every((t) => "status" in t), JSON.stringify(j).slice(0, 120));

  r = await post(mid, { title: "覆盖测试", decisions: [{ text: "改用 T2" }], todos: [] });
  j = await r.json();
  ok("重复 POST 覆盖不累积", j.titleUpdated === false && j.decisions === 1);
  j = await (await fetch(`${GW_HTTP}/meeting/${mid}/ai`)).json();
  ok("覆盖后只剩新决策且 title 未变", j.decisions.length === 1 && j.decisions[0].text === "改用 T2"
    && j.title === "硅光项目周会");

  ok("空 payload -> 400", (await post(mid, {})).status === 400);
  ok("非法 JSON -> 400", (await fetch(`${GW_HTTP}/meeting/${mid}/ai`, { method: "POST", body: "{坏" })).status === 400);
  ok("场次不存在 -> 404", (await post(999999, { title: "x" })).status === 404);
  ok("GET 场次不存在 -> 404", (await fetch(`${GW_HTTP}/meeting/999999/ai`)).status === 404);
  ok("非 GET/POST -> 405", (await fetch(`${GW_HTTP}/meeting/${mid}/ai`, { method: "DELETE" })).status === 405);
  ok("超长标题截断不报错", (await post(mid, { title: "x".repeat(5000) })).status === 200);

  // ---- gateway 窄口: PUT /meeting/:id/ai/:kind/:itemId(人工勾选/删除) ----
  await post(mid, { decisions: [{ text: "决议A" }], todos: [{ text: "待办1" }] });
  j = await (await fetch(`${GW_HTTP}/meeting/${mid}/ai`)).json();
  const todoId = j.todos[0].id;
  const decId = j.decisions[0].id;
  const put = (id, kind, itemId, body) => fetch(`${GW_HTTP}/meeting/${id}/ai/${kind}/${itemId}`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  ok("PUT 窄口: 待办 done -> 200", (await put(mid, "todos", todoId, { op: "status", status: "done" })).status === 200);
  j = await (await fetch(`${GW_HTTP}/meeting/${mid}/ai`)).json();
  ok("PUT 窄口: 回读 done", j.todos[0].status === "done");
  ok("PUT 窄口: 删除 -> 200", (await put(mid, "todos", todoId, { op: "delete" })).status === 200);
  ok("PUT 窄口: 已删再删 -> 404", (await put(mid, "todos", todoId, { op: "delete" })).status === 404);
  ok("PUT 窄口: decisions 改 status -> 400", (await put(mid, "decisions", decId, { op: "status", status: "done" })).status === 400);
  ok("PUT 窄口: 非法 op -> 400", (await put(mid, "todos", todoId, { op: "bogus" })).status === 400);
  ok("PUT 窄口: 非 PUT -> 405", (await fetch(`${GW_HTTP}/meeting/${mid}/ai/todos/${todoId}`, { method: "GET" })).status === 405);

  const st = await (await fetch(`${GW_HTTP}/stats`)).json();
  ok("/stats 暴露 decisions/todos", typeof st.store.decisions === "number" && typeof st.store.todos === "number");
  ws.close();
} catch (e) {
  fail++;
  console.log(`  FAIL  gateway 路由段异常 — ${e.message}`);
} finally {
  stopGw();
}

console.log(`\n结果: ${pass} passed, ${fail} failed${skip ? `, ${skip} skipped` : ""}`);
process.exit(fail ? 1 : 0);

/**
 * 会中问答 map 步(把装不进窗口的更早原文压成笔记)的降级行为 —— 端到端, 不起真网关、不出网。
 *
 * 要钉住的四件事:
 *   A 全部压完 -> 覆盖必须算**满**。从前 coveredSegs 漏算 compressedSegs, 于是"全压完了"的
 *     一次问答永远标着"未覆盖全场"; 一个天天说谎的警告和一个从不说话的警告一样没用。
 *   B 网关变慢 -> 墙钟只够压两块就当场刹车, 但**答案照常出**, 且没跑完的块进缺口声明。
 *   C 压缩全部失败(网关 5xx) -> **绝不能整问失败**。摘要+尾巴本可以答出七成, 而一次抖动
 *     曾把七成一起抹掉(流刚开了头就 sseAbort, 用户盯着空答案)。
 *   D/E 块数超上限采样 / 取数上限留洞 -> 缺口区间必须报出来, 且**条数互补**。
 *
 * 核心不变式(每个场景都断一次): coveredSegs + gapSegs === totalSegs。
 * 它说的就是这次改动的全部立场 —— 看过的 + 明说没看的 = 全场, 一分不许含糊。
 *
 * 为什么不用真 LLM: 判据是"单块耗时 × 块数 vs 剩余墙钟"与"失败块数", 都需要**可控的**
 * 延迟与状态码才能稳定复现。假网关按脚本设的毫秒数睡, 或直接回 500。
 *
 * 用法: node backend/token-service/tests/test_qa_map_degrade.mjs
 * 依赖: 无(不需要数据库, .env 里的密钥全部在本文件里覆盖)
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICE_DIR = path.join(HERE, "..");

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const INTERNAL_TOKEN = "qa-degrade-internal-token";
const MEETING_ID = 999101;
const TOTAL_SEGS = 200;
const TAIL_KEEP = 5;             // 尾巴只给最新 5 条 -> 其余 195 段必须走压缩
const BASE = 1792568400000;

/** 每条 ~40 字符(含 formatLine 前缀), 配合 LLM_CHUNK_CHARS=1500 -> 195 段约切成 6 块 */
const SEGS = Array.from({ length: TOTAL_SEGS }, (_, i) => ({
  id: i + 1,
  speaker: String(i % 3),
  participant: `P${(i % 3) + 1}`,
  speakerLabel: null,
  text: `第${i}句：关于排期、验收标准与责任人分工的讨论内容。`,
  startMs: BASE + i * 8000,
  endMs: BASE + i * 8000 + 6000,
  link: "A",
}));

// ---------------- 假 gateway ----------------
/** 取"被丢掉的最旧 N 条"时故意只回这么多条(=0 表示如实回全), 用来造"取数上限留下的洞" */
let shortFetch = 0;
const gw = createServer((req, res) => {
  const u = new URL(req.url, "http://gw");
  const p = u.pathname;
  const json = (obj) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (p === "/qa-context") {
    return json({
      meetingId: MEETING_ID,
      room: "STUB-QA",
      speaker: null,
      totalSegs: TOTAL_SEGS,
      coveredToSegId: 0,
      summaries: [],
      firstSegMs: SEGS[0].startMs,
      // tailTotal = 游标之后的全部条数(此处游标为 0 即整场); 尾巴只给了最新 TAIL_KEEP 条
      tailTotal: TOTAL_SEGS,
      tailDropped: TOTAL_SEGS - TAIL_KEEP,
      tail: SEGS.slice(TOTAL_SEGS - TAIL_KEEP),
      startedAt: new Date(BASE).toISOString(),
      endedAt: new Date(BASE + 3600_000).toISOString(),
      participantCount: 3,
    });
  }
  if (p === "/transcript/tail") {
    const want = Number(u.searchParams.get("limit")) || 0;
    const n = shortFetch > 0 ? Math.min(shortFetch, want) : want;
    return json({ meetingId: MEETING_ID, afterSegId: 0, count: n, segments: SEGS.slice(0, n) });
  }
  return json({ ok: true });
});

// ---------------- 假 LLM 网关 ----------------
let mapDelayMs = 10;
let mapFails = false;
const llm = { map: 0, qa: 0, lastQaPrompt: "" };
const llmServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    const body = JSON.parse(raw || "{}");
    const system = String(body.messages?.[0]?.content ?? "");
    const user = String(body.messages?.[1]?.content ?? "");
    // map(压缩)走非流式, 最终答案走 stream:true —— 与真实调用形态一致
    if (body.stream) {
      llm.qa += 1;
      llm.lastQaPrompt = user;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "排期定在 11 月，验收标准待补。" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    const isMap = system.includes("会议记录压缩器");
    if (isMap) {
      llm.map += 1;
      if (mapFails) {
        res.writeHead(500, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "stub gateway down" }));
      }
      await sleep(mapDelayMs);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: isMap ? "- 排期定在 11 月\n- 验收标准待补" : "stub" } }],
    }));
  });
});

const once = (s, ev) => new Promise((r) => s.once(ev, r));
const listen = async (s) => { s.listen(0, "127.0.0.1"); await once(s, "listening"); return s.address().port; };

/** 发一次会中问答(流式), 把 SSE 拆成正文 + 收尾 chunk 的 coverage + error 事件 */
const askQa = async (port) => {
  const r = await fetch(`http://127.0.0.1:${port}/api/qa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": INTERNAL_TOKEN },
    body: JSON.stringify({ question: "排期定在什么时候？", room: "STUB-QA", meetingId: String(MEETING_ID), stream: true, persist: false }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await r.text();
  let answer = "";
  let coverage = null;
  let errored = false;
  for (const block of text.split("\n\n")) {
    for (const line of block.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let ev = null;
      try { ev = JSON.parse(payload); } catch { continue; }
      if (ev?.error) errored = true;
      const delta = ev?.choices?.[0]?.delta?.content;
      if (typeof delta === "string") answer += delta;
      if (ev?.coverage) coverage = ev.coverage;
    }
  }
  return { status: r.status, answer, coverage, errored };
};

const tsLog = [];
let child = null;
const startChild = async (ports, extraEnv) => {
  const env = {
    ...process.env,
    TOKEN_SERVICE_PORT: String(ports.ts),
    GATEWAY_HTTP: `http://127.0.0.1:${ports.gw}`,
    LLM_BASE_URL: `http://127.0.0.1:${ports.llm}/v1`,
    LLM_API_KEY: "test-key", LLM_MODEL: "test-model", LLM_PROXY_URL: "",
    INTERNAL_TOKEN,
    // 尾巴预算大到能装进给的全部 5 条 -> missingSegs 恒为 195, 压缩步必然触发
    LLM_MAX_INPUT_CHARS: "20000", LLM_CHUNK_CHARS: "1500",
    QA_TAIL_SEGS: "5",
    // 单块超时给足(失败用 500 造, 不是用超时造的)。LLM_RETRIES 刻意留生产的 2:
    // 这样"压缩单块不重试"才有可证的差别 —— 重试的话 C 场景的 map 次数会翻倍。
    QA_COMPILE_TIMEOUT_MS: "1500", LLM_TIMEOUT_MS: "5000", LLM_RETRIES: "2",
    ...extraEnv,
  };
  child = spawn(process.execPath, ["src/index.js"], { cwd: SERVICE_DIR, env });
  child.stdout.on("data", (d) => tsLog.push(String(d)));
  child.stderr.on("data", (d) => tsLog.push(String(d)));
  for (let i = 0; i < 60; i++) {
    const r = await fetch(`http://127.0.0.1:${ports.ts}/health`).catch(() => null);
    if (r?.status === 200) return;
    await sleep(200);
  }
  throw new Error(`token-service 未起来:\n${tsLog.join("")}`);
};
const stopChild = async () => {
  if (child) { child.kill("SIGKILL"); child = null; await sleep(250); }
};

/** 覆盖与缺口互补: 看过的 + 明说没看的 = 全场 */
const complementary = (cov) => cov && cov.coveredSegs + (cov.gapSegs || 0) === cov.totalSegs;

/** 现场日志里的"待压 N 块 → 实压 M 块"; 没有缺口时服务端不打这一行(回 null) */
const parseDegrade = (log) => {
  const m = /待压 (\d+) 块 → 实压 (\d+) 块/.exec(log);
  return m ? { planned: Number(m[1]), done: Number(m[2]) } : null;
};

try {
  const ports = { gw: await listen(gw), llm: await listen(llmServer) };
  ports.ts = 18995 + (process.pid % 20);

  // ===== 子进程 1: 块数上限放到不会触发采样, 只让墙钟与失败说话 =====
  await startChild(ports, {
    QA_MAX_COMPILES: "99",
    QA_COMPILE_BUDGET_MS: "2000",
    QA_COMPILE_ETA_MS: "100",
  });

  console.log("\n== A 全部压完: 覆盖必须算满, 不该喊未覆盖全场 ==");
  mapDelayMs = 10; mapFails = false; shortFetch = 0;
  {
    const before = llm.map;
    const { answer, coverage, errored } = await askQa(ports.ts);
    ok("答案正常流出", !errored && answer.includes("排期定在 11 月"), answer.slice(0, 40));
    ok("195 段全部压成笔记", llm.map - before >= 5, `map=${llm.map - before}`);
    ok("压完的段数计入覆盖(complete=true)", coverage?.complete === true, JSON.stringify(coverage));
    ok("complete 时没有缺口", coverage?.gapText === "" && !coverage?.gapSegs, `gapSegs=${coverage?.gapSegs}`);
    ok("条数互补", complementary(coverage), `covered=${coverage?.coveredSegs} gap=${coverage?.gapSegs} total=${coverage?.totalSegs}`);
    // 全覆盖时也不许说"均为转写原文": 里面有一大半是我们压出来的笔记, 模型据此会当逐字引用
    ok("发给模型的构成里区分了压缩笔记与原文", /压缩记录/.test(llm.lastQaPrompt) && /转写原文/.test(llm.lastQaPrompt));
    ok("全覆盖时不播报缺口", !/未纳入本次输入/.test(llm.lastQaPrompt));
  }

  console.log("\n== B 网关变慢: 中途刹车, 但答案必须照常出 ==");
  mapDelayMs = 700; mapFails = false; shortFetch = 0;
  {
    const before = llm.map;
    const logAt = tsLog.length;
    const { answer, coverage, errored } = await askQa(ports.ts);
    const maps = llm.map - before;
    const log = tsLog.slice(logAt).join("");
    // 预算 2000ms、初值 eta 100ms(计划开 20 块=全部 6 块) → 压完第 2 块时实测 eta=700ms,
    // 剩余 600ms 塞不下下一块 → 刹车。所以这里既不是"块数上限"也不是"失败", 只有墙钟。
    ok("压了两块就主动刹车", maps === 2 && coverage?.compiledChunks === 2, `map=${maps} chunks=${coverage?.compiledChunks}`);
    ok("刹车后答案照常出(而不是整问失败)", !errored && answer.length > 0, answer.slice(0, 40));
    ok("覆盖不全被如实标注", coverage?.complete === false, JSON.stringify(coverage));
    ok("没跑完的块进了缺口区间", /-/.test(coverage?.gapText ?? ""), coverage?.gapText);
    ok("现场日志说明是墙钟刹车", /墙钟刹车/.test(log));
    ok("缺口条数正好是被跳过的那些块", parseDegrade(log)?.done === 2, log.split("\n").find((l) => /待压/.test(l))?.trim());
    ok("发给模型的提示词显式说出缺失区间", /未纳入本次输入/.test(llm.lastQaPrompt));
    ok("提示词不再承诺区间是连续的", !/覆盖自 .* 起的发言/.test(llm.lastQaPrompt));
    ok("条数互补", complementary(coverage), `covered=${coverage?.coveredSegs} gap=${coverage?.gapSegs} total=${coverage?.totalSegs}`);
  }

  console.log("\n== C 压缩全部失败: 绝不能把整问答死 ==");
  mapDelayMs = 0; mapFails = true; shortFetch = 0;
  {
    const before = llm.map;
    const logAt = tsLog.length;
    const { answer, coverage, errored } = await askQa(ports.ts);
    const maps = llm.map - before;
    const degrade = parseDegrade(tsLog.slice(logAt).join(""));
    ok("每块只试一次就认了(压缩不带重试)", maps === degrade?.planned && maps >= 5, `map=${maps} 待压=${degrade?.planned}`);
    ok("答案仍然产出(摘要+尾巴够用)", !errored && answer.includes("排期"), answer.slice(0, 40));
    ok("一段笔记都没压成", coverage?.compiledChunks === 0, `chunks=${coverage?.compiledChunks}`);
    ok("全部待压段都算成缺口", coverage?.gapSegs === TOTAL_SEGS - TAIL_KEEP, `gapSegs=${coverage?.gapSegs}`);
    ok("现场日志逐块记下失败原因", /片段压缩失败/.test(tsLog.slice(logAt).join("")));
    ok("条数互补", complementary(coverage), `covered=${coverage?.coveredSegs} gap=${coverage?.gapSegs} total=${coverage?.totalSegs}`);
  }
  await stopChild();

  // ===== 子进程 2: 块数上限先于墙钟生效(采样降级) =====
  await startChild(ports, {
    QA_MAX_COMPILES: "4",
    QA_COMPILE_BUDGET_MS: "20000",
    QA_COMPILE_ETA_MS: "100",
  });

  console.log("\n== D 块数超上限: 均匀采样, 缺口来自计划而非墙钟 ==");
  mapDelayMs = 10; mapFails = false; shortFetch = 0;
  {
    const logAt = tsLog.length;
    const before = llm.map;
    const { coverage, errored } = await askQa(ports.ts);
    ok("只压了上限 4 块", llm.map - before === 4, `map=${llm.map - before}`);
    ok("答案照常出", !errored && coverage?.complete === false, JSON.stringify(coverage));
    ok("未采样的块报成多个区间", (coverage?.gapText ?? "").split("、").length >= 2, coverage?.gapText);
    ok("不该被误标成墙钟问题", !/墙钟刹车/.test(tsLog.slice(logAt).join("")));
    ok("条数互补", complementary(coverage), `covered=${coverage?.coveredSegs} gap=${coverage?.gapSegs} total=${coverage?.totalSegs}`);
  }

  console.log("\n== E 取数上限留洞: 不在任何块里的那一段也要有交代 ==");
  mapDelayMs = 10; mapFails = false; shortFetch = 100;
  {
    // 只取回 100 段(切成约 3 块, 少于上限 4 → 采样本身不产生缺口), 于是缺的唯一一截
    // 就是"该取而没取回"的那 95 段 —— 它不属于任何块, coverageGaps 看不见它,
    // 只能由 missingSegs - dropped.length 补上。这一条断言的就是那个补偿本身。
    const { coverage } = await askQa(ports.ts);
    ok("少取回的那截被单独记成缺口", coverage?.gapSegs === TOTAL_SEGS - TAIL_KEEP - 100, `gapSegs=${coverage?.gapSegs}`);
    ok("条数互补(取回的与没取回的各归各位)", complementary(coverage),
      `covered=${coverage?.coveredSegs} gap=${coverage?.gapSegs} total=${coverage?.totalSegs}`);
    ok("缺口区间仍报得出时刻", /-/.test(coverage?.gapText ?? ""), coverage?.gapText);
  }
  shortFetch = 0;
} finally {
  await stopChild();
  gw.close();
  llmServer.close();
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

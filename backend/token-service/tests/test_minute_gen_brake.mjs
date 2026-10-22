/**
 * 超长正文降级档的**墙钟**行为(端到端, 不起真网关、不出网)。
 *
 * 要钉住的三件事(都是"1000 轮会议"那条路径上会真出事的地方):
 *   A 正常时长: 块数没被墙钟砍, 全部压完 -> 不声明缺口(GenError 里没有 partial-coverage)。
 *   B 网关变慢: 计划取 5 块(未超上限, 按 pickChunks 的口径是"全覆盖、无缺口"), 但压到第 2 块
 *     发现剩余时间不够再压一块 -> 当场刹车。**此时缺口必须被重算出来**: sel.gaps 是空的,
 *     沿用它的表现是"一篇只用了 2/5 块的稿子标着完整" —— 这正是本仓库一路在消灭的静默失忆,
 *     也是 coverageGaps 存在的唯一理由。
 *   C 块数超上限: 走均匀采样降级(缺口来自计划), 且**不该**被标成 clock-brake —— 两种缺口的
 *     处置动作完全不同(前者调预算, 后者调截止时间)。
 *
 * 为什么不用真 LLM: 这一档的判据是"单块耗时 × 块数 vs 剩余墙钟", 需要**可控的**耗时才能稳定
 * 复现刹车。假 LLM 网关按调用类型给延迟: 压缩(map)按脚本设的毫秒数睡, 整篇正文(reduce)立刻返回。
 *
 * 用法: node backend/token-service/tests/test_minute_gen_brake.mjs
 * 依赖: 无(不需要数据库, 也不需要 .env 里的任何密钥 —— 全部相关变量都在本文件里覆盖)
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

const INTERNAL_TOKEN = "brake-test-internal-token";
const BASE = 1792568400000;
const MEETINGS = {
  // 小超长会(A/B 用, 压完约 6 块: 墙钟计划全部取用)与大超长会(C 用, 十几块: 块数上限先砍掉一批)
  "BRAKE-SMALL": { meetingId: 999001, segs: 200 },
  "BRAKE-HUGE": { meetingId: 999002, segs: 600 },
};
const codeOf = (mid) => Object.keys(MEETINGS).find((c) => MEETINGS[c].meetingId === mid);

/** 每条 ~135 字符(含 formatLine 的前缀), 配合 LLM_CHUNK_CHARS=1500 -> 每块约 11 条 */
const mkSegments = (n) => Array.from({ length: n }, (_, i) => ({
  id: i + 1,
  speaker: String(i % 3),
  participant: `P${(i % 3) + 1}`,
  speakerLabel: null,
  text: `第${i}句：关于排期、验收标准与责任人分工的讨论内容。`,
  startMs: BASE + i * 8000,
  endMs: BASE + i * 8000 + 6000,
  link: "A",
}));

// ---------------- 假 gateway: 记录 gen-result, 其余返回生成流程要的形状 ----------------
const writes = []; // { code, body }
const gw = createServer((req, res) => {
  const u = new URL(req.url, "http://gw");
  const p = u.pathname;
  const json = (obj) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    if (/^\/minute\/[^/]+\/gen-claim$/.test(p)) {
      const code = decodeURIComponent(p.split("/")[2]);
      return json({ ok: true, claimed: true, code, meetingId: MEETINGS[code]?.meetingId ?? 999001, currentStatus: "running" });
    }
    if (/^\/minute\/[^/]+\/gen-result$/.test(p)) {
      writes.push({ code: decodeURIComponent(p.split("/")[2]), body });
      return json({ ok: true, applied: true, genStatus: "ready" });
    }
    if (/^\/minute\/[^/]+\/merge-attendees$/.test(p) || (p.startsWith("/minute/") && req.method === "PUT")) {
      return json({ ok: true });
    }
    if (p.startsWith("/minute/")) {
      return json({
        code: decodeURIComponent(p.split("/")[2]), title: "墙钟刹车测试会", roomName: "STUB-BRAKE",
        startedAt: new Date(BASE).toISOString(), endedAt: new Date(BASE + 3600_000).toISOString(),
        host: "测试", attendees: [], background: null,
      });
    }
    if (p === "/transcript") {
      const mid = Number(u.searchParams.get("meetingId"));
      return json({ segments: mkSegments(MEETINGS[codeOf(mid)]?.segs ?? 60) });
    }
    if (/^\/meeting\/\d+\/ai$/.test(p)) return json({ decisions: [], todos: [] });
    if (p === "/summary") return json({ items: [] });
    return json({});
  });
});

// ---------------- 假 LLM 网关: map 按脚本延迟, reduce 立刻返回 ----------------
let mapDelayMs = 30;
const llmCalls = { map: 0, reduce: 0 };
const llm = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    const req0 = JSON.parse(raw || "{}");
    const system = String(req0.messages?.[0]?.content ?? "");
    const isMap = system.includes("会议记录压缩器");
    llmCalls[isMap ? "map" : "reduce"] += 1;
    if (isMap) await sleep(mapDelayMs);
    const content = isMap
      ? "- 排期定在 11 月\n- 验收标准待补"
      : JSON.stringify({
        content: "<p>结论：排期定在 11 月。</p><ul><li>验收标准由测试补充</li></ul>",
        aiSummary: "测试用一句话摘要",
        background: "测试背景",
        keywords: ["排期"],
      });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
  });
});

const once = (s, ev) => new Promise((r) => s.once(ev, r));
const listen = async (s) => { s.listen(0, "127.0.0.1"); await once(s, "listening"); return s.address().port; };
const call = async (port, p, { method = "GET", body, headers } = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};

const tsLog = [];
let child = null;
const startChild = async (ports) => {
  const env = {
    ...process.env,
    // 关键: 全部出站面指向本机假服务, 且刻意不给 LLM 代理 —— 假网关是明文 HTTP, 走代理反连不上
    TOKEN_SERVICE_PORT: String(ports.ts),
    GATEWAY_HTTP: `http://127.0.0.1:${ports.gw}`,
    LLM_BASE_URL: `http://127.0.0.1:${ports.llm}/v1`,
    LLM_API_KEY: "test-key", LLM_MODEL: "test-model", LLM_PROXY_URL: "",
    INTERNAL_TOKEN,
    // 墙钟账本: 总预算 6s, 给正文(reduce)留 2s -> 压缩步的刹车线在 t0+4s
    MINUTE_GEN_DEADLINE_MS: "6000",
    MINUTE_GEN_REDUCE_RESERVE_MS: "2000",
    MINUTE_GEN_COMPILE_ETA_MS: "200",
    MINUTE_GEN_DEGRADE_COMPILES: "10",
    MINUTE_GEN_MAX_COMPILES: "999", // 关掉 L1 摊薄, 让降级只由块数上限/墙钟决定(断言更干净)
    LLM_MAX_INPUT_CHARS: "4000", LLM_CHUNK_CHARS: "1500",
    LLM_RETRIES: "1", LLM_TIMEOUT_MS: "5000",
    PORTAL_EXCHANGE_URL: "", PORTAL_APP_KEYS: "", PORTAL_APP_SECRET: "",
  };
  child = spawn(process.execPath, ["src/index.js"], { cwd: SERVICE_DIR, env });
  child.stdout.on("data", (d) => tsLog.push(String(d)));
  child.stderr.on("data", (d) => tsLog.push(String(d)));
  for (let i = 0; i < 60; i++) {
    const r = await call(ports.ts, "/health").catch(() => null);
    if (r?.status === 200) return;
    await sleep(200);
  }
  throw new Error(`token-service 未起来:\n${tsLog.join("")}`);
};

const askGen = async (ports, code) => {
  const before = writes.length;
  const r = await call(ports.ts, "/internal/generate-minute", {
    method: "POST",
    headers: { "x-internal-token": INTERNAL_TOKEN },
    body: { code, meetingId: MEETINGS[code].meetingId },
  });
  return { res: r.data, written: writes[before]?.body ?? null };
};

try {
  const ports = { gw: await listen(gw), llm: await listen(llm) };
  ports.ts = 18975 + (process.pid % 20);
  await startChild(ports);

  console.log("\n== A 正常耗时: 全部块压完, 不该声明缺口 ==");
  mapDelayMs = 30;
  const mapBeforeA = llmCalls.map;
  {
    const { res, written } = await askGen(ports, "BRAKE-SMALL");
    const maps = llmCalls.map - mapBeforeA;
    ok("生成成功", res.ok === true, JSON.stringify(res).slice(0, 160));
    ok("确实分块压缩了(而不是没触发降级档)", maps >= 4, `map=${maps}`);
    ok("一块都没被墙钟砍掉", !/clock-brake/.test(written?.note ?? ""), `note=${written?.note}`);
    ok("全覆盖时正文没有缺口声明", !/覆盖不全/.test(written?.content ?? ""));
    ok("全覆盖时不留 partial-coverage 痕", !/partial-coverage/.test(written?.note ?? ""), `note=${written?.note}`);
  }

  console.log("\n== B 网关变慢: 中途刹车, 缺口必须按实取块重算 ==");
  mapDelayMs = 1700; // 单块 1.7s: 计划线按 200ms/块排的 5 块, 实际只够压 2 块
  const mapBeforeB = llmCalls.map;
  {
    const { res, written } = await askGen(ports, "BRAKE-SMALL");
    const note = written?.note ?? "";
    const content = written?.content ?? "";
    const log = tsLog.join("");
    ok("刹车后仍然出稿(而不是整篇失败)", res.ok === true, JSON.stringify(res).slice(0, 160));
    ok("只压了 2 块就停", llmCalls.map - mapBeforeB === 2, `map=${llmCalls.map - mapBeforeB}`);
    ok("台账写下墙钟刹车痕", /clock-brake/.test(note), `note=${note}`);
    ok("现场日志说了是刹车", /\*\*墙钟中途刹车\*\*/.test(log));
    // 这一条是整个改动的核心: 计划里 5 块全取(sel.gaps 为空), 所以缺口**只能**来自按实取重算
    ok("未跑完的块被算进缺口并写进正文首段", /覆盖不全/.test(content) && /未纳入的区间：/.test(content),
      content.slice(0, 120).replace(/\n/g, " "));
    ok("摘要卡同样带上覆盖不全前缀", /^（覆盖不全：仅依据 \d+\/\d+ 段转写）/.test(written?.aiSummary ?? ""),
      written?.aiSummary);
    ok("缺口区间与笔记数自洽(notes=2)", /notes=2(?!\d)/.test(note) && /segs=\d+\/\d+/.test(note), `note=${note}`);
  }

  console.log("\n== C 块数超上限: 采样降级, 不该被误标成墙钟问题 ==");
  mapDelayMs = 30;
  {
    const { res, written } = await askGen(ports, "BRAKE-HUGE");
    const note = written?.note ?? "";
    ok("生成成功", res.ok === true, JSON.stringify(res).slice(0, 160));
    ok("按上限采样后声明缺口", /partial-coverage/.test(note) && /覆盖不全/.test(written?.content ?? ""), `note=${note}`);
    ok("不是墙钟造成的缺口", !/clock-brake/.test(note), `note=${note}`);
    ok("采纳块数正好等于上限 10", /notes=10\D/.test(`${note} `), `note=${note}`);
  }
} finally {
  if (child) { child.kill("SIGKILL"); await sleep(200); }
  gw.close();
  llm.close();
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

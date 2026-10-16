// Phase 5-A 回归: 内部服务共享密钥鉴权 + CORS 收紧
//
// 覆盖:
//   1. audio-gateway(:内部端口)
//      - 未配置 INTERNAL_TOKEN => 全开放(开发态回归保护)
//      - 配置后: /health 开放; /stats /transcript /meetings /meeting/:id/ai
//        无 token -> 401, 带 header -> 放行, 错 token -> 401
//      - WS(/ws/audio) 无 token -> 握手失败; 带 header -> 正常连接
//   2. egress-ctl
//      - /health 开放; /api/recordings 无 token -> 401; 带 token -> 非 401
//      - 危险口子 force-fail / reconcile 无 token 同样 401
//   3. CORS
//      - egress-ctl 默认不再回 Access-Control-Allow-Origin; 白名单命中才回显
//      - token-service 配置 ALLOWED_ORIGINS 后, 未列入的 Origin 不回显且 OPTIONS 403
//
// 用法: node tests/test_internal_auth.mjs
// 说明: 全部使用隔离端口 spawn 子进程, 不依赖也不干扰 18882/18889/18890 上的实例。
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { REPO_ROOT } from "./lib/internal-auth.mjs";

const GW = path.join(REPO_ROOT, "backend", "audio-gateway");
const CTL = path.join(REPO_ROOT, "backend", "egress-ctl");
const TK = path.join(REPO_ROOT, "backend", "token-service");
const GW_PORT = 18091;
const CTL_PORT = 18092;
const TK_PORT = 18093;
const GW_HTTP = `http://127.0.0.1:${GW_PORT}`;
const CTL_HTTP = `http://127.0.0.1:${CTL_PORT}`;
const TK_HTTP = `http://127.0.0.1:${TK_PORT}`;
const TOK = "test-internal-token-XYZ";
const HDR = { "x-internal-token": TOK };

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log("WATCHDOG timeout"); cleanup(); process.exit(2); }, 120_000);

const children = [];
/**
 * 起一个服务实例。
 * - 基础 env 里强制 INTERNAL_TOKEN="": 本文件 import 的 internal-auth.mjs 会把仓库根
 *   .env 的 token 读进 process.env, 不显式清空会让"未配置"用例假通过。
 *   AUDIT_VIEW_TOKEN 同理 —— 各服务自带的 .env 会被 dotenv 读进来(它只在 process.env
 *   未定义时才写入), 开发者本机配了口令就会让"未配置即禁用"的用例假失败。
 * - 就绪探测只要求"端口有响应": 只要 /health 能建立连接就算起来,
 *   不校验状态码 —— 各服务对探针的判定口径不同(gateway 在依赖未就绪时可能返回非 200)。
 */
async function start(label, cwd, entry, port, env = {}) {
  const base = {
    ...process.env,
    INTERNAL_TOKEN: "",
    AUDIT_VIEW_TOKEN: "",
    AUDIT_RETENTION_DAYS: "365",
    AUDIO_GATEWAY_PORT: String(port),
    EGRESS_CTL_PORT: String(port),
    TOKEN_SERVICE_PORT: String(port),
  };
  const p = spawn("node", [entry], {
    cwd,
    env: { ...base, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.stderr.on("data", (b) => process.env.E2E_VERBOSE && process.stderr.write(`    [${label}:err] ${b}`));
  children.push(p);
  const probe = `http://127.0.0.1:${port}/health`;
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    try { await fetch(probe, { signal: AbortSignal.timeout(600) }); return p; } catch {}
  }
  throw new Error(`${label} 启动超时(端口 ${port} 无响应)`);
}
const kill = (p) => { try { p?.kill("SIGKILL"); } catch {} };
function cleanup() { for (const c of children) kill(c); }

/**
 * 裸 WebSocket 握手探测(不依赖 ws 包: 根 tests/ 目录没有 node_modules)。
 * 直接发 Upgrade 请求并读状态行:
 *   101  -> 握手成功; 401 -> 被鉴权拒绝; 无响应即断开 -> 也视为被拒
 * (gateway 对未授权 WS 是 destroy socket, 所以两种都要判)
 */
function wsHandshake(pathWithQuery, headers = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(GW_PORT, "127.0.0.1", () => {
      const key = Buffer.from(Array.from({ length: 16 }, () => Math.floor(Math.random() * 256))).toString("base64");
      const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n");
      sock.write(
        `GET ${pathWithQuery} HTTP/1.1\r\nHost: 127.0.0.1:${GW_PORT}\r\n` +
        `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n${extra}\r\n\r\n`
      );
    });
    let done = false;
    const fin = (v) => { if (!done) { done = true; try { sock.destroy(); } catch {} resolve(v); } };
    sock.on("data", (buf) => {
      const head = buf.toString("utf8").split("\r\n")[0];
      fin(head.includes(" 101 "));
    });
    sock.on("close", () => fin(false));
    sock.on("error", () => fin(false));
    setTimeout(() => fin(false), 3000);
  });
}

// ================= 1. gateway: 未配置 token => 全开放 =================
console.log("\n== gateway: 未配置 INTERNAL_TOKEN(开发态) ==");
let gwOpen = await start("gw-open", GW, "src/index.js", GW_PORT, { DB_ENABLED: "false", ASR_ENABLED: "false" });
{
  ok("/stats 无需 token 可访问", (await fetch(`${GW_HTTP}/stats`)).status === 200);
  const h = await (await fetch(`${GW_HTTP}/health`)).json();
  ok("/health 报告 auth=false", h.auth === false, JSON.stringify(h));
  ok("WS 无需 token 可握手", await wsHandshake("/ws/audio"));
}
kill(gwOpen);
await sleep(400);

// ================= 2. gateway: 配置 token =================
console.log("\n== gateway: 配置 INTERNAL_TOKEN ==");
let gwAuth = await start("gw-auth", GW, "src/index.js", GW_PORT, {
  DB_ENABLED: "false", ASR_ENABLED: "false", INTERNAL_TOKEN: TOK,
});
{
  ok("/health 仍开放", (await fetch(`${GW_HTTP}/health`)).status === 200);
  const h = await (await fetch(`${GW_HTTP}/health`)).json();
  ok("/health 报告 auth=true", h.auth === true);

  for (const p of ["/stats", "/meetings", "/transcript?room=x"]) {
    ok(`${p} 无 token -> 401`, (await fetch(GW_HTTP + p)).status === 401);
    ok(`${p} 错 token -> 401`, (await fetch(GW_HTTP + p, { headers: { "x-internal-token": "wrong" } })).status === 401);
  }
  // 带 token: /stats 200; /transcript?room= 空场次也应是 200(不是 401)
  ok("/stats 带 token -> 200", (await fetch(`${GW_HTTP}/stats`, { headers: HDR })).status === 200);
  ok("/transcript 带 token -> 非 401", (await fetch(`${GW_HTTP}/transcript?room=x`, { headers: HDR })).status !== 401);
  ok("/meeting/1/ai 带 token -> 非 401", (await fetch(`${GW_HTTP}/meeting/1/ai`, { headers: HDR })).status !== 401);
  ok("/meeting/1/ai 无 token -> 401", (await fetch(`${GW_HTTP}/meeting/1/ai`)).status === 401);

  const wsBase = GW_HTTP.replace("http", "ws") + "/ws/audio";
  ok("WS 无 token -> 握手被拒", (await wsHandshake(wsBase)) === false);
  ok("WS 错 token -> 握手被拒", (await wsHandshake(wsBase, { "x-internal-token": "wrong" })) === false);
  ok("WS 带 token -> 握手成功", (await wsHandshake(wsBase, HDR)) === true);
  ok("WS query token -> 握手成功(egress 容器场景)", (await wsHandshake(`${wsBase}?internal_token=${TOK}&room=r`)) === true);
  // query 里带错 token 必须同样被拒(否则 query 成了绕过口)
  ok("WS query 错 token -> 握手被拒", (await wsHandshake(`${wsBase}?internal_token=wrong`)) === false);

  // ---- /metrics: 敏感度与 /stats 同级, 必须在鉴权之后 ----
  ok("/metrics 无 token -> 401", (await fetch(`${GW_HTTP}/metrics`)).status === 401);
  {
    const mr = await fetch(`${GW_HTTP}/metrics`, { headers: HDR });
    const body = await mr.text();
    ok("/metrics 带 token -> 200", mr.status === 200, `status=${mr.status}`);
    ok(
      "/metrics Content-Type 是 Prometheus 文本格式",
      /^text\/plain(;.*version=0\.0\.4|version=0\.0\.4)/.test(mr.headers.get("content-type") ?? ""),
      mr.headers.get("content-type")
    );
    // 逐行校验可解析性: 一个 NaN/Infinity 或漏了值的行会让 Prometheus **整份**抓取失败,
    // 而不是只丢一行 —— 所以这里必须验所有样本行, 不能抽查。
    const bad = body.split("\n").filter((l) => l && !l.startsWith("#")).filter((l) => {
      const m = l.match(/^(?:[a-zA-Z_:][a-zA-Z0-9_:]*(?:\{[^}]*\})?)\s+(-?[\d.eE+]+|NaN|\+Inf|-Inf)$/);
      return !m || !Number.isFinite(Number(m[1]));
    });
    ok("/metrics 每个样本行都是合法有限值", bad.length === 0, bad.slice(0, 3).join(" | "));
    ok("/metrics 含 livekit_gateway_up 1", /^livekit_gateway_up 1$/m.test(body));
    ok("/metrics 含链路A/B 两条带标签序列", /livekit_audio_link_active\{link="A"\}/.test(body) && /link="B"/.test(body));
    ok("/metrics 含保留策略天数", /^livekit_audit_retention_days 365$/m.test(body));
    // counter 必须单调: 累计值与"上一轮值"若混用同一个指标, 第二轮就会回退
    ok("/metrics counter 与上一轮值是不同指标",
      /^livekit_audit_purge_deleted_total /m.test(body) && /^livekit_audit_purge_last_deleted /m.test(body));
    const dup = [...new Set(body.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(" ")[0]))];
    ok("/metrics 无重复样本行", dup.length === body.split("\n").filter((l) => l && !l.startsWith("#")).length);
  }

  // ---- /audit-logs: 内存模式必须报"查不到", 不能伪装成"没有记录" ----
  ok("/audit-logs 无 token -> 401", (await fetch(`${GW_HTTP}/audit-logs`)).status === 401);
  {
    const ar = await fetch(`${GW_HTTP}/audit-logs?page=1&pageSize=10`, { headers: HDR });
    const aj = await ar.json().catch(() => ({}));
    ok("/audit-logs 内存模式 -> 503(而非 total:0)", ar.status === 503, `status=${ar.status}`);
    ok("/audit-logs 503 带可读原因", typeof aj.error === "string" && aj.error.length > 0, JSON.stringify(aj));
  }
}
kill(gwAuth);
await sleep(400);

// ================= 2b. 畸形 WS 帧不得杀死进程 =================
// ws 的协议错误会 emit 成 socket 的 "error" 事件; 连接上没挂 error 监听器时,
// EventEmitter 会把它抛成 uncaught exception => 整个 gateway 退出。
// 那就是随手可得的 DoS: 任何能摸到端口的人发一帧畸形数据, 全服务器所有会议的
// 转写与字幕一起断。此用例锁住"发完坏帧进程还活着"。
//
// 返回值语义: 未拿到 HTTP 101 时返回 false；仅当握手成功且畸形帧处理后
// 服务仍可响应时返回 true，以免在未进入 WebSocket 协议层时得出误导性的存活结论。
function sendMalformedFrame() {
  return new Promise((resolve) => {
    let upgraded = false;
    const sock = net.connect(GW_PORT, "127.0.0.1", () => {
      const key = Buffer.from(Array.from({ length: 16 }, () => Math.floor(Math.random() * 256))).toString("base64");
      sock.write(
        `GET /ws/audio HTTP/1.1\r\nHost: 127.0.0.1:${GW_PORT}\r\n` +
        `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\nx-internal-token: ${TOK}\r\n\r\n`
      );
    });
    sock.on("data", (buf) => {
      if (upgraded) return;
      if (buf.toString("utf8").split("\r\n")[0].includes(" 101 ")) {
        upgraded = true;
        // 0x8d = FIN + opcode 13(保留操作码, 协议非法); 后跟 0x00 载荷长度字节
        try { sock.write(Buffer.from([0x8d, 0x00])); } catch { /* 断链由下面的存活探测裁决 */ }
      }
    });
    // 崩与不崩都靠"服务端还能不能应答"裁决, 所以坏帧发出后留足处理时间
    setTimeout(async () => {
      try { sock.destroy(); } catch { /* 已断开 */ }
      if (!upgraded) return resolve(false);
      try {
        const r = await fetch(`${GW_HTTP}/health`, { signal: AbortSignal.timeout(1500) });
        resolve(r.status === 200);
      } catch {
        resolve(false);
      }
    }, 1200);
  });
}

console.log("\n== gateway: 畸形 WS 帧只断该连接, 不崩进程 ==");
let gwRobust = await start("gw-robust", GW, "src/index.js", GW_PORT, {
  DB_ENABLED: "false", ASR_ENABLED: "false", INTERNAL_TOKEN: TOK,
});
{
  const alive = await sendMalformedFrame();
  ok("发畸形帧后 gateway 进程仍存活", alive, alive ? "" : "进程已退出(未挂 ws error 监听器)");
  ok("畸形帧后 /health 仍 200", (await fetch(`${GW_HTTP}/health`)).status === 200);
  // 坏帧之后正常握手必须照常工作(证明只是那一条连接被断开)
  ok("畸形帧后正常 WS 仍可握手", (await wsHandshake("/ws/audio", HDR)) === true);
}
kill(gwRobust);
await sleep(400);

// ================= 3. egress-ctl =================
console.log("\n== egress-ctl: 内部鉴权 + CORS ==");
let ctlAuth = await start("ctl-auth", CTL, "src/index.mjs", CTL_PORT, { INTERNAL_TOKEN: TOK });
{
  ok("/health 仍开放", (await fetch(`${CTL_HTTP}/health`)).status === 200);
  ok("/api/recordings 无 token -> 401", (await fetch(`${CTL_HTTP}/api/recordings`)).status === 401);
  ok("/api/recordings/1/url 无 token -> 401", (await fetch(`${CTL_HTTP}/api/recordings/1/url`)).status === 401);
  const ff = await fetch(`${CTL_HTTP}/api/recording/force-fail`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: 999999 }),
  });
  ok("危险口子 force-fail 无 token -> 401", ff.status === 401);
  const rc = await fetch(`${CTL_HTTP}/api/recording/reconcile`, { method: "POST" });
  ok("运维口子 reconcile 无 token -> 401", rc.status === 401);
  const dl = await fetch(`${CTL_HTTP}/api/recordings/999999`, { method: "DELETE" });
  ok("删除录音 无 token -> 401", dl.status === 401);
  // 带 token 后必须越过鉴权闸口(业务层可能因 DB/对象存储返回别的码, 但绝不能还是 401)
  ok("/api/recordings 带 token -> 非 401", (await fetch(`${CTL_HTTP}/api/recordings`, { headers: HDR })).status !== 401);

  // CORS: 默认白名单为空 => 不得回显任何 ACAO
  const pre = await fetch(`${CTL_HTTP}/api/recordings`, {
    method: "OPTIONS", headers: { Origin: "https://evil.example.com" },
  });
  ok("跨源 OPTIONS 未列入白名单 -> 403", pre.status === 403, `status=${pre.status}`);
  ok("跨源请求不回显 ACAO", pre.headers.get("access-control-allow-origin") === null);
  const g = await fetch(`${CTL_HTTP}/api/recordings`, { headers: { Origin: "https://evil.example.com", ...HDR } });
  ok("跨源 GET 不回显 ACAO", g.headers.get("access-control-allow-origin") === null);
}
kill(ctlAuth);
await sleep(400);

// 白名单命中 => 回显具体 Origin(不是 *)
let ctlAllowed = await start("ctl-allow", CTL, "src/index.mjs", CTL_PORT, {
  INTERNAL_TOKEN: TOK, EGRESS_ALLOWED_ORIGINS: "https://meeting.example.internal",
});
{
  const r = await fetch(`${CTL_HTTP}/api/recordings`, {
    headers: { Origin: "https://meeting.example.internal", ...HDR },
  });
  ok("白名单命中 -> 回显该 Origin", r.headers.get("access-control-allow-origin") === "https://meeting.example.internal");
  ok("回显时带 Vary: Origin", (r.headers.get("vary") || "").includes("Origin"));
}
kill(ctlAllowed);
await sleep(300);

// ================= 4. token-service CORS =================
console.log("\n== token-service: CORS 白名单 ==");
// 内部上游指向确定不存在的端口: 否则转发会打到本机在跑的 18882/18889,
// 结果随生产实例状态漂移(带不带 token、鉴权开没开), 断言变得不可复现。
let tk = await start("tk-allow", TK, "src/index.js", TK_PORT, {
  ALLOWED_ORIGINS: "https://meeting.example.internal",
  GATEWAY_HTTP: "http://127.0.0.1:1", EGRESS_CTL_HTTP: "http://127.0.0.1:1",
});
{
  // /health 必须无需内部 token 且无需 Origin 即可访问: 探针由编排系统发起, 两者都不带
  const h = await fetch(`${TK_HTTP}/health`);
  const hj = await h.json().catch(() => ({}));
  ok("/health 无 token 无 Origin -> 200", h.status === 200, `status=${h.status}`);
  ok("/health 报告 ok=true", hj.ok === true, JSON.stringify(hj));
  ok("/health 报告 internalAuth=false(本用例未配置)", hj.internalAuth === false);
  const bad = await fetch(`${TK_HTTP}/api/meetings`, { headers: { Origin: "https://evil.example.com" } });
  ok("未列入的 Origin 不回显 ACAO", bad.headers.get("access-control-allow-origin") === null);
  const badOpt = await fetch(`${TK_HTTP}/api/token`, { method: "OPTIONS", headers: { Origin: "https://evil.example.com" } });
  ok("未列入的 Origin 预检 -> 403", badOpt.status === 403, `status=${badOpt.status}`);
  const goodOpt = await fetch(`${TK_HTTP}/api/token`, { method: "OPTIONS", headers: { Origin: "https://meeting.example.internal" } });
  ok("白名单 Origin 预检 -> 204", goodOpt.status === 204);
  ok("白名单 Origin 回显自身", goodOpt.headers.get("access-control-allow-origin") === "https://meeting.example.internal");
  // 无 Origin 头(服务端/命令行调用)不得被 CORS 拦成 403:
  // 上游指向死端口 => 请求应正常进到路由。
  // 注意自录音读路径收口起, /api/recordings 与 /api/meetings **都**带身份闸门, 匿名请求
  // 拿到的是 401 而不是从前的 200/502。这不影响本用例要钉的东西 —— 它盯的是"CORS 只负责
  // 跨源, 不当鉴权用"(403 才是 CORS 拒的符号), 401 恰恰证明请求进到了路由里。
  // 但正因两种 4xx 如今会混在一起, 下面额外把 401 的**来历**钉住: 必须是身份闸门报的,
  // 不能哪天 CORS 改成"没 Origin 就 401"而这里悄悄绿灯。
  const noOrigin = await fetch(`${TK_HTTP}/api/recordings`);
  ok("无 Origin 调用进到路由(未被 CORS 拦成 403)",
    noOrigin.status !== 403, `status=${noOrigin.status}`);
  for (const [name, p] of [["历史列表", "/api/meetings"], ["录音列表", "/api/recordings"]]) {
    const gated = await fetch(`${TK_HTTP}${p}`);
    const gatedBody = await gated.json().catch(() => ({}));
    ok(`${name}匿名 -> 401 且理由是缺身份(非 CORS)`,
      gated.status === 401 && String(gatedBody.error ?? "").includes("身份")
        && gated.headers.get("access-control-allow-origin") === null,
      `status=${gated.status} error=${gatedBody.error ?? ""}`);
  }
}
kill(tk);
await sleep(300);

// ================= 4b. token-service: 审计查询口令闸门 =================
// 这是 fail-closed 的闸门, 两种状态都必须验: 未配置时**任何人都不给查**,
// 配错/没带时同样拒绝。若只测"配对了一个就放行", 很容易写出默认开放的实现。
console.log("\n== token-service: 审计查询口令(AUDIT_VIEW_TOKEN) ==");
const VIEW_TOK = "audit-view-secret-ABC";
let tkAudit = await start("tk-audit", TK, "src/index.js", TK_PORT, {
  AUDIT_VIEW_TOKEN: VIEW_TOK,
  GATEWAY_HTTP: "http://127.0.0.1:1", EGRESS_CTL_HTTP: "http://127.0.0.1:1",
});
{
  const at = (h = {}) => fetch(`${TK_HTTP}/api/audit-logs?page=1&pageSize=5`, { headers: h });
  ok("/api/audit-logs 不带口令 -> 401", (await at()).status === 401);
  ok("/api/audit-logs 错口令 -> 401", (await at({ "X-Audit-Token": "nope" })).status === 401);
  ok("/api/audit-logs 空口令 -> 401", (await at({ "X-Audit-Token": "" })).status === 401);
  // 口令正确后进到路由; 上游是死端口 => 502, 关键是不得是 401(说明闸门误拒)
  const good = await at({ "X-Audit-Token": VIEW_TOK });
  ok("/api/audit-logs 正确口令 -> 进到路由(非 401)", good.status !== 401, `status=${good.status}`);
  ok("/api/audit-logs 正确口令 -> 上游不可达时 502", good.status === 502, `status=${good.status}`);
  // /health 必须免鉴权(编排系统探针不带任何凭据), 且能反映该功能是否启用
  const hj = await (await fetch(`${TK_HTTP}/health`)).json();
  ok("/health 免口令可访问", hj.ok === true, JSON.stringify(hj));
  ok("/health 报告 auditView=true(本用例已配置)", hj.auditView === true);
  // 预检必须放行 X-Audit-Token, 否则跨源场景下浏览器根本发不出这个头。
  // 必须带 Origin: 无 Origin 时 OPTIONS 一律 403 且不回显任何 CORS 头(见 CORS 段),
  // 那是设计如此(非浏览器调用不需要 CORS), 不带 Origin 会让这条断言恒定失败。
  const opt = await fetch(`${TK_HTTP}/api/audit-logs`, {
    method: "OPTIONS",
    headers: { Origin: "https://meeting.example.internal" },
  });
  ok("跨源预检 -> 204", opt.status === 204, `status=${opt.status}`);
  ok(
    "预检 Allow-Headers 含 X-Audit-Token",
    /x-audit-token/i.test(opt.headers.get("access-control-allow-headers") ?? ""),
    opt.headers.get("access-control-allow-headers")
  );
  ok("无 Origin 的 OPTIONS 仍被拒(非浏览器调用不需要 CORS)",
    (await fetch(`${TK_HTTP}/api/audit-logs`, { method: "OPTIONS" })).status === 403);
}
kill(tkAudit);
await sleep(300);

// 未配置口令 => 功能整体禁用。必须单独起实例: 同一进程内 AUDIT_VIEW_TOKEN 是启动期常量。
let tkNoAudit = await start("tk-noaudit", TK, "src/index.js", TK_PORT, {
  GATEWAY_HTTP: "http://127.0.0.1:1", EGRESS_CTL_HTTP: "http://127.0.0.1:1",
});
{
  const r = await fetch(`${TK_HTTP}/api/audit-logs?page=1&pageSize=5`, { headers: { "X-Audit-Token": VIEW_TOK } });
  ok("未配置 AUDIT_VIEW_TOKEN 时任何口令都 -> 401", r.status === 401, `status=${r.status}`);
  const hj = await (await fetch(`${TK_HTTP}/health`)).json();
  ok("/health 报告 auditView=false(未配置)", hj.auditView === false, JSON.stringify(hj));
}
kill(tkNoAudit);
cleanup();

console.log(`\n结果: ${pass} passed, ${fail} failed${fail ? "  << 需修复" : ""}`);
process.exit(fail ? 1 : 0);

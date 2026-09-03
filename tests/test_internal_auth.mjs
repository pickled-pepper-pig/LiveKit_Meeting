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
// 说明: 全部使用隔离端口 spawn 子进程, 不依赖也不干扰 7882/7889/7890 上的实例。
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
 * - 就绪探测只要求"端口有响应": token-service 目前没有 /health(未匹配路径 404),
 *   用 r.ok 探会一直超时。
 */
async function start(label, cwd, entry, port, env = {}) {
  const base = { ...process.env, INTERNAL_TOKEN: "", AUDIO_GATEWAY_PORT: String(port), EGRESS_CTL_PORT: String(port), TOKEN_SERVICE_PORT: String(port) };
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
}
kill(gwAuth);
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
// 内部上游指向确定不存在的端口: 否则转发会打到本机在跑的 7882/7889,
// 结果随生产实例状态漂移(带不带 token、鉴权开没开), 断言变得不可复现。
let tk = await start("tk-allow", TK, "src/index.js", TK_PORT, {
  ALLOWED_ORIGINS: "https://meeting.example.internal",
  GATEWAY_HTTP: "http://127.0.0.1:1", EGRESS_CTL_HTTP: "http://127.0.0.1:1",
});
{
  const bad = await fetch(`${TK_HTTP}/api/meetings`, { headers: { Origin: "https://evil.example.com" } });
  ok("未列入的 Origin 不回显 ACAO", bad.headers.get("access-control-allow-origin") === null);
  const badOpt = await fetch(`${TK_HTTP}/api/token`, { method: "OPTIONS", headers: { Origin: "https://evil.example.com" } });
  ok("未列入的 Origin 预检 -> 403", badOpt.status === 403, `status=${badOpt.status}`);
  const goodOpt = await fetch(`${TK_HTTP}/api/token`, { method: "OPTIONS", headers: { Origin: "https://meeting.example.internal" } });
  ok("白名单 Origin 预检 -> 204", goodOpt.status === 204);
  ok("白名单 Origin 回显自身", goodOpt.headers.get("access-control-allow-origin") === "https://meeting.example.internal");
  // 无 Origin 头(服务端/命令行调用)不得被 CORS/鉴权拦截:
  // 上游指向死端口 => 请求应正常进到路由并转发失败(502),
  // 关键是绝不能是 403(被 CORS 拒)或 401(被误当成内部调用要鉴权)。
  const noOrigin = await fetch(`${TK_HTTP}/api/meetings`);
  ok("无 Origin 调用进到路由(未被 CORS/鉴权拦截)",
    noOrigin.status !== 403 && noOrigin.status !== 401, `status=${noOrigin.status}`);
}
kill(tk);
cleanup();

console.log(`\n结果: ${pass} passed, ${fail} failed${fail ? "  << 需修复" : ""}`);
process.exit(fail ? 1 : 0);

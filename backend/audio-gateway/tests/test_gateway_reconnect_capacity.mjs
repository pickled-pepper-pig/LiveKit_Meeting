// Phase 1 收尾验证 E2E: gateway 重启后链路重建 / 4 人并发容量 / AEC 收敛门控
//
// 对应 §34 POC Checklist 三个"无验证记录"项(单元级测试已各自覆盖, 本脚本补真实链路):
//   S1 reconnect 后 Track 映射正确: 真实 AudioCaptureLinkA(前端生产代码) 推流中
//      gateway 被 SIGKILL -> 重启 -> 前端自动重连注册 -> gateway 重建 ASR session ->
//      转写归属仍正确(不串人)
//   S2 小并发字幕互不串扰: 4 人同时推流 -> gateway active=4(不串扰);
//      第 5 人注册 -> capacity_exceeded 广播
//   S3 门控降级行为: 新接入者处于 AEC 收敛窗口(15s)且远端在说话 -> 喂静音(无 final);
//      窗口结束自动放行(final 出现)
//
// 隔离: 独立 spawn gateway(DB_ENABLED=false 不碰生产库; ASR_URL 指向本地 echo stub,
// 不耗外部 API 配额)。stub 每连接最多 2.5s 回一条 final, 文本 "echo:<participant>" ——
// 由 stub 侧(独立于 gateway session 的 participant 字段)标记来源, 若 session 与参与者
// 接线错位, final.participant 与文本标记会不一致 => 可检测串扰。
//
// 用法: node tests/test_gateway_reconnect_capacity.mjs   (约 60s)
import { spawn } from "node:child_process";
import { WebSocket as RawWebSocket, WebSocketServer } from "ws";
import { AudioCaptureLinkA } from "../../../frontend/src/core/audio/audioCaptureLinkA.js";
// gateway(:18882) 已启用内部鉴权: WS 握手加 header, fetch 自动带 token
import { markInternalPort, patchWebSocket } from "../../../tests/lib/internal-auth.mjs";
const WebSocket = patchWebSocket(RawWebSocket);

// 前端生产类跑在 Node: 注入 WebSocket 与 location(?sr= 缺省=48000, 但我们手动发 16k 帧)
// AudioCaptureLinkA 用全局 WebSocket, 注入打过鉴权补丁的同一份
globalThis.WebSocket = WebSocket;
if (!globalThis.location) globalThis.location = { protocol: "http:", host: "localhost", search: "" };

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const GW_PORT = 18782;
markInternalPort(GW_PORT);
const GW_HTTP = `http://127.0.0.1:${GW_PORT}`;
const GW_WS = `ws://127.0.0.1:${GW_PORT}/ws/audio`;
const CHUNK_SAMPLES = 1600; // 100ms @16k: 门控放行后 final 更快, 缩短总时长
const FINAL_THROTTLE_MS = 2500;

setTimeout(() => { console.log("WATCHDOG timeout"); cleanupAll(); process.exit(2); }, 210_000);

// ---------------- ASR echo stub ----------------
// 契约与 asr-service 相同; 非静音 chunk(采样峰值>500)触发限频 final "echo:<participant>"
const stubs = new WebSocketServer({ port: 0 });
let stubConnSeq = 0;
const stubConns = []; // 调试与断言用
stubs.on("connection", (ws) => {
  const conn = { id: ++stubConnSeq, participant: null, lastFinalAt: 0, nonSilentChunks: 0 };
  stubConns.push(conn);
  ws.on("message", (buf) => {
    let m; try { m = JSON.parse(buf.toString("utf8")); } catch { return; }
    if (m.action === "start_session") {
      conn.participant = m.participant;
      ws.send(JSON.stringify({ session_started: true, session_id: `stub-${conn.id}` }));
    } else if (m.action === "audio_chunk") {
      const pcm = Buffer.from(m.audio || "", "base64");
      let peak = 0;
      for (let i = 0; i + 1 < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
      if (peak < 500) return; // 静音(含门控喂的 0): 不回结果
      conn.nonSilentChunks++;
      const now = Date.now();
      if (now - conn.lastFinalAt < FINAL_THROTTLE_MS) return;
      conn.lastFinalAt = now;
      ws.send(JSON.stringify({ segments: [{ text: `echo:${conn.participant}`, start: 1, end: 2 }] }));
    } else if (m.action === "end_session") {
      ws.send(JSON.stringify({ transcript: "", segments: [] }));
    }
  });
  ws.on("close", () => { /* 保留记录供断言 */ });
});
const STUB_URL = `ws://127.0.0.1:${stubs.address().port}`;

// ---------------- gateway 子进程管理 ----------------
let gwChild = null;
function spawnGw(tag) {
  return new Promise((resolve, reject) => {
    gwChild = spawn("node", ["src/index.js"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: {
        ...process.env,
        AUDIO_GATEWAY_PORT: String(GW_PORT),
        ASR_URL: STUB_URL,
        DB_ENABLED: "false", // 独立内存 store, 不碰生产库
        ASR_CHUNK_SAMPLES: String(CHUNK_SAMPLES),
        ASR_MAX_SESSIONS: "4",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    gwChild.stdout.on("data", (b) => process.env.E2E_VERBOSE && process.stdout.write(`    [gw:${tag}] ${b}`));
    gwChild.stderr.on("data", (b) => process.stderr.write(`    [gw:${tag}:err] ${b}`));
    gwChild.on("exit", (code) => { if (!resolve.settled) reject(new Error(`gateway exited early code=${code}`)); });
    (async () => {
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`${GW_HTTP}/health`);
          if (r.ok) { resolve.settled = true; resolve(gwChild); return; }
        } catch {}
        await sleep(150);
      }
      reject(new Error("gateway health timeout"));
    })();
  });
}
async function killGw() {
  if (!gwChild) return;
  gwChild.kill("SIGKILL"); // 模拟进程崩溃(webhook/连接全丢)
  gwChild = null;
  for (let i = 0; i < 40; i++) {
    try { await fetch(`${GW_HTTP}/health`, { signal: AbortSignal.timeout(300) }); } catch { return; }
    await sleep(150);
  }
}
function cleanupAll() { try { gwChild?.kill("SIGKILL"); } catch {} try { stubs.close(); } catch {} }

const getStats = async () => (await fetch(`${GW_HTTP}/stats`)).json();

// ---------------- 测试客户端: 真实前端类 + 手动喂帧 ----------------
// AudioCaptureLinkA 生产路径(注册帧/退避重连/_sendFrame 协议)原样使用;
// 仅 worklet 采集用定时器替身(浏览器专属), 帧内容可控(正弦=语音, 全零=静音)。
const clients = [];
function mkClient(room, participant) {
  const link = new AudioCaptureLinkA(
    { stop: () => {}, kind: "audio" },
    { room, participant, gatewayWsUrl: GW_WS, asrModel: "SenseVoiceSmall", onStatus: () => {} }
  );
  // 绕过 start()(worklet 浏览器专属): _running 只用于采集图相关的判定,
  // 真正让重连调度生效的是下面的 _transcribing(见 _scheduleReconnect)。
  link._running = true;
  const state = { mode: "silence", frames: 0, statusLog: [] };
  link.onStatus = (s) => state.statusLog.push(s);
  const sine16 = (() => {
    const a = new Int16Array(16000); // 1s @16k, 振幅 ~0.5 -> RMS 0.35, 远超 VAD 阈值
    for (let i = 0; i < 16000; i++) a[i] = Math.round(Math.sin(2 * Math.PI * 220 * (i / 16000)) * 16000);
    return a;
  })();
  const silence16 = new Int16Array(16000);
  // 置位时机与 start() 完全一致: 首次连接**成功后**才进入转写态(连接前断开则不重连,
  // 与生产同义 —— 生产下 start() 此时已 reject, _transcribing 同样不会置位)。
  link._connect(true).then(() => { link._transcribing = true; }).catch(() => {});
  const ticker = setInterval(() => {
    if (!link._ws || link._ws.readyState !== WebSocket.OPEN) return;
    link._sendFrame(state.mode === "sine" ? sine16 : silence16, 16000);
    state.frames++;
  }, 250);
  state.stop = () => { clearInterval(ticker); link.stop(); };
  clients.push(state);
  return state;
}

// 订阅者: 必须能跨 gateway 重启存活(S1 中订阅连接与发布者一起被掐断)
async function mkSubscriber(events) {
  let ws = null, stopped = false;
  const connect = () => new Promise((r) => {
    ws = new WebSocket(`${GW_WS}?subscribe=1`);
    ws.on("open", r);
    ws.on("message", (b) => { try { events.push(JSON.parse(b.toString())); } catch {} });
    ws.on("close", () => { if (!stopped) setTimeout(connect, 300); });
    ws.on("error", () => {});
  });
  await connect();
  return { close: () => { stopped = true; try { ws?.close(); } catch {} } };
}

const finalsOf = (evts, p) => evts.filter((e) => e.type === "transcript" && e.kind === "final" && e.participant === p);
const waitFor = async (fn, ms, step = 200) => {
  for (let i = 0; i < Math.ceil(ms / step); i++) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
};

try {
  // ================= S1: gateway 崩溃重启 -> 前端自动重连 -> 归属正确 =================
  console.log("\n=== S1 gateway 重启后链路重建与归属 ===");
  await spawnGw("s1");
  const events = [];
  const sub = await mkSubscriber(events);
  const alice = mkClient("e2e-s1", "alice");
  const bob = mkClient("e2e-s1", "bob");
  ok("S1 双端建连", await waitFor(async () => (await getStats()).asr?.active === 2, 5000) && true, `active=${(await getStats()).asr?.active}`);

  await killGw();
  alice.mode = "sine"; bob.mode = "sine"; // gateway 死亡期间持续"说话"(前端重连路径)
  await sleep(1500);
  await spawnGw("s1-restart");
  bob.mode = "silence"; // 重启后远端静音: alice 不受"收敛窗口+远端说话"门控, 归属验证不被干扰

  // 前端真实退避(1s 起)自动重连 + 重新注册 -> gateway 重建 session
  const reconnected = await waitFor(() => alice.statusLog.filter((s) => s === "connected").length >= 2, 20_000);
  ok("S1 前端自动重连并重新注册", reconnected, `alice status=[${alice.statusLog.join(",")}]`);
  ok("S1 gateway 重启后重建双 session", await waitFor(async () => (await getStats()).asr?.active === 2, 10_000) && true,
    `active=${(await getStats()).asr?.active}`);

  // 单说话人(远端静音 -> 无门控)验证归属: final 必须是 alice 且文本标记一致(不串扰)
  bob.mode = "silence"; alice.mode = "sine";
  const gotFinal = await waitFor(() => finalsOf(events, "alice").length >= 1, 20_000);
  const f = finalsOf(events, "alice").at(-1);
  ok("S1 重连后转写恢复", gotFinal, `text=${f?.text}`);
  ok("S1 归属正确: participant 与文本标记一致", !!f && f.text === "echo:alice", `participant=${f?.participant} text=${f?.text}`);
  sub.close(); alice.stop(); bob.stop(); clients.length = 0;
  await killGw();

  // ================= S2: 4 人并发不串扰 + 第 5 人容量提示 =================
  console.log("\n=== S2 四人并发 + 第五人 capacity_exceeded ===");
  await spawnGw("s2");
  const ev2 = [];
  const sub2 = await mkSubscriber(ev2);
  const names = ["p1", "p2", "p3", "p4"];
  const cs = names.map((n) => { const c = mkClient("e2e-s2", n); c.mode = "sine"; return c; });
  ok("S2 四人 session 并存(active=4)", await waitFor(async () => (await getStats()).asr?.active === 4, 8000) && true,
    `active=${(await getStats()).asr?.active}`);

  // 注意: 四人同 room 互相触发"收敛窗口+远端说话"门控, 前 ~15s 全被喂静音 —— 这是预期
  // 行为(S3 专门验证), 这里等窗口过后出字即可
  const gotAll = await waitFor(() => names.every((n) => finalsOf(ev2, n).length >= 1), 30_000);
  const mismatched = ev2.filter((e) => e.kind === "final" && e.text !== `echo:${e.participant}`);
  ok("S2 四人各自出字且互不串扰", gotAll && mismatched.length === 0,
    `finals=${names.map((n) => finalsOf(ev2, n).length).join(",")} mismatch=${mismatched.length}`);

  // 第 5 人: 只注册不推流 -> 满员 -> capacity_exceeded 广播(前端据此提示"并发已满")
  const p5 = mkClient("e2e-s2", "p5");
  const gotCap = await waitFor(() => ev2.some((e) => e.type === "asr_status" && e.status === "capacity_exceeded" && e.participant === "p5"), 5000);
  ok("S2 第 5 人收到 capacity_exceeded", gotCap);
  ok("S2 满员不误伤已有四人", (await getStats()).asr?.active === 4);
  sub2.close(); for (const c of cs) c.stop(); p5.stop(); clients.length = 0;
  await killGw();

  // ================= S3: AEC 收敛门控(收敛窗口+远端说话 -> 静音; 窗口后放行) =================
  console.log("\n=== S3 门控: 收敛窗口静音降级 / 窗口结束放行 ===");
  await spawnGw("s3");
  const ev3 = [];
  const sub3 = await mkSubscriber(ev3);
  const far = mkClient("e2e-s3", "far");
  far.mode = "sine"; // 远端先说话(单独推流无远端 -> 自己不被门控)
  ok("S3 远端先出字", await waitFor(() => finalsOf(ev3, "far").length >= 1, 15_000));
  // 等 far 走出自己的收敛窗口(15s): 之后 near 的门控不影响 far, 可验证"不误伤远端"
  await sleep(16_000);

  const t0 = Date.now();
  const near = mkClient("e2e-s3", "near");
  near.mode = "sine"; // 新接入者立即"说话": 处于收敛窗口且远端最近说过话 -> 应被门控
  await sleep(8000);
  ok("S3 收敛窗口内被门控(喂静音, 无 final)", finalsOf(ev3, "near").length === 0,
    `8s 内 near finals=${finalsOf(ev3, "near").length}`);
  // 门控不误伤远端
  ok("S3 门控不误伤远端", finalsOf(ev3, "far").length >= 2, `far finals=${finalsOf(ev3, "far").length}`);

  // 收敛窗口 = near 首帧 + 15s; 到点后即使远端仍在说也放行
  const untilWindowEnd = t0 + 17_000 - Date.now();
  const released = await waitFor(() => finalsOf(ev3, "near").length >= 1, Math.max(1000, untilWindowEnd + 10_000));
  const nf = finalsOf(ev3, "near").at(-1);
  ok("S3 窗口结束自动放行", released && nf?.text === "echo:near",
    `t=${((Date.now() - t0) / 1000).toFixed(1)}s text=${nf?.text}`);
  sub3.close(); far.stop(); near.stop(); clients.length = 0;
} finally {
  for (const c of clients) { try { c.stop(); } catch {} }
  cleanupAll();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

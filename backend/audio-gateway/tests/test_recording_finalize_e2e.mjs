// 散会自动收尾「音频资产」的端到端验证(见 src/recordingFinalize.js)
//
// 它证明的是这个仓库里此前**没有任何测试覆盖**的那条不变量:
//   「转写还在跑(= 录制还在跑)时会议结束, 那一路 RoomCompositeEgress 必须被优雅停掉,
//    文件必须落盘, 行必须收敛到 completed」。
// 事故现场长这样: 主持人点工具栏「结束会议」(= 一次前端路由跳转, 后端零请求) →
// 没人停录制 → 房间撑到 LiveKit empty_timeout(300s) 才销毁 → egress 被中止 →
// 库里留下一行 error="对账判定失败: egress EG_xxx 在 LiveKit 侧已不存在(卡滞 3xx s)" 的
// failed。那一路音频永久丢失(2026-10-19 实测 id=52/54 两行即为此)。
//
// 三条断言:
//   1. 链路A 断了又在宽限期内回来(刷新页面/网络抖动) => 录制**不许**被停。
//      否则这个修复会换来一个更难查的问题:「会还在开, 后半程却没录音」。
//   2. 真正的散会(链路A 归零后无人回来) => 录制在几十秒内被推进 stopping 并收尾到
//      completed。这里**刻意不调** /api/moderate(end)、也不关转写 —— 那两个入口本来
//      就会停录制, 调了就等于在测别的代码, 而不是这条新链路。
//   3. 收尾之后房间仍在(证明是 gateway 驱动的停录, 不是房间销毁顺带掐的)。
//
// 前置: livekit-server + egress + MinIO + mssql
//       + token-service(:18890) + egress-ctl(:18889) + audio-gateway(:18882),
//       且**网关跑的是被测代码**(容器部署要先 build+up 新镜像, 见项目规则 §2 同理)。
// 用法(全程只走三个内部服务的 HTTP/WS, 不直连数据库):
//   cd backend/audio-gateway && node tests/test_recording_finalize_e2e.mjs
import { patchWebSocket } from "../../../tests/lib/internal-auth.mjs";
import RawWebSocket from "ws";
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 副作用导入(上一行)已 patch 全局 fetch: 打到 18882/18889/18890 的请求自动带内部令牌;
// WS 握手无法自定义头的那条路由不通, 故这里显式 patch WebSocket 类。
const WebSocket = patchWebSocket(RawWebSocket);

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..", "..");

for (const d of [".", "backend/audio-gateway", "backend/egress-ctl", "backend/token-service"]) {
  const f = path.join(ROOT, d, ".env");
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const API = "http://localhost:18890";   // token-service(前端同源入口): 签令牌、开转写
const CTL = "http://localhost:18889";   // egress-ctl: 查录制状态(内部令牌由 lib 自动注入)
const GW = "ws://localhost:18882/ws/audio";

const ROOM = `room-fin-${Date.now()}`;
const HOST = "Alice";
// 与被测代码同一套宽限期: 归零后等 MEETING_IDLE_GRACE_MS 才判定"真的散会"(+2s 余量)。
// 下面所有等待都以它为单位 —— 写死秒数会在有人调过那个环境变量时假绿/假红。
const GRACE = Number(process.env.MEETING_IDLE_GRACE_MS ?? 10 * 1000) + 2000;

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(base, method, p, body, token) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + p, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

/** 该房间录制行的最新状态(取本轮起的那一路) */
async function recRow(id) {
  const r = await call(CTL, "GET", `/api/recordings?room=${encodeURIComponent(ROOM)}`);
  return (r.json.recordings ?? []).find((x) => Number(x.id) === Number(id));
}
const LIVE = new Set(["starting", "recording", "stopping"]);
const DONE = new Set(["completed", "failed", "aborted"]);
async function waitUntil(fn, ms, step = 2000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(step);
  }
}

/** 打开一路链路A(注册帧即计入 roomALinks), 返回关掉它的函数。不推音频: 本用例只关心连接生命周期 */
async function openLinkA(participant) {
  const ws = new WebSocket(GW);
  await new Promise((res, rej) => {
    ws.on("open", res);
    ws.on("error", rej);
  });
  ws.send(JSON.stringify({
    link: "A", room: ROOM, participant, track: "client-aec",
    sampleRate: 16000, channels: 1, bytesPerSample: 2, asrModel: "paraformer-zh-streaming", peers: 0,
  }));
  await sleep(600); // 让服务端把 REGISTER 处理完(计数与建场是同步+一个异步落库)
  return () => new Promise((res) => { ws.on("close", res); ws.close(); });
}

const botPath = path.join(ROOT, "backend/egress-ctl/tests/audio_bot.mjs");
let bot = null;
let closeLinkA = null;
try {
  const hostToken = (await call(API, "POST", "/api/token", { room: ROOM, identity: HOST })).json.token ?? "";
  ok("主持人 join token 签发成功", !!hostToken);

  // RoomComposite 要有媒体可录, 房间里得真有人(这个 bot 全程在场: 它不是被测链路的一部分,
  // 只是让 egress 有一个健康的房间可录)。
  bot = spawn("node", [botPath, ROOM, HOST, "240", "440"], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, LK_TOKEN: hostToken },
  });
  bot.stderr.on("data", (d) => process.stdout.write(`    [bot!] ${d}`));
  await sleep(4000);

  let r = await call(API, "POST", "/api/room-state", { room: ROOM, claimHost: HOST }, hostToken);
  ok("claimHost 成功", r.status === 200 && r.json.host === HOST, `host=${r.json.host}`);

  // ---- 前置: 开转写 => 自动起录(唯一的录制启动路径, 也就是"正在进行语音转文字"的那个现场) ----
  r = await call(API, "POST", "/api/room-state", { room: ROOM, aiTranscribe: true }, hostToken);
  ok("主持人开转写 -> 联动录音成功", r.status === 200 && r.json.recording?.ok === true,
    JSON.stringify(r.json.recording));
  const started = await waitUntil(async () => {
    const list = (await call(CTL, "GET", `/api/recordings?room=${encodeURIComponent(ROOM)}`)).json.recordings ?? [];
    return list.find((x) => LIVE.has(x.status)) ?? null;
  }, 30_000);
  ok("存在进行中的录制", !!started, `status=${started?.status}`);
  const recId = started?.id;

  // ---- 1. 宽限期内重连(刷新页面)不得停录 ----
  const close1 = await openLinkA(HOST);
  await sleep(1500);
  await close1();                        // 链路A 归零 -> 服务端排定一次收尾(GRACE 之后)
  closeLinkA = await openLinkA(`${HOST}#r`); // 2s 内回来 = 刷新重连
  await sleep(GRACE + 5000);             // 跨过排定点
  const afterResume = await recRow(recId);
  ok("重连回到链路A => 录制继续(未被宽限期内的散会判定停掉)",
    ["starting", "recording"].includes(afterResume?.status), `status=${afterResume?.status}`);

  // ---- 2. 真散会: 链路A 归零且无人回来 => 自动收尾到 completed ----
  await closeLinkA();
  closeLinkA = null;
  // 先确认它被**推进**到 stopping: 这一步只可能来自 gateway 那次 stop-all。
  // 房间销毁要等 empty_timeout(300s), 本用例总共不到 1 分钟, 不可能是它掐的。
  const stopping = await waitUntil(async () => {
    const row = await recRow(recId);
    return row?.status === "stopping" || DONE.has(row?.status) ? row : null;
  }, GRACE + 30_000);
  ok("散会后录制被推进到 stopping/终态", !!stopping, `status=${stopping?.status}`);
  const final = await waitUntil(async () => {
    const row = await recRow(recId);
    return row && DONE.has(row.status) ? row : null;
  }, 60_000);
  ok("文件落盘并收尾到 completed", final?.status === "completed",
    `status=${final?.status} error=${final?.error ?? ""}`);
  ok("落盘大小 > 0", Number(final?.fileSize ?? 0) > 1000, `fileSize=${final?.fileSize}`);
  ok("时长 > 0", Number(final?.durationMs ?? 0) > 1000, `durationMs=${final?.durationMs}`);

  // ---- 3. 房间还在: 证明收尾不是"随房间销毁顺带发生"的 ----
  const st = await call(API, "GET", `/api/room-status?room=${encodeURIComponent(ROOM)}`);
  ok("录制已收尾但房间仍在(是 gateway 驱动的优雅停录)", st.json?.active === true,
    `active=${JSON.stringify(st.json?.active)}`);

  // 顺手确认这份资产真的可试听(completed 之外还要 FilePath 能签出地址)
  const url = await call(CTL, "GET", `/api/recordings/${recId}/url`);
  ok("可签出试听地址", url.status === 200 && /^https?:\/\//.test(url.json.url ?? ""),
    `status=${url.status} ${url.json.error ?? ""}`);

  // 清场: 这套开发库是全项目共用的, 别把测试造出的录音(MinIO 对象 + 库行)留在里面。
  // 走 egress-ctl 直删(它只挡"进行中"的录制, 此刻已是 completed)。
  const del = await call(CTL, "DELETE", `/api/recordings/${recId}`);
  ok("清场: 删除本轮造的录制", del.status === 200, `status=${del.status} ${del.json.error ?? ""}`);
} catch (err) {
  ok("用例执行无异常", false, err?.stack?.split("\n").slice(0, 3).join(" | ") ?? String(err));
} finally {
  try { closeLinkA?.(); } catch {}
  try { bot?.kill(); } catch {}
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

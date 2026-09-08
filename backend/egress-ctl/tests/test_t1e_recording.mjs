// Phase 1-E - 录制链路自动化验证 (RoomComposite Egress -> MinIO -> SQL Server)
//
// 流程: 创建房间(server SDK) -> 拉起 audio_bot 推流 -> POST start -> 等 10s -> POST stop
//       -> 轮询 GET /api/recordings 直到 completed -> 校验 presigned URL 可下载
//
// 为什么要自己拉 audio_bot 而不是直接录空房间: 录制请求是 sourceType=SDK 且未开
// syncSource, 但本机 LiveKit 实测仍要等房间出现**第一个发布者**才发开始信号 ——
// 空房间会以 `Start signal not received`(HTTP 412) aborted 收尾, 于是本脚本会判失败。
// bot 推的是 440Hz 正弦波(无头环境没有真麦克风), 录出来的文件可试听但不是人声;
// 真实人声验证请用浏览器入会后手动录制(tests 目录另有说明)。
//
// 用法: node tests/test_t1e_recording.mjs [roomName]
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RoomServiceClient } from "livekit-server-sdk";
// egress-ctl(:18889) 已启用内部鉴权: 导入即对内部端口自动带 token
import "../../../tests/lib/internal-auth.mjs";

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CTL = "http://localhost:18889";
const LK_URL = "http://localhost:18880";
const ROOM = process.argv[2] ?? `room-rec-e2e-${Date.now()}`;

const api = new RoomServiceClient(LK_URL, "devkey", "devsecret_please_change_in_production");

let passed = 0, failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) { passed++; console.log(`[PASS] ${name}${extra ? "  " + extra : ""}`); }
  else { failed++; console.log(`[FAIL] ${name}${extra ? "  " + extra : ""}`); }
};

async function post(path, body) {
  const res = await fetch(CTL + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
async function get(path) {
  const res = await fetch(CTL + path);
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

setTimeout(() => { console.log("[rec] WATCHDOG timeout"); process.exit(2); }, 120000);

console.log(`[rec] room=${ROOM}`);
// 1. 创建房间
await api.createRoom({ name: ROOM, emptyTimeout: 120 });
console.log("[rec] room created");

// 1.5 拉一个音频 bot 推流(见文件头): 房间没有发布者时 egress 收不到开始信号,
//     会以 `Start signal not received` aborted 收尾 —— 那不是本脚本要验的东西。
const bot = spawn("node", ["tests/audio_bot.mjs", ROOM, "BotA", "25"], {
  cwd: HERE,
  stdio: "ignore",
});
bot.on("exit", (code) => code !== 0 && console.log(`[rec] audio bot 提前退出 code=${code}`));
await new Promise((r) => setTimeout(r, 4000)); // 等 bot 入会并发布轨道

// 2. 开始录制
const start = await post("/api/recording/start", { room: ROOM, title: "E2E 自动化录制" });
check("start 返回 200 + egressId", start.status === 200 && !!start.json.egressId, JSON.stringify(start.json));
const recId = start.json.id;

// 3. 重复 start 应 409
const dup = await post("/api/recording/start", { room: ROOM });
check("重复 start 返回 409", dup.status === 409, `status=${dup.status}`);

// 4. 等 10 秒(录制内容: bot 的 440Hz 正弦波)
console.log("[rec] recording 10s...");
await new Promise((r) => setTimeout(r, 10000));

// 5. 停止录制
const stop = await post("/api/recording/stop", { room: ROOM });
check("stop 返回 200 stopping", stop.status === 200 && stop.json.status === "stopping", JSON.stringify(stop.json));

// 6. 轮询直到 completed(egress_ended webhook 收尾)
let rec = null;
for (let i = 0; i < 24; i++) {
  await new Promise((r) => setTimeout(r, 2500));
  const list = await get(`/api/recordings?room=${ROOM}&noUrl=1`);
  rec = (list.json.recordings ?? []).find((x) => x.id === recId);
  if (rec && ["completed", "failed", "aborted"].includes(rec.status)) break;
}
check("收尾后 status=completed", rec?.status === "completed", `status=${rec?.status} error=${rec?.error ?? ""}`);
check("有文件路径", !!rec?.filePath, `filePath=${rec?.filePath}`);
check("有文件大小", rec?.fileSize > 0, `size=${rec?.fileSize}`);
check("有录制时长(>=8s)", rec?.durationMs >= 8000, `duration=${rec?.durationMs}ms`);

// 7. presigned URL 可下载
if (rec?.status === "completed") {
  const urlRes = await get(`/api/recordings/${recId}/url`);
  check("presigned URL 返回 200", urlRes.status === 200 && !!urlRes.json.url);
  if (urlRes.json.url) {
    const dl = await fetch(urlRes.json.url, { headers: { Range: "bytes=0-1" } });
    check("MinIO 文件可下载(HTTP 200/206)", dl.status === 200 || dl.status === 206, `http=${dl.status}`);
    // content-type 取自上面那个 GET 响应, 不能再发 HEAD: presigned URL 是按方法签名的,
    // 只签了 GET, HEAD 会被 MinIO 判成 SignatureDoesNotMatch 而返回 403(空响应头)。
    const ct = dl.headers.get("content-type");
    console.log(`[rec] content-type=${ct} content-range=${dl.headers.get("content-range")}`);
    check("MP3 容器 content-type", String(ct).includes("audio") || String(ct).includes("mpeg"), String(ct));
  }
}

console.log(`\nRESULT: passed=${passed} failed=${failed} room=${ROOM} recId=${recId}`);
console.log(`试听: 浏览器打开 GET ${CTL}/api/recordings/${recId}/url 里的 url 字段`);
process.exit(failed ? 1 : 0);

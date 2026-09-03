// Phase 1-E - 录制链路自动化验证 (RoomComposite Egress -> MinIO -> SQL Server)
//
// 流程: 创建房间(server SDK) -> POST start -> 等 10s -> POST stop
//       -> 轮询 GET /api/recordings 直到 completed -> 校验 presigned URL 可下载
// 说明: 空房间录出来的是静音文件, 用于验证"发起->落盘->收尾->记账->下载"整条链路;
//       真实人声验证请用浏览器入会后手动录制(tests 目录另有说明)。
// 用法: node tests/test_t1e_recording.mjs
import { RoomServiceClient } from "livekit-server-sdk";
// egress-ctl(:7889) 已启用内部鉴权: 导入即对内部端口自动带 token
import "../../../tests/lib/internal-auth.mjs";

const CTL = "http://localhost:7889";
const LK_URL = "http://localhost:7880";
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
// 1. 创建房间(空房间, egress worker 加入后房间即活跃)
await api.createRoom({ name: ROOM, emptyTimeout: 120 });
console.log("[rec] room created");

// 2. 开始录制
const start = await post("/api/recording/start", { room: ROOM, title: "E2E 自动化录制" });
check("start 返回 200 + egressId", start.status === 200 && !!start.json.egressId, JSON.stringify(start.json));
const recId = start.json.id;

// 3. 重复 start 应 409
const dup = await post("/api/recording/start", { room: ROOM });
check("重复 start 返回 409", dup.status === 409, `status=${dup.status}`);

// 4. 等 10 秒(录制内容: 静音)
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
    const head = await fetch(urlRes.json.url, { method: "HEAD" });
    console.log(`[rec] content-type=${head.headers.get("content-type")} length=${head.headers.get("content-length")}`);
    check("MP3 容器 content-type", String(head.headers.get("content-type")).includes("audio") || String(head.headers.get("content-type")).includes("mpeg"), head.headers.get("content-type"));
  }
}

console.log(`\nRESULT: passed=${passed} failed=${failed} room=${ROOM} recId=${recId}`);
console.log(`试听: 浏览器打开 GET ${CTL}/api/recordings/${recId}/url 里的 url 字段`);
process.exit(failed ? 1 : 0);

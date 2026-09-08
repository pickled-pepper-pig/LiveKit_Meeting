// Phase 1-E 端到端验证(含真实媒体):
//   1) 起两个 audio_bot(不同频率正弦波)入会持续发音频
//   2) POST /api/recording/start
//   3) 等 15s -> POST /api/recording/stop
//   4) 轮询直到 completed -> 校验 MinIO 文件大小/时长/presigned 可下载
// 用法: node tests/test_t1e_realmedia.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// egress-ctl(:18889) 已启用内部鉴权: 导入即对内部端口自动带 token
import "../../../tests/lib/internal-auth.mjs";

const CTL = "http://localhost:18889";
const ROOM = `room-rec-real-${Date.now()}`;
const RECORD_SEC = 15;

let passed = 0, failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) { passed++; console.log(`[PASS] ${name}${extra ? "  " + extra : ""}`); }
  else { failed++; console.log(`[FAIL] ${name}${extra ? "  " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(p, body) {
  const res = await fetch(CTL + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
async function get(p) {
  const res = await fetch(CTL + p);
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 150000);

console.log(`[e2e] room=${ROOM}`);
// 1. 起两个 bot(各自 45s, 足够覆盖录制窗口)
const outDir = mkdtempSync(path.join(tmpdir(), "audiobot-"));
const bots = [
  spawn("node", [path.join(import.meta.dirname, "audio_bot.mjs"), ROOM, "BotA", "45", "440"], { stdio: ["ignore", "pipe", "pipe"] }),
  spawn("node", [path.join(import.meta.dirname, "audio_bot.mjs"), ROOM, "BotB", "45", "700"], { stdio: ["ignore", "pipe", "pipe"] }),
];
for (const b of bots) {
  b.stdout.on("data", (d) => process.stdout.write(String(d)));
  b.stderr.on("data", (d) => process.stderr.write(String(d)));
}
// 等 bot 入会并发几秒音频
await sleep(6000);

// 2. 开始录制
const start = await post("/api/recording/start", { room: ROOM, title: "真实媒体验证" });
check("start 200 + egressId", start.status === 200 && !!start.json.egressId, JSON.stringify(start.json));
const recId = start.json.id;

// 3. 录制 15s 后停止
await sleep(RECORD_SEC * 1000);
const stop = await post("/api/recording/stop", { room: ROOM });
check("stop 200 stopping", stop.status === 200 && stop.json.status === "stopping", JSON.stringify(stop.json));

// 4. 轮询收尾
let rec = null;
for (let i = 0; i < 30; i++) {
  await sleep(2500);
  const list = await get(`/api/recordings?room=${ROOM}&noUrl=1`);
  rec = (list.json.recordings ?? []).find((x) => x.id === recId);
  if (rec && ["completed", "failed", "aborted"].includes(rec.status)) break;
}
check("收尾 status=completed", rec?.status === "completed", `status=${rec?.status} err=${rec?.error ?? ""}`);
check("有文件路径", !!rec?.filePath, rec?.filePath);
check("文件大小 > 10KB", rec?.fileSize > 10_000, `size=${rec?.fileSize}`);
check(`时长约 ${RECORD_SEC}s (12~20s)`, rec?.durationMs >= 12000 && rec?.durationMs <= 20000, `dur=${rec?.durationMs}ms`);

// 5. presigned 下载并校验 MP3 头
const urlRes = await get(`/api/recordings/${recId}/url`);
check("presigned URL 200", urlRes.status === 200 && !!urlRes.json.url);
if (urlRes.json.url) {
  const f = path.join(outDir, "rec.mp3");
  const res = await fetch(urlRes.json.url);
  const buf = Buffer.from(await res.arrayBuffer());
  const { writeFileSync } = await import("node:fs");
  writeFileSync(f, buf);
  check("下载成功且体积一致", res.status === 200 && buf.length > 10_000 && Math.abs(buf.length - rec.fileSize) < 16, `downloaded=${buf.length} expect=${rec.fileSize}`);
  const head = buf.subarray(0, 3).toString("latin1");
  check("MP3 帧头(ID3 或 0xFF sync)", head === "ID3" || buf[0] === 0xff, `head=${JSON.stringify(head)} b0=0x${buf[0]?.toString(16)}`);
  console.log(`[e2e] 已下载 ${f} (${buf.length}B) -> 可用 ffmpeg -i ${f} 或播放器试听`);
}

for (const b of bots) b.kill("SIGTERM");
console.log(`\nRESULT: passed=${passed} failed=${failed} room=${ROOM} recId=${recId}`);
process.exit(failed ? 1 : 0);

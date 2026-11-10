// 存量录音的逐场音文校准回填（新录音由 finalize 挂钩自动校准，见 recordingService.calibrateSkew）。
//
// 在 egress-ctl 容器内跑（DB/S3 的 env 与服务同源，天然可达）：
//   node /app/backend/egress-ctl/scripts/fix-recording-skew.mjs            # dry-run 只报值
//   node /app/backend/egress-ctl/scripts/fix-recording-skew.mjs --apply   # 写库
// 可选 --id 117 只跑某条。幂等：重跑会重算并覆盖 SkewMs。

import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { calibrateSkew } from "../src/skewCalibrate.js";
import { RecordingStore } from "../src/recordingStore.js";

const apply = process.argv.includes("--apply");
const idIdx = process.argv.indexOf("--id");
const onlyId = idIdx >= 0 ? Number(process.argv[idIdx + 1]) : null;

const store = new RecordingStore({
  host: process.env.DB_HOST ?? "localhost",
  port: Number(process.env.DB_PORT ?? 18433),
  user: process.env.DB_USER ?? "sa",
  password: process.env.DB_PASSWORD ?? "",
  database: process.env.DB_NAME ?? "Framework_Silan",
  tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
  encrypt: (process.env.DB_ENCRYPT ?? "false") === "true",
});
await store._getPool(); // 首次连接自动执行幂等 DDL(含 SkewMs 列)

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT ?? "http://localhost:18900",
  region: process.env.S3_REGION ?? "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY ?? "livikitmgmt",
    secretAccessKey: process.env.S3_SECRET_KEY ?? "livikitmgmt_secret",
  },
});
const bucket = process.env.S3_BUCKET ?? "egress";

const rows = (await store.list({ limit: 500 })).filter((r) => r.status === "completed" && r.meetingId && r.filePath);
const targets = onlyId ? rows.filter((r) => r.id === onlyId) : rows;
console.log(`completed 且有场次/文件的录音 ${rows.length} 条${onlyId ? `，命中 ${targets.length} 条` : ""}；模式=${apply ? "APPLY" : "DRY-RUN"}`);

let ok = 0, skip = 0, failed = 0;
for (const rec of targets) {
  try {
    const windows = await store.transcriptWindows(rec.meetingId);
    if (windows.length < 20) {
      console.log(`  skip    #${rec.id} ${rec.filePath}  转写窗不足(${windows.length})`);
      skip++;
      continue;
    }
    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: rec.filePath }));
    const buf = Buffer.from(await obj.Body.transformToByteArray());
    const r = await calibrateSkew({
      mp3Buffer: buf,
      windows,
      recStartMs: new Date(rec.startedAt).getTime(),
      log: () => {},
    });
    if (r.skewMs == null) {
      console.log(`  untrust #${rec.id} ${rec.filePath}  ${r.reason} (corr ${r.corr.toFixed(2)})`);
      skip++;
      continue;
    }
    if (apply) await store.setSkew(rec.id, r.skewMs, r.skewRatePpm ?? 0);
    console.log(`  ${apply ? "fixed" : "would "} #${rec.id} ${rec.filePath}  skew=${r.skewMs}ms rate=${r.skewRatePpm ?? 0}ppm corr=${r.corr.toFixed(2)}`);
    ok++;
  } catch (e) {
    failed++;
    console.log(`  ERROR   #${rec.id} ${rec.filePath}: ${e.message}`);
  }
}
console.log(`完成：校准 ${ok}，跳过/不可信 ${skip}，失败 ${failed}${!apply && ok ? "（dry-run 未写库，加 --apply 执行）" : ""}`);
await store.close().catch(() => {});
process.exit(failed > 0 ? 1 : 0);

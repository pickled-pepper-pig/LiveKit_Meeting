// 录音保留策略验证: store.listExpired 的圈定口径 + service.purgeExpired 的删除行为
//
// 被测口径(全是设计上刻意选出来的, 回归时要防的就是它们被改动):
//   1. 只圈终态 —— 30 天前的"进行中"录制绝不能被策略删(还在写的文件=最坏事故)
//   2. 按 StartedAt 判定(与历史页展示排序同口径), 不是 EndedAt
//   3. 未超期的新录制不动
//   4. MinIO 对象不存在时删除照常成功("对象丢了账本行在"的孤儿行要能被清掉)
//   5. purge 幂等: 第二轮 scanned=0
//
// 依赖: mssql-dev + MinIO 在跑(真实删除路径, 不 fake)。
// 用法: node tests/test_recording_retention.mjs
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RecordingStore } from "../src/recordingStore.js";
import { RecordingService } from "../src/recordingService.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..", "..");
// DB 凭据历史上在 audio-gateway/.env(egress-ctl 靠代码默认值), 与既有 e2e 同样逐目录加载
for (const d of ["backend/audio-gateway", "backend/egress-ctl", "."]) {
  const f = path.join(ROOT, d, ".env");
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const pfx = process.env.DB_TABLE_PREFIX ?? "";
const ROOM = `ret-policy-${Date.now()}`;
const store = new RecordingStore({
  host: process.env.DB_HOST ?? "localhost",
  port: Number(process.env.DB_PORT ?? 18433),
  user: process.env.DB_USER ?? "sa",
  password: process.env.DB_PASSWORD ?? "",
  database: process.env.DB_NAME ?? "Framework_Silan",
  tablePrefix: pfx,
});
// purgeExpired/removeMany 不触达 egress, 给个空壳即可; S3 用真实配置(删除路径不 fake)
const svc = new RecordingService({
  egress: {},
  store,
  s3: {
    endpoint: process.env.S3_ENDPOINT ?? "http://localhost:18900",
    accessKey: process.env.S3_ACCESS_KEY ?? "livikitmgmt",
    secretKey: process.env.S3_SECRET_KEY ?? "livikitmgmt_secret",
    bucket: process.env.S3_BUCKET ?? "egress",
  },
  tablePrefix: pfx,
});

const ids = new Set();
async function seed({ status, daysAgo, withFile }) {
  const egressId = `eg-${ROOM}-${Math.random().toString(36).slice(2, 8)}`;
  const id = await store.create({ room: ROOM, meetingId: null, egressId, filePath: null, title: "t" });
  ids.add(id);
  const pool = await store._getPool();
  if (status !== "recording") {
    await store.finalize(egressId, { status, filePath: withFile ? `recordings/${ROOM}/gone-${id}.mp3` : null });
  }
  // 回填历史时间(UTC 口径与 DATEADD 一致); 文件 key 指向从未上传过的对象 —— 验证幂等
  if (daysAgo > 0) {
    await pool.request().input("id", id)
      .query(`UPDATE dbo.${pfx}Recording SET StartedAt = DATEADD(day, -${Math.trunc(daysAgo)}, SYSUTCDATETIME()) WHERE Id = @id;`);
  }
  return id;
}

try {
  // A: 30 天前的 completed(对象"已丢失"的孤儿行)  B: 今天的 completed
  // C: 30 天前的 recording(卡死的进行中)           D: 30 天前的 failed
  const [idA, idB, idC, idD] = [
    await seed({ status: "completed", daysAgo: 30, withFile: true }),
    await seed({ status: "completed", daysAgo: 0, withFile: true }),
    await seed({ status: "recording", daysAgo: 30 }),
    await seed({ status: "failed", daysAgo: 30 }),
  ];
  console.log(`  (seed A=${idA} B=${idB} C=${idC} D=${idD} room=${ROOM})`);

  const pool = await store._getPool();
  const qId = async (sql) => (await pool.request().query(sql)).recordset.map((r) => Number(r.Id));

  // 1. 圈定口径
  const expired = await store.listExpired(7, 500);
  const expIds = expired.map((r) => r.id);
  const mine = expIds.filter((id) => ids.has(id));
  ok("30 天前终态被圈中(A/D)", mine.includes(idA) && mine.includes(idD), `mine=${JSON.stringify(mine)}`);
  ok("未超期的新录制不在列(B)", !expIds.includes(idB));
  ok("30 天前的进行中录制不在列(C)", !expIds.includes(idC));

  // 2. 删除行为
  const r1 = await svc.purgeExpired(7, 500);
  ok("purge 删除了两条超期终态", r1.deleted >= 2, JSON.stringify(r1));
  ok("purge 无失败(对象不存在视为成功)", r1.failed === 0, r1.lastError);
  const left = await qId(`SELECT Id FROM dbo.${pfx}Recording WHERE Id IN (${idA},${idB},${idC},${idD});`);
  ok("A/D 库行已删", !left.includes(idA) && !left.includes(idD), `left=${JSON.stringify(left)}`);
  ok("B/C 库行完好", left.includes(idB) && left.includes(idC), `left=${JSON.stringify(left)}`);

  // 3. 幂等
  const r2 = await svc.purgeExpired(7, 500);
  const r2mine = (await store.listExpired(7, 500)).filter((x) => ids.has(x.id));
  ok("二次 purge 不再命中本用例的行", r2mine.length === 0, JSON.stringify(r2));

  // 4. limit 生效
  const capped = await store.listExpired(7, 1);
  ok("limit 分批生效", capped.length <= 1, `len=${capped.length}`);
} catch (err) {
  ok("用例执行无异常", false, err?.stack?.split("\n").slice(0, 3).join(" | ") ?? String(err));
} finally {
  try {
    const pool = await store._getPool();
    await pool.request().input("room", ROOM).query(`DELETE FROM dbo.${pfx}Recording WHERE RoomName = @room;`);
    await store.close();
  } catch { /* 清理尽力而为 */ }
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

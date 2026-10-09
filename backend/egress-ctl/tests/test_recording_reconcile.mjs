// A1 - 录制状态机对账兜底 端到端验证
//
// 背景: 终态此前只由 egress_ended webhook 写入; 丢一条 webhook, 记录就永久卡在
// 非终态 -> 同房间 start 409 + delete 409 的死锁, 且无任何自愈路径。
//
// 覆盖:
//   [对账核心场景] 录制进行中 kill 掉 egress-ctl(进程死亡, webhook 必然丢失)
//     -> 通过 LiveKit API 停止 egress(egress 正常落盘结束)
//     -> 重启 egress-ctl: 启动补扫用 listEgress 查到已终态, 补收尾 completed
//        (不依赖 webhook、不依赖重启即丢的内存 expectedKey)
//     -> 同房间再开录 200(死锁解开)、卡死记录可删除、webhook 断链由对账兜底
//   [reconcile 单元语义] (mock egress client, 不依赖 livekit)
//     - LiveKit 查无此 egress 且已超时 -> failed
//     - 未超时的消失 egress -> 不动(不误杀)
//     - egress 服务异常(非"不存在") -> 跳过本轮
//     - 无 egressId 的陈旧行 -> failed; 新鲜行 -> 不动
//     - force-fail: 非终态 -> aborted(顺带 stopEgress), 终态幂等
//
// 前置: livekit + egress-ctl 可被 scripts/start-all.sh 拉起 + mssql-dev + minio
// 用法: node tests/test_recording_reconcile.mjs
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import sql from "mssql";
import { LiveKitAPI } from "livekit-server-sdk";
import { RecordingService } from "../src/recordingService.js";
// egress-ctl 已启用内部鉴权(/health 除外): 导入即对内部端口自动带 token
import "../../../tests/lib/internal-auth.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
function loadDotenv(dir) {
  const f = path.join(dir, ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadDotenv(path.join(here, ".."));

// SQL Server 表名前缀: 服务器(公司库)为 "Meet_", 本地库为 ""
const pfx = process.env.DB_TABLE_PREFIX ?? "";

const CTL = "http://localhost:18889";
const ROOT3 = path.resolve(here, "..", "..", ".."); // livekit_meeting/
const SUF = Date.now();
const ROOM = `room-rec-${SUF}`;
const FAKE = `EG_fake_${SUF}`;

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (p, body) => {
  const r = await fetch(CTL + p, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const del = async (id) => {
  const r = await fetch(`${CTL}/api/recordings/${id}`, { method: "DELETE" });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const restartCtl = async () => {
  execSync(`kill $(lsof -ti tcp:18889 -sTCP:LISTEN) 2>/dev/null; true`, { stdio: "ignore" });
  await sleep(1000);
  execSync(`( nohup ./scripts/start-all.sh egress-ctl > /tmp/egress-ctl-test.log 2>&1 < /dev/null & )`, { cwd: ROOT3, stdio: "ignore" });
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    try {
      const r = await fetch(CTL + "/health");
      if (r.ok) return true;
    } catch {}
  }
  return false;
};

let pool, bot;
const fakeIds = [];
async function dbStatus(id) {
  const row = await pool.request().input("id", sql.BigInt, id).query(`SELECT Status FROM dbo.${pfx}Recording WHERE Id=@id;`);
  return row.recordset[0]?.Status ?? null;
}
/** 注入一条非终态行(egressId 在 LiveKit 侧不存在); ageMin 控制陈旧度 */
async function injectStuck({ status, egressId = null, ageMin = 0 }) {
  const r = await pool.request()
    .input("room", sql.NVarChar, ROOM)
    .input("status", sql.NVarChar, status)
    .input("egress", sql.NVarChar, egressId)
    .input("age", sql.Int, ageMin)
    .query(`INSERT INTO dbo.${pfx}Recording (RoomName, EgressId, Status, FilePath, StartedAt, UpdatedAt)
            OUTPUT inserted.Id
            VALUES (@room, @egress, @status, N'recordings/_reconcile_test/orphan.mp3',
                    dateadd(minute, -@age, SYSUTCDATETIME()), dateadd(minute, -@age, SYSUTCDATETIME()));`);
  const id = Number(r.recordset[0].Id);
  fakeIds.push(id);
  return id;
}

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 240000);

try {
  pool = await new sql.ConnectionPool({
    server: process.env.DB_HOST ?? "localhost",
    port: Number(process.env.DB_PORT ?? 18433),
    database: process.env.DB_NAME ?? "Framework_Silan",
    tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
    user: process.env.DB_USER ?? "sa",
    password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
    options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
  }).connect();

  // ================= E2E: 进程重启丢 webhook -> 重启后自动收尾 =================
  bot = spawn("node", [path.join(here, "audio_bot.mjs"), ROOM, "Host", "300", "440"], { stdio: ["ignore", "pipe", "pipe"] });
  bot.stderr.on("data", (d) => process.stdout.write(`    [bot!] ${d}`));
  await sleep(5000);

  const started = await post("/api/recording/start", { room: ROOM, title: "对账测试" });
  ok("开始录制 -> 200", started.status === 200, `status=${started.status} ${started.json.error ?? ""}`);
  const recId = started.json.id;
  const egressId = started.json.egressId;
  await sleep(10000);

  // kill 掉 egress-ctl: 此刻 egress_ended webhook 要么丢失、要么靠 livekit 自身重试补投
  execSync(`kill $(lsof -ti tcp:18889 -sTCP:LISTEN) 2>/dev/null; true`, { stdio: "ignore" });
  await sleep(1000);
  const api = new LiveKitAPI({
    host: process.env.LIVEKIT_SERVER_URL ?? "http://localhost:18880",
    apiKey: "devkey",
    secret: process.env.LIVEKIT_API_SECRET ?? "devsecret_please_change_in_production",
  });
  await api.egress.stopEgress(egressId); // egress 正常结束并落盘, 但 webhook 无人接收
  await sleep(3000);

  const up = await restartCtl();
  ok("egress-ctl 重启成功", up);
  let s1 = null;
  for (let i = 0; i < 30 && !["completed", "failed", "aborted"].includes(s1); i++) {
    await sleep(1000);
    s1 = await dbStatus(recId);
  }
  ok("重启后自动收尾到终态(启动对账或 webhook 重试, 无需人工)", ["completed", "aborted"].includes(s1), `status=${s1}`);

  // ================= E2E: 真实 LiveKit + 真实库上的对账补收尾(精确归因) =================
  // 伪造"webhook 丢失"现场: 把已 completed 的行改回 recording 且时间戳陈旧。
  // 该 egress 在 LiveKit 侧已终态且带 fileResults, reconcile 必须查出来补收尾,
  // 且文件元数据(size/duration/key)不丢失 —— 这是对账的核心承诺, 全链路无 mock。
  if (s1 === "completed") {
    await pool.request().input("id", sql.BigInt, recId)
      .query(`UPDATE dbo.${pfx}Recording SET Status=N'recording', FileSize=NULL, DurationMs=NULL, EndedAt=NULL,
              UpdatedAt=dateadd(minute,-10,SYSUTCDATETIME()) WHERE Id=@id;`);
    const blocked = await post("/api/recording/start", { room: ROOM });
    ok("卡死期间同房间再开录 -> 409(死锁存在)", blocked.status === 409, `status=${blocked.status} ${blocked.json.error ?? ""}`);
    const rec = await post("/api/recording/reconcile");
    ok("reconcile 从真实 LiveKit 补收尾", rec.status === 200 && rec.json.finalized >= 1, JSON.stringify(rec.json));
    const row = await pool.request().input("id", sql.BigInt, recId)
      .query(`SELECT Status, FileSize, DurationMs FROM dbo.${pfx}Recording WHERE Id=@id;`);
    const r0 = row.recordset[0];
    ok("补收尾后状态/文件元数据齐全", r0?.Status === "completed" && Number(r0.FileSize) > 0 && Number(r0.DurationMs) > 0,
      `status=${r0?.Status} size=${r0?.FileSize} dur=${r0?.DurationMs}`);
    const started2 = await post("/api/recording/start", { room: ROOM });
    ok("对账后同房间再开录 -> 200(死锁解开)", started2.status === 200, `status=${started2.status} ${started2.json.error ?? ""}`);
    if (started2.json.id) {
      const st = await post("/api/recording/stop", { room: ROOM });
      ok("第二条录制正常停止(常规链路未破坏)", st.status === 200, `status=${st.status}`);
      let s2 = null;
      for (let i = 0; i < 30 && !["completed", "failed", "aborted"].includes(s2); i++) {
        await sleep(1000);
        s2 = await dbStatus(started2.json.id);
      }
      ok("第二条录制收尾到终态", ["completed", "failed", "aborted"].includes(s2), `status=${s2}`);
      const d2 = await del(started2.json.id);
      ok("第二条记录可删除 -> 200", d2.status === 200, `status=${d2.status}`);
    }
    const rec2 = await post("/api/recording/reconcile");
    ok("reconcile 幂等(无 live 行可查)", rec2.status === 200 && rec2.json.checked === 0, JSON.stringify(rec2.json));
  }
  const d1 = await del(recId);
  ok("补收尾的记录可删除 -> 200", d1.status === 200 && d1.json.deleted === true, `status=${d1.status}`);

  // ================= 单元语义: mock store/egress, 驱动真实 reconcile =================
  const mkSvc = ({ rows, listEgress, graceMs = 300_000 }) => {
    const calls = { finalized: [], terminated: [] };
    const svc = new RecordingService({
      egress: { listEgress, stopEgress: async () => {} },
      store: {
        listLive: async () => rows,
        finalize: async (egressId, o) => { calls.finalized.push([egressId, o.status, o.filePath]); },
        forceTerminate: async (id, o) => { calls.terminated.push([id, o.status]); return true; },
        getById: async () => null,
      },
      s3: {},
      log: () => {},
      reconcileGraceMs: graceMs,
    });
    return { svc, calls };
  };

  // 1) 查无此 egress(twirp unknown) + 超时 -> failed; 未超时 -> 不动
  {
    const { svc, calls } = mkSvc({
      rows: [
        { id: 1, egressId: "EG_stale", roomName: "r", filePath: "k1", ageMs: 600_000 },
        { id: 2, egressId: "EG_fresh", roomName: "r", filePath: "k2", ageMs: 10_000 },
      ],
      listEgress: async () => { throw new Error("twirp error unknown: egress does not exist"); },
    });
    await svc.reconcile();
    ok("查无此 egress 且超时 -> failed", calls.terminated.length === 1 && calls.terminated[0][0] === 1 && calls.terminated[0][1] === "failed", JSON.stringify(calls.terminated));
    ok("未超时的消失 egress -> 不误杀", !calls.terminated.some(([id]) => id === 2) && calls.finalized.length === 0);
  }

  // 2) 服务异常(非"不存在") -> 跳过本轮, 不收尾不判死
  {
    const { svc, calls } = mkSvc({
      rows: [{ id: 3, egressId: "EG_z", roomName: "r", filePath: "k", ageMs: 9_000_000 }],
      listEgress: async () => { throw new Error("connect ECONNREFUSED"); },
    });
    await svc.reconcile();
    ok("egress 服务抖动 -> 跳过本轮", calls.finalized.length === 0 && calls.terminated.length === 0);
  }

  // 3) LiveKit 已终态 -> 走真实 _finalizeFromInfo 补收尾; 仍在跑 -> 不动
  {
    const { svc, calls } = mkSvc({
      rows: [
        { id: 4, egressId: "EG_done", roomName: "r", filePath: "k", ageMs: 60_000 },
        { id: 5, egressId: "EG_run", roomName: "r", filePath: "k", ageMs: 86_400_000 },
      ],
      listEgress: async ({ egressId }) =>
        egressId === "EG_done"
          ? [{ egressId, status: 3, fileResults: [{ location: "http://minio:9000/egress/rec/a.mp3", size: 123n, duration: 5_000_000_000n }], error: "" }]
          : [{ egressId, status: 1, fileResults: [], error: "" }],
    });
    const r = await svc.reconcile();
    ok("LiveKit 已终态 -> 补收尾 completed(key 从 location 解析)", calls.finalized.length === 1 && calls.finalized[0][1] === "completed" && calls.finalized[0][2] === "rec/a.mp3", JSON.stringify(calls.finalized));
    ok("LiveKit 仍在跑 -> 不动(哪怕本地很陈旧)", r.checked === 2 && r.finalized === 1 && calls.terminated.length === 0, JSON.stringify(r));
  }

  // 4) 无 egressId: 陈旧 -> failed, 新鲜 -> 不动
  {
    const { svc, calls } = mkSvc({
      rows: [{ id: 6, egressId: null, ageMs: 600_000 }, { id: 7, egressId: null, ageMs: 10_000 }],
      listEgress: async () => [],
    });
    await svc.reconcile();
    ok("无 egressId: 陈旧判死, 新鲜不动", calls.terminated.length === 1 && calls.terminated[0][0] === 6 && calls.terminated[0][1] === "failed", JSON.stringify(calls.terminated));
  }

  // ================= 真实库: force-fail 逃生口 =================
  const ffId = await injectStuck({ status: "recording", egressId: `${FAKE}_ff`, ageMin: 0 });
  const ff = await post("/api/recording/force-fail", { id: ffId, reason: "测试逃生口" });
  ok("force-fail -> aborted(changed)", ff.status === 200 && ff.json.status === "aborted" && ff.json.changed === true, JSON.stringify(ff.json));
  ok("force-fail 后库状态 aborted", (await dbStatus(ffId)) === "aborted");
  const delFf = await del(ffId);
  ok("aborted 记录可删除 -> 200", delFf.status === 200 && delFf.json.deleted === true, `status=${delFf.status}`);
  const ff2 = await post("/api/recording/force-fail", { id: ffId });
  ok("force-fail 对已删/终态行不报错", ff2.status === 200 || ff2.status === 404, `status=${ff2.status}`);

  // ================= 真实库: 对账对消失 egress 的超时判定 =================
  const staleId = await injectStuck({ status: "recording", egressId: `${FAKE}_stale`, ageMin: 10 });
  const rec2 = await post("/api/recording/reconcile");
  ok("陈旧消失 egress -> reconcile 判定 failed", rec2.json.failed >= 1 && (await dbStatus(staleId)) === "failed", JSON.stringify(rec2.json));
  const freshId = await injectStuck({ status: "recording", egressId: `${FAKE}_fresh`, ageMin: 0 });
  await post("/api/recording/reconcile");
  ok("未超时的消失 egress -> 库端不误杀", (await dbStatus(freshId)) === "recording");
} finally {
  try { await pool?.request().query(`DELETE FROM dbo.${pfx}Recording WHERE RoomName = N'${ROOM}';`); } catch {}
  try { await pool?.close(); } catch {}
  bot?.kill();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

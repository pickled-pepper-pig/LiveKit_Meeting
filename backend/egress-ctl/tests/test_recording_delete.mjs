// 录音删除功能端到端验证
//
// 覆盖(2026-10 口径: 录音是跟随转写开关的会议级共享资产, 会中没有删除场景):
//   1. 会议进行中删除 -> 403(主持人/成员都拒; 旧的"进行中 409、主持人可删"两条断言
//      都属于已被推翻的"每人一路仅自己可删"模型)。匿名更早一步 -> 401。
//   2. 归属一律按录音 id 从库里反查: 自报 ?room=(缺省/假房名)不再参与判定,
//      因此"编个已消失的房名"删不走进行中的录音(收口前正是这条洞)。
//   3. 会后删除 -> 按 vis=full 放行(主持人必然在内; 只有 join token 却从未入会的人 vis=meta
//      仍被拒): DB 行与 MinIO 对象都被清掉。
//   4. 再删同一条 -> 404(匿名则仍是 401, 不暴露存在性)。
//
// 前置: livekit + token-service(18890) + egress-ctl(18889) + mssql-dev + minio
// 用法: node tests/test_recording_delete.mjs
// /api/token 已带准入判定: 本脚本用随机房名 + 自报 identity, 靠内部令牌走旁路(见该 lib 注释)
import "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "mssql";
import { S3Client, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..", "..");
function loadDotenv(dir) {
  const f = path.join(dir, ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadDotenv(path.join(ROOT, "backend", "egress-ctl"));

// SQL Server 表名前缀: 服务器(公司库)为 "Meet_", 本地库为 ""
const pfx = process.env.DB_TABLE_PREFIX ?? "";

const API = "http://localhost:18890";
const ROOM = `room-del-${Date.now()}`;

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// extraHeaders: 需要压过 internal-auth.mjs 自动注入的 x-internal-token 时用(见用例 2b)。
// 那个 lib 只在 header 缺席时补, 所以显式给一个假值就能造出"真匿名"的请求。
const call = async (method, p, body, token, extraHeaders) => {
  const isPost = method === "POST";
  const headers = {};
  if (isPost) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  Object.assign(headers, extraHeaders ?? {});
  const r = await fetch(API + p, {
    method,
    headers,
    body: isPost ? JSON.stringify(body ?? {}) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const post = (p, body, token) => call("POST", p, body, token);

// 压掉 internal-auth lib 自动注入的内部令牌旁路, 用来验"真实浏览器视角"下的权限判定。
// 凡是要证明"某人能不能做某事"的用例都要带上它, 否则测到的永远是旁路(假绿)。
const NO_BYPASS = { "x-internal-token": "not-the-internal-token" };

// 收尾轮询最长 60s + 等房间销毁最长 40s(见用例 4), 上限相应放宽
setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 300000);

const botPath = path.join(here, "audio_bot.mjs");
// 主持人权限现在取自 join token(验签 + identity 取 JWT sub), 令牌在房间创建前签发
// -> 两人都拿到乐观授予的 roomAdmin, 最终仲裁仍是 meta.host === identity。
const hostToken = (await post("/api/token", { room: ROOM, identity: "Host" })).json.token ?? "";
const guestToken = (await post("/api/token", { room: ROOM, identity: "Guest" })).json.token ?? "";
const bot = spawn("node", [botPath, ROOM, "Host", "120", "440"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, LK_TOKEN: hostToken },
});
bot.stderr.on("data", (d) => process.stdout.write(`    [bot!] ${d}`));
await sleep(4000);

let pool, s3;
try {
  await post("/api/room-state", { room: ROOM, claimHost: "Host" }, hostToken);
  const started = await post("/api/recording/start", { room: ROOM, title: "删除测试" }, hostToken);
  ok("开始录制 -> 200", started.status === 200, `status=${started.status} ${started.json.error ?? ""}`);
  const recId = started.json.id;

  await sleep(8000);

  // 1. 会议进行中删除 -> 403(主持人也不行: 录音是全场共享资产, 会中删除无正当场景)
  const delLive = await call("DELETE", `/api/recordings/${recId}?room=${ROOM}`, null, hostToken);
  ok("会中主持人删除 -> 403(会议未结束)", delLive.status === 403, `status=${delLive.status} ${delLive.json.error ?? ""}`);

  // 2. 非主持人同样 403(理由与身份无关: 只看"会开完了没", 这条规则排在权限判定之前)
  const delGuest = await call("DELETE", `/api/recordings/${recId}?room=${ROOM}`, null, guestToken);
  ok("会中非主持人删除 -> 403", delGuest.status === 403, `status=${delGuest.status} ${delGuest.json.error ?? ""}`);

  // 2b. 真匿名 -> 401。收口前这条链**完全不看身份**, 匿名也能走到"会开完了没"那一步;
  //     现在第一道就问身份, 匿名连"会开没开"都问不出来(不给从状态码差异里枚举的空间)。
  //     必须显式压掉内部令牌: 本脚本顶部导入的 internal-auth lib 会自动带 x-internal-token,
  //     不压掉的话这里测的是"旁路", 不是"匿名"。
  const delNoAuth = await call("DELETE", `/api/recordings/${recId}?room=${ROOM}`, null, null, NO_BYPASS);
  ok("会中无令牌删除 -> 401", delNoAuth.status === 401, `status=${delNoAuth.status} ${delNoAuth.json.error ?? ""}`);

  // 2c. 归属一律按 id 从库里反查, 调用方自报的 ?room= 不再参与判定。
  //     这条钉的是被关掉的真洞: 从前"报一个已经不存在的房名"就让护栏当成"会散了",
  //     于是**正在进行中**的录音可以被任何人按 id 删掉(下面用例 4 从前就是这么写的)。
  const delFake = await call("DELETE", `/api/recordings/${recId}?room=room-gone-${Date.now()}`, null, hostToken);
  ok("会中配假房名删除 -> 仍 403", delFake.status === 403, `status=${delFake.status} ${delFake.json.error ?? ""}`);

  // 2d. 省略 ?room 也能正确判定(归属不依赖调用方) —— 从前这里回 400"必须带 room",
  //     那是因为除了自报的房名之外服务端无从知道这是哪场, 现在有了真来源就不需要了。
  const delNoRoom = await call("DELETE", `/api/recordings/${recId}`, null, hostToken);
  ok("不带 room 删除 -> 403 而非 400", delNoRoom.status === 403, `status=${delNoRoom.status} ${delNoRoom.json.error ?? ""}`);

  // 三次被拒的请求都不该产生任何删除: 录音仍在进行
  const stillLive = ((await call("GET", `/api/recordings?room=${ROOM}`)).json.recordings ?? [])
    .find((x) => Number(x.id) === Number(recId));
  ok("被拒后录音仍在(未产生任何删除)", !!stillLive && stillLive.status !== "deleted",
    `status=${stillLive?.status ?? "查不到"}`);

  await post("/api/recording/stop", { room: ROOM }, hostToken);

  // 等 webhook 收尾到 completed
  pool = await new sql.ConnectionPool({
    server: process.env.DB_HOST ?? "localhost",
    port: Number(process.env.DB_PORT ?? 18433),
    database: process.env.DB_NAME ?? "Framework_Silan",
    tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
    user: process.env.DB_USER ?? "sa",
    password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
    options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
  }).connect();

  let filePath = null, status = "";
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const row = await pool.request().input("id", sql.BigInt, recId)
      .query(`SELECT Status, FilePath FROM dbo.${pfx}Recording WHERE Id=@id;`);
    status = row.recordset[0]?.Status ?? "";
    filePath = row.recordset[0]?.FilePath ?? null;
    if (["completed", "failed", "aborted"].includes(status)) break;
  }
  ok("录音收尾到 completed", status === "completed", `status=${status}`);

  // 4. 会后删除(历史页场景): 走**真实的结束会议流程**把房间销毁, 再以主持人身份删。
  //    从前这一步是"随便编一个不存在的房名 + 不带令牌"糊过去的 —— 那正是被关掉的洞
  //    (见 2c), 也意味着这条用例从来没验过真实归属与真实身份。
  //    现在必须等房间真的消失: 会中禁删那条规则排在权限之前, 房间还在就该 403。
  bot.kill();
  const ended = await post("/api/moderate", { room: ROOM, end: true }, hostToken);
  ok("主持人结束会议 -> 200", ended.status === 200, `status=${ended.status} ${ended.json.error ?? ""}`);
  let roomGone = false;
  for (let i = 0; i < 20 && !roomGone; i++) {
    await sleep(2000);
    const st = await call("GET", `/api/room-status?room=${encodeURIComponent(ROOM)}`);
    roomGone = st.status === 200 && st.json.active !== true;
  }
  ok("房间已随结束会议销毁", roomGone, "等 40s 仍存在");

  //   ⚠ 这两条都必须带 NO_BYPASS: internal-auth lib 给 18890 的每个请求注入**真**内部令牌,
  //   而 mayDeleteRoomMedia 第一行就是内部令牌旁路 —— 不压掉的话这里测的是旁路,
  //   "外人删不掉"这条规则永远显示为通过(假绿)。真正的浏览器请求不带那个 header。
  //   Guest 只有 join token、从未真正入会 => 不在该场参会名单里 => vis=meta => 403。
  //   (门槛本身是 vis=full, 与读取同一条线; "真入会的成员能不能删"见 test_recording_sharing_e2e
  //   的用例 6 —— 那条要等名单合并落库, 只有那边具备真实建档链路。)
  const delGuestDone = await call("DELETE", `/api/recordings/${recId}`, null, guestToken, NO_BYPASS);
  ok("会后非本场成员删除 -> 403(vis≠full)", delGuestDone.status === 403,
    `status=${delGuestDone.status} ${delGuestDone.json.error ?? ""}`);
  // 光看状态码会漏掉一整类 bug: 把关函数曾把无返回值的 send() 当哨兵返回, 于是 403 发完
  // 照旧往下删 —— 响应全对, 文件却已经没了。这条查库断言才是真闸门生效的证据。
  const afterGuest = await pool.request().input("id", sql.BigInt, recId)
    .query(`SELECT COUNT(*) AS c FROM dbo.${pfx}Recording WHERE Id=@id;`);
  ok("非本场成员被拒后库行仍在(拒绝确实中止了删除)", Number(afterGuest.recordset[0].c) === 1,
    `行数=${afterGuest.recordset[0].c}`);

  const delDone = await call("DELETE", `/api/recordings/${recId}`, null, hostToken, NO_BYPASS);
  ok("会后主持人删除 -> 200(主持人必然 vis=full)", delDone.status === 200,
    `status=${delDone.status} ${delDone.json.error ?? ""}`);
  ok("delete 响应回显 id", Number(delDone.json.id) === Number(recId), `id=${delDone.json.id}`);

  const row2 = await pool.request().input("id", sql.BigInt, recId)
    .query(`SELECT COUNT(*) AS c FROM dbo.${pfx}Recording WHERE Id=@id;`);
  ok("DB 行已删除", Number(row2.recordset[0].c) === 0);

  // MinIO 对象已删除(HeadObject -> NotFound)
  s3 = new S3Client({
    endpoint: process.env.S3_ENDPOINT ?? "http://localhost:18900",
    region: process.env.S3_REGION ?? "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? "livikitmgmt",
      secretAccessKey: process.env.S3_SECRET_KEY ?? "livikitmgmt_secret",
    },
  });
  const bucket = process.env.S3_BUCKET ?? "egress";
  let gone = false;
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: filePath }));
  } catch (e) {
    gone = ["NotFound", "NoSuchKey"].includes(e.name) || e.$metadata?.httpStatusCode === 404;
  }
  ok("MinIO 对象已删除", !!filePath && gone, `key=${filePath}`);

  // 5. 重复删除(记录已不存在) -> 404。仍要带令牌: 身份闸门排在归属反查之前,
  //    匿名的"删不存在的东西"只会拿到 401 —— 那正是刻意不给枚举留出的差异。
  const delAgain = await call("DELETE", `/api/recordings/${recId}`, null, hostToken, NO_BYPASS);
  ok("重复删除 -> 404", delAgain.status === 404, `status=${delAgain.status}`);
  const delAgainAnon = await call("DELETE", `/api/recordings/${recId}`, null, null, NO_BYPASS);
  ok("匿名删除不存在的录音 -> 401(不暴露存在性)", delAgainAnon.status === 401,
    `status=${delAgainAnon.status}`);
} catch (e) {
  // finally 里的 process.exit 会吞掉这个异常(本脚本曾因此静默中断、只剩一条
  // "结果: N passed"), 所以必须在这里显式记一笔并计入 fail。
  fail++;
  console.log(`  FAIL  用例执行异常: ${e?.stack ?? e}`);
} finally {
  try { await pool?.close(); } catch {}
  bot.kill();
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

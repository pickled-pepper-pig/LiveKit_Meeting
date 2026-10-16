// 录音"会议级共享 + 跟随转写开关自动启停"的**真实链路**端到端验证
//
// 与 test_recording_sharing.mjs 的分工: 那个用 fakeStore 在单进程里锁死判定逻辑与参数
// 透传(能进 CI, 但证明不了"HTTP 上真的拦住了 / egress 真的起来了")。本脚本补的是另一半
// —— 经 token-service(:18890 前端同源入口)真实签发/验签 join token、真实写房间元数据、
// 真实起 RoomComposite 录制落 MinIO、真实收尾到 SQL Server。
//
// 覆盖(2026-10 产品口径: 录音不再是"每人一路、仅发起人可见", 而是跟随**会议级** AI
// 转写开关自动启停的会议级共享资产):
//   1. 主持人开转写 -> 服务端自动起录音(前端没有"开始录制"按钮, 这是唯一的启动路径)。
//   2. 本场录音全员可见: 带谁的令牌、甚至不带令牌, 看到的都是同一条。
//      自报 ?operator= 必须被丢弃 —— 它一旦生效就等于把旧的归属过滤又请回来了。
//   3. 普通成员动不了录音: 手动启停 403, 改转写开关也不触发联动。
//   4. 会中删除一律不生效: 单条 DELETE 由 token-service 挡在门外(403),
//      bulk-delete 即使打进来也会被 egress-ctl 以"进行中"skipped —— 两层都得拦住。
//      归属**按录音 id 从库里反查**, 自报 ?room= 既不需要也不可信。
//   5. 关转写 -> 停录 -> webhook 收尾 completed(文件真的落盘)。
//   6. 会后按 vis=full 判删除权(与试听同一条线): 从未入会的持令牌者 403, 主持人放行;
//      真入会过的成员若已并进参会名单则同样放行(名单没并出来时 SKIP, 不造假绿)。
//      被拒的尝试也要留审计。
//
// 前置: livekit-server + egress + MinIO + mssql-dev
//       + token-service(18890) + egress-ctl(18889) + audio-gateway(18882) 已启动,
//       且**这两个后端服务跑的是被测代码**(容器部署需先 docker compose build+up)。
// 用法: node tests/test_recording_sharing_e2e.mjs
// /api/token 已带准入判定: 本脚本用随机房名 + 自报 identity, 靠内部令牌走旁路(见该 lib 注释)
import "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "mssql";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..", "..");

// 逐个加载既有 .env(只补缺失项, 不覆盖已有环境变量)。
// 为什么要三份: DB 凭据历史上只在 audio-gateway/.env 里(egress-ctl 没有 .env,
// 靠代码默认值跑, 而那份默认库名是 Framework_Silan —— 本机根本不存在这个库)。
for (const d of [
  ".",
  "backend/audio-gateway",
  "backend/egress-ctl",
  "backend/token-service",
]) {
  loadDotenv(path.join(ROOT, d));
}
function loadDotenv(dir) {
  const f = path.join(dir, ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const pfx = process.env.DB_TABLE_PREFIX ?? "";
const API = "http://localhost:18890";
const ROOM = `room-share-${Date.now()}`;
const HOST = "Alice"; // 主持人(claimHost 的那个 identity)
const MEMBER = "Bob"; // 普通成员(有本房 join token, 但不是主持人)
const OUTSIDER = "Carol"; // 拿得到本房令牌却从未入会的人: vis=meta, 删除必须被拒

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 经前端同源入口调用; token 为 join token(不传即模拟历史页无凭据访问) */
async function call(method, p, body, token, extraHeaders) {
  const headers = { ...(extraHeaders ?? {}) };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(API + p, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

const idsOf = (list) => list.map((r) => Number(r.id));
const has = (list, id) => idsOf(list).includes(Number(id));
// 压掉 internal-auth lib 自动注入的内部令牌旁路: 它给 18890 的每个请求都补上**真**令牌,
// 而删除的 mayDeleteRoomMedia 第一行就是旁路 —— 不压掉, "成员删不掉"这类断言永远假绿。
const NO_BYPASS = { "x-internal-token": "not-the-internal-token" };
const listRoom = async (token, qs = "") =>
  (await call("GET", `/api/recordings?room=${ROOM}${qs}`, undefined, token)).json.recordings ?? [];

// 收尾轮询最长 60s + 等房间销毁最长 40s + 等参会名单合并最长 60s(见用例 6), 上限相应放宽
setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 600000);

// ---------------------------------------------------------------- 准备
const botPath = path.join(here, "audio_bot.mjs");

// RoomComposite 要有媒体可录, 房间里得真有人。Bob **也要真入会**: 删除门槛是 vis=full,
// 而"参会名单"那一档只有真的在场过的人才会被并进台账(Source='joined'), 光有 join token
// 不算在场 —— 那种人交给 Carol 代表(拿得到本房令牌、但从头到尾没进过会)。
const hostToken = (await call("POST", "/api/token", { room: ROOM, identity: HOST })).json.token ?? "";
const memberToken = (await call("POST", "/api/token", { room: ROOM, identity: MEMBER })).json.token ?? "";
const outsiderToken = (await call("POST", "/api/token", { room: ROOM, identity: OUTSIDER })).json.token ?? "";
ok("三枚 join token 签发成功", !!hostToken && !!memberToken && !!outsiderToken);

const bot = spawn("node", [botPath, ROOM, HOST, "180", "440"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, LK_TOKEN: hostToken },
});
bot.stderr.on("data", (d) => process.stdout.write(`    [bot!] ${d}`));
// Bob 只待 20s: 目的是在他身上留下一条真实的入会记录, 不是把房间吊着不让回收。
const botB = spawn("node", [botPath, ROOM, MEMBER, "20", "330"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, LK_TOKEN: memberToken },
});
botB.stderr.on("data", (d) => process.stdout.write(`    [botB!] ${d}`));
await sleep(4000);

let pool = null;
try {
  pool = await new sql.ConnectionPool({
    server: process.env.DB_HOST ?? "localhost",
    port: Number(process.env.DB_PORT ?? 18433),
    database: process.env.DB_NAME ?? "livikit",
    user: process.env.DB_USER ?? "sa",
    password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
    options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
  }).connect();
  const q = (s) => pool.request().query(s);

  let r = await call("POST", "/api/room-state", { room: ROOM, claimHost: HOST }, hostToken);
  ok("claimHost 成功(host=Alice)", r.status === 200 && r.json.host === HOST, `host=${r.json.host}`);

  // ---- 1. 主持人开转写 = 自动起录音(前端已无手动启停按钮, 这是唯一启动路径) ----
  r = await call("POST", "/api/room-state", { room: ROOM, aiTranscribe: true }, hostToken);
  ok("主持人开转写 -> 联动录音成功", r.status === 200 && r.json.recording?.ok === true,
    `status=${r.status} recording=${JSON.stringify(r.json.recording)}`);
  await sleep(2000);
  const hostList = await listRoom(hostToken);
  const rec = hostList.find((x) => ["starting", "recording"].includes(x.status));
  ok("自动起的那一路出现在列表里", !!rec, `ids=${JSON.stringify(idsOf(hostList))}`);
  const recId = rec?.id;
  ok("录音归属记的是主持人(仅作审计, 不再决定可见性)", rec?.operator === HOST, `operator=${rec?.operator}`);

  // ---- 2. 本场录音全员可见 ----
  const memberList = await listRoom(memberToken);
  const anonList = await listRoom();
  ok("带成员令牌看到同一条", has(memberList, recId), `ids=${JSON.stringify(idsOf(memberList))}`);
  ok("不带令牌(历史页路径)也看到同一条", has(anonList, recId), `ids=${JSON.stringify(idsOf(anonList))}`);
  ok("列表不再按 operator 过滤: 他人发起的录音照样下发", idsOf(memberList).length === idsOf(hostList).length,
    `member=${idsOf(memberList).join(",")} host=${idsOf(hostList).join(",")}`);
  // 自报 operator 必须被 token-service 丢弃; 若它生效, 前端改个身份就能把别人的录音藏起来/翻出来
  const spoof = await listRoom(memberToken, `&operator=${HOST}`);
  ok("自报 ?operator=Alice 不改变可见集合", has(spoof, recId), `ids=${JSON.stringify(idsOf(spoof))}`);

  // ---- 3. 普通成员动不了全场录音 ----
  r = await call("POST", "/api/recording/start", { room: ROOM, caller: HOST }, memberToken);
  ok("成员手动启录 -> 403(自报 caller 无效)", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/recording/stop", { room: ROOM }, memberToken);
  ok("成员手动停录 -> 403", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/recording/start", { room: ROOM });
  ok("无令牌启录 -> 401", r.status === 401, `status=${r.status}`);
  r = await call("POST", "/api/room-state", { room: ROOM, aiTranscribe: false }, memberToken);
  ok("成员改转写开关 -> 不驱动录音(响应无 recording 字段)",
    r.status === 200 && r.json.recording === undefined, JSON.stringify(r.json.recording));
  // 上面那一次没能停掉: 录音仍在跑
  ok("被拒后录音仍在进行中", ["starting", "recording"].includes(
    (await listRoom()).find((x) => Number(x.id) === Number(recId))?.status ?? ""), "");

  // ---- 4. 会中删除一律不生效(单条与批量同一条规则) ----
  //   房间归属由 token-service 按录音 id 反查, 不再采信调用方自报的 ?room= ——
  //   所以"省略 room"不再是 400, 而应照旧被判成会中拒绝。若哪天它变回 400,
  //   说明有人把归属又交回给浏览器自报了(那正是从前能删走进行中录音的那个洞)。
  r = await call("DELETE", `/api/recordings/${recId}?room=${ROOM}`, undefined, hostToken);
  ok("会中单条删除 -> 403(主持人也不行)", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("DELETE", `/api/recordings/${recId}?room=room-not-exist-${Date.now()}`, undefined, hostToken);
  ok("自报假 room 也不改变裁决 -> 403(归属按 id 反查)", r.status === 403,
    `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("DELETE", `/api/recordings/${recId}`, undefined, undefined, NO_BYPASS);
  ok("无令牌删除 -> 401(身份先于归属与会中判定)", r.status === 401, `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/recordings/bulk-delete", { ids: [recId], room: ROOM }, hostToken);
  ok("会中批量删除 -> 403(批量走的是同一条规则)", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/recordings/bulk-delete", { ids: [recId] }, hostToken);
  ok("省略 room 的批量删除 -> 403(会中规则照样生效)", r.status === 403, `status=${r.status}`);
  const alive = await q(`SELECT COUNT(*) AS c FROM dbo.${pfx}Recording WHERE Id=${Number(recId)};`);
  ok("被拒后库行仍在(未产生任何删除)", Number(alive.recordset[0].c) === 1);

  // ---- 5. 主持人关转写 = 停录, webhook 收尾到终态 ----
  r = await call("POST", "/api/room-state", { room: ROOM, aiTranscribe: false }, hostToken);
  ok("主持人关转写 -> 联动停录成功", r.status === 200 && r.json.recording?.ok === true,
    JSON.stringify(r.json.recording));
  let done = "";
  for (let i = 0; i < 30 && !["completed", "failed", "aborted"].includes(done); i++) {
    await sleep(2000);
    done = (await q(`SELECT Status FROM dbo.${pfx}Recording WHERE Id=${Number(recId)};`))
      .recordset[0]?.Status ?? "";
  }
  ok("关转写后收尾到 completed", done === "completed", `status=${done}`);
  const cols = await q(`SELECT FileSize, DurationMs FROM dbo.${pfx}Recording WHERE Id=${Number(recId)};`);
  ok("落盘文件大小 > 0", Number(cols.recordset[0]?.FileSize ?? 0) > 1000, `size=${cols.recordset[0]?.FileSize}`);
  ok("时长 > 0", Number(cols.recordset[0]?.DurationMs ?? 0) > 1000, `durationMs=${cols.recordset[0]?.DurationMs}`);

  // 全员仍可试听(不再校验归属)
  r = await call("GET", `/api/recordings/${recId}/url`, undefined, memberToken);
  ok("成员可签试听地址 -> 200 + presigned", r.status === 200 && /^https?:\/\//.test(r.json.url ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);

  // ---- 6. 会后(房间真的销毁了)才允许清理; 且只有该场主持人能删 ----
  //   不能只靠 LiveKit 的 empty_timeout 回收房间: 实测 bot 断开 8s 后房间仍在,
  //   于是"会后"根本没到、删除被**会中**规则挡下 —— 那会让下面三条 403 全部假绿
  //   (理由错但状态码对)。所以与 test_recording_delete 一致: 显式结束会议并轮询到房间消失,
  //   且成员那两条额外校验错误文案里必须有"主持人", 保证挡住它的是权限而不是时序。
  bot.kill();
  r = await call("POST", "/api/moderate", { room: ROOM, end: true }, hostToken);
  ok("主持人结束会议 -> 200", r.status === 200, `status=${r.status} ${r.json.error ?? ""}`);
  let roomGone = false;
  for (let i = 0; i < 20 && !roomGone; i++) {
    await sleep(2000);
    const st = await call("GET", `/api/room-status?room=${encodeURIComponent(ROOM)}`);
    roomGone = st.status === 200 && st.json.active !== true;
  }
  ok("房间已随结束会议销毁(会后场景成立)", roomGone, "等 40s 仍存在");
  //   会中禁删只是第一道; 会后这条**权限**闸门才是本轮补的洞 —— 收口前同场任何一个人
  //   (甚至不带令牌)都能把主持人录的这场删掉。口径 = vis=full, 与试听同一条线:
  //   主持人 / 参会名单内 / 公开会 / 被授权者都能删, 名单外的人不能。
  //   ⚠ 它比 /api/meetings/delete 的"仅该场主持人"**宽**(成员能删走录音却删不掉会议),
  //   这是 2026-10 明确拍定的不对称, 见 mayDeleteRoomMedia 注释。别把这里当漏改去"收紧"。
  r = await call("POST", "/api/recordings/bulk-delete", { ids: [recId] }, outsiderToken, NO_BYPASS);
  ok("会后名单外者批量删除 -> 403(vis=meta)", r.status === 403 && /本场成员/.test(r.json.error ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("DELETE", `/api/recordings/${recId}`, undefined, outsiderToken, NO_BYPASS);
  ok("会后名单外者单条删除 -> 403(理由必须是权限)", r.status === 403 && /本场成员/.test(r.json.error ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);
  const stillThere = await q(`SELECT COUNT(*) AS c FROM dbo.${pfx}Recording WHERE Id=${Number(recId)};`);
  ok("名单外者被拒后库行仍在", Number(stillThere.recordset[0].c) === 1);

  // vis=full 新增的那一档(参会名单)必须有人真在场过才验得到: 'joined' 条目是建档时由
  // mergeMinuteAttendees 从 MeetingParticipant 并进名单的。而本脚本造的是一场"裸会":
  // 只有 /api/token + claimHost, 没有门户建档, 也没有 ASR 采集端记录 —— 实测 Minute 与
  // MeetingParticipant 两张表都为空, 于是名单永远并不出 Bob。
  // 结论: 这一档在 e2e 层不可造(要往台账写行, 那是本仓库测试刻意不做的, 同
  // test_join_admission 里 SKIP 掉的"授权/公开会"两条)。它的正确性由两处保证:
  //   vis 与读取共用同一份 minuteVisExpr(判权口径只有一处), 且 /room-access 的
  //   vis 真值表(主持人/超管=full、名单外=meta)已在真库上核过。
  let inRoster = false;
  for (let i = 0; i < 15 && !inRoster; i++) {
    await sleep(2000);
    const a = await q(`SELECT COUNT(*) AS c FROM dbo.${pfx}MinuteAttendee
       WHERE Name = N'${MEMBER}' AND MinuteId IN (SELECT Id FROM dbo.${pfx}Minute
         WHERE MeetingId = (SELECT TOP 1 Id FROM dbo.${pfx}Meeting WHERE RoomName = N'${ROOM}'));`);
    inRoster = Number(a.recordset[0].c) > 0;
  }
  if (!inRoster) {
    console.log(`  SKIP  参会成员可删(vis=full 的名单档) — 裸会链路不产生 Minute/名单行, 见上方注释; 改由主持人收尾`);
  }
  const deleter = inRoster
    ? { tok: memberToken, who: "参会成员", name: MEMBER }
    : { tok: hostToken, who: "主持人", name: HOST };
  r = await call("POST", "/api/recordings/bulk-delete", { ids: [recId] }, deleter.tok, NO_BYPASS);
  ok(`会后${deleter.who}批量删除 -> 放行并真删`, r.status === 200 && r.json.deleted === 1, JSON.stringify(r.json));
  const gone = await q(`SELECT COUNT(*) AS c FROM dbo.${pfx}Recording WHERE Id=${Number(recId)};`);
  ok("删除确实生效(库行消失)", Number(gone.recordset[0].c) === 0);

  const viewToken = process.env.AUDIT_VIEW_TOKEN ?? "";
  if (!viewToken) {
    console.log("  SKIP  审计断言(未配置 AUDIT_VIEW_TOKEN)");
  } else {
    await sleep(1500);
    // 口令走 X-Audit-Token 头(见 token-service 的 auditTokenOf: query 会进 access log)
    const auditHeaders = { "X-Audit-Token": viewToken };
    const logs = await call("GET", "/api/audit-logs?action=recording.bulk_delete&pageSize=100", undefined, undefined, auditHeaders);
    const rows = logs.json.rows ?? [];
    const mine = rows.filter((l) => String(l.target ?? "").includes(String(recId)));
    ok("bulk_delete 写入审计日志", mine.length >= 1, `条数=${mine.length}/${logs.json.total}`);
    ok("审计记录了真实操作者", mine.some((l) => l.actor === deleter.name),
      `actor=${mine.map((l) => l.actor).join(",")}`);
    // 被拒的删除尝试同样要留痕(删除被拒 = 有人试图毁掉内容); 名单外那两次尝试就在里面
    ok("被拒的删除尝试也留了痕", mine.some((l) => l.actor === OUTSIDER),
      `actor=${mine.map((l) => `${l.actor}/${l.result ?? "?"}`).join(",")}`);
    // 启停联动同样要留痕: 只记转写开关不记录音, 出事时无法回答"那路录音谁起的"
    const ctrl = await call("GET", "/api/audit-logs?action=recording.start&pageSize=100", undefined, undefined, auditHeaders);
    ok("转写联动的录音启动留痕", (ctrl.json.rows ?? []).some((l) => String(l.room ?? "") === ROOM),
      `样例=${JSON.stringify((ctrl.json.rows ?? []).slice(0, 1).map((l) => l.action))}`);
  }
} catch (err) {
  ok("用例执行无异常", false, err?.stack?.split("\n").slice(0, 3).join(" | ") ?? String(err));
} finally {
  // 房间里的 bot 收尾(正常路径下用例 6 已经 /api/moderate end:true 把房间销毁了;
  // 中途异常退出时靠它们自限的时长散场)
  try { bot.kill(); } catch {}
  try { botB.kill(); } catch {}
  try { await pool?.close(); } catch {}
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

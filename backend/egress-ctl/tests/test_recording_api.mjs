// Phase 1-F 录制闭环回归: 经 token-service(:18890 前端同源入口) 走完
//   主持人校验 -> 开始 -> 重复开始 -> 转写联动幂等 -> 列表 -> 停止 -> 轮询终态 -> presigned 下载 -> 场次关联
//
// 前置: livekit-server(18880) + egress + MinIO + mssql-dev + token-service(18890)
//       + audio-gateway(18882) + egress-ctl(18889) 均已启动
// 用法: node tests/test_recording_api.mjs
//
// 与 test_t1e_realmedia.mjs 的区别: 那个直接打 egress-ctl(:18889) 验证媒体本身;
// 本脚本验证前端实际调用的链路(token-service 转发 + 权限 + 场次关联)。
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
// egress-ctl(:18889)/gateway(:18882) 已启用内部鉴权: 导入即对内部端口自动带 token
import "../../../tests/lib/internal-auth.mjs";

const API = "http://localhost:18890";      // 前端同源入口
const GATEWAY = "http://localhost:18882";  // 场次/转写
const ROOM = `room-ui-${Date.now()}`;
const RECORD_SEC = 12;

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, p, body, token) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(API + p, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 180000);

const botPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "audio_bot.mjs");
function startBot(identity, secs, freq, token) {
  const p = spawn("node", [botPath, ROOM, identity, String(secs), String(freq)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LK_TOKEN: token },
  });
  p.stderr.on("data", (d) => process.stdout.write(`    [${identity}!] ${d}`));
  return p;
}

console.log(`\n== 录制闭环 ${ROOM} ==`);
// 录制启停现在要验签 join token(identity 取 JWT sub)。令牌在房间创建前签发,
// 故两人都拿到乐观授予的 roomAdmin —— 真正的主持人判定还要 meta.host === identity。
const hostToken = (await call("POST", "/api/token", { room: ROOM, identity: "Host" })).json.token ?? "";
const guestToken = (await call("POST", "/api/token", { room: ROOM, identity: "Guest" })).json.token ?? "";
// bot 用同一枚令牌入会, 保证参会身份与令牌身份一致
startBot("Host", 70, 440, hostToken);
startBot("Guest", 70, 700, guestToken);
await sleep(5000);

try {
  // 1. 主持人声明
  let r = await call("POST", "/api/room-state", { room: ROOM, claimHost: "Host" }, hostToken);
  ok("claimHost -> host=Host", r.status === 200 && r.json.host === "Host", `host=${r.json.host}`);

  // 2. 录制启停 = 主持人权限。录音不再是"每人一路"的私有内容, 而是跟随**会议级** AI
  //    转写开关自动启停的会议级资产, 一次启停影响全场 -> 只有主持人算数。
  //    这里用带 caller=Host 的 guest 令牌发请求, 同时验两件事: 非主持人 403, 且自报
  //    caller 无效(判定只看验签身份 + meta.host)。
  //    旧断言"成员可开始录制 -> 200 / 落库 operator=Guest"属于已被推翻的旧口径。
  r = await call("POST", "/api/recording/start", { room: ROOM, caller: "Host" }, guestToken);
  ok("非主持人(Guest)启停录制 -> 403", r.status === 403, `status=${r.status} ${r.json.error || ""}`);
  ok("被拒的请求没有产生录音", r.json.id === undefined, JSON.stringify(r.json));

  // 3. 缺 room -> 400; 无令牌 -> 401(自报 caller 已不参与鉴权)
  r = await call("POST", "/api/recording/start", {}, hostToken);
  ok("缺 room -> 400", r.status === 400, `status=${r.status}`);
  r = await call("POST", "/api/recording/start", { room: ROOM, caller: "Host" });
  ok("无令牌 + 伪造 caller -> 401", r.status === 401, `status=${r.status} ${r.json.error || ""}`);

  // 4. 主持人开始录制
  r = await call("POST", "/api/recording/start", { room: ROOM, title: "UI闭环验证" }, hostToken);
  const egressId = r.json.egressId;
  const hostRecId = r.json.id;
  ok("主持人开始录制 -> 200 recording", r.status === 200 && r.json.status === "recording", `status=${r.json.status} ${r.json.error || ""}`);
  ok("start 返回 meetingId 字段(可为 null)", "meetingId" in r.json, `meetingId=${r.json.meetingId}`);

  // 5. 重复开始 -> 409(手工端点保持严格: 已有在跑的一路就该报错, 由调用方决定)
  r = await call("POST", "/api/recording/start", { room: ROOM }, hostToken);
  ok("重复开始 -> 409", r.status === 409, `status=${r.status} ${r.json.error || ""}`);

  // 5b. 转写开关的自动联动: 主持人开转写 = 服务端去起录音; 而录音已在跑时再开一次
  //     必须复用那一路(reuseActive), 否则"反复开关转写"会堆出多路重复录音 —— 这条
  //     正是手工端点 409 与自动路径幂等的分界, 端到端只有这里能验。
  r = await call("POST", "/api/room-state", { room: ROOM, aiTranscribe: true }, hostToken);
  ok("主持人开转写 -> 服务端联动录音成功", r.status === 200 && r.json.recording?.ok === true,
    JSON.stringify(r.json.recording));
  const inflight = ((await call("GET", `/api/recordings?room=${ROOM}`)).json.recordings ?? [])
    .filter((x) => ["starting", "recording", "stopping"].includes(x.status));
  ok("重复联动不冒出第二路在跑的录音", inflight.length === 1 && inflight[0].egressId === egressId,
    `inflight=${inflight.map((x) => x.egressId).join(",")}`);

  // 5c. 会议进行中一律不许删录音(删不删得先问"会开完了没", 而不是问"谁发起的")
  r = await call("DELETE", `/api/recordings/${hostRecId}?room=${ROOM}`, undefined, hostToken);
  ok("会中删除录音 -> 403", r.status === 403, `status=${r.status} ${r.json.error || ""}`);
  r = await call("DELETE", `/api/recordings/${hostRecId}`, undefined, hostToken);
  // 从前这里期望 400"不带 room 就无从确认会议已结束" —— 那等于把归属交给调用方自报,
  // 报个已消失的房名就能删走进行中的录音。现在归属按 id 反查, 省略 room 照样判出会中 403。
  ok("不带 room 的删除请求 -> 403(归属按 id 反查, 不再依赖自报 room)", r.status === 403,
    `status=${r.status} ${r.json.error || ""}`);

  await sleep(RECORD_SEC * 1000);

  // 6. 录制中列表(全员可看, 无需令牌)
  r = await call("GET", `/api/recordings?room=${ROOM}`);
  const row = (r.json.recordings ?? [])[0];
  ok("列表可见录制中记录", r.status === 200 && row?.status === "recording" && row?.egressId === egressId,
    `status=${row?.status}`);

  // 7. 主持人停止
  r = await call("POST", "/api/recording/stop", { room: ROOM }, hostToken);
  ok("主持人停止 -> 200 stopping", r.status === 200 && r.json.status === "stopping", `status=${r.json.status}`);

  // 8. 轮询到终态(webhook 异步写入)
  let done = null;
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const l = await call("GET", `/api/recordings?room=${ROOM}`);
    const cur = (l.json.recordings ?? []).find((x) => x.egressId === egressId);
    if (cur && !["starting", "recording", "stopping"].includes(cur.status)) { done = cur; break; }
  }
  ok("webhook 收尾到 completed", done?.status === "completed", `status=${done?.status} error=${done?.error ?? ""}`);
  ok("落盘文件大小 > 0", (done?.fileSize ?? 0) > 1000, `size=${done?.fileSize}`);
  ok("时长 > 0", (done?.durationMs ?? 0) > 1000, `durationMs=${done?.durationMs}`);

  // 9. 列表只给轻量行: 不签 URL, 而且**经 token-service 时 ?withUrl 会被扬弃** ——
  //    列表里夹带 presigned 地址等于绕开"按 id 试听"那道鉴权(谁拿到地址谁就能听)。
  ok("列表默认不含 downloadUrl(按需签名)", done?.downloadUrl === undefined, `downloadUrl=${done?.downloadUrl}`);
  ok("列表行不再裸发 filePath(换成 playable 布尔)",
    done?.filePath === undefined && done?.playable === true, `playable=${done?.playable}`);
  const viaEntry = await call("GET", `/api/recordings?room=${ROOM}&withUrl=1`);
  const stripped = (viaEntry.json.recordings ?? []).find((x) => x.id === done?.id);
  ok("同源入口剥掉 ?withUrl(列表不给带出签名地址)",
    viaEntry.status === 200 && stripped?.downloadUrl === undefined, `downloadUrl=${stripped?.downloadUrl}`);
  // withUrl 这个旋钮本身还得能用(内网运维/排障口子), 所以直连 egress-ctl 再验一次
  const CTL = process.env.EGRESS_CTL_HTTP ?? "http://localhost:18889";
  const viaCtl = await fetch(`${CTL}/api/recordings?room=${ROOM}&withUrl=1`).then((x) => x.json());
  const doneW = (viaCtl.recordings ?? []).find((x) => x.id === done?.id);
  ok("withUrl=1 时 completed 带 presigned downloadUrl(直连内部端口)",
    /^https?:\/\//.test(doneW?.downloadUrl ?? ""), doneW?.urlError ?? "");

  // 10. 单条取 URL 端点 -> presigned 可直接下载
  r = await call("GET", `/api/recordings/${done?.id ?? 0}/url`);
  ok("单条 presigned URL -> 200", r.status === 200 && /^https?:\/\//.test(r.json.url ?? ""), `ttl=${r.json.ttlSec}`);
  if (/^https?:\/\//.test(r.json.url ?? "")) {
    const d = await fetch(r.json.url);
    const buf = Buffer.from(await d.arrayBuffer());
    ok("presigned 可下载且非空", d.status === 200 && buf.length > 1000, `HTTP ${d.status} ${buf.length}B`);
  }

  // 11. 场次关联
  //     5b 里主持人开过 AI 转写 -> gateway 注册 Meeting 场次, 于是这一路录音**应当**归到
  //     本场。旧断言"无链路A 房间 -> 无场次且 meetingId=null"是"录音跟随转写开关"之前的
  //     口径(那时本脚本确实是纯手工起录音), 留着它等于把正确的联动当成回归。
  //     归属只能按 meetingId 反查: roomName 已不再随列表下发(见 stripHistoryTicket)。
  const ms = await call("GET", "/api/meetings");
  const all = ms.json.meetings ?? [];
  ok("会议列表可列出(内部令牌这条来路不被自己的闸门挡)",
    ms.status === 200 && Array.isArray(all) && all.length > 0, `status=${ms.status} 共 ${all.length} 场`);
  ok("录音归到本轮转写注册出的场次",
    all.some((m) => m.id === done?.meetingId), `meetingId=${done?.meetingId}`);
  ok("下发的会议行不含 roomName",
    all.length === 0 || all.every((m) => m.roomName === undefined));

  // 真实历史数据(seminar-aec 同名房间多场): 按 meetingId 取到的必须恰好是该场条数,
  // 不得混入同名房间其它场次 —— 这是场次精确关联的核心回归。
  const samples = all.filter((m) => m.segmentCount > 0).slice(0, 3);
  ok("存在可验证的多场次历史数据", samples.length >= 2, `样本=${samples.length}`);
  for (const m of samples) {
    const t = await call("GET", `/api/transcript-history?meetingId=${m.id}`);
    ok(`场次 #${m.id} 转写条数与列表一致`,
      t.status === 200 && t.json.count === m.segmentCount, `列表=${m.segmentCount} 实际=${t.json.count}`);
  }
  ok("不存在的场次 -> 404", (await call("GET", "/api/transcript-history?meetingId=999999")).status === 404);
} finally {
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

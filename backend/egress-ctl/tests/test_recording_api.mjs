// Phase 1-F 录制闭环回归: 经 token-service(:18890 前端同源入口) 走完
//   主持人校验 -> 开始 -> 重复开始 -> 列表 -> 停止 -> 轮询终态 -> presigned 下载 -> 场次关联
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

  // 2. 录制启停: 全员可操作(录制是"每人一路"的私有内容, 录的是本就能实时听到的
  //    整场混音), 但身份必须验签 —— 这里用带 caller=Host 的 guest 令牌发请求,
  //    验的是"落库的 operator 取验签身份(Guest), 不是客户端自报的 caller(Host)"。
  //    旧断言"非主持人 -> 403"是 8214662 之前的模型, 与现行产品语义(每人各自录、
  //    互相看不到、仅发起人可听/删)冲突, 已于回归中订正。
  r = await call("POST", "/api/recording/start", { room: ROOM, caller: "Host" }, guestToken);
  ok("成员(Guest)可开始录制 -> 200", r.status === 200, `status=${r.status} ${r.json.error || ""}`);
  const guestRecId = r.json.id;
  // 无令牌取列表可看到两路, 据此核对 Guest 那路的归属列
  const seen = (await call("GET", `/api/recordings?room=${ROOM}`)).json.recordings ?? [];
  const guestRow = seen.find((x) => x.id === guestRecId);
  ok("Guest 那路 operator 落库为验签身份 Guest(非自报 caller Host)",
    guestRow?.operator === "Guest", `operator=${guestRow?.operator}`);
  // 收尾: 不留进行中录制, 否则会污染下面的主持人路径与 egress 资源
  if (guestRecId) await call("POST", "/api/recording/stop", { room: ROOM }, guestToken);
  // 让 egress_ended 先落, 再开主持人那一路 —— 两路 RoomComposite 挨太近会抢 egress worker
  await sleep(3000);

  // 3. 缺 room -> 400; 无令牌 -> 401(自报 caller 已不参与鉴权)
  r = await call("POST", "/api/recording/start", {}, hostToken);
  ok("缺 room -> 400", r.status === 400, `status=${r.status}`);
  r = await call("POST", "/api/recording/start", { room: ROOM, caller: "Host" });
  ok("无令牌 + 伪造 caller -> 401", r.status === 401, `status=${r.status} ${r.json.error || ""}`);

  // 4. 主持人开始录制
  r = await call("POST", "/api/recording/start", { room: ROOM, title: "UI闭环验证" }, hostToken);
  const egressId = r.json.egressId;
  ok("主持人开始录制 -> 200 recording", r.status === 200 && r.json.status === "recording", `status=${r.json.status} ${r.json.error || ""}`);
  ok("start 返回 meetingId 字段(可为 null)", "meetingId" in r.json, `meetingId=${r.json.meetingId}`);

  // 5. 重复开始 -> 409
  r = await call("POST", "/api/recording/start", { room: ROOM }, hostToken);
  ok("重复开始 -> 409", r.status === 409, `status=${r.status} ${r.json.error || ""}`);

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

  // 9. 列表默认轻量(不签 URL); 显式 withUrl=1 时才带 presigned downloadUrl
  ok("列表默认不含 downloadUrl(按需签名)", done?.downloadUrl === undefined, `downloadUrl=${done?.downloadUrl}`);
  const withUrl = await call("GET", `/api/recordings?room=${ROOM}&withUrl=1`);
  const doneW = (withUrl.json.recordings ?? []).find((x) => x.id === done?.id);
  ok("withUrl=1 时 completed 带 presigned downloadUrl", /^https?:\/\//.test(doneW?.downloadUrl ?? ""), doneW?.urlError ?? "");

  // 10. 单条取 URL 端点 -> presigned 可直接下载
  r = await call("GET", `/api/recordings/${done?.id ?? 0}/url`);
  ok("单条 presigned URL -> 200", r.status === 200 && /^https?:\/\//.test(r.json.url ?? ""), `ttl=${r.json.ttlSec}`);
  if (/^https?:\/\//.test(r.json.url ?? "")) {
    const d = await fetch(r.json.url);
    const buf = Buffer.from(await d.arrayBuffer());
    ok("presigned 可下载且非空", d.status === 200 && buf.length > 1000, `HTTP ${d.status} ${buf.length}B`);
  }

  // 11. 场次关联
  //     Meeting 场次由 audio-gateway 在链路A(AI 转写)注册参会者时创建。
  //     本房间只有纯音频 bot、未走链路A -> 没有场次是合法结果, 对应 start 返回
  //     meetingId=null, 由前端"未关联会议场次"分组兜底展示。
  const ms = await call("GET", "/api/meetings");
  const all = ms.json.meetings ?? [];
  ok("会议列表可列出(全员可看)", ms.status === 200 && Array.isArray(all), `共 ${all.length} 场`);
  ok("无链路A 房间 -> 无场次且 recording.meetingId=null",
    !all.some((m) => m.roomName === ROOM) && done?.meetingId == null, `meetingId=${done?.meetingId}`);

  // 真实历史数据(seminar-aec 同名房间多场): 按 meetingId 取到的必须恰好是该场条数,
  // 不得混入同名房间其它场次 —— 这是场次精确关联的核心回归。
  const samples = all.filter((m) => m.segmentCount > 0).slice(0, 3);
  ok("存在可验证的多场次历史数据", samples.length >= 2, `样本=${samples.length}`);
  for (const m of samples) {
    const t = await call("GET", `/api/transcript-history?meetingId=${m.id}`);
    ok(`场次 #${m.id}(${m.roomName}) 转写条数与列表一致`,
      t.status === 200 && t.json.count === m.segmentCount, `列表=${m.segmentCount} 实际=${t.json.count}`);
  }
  ok("不存在的场次 -> 404", (await call("GET", "/api/transcript-history?meetingId=999999")).status === 404);
} finally {
  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

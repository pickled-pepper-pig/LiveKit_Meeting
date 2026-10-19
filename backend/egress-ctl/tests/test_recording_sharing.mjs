// 录音的"会议级共享"边界 —— 全员可见可试听 + 无归属拦截 + 跟随转写开关的幂等启停
//
// 产品规则(2026-10 改): 录音不再是"每人一路、仅发起人可见可操作"的私有内容, 而是
// 跟随**会议级 AI 转写开关**自动启停的会议级共享资产 —— 开转写=开录, 关转写=停录,
// 只有主持人的开关算数; 本场录音所有成员都看得到、都可试听; 会中不提供删除。
//
// 为什么单独一个测试文件(以及为什么它必须存在):
// 这套规则横跨 egress-ctl / token-service / 前端三层, 每一层都可以"悄悄退回旧口径"
// 而端到端跑起来照样绿:
//   * egress-ctl 里多传一个 operator 给 store.list  -> 成员看不见主持人的录音;
//   * token-service 忘记注入操作者身份或漏判主持人   -> 任何人都能启停全场录音;
//   * start() 不判"房间已有在跑的那一路"             -> 反复开关转写堆出多路重复录音;
//   * 前端恢复那个 identity 二次过滤                  -> 上面三条服务端全对也照样看不见。
// 这些症状全都是"静默失效"(不报错、不失败, 只是少数据/权限变宽), 与它的前身
// test_operator_scope.mjs 立项的理由同一类, 所以沿用同一手法: 内存 stub + 源码契约断言。
//
// 本文件刻意**不依赖任何外部服务**(store/S3/egress 全部 stub), 因此能进 CI。
//
// 用法: node tests/test_recording_sharing.mjs

import path from "node:path";
import { fileURLToPath } from "node:url";
import { RecordingService } from "../src/recordingService.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..", ".."); // 仓库根 livekit_meeting/

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const ROWS = () => [
  { id: 1, roomName: "r1", meetingId: 10, egressId: "EG_1", status: "completed", filePath: "k/1.mp3", operator: "Alice" },
  { id: 2, roomName: "r1", meetingId: 10, egressId: "EG_2", status: "completed", filePath: "k/2.mp3", operator: "Bob" },
  { id: 3, roomName: "r1", meetingId: null, egressId: "EG_3", status: "completed", filePath: "k/3.mp3", operator: null },
  { id: 4, roomName: "r1", meetingId: 10, egressId: "EG_4", status: "recording", filePath: null, operator: "Alice" },
];

/**
 * 可控的内存 store: 记录每次调用的入参, 便于断言"归属参数到底有没有传下去"。
 * 语义与 RecordingStore 对齐 —— 尤其是 list() 已经**不接受** operator 了。
 */
function fakeStore(seed = []) {
  const calls = { list: [], getById: [], deleteById: [], findActiveByRoom: [], create: [] };
  const byId = new Map(seed.map((r) => [r.id, { ...r }]));
  let nextId = 100;
  const live = () => [...byId.values()].filter((r) => ["starting", "recording", "stopping"].includes(r.status));
  return {
    calls,
    byId,
    async list(opts = {}) {
      calls.list.push(opts);
      let rows = [...byId.values()];
      if (opts.room) rows = rows.filter((r) => r.roomName === opts.room);
      if (opts.meetingId != null) rows = rows.filter((r) => r.meetingId === opts.meetingId);
      return rows.slice(0, opts.limit ?? 200).map((r) => ({ ...r }));
    },
    async findActiveByRoom(room) {
      calls.findActiveByRoom.push(room);
      return live().find((r) => r.roomName === room && r.status !== "starting") ?? null;
    },
    async listActiveByRoom(room) {
      return live().filter((r) => r.roomName === room).map((r) => ({ ...r }));
    },
    async create(row) {
      calls.create.push(row);
      const id = nextId++;
      byId.set(id, { id, startedAt: new Date().toISOString(), ...row });
      return id;
    },
    async markStopping(egressId) {
      const r = [...byId.values()].find((x) => x.egressId === egressId);
      if (r) r.status = "stopping";
    },
    async getById(id) {
      calls.getById.push(id);
      const r = byId.get(Number(id));
      return r ? { ...r } : null;
    },
    async deleteById(id) {
      calls.deleteById.push(Number(id));
      return byId.delete(Number(id));
    },
  };
}

/** S3 stub: 记录被删的 key, 不碰网络 */
function fakeS3() {
  const deleted = [];
  return {
    deleted,
    async send(cmd) {
      deleted.push(cmd?.input?.Key);
      return {};
    },
  };
}

/** egress stub: 统计真的起了几路(幂等性的判据就是"有没有多起一路") */
function fakeEgress() {
  const started = [];
  const stopped = [];
  let n = 0;
  return {
    started,
    stopped,
    client: {
      async startRoomCompositeEgress(room) {
        started.push(room);
        return { egressId: `NEW_${++n}` };
      },
      async stopEgress(egressId) {
        stopped.push(egressId);
      },
      async listEgress() {
        return [];
      },
    },
  };
}

function mkService(rows = []) {
  const store = fakeStore(rows);
  const s3 = fakeS3();
  const eg = fakeEgress();
  const svc = new RecordingService({
    egress: eg.client,
    store,
    s3: { endpoint: "http://localhost:1", bucket: "egress" },
    log: () => {},
  });
  svc.s3 = s3; // 覆盖真实 S3Client, 避免测试打到 MinIO
  // meetingId 解析要查 audio-gateway 维护的 Meeting 表(跨服务同库), 单测里无池可用
  svc._currentMeetingId = async () => null;
  return { svc, store, s3, eg };
}

// ------------------------------------------------- [1] 列表全员可见, 不按发起人过滤
{
  console.log("\n[1] list 不再把 operator 传下去(本场录音全员可见)");
  const { svc, store } = mkService(ROWS());

  const rows = await svc.list({ room: "r1" });
  ok("list 不给 store 传 operator", store.calls.list[0] && !("operator" in store.calls.list[0]),
    JSON.stringify(store.calls.list[0]));
  ok("他人发起的录音照样下发", rows.some((r) => r.operator === "Bob"), rows.map((r) => r.operator).join(","));
  ok("无归属旧行可见", rows.some((r) => r.id === 3));
  ok("当页四条全部返回", rows.length === 4, `n=${rows.length}`);
}

// ------------------------------------------------- [2] start 的房间级幂等
{
  console.log("\n[2] 自动启停必须幂等: 反复开转写不能堆出多路录音");
  const { svc, store, eg } = mkService(ROWS());

  // 房间已有 status=recording 的一路(#4, Alice 触发)
  const r = await svc.start({ room: "r1", operator: "Alice", reuseActive: true });
  ok("复用已在跑的那一路", r.id === 4 && r.reused === true, JSON.stringify(r));
  ok("复用时无新 egress 起出", eg.started.length === 0, JSON.stringify(eg.started));
  ok("复用时无新库行写入", store.calls.create.length === 0);

  // 手工/测试路径(不带 reuseActive)保持 409: reconcile() 的自愈设计依赖这个语义
  let status = 0;
  try {
    await svc.start({ room: "r1", operator: "Alice" });
  } catch (e) {
    status = e.httpStatus;
  }
  ok("非幂等模式仍报 409", status === 409, `httpStatus=${status}`);

  // 只有一路 stopping(正在收尾落盘)时重开转写: 必须起新一路
  const { svc: svc2, eg: eg2, store: store2 } = mkService([
    { id: 5, roomName: "r2", meetingId: null, egressId: "EG_5", status: "stopping", filePath: null, operator: "Alice" },
  ]);
  const r2 = await svc2.start({ room: "r2", operator: "Alice", reuseActive: true });
  ok("上一路还在 stopping 时另起新一路", eg2.started.length === 1 && r2.status === "recording");
  ok("新一路落库记的是触发人", store2.calls.create[0]?.operator === "Alice", JSON.stringify(store2.calls.create[0]));
  ok("新一路的对象 key 带上触发人", String(store2.calls.create[0]?.filePath).includes("-Alice.mp3"),
    store2.calls.create[0]?.filePath);
}

// ------------------------------------------------- [3] stop 按房间定位, 不认发起人
{
  console.log("\n[3] stop 停的是本场那一路, 与发起人无关");
  const { svc, store, eg } = mkService(ROWS());
  const r = await svc.stop({ room: "r1" });
  ok("按房间找到进行中的一路并停掉", r.id === 4 && eg.stopped.includes("EG_4"), JSON.stringify(r));
  ok("store.findActiveByRoom 只收 room 一个参数", store.calls.findActiveByRoom.length === 1
    && store.calls.findActiveByRoom[0] === "r1", JSON.stringify(store.calls.findActiveByRoom));

  // 停别人发起的那一路不该被拒(录音是会议级资产, 权限在 token-service 判)
  const { svc: svcB, eg: egB } = mkService(ROWS());
  const rb = await svcB.stop({ room: "r1" });
  ok("非发起人(Bob 侧)调用同样能停", rb.id === 4 && egB.stopped.length === 1);

  // 没有 active 但最新一条已终态: 返回真实状态而非 404
  const { svc: svcD } = mkService([
    { id: 6, roomName: "r3", meetingId: null, egressId: "EG_6", status: "completed", filePath: "k/6.mp3", operator: "Alice" },
  ]);
  const rd = await svcD.stop({ room: "r3" });
  ok("webhook 先到时返回终态而非 404", rd.status === "completed" && rd.note === "录制已结束", JSON.stringify(rd));
}

// ------------------------------------------------- [4] 试听全员可听
{
  console.log("\n[4] 已完成的录音任何人都能签试听地址");
  const { svc } = mkService(ROWS());
  svc.presign = async (key) => `https://minio/${key}?sig=1`;
  const r = await svc.getUrl(2); // operator=Bob, 调用方不带任何身份
  ok("他人发起的录音可试听", r.status === "completed" && !!r.url, JSON.stringify(r));
  let status = 0;
  try {
    await svc.getUrl(4); // recording 中, 还没有文件
  } catch (e) {
    status = e.httpStatus;
  }
  ok("未完成的录音仍报 409", status === 409, `httpStatus=${status}`);
}

// ------------------------------------------------- [5] 删除不再有归属概念
{
  console.log("\n[5] removeMany: 只挡进行中, 不挡他人");
  const { svc, store, s3 } = mkService(ROWS());
  const r = await svc.removeMany([1, 2, 3, 4]);
  ok("终态录音全部删除", r.deleted === 3, JSON.stringify(r));
  ok("他人录音不再进 denied(归属校验已移除)", !("denied" in r) || r.denied.length === 0, JSON.stringify(r));
  ok("进行中录音 skipped", r.skipped.includes(4) && !store.calls.deleteById.includes(4));
  ok("删掉的三条都清了 MinIO 对象", ["k/1.mp3", "k/2.mp3", "k/3.mp3"].every((k) => s3.deleted.includes(k)),
    s3.deleted.join(","));

  const { svc: svc2, store: store2 } = mkService(ROWS());
  const r2 = await svc2.removeMany([999, -1, 0, NaN, "x"]);
  ok("非存在 id 进 skipped", r2.skipped.length === 1 && r2.skipped[0] === 999, JSON.stringify(r2));
  ok("非法 id 被过滤(不进 getById)", store2.calls.getById.length === 1, JSON.stringify(store2.calls.getById));
}

// --------------------------------- [6] 源码契约: 三层都别再悄悄退回旧口径
{
  console.log("\n[6] 跨层源码契约(改坏时这里立刻红, 端到端看不出来)");
  const { readFileSync } = await import("node:fs");
  const read = (...p) => readFileSync(path.join(ROOT, ...p), "utf8");

  // --- egress-ctl: 路由层不得再接受 operator 做归属过滤
  const ctl = read("backend", "egress-ctl", "src", "index.mjs");
  const listBlock = ctl.slice(ctl.indexOf('url.pathname === "/api/recordings"'), ctl.indexOf('url.pathname === "/api/recordings"') + 900);
  ok("GET /api/recordings 不读 ?operator", !/searchParams\.get\("operator"\)/.test(listBlock));
  const bulkBlock = ctl.slice(ctl.indexOf('"/api/recordings/bulk-delete"'), ctl.indexOf('"/api/recordings/bulk-delete"') + 700);
  ok("bulk-delete 不再传 operator 给 removeMany", !/removeMany\(\s*ids\s*,\s*operator/.test(bulkBlock));
  ok("自动启停走 reuseActive 幂等口子", /reuseActive/.test(ctl));
  ok("egress-ctl 里归属校验方法已删除", !/_assertOwner/.test(read("backend", "egress-ctl", "src", "recordingService.js")));

  // --- token-service: 联动只在"主持人显式改转写开关"时发生
  const ts = read("backend", "token-service", "src", "index.js");
  ok("room-state 里驱动录音", /driveRecording\(/.test(ts));
  ok("联动只认主持人(admin ∧ meta.host === identity)",
    /typeof payload\.aiTranscribe === "boolean"[\s\S]{0,120}?auth\.admin[\s\S]{0,60}?meta\.host === auth\.identity/.test(ts));
  ok("start 带 reuseActive(重复开关不报 409)", /reuseActive:\s*true/.test(ts));
  ok("手工启停同样限主持人", /只有主持人可以启停本场录音/.test(ts));
  ok("只读接口不再注入 operator 做归属过滤",
    !/if \(who\) q\.set\("operator", who\.identity\)/.test(ts));
  ok("会议进行中禁止删除录音", /会议进行中不允许删除本场录音/.test(ts));
  // 删除链路的四条契约(收口前它只看"会开完了没"、且那个"会不会"用的是调用方自报的 ?room=,
  // 于是"报一个已消失的房名 + 别人的录音 id"就能删走任意一场的录音)。
  // 现在归属一律按 id 反查, 且必须验身份 —— 下面每条各钉一个已关上的后门:
  ok("删除要求可信身份", /才能删除录音/.test(ts));
  ok("删除的归属按 id 反查而非自报 room",
    /recordingOwnerOf\(/.test(ts) && !/删除录音需要带 \?room/.test(ts));
  // 删除门槛 = 读取门槛(vis=full), 且台账不可用时**不许**像读路径那样降级放行。
  // 盯代码形状而不是中文文案: 门槛换成 isHost 会静默改变产品口径, 文案改了却不会。
  ok("删除按 vis=full 判权(台账不可用不降级放行)",
    /async function mayDeleteRoomMedia[\s\S]{0,1200}?acc\.access\.vis === "full"/.test(ts)
      && !/async function mayDeleteRoomMedia[\s\S]{0,1200}?acc\.access\.isHost/.test(ts)
      && /为避免误删本次删除未执行/.test(ts));
  ok("批量删除逐条判权", /isBulk[\s\S]{0,900}?recordingOwnerOf\([\s\S]{0,400}?denyRecordingDelete\(/.test(ts));
  // ⚠ 本轮真实踩到的坑(非主持人回了 403 却把录音删掉了): 本文件的 send() 是**无返回值**的
  // 箭头函数, 于是 `return send(403, ...)` 交出去的是 undefined, 调用方那句
  // `if (denied) return denied` 永不成立 —— 响应发完照旧继续删。状态码看着全对, 只有查库
  // 才发现。静态钉死这个形状: 把关函数只能自返布尔, 调用点只能 `if (await …) return`。
  const denyFn = ts.match(/async function denyRecordingDelete[\s\S]*?\n\}/)?.[0] ?? "";
  ok("删除把关函数存在(改名/内联请同步本契约)", denyFn.length > 0);
  ok("删除把关不得把 send() 的返回值当闸门",
    !!denyFn && !/return send\(/.test(denyFn) && /return true;/.test(denyFn) && /return false/.test(denyFn));
  ok("删除把关的两个调用点都立即 return",
    (ts.match(/if \(await denyRecordingDelete\(/g) ?? []).length === 2
      && !/const denied = await denyRecordingDelete/.test(ts));
  // 以下两条继承自 test_operator_scope.mjs: 规则变了但"身份必须服务端注入、不可恢复
  // 操作必须留痕"没变, 客户端自报的 operator 一旦透传就等于把归属过滤又请回来了。
  ok("token-service 丢弃客户端自报 operator/caller",
    /const\s*\{[^}]*operator:\s*_op[^}]*caller:\s*_c[^}]*\}\s*=\s*payload/.test(ts));
  ok("bulk-delete 有审计留痕", /recording\.bulk_delete/.test(ts));
  // 录音读路径的鉴权闸门(曾是零鉴权: 匿名 GET 拖走全库录音, id 自增可枚举)。
  // 这四条各钉一个后门, 少任何一条都等于把洞重新打开:
  ok("录音只读接口要求可信身份", /才能读取录音/.test(ts));
  ok("试听地址按录音自身房间判权(不信自报 room)",
    /mayReadRoomMedia\(/.test(ts));
  ok("转发时扬弃 ?withUrl(列表不得夹带 presigned 地址)", /q\.delete\("withUrl"\)/.test(ts));
  ok("下发的录音行不含 filePath", /const \{ roomName, filePath, downloadUrl, \.\.\.rest \} = r/.test(ts));
  // ---- 判权认的是"这条录音自己的那一场", 不是"这间房的最新一场" ----
  //   2026-10-19 实测事故(SL-20261016-16a82d1a): 主持人散会后 26 秒重进同一个房间, 转写开关
  //   自动起录的那一路因为"那一刻没有 active 场次"而 MeetingId=NULL; 一分钟后的新场次 Host 为空。
  //   试听闸门只按房间问台账 -> 台账取 TOP 1 ORDER BY Id DESC -> 判的是那个空场次 -> vis=meta
  //   -> 403「你没有收听本场录音的权限」。而同一页的正文按 Minute Code 归到她自己那场, 读得好好的
  //   —— "看得见听不见"就是这两条归属口径不一致的直接症状。下面每条各钉一面墙:
  const readGate = ts.match(/async function mayReadRoomMedia[\s\S]*?\n\}/)?.[0] ?? "";
  ok("试听判权带上该录音的场次与起录时刻",
    /roomAccessOf\([^)]*meetingId[^)]*atMs/.test(readGate), "只按房间判就会误挡本人那场");
  const delGate = ts.match(/async function mayDeleteRoomMedia[\s\S]*?\n\}/)?.[0] ?? "";
  ok("删除判权与试听同源(同样带 meetingId/atMs)",
    /roomAccessOf\([^)]*meetingId[^)]*atMs/.test(delGate));
  ok("归属反查会带出 startedAt(孤儿行唯一的归属线索)",
    /Date\.parse\(String\(data\?\.recording\?\.startedAt/.test(ts));
  // 反证: 入会那条路**不许**跟着改。台账在带 atMs 时会"优先本人 vis=full 的那一场",
  // 那是为录音归属服务的; 若入会也这么挑行, 就成了"拿旧场次的权利签进正在进行的新场次"——
  // 提权, 而不是降级。所以这里钉死"入会仍是 roomAccessOf(room, actor) 两个参数"。
  const joinGate = ts.match(/async function admissionOfJoin[\s\S]*?\n\}/)?.[0] ?? "";
  ok("入会判权仍按房间最新一场(绝不带 atMs)",
    !/roomAccessOf\([^)]*atMs/.test(joinGate) && /roomAccessOf\(room, actor\)/.test(joinGate));
  const gwStore = read("backend", "audio-gateway", "src", "persistence", "sqlServerStore.js");
  ok("台账的时间窗选场只在带 atMs 时生效(不传逐字保持取最新一场)",
    /CASE WHEN @atMs IS NOT NULL AND NOT \$\{win\} THEN 1 ELSE 0 END/.test(gwStore));
  ok("时间窗谓词与画时间轴同口径(场次开始-60s ~ 结束+60s, 未结束按 +24h 兜)",
    /ISNULL\(m\.EndedAt, DATEADD\(hour, 24, m\.StartedAt\)\) >= DATEADD\(second, -60, @atMs\)/.test(gwStore));
  const gwHttp = read("backend", "audio-gateway", "src", "index.js");
  ok("/room-access 透传 atMs", /atMs:\s*qpTs\(url,\s*"atMs"\)/.test(gwHttp));
  // 会议列表行上的 isHost 只能由服务端算: 转发前必须抹掉浏览器自报的身份参数,
  // 否则 ?isAdmin=1 就能让每一行都"是我主持的", 前端据此画出整页删除按钮。
  ok("会议列表转发前丢弃自报身份参数",
    /for \(const k of \[[^\]]*"viewer"[^\]]*\]\) q\.delete\(k\)/.test(ts));

  // --- 前端: 没有手动启停按钮、没有 identity 二次过滤
  const panel = read("frontend", "src", "meeting", "RecordingPanel.jsx");
  // 盯的是"没有启停入口"(不调 start/stop 接口), 不是文案里出现"开始录制"四个字 ——
  // 提示语「开启转写后自动开始录制」是正当文案, 拿字符串当按钮名会误伤。
  ok("录制面板没有手动启停入口",
    !/recording\/start|recording\/stop|onStartRecord|onStopRecord/.test(panel));
  ok("录制面板无删除按钮", !/rec-del/.test(panel));
  // 纪要管理库的删除入口必须跟着服务端的 isHost 走, 不能自己按姓名猜主持人
  // (旧「历史会议」页已删除, 这条契约的落点从 MeetingHistory.jsx 移到了 LibraryPage.jsx)。
  const lib = read("frontend", "src", "platform", "pages", "LibraryPage.jsx");
  ok("纪要管理库删除入口以服务端 isHost 为准",
    /row\.isHost/.test(lib) && !/r\.host === /.test(lib));
  const hook = read("frontend", "src", "meeting", "useRecording.js");
  ok("useRecording 不按 identity 过滤列表", !/r\.operator === /.test(hook));
  ok("useRecording 不再暴露 start/stop", !/const start = |const stop = /.test(hook));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

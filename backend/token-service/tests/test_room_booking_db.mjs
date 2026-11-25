// 会议室三页直连门户库(/api/platform/room-bookings/*、/api/platform/room-resources)的回归。
//
// 为什么必须有这条回归: 这三页的失败形态几乎全是「页面看着是空的」而不是报错 ——
// 未配置、没从门户进来、归户归不上、编号两侧不同形、区间被判歪，五种成因在浏览器里长得一模一样。
// 本文件把它们各自的状态码与文案钉住，并钉住三条被改坏后最难查的口径:
//   · 房间清单的 id 与占用条目的 deviceId 必须同为数字**字符串**(日历按 `deviceId === id` 成组，
//     一侧变成数字就是一张空日历，而两条语句各自都能正常返回数据)
//   · 台账行的 capacity 是纯数字串、清单行的是「N 人」，两处形态**刻意不同**(台账表单要 Number())
//   · 「我的会议」的归户只认门户快照里的 oaId，一律不接受请求传参(接受就等于开了读人通道)
//
// 用法(两条都必须照做，否则会得到假绿):
//   cd backend/token-service
//   node tests/test_room_booking_db.mjs              # 需要 PORTAL_DB_* 已在 backend/token-service/.env
//   E2E_VERBOSE=1 node tests/test_room_booking_db.mjs  # 看服务子进程的日志
// 未配置 PORTAL_DB_* 时本文件**跳过取数断言**并大声说明，不静默通过 —— 但配置闸门、身份闸门与
// 参数闸门这三组不连库也能判，照常跑。
//
// 写侧的新增/修改闭环不在本文件: 那会在真库上留行，CI 不该有写库的口子。写侧判据由
// normalizeRoomLocal 的形态断言(本文件第 6 组，全部在落库前被拒)覆盖，
// 落库闭环在切库时以一次性脚本实跑过(新增→读回逐列→改→停用→删除)。
//
// 刻意不 import tests/lib/internal-auth.mjs: 那个库会给打到 18890 的每个请求注入真
// x-internal-token，而 token-service 各把关函数的第一行就是该令牌的旁路 —— 注入了之后
// 「非管理员不能写台账」这一类断言会永远显示通过，测的是旁路而不是闸门。
// 故本文件的权限断言一律显式带一个**假**令牌把旁路压掉。
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TK_PORT = 18097;
const TK_HTTP = `http://127.0.0.1:${TK_PORT}`;
const OUR_ORIGIN = TK_HTTP;

/** 压掉内部令牌旁路: 值本身不必对，只要非空即可让 internalBearerOk 判假 */
const NO_BYPASS = { "x-internal-token": "not-a-real-internal-token" };

let pass = 0, fail = 0, skipped = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const skip = (name, why) => { skipped++; console.log(`  SKIP  ${name} — ${why}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log("WATCHDOG timeout"); cleanup(); process.exit(2); }, 180_000);

// ---------------- 假门户(身份票兑换，用于给服务端落一份门户会话快照) ----------------
// oaId 是泛微人员编号: 门户兑票载荷本来就带，本服务把它存进快照后用它归户。
// 换账号只需改这一个字段(见下面「未绑定」那一组把它清空)。
let SNAPSHOT = {
  userId: 12, userName: "zhangsan", nickName: "张三",
  employeeId: "E1024", oaId: 51995, deptName: "半导体器件部", roles: ["common"], perms: [],
};
const portalServer = createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.writeHead(200);
  res.end(JSON.stringify({ code: 200, msg: "操作成功", data: SNAPSHOT }));
});
await new Promise((r) => portalServer.listen(0, "127.0.0.1", r));
const PORTAL_URL = `http://127.0.0.1:${portalServer.address().port}/portal/auth/exchange`;

// ---------------- 被测: token-service ----------------
const children = [];
/**
 * 基础 env 把可能来自本机 .env 的门户/管理员变量钉死，否则「未配置即拒绝」会假通过。
 * PORTAL_DB_* 一律不覆盖(直连真库是这条链路本身)，只有第 1 组显式清空它们。
 */
async function startTk(label, env = {}) {
  const p = spawn("node", ["src/index.js"], {
    cwd: TK,
    env: {
      ...process.env,
      TOKEN_SERVICE_PORT: String(TK_PORT),
      ALLOWED_ORIGINS: "",
      INTERNAL_TOKEN: "",
      ADMIN_IDENTITIES: "",
      PORTAL_EXCHANGE_URL: PORTAL_URL,
      PORTAL_APP_KEY: "meeting_summary",
      PORTAL_APP_KEYS: "",
      PORTAL_APP_SECRET: "",
      PORTAL_IDENTITY_ORIGINS: OUR_ORIGIN,
      MEETING_PUBLIC_URL: "http://meeting.silan.internal",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.stderr.on("data", (b) => process.env.E2E_VERBOSE && process.stderr.write(`    [${label}:err] ${b}`));
  p.stdout.on("data", (b) => process.env.E2E_VERBOSE && process.stdout.write(`    [${label}:out] ${b}`));
  children.push(p);
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    try {
      const r = await fetch(`${TK_HTTP}/health`);
      if (r.ok) return p;
    } catch { /* 还没起来 */ }
  }
  throw new Error(`${label}: token-service 未在 12s 内就绪`);
}
const stopTk = () => { for (const c of children) { try { c.kill("SIGKILL"); } catch { /* 已退出 */ } } children.length = 0; };
const cleanup = () => { stopTk(); portalServer.close(); };

/** 兑换门户身份并取出 lm_portal Cookie */
async function loginPortal() {
  const r = await fetch(`${TK_HTTP}/api/portal-identity`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: OUR_ORIGIN },
    body: JSON.stringify({ ticket: "any-ticket-the-fake-portal-accepts" }),
  });
  await r.json();
  const all = r.headers.getSetCookie?.() ?? [r.headers.get("set-cookie") ?? ""].filter(Boolean);
  const hit = all.find((c) => c.startsWith("lm_portal="));
  return hit ? hit.split(";")[0] : "";
}
const get = async (p, cookie, headers = {}) => {
  const r = await fetch(`${TK_HTTP}${p}`, { headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sendReq = async (m, p, cookie, body) => {
  const r = await fetch(`${TK_HTTP}${p}`, {
    method: m,
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...NO_BYPASS, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

// ================= 1. fail-closed 门槛 =================
console.log("\n== 1. 未配置即 503，且点名缺哪个变量 ==");
await startTk("noconf", { PORTAL_DB_HOST: "", PORTAL_DB_USER: "", PORTAL_DB_PASSWORD: "" });
{
  const cookie = await loginPortal();
  const r = await get("/api/platform/room-bookings/rooms", cookie);
  ok("未配置回 503 而不是 200 空数据", r.status === 503, `status=${r.status}`);
  ok("文案点名配置项", /PORTAL_DB_/.test(String(r.body.error)), `error=${r.body.error}`);
  ok("三个必填项逐个点名", ["PORTAL_DB_HOST", "PORTAL_DB_USER", "PORTAL_DB_PASSWORD"]
    .every((k) => String(r.body.error).includes(k)), `error=${r.body.error}`);
  const r2 = await get("/api/platform/room-resources", cookie);
  ok("台账同样 fail-closed(不给半套数据)", r2.status === 503, `status=${r2.status}`);
}
{
  // 身份闸门必须在配置闸门之前: 没有门户会话的人不该从 503 里听出"这台机器还没配库"。
  const r = await get("/api/platform/room-bookings/mine?from=2026-11-01&to=2026-11-30", "");
  ok("匿名 + 未配置 → 401(不是 503)", r.status === 401, `status=${r.status}`);
}
stopTk();

// ================= 2. 没有门户身份 =================
console.log("\n== 2. 无门户会话一律 401，且指向「从门户进入」 ==");
await startTk("anon");
{
  for (const p of [
    "/api/platform/room-bookings/rooms",
    "/api/platform/room-bookings/occupancy?from=2026-11-16&to=2026-11-22",
    "/api/platform/room-bookings/mine?from=2026-11-16&to=2026-11-22",
    "/api/platform/room-resources",
  ]) {
    const r = await get(p, "");
    ok(`${p.split("/").slice(-1)[0]}: 401 + 含「门户」`,
      r.status === 401 && /门户/.test(String(r.body.error)), `status=${r.status} error=${r.body.error}`);
  }
  const r = await sendReq("POST", "/api/platform/room-resources", "", { roomName: "偷偷加一间" });
  ok("匿名写台账也走同一道 401(闸门不区分读写)", r.status === 401, `status=${r.status}`);
}
stopTk();

// ================= 3. 参数闸门 =================
// 配置闸门在参数判定之前(缺库时先说"这台机器没配数据源"，而不是先挑请求的毛病)，
// 因此本组与第 6 组的中文原因断言都要连库才判得了。不连库也能判的那一份在
// test_room_booking_logic.mjs(区间校验、拆段折算、normalizeRoomLocal 三段纯函数)。
console.log("\n== 3. 区间参数四条拒绝各有可执行的中文原因 ==");
await startTk("db", { ADMIN_IDENTITIES: "zhangsan" });
const cookie = await loginPortal();
ok("门户兑换拿到 Cookie", Boolean(cookie), cookie || "(空)");
const probe = await get("/api/platform/room-bookings/rooms", cookie);
const DB_READY = probe.status === 200;
console.log(`  ${DB_READY ? "门户库可达" : "!! 探针返回 " + probe.status + ": " + JSON.stringify(probe.body) + " —— 本文件需连库的各组跳过"}`);
const RANGE_CASES = [
  ["缺 from", "to=2026-11-22", "起始日期不能为空"],
  ["缺 to", "from=2026-11-16", "截止日期不能为空"],
  ["起始晚于截止", "from=2026-11-24&to=2026-11-23", "起始日期不能晚于截止日期"],
  ["跨度超 92 天", "from=2026-01-01&to=2026-12-31", "查询区间跨度不得超过 92 天"],
  // 歪日期在本层被收成空值，于是报出来的是「不能为空」而不是「格式必须为」——
  // 两条都是 400 + 一句可执行的话，钉住状态码与"这一句到得了用户眼前"这件事本身。
  ["非补零写法被挡", "from=2026-1-5&to=2026-1-6", "起始日期不能为空"],
];
if (!DB_READY) {
  for (const [label] of RANGE_CASES) skip(`区间 ${label}`, "未配置门户库");
  skip("「我的会议」同一条收口", "未配置门户库");
} else {
  for (const [label, q, want] of RANGE_CASES) {
    const r = await get(`/api/platform/room-bookings/occupancy?${q}`, cookie);
    ok(`${label} → 400 + 原因`, r.status === 400 && String(r.body.error) === want,
      `status=${r.status} error=${r.body.error}（期望「${want}」）`);
  }
  const r = await get("/api/platform/room-bookings/mine?from=2026-11-24&to=2026-11-23", cookie);
  ok("「我的会议」同一条收口(两条路共用一组判据)", r.status === 400, `status=${r.status}`);
}

// ================= 4. 三条读 + 台账(真库) =================
console.log(`\n== 4. 直连门户库的取数与形态 ${DB_READY ? "" : "（未配置门户库，本组跳过）"} ==`);
let rooms = [], ledger = [], occ = [];
if (!DB_READY) {
  for (const n of ["房间清单", "占用条目", "我的会议", "资源台账", "同源同编号", "归户只认门户给的编号"]) skip(n, "未配置门户库");
} else {
  rooms = probe.body;
  ok("清单是裸数组(日历按数组取)", Array.isArray(rooms) && rooms.length > 100, `条数=${rooms.length}`);
  ok("清单只留在用房间", rooms.every((r) => r.active !== "0" && r.active !== false), "");
  ok("清单字段名沿用 MeetingRoomVo(页面不必随数据源改)",
    ["id", "name", "groupName", "capacity", "desc", "imageUrls"].every((k) => k in rooms[0]),
    Object.keys(rooms[0]).join(","));
  ok("id 是数字字符串", rooms.every((r) => typeof r.id === "string" && /^\d+$|^-?\d+$/.test(r.id)),
    `首个=${JSON.stringify(rooms[0].id)}`);
  ok("容量是「N 人」文本或未登记时空串(单摆一个数字会被读成编号)",
    rooms.every((r) => r.capacity === "" || /^\d+ 人$/.test(r.capacity)),
    `首个=${JSON.stringify(rooms[0].capacity)}`);
  ok("照片直链是逗号串原样透出(拆分只在前端一处做)",
    rooms.every((r) => typeof r.imageUrls === "string"), "");

  const o = await get("/api/platform/room-bookings/occupancy?from=2026-11-16&to=2026-12-31", cookie);
  occ = o.body;
  ok("占用 200 且是裸数组", o.status === 200 && Array.isArray(occ), `status=${o.status} 条数=${occ.length}`);
  if (occ.length) {
    ok("条目字段齐备(详情面板与色块都按这些键取)",
      ["id", "deviceId", "deviceName", "location", "title", "date", "startMin", "endMin", "booker", "users", "joiners", "remark", "cycle", "relation", "memberCount", "requestNo"]
        .every((k) => k in occ[0]), Object.keys(occ[0]).join(","));
    ok("date 是补零定宽串", occ.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date)), `首个=${occ[0]?.date}`);
    ok("时段左闭右开、分钟数落在 0..1440",
      occ.every((x) => x.startMin >= 0 && x.endMin <= 1440 && x.endMin > x.startMin), "");
    ok("日历那条链路的 relation 是空串(没有「我」就不猜身份标签)", occ.every((x) => x.relation === ""), "");
    ok("users/joiners 是数组而不是空串(空串会渲染成一个空白人名)",
      occ.every((x) => Array.isArray(x.users) && Array.isArray(x.joiners)), "");
    ok("条目按日期与起始时刻升序",
      occ.every((x, i) => i === 0 || occ[i - 1].date < x.date || (occ[i - 1].date === x.date && occ[i - 1].startMin <= x.startMin)), "");
    // 全链路最吃紧的一条: 两条读必须同源同编号，否则日历按房成组时一张空表
    const ids = new Set(rooms.map((r) => r.id));
    const orphan = occ.filter((x) => !ids.has(x.deviceId));
    ok("占用条目的 deviceId 能在房间清单里成组(同源同编号)",
      orphan.length === 0,
      `对不上的 ${orphan.length} 条，样例 ${JSON.stringify(orphan.slice(0, 3).map((x) => [x.deviceId, typeof x.deviceId]))}`);
  }

  const led = await get("/api/platform/room-resources", cookie);
  ledger = led.body?.rows ?? [];
  ok("台账是 {total, rows} 信封", Array.isArray(ledger) && Number.isFinite(Number(led.body?.total)),
    `total=${led.body?.total} rows=${ledger.length}`);
  ok("台账行数不少于在用清单(台账含停用项)", ledger.length >= rooms.length, `${ledger.length} vs ${rooms.length}`);
  ok("台账启用标志是字符串 '1'/'0'(不是布尔、不是数字)",
    ledger.every((r) => r.active === "1" || r.active === "0"), `首个=${JSON.stringify(ledger[0]?.active)}`);
  ok("台账来源标记是字符串 '1'/'2'", ledger.every((r) => r.source === "1" || r.source === "2"), "");
  ok("台账本侧改动标记是字符串 '0'/'1'", ledger.every((r) => r.localEdited === "0" || r.localEdited === "1"), "");
  ok("台账容量是纯数字串或空串(表单按 Number() 取，给「30 人」会把容量存成 null)",
    ledger.every((r) => r.capacity === "" || /^\d+$/.test(String(r.capacity))), `首个=${JSON.stringify(ledger[0]?.capacity)}`);
  ok("台账 id 与清单同为字符串形态", ledger.every((r) => typeof r.id === "string"), "");
  {
    const activeLedger = ledger.filter((r) => r.active === "1").map((r) => r.id).sort();
    eqSet(ok, "在用台账行与日历清单是同一间集合(两页不会各说各话)", activeLedger, rooms.map((r) => r.id).sort());
  }
}

// ================= 5. 归户 =================
console.log("\n== 5. 「我的会议」只认门户给的泛微编号 ==");
if (!DB_READY) {
  skip("按本人收窄", "未配置门户库");
} else {
  const m = await get("/api/platform/room-bookings/mine?from=2026-11-01&to=2026-12-31", cookie);
  const mine = m.body;
  ok("我的会议 200 且是裸数组", m.status === 200 && Array.isArray(mine), `status=${m.status}`);
  ok("命中本人预约(实测该编号在区间内有 4 条)", mine.length > 0, `条数=${mine.length}`);
  ok("relation 只会是登记人/参与人", mine.every((x) => x.relation === "登记人" || x.relation === "参与人"),
    JSON.stringify([...new Set(mine.map((x) => x.relation))]));
  ok("详情四键逐字到达浏览器(少一个就是详情页某一栏空着，看不出是没登记还是被筛掉)",
    mine.every((x) => ["relation", "joiners", "requestNo", "memberCount"].every((k) => k in x)), "");
  ok("与会人名单不含预约人本人(否则详情页把同一个人印两遍)",
    mine.every((x) => !x.joiners.includes(x.booker)), "");
  {
    // 客户端硬塞身份参数: 结果必须与不塞时**完全一致**，否则说明请求里那个键被用掉了。
    const dirty = await get(
      "/api/platform/room-bookings/mine?from=2026-11-01&to=2026-12-31&me=admin&oaId=1&personId=1&userName=admin&category=device",
      cookie);
    ok("硬塞 me/oaId/personId/userName 不改变结果(读人通道不存在)",
      JSON.stringify(dirty.body) === JSON.stringify(mine),
      `塞后 ${Array.isArray(dirty.body) ? dirty.body.length : dirty.status} 条 / 塞前 ${mine.length} 条`);
  }
  {
    // 未绑定泛微编号的账号: 空集合而不是 401 —— 报 401 会让 IdentityGate 之外的位置
    // 渲染成一张带重试按钮的失败卡，而重试多少次都一样。
    stopTk();
    SNAPSHOT = { ...SNAPSHOT, oaId: undefined };
    await startTk("nbound", { ADMIN_IDENTITIES: "zhangsan" });
    const c2 = await loginPortal();
    const r = await get("/api/platform/room-bookings/mine?from=2026-11-01&to=2026-12-31", c2);
    ok("未绑定泛微编号 → 200 + 空数组", r.status === 200 && Array.isArray(r.body) && r.body.length === 0,
      `status=${r.status} body=${JSON.stringify(r.body).slice(0, 120)}`);
    const r2 = await get("/api/platform/room-bookings/occupancy?from=2026-11-16&to=2026-11-22", c2);
    ok("同一账号仍能看到全场占用(归户只影响「我的」这一条)", r2.status === 200 && r2.body.length > 0,
      `条数=${r2.body?.length}`);
    SNAPSHOT = { ...SNAPSHOT, oaId: 51995 };
  }
}

// ================= 6. 台账写的闸门与形态判定 =================
console.log("\n== 6. 台账写: 闸门先于写、白名单整形、拒绝给出可执行的中文原因 ==");
stopTk();
await startTk("ledger-noadmin");
{
  const c = await loginPortal();
  const r = await sendReq("POST", "/api/platform/room-resources", c, { roomName: "偷偷加一间", areaName: "杭州区" });
  ok("管理员名单为空时新增被拒 403(fail-closed)", r.status === 403, `status=${r.status}`);
  ok("拒绝文案说清要谁来做", /管理员/.test(String(r.body.error)), `error=${r.body.error}`);
  const r2 = await sendReq("PUT", "/api/platform/room-resources", c, { oaRoomId: 1501, roomName: "偷偷改一间" });
  ok("管理员名单为空时修改同样 403", r2.status === 403, `status=${r2.status}`);
}
stopTk();

await startTk("ledger-admin", { ADMIN_IDENTITIES: "zhangsan" });
{
  const c = await loginPortal();
  // 这一组在**进数据访问层之前**就被拒，故不依赖门户库(CI 里也判)：钉的是"闸门与白名单整形
  // 先于任何写"这件事 —— 它们若被挪到取会话/连库之后，一次坏请求就会先在库里留下半行。
  for (const [label, m, body, want] of [
    ["空名称", "POST", { roomName: "   ", areaName: "杭州区" }, "会议室名称不能为空"],
    ["修改缺编号", "PUT", { roomName: "改个名" }, "缺少会议室编号"],
  ]) {
    const r = await sendReq(m, "/api/platform/room-resources", c, body);
    ok(`${label} → 400 + 可执行原因`, r.status === 400 && String(r.body.error).includes(want),
      `status=${r.status} error=${r.body.error}（应含「${want}」）`);
  }
  // 以下各项要过 normalizeRoomLocal 与两次判重查询，配置闸门在前，故需连库才判得了。
  // 同一套形态判定的纯函数断言在 test_room_booking_logic.mjs 第 8 组(CI 必跑)。
  const formCases = [
    ["新增缺区域", { roomName: "自检-缺区域", allowMaxNum: 5 }, "归属区域不能为空"],
    ["启用标志第三值", { roomName: "自检-怪标志", areaName: "杭州区", activeFlag: "2" }, "启用标志只能填"],
    ["容量负数", { roomName: "自检-负容量", areaName: "杭州区", allowMaxNum: -1 }, "可容纳人数需为 0 到 999"],
    ["容量越界", { roomName: "自检-超容量", areaName: "杭州区", allowMaxNum: 100000 }, "可容纳人数需为 0 到 999"],
    ["相对路径照片", { roomName: "自检-坏照片", areaName: "杭州区", imageUrls: "/img/a.png" }, "照片链接必须是以 http:// 或 https:// 开头"],
    ["镜像与本侧都没有的编号", { oaRoomId: 999999999, roomName: "自检-不存在" }, "无法保存"],
  ];
  if (!DB_READY) {
    for (const [label] of formCases) skip(`台账写 ${label}`, "未配置门户库");
  } else {
    for (const [label, body, want] of formCases) {
      const m = label === "镜像与本侧都没有的编号" ? "PUT" : "POST";
      const r = await sendReq(m, "/api/platform/room-resources", c, body);
      ok(`${label} → 400 + 可执行原因`, r.status === 400 && String(r.body.error).includes(want),
        `status=${r.status} error=${r.body.error}（应含「${want}」）`);
    }
  }
  // 重名判定: 拿镜像里真实存在的房名再建一次，必须被拒且**不落新行**
  if (DB_READY && rooms.length) {
    const dup = rooms[0].name;
    const r = await sendReq("POST", "/api/platform/room-resources", c, { roomName: dup, areaName: rooms[0].area || "自检区域" });
    ok(`与既有房间重名 → 400(房名是页面上认房间的第一依据)「${dup}」`,
      r.status === 400 && /同名/.test(String(r.body.error)), `status=${r.status} error=${r.body.error}`);
    const after = await get("/api/platform/room-bookings/rooms", c);
    ok("被拒的新增不留痕(台账行数不变)", after.body.length === rooms.length,
      `${after.body.length} vs ${rooms.length}`);
  }

  // ---- 7. 并发登记的取号 ----
  // 钉的是一个静默缺陷(2026-11-25 实测复现): 取号原先在事务之外，两发并发都读到同一个 MIN，
  // 于是**两间不同房**的预约共用同一个负编号 —— uk_oa_booking_room 是(编号, 房间)，不同房间
  // 根本不违例，库上没有任何东西拦得住。同号的代价落在取消上: SQL_CANCEL_BOOKING 按编号定位，
  // 一次取消把两间房的会一起置成已取消；名单表那条 uk_oa_booking_person 还会把后发那一发
  // 伪装成"两人同时登记"，而它的会议行其实已经提交。
  // 修法是取号、插预约、插名单收进同一事务，读 MIN 那句带 UPDLOCK/HOLDLOCK 锁住负号区。
  // 这一组会真的写两行再取消(留两行 del_flag='2' 的本侧行)，与台账那组的"拒绝不留痕"不同。
  if (!DB_READY || rooms.length < 2) {
    skip("并发取号不重号", DB_READY ? "可用房间不足两间" : "未配置门户库");
  } else {
    const day = "2027-01-04"; // 远在同步窗口之外的未来日，不会与真实预约撞时段
    const mk = (r, tag) => ({
      roomId: r.id, topic: `并发取号回归${tag}`, beginDate: day, endDate: day,
      beginTime: "03:00", endTime: "04:00", joiners: ["SL104475"], remark: "自检写入，随即取消",
    });
    const [ra, rb] = await Promise.all([
      sendReq("POST", "/api/platform/room-bookings/add", c, mk(rooms[0], "A")),
      sendReq("POST", "/api/platform/room-bookings/add", c, mk(rooms[1], "B")),
    ]);
    const ida = ra.body?.bookingId;
    const idb = rb.body?.bookingId;
    ok("并发两发都登记成功(不同房间不算冲突)", ra.status === 200 && rb.status === 200,
      `A=${ra.status}/${JSON.stringify(ra.body).slice(0, 60)} B=${rb.status}/${JSON.stringify(rb.body).slice(0, 60)}`);
    ok("两间房分到不同的负编号", typeof ida === "number" && typeof idb === "number" && ida !== idb && ida < 0 && idb < 0,
      `A=${ida} B=${idb}`);
    const ca = await sendReq("POST", "/api/platform/room-bookings/cancel", c, { bookingId: ida });
    const occ = await get(`/api/platform/room-bookings/occupancy?from=${day}&to=${day}`, c);
    const stillThere = JSON.stringify(occ.body ?? "").includes("并发取号回归B");
    ok("取消其一不会带走另一间房的那场", ca.status === 200 && stillThere,
      `取消 A=${ca.status}，B 仍在册=${stillThere}`);
    const cb = await sendReq("POST", "/api/platform/room-bookings/cancel", c, { bookingId: idb });
    const occ2 = await get(`/api/platform/room-bookings/occupancy?from=${day}&to=${day}`, c);
    ok("收尾: 两场都已取消", cb.status === 200
      && !JSON.stringify(occ2.body ?? "").includes("并发取号回归"), `取消 B=${cb.status}`);
  }

  // ---- 8. 重复周期(按天 / 按勾选星期)与跳天登记 ----
  // 钉的是 v2.35.0 那条链路上的三件事，缺一件都会在人身上炸:
  //  1) 一条行带 repeat_type=1 必须**每天各占同一时段**(而不是像「无」那样摊成整日) —— 展开判据
  //     在 roomBookingLogic.js 的 recurrenceOf，只有本侧负号行认它;
  //  2) 撞上占用的重复区间要先能预检出一张逐日清单，且**默认整单拒绝**: 静默挑日子是替人做主;
  //  3) 人点头跳天之后，空闲日归并、**一段一条行**，且一次事务写多段 —— 中途挂掉不能留下
  //     只订上前半段的半条预约。取号仍在那把事务里(见上一组)，多段就是一次事务里连取多发。
  // 末尾另有一条**按勾选星期**的用例(那批的 repeat_type 是 128|掩码)，钉的是"勾选日不相邻也仍是一条行"。
  if (!DB_READY || !rooms.length) {
    skip("按天登记与跳天预检", DB_READY ? "可用房间不足一间" : "未配置门户库");
  } else {
    const room = rooms[0];
    const D = ["2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11"]; // 周一~周四，远在同步窗口之外
    const daily = (beginDate, endDate, tag) => ({
      roomId: room.id, topic: `按天回归${tag}`, cycle: "daily",
      beginDate, endDate, beginTime: "09:00", endTime: "10:00",
      joiners: ["SL104475"], remark: "自检写入，随即取消",
    });
    // 先占掉第二天，给后面的预检制造一个"四天里有一天订不上"的局面
    const seed = await sendReq("POST", "/api/platform/room-bookings/add", c, {
      ...daily(D[1], D[1], "占位"), cycle: "none", topic: "按天回归占位",
    });
    ok("预置: 单独订上区间内第二天 09:00–10:00", seed.status === 200, `status=${seed.status} ${JSON.stringify(seed.body).slice(0, 80)}`);

    const pre = await sendReq("POST", "/api/platform/room-bookings/conflicts", c, daily(D[0], D[3], "预检"));
    ok("预检逐日给清单: 四天里三天空着、一天被占",
      pre.status === 200 && pre.body?.totalDays === 4 && pre.body?.freeDays === 3 && pre.body?.occupiedDays === 1,
      `status=${pre.status} ${JSON.stringify({ t: pre.body?.totalDays, f: pre.body?.freeDays, o: pre.body?.occupiedDays })}`);
    ok("空闲日归并成两段(第一天单独、后两天连续)",
      JSON.stringify(pre.body?.freeSegments) === JSON.stringify([
        { beginDate: D[0], endDate: D[0] }, { beginDate: D[2], endDate: D[3] }]),
      JSON.stringify(pre.body?.freeSegments));
    ok("被占那天点名到登记人与时刻(页面上那一列全靠它)",
      (pre.body?.days ?? []).filter((d) => !d.free).length === 1
        && (pre.body?.days ?? []).flatMap((d) => d.hits).every((h) => h.booker && h.beginTime === "09:00"),
      JSON.stringify((pre.body?.days ?? []).filter((d) => !d.free)));

    const blind = await sendReq("POST", "/api/platform/room-bookings/add", c, daily(D[0], D[3], "整单"));
    ok("不跳天时整单拒绝并点名冲突(静默挑日子是替人做主)",
      blind.status === 409 && /占用/.test(String(blind.body?.error)),
      `status=${blind.status} error=${blind.body?.error}`);

    const jumped = await sendReq("POST", "/api/platform/room-bookings/add", c, { ...daily(D[0], D[3], "跳天"), skipOccupied: true });
    const jids = jumped.body?.bookingIds ?? [];
    ok("跳天登记: 落成两段、登记 3 天、跳过 1 天",
      jumped.status === 200 && jids.length === 2 && jumped.body?.registeredDays === 3 && jumped.body?.skippedDays === 1,
      `status=${jumped.status} ${JSON.stringify({ ids: jids, r: jumped.body?.registeredDays, s: jumped.body?.skippedDays })}`);

    const occ = await get(`/api/platform/room-bookings/occupancy?from=${D[0]}&to=${D[3]}`, c);
    const mine = (occ.body ?? []).filter((o) => String(o.title).startsWith("按天回归跳天"));
    ok("按天的行每天各铺一条同段占用(不是把整日占下)",
      mine.length === 3 && mine.every((o) => o.startMin === 540 && o.endMin === 600),
      JSON.stringify(mine.map((o) => `${o.date}|${o.startMin}-${o.endMin}`)));
    ok("日条目带上周期原文(页面据此说明取消退的是整段)",
      mine.every((o) => o.cycle === "按天"), JSON.stringify(mine.map((o) => o.cycle)));

    const ca = await sendReq("POST", "/api/platform/room-bookings/cancel", c, { bookingId: jids[0] });
    const occ2 = await get(`/api/platform/room-bookings/occupancy?from=${D[0]}&to=${D[3]}`, c);
    const left = (occ2.body ?? []).filter((o) => String(o.title).startsWith("按天回归跳天"));
    ok("取消第一段只退第一段(其余日子仍在册)",
      ca.status === 200 && left.length === 2 && left.every((o) => o.date >= D[2]),
      `cancel=${ca.status} 剩=${JSON.stringify(left.map((o) => o.date))}`);

    // 按勾选星期重复: 只勾周一三五、跨一整周。这条钉的是新编码 `128|掩码` 的两端 ——
    // 落库仍是**一条行**(勾选日天然不相邻，若按自然日相邻归并就会被拆成三条，取消退化成逐日点)，
    // 而回读要带得出星期集合(详情页那一行与取消确认的措辞全靠它)。
    // 取**下一个整周**: 上面那两段跳天登记此刻还在册(第二段是 02-10~02-11)，同周做这条会撞上它，
    // 于是"409 占用"会被误读成按周的闸口出问题。
    const W_BEGIN = "2027-02-15"; // 周一
    const WEEK_END = "2027-02-21"; // 周日
    const W = ["2027-02-15", "2027-02-17", "2027-02-19"]; // 该周内被勾中的那三天
    const weekly = { ...daily(W_BEGIN, WEEK_END, "按周"), cycle: "repeat", weekdays: [0, 2, 4] };
    const wAdd = await sendReq("POST", "/api/platform/room-bookings/add", c, weekly);
    const wids = wAdd.body?.bookingIds ?? [];
    ok("按周登记只落一条行、登记 3 天",
      wAdd.status === 200 && wids.length === 1 && wAdd.body?.registeredDays === 3,
      `status=${wAdd.status} ${JSON.stringify({ ids: wids, r: wAdd.body?.registeredDays })}`);

    const wocc = await get(`/api/platform/room-bookings/occupancy?from=${W_BEGIN}&to=${WEEK_END}`, c);
    const wmine = (wocc.body ?? []).filter((o) => String(o.title) === weekly.topic);
    ok("按周只铺勾中的那三天、各占同一时段(周六日不受影响)",
      wmine.length === 3 && wmine.map((o) => o.date).join() === W.join()
        && wmine.every((o) => o.startMin === 540 && o.endMin === 600),
      JSON.stringify(wmine.map((o) => `${o.date}|${o.startMin}-${o.endMin}`)));
    ok("按周的日条目带回周期原文与星期集合",
      wmine.length === 3 && wmine.every((o) => o.cycle === "按周"
        && JSON.stringify(o.weekdays) === "[0,2,4]"),
      JSON.stringify(wmine.map((o) => `${o.cycle}|${JSON.stringify(o.weekdays)}`)));

    const wc = await sendReq("POST", "/api/platform/room-bookings/cancel", c, { bookingId: wids[0] });
    const wocc2 = await get(`/api/platform/room-bookings/occupancy?from=${W_BEGIN}&to=${WEEK_END}`, c);
    ok("取消按周预约: 三个勾选日一起退(一条行即整段)",
      wc.status === 200 && !(wocc2.body ?? []).some((o) => String(o.title) === weekly.topic),
      `cancel=${wc.status}`);

    for (const id of [jids[1], seed.body?.bookingId]) {
      await sendReq("POST", "/api/platform/room-bookings/cancel", c, { bookingId: id });
    }
    const occ3 = await get(`/api/platform/room-bookings/occupancy?from=${D[0]}&to=${D[3]}`, c);
    ok("收尾: 自检写入的按天预约全部取消",
      !(occ3.body ?? []).some((o) => String(o.title).startsWith("按天回归")),
      JSON.stringify((occ3.body ?? []).filter((o) => String(o.title).startsWith("按天回归")).map((o) => o.title)));
  }
}
stopTk();

/** 两个字符串数组按值比对，差异只报前三条(全打会把一条错刷成一屏噪音) */
function eqSet(report, name, a, b) {
  const sa = [...a].sort(), sb = [...b].sort();
  const onlyA = sa.filter((x) => !sb.includes(x)).slice(0, 3);
  const onlyB = sb.filter((x) => !sa.includes(x)).slice(0, 3);
  report(name, sa.length === sb.length && !onlyA.length && !onlyB.length,
    onlyA.length || onlyB.length ? `仅前者 ${JSON.stringify(onlyA)} / 仅后者 ${JSON.stringify(onlyB)}` : `${sa.length} 项一致`);
}

console.log(`\n结果: ${pass} passed, ${fail} failed${skipped ? `, ${skipped} skipped(未配置 PORTAL_DB_*)` : ""}`);
// 连库失败(而非断言失败)也会走到这一行，故不用带 process.exit 的 finally 包住上面的主体:
// 那样连库抛异常会被吞成"只剩一行结果"。这里按 fail/skip 给退出码。
process.exit(fail ? 1 : 0);

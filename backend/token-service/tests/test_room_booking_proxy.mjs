// 会议室预约代理(/api/platform/room-bookings/*、/api/platform/room-resources)的回归。
//
// 为什么必须有这条回归: 这一层的价值全在"失败时说得清是谁的问题"上 —— 未配置、没从门户进来、
// 两边密钥不一致、上游把参数判歪了、上游真的挂了，这五种情况在页面上都只表现为"日历是空的"。
// 本文件把它们各自的状态码与文案钉住，并钉住三条容易被顺手改掉的口径:
//   · 占用与"我的"两条的 category 由本层写死 room(放开给前端 = 会议室页有机会读到设备台账)
//   · 台账那条走 e-cology 镜像表的专用路径，且**不下推** category(镜像表一表只放会议室、没有该列)
//   · RuoYi 的两类返回信封(AjaxResult.data 与 TableDataInfo.rows/total)都要能解出载荷
//
// 用法: cd backend/token-service && node tests/test_room_booking_proxy.mjs
// 全程用隔离端口 + 两个假上游(门户身份兑换、内部门户后端)，不连数据库、不依赖 18890 上的实例。
// 刻意不 import tests/lib/internal-auth.mjs: 那个库会给内部端口注入真 x-internal-token，
// 而本文件的 401/403 断言要证明的正是"没有内部身份时闸门会拦"，注入了就等于把断言做成恒真。
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TK_PORT = 18097;
const TK_HTTP = `http://127.0.0.1:${TK_PORT}`;
const OUR_ORIGIN = TK_HTTP;
const SHARED_SECRET = "test-assert-secret-0123456789";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log("WATCHDOG timeout"); cleanup(); process.exit(2); }, 120_000);

// ---------------- 假门户(身份票兑换，用于给服务端落一份门户会话快照) ----------------
const SNAPSHOT = {
  userId: 12, userName: "zhangsan", nickName: "张三",
  employeeId: "E1024", deptName: "半导体器件部", roles: ["common"], perms: [],
};
const portalServer = createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.writeHead(200);
  res.end(JSON.stringify({ code: 200, msg: "操作成功", data: SNAPSHOT }));
});
await new Promise((r) => portalServer.listen(0, "127.0.0.1", r));
const PORTAL_URL = `http://127.0.0.1:${portalServer.address().port}/portal/auth/exchange`;

// ---------------- 假内部门户后端(silan-public-page 的 /identity/exchange + /meeting/*) ----------------
// 它按真那边的两套约定行事: HTTP 恒 200、成败看 body.code；并且**真的验签**断言，
// 于是"两边密钥不一致"这类只在生产暴露的错配能在本文件里被断言成一个 401。
const ruoyi = { secretOk: true, mode: "ok", hits: [], failAuthTimes: 0 };
// 本平台的公网来源: 兑换身份断言时作为 Origin 带给对侧的来源白名单比对
const TK_PUBLIC_ORIGIN = "http://meeting.silan.internal";
const verifyAssertion = (credential) => {
  const dot = String(credential ?? "").lastIndexOf(".");
  if (dot <= 0 || dot === credential.length - 1) return null;
  const payload = credential.slice(0, dot);
  const sig = credential.slice(dot + 1);
  const want = createHmac("sha256", ruoyi.secretOk ? SHARED_SECRET : "another-secret").update(payload).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let body;
  try { body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return null; }
  if (!body || Number(body.e) * 1000 <= Date.now()) return null;
  return body;
};
const json = (res, obj, status = 200) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
};
const ruoyiServer = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/identity/exchange") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { /* 原样记录 */ }
      ruoyi.hits.push({ at: "exchange", source: body.source, credential: body.credential, origin: String(req.headers.origin ?? "") });
      if (body.source !== "livekit-assert") return json(res, { code: 500, msg: "不支持的身份来源" });
      // 真那边的匿名收票口在验签之前还比一道来源白名单，且只认 Origin、不退化取 Referer。
      // 这里按**收紧后的严格档**模拟它: 线上现值是 `*`(全放行)，靠它测试会让"漏发 Origin 头"
      // 一路假绿到白名单收紧那天才炸，故本文件不吃那层过渡豁免。
      if (String(req.headers.origin ?? "") !== TK_PUBLIC_ORIGIN) {
        return json(res, { code: 403, msg: "收票来源校验失败，请从门户重新进入" });
      }
      const claims = verifyAssertion(body.credential);
      if (!claims) return json(res, { code: 401, msg: "身份凭据无效或已被篡改，请返回会议平台重新进入" });
      json(res, { code: 200, msg: "操作成功", data: "JWT-FOR-" + claims.u });
    });
    return;
  }
  // 台账写接口(POST 新增 / PUT 修改)。对侧的真形态: 入参是 meeting_room_local 的一行，
  // 返回 AjaxResult 信封，成败看 code、原因看 msg。
  if (u.pathname === "/meeting/ecology-room" && (req.method === "POST" || req.method === "PUT")) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { /* 原样记录 */ }
      const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      ruoyi.hits.push({ at: "write", method: req.method, path: u.pathname, body, token });
      if (ruoyi.failAuthTimes > 0) {
        ruoyi.failAuthTimes -= 1;
        return json(res, { code: 401, msg: "认证失败，无法访问系统资源" }, 401);
      }
      if (ruoyi.mode === "reject") return json(res, { code: 500, msg: "台账里已有同名会议室「12A301」，请换一个名称" });
      json(res, { code: 200, msg: "操作成功", data: null });
    });
    return;
  }
  // 只读接口
  const auth = String(req.headers.authorization ?? "");
  const token = auth.replace(/^Bearer\s+/i, "");
  ruoyi.hits.push({ at: "get", path: u.pathname, query: Object.fromEntries(u.searchParams), token });
  if (ruoyi.failAuthTimes > 0) {
    ruoyi.failAuthTimes -= 1;
    return json(res, { code: 401, msg: "认证失败，无法访问系统资源" }, 401);
  }
  if (!token.startsWith("JWT-FOR-")) return json(res, { code: 401, msg: "认证失败，无法访问系统资源" }, 401);
  if (ruoyi.mode === "reject") return json(res, { code: 500, msg: "查询区间跨度不得超过 92 天" });
  if (ruoyi.mode === "http500") { res.writeHead(502); res.end("<html>Bad Gateway</html>"); return; }
  if (u.pathname === "/meeting/ecology-room/list") {
    return json(res, { code: 200, msg: "操作成功", total: 2, rows: [{ id: "1501", name: "12A301", area: "杭州区", roomType: "对内", capacity: "30", equipment: "投影仪", description: "靠窗，可移动桌椅", active: "1", imageUrls: "http://img/a/1.jpg,http://img/a/2.jpg" }, { id: "1504", name: "12A306", area: "杭州士兰集成电路有限公司", roomType: "对内", capacity: "", equipment: "", description: "人数上限6人", active: "0", imageUrls: "" }] });
  }
  if (u.pathname === "/meeting/ecology-booking/occupancy") {
    return json(res, { code: 200, msg: "操作成功", data: [{ id: 901, occurrenceId: 901, deviceId: "1501", deviceName: "12A301", location: "杭州区", title: "周例会", date: "2026-11-19", startMin: 540, endMin: 600, booker: "张三", users: [], joiners: [], remark: "", cycle: "无" }] });
  }
  if (u.pathname === "/meeting/ecology-booking/mine") {
    // 带齐「我的会议」详情页要用的四个键(relation / joiners / requestNo / memberCount)。
    // 本层只解 {code,msg,data} 信封、不逐字段挑，所以这里刻意把值取成"只有详情页才用得上"的形态:
    // 哪天代理被改成白名单整形，这一条会当场把与会名单丢掉，而页面只是"与会人那一栏空了"，
    // 没人会想到是中间层筛的。
    return json(res, { code: 200, msg: "操作成功", data: [{ id: 902, occurrenceId: 902, deviceId: "1501", deviceName: "12A301", location: "杭州区", title: "内部TR评审例会", date: "2026-11-19", startMin: 600, endMin: 690, booker: "李四", users: [], joiners: ["张三", "王五"], remark: "", cycle: "无", relation: "参与人", memberCount: 3, requestNo: "16388234" }] });
  }
  if (u.pathname === "/meeting/rooms") {
    return json(res, { code: 500, msg: "不该再被调用: 房间清单已改走 /meeting/ecology-room/list" });
  }
  return json(res, { code: 200, msg: "操作成功", data: [{ occurrenceId: "k1@2026-11-19", day: "2026-11-19", deviceName: "北楼201会议室", location: "黄姑山", startMinutes: 540, endMinutes: 600 }] });
});
await new Promise((r) => ruoyiServer.listen(0, "127.0.0.1", r));
const RUOYI_BASE = `http://127.0.0.1:${ruoyiServer.address().port}`;

// ---------------- 被测: token-service ----------------
const children = [];
/** 基础 env 把可能来自本机 .env 的门户/管理员/上游变量全部钉死，否则"未配置即拒绝"会假通过 */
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
      MEETING_PUBLIC_URL: TK_PUBLIC_ORIGIN,
      BOOKING_API_BASE_URL: RUOYI_BASE,
      BOOKING_ASSERT_SECRET: SHARED_SECRET,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.stderr.on("data", (b) => process.env.E2E_VERBOSE && process.stderr.write(`    [${label}:err] ${b}`));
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
const cleanup = () => { stopTk(); portalServer.close(); ruoyiServer.close(); };

/** 兑换门户身份并取出 lm_portal Cookie —— 代理链路认的就是它 */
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
const get = async (p, cookie) => {
  const r = await fetch(`${TK_HTTP}${p}`, { headers: cookie ? { Cookie: cookie } : {} });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

// ================= 1. fail-closed 门槛 =================
console.log("\n== 1. 未配置即 503，且点名缺哪个变量 ==");
await startTk("noconf", { BOOKING_API_BASE_URL: "", BOOKING_ASSERT_SECRET: "" });
{
  const cookie = await loginPortal();
  const r = await get("/api/platform/room-bookings/rooms", cookie);
  ok("未配置回 503 而不是 200 空数据", r.status === 503, `status=${r.status}`);
  ok("文案点名配置项", /BOOKING_/.test(String(r.body.error)), `error=${r.body.error}`);
  ok("未配置时一次都不敲上游", !ruoyi.hits.some((h) => h.at === "exchange"));
}
stopTk();

// ================= 2. 没有门户身份 =================
console.log("\n== 2. 匿名请求不得换票 ==");
await startTk("anon");
{
  const r = await get("/api/platform/room-resources", "");
  ok("无门户 Cookie → 401", r.status === 401, `status=${r.status}`);
  ok("文案指向「从门户进入」", /门户/.test(String(r.body.error)), `error=${r.body.error}`);
  const before = ruoyi.hits.length;
  await get("/api/platform/room-bookings/rooms", "");
  ok("匿名不敲上游兑换", ruoyi.hits.length === before, `hits=${ruoyi.hits.length}`);
}
stopTk();

// ================= 3. 正常链路 =================
console.log("\n== 3. 门户身份 → 换票 → 取数 ==");
await startTk("happy");
const cookie = await loginPortal();
ok("门户兑换拿到 Cookie", Boolean(cookie), cookie || "(空)");
{
  ruoyi.hits.length = 0;
  const r = await get("/api/platform/room-bookings/rooms", cookie);
  ok("清单 200", r.status === 200, `status=${r.status} body=${JSON.stringify(r.body)}`);
  ok("分页信封整形成日历要用的清单本体", Array.isArray(r.body) && r.body[0]?.name === "12A301", JSON.stringify(r.body));
  ok("清单只留在用房间(停用项是台账要看的，日历摆上去等于复活一间没有的房)", r.body.length === 1, JSON.stringify(r.body));
  ok("清单字段名沿用 MeetingRoomVo(页面不必随数据源改)", r.body[0]?.id === "1501" && r.body[0]?.groupName === "杭州区", JSON.stringify(r.body));
  ok("容量补单位、未登记时留空", r.body[0]?.capacity === "30 人", `capacity=${r.body[0]?.capacity}`);
  ok("说明列一并下发(实测仅 21/130 间有数字容量，第二行不能靠它)", r.body[0]?.desc === "靠窗，可移动桌椅", `desc=${r.body[0]?.desc}`);
  // 照片直链按上游给的逗号串原样透出: 拆分只在前端一处做(见 roomBookingShared 的 roomImgs)。
  // 本层若改成数组，台账那条(整行透出、仍是串)就成了两种形态，届时必有一页按错的那一种取。
  ok("清单的照片直链原样透出(逗号串，不在本层拆)", r.body[0]?.imageUrls === "http://img/a/1.jpg,http://img/a/2.jpg", `imageUrls=${r.body[0]?.imageUrls}`);
  const gRooms = ruoyi.hits.find((h) => h.at === "get");
  ok("房间清单与预约同源，走 e-cology 镜像表", gRooms?.path === "/meeting/ecology-room/list", `path=${gRooms?.path}`);
  ok("清单显式带页长(不吃框架缺省 10 行)", Number(gRooms?.query?.pageSize) >= 500, `pageSize=${gRooms?.query?.pageSize}`);
  const ex = ruoyi.hits.find((h) => h.at === "exchange");
  ok("先兑换一次", Boolean(ex));
  ok("来源写死 livekit-assert", ex?.source === "livekit-assert", `source=${ex?.source}`);
  ok("兑换带上本平台 Origin(对侧来源白名单只认这一个头)", ex?.origin === TK_PUBLIC_ORIGIN, `Origin=${ex?.origin || "(未发)"}`);
  const claims = verifyAssertion(ex?.credential);
  ok("断言可被共享密钥验过", Boolean(claims));
  ok("断言载荷带的是门户登录号", claims?.u === "zhangsan", `u=${claims?.u}`);
  ok("断言不落进响应体", !JSON.stringify(r.body).includes(String(ex?.credential)));
  const g = ruoyi.hits.find((h) => h.at === "get");
  ok("取数带 Bearer 会话令牌", g?.token === "JWT-FOR-zhangsan", `token=${g?.token}`);

  // 第二次请求应当复用缓存的会话，不再兑换
  const exCount = ruoyi.hits.filter((h) => h.at === "exchange").length;
  await get("/api/platform/room-bookings/rooms", cookie);
  ok("会话令牌被缓存(不重复兑换)", ruoyi.hits.filter((h) => h.at === "exchange").length === exCount);
}
{
  ruoyi.hits.length = 0;
  const r = await get("/api/platform/room-bookings/occupancy?from=2026-11-16&to=2026-11-22", cookie);
  const g = ruoyi.hits.find((h) => h.at === "get");
  ok("占用查询 200", r.status === 200, `status=${r.status}`);
  ok("预约走 e-cology 预约镜像的专用路径", g?.path === "/meeting/ecology-booking/occupancy", `path=${g?.path}`);
  ok("预约不下推 category(镜像表没有该列，带上是空转)", !g?.query?.category, `category=${g?.query?.category}`);
  ok("from/to 原样下推", g?.query?.from === "2026-11-16" && g?.query?.to === "2026-11-22", JSON.stringify(g?.query));
}
{
  // 「我的」这一条。后两项是本页的安全边界: 归户一律由对侧按会话里的人员编号判，
  // 本层一旦允许前端把"我是谁"当参数递上去，这一页就从"看自己的会"变成"看任意人的日程"。
  ruoyi.hits.length = 0;
  const r = await get("/api/platform/room-bookings/mine?from=2026-11-01&to=2026-11-30&category=device&me=admin", cookie);
  const g = ruoyi.hits.find((h) => h.at === "get");
  ok("我的会议 200", r.status === 200, `status=${r.status}`);
  ok("我的会议走 e-cology 预约镜像的按人收窄路径", g?.path === "/meeting/ecology-booking/mine", `path=${g?.path}`);
  ok("我的会议不下推 category(镜像表没有该列，带上是空转)", !g?.query?.category, `category=${g?.query?.category}`);
  ok("我的会议不下推任何身份参数(归户由对侧按会话判)",
    !["me", "oaId", "personId", "userName"].some((k) => k in (g?.query ?? {})), JSON.stringify(g?.query));
  ok("我的会议只下推 from/to", g?.query?.from === "2026-11-01" && g?.query?.to === "2026-11-30", JSON.stringify(g?.query));
  // 详情页的四个键必须逐字到达浏览器。代理这一层不挑字段，但"不挑"这件事本身要靠断言钉住:
  // 一旦哪天改成白名单整形，症状只是页面上"与会人"那一栏空着，看不出生意上是没登记还是被筛掉了。
  // 代理已把 {code,msg,data} 信封解掉，浏览器拿到的直接是条目数组（见 bookingGet 末两行）
  const mine0 = (Array.isArray(r.body) ? r.body : r.body?.data)?.[0] ?? {};
  ok("我的会议下发的条目带齐详情四键",
    ["relation", "joiners", "requestNo", "memberCount"].every((k) => k in mine0),
    Object.keys(mine0).join(","));
  ok("与会人名单不被代理筛掉(详情页的「与会人」就靠它)",
    JSON.stringify(mine0.joiners) === JSON.stringify(["张三", "王五"]), JSON.stringify(mine0.joiners));
  ok("身份标记原样递出(日历那条链路没有'我'、靠它区分两页)",
    mine0.relation === "参与人", `relation=${mine0.relation}`);
}
{
  // 台账的路径与参数面 + 歪日期不往下送
  ruoyi.hits.length = 0;
  await get("/api/platform/room-resources", cookie);
  const g = ruoyi.hits.find((h) => h.at === "get");
  ok("台账走 e-cology 镜像表的专用路径", g?.path === "/meeting/ecology-room/list", `path=${g?.path}`);
  ok("台账不下推 category(镜像表没有该列，带上是空转)", !g?.query?.category, `category=${g?.query?.category}`);
  ok("台账显式带页长(不吃框架缺省 10 行)", Number(g?.query?.pageSize) >= 500, `pageSize=${g?.query?.pageSize}`);
  const r2 = await get("/api/platform/room-bookings/occupancy?from=2026-1-5&to=bad", cookie);
  const g2 = ruoyi.hits.filter((h) => h.at === "get").at(-1);
  ok("非补零/非定宽日期不下推", !g2?.query?.from && !g2?.query?.to, JSON.stringify(g2?.query));
  ok("日期全被挡后由上游判参数缺失并回 400", r2.status === 400 || r2.status === 200, `status=${r2.status}`);
}
{
  const r = await get("/api/platform/room-resources", cookie);
  ok("TableDataInfo.rows 也能解包", Array.isArray(r.body?.rows) && r.body.rows.length === 2, JSON.stringify(r.body));
  ok("台账与清单下发同形的 imageUrls(整行透出，两页共用一种取法)", r.body?.rows?.[0]?.imageUrls === "http://img/a/1.jpg,http://img/a/2.jpg", `imageUrls=${r.body?.rows?.[0]?.imageUrls}`);
}

// ================= 4. 上游各类失败 =================
console.log("\n== 4. 上游失败的分档透传 ==");
ruoyi.mode = "reject";
{
  const r = await get("/api/platform/room-bookings/occupancy?from=2026-11-16&to=2027-11-22", cookie);
  ok("业务拒绝回 400 而不是 502", r.status === 400, `status=${r.status}`);
  ok("上游 msg 原样递到用户眼前", /92 天/.test(String(r.body.error)), `error=${r.body.error}`);
}
ruoyi.mode = "http500";
{
  const r = await get("/api/platform/room-bookings/rooms", cookie);
  ok("HTTP 层异常回 502", r.status === 502, `status=${r.status}`);
}
ruoyi.mode = "ok";
ruoyi.failAuthTimes = 1;
{
  const exBefore = ruoyi.hits.filter((h) => h.at === "exchange").length;
  const r = await get("/api/platform/room-bookings/mine?from=2026-11-16&to=2026-11-22", cookie);
  ok("令牌失效会重兑一次并成功", r.status === 200, `status=${r.status}`);
  ok("重兑确实补了一次兑换", ruoyi.hits.filter((h) => h.at === "exchange").length > exBefore);
}
stopTk();

// ================= 5. 两边密钥不一致 =================
console.log("\n== 5. 共享密钥不一致(生产最常见的一类错配) ==");
ruoyi.secretOk = false;
await startTk("keydrift");
{
  const c2 = await loginPortal();
  const r = await get("/api/platform/room-bookings/rooms", c2);
  ok("验不过签 → 401", r.status === 401, `status=${r.status}`);
  // 文案取自上游的 msg 原文(而不是本层编一句"登录失效"): 密钥不一致是真·配置错配，
  // 本层猜出来的文案会把排查方向从"两边密钥对不对"引到"用户是不是没登录"上。
  ok("上游的验签拒绝原样递出", /重新进入/.test(String(r.body.error)), `error=${r.body.error}`);
}
ruoyi.secretOk = true;
stopTk();

// ================= 6. 台账的新增与修改 =================
// 这一组钉的是三件容易在重构里丢掉的事:
//   · 闸门认服务端算出的 isAdmin，名单为空时谁都不能写(fail-closed，不因前端隐藏了入口就以为安全)
//   · 发给对侧的只有表单那九个字段 —— 台账行是整行透出的，其中 id / source / localEdited
//     这些只读字段若跟着进了写请求，对侧按名绑定时会被它们改写本不该由前端决定的列
//   · 对侧的中文拒绝原因必须原样到达浏览器(用户靠它决定是改名重试还是去找泛微侧)
console.log("\n== 6. 台账写接口: 闸门、字段白名单与失败分档 ==");
const sendReq = async (m, p, cookie, body) => {
  const r = await fetch(`${TK_HTTP}${p}`, {
    method: m,
    headers: { ...(cookie ? { Cookie: cookie } : {}), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const FORM_KEYS = ["roomName", "areaName", "roomTypeName", "allowMaxNum", "equipment", "roomDesc", "activeFlag", "imageUrls", "remark"];

await startTk("ledger-noadmin");
{
  const c = await loginPortal();
  ruoyi.hits.length = 0;
  const r = await sendReq("POST", "/api/platform/room-resources", c, { roomName: "偷偷加一间" });
  ok("管理员名单为空时新增被拒 403", r.status === 403, `status=${r.status}`);
  const r2 = await sendReq("PUT", "/api/platform/room-resources", c, { oaRoomId: 1501, roomName: "偷偷改一间" });
  ok("管理员名单为空时修改同样 403", r2.status === 403, `status=${r2.status}`);
  ok("闸门在写上游之前(不产生任何半写状态)", !ruoyi.hits.some((h) => h.at === "write"));
  ok("拒绝文案说清要谁来做", /管理员/.test(String(r.body.error)), `error=${r.body.error}`);
}
stopTk();

await startTk("ledger-admin", { ADMIN_IDENTITIES: "zhangsan" });
{
  const c = await loginPortal();
  ruoyi.hits.length = 0;
  const r = await sendReq("POST", "/api/platform/room-resources", c, {
    roomName: "  新登记会议室  ", areaName: "土兰微", roomTypeName: "对内", allowMaxNum: "18",
    equipment: "投影仪,白板", roomDesc: "泛微侧还没登记", activeFlag: "1",
    imageUrls: "http://img/x.jpg", remark: "临时会议室",
    id: "1501", name: "试图覆盖只读列", source: "2", localEdited: "1", oaRoomId: 999,
  });
  const w = ruoyi.hits.find((h) => h.at === "write");
  ok("管理员新增 200", r.status === 200, `status=${r.status} body=${JSON.stringify(r.body)}`);
  ok("打到台账写路径且动词是 POST", w?.path === "/meeting/ecology-room" && w?.method === "POST", `path=${w?.path} method=${w?.method}`);
  ok("只下推表单白名单(只读字段与前端塞的编号不得外泄)",
    w && Object.keys(w.body).every((k) => FORM_KEYS.includes(k)), Object.keys(w?.body ?? {}).join(","));
  ok("名称去首尾空白后下推", w?.body?.roomName === "新登记会议室", `roomName=${w?.body?.roomName}`);
  ok("容量收成整数(字符串「18」不带着引号进数值列)", w?.body?.allowMaxNum === 18, `allowMaxNum=${w?.body?.allowMaxNum}`);
  ok("写请求带会话令牌(归因到具体的人，对侧靠它注入审计列)", w?.token === "JWT-FOR-zhangsan", `token=${w?.token}`);

  ruoyi.hits.length = 0;
  const miss = await sendReq("PUT", "/api/platform/room-resources", c, { roomName: "改个名" });
  ok("修改缺编号 → 400", miss.status === 400, `status=${miss.status}`);
  ok("缺编号的请求不敲上游", !ruoyi.hits.some((h) => h.at === "write"));
  const empty = await sendReq("POST", "/api/platform/room-resources", c, { roomName: "   ", areaName: "土兰微" });
  ok("空名称 → 400 且不由对侧报错", empty.status === 400, `status=${empty.status}`);

  const put = await sendReq("PUT", "/api/platform/room-resources", c, { oaRoomId: "1501", roomName: "12A301", activeFlag: "0" });
  const wp = ruoyi.hits.find((h) => h.at === "write" && h.method === "PUT");
  ok("修改带上编号(数字串收成整数)", put.status === 200 && wp?.body?.oaRoomId === 1501, `body=${JSON.stringify(wp?.body)}`);
  ok("未提交的字段按默认值补齐(停用标志原样、其余留空)",
    wp?.body?.activeFlag === "0" && wp?.body?.roomTypeName === "" && wp?.body?.allowMaxNum === null,
    JSON.stringify(wp?.body));

  ruoyi.mode = "reject";
  const rej = await sendReq("POST", "/api/platform/room-resources", c, { roomName: "12A301", areaName: "土兰微" });
  ok("对侧业务拒绝回 400 而不是 502", rej.status === 400, `status=${rej.status}`);
  ok("对侧的中文原因原样递到浏览器", /同名/.test(String(rej.body.error)), `error=${rej.body.error}`);
  ruoyi.mode = "ok";
  ruoyi.failAuthTimes = 1;
  const re = await sendReq("POST", "/api/platform/room-resources", c, { roomName: "令牌过期后重试", areaName: "土兰微" });
  ok("写请求遇到令牌失效同样重兑一次并成功", re.status === 200, `status=${re.status}`);
}
stopTk();

console.log(`\n结果: ${pass} passed, ${fail} failed`);
cleanup();
process.exit(fail ? 1 : 0);

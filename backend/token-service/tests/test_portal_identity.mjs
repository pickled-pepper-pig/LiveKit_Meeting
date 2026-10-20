// 门户身份票兑换(/api/portal-identity)+ 兑换后快照认人(/api/platform/me)的回归。
//
// 为什么必须有这条回归: 这条链路整体属于"配错了不报错、只是用户名没自动填"的类别 ——
// 门户 2026-09-28 起把本入口登记为**免凭证**, 2026-10-01 起票从"一次性 60s"改成
// "12h 可复用", 2026-10-09 生产从 .25 搬到 .86。每一次口径变化都只改变**症状**
// (503 / 403 / 静默匿名), 不改变页面是否可用, 靠人肉验收必然漏。
// 本文件把这些断言钉住, 并且不依赖真实门户: 兑换目标是本测试内起的假门户。
//
// 断言分六组:
//   1. fail-closed 门槛(两项齐才启用; secret 不参与 —— 免凭证档下占位 secret 是历史包袱)
//   2. 来源校验(免凭证登记后本端点唯一区分"自家前端/内网任意调用方"的信号)
//   3. 成功链路: 档案原样透传 + 下发 lm_portal Cookie + secret 为空时**不发**那个头
//   4. 快照认人: Cookie → /api/platform/me 的 viewer 取 nickName、管理员名单比对 userName 别名
//   5. 门户拒绝的三种形态: 业务码 40101→401+portalCode(且不发 Cookie)、HTTP 5xx→502
//   6. 多入口号并存(PORTAL_APP_KEYS): 门户换号时先上新号再摘旧号的那段缓冲怎么试、怎么收口
//
// 用法: cd backend/token-service && node tests/test_portal_identity.mjs
// 全部使用隔离端口 + 假门户, 不依赖也不干扰 18890 上的实例, 也不需要 SQL Server。
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TK_PORT = 18094;
const TK_HTTP = `http://127.0.0.1:${TK_PORT}`;
// 页面与 /api 同源, 浏览器带来的就是它; 落在代码内置默认白名单里
const OUR_ORIGIN = "http://localhost:18080";

const SNAPSHOT = {
  userId: 1,
  userName: "admin",
  nickName: "超级管理员",
  employeeId: null,
  deptName: "超丰",
  roles: ["admin"],
  perms: [],
  issuedAt: 1791938604015,
};

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log("WATCHDOG timeout"); cleanup(); process.exit(2); }, 120_000);

// ---------------- 假门户(兑换端点) ----------------
// mode: ok | ticket(40101) | credential(401) | down(HTTP 500, 无 body.code)
//       binding / unregistered —— 这两种**按 appKey 判定**(对应门户的 40102「票不是这个入口签的」
//       与 40103「这个号门户没登记」), 用来验 PORTAL_APP_KEYS 逐个试号的逻辑。acceptKey = 哪号能兑出人
const portal = { mode: "ok", hits: [], acceptKey: "meeting_summary", snap: null };
const portalServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { /* 原样记录 */ }
    portal.hits.push({ body, secret: req.headers["x-app-secret"] ?? null });
    res.setHeader("Content-Type", "application/json");
    if (portal.mode === "down") {
      res.writeHead(502);
      res.end("<html>502 Bad Gateway</html>");
      return;
    }
    // 门户的 RuoYi 惯例: HTTP 恒 200, 成败用 body.code 表意
    res.writeHead(200);
    if (portal.mode === "ticket") return res.end(JSON.stringify({ code: 40101, msg: "票据无效或已使用" }));
    if (portal.mode === "credential") return res.end(JSON.stringify({ code: 401, msg: "应用凭证无效" }));
    if (portal.mode === "binding") {
      return res.end(JSON.stringify(body.appKey === portal.acceptKey
        ? { code: 200, msg: "操作成功", data: portal.snap ?? SNAPSHOT }
        : { code: 40102, msg: "appKey 与票据绑定不符" }));
    }
    if (portal.mode === "unregistered") {
      return res.end(JSON.stringify(body.appKey === portal.acceptKey
        ? { code: 200, msg: "操作成功", data: portal.snap ?? SNAPSHOT }
        : { code: 40103, msg: "应用未注册或未启用" }));
    }
    res.end(JSON.stringify({ code: 200, msg: "操作成功", data: portal.snap ?? SNAPSHOT }));
  });
});
await new Promise((r) => portalServer.listen(0, "127.0.0.1", r));
const PORTAL_URL = `http://127.0.0.1:${portalServer.address().port}/portal/auth/exchange`;

// ---------------- 被测: token-service ----------------
const children = [];
/**
 * 起一个 token-service 实例。
 * 基础 env 把所有可能来自本机 .env 的门户/管理员变量显式钉死 —— 否则开发者
 * 在 backend/token-service/.env 里配过的值会让"未配置即拒绝"的用例假通过/假失败。
 */
async function startTk(label, env = {}) {
  const p = spawn("node", ["src/index.js"], {
    cwd: TK,
    env: {
      ...process.env,
      TOKEN_SERVICE_PORT: String(TK_PORT),
      ALLOWED_ORIGINS: "",
      ADMIN_IDENTITIES: "",
      PORTAL_EXCHANGE_URL: PORTAL_URL,
      PORTAL_APP_KEY: "meeting_summary",
      // 必须一起钉死: 否则开发者 shell 里导出的 KEYS 会让"单值兼容"那几条断言测到别的东西
      PORTAL_APP_KEYS: "",
      PORTAL_APP_SECRET: "",
      PORTAL_IDENTITY_ORIGINS: OUR_ORIGIN,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.stderr.on("data", (b) => process.env.E2E_VERBOSE && process.stderr.write(`    [${label}:err] ${b}`));
  children.push(p);
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    try { await fetch(`${TK_HTTP}/health`, { signal: AbortSignal.timeout(600) }); return p; } catch {}
  }
  throw new Error(`${label} 启动超时(端口 ${TK_PORT} 无响应)`);
}
const kill = (p) => { try { p?.kill("SIGKILL"); } catch {} };
function cleanup() { for (const c of children) kill(c); portalServer.close(); }

const exchange = (ticket, { origin = OUR_ORIGIN, referer = "" } = {}) => {
  const headers = { "Content-Type": "application/json" };
  if (origin) headers.Origin = origin;
  if (referer) headers.Referer = referer;
  return fetch(`${TK_HTTP}/api/portal-identity`, {
    method: "POST",
    headers,
    body: JSON.stringify(ticket === null ? {} : { ticket }),
  });
};
/** Set-Cookie 在 Node fetch 上是组合头, 用 getSetCookie 拿逐条原值 */
const setCookies = (res) => res.headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""].filter(Boolean);

// ================= 1. fail-closed 门槛 =================
console.log("\n== 1. 未配置即拒绝(fail-closed) ==");
{
  const tk = await startTk("no-url", { PORTAL_EXCHANGE_URL: "" });
  const r = await exchange("t-1");
  const j = await r.json();
  ok("缺 PORTAL_EXCHANGE_URL → 503", r.status === 503, JSON.stringify(j));
  kill(tk);
  await sleep(400);
}
{
  const tk = await startTk("no-key", { PORTAL_APP_KEY: "" });
  const r = await exchange("t-1");
  ok("缺 PORTAL_APP_KEY → 503", r.status === 503, (await r.text()).slice(0, 120));
  kill(tk);
  await sleep(400);
}
{
  // 2026-10-14 放宽: 门槛只含 URL + appKey。免凭证档下不留占位 secret 也必须能用
  // (旧口径要求三项齐, 表现是"照门户文档配完仍 503")。
  const tk = await startTk("no-secret");
  const r = await exchange("t-1");
  const j = await r.json().catch(() => ({}));
  ok("只配两项(secret 留空)即启用 —— 不再是 503", r.status === 200 && j.userName === "admin", `HTTP=${r.status}`);
  ok("档案字段原样透传(userId/deptName/roles 都在)", j.userId === 1 && j.deptName === "超丰" && Array.isArray(j.roles), JSON.stringify(j));
  ok("免凭证档不发 X-App-Secret 头", portal.hits.at(-1)?.secret === null, `实发=${portal.hits.at(-1)?.secret}`);
  ok("兑换带上 appKey 与票", portal.hits.at(-1)?.body?.appKey === "meeting_summary" && portal.hits.at(-1)?.body?.ticket === "t-1");
  const cookie = setCookies(r).find((c) => c.startsWith("lm_portal=")) ?? "";
  ok("成功才下发 lm_portal Cookie", cookie.includes("HttpOnly") && cookie.includes("SameSite=Lax"), cookie);
  kill(tk);
  await sleep(400);
}

// ================= 2. 来源校验 =================
console.log("\n== 2. 兑换端点的来源校验 ==");
{
  const tk = await startTk("origin");
  const bare = await exchange("t-2", { origin: "" });
  ok("不带 Origin/Referer → 403", bare.status === 403, `HTTP=${bare.status}`);
  const foreign = await exchange("t-2", { origin: "https://192.168.65.86:9443" });
  ok("白名单外的 Origin → 403", foreign.status === 403, `HTTP=${foreign.status}`);
  ok("403 时根本没去敲门户", portal.hits.length === 1, `hits=${portal.hits.length}`);
  // 裸 POST(浏览器从别的页签发的表单/脚本)常没有 Origin, 只有 Referer —— 退到 Referer 的源
  const ref = await exchange("", { origin: "", referer: `${OUR_ORIGIN}/library?ticket=t-2` });
  ok("Origin 缺失时按 Referer 的源放行(走到参数校验)", ref.status === 400, `HTTP=${ref.status}`);
  kill(tk);
  await sleep(400);
}

// ================= 3. 参数与门户拒绝的形态 =================
console.log("\n== 3. 入参与门户响应形态 ==");
{
  const tk = await startTk("codes");
  const empty = await exchange(null);
  ok("body 无 ticket → 400", empty.status === 400);

  portal.mode = "ticket";
  const bad = await exchange("expired-ticket");
  const badJson = await bad.json().catch(() => ({}));
  ok("门户 40101 → 本端点 401 + portalCode 原样透传", bad.status === 401 && badJson.portalCode === 40101, JSON.stringify(badJson));
  ok("被拒不发 Cookie(否则匿名请求变成带凭据请求)", setCookies(bad).length === 0, setCookies(bad).join("|"));

  portal.mode = "credential";
  const cred = await exchange("t-3");
  const credJson = await cred.json().catch(() => ({}));
  ok("门户 401(凭证无效) → 401 + portalCode=401", cred.status === 401 && credJson.portalCode === 401, JSON.stringify(credJson));

  portal.mode = "down";
  const down = await exchange("t-4");
  ok("门户 HTTP 5xx → 502(不与「票被拒」混为一谈)", down.status === 502, `HTTP=${down.status}`);

  // 票值绝不进日志: 兑换成功后日志只打 userName/dept, 这里断言响应体里不含票
  portal.mode = "ok";
  const good = await exchange("secret-ticket-xyz");
  const text = await good.text();
  ok("响应体不回显票值", !text.includes("secret-ticket-xyz"));
  kill(tk);
  await sleep(400);
}

// ================= 4. 配了 secret 才带头 =================
console.log("\n== 4. 门户改回带凭证登记时 ==");
{
  const tk = await startTk("with-secret", { PORTAL_APP_SECRET: "s3cr3t" });
  const r = await exchange("t-5");
  ok("配了 secret → 200 且带上 X-App-Secret", r.status === 200 && portal.hits.at(-1)?.secret === "s3cr3t", `secret=${portal.hits.at(-1)?.secret}`);
  kill(tk);
  await sleep(400);
}

// ================= 5. 快照认人(Cookie → /api/platform/me) =================
console.log("\n== 5. 兑换快照延长成短期会话(/me 认人) ==");
{
  // 名单留空: 超级管理员账号(登录号 admin)**免配置**就是本系统管理员 —— 这是 2026-10-20
  // 拍板的产品口径(全库可见 + 全库审批汇聚到总管)。除此之外谁都不该自动是管理员。
  const tk = await startTk("me-empty-list");
  const r = await exchange("t-6");
  const sid = (setCookies(r).find((c) => c.startsWith("lm_portal=")) ?? "").split(";")[0];
  const me = await (await fetch(`${TK_HTTP}/api/platform/me`, { headers: { Cookie: sid } })).json();
  ok("有 Cookie → identity 取门户 nickName(门单/主持人名是显示名)", me.identity === SNAPSHOT.nickName, JSON.stringify(me));
  ok("portal 快照回显给前端", me.portal?.userName === "admin" && me.portal?.deptName === "超丰", JSON.stringify(me.portal));
  ok("名单为空但登录号是 admin → 超级管理员(isAdmin 免配置生效)", me.isAdmin === true && me.role === "admin", JSON.stringify({ isAdmin: me.isAdmin, role: me.role }));
  const anon = await (await fetch(`${TK_HTTP}/api/platform/me`)).json();
  ok("无 Cookie 无令牌 → 真·匿名", anon.identity === "" && anon.isAdmin === false && anon.portal === null, JSON.stringify(anon));
  kill(tk);
  await sleep(400);
}
{
  // 防的是两条回退: (a)把"门户 roles=admin 即管理员"的跨体系等价加回来; (b)名单外的人
  // 蹭管理员。假门户给的 roles 明明是 ["admin"], 但登录号不是总管账号、也不在名单里 ——
  // 此时他必须**不是**管理员。角色字段只是快照备查, 授权只走名单或总管账号两条路。
  portal.snap = { ...SNAPSHOT, userName: "zhangsan", nickName: "张三" };
  const tk = await startTk("me-portal-admin-not-listed", { ADMIN_IDENTITIES: "wangwu" });
  const r = await exchange("t-6b");
  const sid = (setCookies(r).find((c) => c.startsWith("lm_portal=")) ?? "").split(";")[0];
  const me = await (await fetch(`${TK_HTTP}/api/platform/me`, { headers: { Cookie: sid } })).json();
  ok("roles=admin 但登录号非 admin 且不在名单 → 仍不是管理员",
    me.isAdmin === false && me.role === "member", JSON.stringify({ isAdmin: me.isAdmin, role: me.role }));
  // 注: /me 的 portal 只回显 userName/nickName/deptName, 刻意不含 roles —— 假门户确实给了
  // roles:["admin"](见第 1 组"档案字段原样透传"), 而这里 isAdmin 仍是 false, 两件事合起来
  // 就说明 roles 只被存下、没被当授权用。
  kill(tk);
  await sleep(400);
  portal.snap = null;
}
{
  // 名单里写的是门户的 userName(登录号), 而 viewer 用的是 nickName —— 别名比对必须命中,
  // 否则表现是"名单里明明有他, 界面上还是普通成员"。换成非总管的登录号, 才能钉住"这条路
  // 走的是名单"而不是沾超管账号的光。
  portal.snap = { ...SNAPSHOT, userName: "zhangsan", nickName: "张三" };
  const tk = await startTk("me-admin-list", { ADMIN_IDENTITIES: " zhangsan " });
  const r = await exchange("t-7");
  const sid = (setCookies(r).find((c) => c.startsWith("lm_portal=")) ?? "").split(";")[0];
  const me = await (await fetch(`${TK_HTTP}/api/platform/me`, { headers: { Cookie: sid } })).json();
  ok("名单按 userName 命中(比对前归一大小写/空白) → isAdmin", me.isAdmin === true && me.role === "admin", JSON.stringify(me));
  kill(tk);
  await sleep(400);
  portal.snap = null;
}

// ================= 6. 多入口号并存(PORTAL_APP_KEYS) =================
// 防的是 2026-10-16 那次真事: 门户把「会议纪要」重建成新应用、入口号变成 meeting_summary_v1,
// 而本服务 env 里还是旧号 → 兑换一律 401, 表现只是"用户名没自动填", 线上 anonymous 了几小时
// 才被看见。有了多号就能"先上新号、过几天再摘旧号", 不必挑窗口两边同时改。
console.log("\n== 6. 多个入口号并存(换号缓冲) ==");
{
  portal.mode = "binding"; portal.acceptKey = "meeting_summary_v1"; portal.hits.length = 0;
  const tk = await startTk("multi-key", { PORTAL_APP_KEYS: "meeting_summary,meeting_summary_v1" });
  const r = await exchange("t-8");
  const j = await r.json().catch(() => ({}));
  ok("票是新号签的、旧号写在前面 → 逐个试到命中, 仍兑出人", r.status === 200 && j.userName === "admin", `HTTP=${r.status}`);
  ok("恰好两次门户请求且顺序按配置(不多试、不乱试)",
    portal.hits.length === 2 && portal.hits[0].body.appKey === "meeting_summary" && portal.hits[1].body.appKey === "meeting_summary_v1",
    JSON.stringify(portal.hits.map((h) => h.body.appKey)));
  kill(tk);
  await sleep(400);
}
{
  // 全不命中时必须按**最后一个**失败形态原样透传: portalCode 是唯一能区分"号抄错了(40102)"
  // 和"票过期了(40101)"的信号, 把它压成一个笼统 401 就等于回到这次的排查困境。
  portal.mode = "binding"; portal.acceptKey = "someone_else"; portal.hits.length = 0;
  const tk = await startTk("multi-key-miss", { PORTAL_APP_KEYS: "a,b" });
  const r = await exchange("t-9");
  const j = await r.json().catch(() => ({}));
  ok("两个号都不是票的入口 → 401 + portalCode=40102", r.status === 401 && j.portalCode === 40102, JSON.stringify(j));
  ok("试完配置的号就收口(不会敲第三次)", portal.hits.length === 2, `hits=${portal.hits.length}`);
  kill(tk);
  await sleep(400);
}
{
  // 票本身无效与"用哪个号问"无关 → 只敲一次。放任逐号重试的后果是一张过期票打出 N 条门户
  // 请求、还把门户口令限流(42901)提前撞出来, 那才是真的把小事变成大事。
  portal.mode = "ticket"; portal.hits.length = 0;
  const tk = await startTk("multi-key-dead-ticket", { PORTAL_APP_KEYS: "a,b,c" });
  const r = await exchange("t-10");
  const j = await r.json().catch(() => ({}));
  ok("票无效(40101) → 401 且只敲门户一次(换号无意义)",
    r.status === 401 && j.portalCode === 40101 && portal.hits.length === 1, `HTTP=${r.status} hits=${portal.hits.length}`);
  kill(tk);
  await sleep(400);
}
{
  // 迁移后半程: 门户把旧号从白名单里摘了 → 返回 40103。此时必须继续试下一个号, 否则
  // "两边不同时改"这个卖点就是假的。
  portal.mode = "unregistered"; portal.acceptKey = "meeting_summary_v1"; portal.hits.length = 0;
  const tk = await startTk("multi-key-old-gone", { PORTAL_APP_KEYS: "meeting_summary,meeting_summary_v1" });
  const r = await exchange("t-11");
  ok("旧号已被门户摘掉(40103) → 换下一个号仍兑出人", r.status === 200 && portal.hits.length === 2, `HTTP=${r.status} hits=${portal.hits.length}`);
  kill(tk);
  await sleep(400);
}
{
  // 兼容: 只配老变量 PORTAL_APP_KEY 的部署(生产现在就是这样)必须与多值时代之前完全一致 ——
  // 一次请求、一次命中; 而两个变量同时存在时显式的 KEYS 说话。
  portal.mode = "binding"; portal.acceptKey = "meeting_summary"; portal.hits.length = 0;
  const tk = await startTk("single-key", { PORTAL_APP_KEYS: "", PORTAL_APP_KEY: "meeting_summary" });
  const r = await exchange("t-12");
  ok("只配单值 PORTAL_APP_KEY → 行为不变(一次兑成)", r.status === 200 && portal.hits.length === 1, `HTTP=${r.status} hits=${portal.hits.length}`);
  kill(tk);
  await sleep(400);

  portal.mode = "binding"; portal.acceptKey = "meeting_summary_v1"; portal.hits.length = 0;
  const tk2 = await startTk("keys-wins", { PORTAL_APP_KEYS: "meeting_summary_v1", PORTAL_APP_KEY: "meeting_summary" });
  const r2 = await exchange("t-13");
  ok("KEYS 与单值同时配 → KEYS 优先(旧号根本没被发出去)",
    r2.status === 200 && portal.hits.length === 1 && portal.hits[0].body.appKey === "meeting_summary_v1",
    JSON.stringify(portal.hits.map((h) => h.body.appKey)));
  kill(tk2);
  await sleep(400);

  portal.hits.length = 0;
  const tk3 = await startTk("keys-empty", { PORTAL_APP_KEYS: " , , ", PORTAL_APP_KEY: "" });
  const r3 = await exchange("t-14");
  ok("KEYS 只有分隔符 → 视为未配置, 仍走 503(fail-closed)", r3.status === 503, `HTTP=${r3.status}`);
  ok("未配置时一次都不敲门户", portal.hits.length === 0, `hits=${portal.hits.length}`);
  kill(tk3);
  await sleep(400);
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
cleanup();
await sleep(300);
process.exit(fail ? 1 : 0);

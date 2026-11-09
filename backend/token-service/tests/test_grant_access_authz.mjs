// 「查阅授权可直接发放」的**闸门**回归: token-service 的 grantPermissionOf 在真实 HTTP 上的行为
//
// 为什么必须测到 HTTP 这一层: 发一份授权 = 给别人开出这篇纪要正文的阅读权。原来这条链只有
// 「申请 → 审批」, 现在多了"成员/主持人直接发", 于是多出一个**新的提权面**: 谁都能往里发人。
// 挡它的是本文件这一段 JS 判据(超管 ∨ 该场主持人 ∨ 该场活跃名单内), 加上"被授权人必须按工号
// 在门户目录里对得上姓名"这道防伪 —— 后者与「改名单」同一条口径, 因为 Grantee 这一列直接参与
// 读侧判定(minuteVisExpr 按姓名等值放行正文), 能自报姓名就等于能凭空造阅读权。
//
// 同时这里还钉住两件**不再由本层决定**的事:
//   * 撤销的闸门已下推到 gateway 的 SQL(发放人本人 ∨ 主持人 ∨ 超管)。本层不许再自己判一遍,
//     所以断言"本层把身份原样下推、并把 gateway 的 403 如实透出去"。以前这里借 editPermissionOf,
//     任何参会者都能收回同事手里的权限 —— 那是漏改, 不是设计。
//   * 下推给 gateway 的写体是白名单形状: 尤其 **grantedBy 不许由前端指定**, 那一列现在是
//     收回权的判据之一, 能被自报就等于能把授权做成"别人撤不掉"。
//
// 装配口径与 test_attendee_edit_authz.mjs 一致: 独立端口 + 假门户(可控造"同名不同工号") +
// 假 gateway(记录有没有真的把写转发出去 —— "403"必须同时意味着"一行授权都没发出去")。
//
// ⚠ 内部令牌旁路(项目铁律): 顶部的 import 会给打到 18890 的**每个**请求注入真
//   x-internal-token, 而本服务各把关函数第一行就是它的旁路 internalBearerOk。因此本文件的
//   每一个请求都显式带上 NO_BYPASS 把注入压掉 —— 否则"某人不能授权"这类断言测的是旁路
//   而不是闸门, 会永远假绿。
//
// 用法: cd backend/token-service && node tests/test_grant_access_authz.mjs
import { INTERNAL_TOKEN, markInternalPort } from "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TK = path.resolve(here, "..");
const TK_PORT = 18099;
markInternalPort(TK_PORT); // 让 lib 真的往这个隔离端口注入令牌, NO_BYPASS 才是在压一个真发出去的头
const TK_HTTP = `http://127.0.0.1:${TK_PORT}`;
const OUR_ORIGIN = "http://localhost:18080";

const CODE = "SL-TEST-GRANT";        // vis=full, 主持人带工号, 名单里有 MEMBER
const CODE_LOCKED = "SL-TEST-GLOCK"; // vis=meta(对谁都不满): 用来验"上锁"与"无权"两类答复
const CODE_NONE = "SL-TEST-GNONE";   // vis=none: 必须与"这篇不存在"逐字同答

const HOST_NAME = "授权主持人";
const HOST_EMP = "T990200";
const MEMBER_NAME = "授权成员";
const MEMBER_EMP = "T990201";
const TARGET = "授权对象";
const TARGET_EMP = "T990202";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const oneLine = (v) => JSON.stringify(v)?.replace(/\s+/g, " ")?.slice(0, 260) ?? "";
const sortedKeys = (o) => JSON.stringify(Object.keys(o ?? {}).sort());
setTimeout(() => { console.log("WATCHDOG timeout"); cleanup(); process.exit(2); }, 120_000);

// ---------------------------------------------------------------- 假门户
const portal = { snap: null };
const portalServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/portal/auth/directory")) {
      return res.end(JSON.stringify({
        code: 200,
        data: {
          depts: [],
          users: [
            { userName: "t990200", nickName: HOST_NAME, employeeId: HOST_EMP, deptName: "总经办" },
            { userName: "t990201", nickName: MEMBER_NAME, employeeId: MEMBER_EMP, deptName: "研发部" },
            { userName: "t990202", nickName: TARGET, employeeId: TARGET_EMP, deptName: "法务部" },
          ],
        },
      }));
    }
    portal.hits?.push?.(raw);
    res.end(JSON.stringify({ code: 200, msg: "操作成功", data: portal.snap }));
  });
});
await new Promise((r) => portalServer.listen(0, "127.0.0.1", r));
const PORTAL_BASE = `http://127.0.0.1:${portalServer.address().port}`;

// ---------------------------------------------------------------- 假 gateway
const gw = { hits: [], grantWrites: [], revokeCalls: [], listCalls: [] };
const detailOf = (c) => {
  if (c === CODE_LOCKED) {
    return { meetingId: 3, minuteId: 4, code: c, roomName: "g-room", title: "涉密会", host: HOST_NAME, hostEmployeeId: HOST_EMP, vis: "meta", contentMasked: true, grantAccessLevel: null, attendees: [], attendeeCount: 0 };
  }
  if (c === CODE_NONE) {
    return { meetingId: 7, minuteId: 8, code: c, roomName: "g-room", title: "涉密会", host: HOST_NAME, hostEmployeeId: HOST_EMP, vis: "none", contentMasked: true, grantAccessLevel: null, attendees: [], attendeeCount: 0 };
  }
  if (c === CODE) {
    return {
      meetingId: 5, minuteId: 6, code: c, roomName: "g-room", title: "可直接授权",
      host: HOST_NAME, hostEmployeeId: HOST_EMP, creator: "授权建档人", recorder: "授权记录人",
      vis: "full", contentMasked: false, grantAccessLevel: null,
      attendees: [
        { id: 31, name: HOST_NAME, role: "host", employeeId: HOST_EMP },
        { id: 32, name: MEMBER_NAME, role: "attendee", employeeId: MEMBER_EMP },
      ],
      attendeeCount: 2, excludedAttendees: [],
    };
  }
  return null;
};
const gwServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const u = new URL(req.url, TK_HTTP);
    const json = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const m = u.pathname.match(/^\/minute\/([^/]+)$/);
    if (m && req.method === "GET") {
      const c = decodeURIComponent(m[1]);
      gw.hits.push({ method: "GET", code: c, qs: Object.fromEntries(u.searchParams) });
      const d = detailOf(c);
      return d ? json(200, d) : json(404, { error: "not found" });
    }
    if (u.pathname === "/access-grants" && req.method === "POST") {
      const body = (() => { try { return JSON.parse(raw || "{}"); } catch { return {}; } })();
      gw.grantWrites.push({ body, qs: Object.fromEntries(u.searchParams) });
      return json(200, { ok: true, code: body.code, accessLevel: body.accessLevel, grantees: body.grantees, granted: (body.grantees ?? []).length });
    }
    if (u.pathname === "/access-grants" && req.method === "DELETE") {
      const qs = Object.fromEntries(u.searchParams);
      gw.revokeCalls.push(qs);
      // 由"假 gateway"扮演真闸门: 谁撤得动只有 store 知道, 本层不该再有第二条判据。
      // 这里按"发放人是 MEMBER_NAME"这一条虚构事实回答 —— 主持人给过工号才算他有权, 冒名的不算。
      if (qs.operator === MEMBER_NAME) return json(200, { ok: true, deleted: true });
      if (qs.operator === HOST_NAME && qs.operatorEmployeeId === HOST_EMP) return json(200, { ok: true, deleted: true });
      if (qs.isAdmin === "1") return json(200, { ok: true, deleted: true });
      return json(403, { error: "该授权由「授权成员」发放，只有发放人本人、该场主持人或管理员可收回" });
    }
    if (u.pathname === "/access-grants" && req.method === "GET") {
      const qs = Object.fromEntries(u.searchParams);
      gw.listCalls.push(qs);
      return json(200, { grants: [{ id: 1, code: qs.code, grantee: TARGET, accessLevel: "read", effective: true, revocableByMe: qs.viewer === MEMBER_NAME }] });
    }
    return json(200, {}); // /audit 等旁路
  });
});
await new Promise((r) => gwServer.listen(0, "127.0.0.1", r));
const GW_HTTP = `http://127.0.0.1:${gwServer.address().port}`;

// ---------------------------------------------------------------- 被测: token-service
const children = [];
async function startTk() {
  const p = spawn("node", ["src/index.js"], {
    cwd: TK,
    env: {
      ...process.env,
      TOKEN_SERVICE_PORT: String(TK_PORT),
      GATEWAY_HTTP: GW_HTTP,
      ALLOWED_ORIGINS: "",
      ADMIN_IDENTITIES: "",
      PORTAL_EXCHANGE_URL: `${PORTAL_BASE}/portal/auth/exchange`,
      PORTAL_DIRECTORY_URL: `${PORTAL_BASE}/portal/auth/directory`,
      PORTAL_APP_KEY: "meeting_summary",
      PORTAL_APP_KEYS: "",
      PORTAL_APP_SECRET: "",
      PORTAL_IDENTITY_ORIGINS: OUR_ORIGIN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.stderr.on("data", (b) => process.env.E2E_VERBOSE && process.stderr.write(`    [tk:err] ${b}`));
  children.push(p);
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    try { await fetch(`${TK_HTTP}/health`, { signal: AbortSignal.timeout(600) }); return p; } catch {}
  }
  throw new Error(`token-service 启动超时(端口 ${TK_PORT} 无响应)`);
}
function cleanup() { for (const c of children) { try { c.kill("SIGKILL"); } catch {} } portalServer.close(); gwServer.close(); }

async function loginAs(snap) {
  portal.snap = {
    userId: 9, userName: snap.userName ?? snap.nickName, nickName: snap.nickName,
    employeeId: snap.employeeId ?? null, deptName: "总经办", roles: [], issuedAt: Date.now(),
  };
  const r = await fetch(`${TK_HTTP}/api/portal-identity`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: OUR_ORIGIN },
    body: JSON.stringify({ ticket: `t-${Math.random().toString(36).slice(2)}` }),
  });
  const sc = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith("lm_portal="));
  if (!sc) throw new Error(`兑换身份失败(${snap.nickName}): HTTP ${r.status} ${await r.text().catch(() => "")}`);
  return sc;
}

const NO_BYPASS = { "x-internal-token": "not-the-internal-token" };
async function call(method, p, { cookie = "", body } = {}) {
  const headers = { ...NO_BYPASS };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(TK_HTTP + p, {
    method, headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const writes = () => gw.grantWrites;
const lastWrite = () => gw.grantWrites.at(-1);
const lastDetailQs = (c) => [...gw.hits].reverse().find((h) => h.method === "GET" && h.code === c)?.qs ?? {};

const OK_BODY = { code: CODE, grantees: [{ name: TARGET, employeeId: TARGET_EMP }], accessLevel: "read" };

// 上一轮崩溃(假服务里抛过异常 -> 本进程硬死, cleanup 没跑到)会把 token-service 的**子进程**
// 留在 18099 上。startTk 把"连上就有 /health"当成启动成功, 于是这一轮所有请求打到那个上游
// 假门户已经死掉的旧进程 —— 症状是满屏 502 而不是一行"端口被占", 极容易被误读成代码坏了。
if (await fetch(`${TK_HTTP}/health`, { signal: AbortSignal.timeout(600) }).then(() => true).catch(() => false)) {
  console.error(`\n[fatal] 端口 ${TK_PORT} 上已有服务在跑(疑似上一轮残留的子进程)。`);
  console.error(`        先清掉: lsof -tiTCP:${TK_PORT} | xargs kill -9`);
  process.exit(2);
}

let tk = null;
try {
  tk = await startTk();
  ok("token-service 起来了(独立端口, 上游是假 gateway)", !!tk);

  const ckHost = await loginAs({ nickName: HOST_NAME, employeeId: HOST_EMP });
  const ckMember = await loginAs({ nickName: MEMBER_NAME, employeeId: MEMBER_EMP });
  const ckOutsider = await loginAs({ nickName: "无关人员丙", employeeId: "T990203" });
  const ckAdmin = await loginAs({ userName: "admin", nickName: "超级管理员", employeeId: "T990000" });
  const ckNamesake = await loginAs({ nickName: HOST_NAME, employeeId: "T990999" });
  const ckTarget = await loginAs({ nickName: TARGET, employeeId: TARGET_EMP });
  ok("六种身份全部兑换成功", [ckHost, ckMember, ckOutsider, ckAdmin, ckNamesake, ckTarget].every(Boolean));

  console.log("\n[1] 谁能直接发授权: 拒绝面");
  let r = await call("POST", "/api/platform/access-grants", { body: OK_BODY });
  ok("匿名发授权 -> 401", r.status === 401, `status=${r.status} ${r.json.error ?? ""}`);
  ok("匿名被拒时没有转发写", writes().length === 0, `转发次数=${writes().length}`);

  r = await call("POST", "/api/platform/access-grants", { cookie: ckOutsider, body: OK_BODY });
  ok("与该场无关的人 -> 403", r.status === 403 && /主持人|参会成员|超管/.test(r.json.error ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);
  ok("403 必须等于一行授权都没发出去", writes().length === 0, `转发次数=${writes().length}`);

  r = await call("POST", "/api/platform/access-grants", { cookie: ckNamesake, body: OK_BODY });
  ok("同名不同工号冒名主持人 -> 403(工号优先)", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);

  r = await call("POST", "/api/platform/access-grants", { cookie: ckTarget, body: OK_BODY });
  ok("只被授了只读的人不能往下再发（外人不是「在场的人」）", r.status === 403,
    `status=${r.status} ${r.json.error ?? ""}`);

  r = await call("POST", "/api/platform/access-grants?isAdmin=1", { cookie: ckOutsider, body: OK_BODY });
  ok("自报 ?isAdmin=1 -> 照样 403", r.status === 403, `status=${r.status}`);
  ok("下推给 gateway 的查询不含 isAdmin(自报被丢弃)", lastDetailQs(CODE).isAdmin === undefined,
    oneLine(lastDetailQs(CODE)));
  ok("但身份 viewer 照常下推(闸门不是靠瞒住身份生效的)", lastDetailQs(CODE).viewer === "无关人员丙",
    `viewer=${lastDetailQs(CODE).viewer}`);

  if (INTERNAL_TOKEN) {
    const raw = await fetch(`${TK_HTTP}/api/platform/access-grants`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ckOutsider },
      body: JSON.stringify(OK_BODY),
    });
    ok("带上真内部令牌也不改变裁决(授权路由不吃 internalBearerOk)", raw.status === 403, `status=${raw.status}`);
    ok("真内部令牌那次同样没有转发写", writes().length === 0, `转发次数=${writes().length}`);
  } else {
    console.log("  SKIP  内部令牌对照断言(仓库根 .env 未配 INTERNAL_TOKEN, lib 此时完全透明)");
  }

  console.log("\n[2] 放行面: 主持人 / 超管 / 名单内成员(本次新增的那一类)");
  r = await call("POST", "/api/platform/access-grants", { cookie: ckMember, body: OK_BODY });
  ok("出席名单里的普通成员 -> 200(不必绕主持人)", r.status === 200 && r.json.ok === true,
    `status=${r.status} ${oneLine(r.json)}`);
  const w0 = lastWrite();
  ok("转发真的打到 gateway 的 POST /access-grants", writes().length === 1, `次数=${writes().length}`);
  ok("grantees 下推成**姓名数组**(落库的是 Grantee=显示名, 不是对象/工号)",
    JSON.stringify(w0?.body?.grantees) === JSON.stringify([TARGET]), oneLine(w0?.body?.grantees));
  ok("operator 由服务端按验签身份写(前端传的 grantedBy 一律作废)",
    w0?.body?.operator === MEMBER_NAME && w0?.body?.grantedBy === undefined, oneLine(w0?.body));
  ok("写体是白名单形状(不含 viewer/isAdmin/code 之外的身份字段)",
    sortedKeys(w0?.body) === sortedKeys({ code: 1, grantees: 1, operator: 1, operatorEmployeeId: 1, isAdmin: 1, accessLevel: 1, reason: 1 }),
    oneLine(w0?.body));
  ok("成员自报 isAdmin 不会漏到写体里(他本来就不是超管)", w0?.body?.isAdmin === false || w0?.body?.isAdmin === undefined,
    `isAdmin=${w0?.body?.isAdmin}`);

  r = await call("POST", "/api/platform/access-grants", { cookie: ckHost, body: { ...OK_BODY, accessLevel: "write" } });
  ok("主持人给读写 -> 200 且级别原样下推", r.status === 200 && lastWrite()?.body?.accessLevel === "write",
    oneLine(lastWrite()?.body));
  r = await call("POST", "/api/platform/access-grants", { cookie: ckAdmin, body: OK_BODY });
  ok("超管(门户登录号 admin) -> 200", r.status === 200, `status=${r.status} ${r.json.error ?? ""}`);
  ok("超管那次下推 isAdmin=true", lastWrite()?.body?.isAdmin === true, `isAdmin=${oneLine(lastWrite()?.body?.isAdmin)}`);

  console.log("\n[3] 级别缺省与入参收口");
  const n3 = writes().length;
  r = await call("POST", "/api/platform/access-grants", { cookie: ckHost, body: { code: CODE, grantees: [{ employeeId: TARGET_EMP }] } });
  ok("漏传 accessLevel -> 往小读成 read", r.status === 200 && lastWrite()?.body?.accessLevel === "read",
    `accessLevel=${lastWrite()?.body?.accessLevel}`);
  r = await call("POST", "/api/platform/access-grants", { cookie: ckHost, body: { code: CODE, grantees: [{ employeeId: TARGET_EMP }], accessLevel: "ADMIN" } });
  ok("不认识的级别取值 -> 读成 read", lastWrite()?.body?.accessLevel === "read",
    `accessLevel=${lastWrite()?.body?.accessLevel}`);
  r = await call("POST", "/api/platform/access-grants", { cookie: ckHost, body: { code: CODE, grantees: [] } });
  ok("grantees 为空 -> 400 且不打上游", r.status === 400 && writes().length === n3 + 2,
    `status=${r.status} 转发次数=${writes().length}`);
  r = await call("POST", "/api/platform/access-grants", { cookie: ckHost, body: { grantees: [{ employeeId: TARGET_EMP }] } });
  ok("缺 code -> 400", r.status === 400, `status=${r.status}`);

  console.log("\n[4] 被授权人必须按工号对得上门户目录(Grantee 参与读侧判定, 不能自报)");
  r = await call("POST", "/api/platform/access-grants", { cookie: ckHost, body: { code: CODE, grantees: [{ name: "编造的人", employeeId: "T000000" }] } });
  ok("工号不在目录 -> 400 且不转发", r.status === 400 && /组织架构/.test(r.json.error ?? "") && writes().length === n3 + 2,
    `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/platform/access-grants", { cookie: ckHost, body: { code: CODE, grantees: [{ name: "换个名字", employeeId: TARGET_EMP }] } });
  ok("姓名与目录不一致 -> 400(姓名以目录为准)", r.status === 400 && /不一致/.test(r.json.error ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/platform/access-grants", { cookie: ckHost, body: { code: CODE, grantees: [{ employeeId: "" }] } });
  ok("工号为空 -> 400(只能从组织架构里选)", r.status === 400, `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/platform/access-grants", { cookie: ckOutsider, body: { code: CODE, grantees: [{ name: "编造的人", employeeId: "T000000" }] } });
  ok("旁人借不到「核验失败」这条路: 先吃 403 而不是 400(闸门排在目录核验之前)",
    r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/platform/access-grants", { cookie: ckMember, body: { code: CODE, grantees: [{ name: "编造的人", employeeId: "T000000" }] } });
  ok("有资格的人编造工号 -> 400（两道都在，顺序是「先问资格再验人」）",
    r.status === 400 && /组织架构/.test(r.json.error ?? ""), `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/platform/access-grants", {
    cookie: ckHost, body: { code: CODE, grantees: [{ name: TARGET, employeeId: TARGET_EMP }, { name: TARGET, employeeId: TARGET_EMP }] },
  });
  ok("同一批里重复选同一个人 -> 去重后只发一条", r.status === 200 && lastWrite()?.body?.grantees?.length === 1,
    oneLine(lastWrite()?.body?.grantees));

  console.log("\n[5] 收回: 本层不再自判, 只下推身份并如实透出 gateway 的裁决");
  gw.revokeCalls.length = 0;
  r = await call("POST", "/api/platform/access-grants/revoke", { cookie: ckHost, body: { code: CODE, grantee: TARGET } });
  ok("主持人收回 -> gateway 说行就行(本层不加第二条判据)", r.status === 200 && r.json.deleted === true,
    `status=${r.status} ${oneLine(r.json)}`);
  const rq = gw.revokeCalls.at(-1) ?? {};
  ok("身份按 operator/operatorEmployeeId 下推", rq.operator === HOST_NAME && rq.operatorEmployeeId === HOST_EMP,
    oneLine(rq));
  ok("没有把 isAdmin 之类客户端字段混进撤销 query", rq.isAdmin === undefined, oneLine(rq));

  r = await call("POST", "/api/platform/access-grants/revoke", {
    cookie: ckNamesake, body: { code: CODE, grantee: TARGET },
  });
  ok("gateway 回 403 时原样透出(不是静默的 deleted:false)", r.status === 403 && /发放人本人/.test(r.json.error ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);

  const n5 = gw.revokeCalls.length;
  r = await call("POST", "/api/platform/access-grants/revoke", { cookie: ckOutsider, body: { code: CODE_LOCKED, grantee: TARGET } });
  ok("外人打上锁的档案 -> 403 讲的是上锁, 且没有转发 DELETE",
    r.status === 403 && /上锁/.test(r.json.error ?? "") && gw.revokeCalls.length === n5,
    `status=${r.status} 转发=${gw.revokeCalls.length}`);
  r = await call("POST", "/api/platform/access-grants/revoke", { cookie: ckHost, body: { code: CODE_NONE, grantee: TARGET } });
  ok("vis=none -> 404(与「这篇不存在」逐字同答, 不给探测档案号留侧信道)",
    r.status === 404 && /not found/.test(r.json.error ?? ""), `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/platform/access-grants/revoke", { cookie: ckMember, body: { code: CODE } });
  ok("缺 grantee -> 400", r.status === 400, `status=${r.status}`);

  console.log("\n[6] 列表下推身份(revocableByMe 的数据来源)与详情旗子同源");
  gw.listCalls.length = 0;
  r = await call("GET", `/api/platform/access-grants?code=${CODE}`, { cookie: ckMember });
  ok("成员能看名单", r.status === 200 && Array.isArray(r.json.grants), `status=${r.status}`);
  ok("查询带上 viewer/viewerEmployeeId(那列要认主持人, 只能服务端算)",
    gw.listCalls.at(-1)?.viewer === MEMBER_NAME && gw.listCalls.at(-1)?.viewerEmployeeId === MEMBER_EMP,
    oneLine(gw.listCalls.at(-1)));
  ok("gateway 给的 revocableByMe 原样透出", r.json.grants?.[0]?.revocableByMe === true,
    oneLine(r.json.grants?.[0]));
  r = await call("GET", `/api/platform/access-grants?code=${CODE_LOCKED}`, { cookie: ckOutsider });
  ok("连正文都看不到的人拿不到授权名单 -> 403（且没打到 /access-grants）",
    r.status === 403 && gw.listCalls.length === 1, `status=${r.status} 列表次数=${gw.listCalls.length}`);

  for (const [label, cookie, want] of [
    ["主持人", ckHost, true], ["超管", ckAdmin, true], ["名单内成员", ckMember, true],
    ["旁人", ckOutsider, false], ["只读被授权人", ckTarget, false],
  ]) {
    const d = await call("GET", `/api/platform/minutes/${CODE}`, { cookie });
    ok(`GET 详情 canGrantAccess(${label}) = ${want}`, d.status === 200 && d.json.canGrantAccess === want,
      `status=${d.status} canGrantAccess=${d.json.canGrantAccess}`);
  }
  const dM = await call("GET", `/api/platform/minutes/${CODE}`, { cookie: ckMember });
  ok("成员 canGrantAccess=true 但 canEditAttendees=false —— 三个旗子各管各的按钮",
    dM.json.canGrantAccess === true && dM.json.canEditAttendees === false,
    `canGrant=${dM.json.canGrantAccess} canEditAtt=${dM.json.canEditAttendees}`);
  const dA = await call("GET", `/api/platform/minutes/${CODE}`, { cookie: ckAdmin });
  ok("超管三个旗子全 true(反证上一条不是永远 false)",
    dA.json.canGrantAccess === true && dA.json.canEditAttendees === true);
} catch (e) {
  ok("用例执行无异常", false, e?.stack?.split("\n").slice(0, 3).join(" | ") ?? String(e));
} finally {
  cleanup();
  console.log(`\n结果: ${pass} passed, ${fail} failed  (转发给 gateway 的授权写共 ${gw.grantWrites.length} 次, 撤销 ${gw.revokeCalls.length} 次)`);
  console.log("明细: " + gw.grantWrites.map((w) => oneLine(w.body)).join(" | "));
  process.exit(fail ? 1 : 0);
}

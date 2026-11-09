// 「出席名单可编辑」的**闸门**回归: token-service 的 attendeeEditPermissionOf 在真实 HTTP 上的行为
//
// 为什么必须测到 HTTP 这一层: 名单(MinuteAttendee)本身就是阅读权的基准集合 —— 谁能改名单,
// 谁就能给别人发正文阅读权、或把同事从名单里剔掉收回其权利。所以它的准入被刻意做得比
// "修订正文"(editPermissionOf)窄得多: **只有超管与该场主持人**, 名单里的普通成员、建档人、
// 记录人、被批了「读写」的外人一律 403。这个差别只活在一段 JS 判据里, 没有本文件就没人守着。
//
// 装配口径(照 test_portal_identity.mjs):
//   * 起一个**独立端口**的 token-service, 不干扰 18890 上的实例;
//   * 身份来自本测试内起的**假门户**(兑换端点) -> 拿到 lm_portal Cookie。
//     只有这条路能可控地造出"姓名相同、工号不同"这种权限判定的关键形态(join token 的
//     identity 是自报的, 且给不出 employeeId);
//   * 上游 audio-gateway 同样用假服务器: 它回什么样的 detail(vis/host/hostEmployeeId/attendees)
//     由用例点单, 并且**记录这一趟有没有真的把写请求转出去** —— "403" 必须同时意味着
//     "名单一个字节都没动", 否则只是个响得好看的错误码。
//
// ⚠ 内部令牌旁路(项目铁律): 顶部那行 import 会给打到 18890 的**每个**请求注入真
//   x-internal-token, 而本服务各把关函数第一行就是它的旁路 internalBearerOk。因此本文件的
//   **每一个**请求(包括断言"应当放行"的那些)都显式带上 NO_BYPASS 把注入压掉 —— 否则
//   "某人不能改名单"这类断言测的是旁路而不是闸门, 会永远假绿。
//
// 用法: cd backend/token-service && node tests/test_attendee_edit_authz.mjs
import { INTERNAL_TOKEN, markInternalPort } from "../../../tests/lib/internal-auth.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TK = path.resolve(here, "..");
const TK_PORT = 18097;
// 把这个隔离端口也登记成"内部端口": 让 lib 真的往它注入内部令牌 —— 否则 NO_BYPASS 只是在
// 压一个本来就没发出去的头, 这条纪律就成了自娱自乐。登记后 [1] 里那条对照才有意义。
markInternalPort(TK_PORT);
const TK_HTTP = `http://127.0.0.1:${TK_PORT}`;
const OUR_ORIGIN = "http://localhost:18080";

const CODE = "SL-TEST-MAIN";        // 正常档案: vis=full, 主持人带工号
const CODE_NOEMP = "SL-TEST-NOEMP"; // 存量档案: HostEmployeeId 还没回填
const CODE_LOCKED = "SL-TEST-LOCKED"; // 对谁都不满: vis=meta(用来验闸门与上锁的先后顺序)

const HOST_NAME = "名单主持人";
const HOST_EMP = "T990100";
const GUY_NAME = "剔除测试甲";
const GUY_EMP = "T990001";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const oneLine = (v) => JSON.stringify(v)?.replace(/\s+/g, " ")?.slice(0, 260) ?? "";
setTimeout(() => { console.log("WATCHDOG timeout"); cleanup(); process.exit(2); }, 120_000);

// ---------------------------------------------------------------- 假门户(兑换 + 组织架构目录)
const portal = { snap: null, hits: [] };
const DIRECTORY_USERS = [
  { userName: "t990001", nickName: GUY_NAME, employeeId: GUY_EMP, deptName: "财务部" },
  { userName: "t990100", nickName: HOST_NAME, employeeId: HOST_EMP, deptName: "总经办" },
];
const portalServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/portal/auth/directory")) {
      return res.end(JSON.stringify({ code: 200, data: { depts: [], users: DIRECTORY_USERS } }));
    }
    portal.hits.push(raw);
    res.end(JSON.stringify({ code: 200, msg: "操作成功", data: portal.snap }));
  });
});
await new Promise((r) => portalServer.listen(0, "127.0.0.1", r));
const PORTAL_BASE = `http://127.0.0.1:${portalServer.address().port}`;

// ---------------------------------------------------------------- 假 gateway(上游台账)
// detailOf 回的是 gateway 详情端点的载荷形状(store.getMinuteDetail 的字段名)。
const gw = { hits: [], attendeeWrites: [] };
const detailOf = (code) => {
  if (code === CODE_NOEMP) {
    return { meetingId: 1, minuteId: 2, code, roomName: "att-authz-room", title: "存量档案", host: HOST_NAME, hostEmployeeId: null, vis: "full", contentMasked: false, grantAccessLevel: null, attendees: [{ id: 11, name: HOST_NAME, role: "host", employeeId: null }], attendeeCount: 1, excludedAttendees: [] };
  }
  if (code === CODE_LOCKED) {
    return { meetingId: 3, minuteId: 4, code, roomName: "att-authz-room", title: "涉密会", host: HOST_NAME, hostEmployeeId: HOST_EMP, vis: "meta", contentMasked: true, grantAccessLevel: null, attendees: [], attendeeCount: 0, excludedAttendees: [] };
  }
  if (code === CODE) {
    return {
      meetingId: 5, minuteId: 6, code, roomName: "att-authz-room", title: "名单可编辑",
      host: HOST_NAME, hostEmployeeId: HOST_EMP, creator: "名单建档人", recorder: "名单记录人",
      vis: "full", contentMasked: false, grantAccessLevel: null,
      attendees: [
        { id: 21, name: HOST_NAME, role: "host", employeeId: HOST_EMP },
        { id: 22, name: GUY_NAME, role: "attendee", employeeId: GUY_EMP },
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
    const m = u.pathname.match(/^\/minute\/([^/]+)(\/attendees)?$/);
    const code = m ? decodeURIComponent(m[1]) : "";
    if (m && req.method === "GET") {
      gw.hits.push({ method: "GET", code, qs: Object.fromEntries(u.searchParams) });
      const d = detailOf(code);
      if (!d) { res.writeHead(404, { "Content-Type": "application/json" }); return res.end('{"error":"not found"}'); }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(d));
    }
    if (m && m[2] && req.method === "PUT") {
      const body = (() => { try { return JSON.parse(raw || "{}"); } catch { return {}; } })();
      gw.hits.push({ method: "PUT", code, qs: Object.fromEntries(u.searchParams), body });
      gw.attendeeWrites.push({ code, body, qs: Object.fromEntries(u.searchParams) });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({
        ok: true, code, added: 0, removed: 1, restored: 0, hostProtected: 0, revokedGrants: [],
        attendees: [], attendeeCount: 1, excludedAttendees: [],
      }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}"); // /audit 等旁路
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
      // 上游全部指到本测试起的假服务: 不依赖也不干扰 18882/18890 上跑着的东西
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

/** 把门户兑换回来的 lm_portal 原样攒成 Cookie 头 */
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
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
/** 这一趟**是否**真的把写请求转发给了 gateway(403 的唯一可信证据) */
const writesTo = (code) => gw.attendeeWrites.filter((w) => w.code === code);
const lastDetailQs = (code) => [...gw.hits].reverse().find((h) => h.method === "GET" && h.code === code)?.qs ?? {};

const ATT = { removeIds: [22] };
let tk = null;
try {
  tk = await startTk();
  ok("token-service 起来了(独立端口, 上游是假 gateway)", !!tk);

  const ckHost = await loginAs({ nickName: HOST_NAME, employeeId: HOST_EMP });
  const ckGuy = await loginAs({ nickName: GUY_NAME, employeeId: GUY_EMP });
  const ckOutsider = await loginAs({ nickName: "无关人员乙", employeeId: "T990102" });
  const ckAdmin = await loginAs({ userName: "admin", nickName: "超级管理员", employeeId: "T990000" });
  // 与主持人**同名不同工号**: 门单/台账上"姓名"这一列被写坏的事故真发生过(#247 魏楚洁→魏),
  // 所以判据必须按工号优先, 这一条就是那次的封条。
  const ckNamesake = await loginAs({ nickName: HOST_NAME, employeeId: "T990999" });
  // 门户没给工号的历史身份(只有姓名)
  const ckNameOnly = await loginAs({ nickName: HOST_NAME, employeeId: null });
  ok("七种身份全部兑换成功", [ckHost, ckGuy, ckOutsider, ckAdmin, ckNamesake, ckNameOnly].every(Boolean));
  console.log("\n[1] 名单编辑只有超管与该场主持人: 拒绝面");
  let r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, { body: ATT });
  ok("无身份(匿名)调名单端点 -> 401", r.status === 401, `status=${r.status} ${r.json.error ?? ""}`);
  ok("匿名被拒时没有转发写", writesTo(CODE).length === 0, `转发次数=${writesTo(CODE).length}`);

  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, { cookie: ckGuy, body: ATT });
  ok("出席者本人改名单 -> 403", r.status === 403 && /主持人/.test(r.json.error ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);
  ok("本人被拒时没有转发写(403 必须等于一个字节都没改)", writesTo(CODE).length === 0,
    `转发次数=${writesTo(CODE).length}`);

  // 对照: 不带 NO_BYPASS 让 lib 注入**真**内部令牌, 裁决应当一模一样。这一条不是给旁路背书,
  // 而是把"本路由到底吃不吃 internalBearerOk"这件事本身钉住 —— 它一旦哪天变成吃(有人给
  // handlePlatform 加了内部旁路), 上面那批 403 断言会全体假绿, 只有这条会先翻红提醒。
  if (INTERNAL_TOKEN) {
    const raw = await fetch(`${TK_HTTP}/api/platform/minutes/${CODE}/attendees`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ckGuy },
      body: JSON.stringify(ATT),
    });
    ok("带上真内部令牌也不改变裁决(名单路由不吃 internalBearerOk; NO_BYPASS 是防它长出来)",
      raw.status === 403, `status=${raw.status}`);
    ok("真内部令牌那次同样没有转发写", writesTo(CODE).length === 0, `转发次数=${writesTo(CODE).length}`);
  } else {
    console.log("  SKIP  内部令牌对照断言(仓库根 .env 未配 INTERNAL_TOKEN, lib 此时完全透明)");
  }

  // 自报 isAdmin 完全无效: 判定只从可信身份推导(见 platformActor), 且连下推给 gateway 的
  // viewer 查询串里也不许出现 isAdmin=1 —— 那等于把「我是超管」交给客户端说了算。
  r = await call("POST", `/api/platform/minutes/${CODE}/attendees?isAdmin=1`, { cookie: ckGuy, body: ATT });
  ok("出席者自报 ?isAdmin=1 -> 照样 403", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);
  ok("下推给 gateway 的查询不含 isAdmin(自报被丢弃)", lastDetailQs(CODE).isAdmin === undefined,
    oneLine(lastDetailQs(CODE)));
  ok("但身份 viewer 照常下推(闸门不是靠瞒住身份生效的)", lastDetailQs(CODE).viewer === GUY_NAME,
    `viewer=${lastDetailQs(CODE).viewer}`);

  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, { cookie: ckOutsider, body: ATT });
  ok("非主持人非超管的旁人 -> 403", r.status === 403 && /主持人/.test(r.json.error ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);

  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, { cookie: ckNamesake, body: ATT });
  ok("同名不同工号的人冒名主持人 -> 403(工号优先, 改名即失位不成立)", r.status === 403,
    `status=${r.status} ${r.json.error ?? ""}`);

  console.log("\n[2] 闸门放行面: 主持人与超管");
  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, { cookie: ckHost, body: ATT });
  ok("该场主持人改名单 -> 200", r.status === 200 && r.json.ok === true, `status=${r.status} ${oneLine(r.json)}`);
  const hostWrite = writesTo(CODE).at(-1);
  ok("转发真的打到 gateway 的 PUT /minute/:code/attendees", hostWrite?.code === CODE, oneLine(hostWrite));
  ok("只透传白名单三字段(不带 viewer/isAdmin/role/source)",
    hostWrite && JSON.stringify(Object.keys(hostWrite.body).sort()) === JSON.stringify(["add", "removeIds", "restoreIds"]),
    oneLine(hostWrite?.body));
  ok("removeIds 原样送达", hostWrite?.body?.removeIds?.[0] === 22, oneLine(hostWrite?.body?.removeIds));

  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, { cookie: ckAdmin, body: ATT });
  ok("超管(门户登录号 admin)改名单 -> 200", r.status === 200, `status=${r.status} ${r.json.error ?? ""}`);

  console.log("\n[3] 新增出席人要对着门户目录核验(名单=授权基准, 不能自报)");
  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, {
    cookie: ckHost, body: { add: [{ name: GUY_NAME, employeeId: GUY_EMP }] },
  });
  ok("目录里对得上的人 -> 放行并透传", r.status === 200 && writesTo(CODE).at(-1)?.body?.add?.[0]?.employeeId === GUY_EMP,
    oneLine(writesTo(CODE).at(-1)?.body?.add));
  ok("透传的是白名单后的形状(五个键)",
    JSON.stringify(Object.keys(writesTo(CODE).at(-1)?.body?.add?.[0] ?? {}).sort())
    === JSON.stringify(["companyKey", "dept", "employeeId", "name", "userId"]),
    oneLine(writesTo(CODE).at(-1)?.body?.add?.[0]));

  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, {
    cookie: ckHost, body: { add: [{ name: "编造的人", employeeId: "T000000" }] },
  });
  ok("工号不在组织架构目录 -> 400 且不转发", r.status === 400 && /组织架构/.test(r.json.error ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);
  ok("核验失败没有转发出这一次写", writesTo(CODE).at(-1)?.body?.add?.[0]?.employeeId === GUY_EMP,
    oneLine(writesTo(CODE).at(-1)?.body?.add));

  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, {
    cookie: ckHost, body: { add: [{ name: "换个名字", employeeId: GUY_EMP }] },
  });
  ok("姓名与目录不一致 -> 400(姓名以目录为准)", r.status === 400 && /不一致/.test(r.json.error ?? ""),
    `status=${r.status} ${r.json.error ?? ""}`);

  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, { cookie: ckGuy, body: ATT });
  ok("旁人连「核验失败」这条路也借不到: 仍是 403 而非 400", r.status === 403, `status=${r.status}`);

  console.log("\n[4] 闸门排在 vis 上锁之前(两类 403 说的是各自的实话)");
  r = await call("POST", `/api/platform/minutes/${CODE_LOCKED}/attendees`, { cookie: ckOutsider, body: ATT });
  ok("外人打上锁的档案 -> 403 讲的是权限(不是「上锁」, 那会泄露「这篇存在」)",
    r.status === 403 && /主持人/.test(r.json.error ?? ""), `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", `/api/platform/minutes/${CODE_LOCKED}/attendees`, { cookie: ckHost, body: ATT });
  ok("主持人打上锁的档案 -> 403 讲的是上锁(他有资格, 只是这篇读不到)",
    r.status === 403 && /上锁/.test(r.json.error ?? ""), `status=${r.status} ${r.json.error ?? ""}`);
  ok("两次 403 都没有转发写", writesTo(CODE_LOCKED).length === 0, `转发次数=${writesTo(CODE_LOCKED).length}`);

  console.log("\n[5] 姓名回落的边界(存量档案没有 HostEmployeeId)");
  r = await call("POST", `/api/platform/minutes/${CODE_NOEMP}/attendees`, { cookie: ckNameOnly, body: ATT });
  ok("两侧都无工号 -> 回落姓名, 主持人放行", r.status === 200, `status=${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", `/api/platform/minutes/${CODE_NOEMP}/attendees`, { cookie: ckHost, body: ATT });
  // 任一侧缺工号就回落姓名 —— 与 gateway 的 personMatch 同口径。这一支是生产主路径:
  // 存量档案的 HostEmployeeId 大量还没回填, 而带工号登录的真主持人是常态; 之前这里写成
  // "两侧都空才回落", 表现是"我是主持人、正文能改, 却看不到改名单的入口"(浏览器实测复现过)。
  ok("本人有工号、档案侧为空 -> 回落姓名放行", r.status === 200, `status=${r.status} ${r.json.error ?? ""}`);
  // 反方向同理: 档案有工号、而调用方是只有姓名的入会令牌身份(employeeId 恒 null)也必须放行。
  // 同名不同工号的那种冒名, 上面已经断言过 403(工号优先时不放行)。
  r = await call("POST", `/api/platform/minutes/${CODE}/attendees`, { cookie: ckNameOnly, body: ATT });
  ok("档案有工号、本人只有姓名 -> 回落姓名放行(入会令牌主持人)", r.status === 200, `status=${r.status} ${r.json.error ?? ""}`);

  console.log("\n[6] 详情上的旗子与写侧同源(前端按钮不挂错人)");
  for (const [label, cookie, want] of [
    ["主持人", ckHost, true], ["超管", ckAdmin, true], ["出席者本人", ckGuy, false], ["旁人", ckOutsider, false],
  ]) {
    const d = await call("GET", `/api/platform/minutes/${CODE}`, { cookie });
    ok(`GET 详情 canEditAttendees(${label}) = ${want}`, d.status === 200 && d.json.canEditAttendees === want,
      `status=${d.status} canEditAttendees=${d.json.canEditAttendees}`);
  }
  const dGuy = await call("GET", `/api/platform/minutes/${CODE}`, { cookie: ckGuy });
  ok("同一个人仍能改正文(canEditContent) —— 两个旗子不是一回事",
    dGuy.json.canEditContent === true && dGuy.json.canEditAttendees === false,
    `canEditContent=${dGuy.json.canEditContent} canEditAttendees=${dGuy.json.canEditAttendees}`);
} catch (e) {
  ok("用例执行无异常", false, e?.stack?.split("\n").slice(0, 3).join(" | ") ?? String(e));
} finally {
  cleanup();
  console.log(`\n结果: ${pass} passed, ${fail} failed  (转发给 gateway 的名单写共 ${gw.attendeeWrites.length} 次)`);
  console.log("明细: " + gw.attendeeWrites.map((w) => `${w.code}:${oneLine(w.body)}`).join(" | "));
  process.exit(fail ? 1 : 0);
}

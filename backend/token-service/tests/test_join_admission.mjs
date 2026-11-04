// 入会准入收紧专项回归（/api/token 与两个凭证兑换端点）
//
// 覆盖的不变式（2026-10 收紧）：
//   1. 匿名裸签 {room, identity} 一律 403 —— 「知道会议号就能进」这条路已经封死
//   2. 邀请凭证必须验签通过、未过期、且房名对得上，否则等同没有凭证
//   3. 有效邀请可放行，但 identity 仍不可为空（凭证只解决「能不能进」，不解决「你是谁」）
//   4. 会中令牌续期（Authorization 带旧 join token）不查台账 —— 否则主持人会被自己加的门槛关在门外
//   5. 内部令牌旁路放行，且 fail-closed：INTERNAL_TOKEN 未配置时旁路不存在
//   6. 邀请凭证的兑换端点属于「写动作」，匿名请求 401
//   7. 「台账里没有这个房间」才等于新会议；正在开但**尚未建档**的场次不得默认放行
//      （vis 在无 Minute 行时恒为 meta，光看 vis 会把闯会判成"新建"）
//   8. 非 full 的列表行不再带 roomName —— 前端不经手门票，见 NewMeetingPage
//   9. 历史页那条链(/api/meetings、按 meetingId 的转写反查)同样不再带出房间名，
//      且要求可识别身份；录音的 filePath 换成 playable 布尔
//  10. 台账查无此房(从未开局)时，邀请凭证只有邀请人本人的**验签身份**能用来开局：
//      受邀人先进场 = 替主持人开了场；自报邀请人姓名(i 字段人人可解码)一律 403
//
// 覆盖不到的（需要往台账写授权记录，本文件刻意只读）：
//   AccessGrant 授权后的 member 放行、visibility=open 的公开会、工号参与的人形匹配。
//   这三项只能靠「门户里真开一场会 + 第二个账号去申请/被授权」手工验。
//
// 用法: node backend/token-service/tests/test_join_admission.mjs
// 前置: token-service(18890) 已启动；livekit-server 与数据库**不需要**在线
//       （房间状态读不到时退回普通成员签发，台账读不到时匿名请求根本走不到那一步）
//       6b 那一组用例需要数据库里有历史场次，空库时它们会退化成"没有可比对样本"
//       INTERNAL_TOKEN 必须配置：开局权收紧(不变式 10)后，"验签身份"只能借内部令牌
//       旁路铸造 —— 没有它，本文件连一枚可用的 join token 都造不出来
//
// ⚠ 本文件刻意**不**导入 tests/lib/internal-auth.mjs 的 fetch 补丁：
//   那份 lib 会给所有到 18890 的请求自动带上内部令牌，而本测试的正牌用例恰恰是
//   「不带任何凭据的人必须被拒」。这里自己按服务端同序读 .env，逐请求显式决定带头。
import { readFileSync, existsSync } from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const API = process.env.API_BASE ?? "http://localhost:18890";

// 与服务端 index.js 同序：先本服务目录，再仓库根，先到先得（等价 dotenv override:false）
for (const f of [path.join(HERE, "..", ".env"), path.join(REPO_ROOT, ".env")]) {
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN ?? "").trim();
// 服务端的密钥口径（必须逐字对齐，否则自签的凭证一律被当成伪造）：
//   API_SECRET   = LIVEKIT_API_SECRET ?? 内置默认
//   INVITE_SECRET= INVITE_SECRET      ?? API_SECRET
const API_SECRET = (process.env.LIVEKIT_API_SECRET ?? "").trim() || "devsecret_please_change_in_production";
const INVITE_SECRET = (process.env.INVITE_SECRET ?? "").trim() || API_SECRET;

const TS = Date.now();
const ROOM = `adm-${TS}`;
const OTHER = `adm-other-${TS}`;

let pass = 0, fail = 0, skip = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const skipped = (name, why) => {
  skip++;
  console.log(`  SKIP  ${name} — ${why}`);
};

async function sign(room, { identity, invite, internal, token } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (internal) headers["x-internal-token"] = internal;
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${API}/api/token`, {
    method: "POST",
    headers,
    body: JSON.stringify({ room, ...(identity === undefined ? {} : { identity }), ...(invite ? { invite } : {}) }),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

/** 与服务端 issueInvite 同格式的自签；tamper/expired/room 用来造各类无效凭证 */
function mintInvite(room, { inviter = "mint-host", ttlSec = 600, secret = INVITE_SECRET, sig } = {}) {
  const payload = Buffer.from(JSON.stringify({
    r: room,
    i: inviter,
    e: Math.floor(Date.now() / 1000) + ttlSec,
    n: randomBytes(8).toString("hex"),
  })).toString("base64url");
  return `${payload}.${sig ?? createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

/**
 * 从台账里**只读**地捞出所有"对匿名者不开放"的真实房间（一次列表 + 逐间裁决）。
 * 刻意不自己造场次——那套 SQL Server 库默认只读，回归脚本无权往里写数据。
 * 返回按"最值得测"排序：进行中的 > 已结束未建档的 > 其余（已建档不开放的）。
 */
async function findRestrictedRooms() {
  const GW = process.env.GATEWAY_BASE ?? "http://localhost:18882";
  const h = { "x-internal-token": INTERNAL_TOKEN };
  const list = await fetch(`${GW}/minutes?page=1&pageSize=50`, { headers: h }).catch(() => null);
  if (!list?.ok) return [];
  const body = await list.json().catch(() => ({}));
  const rows = body.items ?? body.rows ?? [];
  const out = [];
  for (const it of rows.filter((x) => x?.roomName)) {
    const acc = await fetch(`${GW}/room-access?room=${encodeURIComponent(it.roomName)}`, { headers: h })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (acc?.found && acc.vis !== "full") {
      out.push({
        room: String(it.roomName), vis: acc.vis, active: !!acc.active,
        archived: !!acc.minuteExists, host: it.host ?? null,
      });
    }
  }
  const rank = (x) => (x.active ? 0 : x.archived ? 2 : 1);
  return out.sort((a, b) => rank(a) - rank(b));
}

/** 在候选里挑第一间满足条件的房（找不到就返回 null，用例降级成 SKIP 而不是假绿） */
const pickRoom = (rooms, pred) => rooms.find(pred) ?? null;

function grantOf(jwt) {
  try {
    let b64 = String(jwt).split(".")[1] ?? "";
    b64 = b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4);
    const body = JSON.parse(Buffer.from(b64, "base64").toString());
    return { video: body.video ?? {}, sub: body.sub ?? body.identity ?? "" };
  } catch {
    return { video: {}, sub: "" };
  }
}

setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 60000);

console.log(`\n== 入会准入 ${ROOM} ==`);

if (!INVITE_SECRET) {
  console.log("缺少 INVITE_SECRET / LIVEKIT_API_SECRET，无法构造邀请凭证用例");
  process.exit(2);
}
if (!INTERNAL_TOKEN) {
  console.log("缺少 INTERNAL_TOKEN：开局权收紧后造「验签身份」令牌必须走内部令牌旁路，本用例无法运行");
  process.exit(2);
}

// ---- 0. 服务可达 ----
const health = await fetch(`${API}/health`).catch(() => null);
if (!health) {
  console.log(`token-service 不可达(${API})，先起服务再跑本用例`);
  process.exit(2);
}
ok("token-service 可达", health.status < 500, `health=${health.status}`);

// ---- 1. 匿名裸签: 403 ----
let r = await sign(ROOM, { identity: "Stranger" });
ok("匿名裸签(仅 room+identity) -> 403", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);
ok("403 不回令牌", !r.json.token);
ok("403 文案说明该找谁", /邀请|门户登录/.test(String(r.json.error ?? "")), String(r.json.error ?? ""));

r = await sign(ROOM, {});
ok("匿名裸签(连 identity 都不给) -> 403", r.status === 403, `status=${r.status}`);

// ---- 2. 无效邀请凭证: 与没有凭证同形 ----
const good = mintInvite(ROOM);

r = await sign(ROOM, { identity: "Stranger", invite: mintInvite(ROOM, { secret: "wrong_secret_x" }) });
ok("错误密钥自签的邀请 -> 403", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);

r = await sign(ROOM, { identity: "Stranger", invite: mintInvite(ROOM, { ttlSec: -60 }) });
ok("已过期的邀请 -> 403", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);

r = await sign(ROOM, { identity: "Stranger", invite: mintInvite(OTHER) });
ok("跨房邀请(签给他房) -> 403", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);

r = await sign(ROOM, { identity: "Stranger", invite: `${good.split(".")[0]}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` });
ok("篡改签名的邀请 -> 403", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);

r = await sign(ROOM, { identity: "Stranger", invite: "not-a-ticket" });
ok("格式非法的邀请 -> 403", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);

// ---- 3. 有效邀请: 台账查无此房时, 开局权只属于邀请人本人 ----
r = await sign(ROOM, { invite: good });
ok("有效邀请但无 identity -> 400(不是放行也不是拒绝入会)", r.status === 400,
  `status=${r.status} ${r.json.error ?? ""}`);

// 受邀人先进场 = 替主持人开了场: 这场会从未开起来过, 非邀请人一律 403
r = await sign(ROOM, { identity: "Invitee", invite: good });
ok("台账无场次时受邀人先进 -> 403(会议还未开始)", r.status === 403,
  `status=${r.status} ${r.json.error ?? ""}`);

// 邀请载荷的 i 字段人人可解码: 自报邀请人姓名必须不算数, 开局权只认验签身份
r = await sign(ROOM, { identity: "mint-host", invite: good });
ok("自报邀请人姓名冒充 -> 403(开局权认验签身份)", r.status === 403,
  `status=${r.status} ${r.json.error ?? ""}`);

// 邀请人本人凭验签身份进场开局: 借内部令牌换一枚身份为 mint-host 的 join token 挂在
// Authorization 上(跨房, 不会被续期支路吃掉), platformActor 因此拿得到验签身份。
const inviterTok = (await sign(OTHER, { identity: "mint-host", internal: INTERNAL_TOKEN })).json.token ?? "";
r = await sign(ROOM, { token: inviterTok, invite: good });
const inviteToken = r.json.token ?? "";
ok("邀请人本人(验签身份)进场 -> 200 且签发令牌", r.status === 200 && !!inviteToken,
  `status=${r.status} ${r.json.error ?? ""}`);
ok("令牌的 room/identity 与请求一致", grantOf(inviteToken).video.room === ROOM
  && (grantOf(inviteToken).sub === "mint-host" || grantOf(inviteToken).video.identity === "mint-host"),
  JSON.stringify(grantOf(inviteToken)));

// ---- 4. 会中续期: 带旧令牌即可, 不必再有凭证 ----
r = await sign(ROOM, { token: inviteToken });
ok("持本房 join token 重签 -> 200(续期不查台账)", r.status === 200 && !!r.json.token,
  `status=${r.status} ${r.json.error ?? ""}`);
r = await sign(OTHER, { token: inviteToken });
ok("A 房令牌去从未开过的房间名 -> 200(via=new，等于另起一场)", r.status === 200,
  `status=${r.status} ${r.json.error ?? ""}`);
r = await sign(OTHER, {});
ok("匿名去从未开过的房间名 -> 403(new 也要可信身份)", r.status === 403, `status=${r.status}`);
r = await sign(ROOM, { token: "a.b.c" });
ok("伪造 join token 续期 -> 403", r.status === 403, `status=${r.status} ${r.json.error ?? ""}`);

// ---- 4b. 台账里真实存在的房间: 跨房令牌不得当作门票 ----
// 只读地拿台账里已有的房间来测(本仓库那套 SQL Server 默认只读，回归脚本无权写数据)。
const rooms = INTERNAL_TOKEN ? await findRestrictedRooms() : [];
if (!rooms.length) {
  skipped("他房令牌 / 邀请对已存在房间的作用", INTERNAL_TOKEN
    ? "台账里找不到 vis!=full 的房间(全新库)，无法构造该用例"
    : "INTERNAL_TOKEN 未配置，读不到台账");
} else {
  const restricted = rooms[0];
  const R = restricted.room;
  // 散会锁误伤探测: 样本场次已结束且本地 LiveKit 不在线时, endedGateOf 拿不到房间元数据
  // 会按 fail-closed 落锁(v2.21.0 既有行为, 与本轮收紧无关), 「应放行」的 200 正例造不出
  // —— 降级成 SKIP 而不是假 FAIL。指纹就是散会锁那条 403 文案, 它只可能出自 endedGateOf。
  const endedLocked = (resp) =>
    resp.status === 403 && String(resp.json.error ?? "").includes("该会议已结束");
  const ENDED_LOCKED_WHY = "样本是已结束的场次且本地 LiveKit 不在线, 散会锁 fail-closed 落锁, 200 正例造不出";
  r = await sign(R, { token: inviteToken });
  ok(`拿 A 房令牌进台账里的 ${R} -> 403(续期不放大到别房)`, r.status === 403,
    `status=${r.status} ${r.json.error ?? ""} vis=${restricted.vis}`);
  r = await sign(R, { identity: "Stranger" });
  ok("可信身份裸进他人已存在的房间 -> 403", r.status === 403, `status=${r.status}`);
  r = await sign(R, { identity: "Stranger", invite: mintInvite(R) });
  if (endedLocked(r)) {
    skipped("对该房间自签邀请 -> 200(邀请优先于名单)", ENDED_LOCKED_WHY);
  } else {
    ok(`对该房间自签邀请 -> 200(邀请优先于名单)`, r.status === 200 && !!r.json.token,
      `status=${r.status} ${r.json.error ?? ""}`);
  }

  // ---- 4b'. 「已结束且从未建档」的旧房名不得当成新会议 ----
  // 这是本轮实测出来的真洞: 没有 Minute 行时 vis 恒为 meta, 若判据只看 minuteExists/active,
  // 这种房间会落到 new => 任何人拿历史页里的旧房名就能占住那间房重开一场。
  const ghost = pickRoom(rooms, (x) => !x.active && !x.archived);
  if (!ghost) {
    skipped("已结束未建档的旧房名 -> 403", "台账里没有这种场次(每场都建过档)，无法构造");
  } else {
    r = await sign(ghost.room, { token: inviteToken });
    ok(`已结束未建档的 ${ghost.room} 借他人可信身份 -> 403(不当成新会议)`, r.status === 403,
      `status=${r.status} ${r.json.error ?? ""}`);
    if (ghost.host) {
      const asGhostHost = (await sign(OTHER, { identity: ghost.host, internal: INTERNAL_TOKEN })).json.token ?? "";
      r = await sign(ghost.room, { token: asGhostHost });
      if (endedLocked(r)) {
        skipped(`该场主持人(${ghost.host})在同一房名重开 -> 200`, ENDED_LOCKED_WHY);
      } else {
        ok(`该场主持人(${ghost.host})在同一房名重开 -> 200`, r.status === 200 && !!r.json.token,
          `status=${r.status} ${r.json.error ?? ""}`);
      }
    } else {
      skipped("该场主持人重开", "这行没有 Host，认不出房主");
    }
  }

  // ---- 4c. member 分支与 roomName 收口（同样只用台账里的既有数据） ----
  // 借"他房令牌带出的可信身份 = 该场主持人姓名"走通 vis=full：
  // 这一支不需要门户 Cookie，却能证明 minuteVisExpr 认 m.Host —— 主持人不会因收紧被锁在门外。
  if (restricted.host) {
    const asHost = (await sign(OTHER, { identity: restricted.host, internal: INTERNAL_TOKEN })).json.token ?? "";
    r = await sign(R, { token: asHost });
    if (endedLocked(r)) {
      skipped(`主持人本人身份进 ${R} -> 200(vis=full，无需邀请)`, ENDED_LOCKED_WHY);
    } else {
      ok(`主持人本人身份进 ${R} -> 200(vis=full，无需邀请)`, r.status === 200 && !!r.json.token,
        `status=${r.status} ${r.json.error ?? ""}`);
    }
  } else {
    skipped("member 分支放行", "台账里那一行没有 Host，构造不出 vis=full 的观察者");
  }

  // meta 行的 roomName 必须被剥掉(前端不再经手门票)。同一个身份在两次请求里分别代表
  // "外人"与"主持人", 于是同一张列表应同时给出 roomName=null 与 roomName=有值两种形状。
  const listAs = async (token) => {
    const res = await fetch(`${API}/api/platform/minutes?page=1&pageSize=50`, {
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => null);
    if (!res?.ok) return null;
    const body = await res.json().catch(() => ({}));
    // 平台列表对外用 rows(gateway 侧叫 items) —— 两个名字都认, 免得改名时这里静默变"0 行通过"
    return body.rows ?? body.items ?? null;
  };
  const outsiderItems = await listAs(inviteToken);
  if (!outsiderItems) {
    skipped("非 full 行 roomName 置空", "平台列表不可达或非 200");
  } else {
    const leaked = outsiderItems.filter((x) => x.vis !== "full" && x.roomName);
    ok(`非 full 行 roomName 全为 null(${outsiderItems.length} 行)`, leaked.length === 0,
      leaked.length ? `泄露 ${leaked.length} 行: ${leaked.map((x) => x.roomName).join(", ")}` : "");
    const hostItems = restricted.host ? await listAs((await sign(OTHER, {
      identity: restricted.host, internal: INTERNAL_TOKEN,
    })).json.token ?? "") : null;
    const own = (hostItems ?? []).find((x) => x.roomName === R);
    ok("full 行仍带 roomName(否则主持人自己也无法入会)", !!own,
      own ? `room=${own.roomName}` : "主持人视角的列表里没有那一行");
  }
}

// ---- 5. 内部令牌旁路 ----
if (INTERNAL_TOKEN) {
  r = await sign(`probe-${TS}`, { identity: "Probe", internal: INTERNAL_TOKEN });
  ok("内部令牌旁路 -> 200(发布探针与回归脚本依赖这一支)", r.status === 200 && !!r.json.token,
    `status=${r.status}`);
  r = await sign(`probe-b-${TS}`, { identity: "Probe", internal: `${INTERNAL_TOKEN}x` });
  ok("错误的内部令牌不放行", r.status === 403, `status=${r.status}`);
} else {
  skipped("内部令牌旁路", "INTERNAL_TOKEN 未配置(旁路 fail-closed，配好再跑)");
}

// ---- 6. 参数与兑换端点 ----
r = await sign("   ", { identity: "X" });
ok("空 room -> 400", r.status === 400, `status=${r.status}`);

for (const p of [`/api/platform/rooms/${ROOM}/invite`, `/api/platform/minutes/M${TS}/join-ticket`]) {
  const res = await fetch(API + p, { method: "POST", headers: { "Content-Type": "application/json" } })
    .catch(() => null);
  const code = res?.status ?? 0;
  ok(`匿名 POST ${p} -> 401`, code === 401, `status=${code}`);
}

// ---- 6b. 历史页那条链(/api/meetings 与按 meetingId 的转写反查)同样不得带出门票 ----
// 这一组用例盯的是"换个字段/换个接口又漏回去": 行 key 里嵌过房间名、录音行带过
// filePath、transcript-history 曾把 room 直接回显。断言用"响应全文搜已知房名"而非
// 只看某个字段, 否则下次加字段又会从缝里漏。
const knownRooms = [...new Set(rooms.map((x) => x.room).filter(Boolean))];
const auth = { Authorization: `Bearer ${inviteToken}` };

r = await fetch(`${API}/api/meetings?page=1&pageSize=50`).catch(() => null);
ok("匿名 GET /api/meetings -> 401(这一页不再全员可看)", r?.status === 401, `status=${r?.status ?? 0}`);

r = await fetch(`${API}/api/meetings?page=1&pageSize=50`, { headers: auth });
const body = r?.ok ? await r.json().catch(() => ({})) : {};
const rows = body.rows ?? [];
ok(`带可信身份 GET /api/meetings -> 200 且有行(${rows.length} 行)`, r?.status === 200 && rows.length > 0,
  `status=${r?.status ?? 0}`);
const dump = JSON.stringify(body);
ok(`响应全文搜不到台账里已知的 ${knownRooms.length} 个房间名(任何字段都不行)`,
  knownRooms.length === 0 || !knownRooms.some((n) => dump.includes(n)),
  knownRooms.length === 0 ? "没有可比对的房间名(前面用例没找到受限房间)" : "");
ok("rows 不含 roomName 字段", rows.length === 0 || rows.every((x) => x.roomName === undefined));
ok("orphan 行的 key 不再内嵌房间名",
  rows.filter((x) => x.kind === "orphan").every((x) => !String(x.key ?? "").startsWith("room:")));
const recs = rows.flatMap((x) => Array.isArray(x.recordings) ? x.recordings : []);
ok(`录音行不裸发 filePath、改用 playable 布尔(${recs.length} 条)`,
  recs.every((x) => x.filePath === undefined && typeof x.playable === "boolean"));
r = await fetch(`${API}/api/meetings`, { headers: auth });
const legacy = r?.ok ? await r.json().catch(() => ({})) : {};
ok("无分页参数的旧形状同样不含 roomName",
  (legacy.meetings ?? []).every((x) => x.roomName === undefined),
  `status=${r?.status ?? 0}, ${Array.isArray(legacy.meetings) ? legacy.meetings.length : 0} 条`);

const mid = rows.find((x) => x.kind === "meeting" && x.meetingId)?.meetingId;
if (mid == null) {
  skipped("按 meetingId 反查转写不回显房间名", "历史列表里没有可用场次");
} else {
  r = await fetch(`${API}/api/transcript-history?meetingId=${mid}`, { headers: auth });
  const t = r?.ok ? await r.json().catch(() => ({})) : {};
  ok(`按 meetingId=${mid} 反查转写 -> room 为空`, r?.status === 200 && !t.room, `room=${t.room}`);
  ok("meeting 对象里也没有 roomName", !t.meeting || t.meeting.roomName === undefined);
}

// ---- 6c. 录音读路径(/api/recordings 与 :id/url)的鉴权 ----
// 收口前这两个端点是**零鉴权**: 匿名 GET 直接回全库录音(含 roomName/filePath/operator)，
// 而 id 与 meetingId 都是自增整数 —— 挨个试就能把别人会议的音频签出 1 小时有效的地址。
// 本组用例盯三件事: 匿名一律 401、他人身份一律 403、放行时也不再带出门票与内部路径。
//
// 样本从 egress-ctl 直取(内部端口，本就有 token)：只读台账之外的数据同样不许写。
async function recordingsOf(room) {
  const u = `${API}/api/recordings${room ? `?room=${encodeURIComponent(room)}` : ""}`;
  const res = await fetch(u, { headers: { "x-internal-token": INTERNAL_TOKEN } }).catch(() => null);
  const body = await res?.json().catch(() => ({})) ?? {};
  return { status: res?.status ?? 0, rows: Array.isArray(body.recordings) ? body.recordings : [] };
}

const CTL_DIRECT = process.env.EGRESS_BASE ?? "http://localhost:18889";
const allRecs = await fetch(`${CTL_DIRECT}/api/recordings`, { headers: { "x-internal-token": INTERNAL_TOKEN } })
  .then((r) => (r.ok ? r.json() : null)).catch(() => null);
const sample = (allRecs?.recordings ?? []).find((x) => x?.roomName && x?.id) ?? null;
if (!INTERNAL_TOKEN) {
  skipped("录音读路径鉴权", "INTERNAL_TOKEN 未配置，无法构造正例");
} else if (!sample) {
  skipped("录音读路径鉴权", "库里没有任何带房间归属的录音，无法构造正例(空库/未录过音)");
} else {
  const RR = String(sample.roomName);
  const RID = sample.id;
  // 借来的身份: inviteToken 是**另一间房**(ROOM)的令牌，对 RR 既不是成员也不该是成员
  r = await fetch(`${API}/api/recordings?room=${encodeURIComponent(RR)}`);
  ok(`匿名带房名查录音 -> 401(不再按"知道房名"就回数据)`, r.status === 401,
    `status=${r.status} ${JSON.stringify(await r.json().catch(() => ({})))}`.slice(0, 160));
  r = await fetch(`${API}/api/recordings`, { headers: auth });
  const anonAll = await r.json().catch(() => ({}));
  ok("带可信身份但不给 room -> 400(不提供全库列举)",
    r.status === 400 && !Array.isArray(anonAll.recordings), `status=${r.status}`);
  r = await fetch(`${API}/api/recordings?room=${encodeURIComponent(RR)}`, { headers: auth });
  const borrowed = await r.json().catch(() => ({}));
  ok(`他房令牌查 ${RR} 的录音 -> 403(借来的可信身份不算成员)`, r.status === 403,
    `status=${r.status} error=${borrowed.error ?? ""}`);
  r = await fetch(`${API}/api/recordings/${RID}/url`, { headers: auth });
  const borrowedUrl = await r.json().catch(() => ({}));
  ok(`他房令牌按 id=${RID} 签试听地址 -> 403(归属按录音自己的房间判)`, r.status === 403,
    `status=${r.status} error=${borrowedUrl.error ?? ""}`);
  // 内部旁路必须继续放行: 发布探针与回归脚本靠这一支读录音台账
  const viaInternal = await recordingsOf(RR);
  ok(`内部令牌查 ${RR} -> 200(${viaInternal.rows.length} 条)`, viaInternal.status === 200,
    `status=${viaInternal.status}`);
  ok("列表行不含 roomName/filePath、playable 是布尔", viaInternal.rows.every(
    (x) => x.roomName === undefined && x.filePath === undefined && typeof x.playable === "boolean"));
  ok("响应全文搜不到该房间名(任何字段都不行)",
    !JSON.stringify(viaInternal.rows).includes(RR));
  const withUrl = await fetch(`${API}/api/recordings?room=${encodeURIComponent(RR)}&withUrl=1`,
    { headers: { "x-internal-token": INTERNAL_TOKEN } });
  const withUrlBody = await withUrl.json().catch(() => ({}));
  ok("?withUrl=1 被转发扬弃(列表不得夹带 presigned 地址)",
    withUrl.status === 200 && (withUrlBody.recordings ?? []).every((x) => x.downloadUrl === undefined),
    `status=${withUrl.status}`);
  // 本场成员(握着 RR 自己的 join token)即使散会后也应能读 —— 用自签邀请换一枚本房令牌。
  // 注: 这里用 INVITE_SECRET 自签, 是"合法签发的邀请"的替身(本文件不写台账, 换不到真邀请)。
  const inRoom = (await sign(RR, { identity: "Member", invite: mintInvite(RR) })).json.token ?? "";
  if (!inRoom) {
    skipped("本场令牌读本场录音", `签不出 ${RR} 的 join token(status 非 200)`);
  } else {
    const mine = await fetch(`${API}/api/recordings?room=${encodeURIComponent(RR)}`, {
      headers: { Authorization: `Bearer ${inRoom}` },
    });
    const mineBody = await mine.json().catch(() => ({}));
    ok(`本场 join token 读本场录音 -> 200(${(mineBody.recordings ?? []).length} 条)`,
      mine.status === 200 && Array.isArray(mineBody.recordings), `status=${mine.status}`);
    // 这条用例要的是"能拿到东西", 至于拿到的是地址还是 409(该条未录完)取决于库里的状态,
    // 所以只钉鉴权层: 绝不能是 401/403。
    const urlRes = await fetch(`${API}/api/recordings/${RID}/url`, {
      headers: { Authorization: `Bearer ${inRoom}` },
    });
    ok(`本场 join token 按 id 签试听 -> 非 401/403`, ![401, 403].includes(urlRes.status),
      `status=${urlRes.status}`);
  }
}

// ---- 7. 仍然覆盖不到的（需要门户 Cookie 造出的 employeeId / 授权链，留此指名以免误以为已测） ----
skipped("已授权外人(AccessGrant)与公开会(open)的 member 放行", "需往台账写授权记录，本文件刻意只读");
skipped("门户工号(employeeId)参与的人形匹配", "只有兑票快照给得出工号，join token 的 identity 是姓名");

console.log(`\n结果: ${pass} passed, ${fail} failed, ${skip} skipped`);
process.exit(fail ? 1 : 0);

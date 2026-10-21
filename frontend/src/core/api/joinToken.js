// 会议令牌持有、带凭据请求与会中自动续期(LiveKit 权限化第一步)
//
// 背景: /api/moderate、/api/recording/start|stop、/api/room-state 等特权接口
// 改为验签 join token(Authorization: Bearer <LiveKit AccessToken>)取操作者身份,
// 请求体自报的 caller 不再参与鉴权。浏览器端唯一可信的"我是谁"就是这把令牌。
//
// 令牌只在会中有意义(6h TTL, 随入会签发); 但**会中签发的那把**要活到会后:
// 历史会议页的提问/删会议同样经 /api/qa 等接口, Actor 只从验签结果取 —— 令牌若随
// 离会只留在内存里, 历史页提问就全部落 ActorKnown=0("未知提问人(未验签)")。
// 故持久化到 sessionStorage: 同一标签页内(会中↔历史页来回切)有效, 关标签页即焚,
// 不留长期凭据。没有令牌的请求仍然照常放行, 由服务端按"房间是否仍存在"决定
// 放行(审计)或 403。
//
// 会中自动续期(长会不掉线)双保险:
//   1) LiveKit 媒体连接: 服务端原生能力 —— token 临期前 server 会通过信令通道推送
//      RefreshToken, SDK 自动用新 token 应对断线重连, 媒体不受 TTL 影响, 无需干预。
//   2) 本模块持有的副本(只用于调我们的特权 API): 服务端推送触达不到这里,
//      所以按 JWT exp 在临期前经刷新回调重新签发, 且 401 时自动续期后重放一次。
//      重签只替换本地副本, 不动 LiveKit 连接 —— 用户全程无感、不掉线。
let currentToken = "";
try { currentToken = sessionStorage.getItem("lm_join_token") || ""; } catch { /* 隐私模式等: 退化为纯内存 */ }
let refresh = null; // () => Promise<string>: 由 MeetingRoom 注册(重新签发同 room/identity)
let timer = null;
let gen = 0; // 离会自增: 作废在途的刷新结果, 防止离会后把新令牌"续"回来

const REFRESH_AHEAD_MS = 10 * 60 * 1000; // 临期 10 分钟前续
const REFRESH_MIN_INTERVAL_MS = 5 * 1000; // 401 触发的续期防抖, 防多请求并发打爆签发接口
let lastRefreshAt = 0;

/** 解析 JWT 的 exp(毫秒); 解析不了返回 0(放弃定时续, 靠 401 重试兜底) */
function tokenExpMs(t) {
  try {
    let b64 = String(t).split(".")[1] ?? "";
    b64 = b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4);
    const p = JSON.parse(atob(b64));
    return typeof p.exp === "number" ? p.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function scheduleRefresh() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!refresh || !currentToken) return;
  const exp = tokenExpMs(currentToken);
  if (!exp) return;
  const delay = Math.max(30_000, exp - Date.now() - REFRESH_AHEAD_MS);
  const g = gen;
  timer = setTimeout(async () => {
    try {
      const t = await refresh();
      if (g === gen && typeof t === "string" && t) { currentToken = t; scheduleRefresh(); }
    } catch { /* 续期失败不打断会议: 真到期后由 401 重试路径兜底 */ }
  }, delay);
}

/**
 * 当前持有的令牌(没有则空串)。
 * 除了给特权接口做 Authorization, 入会重签也要带上它 —— 服务端据此认出"这个人本来就在
 * 这间房里"(令牌到期自动续签、断线重连), 那条来路不查台账, 所以台账故障时也不会把人锁在
 * 自己正开着的会议外面(见 token-service 的 admissionOfJoin)。
 */
export function getJoinToken() {
  return currentToken;
}

export function setJoinToken(token) {
  currentToken = typeof token === "string" ? token : "";
  try {
    if (currentToken) sessionStorage.setItem("lm_join_token", currentToken);
    else sessionStorage.removeItem("lm_join_token");
  } catch { /* 存不下不影响本次会话内的使用 */ }
  scheduleRefresh();
}

/** 注册令牌续期回调(入会成功后调用); 传 null 注销(离会时调用: 停定时器、不再重签,
 *  令牌本身保留给历史页的验签归属 —— 见文件头注释) */
export function configureTokenRefresh(fn) {
  refresh = typeof fn === "function" ? fn : null;
  scheduleRefresh();
}

/** 401 触发的按需续期; 5s 内只放行一次(并发 401 共享同一次重放节奏) */
async function refreshOnce() {
  if (!refresh) return false;
  const now = Date.now();
  if (now - lastRefreshAt < REFRESH_MIN_INTERVAL_MS) return false;
  lastRefreshAt = now;
  const g = gen;
  try {
    const t = await refresh();
    if (g === gen && typeof t === "string" && t) { currentToken = t; scheduleRefresh(); return true; }
  } catch { /* 签发服务不可达等: 让原 401 返回调用方 */ }
  return false;
}

/** 与 fetch 相同, 但自动附加 Authorization; 401 时自动续期令牌并重放一次。 */
export async function authedFetch(input, opts = {}) {
  const send = () => {
    const headers = { ...(opts.headers || {}) };
    if (currentToken) headers.Authorization = `Bearer ${currentToken}`;
    return fetch(input, { ...opts, headers });
  };
  let res = await send();
  if (res.status === 401 && (await refreshOnce())) res = await send();
  return res;
}

/**
 * 会中生成邀请链接的凭证: POST /api/platform/rooms/:room/invite -> {room, invite, expiresIn}
 *
 * 为什么必须由服务端签: 此前"邀请链接"就是裸 `?room=<房间名>`, 而 /api/token 对任何人凭
 * 房间名都发令牌 —— 等于门票无需背书。现在链接里多一枚带签名与有效期的凭证, 服务端只认
 * 验签通过的 invite(或请求者本来对该场就是 full)。
 * 用 authedFetch 而非裸 fetch: 权限判定要看"我是谁", 而浏览器唯一可信的身份就是这把令牌。
 */
export async function issueRoomInvite(room) {
  const res = await authedFetch(`/api/platform/rooms/${encodeURIComponent(room)}/invite`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error(body?.error || `邀请链接生成失败(HTTP ${res.status})`), { status: res.status });
  }
  return res.json();
}

/**
 * 门户组织架构目录(部门树 + 在职用户), 「邀请他人」弹窗的选人数据源。
 * token-service 转发门户 /portal/auth/directory, 凭证在服务端; 未配置时回 503 带说明文案。
 *
 * 结果缓存在模块内(约 280KB / 近 2000 人, 一天内基本不变): 会议室一连上就预热
 * (见 MeetingRoom 的 prefetchOrgDirectory), 打开弹窗时直接命中, 不必再让
 * "加载组织架构中…"挡在选人前面。进行中与成功的结果各存一份 —— 预取还没回来时弹窗
 * 已打开, 两边等同一个请求, 不会打两次。失败**不**缓存: 弹窗里的「重试」必须能真的重发。
 */
let dirCache = null;
let dirPending = null;

/** 同步看一眼缓存(可能为 null): 弹窗据此决定要不要先渲染一帧加载态 */
export function peekOrgDirectory() {
  return dirCache;
}

export async function fetchOrgDirectory() {
  if (dirCache) return dirCache;
  if (dirPending) return dirPending;
  const p = (async () => {
    const res = await authedFetch("/api/platform/org-directory");
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(body?.error || `组织架构获取失败(HTTP ${res.status})`), { status: res.status });
    }
    dirCache = body; // { depts: TreeSelect[], users: [{userId,userName,nickName,employeeId,deptId,deptName}] }
    return body;
  })();
  dirPending = p;
  try {
    return await p;
  } finally {
    if (dirPending === p) dirPending = null;
  }
}

/** 预热目录缓存(进会议室时调用); 失败静默 —— 真打开弹窗时会再试一次并显示原因 */
export function prefetchOrgDirectory() {
  fetchOrgDirectory().catch(() => {});
}

/**
 * 站内邀请: 给选中的同事发「消息中心」通知(内含服务端现签的入会链接)。
 * recipients: [{ name, employeeId }], 上限 50 人(服务端同额裁剪)。
 */
export async function inviteNotify(room, recipients) {
  const res = await authedFetch(`/api/platform/rooms/${encodeURIComponent(room)}/invite-notify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recipients }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(body?.error || `邀请发送失败(HTTP ${res.status})`), { status: res.status });
  }
  return body; // { sent, room, invite, expiresIn }
}


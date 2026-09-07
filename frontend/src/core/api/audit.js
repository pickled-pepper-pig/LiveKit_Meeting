// 审计日志查询 API
//
// 为什么单开一个模块而不复用 recording.js 的 req(): 那条链路经 authedFetch 附
// Authorization: Bearer <join token>, 而本接口刻意**不用 join token 做凭证** ——
// /api/token 本身无鉴权, 任何人都能为任意 identity 签一枚合法令牌, 拿它当访问凭证
// 等于没有门槛。这里改用独立的查看口令(X-Audit-Token, 见服务端 AUDIT_VIEW_TOKEN)。
//
// 口令走 header 不走 query: query 会进 access log、浏览器历史与 Referer。
// 口令存 sessionStorage 而非 localStorage: 关掉标签页即失效, 共享终端上不留长期凭据。

const STORE_KEY = "lm_audit_token";
const STORE_VIEWER = "lm_audit_viewer";

export const getAuditToken = () => {
  try {
    return sessionStorage.getItem(STORE_KEY) ?? "";
  } catch {
    return "";
  }
};

export const setAuditToken = (t) => {
  try {
    if (t) sessionStorage.setItem(STORE_KEY, t);
    else sessionStorage.removeItem(STORE_KEY);
  } catch {
    /* 隐私模式下 sessionStorage 可能抛: 口令只在内存里活一次请求, 不影响功能可用性 */
  }
};

export const getAuditViewer = () => {
  try {
    return localStorage.getItem(STORE_VIEWER) ?? "";
  } catch {
    return "";
  }
};

export const setAuditViewer = (v) => {
  try {
    if (v) localStorage.setItem(STORE_VIEWER, v);
    else localStorage.removeItem(STORE_VIEWER);
  } catch {
    /* 同上 */
  }
};

/**
 * 分页查询审计日志。
 *
 * @param {{page?:number,pageSize?:number,action?:string,actor?:string,room?:string,
 *          from?:number|null,to?:number|null,knownOnly?:boolean}} [f]
 * @returns {Promise<{total:number,rows:Array}>}
 * @throws {Error} 带 status: 401=口令无效/未启用, 503=查不到(库不可用或内存模式)
 */
export async function listAuditLogs(f = {}) {
  const q = new URLSearchParams();
  q.set("page", String(f.page ?? 1));
  q.set("pageSize", String(f.pageSize ?? 50));
  if (f.action) q.set("action", f.action);
  if (f.actor) q.set("actor", f.actor);
  if (f.room) q.set("room", f.room);
  if (f.from != null && Number.isFinite(f.from)) q.set("from", String(f.from));
  if (f.to != null && Number.isFinite(f.to)) q.set("to", String(f.to));
  if (f.knownOnly) q.set("knownOnly", "1");
  // viewer 进 query 是刻意的: 它是"谁在看"的记录对象而非凭证, 出现在审计行里才有意义
  const viewer = getAuditViewer();
  if (viewer) q.set("viewer", viewer);

  const r = await fetch(`/api/audit-logs?${q}`, {
    headers: { "X-Audit-Token": getAuditToken() },
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data?.error || `HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return data;
}

/** 已知的审计动作 -> 展示名(与 token-service 埋点的 action 一一对应) */
export const AUDIT_ACTIONS = [
  { value: "", label: "全部动作" },
  { value: "meeting.end", label: "结束会议" },
  { value: "moderate.mute", label: "远程闭麦" },
  { value: "recording.start", label: "开始录制" },
  { value: "recording.stop", label: "停止录制" },
  { value: "recording.delete", label: "删除录音" },
  { value: "transcript.export", label: "导出转写" },
  { value: "qa.ask", label: "AI 问答" },
  { value: "audit.view", label: "查看审计" },
];

export const auditActionLabel = (a) =>
  AUDIT_ACTIONS.find((x) => x.value === a)?.label ?? a;

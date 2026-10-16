// 门户(qiankun)身份票: 兑换、缓存与读取
//
// 为什么单独成模块: 原来这段逻辑长在 App.jsx 里, 而 App 拆成路由后 /join 与 /meeting
// 两个页面都可能是"带票落地"的那一页(兼容层会把 /?ticket= 改写到其中之一)。票必须在
// 任何人复制地址之前从 URL 里抹掉(它会进浏览器历史与截图), 所以两个页面都调用本 hook,
// 由模块级闸门保证全进程只兑一次。
//
// 【2026-10-16 起: 兑换必须早于 React 挂载 —— 见 main.jsx 里的 bootstrap】
// 兑换成功那一刻服务端才登记会话并回 Set-Cookie: lm_portal(HttpOnly), 之后每个
// /api/platform/* 请求靠它还原 viewer。而平台一挂载就并发发首批读取(/me、字典、
// 列表、统计), 于是:
//     兑票 POST  ─┐
//     /api/platform/me ─┼─ 三个请求同时在路上, 前两个不带 Cookie
//     /api/platform/minutes ─┘
// 兑换回来后会广播事件, MinutesContext 据此**只重取了 /me**(侧栏管理员入口因此是对的),
// 但各页面自己 useResource 的列表/统计不会重来 —— 于是首屏停在"没有用户凭证 /
// 需要可识别的身份 / 仅目录可见", 手动刷新一次(Cookie 已就位)才正常。这正是用户报的现象。
// 所以这里把兑换做成"可 await 的一次性 promise", 由 main.jsx 在 createRoot 之前等掉它;
// 没有票时它同步就 resolve, 正常访问的首屏不受影响。
import { useEffect, useState } from "react";

const STORE_KEY = "portal_identity";
export const PORTAL_IDENTITY_EVENT = "lm-portal-identity";

// 防重复兑换闸门(模块级, 跨 React 重挂载存活):
// 票自 2026-10-01 起是「12h + 可复用」的, 换两次不会再 401 —— 这道闸门现在挡的是
// StrictMode 双跑 / 组件重挂带来的多余往返, 以及"同一张票在一次页面生命周期里
// 被兑成两份快照"。仍要留着。
let handledTicket = "";

// 兑换在途/已完成的 promise: 全进程只有一条真实的兑换路径, 谁先调谁触发, 后来者复用
let inflight = null;

// 门户不可达时最多让首屏多等这么久就放弃(退回匿名态继续渲染)。
// 宁可身份没认出来(用户还能刷新), 也不能因为一个不响的门户接口整页空白。
const EXCHANGE_TIMEOUT_MS = 4000;

/** 兑换到的人员快照(PortalIdentity); 没兑过/隐私模式存不下都返回 null */
export function readPortalIdentity() {
  try {
    return JSON.parse(sessionStorage.getItem(STORE_KEY) || "null");
  } catch {
    return null;
  }
}

/** 门户给的名字(nickName 优先, 那是给人看的); 拿不到返回空串 */
export function portalDisplayName() {
  const p = readPortalIdentity();
  return p?.nickName || p?.userName || "";
}

async function exchangeNow() {
  let ticket = "";
  try {
    ticket = new URLSearchParams(location.search).get("ticket") || "";
  } catch {
    return "";
  }
  if (!ticket || ticket === handledTicket) return portalDisplayName();
  handledTicket = ticket;

  // 先清 URL 再兑换: 兑换在途时用户复制/截图地址栏也不带票。
  // 本地自测(localhost / 127.0.0.1)例外: 把票留在地址栏, 方便反复调试与重放。
  // 生产域名一律照旧抹票 —— 票 12h 可复用, 绝不能靠"忘了删"泄漏到线上历史/截图里。
  const keepTicket = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  if (!keepTicket) {
    try {
      const u = new URL(location.href);
      u.searchParams.delete("ticket");
      history.replaceState(null, "", u);
    } catch { /* 改不动地址栏就不改, 兑换照旧 */ }
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), EXCHANGE_TIMEOUT_MS);
  try {
    const r = await fetch("/api/portal-identity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // 显式带上: 这一步的意义就是收下响应里的 Set-Cookie(lm_portal), 别让它在
      // 任何"凭据默认值"变动的环境里静悄悄丢 cookie
      credentials: "same-origin",
      body: JSON.stringify({ ticket }),
      signal: ctrl.signal,
    });
    const j = await r.json().catch(() => null);
    if (!j?.userName) return ""; // 401(票过期) 或门户拒绝: 保持匿名态即可
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify(j));
    } catch {
      /* 隐私模式存不下快照: 会话 Cookie 已经在浏览器里了, 服务端认人不受影响 */
    }
    // 事件留给"比本次兑换更晚才挂载"的消费者(MinutesContext 据此补拉一次 /me)。
    // 老环境不支持 Event 构造时静默跳过: 平台侧维持匿名, 不影响入会。
    try { window.dispatchEvent(new Event(PORTAL_IDENTITY_EVENT)); } catch { /* noop */ }
    return j.nickName || j.userName || "";
  } catch {
    return ""; // 网络失败/超时/中止: 同样保持匿名态
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 消费 URL 上的 ?ticket= 并兑换成身份快照(幂等: 只真正发一次请求)。
 * @returns {Promise<string>} 兑换到的姓名; 没票/失败为空串, 任何情况下都不 reject
 */
export function exchangePortalIdentity() {
  if (!inflight) inflight = exchangeNow().catch(() => "");
  return inflight;
}

/**
 * 兑换到的人员姓名(用于渲染)。
 * 真正的兑换动作由 main.jsx 在挂载前 await 掉了, 这里的调用只是"接上那次兑现的结果":
 * 带票进入时同步就能读到(已兑换), 极端情况下(兑换超时后才回来)也仍能补一次 setState。
 * @returns {string} 兑换到的姓名(未兑换/兑换失败为空串)
 */
export function usePortalIdentity() {
  const [name, setName] = useState(() => portalDisplayName());

  useEffect(() => {
    let cancelled = false;
    exchangePortalIdentity().then((nm) => {
      if (!cancelled && nm) setName(nm);
    });
    return () => { cancelled = true; };
  }, []);

  return name;
}

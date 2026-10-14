// 门户(qiankun)身份票: 兑换、缓存与读取
//
// 为什么单独成模块: 原来这段逻辑长在 App.jsx 里, 而 App 拆成路由后 /join 与 /meeting
// 两个页面都可能是"带票落地"的那一页(兼容层会把 /?ticket= 改写到其中之一)。票必须在
// 任何人复制地址之前从 URL 里抹掉(它会进浏览器历史与截图), 所以两个页面都调用本 hook,
// 由模块级的 handledTicket 保证全进程只兑一次。
//
// 兑换成功后经 window 事件广播, 平台侧(MinutesContext)据此把「当前用户」从匿名刷新成
// 真名 —— 不做轮询, 也不引入状态库: 这件事在一个页面生命周期里最多发生一次。
import { useEffect, useState } from "react";

const STORE_KEY = "portal_identity";
export const PORTAL_IDENTITY_EVENT = "lm-portal-identity";

// 防重复兑换闸门(模块级, 跨 React 重挂载存活):
// 票自 2026-10-01 起是「12h + 可复用」的, 换两次不会再 401 —— 这道闸门现在挡的是
// StrictMode 双跑 / 组件重挂带来的多余往返, 以及"同一张票在一次页面生命周期里
// 被兑成两份快照"。仍要留着。
let handledTicket = "";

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

/**
 * 消费 URL 上的 ?ticket= 并兑换成身份快照。
 * @returns {string} 兑换到的姓名(未兑换/兑换失败为空串)
 */
export function usePortalIdentity() {
  const [name, setName] = useState(() => portalDisplayName());

  useEffect(() => {
    let cancelled = false;
    try {
      const ticket = new URLSearchParams(location.search).get("ticket");
      if (!ticket || ticket === handledTicket) return undefined;
      handledTicket = ticket;
      // 先清 URL 再兑换: 兑换在途时用户复制/截图地址栏也不带票。
      // 本地自测(localhost / 127.0.0.1)例外: 把票留在地址栏, 方便反复调试与重放。
      // 生产域名一律照旧抹票 —— 票 12h 可复用, 绝不能靠"忘了删"泄漏到线上历史/截图里。
      const keepTicket = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
      if (!keepTicket) {
        const u = new URL(location.href);
        u.searchParams.delete("ticket");
        history.replaceState(null, "", u);
      }
      fetch("/api/portal-identity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
      })
        .then((r) => r.json())
        .then((j) => {
          if (cancelled || !j?.userName) return;
          sessionStorage.setItem(STORE_KEY, JSON.stringify(j));
          const nm = j.nickName || j.userName || "";
          setName(nm);
          try { window.dispatchEvent(new Event(PORTAL_IDENTITY_EVENT)); } catch { /* 老环境: 平台侧维持匿名 */ }
        })
        .catch(() => { /* 401(票过期/已用)或服务不可达: 保持匿名态即可 */ });
    } catch {
      /* 隐私模式等: 放弃身份, 不影响入会 */
    }
    return () => { cancelled = true; };
  }, []);

  return name;
}

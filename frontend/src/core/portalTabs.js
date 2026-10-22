// 门户「多标签」桥 —— 被 silan-portal 以 iframe 嵌入时，把「纪要详情」这类
// 菜单之外的业务页请求成门户顶栏的一个新标签（列表标签原地保留）。
//
// 接收端在门户 layout/components/FrameKeep.vue（__lmTab 协议，信封风格与本文件
// 的邻居 __lmMeetingState 一致）。三种动作：
//   open   列表页点进详情时发起 —— 门户在同一菜单下新开标签 + 独立 iframe；
//   close  详情页的「返回」发起 —— 门户关掉本 iframe 所在的标签并切回列表；
//   title  详情数据加载完成后发起 —— 把占位标题换成真实会议主题。
//
// open/close 都等门户一声 {action:"ack"} 回执（超时 400ms 视为没人认）。
// 没有回执机制的话，「门户没发版/第三方嵌壳」时点详情会**静默没反应** ——
// 两端发版有时序差，这是唯一会咬人的坑，宁可多这一跳。
import { IS_EMBEDDED } from "./embedMode.js";

const FLAG = "__lmTab";
const ACK_TIMEOUT_MS = 400;

/** 只有在门户 iframe 里才有意义；独立部署时全部方法都是 no-op */
export const PORTAL_TABS_ENABLED = (() => {
  try {
    return IS_EMBEDDED && window.parent !== window;
  } catch {
    return false;
  }
})();

/**
 * 发一条协议消息并等 ack。
 * @returns {Promise<boolean>} true = 门户已确认接管；false = 没人认（旧门户/非门户嵌壳/发送异常）
 */
function sendAwaitAck(payload) {
  if (!PORTAL_TABS_ENABLED) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (acked) => {
      if (done) return;
      done = true;
      window.removeEventListener("message", onAck);
      clearTimeout(timer);
      resolve(acked);
    };
    const onAck = (e) => {
      // 回执只认父窗口发来的这一种信封；内容无参数，无需再校验 origin
      if (e.source !== window.parent) return;
      if (e.data?.[FLAG] === 1 && e.data?.action === "ack") finish(true);
    };
    const timer = setTimeout(() => finish(false), ACK_TIMEOUT_MS);
    window.addEventListener("message", onAck);
    try {
      window.parent.postMessage({ [FLAG]: 1, ...payload }, "*");
    } catch {
      finish(false);
    }
  });
}

/** 不等回执的一次性上报（title：没人认也无所谓，本来就有占位标题兜着） */
function sendOneWay(payload) {
  if (!PORTAL_TABS_ENABLED) return;
  try {
    window.parent.postMessage({ [FLAG]: 1, ...payload }, "*");
  } catch {
    /* 增强体验的旁路上报，失败无所谓 */
  }
}

/** 请求门户把 path（子应用内部路由，如 /minutes/SL-x?tab=ask）开成新标签；title 先占位 */
export const openPortalTab = (path, title = "") => sendAwaitAck({ action: "open", path, title });

/** 请门户关闭「本 iframe 所在」的标签（详情返回）；回执与否由调用方决定怎么兜底 */
export const closePortalTab = () => sendAwaitAck({ action: "close" });

/** 把「本 iframe 所在」标签的标题换成真实会议主题（详情加载完成后调用） */
export const setPortalTabTitle = (title) => sendOneWay({ action: "title", title });

/**
 * 跳纪要详情的统一入口：门户里 = 新开标签（当前列表页原样留着）；
 * 门户没回执（旧版/非门户嵌壳）或独立部署 = 照常 SPA 跳转。
 * href 由调用点用 PLATFORM_PATHS.minute(code) 拼好传进来，
 * 这里不碰路径常量，避免两处定义漂移。
 */
export function gotoMinuteTab(navigate, href, title = "") {
  if (!PORTAL_TABS_ENABLED) {
    navigate(href);
    return;
  }
  openPortalTab(href, title).then((acked) => {
    if (!acked) navigate(href);
  });
}

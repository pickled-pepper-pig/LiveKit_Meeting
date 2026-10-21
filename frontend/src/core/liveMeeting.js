// 进行中会议的记忆 —— 救「误触门户刷新」的场景
//
// 嵌入门户开会时, 整页刷新(刷新按钮/F5)会把 iframe 连人带会话整个销毁: 刷新后落在
// 「发起 / 加入会议」的空白表单上, 会中同步进地址栏的 ?room=&invite= 随保活池
// (内存态)一起蒸发 —— 受限会议的受邀人就此丢掉入会凭证, 只能再找主持人要链接。
//
// 这里在入会瞬间把回房信息写进 sessionStorage: 刷新保留、关标签即焚, 恰好匹配
// "误触刷新要救、关掉标签不必救"的语义。「发起 / 加入会议」页读它, 给出"回到会议"
// 的一键入口(凭证原样带回, 不经手任何第三方)。
//
// 同时把会中/离会状态经 postMessage 告知父窗口, 门户据此在顶层挂 beforeunload ——
// 误触刷新/关标签时浏览器先弹一次确认(它拦不住"确认后刷新"本身, 只拦手滑;
// 兜底是上面这份 sessionStorage 记忆)。非嵌入态(window.parent === window)没有
// 可上报的父窗口, 防误触闸直接挂自己的 window 上 —— 「在新窗口打开」的会场同样受保护。

const STORE_KEY = "lm_live_meeting";
const REPORT_FLAG = "__lmMeetingState";

/** 进房时调用: 记住这场会, 并向父窗口(如有)宣告"我在会中" */
export function rememberLiveMeeting({ room, invite = "" }) {
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify({ room, invite }));
  } catch {
    /* 隐私模式等: 存不下就退化为无恢复能力, 不影响开会 */
  }
  report(true);
}

/** 离会时调用: 清记忆, 并向父窗口宣告"我已离会" */
export function forgetLiveMeeting() {
  try {
    sessionStorage.removeItem(STORE_KEY);
  } catch {
    /* 同上 */
  }
  report(false);
}

/** 「发起 / 加入会议」页挂载时读: 有就给"回到会议"的入口 */
export function readLiveMeeting() {
  try {
    const j = JSON.parse(sessionStorage.getItem(STORE_KEY) || "null");
    return j && j.room ? j : null;
  } catch {
    return null;
  }
}

let guardInstalled = false;
function beforeUnloadGuard(e) {
  // Chromium 认 returnValue 赋值(哪怕空串), preventDefault 兼容 Firefox
  e.preventDefault();
  e.returnValue = "";
}

function report(active) {
  const embedded = window.parent !== window;
  if (embedded) {
    // 房间号本就明晃晃躺在地址栏, 消息里没有敏感内容; 接收方(门户)按消息来源的
    // contentWindow 是否在池里做归属校验, 别的窗口冒充不进来。
    try {
      window.parent.postMessage({ [REPORT_FLAG]: 1, active }, "*");
    } catch {
      /* 上报只是体验增强, 失败无所谓 */
    }
    return;
  }
  // 顶层直开: 防误触闸挂自己的 window。⚠ 嵌入态别学这招 —— 跨源 iframe 的
  // beforeunload 在 Chromium 上不再触发顶层确认, 只有门户壳的顶层闸可靠。
  if (active && !guardInstalled) {
    window.addEventListener("beforeunload", beforeUnloadGuard);
    guardInstalled = true;
  } else if (!active && guardInstalled) {
    window.removeEventListener("beforeunload", beforeUnloadGuard);
    guardInstalled = false;
  }
}

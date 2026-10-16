// 旧链接兼容层 —— 必须在 BrowserRouter 创建**之前**改写地址栏
//
// 【为什么必须存在】过去几个月里, 主持人从会议内点「邀请」复制链接发给同事,
// 那些链接长这样:
//     https://<host>/?room=ab12cd34ef        (受邀进指定房间)
//     https://<host>/?identity=张三&room=…    (诊断/自动化: 跳过表单直达入会)
//     https://<host>/?name=张三               (门户 qiankun 嵌入时的用户名预填)
//     https://<host>/?ticket=xxxx             (门户发的一次性身份票)
// 平台占根之后 `/` 是工作台, 这些链接会被当成"打开平台", 邀请直接死掉 ——
// 而链接已经散在微信/邮件里, 没法回收。所以进 router 之前先按老口径认一遍地址。
//
// 【改写规则】
//   ?identity= 有 → /meeting      旧版 `new URLSearchParams(...).get("identity") ? "meeting" : "join"`
//                                 那一支的等价物: 直达会议室(参数不全时由 MeetingPage 退回开会页)。
//   ?room=     有 → /new-meeting  旧版停在那张入会卡片上确认名字与麦克风(🔒 房间已固定)。
//                                 卡片已删: 名字与服务端验签身份同源, 没有可确认的了, 于是落到
//                                 平台的「发起 / 加入会议」页 —— 它认这个 ?room=, 会把加入分段
//                                 回填好, 点一下按钮就进房。少一步 vs 多一步, 结果都是同一间房。
//   ?name=  单独有 → **不改写**   旧版用它回填卡片上的用户名。平台页的姓名一律取服务端验签
//                                 身份(见 MinutesContext), 这个参数已无处可落; 而它的来源是门户
//                                 qiankun 嵌入, 门户要的正是平台本身 —— 留在 `/` 就是工作台。
//                                 与 room 同时出现时按 room 改写, 名字那一栏由验签身份接管。
//   ?ticket= 单独有 → **不改写**  `/` 就是平台工作台, 票由 main.jsx 在挂载 React 之前
//                                 统一兑换(见 core/portalIdentity.js 文件头的时序说明)。
//        为什么这一条从"→ 入会卡片"改成"留在 /": 票的老用途只是"替入会卡片填个名字", 那是平台
//        出现之前的形态。现在门户把人发进来要的正是纪要平台, 落在开会表单上等于让人多走一次
//        「点击纪要平台」的中转; 而兑换本身与落在哪一页无关(/api/portal-identity 会写
//        HttpOnly 会话 Cookie lm_portal, 之后每个 /api/platform/* 请求自动带上)。
//        仍带 room/identity 时照旧改写: 那种链接的意图是开会, 不是看平台。
//   以上都没有   → 不改写        `/` 就是平台工作台(这是本次唯一的产品变化)。
//
// 【为什么用 replace 而不是 push】
//   1) push 会在浏览器历史里留下"原始旧链接"这一条。用户进会之后按后退, 会退回
//      `/?room=xxx`, 兼容层又把它改写一次 —— 表现为"后退没反应, 却重新连了一次会";
//      整条后退链会连环触发重连。
//   2) 旧链接本身不是一个"页面", 它只是同一页面的另一种写法。改写是纠正入口,
//      不该产生一次导航记录(与 SPA 时代 setView() 不留历史的行为等价)。
//   3) replace 之后地址栏就是规范的新式链接, 用户此时复制地址栏分享出去得到的是
//      新链接, 老链接只承担一次"过渡", 不会继续繁殖。
//
// 【实现取向】纯 URL 逻辑, 不依赖 React、不查路由表: 在 main.jsx 里于渲染前调用,
// 改写完成后 BrowserRouter 读到的就已经是新地址, 组件树里不会出现"先渲染工作台
// 再跳走"的闪动(那会白跑一次平台的字典与统计接口)。
import { PLATFORM_PATHS } from "../platform/routes.jsx";

/** 平台占根之前, 老地址的 pathname 只有 `/`(带前缀部署时按末尾段兜底) */
function isRootPath(pathname) {
  const p = String(pathname || "").replace(/\/+$/, "");
  return p === "" || p === "/" || p.endsWith("/index.html");
}

/**
 * 识别并改写旧链接。
 * @returns {{from:string,to:string}|null} 改写了什么(没改写返回 null)
 */
export function applyLegacyLinkCompat(href = window.location.href) {
  let url;
  try {
    url = new URL(href, window.location.origin);
  } catch {
    return null;
  }
  if (!isRootPath(url.pathname)) return null;

  const q = url.searchParams;
  const has = (k) => !!q.get(k);

  // 优先级照旧: identity 是"直达入会", room 是"进那间房"。
  // 只带 name/ticket 时**不改写** —— 落在平台工作台由 MinutesContext 就地兑票换身份。
  let to = "";
  if (has("identity")) to = PLATFORM_PATHS.meeting;
  else if (has("room")) to = PLATFORM_PATHS.newMeeting;
  if (!to) return null;

  // 参数原样带过去, 一个都不解释、不裁剪 —— 读取口径完全由目标页沿用旧版实现。
  // 刻意不删 ticket: 它必须留在 URL 上才能被 portalIdentity.js 兑换(兑换时才被抹掉)。
  const from = `${url.pathname}${url.search}`;
  url.pathname = to;
  url.search = q.toString() ? `?${q.toString()}` : "";
  const toHref = `${url.pathname}${url.search}${url.hash}`;

  try {
    // 见文件头"为什么 replace": 不留历史记录, 后退不会退回旧写法再次触发重连
    window.history.replaceState(null, "", toHref);
  } catch {
    return null; // 隐私模式等异常环境: 放弃改写, 让页面按平台工作台渲染
  }
  return { from, to: toHref };
}

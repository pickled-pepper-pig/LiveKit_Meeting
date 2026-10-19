// 是否处于「嵌入模式」: 被别的页面(门户)用 iframe 整页嵌进来。
//
// 这是「像发票审核那样逐页嵌入」的前提: 门户侧栏每个叶子各配一条 livekit 子路由
// (…/library、…/grants…) 作 iframe 地址, 若 livekit 仍带自己的侧栏, 就与门户双层导航冲突
// (门户侧 infra/migration/portal-invoice-menus.mjs 就是靠被嵌方支持 embed 参数才干净的)。
//
// 判据用 window.self !== window.top 而非只认查询参数: livekit 在门户里恒处于 iframe 中,
// 且站内 react-router 跳其它页时不会保留 ?embed= —— 用「是否在 iframe」判, 内部跳转后
// 依旧无壳, 不会跳一页就把侧栏又冒出来。?embed / ?embedded 再作显式兜底, 便于在本机
// 直接开着这个端口也能预览嵌入态(非 iframe 时想看无壳效果时手动带参)。
//
// 【为什么不用 ?ticket= 判「嵌入了门户」】票是身份凭证, 且生产环境会在 React 挂载前就被
// 抹出地址栏(见 core/portalIdentity.js) —— 拿它当判据, 症状是"首屏没这张卡, 刷新一次就有了"。
// 门户偶尔不带票/票过期时, 嵌入态还会整页长出侧栏, 比少一块内容严重得多。
//
// 模块级算一次即可: 顶层是否 iframe 在整段 SPA 生命周期内不会变。
export const IS_EMBEDDED = (() => {
  try {
    if (window.self !== window.top) return true;
  } catch {
    return true; // 跨源访问 window.top 抛 SecurityError 也说明在 iframe 里
  }
  const qs = new URLSearchParams(window.location.search);
  return qs.has("embed") || qs.has("embedded");
})();

export default IS_EMBEDDED;

// 平台外壳: 左侧导航 + 内容区(Outlet)
//
// 视觉照搬原型 v2: 原型的 body 只有 `aside.sidebar` + `main.main > div.view`,
// **没有任何全局页头** —— 标题、口径说明与「数据范围」切换器都长在各自页面的卡片里
// (见 components/ScopeChip.jsx 的注释)。所以这里不再补一个 pghd: 补了就会让
// 工作台/详情/授权这些原型本没有范围开关的页面凭空多出一个, 切了还没反应。
// 视觉照搬原型 v2 的 sidebar: 侧栏导航保持自绘(原型的 nav/nav-item 结构与深色底),
// 但**所有交互控件一律用 antd** —— 下拉、日期、输入、勾选、按钮、分页、页签、弹层
// 都不再手搓, 由 antdTheme.js 把 antd 的外观压回原型的令牌(主色 #1650e6、圆角 7px、
// 控件高 32、正文 13px)。这条边界是刻意划的: 交互件(键盘/焦点/Portal/无障碍)是 antd
// 明显做得比我们手搓好的部分, 而信息展示件(pill / 标签 / 卡片 / KPI)是原型的辨识度本身。
import React, { useMemo } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { MinutesProvider, useMinutes } from "./MinutesContext.jsx";
import Icon from "./icons.jsx";
import { NAV, PLATFORM_PATHS, resolvePageMeta } from "./routes.jsx";
import { version as APP_VERSION } from "../../version.json";
import "./platform.css";

/**
 * 按角色收敛侧栏: 隐藏 adminOnly 项, 并且**连带丢掉因此变空的分组标题**。
 * 留一个下面什么都没有的"数据洞察"小标题, 看起来像是页面坏了没渲染出来 ——
 * 而实际原因(你不是管理员)在别处没人会想到去看。
 */
function visibleNav(isAdmin) {
  const out = [];
  let pendingGrp = null;
  for (const n of NAV) {
    if (n.g) {
      pendingGrp = n;
      continue;
    }
    if (n.adminOnly && !isAdmin) continue;
    // 功能整体未开放(见 routes.jsx 的 AI_SEARCH_ENABLED): 与 adminOnly 不同, 它不看身份,
    // 对谁都不出这一项。空分组由上面的 pendingGrp 逻辑连带丢掉, 不会留下孤立标题。
    if (n.off) continue;
    if (pendingGrp) {
      out.push(pendingGrp);
      pendingGrp = null;
    }
    out.push(n);
  }
  return out;
}

/**
 * 是否处于「嵌入模式」: 被别的页面(门户)用 iframe 整页嵌进来时, 只渲染内容区、不画自己的侧栏。
 *
 * 这是「像发票审核那样逐页嵌入」的前提: 门户侧栏每个叶子各配一条 livekit 子路由
 * (…/library、…/grants…) 作 iframe 地址, 若 livekit 仍带自己的侧栏, 就与门户双层导航冲突
 * (门户侧 infra/migration/portal-invoice-menus.mjs 就是靠被嵌方支持 embed 参数才干净的)。
 *
 * 判据用 window.self !== window.top 而非只认查询参数: livekit 在门户里恒处于 iframe 中,
 * 且站内 react-router 跳其它页时不会保留 ?embed= —— 用「是否在 iframe」判, 内部跳转后
 * 依旧无壳, 不会跳一页就把侧栏又冒出来。?embed / ?embedded 再作显式兜底, 便于在本机
 * 直接开着这个端口也能预览嵌入态(非 iframe 时想看无壳效果时手动带参)。
 * 模块级算一次即可: 顶层是否 iframe 在整段 SPA 生命周期内不会变。
 */
const IS_EMBEDDED = (() => {
  try {
    if (window.self !== window.top) return true;
  } catch {
    return true; // 跨源访问 window.top 抛 SecurityError 也说明在 iframe 里
  }
  const qs = new URLSearchParams(window.location.search);
  return qs.has("embed") || qs.has("embedded");
})();

function Sidebar({ navCounts }) {
  const { isAdmin } = useMinutes();
  const items = useMemo(() => visibleNav(isAdmin), [isAdmin]);
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="logo">SL</div>
        <div>
          <div className="tt">会议纪要平台</div>
          <div className="st">SILAN · MINUTES</div>
        </div>
      </div>
      <nav className="nav">
        {items.map((n, i) =>
          n.g ? (
            <div key={`g${i}`} className="nav-grp">{n.g}</div>
          ) : (
            <NavLink
              key={n.key}
              to={n.path}
              end={n.path === PLATFORM_PATHS.dashboard}
              className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}
            >
              <Icon name={n.icon} />
              <span>{n.label}</span>
              {/* 计数是可选 prop: 后续页面把服务端算好的未读数接进来, 没数据时整块不渲染 */}
              {navCounts?.[n.key] ? (
                <span className={`cnt${navCounts.hot?.includes(n.key) ? " hot" : ""}`}>{navCounts[n.key]}</span>
              ) : null}
            </NavLink>
          ),
        )}
      </nav>
      <div className="side-foot">
        <MeChip />
        <span title="当前前端构建版本">v{APP_VERSION}</span>
      </div>
    </aside>
  );
}

/**
 * 侧栏底部的当前身份(原型这里是 `select#meSwitch` 演示身份切换器)。
 * 嵌入门户后身份由 SSO 注入, 没有"换个身份看看"这回事, 所以这块只做显示:
 * 显示的是服务端验签出来的身份 —— 门户 Cookie 与入会令牌都没有时就是空, 此时明说
 * "未登录(匿名)"而不是回退到 localStorage 里的旧名字: 让人以为自己已登录、
 * 然后奇怪"为什么什么都看不到", 比直说没身份更难排查。
 * 保留原型的"身份可见"这一件事, 但位置仍留在侧栏底部(与原型同位)。
 */
function MeChip() {
  const { identity, role, meError, reloadMe } = useMinutes();
  const named = identity && identity !== "匿名";
  return (
    <span
      className="me-chip"
      title={named
        ? `当前身份：${identity}${role === "admin" ? "（管理员）" : ""}`
        : `未识别到身份${meError ? `（${meError}）` : ""}：可在入会页填写名字，或从门户登录进入`}
    >
      <Icon name="people" />
      {named ? identity : "未登录（匿名）"}
      {role === "admin" ? <span className="rchip admin">管理员</span> : null}
      {!named ? (
        <button type="button" className="me-retry" onClick={reloadMe} title="重新向服务端确认身份">
          重试
        </button>
      ) : null}
    </span>
  );
}

function ShellInner({ navCounts }) {
  const { pathname } = useLocation();
  const meta = resolvePageMeta(pathname);
  return (
    // .plf = 设计令牌 + 全部原型类的作用域; .plf-app = 只有应用外层才有的整屏承载
    // (display:flex / height:100vh)。分开写是因为 .plf 还会被挂到 antd 弹层上,
    // 详见 platform.css 的「设计令牌」段。
    // .plf-embed = 嵌入态标记: 不出侧栏。main 本就是 flex:1、侧栏是 flex:0 0 228px,
    // 去掉侧栏后 main 自动铺满整屏, 无需额外样式规则; 这个类只是给后续嵌入态微调留个钩子。
    <div className={`plf plf-app${IS_EMBEDDED ? " plf-embed" : ""}`}>
      {!IS_EMBEDDED && <Sidebar navCounts={navCounts} />}
      {/* main-light 与下面的 view-light 是同一个开关的两半: 亮底极光画在 .main 上
          (它是 overflow:hidden 的裁切框), 居中布局画在 .view 上(它是滚动容器)。
          只挂 .view 会让光斑的位移溢出算进滚动区, 详见 platform.css 的「亮底极光」段。 */}
      <main className={`main${meta.light ? " main-light" : ""}`}>
        {/* 无全局页头(见文件头注释): 页面标题与口径说明由各页自己的卡片渲染 */}
        {/* fill: AI 检索页要撑满可视区(聊天流 + 贴底输入卡), 见 routes.jsx 的 PAGE_TITLE
            light: 发起会议页亮底 + 表单居中, 同上 */}
        <div className={`view${meta.fill ? " fill" : ""}${meta.light ? " view-light" : ""}`}>
          <Outlet />
        </div>
      </main>
    </div>
  );
}

/**
 * @param {{navCounts?: Record<string, number|undefined>, }} [props]
 *   navCounts: 侧栏未读计数(如 { grants: 3, hot: ['grants'] })。刻意留成外部注入 ——
 *   计数口径属于各业务页的事, 外壳不该为了拿数字去调接口。
 */
export default function PlatformShell({ navCounts }) {
  // 主题(PLATFORM_ANTD_THEME)在 App.jsx 的全局 ConfigProvider 上定, 这里不再包一层:
  // 平台的 toast 由那一层的 <App> holder 渲染, 主题只包在本壳外面会让提示条退回默认蓝。
  // 详见 App.jsx 与 antdTheme.js 的注释。
  return (
    <MinutesProvider>
      <ShellInner navCounts={navCounts} />
    </MinutesProvider>
  );
}

// 平台路由表 —— 路径字符串只在这里出现一次
//
// 为什么集中定义: 侧栏、KPI 卡跳转、面包屑、旧地址重定向都要引用路径。各处手写的
// 话, 改一个路径就得全仓搜索, 而"跳错页"这种 bug 往往要到点下去才发现。
// 需要带参数时用 PLATFORM_PATHS.xxx 拼, 不要复制字面量。
import React from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import PlatformShell from "./PlatformShell.jsx";
import DashboardPage from "./pages/DashboardPage.jsx";
import LibraryPage from "./pages/LibraryPage.jsx";
import NewMeetingPage from "./pages/NewMeetingPage.jsx";
import MinuteDetailPage from "./pages/MinuteDetailPage.jsx";
import AiSearchPage from "./pages/AiSearchPage.jsx";
import GroupOverviewPage from "./pages/GroupOverviewPage.jsx";
import GrantsPage from "./pages/GrantsPage.jsx";
import MeetingPage from "../meeting/MeetingPage.jsx";

/**
 * AI 跨纪要检索暂未开放。关掉的是**入口**，不是实现：AiSearchPage、aiAsk 深链、后端的
 * 检索问答接口都原样留着，恢复时只改这一个布尔即可。
 *
 * 之所以做成一处而不是各页各自 if: 这个功能有三个门(侧栏导航、/ai 路由、纪要详情页
 * 问答页签里的提问框)。只藏侧栏的话，从详情页点「提问」还是会落到一个侧栏里查无此页
 * 的页面，用户会以为是自己点错了。
 */
export const AI_SEARCH_ENABLED = false;

export const PLATFORM_PATHS = {
  /** 工作台(平台首页) */
  dashboard: "/",
  /** 纪要管理库: ?tab=host|req 与 ?scope= 由列表页自己解析 */
  library: "/library",
  /** 纪要详情前缀; 跳某一篇用 minute(code) */
  minutes: "/minutes",
  minute: (code) => `/minutes/${encodeURIComponent(code)}`,
  /** AI 跨纪要检索 */
  ai: "/ai",
  /**
   * 带着"聚焦某几篇"进检索页(原型 AI_FOCUS 的等价物)。详情页操作列的「提问」、
   * 检索命中行的「针对此篇提问」都走这里, 而不是各页自己拼 ?codes= —— 参数名一旦
   * 在两处写歪, 症状是"从详情页点提问, 结果它答全库", 谁也看不出是拼接错了。
   * @param {string|string[]} codes 档案号(可多篇)
   * @param {string} [q] 顺带问出口的问题(空则只带聚焦态, 等用户自己输入)
   */
  aiAsk: (codes, q = "") => {
    const list = (Array.isArray(codes) ? codes : [codes]).map((c) => String(c ?? "").trim()).filter(Boolean);
    const s = new URLSearchParams();
    if (list.length) s.set("codes", list.join(","));
    if (q) s.set("q", q);
    const tail = s.toString();
    return `${PLATFORM_PATHS.ai}${tail ? `?${tail}` : ""}`;
  },
  /** 集团概览(全库口径的数据洞察, 仅管理员可见) */
  overview: "/overview",
  /** 查阅授权: ?tab=todo|mine|done */
  grants: "/grants",
  /**
   * 发起/加入会议页: 平台外壳内的独立路由, 取代了早期的弹窗形态与旧入会卡片。
   * 一页两件事(卡上方两颗圆钮切换), 刻意没有再拆一条「加入会议」导航: 两者都是填完就走的动作,
   * 而名字与服务端验签身份同源, 不再需要一张卡片让人手敲一遍。
   * 建档成功后由页面自己跳 /meeting?room=<会议编号>&identity=<验签身份> 直接进房;
   * 加入同理 —— 会议编号先在服务端换成房间号与入会凭证, 再带着验签身份进房。
   * 邀请链接(?room=&invite=)与旧入会卡片地址都由本页承接(见 core/legacyLinkCompat.js)。
   */
  newMeeting: "/new-meeting",
  /** 现有开会界面(全屏, 不套平台侧栏) */
  meeting: "/meeting",
};

/**
 * 侧栏(原型第 999-1009 行的 NAV, 分组语义基本原样保留; g=分组标题)
 * 与原型的两处出入:
 *   1) 「发起会议」也成了一条普通导航项。原型把它做成了侧栏顶部那颗渐变大按钮(.side-new),
 *      但建档早已升格为独立路由页, 一个"页"配一颗专属按钮反而让它看起来不像导航目的地
 *      —— 现在与工作台同款式, 高亮/进场都由 NavLink 统一管。
 *   2) 它单独占一组「会议」, 不再挤在「纪要中心」里(理由见该项上方注释)。
 * adminOnly: 该模块的分母是"当前范围的全库", 普通成员看不到 —— 隐藏由服务端算好的
 * isAdmin 决定(见 MinutesContext), 不在这里按名字猜角色。(集团概览曾用此标记, 2026-10
 * 起对全员开放, 标记暂无使用者; visibleNav 的分支保留以便再收紧。)
 * memberOnly: 反向标记 —— 仅普通成员可见, 管理员隐藏。「发起 / 加入会议」用它: 超管是
 * 治理身份, 不下场开会(服务端在建档/换票两道闸同步拒绝, 见 token-service)。
 * 空分组由 PlatformShell 的 visibleNav 连带丢掉, 所以这里可以放心按语义分组。
 */
export const NAV = [
  // 纪要中心在最前: 默认落地页(工作台 `/`)就落在这一组里, 侧栏第一组与进来看到的那一页
  // 对齐 —— 第一组空着不亮、亮的是下面某一组, 会让人以为自己是"从别处进来的"。
  { g: "纪要中心" },
  { key: "dashboard", label: "工作台", icon: "dash", path: PLATFORM_PATHS.dashboard },
  { key: "library", label: "纪要管理库", icon: "lib", path: PLATFORM_PATHS.library },
  { g: "会议" },
  // 「去开会」是个动作, 「看纪要」是另一件事, 所以各自一组; 它排在查阅之后, 因为绝大多数
  // 人进来是查纪要, 发起会议是少数时刻。
  // 这一项管两个方向(页内圆钮切换: 发起新会议 / 加入会议), 所以标签必须同时说出口 ——
  // 只写「发起会议」时, 受邀来开会的人在侧栏里找不到自己那扇门, 只能等主持人发链接。
  { key: "newMeeting", label: "发起 / 加入会议", icon: "cam", path: PLATFORM_PATHS.newMeeting, memberOnly: true },
  { g: "智能检索" },
  // off = 暂未开放(见文件上方 AI_SEARCH_ENABLED)。留着这一项而不是删掉, 是为了让分组
  // 语义与原型对齐: 恢复时只翻开关, 不用回来补导航定义和上面的组标题。
  { key: "ai", label: "AI 跨纪要检索", icon: "ai", path: PLATFORM_PATHS.ai, off: !AI_SEARCH_ENABLED },
  { g: "数据洞察" },
  { key: "overview", label: "集团概览", icon: "chart", path: PLATFORM_PATHS.overview },
  { g: "权限与协作" },
  { key: "grants", label: "查阅授权", icon: "key", path: PLATFORM_PATHS.grants },
];

/** 页头标题; key = NAV 的 key, 详情页另由 resolvePageMeta 兜住 */
const PAGE_TITLE = {
  dashboard: { title: "工作台", sub: "只看与你相关的会议与待办" },
  library: { title: "纪要管理库", sub: "全量纪要的检索、筛选与逐篇权限" },
  // fill: 该页要撑满可视区(聊天式布局, 输入卡贴底)—— 由 PlatformShell 给 .view 加 fill
  ai: { title: "AI 跨纪要检索", sub: "召回集只包含你有权读正文的纪要", fill: true },
  overview: { title: "集团概览", sub: "当前范围的全库口径统计" },
  grants: { title: "查阅授权", sub: "谁申请读什么、谁批的、什么时候失效" },
  // light: 这一页走"亮底极光 + 卡片居中"那套(PlatformShell 据此给 .main 挂 main-light、
  // 给 .view 挂 view-light, 样式见 platform.css 的「亮底极光」段与 peripherals.css 的 nm-*)。
  // 建档是一屏填完就走的表单, 不是要长期盯的列表/看板, 原型那套灰底衬白卡对它没意义,
  // 反而让表单看起来像嵌在后台里 —— 只有这一页开, 其余 6 页维持原型配色。
  newMeeting: { title: "发起 / 加入会议", sub: "新建一场并登记归属，或凭会议编号加入已开场的会议", light: true },
  minutes: { title: "纪要详情", sub: "" },
};

/** 由 pathname 反推页头元信息(详情页没有独立 NAV 项) */
export function resolvePageMeta(pathname) {
  const hit = NAV.find((n) => n.path && (n.path === "/" ? pathname === "/" : pathname.startsWith(n.path)));
  if (hit) return PAGE_TITLE[hit.key] || { title: hit.label, sub: "" };
  if (pathname.startsWith(PLATFORM_PATHS.minutes)) return PAGE_TITLE.minutes;
  return { title: "会议纪要平台", sub: "" };
}

/**
 * `/join` 的旧址跳转: 查询参数必须原样带过去。
 * 用 Navigate 的字符串 to 拼 search, 而不是写死目标 —— 参数在这里被裁掉,
 * 症状是"点邀请链接进来, 会议编号是空的", 而链接本身看着完全正常。
 */
function LegacyJoinRedirect() {
  const { search } = useLocation();
  return <Navigate to={`${PLATFORM_PATHS.newMeeting}${search}`} replace />;
}

export function AppRoutes() {
  return (
    <Routes>
      {/* 平台外壳: 侧栏 + 页头 + Outlet, 只包住平台这几页 */}
      <Route element={<PlatformShell />}>
        <Route path={PLATFORM_PATHS.dashboard} element={<DashboardPage />} />
        <Route path={PLATFORM_PATHS.library} element={<LibraryPage />} />
        <Route path={`${PLATFORM_PATHS.minutes}/:code`} element={<MinuteDetailPage />} />
        {/* 未开放时 /ai 直接退回工作台(而不是留一条"能敲地址进去"的暗道): 侧栏已经没有
            这一项, 让人从 URL 摸进去只会看到一个导航里查无此页的孤立页面。 */}
        <Route
          path={PLATFORM_PATHS.ai}
          element={AI_SEARCH_ENABLED ? <AiSearchPage /> : <Navigate to={PLATFORM_PATHS.dashboard} replace />}
        />
        <Route path={PLATFORM_PATHS.overview} element={<GroupOverviewPage />} />
        <Route path={PLATFORM_PATHS.grants} element={<GrantsPage />} />
        <Route path={PLATFORM_PATHS.newMeeting} element={<NewMeetingPage />} />
      </Route>

      {/* 开会: 全屏渲染, 绝不能套侧栏(会破坏 LiveKit 舞台的 100vh 布局) */}
      <Route path={PLATFORM_PATHS.meeting} element={<MeetingPage />} />

      {/* 旧地址兼容: `/history` 与 `/history-legacy` 曾经是「历史会议」抽屉, 归管理库;
          `/join` 那张入会卡片已删, 但散在微信/邮件里的 ?room=&invite= 链接仍会被点到 ——
          原样带着查询参数改投「发起 / 加入会议」页, 由它回填加入分段(参数一丢就得重新要链接)。
          审计日志(/audit-legacy)没有外部链接, 交给下面的兜底。 */}
      <Route path="/history" element={<Navigate to={PLATFORM_PATHS.library} replace />} />
      <Route path="/history-legacy" element={<Navigate to={PLATFORM_PATHS.library} replace />} />
      <Route path="/join" element={<LegacyJoinRedirect />} />

      {/* 兜底: 手打错了不白屏, 回工作台(比 404 页有用, 因为平台只有这几页) */}
      <Route path="*" element={<Navigate to={PLATFORM_PATHS.dashboard} replace />} />
    </Routes>
  );
}

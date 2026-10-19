// 平台的 antd 主题: 把 antd 的外观压回原型 v2 的设计令牌(见 platform.css 顶部 .plf 变量)
//
// 为什么走 token 而不是覆写 CSS: antd 的下拉面板、日期面板、Modal 弹层都渲染在
// document.body 下, 在 `.plf` 作用域**之外** —— platform.css 里那些 `.plf .ant-xxx`
// 规则根本选不到它们(这正是 ConfirmModal 要给 Modal 传 className="plf" 的原因)。
// 而 theme 是顺着 React context 走的, 弹层 portal 到哪儿都生效, 所以尺寸/圆角/配色
// 一律在这里定, CSS 只补 token 表达不了的零星几项(见 platform.css 的「antd 弹层」段)。
//
// 挂在全局 ConfigProvider(App.jsx)上, 不只包平台子树: antd 的 toast 由那一层的 <App>
// holder 渲染, 主题若只包在 PlatformShell 外面, 平台右上角的提示条会退回 antd 默认蓝。
// 这样做不会污染会议室 —— 会议室/入会页没有引入任何 antd 组件, 那套深色 UI 是自绘的。
const FONT = "'MiSans', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";

export const PLATFORM_ANTD_THEME = {
  token: {
    fontFamily: FONT,
    // 原型正文 13.5px、控件 13px —— antd 默认 14px 在密集表格与筛选条里明显偏大
    fontSize: 13,
    fontSizeSM: 12,
    borderRadius: 7,        // .btn / .inp 的圆角
    borderRadiusSM: 5,
    borderRadiusLG: 10,     // .card 的 --r
    controlHeight: 32,      // .inp/.btn 的 height:32
    // 原型 `.btn-sm` 是 height:27(实测 27), 不是 antd 紧凑档默认的 24/26。这条同时被
    // size="small" 的 Button 取用 —— 之前定成 26, 卡片头那一排(设为涉密/修订/重新生成/
    // 撤销授权)整体比原型矮 1px、还配着 13px 字号, 看着就是"另一套按钮"。
    controlHeightSM: 27,
    controlHeightLG: 38,

    colorPrimary: "#1650e6",   // --pri
    colorLink: "#1650e6",
    colorInfo: "#1650e6",
    colorText: "#151b2b",      // --t1
    colorTextSecondary: "#5a6478",
    colorTextTertiary: "#8d97a8",
    colorTextQuaternary: "#a8b1c2",
    colorBorder: "#e3e8f0",    // --line
    colorBorderSecondary: "#eef1f6", // --line-2
    colorSplit: "#e3e8f0",     // 页签条/分隔线画的都是 --line, 不是 antd 默认的 6% 黑
    colorBgLayout: "#f5f5f5",  // --bg（全站统一页面外底; 与 --line-2 刻意不同值, 见 platform.css 令牌注释）
    colorFillSecondary: "#f7f9fc", // --panel-2

    wireframe: false,
  },
  components: {
    // size="small" 的按钮按原型 `.btn-sm` 校直: height 27(见上面 controlHeightSM)、
    // font-size 12.3、圆角 7(与 `.btn` 同; antd 默认取 borderRadiusSM=5, 实测比我们
    // 全局的 7 小一号, 一排按钮的圆角就跟卡片头其它药丸对不齐)。
    Button: {
      fontWeight: 500,
      defaultBorderColor: "#e3e8f0",
      defaultHoverBorderColor: "#c9d3e4",
      contentFontSizeSM: 12.3,
      borderRadiusSM: 7,
    },
    Modal: { contentBg: "#ffffff", headerBg: "#ffffff", titleFontSize: 15 },
    Select: { optionHeight: 28 },
    // 原型的页签条是 `.tabs > .tab`: 每个页签自带 14px 左右内衬、彼此只隔 2px,
    // 下划线(.ant-tabs-ink-bar)因此横跨"文字+内衬"整块。antd 默认是"文字宽度贴底、
    // 之间隔 32px", 看着就像另一套组件 —— 这三条 token 就是把它按回原型。
    // 注意 horizontalMargin 是**整条页签条**的外边距(默认 0 0 16px 0), 不是页签间距,
    // 上一轮把它当成间距填了 "0 22px 0 0", 结果是页签条右侧凭空缩进 22px。
    Tabs: {
      horizontalItemPadding: "10px 14px",
      horizontalItemGutter: 2,
      horizontalMargin: "0 0 0 0",
      itemColor: "#5a6478",       // --t2 (antd 默认 colorText, 比原型深一档)
      itemHoverColor: "#151b2b",  // --t1
      itemSelectedColor: "#1650e6",
      inkBarColor: "#1650e6",
    },
    // 分页条(管理库脚部): 原型 1393 行每枚页码都是 `.btn.btn-sm`, 实测 27 高 —— 所以
    // itemSizeSM 取 27 与上面 controlHeightSM 同档, 页码和卡片头那排按钮才是一样高。
    // 页码的字号/字重只能靠 CSS 钉(见 platform.css 的分频段), 这里不再放 itemFontSize。
    // ⚠️ 改了 itemActiveBg 必须同时改 itemActiveColor / itemActiveColorHover: antd 这两个
    // 默认都是 colorPrimary, 于是"当前页"变成蓝底上写蓝字 —— 实测页码 1 直接看不见。
    Pagination: {
      itemSize: 28,
      itemSizeSM: 27,
      itemActiveBg: "#1650e6",
      itemActiveColor: "#ffffff",
      itemActiveColorHover: "#ffffff",
    },
    DatePicker: { cellHoverBg: "#edf2ff" },
    Input: { paddingBlockSM: 2 },
  },
};

/**
 * 传给每个"会 portal 到 body"的控件(popupClassName / rootClassName / wrapClassName)。
 * platform.css 里的 `.plf-pop …` 段靠它命中 —— 那些是 token 表达不了的:
 * 下拉项的行高与内边距、日期面板的字号密度。
 */
export const POPUP_CLASS = "plf-pop";

// livekit_meeting - 应用根(路由宿主)
//
// 原来的 App 是一个 view state 机(join | meeting | history | audit), 现在整个换成
// 前端路由: `/` 是「会议纪要平台」工作台, 开会/入会退到 /meeting 与 /join 两条全屏路由,
// 历史与审计作为 /history-legacy、/audit-legacy 暂留(平台详情页补齐后退役)。
// 路由表与旧链接兼容口径分别在同目录的 platform/routes.jsx 与 core/legacyLinkCompat.js。
//
// 本组件只做三件全局性的事, 任何一件挪到页面里都会出问题:
//   1) ConfigProvider —— 把 antd 的文案钉成中文, 并把主题定成平台原型的那套令牌。
//      locale: DatePicker/Pagination 的内置文案默认是英文, 而平台是纯中文界面, 混排会被
//      当成"没做完"。
//      theme 放全局而不是只包 PlatformShell: antd 的 message/notification 由下面的
//      <AntdApp> holder 渲染, 那个 holder 在本层、在平台 ConfigProvider **之外**,
//      主题只包在 PlatformShell 里会让平台右上角的提示条退回 antd 默认蓝 —— 一整屏
//      #1650e6 的界面里飘一条 #1677ff, 正是这轮"全部换 antd"要消掉的不一致。
//      放全局是安全的: 会议室/入会页没有一个 antd 组件(深色那套 UI 自绘), context 漏过去
//      也无从落地; 唯一的共享产物就是这条 message holder。
//   2) antd 的 <App> —— 提供 message/modal 的上下文 holder。React 19 下用 antd 静态方法
//      (message.error(...)) 会另起一个渲染根: 既拿不到这里的 locale/主题, 控制台也告警。
//      component={false} 是刻意的: <App> 默认会插一个 .ant-app <div>, 而会议室和入会卡片
//      都按"根容器的直接子元素 + 100vh"排布, 多一层 div 就得重写高度链路, 不值当。
//   3) MessageBinder —— 把上下文里的 message 实例接到 platform/toast.js 的模块变量上,
//      好让 api.js 这类非组件代码也能弹提示(见该文件注释)。
//
// 识别模型/AI转写 在会议室内控制(会议级同步); 审计面向运维/合规, 需要独立的只读口令
// (见 core/api/audit.js); 这两处门槛都在原来所在的位置, 没有因为路由化而放宽。
import React from "react";
import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { AppRoutes } from "./platform/routes.jsx";
import { MessageBinder } from "./platform/toast.jsx";
import { PLATFORM_ANTD_THEME } from "./platform/antdTheme.js";

export default function App() {
  return (
    <ConfigProvider locale={zhCN} theme={PLATFORM_ANTD_THEME}>
      <AntdApp component={false}>
        <MessageBinder />
        <AppRoutes />
      </AntdApp>
    </ConfigProvider>
  );
}

// 平台提示(toast)—— 把 antd 的 message 实例从组件树里"接"出来
//
// 为什么不直接 `import { message } from 'antd'` 调静态方法:
//   1) 静态方法在 React 19 下走的是独立渲染根, 拿不到 ConfigProvider 的 locale/主题,
//      antd 自己也会在控制台警告;
//   2) 它挂在 document.body 上, 与本应用的样式彻底脱钩。
// 所以 main.jsx 里用 <App> 包住整棵树(即 antd 说的 message holder), 这里把
// App.useApp() 得到的实例存进模块变量, 供 api 回调这类非组件代码使用。
import React, { useEffect } from "react";
import { App } from "antd";

let bound = null;

/** 挂在 <App> 下的一次性桥接组件(渲染 nothing) */
export function MessageBinder() {
  const { message } = App.useApp();
  useEffect(() => {
    bound = message;
    return () => {
      // 只在被同一个 App 重新挂载时清理; 卸载即失绑定, 调用方因此要容忍 undefined(见下)
      if (bound === message) bound = null;
    };
  }, [message]);
  return null;
}

/**
 * 三个方法在 holder 未就绪(理论上只在极早期)时静默丢弃 —— 提示失败不该把业务流程带崩。
 * 会议界面另有一套 core/ui/message.jsx(深色、与会议室同风格), 两者刻意不合并:
 * 平台的浅色 antd 提示出现在会议室里会像另一个产品的弹窗。
 */
export const toast = {
  success: (text) => bound?.success(text),
  error: (text) => bound?.error(text),
  warn: (text) => bound?.warning(text),
  info: (text) => bound?.info(text),
};

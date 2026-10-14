import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "@livekit/components-styles";
import App from "./App.jsx";
import { applyLegacyLinkCompat } from "./core/legacyLinkCompat.js";
import "./index.css";

// 旧邀请链接(?room= / ?identity= / ?name= / ?ticket=)改写 —— 必须发生在 BrowserRouter
// 被创建之前。react-router 在构造时读一次 window.location 作为初始 entry, 之后再改地址栏
// 它并不会重新匹配; 若把兼容层写成组件里的 <Navigate>, 路由器会先按 `/` 命中工作台,
// 白跑一轮平台的字典与统计接口再跳走, 用户看到的就是"闪一下工作台才进会"。
// 具体识别口径与"为什么必须 replace"写在 core/legacyLinkCompat.js 文件头。
applyLegacyLinkCompat();

// 注意: 不使用 StrictMode —— 进房 effect 包含 getUserMedia/连接 LiveKit/启动链路A 等
// 重副作用, StrictMode 的 dev 双挂载会重复请求麦克风与重复连接, 造成进房不稳定。
// (门户票的一次性消费也靠这个前提兜底, 见 core/portalIdentity.js)
ReactDOM.createRoot(document.getElementById("root")).render(
  <BrowserRouter>
    <App />
  </BrowserRouter>
);

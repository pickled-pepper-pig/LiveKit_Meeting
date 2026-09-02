import React from "react";
import ReactDOM from "react-dom/client";
import "@livekit/components-styles";
import App from "./App.jsx";
import "./index.css";

// 注意: 不使用 StrictMode —— 进房 effect 包含 getUserMedia/连接 LiveKit/启动链路A 等
// 重副作用, StrictMode 的 dev 双挂载会重复请求麦克风与重复连接, 造成进房不稳定。
ReactDOM.createRoot(document.getElementById("root")).render(
  <App />
);

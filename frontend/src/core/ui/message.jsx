// 轻量全局 message 提示(antd 风格)。
//
// 用法(任意组件/模块直接调用, 不依赖 React 树):
//   import { message } from "../../core/ui/message.jsx";
//   message.success("已删除 20 场会议");
//   message.error("删除失败: xxx");
//   message.warn("...");
//
// 实现: 独立 createRoot 挂到 <body> 下的专属容器(与 antd 的 message 同思路),
// 所以调用方无需渲染 <MessageHost/>。默认右上角浮层, 3s 后自动淡出。
import React from "react";
import { createRoot } from "react-dom/client";

const DURATION = 3000;
let root = null;
let hostEl = null;
let idSeq = 0;
const items = new Map(); // id -> { type, text }

function ensureHost() {
  if (root) return;
  hostEl = document.createElement("div");
  hostEl.className = "app-message-host";
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
}

function render() {
  ensureHost();
  const list = [...items.values()];
  root.render(
  <div className="app-message-stack">
    {list.map((m) => (
      <div key={m.id} className={`app-message app-message-${m.type}`}>
        <span className="app-message-icon" aria-hidden="true">
          {m.type === "success" ? "✓" : m.type === "error" ? "✕" : "!"}
        </span>
        <span className="app-message-text">{m.text}</span>
      </div>
    ))}
  </div>
 );
}

function push(type, text) {
  const id = ++idSeq;
  items.set(id, { id, type, text });
  render();
  setTimeout(() => {
  items.delete(id);
  render();
 }, DURATION);
}

export const message = {
  success: (text) => push("success", text),
  error: (text) => push("error", text),
  warn: (text) => push("warn", text),
};

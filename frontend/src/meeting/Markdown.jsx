// 会议总结 Markdown 渲染(轻量) —— 会中问答面板与历史会议页共用。
//
// 为什么自己写而不引 react-markdown: 这里只需要四种语法(### 标题 / - 列表 /
// - [ ] 待办 / **加粗**), 而 LLM 的输出恰好就按这套约定生成。引一个完整解析器
// 换来的是用不上的能力与一份供应链面积。
//
// 之所以从 MeetingRoom.jsx 抽出来: 历史会议页的「问答」Tab 要渲染同一份 Markdown
// 原文。留在那边的话, 历史页只能整模块 import —— 连带把 LiveKit SDK 拉进历史页的
// 首屏 bundle, 只为了一个纯函数组件。
//
// 安全: 先转义 HTML 再注入, 因此模型输出里的 <script> 只会显示成字面量。
import React from "react";

function mdInline(s) {
  const esc = s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return esc.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

export default function Markdown({ md }) {
  const lines = (md || "").split("\n");
  const blocks = [];
  let list = [];
  let key = 0;
  const flush = () => {
    if (!list.length) return;
    blocks.push(
      <ul className="qa-ul" key={key++}>
        {list.map((item, i) => (
          <li
            key={i}
            className={
              /^\[[xX]\]/.test(item)
                ? "qa-li checked"
                : /^\[[ ]\]/.test(item)
                  ? "qa-li todo"
                  : "qa-li"
            }
            dangerouslySetInnerHTML={{ __html: mdInline(item.replace(/^\[[xX ]\]\s*/, "")) }}
          />
        ))}
      </ul>
    );
    list = [];
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.startsWith("### ")) {
      flush();
      blocks.push(<h4 className="qa-h" key={key++}>{line.slice(4)}</h4>);
    } else if (/^- (\[[xX ]\]\s*)?/.test(line)) {
      list.push(line.slice(2));
    } else if (line === "") {
      flush();
    } else {
      flush();
      blocks.push(<p className="qa-p" key={key++} dangerouslySetInnerHTML={{ __html: mdInline(line) }} />);
    }
  }
  flush();
  return <div className="qa-md">{blocks}</div>;
}

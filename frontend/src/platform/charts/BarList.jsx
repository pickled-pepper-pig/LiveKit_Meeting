// 横向条型占比(会议类别分布这类"名字 + 长度 + 数字"的列表) —— 原型 barList()(598-604)
//
// props: items=[{ name, value, color }]
import React from "react";

export default function BarList({ items = [] }) {
  const max = Math.max(1, ...items.map((i) => i.value || 0));
  if (!items.length) return <div className="empty">暂无数据</div>;
  return (
    <div className="bars">
      {items.map((it, i) => (
        <div key={it.name || i} className="bar-r">
          <span className="nm" title={it.name}>{it.name}</span>
          <span className="tr">
            <i style={{ width: `${(((it.value || 0) / max) * 100).toFixed(1)}%`, background: it.color || "#1650e6" }} />
          </span>
          <span className="vl">{it.value || 0}</span>
        </div>
      ))}
    </div>
  );
}

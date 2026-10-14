// 折线(带面积填充)趋势图 —— 原型 lineChart()(第 605-621 行)的组件版
//
// props: data=[{ label, value }], color, height
// 与原型唯一的实质差别是渐变 id 改用 useId(): 原型把所有图都写成 id="lg", 同一页面
// 出现两张折线时后者会覆盖前者的渐变定义(症状是面积填充颜色跟着另一张图走)。
import React, { useId } from "react";

export default function LineChart({ data = [], color = "#1650e6", height = 168 }) {
  const gid = useId().replace(/:/g, "");
  const w = 640;
  const h = height;
  const pad = 26;
  const max = Math.max(1, ...data.map((d) => d.value || 0));
  const xs = (i) => pad + i * ((w - pad * 2) / Math.max(1, data.length - 1));
  const ys = (v) => h - pad - (v / max) * (h - pad * 2);

  if (!data.length) return <div className="empty">暂无趋势数据</div>;

  const pts = data.map((d, i) => `${xs(i).toFixed(1)},${ys(d.value || 0).toFixed(1)}`).join(" ");
  const area = `${pad},${h - pad} ${pts} ${xs(data.length - 1).toFixed(1)},${h - pad}`;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", height: `${h}px`, display: "block" }} role="img" aria-label="趋势折线图">
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity=".18" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0, 0.5, 1].map((f) => {
        const y = (h - pad) - f * (h - pad * 2);
        return <line key={f} x1={pad} y1={y} x2={w - pad} y2={y} stroke="#eef1f6" strokeWidth="1" />;
      })}
      <polygon points={area} fill={`url(#${gid})`} />
      <polyline points={pts} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      {data.map((d, i) => {
        const x = xs(i).toFixed(1);
        const y = ys(d.value || 0).toFixed(1);
        return (
          <g key={d.label || i}>
            <circle cx={x} cy={y} r="3" fill="#fff" stroke={color} strokeWidth="2" />
            <text x={x} y={y - 9} textAnchor="middle" fontSize="10.5" fill="#5a6478">{d.value || 0}</text>
            <text x={x} y={h - 8} textAnchor="middle" fontSize="10.5" fill="#8d97a8">{d.label}</text>
          </g>
        );
      })}
    </svg>
  );
}

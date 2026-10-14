// 环形占比图 —— 原型 donut()(第 575-597 行)的组件版
//
// 为什么手写 SVG 而不引 ECharts/AntV: 原型只有 3 种图(环形/折线/横条), 一共不到
// 60 行 SVG; 引一个图表库要多打包几百 KB, 而这个 bundle 是被 Dockerfile 烧进镜像、
// 由内网浏览器整份下载的(见 frontend/dist 的部署方式), 首屏体积是有实际代价的。
//
// props: items=[{ name, value, color }], total=中心大数字(不传则按 items 求和)
import React from "react";

export default function Donut({ items = [], total, size = 128, centerLabel = "篇纪要" }) {
  const s = size;
  const r = s / 2 - 12;
  const cx = s / 2;
  const cy = s / 2;
  const C = 2 * Math.PI * r;
  const sum = total ?? items.reduce((a, it) => a + (it.value || 0), 0);
  const visible = items.filter((it) => it.value > 0);

  // 每段是一整圈 dasharray 里的一小截, 用 dashoffset 累加偏移把它"推"到该在的位置;
  // 段间留 2px 缝隙(与原型一致), 所以实际长度取 max(C*frac-2, 0)
  let acc = 0;
  const segs = visible.map((it, i) => {
    const frac = sum ? it.value / sum : 0;
    const len = Math.max(C * frac - 2, 0);
    acc += frac;
    return (
      <circle
        key={it.name || i}
        cx={cx}
        cy={cy}
        r={r}
        fill="none"
        stroke={it.color || "#1650e6"}
        strokeWidth="13"
        strokeDasharray={`${len.toFixed(2)} ${(C - len).toFixed(2)}`}
        strokeDashoffset={`${(-C * (acc - frac)).toFixed(2)}`}
        transform={`rotate(-90 ${cx} ${cy})`}
      />
    );
  });

  const pct = (v) => (sum ? Math.round((v / sum) * 100) : 0);

  return (
    <div className="row" style={{ gap: 16, alignItems: "center", flexWrap: "wrap" }}>
      <svg width={s} height={s} viewBox={`0 0 ${s} ${s}`} role="img" aria-label={`占比 ${sum}`}>
        {segs}
        <text x={cx} y={cy - 2} textAnchor="middle" fontSize="19" fontWeight="700" fill="#151b2b">{sum}</text>
        <text x={cx} y={cy + 14} textAnchor="middle" fontSize="10.5" fill="#8d97a8">{centerLabel}</text>
      </svg>
      <div className="stack" style={{ gap: 5, flex: 1, minWidth: 120 }}>
        {items.map((it, i) => (
          <div key={it.name || i} className="row" style={{ gap: 7, fontSize: "12.2px" }}>
            <i style={{ width: 9, height: 9, borderRadius: 3, background: it.color || "#1650e6", flex: "0 0 9px" }} />
            <span style={{ color: "var(--t2)" }}>{it.name}</span>
            <span className="sp" />
            <b style={{ fontVariantNumeric: "tabular-nums" }}>{it.value}</b>
            <span className="muted" style={{ fontSize: "11.3px", width: 34, textAlign: "right" }}>{pct(it.value)}%</span>
          </div>
        ))}
        {!items.length ? <div className="muted" style={{ fontSize: "12px" }}>暂无数据</div> : null}
      </div>
    </div>
  );
}

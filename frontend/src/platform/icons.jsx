// 平台图标 —— 原型 ICON 表(会议纪要管理平台_原型_v2.html 第 516-544 行)的 JSX 版
//
// 为什么自己做一套而不是引图标库: 原型这一套是 16x16 的 1.6 描边线性图标, 与它的
// 视觉令牌是配套的; 换任何图标库都要重新调粗细与尺寸, 反而更贵。
//
// 用法: <Icon name="lib" />(尺寸交给 CSS, 与原型一致 —— 裸 svg 由 platform.css 的
// `svg:not([width])` 兜底成 1em)。需要固定尺寸时传 size: <Icon name="cam" size={16} />
import React from "react";

const SW = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.6,
  strokeLinecap: "round",
  strokeLinejoin: "round",
};

const PATHS = {
  dash: <><rect x="1.8" y="1.8" width="5.4" height="5.4" rx="1.3" /><rect x="8.8" y="1.8" width="5.4" height="5.4" rx="1.3" /><rect x="1.8" y="8.8" width="5.4" height="5.4" rx="1.3" /><rect x="8.8" y="8.8" width="5.4" height="5.4" rx="1.3" /></>,
  lib: <path d="M2.2 4.2h11.6M2.2 8h11.6M2.2 11.8h7.4" />,
  doc: <><path d="M9.2 1.8H4.2a1.4 1.4 0 00-1.4 1.4v9.6a1.4 1.4 0 001.4 1.4h7.6a1.4 1.4 0 001.4-1.4V5.8z" /><path d="M9.2 1.8V5.8h3.8M5.6 9h4.8M5.6 11.4h3.2" /></>,
  ai: <path d="M8 1.6l1.75 4.35L14.1 7.7l-4.35 1.75L8 13.8l-1.75-4.35L1.9 7.7l4.35-1.75z" />,
  imp: <path d="M8 11.2V2.4M4.8 5.6L8 2.4l3.2 3.2M2.4 10.6v3h11.2v-3" />,
  cam: <><path d="M2.4 5.2a1.4 1.4 0 011.4-1.4h5.4a1.4 1.4 0 011.4 1.4v5.6a1.4 1.4 0 01-1.4 1.4H3.8a1.4 1.4 0 01-1.4-1.4z" /><path d="M10.6 8.4l3-1.9v5l-3-1.9z" /></>,
  search: <><circle cx="7" cy="7" r="4.4" /><path d="M10.4 10.4L14 14" /></>,
  warn: <><path d="M8 2.4l5.6 10.2H2.4z" /><path d="M8 6.6v3.1M8 11.4v.1" /></>,
  clock: <><circle cx="8" cy="8" r="6" /><path d="M8 4.6V8l2.6 1.6" /></>,
  play: <path d="M5.2 3.4l7.4 4.6-7.4 4.6z" />,
  pause: <><rect x="4.6" y="3.4" width="2.4" height="9.2" rx="1" /><rect x="9" y="3.4" width="2.4" height="9.2" rx="1" /></>,
  arrow: <path d="M6 3.6L10.4 8 6 12.4" />,
  back: <path d="M10 3.6L5.6 8 10 12.4" />,
  check: <path d="M3 8.4l3.4 3.4L13 4.8" />,
  send: <path d="M14 2L7 9M14 2l-4.6 12-2.4-5-5-2.4z" />,
  audio: <><path d="M3 6.2h2l2.4-3v9.6L5 9.8H3z" /><path d="M10.4 6a3 3 0 010 4M12.4 4.2a5.4 5.4 0 010 7.6" /></>,
  mic: <><rect x="6" y="1.8" width="4" height="7.2" rx="2" /><path d="M3.6 7.6a4.4 4.4 0 008.8 0M8 12v2.2" /></>,
  help: <><circle cx="8" cy="8" r="6.2" /><path d="M6.2 6.2a1.8 1.8 0 113.05 1.3c-.55.55-1.25.8-1.25 1.7" /><path d="M8 11.4v.1" /></>,
  dom: <><circle cx="8" cy="8" r="6.1" /><path d="M1.9 8h12.2M8 1.9c1.7 1.9 2.5 4 2.5 6.1S9.7 12.2 8 14.1C6.3 12.2 5.5 10.1 5.5 8S6.3 3.8 8 1.9z" /></>,
  x: <path d="M4 4l8 8M12 4l-8 8" />,
  cal: <><rect x="2" y="3.2" width="12" height="10.8" rx="1.4" /><path d="M2 6.4h12M5.4 1.8v2.6M10.6 1.8v2.6" /></>,
  people: <><circle cx="6" cy="5.4" r="2.4" /><path d="M1.8 13.4a4.2 4.2 0 018.4 0" /><path d="M10.6 3.4a2.2 2.2 0 010 4M11.6 13.4a3.6 3.6 0 00-1.2-2.7" /></>,
  out: <><path d="M9.4 2.6H4a1.4 1.4 0 00-1.4 1.4v8A1.4 1.4 0 004 13.4h8a1.4 1.4 0 001.4-1.4V6" /><path d="M9.6 6.4L13.8 2.2M10 2.2h3.8V6" /></>,
  lock: <><rect x="3.2" y="7" width="9.6" height="7.2" rx="1.6" /><path d="M5.6 7V5.2a2.4 2.4 0 014.8 0V7" /></>,
  shield: <><path d="M8 1.8l5 1.9v4.1c0 3.2-2.1 5.5-5 6.4-2.9-.9-5-3.2-5-6.4V3.7z" /><path d="M5.8 8.1l1.6 1.6 3-3.2" /></>,
  key: <><circle cx="5" cy="8" r="2.8" /><path d="M7.8 8h6M12 8v2.4M9.9 8v1.8" /></>,
  chart: <><path d="M2.2 2.2v11.6h11.6" /><path d="M4.8 10.6l2.4-3 2 1.7 3.6-4.4" /></>,
  caret: <path d="M4 6.4l4 4 4-4" />,
  trash: <><path d="M2.6 4.2h10.8M6.3 4.2V2.9a1 1 0 011-1h1.4a1 1 0 011 1v1.3" /><path d="M4.1 4.2l.7 8.3a1.2 1.2 0 001.2 1.1h4a1.2 1.2 0 001.2-1.1l.7-8.3M6.7 6.9v4M9.3 6.9v4" /></>,
  copy: <><rect x="6.2" y="6.2" width="7.6" height="7.6" rx="1.4" /><path d="M4 10h-.6A1.4 1.4 0 012 8.6V3.4A1.4 1.4 0 013.4 2h5.2A1.4 1.4 0 0110 3.4V4" /></>,
};

// Element Plus 图标库的原样拷贝 —— 操作列按钮要与兰兰管理系统的 link 钮「一模一样」,
// 字形本身就得是 EP 的(1024 viewBox 实心 fill), 自绘 16 格描边图标调不出那种粗细。
// 源: silan-portal/apps/system 的 @element-plus/icons-vue (Delete / ChatLineRound)。
const EP_PATHS = {
  "ep-delete": <path d="M160 256H96a32 32 0 0 1 0-64h256V95.936a32 32 0 0 1 32-32h256a32 32 0 0 1 32 32V192h256a32 32 0 1 1 0 64h-64v672a32 32 0 0 1-32 32H192a32 32 0 0 1-32-32zm448-64v-64H416v64zM224 896h576V256H224zm192-128a32 32 0 0 1-32-32V416a32 32 0 0 1 64 0v320a32 32 0 0 1-32 32m192 0a32 32 0 0 1-32-32V416a32 32 0 0 1 64 0v320a32 32 0 0 1-32 32" />,
  "ep-chat": <>
    <path d="m174.72 855.68 135.296-45.12 23.68 11.84C388.096 849.536 448.576 864 512 864c211.84 0 384-166.784 384-352S723.84 160 512 160 128 326.784 128 512c0 69.12 24.96 139.264 70.848 199.232l22.08 28.8-46.272 115.584zm-45.248 82.56A32 32 0 0 1 89.6 896l58.368-145.92C94.72 680.32 64 596.864 64 512 64 299.904 256 96 512 96s448 203.904 448 416-192 416-448 416a461.06 461.06 0 0 1-206.912-48.384l-175.616 58.56z" />
    <path d="M352 576h320q32 0 32 32t-32 32H352q-32 0-32-32t32-32m32-192h256q32 0 32 32t-32 32H384q-32 0-32-32t32-32" />
  </>,
};

/** play/pause 是实心图形, 其余都是描边 */
const FILLED = new Set(["play", "pause"]);

export default function Icon({ name, size, className, style, title }) {
  const ep = !!EP_PATHS[name];
  const shape = ep ? EP_PATHS[name] : PATHS[name];
  if (!shape) return null;
  const filled = ep || FILLED.has(name);
  return (
    <svg
      viewBox={ep ? "0 0 1024 1024" : "0 0 16 16"}
      width={size}
      height={size}
      className={className}
      style={style}
      aria-hidden={title ? undefined : true}
      role={title ? "img" : undefined}
      {...(filled ? { fill: "currentColor" } : SW)}
    >
      {title ? <title>{title}</title> : null}
      {shape}
    </svg>
  );
}

// 平台页面共用的标签/头像原子件
//
// 为什么单独成文件: 管理库的每一行、详情页的头卡与侧栏"会议信息"都要渲染同一套
// 集团组织标签/类别标签/参会头像。DashboardPage 里已经有一份 CompanyTag/CategoryTag
// (本地函数), 但它是页面私有的、且本次任务禁止改那个文件 —— 复制粘贴两处以上就要
// 抽出来, 这是本仓库既有的做法(参见 meeting/QaShared.jsx 的由来)。
//
// 头像取色必须走 meeting/avatarColor.js: 同一发言人会在会中字幕、历史抽屉、平台转写
// 里出现, 颜色不一致就等于"换了个人"。原型自带的 ava() 用的是另一套色板, 这里刻意不用。
import React from "react";
import { avColor, avInitial } from "../../meeting/avatarColor.js";

/** 集团组织标签(颜色来自 MinutesContext 的字典, 字典缺失时退回中性灰) */
export function CompanyTag({ companyOf, k }) {
  const d = companyOf(k);
  return (
    <span className="dtag" style={{ color: d.color, background: d.bg }}>
      {d.name}
    </span>
  );
}

/** 会议类别标签 */
export function CategoryTag({ categoryOf, k }) {
  const c = categoryOf(k);
  return (
    <span className="tag" style={{ color: c.color, background: c.bg }}>
      {c.name}
    </span>
  );
}

/**
 * 圆形身份头像(原型 ava() 的等价物, 但取色与会议界面同源)。
 * @param {{name:string, size?:number, title?:string}} p
 */
export function Avatar({ name, size = 20, title }) {
  const s = size;
  return (
    <span
      title={title ?? name}
      style={{
        width: s, height: s, borderRadius: "50%", background: avColor(name), color: "#fff",
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        fontSize: Math.round(s * 0.48), fontWeight: 600, flex: `0 0 ${s}px`, lineHeight: 1,
      }}
    >
      {avInitial(name)}
    </span>
  );
}

/**
 * 出席人员头像堆叠 + hover 全名单(原型表格那一列的 React 版)。
 * 名单来自详情的 attendees 或列表行的 attendeeCount —— 列表接口刻意不下发名单
 * (那是逐行子查询), 所以没有 names 时只渲染人数, 不猜名字。
 */
export function AttendeeStack({ names = [], count = 0, hostName, max = 3 }) {
  if (!names.length) {
    return <span className="num">{count || 0} 人</span>;
  }
  const shown = names.slice(0, max);
  const extra = names.length - shown.length;
  return (
    <span className="att-hold">
      <span className="row" style={{ gap: 0 }}>
        {shown.map((n, i) => (
          <span key={`${n}-${i}`} style={{ marginRight: -6, border: "2px solid #fff", borderRadius: "50%" }}>
            <Avatar name={n} size={20} />
          </span>
        ))}
        {extra > 0 ? (
          <span className="pill" style={{ marginLeft: 9, fontSize: "10.5px", padding: "1px 5px" }}>+{extra}</span>
        ) : null}
      </span>
      <span className="att-pop">
        <span className="ap-hd">出席人员 · {names.length} 人</span>
        {names.map((n, i) => (
          <span className="ap-i" key={`${n}-pop-${i}`}>
            <Avatar name={n} size={16} />
            {n}
            {hostName && n === hostName ? <span className="role">主持人</span> : null}
          </span>
        ))}
      </span>
    </span>
  );
}

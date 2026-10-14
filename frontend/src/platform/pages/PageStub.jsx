// 平台页面的占位块 —— 外壳阶段用, 页面接真数据后各自删掉对本组件的引用
//
// 刻意做成一个组件而不是五个页面各写一遍: 五个占位页的差别只有标题、说明和
// "接哪个接口", 结构完全相同。后续任务替换时是"整页重写", 不会受制于这里的形状。
import React from "react";
import Icon from "../icons.jsx";

export default function PageStub({ title, desc, api, points = [] }) {
  return (
    <div className="page">
      <div className="sect-hd">
        <h2>{title}</h2>
        <span className="sub">地基阶段占位, 未接后端</span>
      </div>
      <div className="card">
        <div className="card-bd">
          <div className="note">
            <b>{title}</b> 的功能将在后续任务实现。当前路由可达、页头与侧栏正常, 但页面内
            没有任何数据交互。{desc ? <> 计划数据源：<span className="mono">{api}</span>。{desc}</> : null}
          </div>
          {points.length ? (
            <div className="stack" style={{ marginTop: 14 }}>
              {points.map((p, i) => (
                <div key={i} className="vrow" style={{ padding: "8px 0" }}>
                  <Icon name="arrow" style={{ color: "var(--t3)" }} />
                  <span style={{ flex: 1 }}>{p}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

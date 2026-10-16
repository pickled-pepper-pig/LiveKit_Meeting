// 「数据范围」切换器(原型 scopeChip + scopeMenuHtml 的 React 版)
//
// 刻意不放在壳层的全局页头里: 原型的 body 只有 sidebar + main, 没有任何全局页头,
// 而这个切换器按设计只出现在**概览 / 纪要管理库 / AI 检索**三页的卡头内
// (见原型 PAGES.overview / PAGES.library / PAGES.ai 里的 ${scopeChip()})。
// 工作台讲的是「我的」口径、详情页讲的是「这一篇」, 都不该出现范围开关。
//
// 下拉的"壳"交给 antd Dropdown(定位/翻转/点外面关/Esc 关/焦点归位都由它管), 但面板
// **内容**仍是原型那套 .dsel-hd/.dsel-i 富结构(每行有组织色点、副标题、选中勾)——
// antd 的 Menu items 装不下这种排版, 所以用 popupRender 保留原型的观感。
// overlayClassName 上挂 `plf` 是必需的: 面板 portal 到 body 下, 不带这个类就既拿不到
// 设计令牌、也匹配不到 platform.css 里那些 .plf .dsel-* 规则(表现是面板变成裸列表)。
import React, { useState } from "react";
import { Dropdown } from "antd";
import { SCOPE_ALL, useMinutes } from "../MinutesContext.jsx";
import { POPUP_CLASS } from "../antdTheme.js";
import Icon from "../icons.jsx";

export default function ScopeChip() {
  const { companies, scope, setScope, scopeName, scopeColor, scopeBg, isAllScope } = useMinutes();
  // 只为把展开态画回按钮上(描边高亮 + 箭头翻转); 面板的开合本身交给 Dropdown
  const [open, setOpen] = useState(false);

  const item = (key, name, sub, color) => (
    <div
      key={key}
      role="option"
      aria-selected={scope === key}
      className={`dsel-i${scope === key ? " on" : ""}`}
      onClick={() => {
        setScope(key);
        setOpen(false);
      }}
    >
      <span className="dot" style={{ background: color }} />
      <div>
        <div className="nm">{name}</div>
        {sub ? <div className="sub">{sub}</div> : null}
      </div>
      {scope === key ? (
        <span className="ck"><Icon name="check" /></span>
      ) : null}
    </div>
  );

  return (
    <Dropdown
      trigger={["click"]}
      placement="bottomRight"
      open={open}
      onOpenChange={setOpen}
      overlayClassName={`plf ${POPUP_CLASS}`}
      popupRender={() => (
        <div className="dsel-m" role="listbox" aria-label="数据范围">
          <div className="dsel-hd">
            <div className="t">按集团组织查看</div>
            <div className="s">集团组织即数据分区：一篇纪要只归属一家集团组织，切换范围后各页数字与列表同步收敛。</div>
          </div>
          {item(SCOPE_ALL, "全集团", "全部集团组织汇总", "#8d97a8")}
          <div className="dsel-hd" style={{ border: "none", paddingBottom: 2, margin: 0 }}>
            <div className="t" style={{ fontSize: 11, color: "var(--t3)", fontWeight: 500 }}>集团组织</div>
          </div>
          {companies.map((c) => item(c.key, c.name, c.desc, c.color))}
          {!companies.length ? <div className="empty" style={{ padding: "12px 8px" }}>集团组织字典加载中或不可用</div> : null}
        </div>
      )}
    >
      <button
        type="button"
        className={`dsel-b${open ? " on" : ""}`}
        aria-expanded={open}
        style={{
          color: scopeColor,
          background: isAllScope ? "#edf2ff" : scopeBg,
          borderColor: isAllScope ? "#dbe6fb" : `${scopeColor}44`,
        }}
      >
        <Icon name="dom" />
        <span className="dtx">范围</span>
        <b>{scopeName}</b>
        <Icon name="caret" className="car" />
      </button>
    </Dropdown>
  );
}

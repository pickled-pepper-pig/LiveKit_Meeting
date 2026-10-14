// 平台页面的三态片段(加载中 / 失败 / 空)
//
// 为什么不各页各写一遍: DashboardPage 里已经有一份 Loading/Failed(本地函数), 管理库和
// 详情页还要各自的骨架行与空态文案。三态的**样式**必须一致(否则同一平台里"加载失败"
// 长三样), 而**文案**必须各页自己给(空态要区分"没有数据"和"筛得太严", 这是业务判断)。
// 所以这里只提供形状 + 可注入文案, 不猜任何页面的业务语义。
import React from "react";
import { Button } from "antd";
import Icon from "../icons.jsx";

/** 纯文字加载态(原型无此状态, 接真接口后每页都要) */
export function Loading({ text = "加载中…" }) {
  return <div className="state-box">{text}</div>;
}

/**
 * 失败态: 必须带重试按钮。内网网关抖动一次就把整页打死、逼用户回侧栏重新点进来,
 * 是"看起来像 bug 的运维问题"里最常见的一种。
 */
export function Failed({ error, onRetry, text = "加载失败" }) {
  return (
    <div className="state-box err">
      <div className="ico"><Icon name="warn" /></div>
      <div>{text}：{error || "服务不可达"}</div>
      {onRetry ? (
        <div style={{ marginTop: 8 }}>
          <Button size="small" onClick={onRetry}>重试</Button>
        </div>
      ) : null}
    </div>
  );
}

/** 空态(文案由调用方给: 要区分"库里没有"与"筛得太严"两种语义) */
export function Empty({ children }) {
  return <div className="empty">{children}</div>;
}

/**
 * 表格骨架行。刻意渲染成真 <tr>(而非一个 state-box): 表头已经在那儿了, 空一行大灰块
 * 会让用户以为"查询返回了 0 条", 而真相是"还没回来" —— 骨架保持行高就是在替这两件事
 * 区分开。cols 传列宽数字数组, 与真表格同一组宽度。
 */
export function TableSkeleton({ cols, rows = 6 }) {
  return (
    <>
      {Array.from({ length: rows }, (_, r) => (
        <tr key={r}>
          {cols.map((w, i) => (
            <td key={i} style={{ width: w }}>
              <div className="skeleton" style={{ height: i === 1 ? 30 : 14, width: `${60 + ((i * 13 + r * 7) % 34)}%` }} />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

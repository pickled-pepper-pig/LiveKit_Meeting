// 「纪要怎么进库」说明弹窗 —— 原型 MODALS.howFlow(第 1664-1690 行)的 React 版
//
// 原型在工作台卡头与管理库卡头各放了这一个入口, 所以它是**跨页共用件**, 抽在这里而不是
// 塞进某一页。五步流程与产品承诺照原型; 但每步的说明**已压成一句话**(2026-10-16):
// 原型那版每步两到三小句, 在弹窗里读起来像五段正文, 没人会看完。
// 压的时候只删冗余从句, 不删承诺本身 —— "自动、无需录入、可溯源"这三件事必须还在句子里。
import React from "react";
import { Button, Modal } from "antd";
import Icon from "../icons.jsx";
import { AI_SEARCH_ENABLED } from "../routes.jsx";

// 五步: [图标, 步骤名, 一句话副标, 说明]
//
// 刻意做成函数、而不是模块级常量: AI_SEARCH_ENABLED 从 routes.jsx 导入, 而 routes.jsx 反过来
// 又 import 了各页面(页面再 import 本组件) —— 这是一条循环依赖。在模块顶层读那个绑定时它可能
// 还没初始化完, 直接抛 ReferenceError: Cannot access 'AI_SEARCH_ENABLED' before initialization,
// 整个应用挂载失败、页面全白(dev 下必现)。改成渲染期取值: 那时模块图早已跑完, 拿到的就是终值。
const steps = () => {
  // 第五步的「用 AI 对全库提问」依赖 AI 跨纪要检索。那一页未开放时(见 routes.jsx 的
  // AI_SEARCH_ENABLED)不该把用户引向侧栏里已经不存在入口, 这里只换措辞、不动流程结构。
  const reuseDesc = AI_SEARCH_ENABLED
    ? "之后可在管理库检索、或用 AI 对全库提问，每句话都能回跳到录音和原文。"
    : "之后可在管理库按集团组织、类别、关键词查找，每句话都能回跳到录音和原文。";
  return [
    ["🏢", "开会", "会议在自家系统开", "像平时开会一样，音视频、转写、录音全部由自建会议系统承载。"],
    ["🎙️", "转写", "AI 边听边记", "散会后 AI 立刻把整场会议逐句听写成带时间轴、分得清发言人的文字。"],
    ["📝", "出纪要", "散会即得初稿", "会议结束几分钟内，AI 自动整理出摘要、关键词和结构化正文。"],
    ["🗂️", "归档", "自动入库、标注归属", "纪要按所属集团组织直接进管理库，没有审批、也不有人工搬运。"],
    ["🔎", "复用", "随时检索、可溯源", reuseDesc],
  ];
};

/**
 * @param {object} p
 * @param {boolean} p.open
 * @param {() => void} p.onClose
 */
export default function HowFlowModal({ open, onClose }) {
  return (
    <Modal
      // antd 把弹层渲染到 body 下, 而 platform.css 的规则全部以 .plf 开头 ——
      // 不传这个类, 弹窗里的 .note/.pill 会退化成裸标签(同 ConfirmModal 的注释)
      className="plf"
      open={open}
      title="纪要怎么进库"
      width={620}
      onCancel={onClose}
      footer={null}
    >
      <div className="note" style={{ marginBottom: 14 }}>
        一句话：<b>会开完，纪要就有了</b>。全流程自动完成，不需要任何人录入。
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {steps().map(([emoji, name, sub, desc], i) => (
          <div
            key={name}
            style={{
              display: "flex", gap: 12, alignItems: "flex-start", background: "var(--panel-2)",
              border: "1px solid var(--line-2)", borderRadius: 10, padding: "12px 14px",
            }}
          >
            <div
              style={{
                flex: "0 0 auto", width: 38, height: 38, borderRadius: 10, background: "#edf2ff",
                display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18,
              }}
            >
              {emoji}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                {name}
                <span className="pill" style={{ marginLeft: 6, fontSize: "10.5px", padding: "1px 6px", color: "var(--pri)", borderColor: "#dbe6fb", background: "#edf2ff" }}>
                  第 {i + 1} 步 · {sub}
                </span>
              </div>
              <div style={{ fontSize: "12.2px", color: "var(--t2)", lineHeight: 1.7, marginTop: 4 }}>{desc}</div>
            </div>
          </div>
        ))}
      </div>
      <div className="note" style={{ marginTop: 13 }}>
        <span style={{ display: "inline-flex", verticalAlign: "-2px", marginRight: 4 }}><Icon name="key" /></span>
        只有这一条入库通道：<b>不接外部平台归档，也不提供人工导入</b>——保证每篇纪要都有原文、转写与录音可以溯源。
      </div>
      <div className="row" style={{ justifyContent: "flex-end", marginTop: 16 }}>
        <Button type="primary" onClick={onClose}>我知道了</Button>
      </div>
    </Modal>
  );
}

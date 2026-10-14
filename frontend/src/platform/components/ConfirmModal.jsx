// 二次确认弹窗(删除附件 / 重新生成 / 修订冲突)
//
// 为什么不用 Modal.confirm: 它是命令式 API, 在 React 19 + antd 6 下同样要走 App 上下文
// 才拿得到(见 toast.jsx 记的那次教训), 而本页要的是"取消/确定"两颗按钮各自掌控 disabled
// 与危险态文案 —— 用 confirm() 就得把这些状态搬到闭包参数里, 反而更难读。
//
// ⚠ className="plf" 是必须的: antd 把弹层渲染在 document.body 下, 在 PlatformShell 那个
// .plf 容器之外, 而 platform.css 的每条规则都以 .plf 开头 —— 不传这个类, 弹窗里的
// .modal-bd/.inp/.note/.pill 全部退化成裸标签(这条已在地基注释里踩过, 见 platform.css 文件头第 3 条)。
// 页脚按钮已换成 antd Button(外观由 antdTheme.js 的 token 顺 context 带过去, 不依赖 .plf)。
import React from "react";
import { Button, Modal } from "antd";

/**
 * @param {object} p
 * @param {boolean} p.open
 * @param {string} p.title
 * @param {React.ReactNode} [p.children] 正文(可用原型类名)
 * @param {() => void} p.onOk
 * @param {() => void} p.onCancel
 * @param {string} [p.okText]
 * @param {string} [p.cancelText]
 * @param {boolean} [p.danger] 危险操作: 主按钮转红, 提醒"这一步不可回退"
 * @param {boolean} [p.confirmLoading]
 * @param {number} [p.width]
 */
export default function ConfirmModal({
  open, title, children, onOk, onCancel,
  okText = "确定", cancelText = "取消", danger = false, confirmLoading = false, width = 480,
}) {
  return (
    <Modal
      className="plf"
      open={open}
      title={title}
      width={width}
      onCancel={onCancel}
      // 关掉 antd 自带页脚: 危险态的主按钮配色与两颗按钮的 disabled 语义由本组件掌控
      footer={null}
      maskClosable={!confirmLoading}
    >
      {children ? <div className="modal-bd" style={{ padding: 0 }}>{children}</div> : null}
      <div className="row" style={{ justifyContent: "flex-end", marginTop: children ? 16 : 0 }}>
        <Button onClick={onCancel} disabled={confirmLoading}>
          {cancelText}
        </Button>
        <Button
          type={danger ? undefined : "primary"}
          style={danger ? { background: "var(--red)", borderColor: "var(--red)", color: "#fff" } : undefined}
          onClick={onOk}
          disabled={confirmLoading}
        >
          {confirmLoading ? "处理中…" : okText}
        </Button>
      </div>
    </Modal>
  );
}

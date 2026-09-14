// 通用二次确认弹窗(复用 .modal-mask/.modal 样式)
//
// 用于不可恢复操作(如删除录音)。点遮罩/Esc 视为取消, 只有明确点主按钮才执行,
// 且执行中禁用按钮防止重复提交。
import React, { useEffect } from "react";

export default function ConfirmDialog({
  title = "确认操作",
  children,
  confirmText = "确认",
  cancelText = "取消",
  danger = false,
  busy = false,
  width,
  onConfirm,
  onCancel,
}) {
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape" && !busy) onCancel?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  return (
    <div className="modal-mask" onClick={() => !busy && onCancel?.()}>
      <div
        className="modal confirm-modal"
        // 默认沿用 .confirm-modal 的窄版; 带明细清单的批量操作传宽版,
        // 免得长房间名/时间戳在 360px 里折成两三行。
        style={width ? { width } : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">{title}</div>
        <div className="modal-body confirm-body">{children}</div>
        <div className="confirm-actions">
          <button onClick={onCancel} disabled={busy}>{cancelText}</button>
          <button
            className={danger ? "danger" : "primary"}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? "处理中…" : confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

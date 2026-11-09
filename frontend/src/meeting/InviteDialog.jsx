// 「邀请他人」弹窗: 两种邀请姿势并存
//   1) 站内通知 —— 从门户组织架构里多选同事, 确认后对方「消息中心」收到带服务端现签链接的通知
//      (对外文案一律说「消息中心」, 别说"铃铛": 那是门户那个图标, 不是这个功能的名字)
//   2) 复制链接 —— 原有能力: 现签一枚邀请凭证复制到剪贴板(由父组件的 invite 回调完成,
//      连带把凭证同步进地址栏, 保持"复制地址栏喊人"的习惯不破)
// 组织架构数据来自门户后端(/portal/auth/directory), 经 token-service 以 app 凭证转发,
// 前端不持有任何门户凭证; 入会链接由服务端拼装, 弹窗只提交"选了谁"。
//
// 选人那棵树/列表本身在 core/ui/OrgPicker.jsx —— 平台端改出席名单用的是同一套, 这里只留
// "邀请"特有的部分: 两个页签、发送按钮、以及发完之后说什么。
import React, { useEffect, useState } from "react";
import OrgPicker from "../core/ui/OrgPicker.jsx";
import { inviteNotify } from "../core/api/joinToken.js";

const MAX_RECIPIENTS = 50; // 与服务端裁剪上限一致

export default function InviteDialog({ room, showState, invite, onClose }) {
  const [tab, setTab] = useState("notify"); // notify | link
  const [picked, setPicked] = useState([]); // [{key, name, employeeId, deptName}]
  const [busy, setBusy] = useState(false);

  const send = async () => {
    if (!picked.length || busy) return;
    setBusy(true);
    try {
      const { sent } = await inviteNotify(room, picked.map((p) => ({ name: p.name, employeeId: p.employeeId })));
      showState?.(`已发送会议邀请给 ${sent} 位同事，对方可在「消息中心」查看`, 3500);
      onClose?.();
    } catch (e) {
      showState?.(e?.message || "发送失败，请稍后重试", 6000);
    } finally {
      setBusy(false);
    }
  };

  // Esc 关闭(与 ConfirmDialog 同约定)
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !busy) onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  return (
    <div className="modal-mask" onClick={() => !busy && onClose?.()}>
      <div className="modal inv-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>邀请他人参会</span>
          <button type="button" className="inv-close" onClick={onClose} title="关闭">×</button>
        </div>
        <div className="inv-tabs">
          <button type="button" className={tab === "notify" ? "on" : ""} onClick={() => setTab("notify")}>发送站内通知</button>
          <button type="button" className={tab === "link" ? "on" : ""} onClick={() => setTab("link")}>复制会议链接</button>
        </div>

        {tab === "notify" && (
          <>
            <OrgPicker
              picked={picked}
              onChange={setPicked}
              max={MAX_RECIPIENTS}
              onNotice={(m) => showState?.(m, 3000)}
            />
            <div className="confirm-actions">
              <button onClick={onClose} disabled={busy}>取消</button>
              <button className="primary" onClick={send} disabled={busy || !picked.length}>
                {busy ? "发送中…" : `发送通知${picked.length ? `(${picked.length})` : ""}`}
              </button>
            </div>
          </>
        )}

        {tab === "link" && (
          <>
            <div className="modal-body inv-link">
              <p>生成一枚带签名与有效期的邀请链接。链接走门户，同事打开门户的「加入会议」页即可入会（需门户登录态）。</p>
            </div>
            {/* 与「发送站内通知」页签同一套底部操作条: 取消 + 主操作靠右 */}
            <div className="confirm-actions">
              <button onClick={onClose}>取消</button>
              <button className="primary" onClick={invite}>生成并复制邀请链接</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

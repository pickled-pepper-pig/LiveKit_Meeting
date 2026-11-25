// 直接发放查阅授权(超管 / 该场主持人 / 该场出席名单内的人可见)
//
// 为什么需要它: 原来这篇的权利只能靠「申请 → 审批」这条链发出去, 而那条链要求**被授权人
// 自己知道这篇存在、且找得到一个会批的人**。真实需求常常反过来 —— 参会者想把这段讨论给
// 某个同事看一眼, 同事既不知道档案号也不该去猜。少这个入口, 人们就把档案号粘进微信里发
// 过去, 那等于把鉴权变成一个谁都能转发的字符串。
//
// 四条不显然的口径, 改动前先读:
//  1) **只能从组织架构里选人**。落库的 Grantee 直接参与读侧判定(gateway 的 minuteVisExpr
//     按姓名等值放行正文), 所以服务端会拿工号反查目录、以目录里的显示名为准。手打一个姓名
//     授不出去 —— 那不是繁琐, 是"自报名字就能给别人开正文权"这条路必须堵死。
//  2) **出席名单里的人置灰不可选**: 他们本来就有全文阅读权, 给他们发一行授权只会凭空
//     造出一个"收回"的动作要做的东西(权利没变, 台账多一行)。
//  3) **已授权的人不置灰**: 把这个弹窗的第二大用途就是提级/降级(只读 → 读写)。upsert 语义
//     保证同一个人不会多出一行, 所以重选他是安全的。哪个人当前是什么级别在下方明写出来。
//  4) **保存前一次二次确认**, 且把"谁、什么级别、会造成什么"逐条列清楚。授权是往外给权利,
//     点错了不会立刻看出来 —— 症状是三个月后 someone 还在读他早该没权限的会。
import React, { useEffect, useMemo, useState } from "react";
import { Button, Input, Modal, Radio } from "antd";
import { orgUserKey } from "../../core/ui/OrgPicker.jsx";
import OrgPickerDialog from "../../core/ui/OrgPickerDialog.jsx";
import { grantMinuteAccess } from "../api.js";
import { Avatar } from "./Tags.jsx";
import { toast } from "../toast.jsx";
import ConfirmModal from "./ConfirmModal.jsx";

const LV = { read: "只读", write: "读写" };

/**
 * @param {object} p
 * @param {boolean} p.open
 * @param {() => void} p.onClose
 * @param {string} p.code 档案号
 * @param {string} [p.title] 纪要标题(确认文案里说清"哪一篇")
 * @param {Array} p.attendees 出席名单(用来置灰"已有全文权"的人)
 * @param {Array} [p.grants] 当前生效的授权行(用来标出"他已经是只读了")
 * @param {(res:object) => void} [p.onSaved]
 */
export default function GrantAccessModal({ open, onClose, code, title, attendees = [], grants = [], onSaved }) {
  const [picked, setPicked] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [level, setLevel] = useState("read");
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);

  useEffect(() => {
    if (open) { setPicked([]); setLevel("read"); setAsk(false); }
  }, [open]);

  // 出席者 = 已有全文阅读权, 选他们是空操作, 所以置灰。
  const attendeeKeys = useMemo(() => new Set(
    attendees.map((a) => orgUserKey({ employeeId: a.employeeId, nickName: a.name })),
  ), [attendees]);

  // 姓名 -> 当前生效级别。Grantee 存的就是显示名(见口径 1), 所以能按姓名对上;
  // 对不上(重名)时宁可显示"未知", 也不猜一个级别给人看 —— 这一列只是提示, 不参与判定。
  const granted = useMemo(() => {
    const m = new Map();
    for (const g of grants) if (g.effective) m.set(g.grantee, g.accessLevel === "write" ? "write" : "read");
    return m;
  }, [grants]);

  const upgrades = picked.filter((p) => granted.has(p.name) && granted.get(p.name) !== level);
  const dirty = picked.length > 0;

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await grantMinuteAccess({
        code,
        grantees: picked.map((p) => ({ name: p.name, employeeId: p.employeeId })),
        accessLevel: level,
        // 不传 reason: 界面上没有这一栏, 留档文案由服务端补「直接发放查阅权」(见 store 的默认值)。
        // 审计里"谁在什么时候给谁开了什么级别"已经由 access.grant.direct 逐条记下, 不缺这句解释。
      });
      const n = res?.granted ?? picked.length;
      toast.success(`已授权 ${n} 人${LV[level]}${upgrades.length ? `（其中 ${upgrades.length} 人为级别变更）` : ""}`);
      setAsk(false);
      onSaved?.(res);
      onClose?.();
    } catch (e) {
      toast.error(e?.message || "授权失败");
      setAsk(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Modal
        className="plf"
        open={open}
        title="发放查阅授权"
        width={860}
        onCancel={() => !busy && onClose?.()}
        footer={
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="muted" style={{ fontSize: 12 }}>
              {dirty ? `待提交：${picked.length} 人 · ${LV[level]}` : "授权后长期有效，可随时收回"}
            </span>
            <span className="row" style={{ gap: 8 }}>
              <Button onClick={onClose} disabled={busy}>取消</Button>
              <Button type="primary" disabled={!dirty || busy} onClick={() => setAsk(true)}>
                {busy ? "提交中…" : "发放授权"}
              </Button>
            </span>
          </div>
        }
      >
        <div className="stack" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <section>
            <div className="k" style={{ marginBottom: 6 }}>授予的权限</div>
            <Radio.Group
              value={level}
              onChange={(e) => setLevel(e.target.value)}
              disabled={busy}
              options={[
                { value: "read", label: "只读 · 可查阅正文与录音" },
                { value: "write", label: "读写 · 可修订正文、摘要与关键词" },
              ]}
            />
          </section>

          {grants.length > 0 && (
            <section>
              <div className="k" style={{ marginBottom: 6 }}>当前已授权（{grants.filter((g) => g.effective).length}）</div>
              <div className="row wrap" style={{ gap: 6 }}>
                {grants.filter((g) => g.effective).map((g) => (
                  <span
                    key={g.id ?? g.grantee}
                    className="pill"
                    style={{ paddingRight: 8 }}
                    title={`由 ${g.grantedBy || "—"} 发放 · ${LV[g.accessLevel === "write" ? "write" : "read"]}`}
                  >
                    <Avatar name={g.grantee} size={18} />{g.grantee}
                    <span className="muted" style={{ fontSize: 11 }}>{LV[g.accessLevel === "write" ? "write" : "read"]}</span>
                  </span>
                ))}
              </div>
              <div className="note" style={{ marginTop: 6 }}>
                再选一次上面这些人即可改变他的级别（只读 ⇄ 读写）；收回请在「查阅授权」卡里点 ×。
              </div>
            </section>
          )}

          <section>
            <div className="k" style={{ marginBottom: 6 }}>从组织架构选择</div>
            {/* 只读输入框 + 点击开选人弹窗（与登记会议、修改出席名单同形）。
                出席者本人在弹窗里置灰而非消失，并带着那句"他本就有全文权"的理由 ——
                这一行是唯一的解释入口，少了它会被读成"控件坏了"（blockedLabel 的来由见 OrgPicker） */}
            <Input
              readOnly
              style={{ cursor: "pointer" }}
              placeholder="点击选择，可按部门批量选人"
              suffix={<span className="muted" style={{ fontSize: 11.5 }}>选择…</span>}
              value={picked.map((p) => p.name).join("、")}
              title={picked.map((p) => `${p.name}${p.deptName ? `（${p.deptName}）` : ""}`).join("、")}
              onClick={() => setPickerOpen(true)}
            />
            {!!picked.length && (
              <div className="muted" style={{ marginTop: 4, fontSize: 11.5 }}>
                本次要授权 {picked.length} 人
                <Button type="link" size="small" style={{ padding: 0, marginLeft: 6, height: "auto" }} onClick={() => setPicked([])}>清空</Button>
              </div>
            )}
          </section>
        </div>
      </Modal>

      <OrgPickerDialog
        open={pickerOpen}
        title="选择授权对象"
        picked={picked}
        max={50}
        excludeKeys={attendeeKeys}
        blockedLabel="已是出席者，本就拥有全文阅读权，无需授权"
        onNotice={(msg) => toast.info(msg)}
        onConfirm={(next) => { setPicked(next); setPickerOpen(false); }}
        onClose={() => setPickerOpen(false)}
      />

      <ConfirmModal
        open={ask}
        danger={level === "write"}
        title={`确认把本篇纪要的${LV[level]}权限发放给这 ${picked.length} 个人？`}
        okText="确认发放"
        cancelText="返回检查"
        confirmLoading={busy}
        onCancel={() => setAsk(false)}
        onOk={submit}
      >
        <p style={{ fontSize: 13, lineHeight: 1.85 }}>
          将对<b>《{title || "本篇纪要"}》</b>发放<b>{LV[level]}</b>权限：
        </p>
        <p style={{ fontSize: 13, lineHeight: 1.9, margin: "6px 0" }}>
          {picked.map((p) => (
            <span key={p.key} className="pill" style={{ marginRight: 6 }}>
              {p.name}{p.employeeId ? `（${p.employeeId}）` : "（无工号）"}
            </span>
          ))}
        </p>
        <ul style={{ fontSize: 12.8, lineHeight: 1.9, margin: "8px 0 0", paddingLeft: 18, color: "var(--t2)" }}>
          <li>他们<b>立刻就能看到这篇的正文与录音</b>，不必再提交查阅申请。</li>
          {upgrades.length > 0 && (
            <li>
              其中 {upgrades.map((p) => `${p.name}（原${LV[granted.get(p.name)] ?? "其他级别"}）`).join("、")}
              本次会<b>改成{LV[level]}</b>。
            </li>
          )}
          {level === "write" && (
            <li>「读写」只覆盖稿件内容（正文、摘要、关键词），<b>改不了密级与集团组织归属</b>；但对方可以删除本场录音，请确认确实需要给到读写。</li>
          )}
          <li>授权长期有效。只有<b>你本人、该场主持人或超级管理员</b>能收回你发出的这一份。</li>
        </ul>
      </ConfirmModal>
    </>
  );
}

// 出席名单编辑弹窗(超管 / 该场主持人可见)
//
// 为什么需要它: 门单(Meet_MinuteAttendee)本身就是**阅读权的基准集合** —— gateway 的
// minuteVisExpr 只认这张表与显式授权, 不认入会台账。所以名单里少一个人, 他就读不到自己
// 参加过的会(实测 #247: 王狄与王婷凤被截断显示名塌成同一个"王"); 多一个人, 他白拿一份
// 正文阅读权(共用设备、代开会、测试账号都会这样)。此前这两件事都没有自助入口。
//
// 三条不显然的口径, 改动前先读:
//  1) **只发增量**(add / removeIds / restoreIds)。这张表没有版本列, 发全量等于"后保存的人
//     整片抹掉先保存的人"且系统无法察觉。diff 在这里算, 因为只有弹窗知道基线(打开时的 m)。
//  2) **剔除按主键 Id, 不按姓名**。表的唯一约束是 (MinuteId, Name), 同名同事只能表达一人,
//     按姓名剔除会把 A 的钉子钉到 B 身上。
//  3) **点 × 只是标记, 写库发生在保存之后**, 所以二次确认放在保存前一次做(把要收回权利的人
//     逐个列出来), 而不是每点一个 × 问一次 —— 连删三个人被问三遍只会让人开始乱点确认。
import React, { useMemo, useState } from "react";
import { Button, Input, Modal } from "antd";
import { orgUserKey } from "../../core/ui/OrgPicker.jsx";
import OrgPickerDialog from "../../core/ui/OrgPickerDialog.jsx";
import { updateMinuteAttendees } from "../api.js";
import { Avatar } from "./Tags.jsx";
import { toast } from "../toast.jsx";
import ConfirmModal from "./ConfirmModal.jsx";

/**
 * @param {object} p
 * @param {boolean} p.open
 * @param {() => void} p.onClose
 * @param {string} p.code 档案号
 * @param {string} [p.title] 纪要标题(只用于确认文案里说清"哪一篇")
 * @param {Array} p.attendees 打开时的名单(基线), 元素含 {id,name,role,dept,employeeId,source}
 * @param {Array} [p.excluded] 已剔除的名单(恢复入口)
 * @param {(res:object) => void} [p.onSaved] 保存成功后的刷新回调
 */
export default function AttendeeEditModal({ open, onClose, code, title, attendees = [], excluded = [], onSaved }) {
  const [picked, setPicked] = useState([]);   // 本次要加入的人(来自组织架构)
  const [pickerOpen, setPickerOpen] = useState(false);
  const [markRemove, setMarkRemove] = useState(() => new Set());
  const [markRestore, setMarkRestore] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [askSave, setAskSave] = useState(false);

  // 已在名单里(且没被标记剔除)的人 => 选人树里那些行置灰为"已在名单中"。
  // 注意**不**把已剔除的人放进 excludeKeys: 重新选他就是"恢复"的另一种入口, 服务端按同名
  // 命中 excluded 行走 UPDATE, 不会产生第二行(唯一约束也拦着)。
  const activeKeys = useMemo(() => new Set(
    attendees.filter((a) => !markRemove.has(a.id)).map((a) => orgUserKey({ employeeId: a.employeeId, nickName: a.name })),
  ), [attendees, markRemove]);

  const toRemove = attendees.filter((a) => markRemove.has(a.id));
  const toRestore = excluded.filter((a) => markRestore.has(a.id));
  const dirty = picked.length > 0 || toRemove.length > 0 || toRestore.length > 0;

  const reset = () => { setPicked([]); setMarkRemove(new Set()); setMarkRestore(new Set()); };

  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await updateMinuteAttendees(code, {
        add: picked.map((p) => ({ name: p.name, employeeId: p.employeeId, dept: p.deptName || null })),
        removeIds: [...markRemove],
        restoreIds: [...markRestore],
      });
      const parts = [];
      if (res?.added) parts.push(`新增 ${res.added} 人`);
      if (res?.removed) parts.push(`剔除 ${res.removed} 人`);
      if (res?.restored) parts.push(`恢复 ${res.restored} 人`);
      const rv = Array.isArray(res?.revokedGrants) ? res.revokedGrants.length : 0;
      if (rv) parts.push(`同时撤销 ${rv} 人的单独授权`);
      toast.success(parts.length ? `出席名单已更新：${parts.join("，")}` : "出席名单没有变化");
      setAskSave(false);
      reset();
      onSaved?.(res);
      onClose?.();
    } catch (e) {
      toast.error(e?.message || "保存失败");
      setAskSave(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Modal
        className="plf"
        open={open}
        title="编辑出席名单"
        width={860}
        onCancel={() => !busy && onClose?.()}
        footer={
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="muted" style={{ fontSize: 12 }}>
              {/* 把"改这里等于改权限"写在按钮旁边, 而不是等人删完才发现 */}
              {dirty ? `待提交：加入 ${picked.length} · 剔除 ${toRemove.length} · 恢复 ${toRestore.length}` : "名单是阅读权的依据"}
            </span>
            <span className="row" style={{ gap: 8 }}>
              <Button onClick={onClose} disabled={busy}>取消</Button>
              <Button type="primary" disabled={!dirty || busy} onClick={() => (toRemove.length ? setAskSave(true) : save())}>
                {busy ? "保存中…" : "保存"}
              </Button>
            </span>
          </div>
        }
      >
        <div className="stack" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <section>
            <div className="k" style={{ marginBottom: 6 }}>当前出席（{attendees.length}）</div>
            <div className="att-row">
              {attendees.map((a) => {
                const off = markRemove.has(a.id);
                const isHost = a.role === "host";
                return (
                  <span
                    key={a.id ?? a.name}
                    className={`pill${off ? " pill-off" : ""}`}
                    title={[
                      a.employeeId ? `工号 ${a.employeeId}` : "无工号：按姓名判定权限",
                      a.dept,
                      isHost ? "主持人固定为会议发起人，不可移出名单" : "",
                      off ? "已标记剔除，保存后此人将读不到本篇正文" : "",
                    ].filter(Boolean).join(" · ")}
                  >
                    <Avatar name={a.name} size={16} />{a.name}
                    {!isHost && (
                      <button
                        type="button"
                        className="pill-x"
                        onClick={() => setMarkRemove((s) => {
                          const n = new Set(s);
                          if (n.has(a.id)) n.delete(a.id); else n.add(a.id);
                          return n;
                        })}
                      >
                        {off ? "撤销" : "×"}
                      </button>
                    )}
                  </span>
                );
              })}
              {!attendees.length && <span className="muted" style={{ fontSize: 12 }}>门单为空</span>}
            </div>
          </section>

          {excluded.length > 0 && (
            <section>
              <div className="k" style={{ marginBottom: 6 }}>已剔除（{excluded.length}）</div>
              <div className="note">
                自动合并入会名单<b>不会</b>把这些人加回来 —— 人工剔除优先于台账推断；要恢复请点下面的按钮。
              </div>
              <div className="att-row">
                {excluded.map((a) => {
                  const on = markRestore.has(a.id);
                  return (
                    <span key={a.id ?? a.name} className="pill muted" title={a.employeeId ? `工号 ${a.employeeId}` : undefined}>
                      <Avatar name={a.name} size={16} />{a.name}
                      <button
                        type="button"
                        className="pill-x"
                        onClick={() => setMarkRestore((s) => {
                          const n = new Set(s);
                          if (n.has(a.id)) n.delete(a.id); else n.add(a.id);
                          return n;
                        })}
                      >
                        {on ? "取消恢复" : "恢复"}
                      </button>
                    </span>
                  );
                })}
              </div>
            </section>
          )}

          <section>
            <div className="k" style={{ marginBottom: 6 }}>从组织架构加入</div>
            {/* 只读输入框 + 点击开选人弹窗（与登记会议同形，见 core/ui/OrgPickerDialog.jsx）。
                名单里已有的那些人在弹窗里是**置灰**而不是消失 —— excludeKeys 传的就是这份，
                少了它人可以重复勾同一个人然后被上限挡住，那头看不出为什么加不进去 */}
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
                本次要加入 {picked.length} 人
                <Button type="link" size="small" style={{ padding: 0, marginLeft: 6, height: "auto" }} onClick={() => setPicked([])}>清空</Button>
              </div>
            )}
          </section>
        </div>
      </Modal>

      <OrgPickerDialog
        open={pickerOpen}
        title="选择出席人员"
        picked={picked}
        max={50}
        excludeKeys={activeKeys}
        onNotice={(msg) => toast.info(msg)}
        onConfirm={(next) => { setPicked(next); setPickerOpen(false); }}
        onClose={() => setPickerOpen(false)}
      />

      <ConfirmModal
        open={askSave}
        danger
        title="确认把这些人的出席记录移出名单？"
        okText="确认保存"
        cancelText="返回检查"
        confirmLoading={busy}
        onCancel={() => setAskSave(false)}
        onOk={save}
      >
        <p style={{ fontSize: 13, lineHeight: 1.85 }}>
          将从<b>《{title || "本篇纪要"}》</b>的出席名单移出：
        </p>
        <p style={{ fontSize: 13, lineHeight: 1.9, margin: "6px 0" }}>
          {toRemove.map((a) => (
            <span key={a.id} className="pill" style={{ marginRight: 6 }}>
              {a.name}{a.employeeId ? `（${a.employeeId}）` : "（无工号）"}
            </span>
          ))}
        </p>
        <ul style={{ fontSize: 12.8, lineHeight: 1.9, margin: "8px 0 0", paddingLeft: 18, color: "var(--t2)" }}>
          <li>他们将<b>立刻读不到本篇正文</b>，退回到「仅能看到目录」。</li>
          <li>对这些人单独发放的<b>查阅授权会一并撤销</b>（只改名单不改已发的授权，等于没收回权利）。</li>
          <li>之后自动合并入会名单<b>不会把他们加回来</b>；要反悔可在「已剔除」里恢复。</li>
          {toRemove.some((a) => a.source === "joined") && (
            // 这条必须写出来: 台账仍记录"他进过这间房", 移出名单改变的是授权, 不是这个事实。
            // 不说清楚, 下一个人来问"名单里没他, 可他确实参会了"就又要从库里翻一遍。
            <li>入会台账<b>仍记录他们到过这场会议</b>，这里移出的只是名单与随之而来的阅读权限。</li>
          )}
        </ul>
      </ConfirmModal>
    </>
  );
}

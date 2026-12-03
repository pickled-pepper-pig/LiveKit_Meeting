// 「选择参与人」独立弹窗：antd Modal 壳 + 内嵌 OrgPicker。
//
// 为什么把壳单独抽出来：OrgPicker 刻意只管选人，弹窗壳、页签、提交动作都留在调用方（见它的文件头）。
// 但平台侧三个调用方（登记会议 / 修改出席名单 / 查问授权）要的壳是同一只 —— 标题不同、其余一致：
// 草稿态、确定才回传、底部一句"怎么取消已选"。三份各写一遍的话，第三份一定和前两份对不齐。
//
// 为什么不继续把两列列表内嵌进表单里：登记会议一次能选到 50 人，内嵌形态下"已选 chips"与
// 两列列表挤在同一块定高区域里（platform.css 的 .inv-picker 那一组规则就是为此改过两轮），
// 而表单本身也早已排满。独立成弹窗后两侧各自宽裕，也和门户侧高低温箱的「选择参与人」同形。
//
// 草稿态是这只壳的全部实质逻辑：打开时以调用方现有名单为初值，勾来勾去只动本地 state，
// 点「取消」或按 ESC 关闭即整体丢弃，点「确定」才一次性回传。调用方因此可以放心的把
// "改名单"这件事的后置动作（脏值判定、提交）挂在 onChange 上，不必自己再做一层撤销。
import React, { useEffect, useState } from "react";
import { Button, Modal } from "antd";
import OrgPicker from "./OrgPicker.jsx";

/**
 * @param {object} p
 * @param {boolean} p.open
 * @param {string} [p.title] 弹窗标题（三个调用方分别是「选择与会人员」「选择出席人员」「选择授权对象」）
 * @param {Array<{key,name,employeeId,deptName}>} p.picked 打开时带入的已选名单
 * @param {(next: Array) => void} p.onConfirm 点「确定」时回传（取消不回传）
 * @param {() => void} p.onClose
 * @param {number} [p.max=50] 人数上限，透传给 OrgPicker
 * @param {Iterable<string>} [p.excludeKeys] 不可再选的人，透传
 * @param {string} [p.blockedLabel] 置灰行的原因文案，透传
 * @param {(msg: string) => void} [p.onNotice] 超限等提示，透传给调用方的 toast 体系
 */
export default function OrgPickerDialog({
  open, title = "选择参与人", picked = [], onConfirm, onClose,
  max = 50, excludeKeys, blockedLabel, onNotice,
}) {
  const [draft, setDraft] = useState(picked);
  // 只在"由关到开"这一刻取初值：跟着 picked 走会让父组件的每次回填都把用户刚勾的刷掉。
  // 关掉不立刻清 draft —— 反正下次开弹层会重铺，清了下沿还会跳一下。
  useEffect(() => {
    if (open) setDraft(picked);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Modal
      // antd 把弹层渲染到 body 下，而 platform.css 的规则全部以 .plf 开头（同 RoomBookingFormModal）
      className="plf"
      open={open}
      title={title}
      width={720}
      onCancel={() => onClose?.()}
      footer={
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="muted" style={{ flex: 1, minWidth: 0, fontSize: 12, lineHeight: 1.6, textAlign: "left" }}>
            从左侧选择人员（点部门过滤、可全选；再次点击取消）· 已选 {draft.length} / {max} 人
          </span>
          <span className="row" style={{ gap: 8 }}>
            <Button onClick={() => onClose?.()}>取消</Button>
            <Button type="primary" onClick={() => onConfirm?.(draft)}>确定</Button>
          </span>
        </div>
      }
    >
      {/* 这层壳是样式作用域：OrgPicker 画的是 .inv-cols / .inv-pane 那一组裸类名，
          没有 .inv-picker 就取不到浅色主题下的配色与定高（platform.css） */}
      <div className="inv-picker">
        {/* 已选名单摊在弹窗里（列表下方那一排 chips，带 × 就地摘人）：勾完要能在点「确定」之前
            看清"到底选的是谁"，否则选错人得关掉重开。
            它限高自滚（platform.css 的 .inv-picker .inv-picked），不会把上面两列列表挤矮 ——
            理由写在那段注释里。 */}
        <OrgPicker
          picked={draft}
          onChange={setDraft}
          max={max}
          excludeKeys={excludeKeys}
          blockedLabel={blockedLabel}
          onNotice={onNotice}
        />
      </div>
    </Modal>
  );
}

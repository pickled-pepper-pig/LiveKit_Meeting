// 会议室台账的新增 / 修改表单（仅平台管理员可用）
//
// 为什么这一页现在能改了，而它曾经刻意做成只读：
// 台账的镜像表每轮被泛微 e-cology 同步任务整行覆盖，写进那些列等于写一份活不过下一轮同步的数据。
// 后端因此把本侧的值另记在一张同步任务作用范围之外的自管表里，读侧再把两份合并成页面看到的这一行。
// 落到表单上的后果有两条必须说清（下面各自有一处文案承担）：
//  1) 保存是**整表单覆写**这一间的生效值，不是只提交改动的那一列 —— 未改动的字段也要按原值一起回传；
//  2) 一旦保存过，这一间的名称、类型、容量、设施、说明、状态与照片就以本侧登记为准，
//     泛微侧后续再改那些列不再影响本页；归属区域是唯一的例外（有泛微镜像行时区域一律取泛微）。
//
// 权限：入口只对管理员显示，但真正的闸门在 token-service（它只认服务端推导出的 isAdmin）。
// 前端把按钮藏起来只是不让无关的人白填一次表单，不是安全边界。
import React, { useEffect, useMemo, useState } from "react";
import { AutoComplete, Button, Input, InputNumber, Modal, Radio } from "antd";
import { createRoomResource, updateRoomResource } from "../api.js";
import { toast } from "../toast.jsx";
import { POPUP_CLASS } from "../antdTheme.js";

const { TextArea } = Input;

/** 台账行的照片字段是逗号分隔的文本；表单里按一行一条编辑，提交前重拼回逗号串 */
const toLines = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean).join("\n");
const toUrls = (v) => String(v ?? "").split(/[\n,]/).map((s) => s.trim()).filter(Boolean).join(",");

/**
 * @param {object} p
 * @param {boolean} p.open
 * @param {object|null} p.room 台账行；null 表示新增一间房
 * @param {string[]} p.typeOptions 类型候选（取台账里已登记过的类型名，避免同义异写）
 * @param {string} p.area 新增时的默认归属区域（本页按区域收口，见 roomBookingShared 的 VISIBLE_AREA）
 * @param {() => void} p.onClose
 * @param {() => void} [p.onSaved] 保存成功后由页面重新取数
 */
export default function RoomFormModal({ open, room, typeOptions = [], area, onClose, onSaved }) {
  const editing = Boolean(room);
  // 泛微镜像行（source 非 '2'）没有"这一间是本侧造出来的"这回事，区域因此只读；
  // 本侧新增的行可以改自己的区域，那是这一行唯一的区域出处
  const areaLocked = editing && String(room?.source) !== "2";
  const [f, setF] = useState({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setF({
      roomName: room?.name ?? "",
      areaName: room?.area || area || "",
      roomTypeName: room?.roomType ?? "",
      allowMaxNum: room?.capacity ? Number(room.capacity) : null,
      equipment: room?.equipment ?? "",
      roomDesc: room?.description ?? "",
      activeFlag: String(room?.active ?? "1") === "0" ? "0" : "1",
      imageUrls: toLines(room?.imageUrls),
      remark: "",
    });
    setBusy(false);
  }, [open, room, area]);

  const set = (k) => (v) => setF((s) => ({ ...s, [k]: v }));
  const dirty = useMemo(() => {
    if (!open) return false;
    if (!String(f.roomName ?? "").trim()) return false; // 名称为空时不给提交，也不计作"有改动"
    if (!editing) return true;
    return (
      String(f.roomName ?? "").trim() !== String(room?.name ?? "")
      || String(f.roomTypeName ?? "") !== String(room?.roomType ?? "")
      || Number(f.allowMaxNum ?? 0) !== Number(room?.capacity || 0)
      || String(f.equipment ?? "") !== String(room?.equipment ?? "")
      || String(f.roomDesc ?? "") !== String(room?.description ?? "")
      || String(f.activeFlag) !== String(room?.active ?? "1")
      || toUrls(f.imageUrls) !== String(room?.imageUrls ?? "")
    );
  }, [open, editing, f, room]);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    const body = {
      roomName: String(f.roomName ?? "").trim(),
      areaName: String(f.areaName ?? "").trim(),
      roomTypeName: String(f.roomTypeName ?? "").trim(),
      allowMaxNum: f.allowMaxNum === null || f.allowMaxNum === "" ? null : Number(f.allowMaxNum),
      equipment: String(f.equipment ?? "").trim(),
      roomDesc: String(f.roomDesc ?? "").trim(),
      activeFlag: f.activeFlag === "0" ? "0" : "1",
      imageUrls: toUrls(f.imageUrls),
      remark: String(f.remark ?? "").trim(),
    };
    try {
      if (editing) await updateRoomResource(room.id, body);
      else await createRoomResource(body);
      toast.success(editing ? `已保存「${body.roomName}」` : `已新增会议室「${body.roomName}」`);
      onSaved?.();
      onClose?.();
    } catch (e) {
      // 后端把"名称重复""容量越界""照片链接不是完整地址"这些原因都写成了一句话，直接递给人看
      toast.error(e?.message || "保存失败，请稍后重试");
      setBusy(false);
    }
  };

  return (
    <Modal
      className="plf"
      open={open}
      title={editing ? `修改会议室 · ${room?.name || ""}` : "新增会议室"}
      width={620}
      onCancel={() => !busy && onClose?.()}
      footer={
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="muted" style={{ fontSize: 12 }}>
            {editing
              ? (dirty ? "保存后这一间以本侧登记值为准" : "改动会覆盖本侧登记值")
              : "本侧登记，泛微侧不产生改动"}
          </span>
          <span className="row" style={{ gap: 8 }}>
            <Button onClick={onClose} disabled={busy}>取消</Button>
            <Button type="primary" disabled={!dirty || busy} onClick={submit}>
              {busy ? "保存中…" : "保存"}
            </Button>
          </span>
        </div>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Field label="会议室名称" required>
          <Input size="small" maxLength={200} value={f.roomName} onChange={(e) => set("roomName")(e.target.value)} placeholder="如 12A301" />
        </Field>

        <Field label="归属区域" hint={areaLocked ? "区域以泛微台账为准，本页不改在管房间的区域" : "决定这一间出现在哪个区域的台账与日历上"}>
          <Input size="small" maxLength={100} disabled={areaLocked} value={f.areaName} onChange={(e) => set("areaName")(e.target.value)} />
        </Field>

        <Field label="类型" hint="取台账里已登记过的写法；留空为未分类">
          <AutoComplete
            size="small"
            popupClassName={POPUP_CLASS}
            options={typeOptions.map((v) => ({ value: v }))}
            value={f.roomTypeName}
            onChange={set("roomTypeName")}
            placeholder="如 对内 / 对外"
          />
        </Field>

        <Field label="容量" hint="单位人；留空表示未登记，页面显示「未填」">
          <InputNumber
            size="small"
            min={0}
            max={999}
            precision={0}
            style={{ width: 140 }}
            value={f.allowMaxNum}
            onChange={set("allowMaxNum")}
            placeholder="未登记"
          />
        </Field>

        <Field label="设施" hint="逗号分隔，如 投影仪,电视机显示屏,白板">
          <Input size="small" maxLength={500} value={f.equipment} onChange={(e) => set("equipment")(e.target.value)} />
        </Field>

        <Field label="说明">
          <TextArea rows={2} maxLength={500} value={f.roomDesc} onChange={(e) => set("roomDesc")(e.target.value)} placeholder="使用限制、人数上限说明等自由文本" />
        </Field>

        <Field label="状态" hint="停用不影响它已开过的会议，只是这一间不再算在用">
          <Radio.Group
            value={f.activeFlag}
            onChange={(e) => set("activeFlag")(e.target.value)}
            options={[{ value: "1", label: "启用" }, { value: "0", label: "停用" }]}
          />
        </Field>

        <Field label="照片链接" hint="一行一条完整地址（http/https）；台账照片列取第一条">
          <TextArea rows={2} value={f.imageUrls} onChange={(e) => set("imageUrls")(e.target.value)} placeholder="https://…" />
        </Field>

        <Field label="备注" hint="为什么覆盖泛微的值，随本侧登记留档">
          <Input size="small" maxLength={500} value={f.remark} onChange={(e) => set("remark")(e.target.value)} />
        </Field>

        {editing && String(room?.localEdited) === "1" && (
          <div className="note" style={{ fontSize: 12 }}>
            这一间已经是本侧登记值，泛微侧对这些列的后续改动不会反映到本页。
          </div>
        )}
      </div>
    </Modal>
  );
}

/** 一行标签 + 控件 + 可选的说明文字；台账表单九项同形，不为此引一套 Form 组件 */
function Field({ label, required, hint, children }) {
  return (
    <div>
      {/* 字号与色值就地写死：platform.css 的 .k 只在 .fld 之下有样式，而 .fld 是"详情只读格"
          （白底 + 内边距，为 .flds 栅格服务的），套进表单会把每个输入框包成一格卡片。
          同目录的 GrantAccessModal 也是裸 .k + 行内样式，这里与之保持一致 */}
      <div className="k" style={{ fontSize: 11.5, color: "var(--t3)", marginBottom: 4 }}>
        {label}
        {required ? <span style={{ color: "var(--warn, #b45309)", marginLeft: 4 }}>*</span> : null}
      </div>
      {children}
      {hint ? <div className="muted" style={{ fontSize: 11.5, marginTop: 3 }}>{hint}</div> : null}
    </div>
  );
}

// 「会议室管理」页(/room-admin) —— 会议室台账
//
// 数据来自内部门户库里的泛微 e-cology 会议室镜像表：一间房一行，区域、类型、容纳人数、设施
// 各占一列，由同步任务从泛微侧全量搬运。
//
// 新增与修改只对平台管理员开放，且**不写镜像列**：镜像列每轮被同步任务整行覆盖，写进去的值活不过
// 下一轮同步，届时无人说得出页面上那行值是谁改的。后端因此把本侧的值另记在同步作用范围之外的一张
// 自管表里，读侧再合并成这一页看到的行 —— 于是泛微侧登记错的容量能当场改对，泛微还没登记的房间
// 也能先摆上台账与日历。代价是这一间保存过之后就以本侧为准，页面用「已本地覆盖 / 本侧新增」标出来。
// 归属区域不受本侧登记影响（有泛微镜像行时区域一律取泛微），表单里那一栏对它是只读的。
//
// 筛选与搜索落在前端：代理层一次取全（页长由 token-service 的 BOOKING_ROOM_LEDGER_PAGE_SIZE 给足），
// 实测一百九十余间，前端再走一遍筛选省掉的是每次敲一个字的一次往返。
//
// 本页只展示 VISIBLE_AREA 那一个区域的房间，区域筛选与区域列随之撤下 —— 区域只剩一个时，
// 那一列九个字全是重复、那个下拉也只有一条可选，留着读起来像页面坏了。要放开范围改
// roomBookingShared.jsx 里那一处常量，别在这里再补一个筛选项。
import React, { useMemo, useState } from "react";
import { Button, Input, Modal, Select } from "antd";
import { listRoomResources } from "../api.js";
import { useMinutes } from "../MinutesContext.jsx";
import RoomFormModal from "../components/RoomFormModal.jsx";
import { Failed, TableSkeleton } from "../components/PageState.jsx";
import { useResource } from "../useResource.js";
import { POPUP_CLASS } from "../antdTheme.js";
import { IdentityGate, inVisibleArea, roomImgs, useBookingIdentity, VISIBLE_AREA } from "./roomBookingShared.jsx";
import "./roombooking.css";

/** 状态筛选。用后端下发的启用标志('1'/'0')而不是布尔或字典:
 *  该标志由泛微侧的状态列折算而来，页面上"启用"对应的字面量与后台字典(sys_normal_disable)
 *  的语义相反，所以这里禁止套字典、只做字符串比较 */
const ACTIVE_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "1", label: "启用" },
  { value: "0", label: "停用" },
];

/** 「区域」列已随只展示一个区域而撤下；说明列拿剩余宽度，故不设 w。
 *  照片列排最前：这是一眼认出「就是这间」的信息，扫台账时它比类型与容量都先被用到 */
const COLS = [
  { w: 220, k: "name", t: "会议室" },
  { w: 96, k: "images", t: "照片" },
  { w: 78, k: "roomType", t: "类型" },
  { w: 78, k: "capacity", t: "容量" },
  { w: 190, k: "equipment", t: "设施" },
  { k: "desc", t: "说明" },
  { w: 82, k: "active", t: "状态" },
];

/** 管理员才有的操作列。非管理员是整列不渲染，而不是每行挂一个点了会吃 403 的按钮 ——
 *  闸门在 token-service，这里少一列只是不让无关的人白点一次 */
const COL_OP = { w: 60, k: "op", t: "操作" };

/**
 * 一间房的实景照片。
 *
 * 无图给「—」而不是留空格: 空着的格子与"这一列没渲染出来"在表格里长得一样，
 * 而无图在这里是一件需要说清的事实（泛微侧本就没登记照片）。
 *
 * 点开走**弹窗**、不再跳新标签：照片是这一行台账的附属信息，为看一眼就把人甩到新标签、
 * 再手动关回来找回刚才那间房，读一张照片的成本比照片本身还高（原先是 `<a target=_blank>`）。
 *
 * 多张时在图下方给一排小图切换、当前这张描一圈：实测一间房最多三张，翻页控件与键盘导航
 * 在这个量级上是多余的复杂度，一排小图反而能先看清"这三张各拍的是哪一面"。
 */
function RoomThumbs({ room }) {
  const imgs = roomImgs(room);
  const [at, setAt] = useState(-1); // -1 = 未打开；否则是 imgs 的下标
  if (!imgs.length) return <span className="muted">—</span>;
  const name = room.name || "该房";
  const cur = at >= 0 ? at : 0;
  return (
    <>
      <button type="button" className="rb-thumb" onClick={() => setAt(0)} title={`看实景照片（该房共 ${imgs.length} 张）`}>
        <img src={imgs[0]} alt={`${name}实景`} loading="lazy" />
        {imgs.length > 1 ? <i>{imgs.length}</i> : null}
      </button>
      <Modal
        // antd 把弹层渲染到 body 下，而本页样式规则全以 .plf 开头 —— 不传这个类，
        // 弹窗里的 .rb-thumb/.muted 会退化成裸标签（同 BookingDetail 的处置）
        className="plf"
        open={at >= 0}
        title={`${name}　实景 ${cur + 1}/${imgs.length}`}
        width={720}
        footer={null}
        onCancel={() => setAt(-1)}
      >
        <img className="rb-big" src={imgs[cur]} alt={`${name}实景 ${cur + 1}`} />
        {imgs.length > 1 ? (
          <div className="rb-bigbar">
            {imgs.map((u, i) => (
              <button
                key={u}
                type="button"
                className={`rb-thumb sm${i === cur ? " on" : ""}`}
                onClick={() => setAt(i)}
                title={`第 ${i + 1} 张`}
              >
                <img src={u} alt={`${name}实景 ${i + 1}`} loading="lazy" />
              </button>
            ))}
          </div>
        ) : null}
      </Modal>
    </>
  );
}

export default function RoomAdminPage() {
  const me = useBookingIdentity();
  return (
    <div className="page rb-page page-fit">
      <IdentityGate me={me}>
        <AdminBody />
      </IdentityGate>
    </div>
  );
}

function AdminBody() {
  const res = useResource(() => listRoomResources(), []);
  const { isAdmin } = useMinutes();
  const [q, setQ] = useState("");
  const [active, setActive] = useState("");
  // 弹窗的两种打开方式合一：null=关着，{}=新增，{room:行}=修改。
  // 用一个状态而不是两个布尔，是为了让"同时开着新增和修改"这种状态在类型上就不存在
  const [form, setForm] = useState(null);

  const cols = isAdmin ? [...COLS, COL_OP] : COLS;

  // 先按区域收口，再进筛选。这里数出来的是"本页管的这几间房"，不是台账全量 ——
  // 顶上那句「共 N 间」报的必须是这个数，否则页面说"共 193 间"而表格里只有 37 行，
  // 读到的第一反应是自己筛错了，而不是本页有范围。
  const rowsRaw = useMemo(() => (res.data?.rows ?? []).filter((r) => inVisibleArea(r.area)), [res.data]);
  /** 台账全量间数，只用来在计数行里说清"范围外还有多少间没展示" */
  const totalAll = res.data?.rows?.length ?? 0;

  // 筛选落在前端，是与本仓"筛选/分页必须在服务端"约定的一处**有意例外**，判据是数据量:
  // 代理层已一次取全，再走服务端筛选只是把一次本地比对换成一次网络等待。
  // 该表若长到代理层一页取不下(见 token-service 的 BOOKING_ROOM_LEDGER_PAGE_SIZE 上限)，
  // 正确做法是给内部门户后端的列表接口加查询参数，而不是在这里加第二份分页组件。
  const rows = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return rowsRaw.filter((r) => {
      if (active && String(r.active ?? "") !== active) return false;
      if (!kw) return true;
      return [r.name, r.roomType, r.capacity, r.equipment, r.description]
        .some((v) => String(v ?? "").toLowerCase().includes(kw));
    });
  }, [rowsRaw, q, active]);

  const filtered = Boolean(q.trim() || active);

  /** 类型候选取台账里已登记过的写法：这一列在源侧是自由文本，给死选项会挡住新写法，
   *  给纯输入框又放任同义异写（「对内」与「内部」各算一类），故按现值给候选、允许自填 */
  const typeOptions = useMemo(
    () => [...new Set(rowsRaw.map((r) => String(r.roomType ?? "").trim()).filter(Boolean))].sort(),
    [rowsRaw]
  );

  return (
    <>
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="card-bd" style={{ padding: "13px 16px" }}>
          <div className="toolbar" style={{ margin: 0 }}>
            <div className="flt-item" style={{ minWidth: 260 }}>
              <span className="flt-cap">关键字</span>
              <Input
                size="small"
                allowClear
                style={{ width: 252 }}
                placeholder="名称 / 类型 / 容量 / 设施 / 说明"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
            <div className="flt-item">
              <span className="flt-cap">状态</span>
              <Select
                size="small"
                style={{ width: 112 }}
                popupClassName={POPUP_CLASS}
                popupMatchSelectWidth={false}
                value={active}
                onChange={setActive}
                options={ACTIVE_OPTIONS}
              />
            </div>
            <span className="sp" />
            <span className="muted" style={{ fontSize: 11.8 }}>
              只展示「{VISIBLE_AREA}」　·　共 {rowsRaw.length} 间
              {totalAll > rowsRaw.length ? `（台账另有 ${totalAll - rowsRaw.length} 间不在本页范围）` : ""}
              {filtered ? `　·　筛出 ${rows.length} 间` : ""}
            </span>
          </div>
        </div>
      </div>

      <div className="card fit">
        <div className="card-hd" style={{ flexWrap: "wrap", rowGap: 6 }}>
          <h3>会议室台账</h3>
          <span className="muted" style={{ fontSize: 11.8 }}>
            只展示「{VISIBLE_AREA}」区域；与泛微 e-cology 的会议室登记同源，停用一间房不影响它已开过的会议，只是这间房不再算在用
          </span>
          <span className="sp" />
          {isAdmin && (
            <Button size="small" type="primary" onClick={() => setForm({})}>新增会议室</Button>
          )}
        </div>
        <div className="card-bd fit-body" style={{ padding: 0 }}>
          {res.loading && !res.data ? (
            <TableSkeleton cols={cols.map((c) => c.w || 200)} rows={8} />
          ) : res.error ? (
            <Failed error={res.error} onRetry={res.reload} text="会议室台账加载失败" />
          ) : rows.length ? (
            <div className="tw">
              <table className="tbl" style={{ tableLayout: "fixed" }}>
                <colgroup>{cols.map((c) => <col key={c.k} style={c.w ? { width: c.w } : undefined} />)}</colgroup>
                <thead>
                  <tr>{cols.map((c) => <th key={c.k}>{c.t}</th>)}</tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} className={String(r.active) === "1" ? "" : "rb-dim"}>
                      <td className="rb-td-ell" title={r.name}>{r.name || "（无名）"}</td>
                      <td><RoomThumbs room={r} /></td>
                      <td>{r.roomType || <span className="muted">未分类</span>}</td>
                      <td>{r.capacity ? `${r.capacity} 人` : <span className="muted">未填</span>}</td>
                      <td className="rb-td-ell" title={r.equipment}>{r.equipment || <span className="muted">—</span>}</td>
                      <td className="rb-td-ell" title={r.description}>{r.description || <span className="muted">—</span>}</td>
                      <td>
                        {String(r.active) === "1"
                          ? <span className="pill on">启用</span>
                          : <span className="pill off">停用</span>}
                        {/* 这一间的值出自谁口必须看得出来: 本侧登记过的房间，泛微侧再改那些列都不影响本页，
                            不知道这一点的人会去泛微改，改完回来看见本页纹丝不动 */}
                        {String(r.source) === "2" ? (
                          <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>本侧新增</div>
                        ) : String(r.localEdited) === "1" ? (
                          <div className="muted" style={{ fontSize: 11, marginTop: 2 }} title="名称、类型、容量、设施、说明、状态与照片以本页登记值为准；归属区域仍随泛微">已本地覆盖</div>
                        ) : null}
                      </td>
                      {isAdmin && (
                        <td>
                          <button type="button" className="btn gh sm" onClick={() => setForm({ room: r })}>修改</button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty">
              <b>{rowsRaw.length ? "没有符合条件的会议室" : `「${VISIBLE_AREA}」区域下一间房间也没有`}</b>
              <div className="muted" style={{ marginTop: 6, maxWidth: 520 }}>
                {rowsRaw.length
                  ? "换个关键字或状态看看；停用项默认包含在「全部状态」里。"
                  : `本页只展示「${VISIBLE_AREA}」区域的房间。若确定泛微侧有房间，请先在台账里把它的区域登记为「${VISIBLE_AREA}」，或确认镜像同步已执行、会议室接口的发布已到当前环境。`}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 表单常驻挂载、靠 open 控制显隐：关掉再开时 RoomFormModal 的 useEffect 会按当前行重新装配初值，
          而保存成功后只 reload 台账、不重置这个状态 —— 弹窗此刻已经关了，不必替它操心 */}
      <RoomFormModal
        open={Boolean(form)}
        room={form?.room ?? null}
        typeOptions={typeOptions}
        area={VISIBLE_AREA}
        onClose={() => setForm(null)}
        onSaved={res.reload}
      />
    </>
  );
}

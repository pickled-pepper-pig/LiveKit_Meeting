// 查阅授权(/grants) —— 原型 PAGES.grant(第 1702-1752 行)的 React 版
//
// 这一页只有一条硬规矩: **审批权只看行上的 canDecide**。
// 它由服务端按「管理员 ∨ 该场主持人 ∨ 该场名单内的人」算好随每行下发
// (见 token-service shapeAccessRequestRow 与 gateway minuteVisExpr 的同源判定)。
// 前端一旦改成"我是管理员就全部可批"或"标题看着像我的会就让我批", 就会出现
// 界面给了按钮、点下去 403 的两套口径 —— 历史会议页已经在这上面返工过一次。
//
// 三个页签的取参都走服务端(status/scope/mine), 不在前端过滤大列表:
// "待我审批"的集合会随身份与范围变化, 前端自算等于把权限判断又写一遍。唯一在前端做的一次
// 显隐过滤是"pending 行里挑出 canDecide 为真的那些"(见 todoRows) —— 判据仍是服务端的旗标。
//
// 「我发出的授权」(key=done) 的口径: **我批准放行**的申请(服务端 granted=1 按 decidedBy=me
// 过滤, 只取 approved) —— 每一条都是一笔真实生效的授权, 卡上带「撤销授权」可随时收回。
// 它与「我发起的申请」是两个方向: 前者是我给别人的权利, 后者是我向别人要的权利。
import React, { useCallback, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Button, DatePicker, Modal, Select, Tabs } from "antd";
import dayjs from "dayjs";
import { useMinutes } from "../MinutesContext.jsx";
import {
  createAccessRequest, decideAccessRequest, fmtDay, fmtYMDHM, listAccessRequests, revokeAccessGrant, withdrawAccessRequest,
} from "../api.js";
import { POPUP_CLASS } from "../antdTheme.js";
import useResource from "../useResource.js";
import { PLATFORM_PATHS } from "../routes.jsx";
import { gotoMinuteTab } from "../../core/portalTabs.js";
import { Failed, Loading } from "../components/PageState.jsx";
import Icon from "../icons.jsx";
import { toast } from "../toast.jsx";
import "./peripherals.css";

/** 页签(原型 groups[] 的 k/n, 逐字)。副标随身份变的那句见 tabSub */
const GRANT_TABS = [
  { key: "todo", label: "待我授权" },
  { key: "mine", label: "我发起的申请" },
  { key: "done", label: "我发出的授权" },
];

/** 页签副标(原型 groups[].s)。todo 那句按管理员/普通成员分两写, 与原型 isAdmin() 一致 */
function tabSub(key, isAdmin) {
  if (key === "todo") return isAdmin ? "全部查阅申请由管理员处理" : "你主持或参会的会议，可由你授权";
  if (key === "mine") return "以当前身份提出的查阅请求";
  // done 页签列的是"我批出去的权利", 与"我发起的申请"方向相反, 副标把这层关系点明。
  return "你批准放行的查阅授权，可随时收回";
}

/** 每页取回的行数。三个页签的计数 pill 用的就是这一页里的行数, 超过时要留意(见下方 capped 说明) */
const PAGE_SIZE = 50;

/** 时间筛选预设(与集团概览同一套词): 值即"天数", all/custom 是两种特殊态 */
const RANGE_OPTIONS = [["all", "全部时间"], ["7", "近 7 天"], ["30", "近 30 天"], ["90", "近一季"], ["custom", "自定义…"]];

const isoDay = (d) => d.toISOString().slice(0, 10);

/** 预设 → 起始日(含): 从今天往回数 N 天, 不设止日 */
function presetFrom(range) {
  const days = Number(range);
  if (!days) return "";
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return isoDay(d);
}

/** 状态 → 文案与配色(原型 card() 里那三元, 逐字)。approved 的文案在 GrantCard 里按
 * 生效级别细分: 只读=「正文可读」, 读写=「可修订」—— 申请单本身看不到这个差别。 */
const STATUS = {
  pending: { text: "等待处理", style: { color: "#e07800", borderColor: "#f2d9b3" } },
  approved: { text: "已批准 · 正文可读", style: { color: "var(--green)", borderColor: "#bfe6cd", background: "var(--green-s)" } },
  rejected: { text: "已拒绝", style: { color: "#d9363e", borderColor: "#d9363e33" } },
};

/** 申请诉求/生效级别的展示词。后端把一切不认识的值都归成 read, 这里不用再防 */
const LEVEL_LABEL = { read: "只读", write: "读写" };

const numOr = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

/** 名字首字圆片(原型 ava(name, 20)): 只做视觉归属, 不参与任何判断 */
function Initials({ name }) {
  const n = String(name || "?").trim();
  return <span className="ini">{n.slice(0, 1)}</span>;
}

/**
 * 三个页签共用的一张列表(2026-10-22 从卡片流改成表格): 一套列定义, 按方向增减列。
 *   todo  申请者 | 纪要 | 希望级别 | 理由 | 时间 | 操作
 *   mine         | 纪要 | 希望级别 | 理由 | 时间 | 状态 | 审批人 | 操作
 *   done  申请者 | 纪要 | 希望级别 | 理由 | 时间 | 状态 | 审批人 | 撤销
 * 审批权只看行上的 canDecide(页签取数时已按服务端旗标过滤), 这里不重判。
 */
function GrantTable({ tab, rows, me, busy, pendingWriteSet, onDecide, onWithdraw, onRevoke, onUpgrade, onOpen }) {
  const withStatus = tab !== "todo";
  const withApplicant = tab !== "mine";
  return (
    <div className="tw" style={{ overflow: "visible" }}>
      {/* fixed 布局: auto 下长标题列会无限抢宽, 把右侧操作列挤到按钮里的"撤销授权"
          竖折成两行(2026-10-22 实测)。列宽按下发的 width 生效, 会议主题吃掉剩余,
          超长由 .g-link 省略号收口(hover 看全名)。 */}
      <table className="tbl" style={{ tableLayout: "fixed" }}>
        <thead>
          <tr>
            {withApplicant ? <th style={{ width: 118 }}>申请者</th> : null}
            <th>会议主题</th>
            <th style={{ width: 76 }}>希望级别</th>
            <th style={{ width: 240 }}>申请理由</th>
            <th style={{ width: 140 }}>申请时间</th>
            {withStatus ? <th style={{ width: 138 }}>状态</th> : null}
            {withStatus ? <th style={{ width: 152 }}>审批人</th> : null}
            {/* 左对齐(2026-10-22): 右对齐会把按钮钉到屏幕最右, 与审批人之间拉出一大段空白,
                视线要横跨整行才能找到动作; 贴着审批人排, 一行读下来动线不断 */}
            <th style={{ width: 126 }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const st = STATUS[r.status] || STATUS.pending;
            const decided = r.status !== "pending";
            // 已批准但生效级别为空 = 授权已被撤销(撤销删的是 AccessGrant 行, 申请单停在
            // approved)。此时显示「已批准 · 正文可读」就是在撒谎 —— 用户明明已经读不了。
            const revoked = r.status === "approved" && r.grantedLevel == null;
            // pill 回答"这笔申请批成了什么"(历史), 不是"这人现在是什么权"(grantedLevel 按
            // (篇,人) 共享, 升级读写后老只读单若跟着它显示就会谎报历史)。
            const pill = (
              <span className="pill" style={revoked
                ? { color: "#5a6675", borderColor: "#d7dee8", background: "var(--panel-2, #f2f5f9)" }
                : r.status === "approved" && r.accessLevel === "write" && r.grantedLevel === "write"
                  ? { color: "var(--pri)", borderColor: "var(--pri-b)", background: "var(--pri-s)" }
                  : st.style}>
                {revoked
                  ? "授权已撤销"
                  : r.status === "approved"
                    ? r.accessLevel === "write" && r.grantedLevel === "write" ? "已批准 · 可修订" : "已批准 · 正文可读"
                    : st.text}
              </span>
            );
            return (
              <tr key={r.id}>
                {withApplicant ? (
                  <td>
                    <span className="g-user">
                      <Initials name={r.applicant} />{r.applicant === me ? "我" : (r.applicant || "—")}
                    </span>
                  </td>
                ) : null}
                <td>
                  {/* fixed 列宽下标题会被省略号截断, title 给全名而不是 code */}
                  <a className="g-link" onClick={() => onOpen(r)} title={r.minuteTitle || r.code || undefined}>
                    {r.minuteTitle || r.code || "（该篇已不在可见范围）"}
                  </a>
                </td>
                <td>
                  {/* 诉求级别: 读写比只读多给一组写权, 染橙色让人多看一眼再决定 */}
                  <span className={`pill g-ask${r.accessLevel === "write" ? " write" : ""}`}
                    title={r.accessLevel === "write" ? "申请人希望获得内容修订权" : "申请人仅希望查阅"}>
                    {LEVEL_LABEL[r.accessLevel] || "只读"}
                  </span>
                </td>
                <td className="g-reason" title={r.reason || undefined}>{r.reason || "—"}</td>
                <td className="g-time" style={{ whiteSpace: "nowrap" }}><Icon name="clock" /> {fmtYMDHM(r.createdAt)}</td>
                {withStatus ? <td>{pill}</td> : null}
                {withStatus ? (
                  <td style={{ whiteSpace: "nowrap", fontSize: "11.8px", color: "var(--t3)" }}>
                    {decided && !revoked
                      ? <>✓ {r.decidedBy || "—"}{r.decidedAt ? <span style={{ marginLeft: 6 }}>{fmtDay(r.decidedAt)}</span> : null}</>
                      : "—"}
                  </td>
                ) : null}
                <td style={{ whiteSpace: "nowrap" }}>
                  {tab === "todo" ? (
                    <>
                      {/* 批准钮跟诉求走: 申请人要什么就批什么; 真想改级别走撤销/重批的既有流程 */}
                      {r.accessLevel === "write" ? (
                        <Button type="primary" size="small" disabled={!!busy} onClick={() => onDecide(r, "approved", "write")}>
                          <Icon name="check" />批为读写
                        </Button>
                      ) : (
                        <Button type="primary" size="small" disabled={!!busy} onClick={() => onDecide(r, "approved", "read")}>
                          <Icon name="check" />批为只读
                        </Button>
                      )}
                      <Button size="small" danger disabled={!!busy} style={{ marginLeft: 6 }} onClick={() => onDecide(r, "rejected")}>
                        拒绝
                      </Button>
                    </>
                  ) : tab === "mine" ? (
                    !decided ? (
                      <Button size="small" disabled={!!busy} onClick={() => onWithdraw(r)}>撤回申请</Button>
                    ) : r.grantedLevel === "read" ? (
                      /* 升级入口: 另起一笔 write 诉求走完整审批, 不动已生效的读权;
                         同一篇已有待批写单时置灰防重复提交 */
                      <Button
                        size="small"
                        type="primary"
                        disabled={!!busy || pendingWriteSet.has(r.code)}
                        title={pendingWriteSet.has(r.code) ? "已有读写申请在审批中" : "在现有只读授权基础上，追加申请内容修订权"}
                        onClick={() => onUpgrade(r)}
                      >
                        {pendingWriteSet.has(r.code) ? "读写审批中" : "申请读写"}
                      </Button>
                    ) : <span className="muted">—</span>
                  ) : onRevoke && !revoked ? (
                    /* 服务端没给"这条能不能被我撤"的旗标, 按钮照旧显示, 点下去由服务端裁决
                       (无权时 403 并显示它的理由)。已撤销时再点只会删到 0 行, 隐藏。 */
                    <Button
                      size="small"
                      disabled={!!busy}
                      title={`撤销后该用户回到「仅目录」状态（当前级别：${LEVEL_LABEL[r.grantedLevel || r.accessLevel] || "只读"}）`}
                      onClick={() => onRevoke(r)}
                    >
                      撤销授权
                    </Button>
                  ) : <span className="muted">—</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function GrantsPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { scope, identity, isAdmin } = useMinutes();

  const tabRaw = params.get("tab") || "todo";
  const tab = GRANT_TABS.some((t) => t.key === tabRaw) ? tabRaw : "todo";
  const cur = GRANT_TABS.find((t) => t.key === tab);

  // 与原型同形状: 一次把两份行集取回, 三个页签都从它们派生(原型是一个 REQ 数组派生三个视图)。
  // 代价是多一次请求, 换来的是三个页签的计数 pill 能同时是真的(原型每个页签后面都带数)。
  const pendingList = useResource(
    () => listAccessRequests({ scope, status: "pending", page: 1, pageSize: PAGE_SIZE }),
    [scope],
  );
  const myList = useResource(
    () => listAccessRequests({ scope, mine: true, page: 1, pageSize: PAGE_SIZE }),
    [scope],
  );
  // 我发出的授权 = 我批准放行的申请(服务端 granted=1: approved ∨ decidedBy=me)。
  // 独立于 mine 取: 两页签方向相反(给别人 / 向别人要), 混用一份行集会把口径搅在一起。
  const grantedList = useResource(
    () => listAccessRequests({ scope, granted: true, page: 1, pageSize: PAGE_SIZE }),
    [scope],
  );

  const pendingRows = useMemo(() => (Array.isArray(pendingList.data?.rows) ? pendingList.data.rows : []), [pendingList.data]);
  const mineRows = useMemo(() => (Array.isArray(myList.data?.rows) ? myList.data.rows : []), [myList.data]);
  // 待我授权 = 服务端 pending 集合里 canDecide 为真的那些(只是显隐过滤, 判断本身没重写)
  const todoRows0 = useMemo(() => pendingRows.filter((r) => r.canDecide), [pendingRows]);
  const grantedRows0 = useMemo(() => (Array.isArray(grantedList.data?.rows) ? grantedList.data.rows : []), [grantedList.data]);

  // —— 时间筛选(按「申请时间」createdAt) ——
  // 接口不吃 from/to(/access-requests 的入参白名单里没有日期, 见 api.js listAccessRequests),
  // 所以这是对已取回行集(每页签 ≤50 条)的前端过滤: 用于"从最近往回找", 不承担翻页考古。
  const [range, setRange] = useState("all");
  const [custom, setCustom] = useState({ from: "", to: "" });
  const bounds = useMemo(() => {
    if (range === "custom") return { from: custom.from, to: custom.to };
    return { from: presetFrom(range), to: "" };
  }, [range, custom]);
  const filterActive = range !== "all";
  const onRange = useCallback((v) => {
    setRange(v);
    if (v !== "custom") setCustom({ from: "", to: "" }); // 切回预设时清掉自定义残留: 否则预设会带上上次手选的区间
  }, []);
  const inRange = useCallback((r) => {
    const d = String(r.createdAt || "").slice(0, 10);
    if (!d) return true; // 没有申请时间的行不按条件剔除: 宁可多看一条, 不静默吞单
    if (bounds.from && d < bounds.from) return false;
    if (bounds.to && d > bounds.to) return false;
    return true;
  }, [bounds]);
  const todoRows = useMemo(() => (filterActive ? todoRows0.filter(inRange) : todoRows0), [todoRows0, filterActive, inRange]);
  const mineRowsF = useMemo(() => (filterActive ? mineRows.filter(inRange) : mineRows), [mineRows, filterActive, inRange]);
  const grantedRows = useMemo(() => (filterActive ? grantedRows0.filter(inRange) : grantedRows0), [grantedRows0, filterActive, inRange]);

  // 当前页签的数据源: 加载态与错误态各跟各的, 一块挂了不会把另两个页签也打死
  const src = tab === "todo" ? pendingList : tab === "done" ? grantedList : myList;
  const rows = tab === "todo" ? todoRows : tab === "done" ? grantedRows : mineRowsF;
  const counts = {
    todo: todoRows.length,
    // 「我发起的申请」的总数取服务端 total(含已处理), 而不是这一页的行数 —— 历史攒多了
    // 之后页内计数必然偏小, 而它同时是工作台跳过来的深链要核对的那个数。
    // 但时间筛选生效时 total 就不是这个口径了, 只能退回过滤后的行数。
    mine: filterActive ? mineRowsF.length : numOr(myList.data?.total, mineRows.length),
    done: grantedRows.length,
  };

  const [busyId, setBusyId] = useState("");
  const [revokeRow, setRevokeRow] = useState(null);
  const [revoking, setRevoking] = useState(false);

  const setTab = useCallback((key) => {
    const next = new URLSearchParams(params);
    next.set("tab", key);
    setParams(next, { replace: true });
  }, [params, setParams]);

  /** 审批/撤回/撤销后三份行集一起重取: 同一行会同时改变 todo、mine 与 done 的内容 */
  const refresh = useCallback(() => {
    pendingList.reload();
    myList.reload();
    grantedList.reload();
  }, [pendingList, myList, grantedList]);

  const decide = useCallback(async (row, decision, level) => {
    if (busyId) return;
    setBusyId(row.id);
    try {
      await decideAccessRequest(row.id, { decision, level });
      // 两句文案照原型 approve / deny 的 toast; "同意并可修订"再多说一句权利边界
      if (decision === "approved") {
        toast.success(level === "write"
          ? `已同意：${row.applicant || "申请人"} 可修订这篇的正文与摘要（密级等档案设置除外）`
          : `已同意：${row.applicant || "申请人"} 现在可以读这篇的正文与录音`);
      } else {
        toast.info("已拒绝该申请，申请人可在「我发起的申请」中看到状态");
      }
      refresh();
    } catch (e) {
      toast.error(e.message || "审批失败");
      refresh(); // 失败常见原因是"已经被别人批掉了", 重取一次让界面回到真相
    } finally {
      setBusyId("");
    }
  }, [busyId, refresh]);

  const withdraw = useCallback(async (row) => {
    if (busyId) return;
    setBusyId(row.id);
    try {
      await withdrawAccessRequest(row.id);
      toast.success("已撤回申请");
      refresh();
    } catch (e) {
      // 404 = 这条已经不是你的(或已不在可见范围); 409 = 它已被处理, 撤回这条路走不通。
      // 两种都以服务端的说法为准显示, 并顺手重取列表 —— 用户看到的应当是它真正的下场。
      toast.error(e.message || "撤回失败");
      refresh();
    } finally {
      setBusyId("");
    }
  }, [busyId, refresh]);

  const revoke = useCallback(async (row) => {
    if (revoking) return;
    setRevoking(true);
    try {
      await revokeAccessGrant({ code: row.code, grantee: row.applicant });
      toast.success(`已撤销 ${row.applicant || "该用户"} 对 ${row.code} 的查阅权`);
      setRevokeRow(null);
      refresh();
    } catch (e) {
      toast.error(e.message || "撤销失败");
    } finally {
      setRevoking(false);
    }
  }, [refresh, revoking]);

  // 只读被授权人的升级申请: 在既有 approved 读单之外**新建**一笔 write 诉求单, 走完整
  // 的新一轮审批 —— 不动已生效的读权。理由沿用原单(申请人自己写过的话, 审批人还是要看的)。
  const upgrade = useCallback(async (row) => {
    if (busyId) return;
    setBusyId(row.id);
    try {
      await createAccessRequest({ code: row.code, reason: row.reason || "", level: "write" });
      toast.success("读写申请已提交，等待审批");
      refresh();
    } catch (e) {
      toast.error(e.message || "提交失败");
    } finally {
      setBusyId("");
    }
  }, [busyId, refresh]);

  // 同一篇已有待批的写单时置灰「申请读写」, 防止重复提交(服务端虽会复用 pending 单, 界面不说清就是谜)
  const minePendingWrite = useMemo(() => {
    const s = new Set();
    for (const x of mineRows) {
      if (x.status === "pending" && x.accessLevel === "write") s.add(x.code);
    }
    return s;
  }, [mineRows]);

  return (
    <div className="page page-fit">
      {/* ---------- 时间筛选条(按申请时间): 与集团概览/纪要管理库的筛选条同一副面孔 ---------- */}
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="card-bd" style={{ padding: "13px 16px" }}>
          <div className="toolbar" style={{ columnGap: 22 }}>
            <span className="flt-item">
              <span className="flt-cap">时间</span>
              <Select
                value={range}
                onChange={onRange}
                popupClassName={POPUP_CLASS}
                popupMatchSelectWidth={false}
                style={{ minWidth: 126 }}
                title="按申请时间筛选三个页签的列表（在本页取回的最近 50 条内过滤）"
                options={RANGE_OPTIONS.map(([v, n]) => ({ value: v, label: n }))}
              />
              {range === "custom" ? (
                <DatePicker
                  size="small"
                  style={{ width: 128 }}
                  allowClear={false}
                  popupClassName={POPUP_CLASS}
                  format="YYYY-MM-DD"
                  aria-label="起始日期"
                  value={custom.from ? dayjs(custom.from) : null}
                  onChange={(_, s) => setCustom((c) => ({ ...c, from: typeof s === "string" ? s : "" }))}
                />
              ) : null}
            </span>
            {range === "custom" ? (
              <span className="flt-item">
                <span className="flt-cap">至</span>
                <DatePicker
                  size="small"
                  style={{ width: 128 }}
                  allowClear={false}
                  popupClassName={POPUP_CLASS}
                  format="YYYY-MM-DD"
                  aria-label="截止日期"
                  value={custom.to ? dayjs(custom.to) : null}
                  onChange={(_, s) => setCustom((c) => ({ ...c, to: typeof s === "string" ? s : "" }))}
                />
              </span>
            ) : null}
          </div>
        </div>
      </div>

      {/* 页签与列表合进同一张白卡(2026-10-22, 参照纪要详情页的样子): 原先薄页签卡与列表
          卡分成两块, 中间隔着灰底, 用户觉得碎。页签都带计数 pill。
          fit = 本页唯一吃剩余高度的一块: 一屏放不下时在卡体里滚, 页签条与卡头不动 */}
      <div className="card fit">
        <div className="g-tabs">
          <Tabs
            activeKey={tab}
            onChange={setTab}
            items={GRANT_TABS.map((t) => ({
              key: t.key,
              label: <>{t.label}<span className="pill" style={{ fontSize: "10.5px", padding: "0 6px" }}>{counts[t.key]}</span></>,
            }))}
          />
        </div>
        <div className="card-hd" style={{ flexWrap: "wrap", rowGap: 6 }}>
          <h3>{cur.label}</h3>
          <span className="sub">{tabSub(tab, isAdmin)}</span>
          <span className="sp" />
          {!identity ? (
            <span className="pill" style={{ color: "var(--orange)", borderColor: "#f2d9b3" }} title="没有验签身份就认不出哪些申请是你的、你能批哪些">
              <Icon name="warn" />未登录（匿名）
            </span>
          ) : null}
          <span className="pill">{counts[tab]} 条{filterActive ? " · 已按时间筛选" : ""}</span>
        </div>
        <div className="card-bd fit-body" style={{ padding: 0 }}>
          {src.loading && !src.data ? (
            <Loading />
          ) : src.error ? (
            <Failed error={src.error} onRetry={src.reload} />
          ) : rows.length ? (
            <>
              <GrantTable
                tab={tab}
                rows={rows}
                me={identity}
                busy={!!busyId}
                pendingWriteSet={minePendingWrite}
                onDecide={decide}
                onWithdraw={withdraw}
                onRevoke={tab === "done" && rows.some((x) => x.grantedLevel != null) ? setRevokeRow : null}
                onUpgrade={upgrade}
                onOpen={(row) => gotoMinuteTab(navigate, PLATFORM_PATHS.minute(row.code), row.minuteTitle)}
              />
              {/* 服务端 total 与本页行数的差要说出口: 否则"我发起的申请 87 条"底下只有 50 行,
                  读起来像是有一笔笔申请被吞了。原型没有分页(它的 REQ 就几十条), 真库会有。 */}
              {tab === "mine" && counts.mine > rows.length ? (
                <div className="snote" style={{ padding: "10px 16px 12px" }}>
                  共 {counts.mine} 条，这里只列出最近 {rows.length} 条。
                </div>
              ) : null}
            </>
          ) : (
            <div className="empty" style={{ padding: "26px" }}>暂无</div>
          )}
        </div>
      </div>

      {/* 撤销确认框做成受控 Modal 而不用 Modal.confirm: 后者是 antd 的静态方法,
          在 React 19 下走独立渲染根、拿不到 ConfigProvider 的 locale/主题(本项目的
          toast.jsx 顶部就是为此写的同一套理由)。 */}
      <Modal
        open={!!revokeRow}
        onCancel={() => !revoking && setRevokeRow(null)}
        width={460}
        className="plf"
        title="撤销该篇的查阅权？"
        maskClosable={!revoking}
        keyboard={!revoking}
        footer={
          <div className="row" style={{ gap: 9, justifyContent: "flex-end" }}>
            <Button disabled={revoking} onClick={() => setRevokeRow(null)}>取消</Button>
            <Button type="primary" disabled={revoking} onClick={() => revoke(revokeRow)}>
              {revoking ? "撤销中…" : "确认撤销"}
            </Button>
          </div>
        }
      >
        {revokeRow ? (
          <div className="note note-warn">
            <Icon name="key" />　{revokeRow.applicant || "该用户"} 将立刻读不到
            <b>《{revokeRow.minuteTitle || revokeRow.code}》</b>的正文，回到「仅目录」状态。
            这一操作只影响该用户对这一篇的查阅权，不影响其他人。
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

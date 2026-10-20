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
import { Button, Modal, Tabs } from "antd";
import { useMinutes } from "../MinutesContext.jsx";
import {
  createAccessRequest, decideAccessRequest, fmtDay, fmtYMDHM, listAccessRequests, revokeAccessGrant, withdrawAccessRequest,
} from "../api.js";
import useResource from "../useResource.js";
import { PLATFORM_PATHS } from "../routes.jsx";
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
 * 一张申请卡(原型 card(r, can) 的第 1707-1731 行)。
 *
 * 原型的 .gt 在标题后还挂一枚红色「涉密」pill, 但查阅申请行上没有涉密标记
 * (shapeAccessRequestRow 给的字段里没有 visibility/restricted, 而涉密篇目对非参会人
 * 根本不出现在任何列表里) —— 前端不猜, 所以这一枚不渲染。
 */
function GrantCard({ r, me, can, busy, upgradePending, onDecide, onWithdraw, onRevoke, onUpgrade, onOpen }) {
  const st = STATUS[r.status] || STATUS.pending;
  const decided = r.status !== "pending";
  // 已批准但生效级别为空 = 授权已被撤销(撤销删的是 AccessGrant 行, 申请单停在 approved)。
  // 此时再显示「已批准 · 正文可读」就是在撒谎 —— 用户明明已经读不了。
  const revoked = r.status === "approved" && r.grantedLevel == null;
  // 生效级别优先于诉求: 已批准后卡片回答的是"这人现在是什么权"
  const levelText = LEVEL_LABEL[r.grantedLevel || r.accessLevel] || "只读";
  return (
    <div className={`gcard st-${r.status}${revoked ? " revoked" : ""}${can ? " can" : ""}`}>
      <div className="g-main">
        <div className="g-head">
          <span className="g-user"><Initials name={r.applicant} />{r.applicant === me ? "我" : (r.applicant || "—")}</span>
          <span className="g-ask">申请查阅</span>
          {/* 申请人的诉求级别要一眼可见 —— 读写比只读多给一组写权, 染橙色让人多看一眼再点。 */}
          <span
            className="pill"
            style={r.accessLevel === "write"
              ? { color: "#b06c0f", borderColor: "#f2d9b3", background: "var(--orange-s)" }
              : { color: "var(--pri)", borderColor: "var(--pri-b)", background: "var(--pri-s)" }}
            title={r.accessLevel === "write" ? "申请人希望获得内容修订权" : "申请人仅希望查阅"}
          >
            诉求：{LEVEL_LABEL[r.accessLevel] || "只读"}
          </span>
          <span className="sp" />
          <span className="g-time"><Icon name="clock" /> {fmtYMDHM(r.createdAt)}</span>
        </div>
        <div className="gt"><a onClick={() => onOpen(r)}>{r.minuteTitle || r.code || "（该篇已不在可见范围）"}</a></div>
        {r.reason ? <div className="gw">{r.reason}</div> : null}
      </div>
      {/* 决策栏: 三种处境各给一列 —— 待我批=三颗决定钮; 我的待批=状态+撤回; 已决=结果+审批人+撤销。
          与内容列用虚线隔开, 动作区一眼可寻址。 */}
      <div className="g-side">
        {can ? (
          <>
            {/* 批准钮跟诉求走: 申请人要什么就批什么(蓝=主操作), 不再两颗并排让审批人猜。
                真想改级别, 走撤销/重批的既有流程。 */}
            {r.accessLevel === "write" ? (
              <Button type="primary" size="small" disabled={!!busy} onClick={() => onDecide(r, "approved", "write")}>
                <Icon name="check" />批为读写
              </Button>
            ) : (
              <Button type="primary" size="small" disabled={!!busy} onClick={() => onDecide(r, "approved", "read")}>
                <Icon name="check" />批为只读
              </Button>
            )}
            <Button size="small" danger disabled={!!busy} onClick={() => onDecide(r, "rejected")}>
              拒绝
            </Button>
          </>
        ) : !decided ? (
          <>
            <span className="pill" style={st.style}>{st.text}</span>
            <span className="g-by">待管理员或参会人审批</span>
            <Button size="small" disabled={!!busy} onClick={() => onWithdraw(r)}>
              撤回申请
            </Button>
          </>
        ) : (
          <>
            {/* pill 回答"**这笔申请**批成了什么", 不是"这人现在是什么权": grantedLevel 是
                按(篇,人)共享的一行, 升级读写后老只读单若跟着它显示就会谎报历史。
                口径: 只读诉求永远批的是只读; 读写诉求看审批人实际给的级别(可能降级只读)。
                配色: 正文可读=绿(既有), 可修订=主题蓝 —— 与「批为读写」主按钮同色系, 一眼区分权级。 */}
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
            {/* 审批人与时间 deliberate 两排: 挤一行时日期会被折得七零八落 */}
            <span className="g-by">
              {revoked ? (
                <span>权利已收回，可重新申请</span>
              ) : (
                <>
                  <span><Icon name="check" /> {r.decidedBy || "—"}</span>
                  {r.decidedAt ? <span>{fmtDay(r.decidedAt)}</span> : null}
                </>
              )}
            </span>
            {/* 申请人侧的升级入口: 我这笔 approved 只读还活着, 点了再走一轮 write 诉求的
                新审批(服务端查重只复用 pending 单, 不会动到已生效的读权)。同一 code 已有
                待批的写单时置灰防重复提交。撤销按钮只属于审批人视角(onRevoke 只在
                done 页签传入), 两颗不会同时出现。 */}
            {onUpgrade && r.grantedLevel === "read" ? (
              <Button
                size="small"
                type="primary"
                disabled={!!busy || upgradePending}
                title={upgradePending ? "已有读写申请在审批中" : "在现有只读授权基础上，追加申请内容修订权"}
                onClick={() => onUpgrade(r)}
              >
                {upgradePending ? "读写审批中" : "申请读写"}
              </Button>
            ) : null}
            {/* 原型这里没有任何按钮(它的历史授权是只读列表)。撤销放行是接了真接口后才
                补上的一颗 —— 服务端没有给出"这条能不能被我撤"的旗标, 所以按钮照旧显示,
                点下去由服务端裁决(无权时返回 403 并把它的理由显示出来)。 */}
            {/* 授权已撤销时按钮没有意义(再点只会删到 0 行), 隐藏。 */}
            {onRevoke && !revoked ? (
              <Button
                size="small"
                disabled={!!busy}
                title={`撤销后该用户回到「仅目录」状态（当前级别：${levelText}）`}
                onClick={() => onRevoke(r)}
              >
                撤销授权
              </Button>
            ) : null}
          </>
        )}
      </div>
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
  const todoRows = useMemo(() => pendingRows.filter((r) => r.canDecide), [pendingRows]);
  const grantedRows = useMemo(() => (Array.isArray(grantedList.data?.rows) ? grantedList.data.rows : []), [grantedList.data]);

  // 当前页签的数据源: 加载态与错误态各跟各的, 一块挂了不会把另两个页签也打死
  const src = tab === "todo" ? pendingList : tab === "done" ? grantedList : myList;
  const rows = tab === "todo" ? todoRows : tab === "done" ? grantedRows : mineRows;
  const counts = {
    todo: todoRows.length,
    // 「我发起的申请」的总数取服务端 total(含已处理), 而不是这一页的行数 —— 历史攒多了
    // 之后页内计数必然偏小, 而它同时是工作台跳过来的深链要核对的那个数。
    mine: numOr(myList.data?.total, mineRows.length),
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
      {/* 页签卡: 原型 1741 行是一张 `padding:0 14px` 的薄卡(行内样式照搬), 三个页签都带计数
          pill —— 那一排的徽标用 .pill 而不是详情页的 .c: 原型 1744 行就是 pill + 行内
          font-size:10.5/padding:0 6, 且它不受选中态影响(详情页的 .c 选中时会染成主色)。 */}
      <div className="card g-tabs" style={{ marginBottom: 14, padding: "0 14px" }}>
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={GRANT_TABS.map((t) => ({
            key: t.key,
            label: <>{t.label}<span className="pill" style={{ fontSize: "10.5px", padding: "0 6px" }}>{counts[t.key]}</span></>,
          }))}
        />
      </div>

      {/* fit = 本页唯一吃剩余高度的一块: 申请/授权是卡片流, 一屏放不下时在卡体里滚,
          页签条与卡头不动(骨架见 platform.css「页面不出滚动条」那段) */}
      <div className="card fit">
        <div className="card-hd" style={{ flexWrap: "wrap", rowGap: 6 }}>
          <h3>{cur.label}</h3>
          <span className="sub">{tabSub(tab, isAdmin)}</span>
          <span className="sp" />
          {!identity ? (
            <span className="pill" style={{ color: "var(--orange)", borderColor: "#f2d9b3" }} title="没有验签身份就认不出哪些申请是你的、你能批哪些">
              <Icon name="warn" />未登录（匿名）
            </span>
          ) : null}
          <span className="pill">{counts[tab]} 条</span>
        </div>
        <div className="card-bd fit-body">
          {src.loading && !src.data ? (
            <Loading />
          ) : src.error ? (
            <Failed error={src.error} onRetry={src.reload} />
          ) : rows.length ? (
            <>
              {rows.map((r) => (
                <GrantCard
                  key={r.id}
                  r={r}
                  me={identity}
                  can={tab === "todo"}
                  busy={!!busyId}
                  upgradePending={minePendingWrite.has(r.code)}
                  onDecide={decide}
                  onWithdraw={withdraw}
                  onRevoke={tab === "done" && r.code ? setRevokeRow : null}
                  onUpgrade={tab === "mine" ? upgrade : null}
                  onOpen={(row) => navigate(PLATFORM_PATHS.minute(row.code))}
                />
              ))}
              {/* 服务端 total 与本页行数的差要说出口: 否则"我发起的申请 87 条"底下只有 50 张卡,
                  读起来像是有一笔笔申请被吞了。原型没有分页(它的 REQ 就几十条), 真库会有。 */}
              {tab === "mine" && counts.mine > rows.length ? (
                <div className="snote" style={{ marginTop: 2 }}>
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

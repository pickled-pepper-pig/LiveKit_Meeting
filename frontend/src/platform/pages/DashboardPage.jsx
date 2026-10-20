// 工作台(/) —— 原型 PAGES.dashboard(会议纪要管理平台_原型_v2.html 第 1055-1184 行)的 React 版
//
// 块顺序严格照原型, 不接受"看着更顺手"的重排:
//   hello → kpis(g4) → grid g-2-1[我最近的会议与纪要 | 我的数据边界] → 我最近的问答留档
//   入库趋势 / 集团组织分布 / 会议类别分布**不在本页** —— 它们的分母是"当前范围的全库",
//   属于「集团概览」那一页; 工作台通篇只讲"我"的口径, 两段混排会让人读出错。
//
// 三条硬性约定, 后续页面照此办理:
//   1) 四段数据各管各的加载态(getPlatformStats / listMinutes / listAccessRequests / listMyQa),
//      任何一段挂了都不该把整页变成白屏 —— 原型是纯演示数据所以没有这段, 接真接口必须补。
//   2) 权限只看服务端给的 vis / contentMasked 与行上的 canDecide: 前端不重算"我该不该看得见"
//      (历史会议页已经因为两套口径漂移返工过一次)。
//   3) 本页不出现「数据范围」切换器: 原型只在概览/管理库/AI 检索三页放它, 工作台不讲范围。
import React, { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button, Tooltip } from "antd";
import { useMinutes } from "../MinutesContext.jsx";
import { getPlatformStats, listMinutes, listAccessRequests, listMyQa, fmtDur, fmtMDHM, fmtMD } from "../api.js";
import { PLATFORM_PATHS, AI_SEARCH_ENABLED } from "../routes.jsx";
import { IS_EMBEDDED } from "../../core/embedMode.js";
import useResource from "../useResource.js";
import Icon from "../icons.jsx";
import { CompanyTag, CategoryTag } from "../components/Tags.jsx";
import HowFlowModal from "../components/HowFlowModal.jsx";
import "./dashboard.css";

/** 问候语按小时段, 不做"早安/午安"两档了事: 内网用户常在 evening 补看纪要 */
function greeting() {
  const h = new Date().getHours();
  if (h < 6) return "夜深了";
  if (h < 12) return "早上好";
  if (h < 14) return "中午好";
  if (h < 18) return "下午好";
  return "晚上好";
}

function Loading({ text = "加载中…" }) {
  return <div className="state-box">{text}</div>;
}

function Failed({ error, onRetry }) {
  return (
    <div className="state-box err">
      <div className="ico"><Icon name="warn" /></div>
      <div>加载失败：{error || "服务不可达"}</div>
      <div style={{ marginTop: 8 }}>
        <Button size="small" onClick={onRetry}>重试</Button>
      </div>
    </div>
  );
}

function Kpi({ label, value, foot, color, icon, onClick, title }) {
  const body = (
    <div className={`kpi${onClick ? " clk" : ""}`} onClick={onClick}>
      <span className="acc-line" style={{ background: color }} />
      <span className="ico" style={{ background: `${color}18`, color }}>{icon}</span>
      <div className="lb">{label}</div>
      {/* 数字取强调色(原型 .vl 的 style=color); 自带颜色的值(橙/绿)覆盖它 */}
      <div className="vl" style={{ color, ...value?.style }}>{value?.text ?? value}</div>
      <div className="fo">{foot}</div>
    </div>
  );
  // 口径这类"看懂了就不再问"的说明放 Tooltip, 不占版面
  return title ? <Tooltip title={title}>{body}</Tooltip> : body;
}

/** KPI 骨架卡: 复用 .kpi 的结构与尺寸(同 padding/行高), 文字位换成呼吸灰条,
 *  加载态与就绪态等高, 数据到达时只填内容、整行不跳。 */
function KpiSkeleton() {
  return (
    <div className="kpi skel">
      <span className="acc-line" />
      <span className="ico" />
      <div className="lb" />
      <div className="vl" />
      <div className="fo" />
    </div>
  );
}

/** 已处理动态的勾/叉小图标(原型是内联 10px svg, 描边 2.2 —— 与 Icon 那套 1.6 描边不是一档) */
function Mark({ ok }) {
  return ok ? (
    <svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="#1a9b57" strokeWidth="2.2" strokeLinecap="round">
      <path d="M3 8.4l3.4 3.4L13 4.8" />
    </svg>
  ) : (
    <svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="#8d97a8" strokeWidth="2.2" strokeLinecap="round">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

/** 标题缺省回退档案号(编号是用户能拿去问管理员的凭据), 两者都缺才放弃显示 */
const reqTitle = (row) => {
  const t = String(row.minuteTitle || row.code || "").trim();
  return t ? `${t.slice(0, 12)}…` : "—";
};

const dotStyle = (bg) => ({
  flex: "0 0 auto", width: 16, height: 16, borderRadius: "50%", display: "flex",
  alignItems: "center", justifyContent: "center", background: bg,
});
const ellipsis = { flex: 1, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };
const whenStyle = { color: "var(--t3)", fontSize: "10.6px", flex: "0 0 auto" };

/** 仍在等待中的申请(原型 pendRow): 待我审批标红, 别人代批的标橙 */
function PendRow({ row, mine, onGo }) {
  const can = !!row.canDecide;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 7, padding: "5px 0", fontSize: "11.6px", cursor: "pointer" }} onClick={onGo}>
      <span style={dotStyle(can ? "#fdecec" : "#fdf3e0")}>
        <i style={{ width: 6, height: 6, borderRadius: "50%", background: can ? "#d9363e" : "#d97706", display: "block" }} />
      </span>
      <span style={ellipsis}>
        <b>{mine ? "我" : (row.applicant || "—")}</b> 申请的「{reqTitle(row)}」
        <b style={{ color: can ? "#d9363e" : "#d97706" }}>{can ? "待你审批" : "等待审批"}</b>
      </span>
      <span style={whenStyle}>{fmtMD(row.createdAt)}</span>
    </div>
  );
}

/** 已处理的申请(原型 actRow): 只有我提的那条能跳到纪要详情 */
function DoneRow({ row, mine, onOpen }) {
  const ok = row.status === "approved";
  return (
    <div
      style={{ display: "flex", alignItems: "center", gap: 7, padding: "5px 0", fontSize: "11.6px", cursor: mine && row.code ? "pointer" : "default" }}
      onClick={mine && row.code ? onOpen : undefined}
      title={mine && row.code ? "前往该纪要详情" : undefined}
    >
      <span style={dotStyle(ok ? "var(--green-s)" : "#f2f3f7")}><Mark ok={ok} /></span>
      <span style={ellipsis}>
        <b>{mine ? "我" : (row.applicant || "—")}</b> 申请的「{reqTitle(row)}」
        <b style={{ color: ok ? "var(--green)" : "#d9363e" }}>{ok ? "已通过" : "未通过"}</b>
      </span>
      {mine ? <span style={{ color: "var(--t3)", flex: "0 0 auto" }}><Icon name="arrow" /></span> : null}
      <span style={whenStyle}>{fmtMD(row.decidedAt || row.createdAt)}</span>
    </div>
  );
}

export default function DashboardPage() {
  const navigate = useNavigate();
  const { me, scope, companyOf, categoryOf, isAdmin } = useMinutes();
  const [howFlowOpen, setHowFlowOpen] = useState(false);

  const stats = useResource(() => getPlatformStats({ scope }), [scope]);
  // 最近会议 = "我参与的"当页前 5 篇(role=mine 由服务端按验签身份判定, 前端不自报身份)
  const recent = useResource(
    () => listMinutes({ scope, role: "mine", page: 1, pageSize: 5, sort: "date_desc" }),
    [scope],
  );
  // 授权动态: 不传 status = 全部状态, 由渲染分 pending / 已处理 两拨。
  // mine=1 只回"我提的" —— 别人提给我审批的那些不在这里, 它们的量由 KPI「待我授权」兜着。
  const activity = useResource(() => listAccessRequests({ mine: true, pageSize: 6 }), []);
  // 嵌入门户时整卡不渲染(问答留档是"回到本平台接着看"的东西, 门户那一屏没地方放),
  // 取数一并跳过 —— 不为不显示的内容发请求。
  const qa = useResource(
    () => (IS_EMBEDDED ? Promise.resolve({ items: [] }) : listMyQa({ limit: 4 })),
    [],
  );

  const s = stats.data;
  const mine = s?.mine || {};
  const reqs = s?.requests || {};
  const weekArchived = mine.attendedWeek ?? 0;
  // 「仅目录」= 可见集 − 可读正文集; 服务端万一给反了(脏数据)不能让页面显示负数
  const catalogOnly = Math.max(0, (mine.visibleTotal ?? 0) - (mine.visibleFull ?? 0));

  const recentRows = recent.data?.rows || [];
  const actRows = activity.data?.rows || [];
  const pendRows = actRows.filter((r) => r.status === "pending" && (r.canDecide || r.applicant === me)).slice(0, 3);
  const doneRows = actRows.filter((r) => r.status && r.status !== "pending").slice(0, 3);
  const qaItems = qa.data?.items || [];
  const roleChip = isAdmin ? { k: "admin", n: "管理员" } : { k: "member", n: "普通成员" };

  return (
    <div className="page dash-page page-fit">
      {/* ---------- hello: 问候 + 本周归档数 + 两个入口 ---------- */}
      <div className="card" style={{ marginBottom: 14, overflow: "hidden" }}>
        <div
          className="card-bd"
          style={{
            display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", padding: "15px 18px",
            background: "linear-gradient(100deg,#f3f7ff 0%,#fbfcff 42%,#fff 100%)",
          }}
        >
          <div
            style={{
              width: 38, height: 38, borderRadius: 11, background: "linear-gradient(135deg,#2a6bff,#5b8cff)",
              color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", flex: "0 0 38px",
            }}
          >
            <Icon name="dash" size={18} />
          </div>
          <div style={{ minWidth: 230 }}>
            <div style={{ fontSize: 14.5, fontWeight: 600 }}>
              {greeting()}，{me}。本周你参与的会议已归档{" "}
              <b style={{ color: "var(--pri)" }}>{weekArchived}</b> 篇纪要。
            </div>
            <div className="snote" style={{ marginTop: 2 }}>
              自建会议系统结束的会议会自动出纪要并归档，无需人工干预。
            </div>
          </div>
          <span className="sp" />
          <Button
            size="small"
            style={{ padding: "6px 8px" }}
            title="纪要怎么进库"
            onClick={() => setHowFlowOpen(true)}
          >
            <Icon name="help" />
          </Button>
        </div>
      </div>

      {/* ---------- kpis: 四个数全部是「我」的口径 ---------- */}
      <div className="grid g4" style={{ marginBottom: 14 }}>
        {stats.loading && !s ? (
          <><KpiSkeleton /><KpiSkeleton /><KpiSkeleton /><KpiSkeleton /></>
        ) : stats.error ? (
          <div style={{ gridColumn: "1 / -1" }}><Failed error={stats.error} onRetry={stats.reload} /></div>
        ) : (
          <>
            <Kpi
              label="我主持的"
              value={mine.hostTotal ?? 0}
              foot={`本周主持 ${mine.hostWeek ?? 0} 场 · 纪要正文可修订`}
              color="#1650e6"
              icon={<Icon name="doc" />}
              onClick={() => navigate(`${PLATFORM_PATHS.library}?role=host`)}
            />
            <Kpi
              label="我发起的申请"
              value={{ text: reqs.minePending ?? 0, style: { color: reqs.minePending ? "var(--orange)" : "var(--green)" } }}
              foot={reqs.minePending ? "等待管理员处理" : "暂无待处理申请"}
              color="#6a3fd1"
              icon={<Icon name="key" />}
              onClick={() => navigate(`${PLATFORM_PATHS.grants}?tab=mine`)}
            />
            <Kpi
              label="待我授权"
              value={{ text: reqs.pendingApproval ?? 0, style: { color: reqs.pendingApproval ? "var(--orange)" : "var(--green)" } }}
              foot={reqs.pendingApproval ? "查阅申请待我审批" : "暂无待审批申请"}
              color="#b06c0f"
              icon={<Icon name="key" />}
              title="管理员，以及该场会议的参与人，都可以批准别人对自己参加过的会议内容的查阅申请"
              onClick={() => navigate(PLATFORM_PATHS.grants)}
            />
            <Kpi
              label="我的可见范围"
              value={mine.visibleTotal ?? 0}
              foot={`其中可读正文 ${mine.visibleFull ?? 0} 篇`}
              color="#0d8f96"
              icon={<Icon name="lib" />}
              title="「可见范围」含只有目录、正文上锁的篇目；涉密纪要不计入任何数字"
              onClick={() => navigate(PLATFORM_PATHS.library)}
            />
          </>
        )}
      </div>

      {/* 剩余高度分给下面两块列表(配比见 dashboard.css): 整页不该有滚动条,
          但 5 篇最近会议 + 4 条问答留档在矮屏上一定装不下, 所以各自在卡内滚。 */}
      <div className="grid g-2-1 fit" style={{ alignItems: "stretch", marginBottom: 14 }}>
        {/* ---------- recent: 点行进详情(原型 mcard 的两行字段, 不多不少) ---------- */}
        <div className="card">
          <div className="card-hd">
            <h3>我最近的会议与纪要</h3>
            <span className="sub">按会议时间倒序</span>
            <span className="sp" />
            <Button size="small" type="text" onClick={() => navigate(PLATFORM_PATHS.library)}>
              纪要管理库 <Icon name="arrow" />
            </Button>
          </div>
          <div className="card-bd fit-body" style={{ padding: "11px 12px" }}>
            {recent.loading && !recent.data ? (
              <Loading />
            ) : recent.error ? (
              <Failed error={recent.error} onRetry={recent.reload} />
            ) : recentRows.length ? recentRows.map((m) => (
              <div
                key={m.code}
                className="mcard"
                style={{ marginBottom: 9, padding: "11px 13px" }}
                onClick={() => navigate(PLATFORM_PATHS.minute(m.code))}
              >
                <span className="rail" style={{ background: companyOf(m.companyKey).color }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="row" style={{ gap: 8, marginBottom: 4, flexWrap: "wrap" }}>
                    <b style={{ fontSize: "13.2px" }}>{m.title || "（未命名会议）"}</b>
                    <CompanyTag companyOf={companyOf} k={m.companyKey} />
                    <CategoryTag categoryOf={categoryOf} k={m.categoryKey} />
                  </div>
                  <div className="row" style={{ gap: 10, flexWrap: "wrap", fontSize: "11.6px", color: "var(--t3)" }}>
                    <span>{fmtMDHM(m.startedAt)}</span><span>·</span>
                    <span>{m.durationMin ?? 0} 分钟</span><span>·</span>
                    <span>主持人 {m.hostName || "—"}</span><span>·</span>
                    <span>{m.myRole === "host" ? "我主持" : "我参与"}</span>
                    <span className="sp" />
                    {m.transcriptCount ? <span className="pill"><Icon name="mic" />{m.transcriptCount} 句转写</span> : null}
                    {m.audioSec ? <span className="pill"><Icon name="audio" />{fmtDur(m.audioSec)}</span> : null}
                  </div>
                </div>
              </div>
            )) : <div className="empty">最近没有属于你的会议纪要。发起一场会议，散会后会自动出纪要。</div>}
          </div>
        </div>

        {/* ---------- visBlock: 我的数据边界 ---------- */}
        <div className="stack">
          <div className="card">
            <div className="card-hd">
              <h3><Icon name="shield" />我的数据边界</h3>
              <span className="sp" />
              <span className={`rchip ${roleChip.k}`}>{roleChip.n}</span>
            </div>
            <div className="card-bd fit-body" style={{ padding: "12px 13px", display: "flex", flexDirection: "column" }}>
              {isAdmin ? (
                <div className="snote" style={{ margin: "0 0 2px" }}>
                  你以管理员身份查看本平台：<b>全部纪要正文、录音与集团概览数据均可见</b>，所有读取行为会写入访问审计。
                </div>
              ) : stats.loading && !s ? (
                <Loading text="数据边界加载中…" />
              ) : stats.error ? (
                <Failed error={stats.error} onRetry={stats.reload} />
              ) : (
                <>
                  <div className="grid g3" style={{ gap: 8, marginBottom: 4 }}>
                    {[
                      { label: "可读正文", value: mine.visibleFull ?? 0, color: "var(--green)", sub: "全文与录音" },
                      { label: "仅目录", value: catalogOnly, color: "#8d97a8", sub: "未参会，需申请" },
                      // 涉密纪要在数字位上放一把锁: 它对普通成员完全隐身, 接口不给数量, 原型也是这么处理的
                      {
                        label: "涉密纪要",
                        value: <Icon name="lock" size={14} style={{ verticalAlign: "-2px" }} />,
                        color: "var(--orange)",
                        sub: "对我完全隐身",
                      },
                    ].map((x) => (
                      <div
                        key={x.label}
                        style={{
                          textAlign: "center", background: "var(--panel-2)", border: "1px solid var(--line-2)",
                          borderRadius: 9, padding: "10px 4px 9px",
                        }}
                      >
                        <div style={{ fontSize: 19, fontWeight: 700, color: x.color, fontVariantNumeric: "tabular-nums", lineHeight: 1.3 }}>{x.value}</div>
                        <div style={{ fontSize: "11.4px", color: "var(--t2)", fontWeight: 500, marginTop: 1 }}>{x.label}</div>
                        <div style={{ fontSize: "10.2px", color: "var(--t3)", marginTop: 2 }}>{x.sub}</div>
                      </div>
                    ))}
                  </div>
                  <div className="vrow" style={{ padding: "9px 0", borderTop: "1px dashed var(--line-2)", marginTop: 9 }}>
                    <span className="dot" style={{ background: "var(--green)" }} />
                    <span style={{ flex: 1 }}>参会名单内 → 全文</span><b className="mono">{mine.attendedTotal ?? 0}</b>
                  </div>
                  <div className="vrow" style={{ padding: "9px 0" }}>
                    <span className="dot" style={{ background: "#8d97a8" }} />
                    <span style={{ flex: 1 }}>未参会 → 仅目录，正文与录音上锁</span><b className="mono">{catalogOnly}</b>
                  </div>
                  <div className="vrow" style={{ padding: "9px 0" }}>
                    <span className="dot" style={{ background: "var(--orange)" }} />
                    <span style={{ flex: 1 }}>涉密纪要 → 列表与检索都不出现</span>
                  </div>
                </>
              )}

              <div style={{ borderTop: "1px dashed var(--line-2)", marginTop: 10, paddingTop: 9 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: "var(--t2)", marginBottom: 4, display: "flex", alignItems: "center", gap: 5 }}>
                  最近授权动态
                  {pendRows.some((r) => r.canDecide) ? (
                    <i style={{ width: 6, height: 6, borderRadius: "50%", background: "#d9363e", display: "block" }} />
                  ) : null}
                </div>
                {activity.loading && !activity.data ? (
                  <Loading />
                ) : activity.error ? (
                  <Failed error={activity.error} onRetry={activity.reload} />
                ) : (
                  <>
                    {pendRows.map((r) => (
                      <PendRow
                        key={r.id ?? `${r.code}-${r.createdAt}`}
                        row={r}
                        mine={r.applicant === me}
                        onGo={() => navigate(`${PLATFORM_PATHS.grants}?tab=mine`)}
                      />
                    ))}
                    {doneRows.map((r) => (
                      <DoneRow
                        key={r.id ?? `${r.code}-${r.createdAt}`}
                        row={r}
                        mine={r.applicant === me}
                        onOpen={() => navigate(PLATFORM_PATHS.minute(r.code))}
                      />
                    ))}
                    {!pendRows.length && !doneRows.length ? (
                      <div className="snote" style={{ margin: 0 }}>
                        暂无授权动态。没参会又需要读？在详情页提「申请查阅」即可。
                      </div>
                    ) : null}
                  </>
                )}
              </div>

              <div className="row" style={{ gap: 8, marginTop: "auto", paddingTop: 10, borderTop: "1px dashed var(--line-2)" }}>
                <Button size="small" onClick={() => navigate(PLATFORM_PATHS.grants)}>查阅授权</Button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ---------- qaBlock: 我最近的问答留档(服务端按验签身份过滤, 只回本人提过的) ----------
          嵌入门户时整块不展示(判据见 core/embedMode.js): 那一屏是门户在自己导航里开的位置,
          而这里每一条点下去都会跳进本平台的纪要详情, 等于把人从门户上下文里拽出来。 */}
      {!IS_EMBEDDED && (
        <div className="card fit" style={{ marginBottom: 14 }}>
          <div className="card-hd">
            <h3>我最近的问答留档</h3>
            <span className="sub">仅你本人提出的问题</span>
          </div>
          <div className="card-bd fit-body" style={{ padding: "11px 14px" }}>
            {qa.loading && !qa.data ? (
              <Loading />
            ) : qa.error ? (
              <Failed error={qa.error} onRetry={qa.reload} />
            ) : qaItems.length ? qaItems.map((q, i) => {
              const refs = Array.isArray(q.refs) ? q.refs : [];
              const first = refs[0] || {};
              // 上锁或已删的那篇没有 code 可跳 —— 降级成纯文本, 不给一个点了没反应的链接
              const linkable = !!first.code;
              return (
                <div key={`${q.askedAt || "qa"}-${i}`} style={{ padding: "8px 0", borderBottom: "1px dashed var(--line-2)" }}>
                  <div className="qa-line">
                    <span className="qa-ico"><Icon name="search" /></span>
                    {linkable ? (
                      <a
                        className="qa-q"
                        style={{ cursor: "pointer" }}
                        title="跳到该篇纪要的问答记录"
                        onClick={() => navigate(`${PLATFORM_PATHS.minute(first.code)}?tab=qa`)}
                      >
                        {q.question}
                      </a>
                    ) : <span className="qa-q">{q.question}</span>}
                  </div>
                  <div className="row" style={{ gap: 7, marginTop: 5, paddingLeft: 22, fontSize: 11, color: "var(--t3)" }}>
                    <span>{me}</span><span>·</span>
                    <span>{fmtMDHM(q.askedAt)}</span>
                    {/* 那一场还没建档时服务端不会给 ref(给了也点不进详情), 此时"引用 0 篇"
                        是一句没有信息量的假数字 —— 宁可不显示这一段, 也不显示 0 */}
                    {refs.length ? <><span>·</span><span>引用 {refs.length} 篇</span></> : null}
                    {first.companyKey ? <CompanyTag companyOf={companyOf} k={first.companyKey} /> : null}
                  </div>
                </div>
              );
            }) : <div className="empty">{
              // 这句话会把用户指向侧栏里的「AI 跨纪要检索」，功能未开放时那条路径不存在，
              // 就成了指错路。收掉引导，只陈述事实(见 routes.jsx 的 AI_SEARCH_ENABLED)。
              AI_SEARCH_ENABLED
                ? "还没有你提过的问题。去「AI 跨纪要检索」问一句，这里就会留下记录。"
                : "还没有你提过的问题。"
            }</div>}
          </div>
        </div>
      )}

      <HowFlowModal open={howFlowOpen} onClose={() => setHowFlowOpen(false)} />
    </div>
  );
}

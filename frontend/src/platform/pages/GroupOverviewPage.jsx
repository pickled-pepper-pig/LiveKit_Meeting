// 集团概览(/overview) —— 原型 PAGES.overview(第 1190-1261 行)的 React 版
//
// 与工作台的分界(这一页最容易被做错的地方):
//   工作台上下两段讲的是两件事 —— 上半是"按我"(我主持的/我可见的), 下半才是范围口径;
//   本页**数字的分母都是「当前范围内全库」**(含你没有正文权限的篇目)。(口径说明条
//   2026-10 起按产品要求撤下, 口径本身没变, 疑问先来这里对答案。)
//
// 「集团组织横向对比」这张表**始终按全集团取明细**: 它就是原型上"点行即切换查看范围"
// 的那个开关本身(表上每一行是一家集团组织, 当前所在的那一行标「查看中」)。若让它跟着当前
// 范围收敛成一行, 这一页就没有"切回别的组织/切回全集团"的入口了。权限仍然只看服务端给的
// vis —— scope=all 时接口只返回这个人本来就看得见的行, 看不见的根本不会出现在返回里。
//
// 时间范围控件为什么只管两块内容: /api/platform/stats 只吃 scope(见 api.js
// getPlatformStats 的入参白名单), 明细列表才有 from/to —— 上面的 KPI 与集团组织/类别分布
// **不可能**被日期影响。与其做一个"改了没反应"的下拉框骗人, 不如让它只作用于能作用的地方:
// 趋势图按月份裁剪显示窗口(纯前端切片), 以及按 from/to 重新取回的明细所支撑的
// 资产累计、最近入库与横向对比表。
import React, { useCallback, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button, DatePicker, Select, Skeleton } from "antd";
import dayjs from "dayjs";
import { useMinutes, SCOPE_ALL } from "../MinutesContext.jsx";
import { fmtDay, fmtMonth, getPlatformStats, listMinutes } from "../api.js";
import { POPUP_CLASS } from "../antdTheme.js";
import useResource from "../useResource.js";
import Donut from "../charts/Donut.jsx";
import LineChart from "../charts/LineChart.jsx";
import BarList from "../charts/BarList.jsx";
import Icon from "../icons.jsx";
import ScopeChip from "../components/ScopeChip.jsx";
import { Failed } from "../components/PageState.jsx";
import { PLATFORM_PATHS } from "../routes.jsx";
import "./peripherals.css";

/** 原型 RANGE_OPTIONS 原样搬(值即"天数", all/custom 是两种特殊态) */
const RANGE_OPTIONS = [["all", "全部时间"], ["7", "近 7 天"], ["30", "近 30 天"], ["90", "近一季"], ["custom", "自定义…"]];

/** 趋势按自然月切取区间内的整月: 每个点本来就是一整个月的量, 丢月是精确的, 但首尾半个月会被整月计入 */
const TREND_MONTHS = { all: 6, 90: 3, 30: 2, 7: 2 };

/** 趋势卡右上角那句范围说明(原型 trendLabel 那张 pill, 逐字) */
const TREND_LABEL = { all: "近 6 个月", 90: "近一季 · 按月", 30: "近 30 天 · 按月", 7: "近 7 天 · 按月" };

/**
 * 集团组织还没确认那一栏的名字。分布图那一块(gateway platformStats 的 byCompany)与
 * 本页横向对比表的行都取自这同一个词: 两处各写一个名字("未确认分区" / "未确认集团组织"),
 * 用户读到的是两条待办而不是一条。改口径时与 sqlServerStore 的 byCompany 一起改。
 */
const UNCONFIRMED_ORG = "未确认集团组织";

const isoDay = (d) => d.toISOString().slice(0, 10);

/** 预设 → 起始日(含)。与原型同口径: 从今天往回数 N 天, 不设止日 */
function presetFrom(range) {
  const days = Number(range);
  if (!days) return "";
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return isoDay(d);
}

/**
 * 平均时长。不用 api.js 的 fmtDur: 那个是"录音胶囊"口径的 m:ss, 平均会议时长会是
 * 128:40 这种数 —— 在 KPI 大数字位上读起来像"128 秒", 小时级的会必须写成"2 小时 8 分"。
 */
function fmtAvg(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (!h) return `${m} 分`;
  return `${h} 小时 ${m} 分`;
}

/** 服务端没给就是没给: 0 与"不知道"是两件事, 后者在页面上写成破折号 */
const numOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

function Kpi({ label, value, foot, color, icon }) {
  return (
    <div className="kpi">
      <span className="acc-line" style={{ background: color }} />
      <span className="ico" style={{ background: `${color}18`, color }}>{icon}</span>
      <div className="lb">{label}</div>
      <div className="vl">{value}</div>
      <div className="fo">{foot}</div>
    </div>
  );
}

/* ---------- 骨架屏(2026-10-22): 首载按真实版式占位, 页面不闪跳 ----------
 * 刻意不是一根居中的 spinner: 这一页有 /stats 与明细两条独立在途的数据流,
 * 各区块按各自的到达时刻逐块填实, 版式从加载到就绪几乎不动。 */

/** KPI 卡形状的骨架(标签 + 大数 + 注脚三行) */
function SkelKpi() {
  return (
    <div className="kpi">
      <Skeleton active title={false} paragraph={{ rows: 3, width: ["46%", "62%", "80%"] }} />
    </div>
  );
}

/** 资产/授权小格形状的骨架 */
function SkelTile() {
  return (
    <div className="kpi">
      <Skeleton active title={false} paragraph={{ rows: 2, width: ["52%", "70%"] }} />
    </div>
  );
}

/** 图表区形状的骨架: 高度与真实图表同量级, 数据到位前后卡片不跳高 */
function SkelChart({ h = 220 }) {
  return (
    <div style={{ height: h, paddingTop: 6, overflow: "hidden" }}>
      <Skeleton active title={{ width: "30%" }} paragraph={{ rows: Math.max(2, Math.round(h / 40)) }} />
    </div>
  );
}

/** 表格形状的骨架行(数量级与真实表相当即可) */
function SkelRows({ n = 5 }) {
  return (
    <div style={{ padding: "4px 0" }}>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} style={{ padding: "11px 16px", borderBottom: "1px solid var(--line-2)" }}>
          <Skeleton active title={false} paragraph={{ rows: 1, width: `${88 - i * 9}%` }} />
        </div>
      ))}
    </div>
  );
}

/**
 * 图没有数据时**不画空图**。/stats 是"多路上游拼装"的接口: 单路失败仍回 200, 只是对应
 * 数组为空(见 buildPlatformStats 的 degraded 分支, 而 degraded 不在 200 的响应体里)。
 * 空数组渲染出来的是一张坐标轴都在、什么都不显示的图 —— 那会被读成"这个范围真的没有会",
 * 而真相是"这一路统计没回来"。两者必须说不同的话。
 */
function ChartOrGap({ loading, error, has, retry, height, children, label = "该维度统计暂不可用" }) {
  if (loading && !has) return <SkelChart h={height} />;
  if (error) return <Failed error={error} onRetry={retry} />;
  if (!has) return <div className="state-box">{label}：上游这一路没有返回数据，已按"暂不可用"显示而不是画一张空图。</div>;
  return children;
}

/** 与"本月新增"这一列同源: 前端各处显示日期都是直接截 ISO 串(见 fmtDay), 这里跟着同一口径 */
const CURRENT_MONTH = new Date().toISOString().slice(0, 7);

const emptyAgg = () => ({
  n: 0, full: 0, month: 0, tr: 0, qa: 0, audio: 0, dur: 0, durN: 0, last: "",
});

/**
 * 横向对比表的一行(对按 from/to 取回的明细做客户端汇总)。
 *
 * 这里只把服务端给的行**相加**, 不重判任何权限: 可见 = 行数, 你可读 = vis!=='meta' 的行数。
 * 转写句数与问答按原型只累计"可读正文"的篇目(本页顶部那句 note 说的就是这件事);
 * 把上锁的篇目也加进来会凭空多出一截谁也读不到的量。
 */
function buildCompanyRows(rows, companies) {
  const by = new Map();
  for (const r of rows) {
    const key = r.companyKey || "";
    const cur = by.get(key) || emptyAgg();
    cur.n += 1;
    if (r.vis !== "meta") {
      cur.full += 1;
      cur.tr += Number(r.transcriptCount) || 0;
      cur.qa += Number(r.qaCount) || 0;
    }
    if (Number(r.audioSec) > 0) cur.audio += 1;
    const dur = Number(r.durationMin) || 0;
    if (dur > 0) {
      cur.dur += dur;
      cur.durN += 1; // 平均时长的分母: 只算记到结束时间(时长>0)的场次, 否则平均会被 0 拉低
    }
    const day = fmtDay(r.startedAt);
    if (day > cur.last) cur.last = day;
    if (day.slice(0, 7) === CURRENT_MONTH) cur.month += 1;
    by.set(key, cur);
  }
  const rowOf = (key, name, color) => ({ key, name, color, ...(by.get(key) || emptyAgg()) });
  // 行来自集团组织字典而不是"数据里出现过的组织": 字典里有几家就列几家, 一家在所选
  // 区间里没有会也得显示 0 —— 少一行会让人以为"这家组织的会被藏起来了"。
  const out = companies.map((c) => rowOf(c.key, c.name, c.color));
  // 字典里查不到的归属(组织被下线、字典还没加载完)也要有行, 否则各家加起来对不上命中总数。
  const known = new Set(out.map((r) => r.key));
  for (const key of by.keys()) {
    if (known.has(key)) continue;
    out.push(rowOf(key, key || UNCONFIRMED_ORG, "#8d97a8"));
  }
  return out;
}

/**
 * 资产累计(转写/录音/问答/时长/出席), 与横向对比表同源: 对按 from/to 取回的明细行**相加**。
 * 全库口径: 转写句数/问答数在列表接口里本来就是目录级派生计数(涉密行根本不会出现在行集里),
 * meta 行也带着数 —— 所以不做"只计我可读正文"的裁剪, 集团概览要的是所有人的数据。
 * 覆盖类指标(第 N 行)都由这里的分母 n 派生。
 */
function buildAssetTotals(rows) {
  const t = { n: 0, tr: 0, trN: 0, qa: 0, qaN: 0, audioSec: 0, audioN: 0, rec: 0, durMin: 0, attSum: 0, attN: 0 };
  for (const r of rows) {
    t.n += 1;
    const tr = Number(r.transcriptCount) || 0;
    const qa = Number(r.qaCount) || 0;
    t.tr += tr;
    t.qa += qa;
    if (tr > 0) t.trN += 1;
    if (qa > 0) t.qaN += 1;
    const a = Number(r.audioSec) || 0;
    if (a > 0) {
      t.audioSec += a;
      t.audioN += 1;
    }
    t.rec += Number(r.recCount) || 0;
    t.durMin += Number(r.durationMin) || 0;
    const att = Number(r.attendeeCount);
    if (Number.isFinite(att) && att > 0) {
      t.attSum += att;
      t.attN += 1;
    }
  }
  return t;
}

/** 数字瓦片: 资产卡与授权卡共用的最小数据呈现单元(纯展示, 无交互) */
function Tile({ value, label, foot, color }) {
  return (
    <div
      style={{
        textAlign: "center", background: "var(--panel-2)", border: "1px solid var(--line-2)",
        borderRadius: 9, padding: "12px 6px 11px",
      }}
    >
      <div style={{ fontSize: 21, fontWeight: 700, color, fontVariantNumeric: "tabular-nums", lineHeight: 1.3 }}>{value}</div>
      <div style={{ fontSize: "11.6px", color: "var(--t2)", fontWeight: 500, marginTop: 2 }}>{label}</div>
      <div style={{ fontSize: "10.4px", color: "var(--t3)", marginTop: 2 }}>{foot}</div>
    </div>
  );
}

function OverviewBody() {
  const navigate = useNavigate();
  const { scope, setScope, companies, categoryOf } = useMinutes();

  const [range, setRange] = useState("all");
  const [custom, setCustom] = useState({ from: "", to: "" });
  const bounds = useMemo(() => {
    if (range === "custom") return { from: custom.from, to: custom.to };
    return { from: presetFrom(range), to: "" };
  }, [range, custom]);

  // 全库口径的聚合(KPI + 三张图): 只有 scope, 日期不影响它 —— 见文件头注释
  const stats = useResource(() => getPlatformStats({ scope }), [scope]);
  // 明细: 支撑"集团组织横向对比"这张表。刻意不按 scope 取(它是范围开关本身)。
  // 200 行是 gateway 允许的 pageSize 上限, 超出的部分不参与汇总并在表下明说。
  const detail = useResource(
    () => listMinutes({ scope: SCOPE_ALL, from: bounds.from, to: bounds.to, page: 1, pageSize: 200, sort: "date_desc" }),
    [bounds.from, bounds.to],
  );

  const s = stats.data;
  const byCompany = useMemo(() => (Array.isArray(s?.byCompany) ? s.byCompany : []), [s]);
  const byCategory = useMemo(() => (Array.isArray(s?.byCategory) ? s.byCategory : []), [s]);
  const trend = useMemo(() => (Array.isArray(s?.trend) ? s.trend : []), [s]);
  const total = useMemo(() => byCompany.reduce((a, c) => a + (c.count || 0), 0), [byCompany]);
  // 覆盖组织: 有纪要的集团组织家数(排除「未确认」桶 —— 那不是一家组织)。与 KPI 其余三张
  // 同源(/stats), 只随查看范围走、不随日期走。
  const coveredOrgs = useMemo(() => byCompany.filter((c) => c.key && (c.count || 0) > 0).length, [byCompany]);

  const keepMonths = TREND_MONTHS[range] ?? 6;
  const trendData = useMemo(() => {
    let list = trend;
    if (range === "custom") {
      const f = (bounds.from || "").slice(0, 7);
      const t = (bounds.to || "").slice(0, 7);
      list = trend.filter((x) => (!f || x.month >= f) && (!t || x.month <= t));
    } else if (keepMonths < trend.length) {
      list = trend.slice(-keepMonths);
    }
    return list.map((x) => ({ label: fmtMonth(x.month), value: x.count }));
  }, [trend, range, keepMonths, bounds.from, bounds.to]);
  const trendLabel = range === "custom"
    ? `自定义 ${bounds.from || "起始"} ~ ${bounds.to || "至今"}`
    : (TREND_LABEL[range] || TREND_LABEL.all);

  const rows = detail.data?.rows || [];
  // capped 说的是资产卡与横向对比表的明细有没有被 200 行截断(明细恒按全集团取)。
  const detailTotal = numOrNull(detail.data?.total);
  const capped = detailTotal !== null && detailTotal > rows.length;
  const compRows = useMemo(() => buildCompanyRows(rows, companies), [rows, companies]);
  // 资产与产出全部由这份明细在客户端汇总: 随日期范围走, 与横向对比表互为参照。
  const assets = useMemo(() => buildAssetTotals(rows), [rows]);
  const pct = (x) => (assets.n ? `${Math.round((x / assets.n) * 100)}%` : "—");

  // 授权数据直接取 /stats 里的全库计数(gateway 的 accessRequestStats, 不带个人谓词):
  // 概览要的是"所有人的数据", 走个人收敛过的 /access-requests 列表是数不出这个数的。
  const grantStats = s?.grantStats || { pending: 0, approved: 0, rejected: 0, total: 0 };

  const onRange = useCallback((v) => {
    setRange(v);
    if (v !== "custom") setCustom({ from: "", to: "" }); // 切回预设时清掉自定义残留: 否则预设会带上上次手选的区间
  }, []);

  const uncodedRatio = total ? Math.round(((s?.uncoded ?? 0) / Math.max(total, (s?.uncoded ?? 0))) * 100) : 0;

  return (
    <div className="page page-fit">
      {/* ---------- 公司 + 时间筛选条(白底卡条与 .flt-item 分组, 与纪要管理库的筛选条同一样式) ---------- */}
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="card-bd" style={{ padding: "13px 16px" }}>
          <div className="toolbar" style={{ columnGap: 22 }}>
          <span className="flt-item">
            <span className="flt-cap">范围</span>
            <ScopeChip />
          </span>
          <span className="flt-item">
            <span className="flt-cap">时间</span>
            <Select
              value={range}
              onChange={onRange}
              popupClassName={POPUP_CLASS}
              popupMatchSelectWidth={false}
              style={{ minWidth: 126 }}
              title="日期范围（作用于趋势图显示月份与下方横向对比表）"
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

      {/* fit + fit-body = 剩余高度整块给这一区, 里面几张卡按各自内容高、在其中滚。
          为什么不是"只让最后那张对比表吃剩余高度": 上面工具行 + KPI + 两张图 + 类别分布
          的自然高就已经接近一屏(实测 1440×860 约 713px), 再给表格留 260 的保底必然顶破
          视口 —— 那种 .fit 只会让整页继续滚, 用户看到的还是页面级滚动条。
          KPI 也放进了滚动区(用户明确说不用置顶): 跟着内容一起滚走。 */}
      <div className="fit fit-body ovf-scroll">
        {/* ---------- KPI：全库口径(原型这一页没有 KPI 卡, 是接真接口后补的只读数据块)。
            四张都只随查看范围走、不受日期影响(/stats 口径, 见文件头注释)。
            待归档卡撤掉的原因: 归档已由散会 AI 自动落库, 这项恒为 0, 占着 KPI 位没信息量;
            换上的「覆盖组织」与下方「集团组织分布」同源(byCompany)。 */}
        <div className="grid g4" style={{ marginBottom: 14 }}>
          {stats.loading && !s ? (
            <><SkelKpi /><SkelKpi /><SkelKpi /><SkelKpi /></>
          ) : stats.error ? (
            <div style={{ gridColumn: "1 / -1" }}><Failed error={stats.error} onRetry={stats.reload} /></div>
          ) : (
            <>
              <Kpi
                label="纪要总量"
                value={total}
                foot={`本周新增 ${s?.weekNew ?? 0} 篇`}
                color="#1650e6"
                icon={<Icon name="lib" />}
              />
              <Kpi
                label="本周新增"
                value={s?.weekNew ?? 0}
                foot="按会议开始时间，本周一起算"
                color="#0f9d58"
                icon={<Icon name="clock" />}
              />
              <Kpi
                label="覆盖组织"
                value={coveredOrgs}
                foot={companies.length ? `已有纪要的组织 / 共 ${companies.length} 家` : "已产生纪要的集团组织家数"}
                color="#e07800"
                icon={<Icon name="dom" />}
              />
              <Kpi
                label="平均时长"
                value={fmtAvg(s?.avgDurationSec)}
                foot="按会议墙钟时长（含未开录制的会议）"
                color="#0d8f96"
                icon={<Icon name="audio" />}
              />
            </>
          )}
        </div>

        {/* ---------- 趋势 + 集团组织分布(grid g-2-1) ---------- */}
        <div className="grid g-2-1" style={{ alignItems: "stretch", marginBottom: 14 }}>
          <div className="card">
            <div className="card-hd">
              <h3>纪要入库趋势</h3><span className="sp" />
              <span className="pill">{trendLabel}</span>
            </div>
            <div className="card-bd">
              <ChartOrGap loading={stats.loading} error={stats.error} retry={stats.reload} has={trendData.length} height={230}>
                <LineChart data={trendData} />
              </ChartOrGap>
            </div>
          </div>
          <div className="card">
            <div className="card-hd"><h3>集团组织分布</h3></div>
            <div className="card-bd">
              <ChartOrGap loading={stats.loading} error={stats.error} retry={stats.reload} has={byCompany.length} height={210}>
                <Donut
                  items={byCompany.map((c) => ({ name: c.name, value: c.count, color: c.color }))}
                  total={total}
                />
              </ChartOrGap>
              {byCompany.some((c) => !c.key) ? (
                <div className="snote" style={{ marginTop: 10 }}>
                  其中<b>「{UNCONFIRMED_ORG}」{byCompany.find((c) => !c.key)?.count ?? 0} 篇</b>：这些会议还没有确认归属集团组织
                  （存量会议多数落在这里），不是某一家的量，也不代表统计出错。在纪要管理库里编辑该篇的归属后即归入对应组织。
                </div>
              ) : null}
              {uncodedRatio > 0 && s?.uncoded ? (
                <div className="snote" style={{ marginTop: 4 }}>
                  以上未确认的篇目里有 {s.uncoded} 场连档案都还没建（会议已结束、纪要未落库）；它们与其余各篇一样计入上面的总量与趋势。
                </div>
              ) : null}
            </div>
          </div>
        </div>

        {/* ---------- 类别分布 + 查阅授权数据(两卡并排, 与上一行「趋势 + 分布」同构) ---------- */}
        <div className="grid g-2-1" style={{ alignItems: "stretch", marginBottom: 14 }}>
          <div className="card">
            <div className="card-hd">
              <h3>会议类别分布</h3><span className="sp" />
              <span className="sub">全部纪要由散会 AI 自动生成归档，无其他来源</span>
            </div>
            <div className="card-bd">
              <ChartOrGap loading={stats.loading} error={stats.error} retry={stats.reload} has={byCategory.length} height={190}>
                <BarList
                  items={[...byCategory]
                    .sort((a, b) => b.count - a.count)
                    .slice(0, 6)
                    .map((c) => ({ name: c.name || categoryOf(c.key).name, value: c.count, color: c.color || categoryOf(c.key).color }))}
                />
              </ChartOrGap>
            </div>
          </div>
          <div className="card">
            <div className="card-hd">
              <h3><Icon name="key" />查阅授权</h3><span className="sp" />
              <Button size="small" type="text" onClick={() => navigate(PLATFORM_PATHS.grants)}>
                授权页 <Icon name="arrow" />
              </Button>
            </div>
            <div className="card-bd">
              {stats.loading && !stats.data ? (
                <div className="grid" style={{ gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <SkelTile /><SkelTile /><SkelTile /><SkelTile />
                </div>
              ) : stats.error ? (
                <Failed error={stats.error} onRetry={stats.reload} />
              ) : (
                <>
                  <div className="snote" style={{ margin: "0 0 8px" }}>
                    全库的查阅申请与审批数据（只给计数，不显示单子）
                  </div>
                  <div className="grid" style={{ gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    <Tile
                      label="待审批"
                      value={grantStats.pending}
                      foot="等待审批人处理"
                      color={grantStats.pending ? "#d97706" : "var(--t1)"}
                    />
                    <Tile label="已通过" value={grantStats.approved} foot="已放行查阅" color="var(--green)" />
                    <Tile label="未通过 / 撤回" value={grantStats.rejected} foot="被拒或申请人撤回" color="#8d97a8" />
                    <Tile label="累计申请" value={grantStats.total} foot="全库累计" color="var(--pri)" />
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {/* ---------- 资产与产出(全部由明细在客户端汇总成数字: 总量一排, 覆盖与密度一排) ---------- */}
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-hd">
            <h3>资产与产出</h3><span className="sp" />
            <span className="sub">
              按当前日期范围的 {detailTotal === null ? "—" : detailTotal} 篇明细累计{capped ? " · 明细封顶前 200 篇" : ""}
            </span>
          </div>
          <div className="card-bd">
            {/* 明细没到位前这些格子只会显示一屏 0 与 — —— 那是假数字, 先给骨架 */}
            {detail.loading && !detail.data ? (
              <div className="grid g4" style={{ gap: 10 }}>
                {Array.from({ length: 8 }, (_, i) => <SkelTile key={i} />)}
              </div>
            ) : (
            <div className="grid g4" style={{ gap: 10 }}>
              <Tile label="转写句数" value={assets.tr.toLocaleString()} foot="只计你可读正文的篇目" color="#1650e6" />
              <Tile
                label="问答条数"
                value={assets.qa.toLocaleString()}
                foot={assets.n ? `平均 ${(assets.qa / assets.n).toFixed(1)} 条/场` : "—"}
                color="#6a3fd1"
              />
              <Tile
                label="录音时长"
                value={fmtAvg(assets.audioSec)}
                foot={assets.rec ? `共 ${assets.rec} 段录音` : "尚未有录音"}
                color="#0d8f96"
              />
              <Tile label="会议总时长" value={fmtAvg(assets.durMin * 60)} foot="全部场次的墙钟时长合计" color="#e07800" />
              <Tile label="转写覆盖率" value={pct(assets.trN)} foot="有转写的场次占比" color="#1650e6" />
              <Tile label="问答覆盖率" value={pct(assets.qaN)} foot="提过问的场次占比" color="#6a3fd1" />
              <Tile label="录音覆盖率" value={pct(assets.audioN)} foot="开启录音的场次占比" color="#0d8f96" />
              <Tile
                label="平均出席"
                value={assets.attN ? `${(assets.attSum / assets.attN).toFixed(1)} 人` : "—"}
                foot="按登记了出席名单的场次"
                color="#e07800"
              />
            </div>
            )}
          </div>
        </div>

        {/* ---------- 集团组织横向对比(整行可点 = 切换数据范围, 原型 data-act="scope") ----------
            这张卡本身不再单独吃剩余高度: 它和上面两张图、类别分布同在上面那个
            .fit.fit-body 滚动区里, 按内容高排。表头 sticky 仍然成立 —— 参照系是
            那层滚动区(骨架见 platform.css「页面不出滚动条」那段)。 */}
        <div className="card">
          <div className="card-hd" style={{ flexWrap: "wrap", rowGap: 6 }}>
            {/* 家数照字典算, 不写死"五家": 管理员在字典里增删一家之后, 标题上那个数就成了假的 */}
            <h3>{companies.length ? `${companies.length} 家集团组织横向对比` : "集团组织横向对比"}</h3><span className="sp" />
            <span className="sub">点击行即切换查看范围</span>
          </div>
          <div className="card-bd" style={{ padding: 0 }}>
            {detail.loading && !detail.data ? (
              <SkelRows n={companies.length || 5} />
            ) : detail.error ? (
              <Failed error={detail.error} onRetry={detail.reload} />
            ) : compRows.length ? (
              <>
                {/* overflow:visible 是为了表头 sticky 能钉在更外层的滚动区上: .tw 默认的
                    overflow-x:auto 会让自己变成"最近的滚动容器", 而它自己不纵向滚 */}
                <div className="tw" style={{ overflow: "visible" }}>
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th style={{ width: 128 }}>集团组织</th>
                        <th style={{ width: 70 }}>可见</th>
                        <th style={{ width: 70 }}>你可读</th>
                        <th style={{ width: 82 }}>本月新增</th>
                        <th style={{ width: 92 }}>最近入库</th>
                        <th style={{ width: 82 }}>平均时长</th>
                        <th style={{ width: 96 }}>转写句数</th>
                        <th style={{ width: 82 }}>录音覆盖</th>
                        <th style={{ width: 66 }}>问答</th>
                        <th style={{ width: 78 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {compRows.map((r) => {
                        const on = !!r.key && scope === r.key;
                        return (
                          <tr
                            key={r.key || "__unconfirmed"}
                            className={`clk${!r.key ? " row-unconfirmed" : ""}`}
                            title={r.key ? (on ? "返回全集团" : `切换到 ${r.name}`) : "这些会议尚未确认归属集团组织"}
                            onClick={() => r.key && setScope(on ? SCOPE_ALL : r.key)}
                          >
                            <td>
                              <span className="row" style={{ gap: 7 }}>
                                <i className="dot" style={{ background: r.color }} />
                                <b style={{ fontWeight: 600 }}>{r.name}</b>
                              </span>
                            </td>
                            <td className="num">{r.n}</td>
                            <td className="num" style={{ color: r.full ? "var(--green)" : "#a8b1c2", fontWeight: r.full ? 600 : 400 }}>{r.full}</td>
                            <td className="num">{r.month}</td>
                            <td className="num" style={{ fontSize: "11.6px" }}>{r.last ? r.last.slice(5) : "—"}</td>
                            {/* 平均时长没有真实时长可算(区间内一场都没记到结束时间)时给破折号, 不用 0′ 冒充 */}
                            <td className="num">{r.durN ? `${Math.round(r.dur / r.durN)}′` : "—"}</td>
                            <td className="num">{r.tr.toLocaleString()}</td>
                            <td className="num">{r.n ? `${Math.round((r.audio / r.n) * 100)}%` : "—"}</td>
                            <td className="num">{r.qa}</td>
                            <td>
                              {r.key ? (
                                on
                                  ? <span className="pill" style={{ color: "var(--green)", borderColor: "#bfe6cd", background: "var(--green-s)" }}>查看中</span>
                                  : <span className="btn btn-xs">下钻</span>
                              ) : (
                                // 「未确认集团组织」不是一个可切的范围, 所以不给下钻按钮
                                <span className="muted" style={{ fontSize: "11.4px" }}>—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {capped ? (
                  <div className="snote" style={{ padding: "10px 16px 12px" }}>
                    全集团在该日期范围内命中 {detailTotal} 篇，明细一次只取最近 {rows.length} 篇参与汇总，
                    因此各家的「可见 / 你可读」等计数在超大数据量下会偏小（要精确数就用上面的日期范围收窄）。
                  </div>
                ) : null}
              </>
            ) : (
              // 集团组织字典没回来时才有这一支: 有字典就照着每家组织都列出来(区间内没有会也是 0 行数据)
              <div className="empty">集团组织字典还没有回来，暂时无法列出各家组织的横向对比。稍后刷新即可。</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function GroupOverviewPage() {
  return <OverviewBody />;
}

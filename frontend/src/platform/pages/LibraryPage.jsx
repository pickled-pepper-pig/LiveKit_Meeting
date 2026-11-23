// 纪要管理库(/library) —— 原型 PAGES.library(第 1302-1397 行)+ libFiltered(第 1266-1300 行)
// 的 React 版。控件顺序、DOM 结构、列宽、文案都逐字照原型, 但有一处**必须**不同:
//
// 原型把全库放在一个 JS 数组里, 筛选/排序/分页都是前端数组操作。真实库里没有这个数组
// —— 行集、总数、权限收敛都在 gateway 的 SQL 里(见 listMinuteRows), 所以这里一个筛选
// 都不在前端做: 每个条件都翻成 listMinutes 的参数交给服务端, 拿回来的就是当页要渲染的行。
// 顺手拉全量再本地 filter 的实现方式会同时丢掉真分页与"服务端按身份收敛可见性"这两件事。
//
// 状态放在 URL 里(useSearchParams 直读, 不另存一份 useState): 筛选条是这一页的全部状态,
// 两处存就必然出现"地址栏说一套、页面显示另一套"。刷新/回退/把链接发给同事都直接回到同一屏。
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { DatePicker, Input, Pagination, Popover, Select, Tooltip } from "antd";
import dayjs from "dayjs";
import { useMinutes } from "../MinutesContext.jsx";
import { getPlatformStats, listMinutes, listAccessRequests, fmtDur, fmtMDHM } from "../api.js";
import { PLATFORM_PATHS } from "../routes.jsx";
import { gotoMinuteTab } from "../../core/portalTabs.js";
import { POPUP_CLASS } from "../antdTheme.js";
import useResource from "../useResource.js";
import Icon from "../icons.jsx";
// Avatar 复用 Tags.jsx 那一份(与会议界面同一套身份色板): 同一个人的头像在会中字幕、
// 详情页和本页必须是同一个颜色, 在本文件再写一个 ava() 就等于让颜色按页面漂移。
import { CompanyTag, CategoryTag, Avatar } from "../components/Tags.jsx";
import { Failed, TableSkeleton } from "../components/PageState.jsx";
import ScopeChip from "../components/ScopeChip.jsx";
import ConfirmModal from "../components/ConfirmModal.jsx";
import { toast } from "../toast.jsx";
import { deleteMeetings } from "../../core/api/recording.js";
import "./library.css";

const DEFAULT_SIZE = 10;

/** 空串=不筛。这些默认值同时是"URL 里不该出现的值"(见 patchParams) */
const DEFAULTS = {
  q: "", company: "", cat: "", range: "all", from: "", to: "", role: "", vis: "", sort: "date_desc",
  page: "1", size: String(DEFAULT_SIZE),
};

/** 时间预设。后端只有 from/to 两个参数(没有 range), 所以预设在这页换算成日期 */
const RANGE_OPTIONS = [["all", "全部时间"], ["7", "近 7 天"], ["30", "近 30 天"], ["90", "近一季"], ["custom", "自定义…"]];

/**
 * 与"我"的关系(role 由服务端按验签身份判定, 前端不自报身份)。卡头只留这两枚, 且两档互斥
 * (attend 已把主持的那批切掉), 所以「我主持的」+「我参与的」正好等于"我在名单内的全部场次":
 *
 *   · 「我申请的」不再摆在这里 —— 那是跨集团组织**查阅申请**, 归属 查阅授权 页(grants?tab=mine)。
 *     后端也没有这一档(gateway 的 buildMinuteScopeSql 只有 host/mine/attend/pending), 摆成一枚 chip
 *     等于用"筛选器"的外形装了个跳转按钮: 它不能和可见性/时间叠加, 点完还跳离本页。
 *   · 「待归档」同样撤掉筛选入口, 但**行本身照旧出现在全部纪要里**(行上有橙色"待归档"标记)。
 *     它是补录/建档流程的待办, 不是查阅主线; 让它占一枚一级 chip, 等于在提醒每个查阅的人
 *     "这里有一件不归你管的事"。
 */
const ROLE_TIPS = {
  host: "会议由我主持，纪要正文通常可修订",
  attend: "我在该场参会名单内且非主持人（主持的那些在「我主持的」里）",
};

/** URL 里 role 的合法值 = 卡头真提供的那两档; 旧链接里的 ?role=pending 会被当成"没筛" */
const ROLES = Object.keys(ROLE_TIPS);

/**
 * 入站旧名归一：?role=mine 曾经是「我参与的」那一档，但服务端的 mine 是"名单内（主持或列席）",
 * 于是 chip 写着 8、点进去是 8+21=29 行。现在那一档换成 attend（名单内且非主持），
 * 旧的 mine 链接照归一过去，别让它悄悄退化成"没筛"。
 */
const ROLE_ALIASES = { mine: "attend" };

const pad2 = (n) => String(n).padStart(2, "0");
const dayStr = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/**
 * 近 N 天 → 起止日期(含今天)。
 * 只给 YYYY-MM-DD 不给时刻: token-service 的 toMs() 会把裸日期按北京时间解释,
 * 并把 to 自动补到当天 23:59:59 —— 这里再补一次就成了两次偏移。
 */
function presetBounds(days) {
  const end = new Date();
  const start = new Date(end.getTime() - (days - 1) * 86400000);
  return { from: dayStr(start), to: dayStr(end) };
}

/**
 * 会议时长(分钟) -> 人话。两个刻意的选择:
 *   · 不用 api.js 的 fmtDur —— 那是「录音胶囊」的 m:ss 口径, 90 分钟的会会渲染成
 *     "90:00", 夹在一堆数字列里读起来像秒。这里跟 GroupOverviewPage 的 fmtAvg 同一
 *     说法(「1 小时 20 分」), 免得同一个量在两个页面上长成两种格式。
 *   · 0/缺失返回 null 而不是 "0 分" —— 服务端的 durationMinOf 把"未结束"算成 0
 *     (明确不猜"到现在为止"), 于是 0 是「不知道」而不是「这场会只开了 0 分钟」。
 *     调用方拿 null 画破折号。
 */
function fmtDurMin(min) {
  const m = Math.round(Number(min) || 0);
  if (m <= 0) return null;
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (!h) return `${m} 分`;
  return r ? `${h} 小时 ${r} 分` : `${h} 小时`;
}

/** 我对某篇的查阅申请状态(原型 reqSt / reqPill, 第 1312-1318 行) */
const REQ_ST = {
  pending: ["等待处理", "#b06c0f", "#f2d9b3"],
  approved: ["已批准", "#0c8a43", "#bfe6cd"],
  rejected: ["已拒绝", "#d9363e", "#d9363e33"],
  // approved + 无生效级别 = 授权已被撤销(撤销删的是授权行, 申请单停在 approved)。
  // 再亮绿色「已批准」就是在撒谎 —— 与 GrantsPage 的撤销态同一判定口径。
  revoked: ["授权已撤销", "#5a6675", "#d7dee8"],
};

/**
 * 主题行上的角标尺寸。
 * marginLeft 不是装饰：JSX 会吃掉相邻元素之间那段换行的空白，三枚角标（待归档/涉密/未生成）
 * 原本零间距直接贴在一起，读起来像一个词。间距统一由这里给，标题后面不再补 `{" "}`。
 */
const BADGE = { fontSize: "10.5px", padding: "1px 6px", marginLeft: 4 };

function ReqPill({ status }) {
  const [label, color, border] = REQ_ST[status] || ["未知", "#a8b1c2", "#dfe4ec"];
  return (
    <span
      className="pill"
      style={{ ...BADGE, color, borderColor: border, background: "transparent" }}
      title="我的查阅申请状态"
    >
      {label}
    </span>
  );
}

/** 表格列宽(骨架行要用同一组宽度，否则加载完那一瞬间整表会横向抖一下) */
const COLS_ALL = [
  { k: "code", t: "会议编号", w: 158 },
  { k: "title", t: "会议主题", w: 310 },
  { k: "company", t: "集团组织", w: 88 },
  { k: "cat", t: "类别", w: 72 },
  { k: "date", t: "会议时间", w: 94 },
  { k: "dur", t: "时长", w: 78 },
  { k: "host", t: "主持人", w: 60 },
  { k: "att", t: "出席人员", w: 88 },
  { k: "assets", t: "音频资产", w: 110 },
  { k: "ops", t: "操作", w: 80 },
];

/**
 * 「操作」列现在放两件事: 「提问」(进本篇详情页的提问页签) 与「删除」(该场主持人或管理员
 * 可见, 纯图标按钮)。提问的判据是服务端的 `vis === "full"` —— 即"你能读这篇正文"的人都能问:
 * 主持/列席、管理员、公开(open)的会，以及**被批准只读或读写**的申请人（AccessGrant 未过期）。
 * 后者以前只有目录级判据(isMineOf)，被批了授权的人点开详情能看正文却在库里找不到提问入口。
 * 删除的管理员豁免是 2026-10-20 的产品口径(全库删除汇聚到总管); 两者都与跨纪要检索那个
 * 开关无关(它管的是侧栏与 /ai 路由, 见 routes.jsx)。
 * 表头、骨架行与空态的 colSpan 都读同一个 COLS。
 */
const COLS = COLS_ALL;

/** 出席人员列：前 3 个头像 + 悬停全名单(原型第 1372-1376 行那一坨的 React 版) */
function AttendeeCell({ row }) {
  if (row.vis === "meta") {
    return <span className="pill" style={{ color: "#a8b1c2" }}><Icon name="lock" />受保护</span>;
  }
  const atts = row.attendees ?? [];
  // 降级路径：名单没给(旧后端未返回这一列，或那篇确实没登记参会人)时只报人数 ——
  // 悬停浮层若渲染成空壳，看着像"名单被藏起来了"，而那正是上锁才该有的观感。
  // 一个人都没有时给破折号而不是"0": 未建档的场次从没登记过参会名单, 那个 0 是
  // "我们不知道", 不是"这场会没人参加" —— 后者会被读成数据坏了。
  if (!atts.length) return row.attendeeCount ? <span className="pill">{row.attendeeCount}</span> : <span className="muted">—</span>;
  const extra = atts.length - Math.min(3, atts.length);
  return (
    /* 名单交给 antd Popover(portal 到 body), 不再是 .att-hold 内的 position:absolute:
       本页现在把表体做成"卡内滚"的滚动容器(见 library.css 与本文件的 page-fit), 绝对定位的
       浮层会被最近的 overflow:auto 祖先裁掉 —— 原先 .tw 为了放它不得不写 overflow:visible,
       于是横向滚动只能推给整页。portal 出去两个问题一起消掉(同详情页问答留档那处的理由)。
       root 必须带 plf: 弹层在 .plf 子树之外, 不带就丢了设计令牌与 .ap-hd/.ap-i 这些规则。 */
    <Popover
      trigger={["hover"]}
      placement="rightTop"
      mouseLeaveDelay={0.12}
      classNames={{ root: `plf ${POPUP_CLASS} att-pop` }}
      content={(
        <div className="ap-list">
          <span className="ap-hd">出席人员 · {atts.length} 人</span>
          {atts.map((a, i) => (
            <span className="ap-i" key={`pop-${a.name}-${i}`}>
              <Avatar name={a.name} size={16} />
              <span className="nm">{a.name}</span>
              {a.role === "host" ? <span className="role">主持人</span> : null}
            </span>
          ))}
        </div>
      )}
    >
      <span className="att-hold">
        <span className="row" style={{ gap: 0 }}>
          {atts.slice(0, 3).map((a, i) => (
            <span key={`${a.name}-${i}`} style={{ marginRight: -6, border: "2px solid #fff", borderRadius: "50%" }}>
              <Avatar name={a.name} size={20} />
            </span>
          ))}
          {extra > 0 ? (
            <span className="pill" style={{ marginLeft: 9, fontSize: "10.5px", padding: "1px 5px" }}>+{extra}</span>
          ) : null}
        </span>
      </span>
    </Popover>
  );
}

/**
 * 音频资产列 —— 只回答两个数: **这场会录了多久**(主行) 与 **转写了多少句**(次行)。
 *
 * 曾经这一格还摆第三件事: 拿 audioSec / durationMin 倒推「录音有没有罩住整场会」, 不足九成
 * 就染成橙色写成「1′ / 9′」。那个比值不是事实而是推测 —— 一场中途才开的会和一场反复开关
 * 五次的会能算出同一个数, 而列表上没人有能力区分它们; 加上「时长」列本来就给了会议时长,
 * 两个数并排只会让人以为是同一个量的两种写法。现在覆盖率与分段数一起撤出列表,
 * 需要看的人去详情页(那边的「音频与转写资产」卡有逐段与覆盖率)。
 *
 * 「有没有录音」问两个证据里任一个: audioSec 是历来的口径, recCount 是后加的 —— 只认后者
 * 会在"前端已上新包、gateway 还是旧版"那段时间里把每一行都说成"无录音"。
 *
 * 主行的单位**恒为时长**(2026-10-21 统一): 净覆盖为 0 但确有录音(尾巴段落在墙钟外)时
 * 降级用资产总时长 recSumSec, 而不是换写成"1 段" —— 一格里两种单位让人以为口径随机。
 * "共 N 段"只进悬停文案, 逐段清单在详情页。
 *
 * audioSec 的口径(2026-10-20 起)是各录音**时段与会议墙钟求交后的并集净时长**:
 * 并行录制的多路同一时刻只计一次、散会后才停的录制尾巴不计入, 所以这个数不会超过
 * 「时长」列的会议墙钟。此前是各段 DurationMs 直加, SL-20261020-73812eec 那场
 * 47 分钟的会因卡滞 egress 双轨录制, 显示过 86:16。
 */
function AudioCell({ row }) {
  if (row.vis === "meta") {
    // meta(未出席, 只有目录)时两样资产都被服务端收敛掉了, 这格只剩一句"受保护"
    return <span className="pill" style={{ color: "#a8b1c2" }}><Icon name="lock" />受保护</span>;
  }
  const audioSec = Number(row.audioSec) || 0;
  // 段数取服务端真数(见 api.js 的 recCount 契约): 只用于文案说明, 不再当主数字 ——
  // 整列主行统一为"时长"一种单位(2026-10-21), "几段"的说法留给详情页。
  const recCount = Number(row.recCount) || 0;
  // 资产总时长(不与墙钟求交): 尾巴段整体落在会议墙钟之外时净覆盖 audioSec=0 而录音真实存在
  // (实例: SL-20261019-8b5224cc, 33 秒的收尾落在散会后 0.6 秒), 此时用它保住"时长"单位。
  const assetSec = Number(row.recSumSec) || 0;
  const sentences = Number(row.transcriptCount) || 0;

  let main;
  if (audioSec) {
    main = (
      <span className="pill" title={`会内录音覆盖(并行段去重) ${fmtDur(audioSec)}${recCount > 1 ? ` · 共 ${recCount} 段` : ""}`}>
        <Icon name="audio" />{fmtDur(audioSec)}
      </span>
    );
  } else if (assetSec) {
    main = (
      <span className="pill" title={`录音 ${recCount} 段共 ${fmtDur(assetSec)}，均在会议时间窗外(散会后落盘的收尾)`}>
        <Icon name="audio" />{fmtDur(assetSec)}
      </span>
    );
  } else if (recCount) {
    // 走到这里的只有"completed 但 DurationMs 缺失"的旧行: 时长无从得知, 段数是唯一事实
    main = <span className="pill" title="录音已落盘，时长未记录">段数未知 · {recCount} 段</span>;
  } else {
    main = (
      <span className="pill" style={{ color: "#a8b1c2", borderColor: "#dfe4ec" }} title="本会议未开启混音录音">
        <Icon name="audio" />无录音
      </span>
    );
  }

  return (
    <div className="aud-cell">
      {main}
      {sentences ? <span className="aud-sub" title="本场会议的逐路转写句数">{`转写 ${sentences}`}</span> : null}
    </div>
  );
}

/** 行上的三种角标：只描述"这篇处于什么状态"，不参与任何权限判断 */
function RowBadges({ row }) {
  const pending = !row.code || !row.companyKey || !row.categoryKey;
  const gen = row.genStatus;
  const notGenerated = !!gen && gen !== "ready";
  if (!pending && !notGenerated && row.visibility !== "restricted") return null;
  return (
    <>
      {pending ? (
        <span className="pill" style={{ ...BADGE, color: "#b06c0f", borderColor: "#f2d9b3", background: "var(--orange-s)" }} title="尚未建档，或正文尚未归档入库，或集团组织/类别分区未确认">待归档</span>
      ) : null}
      {row.visibility === "restricted" ? (
        <span className="pill" style={{ ...BADGE, color: "#d9363e", borderColor: "#f3c8cb", background: "var(--red-s)" }} title="涉密会议：非参会人完全不可见，也不在接受查阅申请之列">涉密</span>
      ) : null}
      {notGenerated ? (
        <span className="pill" style={{ ...BADGE }} title={`正文生成状态：${gen}`}>
          {gen === "running" ? "生成中" : gen === "pending" ? "未生成" : "生成失败"}
        </span>
      ) : null}
    </>
  );
}

export default function LibraryPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { scope, setScope, companies, categories, companyOf, categoryOf, isAdmin } = useMinutes();

  // 筛选状态一律从 URL 读(单一事实源)；只有关键词是本地草稿 —— 它要边打字边显示，
  // 而每敲一个字符就改一次地址栏会把历史记录刷爆，也来不及防抖。
  // company / sort / size 三项原型没有控件, 但仍从 URL 解析: 概览页下钻、工作台 KPI 卡
  // 这些深链会带它们进来, 只是不再渲染成可编辑的入口。
  const f = useMemo(() => {
    const raw = (k) => {
      const v = searchParams.get(k);
      return v === null ? DEFAULTS[k] : v;
    };
    // 工作台的 KPI 卡深链用的是 ?tab=host(routes.jsx 里约定的别名)，在这里归一成 role。
    // 白名单=卡头真提供的那两档：旧链接里的 role=pending(入口已撤)或 role=req(后端从来没有)
    // 一律当成"没筛"。留着一个界面上没有对应 chip 的筛选状态，比把它归零更难解释
    // —— 用户会看到"我主持的"没亮、列表却只有几行，而且没有取消的地方。
    const legacyTab = searchParams.get("tab");
    const pickRole = (v) => {
      const named = ROLE_ALIASES[v] ?? v;
      return ROLES.includes(named) ? named : "";
    };
    const role = pickRole(raw("role")) || pickRole(legacyTab);
    return {
      q: raw("q"), company: raw("company"), cat: raw("cat"), range: raw("range"),
      from: raw("from"), to: raw("to"), role, vis: raw("vis"), sort: raw("sort"),
      page: Math.max(1, Number(raw("page")) || 1), size: Math.min(200, Number(raw("size")) || DEFAULT_SIZE),
    };
  }, [searchParams]);

  const patchParams = useCallback((patch, { replace = false } = {}) => {
    const next = new URLSearchParams(searchParams);
    // tab= 是入站别名，出站链接统一只写 role= —— 留着它会出现"tab=host 与 role=mine 并存"
    // 这种自相矛盾且没人能看懂的链接
    next.delete("tab");
    for (const [k, v] of Object.entries(patch)) {
      const s = v === undefined || v === null ? "" : String(v);
      if (s === "" || s === DEFAULTS[k]) next.delete(k);
      else next.set(k, s);
    }
    // 改了任何筛选条件都回第 1 页(patch 里没显式给 page 时)；第 1 页本身不写进地址栏
    if (!("page" in patch)) next.delete("page");
    setSearchParams(next, { replace });
  }, [searchParams, setSearchParams]);

  // 链接里带的 ?scope= 只在挂载时认一次(筛选条里的「数据范围」切换器才是这个状态的常驻入口)。
  // 不做双向同步：两处互相回写会出现"切了范围又被 URL 拽回去"的乒乓。
  const scopeApplied = useRef(false);
  useEffect(() => {
    if (scopeApplied.current) return;
    scopeApplied.current = true;
    const want = searchParams.get("scope");
    if (want && want !== scope && companies.some((c) => c.key === want)) setScope(want);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companies]);

  const [qDraft, setQDraft] = useState(f.q);
  // URL 变了(浏览器回退、同事发来的链接)就把输入框对齐过去；
  // 防抖落进 URL 后 f.q 与 qDraft 相等，这里的同值 setState 会被 React 直接跳过。
  useEffect(() => { setQDraft(f.q); }, [f.q]);
  useEffect(() => {
    if (qDraft === f.q) return undefined;
    const t = setTimeout(() => patchParams({ q: qDraft }, { replace: true }), 500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qDraft]);

  const bounds = useMemo(() => {
    if (f.range === "custom") return { from: f.from, to: f.to };
    if (f.range === "all") return { from: "", to: "" };
    return presetBounds(Number(f.range));
  }, [f.range, f.from, f.to]);

  const query = useMemo(() => ({
    scope,
    page: f.page,
    pageSize: f.size,
    q: f.q,
    company: f.company,
    cat: f.cat,
    role: f.role,
    vis: f.vis,
    from: bounds.from,
    to: bounds.to,
    sort: f.sort,
  }), [scope, f.page, f.size, f.q, f.company, f.cat, f.role, f.vis, bounds.from, bounds.to, f.sort]);

  // deps 用序列化后的键：useResource 把 deps 直接摊进 useEffect，传对象每次渲染都是新引用
  const res = useResource(() => listMinutes(query), [JSON.stringify(query)]);
  const rows = res.data?.rows ?? [];
  const total = Number(res.data?.total ?? 0);
  const pages = Math.max(1, Math.ceil(total / f.size));
  const loading = res.loading && !res.data;

  // 卡头两枚 chip 的计数(原型 hostN / mineAll.length - hostN)。
  // 与工作台同一份 /stats 口径, 不在这里数当页的行 —— 数当页会得到"最多 10"的假数。
  // attendedTotal 走的是 role=mine(名单内, 主持也算), hostTotal 走 role=host, 而主持必然
  // 在自己那场的名单内 ⇒ host ⊆ mine, 相减就是 role=attend 的行数 —— 与点进去那张表同源,
  // 不会再出现"chip 写 8、列表 29 行"。
  const stats = useResource(() => getPlatformStats({ scope }), [scope]);
  const mine = stats.data?.mine ?? {};
  const hostN = Number(mine.hostTotal ?? 0);
  const attendN = Math.max(0, Number(mine.attendedTotal ?? 0) - hostN);

  // 「我对这篇申请过没有」的客观状态(标题后那枚 pill)。只拉我发起的前 50 条建一张
  // code -> status 的表；服务端按"待批优先、创建时间倒序"返回, 所以第一次出现的那条
  // 就是要展示的状态。这是**标注**而不是筛选, 所以不参与 listMinutes 的参数。
  const myReqs = useResource(() => listAccessRequests({ mine: true, pageSize: 50 }), []);
  const reqStatusByCode = useMemo(() => {
    const map = new Map();
    for (const r of myReqs.data?.rows ?? []) {
      if (!r.code || map.has(r.code)) continue;
      const revoked = r.status === "approved" && r.grantedLevel == null;
      map.set(r.code, revoked ? "revoked" : r.status);
    }
    return map;
  }, [myReqs.data]);

  const filtered = !!(f.q || f.company || f.cat || f.role || f.vis || f.range !== "all");

  const toggleRole = (role) => patchParams({ role: f.role === role ? "" : role });

  /** chip 顺序照原型(host / attendee)；「我申请的」「待归档」为什么不在这里，见 ROLE_TIPS 上方注释 */
  const chips = [
    { role: "host", tip: ROLE_TIPS.host, label: `我主持的 ${hostN}` },
    { role: "attend", tip: ROLE_TIPS.attend, label: `我参与的 ${attendN}` },
  ];

  /**
   * 行点击 → 详情。
   * 待归档那行的 code 是 null(存量会议从未建档)，但网关定位单篇的钥匙有三种
   * (Code / Minute.Id / Meeting.Id，见 sqlServerStore 的 minuteKeyWhere)，
   * 所以退一步用 meetingId 当路径参数照样能打开 —— 不必把用户丢回旧历史页。
   */
  const openRow = (row) => gotoMinuteTab(navigate, PLATFORM_PATHS.minute(row.code ?? row.meetingId), row.title);

  /**
   * 删除会议: 该场主持人或管理员可删。
   * 归属判定不在这里做 —— 行上的 isHost 是 gateway 在列表 SQL 里用 personMatch(姓名+工号
   * 双路)算好的，删除时服务端还会在同一个事务里再复判一次(管理员豁免也由那次复判收口)；
   * 前端若自己拿 hostName 和当前用户名比, 就出现第二套口径, 早晚和闸门漂开。
   */
  const [delRow, setDelRow] = useState(null);
  const [deleting, setDeleting] = useState(false);

  const doDeleteMeeting = async () => {
    if (!delRow?.meetingId) return;
    setDeleting(true);
    try {
      await deleteMeetings([Number(delRow.meetingId)]);
      toast.success("会议已删除（含转写、纪要正文与录音）");
      setDelRow(null);
      res.reload();
      stats.reload();
    } catch (e) {
      // 401=门户身份与入会令牌都没认出来; 403=服务端复判判定非本人主持且非管理员。
      // 两种都保留弹窗外的列表原样, 不能假装删成功了。
      toast.error(e?.status === 403
        ? "只有该场主持人（或管理员）可以删除这场会议"
        : e?.status === 401
          ? "未识别到你的身份，请从门户重新进入平台后再试"
          : e?.message || "删除失败，请稍后重试");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="page lib-page page-fit">
      {/* ---------- 筛选条(原型 1320-1341)：控件顺序严格照原型，没有排序、没有集团组织下拉、
              没有「清空筛选」—— 集团组织维度由卡头前的 ScopeChip 承担，这里再来一个下拉会出现
              「范围=士兰集成 而组织筛了另一家」的自相矛盾 ---------- */}
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="card-bd" style={{ padding: "13px 16px" }}>
          <div className="toolbar">
            {/* 每个控件带字段名(关键词/范围/…), 与门户后台的表单式筛选条同一读感:
                控件本身的 placeholder 是提示语, 不能指望它同时担当字段名 */}
            <span className="flt-item">
              <span className="flt-cap">关键词</span>
              <Input
                className="gsearch"
                // 原型的 .gsearch 是"绝对定位一个放大镜 + 裸 input", antd 的 prefix 就是这件事
                // 的正规版本; allowClear 顺手替掉了原型里根本没有的「清空筛选」按钮。
                // 高度/浅底/圆角由 platform.css 的 `.gsearch.ant-input-affix-wrapper` 按原型定(34)
                style={{ width: 250 }}
                prefix={<Icon name="search" />}
                placeholder="标题 / 编号 / 关键词 / 出席人"
                value={qDraft}
                allowClear
                onChange={(e) => setQDraft(e.target.value)}
                // 回车立刻查：防抖窗口只有 500ms，但对"我已经打完了"的人来说 500ms 也是卡
                onPressEnter={() => patchParams({ q: qDraft })}
                onClear={() => patchParams({ q: "" })}
              />
            </span>
            <span className="flt-item">
              <span className="flt-cap">范围</span>
              <ScopeChip />
            </span>
            <span className="flt-item">
              <span className="flt-cap">可见性</span>
              <Select
                value={f.vis}
                onChange={(v) => patchParams({ vis: v })}
                popupClassName={POPUP_CLASS}
                popupMatchSelectWidth={false}
                options={[
                  { value: "", label: "全部可见" },
                  { value: "full", label: "仅可读正文" },
                  { value: "meta", label: "仅上锁的目录" },
                ]}
              />
            </span>
            <span className="flt-item">
              <span className="flt-cap">类别</span>
              <Select
                value={f.cat}
                onChange={(v) => patchParams({ cat: v })}
                popupClassName={POPUP_CLASS}
                popupMatchSelectWidth={false}
                options={[
                  { value: "", label: "全部类别" },
                  ...categories.map((c) => ({ value: c.key, label: c.name })),
                ]}
              />
            </span>
            <span className="flt-item">
              <span className="flt-cap">时间</span>
              <Select
                style={{ minWidth: 112 }}
                value={f.range}
                popupClassName={POPUP_CLASS}
                popupMatchSelectWidth={false}
                options={RANGE_OPTIONS.map(([v, n]) => ({ value: v, label: n }))}
                onChange={(v) => {
                  // 离开"自定义"要连起止一起清掉：留着 from/to 会让下一次切回自定义时
                  // 显示一对没人选过的旧日期，而它们仍在参与筛选
                  patchParams({ range: v, ...(v === "custom" ? {} : { from: "", to: "" }) });
                }}
              />
              {f.range === "custom" ? (
                <span className="row" style={{ gap: 6, alignItems: "center", flex: "0 0 auto" }}>
                  <DatePicker
                    size="small"
                    style={{ width: 128 }}
                    allowClear={false}
                    popupClassName={POPUP_CLASS}
                    format="YYYY-MM-DD"
                    placeholder="开始日期"
                    value={f.from ? dayjs(f.from) : null}
                    onChange={(_, s) => patchParams({ from: typeof s === "string" ? s : "" })}
                  />
                  <span className="muted" style={{ fontSize: "11.8px" }}>至</span>
                  <DatePicker
                    size="small"
                    style={{ width: 128 }}
                    allowClear={false}
                    popupClassName={POPUP_CLASS}
                    format="YYYY-MM-DD"
                    placeholder="结束日期"
                    value={f.to ? dayjs(f.to) : null}
                    onChange={(_, s) => patchParams({ to: typeof s === "string" ? s : "" })}
                  />
                </span>
              ) : null}
            </span>
          </div>
        </div>
      </div>

      {/* ---------- 清单(原型 1343-1394) ----------
          fit = 本页唯一吃剩余高度的那一块(骨架见 platform.css「页面不出滚动条」那段):
          筛选条与分页条按内容高, 中间这张表在卡体里滚、表头钉住, 于是页面级滚动条不再出现。 */}
      <div className="card fit">
        <div className="card-hd" style={{ flexWrap: "wrap", rowGap: 6 }}>
          <h3>纪要清单</h3>
          {chips.map((c) => (
            <span
              key={c.role}
              role="button"
              tabIndex={0}
              title={c.tip}
              className={`chip${f.role === c.role ? " on" : ""}`}
              onClick={() => toggleRole(c.role)}
              onKeyDown={(e) => { if (e.key === "Enter") toggleRole(c.role); }}
            >
              {c.label}
            </span>
          ))}
          {f.role ? (
            <span
              role="button"
              tabIndex={0}
              className="chip"
              onClick={() => patchParams({ role: "" })}
              onKeyDown={(e) => { if (e.key === "Enter") patchParams({ role: "" }); }}
            >
              <span className="dot" style={{ background: "#8d97a8" }} />全部纪要
            </span>
          ) : null}
        </div>

        {/* fit-body = 整页唯一出滚动条的一层(纵向滚行、横向滚列), 表头 sticky 就钉在它上面 */}
        <div className="card-bd fit-body" style={{ padding: 0 }}>
          {/* overflow:visible 现在是为了 sticky: 中间层若自己成了"最近的滚动容器",
              表头就会去钉它、而它自己不纵向滚, 结果表头跟着行一起滚走。
              横向滚动已经上移到上面那层 .fit-body, 这里不再需要它出面;
              出席人员的悬停名单也已 portal 到 body(见 AttendeeCell), 不再靠它放行。 */}
          <div className="tw" style={{ overflow: "visible" }}>
            <table className="tbl" style={{ tableLayout: "fixed" }}>
              <thead>
                <tr>
                  {COLS.map((c) => <th key={c.k} style={{ width: c.w }}>{c.t}</th>)}
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <TableSkeleton cols={COLS.map((c) => c.w)} rows={Math.min(f.size, 8)} />
                ) : res.error ? (
                  <tr>
                    <td colSpan={COLS.length} style={{ border: "none" }}>
                      <Failed error={res.error} onRetry={res.reload} text="纪要列表加载失败" />
                    </td>
                  </tr>
                ) : rows.length ? rows.map((row) => {
                  const meta = row.vis === "meta";
                  const key = row.code ?? `m-${row.meetingId}`;
                  // 问答入口的实际可见条件, 下面画破折号占位时要复用同一个判断,
                  // 否则"能看到正文但没有入口"的行会既没按钮也没占位, 空出一格。
                  // 最后那半条是防呆: 两个 id 都没有的行无处可跳(详情页只认 档案号/minuteId/meetingId)
                  // 判据只看服务端算好的 vis='full'(主持/列席/管理员/公开/被批只读或读写),
                  // 详情页问答闸门与之一致(那页 masked=非 full 时把 ?tab=ask 回落成正文)。
                  const qaEntry = row.vis === "full" && !!(row.code || row.meetingId);
                  const reqSt = row.code ? reqStatusByCode.get(row.code) : undefined;
                  return (
                    <tr key={key} className={`clk${meta ? " mrow" : ""}`} onClick={() => openRow(row)}
                      title={meta ? "仅目录可见，点开可查看申请入口" : undefined}>
                      <td className="mono" style={{ whiteSpace: "nowrap" }}>
                        {row.code ? (
                          <>
                            {row.code}
                            {/* 复制编号是"拿走这串字", 不能顺带触发整行的跳转 —— stopPropagation 挡住 */}
                            <Tooltip title="复制会议编号">
                              <button type="button" className="copy-btn" aria-label={`复制会议编号 ${row.code}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  navigator.clipboard.writeText(row.code)
                                    .then(() => toast.success("会议编号已复制"))
                                    .catch(() => toast.error("复制失败，请手动选取"));
                                }}>
                                <Icon name="copy" />
                              </button>
                            </Tooltip>
                          </>
                        ) : <span className="muted">未编号</span>}
                      </td>
                      <td>
                        <div style={{ fontWeight: 500, lineHeight: 1.45 }}>
                          {row.title || "（未命名会议）"}
                          <RowBadges row={row} />
                          {meta ? <span className="lock" style={{ marginLeft: 4 }} title="仅目录可见，正文需申请查阅"><Icon name="lock" /></span> : null}
                          {/* 原型只在 role=req 筛选下画这枚 pill；后端没有那一档、chip 改成了
                              跳转，所以这里在所有行上按映射画它 —— 它是「我对这篇申请过没有」的
                              客观状态，本来就不该依赖某个筛选条件才出现 */}
                          {reqSt ? <ReqPill status={reqSt} /> : null}
                        </div>
                        {/* meta 行到此为止：关键词是正文的压缩，后端给了也不渲染 */}
                        {meta ? (
                          <div style={{ fontSize: 11, color: "#a8b1c2", marginTop: 4 }}>你未出席本次会议，正文、转写与录音已上锁</div>
                        ) : (row.keywords?.length ? (
                          <div className="row" style={{ gap: 6, marginTop: 4, flexWrap: "wrap" }}>
                            {row.keywords.slice(0, 3).map((k) => (
                              <span key={k} style={{ fontSize: "10.8px", color: "var(--t3)", background: "var(--panel-2)", border: "1px solid var(--line-2)", borderRadius: 4, padding: "0 5px" }}>{k}</span>
                            ))}
                          </div>
                        ) : null)}
                      </td>
                      <td><CompanyTag companyOf={companyOf} k={row.companyKey} /></td>
                      <td><CategoryTag categoryOf={categoryOf} k={row.categoryKey} /></td>
                      <td className="num" style={{ whiteSpace: "nowrap" }}>{fmtMDHM(row.startedAt)}</td>
                      {/* 时长与开始时间同属目录级信息(不含正文), 故 meta 行也照给。
                          进行中的会在服务端算成 0 → 这里画破折号, 不显示一个正在增长的数 ——
                          列表没有轮询, 那个数下一秒就假了。 */}
                      <td className="num" style={{ whiteSpace: "nowrap" }}>
                        {fmtDurMin(row.durationMin) || (
                          <span className="muted" title="会议尚未结束或未记录结束时间，不预估时长">—</span>
                        )}
                      </td>
                      <td>{row.hostName || "—"}</td>
                      <td><AttendeeCell row={row} /></td>
                      <td><AudioCell row={row} /></td>
                      {/* 操作列恒在(两个入口都不随 AI 检索开关走); 两个按钮都没有时画破折号占位 */}
                      <td onClick={(e) => e.stopPropagation()} className="ops-cell">
                        {qaEntry ? (
                          <Tooltip title="提问">
                            <button type="button" className="ask-btn ico" aria-label={`就 ${row.code || row.meetingId} 提问`}
                              onClick={() => gotoMinuteTab(navigate, `${PLATFORM_PATHS.minute(row.code ?? row.meetingId)}?tab=ask`, row.title)}>
                              <Icon name="ep-chat" />
                            </button>
                          </Tooltip>
                        ) : null}
                        {(row.isHost || isAdmin) && row.meetingId ? (
                          <Tooltip title="删除">
                            {/* 图标按钮 + 短提示即可: 删什么、能不能恢复, 确认弹窗里会完整说清 */}
                            <button type="button" className="del-btn" aria-label={`删除会议 ${row.code || row.meetingId}`}
                              onClick={() => setDelRow(row)}>
                              <Icon name="ep-delete" />
                            </button>
                          </Tooltip>
                        ) : null}
                        {!qaEntry && !((row.isHost || isAdmin) && row.meetingId) ? (
                          <span className="muted" style={{ fontSize: "11.6px" }}>—</span>
                        ) : null}
                      </td>
                    </tr>
                  );
                }) : (
                  <tr>
                    <td colSpan={COLS.length} style={{ border: "none" }}>
                      {/* 两种空态必须分开说：「库里没有」是事实，「筛得太严」是可以自救的提示。
                          这里不放"清空筛选"按钮 —— 筛选条里已经没有这个控件了 */}
                      <div className="empty">
                        {filtered || f.sort !== DEFAULTS.sort ? (
                          <>没有符合条件的纪要{f.q ? <>（关键词「{f.q}」）</> : null}</>
                        ) : (
                          "纪要库里还没有内容。散会后 AI 会自动生成并归档，无需人工建档。"
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* 分页条(原型 1390-1394 的文案留在左边) + antd Pagination 作控件。
            不显示「每页条数」：原型 LIBSIZE 是常量 10，能改条数就等于多一个没人要的口径。 */}
        <div className="card-bd" style={{ borderTop: "1px solid var(--line-2)", padding: "11px 16px" }}>
          <div className="row" style={{ gap: 9 }}>
            <span className="muted" style={{ fontSize: "11.8px" }}>
              共 {total} 篇 · 第 {f.page} / {pages} 页
            </span>
            <span className="sp" />
            <Pagination
              size="small"
              current={f.page}
              total={total}
              pageSize={f.size}
              disabled={!!res.error}
              showSizeChanger={false}
              showQuickJumper={false}
              responsive={false}
              onChange={(p) => patchParams({ page: p })}
            />
          </div>
        </div>
      </div>

      {/* 删除确认: 级联删是物理删(库里无软删标记), 弹窗里必须把"删哪些东西"说全 */}
      <ConfirmModal
        open={!!delRow}
        title="删除这场会议"
        danger
        okText="确认删除"
        confirmLoading={deleting}
        onOk={doDeleteMeeting}
        onCancel={() => setDelRow(null)}
      >
        {delRow ? (
          <div>
            <div style={{ fontWeight: 500 }}>
              {delRow.code ? <span className="mono">{delRow.code}　</span> : null}
              {delRow.title || "（未命名会议）"}
            </div>
            <div style={{ marginTop: 8, color: "var(--red)" }}>
              将连同转写记录、纪要正文、问答留档与录音一并删除，不可恢复。
            </div>
          </div>
        ) : null}
      </ConfirmModal>
    </div>
  );
}

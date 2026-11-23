// 「我的会议」页(/room-mine) —— 按月看与本人相关的会议室预约
//
// 与「预约日历」的分工: 日历答"哪间房什么时候空着"(全体占用、房间×时间两轴)，本页答"我这个月有哪些会"
// (只与我相关、日期×星期两轴的月历)。同一条按日展开的取数链路，差别只在服务端有没有按人收窄。
//
// 为什么主体是月历而不是清单: 这一页要回答的是"哪几天有会、哪天还空着"，这是一个**分布**问题；
// 清单把条目排成一列，读完三十行也说不出"18 号那天是不是空的"。清单形态仍保留为一个视图开关
// (页头那颗 Segmented)，因为"逐条扫主题"是另一种读法，两种读法的数据是同一次取数、同一套筛选，
// 换的只是画法 —— 拆成两页才会真长出两份取数与两份口径。
//
// 一格放得下: 实测本月可归户的 324 人共 1283 条条目，人均 3.96 条，**单人单日最多 4 条**、
// 均值 1.21(人日数 1060)。所以月格不需要"点进去看更多"那一层 —— 溢出折叠会把"这天有 4 个会"
// 这件正是要看的事折成一个 +N。
//
// "我的"完全由服务端判(预约人 / 参与人两支取并集，归户走 sys_user.oa_id，见 routes.jsx 的
// ROOM_MINE_ENABLED 注释)：前端不传身份、也不拿姓名再筛一遍。两套口径同时生效时，
// 表现是"列表里有但我筛掉了"，而人只会怀疑列表错了。
//
// 悬停看详情：月格条目与清单行挂 roomBookingShared.jsx 的 useDetailHoverTip，鼠标进入即出
// 多行详情卡，**不设点击弹窗** —— 详情就是一段只读文本，悬停即得，点击弹窗只是多挡一层。
// 预约日历上同一组字段的弹窗口径不变，两页 hover 出的卡由同一个函数拼装，逐字同源。
// 详情一律由已经拿到的那一条渲染、不按编号另发请求：若开一条"拿预约编号换详情"的接口，
// 收窄就只剩前端自觉 —— 而"只能看自己的会"这件事一旦能被编号绕过，就不再是口径了。
import React, { useMemo, useState } from "react";
import { Button, Segmented } from "antd";
import { fmtMinute, listMyRoomBookings } from "../api.js";
import { Failed, TableSkeleton } from "../components/PageState.jsx";
import { useResource } from "../useResource.js";
import {
  IdentityGate, MonthCalendarSkeleton, MonthItem, VISIBLE_AREA, WEEK_HEADS, detailLines, endOfMonth,
  inVisibleArea, isWholeDayPast, monthWeeks, rangeOf, startOfMonth, statusOf, toYMD,
  useBookingIdentity, useDetailHoverTip,
} from "./roomBookingShared.jsx";
import "./roombooking.css";

/** 视图形态。两者共用同一次取数与同一套状态筛选，只是画法不同 */
const VIEWS = [
  { value: "month", label: "月历" },
  { value: "list", label: "清单" },
];

/** 状态口径。'future'/'now'/'past' 由条目时刻与**当前**时刻现算 —— 服务端算会把长时间开着的
 *  页面冻在加载那一刻(一场两小时的会在"即将开始"里挂两小时)，现算的代价只是一次 filter。 */
const STATES = [
  { key: "", label: "全部" },
  { key: "future", label: "未开始" },
  { key: "now", label: "进行中" },
  { key: "past", label: "已结束" },
];

/** 所在月的中文标签 */
function monthLabel(d) {
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
}

export default function RoomMinePage() {
  const me = useBookingIdentity();
  const [cursor, setCursor] = useState(() => new Date());
  const [view, setView] = useState("month");
  const [state, setState] = useState("");
  const range = useMemo(() => ({
    ...rangeOf("month", cursor),
    label: monthLabel(cursor),
    first: startOfMonth(cursor),
    last: endOfMonth(cursor),
  }), [cursor]);
  const today = new Date();

  const shift = (n) => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + n, 1));
  const onThisMonth = cursor.getFullYear() === today.getFullYear() && cursor.getMonth() === today.getMonth();

  return (
    <div className="page rb-page page-fit">
      <IdentityGate me={me}>
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-bd" style={{ padding: "12px 16px" }}>
            <div className="toolbar" style={{ margin: 0 }}>
              <div className="flt-item">
                <span className="flt-cap">月份</span>
                <Button size="small" onClick={() => shift(-1)}>‹</Button>
                <span className="rb-month">{range.label}</span>
                <Button size="small" onClick={() => shift(1)}>›</Button>
                {onThisMonth ? null : (
                  <Button size="small" onClick={() => setCursor(new Date())}>回到本月</Button>
                )}
              </div>
              <Segmented size="small" options={VIEWS} value={view} onChange={setView} />
              <span className="sp" />
              <div className="flt-item">
                <span className="muted" style={{ fontSize: 11.8 }}>{me.name ? `当前身份：${me.name}` : ""}</span>
              </div>
            </div>
          </div>
        </div>
        <MineBody range={range} cursor={cursor} state={state} setState={setState} view={view} />
      </IdentityGate>
    </div>
  );
}

/**
 * 取数 + 两种画法。
 *
 * 只在这里发请求: 外层 RoomMinePage 不碰数据，切换月份时换的是 range 这个依赖，
 * 换视图则连请求都不发 —— 视图只是画法，为它重取一次数会让人以为"清单里的和月历里的不是一份"。
 */
function MineBody({ range, cursor, state, setState, view }) {
  const res = useResource(() => listMyRoomBookings({ from: range.from, to: range.to }), [range.from, range.to]);
  const all = res.data ?? [];
  const now = Date.now();
  /** 悬停详情卡（月格与清单共用一张，判据见 useDetailHoverTip） */
  const tip = useDetailHoverTip();
  /** 先按区域收口再算状态档: 「全部 / 未开始 / 进行中 / 已结束」那几个数字与格子画的是同一批条目，
   *  两处各筛一次会让 chip 上的数与月历里的条数对不上，而那正是让人怀疑接口没返回全的第一诱因 */
  const visible = useMemo(() => all.filter((it) => inVisibleArea(it.location)), [all]);
  /** 名下有会、但一场都不在展示范围内。这是"空"的第三种成因，与前两种的处置动作完全不同：
   *  那两种要去翻自己的账号或翻泛微的登记，这一种什么也没坏，只是本页面有意不看那个园区 */
  const outOfScope = all.length > 0 && visible.length === 0;
  const rows = useMemo(
    () => (state ? visible.filter((it) => statusOf(it, now) === state) : visible),
    [visible, state, now] // eslint-disable-line react-hooks/exhaustive-deps
  );
  const counts = useMemo(() => {
    const c = { "": visible.length };
    for (const s of STATES) if (s.key) c[s.key] = visible.filter((it) => statusOf(it, now) === s.key).length;
    return c;
  }, [visible, now]); // eslint-disable-line react-hooks/exhaustive-deps

  const head = (
    <div className="card-hd" style={{ flexWrap: "wrap", rowGap: 6 }}>
      <h3>我的会议</h3>
      {STATES.map((s) => (
        <span
          key={s.key || "all"}
          className={`chip${state === s.key ? " on" : ""}`}
          style={{ cursor: "pointer" }}
          onClick={() => setState(s.key)}
        >
          {s.label} {counts[s.key] ?? 0}
        </span>
      ))}
      <span className="sp" />
      {/* 范围与区间并排报出来：少了前半句，"名下有会但都在别的园区"就会显示成一个空月份，
          而空月份读起来像接口没返回 —— 那是两种完全不同的下一步 */}
      <span className="muted" style={{ fontSize: 11.8 }}>只展示「{VISIBLE_AREA}」　·　{range.from} ~ {range.to}</span>
    </div>
  );

  const body = res.loading && !res.data ? (
    view === "month" ? <MonthCalendarSkeleton /> : <TableSkeleton cols={[104, 118, 152, 92, 200]} rows={6} />
  ) : res.error ? (
    <Failed error={res.error} onRetry={res.reload} text="我的会议加载失败" />
  ) : rows.length ? (
    view === "month"
      ? <MonthGrid days={monthWeeks(cursor)} month={cursor.getMonth()} items={rows} tip={tip} />
      : <MineList rows={rows} tip={tip} />
  ) : (
    <MineEmpty hasAny={all.length > 0} outOfScope={outOfScope} range={range} />
  );

  return (
    <div className="card fit">
      {head}
      <div className="card-bd fit-body" style={{ padding: 0 }}>{body}</div>
      {tip.node}
    </div>
  );
}

/**
 * 月格。一格 = 一天，格内按起始时刻排开条目。
 *
 * 跨月的补白格只放日期、不放条目: 取数区间本身就是整月，那里本就没有数据，
 * 若连日期也不压暗，看起来就像"那几天我没事"，而那几天根本不在本月口径内。
 */
function MonthGrid({ days, month, items, tip }) {
  const byDay = useMemo(() => {
    const m = new Map();
    for (const it of items ?? []) {
      if (!it?.date) continue;
      if (!m.has(it.date)) m.set(it.date, []);
      m.get(it.date).push(it);
    }
    for (const arr of m.values()) arr.sort((a, b) => (a.startMin ?? 0) - (b.startMin ?? 0));
    return m;
  }, [items]);
  const todayYMD = toYMD(new Date());
  const now = Date.now();
  const flat = days.flat();
  const sizes = [...byDay.values()].map((a) => a.length);
  const daysWith = sizes.length;
  const busiest = sizes.length ? Math.max(...sizes) : 0;

  return (
    <>
      <div className="rb-mstat">
        <span>本月 <b>{items.length}</b> 条安排</span>
        <span>分布在 <b>{daysWith}</b> 天</span>
        <span>单日最多 <b>{busiest}</b> 条</span>
        <span className="muted">一条预约跨天或占用多间房时按条数分计，故条数不小于会议数</span>
      </div>
      <div className="rb-mon">
        {WEEK_HEADS.map((w) => <div key={w} className="rb-wd">周{w}</div>)}
        {flat.map((d) => {
          const ymd = toYMD(d);
          const out = d.getMonth() !== month;
          const list = out ? [] : (byDay.get(ymd) ?? []);
          const cls = ["rb-mc"];
          if (out) cls.push("out");
          if (ymd === todayYMD) cls.push("today");
          else if (isWholeDayPast(ymd)) cls.push("past");
          return (
            <div key={ymd} className={cls.join(" ")}>
              <div className="rb-mday">{d.getDate()}</div>
              {list.map((it, i) => (
                <MonthItem
                  key={`${it.id ?? ""}-${it.deviceId ?? ""}-${it.date}-${i}`}
                  it={it}
                  past={statusOf(it, now) === "past"}
                  lines={detailLines(it)}
                  tip={tip}
                />
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
}

/** 清单视图: 条目多、要逐条读主题时用。与月历同源，见 MineBody 的注释。
 *  整行悬停出详情卡，与月格条目同一份内容 */
function MineList({ rows, tip }) {
  const now = Date.now();
  const COLS = [
    { w: 104, k: "date", t: "日期" },
    { w: 118, k: "time", t: "时间" },
    { w: 152, k: "room", t: "会议室" },
    { w: 92, k: "loc", t: "区域" },
    { k: "title", t: "会议主题" },
    { w: 110, k: "booker", t: "登记人" },
    { w: 84, k: "rel", t: "我的身份" },
  ];
  return (
    <div className="tw">
      <table className="tbl" style={{ tableLayout: "fixed" }}>
        <colgroup>{COLS.map((c) => <col key={c.k} style={c.w ? { width: c.w } : undefined} />)}</colgroup>
        <thead>
          <tr>{COLS.map((c) => <th key={c.k}>{c.t}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((it, i) => {
            const st = statusOf(it, now);
            return (
              <tr
                key={`${it.id ?? ""}-${it.deviceId ?? ""}-${it.date}-${i}`}
                className={st === "past" ? "rb-dim" : undefined}
                onMouseEnter={tip.show(detailLines(it))}
                onMouseLeave={tip.hide}
              >
                {/* 单元格不再各挂原生 title: 列上的短句会把行级的整条详情挤掉；
                    而房名/主题/登记人这几样本来就逐字在详情卡的行里 */}
                <td className="mono">{it.date}</td>
                <td className="mono">{fmtMinute(it.startMin)}–{fmtMinute(it.endMin)}</td>
                <td className="rb-td-ell">{it.deviceName || "—"}</td>
                <td>{it.location || "—"}</td>
                <td className="rb-td-ell">{it.title || "（无主题）"}</td>
                <td className="rb-td-ell">{it.booker || "—"}</td>
                <td>{it.relation || "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 空态。三种"空"分开说: 筛选筛空了是状态口径问题、整月没有是真的没有、名下有会但都在展示范围外
 * 是本页的范围决定 —— 三者的下一步动作完全不同，混成一句"暂无数据"时人只会把筛选器再点一遍。
 */
function MineEmpty({ hasAny, outOfScope, range }) {
  return (
    <div className="empty">
      <b>{outOfScope
        ? `这个月你的会都不在「${VISIBLE_AREA}」区域`
        : hasAny ? "这个筛选口径下没有条目" : `${range.label}没有会议室预约`}</b>
      <div className="muted" style={{ marginTop: 6, maxWidth: 560 }}>
        {outOfScope
          ? `本页只展示「${VISIBLE_AREA}」区域的房间，所以那几场不在这里出现 —— 它们没有丢，`
            + "在泛微侧照常生效。要按别的园区看日程，把 roomBookingShared.jsx 里的区域常量改成那个园区即可。"
          : hasAny
            ? "换一个月或换一个状态口径看看；条目按「归属日」统计，跨天的连续占用会拆成多天分别列出。"
            : "统计的是你作为登记人或参与人出现的条目。两种情形下这里会是空的：一是这个月你确实没有会议室预约；"
              + "二是你的门户账号还没绑上 OA 人员编号，或当时订房用的是别人的账号、而你没被写进与会名单"
              + "（实测约三分之一的预约在 OA 侧就没登记与会名单，那类预约只按登记人算）。"}
      </div>
    </div>
  );
}


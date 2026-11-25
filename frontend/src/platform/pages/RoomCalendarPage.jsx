// 「预约日历」页(/room-calendar) —— 全公司实体会议室的占用
//
// 一页三视图(日 / 周 / 月)，同一套筛选、各自一次取数：切换视图会换区间(1 天 ↔ 7 天 ↔ 整月)，
// 因而重新请求，这是取数口径变了、不是画面在骗人。
//
// 三张图各答一个问题：日视图答"这天几点到几点被谁占"，周视图答"哪天哪间空"，两者都是
// **房间 × 时间**的矩阵 —— 因为"哪间空"必须在房间这条轴上读。
// 月视图**不是**矩阵，而是一张按天铺开的月历（形态照泛微 e-cology 的「会议室查询」月页）：
// 月这一档要回答的是"这个月哪天忙、忙到什么程度"，这是**按天**分布的问题。把 28 间房摆成 28 行
// 再横拖 31 列，读的人得先在几百个徽标里找出一行、再逐格数个数，最后仍然答不出"哪天最忙"；
// 而月历一格一天、当天所有房间的预约逐条列在格内，扫一眼就是"哪几天密、哪几天空"。
// 房间这条轴在月视图里交给顶部「房名」下拉：选一间，格子里就只剩这间房这个月的预约。
// 换句话说三视图不是同一张图换密度，是"按房读"与"按天读"两种读法，前者留给日/周，后者给月。
//
// 服务端按区间返回**已逐日展开**的条目，展开规则住在 token-service 的 roomBookingLogic.js，前端只认 date。
// 前端自己展开就得再实现一遍"一条预约怎么落到每一天"，而这条规则在两条数据源上并不完全同形
// (泛微 OA 的日程带「每 N 天/周/月重复」，e-cology 的预约镜像则把每次召开落成独立记录)，
// 两处规则迟早对不上。
import React, { useMemo, useState } from "react";
import { Button, Checkbox, DatePicker, Segmented, Select } from "antd";
import dayjs from "dayjs";
import { useSearchParams } from "react-router-dom";
import { fmtMinute, listMeetingRooms, listMyRoomBookings, listRoomOccupancy } from "../api.js";
import { Failed, TableSkeleton } from "../components/PageState.jsx";
import RoomBookingFormModal from "../components/RoomBookingFormModal.jsx";
import { useResource } from "../useResource.js";
import { POPUP_CLASS } from "../antdTheme.js";
import {
  BookingDetail, MonthCalendarSkeleton, MonthItem, addDays, dayHead, detailLines, fromYMD,
  inVisibleArea, isWholeDayPast, monthWeeks, nowMinutesIn, rangeOf, roomImgs, statusOf, tintOf,
  toYMD, weekDays, WEEK_HEADS, IdentityGate, useBookingIdentity, useDetailHoverTip, VISIBLE_AREA,
} from "./roomBookingShared.jsx";
import "./roombooking.css";

/** 日视图时间轴的缺省窗口(分钟)：07:00–21:30。当天的占用越出这个范围时轴会自动加宽(见 computeAxis) */
const AXIS_START = 7 * 60;
const AXIS_END = 21 * 60 + 30;
/** 时间轴步长: 半小时。刻度只用于读数，占用条按分钟定位，登记在 08:10 这类非整半点上的会照样画得准 */
const SLOT_MIN = 30;
/** 一格像素宽：半小时 34px ≈ 一小时 68px，与参考实现的 64px 同一量级 */
const SLOT_PX = 34;
/** 首列(房间名)宽度。镜像侧房名最长实测 21 字、平均 6–11 字，原来的 120px 会掐掉小半间房的名字 */
const LABEL_W = 168;
/**
 * 视图档位，按「日 → 周 → 月」的粒度从小到大排。
 *
 * 三档共用同一套筛选（房名下拉与取数区间由同一处状态给出），但换档位会换区间 —— 日 1 天、周 7 天、
 * 月 28~31 天，取数依赖的是区间，故换档必然重发一次请求。这不是"同一份数据画三遍没画好"，
 * 而是三档问的本来就不是同一段时间的数。
 * URL 上缺省档不写参数（?view= 留空即周），少一种"地址栏看着像筛过、其实没筛"的形态。
 * 排在最前的不是缺省档 —— 排法说的是"粒度递进"这一阅读顺序，落到哪一档打开页面是另一件事。
 */
const VIEWS = [
  { value: "day", label: "日" },
  { value: "week", label: "周" },
  { value: "month", label: "月" },
];

/** 条目按房间归堆，堆内按起始时刻升序(服务端已排, 但重排一次的代价是零、漏排的代价是色块重叠) */
function bucketByRoom(items) {
  const m = new Map();
  for (const it of items ?? []) {
    if (!it?.deviceId) continue;
    if (!m.has(it.deviceId)) m.set(it.deviceId, []);
    m.get(it.deviceId).push(it);
  }
  for (const arr of m.values()) arr.sort((a, b) => (a.startMin ?? 0) - (b.startMin ?? 0));
  return m;
}

/** 房间按所属区域归堆，组内保持服务端给的顺序(实测即泛微侧人工维护过的显示顺序) */
function groupRooms(rooms) {
  const out = [];
  const idx = new Map();
  for (const r of rooms ?? []) {
    const g = r.groupName || "其他";
    if (!idx.has(g)) { idx.set(g, { name: g, rooms: [] }); out.push(idx.get(g)); }
    idx.get(g).rooms.push(r);
  }
  return out;
}

/**
 * 日视图的时间轴端点。
 *
 * 以缺省窗口为底，只向外撑、不向内收: 窗口收窄会让"下班后的临时加会"画到轴外去(比"轴上多几格空白"
 * 严重得多)，而撑开只在真有需要时发生。两端各对齐到半小时，保证色块不压在格线上。
 */
function computeAxis(items) {
  let start = AXIS_START;
  let end = AXIS_END;
  for (const it of items ?? []) {
    const s = Number(it?.startMin);
    const e = Number(it?.endMin);
    if (Number.isFinite(s)) start = Math.min(start, Math.floor(s / SLOT_MIN) * SLOT_MIN);
    if (Number.isFinite(e)) end = Math.max(end, Math.ceil(e / SLOT_MIN) * SLOT_MIN);
  }
  return { start, end, slots: Math.max(1, Math.round((end - start) / SLOT_MIN)) };
}

/**
 * 占用条的身份键：预约编号 + 房间 + 归属日。
 *
 * 用于把「全体占用」里的一根条对上「我的会议」里的同一条。三件缺一不可：单靠预约编号，
 * 一条预约登记多间房时会串房；再加上归属日，才与跨天预约按日拆出来的那些段一一对应。
 * 两份数据同源于后端的同一段展开逻辑，这三个字段逐字同形，所以键相等即同一条。
 */
function occKey(it) {
  return `${it?.id ?? ""}|${it?.deviceId ?? ""}|${it?.date ?? ""}`;
}

/**
 * 别人的占用条的悬停内容 —— 字段集与泛微「使用情况」报表那张卡对齐。
 *
 * 给的是「会议名称 / 应到人数 / 召集人 / 开始时间 / 结束时间」这套文本，而不是原先的
 * 「房名　时段 + 裸主题 + 使用人 / 周期 / 备注」：一行裸主题在跨天的月历格里等于什么都没写
 * （一个"周例会"可能挂在七八天、七八间房上），而这三行附加信息在镜像链路上常年是「无」，
 * 白占两行还读不出所以然。字段名逐字对齐泛微，是为了让人拿这块卡直接对得上 OA 里看到的东西。
 *
 * 不给「我的身份」这一行：这条链路上的条目**按定义就不是自己的会**（自己的会走 `detailLines`，
 * 那边才有 relation），在这里写"我的身份：—"是把一个恒为空的字段摆进卡里。
 *
 * 应到人数取占用链路上现成的 `memberCount`（泛微侧登记的数，与「我的会议」那条同一列）；
 * 源侧未统计时它是 NULL —— 那档分开显示「未登记」而不是省略整行、也不折算成 0（省略会让人以为
 * 系统没取到，写 0 又是在替泛微说假话）。
 *
 * 备注只在有内容时才出现（它装的是设备需求一类真会读的东西）；周期恒为「无」，已从卡上撤下。
 * 首行仍留「房名　日期 时段」：月历的一格里横着好几间房，光看会议名认不出是哪间。
 */
function chipLines(it, room) {
  const n = Number(it.memberCount) || 0;
  const day = it.date ? `${it.date} ` : "";
  return [
    `${room?.name ?? it.deviceName ?? ""}　${day}${fmtMinute(it.startMin)}–${fmtMinute(it.endMin)}`,
    `会议名称：${it.title || "（无主题）"}`,
    `应到人数：${n > 0 ? n : "未登记"}`,
    `召集人：${it.booker || "—"}`,
    `开始时间：${day}${fmtMinute(it.startMin)}`,
    `结束时间：${day}${fmtMinute(it.endMin)}`,
    it.remark ? `备注：${it.remark}` : "",
  ].filter(Boolean);
}

/**
 * 空窗说明。
 *
 * 必须说清"空白是真的没人订"而不是"没加载出来"：一个全空的栅格与一次失败的请求在画面上长得一样，
 * 不写这一句，第一个进来的人会以为接口坏了并去翻控制台。
 * 两条会让整段为空且不属于故障的情形，都写进正文而不是只留在注释里：
 * 周末与节假日本来就少有人订；镜像表只保留「当天往前两个自然月」起往后的预约，
 * 更早的日期不在本页数据范围内，往前翻是翻不出东西的。
 */
function EmptyWindow() {
  return (
    <div className="empty">
      <b>这段时间没有会议室预约</b>
      <div className="muted" style={{ marginTop: 6, maxWidth: 520 }}>
        本页读的是会议室预约（在泛微里登记的与在本平台登记的），只保留最近两个月起往后的部分；
        周末与节假日多为空属正常，更早的日期不在本页范围内。已取消的预约不计入占用。
      </div>
    </div>
  );
}

export default function RoomCalendarPage() {
  const me = useBookingIdentity();
  const [sp, setSp] = useSearchParams();
  const view = VIEWS.some((v) => v.value === sp.get("view")) ? sp.get("view") : "week";
  const date = fromYMD(sp.get("date")) || new Date();
  const anchorYMD = toYMD(date);
  const range = rangeOf(view, date);

  const patch = (next) => {
    const sp2 = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(next)) {
      if (v === null || v === undefined || v === "") sp2.delete(k); else sp2.set(k, String(v));
    }
    setSp(sp2, { replace: true });
  };
  /** ‹ › 的步长: 日档走一天、周档走一周、月档走一月。
   *  月档交给 dayjs 而不是 addDays: 30 天一步会在 1/3 月这类 31 天的月份里逐次漂移到隔壁月去，
   *  而 dayjs 的月末裁剪（1-31 加一个月落 2 月末）天然把落点留在目标月内 */
  const shift = (n) => patch({
    date: view === "month"
      ? toYMD(dayjs(date).add(n, "month").toDate())
      : toYMD(addDays(date, n * (view === "day" ? 1 : 7))),
  });

  return (
    <div className="page rb-page page-fit">
      <IdentityGate me={me}>
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-bd" style={{ padding: "12px 16px" }}>
            <div className="toolbar" style={{ margin: 0 }}>
              <div className="flt-item">
                <span className="flt-cap">视图</span>
                <Segmented
                  size="small"
                  value={view}
                  onChange={(v) => patch({ view: v === "week" ? "" : v })}
                  options={VIEWS}
                />
              </div>
              <div className="flt-item">
                <span className="flt-cap">日期</span>
                <DatePicker
                  size="small"
                  allowClear={false}
                  popupClassName={POPUP_CLASS}
                  format="YYYY-MM-DD"
                  value={dayjs(date)}
                  onChange={(d) => d && patch({ date: d.format("YYYY-MM-DD") })}
                />
                <Button size="small" onClick={() => shift(-1)}>‹</Button>
                {/* 按钮写的是"回到当下"这件事，动作在三档视图下都是把日期拨回今天，但落点不同：
                    周视图落在今天所在的这一周、月视图落在今天所在的这一月、日视图落在今天这一天。
                    故文案跟着视图变，免得当视图是周时，一个写着「今天」的按钮其实换的是整屏的周。 */}
                <Button size="small" onClick={() => patch({ date: toYMD(new Date()) })}>
                  {view === "day" ? "今天" : view === "month" ? "本月" : "本周"}
                </Button>
                <Button size="small" onClick={() => shift(1)}>›</Button>
              </div>
              <span className="sp" />
              <div className="flt-item">
                <span className="muted" style={{ fontSize: 11.8 }}>
                  {view === "week" ? `${range.from} ~ ${range.to}（周一起）`
                    : view === "month" ? `${range.from.slice(0, 7)}（整月，${range.from.slice(5)} ~ ${range.to.slice(5)}）`
                    : anchorYMD}
                  {me.name ? `　·　${me.name}` : ""}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* 栅格本体交给内层组件挂取数 hook：身份没就绪时整个内层不挂载，也就不会以匿名身份发一次
            注定 401 的请求 —— 那一次失败会被 Failed 态抓到，用户看到"加载失败 + 重试"，
            而重试的结局永远是失败，缺的不是网络是入口。 */}
        <CalendarBody view={view} range={range} anchorYMD={anchorYMD} date={date} onPickDay={(ymd) => patch({ view: "day", date: ymd })} />
      </IdentityGate>
    </div>
  );
}

/** 栅格与其取数 */
function CalendarBody({ view, range, anchorYMD, date, onPickDay }) {
  const roomsRes = useResource(() => listMeetingRooms(), []);
  const occRes = useResource(() => listRoomOccupancy(range), [range.from, range.to]);
  /**
   * 与本人相关的预约（「我的会议」那条按人收窄的取数，区间与本视图同一条）。
   *
   * 这一份数据在本页**只用来判"这条是不是我的"**（是 → 给详情弹窗与详情悬停），不用来画格子 ——
   * 画格子仍走全体的 occupancy，否则日历会退化成只显示自己那几间房，那不是我订的会就根本看不见，
   * 而预约日历的用途恰恰是"这间房现在空不空"。
   *
   * 它失败时不拦页面：详情点不出来只是少一个入口，格子画不出来才是这一页坏了。
   * 故下方只取 mineRes.data，error 不进 error 汇总。
   */
  const mineRes = useResource(() => listMyRoomBookings(range), [range.from, range.to]);

  /** 房名筛选选中的**房间编号**数组，空数组 = 不筛。存编号不存房名：房名是给人看的文本，
   *  台账里存在同名与仅括号不同的项，按名字匹配会一次筛出多行，而这一页的意图是"就看这几间"。
   *  做成多选是因为真实的问法本来就是"这几间里哪天有空"（同部门常并排三五间候选），单选得来回切、
   *  每切一次重画一遍，而多选一次就把候选全摆在同一张图上。 */
  const [pick, setPick] = useState([]);
  const [busyOnly, setBusyOnly] = useState(false);
  /** 当前点开的详情。存条目对象本身而不是编号: 判"能不能点"与"点开/hover 显示什么"用的是同一份
   *  数据，拿编号再查一次就把这两件事拆成两处，而它们必须同真同假 */
  const [picked, setPicked] = useState(null);
  /** 悬停详情卡（周/日两视图共用一张，判据见 useDetailHoverTip） */
  const tip = useDetailHoverTip();
  /**
   * 登记会议的弹窗：null = 关着，{} = 从工具栏点开的空表单，{roomId,date} = 从某一格点进来的预填。
   * 用一个状态而不是「开着的布尔 + 预填」两份，与 RoomAdminPage 的 form 同一手法 ——
   * 让"开着弹窗但预填还指着上一格"这种组合在数据上就不存在。
   */
  const [booking, setBooking] = useState(null);
  /**
   * 登记或取消之后重取这两份：格子由 occupancy 画、"这根条子是不是我的"由 mine 判，
   * 少刷一份就是刚登记完的会在格子里出现却点不开（或反过来：详情里还挂着一条已经取消掉的会）。
   * rooms 不用刷 —— 登记不动房间清单。
   */
  const reloadBookings = () => { occRes.reload(); mineRes.reload(); };

  const roomsAll = roomsRes.data ?? [];
  /** 本页只画 VISIBLE_AREA 那一个区域的房间（口径与判据见 roomBookingShared.jsx）。
   *  收口放在 rooms 这一层而不是画格子里跳过: 占用条是按 deviceId 往房间行上挂的，
   *  行先没了，挂不上的条目自然不会留下一根孤条 —— 反过来做会得到"有占用但没这间房"的空格。 */
  const rooms = useMemo(() => roomsAll.filter((r) => inVisibleArea(r.groupName)), [roomsAll]);
  const items = occRes.data ?? [];

  /**
   * 「我的会议」结果按 预约编号 + 房间 + 归属日 建索引，供格子上的占用条查"这条是不是我的"。
   *
   * 三件一起作键是因为单靠预约编号不唯一: 一条预约登记多间房时按房拆成多行（实测窗口内确有多房
   * 预约），同一场会在跨天预约里又会有多个归属日。三者合起来才恰好等于日历上的一根占用条 ——
   * 两份数据出自同一个后端的同一段展开逻辑（toOccurrence），字段逐字同形，这个键两侧必然对得上。
   */
  const mineKeys = useMemo(() => {
    const m = new Map();
    for (const it of mineRes.data ?? []) m.set(occKey(it), it);
    return m;
  }, [mineRes.data]);

  /** 一根占用条 → 可点时给它的详情对象，不是我的（或那份数据没到）时给 null */
  const mineOf = (it) => mineKeys.get(occKey(it)) ?? null;

  /**
   * 有占用的房间编号集合。以条目侧为准: 占用可能落在清单之外的房上(台账镜像与预约镜像是两轮
   * 独立搬运)，那种房在页面上本来就没有一行可画，不该反过来算进"有占用"的数里。
   */
  const busyIds = useMemo(() => new Set(items.map((i) => i?.deviceId)), [items]);

  /**
   * 筛选全在本地做。房间清单与占用条目一次全量取回，实测在用房 130 间、区间内条目最多约 1.7 万条，
   * 这个量级不是渲染的负担 —— 负担是"130 行里找不到自己要的那间"。
   * 把筛选下推到服务端会让人每敲一个字就发一次请求，而收敛的是视线，不该是网络。
   * 房名这项做成下拉而不是关键字输入框：候选就是本页这一屏要画的 28 间，枚举得出来，
   * 而房名里全、半角括号与「(一)(二)」这类只差一个字符的项成对出现，手敲关键字要么筛不中、
   * 要么一次中两三间 —— 下拉把"选哪间"变成一次点击，也不用记房名的确切写法。做成多选是因为真实的
   * 问法本来就是"这几间里哪天有空"（同部门常并排三五间候选），单选得来回切、每切一次重画一遍。
   *
   * 「房名」这一项三档都吃：日/周筛掉的是行，月筛掉的是格子里别人家的条子 —— 筛到只剩几间时，
   * 那张月历就是"这几间房这个月的排期表"。这也是月档敢把房间那条轴交出去的原因。
   */
  const busyFilterOn = view !== "month" && busyOnly;
  const pickIds = useMemo(() => new Set(pick), [pick]);
  const shown = useMemo(
    () => rooms.filter((r) => (!pickIds.size || pickIds.has(r.id)) && (!busyFilterOn || busyIds.has(r.id))),
    [rooms, pickIds, busyFilterOn, busyIds],
  );

  const groups = useMemo(() => groupRooms(shown), [shown]);

  const filtered = shown.length !== rooms.length;

  /** 选中的那几间（按台账顺序取，不按点击顺序）：提示语与"第一间"都以此为准，
   *  否则同一组勾选在两次点选顺序不同后会说出两句不同的话 */
  const pickRooms = useMemo(() => rooms.filter((r) => pickIds.has(r.id)), [rooms, pickIds]);
  /** 选中房间的人话标签，只给"当前条件"那几处提示用（下拉自己显示的是房名）。
   *  多间时只报第一间加个数 —— 把七八间全复述一遍会把汇总行撑成一行账单，
   *  而那行要说的是"现在筛着几间"，不是"筛的是哪几间"（要看清单就看下拉本身） */
  const pickLabel = useMemo(() => {
    if (!pickRooms.length) return "";
    return pickRooms.length === 1 ? `「${pickRooms[0].name}」` : `「${pickRooms[0].name}」等 ${pickRooms.length} 间`;
  }, [pickRooms]);

  /** 下拉候选：本页要画的这批房间，顺序沿用接口给的台账顺序（与左列一致，两处不同序会让人以为筛错了间） */
  const roomOptions = useMemo(() => rooms.map((r) => ({ value: r.id, label: r.name })), [rooms]);

  /**
   * 月视图要的数：**归属日 → 这一天所有房间的预约**（一格一天，格内逐条排开），只算筛出的那批房。
   *
   * 这层收窄不能省：格子里的条目按房取数、房已随筛选收窄，汇总行与"单日最多"那两格若还数全体，
   * 筛到只剩 1 间房时上面的数与下面画出来的条当场对不上号。
   *
   * 堆内按开始时刻升序 —— 月历读的是"这天从早到晚怎么排的"，不排的话同一天刷新两次顺序会跳，
   * 而折叠掉的那几条恰好是最靠后的，乱序会让人以为折叠是随机的。
   * 同一起始时刻上用房间编号兜一个次键，让"并排的三条"在两页、两次渲染里是同一个上下序。
   */
  const mon = useMemo(() => {
    const ids = new Set(shown.map((r) => r.id));
    const byDay = new Map();
    for (const it of items) {
      const d = it?.date;
      if (!d || !ids.has(it?.deviceId)) continue;
      const arr = byDay.get(d);
      if (arr) arr.push(it);
      else byDay.set(d, [it]);
    }
    for (const arr of byDay.values()) {
      arr.sort((a, b) => (a.startMin ?? 0) - (b.startMin ?? 0) || String(a.deviceId ?? "").localeCompare(String(b.deviceId ?? "")));
    }
    return { byDay };
  }, [items, shown]);

  /** 房间编号 → 房间，月历格子上给别人的占用条拼悬停详情用（chipLines 要房名，条目侧那个字段更旧） */
  const roomsById = useMemo(() => new Map(shown.map((r) => [r.id, r])), [shown]);

  /** 月视图汇总行（数全部由 mon.byDay 派生，不另起一份口径） */
  const monStat = useMemo(() => {
    let total = 0;
    let busiest = 0;
    let busiestDay = "";
    for (const [d, arr] of mon.byDay) {
      total += arr.length;
      if (arr.length > busiest) { busiest = arr.length; busiestDay = d; }
    }
    return { total, days: mon.byDay.size, busiest, busiestDay };
  }, [mon]);

  /**
   * 每间房在区间内的占用条数（按展开后的条目计），供左列房名悬停卡用。
   *
   * 用现成的区间数据现算，不为悬停另发一次请求；跨天预约会按天计入多条，
   * 卡的末行用「今天/当日/本周/该周占用：N 条」而不是「N 场」，措辞与口径咬合（词由同一个
   * isNow 判定给出，见下方 spanLabel）。
   */
  const occCount = useMemo(() => {
    const m = new Map();
    for (const it of items) m.set(it?.deviceId, (m.get(it?.deviceId) ?? 0) + 1);
    return m;
  }, [items]);
  /**
   * 「本周」「本月」「今天」这些词只在视图真的落在今天时才成立。
   *
   * ‹ › 与日期框能把区间翻到任意一天/一周/一月，标题若写死就与画出来的格子说的是两段时间，
   * 读起来像翻页没生效。判定只比区间端点与今天的日期串（都是 YYYY-MM-DD，字典序即时间序，
   * 与 roomBookingShared 里区间比较的既有口径一致）；三档视图的区间都由 rangeOf 给出、今天在内即
   * 当下，故一条判定通用。不落在今天时把日期本身摆进标题，省得回顶部去找区间。
   */
  const todayYMD = toYMD(new Date());
  const isNow = range.from <= todayYMD && todayYMD <= range.to;
  const spanLabel = view === "day" ? (isNow ? "今天" : "当日")
    : view === "month" ? (isNow ? "本月" : "该月")
    : (isNow ? "本周" : "该周");
  /** 卡片标题（量词与 spanLabel 同一判定，两处不说两种话） */
  const bodyTitle = view === "day"
    ? (isNow ? "今天占用" : `${anchorYMD.slice(5)} 当日占用`)
    : view === "month"
      ? (isNow ? "本月占用" : `${range.from.slice(0, 7)} 整月占用`)
      : (isNow ? "本周占用" : `${range.from.slice(5)} ~ ${range.to.slice(5)} 那周占用`);

  const error = roomsRes.error || occRes.error;
  const cols = [LABEL_W, 120, 120, 120, 120, 120, 120, 120];
  const clearFilters = () => { setPick([]); setBusyOnly(false); };

  const body = () => {
    if (roomsRes.loading && !roomsRes.data) return <TableSkeleton cols={cols} rows={8} />;
    if (error) return <Failed error={error} onRetry={() => { roomsRes.reload(); occRes.reload(); }} text="会议室占用加载失败" />;
    if (!rooms.length) {
      return (
        <div className="empty">
          <b>「{VISIBLE_AREA}」区域下没有一间在用的会议室</b>
          <div className="muted" style={{ marginTop: 6 }}>
            本页只画「{VISIBLE_AREA}」区域的房间。台账为空或区域未登记时日历无从画起，
            请到「会议室管理」核对，或确认会议室的接入配置已发布。
          </div>
        </div>
      );
    }
    // 筛到空与"这段时间没人订"是两件事，必须分开说：前者是筛选条件造成的，
    // 给一句"清掉任一项就能看到更多房间"和一个清空按钮，否则人会以为是数据没加载出来。
    if (!groups.length) {
      return (
        <div className="empty">
          <b>没有符合条件的会议室</b>
          <div className="muted" style={{ marginTop: 6 }}>
            当前条件：{pickLabel ? `只看 ${pickLabel}` : ""}
            {busyFilterOn ? `${pickLabel ? "、" : ""}只看有占用的房间` : ""}。清掉任一项就能看到更多房间。
          </div>
          <div style={{ marginTop: 8 }}>
            <Button size="small" onClick={clearFilters}>清空筛选</Button>
          </div>
        </div>
      );
    }
    if (view === "month") {
      // 月格的骨架先撑出 7×N 的格子，数据到达时不做整页跳动（与「我的会议」的月历同一个组件）
      if (occRes.loading && !occRes.data) return <MonthCalendarSkeleton />;
      return (
        <>
          {/* 汇总行与格子里的条同一份数（都由 mon.byDay 派生），所以这里的"单日最多"能在下面的月历里
              对得上号；写"平均每天"就对了不上——当月有占用的天数不是 30/31 的全集 */}
          <div className="rb-mstat">
            <span>{spanLabel} <b>{monStat.total}</b> 条占用</span>
            <span>分布在 <b>{monStat.days}</b> 天</span>
            {monStat.busiestDay ? <span>单日最多 <b>{monStat.busiest}</b> 条（{monStat.busiestDay}）</span> : null}
            {pickLabel ? <span>只看 <b>{pickLabel}</b></span> : null}
            <span className="muted">
              格内一行是一间房的一场会（行首数字 = 这间房当天的第几场，同一个数字全表同一个色；随后是开始时刻 · 房名 · 主题），
              一天最多摊开 {MONTH_CELL_MAX} 条、其余点「+N 条」在格里展开；悬停看详情，点日期切到那一天的日视图，
              点格内空白处登记这一天的会议
            </span>
          </div>
          {monStat.total === 0 ? (pickLabel ? (
            // 筛到某几间之后，"空"说的是这几间空、不是这个月空。说反了人会以为整栋楼没人订，
            // 转而把会排进其实已被占的别间里去。
            <div className="empty">
              <b>{spanLabel} {pickLabel} 一条预约也没有</b>
              <div className="muted" style={{ marginTop: 6, maxWidth: 520 }}>
                这只说明选中的{pickRooms.length > 1 ? `${pickRooms.length} 间` : "这一间"}空着。清掉「房名」筛选可看{spanLabel}全部会议室的占用；
                翻页往前别超过两个自然月，更早的日期不在本页的数据范围内。
              </div>
              <div style={{ marginTop: 8 }}>
                <Button size="small" onClick={() => setPick([])}>看全部会议室</Button>
              </div>
            </div>
          ) : <EmptyWindow />) : (
            <MonthCalendar
              anchor={date} mon={mon} roomsById={roomsById} mineOf={mineOf} tip={tip}
              onPickDay={onPickDay} onPick={setPicked}
              onBook={(roomId, ymd) => setBooking({ roomId, date: ymd })}
              bookRoomId={pickRooms.length === 1 ? pickRooms[0].id : ""}
            />
          )}
        </>
      );
    }
    return view === "day"
      ? <DayGrid groups={groups} occRes={occRes} day={anchorYMD} busyIds={busyIds} mineOf={mineOf} onPick={setPicked} tip={tip} occCount={occCount} spanLabel={spanLabel} onBook={(roomId, ymd, beginMin) => setBooking({ roomId, date: ymd, beginMin })} />
      : <WeekGrid groups={groups} occRes={occRes} anchor={fromYMD(range.from) || new Date()} busyIds={busyIds} mineOf={mineOf} onPick={setPicked} tip={tip} occCount={occCount} spanLabel={spanLabel} onBook={(roomId, ymd) => setBooking({ roomId, date: ymd })} />;
  };

  return (
    <div className="card fit">
      <div className="card-hd" style={{ flexWrap: "wrap", rowGap: 6 }}>
        <h3>{bodyTitle}</h3>
        <span className="sp" />
        <div className="toolbar" style={{ margin: 0, width: "100%", flexWrap: "wrap", rowGap: 6 }}>
          <div className="flt-item">
            <span className="flt-cap">房名</span>
            {/* 多选 + 可搜：28 项按名字滚动找也不快，拼音输入法下打关键字仍然有用，故保留 showSearch。
                maxTagCount 取 responsive —— 选到第四五间时不把这行顶高，收不下的折成「+N」，
                完整清单要点开下拉靠勾选框看（汇总行那句"只看 X 等 N 间"只报个数与第一间）。
                allowClear 清掉后回"全部"，与右侧「清空筛选」同源（都走 setPick([])） */}
            <Select
              size="small"
              mode="multiple"
              allowClear
              showSearch
              maxTagCount="responsive"
              style={{ width: 300, minWidth: 180 }}
              popupClassName={POPUP_CLASS}
              popupMatchSelectWidth={false}
              optionFilterProp="label"
              placeholder="全部会议室（可多选）"
              value={pick}
              onChange={(v) => setPick(v ?? [])}
              options={roomOptions}
            />
          </div>
          {/* 「只看有占用的房间」只在房间成行的两档（日/周）里有意义：月历的格子按天铺，
              格里的每一条本来就出自"这个月有预约的那间房"，把这 28 行筛成 8 行，月历上一个字都不会变。
              留一个拧了没反应的开关比没有这个开关更糟，故月档既不摆它、也不在背后替用户留着它
              （见上方 busyFilterOn：这一项在月档恒为假，切回日/周时它还在原处）。 */}
          {view === "month" ? null : (
            <div className="flt-item">
              <Checkbox checked={busyOnly} onChange={(e) => setBusyOnly(e.target.checked)}>
                <span style={{ fontSize: 12 }}>只看有占用的房间</span>
              </Checkbox>
            </div>
          )}
          {filtered && (
            <div className="flt-item">
              <Button size="small" onClick={clearFilters}>清空筛选</Button>
            </div>
          )}
          <span className="sp" />
          <div className="flt-item">
            {/* 登记入口放在筛选那一排的最右端，跟着"这几间房、这段时间"这条主线走；
                它开的是空白表单，房间、日期、时刻都在表单里挑（从某一格点进来的那条入口才带得上预填） */}
            <Button size="small" type="primary" onClick={() => setBooking({})}>添加会议</Button>
          </div>
        </div>
      </div>
      <div className="card-bd fit-body" style={{ padding: 0 }}>{body()}</div>
      {tip.node}
      {/* 详情用的就是「我的会议」那份数据里的同一条对象，所以两页弹的窗逐字相同。
          antd 把弹层 portal 到 body 下，写在这一层只表示"随本视图装卸"，不影响 DOM 位置 */}
      <BookingDetail item={picked} onClose={() => setPicked(null)} onChanged={reloadBookings} />
      {/* 房间候选给**本区全部在用房间**（rooms）、不跟随「房名」筛选（shown）: 筛选说的是"眼下想盯哪几间"，
          让它顺带把登记表单里的候选也削掉，会出现"筛到只剩两间、想订第三间时下拉里没有" */}
      <RoomBookingFormModal
        open={booking !== null}
        rooms={rooms}
        preset={booking ?? undefined}
        onClose={() => setBooking(null)}
        onSaved={reloadBookings}
      />
    </div>
  );
}

/**
 * 房间第二行的取值，三个来源按"短的先说"排：数字容量 → 说明原文 → 从说明里摘出的人数。
 *
 * 走摘人数这一步不是为了让左列少几个字，而是因为左列只有 147px 的可写宽，说明里的长句必然以省略号
 * 收尾 —— 而那条长句里唯一影响"要不要订这间"的信息就是人数，剩下的「建议有该区门禁权限部门预约」
 * 是下单前才需要读的话，放在 title 里更合适。
 *
 * 判据来自实测：130 间在用房里只有 21 间登记了数字容量、113 间把人数写在说明里；说明长度中位 11 字
 * (装得下)、P90 15 字、最长 43 字。所以只有超长的那一小批会被折算，短说明原样显示、不经过这段逻辑。
 * 摘出的片段原样呈现(如「9-14人」「35人」)，不改写成「可坐 / 上限」之类 —— 说明的措辞是泛微侧人工
 * 维护的，替它挑一个词就等于在页面上多造一个可能说错的事实。
 */
const DESC_FITS = 14;
const HEADCOUNT = /\d+(?:\s*[-~至]\s*\d+)?\s*人/;
function roomNote(r) {
  if (r?.capacity) return { pill: true, text: r.capacity, full: r.capacity };
  const d = String(r?.desc ?? "").trim();
  if (!d) return null;
  if (d.length <= DESC_FITS) return { pill: false, text: d, full: d };
  const m = d.match(HEADCOUNT);
  return { pill: false, text: m ? m[0].replace(/\s+/g, "") : d, full: d };
}

/**
 * 左列房间名的悬停卡行（与会议详情卡同一张 useDetailHoverTip，样式同源）。
 *
 * 取的都是清单接口已经给到的列: 区域、说明原文（左列折短显示的那句在这里给全）；
 * 占用条数是本页区间内现算的，不为悬停另发请求。
 * 不展示容量那一列：台账里绝大多数房间未登记数字容量，一排「未登记」只是噪音，
 * 需要看容量的场景走会议室管理页。说明里的人数由 roomNote 折进左列第二行。
 * 照片不在这些行里，走 tip.show 的第二个参数单独渲染成卡顶的一张图（判据见 useDetailHoverTip）。
 */
function roomLines(room, count, span) {
  return [
    `会议室名：${room.name || "—"}`,
    `区域：${room.groupName || "未登记"}`,
    room.desc ? `说明：${room.desc}` : "",
    `${span}占用：${count} 条`,
  ].filter(Boolean);
}

/**
 * 左列的一间房：房名 + 第二行辅助信息。
 *
 * 两视图共用同一份。第二行折短显示的原文（roomNote().full）整句进悬停卡 ——
 * 折算的意义是让扫读时不被长句绊住，而不是把信息藏起来。
 */
function RoomLabel({ room, tip, count, span }) {
  const note = roomNote(room);
  return (
    <div
      className="rb-lab"
      onMouseEnter={tip.show(roomLines(room, count, span), roomImgs(room)[0], "row")}
      onMouseLeave={tip.hide}
    >
      <span className="rb-rn">{room.name}</span>
      {note ? <span className={note.pill ? "rb-rc" : "rb-rd"}>{note.text}</span> : null}
    </div>
  );
}

/**
 * 一条轨道内的重叠避让：把条目分配到若干条泳道，同一泳道内前后不相交。
 *
 * 必须做，因为镜像表里同室同时段的重复预约是**真实存在**的：泛微侧没有"这间房此刻已被占"的硬约束，
 * 而房名后缀「(复制)」说明运维就是靠复制预约批量建档的。实测本周一共 582 个房间×日组合里，547 个
 * 只需一道、28 个两道、6 个三道、1 个四道 —— 约 6% 的行会出现两块完全叠死，被盖住的那条在页面上
 * 等于不存在，而它明明占了那间房。
 *
 * 只在真重叠时才加高行：单道时轨道高度与改动前一致，不为一小批异常让 130 行全体变高。
 */
const LANE_H = 30;
function layoutRail(items, axis) {
  const vis = [];
  for (const it of items) {
    const s = Math.max(Number(it.startMin) ?? 0, axis.start);
    const e = Math.min(Number(it.endMin) ?? 0, axis.end);
    if (e > s) vis.push({ it, s, e, lane: 0 });
  }
  const laneEnd = [];
  for (const v of vis) {
    let i = laneEnd.findIndex((last) => last <= v.s);
    if (i === -1) { i = laneEnd.length; laneEnd.push(v.e); } else { laneEnd[i] = v.e; }
    v.lane = i;
  }
  return { vis, height: 8 + Math.max(1, laneEnd.length) * LANE_H };
}

// ==================== 周视图 ====================

/**
 * 行=会议室(按区域分组)、列=周一…周日的矩阵。
 *
 * 用 table 而不是 CSS Grid: 分组带行要横跨七列，grid 里得靠手算 grid-column 区间、房间数一变就要
 * 重算；而首列冻结与表头 sticky 在 table 上是现成的(platform.css 的 .tbl 已带)。
 * 格子里放条目本身而不是圆点: 周视图的价值就在"一眼看出这天被切成几段"，
 * 圆点只告诉你有事件、还得点进去才知是几点 —— 那不如直接看日视图。
 */
function WeekGrid({ groups, occRes, anchor, busyIds, mineOf, onPick, tip, occCount, spanLabel, onBook }) {
  if (occRes.loading && !occRes.data) {
    return <TableSkeleton cols={[LABEL_W, 120, 120, 120, 120, 120, 120, 120]} rows={8} />;
  }
  const days = weekDays(anchor);
  const today = toYMD(new Date());
  const byDay = days.map((d) => bucketByRoom((occRes.data ?? []).filter((it) => it.date === toYMD(d))));
  const total = (occRes.data ?? []).length;

  return (
    <>
      <div className="tw">
        <table className="tbl rb-tbl" style={{ tableLayout: "fixed" }}>
          <colgroup>
            <col style={{ width: LABEL_W }} />
            {days.map((d) => <col key={toYMD(d)} />)}
          </colgroup>
          <thead>
            <tr>
              <th className="rb-corner">会议室</th>
              {days.map((d) => {
                const ymd = toYMD(d);
                return (
                  <th key={ymd} className={`rb-dh${ymd === today ? " today" : ""}${isWholeDayPast(ymd) ? " past" : ""}`}>
                    {dayHead(d)}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <React.Fragment key={g.name}>
                <tr className="rb-grp">
                  <td colSpan={days.length + 1}>
                    {g.name}　·　{g.rooms.length} 间
                    {/* 组带上报"有占用 M 间"是这一屏最有用的一个数：它把"这个区域今天忙不忙"
                        回答在组这一层，不必逐行数格子。 */}
                    <span className="muted">　·　{g.rooms.filter((r) => busyIds?.has(r.id)).length} 间有占用</span>
                  </td>
                </tr>
                {g.rooms.map((r) => (
                  <tr key={r.id}>
                    <th className="rb-rl"><RoomLabel room={r} tip={tip} count={occCount?.get(r.id) ?? 0} span={spanLabel} /></th>
                    {days.map((d, di) => {
                      const items = byDay[di].get(r.id) ?? [];
                      const ymd = toYMD(d);
                      const past = isWholeDayPast(ymd);
                      /* 「点这里登记」的入口只开给**这一天还没过去**且**整格一条占用也没有**的格子。
                         不放宽到"格里有别人的占用、剩下那片空白也能点"：那种格子里鼠标落在哪儿由条子决定，
                         点条子弹详情、点它旁边两像素开登记表单，同一格给两种手势最容易点错。
                         反过来，全空的格子本来点了什么都没发生（它里面没有任何可点的元素），
                         给它一个手势不改变任何既有点击行为。 */
                      const free = Boolean(onBook) && !past && !items.length;
                      return (
                        <td
                          key={ymd}
                          className={`rb-cell${past ? " past" : ""}${ymd === today ? " today" : ""}${free ? " free" : ""}`}
                          title={free ? `在「${r.name}」这天登记一场会议` : undefined}
                          onClick={free ? () => onBook(r.id, ymd) : undefined}
                        >
                          {items.map((it) => {
                            // 只有"这条是我的会"才给点击与手型，且悬停出的是详情卡（detailLines，
                            // 与「我的会议」同源）。别人的占用条画出来是为了回答"这间房空不空"，
                            // 但它的内容不在本账号可见范围内 —— 让它可点就等于承认前端有权挑哪些能看，
                            // 而"只能看自己的"是服务端那条收窄保证的。
                            const mo = mineOf?.(it);
                            return (
                            <span
                              key={`${it.id ?? ""}-${it.occurrenceId ?? it.date}`}
                              className={`rb-chip t-${tintOf(r.id)}${mo ? " clk" : ""}`}
                              onMouseEnter={tip.show(mo ? detailLines(mo, "点击查看详情") : chipLines(it, r), "", "right")}
                              onMouseLeave={tip.hide}
                              onClick={mo ? () => onPick(mo) : undefined}
                            >
                              <i>{fmtMinute(it.startMin)}</i>
                              {it.title || "（无主题）"}
                            </span>
                            );
                          })}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
      {total === 0 ? <EmptyWindow /> : null}
    </>
  );
}

// ==================== 日视图 ====================

/**
 * 行=会议室、横向=时间轴的栅格。
 *
 * 色块用绝对定位铺在一条相对定位的轨道上(与本仓 detail.css 的 .p-rail 同一套算法)：半小时一格
 * 如果做成 td，一格就只能放一个元素，同一间房前后相接的会被挤成两行、行高失控；轨道 + 绝对定位
 * 让"占多长"直接由 left/width 表达。
 *
 * 网格线画在轨道背景上(repeating-linear-gradient)而不是逐格出 DOM：一百多间房 × 三十格 = 四千多个
 * **只为画线而存在**的空白 div，不值得。
 * 但"一格能被 hover、能被点"不是只为画线 —— 那是三件真实行为，所以可订的那天确实逐格出 DOM
 * （见 .rb-dcells）：线仍由背景画，格子本身透明，只在悬停时染灰。代价是当天最多 28 间 × 48 格
 * ≈ 1300 个透明 div，且只在日档这一天里存在，切走就没了。
 */
function DayGrid({ groups, occRes, day, busyIds, mineOf, onPick, tip, occCount, spanLabel, onBook }) {
  if (occRes.loading && !occRes.data) return <TableSkeleton cols={[LABEL_W, 600]} rows={8} />;
  const items = occRes.data ?? [];
  const axis = computeAxis(items);
  const railPx = axis.slots * SLOT_PX;
  const byRoom = bucketByRoom(items);
  const now = nowMinutesIn(day);
  const allPast = isWholeDayPast(day);
  const left = (min) => ((min - axis.start) / SLOT_MIN) * SLOT_PX;
  // 「点轨道空白登记」：日视图一行是一间房，点在哪一格就同时定了**房间 + 日期 + 那一刻**，
  // 是三档视图里预填得最全的一条入口（周视图只给房间+日期、月视图只给日期）。
  // 整日已过去的那天不给 —— 服务端那六道判据同样会拒，给了手势只会换来一句红字。
  const bookable = Boolean(onBook) && !allPast;

  const rows = [];
  for (const g of groups) {
    rows.push(
      <div className="rb-gband" key={`g-${g.name}`}>
        {g.name}　·　{g.rooms.length} 间
        <span className="muted">　·　{g.rooms.filter((r) => busyIds?.has(r.id)).length} 间有占用</span>
      </div>,
    );
    for (const r of g.rooms) {
      const rail = layoutRail(byRoom.get(r.id) ?? [], axis);
      // 这一行里被占用条压住的格子（半小时为粒度）。算这份集合不是为了少画几条线，
      // 而是为了让"空着"这件事既看得见也点得着：占用条只占轨道上部那几行（lane），
      // 它底下的格子照样露在外面，不给它标起来就会出现"格子明明在一条会底下、点下去却说空着"。
      const covered = new Set();
      if (bookable) {
        for (const { s, e } of rail.vis) {
          const a = Math.max(0, Math.floor((s - axis.start) / SLOT_MIN));
          const b = Math.min(axis.slots - 1, Math.ceil((e - axis.start) / SLOT_MIN) - 1);
          for (let i = a; i <= b; i++) covered.add(i);
        }
      }
      rows.push(
        <div className="rb-drow" key={r.id}>
          <div className="rb-dlabel"><RoomLabel room={r} tip={tip} count={occCount?.get(r.id) ?? 0} span={spanLabel} /></div>
          <div
            className={`rb-drail${allPast ? " past" : ""}${bookable ? " bk" : ""}`}
            style={{
              width: railPx + 8,
              minHeight: rail.height,
              backgroundSize: `${SLOT_PX * 2}px 100%, ${SLOT_PX}px 100%`,
            }}
          >
            {/* 逐格铺出来的空白格子（一格 = 半小时，铺满整条轨道的高度，画在占用条**下面**）：
                悬停变灰、点击登记。这三件事原本靠轨道级的鼠标坐标换算做，能用但没有边界感 ——
                人看不出自己点到的是哪一格、也看不出一格到底空不空，hover 是整条轨道一起亮。
                有了格子之后落点不必换算（第几格就是第几个半小时），已被占的格子直接不参与。 */}
            {bookable ? (
              <div className="rb-dcells">
                {Array.from({ length: axis.slots }, (_, i) => {
                  const m = axis.start + i * SLOT_MIN;
                  if (covered.has(i)) return <div key={m} className="rb-dcell occ" style={{ left: i * SLOT_PX, width: SLOT_PX }} />;
                  return (
                    <div
                      key={m}
                      className="rb-dcell"
                      style={{ left: i * SLOT_PX, width: SLOT_PX }}
                      title={`${fmtMinute(m)}–${fmtMinute(m + SLOT_MIN)} 空着，点击登记`}
                      onClick={() => onBook(r.id, day, m)}
                    />
                  );
                })}
              </div>
            ) : null}
            {now !== null && !allPast ? (
              <div className="rb-now" style={{ left: left(Math.min(Math.max(now, axis.start), axis.end)) }} />
            ) : null}
            {rail.vis.map(({ it, s, e, lane }) => {
              const past = now !== null && (Number(it.endMin) ?? 0) <= now;
              const mo = mineOf?.(it);
              return (
                <div
                  key={`${it.id ?? ""}-${it.occurrenceId ?? it.date}`}
                  className={`rb-blk t-${tintOf(r.id)}${past ? " past" : ""}${mo ? " clk" : ""}`}
                  style={{ left: left(s), width: Math.max(34, left(e) - left(s)), top: 4 + lane * LANE_H, height: LANE_H - 4 }}
                  onMouseEnter={tip.show(mo ? detailLines(mo, "点击查看详情") : chipLines(it, r), "", "right")}
                  onMouseLeave={tip.hide}
                  onClick={mo ? () => onPick(mo) : undefined}
                >
                  <b>{fmtMinute(it.startMin)}–{fmtMinute(it.endMin)}</b>
                  <span>{it.title || "（无主题）"}</span>
                </div>
              );
            })}
          </div>
        </div>
      );
    }
  }

  return (
    <div className="rb-day">
      <div className="rb-day-inner" style={{ width: railPx + LABEL_W + 8 }}>
        <div className="rb-ruler" style={{ width: railPx + 8, marginLeft: LABEL_W }}>
          {Array.from({ length: axis.slots + 1 }, (_, i) => axis.start + i * SLOT_MIN)
            .filter((m) => m % 60 === 0)
            .map((m) => <span key={m} style={{ left: left(m) }}>{fmtMinute(m)}</span>)}
        </div>
        <div className="rb-rows">{rows}</div>
      </div>
      {!items.length ? <EmptyWindow /> : null}
    </div>
  );
}

/**
 * 一格默认摊开的条数。
 *
 * 月历一格最多要装下全月最忙那一天的全部预约（实测筛到整个区域时单日峰值 85 条），不折叠的话
 * 一周会被这一天撑到两屏高，"哪几天密"这个唯一要看的东西反而读不出来了。
 * 取 3 条的依据是「我的会议」那侧的实测分布（单日峰值 4 条、均值 1.21）：三行约 90px，
 * 加上日期与边框正好是 `.rb-mc` 那个 96px 的格高，多数日子内不出现折叠控件。
 */
const MONTH_CELL_MAX = 3;

/**
 * 月视图：7 列（周一起）× 若干行的月历，一格 = 一天，格内把**这一天所有房间的预约**逐条排开。
 *
 * 形态照泛微 e-cology「会议室查询」的月页来：那里也是一格一天、把当天各间房的预约一行行列出来，
 * 超出三行收成一个「+N 条」。从泛微过来的人认这张图，且这张图直接答的是"这个月哪天忙"。
 *
 * 与矩阵形态的分工见文件头：房间这条轴交给顶部「房名」下拉（选一间=只剩这间的条子），
 * 于是月历本身只管"按天摊开"。想看一间房一天里的前后顺序与时长，点日期切到日视图（那里是房间×时间）。
 *
 * 折叠用「点一下在这格里展开」而不是把余下的塞进悬停卡：悬停卡不吃鼠标（pointer-events:none，
 * 否则它会把条目从鼠标下抢走、原地闪烁，见 useDetailHoverTip），几十条时那张卡既滚不动也读不完；
 * 展开后的格子是自己人，能滚、能选、能逐条悬停出详情。
 * 展开高度有上限（见 .rb-mlist.open）：85 条全摊开会顶到天花板，那一行的其余六格跟着一起变空。
 *
 * 两条颜色轴各说一件事：
 *   · **条目底色 = 哪一间房**（沿用 tintOf(deviceId)，与日/周视图、「我的会议」同一分配）。
 *     "这一整月里哪几间房在反复出现"是月历独有的一问 —— 那一问没有别的列可依附，只能靠颜色。
 *     同色即同房，跨格追一间房的排期不必逐条读房名。
 *   · **行首徽标 = 这间房当天的第几场**（色按序号取，全表同一个序号同一个色）。光靠条子的上下位置
 *     读不出"别的那些格子当天排到了第几场"，要跨格比就必须有个数，编号算法见格内的 slot。
 *
 * 一格里并存两个手势，各落各的区域：点**日期数字**下钻到那一天的日视图，点**格内空白**登记这一天的
 * 会议（onBook 带上当月与日期，等价于页顶那颗「添加会议」但省掉再挑一次日期）。房间由 bookRoomId
 * 决定：顶部「房名」筛到只剩一间时才预填那一间，一间没筛或筛了多间一律留空让人自己挑 —— 这一格答的是
 * "这一天"、不是"这间房这一天"，替人猜一间房会把会订到别的房上去，比不预填更糟。
 */
function MonthCalendar({ anchor, mon, roomsById, mineOf, tip, onPickDay, onPick, onBook, bookRoomId }) {
  /** 展开的日期集合。按日存、不存条目下标：换月份/换筛选后下标会指错东西，而日期不会 */
  const [open, setOpen] = useState(() => new Set());
  const weeks = useMemo(() => monthWeeks(anchor), [anchor]);
  const month = anchor.getMonth();
  const todayYMD = toYMD(new Date());
  const now = Date.now();
  const toggle = (ymd) => setOpen((s) => {
    const n = new Set(s);
    if (n.has(ymd)) n.delete(ymd); else n.add(ymd);
    return n;
  });

  return (
    <div className="rb-mon">
      {WEEK_HEADS.map((w) => <div key={w} className="rb-wd">周{w}</div>)}
      {weeks.flat().map((d) => {
        const ymd = toYMD(d);
        const out = d.getMonth() !== month;
        const list = out ? [] : (mon.byDay.get(ymd) ?? []);
        // 「这间房当天的第几场」在这一格里现编号：同一间房的条目按开始时刻排一遍再编号，
        // 因此与 list 本身的顺序无关（数据侧是否按时间返回不影响这里的正确性），也不改动 list 的
        // 显示顺序。算在格子里而不是取数阶段，因为只有月历要这个数 —— 周/日档的时间轴本身就看得出
        // 先后，编号只会挡住会议名。折叠不影响编号：按整格 list 算，展开后序号接着往下走、不重排。
        const byRoom = new Map();
        for (const x of list) {
          const dk = String(x.deviceId ?? "");
          if (!byRoom.has(dk)) byRoom.set(dk, []);
          byRoom.get(dk).push(x);
        }
        const slot = new Map();
        for (const [dk, arr] of byRoom) {
          arr.slice()
            .sort((a, b) => (Number(a.startMin) || 0) - (Number(b.startMin) || 0))
            .forEach((x, i) => slot.set(`${dk}|${x.id ?? x.title}`, i + 1));
        }
        const isOpen = open.has(ymd);
        const rows = isOpen ? list : list.slice(0, MONTH_CELL_MAX);
        const cls = ["rb-mc"];
        if (out) cls.push("out");
        if (ymd === todayYMD) cls.push("today");
        else if (isWholeDayPast(ymd)) cls.push("past");
        // 「点空白登记」只开给这一格真订得了的日子：跨月补白格不在取数区间（订完刷新也看不见它），
        // 整日已经过去的日子登记上没有意义（服务端那六道判据同样会拒，不如一开始不给这个手势）。
        // 与周视图那条"只有整格全空才给点"的判据不同 —— 月历的一格是一**天**、跨全部房间，
        // 实测单日峰值 85 条，照那条写就等于这功能整年也遇不上几回。这里靠"落在哪个元素上"分手势。
        const bookable = Boolean(onBook) && !out && !isWholeDayPast(ymd);
        if (bookable) cls.push("bk");
        return (
          <div
            key={ymd}
            className={cls.join(" ")}
            onClick={bookable ? (e) => {
              // 格内已有手势的三处不抢：日期数字（切那一天的日视图）、条子（自己的那条给详情）、
              // 「+N 条」（就地展开）。判据用 closest 而不是 e.target === currentTarget ——
              // 后者会把条子周围那圈 padding 也算成"别的元素"，格子越挤越点不中
              if (e.target.closest(".rb-mday, .rb-mitem, .rb-more")) return;
              onBook(bookRoomId ?? "", ymd);
            } : undefined}
          >
            {/* 同一格里的两个手势各落一处：点**日期数字**下钻到那一天的日视图（房间×时间轴），
                点**格内空白**登记这一天的会议。跨月补白格不在取数区间、也就无可下钻，两者都不给手型 */}
            <div
              className={`rb-mday${out ? "" : " clk"}`}
              onClick={out ? undefined : () => onPickDay?.(ymd)}
            >{d.getDate()}</div>
            <div className={`rb-mlist${isOpen ? " open" : ""}`}>
              {rows.map((it, i) => {
                // 与周/日视图同一套判据：只有"这条是我的会"才给点击弹窗（详情走「我的会议」那份数据），
                // 别人的占用照样画出来（它回答的正是"这间房这天被谁占了"），但悬停只给全体链路上
                // 有的那几个字段，不给手型。
                const mo = mineOf?.(it);
                return (
                  <MonthItem
                    key={`${it.id ?? ""}-${it.deviceId ?? ""}-${ymd}-${i}`}
                    it={it}
                    past={statusOf(it, now) === "past"}
                    lines={mo ? detailLines(mo, "点击查看详情") : chipLines(it, roomsById?.get(it.deviceId))}
                    slot={slot.get(`${String(it.deviceId ?? "")}|${it.id ?? it.title}`)}
                    tip={tip}
                    onClick={mo ? () => onPick?.(mo) : undefined}
                  />
                );
              })}
            </div>
            {/* 全空的格子给一句明写的入口：这一格本来什么都没有，光靠手型变化没人看得见；
                有内容的格子不摆这句（底下往往没剩多少空白，硬塞一行会把最后那条挤没） */}
            {bookable && !list.length ? (
              <div className="rb-mempty muted">点这里登记会议</div>
            ) : null}
            {list.length > MONTH_CELL_MAX ? (
              <button type="button" className="rb-more" onClick={() => toggle(ymd)}>
                {isOpen ? "收起" : `+${list.length - MONTH_CELL_MAX} 条`}
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

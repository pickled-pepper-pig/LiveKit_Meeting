// 登记一场会议的表单（「预约日历」页顶的「添加会议」按钮与周视图的空格子唤起）
//
// 为什么做成弹窗而不是像「发起 / 加入会议」那样独立成页：这一件事只在"看着这一格空着"的当口发生，
// 换页会把人从那一间房、那一天上摘下来，回来还得重新翻到那一格；而表单八栏、一次提交就走，
// 为此长出路由、地址栏参数与第二条返回路径不值。同目录的 RoomFormModal 是同一个判断。
//
// 这一场会**不回写泛微 e-cology**（页脚那句由用户裁定必须写出来）：登记只影响本平台的日历与
// 「我的会议」，在全公司台账里那间房并没有被锁住 —— 不说这一句，人会以为自己已在泛微订到房了。
//
// 校验的落位口径照「发起 / 加入会议」页（NewMeetingPage）：必填项由一张 [key, 中文名, 动词] 表驱动，
// 缺什么只逐栏标红 + 栏下写一句，不往右上角飘 toast —— 它与栏下那句话是同一句说两遍。
// 服务端回来的 400/409 按同一口径分发：说的是哪一栏就落哪一栏（时段被占用该落在结束时刻旁边，
// 因为要改的就是那两个时刻），说不清归属的（门户库不可达、两人同时登记）才走通栏提示。
// 两种失败都留在表单里、填过的东西原样不动：一次 502 不该让人把这些栏重敲一遍。
//
// 「重复」的区间撞上占用时不直接报错，而是先弹一张逐日的预检表（BookingConflictDialog）让人自己
// 决定"只订订得上的那几天"还是"回去改日期" —— 静默挑日子是替他做主，而整单拒绝又太钝：
// 五天的例行周会里有一天被占，不该逼着人把剩下四天分四次登。口径照门户侧的高低温箱预约。
import React, { useEffect, useMemo, useState } from "react";
import { Button, DatePicker, Input, Modal, Segmented, Select, TimePicker } from "antd";
import dayjs from "dayjs";
import { addRoomBooking, checkRoomBookingConflicts } from "../api.js";
import { POPUP_CLASS } from "../antdTheme.js";
import OrgPickerDialog from "../../core/ui/OrgPickerDialog.jsx";
import { WEEK_HEADS, weekdayLabel } from "../pages/roomBookingShared.jsx";
import BookingConflictDialog from "./BookingConflictDialog.jsx";
import { toast } from "../toast.jsx";

const { TextArea } = Input;

/** 与会人数上限 —— 与服务端 normalizeBookingForm 的那个上限、选人器 max 同一个数，三处不同值时
 *  页面上选得满、提交却被说"太多" */
const MAX_JOINERS = 50;

/**
 * 周期。取值与服务端 normalizeBookingForm 认的那两个串逐字同名。
 * 「无」= 就订这一天(截止日期那一栏随之灰掉并同值)；「重复」= 区间内只占勾选的那几个星期。
 * 缺省是「无」—— 与加这一栏之前的表单同形，老习惯直接点「登记」得到的还是他原来订的东西。
 * 这里不再有「按天」那一档：它是「重复」+ **全选 7 个星期**，靠那一行的「每天」快捷钮一键得到。
 * 星期默认**一个都不勾**（使用者裁定）：这一栏决定的是"往后哪几天被占下"，让人自己勾一遍，
 * 比默认替他占上周六日、事后才发现要整段取消重登划算；没勾时不给提交。
 */
const CYCLE_OPTIONS = [
  { value: "none", label: "无" },
  { value: "repeat", label: "重复" },
];

/** 星期下标: 0 = 周一 … 6 = 周日，与服务端 weekdayIndex 与上面的 WEEK_HEADS 同序 */
const ALL_DOW = [0, 1, 2, 3, 4, 5, 6];
/** 「工作日」那枚快捷钮的集合，就是周一到周五 */
const WORKDAY_DOW = [0, 1, 2, 3, 4];
/** 周末的下标: 预览那句「含周末 K 天」数的是它 */
const DOW_SATURDAY = 5;

/** dayjs -> 星期下标。getDay() 是周日 = 0，挪一格换成周一起始，与 WEEK_HEADS 同序 */
const dowOf = (d) => (d.day() + 6) % 7;

/**
 * 「重复」底下那行即时预览：把 **区间 ∩ 勾选星期** 真摊出来数一遍。
 *
 * 这一行字是这次改动里唯一那道刹车。默认全选会把周六周日一起占下，而光看两个日期框的人是
 * 反应不过来的 —— 等他发现日历上多了两天、想退还得整段取消重登，代价已经付掉了。
 * 逐日循环就够：区间跨度服务端收在 92 天，这里同样数到 92 就停，不另造一套日期算术。
 *
 * @returns {{total:number,weekend:number,first:object|null,last:object|null}|null} 日期不全或区间非法时 null
 */
function repeatPreview(begin, end, weekdays) {
  if (!begin || !end || end.isBefore(begin, "day")) return null;
  if (end.diff(begin, "day") > 92) return null; // 超出服务端的区间上限，让它去报错，这里不铺三百天
  const set = new Set(weekdays ?? []);
  let total = 0;
  let weekend = 0;
  let first = null;
  let last = null;
  for (let d = begin.startOf("day"); !d.isAfter(end, "day"); d = d.add(1, "day")) {
    const w = dowOf(d);
    if (!set.has(w)) continue;
    total += 1;
    if (w >= DOW_SATURDAY) weekend += 1;
    if (!first) first = d;
    last = d;
  }
  return { total, weekend, first, last };
}

/** 预览里那个日期 -> 「11-30 周一」 */
const previewDay = (d) => `${d.format("MM-DD")} 周${WEEK_HEADS[dowOf(d)]}`;

/** 必填项与它的中文名: 校验失败时要能指名道姓, 只说"请完善表单"等于没说。
 *  动词按控件类型给 —— 输入框是"请填写", 下拉与日期时刻是"请选择"。
 *  这里的 key 与 state 里的字段逐字同名, 日期与时刻存的是 dayjs 对象(控件要的就是它),
 *  空的时候是 null / ""，故一条 `String(x ?? "").trim()` 判据通吃两类控件。 */
const REQUIRED = [
  ["roomId", "会议室", "请选择"],
  ["topic", "会议名称", "请填写"],
  ["beginDate", "起始日期", "请选择"],
  ["endDate", "截止日期", "请选择"],
  ["beginTime", "开始时刻", "请选择"],
  ["endTime", "结束时刻", "请选择"],
];

/** 'YYYY-MM-DD' -> dayjs(本地零点)。
 *  不写 dayjs(str, "YYYY-MM-DD")：那是 customParseFormat 插件的形态，本仓没注册插件
 *  (见 roomBookingShared.jsx 文件头同款说明)，两参形式会被退化成 new Date(str) 按 **UTC** 解释,
 *  于是预填的日期在东八区看着仍是对的、但跨月/跨日界那几天会自己挪一天。按字段构造才没有这一档。 */
const ymdToDayjs = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? "").trim());
  return m ? dayjs(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
};

/** 点格子进来时缺省占多长 —— 与日视图一格的宽度同一个数（半小时）。
 *  这是**预填值**不是上限：人可以在结束时刻里改成任意长度，服务端只判"结束晚于开始、不跨零点"。 */
const DEFAULT_SPAN_MIN = 30;

/**
 * 从某一格点进来时那一刻预填成什么时刻。
 *
 * 日视图那一行同时定了房间、日期与**那一刻**，所以这里额外收一个 beginMin（当日 0 点起的分钟数）；
 * 周/月视图的格子答不出时刻，不传就是原来的两个空栏，形态与本栏加进来之前一致。
 * 缺省时长 = **一格**（30 分钟，与 DEFAULT_SPAN_MIN 同一个数）：日视图的格子就是半小时一格，
 * 点哪一格就订那半小时，预填出来的长度和人在格子上看到的大小一致；要更长，改结束时刻那一栏。
 * 给到 23:30 那种只剩 29 分钟的，结束时刻收在 23:59（本平台不支持跨零点，服务端同一判据）。
 */
function presetTimes(beginMin) {
  if (!Number.isInteger(beginMin) || beginMin < 0 || beginMin > 23 * 60 + 59) {
    return { beginTime: null, endTime: null };
  }
  const at = (m) => dayjs().startOf("day").hour(Math.floor(m / 60)).minute(m % 60);
  return { beginTime: at(beginMin), endTime: at(Math.min(beginMin + DEFAULT_SPAN_MIN, 23 * 60 + 59)) };
}

/**
 * 服务端那句中文原因该落在哪一栏，按关键词认领；认不出来给空串 = 走通栏提示。
 *
 * 顺序是有讲究的：时段冲突那句「…这一时段已被「X」占用，请换个时段或另选会议室」里同时出现
 * 「时段」与「会议室」，先认「会议室」就会把一句关于时刻的判决挂到房间那一栏底下，
 * 人照着改房间、改完还是同样的报错。
 * 「你的门户账号还没有绑定泛微人员编号…」那句也带着「人员」「工号」，但它说的是**登记者自己**
 * 的账号、与选进来的人无关 —— 它得先被摘出去走通栏，否则会在与会人员那一栏底下指错人。
 */
function fieldOfError(msg) {
  const m = String(msg ?? "");
  if (/你的门户账号/.test(m)) return "";
  // 「勾选的星期在 X 到 Y 之间一天都没有」那句同时带着「日期」，先认星期才落得对栏 ——
  // 落到起始日期那一栏会让人去改日期，而要改的其实是上面那几个勾
  if (/勾选|星期/.test(m)) return "cycle";
  if (/与会|名单|人员|工号/.test(m)) return "joiners";
  if (/会议名称/.test(m)) return "topic";
  if (/截止/.test(m)) return "endDate";
  if (/时刻|时段|占用|跨零点/.test(m)) return "endTime";
  if (/日期/.test(m)) return "beginDate";
  if (/会议室|房间/.test(m)) return "roomId";
  if (/备注/.test(m)) return "remark";
  return "";
}

/**
 * @param {object} p
 * @param {boolean} p.open
 * @param {Array<{id:string,name:string,groupName:string,capacity:string,desc:string}>} p.rooms
 *   房间清单，**调用方已经按可见区域筛过**（本页只画 VISIBLE_AREA 那一区），这里不再筛第二遍
 * @param {{roomId?:string,date?:string,beginMin?:number}} [p.preset] 从哪一格点进来的：预先填好的
 *   房间与日期；日视图那一行还能多给一个 beginMin（当日 0 点起的分钟数），见 presetTimes
 * @param {() => void} p.onClose
 * @param {() => void} [p.onSaved] 登记成功后的刷新回调（由页面重取占用与「我的会议」两份数）
 */
export default function RoomBookingFormModal({ open, rooms = [], preset, onClose, onSaved }) {
  const [f, setF] = useState({});
  const [picked, setPicked] = useState([]);
  const [errors, setErrors] = useState({});
  const [fatal, setFatal] = useState("");
  const [busy, setBusy] = useState(false);
  // 选人器不在表单里内嵌，点那枚只读输入框才开弹窗（OrgPickerDialog）
  const [pickerOpen, setPickerOpen] = useState(false);
  // 预检结果与"等预检通过后要发的那份表单"：弹窗点「继续预约」时按原样重发，
  // 中途不重新读一遍 state —— 人在预检弹窗上停留的那几秒里，背后的表单不该有机会被改
  const [conflict, setConflict] = useState(null);
  const [pendingBody, setPendingBody] = useState(null);

  useEffect(() => {
    if (!open) return;
    const begin = ymdToDayjs(preset?.date);
    const t = presetTimes(preset?.beginMin);
    setF({
      roomId: preset?.roomId ?? "",
      topic: "",
      cycle: "none",
      // 勾选的星期，默认**空**：这一栏占的是往后每一天，替人默认勾满等于替他把周六日也订走。
      // 想要老的「按天」，点这一行末尾的「每天」一枚就够，不必点七枚
      weekdays: [],
      beginDate: begin,
      // 截止日期默认同起始日期，且「无」周期下它不参与：跨天要说的是"每个勾中的星期同一时段"，那是「重复」
      endDate: begin,
      beginTime: t.beginTime,
      endTime: t.endTime,
      // 表单不收楼宇与楼层: 位置是会议室自己的属性(meeting_room 的列，实测 193 间房里只有
      // 39 间登记了楼栋、40 间登记了楼层)，而预约镜像表根本没有那两列。订哪间房即人在哪间房，
      // 页面靠下方候选里的「区域 · 房名」认房，不给人一个填了也不落库、还和台账可能不一致的框。
      remark: "",
    });
    setPicked([]);
    setErrors({});
    setFatal("");
    setBusy(false);
    setPickerOpen(false);
    setConflict(null);
    setPendingBody(null);
  }, [open, preset]);

  /** 改一处只清那一栏的红字：留着别栏的报错，会被读成"那一栏也没填" */
  const set = (k, v) => {
    setF((s) => ({ ...s, [k]: v }));
    setErrors((e) => (e[k] ? { ...e, [k]: undefined } : e));
  };

  /** 起始日期挪到截止日期之后时，把截止日期一起带走：留着它只会得到一句"截止日期不能早于起始日期"，
   *  而那两栏本来就是一条区间的两端 */
  const setBegin = (d) => {
    set("beginDate", d);
    // 「无」周期下截止日期是那枚灰掉的框，人改不了也看不见它 —— 必须跟着起始日期走，
    // 否则 REQUIRED 那条"请选择截止日期"会堵死提交（实测: 从页顶「添加会议」进来就是这一态）
    setF((s) => (!d ? s
      : s.cycle === "repeat"
        ? (s.endDate && s.endDate.isBefore(d, "day") ? { ...s, endDate: d } : s)
        : { ...s, endDate: d }));
  };

  /** 切回「无」时把截止日期拉回起始日期：那一栏此时是灰的，留着一个看不见的值等于在提交一份
   *  人没在页面上确认过的区间（服务端也会收口，两边收的必须是同一个值，否则日历画的与订的不是一个）*/
  const setCycle = (v) => {
    set("cycle", v);
    // 切到「重复」时若还没填过截止日期，先铺成起始日期：那一栏刚从灰变亮，
    // 给一个空框会让人以为"重复"还要额外填一个和起始日期同名的东西
    setF((s) => ({ ...s, endDate: v === "none" ? s.beginDate : (s.endDate ?? s.beginDate) }));
  };

  /** 勾 / 取消某一个星期。错误红字挂在周期那一栏下，所以动这里就把那一栏的红字一起清掉 */
  const setDow = (list) => {
    setF((s) => ({ ...s, weekdays: [...list].sort((a, b) => a - b) }));
    setErrors((e) => (e.cycle ? { ...e, cycle: undefined } : e));
  };
  const toggleDow = (i) => {
    const cur = f.weekdays ?? [];
    setDow(cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i]);
  };

  /** 下拉候选：房名 + 「区域 · 人数信息」。区域放在这里而不是另设一栏，是因为它由房间决定、
   *  登记人无从填写；同名短码房（实测见多间「12A301」式房名）跨区域重复，光靠房名搜不出差别。
   *  人数沿用日历左列的取值偏好（先容量、没有再退到台账说明），实测 130 间在用房里只有 21 间
   *  登记了数字容量，其余把「人数上限7人」写在说明里 —— 只认容量会让九成人这一栏只剩个房名，
   *  而挑房间靠的正是"坐不坐得下我们这几个人"。说明折到 24 字，放不下的是门禁提示那类长句，
   *  订之前回日历悬停那间房看得全。 */
  const roomOptions = useMemo(
    () => rooms.map((r) => {
      const cap = String(r.capacity || r.desc || "").trim();
      const note = cap.length > 24 ? `${cap.slice(0, 24)}…` : cap;
      const area = String(r.groupName ?? "").trim();
      const joined = [area, note].filter(Boolean).join(" · ");
      return { value: r.id, label: r.name, note: joined };
    }),
    [rooms],
  );

  /** 服务端回来的失败按栏分发。登记与预检两条路共用它 —— 预检 400 说的是同一份表单，
   *  该落的栏位自然也是同一栏，没有另写一套分发的道理。 */
  const reportFailure = (e) => {
    // 文案一律用服务端给的：它点名的冲突会（哪一场、哪个时段、谁登记的）比前端能编的任何
    // 一句都具体。401 单说 —— 那缺的不是表单里的东西，是门户入口。
    const msg = e?.message || "登记失败，请稍后重试";
    const field = e?.status === 400 || e?.status === 409 ? fieldOfError(msg) : "";
    if (field) setErrors((x) => ({ ...x, [field]: msg }));
    else setFatal(e?.status === 401 ? `${msg}。请从内部门户进入后再登记。` : msg);
  };

  /** 校验并把表单收成请求体；没过校验返回 null（红字已就地标好） */
  const buildBody = () => {
    const missing = {};
    const cycle = f.cycle === "repeat" ? "repeat" : "none";
    const weekdays = cycle === "repeat" ? (f.weekdays ?? []) : [];
    for (const [k, label, verb] of REQUIRED) {
      // 「无」周期下截止日期不是必填项: 那一栏是灰的，值由起始日期同值带过来（服务端也这么收口），
      // 把它列进必填等于让人去填一个页面根本没有的输入框
      if (k === "endDate" && cycle !== "repeat") continue;
      if (!String(f[k] ?? "").trim()) missing[k] = `${verb}${label}`;
    }
    const noEmp = picked.filter((p) => !String(p.employeeId ?? "").trim());
    if (noEmp.length) {
      missing.joiners = `以下人员在目录里没有工号，服务端认不出他：${noEmp.map((p) => p.name || "（无名）").join("、")}`;
    }
    // 一个都没勾时不必往下比日期了: 预览那行已经空着告诉他"共 0 天"，红字再指一次该勾哪天
    if (cycle === "repeat" && !weekdays.length) {
      missing.cycle = "「重复」请至少勾选一个星期几";
    }
    // 截止日期的存在意义就是"往后还有几场"，「无」周期下它等于起始日期，那条判据也就无从成立
    if (cycle === "repeat" && f.beginDate && f.endDate && f.endDate.isBefore(f.beginDate, "day")) {
      missing.endDate = "截止日期不能早于起始日期";
    }
    // 区间里一个勾选日都没有 → 这场会一场都不会发生。服务端同一判据兜底，但那是"提交后才知道"，
    // 而放行下去落的是条**永远不可见**的行(日历不画、我的会议里没有)，只能进库删
    if (cycle === "repeat" && !missing.cycle && !missing.endDate) {
      const p = repeatPreview(f.beginDate, f.endDate, weekdays);
      if (p && !p.total) missing.cycle = "勾选的星期在这段区间里一天都没有，请改日期或补勾星期几";
    }
    if (f.beginTime && f.endTime && f.endTime.format("HH:mm") <= f.beginTime.format("HH:mm")) {
      missing.endTime = "结束时刻必须晚于开始时刻（本平台不支持跨零点占用）";
    }
    // 已经结束的时段不给提交。服务端也判这一条（normalizeBookingForm 用门户库钟判），
    // 这里挡是为了让人不必提交一次才知道改哪一栏；两边判据同形：都取**最后一场的那条结束时刻**，
    // 因为重复预约的最后一场才是它结束的地方（末日还没过完，就还有订得上的日子）。
    // 「按周」时那个末日不是截止日期、而是区间内最后一个**勾选日**（截止日期可能没被勾上）。
    if (!missing.endDate && !missing.endTime && f.endTime) {
      const lastDay = cycle === "repeat"
        ? repeatPreview(f.beginDate, f.endDate, weekdays)?.last
        : f.endDate;
      if (lastDay) {
        const endAt = lastDay.hour(f.endTime.hour()).minute(f.endTime.minute()).second(0);
        if (endAt.isBefore(dayjs())) missing.endTime = "这个时段已经过去，登记它没有意义，请改到往后的日期或时刻";
      }
    }
    setErrors(missing);
    if (Object.keys(missing).length) return null;

    const topic = String(f.topic ?? "").trim();
    return {
      // 房间编号原样传清单给的**字符串**（如 "1501"）：服务端自己 Number() 它，这里转一次
      // 就多一处"没选时是空串、转完变 0"的形态，而 0 会被当成一间不存在的房来判
      roomId: f.roomId,
      topic,
      cycle,
      // 「无」周期不下发这一栏: 服务端只在「重复」下读它，多带一个空数组只会让请求体看起来自相矛盾
      ...(cycle === "repeat" ? { weekdays } : {}),
      beginDate: f.beginDate.format("YYYY-MM-DD"),
      endDate: (cycle === "repeat" ? f.endDate : f.beginDate).format("YYYY-MM-DD"),
      beginTime: f.beginTime.format("HH:mm"),
      endTime: f.endTime.format("HH:mm"),
      joiners: picked.map((p) => p.employeeId),
      remark: String(f.remark ?? "").trim(),
    };
  };

  /** 发登记。body 是已经过校验（可能已经过预检）的那一份，成功后整窗关掉 */
  const runAdd = async (body) => {
    if (busy) return;
    setBusy(true);
    setFatal("");
    try {
      const r = await addRoomBooking(body);
      const days = Number(r?.registeredDays ?? 1) || 1;
      const skipped = Number(r?.skippedDays ?? 0) || 0;
      // 全选说「每天」、子集说「每周一、三、五」—— 后者念的是人自己勾的那几个，
      // 而 toast 是唯一一句"订完之后告诉你订了什么"的话，说成"每天"就是说了句假话
      const every = weekdayLabel(body.weekdays) || "每天";
      toast.success(skipped
        ? `已登记「${body.topic}」：订上 ${days} 天（${(r?.bookingIds ?? []).length} 条），跳过 ${skipped} 天`
        : (body.cycle === "repeat"
          ? `已登记「${body.topic}」：${days} 天，${every === "每天" ? "每天" : `每${every}`} ${body.beginTime}–${body.endTime}`
          : `已登记「${body.topic}」`));
      onSaved?.();
      onClose?.();
    } catch (e) {
      setBusy(false);
      reportFailure(e);
    }
  };

  const submit = async () => {
    if (busy) return;
    const body = buildBody();
    if (!body) return;
    setFatal("");
    // 只有「重复」且确实跨天才预检：单日那一撞直接点名就够了，弹一张只有一行的表是白多看一跳
    if (body.cycle === "repeat" && body.endDate > body.beginDate) {
      setBusy(true);
      let plan = null;
      try {
        plan = await checkRoomBookingConflicts(body);
      } catch (e) {
        setBusy(false);
        reportFailure(e);
        return;
      }
      setBusy(false);
      if (!plan?.allFree) {
        setPendingBody(body);
        setConflict(plan);
        return;
      }
    }
    await runAdd(body);
  };

  // 渲染期现算就够了: 循环上限 92 次，为它挂一层 memo 反而要多背一个依赖表
  const recurring = (f.cycle ?? "none") === "repeat";
  const pickedDow = new Set(f.weekdays ?? []);
  const preview = recurring ? repeatPreview(f.beginDate, f.endDate, f.weekdays) : null;

  return (
    <>
    <Modal
      // antd 把弹层渲染到 body 下，而 platform.css 的规则全部以 .plf 开头 ——
      // 不传这个类，弹窗里的 .fm/.field-err 会退化成裸标签（同 RoomFormModal 的注释）。
      // 选人与预检那两只是**并列的第三层弹窗**，也在 body 下，故各自带自己的 .plf
      className="plf"
      open={open}
      title="登记会议"
      width={680}
      onCancel={() => !busy && onClose?.()}
      footer={
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="muted" style={{ flex: 1, minWidth: 0, fontSize: 12, lineHeight: 1.6, textAlign: "left" }}>
            在本平台登记的会议不会同步到泛微 e-cology，只影响本页日历与「我的会议」；
            需要在全公司台账里锁房仍请到泛微办理。
          </span>
          <span className="row" style={{ gap: 8 }}>
            <Button onClick={onClose} disabled={busy}>取消</Button>
            <Button type="primary" disabled={busy} onClick={submit}>{busy ? "登记中…" : "登记"}</Button>
          </span>
        </div>
      }
    >
      <div className="fm">
        <div className="f full">
          <label>会议室 <Req /></label>
          <Select
            className="fm-ctl"
            status={errors.roomId ? "error" : undefined}
            popupClassName={POPUP_CLASS}
            popupMatchSelectWidth={false}
            showSearch
            optionFilterProp="label"
            placeholder="请选择"
            value={f.roomId || undefined}
            onChange={(v) => set("roomId", v ?? "")}
            options={roomOptions}
            optionRender={(o) => (
              <span>
                {o.data.label}
                {o.data.note ? <span className="muted" style={{ marginLeft: 8, fontSize: 11.5 }}>{o.data.note}</span> : null}
              </span>
            )}
          />
          {errors.roomId ? <span className="field-err">{errors.roomId}</span> : null}
        </div>

        <div className="f full">
          <label>会议名称 <Req /></label>
          <Input
            status={errors.topic ? "error" : undefined}
            maxLength={200}
            value={f.topic}
            onChange={(e) => set("topic", e.target.value)}
            placeholder="例如：沟槽深度异常复测结果确认"
          />
          {errors.topic ? <span className="field-err">{errors.topic}</span> : null}
        </div>

        <div className="f full">
          <label>周期</label>
          {/* 两档的差别只在"重复不重复"上，而这一栏决定了下面那栏截止日期是不是灰着的:
              没有它，想订"下周一到周五每天上午"的人会把整周五天全占下。
              用 Segmented 与页面上日/周/月视图那颗控件同款，本文件里不出现第二种分段控件 */}
          <Segmented
            options={CYCLE_OPTIONS}
            value={f.cycle ?? "none"}
            onChange={(v) => setCycle(v)}
          />
          {recurring ? (
            <div className="row wrap" style={{ marginTop: 2 }}>
              {WEEK_HEADS.map((w, i) => (
                <button
                  key={w}
                  type="button"
                  className={`chip${pickedDow.has(i) ? " on" : ""}`}
                  style={{ padding: "0 10px" }}
                  aria-pressed={pickedDow.has(i)}
                  onClick={() => toggleDow(i)}
                >周{w}
                </button>
              ))}
              {/* 三枚快捷钮不是装饰: 「工作日」是这条链路上真正的高频形状（例会极少落在周六日），
                  没有它就得点五枚 chip，而点错一枚要重新数一遍。全选/清空是同一枚 chip 的两种终态 */}
              <span className="row" style={{ marginLeft: "auto", gap: 10 }}>
                <Button type="link" size="small" style={{ padding: 0, height: "auto" }} onClick={() => setDow(ALL_DOW)}>每天</Button>
                <Button type="link" size="small" style={{ padding: 0, height: "auto" }} onClick={() => setDow(WORKDAY_DOW)}>工作日</Button>
                <Button type="link" size="small" style={{ padding: 0, height: "auto" }} onClick={() => setDow([])}>清空</Button>
              </span>
            </div>
          ) : null}
          <span className="muted" style={{ fontSize: 11.5, lineHeight: 1.6 }}>
            {recurring
              ? "重复：从起始日期到截止日期，只占上面勾中的那几个星期（含起始与截止当日）"
              : "无：只订起始日期这一天。要订「每周一三五」这类例会请选「重复」"}
          </span>
          {recurring && !pickedDow.size ? (
            // 一个都没勾时的引导。刻意不用红字: 红是本平台的"你填错了"语义，而这是刚进来的初始态，
            // 一开弹窗就一片红会让人以为表单出了问题（真没勾就提交，红字由 errors.cycle 给）
            <span className="muted" style={{ fontSize: 11.5, lineHeight: 1.6 }}>
              请先点选要在哪几个星期重复；整段每天都占就点「每天」，只占工作日就点「工作日」。
            </span>
          ) : null}
          {recurring && pickedDow.size ? (
            // 这一行是这次改动的刹车: 两个日期框看不出"周六日会不会被占下"、也看不出"一共占几天"，
            // 等到日历上多出来再想退就得整段取消重登。共 N 天这个数与服务端登记同口径（区间 ∩ 勾选）
            <span style={{ fontSize: 11.5, lineHeight: 1.6, color: !preview || preview.total ? "var(--t2)" : "var(--red)" }}>
              {!preview
                ? "选好起始与截止日期后，这里会告诉你一共占几天"
                : preview.total
                  ? `已勾 ${pickedDow.size} 个星期 · 共占 ${preview.total} 天 · 首场 ${previewDay(preview.first)} · 至 ${previewDay(preview.last)}`
                    + (preview.weekend ? `（含周末 ${preview.weekend} 天）` : "")
                  : "勾选的星期在这段区间里一天都没有，请改日期或补勾星期几"}
            </span>
          ) : null}
          {errors.cycle ? <span className="field-err">{errors.cycle}</span> : null}
        </div>

        <div className="f">
          <label>起始日期 <Req /></label>
          <DatePicker
            className="fm-ctl"
            status={errors.beginDate ? "error" : undefined}
            popupClassName={POPUP_CLASS}
            allowClear={false}
            format="YYYY-MM-DD"
            placeholder="选择日期"
            value={f.beginDate}
            disabledDate={(d) => d.isBefore(dayjs(), "day")}
            onChange={(d) => d && setBegin(d)}
          />
          {errors.beginDate ? <span className="field-err">{errors.beginDate}</span> : null}
        </div>

        <div className="f">
          <label>截止日期 {recurring ? <Req /> : null}</label>
          <DatePicker
            className="fm-ctl"
            status={errors.endDate ? "error" : undefined}
            popupClassName={POPUP_CLASS}
            allowClear={false}
            format="YYYY-MM-DD"
            placeholder={recurring ? "选择日期" : "同起始日期"}
            value={f.endDate}
            disabled={!recurring}
            disabledDate={(d) => d.isBefore(dayjs(), "day") || (f.beginDate ? d.isBefore(f.beginDate, "day") : false)}
            onChange={(d) => d && set("endDate", d)}
          />
          {errors.endDate ? <span className="field-err">{errors.endDate}</span> : null}
        </div>

        <div className="f">
          <label>开始时刻 <Req /></label>
          <TimePicker
            className="fm-ctl"
            status={errors.beginTime ? "error" : undefined}
            popupClassName={POPUP_CLASS}
            format="HH:mm"
            minuteStep={30}
            allowClear={false}
            placeholder="选择时刻"
            value={f.beginTime}
            onChange={(v) => set("beginTime", v)}
          />
          {errors.beginTime ? <span className="field-err">{errors.beginTime}</span> : null}
        </div>

        <div className="f">
          <label>结束时刻 <Req /></label>
          <TimePicker
            className="fm-ctl"
            status={errors.endTime ? "error" : undefined}
            popupClassName={POPUP_CLASS}
            format="HH:mm"
            minuteStep={30}
            allowClear={false}
            placeholder="选择时刻"
            value={f.endTime}
            onChange={(v) => set("endTime", v)}
          />
          {errors.endTime ? <span className="field-err">{errors.endTime}</span> : null}
        </div>

        <div className="f full">
          <label>与会人员<span className="muted" style={{ fontWeight: 400 }}>（可留空，最多 {MAX_JOINERS} 人）</span></label>
          {/* 只读输入框 + 点击开选人弹窗（形态照门户侧的「选择参与人」）。
              不再内嵌两列列表: 这张表单本身已有七栏，再塞一块定高的树 + 名单会把备注与提交按钮
              顶到看不见的位置，而选人弹窗自己的宽度才够那两列舒展。
              显示的是姓名顿号串，真正提交的是 picked 里那些**工号**（姓名只是给人看的快照）。 */}
          <Input
            readOnly
            status={errors.joiners ? "error" : undefined}
            style={{ cursor: "pointer" }}
            placeholder="点击选择，可按部门批量选人"
            suffix={<span className="muted" style={{ fontSize: 11.5 }}>选择…</span>}
            value={picked.map((p) => p.name).join("、")}
            onClick={() => setPickerOpen(true)}
          />
          {/* 选了谁摊在框下面（不只藏在输入框那一行顿号串里）：框宽有限，七个人以上就被截断，
              人得悬停才知道自己选满了没有。这里一枚一枚摆出来，带 × 就地摘人 ——
              不必为去掉一个人再开一趟选人弹窗。样式复用选人器那套 .inv-chip（同一形态只有一份 CSS），
              只把它的左右内边距收掉，好与上面的输入框对齐。 */}
          {!!picked.length && (
            <div className="inv-picked in-field">
              {picked.map((p) => (
                <span key={p.key} className="inv-chip" title={p.deptName ? `${p.name}（${p.deptName}）` : p.name}>
                  {p.name}
                  <button type="button" aria-label={`移除 ${p.name}`} onClick={() => setPicked((x) => x.filter((y) => y.key !== p.key))}>×</button>
                </span>
              ))}
            </div>
          )}
          {!!picked.length && (
            <span className="muted" style={{ fontSize: 11.5 }}>
              已选 {picked.length} 人
              <Button type="link" size="small" style={{ padding: 0, marginLeft: 6, height: "auto" }} onClick={() => setPicked([])}>清空</Button>
            </span>
          )}
          {errors.joiners ? <span className="field-err">{errors.joiners}</span> : null}
        </div>

        <div className="f full">
          <label>备注（可留空）</label>
          <TextArea
            rows={2}
            maxLength={500}
            value={f.remark}
            onChange={(e) => set("remark", e.target.value)}
            placeholder="设备需求、到场安排等"
          />
          {errors.remark ? <span className="field-err">{errors.remark}</span> : null}
        </div>
      </div>

      {fatal ? (
        // 通栏那条只装"改哪一栏都没用"的话（门户库不可达、两人同时登记同一格）
        <div className="note note-warn" style={{ marginTop: 12 }} role="alert">{fatal}</div>
      ) : null}
    </Modal>

    <OrgPickerDialog
      open={pickerOpen}
      title="选择与会人员"
      picked={picked}
      max={MAX_JOINERS}
      onNotice={(msg) => toast.info(msg)}
      onConfirm={(next) => {
        setPicked(next);
        // 名单一改动就把那一栏的红字清掉: 留着"以下人员没有工号"而人已经被换掉，是拿旧账说新事
        setErrors((e) => (e.joiners ? { ...e, joiners: undefined } : e));
        setPickerOpen(false);
      }}
      onClose={() => setPickerOpen(false)}
    />

    <BookingConflictDialog
      plan={conflict}
      topic={pendingBody?.topic}
      onClose={() => { setConflict(null); setPendingBody(null); }}
      onConfirm={() => {
        const body = pendingBody ? { ...pendingBody, skipOccupied: true } : null;
        setConflict(null);
        setPendingBody(null);
        if (body) runAdd(body);
      }}
    />
    </>
  );
}

/** 必填星号。.nm-req 挂在 .nm-card 之下（发起会议页私有），弹窗里选不到，故就地给一个同色同形的 */
function Req() {
  return <i style={{ color: "var(--red)", fontStyle: "normal" }}>*</i>;
}

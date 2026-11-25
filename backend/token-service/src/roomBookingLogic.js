// 会议室预约镜像的取数后处理(区间校验、跨天按日拆段、字段折算) —— **纯函数, 不碰数据库**。
//
// 判据出自 silan-public-page 的 project/meeting 下 EcologyBookingServiceImpl.java —— 该文件与那仓
// 的两条读接口、两份 Mapper XML 已一并摘除(2026-11-24)，这个路径因此是**历史出处**。本文件是那
// 次移植的产物，连同 roomBookingStore.js 一起构成这套判据在生态里的唯一存放处: 不存在「另一侧要
// 同步改」的对象(台账写侧同理，见 roomBookingStore.js 的文件头)。当初之所以不复用一个进程: 直连
// 门户库后取数发生在 Node 里，而那条 Java 链路那时还要服务门户自己的统一资源台账页。
//
// 为什么把这一层从 store 里分出来: 这三段判定(区间校验 / 按日拆段 / 字段折算)是纯文本与算术,
// 分出来就能在无库、无网络的情况下用几条手写预约行断言它, 而不必连上真库造数据 ——
// 造出来的库内数据每次跑都不一样, 断言也就跟着不稳。
//
// 数据形态的前提(照抄源实现的类注释): 泛微把循环预约的**每一次召开**都另落成独立单行,
// 故镜像表里不存在「一行代表一串日程」的形态, 本文件因此不做循环展开, 只处理跨天预约的按日裁剪。
//
// ⚠ 与 audio-gateway 的持久化层刻意的不同: 那边「永不 reject、降级返回安全默认值」是对的
//   (持久化故障不该打断实时字幕), 这边不行 —— 见 roomBookingStore.js 文件头的同一节说明。

/** 日期格式: 接口入参与镜像表 begin_date / end_date 的输出串同构 */
const DATE_PATTERN = "yyyy-MM-dd";

/** 区间天数含首尾两日的补正值 */
const SPAN_INCLUSIVE_FIX = 1;

/**
 * 单次查询允许的区间天数上限。
 * 展开在内存完成、不能交分页截断, 不限区间等于允许一次请求把镜像表全表拉进内存;
 * 月视图连头尾补白最多 42 天, 留足余量。
 */
export const MAX_RANGE_DAYS = 92;

/** 单条预约允许展开出的日条目上限: 防住源侧把截止日期误录成很远年份时一条记录刷爆整月格子 */
const MAX_OCCURRENCES_PER_ROW = 400;

/**
 * 单次查询允许读回的预约行上限。给「区间不超过 92 天」那道判断兜住实现层:
 * 万一同步脚本把滚动窗口放到两年以上, 请求仍不会一次性把十几万行进内存。
 */
export const QUERY_ROW_LIMIT = 30000;

/** 一天的分钟数(日段右边界, 页面按左闭右开处理, 故 1440 是合法取值) */
const MINUTES_OF_DAY = 24 * 60;
const MINUTES_OF_HOUR = 60;
const HOURS_OF_DAY = 24;

/** 占用时段的有效下界: 结束时刻等于起始时刻即零时长, 日历上画不出也无意义 */
const MIN_SEGMENT_MINUTES = 1;

/** 预约周期原文: 镜像表内的行全部已是单次 occurrence, 故恒为该值 */
const CYCLE_SINGLE = "无";

/** 与本人的关系: 这场会由本人登记 / 本人只在与会名单里 / 本条链路不按人取数 */
const RELATION_BOOKER = "登记人";
const RELATION_JOINER = "参与人";
const RELATION_NONE = "";

/** 日志里的场景名: 同一套取数与拆段代码服务两个页面, 不带场景名时, 一条「丢弃预约记录」的警告
 *  看不出是日历页少画了一格还是我的会议少了一条 */
export const SCENE_CALENDAR = "预约日历";
export const SCENE_MINE = "我的会议";

/**
 * 业务拒绝(参数不合规、区间超限)。路由层据此回 400 + 本条 message。
 *
 * 移植源 Java 用 ServiceException, 经全局异常处理器编成 code 500 + msg, 再由当时的代理层映射成
 * 400; 直连后这两跳都没了, 但仍要保持**同一句中文原因**——表单错误提示与日历页的失败卡直接显示
 * 这句话, 措辞变了就是改了对外契约。那四条文案与移植源逐字一致, 源已摘除, 这里的文本即唯一版本。
 */
export class RoomBookingParamError extends Error {
  constructor(message) {
    super(message);
    this.name = "RoomBookingParamError";
    this.status = 400;
  }
}

// ---------------------------------------------------------------------------
// 日期工具: 一律按「纪元日序号 + 年月日三元组」算, 不用 Date
// ---------------------------------------------------------------------------
// 用 Date 会把进程时区卷进来: `new Date("2026-01-05")` 按 UTC 解析, 而
// `new Date(2026, 0, 5)` 按本地时区解析, 两者相差八小时(本服务跑在 UTC 容器里、
// 开发者机器在 +08), 于是「跨天预约摊到哪天」会随部署位置变。日期本来就是不带时区的
// 日历概念, 这里就用不带时区的整数算术表达它。

const MS_PER_DAY = 86_400_000;
const EPOCH_UTC_DAYS = Date.UTC(1970, 0, 1) / MS_PER_DAY;

/** 该年该月(1..12)的天数; m=2 时按闰年判 */
function daysInMonth(y, m) {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

/** 年月日 -> 纪元日序号(负数年也成立; 本表只会出现 1970 之后) */
function toEpochDays(y, m, d) {
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY) - EPOCH_UTC_DAYS;
}

/** 纪元日序号 -> { y, m, d }(UTC 分量拆回日历字段) */
function fromEpochDays(n) {
  const dt = new Date((n + EPOCH_UTC_DAYS) * MS_PER_DAY);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

/** 补零成 yyyy-MM-dd */
function formatDate({ y, m, d }) {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * 解析 yyyy-MM-dd 定宽串为日历三元组; 不合规返回 null。
 *
 * 照 DateTimeFormatter.ofPattern("yyyy-MM-dd") 的三条行为:
 * 1) 定宽: 月与日必须各占两位, 故 2026-1-5 这类非补零写法解析失败(与 Java 一致);
 * 2) 月落在 1..12、日落在 1..31 之外解析失败;
 * 3) **SMART 解析档**: 月份内不存在的日子不报错, 夹到该月最后一天(2026-02-30 -> 2026-02-28)。
 *    Java 端 LocalDate.parse 默认就是这一档, 这里跟着它而不是自行改成拒绝——
 *    读侧的日期来自 SQL 的 CONVERT(char(10), ..., 23), 恒为真实日期, 这条分支只在
 *    「有人手打了一个不存在的日期当查询区间」时走到, 两种表现都可接受, 但**两边必须一样**。
 */
function parseDateStrict(text) {
  const s = String(text ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  let d = Number(m[3]);
  if (mo < 1 || mo > 12) return null;
  if (d < 1 || d > 31) return null;
  const last = daysInMonth(y, mo);
  if (d > last) d = last;
  return { y, m: mo, d };
}

/** 含首尾的区间天数 */
function spanDays(beginDays, endDays) {
  return endDays - beginDays + SPAN_INCLUSIVE_FIX;
}

/**
 * 校验并归一查询区间: 两个日期必须成形、起止先后正确、跨度不超上限。
 *
 * @param {string} from 起始日期原文(含当日)
 * @param {string} to 截止日期原文(含当日)
 * @param {{warn?: (msg: string, ...args: unknown[]) => void}} [log]
 * @returns {{beginDays:number, endDays:number, fromDate:string, toDate:string, spanDays:number}}
 * @throws {RoomBookingParamError} 为空、格式非法、起始晚于截止、跨度超限
 */
export function normalizeRange(from, to, log = {}) {
  const warn = log.warn ?? (() => {});
  const pick = (raw, label) => {
    const value = String(raw ?? "").trim();
    if (!value) {
      warn("预约查询区间被拒绝: 字段:{}, 取值:为空, 缘由:必填", label);
      throw new RoomBookingParamError(`${label}不能为空`);
    }
    const parsed = parseDateStrict(value);
    if (!parsed) {
      warn("预约查询区间被拒绝: 字段:{}, 取值:{}, 缘由:格式必须为 {}", label, value, DATE_PATTERN);
      throw new RoomBookingParamError(`${label}格式必须为 ${DATE_PATTERN}`);
    }
    return parsed;
  };
  const begin = pick(from, "起始日期");
  const end = pick(to, "截止日期");
  const beginDays = toEpochDays(begin.y, begin.m, begin.d);
  const endDays = toEpochDays(end.y, end.m, end.d);
  if (beginDays > endDays) {
    warn("预约查询区间被拒绝: 起始日期:{}, 截止日期:{}, 缘由:起始晚于截止", from, to);
    throw new RoomBookingParamError("起始日期不能晚于截止日期");
  }
  const days = spanDays(beginDays, endDays);
  if (days > MAX_RANGE_DAYS) {
    warn("预约查询区间被拒绝: 起始日期:{}, 截止日期:{}, 区间天数:{}, 上限:{}", from, to, days, MAX_RANGE_DAYS);
    throw new RoomBookingParamError(`查询区间跨度不得超过 ${MAX_RANGE_DAYS} 天`);
  }
  // 下发给 SQL 的是**解析后重排**的补零串, 不是入参原文: 入参与日期列比较时要保证两侧同形态,
  // 否则哪天改成拿日期列做字符串比较, 区间判据会静默退化成字典序。
  return { beginDays, endDays, fromDate: formatDate(begin), toDate: formatDate(end), spanDays: days };
}

/**
 * 把门户账号上的泛微人员编号原文转成查询用的整数。
 *
 * 必须在递到 SQL 前转成整数: 拿字符串参数与整数列比较时, SQL Server 会把整数列整体转成数值
 * 再比, person_id 上的索引随之失效, 退化成整表扫。
 *
 * @param {string|number|null|undefined} oaId 编号原文
 * @param {{warn?: (msg: string, ...args: unknown[]) => void}} [log]
 * @returns {number|null} 人员编号; 原文为空、非数字或越界时返回 null, 由调用方按「无法归户」处理
 */
export function parsePersonId(oaId, log = {}) {
  const warn = log.warn ?? (() => {});
  const value = String(oaId ?? "").trim();
  if (!value) return null;
  // Java 的 Integer.valueOf 还会接受超出 int 的写法并抛异常, 那一支同样归到「无法归户」;
  // 表上那一列是 int, 真出现五位以上的编号只会是账号数据错了, 归到同一档不会漏放。
  if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    warn("门户账号的人员编号不是数字、无法归户: 人员编号原文:{}", value);
    return null;
  }
  return Number(value);
}

// ---------------------------------------------------------------------------
// 预约行 -> 日条目
// ---------------------------------------------------------------------------

/**
 * 解析预约行的时刻列(镜像表的 begin_time / end_time, 同步时已归一成 HH:mm 定宽串)。
 *
 * 按冒号拆两段而不是严格解析时间类型: 源侧该列本来就是自由文本, 拆两段取时分能把
 * 「22:00」这类值照常读出来, 而任何一个字符不合形态就整条丢弃该记录 —— 一次脏数据
 * 不该打断整页日历。分量的取法照 Integer.parseInt: 只收可选符号加一串 ASCII 数字,
 * "9abc" 这种半截数字在 Java 侧是解析失败, 不能被 Number.parseInt 的宽容读成 9。
 *
 * @returns {number|null} 自当日 00:00 起算的分钟数; 非法或越界返回 null
 */
function parseTimeToMinutes(text, row, label, warn) {
  const value = String(text ?? "").trim();
  const parts = value.split(":");
  const fail = () => {
    warn("预约时刻解析失败: 预约编号:{}, 主题:{}, 字段:{}, 取值:{}", row.oaBookingId, row.topic, label, value);
    return null;
  };
  if (parts.length !== 2) return fail();
  const seg = (s) => (/^[+-]?\d+$/.test(s.trim()) ? Number(s.trim()) : null);
  const hour = seg(parts[0]);
  const minute = seg(parts[1]);
  if (hour === null || minute === null) return fail();
  if (hour < 0 || hour >= HOURS_OF_DAY || minute < 0 || minute >= MINUTES_OF_HOUR) {
    warn("预约时刻越界: 预约编号:{}, 主题:{}, 字段:{}, 取值:{}", row.oaBookingId, row.topic, label, value);
    return null;
  }
  return hour * MINUTES_OF_HOUR + minute;
}

/** 解析预约行的日期列(已由 SQL 侧格式化成 yyyy-MM-dd 定宽串); 不合形态返回 null */
function parseRowDate(text, row, label, warn) {
  const value = String(text ?? "").trim();
  if (!value) {
    warn("预约行字段为空: 预约编号:{}, 主题:{}, 字段:{}", row.oaBookingId, row.topic, label);
    return null;
  }
  const parsed = parseDateStrict(value);
  if (!parsed) {
    warn("预约行字段格式非法: 预约编号:{}, 主题:{}, 字段:{}, 取值:{}", row.oaBookingId, row.topic, label, value);
    return null;
  }
  return toEpochDays(parsed.y, parsed.m, parsed.d);
}

/** 计算一条预约在某一天的占用时段; 当日时段无效返回 null */
function dayRange(row, day, startDate, endDate, startMin, endMin, warn) {
  const firstDay = day === startDate;
  const lastDay = day === endDate;
  let segStart;
  let segEnd;
  if (firstDay && lastDay) {
    segStart = startMin;
    segEnd = endMin;
  } else if (firstDay) {
    // 首日只从登记起始时刻算起到当日 24:00(左闭右开, 故取 1440)
    segStart = startMin;
    segEnd = MINUTES_OF_DAY;
  } else if (lastDay) {
    segStart = 0;
    segEnd = endMin;
  } else {
    segStart = 0;
    segEnd = MINUTES_OF_DAY;
  }
  if (segEnd - segStart < MIN_SEGMENT_MINUTES) {
    warn("日条目时段无效已丢弃: 预约编号:{}, 主题:{}, 归属日期:{}, 起始分钟:{}, 结束分钟:{}",
      row.oaBookingId, row.topic, formatDate(fromEpochDays(day)), segStart, segEnd);
    return null;
  }
  return [segStart, segEnd];
}

/** 把 Mapper 聚合出的与会人姓名串拆成清单(逐项去空白、丢空项) */
function splitNames(text) {
  const value = String(text ?? "").trim();
  if (!value) return [];
  return value.split(",").map((s) => s.trim()).filter(Boolean);
}

/** 判当前登录人与这场会的关系; personId 为 null 表示本条链路不按人取数 */
function relationOf(personId, createrId) {
  if (personId === null || personId === undefined) return RELATION_NONE;
  return personId === createrId ? RELATION_BOOKER : RELATION_JOINER;
}

/** 把关联流程编号折成展示值; null 与 0 都是「未走流程、直接登记」的两种写法 */
function requestNoOf(requestId) {
  if (requestId === null || requestId === undefined || Number(requestId) === 0) return "";
  return String(requestId);
}

/**
 * 把一条预约行展开成它在查询区间内占据的日条目。
 *
 * 起止日期都夹到查询区间上——区间外的日子不该因为一条长预约而被读出来, 否则月视图首尾会多画几天。
 * 达到 MAX_OCCURRENCES_PER_ROW 即停止追加(源实现是 for 循环的守卫条件, 不额外记警告)。
 */
function expandRow(row, beginDays, endDays, personId, warn) {
  const occurrences = [];
  const startDate = parseRowDate(row.beginDate, row, "起始日期", warn);
  const endDate = parseRowDate(row.endDate, row, "截止日期", warn);
  const startMin = parseTimeToMinutes(row.beginTime, row, "起始时刻", warn);
  const endMin = parseTimeToMinutes(row.endTime, row, "结束时刻", warn);
  if (startDate === null || endDate === null || startMin === null || endMin === null) {
    // 各字段的解析失败已分别记过 warn, 此处只负责丢弃整条记录
    return occurrences;
  }
  if (endDate < startDate) {
    warn("丢弃截止日期早于起始日期的预约记录: 预约编号:{}, 主题:{}, 起始日期:{}, 截止日期:{}",
      row.oaBookingId, row.topic, startDate, endDate);
    return occurrences;
  }
  const windowStart = Math.max(startDate, beginDays);
  const windowEnd = Math.min(endDate, endDays);
  for (let day = windowStart; day <= windowEnd && occurrences.length < MAX_OCCURRENCES_PER_ROW; day++) {
    const daily = dayRange(row, day, startDate, endDate, startMin, endMin, warn);
    if (!daily) continue;
    occurrences.push({
      // 键序沿用移植源 MeetingOccurrenceVo 的声明序(该 VO 已随对侧实现摘除, 这里的顺序即唯一版本);
      // 保持原序是为了当初能与两路响应逐字段肉眼对拍
      id: row.oaBookingId ?? null,
      // 房间编号必须是数字**字符串**形态("1501" 而非 1501): 日历按 `条目.deviceId === 清单.id`
      // 成组, 两侧同为文本才组得上, 一侧是数字就一张空表。
      deviceId: row.oaRoomId === null || row.oaRoomId === undefined ? "" : String(row.oaRoomId),
      deviceName: String(row.roomName ?? "").trim(),
      location: String(row.areaName ?? "").trim(),
      title: String(row.topic ?? "").trim(),
      date: formatDate(fromEpochDays(day)),
      startMin: daily[0],
      endMin: daily[1],
      booker: String(row.bookerName ?? "").trim(),
      // 镜像表没有「使用人」这一列的来源, 恒为空数组(空集合渲染成不显示该项, 空串会渲染成一个空白人名)
      users: [],
      joiners: splitNames(row.memberNames),
      remark: "",
      cycle: CYCLE_SINGLE,
      relation: relationOf(personId, row.createrId),
      memberCount: row.memberCount ?? null,
      requestNo: requestNoOf(row.requestId),
    });
  }
  return occurrences;
}

/**
 * 把取回的预约行统一展开成日条目, 并收口两条链路共用的三段日志。
 *
 * 空结果、达上限截断、脏行丢弃三种情形都在此处判一次: 两条链路各自实现时, 「行数上限已触达」
 * 这类只在一条链路上记的警告, 等真出问题时恰好是最缺的那条线索。
 *
 * @param {string} scene SCENE_CALENDAR / SCENE_MINE
 * @param {Array<Record<string, unknown>>|null} rows 取回的预约行
 * @param {{beginDays:number,endDays:number,fromDate:string,toDate:string}} range normalizeRange 的产物
 * @param {number|null} personId 当前登录人的泛微人员编号; 预约日历那条链路没有「我」, 传 null
 * @param {{info?:Function,warn?:Function}} [log]
 * @returns {Array<Record<string, unknown>>} 按归属日期与起始时刻升序
 */
export function buildOccurrences(scene, rows, range, personId, log = {}) {
  const info = log.info ?? (() => {});
  const warn = log.warn ?? (() => {});
  if (!Array.isArray(rows) || rows.length === 0) {
    info("{}查询完成: 起始日期:{}, 截止日期:{}, 原始行数:0, 日条目数:0", scene, range.fromDate, range.toDate);
    return [];
  }
  if (rows.length >= QUERY_ROW_LIMIT) {
    warn("{}取数已达行数上限并按上限截断: 起始日期:{}, 截止日期:{}, 上限:{}",
      scene, range.fromDate, range.toDate, QUERY_ROW_LIMIT);
  }
  const occurrences = [];
  let dropped = 0;
  for (const row of rows) {
    const expanded = expandRow(row, range.beginDays, range.endDays, personId, warn);
    if (expanded.length === 0) {
      dropped++;
      continue;
    }
    occurrences.push(...expanded);
  }
  occurrences.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.startMin - b.startMin));
  info("{}查询完成: 起始日期:{}, 截止日期:{}, 原始行数:{}, 日条目数:{}, 丢弃行数:{}",
    scene, range.fromDate, range.toDate, rows.length, occurrences.length, dropped);
  return occurrences;
}

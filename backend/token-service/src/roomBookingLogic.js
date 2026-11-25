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

/**
 * 日条目上的周期原文。镜像行恒为「无」; 本侧登记的行按 repeat_type 折算(判据见 recurrenceOf)。
 * 页面拿它做两件事: 详情里那一行写「按天 · 每一天都是这一段」，以及逐日段与整段取消的措辞差别。
 * 「按周」= 只占区间内勾选的那几个星期。7 个全选时不另起一个词、仍叫「按天」—— 那本就是同一件事，
 * 而且 v2.35.0 以来库里那批 repeat_type=1 的老行与今天全选登记出来的行因此在页面上同形。
 */
const CYCLE_SINGLE = "无";
const CYCLE_DAILY_TEXT = "按天";
const CYCLE_WEEKLY_TEXT = "按周";

/**
 * 「登记会议」表单的周期取值(前端分段控件直接送这些串)。
 * - 'none'   就订起始日期那一天(截止日期收口成同值)
 * - 'repeat' 区间内只占勾选的那几个星期，星期集合由 weekdays 给
 * - 'daily'  v2.35.0/v2.36.0 那两版前端送的「按天」，等价于 'repeat' + 全选。留着是因为前端是静态包、
 *            后端是容器，两者不会在同一瞬间换掉; 新前端不再送它，但服务端必须还认得它。
 * 镜像表没有 cycle_type 那一列，本侧行的周期落在泛微搬来的 repeat_type 上，含义见下面 REPEAT_* 三条。
 */
export const CYCLE_NONE = "none";
export const CYCLE_REPEAT = "repeat";
export const CYCLE_DAILY = "daily";

/**
 * 星期下标: 0 = 周一 … 6 = 周日，共 DOW_COUNT 个。
 * 以周一开头是刻意的 —— 与前端表头 WEEK_HEADS(["一"…"日"]，见 roomBookingShared.jsx)逐位同序，
 * 两边共用一个下标，不必各留一张换算表、也不必在"周"与数字之间来回翻译一遍。
 */
export const DOW_COUNT = 7;
/** 周一与周五的下标: 「工作日」那枚快捷钮的勾选集合就是这两个数张成的闭区间 */
export const DOW_FIRST = 0;
export const DOW_LAST_WORKDAY = 4;

/** repeat_type 在**本侧负号行**上的取值: 0 = 无(单次，跨天即连续占用，与镜像行同一解释) */
export const REPEAT_NONE = 0;
/** repeat_type 在**本侧负号行**上的取值: 1 = 每天(区间内每一天各占同一时段，即 7 个星期全选) */
export const REPEAT_DAILY = 1;
/** repeat_type 的"低 7 位是星期掩码"标记位。另占一位而不复用 1，是为了让老行的 1 继续是"每天" */
export const REPEAT_MARKER = 128;
/** repeat_type 低 7 位的星期掩码: bit0 = 周一 … bit6 = 周日 */
export const REPEAT_WEEKDAY_BITS = 127;

/** 全部星期(按 0..6 升序)。冻起来是为了能当默认值到处递: 展开结果会原样下发给页面 */
const ALL_DOW = Object.freeze(Array.from({ length: DOW_COUNT }, (_, i) => i));

/** 会议名称与备注的落库上限(镜像表 topic 是 nvarchar(1000)、remark 是 nvarchar(500)，名称收得比列更紧、备注与列同宽) */
const TOPIC_MAX = 200;
const REMARK_MAX = 500;

/** 与会人上限: 与选人器 max、数据访问层的绑定参数上限同一个数, 三处不一致时页面上能选满、服务端却说太多 */
export const MAX_JOINERS = 50;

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

/**
 * 纪元日序号 -> 星期下标(0 = 周一 … 6 = 周日)。
 *
 * 锚点: 1970-01-01(序号 0)是**周四**，即下标 3，故偏移 +3。纯模运算、不碰 Date，与上面那套日期
 * 工具同一口径 —— 进程时区不参与进来，容器跑 UTC、开发机跑 +08 也得到同一个星期，
 * 否则"每周一"这种预约会随部署位置整体挪一天(与本文件开头那段不用 Date 的理由是同一条)。
 * 负数序号取不出来的话公式就没有"1970 年之前的历史预约"这一说，故照旧加一道 % 修正。
 */
export function weekdayIndex(days) {
  return ((days + 3) % DOW_COUNT + DOW_COUNT) % DOW_COUNT;
}

/** 星期掩码 -> 升序下标清单 */
function weekdaysOfMask(mask) {
  const out = [];
  for (let i = 0; i < DOW_COUNT; i++) if ((mask & (1 << i)) !== 0) out.push(i);
  return out;
}

/** 升序下标清单 -> 星期掩码 */
function maskOfWeekdays(list) {
  let mask = 0;
  for (const d of list ?? []) mask |= 1 << d;
  return mask;
}

/**
 * 区间内**最后一个真正被占的日期**，'YYYY-MM-DD'; 区间里一个勾选日都没有时返回 null。
 *
 * 两个消费方都要它: 登记校验拿它判"这条预约的最后一场是不是已经过去了"(按周时截止日期可能
 * 是个没勾选的周日，拿它判会把还能订的会拦掉)，以及判"勾选的星期在这段区间里一天都没有"
 * (那会落出一条日历上不画、名单里也找不到的隐形行)。
 * 区间上限 92 天(MAX_RANGE_DAYS)，倒着找到一个就返回，不必正向数完。
 */
function lastOccurrenceDate(beginDays, endDays, weekdays) {
  if (!weekdays?.length) return null;
  const set = new Set(weekdays);
  for (let n = endDays; n >= beginDays; n--) {
    if (set.has(weekdayIndex(n))) return formatDate(fromEpochDays(n));
  }
  return null;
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

/** 按天周期的行在某一天占据的时段: 区间内每天都同一段，不做首末日的整日摊平 */
function daySlot(row, day, startMin, endMin, warn) {
  if (endMin - startMin < MIN_SEGMENT_MINUTES) {
    warn("按天预约的时段无效已丢弃: 预约编号:{}, 主题:{}, 归属日期:{}, 起始分钟:{}, 结束分钟:{}",
      row.oaBookingId, row.topic, formatDate(fromEpochDays(day)), startMin, endMin);
    return null;
  }
  return [startMin, endMin];
}

/**
 * 这条行按什么周期铺开: `{ kind: "none" | "daily" | "weekly", weekdays: number[] }`。
 *
 * 判据必须同时看两样，缺一不可:
 * - repeat_type 是泛微搬来的镜像列(实测在册行恒为 0)。本平台只在**自己登记的负号行**上给它
 *   0=无 / 1=每天 / 128|星期掩码 这三档含义; 镜像行永远按连续占用解释 —— 哪天泛微搬来一个
 *   repeat_type 非 0 的行，那是源侧另一套重复语义，本平台照自己的口径铺成"每天同一时段"或
 *   "只占某几个星期"就是凭空多出或凭空少掉几十格占用，而这种错在日历上看起来完全正常，
 *   只有跟泛微对台账时才暴露。落库值由 normalizeBookingForm 编，读侧这一处是唯一解码口。
 * - oaBookingId 为 null 是 bookingRowForExpansion 造的"待登记虚拟行"，同属本侧，要跟着生效，
 *   否则冲突预检按连续占用铺、登记完日历按周期铺，两次展开不同源。
 * 认不出来的值一律回 none(按连续占用摊平): 与本侧行没编过码时的历史表现一致，
 * 宁可多占也不能凭空少占 —— 少占会让人以为那天空着，是把房放给别人的错。
 */
export function recurrenceOf(row) {
  const none = { kind: "none", weekdays: [] };
  const rt = Number(row?.repeatType);
  if (!Number.isInteger(rt) || rt <= REPEAT_NONE) return none;
  const id = row?.oaBookingId;
  if (!(id === null || id === undefined || Number(id) < 0)) return none;
  if (rt === REPEAT_DAILY) return { kind: "daily", weekdays: [...ALL_DOW] };
  if ((rt & REPEAT_MARKER) === REPEAT_MARKER) {
    const weekdays = weekdaysOfMask(rt & REPEAT_WEEKDAY_BITS);
    if (weekdays.length) return { kind: "weekly", weekdays };
  }
  return none;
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
  const rec = recurrenceOf(row);
  const sameSlotEveryDay = rec.kind !== "none";
  const picked = new Set(rec.weekdays);
  for (let day = windowStart; day <= windowEnd && occurrences.length < MAX_OCCURRENCES_PER_ROW; day++) {
    // 按周重复的行在没勾选的那个星期里根本不出现(跳过而不是铺一段零时长): 这份日条目是日历、
    // 冲突预检、跳天登记三处共用的唯一口径，这里少跳一天就是替人多占一天
    if (rec.kind === "weekly" && !picked.has(weekdayIndex(day))) continue;
    const seg = sameSlotEveryDay
      ? daySlot(row, day, startMin, endMin, warn)
      : dayRange(row, day, startDate, endDate, startMin, endMin, warn);
    if (!seg) continue;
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
      startMin: seg[0],
      endMin: seg[1],
      booker: String(row.bookerName ?? "").trim(),
      // 镜像表没有「使用人」这一列的来源, 恒为空数组(空集合渲染成不显示该项, 空串会渲染成一个空白人名)
      users: [],
      joiners: splitNames(row.memberNames),
      remark: "",
      cycle: rec.kind === "none" ? CYCLE_SINGLE : rec.kind === "daily" ? CYCLE_DAILY_TEXT : CYCLE_WEEKLY_TEXT,
      // 勾选的星期只在「按周」时下发(页面靠它把"每周一、三、五"这句话说全)。
      // 「每天」给空数组而不是给 0..6: 那一档的意思就是全占，页面上不该出现一串七个"周X"；
      // 用空数组而不是 null 是为了让消费方一律 .map() 就完事，不必每处判一次
      weekdays: rec.kind === "weekly" ? rec.weekdays : [],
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

// ---------------------------------------------------------------------------
// 登记会议(写侧)的表单归一与占用判定
// ---------------------------------------------------------------------------

/**
 * 校验并归一「登记会议」表单。
 *
 * 身份类字段(登记人编号与姓名)一律由调用方从门户会话取，不接受请求传参 —— 表单里若能带
 * createrId，就等于开出一条"以别人的名义登记会议"的通道，而登记人正是取消动作的唯一凭据。
 *
 * 周期有「无」与「重复」两档(后者由勾选的星期几决定落在哪几天)，落库都是**一条行**，
 * 差别只在读侧怎么把它铺成日条目(判据见 recurrenceOf):
 * - 「重复」= 区间内**勾选了的那些星期**各占 begin_time~end_time 那一段，这是页面上
 *   "每周一、三、五上午例会"要的形态。7 个全选就是原来的「按天」，落库也仍写 1，新旧行同形。
 *   一次登记仍只发一个请求、只落一行(取消才是一键取消整段)，不逐个星期循环写 N 条。
 * - 「无」= 单日一次。表单上截止日期随它锁死成同一天，但**读侧**遇到起止日期不等的「无」行仍按
 *   连续占用摊平(首日到 24:00、中间整日、日到结束时刻为止) —— 泛微搬来的行就是这种形态，
 *   镜像行的 repeat_type 恒为 0，本平台不改写它的解释方式。
 * 撞占用时可以先预检再跳天登记(判据见 planFreeDays)，那时一次登记才会落成多行，每段一行。
 *
 * @param {Record<string, unknown>} raw 请求体
 * @param {{personId:number, bookerName:string, selfEmployeeId?:string, log?:object}} ctx
 *        本人泛微人员编号、显示名与本人工号(名单里出现本人时按工号剔除 —— 入参是工号，不是编号)
 * @returns {{roomId:number,topic:string,cycle:string,weekdays:number[],repeatType:number,
 *            beginDate:string,endDate:string,beginTime:string,endTime:string,
 *            startMin:number,endMin:number,remark:string,
 *            bookerName:string,createrId:number,joiners:string[],memberCount:number}}
 * @throws {RoomBookingParamError} 任一项形态不符，message 即递给表单的那句中文原因
 */
export function normalizeBookingForm(raw, { personId, bookerName, selfEmployeeId, nowText, log = {} }) {
  const text = (v, max, label) => {
    const s = String(v ?? "").trim();
    if (s.length > max) throw new RoomBookingParamError(`${label}不能超过 ${max} 个字`);
    return s;
  };

  const topic = text(raw?.topic, TOPIC_MAX, "会议名称");
  if (!topic) throw new RoomBookingParamError("会议名称不能为空");

  const roomId = Number(raw?.roomId);
  if (!Number.isSafeInteger(roomId) || roomId === 0) throw new RoomBookingParamError("请选择要预约的会议室");

  // 周期认「无 / 重复」两档，外加认旧前端送来的 'daily'(等价于重复 + 全选)，缺省按「无」
  // (与加这一栏之前的请求体同形，老前端不必同时上线)。
  // 认错值不回落: 一个拼错的 cycle 若被当成「无」，人想订的"每天 9 点"就会变成占下整段。
  const asked = String(raw?.cycle ?? CYCLE_NONE).trim();
  if (asked !== CYCLE_NONE && asked !== CYCLE_DAILY && asked !== CYCLE_REPEAT) {
    throw new RoomBookingParamError(`预约周期只能是「${CYCLE_SINGLE}」或「重复」`);
  }
  const recurring = asked === CYCLE_DAILY || asked === CYCLE_REPEAT;
  // 归一后的 cycle 只留两档。'daily' 不再往回写进 cycle 字段是刻意的: 下发给页面的 form.cycle
  // 由此恒等于新前端送的那个值，读侧的「按天 / 按周」措辞则一律看展开出来的日条目，不看这里。
  const cycle = recurring ? CYCLE_REPEAT : CYCLE_NONE;

  // 勾选的星期: 下标 0=周一 … 6=周日(与前端表头同序，见 DOW_COUNT)。
  // 只有「重复」档参与; 'daily' 旧前端没有这一栏，按全选处理 —— 那正是它当时的唯一行为。
  let weekdays = [];
  if (asked === CYCLE_DAILY) weekdays = [...ALL_DOW];
  if (asked === CYCLE_REPEAT) {
    const list = Array.isArray(raw?.weekdays) ? raw.weekdays : [];
    const seenDow = new Set();
    for (const v of list) {
      const n = Number(v);
      if (!Number.isInteger(n) || n < DOW_FIRST || n >= DOW_COUNT) {
        throw new RoomBookingParamError(`勾选的星期只能是 0(周一) 到 ${DOW_COUNT - 1}(周日) 之间的整数`);
      }
      seenDow.add(n);
    }
    weekdays = [...seenDow].sort((a, b) => a - b);
    if (!weekdays.length) throw new RoomBookingParamError("「重复」请至少勾选一个星期几");
  }
  const repeatType = !recurring
    ? REPEAT_NONE
    : weekdays.length === DOW_COUNT
      // 全选归一成 1 而不是 128|127: 老行就是这个值，两代前端因此在同一张表里形态一致
      ? REPEAT_DAILY
      : REPEAT_MARKER | maskOfWeekdays(weekdays);

  const day = (v, label) => {
    const parsed = parseDateStrict(String(v ?? "").trim());
    if (!parsed) throw new RoomBookingParamError(`${label}格式必须为 ${DATE_PATTERN}`);
    return { days: toEpochDays(parsed.y, parsed.m, parsed.d), text: formatDate(parsed) };
  };
  const begin = day(raw?.beginDate, "起始日期");
  // 「无」周期下截止日期不参与: 与页面上那一栏被禁用是同一件事的两侧，服务端也收口一次，
  // 免得有人从接口递一个远期截止日，把单日预约写成整段连续占用
  const end = cycle === CYCLE_NONE ? begin : day(raw?.endDate || raw?.beginDate, "截止日期");
  if (end.days < begin.days) throw new RoomBookingParamError("截止日期不能早于起始日期");
  const span = spanDays(begin.days, end.days);
  if (span > MAX_RANGE_DAYS) throw new RoomBookingParamError(`一场会议的日期区间跨度不得超过 ${MAX_RANGE_DAYS} 天`);

  // 区间里一个勾选日都没有 → 这条预约一场都不会发生。必须在这里拒: 放行会落一条**永远不可见**的行
  // (读侧展开出 0 个日条目，日历不画、「我的会议」没有)，人以为订上了，而那一间房其实谁都能订，
  // 要清掉它只能进库删。页面上那句预览("共 N 天")是给人看的，这一条是替人兜底的。
  const lastDay = recurring ? lastOccurrenceDate(begin.days, end.days, weekdays) : end.text;
  if (recurring && lastDay === null) {
    throw new RoomBookingParamError(
      `勾选的星期在 ${begin.text} 到 ${end.text} 之间一天都没有，请改日期或补勾星期几`);
  }

  // 时刻必须落在当日之内: 镜像表的 begin_time / end_time 是 char(5) 的 HH:mm，而读侧解析时把小时
  // 限定在 0..23(parseTimeToMinutes)。写成 "24:00" 会让这条预约在日历上整条消失 —— 登记成功却看不见，
  // 比登记失败更难解释，所以在这里就拒绝，且不给"折成 23:59"这种静默改写(少一分钟占用是实打实的)。
  const clock = (v, label) => {
    const m = /^(\d{2}):(\d{2})$/.exec(String(v ?? "").trim());
    if (!m) throw new RoomBookingParamError(`${label}格式必须为 HH:mm，例如 14:00`);
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh >= HOURS_OF_DAY || mm >= MINUTES_OF_HOUR) {
      throw new RoomBookingParamError(`${label}必须是 00:00 到 23:59 之间的时刻`);
    }
    return hh * MINUTES_OF_HOUR + mm;
  };
  const startMin = clock(raw?.beginTime, "开始时刻");
  const endMin = clock(raw?.endTime, "结束时刻");
  if (endMin === 0 && startMin > 0) {
    throw new RoomBookingParamError("本平台不支持跨零点占用，结束时刻请填到 23:59 为止");
  }
  if (endMin <= startMin) throw new RoomBookingParamError("结束时刻必须晚于开始时刻");

  // 已经结束的时段不落库。判据取**最后一场的那个结束时刻**(跨天预约在最后一场才结束)，两边都是
  // 定宽的 'YYYY-MM-DD HH:mm'，比大小即字典序，不必造 Date 也不必碰时区。
  // 这一条原先只在浏览器里挡: 实测服务端直接收下三天前的预约，而绕进去的行在「我的会议」里
  // 看得见却没有取消入口，要回预约日历手动翻到那一周才够得着 —— 前面的形态判据全在服务端，
  // 唯独这条落在前端，等于闸门可绕，故补到这里。
  // 取的是 lastDay 而不是截止日期，这一换只会**更严**: 按周重复的区间末尾可能正好落在没勾选的周日
  // 身上，拿那个日期判会让"最后一场其实在昨天"的一整条预约放行 —— 它落库后在日历上只会以
  // 清一色的过去时出现，既订不到未来的房，又要人翻回上周才够得着取消。
  // 时钟由调用方注入(门户库 GETDATE()，见 store.portalNowText)，这里刻意不 new Date():
  // 容器默认 UTC、而这些日期是东八区墙钟，用进程钟会把"过去"判到八小时之后，反而拦掉正当的预约。
  const nowStamp = String(nowText ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(nowStamp)) {
    throw new RoomBookingParamError("没能取到门户库的当前时间，为避免误判时段，请稍后重试");
  }
  if (`${lastDay} ${minutesToClock(endMin)}` < nowStamp) {
    throw new RoomBookingParamError("这个时段已经过去（最后一场的结束时刻早于当前时间），请改到往后的日期或时刻");
  }

  const seen = new Set();
  const joiners = [];
  const selfEmp = String(selfEmployeeId ?? "").trim();
  for (const v of Array.isArray(raw?.joiners) ? raw.joiners : []) {
    const emp = String(v ?? "").trim().slice(0, 64);
    // 本人不必进名单: 读侧取与会名单时本来就排除预约人，落一份副本会让「应到人数」多算一个
    if (!emp || (selfEmp && emp === selfEmp)) continue;
    if (seen.has(emp)) continue;
    seen.add(emp);
    joiners.push(emp);
  }
  if (joiners.length > MAX_JOINERS) throw new RoomBookingParamError(`与会人员最多 ${MAX_JOINERS} 人`);

  const remark = text(raw?.remark, REMARK_MAX, "备注");
  // 表单刻意不收楼宇与楼层两个字段: 预约镜像表没有那一列(实测该表列集里无 location)，
  // 而位置本来就是会议室的属性(见房间台账)，由所选房间决定、不该由登记人另敲一遍。
  // 页面认房间靠的是清单下发的区域与房名，这里不需要再造一个地址字段。

  return {
    roomId,
    topic,
    cycle,
    weekdays,
    repeatType,
    beginDate: begin.text,
    endDate: end.text,
    beginTime: minutesToClock(startMin),
    endTime: minutesToClock(endMin),
    startMin,
    endMin,
    remark,
    bookerName: String(bookerName ?? "").trim().slice(0, TOPIC_MAX),
    createrId: personId,
    joiners,
    memberCount: joiners.length + 1,
  };
}

/** 日段左闭右开的分钟数 -> HH:mm 展示串(只用于回写表单与给人看的文案) */
export function minutesToClock(min) {
  const v = Number(min) || 0;
  return `${String(Math.floor(v / MINUTES_OF_HOUR)).padStart(2, "0")}:${String(v % MINUTES_OF_HOUR).padStart(2, "0")}`;
}

/**
 * 把归一后的表单折成一条"虚拟预约行"，交给读侧那套展开逻辑算出它占据的日段。
 * 与 listBookingRows 取回的行同形，因此展开走的是同一个 expandRow，不会长出第二套占用口径。
 */
export function bookingRowForExpansion(row) {
  return {
    oaBookingId: null,
    oaRoomId: row.roomId,
    roomName: "",
    areaName: "",
    topic: row.topic,
    beginDate: row.beginDate,
    endDate: row.endDate,
    beginTime: row.beginTime,
    endTime: row.endTime,
    bookerName: row.bookerName,
    memberCount: row.memberCount,
    // 带上周期(含勾选的星期那一档)，让待登记行与落库后的行铺出一样的日条目(判据见 recurrenceOf)
    repeatType: row.repeatType ?? REPEAT_NONE,
  };
}

/**
 * 一条预约在日条目上的占用区间(与日历画出来的那一格完全同源)。
 *
 * 判冲突不另写一句 SQL: 读侧的跨天裁剪(首日只到 24:00、末日从 00:00 起)是有规则的，
 * 自行写 `begin_date <= @end AND end_date >= @start` 只能答"两条预约的日期区间相交吗"，
 * 答不出"12 月 3 日 14:00 这一格是不是已经被占" —— 于是会出现日历上看着空、提交却说占用的分歧。
 * 高低温箱那侧踩过同一坑后定下的口径也在这里沿用: 占用判定与展示共用一条展开链路。
 *
 * @param {Array<{date:string,startMin:number,endMin:number}>} own 本次要登记的日段
 * @param {Array<object>} others 该房间在区间内的既有日段
 * @returns {Array<{date:string,startMin:number,endMin:number,title:string,booker:string}>} 命中的既有占用
 */
export function findOccupancyConflicts(own, others) {
  const hits = [];
  for (const a of own) {
    for (const b of others ?? []) {
      if (b.date !== a.date) continue;
      if (!(a.startMin < b.endMin && b.startMin < a.endMin)) continue;
      hits.push({
        date: b.date,
        startMin: b.startMin,
        endMin: b.endMin,
        title: String(b.title ?? "").trim(),
        booker: String(b.booker ?? "").trim(),
      });
    }
  }
  return hits;
}

/**
 * 逐日判"这一天的这个时段订不订得上"，并把订得上的日子归并成日期段。
 *
 * 口径出自 silan-public-page 的高低温箱预约(BookingServiceImpl#collectSpans 与
 * addBookingSkippingOccupied): 相交判据仍走 findOccupancyConflicts，**不另写第二套**，
 * 于是"预检说订得上的那天"与"登记完日历画出来的那天"必然同源;
 * 归并成段是因为一条行本来就代表一段日期 —— 取消才是一键取消整段，
 * 与"一次登记只发一个请求"的读侧口径对得上。
 *
 * 归并的判据是「上一个**要占的**日子订得上就并进来」，不是「自然日相邻才并」(两者在按天/无两档下
 * 完全等价，因为那时要占的日子覆盖整个区间、逐日无缺口)。按周重复的那档必须用前者: 勾选的星期
 * 天然隔三天，按自然日相邻判会把一次登记拆成十几条单日行，"取消整段"随之退化成逐日取消十几回，
 * 而这正是这一档要避免的形态。段的两端因此可以含不勾选的日子 —— 那些天本来就不占，不构成冲突。
 *
 * @param {Array<{date:string,startMin:number,endMin:number}>} own 本次要占的日段(expandRow 的产物)
 * @param {Array<object>} others 该房间在区间内的既有日段
 * @returns {{days:Array<{date:string,startMin:number,endMin:number,free:boolean,hits:Array<object>}>,
 *            freeSegments:Array<{beginDate:string,endDate:string}>,
 *            freeDays:number, occupiedDays:number}}
 */
export function planFreeDays(own, others) {
  const hits = findOccupancyConflicts(own, others);
  const hitByDate = new Map();
  for (const h of hits) {
    if (!hitByDate.has(h.date)) hitByDate.set(h.date, []);
    hitByDate.get(h.date).push(h);
  }
  const days = (own ?? [])
    .map((a) => ({
      date: a.date,
      startMin: a.startMin,
      endMin: a.endMin,
      free: !hitByDate.has(a.date),
      hits: hitByDate.get(a.date) ?? [],
    }))
    .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));

  // days 已按日期升序，故"上一个要占的日子"就是数组里的上一条: 它订得上就并段，它被占就断段
  const freeSegments = [];
  let prevFree = false;
  for (const d of days) {
    const last = freeSegments[freeSegments.length - 1];
    if (d.free && last && prevFree) last.endDate = d.date;
    else if (d.free) freeSegments.push({ beginDate: d.date, endDate: d.date });
    prevFree = d.free;
  }
  const freeDays = days.filter((d) => d.free).length;
  return { days, freeSegments, freeDays, occupiedDays: days.length - freeDays };
}

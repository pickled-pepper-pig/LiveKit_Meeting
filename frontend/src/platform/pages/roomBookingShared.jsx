// 会议室三页(预约日历 / 我的会议 / 会议室管理)共用的日期算法、房间配色与身份门槛
//
// 为什么单独成文而不是各页各写一份: 「本周区间」「某一天在不在过去」这类判断只要两处不一致,
// 表现就是日历页说"这周没有预约"、我的会议页却在同一天下列出一条 —— 而两个页面各自看起来都没错,
// 排查时会先怀疑数据而不是怀疑两份日期算法。周一起始这一条尤其如此: 本地化把它定成周日还是周一
// 是环境相关的, 一份实现才有一个口径。
//
// 为什么用原生 Date 而不是 dayjs: 本仓的 dayjs 只被喂给 antd 的 DatePicker 当 value 用,
// 没装 isoWeek / weekday 插件(见 package.json), 而"周一起始的周首"用 getDay() 一步就能算准。
// 为一个减法引入新插件、再确认它与 antd 内部那个 dayjs 实例是否共享配置, 代价大于收益。
import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Modal } from "antd";
import { cancelRoomBooking, fmtMinute } from "../api.js";
import ConfirmModal from "../components/ConfirmModal.jsx";
import { toast } from "../toast.jsx";
import { useMinutes } from "../MinutesContext.jsx";
import { Empty } from "../components/PageState.jsx";

/**
 * 三页（预约日历 / 我的会议 / 会议室管理）共同只展示的**区域**，取值为泛微台账的区域列原文。
 *
 * 定成一处常量而不是各页各写一遍：三页各写一份时，改一处忘另一处的表现是「日历里没有这间房，
 * 我的会议里却挂着一条」—— 那是同一场会在两页给出两个答案，比全都看不到更难解释。
 *
 * 判据取区域原文精确相等，不做前缀或包含匹配：实测台账 193 间分在 9 个区域上，其中有
 * 「士兰微」与「杭州士兰集成电路有限公司」「厦门士兰集科微电子有限公司」等并列，
 * 按包含匹配会把「厦门」「成都」两处一并圈进来 —— 那正是要排除的对象。
 *
 * 为什么落在前端而不是服务端配置：这是一条**展示范围**的口径而不是数据可见性边界（接口本身
 * 仍按登录态返回全体区域），且三页同源一处改；真要按园区收权限，得连 mine 与 occupancy 两条
 * 查询一起收，那是后话，不能拿一个前端常量冒充。
 *
 * 台账里「士兰微」这一档实测 37 间在册、其中 28 间为在用（oa_status = '1'），
 * 页面上看到的间数因此是 28 而不是 37 —— 停用项只在「会议室管理」的状态筛选里出现。
 */
export const VISIBLE_AREA = "士兰微";

/**
 * 月历/月表列头的星期序列，**周一起始**（与 weekDays 的周首同一口径）。
 *
 * 收在共用文件而不是各页各写一份：「我的会议」的月格与「预约日历」的月表都拿它当表头，
 * 一份数组一旦在两处不一致，表现就是同一个"这周从哪天开始"在两个页面上给出两种列序。
 * 下标按 getDay() 取（0 = 周日），故周日要取末位。
 */
export const WEEK_HEADS = ["一", "二", "三", "四", "五", "六", "日"];

/**
 * 勾选的星期下标清单（0 = 周一 … 6 = 周日，与上面的 WEEK_HEADS 逐位同序）-> 给人看的那一句。
 *
 * - 7 个齐全时给「每天」：那本就是同一件事，念一串「周一、周二、…、周日」是把简单话绕远；
 *   而且库里那批 repeat_type=1 的老行读出来也叫「按天」，两代前端的说法由此一致。
 * - 空集合给空串而不是"每周"：调用方要么是表单（一个都没勾早就被挡住提交），要么是泛微镜像行
 *   （压根没有勾选这一回事），印出一个光秃秃的「每周」是病句。
 *
 * 收在 WEEK_HEADS 旁边而不是各页各 join 一份：星期名一旦有两张表（比如某处从周日排起），
 * 表现就是表单里勾的周三在详情卡上写成周四 —— 那种错最难被看出来。
 */
export function weekdayLabel(list) {
  const set = new Set((Array.isArray(list) ? list : [])
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n >= 0 && n < WEEK_HEADS.length));
  if (!set.size) return "";
  if (set.size === WEEK_HEADS.length) return "每天";
  return WEEK_HEADS.map((w, i) => (set.has(i) ? `周${w}` : null)).filter(Boolean).join("、");
}

/**
 * 这个区域值在不在可见范围内。
 *
 * 空值按不可见处理：台账区域未填时页面本来归到「其他」，让它穿过过滤会在三页上各冒出一间
 * 无区域可解释的房间。
 */
export function inVisibleArea(area) {
  return String(area ?? "").trim() === VISIBLE_AREA;
}

/**
 * 悬停详情卡的行内容 —— 「我的会议」与「预约日历」共用这一份拼装。
 *
 * 字段集对齐泛微 e-cology「会议室使用情况」页的悬停提示，标签逐字取那边的一套：
 * 会议名称 / 应到人数 / 召集人 / 开始时间 / 结束时间，末尾再补一行本平台特有的「我的身份」。
 * 泛微那张卡上还有「联系人」一项，我们这侧没有对应的数据列 —— 宁可少一行，不拿登记人冒充联系人。
 * 房间与区域不进卡: 预约日历上条子本来就挂在房间那一行、我的会议里房名写在条目第一行，
 * 悬停再说一遍只是把卡撑高；要看完整信息（名单、编号、流程单号）走详情弹窗。
 *
 * 应到人数取泛微侧登记的 memberCount。实测约三分之一的预约在源侧就没登记名单，memberCount 会是 0
 * 或缺失 —— 那档分开显示「未登记」而不是省略整行：省略会让人以为是系统没取到，写 0 又是在替泛微说假话。
 *
 * relation 只有「我的会议」那条按人收窄的链路会填，所以传进来的条目必须出自那条链路
 * （预约日历上是先按 编号+房+归属日 对上号才拿得到，见 RoomCalendarPage 的 mineOf）。
 *
 * hint 是调用方给的操作提示（如「点击查看详情」）。它单独成行、由参数传入而不是写死：
 * 「我的会议」是悬停即看、没有点击这一步，写死就会在两页之间说出不存在的手势。
 */
export function detailLines(it, hint) {
  const day = it.date ? `${it.date} ` : "";
  const n = Number(it.memberCount) || 0;
  return [
    `会议名称：${it.title || "（无主题）"}`,
    `应到人数：${n > 0 ? n : "未登记"}`,
    `召集人：${it.booker || "—"}`,
    `开始时间：${day}${fmtMinute(it.startMin)}`,
    `结束时间：${day}${fmtMinute(it.endMin)}`,
    `我的身份：${it.relation || "—"}`,
    hint || "",
  ].filter(Boolean);
}

/**
 * 条目相对**当前时刻**的状态：'future' / 'now' / 'past'。
 *
 * 由现算而不是服务端给：出参本来就没有状态列（见 api.js 的 listRoomOccupancy 注释），而把状态
 * 算在服务端会把长时间开着的页面冻在加载那一刻——一场两小时的会在"即将开始"里挂两小时。
 * 代价只是一次 filter。
 *
 * 两个用到它的页面拿的是同一个判定：「我的会议」用它做状态档筛选，两张月历用它决定要不要压暗。
 * 各写一份的话，同一个会在两页会一个发灰一个不发灰。
 */
export function statusOf(it, now) {
  const dayMs = Date.parse(`${it.date}T00:00:00`);
  if (!Number.isFinite(dayMs)) return "";
  const s = dayMs + (Number(it.startMin) || 0) * 60000;
  const e = dayMs + (Number(it.endMin) || 0) * 60000;
  if (now < s) return "future";
  if (now < e) return "now";
  return "past";
}

/**
 * 月历格子里的一条预约（第一行「开始时刻 + 房名」、第二行主题）。
 *
 * 「我的会议」与「预约日历」的月历共用同一个格子形态，也就共用这一份 markup：两页的差别只在
 * 悬停卡给哪几行、能不能点，那两样由调用方传 lines / onClick 决定，不在此处分叉出第二种块。
 *
 * 房间用 `deviceName` 而不是省略——这两页的月历都是**跨房间**摊开的，格子里不说房间，
 * 一天四条就读成"这天有四场我无关的会"。
 *
 * `onClick` 不给就是不可点（也便不带 .clk 的手型）：判"能不能点"的口径在调用方，
 * 见 RoomCalendarPage 的 mineOf——别人的占用点了没反应，比没有手型更让人怀疑页面坏了。
 *
 * 悬停卡走 "right"（贴这一条的右边，右边放不下翻左）：月历第一行上面只压着星期行与汇总行，
 * 往上出卡会被视口上缘切掉开头那一行"会议名称"——而那一行恰是这张卡唯一要看的东西（实发截图）。
 * 两张月历共用本组件，这一条落点也就自动在两页同形。
 */
export function MonthItem({ it, past, lines, tip, onClick, slot }) {
  return (
    <div
      className={`rb-mitem t-${tintOf(it.deviceId)}${past ? " past" : ""}${onClick ? " clk" : ""}`}
      onMouseEnter={tip.show(lines, "", "right")}
      onMouseLeave={tip.hide}
      onClick={onClick}
    >
      <b>
        {/* 行首这枚是「这间房当天的第几场」。色按**序号**取（同一个序号全表同色），与整条按**房间**
            取的底色是两条轴：底色答"这是哪间房"，徽标答"这是它当天的第几场"。不传 slot 就不挂 ——
            「我的会议」一天统共一两场，编号没有信息量（见 RoomCalendarPage 的 mon.slot）。 */}
        {slot ? <span className={`rb-sq t-${SLOT_TINTS[(slot - 1) % SLOT_TINTS.length]}`}>{slot}</span> : null}
        <i>{fmtMinute(it.startMin)}</i>{it.deviceName || "未登记房间"}
      </b>
      <span>{it.title || "（无主题）"}</span>
    </div>
  );
}

/**
 * 「第几场」徽标的取色序列（与泛微「会议室查询」那张表同一读法：同一个序号在全表同一个色，
 * 扫一眼就知道哪些日子普遍排到了第三、第四场）。超过序列长度按序回环，数字本身仍能分辨是哪一场。
 */
const SLOT_TINTS = ["pri", "green", "orange", "purple", "cyan"];

/**
 * 月格的加载态：先把 7×6 的骨架撑出来，数据到达时不做整页跳动。
 * 两张月历共用（「我的会议」与「预约日历」），骨架的格子数按最多的那个月写死 6 行，
 * 真实月份多半是 5 行 —— 收拢那一下比"数据到达后凭空长出一屏"轻。
 */
export function MonthCalendarSkeleton() {
  return (
    <div className="rb-mon">
      {WEEK_HEADS.map((w) => <div key={w} className="rb-wd">周{w}</div>)}
      {Array.from({ length: 42 }, (_, i) => (
        <div key={i} className="rb-mc out">
          <div className="rb-mday">&nbsp;</div>
          {i % 3 === 0 ? <div className="rb-mitem sk" /> : null}
        </div>
      ))}
    </div>
  );
}

/**
 * 一间房的照片直链数组。
 *
 * 上游（门户镜像表的 image_urls 列）给的是**逗号分隔的文本**，两条链路（日历的房间清单、
 * 会议室管理的台账）都是这一个形态。拆分收在这一处而不是各页各 split 一次：两页一旦一侧改成
 * 数组、另一侧仍按串取，症状是某一页的照片安静地不显示，而接口里明明有值。
 *
 * 空串即「本侧还没有这间房的照片」——可能是泛微侧本就没图（实测在用 28 间里有 1 间无图），
 * 也可能是回填工单还没执行。两者在页面上同形，都是**不渲染照片区**，不写「该房无照片」。
 */
export function roomImgs(room) {
  return String(room?.imageUrls ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * 悬停详情卡（自绘，鼠标进入即出）。
 *
 * 为什么不用原生 title：title 有约一秒的驻留延迟，且鼠标在元素内移动、扫过多个条目时它反复
 * 重新计时 —— 开发者的实际感受就是"hover 没有任何弹窗"。仿的又是泛微那张卡的样式，本来也得自绘。
 *
 * 一份 hook 两页共用（判据同 detailLines 的收口理由）。卡片必须 portal 到 body 再画：坐标按
 * 视口基准算（getBoundingClientRect + fixed），而页面树的上层容器带 transform 时 position:fixed
 * 会退化成**相对该祖先**定位 —— 挂在树里的直接后果就是卡片出现在离标签很远的地方（实发过）。
 * 这与 antd 弹窗 portal 到 body、再手动补 .plf 类名是同一个坑的同一个解法：外层垫一个
 * className="plf" 的零尺寸包装，样式作用域与页面树内等价。
 * pointer-events:none 让它永远不吃鼠标：卡片就压在标签上方、与鼠标只隔一条缝，
 * 若它吃鼠标就会反过来把条目从鼠标下"抢走"，触发 mouseleave 后原地闪烁。
 *
 * 用法：宿主组件渲染 {tip.node}，条目上挂
 *   onMouseEnter={tip.show(lines, img, side)}  onMouseLeave={tip.hide}
 * 第二个参数 img 可选，给一间房的照片直链（取 roomImgs() 的第一张即可，卡上只摆主图）。
 * 第三个参数 side 可选，三种取值三套落点：不传 = 上下摆（只有「我的会议」的清单行还在用）；
 * "row" = 贴首列(会议室列)右边（左列房名）；"right" = 贴在被悬停元素右边、右边放不下翻到左边
 * （三视图的占用条与两张月历的条目，见下）。
 * 图片高度在样式里写死、不按原始比例自适应：卡片坐标是渲染后量 DOM 现算的，而图片**加载完成前
 * 高度为 0** —— 不钉死尺寸就会出现"卡片先按无图的高度摆好、图回来后撑开、下边缘压住标签"，
 * 那比没有图更难看。尺寸写死后首帧量到的就是最终尺寸。
 *
 * 位置**锚定在被悬停的标签上而不是跟着鼠标走**：同一个条目内移动鼠标、或从条子左边扫到右边，
 * 卡片都停在同一处（此前按 clientX/clientY 定位，出现位置一直变，读起来像"弹窗在躲鼠标"）。
 * 默认浮在标签正上方、水平居中，箭头尖对准标签中心；上方被视口边裁住时翻到正下方，箭头改朝上。
 * 左右贴边时卡片整体平移夹回视口内，箭头仍留在对着标签的那一侧 —— 卡片可以挪，箭头不能骗人。
 *
 * 只有**左侧那一列（房名列）**走第三参 "row" 的另一套落点：横向贴在会议室列的右边，一整列的卡都落在
 * 同一个 x 上 —— 房名一行一条、纵向排得密，上下摆时鼠标在同一行里挪一挪，卡就从这一条上方跳到下一条
 * 上方，列表末行的卡还会被视口下缘裁掉（实发过）。改成贴列右边后横向不动、纵向仍贴着被悬停的那条
 * （并夹进视口），箭头改从卡的左缘指向那一列。窄窗下右边放不下整张卡时卡片左移夹回视口，箭头不骗人。
 *
 * 三视图的占用条与两张月历的条目**一律走 "right"**：往上出卡在页面上半区必被视口上缘裁掉
 * （周/日视图的第一行紧贴钉住的表头、月历的第一行上面也只有汇总行与星期行），而"会议名称"是
 * 卡的第一行 —— 被裁掉的正是答案。代价是卡会临时盖住右侧邻格/邻列，但盖住的是"没在悬停的那些"，
 * 比"看不全正在悬停的这张"轻。
 * 尺寸要等渲染后才知道（行数是变的），所以坐标在 useLayoutEffect 里量 DOM 现算：
 * layout 阶段在浏览器绘制前完成，首帧就被摆到位，不会有"先在角落闪一下再跳过来"。
 */
export function useDetailHoverTip() {
  // anchor 三种形态按 side 分：默认 { cx, top, bottom }（上下摆）、"row" { x, cy }（贴列右边）、
  // "right" { left, right, cy }（贴条子右边，放不下翻左）。pos 是量完卡片尺寸后的落点，
  // 上下摆用 arrowLeft、横向出卡的三种用 arrowTop，place 同时是 className 的 at-* 开关。
  const [tip, setTip] = useState(null);
  const [pos, setPos] = useState(null);
  const nodeRef = useRef(null);
  useLayoutEffect(() => {
    const n = nodeRef.current;
    if (!n || !tip) { setPos(null); return; }
    const M = 8;
    const GAP = 10;
    const a = tip.anchor;
    const w = n.offsetWidth;
    const h = n.offsetHeight;
    if (a.side === "row") {
      // 贴在"会议室"列右边出卡：横向落点只由那一列决定，鼠标在格子里怎么移动卡都不再上下跳；
      // 纵向仍跟着被悬停的那个元素，只是夹进视口，免得整张卡沉到屏幕外（实发过卡在列表末行被裁）。
      let l = a.x;
      if (l + w > window.innerWidth - M) l = Math.max(M, window.innerWidth - w - M);
      let t = a.cy - h / 2;
      if (t + h > window.innerHeight - M) t = Math.max(M, window.innerHeight - h - M);
      setPos({ left: l, top: t, place: "row", arrowTop: Math.min(Math.max(a.cy - t, 14), Math.max(14, h - 14)) });
      return;
    }
    if (a.side === "right") {
      // 占用条的落点：贴在条子右边，右边放不下整张卡就翻到左边（两边的箭头分别朝左/朝右）。
      // 为什么不跟上/下摆共用一套：周/日视图的格子从钉住的表头底下就开始排，第一行那条离视口上缘
      // 只有一百来像素，而这张卡六行文字就有 130px 高 —— 往上摆正好被上缘切掉半张，读的人以为
      // 弹窗坏了（实发截图）。横向出卡不吃这个高度，且左右两向都有整屏的空间可用。
      // 纵向仍居中对齐被悬停的那根条子，只在贴住视口下缘时夹回来；上下都夹不进（极小的窗口）时
      // 退回上对齐，宁可让卡的下半截出屏也别让它盖在条子身上。
      let l = a.right + GAP;
      let place = "right";
      if (l + w > window.innerWidth - M) {
        l = a.left - w - GAP;
        place = "left";
      }
      if (l < M) { l = Math.max(M, window.innerWidth - w - M); place = "right"; } // 左右都挤（窗口比卡还窄）时留在右边并夹回视口
      let t = a.cy - h / 2;
      if (t + h > window.innerHeight - M) t = Math.max(M, window.innerHeight - h - M);
      setPos({ left: l, top: t, place, arrowTop: Math.min(Math.max(a.cy - t, 14), Math.max(14, h - 14)) });
      return;
    }
    let place = "top";
    let t = a.top - h - GAP;
    if (t < M) {
      place = "bottom";
      t = a.bottom + GAP;
      if (t + h > window.innerHeight - M) t = Math.max(M, a.top - h - GAP); // 上下都挤（超高清卡）时宁可压上边
    }
    const l = Math.min(Math.max(a.cx - w / 2, M), Math.max(M, window.innerWidth - w - M));
    setPos({ left: l, top: t, place, arrowLeft: Math.min(Math.max(a.cx - l, 14), Math.max(14, w - 14)) });
  }, [tip]);
  const show = (lines, img, side) => (e) => {
    if (!lines?.length) return;
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    if (side === "row") {
      // 以所在行首格(会议室列)的右边界为横向基准 —— 表格里每一行的卡都落在同一个 x 上
      const cell0 = el.closest("tr")?.querySelector("th,td") || el;
      const cr = cell0.getBoundingClientRect();
      setTip({ lines, img: img || "", anchor: { side: "row", x: cr.right + 10, cy: r.top + r.height / 2 } });
      return;
    }
    if (side === "right") {
      // 横向出卡要的是条子的左右两条边（往右贴 / 往左翻都靠它们算），加上下边缘中点做纵向锚
      setTip({ lines, img: img || "", anchor: { side: "right", left: r.left, right: r.right, cy: r.top + r.height / 2 } });
      return;
    }
    setTip({ lines, img: img || "", anchor: { cx: r.left + r.width / 2, top: r.top, bottom: r.bottom } });
  };
  const hide = () => { setTip(null); setPos(null); };
  const node = tip
    ? createPortal(
        <div className="plf">
          <div
            ref={nodeRef}
            className={`rb-tip${pos?.place === "bottom" ? " below" : ""}${pos?.place === "row" ? " at-row" : ""}${pos?.place === "right" ? " at-right" : ""}${pos?.place === "left" ? " at-left" : ""}`}
            style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
          >
            <i
              className="rb-tip-arrow"
              style={pos
                ? (pos.place === "row" ? { left: 0, top: pos.arrowTop }
                  : pos.place === "right" || pos.place === "left" ? { top: pos.arrowTop } // 横贴的两向：左/右缘由 .at-right / .at-left 给，这里只给纵向落点
                  : { left: pos.arrowLeft })
                : undefined}
            />
            {tip.img ? <img className="rb-tip-img" src={tip.img} alt="" /> : null}
            {tip.lines.map((l, i) => <div key={i}>{l}</div>)}
          </div>
        </div>,
        document.body,
      )
    : null;
  return { show, hide, node };
}

/**
 * 会议详情弹窗 —— 由「预约日历」的点击唤起（「我的会议」是悬停即详情，见 detailLines）。
 *
 * 与 detailLines 落在同一个共用文件：弹窗与悬停详情展示的是同一个对象的同一组字段，两处实现迟早
 * 会在某次只改一边后给出两个答案（那正是"同一个会在两页显示不同"的成因）。本仓的会中问答输入卡也是
 * 同一收口法（见 livekit_meeting 规则第 3 条：改问答交互只改 QaShared 一处）。
 *
 * 内容取自列表里已有的那一条对象，不另发请求。取舍口径:
 *   · 展示 泛微预约编号 与 OA 流程单号 —— 出了这页就只剩这两个数能把人带回泛微；
 *   · 流程单号为空串时整行不显示: 空串是"这条预约没走审批"(实测源侧该列取 0 与空同义)，
 *     摆一个空值会让人以为系统把它弄丢了；
 *   · 人数两说: memberCount 是泛微侧登记的数，joiners 是本库能查到姓名的数(且不含登记人)，
 *     两者不等是常态，只在不等时并排给出，否则读者会拿一个数去对另一个；
 *   · cycle 只在「按天 / 按周」时占一行: 泛微镜像与「无」周期的行它恒为「无」，摆一行"周期：无"是噪声，
 *     而重复的那一行必须摆 —— 它同时告诉人"取消这一格会把这一整段一起取消"，
 *     remark 与 users 仍不展示（这条数据源上恒为空）。
 *
 * 传进来的条目必须来自「我的会议」那条按人收窄的链路: relation 与 joiners 只有那条语句会填。
 * 「预约日历」要弹这个窗，也是先按编号去那份数据里查到、才允许点（见 RoomCalendarPage 的 mineOf）。
 *
 * 「取消会议」这颗按钮开在两个条件都成立的时候：`relation === "登记人"`（这场是我登记的）
 * 与 `Number(id) < 0`（这一行是本平台的登记，不是泛微镜像）。后一条不是体验上的取舍而是数据上的
 * 必需 —— 镜像行每轮被同步任务按源侧状态整行覆盖，在这里把它标删，下一轮它就自己回来了，
 * "取消了又出现"比根本不给取消更让人怀疑页面坏了。泛微镜像那条会在弹窗里给一句去泛微办理的话，
 * 两个条件各挡一半：前者挡住"取消别人的会"（服务端也判，按钮只是不让人白点一次），
 * 后者挡住"在镜像上改出一句谎话"。
 *
 * @param {object} p
 * @param {object|null} p.item 详情条目；null 表示关着
 * @param {() => void} p.onClose
 * @param {() => void} [p.onChanged] 取消成功后的刷新回调（由页面重取占用与「我的会议」两份数）
 */
export function BookingDetail({ item, onClose, onChanged }) {
  const it = item ?? {};
  const roster = it.joiners ?? [];
  const declared = Number(it.memberCount) || 0;
  const span = spanText(it.startMin, it.endMin);
  /** 名单为空的两种"空"分开说: 只有登记人一人 与 泛微侧压根没登记名单，是两件不同的事 */
  const noRoster = declared === 1
    ? "这场会只登记了登记人一人"
    : "泛微侧没有登记这场会的与会名单（实测约三分之一的预约如此）";
  /** 登记数与可查姓名数不等时的补充说明。+1 是因为 joiners 不含登记人本人 */
  const countNote = declared > 0 && roster.length + 1 !== declared
    ? `泛微侧登记 ${declared} 人，本库可查到姓名的参与人 ${roster.length} 人（名单不含登记人）`
    : "";
  /** 本平台的登记行（负数预约编号）才有取消这一说；id 缺失时 Number() 给 NaN，两条判据都不成立 */
  const local = Number(it.id) < 0;
  const cancellable = local && it.relation === "登记人";
  const [askCancel, setAskCancel] = useState(false);
  const [busy, setBusy] = useState(false);

  const doCancel = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await cancelRoomBooking({ bookingId: Number(it.id), roomName: it.deviceName || "" });
      setAskCancel(false);
      setBusy(false);
      onClose?.();
      toast.success("已取消这场会议");
      onChanged?.();
    } catch (e) {
      // 失败留在确认框里、只把服务端那句原因递出来：这一刻人已经确认过一次，
      // 收掉弹窗等于让他从「找到那场会」重新来一遍
      toast.error(e?.message || "取消失败，请稍后重试");
      setBusy(false);
    }
  };

  return (
    <>
    <Modal
      // antd 把弹层渲染到 body 下, 而 platform.css 的规则全部以 .plf 开头 ——
      // 不传这个类，弹窗里的 .note/.pill 会退化成裸标签(同 HowFlowModal 的注释)
      className="plf"
      open={!!item}
      title="会议详情"
      width={560}
      footer={null}
      onCancel={onClose}
    >
      <div className="rb-dt">
        <div className="rb-dt-hd">
          <b>{it.title || "（无主题）"}</b>
          {it.relation ? <span className="pill">{it.relation}</span> : null}
        </div>
        <dl className="rb-dl">
          <dt>日期</dt>
          <dd><span className="mono">{it.date}</span>{weekdayCn(it.date) ? `　${weekdayCn(it.date)}` : ""}</dd>
          <dt>时间</dt>
          <dd>
            <span className="mono">{fmtMinute(it.startMin)}–{fmtMinute(it.endMin)}</span>
            {span ? `　${span}` : ""}
          </dd>
          {it.cycle === "按天" || it.cycle === "按周" ? (
            <>
              <dt>周期</dt>
              {/* 这一行不是装饰：重复的一场会是一整段日期，人在这一格里点取消退掉的是整段，
                  不写明就会让他以为只退了今天。按周还要点出勾的是哪几个星期 —— 只说"按周"，
                  人认不出自己订的到底是周一三五还是整周 */}
              <dd>{it.cycle === "按周"
                ? `按周 · ${weekdayLabel(it.weekdays) || "未登记星期"} · 区间内每个勾选的星期都占这一段，取消连同整段一起退`
                : "按天 · 每一天都是这一段，取消连同整段一起退"}</dd>
            </>
          ) : null}
          <dt>会议室</dt>
          <dd>{it.deviceName || "未登记房间"}</dd>
          <dt>区域</dt>
          <dd>{it.location || "—"}</dd>
          <dt>登记人</dt>
          <dd>{it.booker || "—"}</dd>
          <dt>与会人</dt>
          <dd>
            {roster.length ? (
              <span className="rb-names">{roster.map((n, i) => <span key={`${n}-${i}`} className="rb-name">{n}</span>)}</span>
            ) : (
              <span className="muted">{noRoster}</span>
            )}
            {countNote ? <div className="muted rb-cnt">{countNote}</div> : null}
          </dd>
          <dt>预约编号</dt>
          <dd className="mono">
            {it.id ?? "—"}
            {/* 负数是本平台自己占的号（服务端按本表最小编号减一往下分配）。不说明这一句，
                一个负数编号看着像数据出错，而它其实是"这一场能在本页取消"的唯一凭据 */}
            {local ? <span className="muted rb-cnt">负数是本平台登记的会议在预约表里占的号</span> : null}
          </dd>
          {it.requestNo ? (
            <>
              <dt>OA 流程单号</dt>
              <dd className="mono">{it.requestNo}</dd>
            </>
          ) : null}
        </dl>
        <div className="note">
          {local
            ? "这一场是在本平台登记的，只影响本页日历与「我的会议」；泛微 e-cology 里没有它，"
              + "要改时间或换房就取消这场再重新登记。"
            : "这一场取自泛微 e-cology 的预约镜像，随同步任务按滚动窗口更新；改期、换房与取消都要回泛微侧办理，"
              + "本平台不改它。"}
        </div>
        {cancellable ? (
          <div className="row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
            <Button danger size="small" loading={busy} onClick={() => setAskCancel(true)}>取消会议</Button>
          </div>
        ) : null}
      </div>
    </Modal>

    <ConfirmModal
      open={askCancel}
      danger
      title="确认取消这场会议？"
      okText="确认取消会议"
      cancelText="返回"
      confirmLoading={busy}
      onCancel={() => !busy && setAskCancel(false)}
      onOk={doCancel}
    >
      <p style={{ fontSize: 13, lineHeight: 1.85 }}>
        将取消 <b>{it.title || "（无主题）"}</b>：
      </p>
      <p className="muted" style={{ fontSize: 12.8, lineHeight: 1.9, margin: "2px 0 8px" }}>
        {it.date}{weekdayCn(it.date) ? ` ${weekdayCn(it.date)}` : ""}　{fmtMinute(it.startMin)}–{fmtMinute(it.endMin)}
        　{it.deviceName || "未登记房间"}
      </p>
      <ul style={{ fontSize: 12.8, lineHeight: 1.9, margin: 0, paddingLeft: 18, color: "var(--t2)" }}>
        <li>取消后这条占用从本页日历与「我的会议」消失，与会名单随之一起下架。</li>
        {it.cycle === "按天" || it.cycle === "按周" ? (
          <li>这一场是<b>「{it.cycle}」预约里的一天</b>：取消退掉的是它所属的那一整段
            {it.cycle === "按周"
              ? `（从起始日到截止日，区间内每个${weekdayLabel(it.weekdays) || "勾选的星期"}都在内，其间不重复的日子也一并撤下）`
              : "连续日期"}，同段的其他日子会一并空出来。
            只想退其中某几天，请取消这一整段后按剩下的日期重新登记。</li>
        ) : null}
        <li>这一步<b>不可回退</b>：要改时间或换房，请先取消这场、再重新登记一场。</li>
        <li>这场会本来就没进泛微 e-cology，取消它也不需要去泛微再操作一遍。</li>
      </ul>
    </ConfirmModal>
    </>
  );
}

/** 归属日的星期中文。按 T00:00:00 本地解析: 只取"哪天是周几"，不带时区换算 */
function weekdayCn(ymd) {
  if (!ymd) return "";
  const d = new Date(`${ymd}T00:00:00`);
  return Number.isNaN(d.getTime()) ? "" : `周${WEEK_CN[d.getDay()]}`;
}

/** 时长的中文读法。整日占用（0–1440）说"全天"而不是"24 小时"——后者读起来像真开了一天会 */
function spanText(startMin, endMin) {
  const a = Number(startMin) || 0;
  const b = Number(endMin) || 0;
  const m = b - a;
  if (m <= 0) return "";
  if (a === 0 && b >= 1440) return "全天占用";
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (!h) return `${mm} 分钟`;
  return mm ? `${h} 小时 ${mm} 分钟` : `${h} 小时`;
}

/**
 * Date -> 'YYYY-MM-DD'。
 *
 * 手工拼而不是 toISOString(): 后者按 UTC 截断, 东八区晚上十一点的 `toISOString()` 会给出**前一天**,
 * 于是"今天"在夜里变成昨天。这三个页面的全部语义都挂在"哪一天"上, 这个错一旦发生整页栅格平移一格。
 */
export function toYMD(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 'YYYY-MM-DD' -> Date(本地零点)。
 *
 * 不用 new Date(str): 纯日期串按规范是以 **UTC** 零点解释的, 在东八区取 getDate() 会掉回前一天 ——
 * 与本仓 api.js 里 fmtDay 对 DATE_ONLY 串"原样输出不解析"是同一条坑的两面。
 */
export function fromYMD(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? "").trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 加减天数(不原地改), 跨月与跨年交给 Date 自己处理 */
export function addDays(d, n) {
  const x = new Date(d.getTime());
  x.setDate(x.getDate() + n);
  return x;
}

/**
 * 所在周的周一(本地)。
 *
 * `getDay()` 给的是周日=0…周六=6, 直接拿它减会切出周日起始的一周 —— 那与 OA 侧
 * 「Text7 = 星期一」的周首口径不符, 且会让"这周"在周六那天下半截跑到下一周去。
 */
export function startOfWeek(d) {
  const shift = (d.getDay() + 6) % 7;
  return addDays(d, -shift);
}

/** 视图对应的取数区间: day = 当天, week = 周一起的 7 天, month = 整月。返回闭区间的两个 'YYYY-MM-DD' */
export function rangeOf(view, anchor) {
  if (view === "day") return { from: toYMD(anchor), to: toYMD(anchor) };
  if (view === "month") {
    const s = startOfMonth(anchor);
    return { from: toYMD(s), to: toYMD(endOfMonth(anchor)) };
  }
  const s = startOfWeek(anchor);
  return { from: toYMD(s), to: toYMD(addDays(s, 6)) };
}

/** 所在月的首日(本地零点)。跨年由 Date 自己处理: 1 月的第 0 天是上一年 12 月 31 日 */
export function startOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

/** 所在月的最后一日(本地零点)。`+1 月` 再取第 0 天，省掉一张每月天数的表与闰年判断 */
export function endOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0);
}

/**
 * 月视图的格子: 按周(周一起始)分组成一个二维数组。
 *
 * 首周含上月尾巴、末周含下月开头 —— 不补白的话，11 月 1 日落在周日时那一格会独自悬在第一行末尾，
 * 而"这周有几天"正好是这一页要一眼看到的事。跨月的格子里不放条目(取数区间就是整月)，
 * 只放日期数字并压暗，避免让人以为"这几天没会"。
 *
 * 周数取 4 ~ 6 由月份决定，不写死六行: 写死会在 2 月那种 4 周就过完的月份下面挂两行空格。
 */
export function monthWeeks(anchor) {
  const first = startOfMonth(anchor);
  const last = endOfMonth(anchor);
  const weeks = [];
  for (let w = startOfWeek(first); w <= last; w = addDays(w, 7)) {
    weeks.push(Array.from({ length: 7 }, (_, i) => addDays(w, i)));
  }
  return weeks;
}

/** 周视图的七天(周一…周日) */
export function weekDays(anchor) {
  const s = startOfWeek(anchor);
  return Array.from({ length: 7 }, (_, i) => addDays(s, i));
}

/** 本地时刻: 当前时间在"那一天"里的分钟偏移; 不在当天时给 null(过去/未来都不该画当前时刻线) */
export function nowMinutesIn(dayYMD) {
  const now = new Date();
  return toYMD(now) === dayYMD ? now.getHours() * 60 + now.getMinutes() : null;
}

/** 这一天整日是否已经过去(用于置灰: 结束时刻 <= 现在)。只按日粒度判, 周视图里没有"半天"这一说 */
export function isWholeDayPast(dayYMD) {
  const today = toYMD(new Date());
  return String(dayYMD) < today;
}

/** 'MM-DD (周X)' 的列头文案 */
const WEEK_CN = ["日", "一", "二", "三", "四", "五", "六"];
export function dayHead(d) {
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} 周${WEEK_CN[d.getDay()]}`;
}

/**
 * 色相按房间稳定分配: 同一间房在日历的周视图、日视图与「我的会议」的月历里必须是同一个颜色，
 * 否则"扫颜色找房间"这件事在三页之间各自成立、合起来不成立。
 *
 * 五种是从设计令牌里挑的非红语义色(样式见 roombooking.css 的 t-*)：红色要留给"冲突/停用"，
 * 不参与随机分配。
 */
const TINTS = ["pri", "green", "orange", "purple", "cyan"];
export function tintOf(key) {
  let h = 0;
  for (const ch of String(key ?? "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return TINTS[h % TINTS.length];
}

/**
 * 「未从门户进入」的门槛态。
 *
 * 这三页的数据来自内部门户库, 而服务端归户用的泛微人员编号只可能出自门户会话(见 token-service 的
 * portalSessionPut 与 platformActor)。
 * 没有门户会话时服务端给的是 401 + 一句"请从内部门户进入", 此时**不该**渲染成普通的加载失败:
 * 失败态带重试按钮, 而重试在这里永远不会成功 —— 缺的不是网络, 是入口。
 * 也不该静默显示空列表, 那会让人以为"这间这周没人订", 转而把会排到一间已占用的房里去。
 */
export function PortalRequiredNotice({ error }) {
  const needPortal = /门户/.test(String(error ?? ""));
  if (!needPortal) return null;
  return (
    <Empty>
      <b>这三页要用门户身份才能读</b>
      <div className="muted" style={{ marginTop: 6, maxWidth: 460 }}>
        会议室与预约都登记在公司的 OA 上，本页面按你的门户账号取数。请从内部门户打开「会议纪要平台」后再进来；
        直接敲域名进来的是匿名访客，服务端认不出你是谁，也就无从判断"你的预约"。
      </div>
    </Empty>
  );
}

/**
 * 三页共用的身份就绪判据。
 *
 * 看的是**服务端**下发的 portal 字段, 不看 localStorage 里的展示快照: 后者只是给人看的名字,
 * 能不能取数由有没有那枚 HttpOnly 会话 Cookie 决定, 而那个 Cookie 浏览器脚本读不到、也不该读。
 * meLoading 为真时先不判 —— 否则每次进页都会先闪一下"请从门户进入"再闪回正常内容。
 */
export function useBookingIdentity() {
  const { portal, meLoading, meError, reloadMe } = useMinutes();
  return {
    ready: Boolean(portal && portal.userName),
    name: portal?.nickName || portal?.userName || "",
    meError,
    reloadMe,
    loading: Boolean(meLoading),
  };
}

/** 门槛态与正常内容之间的分流: 未就绪时整页只留这张说明卡, 不发取数请求 */
export function IdentityGate({ me, children }) {
  if (me.ready) return children;
  return (
    <div className="card">
      <div className="card-hd"><h3>需要门户身份</h3></div>
      <div className="card-bd">
        <PortalRequiredNotice error="需从门户进入" />
        <div className="row" style={{ gap: 8, justifyContent: "center", marginTop: 4 }}>
          <span className="muted" style={{ fontSize: 11.8 }}>
            {me.loading ? "正在向服务端确认身份…" : me.meError ? `服务端答复：${me.meError}` : "当前身份：未识别"}
          </span>
          <button type="button" className="btn btn-xs" onClick={me.reloadMe}>重新确认</button>
        </div>
      </div>
    </div>
  );
}

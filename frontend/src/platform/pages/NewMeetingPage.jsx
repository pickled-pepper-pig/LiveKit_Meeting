// 「发起 / 加入会议」页(/new-meeting) —— 由原建档弹窗升格为独立路由
//
// 一页两件事(而不是两条菜单): 建档与加入是同一步动作的两个方向, 且都会被交到
// 「进房前那张卡」上去 —— 分成两页就会长出两份设备预检/名字校验, 之后必然漂移。
// 参会人这一侧**只有一个可填字段**(会议编号): 名字取服务端验签身份、只读展示,
// 集团组织/类别/背景/涉密/转写则是"这场会归档成什么样"的决定, 那是主持人的权。
//
// 流程"建档 → 直接进会议室":
//   · POST /api/platform/minutes 不带 room —— 房间号=会议编号, 由 gateway 生成;
//     主持人也不提交, 服务端按验签身份写入。本页的主持人栏只是展示。
//   · 成功后跳 /meeting?room=<编号>&identity=<验签身份>。旧版要先停 /join 卡片确认
//     名字那一步已删: 这里的 identity 来自服务端验签(不是用户手敲), 不存在当年
//     "空身份入会错乱"的前提; 万一身份仍取不到, MeetingPage 自己会退回本页。
//   · 麦克风/摄像头在本页就能拨, 拨的是 localStorage 里那一份(与 /join 同一键、MeetingPage
//     首挂载时读的就是它), 所以"在这里关"与"进房后关"是同一个开关, 不是两套设置。
//
// 流程"输入会议编号 → 进会议室":
//   · 编号(SL-…)是档案号, 而 LiveKit 的房间名是另一串(7sq9vievnw)。兑换**整段交给服务端**
//     (POST /minutes/:code/join-ticket): 前端不再读详情里的 roomName —— 房间名就是那间会议室
//     的地址, 让浏览器去纪要库里取, 等于把门票摊给每个看得见目录的人。
//     服务端换票时的语义与原链路一致且更严: vis=full 才换得出票(名单内/主持人/已授权/公开),
//     meta 给"请向主持人索取邀请链接", 涉密(none)与"查无此档"逐字同形。
//   · 邀请链接回填的编号没被改动时, 手里的 ?invite= 凭证原样交给 /meeting(不再走换票,
//     房间号现在就是 SL- 编号); 手敲的 SL- 编号则先经 join-ticket 换票。能不能进最终都由
//     服务端判定, 本页不替它做决定。
//   · 两段都在本页把 ?room=/?invite= 交给 /meeting: 旧入会卡片(能锁定房间、能显示"进行中")
//     已随之删除, 名字取自服务端验签身份, 那张卡片上再没有需要人确认的东西。
//
// 【本页也承接邀请链接】?room=<房间号>&invite=<凭证> 与 ?code=<会议编号> 会切到加入分段并
// 回填(见 readEntry): 主持人在会中点「邀请」复制的就是这种地址, 旧址 /join 也重定向到这里。
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Button, Checkbox, Input, Select, Tooltip } from "antd";
import { useLocation, useNavigate } from "react-router-dom";
import { startUpdateCheck } from "../../core/updateCheck.js";
import { useMinutes } from "../MinutesContext.jsx";
import { createMinute, fmtMDHM, fetchJoinTicket } from "../api.js";
import { PLATFORM_PATHS } from "../routes.jsx";
import { gotoMinuteTab } from "../../core/portalTabs.js";
import { POPUP_CLASS } from "../antdTheme.js";
import { toast } from "../toast.jsx";
import Icon from "../icons.jsx";
import silanLogo from "../../assets/silan.png";
// 上一场会还开着时的"回到会议"记忆(误触门户刷新的救援), 见 core/liveMeeting.js
import { readLiveMeeting, forgetLiveMeeting } from "../../core/liveMeeting.js";
// 回会横幅挂出前先探会况(/api/room-status 无需令牌, authedFetch 只是复用同源通道)
import { authedFetch } from "../../core/api/joinToken.js";
// .fm/.field-err 等表单类与本页的 nm-* 卡同类, 都在 peripherals.css
import "./peripherals.css";

/** 必填项与它的中文名: 校验失败时要能指名道姓, 只说"请完善表单"等于没说。
 *  动词按控件类型给 —— 输入框是"请填写", 下拉是"请选择"; 统一成"请填写"会让下拉
 *  弹出一句"请填写集团组织", 像是没认出处那个控件。 */
const REQUIRED = [
  ["title", "会议主题", "请填写"],
  ["companyKey", "集团组织", "请选择"],
  ["categoryKey", "会议类别", "请选择"],
];

/** 档案号长什么样: SL-<YYYYMMDD>-<随机段>。只认这个前缀, 不去严格校验长度——
 *  写死 8 位十六进制等于赌 gateway 的取号规则永不变, 变了就是"编号明明没错却进不去"。 */
const CODE_PREFIX = /^sl-/i;

/**
 * 从地址栏读"这一次进来是想加入哪场会"。
 * 三种写法都要认: 邀请链接在会中生成的是 ?room=<房间号>&invite=<凭证>, 旧址 /join 重定向
 * 过来时参数原样保留, 而按档案号分享出去的是 ?code=SL-…。
 * 凭证只在挂载瞬间读一次(与 MeetingPage 冻结 boot 同理): 它是一次性的入会意图,
 * 不该随着后续的地址栏同步再被读第二遍。
 */
function readEntry(search) {
  let code = "";
  let invite = "";
  try {
    const q = new URLSearchParams(search);
    code = (q.get("code") || q.get("room") || "").trim();
    invite = q.get("invite") || "";
  } catch {
    /* 取不到 URL: 按"没有入会意图"处理, 停在发起分段 */
  }
  return { code, invite };
}

export default function NewMeetingPage() {
  const navigate = useNavigate();
  const { search } = useLocation();
  const { companies, categories, dictLoading, identity, me, isAdmin } = useMinutes();

  const [entry] = useState(() => readEntry(search));

  // 上一场会还开着(sessionStorage 有记忆)就给一张"回去"的牌: 误触门户刷新会把人
  // 打回这张表单, 会中的房间号与入会凭证(core/liveMeeting.js 存的)原样带回。
  // 带着邀请意图(?room=&invite=)进来的人不需要它 —— 那本身就是一场要新进的会。
  const [live, setLive] = useState(null);

  // 记忆只在 effect 里读, 不放 useState 初值: 从会议室点「结束会议」跳回来时, 本页的
  // render 早于会议室的卸载 cleanup(React 先渲染新页、再在同一个 commit 里跑旧页的
  // destroy) —— 初值阶段必然读到"还没来得及清掉"的旧记忆, 横幅先挂出来一次, 能不能
  // 撤下全押在下面那次一次性探测上。挪进 effect 后读到的一定是清理之后的状态:
  // 主动散会=根本不出现, 整页刷新(卸载钩子不跑)=照样有牌。
  //
  // 顺带把探测并进来, 横幅只在"确认还在开"之后才画: 记忆只是"离开页面那一刻"的快照,
  // 会议可能在记忆之后已经散了(主持人离会即散会)。探到没在开就清掉记忆 —— 否则横幅
  // 把人引过去、准入闸再 403, 等于拿一块坏路牌把人往沟里带。探测失败按"还有会"处理
  // (不拦人), 最终裁决交给入会准入闸。
  useEffect(() => {
    if (entry.code) return;
    const memo = readLiveMeeting();
    if (!memo?.room) return;
    let cancelled = false;
    authedFetch(`/api/room-status?room=${encodeURIComponent(memo.room)}`)
      .then((r) => r.json())
      .then((j) => {
        if (cancelled) return;
        if (j && j.active === false) forgetLiveMeeting();
        else setLive(memo);
      })
      .catch(() => {
        if (!cancelled) setLive(memo);
      });
    return () => {
      cancelled = true;
    };
    // entry.code 在挂载期不变(邀请意图来自地址栏); 依赖留空 = 每次进本页探一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 回到进行中的会议: 先清记忆再跳 —— 进房成功后会议室会重新写; 回不去(已散场/
   * 凭证失效)就让它消失, 横幅不该一直挂在表单上勾人。 */
  const resumeLive = () => {
    if (!live) return;
    forgetLiveMeeting();
    const q = new URLSearchParams({ room: live.room });
    if (live.invite) q.set("invite", live.invite);
    navigate(`${PLATFORM_PATHS.meeting}?${q}`, { replace: true });
  };

  // 服务端身份优先, 退回门户/上次入会名字; "匿名"不是人名, 不该被当成主持人
  const suggestedName = identity && identity !== "匿名" ? identity : me && me !== "匿名" ? me : "";

  const [form, setForm] = useState(() => ({
    title: "",
    // 集团组织刻意不预选: 它是纪要的归档分区, 默认落一家组织 = 替用户做了一个他没做
    // 过的归属决定(原来会顺着侧栏的范围切换器带上 scope)。这一栏必填, 且选项来自组织
    // 字典(不在此处写死个数), 多点一下的成本远低于一场会归错组织之后再迁档。
    companyKey: "",
    categoryKey: "",
    background: "",
    restricted: false,
    // 进会议室后是否**自动开启**语音转文字(字幕/转写/问答的数据源)。默认开: 绝大多数人
    // 建会就是为了拿纪要, 而进了会还得手动点一下开关是白多一步。取消勾选则进去时是关的
    // —— 与开关本身一样, 会中随时可改, 且改的是全房间共享的会议级状态。
    transcribe: true,
  }));
  const [errors, setErrors] = useState({});
  const [fatal, setFatal] = useState("");
  const [submitting, setSubmitting] = useState(false);
  // 同一页两件事: new = 建档并开场, join = 凭会议编号加入别人开场的会。
  // 地址栏带了房间号/编号(邀请链接)时直接落在加入分段 —— 受邀的人是来开会的,
  // 让他先看见一张建档表单等于要他自己想清楚该点上面哪颗圆钮。
  const [mode, setMode] = useState(() => (entry.code ? "join" : "new"));
  const [join, setJoin] = useState(() => ({ code: entry.code }));
  const [joinErrors, setJoinErrors] = useState({});
  // 查出来是"已结束的会"时的专属提示(与 fatal 分开: 这不是失败, 是不该让你进)
  const [ended, setEnded] = useState(null);
  // 进房那一刻的麦克风/摄像头。读写的就是 MeetingPage 首挂载时取用的那一份 localStorage
  // (键一致、口径一致: 麦克风只有显式关过 "0" 才是关, 摄像头只有显式开过 "1" 才是开),
  // 所以这里拨一下等于替用户预置好入会设备, 而不是长出第二套平行设置 —— 进房后照旧随时可改。
  const [micOn, setMicOn] = useState(() => localStorage.getItem("lm_join_mic") !== "0");
  const [camOn, setCamOn] = useState(() => localStorage.getItem("lm_join_cam") === "1");

  const set = (k, v) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => (e[k] ? { ...e, [k]: undefined } : e));
  };

  const toggleMic = () => setMicOn((v) => { localStorage.setItem("lm_join_mic", v ? "0" : "1"); return !v; });
  const toggleCam = () => setCamOn((v) => { localStorage.setItem("lm_join_cam", v ? "0" : "1"); return !v; });

  // 发版后自动换新代码: 离会落点是本页(见 MeetingPage 的 onLeave), 旧版由入会卡片
  // 承担这件事。刻意只在表单还空着时刷 —— 填到一半页面自己没了, 比代码旧一秒严重得多。
  // 订阅只开一次: startUpdateCheck 发现新版回调后就停, 若把表单值放进依赖、每次键入都
  // 重订阅, 恰好会在"用户刚开始填"的瞬间把唯一一次刷新机会洗掉。表单现值走 ref 读。
  const formBlankRef = useRef(true);
  formBlankRef.current = !form.title && !form.background && !join.code;
  useEffect(() => {
    const stop = startUpdateCheck(() => {
      if (formBlankRef.current) location.reload();
    });
    return stop;
  }, []);

  const submit = useCallback(async () => {
    if (submitting) return;
    const missing = {};
    for (const [k, label, verb] of REQUIRED) {
      if (!String(form[k] ?? "").trim()) missing[k] = `${verb}${label}`;
    }
    setErrors(missing);
    // 缺什么只逐栏标红 + 栏下写一句: 不再往右上角飘一条红 toast —— 它与栏下的
    // "请填写会议标题"是同一句话说两遍, 而且会把人的视线从表单上拽走。
    if (Object.keys(missing).length) return;
    // 主办部门/地点/参会名单已下线: 不采集、不落库(服务端建档入口同样会丢弃这三项)
    // trim 前统一 String() 兜底: 曾有线上半成品包把这里的值弄成非字符串直接炸提交的事故
    const body = {
      title: String(form.title ?? "").trim(),
      companyKey: form.companyKey,
      categoryKey: form.categoryKey,
      // 空串一律传 undefined: gateway 的建档是"补录"复用的, undefined=不改这一列,
      // ''/null=清空这一列。留空的次要字段不该把已有档案抹掉。
      background: String(form.background ?? "").trim() || undefined,
      visibility: form.restricted ? "restricted" : "normal",
    };
    setSubmitting(true);
    setFatal("");
    try {
      const r = await createMinute(body);
      if (!r?.room) throw Object.assign(new Error("建档成功但未取回会议编号，请重试"), { status: 0 });
      toast.success(`已建档 ${r.code || ""}，正在进入会议室…`);
      // replace: 建完档再按后退回到一张已提交过的空表单没有意义, 还容易二次建档
      const q = new URLSearchParams({ room: r.room });
      if (suggestedName) q.set("identity", suggestedName);
      // 「语音转文字」勾了才带参数: 不勾 = 不带 = 与历史默认(进房不开转写)完全一致,
      // 于是这条新链路对老的 /join 入口零影响。它是"建档→入会"这一跳的一次性意图,
      // MeetingPage 取用后会从地址栏摘掉(会中刷新或把链接转给别人, 都不该再替人开转写)。
      if (form.transcribe) q.set("transcribe", "1");
      navigate(`${PLATFORM_PATHS.meeting}?${q}`, { replace: true });
    } catch (e) {
      // 建档失败必须留在表单里: 用户填的标题/背景不能因为一次 502 就重敲一遍
      setSubmitting(false);
      setFatal(
        e.status === 401
          ? `${e.message}。请从门户进入后再发起会议。`
          : e.message || "建档失败，请稍后重试"
      );
    }
  }, [form, navigate, submitting, suggestedName]);

  /** 切段时把两段的报错一起清掉: 留在屏上的红条会被读成"这一项也没填" */
  const switchMode = (next) => {
    setMode(next);
    setFatal("");
    setErrors({});
    setJoinErrors({});
    setEnded(null);
  };

  const submitJoin = useCallback(async () => {
    if (submitting || !suggestedName) return;
    const code = String(join.code ?? "").trim();
    const missing = {};
    if (!code) missing.code = "请填写会议编号";
    // 编号栏只收编号: 2026-11-04 实发 —— 有人把整条入会链接粘进这里, 它不匹配 SL- 前缀
    // 就按"裸房间号"原样放行, 整条 URL 被压成房间名建了一场垃圾会议(粘进的那刻意图
    // 明明是入会, 却"当上"了自己不认识的主持人)。带 : / ? # & = 或空白的必不是编号。
    else if (/[\s:/?#&=]/.test(code)) {
      missing.code =
        "请只填写会议编号（SL- 开头）；若是主持人发来的邀请链接，请直接点开链接，或只复制链接里 SL- 开头的编号";
    }
    setJoinErrors(missing);
    if (Object.keys(missing).length) return;
    setSubmitting(true);
    setFatal("");
    setEnded(null);
    try {
      // 编号 → 房间 + 入会凭证: 权限判定与兑换都在服务端一次做完(见文件头与 api.js)。
      // 前端不再"查详情读 roomName", 因此也不再有机会把门票转手给别人。
      // 邀请凭证分支必须先于 SL- 前缀判断: 房间号现在就是会议编号(gateway 建档时生成
      // SL-…), 邀请链接 ?room=SL-…&invite=… 回填的编号同样以 SL- 开头 —— 若先判前缀,
      // 手里的凭证会被丢掉而改走"编号换票", 换票只认 vis=full, 受邀人就会被误报
      // "该会议未对你开放"(凭证在手却没带上的静默失效)。
      let room = code;
      const q = new URLSearchParams();
      if (code === entry.code && entry.invite) {
        // 邀请链接原样进入: 编号没被改动, 手里的凭证与它配对, 直接交下去 —— 裸 ?room=
        // 从入会收紧起服务端不放行, 丢了它等于链接作废。
        // 只在"没改过输入框"时才带: 改成另一间房后再带上一间的凭证, 服务端会拒,
        // 而那句"该会议未对你开放"会被读成"主持人的链接是坏的"。
        q.set("invite", entry.invite);
      } else if (CODE_PREFIX.test(code)) {
        const t = await fetchJoinTicket(code);
        room = String(t?.room ?? "").trim();
        if (!room) throw Object.assign(new Error("该会议编号还没有对应的会议室，请向主持人索取邀请链接"), { status: 404 });
        if (t.invite) q.set("invite", t.invite);
      }
      q.set("room", room);
      // 与发起段同一口径: 名字取服务端验签身份(提交前已确保非空), 直接交给会议室。
      q.set("identity", suggestedName);
      // replace: 进房后按后退不该回到这张填好的表单(旧版入会也不产生历史记录)
      navigate(`${PLATFORM_PATHS.meeting}?${q}`, { replace: true });
    } catch (e) {
      // 409 = 服务端判定这场已散场(判据在台账里, 比前端拿详情字段自己猜可靠):
      // 仍然落到"这场会已结束"那块提示, 而不是混进泛化的红条 —— 用户下一步要做的事
      // 完全不同(去纪要库回看, 而不是找主持人)。
      if (e?.status === 409) {
        setEnded({ code, at: e.payload?.endedAt ?? null });
        setSubmitting(false);
        return;
      }
      setSubmitting(false);
      // 文案一律用服务端给的: 涉密(none)与查无此档同形、未授权提示去要链接, 这些区分只有
      // 判权限的那一层说得准, 前端重抄一遍必然漂移。
      //
      // 展示位置分两类: 403/404 是服务端对**这一栏填的值**的判决(编号不存在/没建档/未对你开放),
      // 就该和"请填写会议编号"长在同一个位置 —— 栏下红字 + 输入框标红, 视线落在要改的那一栏;
      // 其余(超时、网关 5xx)不是改编号能解决的, 仍走卡内的通栏提示。
      const msg = e?.message || "加入失败，请稍后重试";
      if (e?.status === 403 || e?.status === 404) setJoinErrors({ code: msg });
      else setFatal(msg);
    }
  }, [entry, join, navigate, submitting, suggestedName]);

  // 文案取舍: 这屏是"填完就走"的表单, 只留在提交前必须看到的话。
  // 原来卡片顶那段"会议本体由自建会议系统承载、这里登记的是归属与类别…"的机制说明、
  // 按钮后那句"房间号即会议编号；麦克风/摄像头沿用上次设置"都已删 —— 它们讲的是系统
  // 内部怎么分工, 对"该填哪几栏"没有增量信息(口径说明归工作台)。
  // 视觉走的是入会页 .pj-card 那一套(玻璃卡 + 品牌头 + 渐变主按钮), 但底色是亮的,
  // 类名自成一组 nm-*, 定义在 peripherals.css。

  // 超管是治理身份, 不下场开会: 侧栏入口已对管理员隐藏, 走到这一屏的只可能是旧链接/
  // 手敲地址 —— 这里给拒绝态而不是表单(服务端两道闸同样会拒, 见 token-service)。
  if (isAdmin) {
    return (
      <div className="page nm-page">
        <div className="nm-card">
          <div className="nm-head">
            <img className="nm-logo" src={silanLogo} alt="SiLan" title="SiLan" />
            <div className="nm-heading">
              <h1>发起 / 加入会议</h1>
              <p>当前身份为超级管理员</p>
            </div>
          </div>
          <div className="nm-sep" />
          <div className="nm-alert">
            <Icon name="warn" />
            超级管理员账号不参与会议的发起与加入 —— 该账号用于全库数据洞察与授权审批。
            如需开会或入会，请使用普通成员账号。
          </div>
          <div className="nm-actions">
            <button type="button" className="nm-submit" onClick={() => navigate(PLATFORM_PATHS.dashboard, { replace: true })}>
              <Icon name="dash" />
              返回工作台
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <form
      className="page nm-page"
      onSubmit={(e) => {
        e.preventDefault();
        if (mode === "new") submit();
        else submitJoin();
      }}
    >
      {/* 模式切换 = 卡外两颗圆钮。刻意不嵌进卡片里: 它决定的是"这一屏答哪道题",
          属于标题之上的层; 卡片只装那道题的字段。图标沿用下方主按钮那一组
          (🎥 开场 / 👥 加入), 于是圆钮与按钮是同一个动作的两种尺寸, 不必再读文字。
          纯图标钮必须给出文字说明, 所以说明挂在 Tooltip 上而不是 native title: 后者
          要悬停约一秒才出、样式与字号不受平台主题控制, 而且这里的两句话要说清"选完
          之后这一步会发生什么"(建档进会议室 / 用编号入会), 不只是一个名字。
          aria-label 照留 —— Tooltip 的浮层是给眼睛的, 读屏软件认的是属性。
          朝上弹(placement="top"): 这两颗钮就在卡片上沿, 往下弹会盖住卡片标题与第一批字段,
          而那正是悬停时最不该挡住的地方。 */}
      <div className="nm-modes" role="group" aria-label="会议方式">
        <Tooltip title="发起新会议：登记归属与类别，建档后直接进入会议室" placement="top">
          <button
            type="button"
            className={`nm-mode${mode === "new" ? " on" : ""}`}
            aria-label="发起新会议"
            aria-pressed={mode === "new"}
            onClick={() => switchMode("new")}
          >
            <Icon name="cam" />
          </button>
        </Tooltip>
        <Tooltip title="加入会议：填入会议编号，以参会人身份进入会议室" placement="top">
          <button
            type="button"
            className={`nm-mode${mode === "join" ? " on" : ""}`}
            aria-label="加入会议"
            aria-pressed={mode === "join"}
            onClick={() => switchMode("join")}
          >
            <Icon name="people" />
          </button>
        </Tooltip>
      </div>

      <div className="nm-card">
        <div className="nm-head">
          <img className="nm-logo" src={silanLogo} alt="SiLan" title="SiLan" />
          <div className="nm-heading">
            <h1>{mode === "new" ? "发起会议" : "加入会议"}</h1>
            <p>{mode === "new" ? "登记归属与类别，建档后直接进入会议室" : "填入会议编号，以参会人身份进入会议室"}</p>
          </div>
        </div>
        <div className="nm-sep" />

        {/* 误触刷新后的救援入口: 上面的表单是"新进一场", 这条横幅是"回上一场"。
            放在卡片最上面 —— 它的优先级高于任何一栏表单, 用户点它就完事。 */}
        {live ? (
          <div className="nm-live" role="status">
            <span className="nm-live-dot" aria-hidden="true" />
            <span className="nm-live-text">你有一场进行中的会议（{live.room}）</span>
            <button type="button" className="nm-live-btn" onClick={resumeLive}>
              回到会议
            </button>
          </div>
        ) : null}

        {/* 两段都把名字取成只读的验签身份, 所以"没身份"这条警告也提到共用层:
            在发起段它是"服务端会拒建档", 在加入段它是"没法以参会人入会"。 */}
        {!suggestedName ? (
          <div className="nm-alert">
            <Icon name="warn" />
            {mode === "new"
              ? "未识别到身份，服务端会拒绝匿名建档 —— 请从门户进入，或先以真实身份入过一次会。"
              : "未识别到身份，无法以参会人身份入会 —— 请从门户进入，或先以真实身份入过一次会。"}
          </div>
        ) : null}

        {mode === "new" ? (
          <>
            <div className="fm">
              <div className="f full">
                <label>主持人</label>
                {/* 只读展示: 建档时服务端按验签身份强制写 Meeting.Host(先到先得), 手填无效 */}
                <Input value={suggestedName || "未识别"} readOnly tabIndex={-1} />
              </div>

              <div className="f full">
                <label>
                  会议主题 <i className="nm-req">*</i>
                </label>
                <Input
                  status={errors.title ? "error" : undefined}
                  value={form.title}
                  onChange={(e) => set("title", e.target.value)}
                  placeholder="例如：沟槽深度异常复测结果确认"
                />
                {errors.title ? <span className="field-err">{errors.title}</span> : null}
              </div>

              <div className="f">
                <label>
                  集团组织 <i className="nm-req">*</i>
                </label>
                <Select
                  className="fm-ctl"
                  status={errors.companyKey ? "error" : undefined}
                  popupClassName={POPUP_CLASS}
                  value={form.companyKey || undefined}
                  placeholder={dictLoading ? "加载中…" : "请选择"}
                  onChange={(v) => set("companyKey", v ?? "")}
                  options={companies.map((c) => ({ value: c.key, label: c.name }))}
                />
                {errors.companyKey ? <span className="field-err">{errors.companyKey}</span> : null}
              </div>

              <div className="f">
                <label>
                  会议类别 <i className="nm-req">*</i>
                </label>
                <Select
                  className="fm-ctl"
                  status={errors.categoryKey ? "error" : undefined}
                  popupClassName={POPUP_CLASS}
                  value={form.categoryKey || undefined}
                  placeholder={dictLoading ? "加载中…" : "请选择"}
                  onChange={(v) => set("categoryKey", v ?? "")}
                  options={categories.map((c) => ({ value: c.key, label: c.name }))}
                />
                {errors.categoryKey ? <span className="field-err">{errors.categoryKey}</span> : null}
              </div>

              <div className="f full">
                <label>议题背景(可留空)</label>
                <Input.TextArea
                  rows={2}
                  value={form.background}
                  onChange={(e) => set("background", e.target.value)}
                  placeholder="本次要确认什么问题、需要谁的结论"
                />
              </div>

              <div className="f full nm-secure">
                <Checkbox checked={form.restricted} onChange={(e) => set("restricted", e.target.checked)}>
                  涉密会议
                </Checkbox>
                <span className="nm-secure-hint">勾选后只有进过会议室的人看得到，查阅申请由管理员审批</span>
              </div>

              <div className="f full nm-secure">
                <Checkbox checked={form.transcribe} onChange={(e) => set("transcribe", e.target.checked)}>
                  语音转文字
                </Checkbox>
                <span className="nm-secure-hint">进入会议室即自动开始转写与字幕，会中可随时关</span>
              </div>
            </div>
          </>
        ) : (
          <div className="fm">
            <div className="f full">
              <label>参会人</label>
              {/* 与主持人栏同一口径: 名字取服务端验签身份, 只读展示。这一栏是字幕上的
                  说话人、散会后并进门单的那个名字, 手敲等于自报身份 —— 所以不给改。 */}
              <Input value={suggestedName || "未识别"} readOnly tabIndex={-1} />
            </div>

            <div className="f full">
              <label>
                会议编号 <i className="nm-req">*</i>
              </label>
              <Input
                status={joinErrors.code ? "error" : undefined}
                value={join.code}
                onChange={(e) => {
                  setJoin((j) => ({ ...j, code: e.target.value }));
                  setEnded(null);
                  // 改了编号 = 服务端上一条判定已作废: 留着会让下一句被读成"这个号也被拒过"
                  setJoinErrors((x) => (x.code ? { ...x, code: undefined } : x));
                }}
                placeholder="SL-20260924-874d95e1"
              />
              {joinErrors.code ? <span className="field-err">{joinErrors.code}</span> : null}
            </div>
          </div>
        )}

        {ended ? (
          <div className="nm-alert">
            <Icon name="warn" />
            <span>
              会议 {ended.code}
              {ended.at ? ` 已于 ${fmtMDHM(ended.at)}` : " 已经"}结束，不能再加入。
              <Button
                className="nm-alert-link"
                type="link"
                size="small"
                onClick={() => gotoMinuteTab(navigate, PLATFORM_PATHS.minute(ended.code))}
              >
                查看该场纪要
              </Button>
            </span>
          </div>
        ) : null}

        {fatal ? (
          <div className="nm-alert nm-alert-err">
            <Icon name="warn" />
            {mode === "new" ? `建档失败：${fatal}` : fatal}
          </div>
        ) : null}

        {/* 设备开关紧贴主按钮上方 —— 与 /join 那张卡同一个位置: 它说的是"点下去进房时
            麦克风/摄像头是什么状态", 离主按钮最近才读得出这层因果。两段都用得上, 故放在
            共用层(发起→/meeting、加入→/join→/meeting 读的都是这一份设置)。 */}
        <div className="nm-dev">
          <button
            type="button"
            className={`nm-dev-btn${micOn ? "" : " off"}`}
            title={micOn ? "进入会议室时麦克风为开，点按关闭" : "进入会议室时麦克风为关，点按开启"}
            aria-pressed={micOn}
            onClick={toggleMic}
          >
            <Icon name="mic" />
            <span>{micOn ? "麦克风开启" : "麦克风关闭"}</span>
          </button>
          <button
            type="button"
            className={`nm-dev-btn${camOn ? "" : " off"}`}
            title={camOn ? "进入会议室时摄像头为开，点按关闭" : "进入会议室时摄像头为关，点按开启"}
            aria-pressed={camOn}
            onClick={toggleCam}
          >
            <Icon name="cam" />
            <span>{camOn ? "摄像头开启" : "摄像头关闭"}</span>
          </button>
        </div>

        <div className="nm-actions">
          {mode === "new" ? (
            <button type="submit" className="nm-submit" disabled={submitting}>
              <Icon name="cam" />
              {submitting ? "建档中…" : "建档并进入会议室"}
            </button>
          ) : (
            <button type="submit" className="nm-submit" disabled={submitting || !suggestedName}>
              <Icon name="arrow" />
              {submitting ? "正在进入…" : "加入会议"}
            </button>
          )}
        </div>
      </div>
    </form>
  );
}

// 纪要详情(/minutes/:code) —— 原型 PAGES.detail(第 1435-1588 行)+ metaHead/lockPanel
// (第 1403-1433 行)的 React 版。页面对照着原型逐块抄: 结构、文案、控件一律以原型为准,
// 原型没有的按钮与页签一律不做(附件是正文面板里的一块, 不是页签 —— 原型 tabDefs 只有三项)。
//
// 两条贯穿全页的口径, 后面每处判断都能回溯到它们:
//
// 1) 权限只看后端返回的 vis / contentMasked, 这一层不重算任何规则。
//    "能不能读正文""能不能改"的判据在 gateway 的 minuteVisExpr 与 token-service 的
//    editPermissionOf 里, 前端手抄一份就会出现两套口径漂移(历史会议页已经为此返工过一次)。
//    vis='meta' 时整页只渲染目录头卡 + 上锁块 —— 页签、转写、录音、附件一个都不构造,
//    连请求都不发。原因不是"省一次请求", 而是那些子接口(/api/transcript-history 等)
//    走的是开会那套鉴权, 平台这边一旦去拉, 等于替一个没被授权的人试探边界。
//
// 2) 路径参数 :code 可以是档案号, 也可以是 minuteId / meetingId(见 gateway 的
//    minuteKeyWhere) —— 列表上"待归档"的行没有档案号, 只认 code 的话点那一行就只能报错。
//    但附件与查阅申请这些端点只认档案号(gateway 没有 id→归属 的反查), 所以未建档的场次
//    在附件块里显示"尚未建档", 上锁块里也不给「申请查阅」按钮。
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Button, Input, Modal, Popover, Radio, Segmented, Select, Tabs } from "antd";
import { useMinutes } from "../MinutesContext.jsx";
import {
  getMinute, updateMinute, regenerateMinute, createAccessRequest,
  deleteAttachment, attachmentDownloadUrl, requestAttachmentUploadUrl,
  getMinuteRevisions, listAccessGrants, revokeAccessGrant,
  fmtDur, fmtYMDHM, fmtMD,
} from "../api.js";
import { closePortalTab, openPortalTab, setPortalTabTitle } from "../../core/portalTabs.js";
import { PLATFORM_PATHS, AI_SEARCH_ENABLED } from "../routes.jsx";
import { POPUP_CLASS } from "../antdTheme.js";
import useResource from "../useResource.js";
import Icon from "../icons.jsx";
import { toast } from "../toast.jsx";
import { CompanyTag, CategoryTag, Avatar } from "../components/Tags.jsx";
import { Failed, Loading } from "../components/PageState.jsx";
import ConfirmModal from "../components/ConfirmModal.jsx";
import AttendeeEditModal from "../components/AttendeeEditModal.jsx";
import GrantAccessModal from "../components/GrantAccessModal.jsx";
import { useTranscript, speakerOf } from "../components/useTranscript.js";
import { getMeetingQa, getMeetingChat, fmtSize, getRecordingUrl, isPlayable } from "../../core/api/recording.js";
import { askQaStream } from "../../core/api/qa.js";
import { QaComposer, QaWelcome, QaCoverageNote } from "../../meeting/QaShared.jsx";
import { avColor } from "../../meeting/avatarColor.js";
import { exportTranscript } from "../../core/transcript/export.js";
import { buildPlaybackAxis, gsecFor, localSecFor, findActiveIndex, seekSecAtChar, wallOffsetSec } from "../../core/transcript/playback.js";
import Markdown from "../../meeting/Markdown.jsx";
// peripherals.css 不是"别的页面才需要"的样式: 它 §① 那一组 `.plf .qa-*` 浅色化中和正是
// 本页「提问」页签要复用会中问答组件的前提。曾经这里只靠 routes.jsx 静态 import 了
// AiSearchPage 才"顺带"把这份 CSS 带进来 —— 一旦哪天改成按路由懒加载, 详情页的问答就会
// 变成白底白字。显式 import 才对(样式在 Vite 里是全局副作用, 不受模块图裁剪)。
import "./peripherals.css";
import "./detail.css";

/**
 * 页签定义: 前两个照原型 tabDefs; 后两个是"动作"与"记录"的一对 —— 刻意不让它们都叫"问答"
 * (两者装的都是**你自己**的提问, "我的"这个词分不开它们, 能分开的是"现在要问的"和"已经存下来的")。
 * 「提问」即本加的当场提问入口(见 AskTab), 排在「问答记录」前面: 想问的人不必先划过一屏旧答案。
 * 「聊天」是把会中「聊天」面板的留档搬进来到此回看(见 ChatTab) —— 排在最后: 它是那场比赛的
 * 旁路记录, 排在纪要/转写/问答这些主内容前面会本末倒置。
 */
const TABS = [
  { k: "body", n: "AI 纪要" },
  { k: "trans", n: "转写原文" },
  { k: "ask", n: "提问" },
  { k: "qa", n: "问答记录" },
  { k: "chat", n: "聊天" },
  { k: "revisions", n: "修改记录" },
];
/** 内容区是 flex 列(列表在上、输入卡在下)的那两个页签: 需要 .pane-fill 把高度链续到底 */
const FILL_PANES = new Set(["qa", "ask"]);
/** 页签卡体的内边距(与右侧各卡一致) */
const BD_STYLE = { padding: "16px 18px" };
/**
 * 转写屏例外(只在卡片吸顶时生效): 上内边距必须是 0。
 * 卡体是两层 .card-bd 嵌套(外层 16/18 + 内层 16), 而 sticky 的悬浮条爬不出自己包含块的
 * padding box —— .tr-bar 的 margin-top:-16 只顶掉了内层那 16px, 外层这 16px 成了它的天花板。
 * 留着就会在页签条下方露出 16px 高的缝, 滚过的正文从缝里切成半行(实测现象)。
 * 详见 detail.css 的 .tr-bar; 未吸顶时工具条不悬浮, 这个例外也就不需要, 两边都要按 pin 判。
 */
const BD_STYLE_TRANS = { padding: "0 18px 16px" };
/**
 * 页签的高度链全在 detail.css 开头那组 .card-flex.pin 规则里: 三个页签共用同一条,
 * 卡片高度与当前停在哪个页签无关。原先这里有一组只给问答页签用的 QA_* 行内 flex, 是因为
 * 换 antd Tabs 后 CSS 的直系子选择器够不到 .ant-tabs-body-holder 等中间层 —— 现在那几层
 * 已按类名在 CSS 里补齐, JSX 侧只留内边距这类真正的"内容样式"。
 */
/** 密级三态; 取值必须是 gateway 认的那三个词, 标签只是给人看的解释 */
const VIS_OPTIONS = [
  { k: "normal", n: "常规 · 按参会名单放行", tip: "主持人、门单内的人、管理员可读" },
  { k: "open", n: "公开 · 全员可读", tip: "任何登录的人都能读正文, 不需要申请" },
  { k: "restricted", n: "涉密 · 仅参会人", tip: "非参会人完全不可见, 也不在接受查阅申请之列" },
];

/** 转写列表一屏渲染上限: 长会能有两三千条, 全塞进 DOM 会让切页签明显卡顿 */
const TRANSCRIPT_CHUNK = 200;

/**
 * 重新生成的轮询节奏。必须有上限: 服务端自己有 MINUTE_GEN_DEADLINE_MS 兜底与
 * GenAttempts 熔断, 前端无限轮等于在一个已经判死的任务上一直打接口, 而且用户看不到
 * "到底还在不在做" —— 到顶之后把结论交回给人(一个手动刷新按钮), 比继续静默转圈诚实。
 * 递增间隔(3/5/8/12/15s)是为了前几轮快速确认"秒回的成功", 后面退避避免长任务刷屏。
 */
const REGEN_DELAYS = [3000, 5000, 8000, 12000, 15000];
const REGEN_MAX_TRIES = 10;

const extOf = (name) => String(name ?? "").split(".").pop()?.toLowerCase() ?? "";
/** 附件角标按扩展名分两档(原型: .xlsx -> ic-xls, 其余 ic-doc) */
const extIconClass = (name) => (["xls", "xlsx", "csv"].includes(extOf(name)) ? "ic ic-xls" : "ic ic-doc");

/** 墙上时间戳 -> ISO 串(详情接口给的是 'YYYY-MM-DD HH:mm[:ss]', Date.parse 两种都吃) */
const toMs = (v) => {
  if (typeof v === "number") return v;
  const t = Date.parse(String(v ?? "").replace(" ", "T"));
  return Number.isFinite(t) ? t : NaN;
};
const clockOf = (ms) => (Number.isFinite(ms) ? fmtDur(Math.max(0, ms / 1000)) : "—");
/** 墙上时间戳 -> HH:MM(只给行内 title 用: 列表时间列是相对值, 对表这件事交给悬停) */
const hhmm = (ms) => {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? "—" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
/**
 * 时长秒 -> 人话("9 分 04 秒")。侧栏「会议时长」专用: fmtDur 的 "9:04" 挨着
 * "09:10–09:15" 会被读成钟表时刻(2026-10 用户反馈"内容不够具体"), 数字没错, 载体错了。
 * 播放器/转写行那些 m:ss 保持原样 —— 那里的上下文(进度条、时间列)不会误读。
 */
const durCn = (sec) => {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
  if (h) return `${h} 小时 ${m} 分`;
  return m ? `${m} 分 ${String(s).padStart(2, "0")} 秒` : `${s} 秒`;
};
/**
 * 会议时长的秒数(轴总长的候选之一)。三个来源各有可能缺失, 取最大:
 *   durationMin  列表派生列, 恒有但只精确到分钟
 *   startedAt→endedAt  场次墙钟, 未结束时没有
 *   末句转写     转写还没加载时没有
 * 取最大而不是取"最权威的那个", 是因为轴必须容得下所有已有的刻度 —— 轴短于内容就等于
 * 把最后那几分钟挤出画面外, 而那正是"录音没覆盖到"最该被看见的地方。
 */
function meetingSpanSec(m, segments, originMs) {
  const byMin = Math.round(Math.max(0, Number(m?.durationMin) || 0) * 60);
  const a = toMs(m?.startedAt), b = toMs(m?.endedAt);
  const byClock = Number.isFinite(a) && Number.isFinite(b) && b > a ? Math.round((b - a) / 1000) : 0;
  const last = toMs(segments?.[segments.length - 1]?.endMs);
  const byTr = Number.isFinite(last) && Number.isFinite(originMs) ? Math.round((last - originMs) / 1000) : 0;
  return Math.max(byMin, byClock, byTr);
}

/**
 * 查阅申请弹层。理由选填 —— 前后端都不拦(空串照常落库), 卡片对空理由有 fallback;
 * 占位文案给个示例引导, 但不强制: 有级别和申请人身份, 审批人已经有的看。
 *
 * 级别(read/write)是**诉求**不是权利: 审批人可以只批只读。文案刻意写明"读写"只覆盖
 * 稿件内容 —— 密级、集团组织这类档案字段仍归主持人/管理员, 不然申请人会以为自己
 * 拿到了整篇档案的处置权。
 */
function RequestAccessModal({ open, minute, defaultLevel = "read", onCancel, onDone }) {
  const [reason, setReason] = useState("");
  const [level, setLevel] = useState(defaultLevel);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setReason(""); setLevel(defaultLevel); } }, [open, defaultLevel]);

  const submit = async () => {
    setBusy(true);
    try {
      await createAccessRequest({ code: minute.code ?? minute.meetingId, reason: reason.trim(), level });
      toast.success("申请已提交，等待管理员或该场参会人处理");
      onDone();
    } catch (e) {
      toast.error(e.message || "提交失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal className="plf" open={open} title={defaultLevel === "write" ? "申请升级为读写" : "申请查阅"} width={520} onCancel={onCancel} footer={null}>
      <div className="fm" style={{ gridTemplateColumns: "1fr" }}>
        <div className="f full">
          <label>所需权限</label>
          <Radio.Group
            value={level}
            onChange={(e) => setLevel(e.target.value)}
            disabled={busy}
            options={[
              { value: "read", label: "只读 · 仅查阅正文与录音" },
              { value: "write", label: "读写 · 可修订正文、摘要与关键词" },
            ]}
          />
        </div>
        <div className="f full">
          <label>申请理由(选填，审批人据此判断，会随申请一并留档)</label>
          <Input.TextArea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={4}
            maxLength={500}
            placeholder="例如：需要引用该场关于客户样片节点的结论，用于本周的交付评审。"
          />
        </div>
      </div>
      <div className="snote" style={{ marginTop: 10 }}>
        批准后长期有效并留一条审计；最终给只读还是读写由审批人决定。「读写」仅指稿件内容，
        密级与归属仍由该场主持人或管理员管理。涉密纪要对非参会人完全隐身，不在可申请之列。
      </div>
      <div className="row" style={{ justifyContent: "flex-end", marginTop: 16 }}>
        <Button onClick={onCancel} disabled={busy}>取 消</Button>
        <Button type="primary" onClick={submit} disabled={busy}>
          {busy ? "提交中…" : "提交申请"}
        </Button>
      </div>
    </Modal>
  );
}

/**
 * 头卡。原型在这里分成两个函数(metaHead 第 1403-1418 行 / head 第 1450-1466 行),
 * 差别只有三处: 目录态多一枚「仅目录可见」pill、少了房间 pill、少了右侧按钮。
 * 全局页头已从壳层删掉, 所以本页的抬头必须自带全部定位信息 —— 外部不再补标题。
 */
function HeadCard({ m, masked, companyOf, categoryOf, onBack, children }) {
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-bd" style={{ padding: "16px 18px" }}>
        <div className="row" style={{ gap: 10, marginBottom: 10 }}>
          <Button size="small" title="返回管理库" onClick={onBack} style={{ padding: "5px 7px" }}>
            <Icon name="back" />
          </Button>
          <h2 style={{ fontSize: 19, fontWeight: 700, letterSpacing: "-.3px", lineHeight: 1.4, margin: 0 }}>{m.title || "（未命名会议）"}</h2>
          <span className="mono muted" style={{ fontSize: 12 }}>{m.code || `会议 #${m.meetingId} · 未建档`}</span>
        </div>
        <div className="row" style={{ gap: 9, flexWrap: "wrap" }}>
          <CompanyTag companyOf={companyOf} k={m.companyKey} />
          <CategoryTag categoryOf={categoryOf} k={m.categoryKey} />
          {masked ? (
            <span className="pill" style={{ color: "#a8b1c2", borderColor: "#dfe4ec" }}><Icon name="lock" />仅目录可见</span>
          ) : null}
          {/* 开始时间与「N 分钟」两个 pill 已按要求撤下(2026-10-21): 右侧「会议信息 › 会议时长」
              那两行给的是同一个事实且更准(精确到秒 + 完整起止), 页头不必重复播报一遍。 */}
          <span className="pill"><Icon name="people" />{m.attendeeCount || 0} 人</span>
          <span className="sp" />
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * 上锁面板(原型 lockPanel 第 1419-1433 行)。三种申请态:
 *   pending   -> 只给一条 snote(没有按钮, 等谁处理、批准后怎样, 文案逐字照原型)
 *   已拒绝     -> 原型里没有独立分支(mine 只查 pending), 于是回到「未申请」那一支,
 *                按钮文案仍是 申请查阅 —— 这本身就是"可重提"
 *   没申请过   -> 申请查阅 + 一条 snote
 * requestable=false 是本系统多出来的一态: 那一场还没有 Minute 行, 而查阅申请挂在
 * MinuteId 上 —— 给一个必然 404 的按钮比不给按钮更糟(用户会以为是系统坏了)。
 */
function LockPanel({ m, onApplied }) {
  const [open, setOpen] = useState(false);
  const req = m.myRequest;
  const requestable = m.minuteExists && m.visibility !== "restricted";
  return (
    <div className="card">
      <div className="card-bd">
        <div className="locked">
          <div className="li"><Icon name="lock" /></div>
          <h3>正文、转写原文与录音未对你开放</h3>
          <p>
            你没有出席这场会议，按当前规则只能看到目录。这条规则的依据是<b>参会名单</b>，
            不是人工配置 —— 你在这份名单里，就自动全文可见：
          </p>
          {m.attendees?.length ? (
            <p className="mono" style={{ fontSize: "11.6px", color: "var(--t3)" }}>
              {/* attendees 已含主持人行(Role='host'), hostName 再拼一次就是重名, 用 Set 保序去重 */}
            {[...new Set([m.hostName, ...m.attendees.map((a) => a.name)].filter(Boolean))].join(" · ")}
            </p>
          ) : null}

          {req?.status === "pending" ? (
            <div className="snote" style={{ maxWidth: 520, margin: "14px auto 0", textAlign: "left" }}>
              <Icon name="check" />　你已提交{req.accessLevel === "write" ? "读写" : "查阅"}申请，等待 <b>管理员或该场会议的参会人</b> 处理。批准后长期有效，并留一条审计。
            </div>
          ) : requestable ? (
            <>
              <div style={{ marginTop: 14 }}>
                <Button type="primary" size="small" onClick={() => setOpen(true)}>
                  <Icon name="key" />申请查阅
                </Button>
                <div className="snote" style={{ maxWidth: 520, margin: "10px auto 0", textAlign: "left" }}>
                  填写理由提交申请，管理员同意后长期可读，全程留痕。涉密纪要对非参会人完全隐身，不在可申请之列。
                </div>
              </div>
            </>
          ) : (
            <div className="snote" style={{ maxWidth: 520, margin: "14px auto 0", textAlign: "left" }}>
              {m.visibility === "restricted"
                ? "这是一篇涉密纪要：非参会人不在可申请之列，需要请该场参会人或管理员代为查阅。"
                : "这场会议还没有归档成纪要档案，因此没有可申请的对象；建档后即可申请。"}
            </div>
          )}
        </div>
      </div>
      <RequestAccessModal open={open} minute={m} onCancel={() => setOpen(false)} onDone={() => { setOpen(false); onApplied(); }} />
    </div>
  );
}

/**
 * 录音播放器(原型第 1468-1478 行的 .player) —— 轴是**会议真实时间**, 不是"录音累计"。
 *
 * 为什么必须换掉旧口径: 后端按「语音转文字」的每次开/关切成多段 Recording, 旧实现把它们
 * 首尾相接压平成一条轴, 于是轴上读数与「转写原文」那一列的读数不是同一把尺(转写相对会议
 * 零点, 轴相对录音累计秒)。主持人中途关过一次再打开, 两者就差出几分钟 —— 点一句写着 1:24
 * 的话跳过来, 播放器显示 0:58, 用户只能判断成"跳转错了"。现在两边共用同一个零点
 * (见轴构造处的 originMs), 灰底斜纹那几段就是"这里没有录音"的事实本身, 不再被抹平。
 *
 * 一次只播一段: 播完自动接后一段的起点(空档不播也不等)。段多时给一排「第 N 段」筹码做直达
 * 入口 —— 靠拖那条轴去命中某个 20 秒的段, 是不指望得住的。
 *
 * <audio> 全部 display:none 挂在 .player 外面(控件条不能进 flex)。签名直接取而不走
 * useSignedAudioUrl —— 那个 hook 靠 IntersectionObserver 判定"这一行看得见的", 隐藏的
 * audio 元素永远不 intersect, 链接就永远取不到。
 */
function PlayerCard({ spans, tot, coveredSec, gapSec, seek, onProgress, onMeasured, onPlaying }) {
  const els = useRef([]);
  const appliedRef = useRef(0);
  const railRef = useRef(null);
  // 拖拽开始时的播放态。不能读 ui.playing: 为拖拽而 pause() 会让 onPause 先把它写成 false,
  // 松手时就成了"本来在播, 结果停了"。
  const dragRef = useRef(null);
  // idx -> 待补拨的局部秒。<audio preload="none"> 在元数据到位前设 currentTime 会被浏览器丢掉,
  // 而"拖一下就松手"正是最常见的动作 —— 不记账就会表现为"指针回到开头"。
  const pendRef = useRef({});
  // —— 链接自愈 ——
  // 签名直链有 TTL(token-service 默认 600s), 页面放久了必然过期: 过期后每次 seek 的
  // 补 Range 请求都会 403, <audio> 报错。旧实现把 src 烧成 error 态就再没人管, playAt 被
  // url 门挡住, dial 不执行 —— 表现就是"拖到 9:34 松手, 旋钮弹回 5:11"。
  const lastWantRef = useRef(null); // 被拦下的那次 seek: { recId, i, local, autoplay }
  const lastDialRef = useRef(null); // 最近一次 playAt 的落点, 媒体中途报错时按它回位
  const errTriesRef = useRef({});   // recId -> 连续媒体错误次数(防"重签-再错-再重签"死循环)
  const resigningRef = useRef({});  // recId -> 重签进行中
  const resignFailRef = useRef({}); // recId -> 连续重签失败次数(>=2 不再自动重试)
  const [src, setSrc] = useState({}); // recId -> { url } | { error }
  const [ui, setUi] = useState({ playing: false, idx: 0, cur: 0, rate: 1 });
  const [scrub, setScrub] = useState(null);  // 拖拽中的轴上秒(只显示, 不动音频)
  const [hover, setHover] = useState(null);  // 悬停预览的轴上秒
  // —— 播放中的 60fps 进度(不经过 React state) ——
  // 浏览器只保证 ~4Hz 发一次 timeupdate, 旧实现里滑块就跟着它一跳一跳; 渲染时滑块取值
  // 走 railPos(RAF 刚写进 DOM 的真值), 4Hz 的重渲染才不会把旋钮拽回旧位置再"闪"一下。
  const knobRef = useRef(null);
  const emRefs = useRef([]);
  const railPos = useRef(0);
  const scrubRef = useRef(null);
  scrubRef.current = scrub;
  const idKey = spans.map((s) => s.rec.id).join(",");
  const canScrub = spans.length > 0 && tot > 0;

  useEffect(() => {
    let alive = true;
    spans.forEach((s) => {
      getRecordingUrl(s.rec.id)
        .then((d) => { if (alive) setSrc((m) => ({ ...m, [s.rec.id]: { url: d.url } })); })
        .catch((e) => { if (alive) setSrc((m) => ({ ...m, [s.rec.id]: { error: e.message || "取签名地址失败" } })); });
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idKey]);

  /** 轴上位置(秒) = 该段在轴上的起点 + 文件内已播部分×漂移斜率(gsecFor 处理校准) */
  const gsec = (i, local) => gsecFor(spans[i], local);
  const pctOf = (sec) => (tot > 0 ? Math.max(0, Math.min(100, (sec / tot) * 100)) : 0);
  const cur = gsec(ui.idx, ui.cur);
  // 视觉位置的单一口径: 拖拽中跟指针; 播放中跟 railPos(RAF 逐帧推进, 比 timeupdate 写的
  // ui.cur 新至多一帧); 停着才用 ui.cur。旋钮/填充/读数全部从这里取值, 三方不会互相打架。
  const shown = scrub != null ? scrub : (ui.playing ? railPos.current : cur);
  /** 单段内部的已播比例: 浅蓝=录过但还没听, 实心蓝=听过。空洞不填充, 一眼能分开 */
  const fillOf = (s, at = cur) => {
    const w = s.toSec - s.fromSec;
    if (!(w > 0)) return 0;
    return Math.max(0, Math.min(1, (at - s.fromSec) / w)) * 100;
  };
  /** 轴上某一秒落在哪。空档要在**松手前**就说清会跳到哪一段, 而不是跳完再解释 */
  const describe = (sec) => {
    if (!canScrub) return "本场没有可播的录音";
    const i = spans.findIndex((s) => sec >= s.fromSec && sec < s.toSec);
    if (i >= 0) return `第 ${i + 1} 段 · 已录`;
    const next = spans.findIndex((s) => s.fromSec > sec);
    return next >= 0 ? `未录音 · 松手跳到第 ${next + 1} 段` : "会议末尾 · 无录音";
  };

  /**
   * 播放中用 requestAnimationFrame 逐帧推进滑块: 读 audio.currentTime 直写旋钮 left 与
   * 各段填充 width。timeupdate 只有 ~4Hz(且旧代码还有 0.25s 丢帧阈值), 是"闪动"的根源;
   * 它降级去管低频的事(文字读数、转写高亮)。拖拽中 scrubRef 有值 -> 本循环让位给指针。
   */
  useEffect(() => {
    if (!ui.playing) return undefined;
    let raf = 0;
    const tick = () => {
      const el = els.current[ui.idx];
      if (el && scrubRef.current == null) {
        const g = gsec(ui.idx, el.currentTime);
        railPos.current = g;
        if (knobRef.current) knobRef.current.style.left = `${pctOf(g)}%`;
        spans.forEach((s, k) => {
          const em = emRefs.current[k];
          if (em) em.style.width = `${fillOf(s, g)}%`;
        });
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // gsec/pctOf/fillOf 是随 spans/tot 重建的纯函数, 依赖收敛到这两者即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui.playing, ui.idx, idKey, tot]);

  /** 把第 i 段拨到局部秒(带钳位), 并同步读数与转写高亮 */
  const dial = (i, local) => {
    const el = els.current[i];
    const s = spans[i];
    if (!el || !s) return;
    const hi = s.durSec > 0 ? Math.max(s.localFromSec, s.durSec) : Number.MAX_SAFE_INTEGER;
    const v = Math.min(Math.max(local, s.localFromSec), hi);
    if (el.readyState >= 1) el.currentTime = v;
    else pendRef.current[i] = v;
    railPos.current = gsec(i, v);   // seek 后视觉口径立即跟到新位置, 不等第一帧 RAF
    setUi((x) => ({ ...x, idx: i, cur: v }));
    onProgress?.(gsec(i, v));
  };

  /** 静默重签录音直链(链接自愈)。返回是否真的发起了重签; false = 进行中或已放弃重试。 */
  const resign = (recId) => {
    if (resigningRef.current[recId] || (resignFailRef.current[recId] || 0) >= 2) return false;
    resigningRef.current[recId] = true;
    getRecordingUrl(recId)
      .then((d) => {
        if (!d?.url) throw new Error(d?.error || "取签名地址失败");
        resignFailRef.current[recId] = 0;
        setSrc((m) => ({ ...m, [recId]: { url: d.url } }));
      })
      .catch((e) => {
        resignFailRef.current[recId] = (resignFailRef.current[recId] || 0) + 1;
        setSrc((m) => ({ ...m, [recId]: { error: e.message || "取签名地址失败" } }));
        toast.error("录音链接已失效且自动重试失败，请刷新页面");
      })
      .finally(() => { resigningRef.current[recId] = false; });
    return true;
  };

  /**
   * autoplay=false 是本轮交互的关键分工: 拖动/点击是"挪指针", 不是"开始播放"。
   * 之前点轨道必定播起来, 想先找个位置再听的人只能立刻再点一次暂停。
   */
  const playAt = async (i, local, { autoplay = true } = {}) => {
    const el = els.current[i];
    const s = spans[i];
    if (!el || !s) return;
    const got = src[s.rec.id];
    if (!got?.url) {
      // 链接失效/未就绪时不再把用户卡死在旧位置: 记下这次 seek, 静默换新签名地址,
      // 新链接到位后由下面的补拨 effect 自动回到拖拽目标。
      lastWantRef.current = { recId: s.rec.id, i, local, autoplay };
      if (!resign(s.rec.id) && (resignFailRef.current[s.rec.id] || 0) >= 2) {
        toast.error(got?.error || "录音地址尚未就绪，请稍后重试");
      }
      return;
    }
    // 不早于 localFromSec: 与前段重叠的那几秒已经在上一段里听过了
    // 单段播放的互斥在这里兜底, 而不是只在 seekGlobal 里做: 「第 N 段」筹码是直接调
    // playAt 的, 漏这一步会让旧段继续播 —— 两段 audio 的 timeupdate 各自 4Hz 抢写
    // ui.idx, 轴上的高亮与填充就来回横跳(表现为两条进度条不停闪烁)。
    spans.forEach((_, k) => { if (k !== i) els.current[k]?.pause(); });
    el.playbackRate = ui.rate;
    lastDialRef.current = { i, local, autoplay };
    dial(i, local);
    if (autoplay) { try { await el.play(); } catch { /* 浏览器自动播放策略: 用户再点一次就好 */ } }
    else el.pause();
  };

  /**
   * 跳到轴上的某一秒。落在空档里不报"没有录音"就完事 —— 那样用户得自己算哪一段在右边,
   * 所以顺到**后一段的起点**(整条轴右侧都没有段了才退回最后一段的末尾)。
   */
  const seekGlobal = (sec, opts = {}) => {
    if (!spans.length) return;
    const t = Math.max(0, Math.min(tot || 0, sec));
    let i = spans.findIndex((s) => t >= s.fromSec && t < s.toSec);
    if (i < 0) {
      const next = spans.findIndex((s) => s.fromSec > t);
      i = next >= 0 ? next : spans.length - 1;
    }
    spans.forEach((_, k) => { if (k !== i) els.current[k]?.pause(); });
    playAt(i, localSecFor(spans[i], t), opts);
  };

  // 链接自愈的下半场: 新签名地址到位后, 把被拦下的那次 seek 补回去(拖到哪就回到哪,
  // 而不是弹回拖拽起点)。src 变化即触发, url 未就绪时自动空过、留待下一次。
  useEffect(() => {
    const w = lastWantRef.current;
    if (!w || !src[w.recId]?.url) return;
    lastWantRef.current = null;
    playAt(w.i, w.local, { autoplay: w.autoplay });
    // playAt 是随渲染重建的闭包, 依赖收敛到 src 即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  // 从转写页签跳过来(nonce 保证同一次点击只生效一遍, 重渲染不会重复 seek)
  // 这条路 autoplay 恒真: 点一句就是"我要听这句"。
  useEffect(() => {
    if (!seek || seek.nonce === appliedRef.current) return;
    appliedRef.current = seek.nonce;
    seekGlobal(seek.sec);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seek]);

  /** 指针横坐标 -> 轴上秒; 轨道宽度为 0 时返回 null 而不是把播放头甩回开头 */
  const secAt = (clientX) => {
    const box = railRef.current?.getBoundingClientRect();
    if (!box?.width || !canScrub) return null;
    return Math.max(0, Math.min(1, (clientX - box.left) / box.width)) * tot;
  };

  const onDown = (e) => {
    if (!canScrub) return;
    e.preventDefault();
    railRef.current?.setPointerCapture?.(e.pointerId);   // 拖出轨道外面也要接得住松手
    dragRef.current = { wasPlaying: ui.playing };
    if (ui.playing) els.current[ui.idx]?.pause();
    setScrub(secAt(e.clientX) ?? 0);
  };

  /**
   * 拖拽中只改预览, 一次 currentTime 都不设。
   * MP3 是签名直链、边下边播, 每个 pointermove 都 seek 就是每次从最近的关键帧重新缓冲
   * —— 那正是"滑动条很难用"的根源: 手在动, 声音在卡, 松手还落在一个错的点上。
   */
  const onMove = (e) => {
    const s = secAt(e.clientX);
    if (s == null) return;
    if (dragRef.current) setScrub(s);
    else setHover(s);
  };

  const onUp = (e) => {
    if (!dragRef.current) return;
    const { wasPlaying } = dragRef.current;
    dragRef.current = null;
    const to = secAt(e.clientX) ?? scrub;
    setScrub(null);
    if (to != null) seekGlobal(to, { autoplay: wasPlaying });
  };

  /** 键盘是拖动之外的第二条精修路径: 5s 一档, 按住 Shift 30s 粗调 */
  const onKey = (e) => {
    if (!canScrub) return;
    if (e.key === " " || e.key === "Enter") { e.preventDefault(); toggle(); return; }
    const step = e.shiftKey ? 30 : 5;
    let to = null;
    if (e.key === "ArrowRight") to = Math.min(tot, shown + step);
    else if (e.key === "ArrowLeft") to = Math.max(0, shown - step);
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = tot;
    if (to == null) return;
    e.preventDefault();
    seekGlobal(to, { autoplay: ui.playing });
  };

  const toggle = () => {
    if (ui.playing) { els.current[ui.idx]?.pause(); return; }
    seekGlobal(shown);
  };

  return (
    <div className="card" id="minute-player" style={{ marginBottom: 14 }}>
      <div className="card-bd" style={{ padding: "12px 16px" }}>
        <div className="player p-row">
          <span
            className="p-play"
            role="button"
            tabIndex={0}
            aria-label={ui.playing ? "暂停" : "播放"}
            title={ui.playing ? "暂停" : "播放"}
            onClick={toggle}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); toggle(); } }}
          >
            <Icon name={ui.playing ? "pause" : "play"} />
          </span>
          <div className="p-main">
            <span className="p-cur" title="会议开始后的第几秒(与「转写原文」时间列同一把尺)">{fmtDur(shown)}</span>
            <div
              ref={railRef}
              className={`p-rail${scrub != null ? " scrub" : ""}${canScrub ? "" : " off"}`}
              role="slider"
              tabIndex={canScrub ? 0 : -1}
              aria-label="会议时间轴"
              aria-valuemin={0}
              aria-valuemax={Math.round(tot)}
              aria-valuenow={Math.round(shown)}
              aria-valuetext={describe(shown)}
              aria-disabled={!canScrub}
              title={canScrub ? "整条轴是这场会议的时间，实心块才是录下来的声音；可拖动，聚焦后用 ←/→ 微调" : "本场没有可播的录音"}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
              onPointerLeave={() => setHover(null)}
              onKeyDown={onKey}
            >
              <i className="p-slot" />
              {spans.map((s, i) => (
                <i
                  key={s.rec.id}
                  className={`p-seg${i === ui.idx ? " on" : ""}`}
                  style={{
                    left: `${pctOf(s.fromSec)}%`,
                    width: `${Math.max(pctOf(s.toSec) - pctOf(s.fromSec), 0.4)}%`,
                  }}
                >
                  <em ref={(n) => { emRefs.current[i] = n; }} style={{ width: `${fillOf(s, shown)}%` }} />
                </i>
              ))}
              {hover != null && scrub == null ? <i className="p-ghost" style={{ left: `${pctOf(hover)}%` }} /> : null}
              {canScrub ? <b className="p-knob" ref={knobRef} style={{ left: `${pctOf(shown)}%` }} /> : null}
              {(hover != null || scrub != null) ? (
                <span className="p-tip" style={{ left: `${Math.max(5, Math.min(95, pctOf(scrub ?? hover)))}%` }}>
                  {fmtDur(scrub ?? hover)}
                  <em>{describe(scrub ?? hover)}</em>
                </span>
              ) : null}
            </div>
            <span className="p-tot" title="会议时长">{fmtDur(tot)}</span>
          </div>
          <Select
            // 倍速：原型的 .p-rate 是个 26px 高的小 select，换成 antd 的紧凑尺寸
            size="small"
            style={{ width: 72 }}
            popupClassName={POPUP_CLASS}
            popupMatchSelectWidth={false}
            value={ui.rate}
            onChange={(rate) => {
              spans.forEach((_, k) => { if (els.current[k]) els.current[k].playbackRate = rate; });
              setUi((s) => ({ ...s, rate }));
            }}
            options={[1, 1.5, 2].map((r) => ({ value: r, label: `${r.toFixed(1)}×` }))}
          />
        </div>
        {/* 轴下面这一行: 左边点段跳转, 右边用轴上那两种颜色的色块标出各自的量。
            整行**恒渲染**(以前单段且空档不足 30 秒时整行不出现): 缺了它, 用户只能从一条看不出
            差别的蓝条上猜"这段录音是不是覆盖了整场会"。
            会议总时长不在这里重复一遍 —— 轴右端那个读数就是它(见 .p-tot)。
            「未录」按四舍五入后非零才显示, 否则只说已录, 不编出一个 0:00 的空洞。 */}
        <div className="p-meta">
          {spans.length > 1 ? spans.map((s, i) => (
            <span
              key={s.rec.id}
              className={`chip${i === ui.idx ? " on" : ""}`}
              onClick={() => playAt(i, s.localFromSec)}
              title={`播这一段：会议第 ${fmtDur(s.fromSec)} 起${s.gapBeforeSec > 20 ? `（前面 ${fmtDur(s.gapBeforeSec)} 未录音）` : ""}`}
            >
              第 {i + 1} 段 {fmtDur(s.fromSec)}–{fmtDur(s.toSec)}
            </span>
          )) : null}
          <span className="p-sum" title="整条轴是会议的时间，实心块才是录下来的声音">
            <i className="lg rec" />已录 {fmtDur(coveredSec)}
            {Math.round(gapSec) > 0 ? (
              <>
                <i className="lg hole" />未录 {fmtDur(gapSec)}
              </>
            ) : null}
          </span>
        </div>
        {spans.map((s, i) => (
          <audio
            key={s.rec.id}
            ref={(n) => { els.current[i] = n; }}
            src={src[s.rec.id]?.url ?? undefined}
            preload="none"
            style={{ display: "none" }}
            onPlay={() => { setUi((x) => ({ ...x, playing: true, idx: i })); onPlaying?.(true); }}
            onPause={(e) => {
              // 暂停一刻 RAF 交还给 state 驱动: cur 必须写精确 currentTime(而非上一拍
              // timeupdate 的旧值), 否则旋钮会先跳回 ≤250ms 前的位置再停住。
              const t = e.currentTarget.currentTime;
              setUi((x) => (x.idx === i ? { ...x, playing: false, cur: t } : x));
              // 只有"当前在播那一段"停了才算停了: 换段时 seekGlobal 会顺手 pause 掉别的 <audio>,
              // 那些 onPause 一并上报的话, 转写侧的动画会闪一下就停了。
              if (i === ui.idx && ui.playing) onPlaying?.(false);
            }}
            onLoadedMetadata={(e) => {
              // 实测时长回传上层重算轴: 库里 durationMs 是 egress 收尾时写的, 与文件真实
              // 长度能差 1~2 秒, 段多时这个偏差会累积成"轴上最后一段被截短一截"。
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) onMeasured?.(s.rec.id, d);
              // 元数据重新加载成功, 解除链接自愈的循环保护
              delete errTriesRef.current[s.rec.id];
              // 补拨: 拖拽/点击发生在元数据到位之前时, 那一次 currentTime 被浏览器丢掉了,
              // 不补就会"拖到 3:10 松手, 播放头弹回开头"。
              const v = pendRef.current[i];
              if (v != null) {
                delete pendRef.current[i];
                try { e.currentTarget.currentTime = v; } catch { /* 时长不符等极端情况, 保持在段首 */ }
                setUi((x) => ({ ...x, idx: i, cur: v }));
                onProgress?.(gsec(i, v));
              }
            }}
            onTimeUpdate={(e) => {
              // 只认「当前在播那一段」的事件: 别段的 timeupdate 不许改 idx/读数/高亮。
              // (互斥已在 playAt 兜底; 这里是第二层防线 —— 万一哪天又双开, 症状只会是
              // 声音重叠这种一听就能查的问题, 而不是轴上无法解释的闪烁。)
              if (ui.idx !== i) return;
              const t = e.currentTarget.currentTime;
              setUi((x) => (x.idx === i && Math.abs(x.cur - t) < 0.25 ? x : { ...x, cur: t }));
              onProgress?.(gsec(i, t));
            }}
            onEnded={() => {
              // 只往后一段接, 空档那几分钟既不放也不等(等就变成"卡住了")
              if (i + 1 < spans.length) playAt(i + 1, spans[i + 1].localFromSec);
              else { setUi((x) => ({ ...x, playing: false, cur: 0 })); onProgress?.(0); onPlaying?.(false); }
            }}
            onError={() => {
              if (!src[s.rec.id]?.url) return;
              setSrc((m) => ({ ...m, [s.rec.id]: { error: "音频加载失败（链接可能已过期）" } }));
              const tries = (errTriesRef.current[s.rec.id] || 0) + 1;
              errTriesRef.current[s.rec.id] = tries;
              if (tries >= 2) return; // 重签过仍失败(录音可能真没了), 不再循环自愈
              // 典型场景: 补 Range 时签名 URL 已过期。记下回位目标并静默换新链接,
              // 不让播放器从此卡死在报错态。
              if (!lastWantRef.current) {
                const ld = lastDialRef.current;
                lastWantRef.current = ld && ld.i === i
                  ? { recId: s.rec.id, i, local: ld.local, autoplay: ld.autoplay ?? ui.playing }
                  : { recId: s.rec.id, i, local: s.localFromSec, autoplay: false };
              }
              resign(s.rec.id);
            }}
          />
        ))}
      </div>
    </div>
  );
}

/** 没有录音、但有转写时的引导条(原型第 1479-1483 行) */
function NoRecordingCard() {
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-bd" style={{ padding: "11px 16px" }}>
        <div className="row" style={{ gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <span className="pill" style={{ color: "#a8b1c2", borderColor: "#dfe4ec" }}><Icon name="audio" />本会议未开启录音</span>
          <span className="snote" style={{ margin: 0 }}>
            转写与 AI 纪要来自逐人 PCM 流，不受影响；如需回听，下次发起会议时勾选「同时开启我的录制」。
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * 会议信息修订(归档字段)。
 *
 * 原型详情页没有这一屏(它只给了正文/关键词/附件三处行内「修改」), 但这几个字段
 * (集团组织 / 会议类别 / 记录人 / 密级)在本平台**只有这里能改** ——
 * 列表页只有筛选器, 没有写入口; 而未归档的行必须能被补上归属才进得了检索与分区统计。
 * 正文的修订不在这儿: 那按原型走行内 contenteditable(见 BodyTab)。
 */
function EditPane({ draft, setDraft, companies, categories, busy, onSave, onCancel }) {
  // 同时吃 antd 的值与原生事件: 这一屏的控件已换成 antd(Select 回调给的是值),
  // 但保留 `e.target?.value` 兜底, 免得以后有人把某个控件换回原生时这里静默丢值。
  const set = (k) => (e) => setDraft((d) => ({ ...d, [k]: e?.target?.value ?? e }));
  return (
    <div className="card-bd" style={{ padding: "16px 18px" }}>
      <div className="sec-t">会议信息</div>
      <div className="fm">
        <div className="f">
          <label>集团组织</label>
          <Select
            className="fm-ctl"
            popupClassName={POPUP_CLASS}
            value={draft.companyKey}
            onChange={set("companyKey")}
            options={[
              { value: "", label: "未归属" },
              ...companies.map((c) => ({ value: c.key, label: c.name })),
            ]}
          />
        </div>
        <div className="f">
          <label>会议类别</label>
          <Select
            className="fm-ctl"
            popupClassName={POPUP_CLASS}
            value={draft.categoryKey}
            onChange={set("categoryKey")}
            options={[
              { value: "", label: "未分类" },
              ...categories.map((c) => ({ value: c.key, label: c.name })),
            ]}
          />
        </div>
        <div className="f">
          <label>记录人</label>
          <Input className="fm-ctl" value={draft.recorder} onChange={set("recorder")} placeholder="人名" />
        </div>
        <div className="f full">
          <label>会议背景</label>
          <Input.TextArea value={draft.background} onChange={set("background")} rows={3} maxLength={1000} />
        </div>
        <div className="f full">
          <label>密级</label>
          <Select
            className="fm-ctl"
            popupClassName={POPUP_CLASS}
            popupMatchSelectWidth={false}
            value={draft.visibility}
            onChange={set("visibility")}
            options={VIS_OPTIONS.map((o) => ({ value: o.k, label: o.n, title: o.tip }))}
          />
          <div className="snote">改成「涉密」后，非参会人连这篇的存在都看不到；改回「公开」则全员可读。</div>
        </div>
      </div>

      <div className="row" style={{ marginTop: 16 }}>
        <span className="sp" />
        <Button onClick={onCancel} disabled={busy}>取消</Button>
        <Button type="primary" onClick={onSave} disabled={busy}>
          {busy ? "保存中…" : "保存修订"}
        </Button>
      </div>
    </div>
  );
}

/**
 * 侧栏两张卡(原型 side 第 1559-1580 行): 会议信息 + 音频与转写资产
 *
 * `audio` 是页级那条「会议真实时间」轴的摘要(见 PlayerCard 的轴注释):
 *   { hasAudio, segN, coveredSec, totalSec, gapSec, firstFromSec }
 * 这里刻意只吃这一份派生结果, 不再自己从 m.audioSec / m.recordings 各算一遍 —— 从前
 * 「主区给不给播放器」看 spans、「侧栏说没说没录音」看 audioSec, 两个判据不同源, 就会出现
 * 侧栏写"本会议无混音录音"而主区什么入口都没有(或反过来)那种自相矛盾的屏。
 */
/** 侧栏那一列的紧凑度与 detail.css 的「右栏」段是一件事, 数值只在两侧各写一次:
 *  四个指标盒原先是四份 `{{ padding: "11px 12px", boxShadow: "none" }}` 字面量, 改一处必漏三处。 */
const KPI_BOX = { padding: "9px 12px", boxShadow: "none" };
const SIDE_NOTE = { marginTop: 8 };

/**
 * 右栏「查阅授权」卡: 列出席名单之外被授予本篇只读/读写的人, 并提供两个动作 ——
 * 「授权」直接给别人发权限(不必等对方提交申请), 行尾的 × 收回某一行。
 *
 * 数据源 GET /access-grants?code= —— 服务端只对能看全文的身份放行(vis=full 才透传),
 * 所以这里不需要再判一遍"能不能看"。只报生效中的行: 过期行仍在台账里, 但摆在界面上会
 * 误导成"这人还能看"。
 *
 * 弹窗挂在本卡里(而不是页面级): 名单的 useResource 就在这儿, 提级到页面要把它当 props
 * 传两层, 而"发完授权立刻刷新这一卡"正是它的唯一用途。
 */
function GrantCard({ code, minuteTitle, attendees = [], canGrantAccess }) {
  const res = useResource(
    () => (code ? listAccessGrants(code) : Promise.resolve({ grants: [] })),
    [code],
  );
  const [grantOpen, setGrantOpen] = useState(false);
  const [askRevoke, setAskRevoke] = useState(null);
  const [busy, setBusy] = useState(false);
  const grants = (Array.isArray(res.data?.grants) ? res.data.grants : []).filter((g) => g.effective);
  const by = (lv) => grants.filter((g) => (g.accessLevel === "write" ? "write" : "read") === lv);
  const groups = [
    { lv: "write", k: "读写", n: by("write") },
    { lv: "read", k: "只读", n: by("read") },
  ];

  const doRevoke = async () => {
    const g = askRevoke;
    if (!g || busy) return;
    setBusy(true);
    try {
      await revokeAccessGrant({ code, grantee: g.grantee });
      toast.success(`已收回 ${g.grantee} 的${g.accessLevel === "write" ? "读写" : "只读"}权限`);
      setAskRevoke(null);
      res.reload();
    } catch (e) {
      toast.error(e?.message || "收回失败");
      setAskRevoke(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ flex: "0 0 auto" }}>
      <div className="card-hd">
        <h3>查阅授权</h3>
        {/* .sp 是本文件既有的撑开约定(卡头本身是 flex), 让动作按钮恒贴最右侧,
            与「会议信息」卡头的「编辑」入口同位 —— 两个入口一左一右会让人以为是两件事。 */}
        <span className="sp" />
        {/* 入口只看服务端下发的 canGrantAccess(超管/主持人/名单内)。不在这里再推一遍规则:
            谁能发这件事的判据在 SQL 的谓词里(personMatch 的工号优先比对前端拿不到)。 */}
        {canGrantAccess && (
          <button type="button" className="lnk" onClick={() => setGrantOpen(true)}>授权</button>
        )}
      </div>
      <div className="card-bd" style={{ padding: 9 }}>
        {res.loading && !res.data ? (
          <div className="muted" style={{ fontSize: 12 }}>加载中…</div>
        ) : res.error ? (
          <div className="muted" style={{ fontSize: 12 }}>授权名单加载失败</div>
        ) : !grants.length ? (
          <div className="muted" style={{ fontSize: 12 }}>
            {canGrantAccess ? "未对其他用户额外授权，仅出席者可查看。点右上角「授权」可直接发给同事。" : "未对其他用户额外授权，仅出席者可查看。"}
          </div>
        ) : groups.filter((x) => x.n.length).map((x) => (
          <div key={x.lv} className="fld" style={{ marginBottom: 2 }}>
            <div className="k">{x.k}（{x.n.length}）</div>
            {/* att-row: 与「会议信息 → 出席」同一套紧凑排版(见 platform.css 那段注释)。
                这里原本每组各占一圈 26px 高的 pill + 6px 间距, 读写/只读两组一铺开,
                整张卡比上面「音频与转写资产」还长, 而它多数时候只有几个人。 */}
            <div className="att-row">
              {x.n.map((g) => {
                const tip = [
                  g.grantedBy ? `${g.grantedBy} 授权` : "",
                  g.expiresAt ? `有效期至 ${fmtYMDHM(g.expiresAt)}` : "长期有效",
                  g.reason || "",
                ].filter(Boolean).join(" · ");
                return (
                  <span
                    key={g.id ?? `${g.grantee}-${g.createdAt}`}
                    className="pill"
                    title={g.revocableByMe ? `${tip} · 点 × 收回` : (tip || undefined)}
                  >
                    <Avatar name={g.grantee} size={16} />{g.grantee}
                    {/* revocableByMe 由服务端算(发放人本人 ∨ 该场主持人 ∨ 超管):
                        别在这儿拿 grantedBy 比自己的名字 —— 主持人那一侧是按工号判的,
                        比出来的结果会和真正的闸门不一致(按钮显示了、点了吃 403)。 */}
                    {g.revocableByMe && (
                      <button type="button" className="pill-x" onClick={() => setAskRevoke(g)}>×</button>
                    )}
                  </span>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <GrantAccessModal
        open={grantOpen}
        onClose={() => setGrantOpen(false)}
        code={code}
        title={minuteTitle}
        attendees={attendees}
        grants={grants}
        onSaved={() => res.reload()}
      />

      <ConfirmModal
        open={!!askRevoke}
        danger
        title="确认收回这个人的查阅授权？"
        okText="确认收回"
        cancelText="返回"
        confirmLoading={busy}
        onCancel={() => setAskRevoke(null)}
        onOk={doRevoke}
      >
        <p style={{ fontSize: 13, lineHeight: 1.85 }}>
          将收回 <b>{askRevoke?.grantee}</b> 对本篇的<b>{askRevoke?.accessLevel === "write" ? "读写" : "只读"}</b>权限。
        </p>
        <ul style={{ fontSize: 12.8, lineHeight: 1.9, margin: "8px 0 0", paddingLeft: 18, color: "var(--t2)" }}>
          <li>他<b>立刻读不到本篇正文</b>，退回到「仅能看到目录」；已经打开的页面刷新后即失效。</li>
          <li>若他同时在出席名单里，他仍<b>以出席者身份</b>保有阅读权 —— 那一份要靠「编辑出席名单」收回。</li>
          <li>本人为此收到一条站内通知；这次收回也会留下审计。</li>
        </ul>
      </ConfirmModal>
    </div>
  );
}

function SideCards({ m, companyOf, speakerN, qaMine, audio, audioSec, canEditAttendees, onEditAttendees, canGrantAccess }) {
  const coverPct = audio.totalSec ? Math.round((audio.coveredSec / audio.totalSec) * 100) : 0;
  const shownSec = audio.hasAudio ? audio.coveredSec : audioSec;
  // 会议时长取 audio.totalSec: 它已经是 meetingSpanSec 的结果(页头那三个来源取最大),
  // 在这里再算一遍就会和播放器右侧那个读数分叉 —— 一个说 5:29 一个说 5:17 是最难查的错。
  const spanSec = Math.round(Number(audio.totalSec) || 0);
  const startMs = toMs(m?.startedAt);
  const endMs = toMs(m?.endedAt);
  return (
    <div className="stack" style={{ display: "flex", flexDirection: "column" }}>
      {/* flex:0 覆盖 platform.css 对 .g-2-1 侧栏卡的 flex:1 拉伸: 左栏正文很长时,
          被拉伸的两张卡下半截全是空白(内容只有几行)。这里让卡按内容自然高度排布。 */}
      <div className="card" style={{ flex: "0 0 auto" }}>
        <div className="card-hd"><h3>会议信息</h3></div>
        <div className="card-bd" style={{ padding: 9 }}>
          {/* 一行一个字段(列数由 detail.css 收成 1fr): 五个字段两列并排时"主持人｜归属"两个
              标签在 ~360px 的右栏里几乎贴在一起, 是这一卡最先被说"太紧凑"的地方。
              省下来的高度靠收内边距/行高补回, 不必再用并排换空间。 */}
          <div className="flds">
            <div className="fld">
              <div className="k">主持人</div>
              <div className="v">
                <span className="row" style={{ gap: 6 }}>
                  {m.hostName ? <><Avatar name={m.hostName} size={20} />{m.hostName}</> : "—"}
                </span>
              </div>
            </div>
            <div className="fld">
              <div className="k">归属</div>
              <div className="v">
                {companyOf(m.companyKey).name}
              </div>
            </div>
            {/* 「纪要生成 = AI 自动生成 · 主持人可修订」这一档已按要求撤下(2026-10-21):
                它能说的两件事在别处都有 —— 正文由 AI 起草写在「AI 纪要」页签的头部提示里,
                谁能改则由「修改」按钮的有无直接表达, 不必在信息卡里再播报一遍。 */}
            {/* 时长与起止: 页头那两个 pill 撤掉后(见 HeadCard), 这里就是全场唯一的出口 ——
                必须给到秒并与播放器同一口径, 免得"轴走到 5:29 而这里说会议只有 5 分钟"这种
                两头不认账的读数。
                一排显示(2026-10-22 用户要求): "5 分 02 秒 · 2026-10-22 10:14 开始 → 10:19 结束"。
                曾经为了"内容具体点"拆成两行(时长一行、带日期的起止一行), 但侧栏这个格子本来就宽,
                两行读起来像两个不相干的字段。改回自然行内流, 靠 .fld .v 的 break-word 在窄屏自行
                折行 —— 不锁死 nowrap, 那会把结束时间截掉。跨天时结束仍补 MM-DD。 */}
            <div className="fld full">
              <div className="k">会议时长</div>
              <div className="v">
                {spanSec > 0 ? (
                  <div title="与播放器时间轴同一口径（起止墙钟 / 台账分钟数 / 末句转写取最大）" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {durCn(spanSec)}
                    {Number.isFinite(startMs) ? (
                      <span className="muted" style={{ fontSize: 11.5 }}>
                        {` · ${fmtYMDHM(m.startedAt)} 开始 → ${Number.isFinite(endMs)
                          ? `${fmtMD(m.endedAt) === fmtMD(m.startedAt) ? "" : `${fmtMD(m.endedAt)} `}${hhmm(endMs)} 结束`
                          : "进行中"}`}
                      </span>
                    ) : null}
                  </div>
                ) : "—"}
              </div>
            </div>
            <div className="fld full">
              <div className="k att-k">
                <span>出席（{m.attendees?.length ?? m.attendeeCount ?? 0}）</span>
                {/* 入口只看服务端下发的 canEditAttendees: 名单编辑的准入(超管/主持人)与
                    正文修订的准入(not writable 也算能改稿)不是一条, 复用同一个旗子会让
                    人点了才吃 403。判据见 token-service 的 attendeeEditPermissionOf。 */}
                {canEditAttendees && !!onEditAttendees && (
                  <button type="button" className="lnk" onClick={onEditAttendees}>编辑</button>
                )}
              </div>
              <div className="att-row">
                {m.attendees?.length
                  ? m.attendees.map((a) => (
                    <span
                      key={a.id ?? a.name}
                      className="pill"
                      // 工号与部门此前一直没显示: 名单里出现两个同名的人时, 光看姓名根本
                      // 分不清是谁(#247 那次"王"塌行就是靠工号才认出来的)。
                      title={[
                        a.role === "host" ? "主持人" : "",
                        a.employeeId ? `工号 ${a.employeeId}` : "无工号：按姓名判定权限",
                        a.dept,
                      ].filter(Boolean).join(" · ")}
                    >
                      <Avatar name={a.name} size={16} />{a.name}
                    </span>
                  ))
                  : <span className="muted" style={{ fontSize: "11.8px" }}>门单为空</span>}
              </div>
            </div>
          </div>
        </div>
      </div>

      <GrantCard
        code={m?.code}
        minuteTitle={m?.title}
        attendees={m?.attendees ?? []}
        canGrantAccess={canGrantAccess === true}
      />

      <div className="card" style={{ flex: "0 0 auto" }}>
        <div className="card-hd"><h3>音频与转写资产</h3></div>
        <div className="card-bd" style={{ padding: 9 }}>
          <div className="grid g2" style={{ gap: 8 }}>
            <div className="kpi" style={KPI_BOX}>
              <div className="lb">转写句数</div>
              <div className="vl" style={{ fontSize: 20, color: "var(--pri)" }}>{m.transcriptCount || 0}</div>
            </div>
            <div className="kpi" style={KPI_BOX}>
              <div className="lb">录音</div>
              <div className="vl" style={{ fontSize: 20, color: "var(--cyan)" }}>{shownSec ? fmtDur(shownSec) : "—"}</div>
              {/* 段数是这场"开开关关"唯一的直白交代: 时长 12:34 既可能是整场一路, 也可能是
                  五段拼的。整场一路是常态、不用打扰(以前标一句"1 段"反而让人以为还有别的段),
                  所以只在多段时才说 —— 与播放器下方「第 N 段」同一口径。 */}
              {audio.segN !== 1 && (
                <div className="fo">{audio.segN > 1 ? `共 ${audio.segN} 段` : audioSec ? "处理中" : "无"}</div>
              )}
            </div>
            <div className="kpi" style={KPI_BOX}>
              <div className="lb">发言人</div>
              <div className="vl" style={{ fontSize: 20, color: "var(--purple)" }}>{speakerN}</div>
            </div>
            <div className="kpi" style={KPI_BOX}>
              <div className="lb">我的问答</div>
              <div className="vl" style={{ fontSize: 20, color: "var(--green)" }}>{qaMine}</div>
            </div>
          </div>
          {audio.hasAudio ? (
            audio.segN > 1 ? (
              <div className="snote" style={SIDE_NOTE}>
                分 {audio.segN} 段录制 · 覆盖会议 {coverPct}%，未录约 {fmtDur(audio.gapSec)}
              </div>
            ) : audio.firstFromSec > 60 ? (
              <div className="snote" style={SIDE_NOTE}>
                录音于会议第 {fmtDur(audio.firstFromSec)} 处开启 · 覆盖会议 {coverPct}%，此前内容仅存转写
              </div>
            ) : null
          ) : audioSec > 0 ? (
            /* 「有时长但没有可播文件」既不是"未开启录音"也不该被说成有录音 —— 收尾中的那
               一阵子(状态已 completed 之外)如实说"处理中", 别拿一句会被拿去对质的话充数。 */
            <div className="snote" style={SIDE_NOTE}>录音处理中，尚未落定成可回听的文件。</div>
          ) : (m.transcriptCount || 0) > 0 ? (
            <div className="snote" style={SIDE_NOTE}>本会议无混音录音，仅逐路转写。</div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * 转写页签。时间列与原型一致，显示相对零点的偏移(m:ss)而不是墙上时刻：
 * 一屏十几行时 HH:MM:SS 那六个字符会挤掉真正要看的说话人，而翻页时相对位置反而更有用。
 * 零点用的是**播放轴的同一个 `axisOriginMs`(= 会议开始)**，所以第一条往往不是 0:00 而是
 * "会议开了这么久才有人开口" —— 这个数字本身就是事实，不必为了好看把它抹成零。
 * 需要墙上时刻的地方另有两处：行内 title 与导出 txt 的「时间零点」行
 * (startMs 本身就是墙上时间戳，见 core/transcript/playback.js 文件头的实测说明，
 * 所以点一句跳到录音的位置是按墙上时间换算的，不受这里显示成相对值的影响)。
 *
 * 高亮"正在播的那一句"要求把每条转写映射到播放器的轴上。轴就是**会议真实时间**
 * (见 PlayerCard 文件头), 所以这里只需一件事: 那句话的墙上时刻相对 `axisOriginMs` 的偏移秒数,
 * 再看它是否落在某一段录音的区间内(落在段间空档就是"这句没有声音")。
 * 零点必须由上层同一个值传进来 —— 时间列与轴各算各的零点, 就是这次要修的"两把尺"毛病。
 * findActiveIndex 取"最后一条 t0 <= 当前秒", 句间静音时保持上一条高亮。
 *
 * `canPlay=false` 时这一列是**点不动的**（PCM 只转写没开混音录音，或各段还没落定）。
 * 工具栏那行提示与逐行 title 必须跟着改口：从前无论有没有录音都写着"点击任意一句跳到
 * 录音对应位置"，而 jumpToRecording 在无音频时直接 return —— 挂一个必然落空的承诺，
 * 比不写这句话更糟（本场纪要就是这种状态）。
 */
/** asrModel 的落库值 -> 界面短名(与会中顶栏那个切换按钮同一口径, 见 meeting/MeetingRoom.jsx 的 shortModel) */
const ASR_MODEL_SHORT = { SenseVoiceSmall: "SenseVoice", "paraformer-zh-streaming": "Paraformer" };

/**
 * 本篇转写实际用了哪些模型、在哪一刻切的 —— 只从段级 AsrModel 统计(audio-gateway 逐段落库,
 * /transcript 原样下发), 不从"平台支持什么"推。
 *
 * 为什么必须来自数据: 这里从前写死一串「双模型转写 · paraformer / SenseVoice 热切换」, 而实测
 * 全库 2814 条转写只有 SenseVoiceSmall 一种、15 场里没有一场切换过模型 —— 那行字对**每一篇**
 * 纪要都是假的, 和它下面那条已撤的「声纹归属 N 人」是同一类毛病(把能力说成这篇的属性)。
 *
 * @param {Array<{asrModel?: string, startMs?: number}>} segs 整场转写(useTranscript all=true)
 * @returns {{text: string, title: string}|null} 一段都没标模型时返回 null: 界面宁可不显示这条
 */
function asrModelNote(segs) {
  const models = [];
  let switchMs = NaN;
  let switches = 0;
  let prev;
  for (const s of segs) {
    const m = String(s?.asrModel ?? "").trim();
    if (!m) continue; // 旧数据未落这一列: 不参与统计, 也不拿"未知"凑数
    if (prev === undefined) models.push(m);
    else if (m !== prev) {
      switches += 1;
      if (!Number.isFinite(switchMs)) switchMs = Number(s?.startMs);
      if (!models.includes(m)) models.push(m);
    }
    // 必须记"上一条的模型"而不是"去重队列的末尾": 后者在 S→P→S→P 这种来回切里会把
    // 第三次切换静默吞掉(末尾一直是 P), 少报次数 = 又一次对读者隐瞒。
    prev = m;
  }
  if (!models.length) return null;
  const names = models.map((m) => ASR_MODEL_SHORT[m] || m).join(" → ");
  if (!switches) {
    return { text: `转写模型 · ${names}`, title: `本场的发言全部由 ${names} 转写` };
  }
  const at = Number.isFinite(switchMs) ? hhmm(switchMs) : "";
  const when = !at ? "切换时刻未知" : switches > 1 ? `${at} 起 ${switches} 次切换` : `${at} 切换`;
  return {
    text: `转写模型 · ${names}（${when}）`,
    title: at
      ? `${at} 之后换用下一个模型转写；对照左侧时间列可看到分界（本场共切换 ${switches} 次）`
      : "本场换用过模型，但部分段落缺起止时间，切换时刻无法定位",
  };
}

/**
 * 当前段"说到第几个字"的比例(0..1)，-1 表示给不出(缺 endMs、时长为 0、播放位置未知)。
 *
 * 为什么只能给比例：库里一段只有一个 StartMs/EndMs（服务端 VAD 切出来的整段，实测
 * 6~15 秒、六七十字），没有词级/句级时间戳，前端无从知道"两层"这个词落在第几秒。
 * 于是按"匀速说话"估算：已播时长 / 段时长 → 换算到字数。段内语速确有起伏（举例子、
 * 停顿、被打断都会让实际进度落后于比例），所以这是**估算**，凡显示它的地方都要
 * 在 tooltip 里这么说 —— 冒充逐字对齐就是把 10 秒的粒度谎报成 1 秒。
 */
function spokenFrac(seg, originMs, sec) {
  const t0 = wallOffsetSec(Number(seg.startMs), originMs);
  const t1 = wallOffsetSec(Number(seg.endMs), originMs);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0 || !Number.isFinite(sec)) return -1;
  return Math.min(1, Math.max(0, (sec - t0) / (t1 - t0)));
}

/**
 * 点击处落在这一行正文的第几个字符（0 起）；估不出来返回 -1，调用方据此退回"跳到段首"。
 *
 * 为什么用 caret 命中测试而不是"点击 x / 行宽"这种比例：正文会换行，一个 70 字的段落常占
 * 两三行盒，按比例算会把第二行当成同一行的右半边（于是点第二行行首却跳到整段末尾）；
 * 深色"已播"那个 span 也会把行内文本切成两个节点，宽度比例更算不准。
 *
 * 命中在元素上（点到行末空白、点到标点两侧的行盒缝隙）时同样返回 -1 —— 宁可退回段首，
 * 也不要拿一个凭空的插值承诺一个对不上的时刻。
 */
function charIndexAtPoint(root, x, y) {
  const range = typeof document.caretRangeFromPoint === "function"
    ? document.caretRangeFromPoint(x, y) : null;
  const caret = typeof document.caretPositionFromPoint === "function"
    ? document.caretPositionFromPoint(x, y) : null;
  const node = range?.startContainer ?? caret?.offsetNode;
  const offset = range?.startOffset ?? caret?.offset;
  if (!node || node.nodeType !== 3 || !Number.isFinite(offset) || !root?.contains(node)) return -1;
  let n = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (;;) {
    const t = walker.nextNode();
    if (!t) return -1;
    if (t === node) return n + offset;
    n += t.textContent.length;
  }
}

function TranscriptTab({ tr, meetingId, minute, spans, axisOriginMs, playT, playing, onJump, canPlay, audioPending }) {
  const [limit, setLimit] = useState(TRANSCRIPT_CHUNK);
  // 自动跟随默认开; 用户往上翻着看时会被"下一句"拽回底部, 所以任何一次用户手动滚动就把它关掉。
  const [follow, setFollow] = useState(true);
  const activeRef = useRef(null);
  const listRef = useRef(null);
  const segs = tr.segments;
  const origin = Number(axisOriginMs);
  // 工具条上那条模型说明取自整场数据(不是本页渲染的 shown), 所以依赖是 segs 而非分页窗口
  const modelNote = useMemo(() => asrModelNote(segs), [segs]);
  const wantCues = playT != null && spans.length > 0;
  /** 轴上某一秒有没有声音: 命中某一段的显示区间即可(区间已由墙上时间算好并削掉重叠) */
  const coveredAt = useCallback((sec) => spans.some((s) => sec >= s.fromSec && sec < s.toSec), [spans]);
  const cues = useMemo(() => {
    if (!wantCues) return null;
    return segs.map((s) => {
      const t0 = wallOffsetSec(Number(s.startMs), origin);
      const t1 = wallOffsetSec(Number(s.endMs), origin);
      // 与录音段求**区间交**(而不是只查起点): 仿射校准会把录音窗口整体后移几十~几百毫秒,
      // 首句的墙钟起点因此可能落在窗口起点之前一点点 —— 只查起点会把这句误判成不可播,
      // 于是永远不高亮(2026-11-09 客诉场首句现象, 差 40ms)。句尾落在段里就该可播。
      const playable = Number.isFinite(t0) && Number.isFinite(t1)
        ? spans.some((sp) => t0 < sp.toSec && t1 > sp.fromSec)
        : coveredAt(t0);
      return Number.isFinite(t0) && playable ? { t0, playable: true } : { t0: NaN, playable: false };
    });
  }, [wantCues, segs, origin, coveredAt]);
  const activeIdx = cues ? findActiveIndex(cues, playT) : -1;
  // activeIdx 是**全量下标**; 列表按 limit 分页渲染, 越界的这一句压根没在屏上, 不能去找节点
  const activeShown = activeIdx >= 0 && activeIdx < limit ? activeIdx : -1;
  // 我们自己滚出来的 scroll 事件也会冒泡回来, 靠"有没有指针在动"区分太脆弱(惯性滚、键盘翻页都会),
  // 所以每次程序滚动前开一个 700ms 的时间窗: 窗内的 scroll 不算用户翻页。
  const autoUntilRef = useRef(0);

  /** 滚到当前句: 用 "nearest" 只在它真的不在视口里时才动, 且只挪最小距离 —— 写 "center"
   *  会变成每换一句就把整屏挪一次, 读起来像有人在抢你的滚动条。 */
  const scrollToActive = () => {
    if (activeShown < 0) return;
    autoUntilRef.current = Date.now() + 700;
    activeRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };

  useEffect(() => {
    if (follow) scrollToActive();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [follow, activeShown]);

  // 列表是分页渲染的(默认 36 条起)。当前句走到没渲染的那一段时, 高亮和跟随会一起静默失效 ——
  // 播到第 40 句却什么都不动, 比不跟随更让人以为是坏了。所以跟着播放把窗口撑过去。
  // 只在 follow 开着时撑: 用户自己翻到别处了, 就没必要为一句看不见的正文加渲染量。
  useEffect(() => {
    if (!follow || activeIdx < limit) return;
    setLimit((n) => Math.max(n + TRANSCRIPT_CHUNK, activeIdx + 1));
  }, [follow, activeIdx, limit]);

  // 用户手动滚动 = 他要看别处, 别再拽他回来(点某一句或点「跟随播放」即恢复跟随)。
  // 依赖用 segs.length 而不是 activeShown: 监听挂在稳定的 .card-bd 上(卡片吸顶时滚的是这一层,
  // 没吸顶时滚 .view, 但 wheel/touchmove/keydown 都会冒泡经过这里, 不必再往上挂); 它必须等
  // 列表真的渲染出来(loading 期 .tr-list 还不存在)才挂得上。
  useEffect(() => {
    if (!follow) return undefined;
    const scroller = listRef.current?.closest(".card-bd");
    if (!scroller) return undefined;
    const stop = () => { if (Date.now() > autoUntilRef.current) setFollow(false); };
    scroller.addEventListener("wheel", stop, { passive: true });
    scroller.addEventListener("touchmove", stop, { passive: true });
    scroller.addEventListener("keydown", stop);
    return () => {
      scroller.removeEventListener("wheel", stop);
      scroller.removeEventListener("touchmove", stop);
      scroller.removeEventListener("keydown", stop);
    };
  }, [follow, segs.length]);

  const doExport = async () => {
    try {
      exportTranscript({
        segments: segs, room: minute.roomName, title: minute.title,
        meetingId, startedAt: minute.startedAt,
      });
      toast.success("已导出转写 txt");
    } catch (e) {
      toast.error(e.message || "导出失败");
    }
  };

  if (tr.loading) return <Loading text="读取转写…" />;
  if (tr.error) return <Failed error={tr.error} onRetry={tr.reload} text="转写加载失败" />;
  if (!segs.length) return <div className="empty">该会议无转写数据</div>;

  const shown = segs.slice(0, limit);
  return (
    <>
      {/* tr-bar: 卡片吸顶后这条工具栏在卡体内置顶悬浮(样式见 detail.css 的 .pin .tr-bar),
          长转写滚到中部也能随时导出/切筛选; 没吸顶时它就是随正文一起滚的一行。 */}
      <div className="row tr-bar" style={{ gap: 9, flexWrap: "wrap" }}>
        {/* 模型这条从前写死「双模型转写 · paraformer / SenseVoice 热切换」—— 那是平台能力,
            不是这篇的事实(详见 asrModelNote)。现在按段级 AsrModel 统计, 整场没落过这一列的
            旧数据就干脆不显示, 不拿"未知"占位。 */}
        {modelNote ? (
          <span className="pill" title={modelNote.title}>
            <Icon name="mic" />
            {modelNote.text}
          </span>
        ) : null}
        {/* 「声纹归属 N 人」这条已撤(2026-10-21): 那个数来自 COUNT(DISTINCT Speaker), 而 Speaker
            记的是"这条音频来自谁的麦克风", 开不开声纹识别都不变 —— 说成"声纹归属"是错话。
            真正的声纹证据是段级的 SpeakerLabel(形如"魏楚洁·说话人2"), 会议侧没有留存这个开关,
            前端也无从判定。人数看右侧「发言人」kpi 即可, 同一口径不必在这里再说一遍。 */}
        <span className="sp" />
        {/* 跟随开关: 用户手动往上翻就会被自动关掉(见上面的 scroll 监听), 但没有开关的话他就
            只能靠"重新点一句"找回跟随 —— 而且他根本不知道发生了什么。开始播之后才出现。 */}
        {canPlay && playT != null ? (
          <span
            className={`pill follow${follow ? " on" : ""}`}
            onClick={() => setFollow((v) => !v)}
            title={follow ? "列表跟着播放自动滚动；点一下关掉，你就能自己翻" : "自动跟随已暂停；点一下回到当前句"}
          >
            <Icon name="arrow" />跟随播放
          </span>
        ) : null}
        <span
          className="muted"
          style={{ fontSize: "11.8px" }}
          title={canPlay
            ? "转写的时间戳只到「段」这一段粒度（服务端按停顿切出的整段，通常几秒到十几秒），没有逐句/逐字时间戳。所以高亮定位到整段，段内深色是按已播时间比例估算的进度，不是逐字对齐。"
            : undefined}
        >
          {canPlay
            ? "点到哪个字就从那个位置开始播 · 段内深色为估算进度"
            : audioPending ? "录音处理中，暂不可回听" : "本会议无混音录音，逐句不可回听"}
        </span>
        <Button
          type="link"
          style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 10px", background: "rgba(28,82,222,.06)" }}
          onClick={doExport}
        >
          <Icon name="out" />导出 txt
        </Button>
      </div>
      <div className="tr-list" ref={listRef}>
        {shown.map((s, i) => {
          const who = speakerOf(s);
          const wallMs = Number(s.startMs);
          const wall = `墙上时刻 ${Number.isFinite(wallMs) ? hhmm(wallMs) : "未知"}`;
          const isActive = i === activeIdx;
          const text = String(s.text ?? "").replace(/[【】]/g, "");
          // 行内进度只在"就是这一行正在播"时算，其余行不给底色（否则满屏深浅不一，
          // 反而读不出"现在该看哪句"）
          const frac = isActive && canPlay ? spokenFrac(s, origin, playT) : -1;
          const cut = frac >= 0 ? Math.round(frac * text.length) : -1;
          return (
            <div
              key={s.id ?? `${i}-${s.startMs}`}
              ref={i === activeShown ? activeRef : null}
              className={`tr-i${canPlay ? "" : " no-jump"}${isActive ? " on" : ""}`}
              title={
                canPlay
                  ? `点到哪个字就从那句话的那个位置开始播 · ${wall}${isActive && cut >= 0 ? " · 行内深色为已播部分（按时间比例估算，非逐字对齐）" : ""}`
                  : `${wall} · 无可回听录音`
              }
              onClick={canPlay
                ? (e) => {
                  setFollow(true);
                  onJump(s, {
                    charIdx: charIndexAtPoint(e.currentTarget.querySelector(".tr-x"), e.clientX, e.clientY),
                    textLen: text.length,
                  });
                }
                : undefined}
            >
              <span className="tr-t">{Number.isFinite(wallMs) ? clockOf(wallMs - origin) : "—"}</span>
              <span className="tr-sp"><Avatar name={who} size={20} /></span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="tr-nm">
                  {who}
                  {/* 三根竖条 = 这一句正在播。它放在发言人那一列(名字长短都会换行留不住位置),
                      暂停时靠 animation-play-state 冻在原样而不是删掉 —— 删了会让人以为
                      "当前句的标记没了=是不是播完了"。 */}
                  {isActive && canPlay ? (
                    <i className={`tr-eq${playing ? " go" : ""}`} aria-hidden>
                      <i /><i /><i />
                    </i>
                  ) : null}
                </div>
                <div className="tr-x">
                  {cut > 0 ? <span className="tr-said">{text.slice(0, cut)}</span> : null}
                  {cut >= 0 ? text.slice(cut) : text}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <div className="snote" style={{ marginTop: 8 }}>
        本页 {segs.length} 条节选，全量 {Number(minute?.transcriptCount) || 0} 条。转写读取 audio-gateway 的 Transcript 表（含 speaker、起止毫秒）。
      </div>
      {segs.length > shown.length ? (
        <div className="row" style={{ marginTop: 9 }}>
          <Button size="small" onClick={() => setLimit((n) => n + TRANSCRIPT_CHUNK)}>
            再显示 {Math.min(TRANSCRIPT_CHUNK, segs.length - shown.length)} 条（共 {segs.length} 条）
          </Button>
        </div>
      ) : null}
    </>
  );
}

/**
 * 「问答记录」页签(原型第 1535-1557 行) —— 只回看, 不在这里起流。
 *
 * 每一条 .qa-i 悬停给出当时的 AI 回答快照与依据编号。底部那个输入框是**离开本页**的入口
 * (按原型的 askInline 把问题交给 AI 跨纪要检索页并自动发送, 带本篇档案号做聚焦), 且只在
 * AI_SEARCH_ENABLED 时出现 —— 那一页当前是关着的, 所以线上看不到这一行。
 *
 * 早期这里写过"不再就地起流: 两套问答入口会让同一句话有两种答法"。那个前提在 /ai 关闭后
 * 已不成立, 当场提问于是挪进了独立的「提问」页签(见 AskTab), 两页的分工变成清楚的
 * "已入库的记录 / 现在问的会话", 不再是两个都能问的重复入口。
 *
 * 清单由上层取(见 MinuteDetailPage 里 qaHist 那段): 页签徽标与右侧「我的问答」两个数字
 * 都要用它, 放在本页里就得为了一个数字把整张列表再拉一遍。
 *
 * 每行不再写"我 提问于": 这份清单本来就是服务端按验签身份过滤出来的(见下面的空态文案),
 * 每一行都是本人, 那个主语是废话 —— 只留时间与悬停入口。
 */
function QaTab({ items, loading, error, onRetry, refs, onAsk, canAsk }) {
  const [q, setQ] = useState("");

  const submit = () => {
    const s = q.trim();
    if (!s) return;
    onAsk(s);
  };

  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 420 }}>
      <div style={{ flex: 1 }}>
        {loading && !items.length ? <Loading text="读取问答记录…" /> : error ? (
          <Failed error={error} onRetry={onRetry} text="问答记录加载失败" />
        ) : items.length ? items.map((t) => {
          const when = fmtYMDHM(t.createdAt);
          const answer = String(t.answer ?? "").trim();
          /* 浮层交给 antd Popover(portal 到 body), 不再是 .qa-i 内的 position:absolute:
             页签卡体是"定高 + 卡内滚"(见 detail.css), 绝对定位的浮层会被裁在滚动容器下沿、
             也压不住右侧卡片; portal 出去才在最顶层。root 上必须带 plf —— 弹层在 .plf 子树
             之外, 不带就丢了设计令牌与 platform.css 里那些 .plf .qa-pop-* 规则(同 ScopeChip)。
             触发元素是「悬停查看当时的 AI 回答」那一小段文字, 不是整行: placement 是贴着
             触发元素的右边缘弹的, 挂整行就等于弹到卡片右沿外(离提示语十万八千里), 挂在这段
             文字上才是"话音刚落就在旁边展开"。何况这句话本来就带虚线下划线 + cursor:pointer,
             它自己就是那个 affordance。 */
          return (
            <div className="qa-i" key={t.id ?? t.question}>
              <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
                <span style={{ color: "var(--pri)", flex: "0 0 auto", marginTop: 2 }}><Icon name="search" /></span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 500 }}>{t.question}</div>
                  <div className="muted" style={{ fontSize: "11.4px", marginTop: 3 }}>
                    {when || "—"} ·{" "}
                    <Popover
                      trigger={["hover"]}
                      placement="rightTop"
                      mouseLeaveDelay={0.12}
                      classNames={{ root: `plf ${POPUP_CLASS} qa-pop` }}
                      content={(
                        <div className="qa-pop-bd">
                          <div className="qa-pop-hd"><Icon name="ai" />AI 回答 · {when || "—"}</div>
                          <div className="qa-pop-tx">{answer ? <Markdown md={answer} /> : "（该记录未存留回答快照）"}</div>
                          <div className="qa-pop-ref">
                            {refs.length ? (
                              <>
                                依据 {refs.length} 篇纪要：
                                {refs.map((r, i) => (
                                  <React.Fragment key={r}>{i ? "、" : ""}<span className="mono">{r}</span></React.Fragment>
                                ))}
                              </>
                            ) : (
                               /* 当场问答的依据是这一场的转写本身(服务端组上下文), 不是跨纪要
                                  检索 —— 写死"依据 0 篇纪要"是句错话 */
                               <>依据：本场会议转写</>
                             )}
                          </div>
                        </div>
                      )}
                    >
                      <span className="qa-hint">悬停查看当时的 AI 回答</span>
                    </Popover>
                  </div>
                </div>
              </div>
            </div>
          );
        }) : <div className="empty">你还没有在本篇提问的记录（问答按人隔离，看不到别人的）</div>}
      </div>
      {/* 提问是跳到 AI 跨纪要检索去问的, 那一页未开放时这里一并收掉(见 routes.jsx 的
          AI_SEARCH_ENABLED) —— 留一个点下去只会把自己弹回工作台的输入框, 比没有更迷惑。
          上面的留档列表照旧展示: 历史问答是已经发生的事实, 不跟着入口一起消失。 */}
      {canAsk ? (
        <div>
          <div className="note" style={{ marginTop: 12 }}>
            问答支持<b>按发言人过滤</b>（服务端参数，不写进提示词），且跨轮不沿用该过滤条件。
          </div>
          <div className="row" style={{ marginTop: 12, gap: 9 }}>
            <Input
              placeholder="就本篇纪要提问，例如：客户要的样片节点是哪天？"
              style={{ flex: 1, minWidth: 200 }}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onPressEnter={submit}
            />
            <Button type="primary" onClick={submit}><Icon name="send" />提问</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 「聊天」页签 —— 会中「聊天」面板那批消息的留档回看, **只读**。
 *
 * 只读是有意的: 消息在会中经 LiveKit DataChannel 实时广播, 落库(/api/chat)只是旁路抄一份;
 * 散场之后再往里写一条不是"补记录", 是伪造当时的聊天记录。
 *
 * 归属沿用问答记录的口径: actor 是服务端从 join token 验签出来的身份, 与右侧「出席」同一个
 * 命名空间, 所以能直接和 me 比出"我"。验签失败时 actor 可能是 null(聊天是人人高频的动作,
 * token 过期窗口内的消息照常存档、只是 ActorKnown=0), 那种标"未验签"而不是编个名字。
 * 头像取色按 actor 原文走(不用展示名): 同一个人的"我"和"魏楚洁"两种写法该是同一个颜色。
 */
function ChatTab({ items, loading, error, onRetry, me }) {
  if (loading && !items.length) return <Loading text="读取聊天记录…" />;
  if (error) return <Failed error={error} onRetry={onRetry} text="聊天记录加载失败" />;
  if (!items.length) return <div className="empty">这场会议没有人发过聊天消息</div>;
  return (
    <div>
      {items.map((c, i) => {
        const known = Boolean(c.actorKnown && c.actor);
        const who = known ? (c.actor === me ? "我" : c.actor) : "未验签";
        const when = fmtYMDHM(c.createdAt);
        return (
          <div className="qa-i" key={c.id ?? `${c.actor}-${c.createdAt}-${i}`}>
            <div className="row" style={{ gap: 9, alignItems: "flex-start" }}>
              <Avatar name={c.actor || "?"} size={22} title={who} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="muted" style={{ fontSize: "11.4px" }}>
                  <span style={{ color: "var(--t1)", fontWeight: 500 }}>{who}</span>
                  {when ? `　${when}` : ""}
                </div>
                {/* pre-wrap: 会中聊天里换行是常见输入(输入框是单行回车即发, 但粘贴会带进来) */}
                <div style={{ marginTop: 3, fontSize: 13, lineHeight: 1.7, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                  {c.text}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 修订留痕的枚举中文名(与后端 Meet_MinuteRevision.Field / Action 一一对应) */
const REV_FIELD_LABEL = {
  background: "会议背景", content: "纪要正文", keywords: "关键词", attachment: "附件",
  visibility: "密级", attendees: "出席名单", access_grant: "查阅授权",
};
/** 密级三态的短标签: 留痕里存的是枚举原文, pill 里放短词 */
const VIS_SHORT = { normal: "常规", open: "公开", restricted: "涉密" };
/** 动作徽标的配色(密级/授权/出席共用, 语义恒定: 绿=变宽 红=收紧 蓝=中性) */
const REV_TONE = {
  red: { color: "var(--red)", borderColor: "#f3c8cb", background: "var(--red-s)" },
  green: { color: "var(--green)", borderColor: "#bfe3cd", background: "var(--green-s)" },
  blue: { color: "var(--pri)", borderColor: "var(--pri-b)", background: "var(--pri-s)" },
};
/**
 * AI 自己写的那几条留痕不在「修改记录」里展示（2026-11-12 用户口径：这一页只看**人**对
 * 背景 / 正文 / 关键词 / 附件改了什么，AI 自动生成初稿那几条不算"修订"）。
 *
 * 它们与人工记录同表同行形状，唯一的区分就是 Actor 用了下面这两个常量：
 *   · `AI 自动生成` —— gateway `sqlServerStore` 回写正文 / 关键词时写死；
 *   · `ai-generate` —— token-service 自动补写会议背景（`updatedBy` 透传进 Actor 列）。
 * 真库实测（2026-11-12）除此之外的 Actor 全是人名，故按 Actor 判就够，不再去比内容文本
 * （"新旧正文去掉标签后一致"那种判据会把"只调了排版"的人工保存也判成 AI，误伤真修订）。
 *
 * ⚠ 只是**不显示**，数据一行不动：留痕是审计台账，藏掉等于改历史。分组计数与空态都跟着
 * 这份过滤走（三组统一，AI 目前只写背景/正文/关键词，也不会写到出席与密级上去）。
 */
const AI_REV_ACTORS = new Set(["ai 自动生成", "ai-generate", "ai自动生成", "ai_generate"]);
const isAiRevision = (r) => AI_REV_ACTORS.has(String(r?.actor ?? "").trim().toLowerCase());

/** 「修改记录」的三个子页签: 未识别的 field 一律落进内容修订组兜底 */
const REV_GROUPS = [
  {
    k: "content", n: "内容修订", fields: ["background", "content", "keywords", "attachment"],
    empty: "尚无内容修订 —— 背景、正文、关键词或附件被改动后会记在这里",
  },
  {
    k: "access", n: "出席与授权", fields: ["attendees", "access_grant"],
    empty: "尚无权限变更 —— 出席名单调整、查阅授权的发放与收回会记在这里",
  },
  {
    k: "visibility", n: "密级变更", fields: ["visibility"],
    empty: "尚无密级变更 —— 「设为涉密 / 取消涉密」会记在这里",
  },
];

/**
 * 留痕值按字段类型渲染, 用料与「AI纪要」页签同源:
 *   keywords  → JSON 数组解析成 chip(解析失败退回纯文本, 老数据可能是任意形状)
 *   content   → .doc 排版渲染。信任边界与正文页签同一条: 落库前已过服务端
 *               sanitizeMinuteHtml 白名单, 前端不做二次清洗(两套口径会漂移)
 *   background→ 纯文本
 */
function revisionValueView(field, value) {
  if (field === "keywords") {
    let list = null;
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) list = parsed.map(String);
    } catch { /* 非 JSON 老数据走纯文本 */ }
    if (list) {
      return list.length ? (
        <div className="row wrap" style={{ gap: 7 }}>
          {list.map((k) => <span key={k} className="chip" style={{ cursor: "default" }}>{k}</span>)}
        </div>
      ) : <span className="muted">（空）</span>;
    }
  }
  if (field === "content") {
    return <div className="doc" style={{ background: "transparent", border: "none", padding: 0 }} dangerouslySetInnerHTML={{ __html: value }} />;
  }
  return <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{value}</div>;
}

/** 着色 diff 面板: 「原内容/新内容」小标签 + 上下两块(旧=中性灰 / 新=主题蓝, GitHub diff 惯例) */
function RevisionValue({ field, label, tone, value }) {
  const empty = value == null || value === "";
  const panel = tone === "old"
    ? { background: "#f7f8fa", borderLeft: "3px solid #c9cdd4" }
    : { background: "var(--pri-s)", borderLeft: "3px solid var(--pri-b)" };
  return (
    <div style={{ minWidth: 0 }}>
      <div className="muted" style={{ fontSize: 11, letterSpacing: "0.4px", marginBottom: 4 }}>{label}</div>
      <div style={{ ...panel, borderRadius: 6, padding: "9px 12px", maxHeight: 280, overflow: "auto" }}>
        {empty ? <span className="muted" style={{ fontSize: 12 }}>（空）</span> : revisionValueView(field, value)}
      </div>
    </div>
  );
}

/** 动作徽标。内容类的 update 不给词 —— 新旧内容并陈本身就是答案, 再写"修改"是废话 */
function revisionAction(r) {
  if (r.field === "visibility") {
    if (r.newValue === "restricted") return { t: "设为涉密", tone: "red" };
    if (r.oldValue === "restricted") return { t: "取消涉密", tone: "green" };
    return { t: "调整", tone: "blue" };
  }
  if (r.field === "access_grant") {
    return { add: { t: "授予", tone: "green" }, update: { t: "调整", tone: "blue" }, remove: { t: "收回", tone: "red" } }[r.action] ?? null;
  }
  if (r.field === "attendees") {
    return { add: { t: "加入", tone: "green" }, restore: { t: "重新加入", tone: "green" }, remove: { t: "移出", tone: "red" } }[r.action] ?? null;
  }
  if (r.action === "add") return { t: "新增", tone: "green" };
  if (r.action === "remove") return { t: "删除", tone: "red" };
  return null;
}

/** 行内的变更主体: 密级用 pill→pill, 人事类一行加减, 内容类直接并陈原/新两块(不再藏进 hover) */
function RevisionBody({ r }) {
  if (r.field === "visibility") {
    const visPill = (v, fallback) => (
      <span className="pill" style={v === "restricted" ? REV_TONE.red : v === "open" ? REV_TONE.blue : undefined}>
        {VIS_SHORT[v] ?? fallback}
      </span>
    );
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {visPill(r.oldValue, "（无）")}
        <span className="muted">→</span>
        {visPill(r.newValue, "（无）")}
      </div>
    );
  }
  if (r.field === "attendees" || r.field === "access_grant") {
    const gone = r.action === "remove";
    const who = String((gone ? r.oldValue : r.newValue) ?? "").trim();
    return (
      <div style={{ fontSize: 13, wordBreak: "break-word" }}>
        <span style={{ color: gone ? "var(--red)" : "var(--green)", fontWeight: 600, marginRight: 6 }}>
          {gone ? "−" : "+"}
        </span>
        {who || "（无）"}
      </div>
    );
  }
  const empty = (r.oldValue == null || r.oldValue === "") && (r.newValue == null || r.newValue === "");
  if (empty) return <span className="muted" style={{ fontSize: 12 }}>无内容变更</span>;
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <RevisionValue field={r.field} label="原内容" tone="old" value={r.oldValue} />
      <RevisionValue field={r.field} label="新内容" tone="new" value={r.newValue} />
    </div>
  );
}

/** 时间线上的一条: 头像即节点(白色描边盖住竖线), 头部是人/时/字段/动作, 主体行内直出变更 */
function RevisionItem({ r }) {
  const who = r.actor || "未知操作者";
  const when = fmtYMDHM(r.createdAt);
  const act = revisionAction(r);
  // 附件行本身只增删了文件, 行文案直接把文件名说清; 内容字段才是"从什么改成什么"
  const summary = r.field === "attachment"
    ? (r.action === "remove" ? `删除附件「${r.oldValue ?? "?"}」` : `上传附件「${r.newValue ?? "?"}」`)
    : null;
  return (
    <div className="rev-it">
      <span className="rev-ava"><Avatar name={who} size={24} title={who} /></span>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minHeight: 24 }}>
        <span style={{ fontWeight: 600, fontSize: 13 }}>{who}</span>
        <span className="muted" style={{ fontSize: 11.5 }}>{when}</span>
        <span className="pill">{REV_FIELD_LABEL[r.field] ?? r.field}</span>
        {act ? <span className="pill" style={REV_TONE[act.tone]}>{act.t}</span> : null}
      </div>
      <div style={{ marginTop: 8 }}>
        {summary ?? <RevisionBody r={r} />}
      </div>
    </div>
  );
}

/**
 * 「修改记录」页签 —— 背景/正文/关键词/附件/密级/出席/授权的留痕, 按三个子页签分组。
 * 数据在挂载时才拉(antd Tabs 未点过的页签不渲染); 挂载后靠 tick 信号重取 —— 详情页
 * 任何会产生留痕的写操作保存成功都会让它 +1, 已打开的列表随即拿到新记录。
 * 展示与正文同权(页面级 masked/denied 已挡), 组件内不再判权。
 */
function RevisionsTab({ code, tick }) {
  const res = useResource(() => getMinuteRevisions(code), [code, tick]);
  // AI 自动生成的那几条在这里不露面（判据与理由见 isAiRevision）
  const items = (Array.isArray(res.data?.revisions) ? res.data.revisions : []).filter((r) => !isAiRevision(r));
  const [grp, setGrp] = useState("content");
  if (res.loading && !items.length) return <Loading text="读取修改记录…" />;
  if (res.error) return <Failed error={res.error} onRetry={res.reload} text="修改记录加载失败" />;
  const group = REV_GROUPS.find((g) => g.k === grp) ?? REV_GROUPS[0];
  const countOf = (g) => items.filter(
    (r) => g.fields.includes(r.field)
      || (g.k === "content" && !REV_GROUPS.some((x) => x.fields.includes(r.field))),
  ).length;
  const rows = items.filter(
    (r) => group.fields.includes(r.field)
      || (group.k === "content" && !REV_GROUPS.some((x) => x.fields.includes(r.field))),
  );
  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <Segmented
          value={group.k}
          onChange={setGrp}
          options={REV_GROUPS.map((g) => ({ value: g.k, label: `${g.n} ${countOf(g)}` }))}
        />
      </div>
      {rows.length ? (
        <div className="rev-tl">
          {rows.map((r, i) => <RevisionItem key={r.id ?? `${r.createdAt}-${i}`} r={r} />)}
        </div>
      ) : (
        <div className="empty">{group.empty}</div>
      )}
    </div>
  );
}

/**
 * 「提问」页签 —— 就着**这一场**当场提问、流式看答案。
 *
 * 交互与后端全部复用既有实现, 本页不重写一份(项目规则: 改问答交互只改 QaShared 一处):
 *   · 输入卡/欢迎卡 = meeting/QaShared.jsx(会中面板与历史抽屉同款)
 *   · 流式协议      = core/api/qa.js 的 askQaStream → /api/qa(上下文由 gateway 自组装,
 *                     前端从不上传转写; 超长转写的 map-reduce 压缩也在服务端)
 *   · 发言人候选    = 转写段(useTranscript 的 speakers), 它是服务端过滤参数而不是提示词
 *
 * 留档(persist)与它落在哪一栏:
 * 问出的每一轮都写进 MeetingQa, 于是它会出现在「问答记录」页签与右侧「我的问答」里 ——
 * 这两处读的是 /api/qa-history, 而它按**验签身份**过滤(viewer 取自门户会话 Cookie)。
 * 写侧过去只认 join token(入会凭证, 会后必然没有), 那样这里问出的记录会以"未验签"入库,
 * 转头就被读侧的 actor 条件滤掉: 答是答出来了, 记录里却永远没有它。现已让 /api/qa 的
 * actor 与读侧同口径补认门户身份(见 token-service 里 qaActor 那段)。
 * 仍然存在的边界: 门户身份也拿不到时(直接开 URL、未从门户进来), 写入会归到"未验签"名下,
 * 而「问答记录」本身也会因认不出你而 401 —— 那种情况下两栏都空, 不会只空一半。
 *
 * 为什么不看 AI_SEARCH_ENABLED: 那个开关管的是「AI 跨纪要检索」(/ai, 多条纪要一起召回)。
 * 本页问的是单场转写, 走的是会中/历史那条老链路, 与它无关。早期版本这里写过
 * "两套问答入口会让同一句话有两种答法"(见 QaTab 的注释), 那个前提在 /ai 关闭后已不成立
 * —— 现在这是唯一的当场提问入口, 收掉它就等于本篇只能读、不能问。
 */
function AskTab({ meetingId, speakers, onPersisted, pinned }) {
  // 本次会话问出的轮次。列表本身只活在本页签里(切页签不丢, 离开本页即弃),
  // 但每一轮都已落库 —— 「问答记录」那边靠 onPersisted 重取一遍才看得到。
  const [asked, setAsked] = useState([]);
  // 在飞的一轮: 流式期间不进 asked, 否则每个 token 都要重渲染整个列表。
  const [asking, setAsking] = useState(null);
  const askingRef = useRef(null);
  askingRef.current = asking;
  const logRef = useRef(null);

  useEffect(() => {
    // 页签只藏不卸(见下方 Tabs 注释): 换一篇时必须清掉上一篇的会话, 否则答案会跟着人走。
    setAsked([]);
    setAsking(null);
  }, [meetingId]);

  /**
   * 滚到最新一条。滚动层随卡片是否吸顶而变(见 detail.css 文件头): 吸顶后是页签卡体
   * .card-bd(卡内滚, 输入卡同时钉在卡底), 未吸顶时是 PlatformShell 的 .view(整页滚)。
   * 本组件在页签里, 够不到那个 state, 由外面把 pinned 递进来 —— 比"挑一个真能滚的祖先"
   * 那种猜测可靠: 列表短时卡体不滚, 猜法会错判到 .view 上去。
   *
   * 一律过一层 rAF: setState 之后 DOM 还没长出来, 同帧读 scrollHeight 量到的是旧高度,
   * 于是"刚发出去的那条问题"停在视口外、要等下一个 token 才被顶进来看见。
   * 流式期间每个 token 都滚一次, 合并到帧尾也刚好是一帧一次。
   */
  const scrollPending = useRef(false);
  const toBottom = useCallback(() => {
    if (scrollPending.current) return;
    scrollPending.current = true;
    requestAnimationFrame(() => {
      scrollPending.current = false;
      const el = logRef.current?.closest(pinned ? ".card-bd" : ".view");
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [pinned]);

  const finish = useCallback((turn) => {
    setAsked((prev) => [...prev, turn]);
    setAsking(null); // 失败轮也并入列表: 留在 asking 里会让 busy 永远为真、输入框锁死
    toBottom();
  }, [toBottom]);

  /**
   * 让「问答记录」页签与右侧「我的问答」重取一次。
   *
   * 刻意延后 ~1s 而不是在 [DONE] 到的那一刻立刻刷: 服务端的落库(saveQa)是**旁路 fire-and-forget**
   * —— 它排在流结束之前发起, 但不被等待(留档失败绝不能把用户已等了几十秒的答案扣回来)。
   * 于是"流完了"并不等于"库里有了一行", 立刻重取有相当概率恰好读在写入之前, 表现为
   * "刚问的那条不见了, 再过几秒自己冒出来"。宁可慢一拍, 也不要这种抖一下才有的数。
   */
  const refreshTimer = useRef(0);
  useEffect(() => () => clearTimeout(refreshTimer.current), []);
  const refreshed = useCallback(() => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => onPersisted?.(), 1000);
  }, [onPersisted]);

  const ask = useCallback(async (question, speaker = null) => {
    const q = String(question ?? "").trim();
    if (!q || askingRef.current || meetingId == null) return;
    const base = {
      id: `ask-${Date.now()}`, question: q, answer: "",
      createdAt: new Date().toISOString(), speakerFilter: speaker ?? null,
    };
    setAsking({ ...base, pending: true, coverage: null });
    toBottom();
    let answer = "";
    try {
      const r = await askQaStream({ meetingId, question: q, speaker, persist: true }, {
        onDelta: (d) => { answer += d; setAsking((cur) => (cur ? { ...cur, answer } : cur)); toBottom(); },
        onCoverage: (c) => setAsking((cur) => (cur ? { ...cur, coverage: c } : cur)),
      });
      // errored=true 时 text 是服务端的错误文案(LLM 未配置 / 场次没有转写 / 上游 502),
      // 必须标成失败态: 让它以正文铺开, 看起来就像助手在正经回答"LLM_API_KEY 未配置"。
      finish({
        ...base,
        answer: r.text || "（没有返回内容）",
        // coverage 必须跟着并入历史列表: 只留 contextSegs 的话, 这一轮下一帧就变成
        // "基于 120 条转写"而无从看出分母是 120 还是 1000(未覆盖全场的声明整条消失)。
        coverage: r.coverage ?? null,
        contextSegs: r.coverage?.coveredSegs ?? null,
        truncated: !!r.coverage?.truncated,
        failed: r.errored,
      });
      // 失败轮服务端不落库(saveQa 只在真正产出正文后调用), 因此也不去重取记录 ——
      // 刷一次只会让人以为"这条应该在里面, 是不是丢了"。
      if (!r.errored) refreshed();
    } catch (e) {
      finish({ ...base, answer: `网络错误：${e.message}`, failed: true });
    }
  }, [meetingId, toBottom, finish, refreshed]);

  const busy = !!asking;
  const turnNode = (it, isLive) => (
    <div className="qa-turn" key={isLive ? "live" : it.id}>
      <div className="muted ask-meta">
        {isLive ? "刚刚" : fmtYMDHM(it.createdAt ?? new Date().toISOString())}
        {it.speakerFilter ? ` · 仅 ${it.speakerFilter} 的发言` : ""}
        {(isLive ? it.coverage?.coveredSegs : it.contextSegs)
          ? ` · 基于 ${isLive ? it.coverage.coveredSegs : it.contextSegs} 条转写` : ""}
      </div>
      <div className="qa-msg qa-msg-user">
        <div className="qa-bubble qa-bubble-user">
          {it.speakerFilter && (
            <span className="qa-tag" style={{ borderColor: avColor(it.speakerFilter) }}>🙋 {it.speakerFilter}</span>
          )}
          {it.question}
        </div>
      </div>
      <div className="qa-msg qa-msg-ai">
        <div className="qa-bubble qa-bubble-ai">
          {isLive && it.pending && !it.answer ? (
            <span className="qa-thinking"><span className="qa-spinner" />思考中…</span>
          ) : (
            <>
              <Markdown md={it.answer || (it.pending ? "思考中…" : "（空）")} />
              {isLive && it.pending && <span className="qa-cursor" />}
              {/* 回答完成后在气泡底部给一枚复制按钮: 拿走的是原始 markdown 流(it.answer),
                  与渲染正文同源。失败轮没有可复制的价值, 不出按钮。 */}
              {!it.pending && it.answer && !it.failed ? (
                <div className="qa-copy-row">
                  <button type="button" className="copy-btn qa-copy-btn" aria-label="复制回答内容"
                    onClick={() => navigator.clipboard.writeText(it.answer)
                      .then(() => toast.success("回答已复制"))
                      .catch(() => toast.error("复制失败，请手动选取"))}>
                    <Icon name="copy" />复制
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
        {it.failed ? <div className="qa-coverage-note">回答失败，可换个提法重新提问。</div> : null}
        {!isLive && !it.failed && it.truncated ? (
          <div className="qa-coverage-note">本场材料超出上下文预算，已压缩后作答。</div>
        ) : null}
        {/* 未覆盖全场的声明(与会中面板同一个组件): 本页此前只认 truncated, 于是"摘要落后
            导致的少看几百段"在这儿是完全安静的 —— 只有上面那行「基于 N 条转写」, 而 N 是
            已用条数、没有分母, 120 既可能是整场就 120 条也可能是三小时会的最后 120 条。 */}
        <QaCoverageNote coverage={it.failed ? null : it.coverage} />
      </div>
    </div>
  );

  return (
    <>
      <div className="qa-msgs ask-log" ref={logRef}>
        {asked.length === 0 && !asking ? (
          <QaWelcome />
        ) : (
          <>
            {asked.map((it) => turnNode(it, false))}
            {asking && turnNode(asking, true)}
          </>
        )}
      </div>
      <div className="qa-dock">
        <QaComposer speakers={speakers} busy={busy} onAsk={ask} />
        <div className="snote" style={{ marginTop: 8 }}>
          这里的每一轮都会存入「问答记录」，计入右侧「我的问答」；本页的会话列表在离开后不再保留，以「问答记录」为准。
        </div>
      </div>
    </>
  );
}

/**
 * 附件块(原型正文面板里 #attList 那一块, 不是独立页签)。
 * 清单来自详情接口本身(gateway 把 Attachment 与正文同批查回), 改动后由上层 res.reload()
 * 重取 —— 不再单独拉一次清单接口, 否则"上传成功但列表另一份缓存没变"这种错很难自证。
 *
 * 编辑态由标题行右侧的「修改」切换: 只有编辑态才给删除与「+ 上传附件」(原型 editAtt
 * 打开时把 .att-del 与 #attAdd 的 display 放开)。原型还让附件名 contenteditable 改名,
 * 本平台没有改文件名的端点, 所以改名这一动作没有做。
 */
function AttachmentSection({ code, minuteExists, canEdit, list, onChanged }) {
  const [on, setOn] = useState(false);
  const [uploads, setUploads] = useState([]);
  const [del, setDel] = useState(null);
  const fileRef = useRef(null);

  const patch = (id, next) => setUploads((u) => u.map((x) => (x.key === id ? { ...x, ...next } : x)));

  const putOne = async (job, file) => {
    let signed;
    try {
      signed = await requestAttachmentUploadUrl({
        code, fileName: file.name, size: file.size, contentType: file.type || "application/octet-stream",
      });
    } catch (e) {
      patch(job, { busy: false, error: e.message || "签名失败", file });
      return;
    }
    // 超限在本地先拦一次。真正的权威判据在服务端: token-service 签这个 URL 之前就会按
    // ATTACH_MAX_MB 回 413(且此时还没登记元数据), 所以超大的文件不会留下坏行。
    if (Number.isFinite(signed.maxBytes) && file.size > signed.maxBytes) {
      patch(job, { busy: false, error: `文件超过 ${(signed.maxBytes / 1048576).toFixed(0)}MB 上限，已放弃上传`, file });
      return;
    }
    await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", signed.uploadUrl, true);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) patch(job, { pct: Math.round((e.loaded / e.total) * 100) });
      };
      xhr.onload = () => {
        patch(job, { busy: false, pct: 100, error: xhr.status < 300 ? "" : `直传失败（HTTP ${xhr.status}）`, file: xhr.status < 300 ? null : file });
        resolve();
      };
      xhr.onerror = () => {
        patch(job, { busy: false, error: "网络中断，可重试", file });
        resolve();
      };
      xhr.send(file);
    });
    onChanged();
  };

  // 失败重试 = 再要一次签名再 PUT。签名那步会再登记一行, 对象键按 code+文件名 生成
  // 所以仍是同一个 key(后写覆盖前写), 但清单里会留下上一次失败的那一行 —— 可见、可删。
  const retry = (u) => {
    patch(u.key, { busy: true, error: "", pct: 0 });
    putOne(u.key, u.file);
  };

  const onPick = async (e) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ""; // 允许连续选同一个文件(不改 value 时 change 不再触发)
    for (const f of files) {
      const job = `u${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setUploads((u) => [...u, { key: job, name: f.name, pct: 0, busy: true, error: "" }]);
      await putOne(job, f);
    }
  };

  const download = async (a) => {
    try {
      const d = await attachmentDownloadUrl(a.id, code);
      if (d?.downloadUrl) window.open(d.downloadUrl, "_blank", "noopener");
      else toast.error("后端没有返回下载地址");
    } catch (err) {
      toast.error(err.message || "获取下载链接失败");
    }
  };

  const doDelete = async () => {
    try {
      await deleteAttachment(del.id, code);
      toast.success("已删除");
      setDel(null);
      onChanged();
    } catch (e) {
      toast.error(e.message || "删除失败");
    }
  };

  return (
    <>
      <div className="sec-t" style={{ marginTop: 16 }}>
        附件
        {canEdit ? (
          <Button type="link" onClick={() => setOn((v) => !v)}>
            {on ? <><Icon name="check" />保存</> : "修改"}
          </Button>
        ) : null}
      </div>
      {!minuteExists || !code ? (
        <div className="muted" style={{ fontSize: "11.8px", padding: "4px 0" }}>
          这场会议还没有归档成纪要档案，暂不能挂附件。
        </div>
      ) : (
        <>
          {list.length || uploads.length ? (
            <>
              {list.map((a) => (
                <div className="file-i" key={a.id}>
                  <span className={extIconClass(a.fileName)}>{(extOf(a.fileName) || "FILE").slice(0, 4).toUpperCase()}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="att-name" style={{ fontSize: "12.8px" }}>{a.fileName}</div>
                    <div className="muted" style={{ fontSize: "11.2px" }}>
                      {fmtSize(a.fileSize) || "未记录大小"}
                      {a.uploader ? ` · ${a.uploader}` : ""}
                      {` · ${String(a.createdAt ?? "").replace("T", " ").slice(0, 16)}`}
                    </div>
                  </div>
                  {on ? (
                    <Button size="small" className="att-del" onClick={() => setDel(a)} title="删除后对象文件与清单一并消失">删除</Button>
                  ) : null}
                  <Button size="small" onClick={() => download(a)}>下载</Button>
                </div>
              ))}
              {uploads.map((u) => (
                <div className="file-i" key={u.key}>
                  <span className="ic ic-doc">{u.error ? "!" : "…"}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="att-name" style={{ fontSize: "12.8px" }}>{u.name}</div>
                    {u.error ? (
                      <div style={{ fontSize: "11.2px", color: "var(--red)" }}>{u.error}</div>
                    ) : (
                      <div className="p-track" style={{ marginTop: 6 }}><i style={{ width: `${u.pct}%` }} /></div>
                    )}
                  </div>
                  {u.error && u.file ? (
                    <Button size="small" onClick={() => retry(u)}>重试</Button>
                  ) : null}
                </div>
              ))}
            </>
          ) : (
            <div className="muted" style={{ fontSize: "11.8px", padding: "4px 0" }}>暂无附件</div>
          )}
          {on ? (
            <Button type="link" style={{ marginTop: 8 }} onClick={() => fileRef.current?.click()}>
              + 上传附件
            </Button>
          ) : null}
          <input ref={fileRef} type="file" multiple style={{ display: "none" }} onChange={onPick} />
        </>
      )}
      <ConfirmModal
        open={!!del}
        title="删除附件"
        danger
        okText="确认删除"
        onCancel={() => setDel(null)}
        onOk={doDelete}
      >
        <div style={{ fontSize: 13, lineHeight: 1.8 }}>
          将删除 <b>{del?.fileName}</b> 在清单里的这一行，<b>不可恢复</b>；
          只有管理员或上传者本人可以删除。
        </div>
        <div className="snote" style={{ marginTop: 8 }}>
          说明：这一端点目前只摘掉元数据行，对象文件不会被物理删除 ——
          也就是说删除后这条附件在本页彻底消失，但它仍占着存储。这是后端既有的行为，不是本页面漏做。
        </div>
      </ConfirmModal>
    </>
  );
}

/**
 * 正文页签(原型 body 面板第 1495-1516 行)。
 * 三处行内「修改」分别对应原型的 editBody / editKw / editAtt:
 *   正文  -> 把 #docBody 切成 contenteditable, 按钮文字换成「保存」, 存的是 innerHTML
 *   关键词 -> 换成一个逗号分隔的输入框
 *   附件  -> 见 AttachmentSection
 * 关键词 chip 可点(原型 searchKw): 带着这个词回管理库检索, 不是只读标签。
 */
function BodyTab({
  m, canEdit, code, minuteExists, attachments, onChanged,
  conflict, onSaveContent, onSaveKeywords, onSaveBackground, onKeyword,
}) {
  const docRef = useRef(null);
  const kwRef = useRef(null);
  const [bodyOn, setBodyOn] = useState(false);
  const [kwOn, setKwOn] = useState(false);
  const [kwText, setKwText] = useState("");
  const [bgOn, setBgOn] = useState(false);
  const [bgText, setBgText] = useState("");

  const gen = m.genStatus;
  const noContent = !m.content;

  /**
   * 取编辑框里的 HTML 并换算成正文白名单认识的形状。
   *
   * contentEditable 按回车造的是 <div>、Shift+回车造的是 <br>, 而服务端只放行
   * p/h4/ul/li/strong/span.hl(见 token-service 的 sanitizeMinuteHtml) —— 清洗策略是
   * "丢标签留内容", 不换算的话手工写的多段正文存完会并成一整段, 而且页面上看不出发生过什么。
   * 空 <p> 由服务端那句"删空块"的正则收掉, 所以这里连续两个 br 也只是多空行, 不会留垃圾。
   */
  const docHtml = () => String(docRef.current?.innerHTML ?? "")
    .replace(/<div\b/gi, "<p").replace(/<\/div>/gi, "</p>")
    .replace(/<br\s*\/?>/gi, "</p><p>")
    // execCommand('bold') 造的是 <b>, 白名单认的是 strong —— 同 div→p 的道理: 不换算
    // 就是"页面上加粗了、保存后变回平文"。(<br>/<blockquote> 不会被这条误伤: b 后面
    // 必须直接跟 > 或空格才替换)
    .replace(/<b(\s[^>]*?)?>/gi, "<strong$1>").replace(/<\/b>/gi, "</strong>");

  const startBody = () => {
    setBodyOn(true);
    // 空正文时框里只有占位文字, 不聚焦的话光标落在页面上、用户不知道该往哪打字
    setTimeout(() => docRef.current?.focus(), 0);
  };

  const saveBody = async () => {
    const html = docHtml();
    if (!html.replace(/<[^>]*>/g, "").trim()) {
      toast.warn("正文还是空的，没有提交");
      return;
    }
    if (await onSaveContent(html)) setBodyOn(false);
  };

  const startKw = () => {
    setKwText((m.keywords ?? []).join("，"));
    setKwOn(true);
    toast.info("已进入编辑：多个关键词用逗号分隔");
    setTimeout(() => kwRef.current?.focus(), 0);
  };

  const saveKw = async () => {
    const list = String(kwText ?? "").split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    if (await onSaveKeywords(list)) setKwOn(false);
  };

  const startBg = () => {
    setBgText(m.background ?? "");
    setBgOn(true);
  };

  // 清空也算一次有效修订(背景本就可能填错), 提交 null 由服务端落回空
  const saveBg = async () => {
    if (await onSaveBackground(bgText ?? "")) setBgOn(false);
  };

  // ---- 编辑态工具栏 ----
  // 命令集刻意对齐服务端白名单(见 token-service 的 sanitizeMinuteHtml): 工具栏只放
  // "存得下来"的格式, 不做斜体/颜色/字体 —— 那些洗一遍就没了, 比没有按钮更糟。
  // 工具栏按钮的 mousedown 统一 preventDefault(见 JSX): 否则按钮抢走焦点、
  // 选区塌缩, execCommand 会作用不到用户刚选中的那几个字。
  const exec = (cmd, arg) => {
    docRef.current?.focus();
    document.execCommand(cmd, false, arg);
  };

  /** 用 span.fs-lg / fs-sm 包住选区: 字号没有白名单标签可映射, 只能走 class 通道 */
  const wrapSel = (cls) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      toast.warn("先选中要改字号的文字，再点这个按钮");
      return;
    }
    const box = document.createElement("div");
    box.appendChild(sel.getRangeAt(0).cloneContents());
    // 保留选区里已有的 strong 等行内格式, 所以塞的是克隆出的 HTML 而不是纯文本
    exec("insertHTML", `<span class="${cls}">${box.innerHTML}</span>`);
  };

  // 没有 AI 正文时框里那句话: 说清"为什么空"，同时给出下一步(手写)——正文框本身始终保留，
  // 见下面 .doc 的两个分支。
  const voidHint = gen === "running" || gen === "pending"
    ? "正文还在生成中，散会后由 AI 自动出稿，稍后刷新即可；也可以点右上「修改」先手写。"
    : gen === "failed"
      ? `正文生成失败：${m.genError || "未知原因"}。可以点右上「修改」直接手写正文。`
      : "这篇还没有正文，点右上「修改」可直接手写。";

  // 超长转写的降级稿: 生成状态是 ready(能看、能归档), 但服务端在 GenError 里留了
  // partial-coverage 的痕。正文首段本来已拼了一句覆盖声明, 这条提示仍然要有, 理由有两个:
  // 一是声明在正文里, 记录人点「修改」时很容易把那一行连同"⚠"一起删掉, 删完这一篇看起来
  // 就是一份完整纪要; 二是"该不该重新生成"是个操作决定, 得放在操作按钮旁边而不是文首。
  const degrade = String(m.genError || "").startsWith("partial-coverage") && gen === "ready"
    ? /segs=(\d+)\/(\d+)/.exec(String(m.genError))
    : null;

  return (
    <>
      {(m.background || canEdit) ? (
        <>
          <div className="sec-t">
            会议背景
            {canEdit ? (
              <Button type="link" onClick={() => (bgOn ? saveBg() : startBg())}>
                {bgOn ? <><Icon name="check" />保存</> : "修改"}
              </Button>
            ) : null}
          </div>
          {bgOn ? (
            <Input.TextArea
              autoFocus
              value={bgText}
              onChange={(e) => setBgText(e.target.value)}
              rows={3}
              maxLength={1000}
              placeholder="本场会议的背景，建议两句话以内"
              style={{ marginBottom: 14 }}
            />
          ) : m.background ? (
            <div style={{ fontSize: "13.2px", color: "#26303f", lineHeight: 1.8, marginBottom: 14 }}>{m.background}</div>
          ) : (
            <div className="snote" style={{ marginBottom: 14 }}>还没有填写背景，点右上「修改」可补写。</div>
          )}
        </>
      ) : null}

      <div className="sec-t">
        会议纪要正文
        {canEdit ? (
          <Button type="link" onClick={() => (bodyOn ? saveBody() : startBody())}>
            {bodyOn ? <><Icon name="check" />保存</> : "修改"}
          </Button>
        ) : null}
      </div>

      {conflict ? (
        <div className="note note-warn" style={{ marginBottom: 9 }}>{conflict}</div>
      ) : null}
      {degrade ? (
        <div className="note note-warn" style={{ marginBottom: 9 }}>
          这是<b>降级稿</b>：本场转写过长
          {degrade[1] && degrade[2] ? <>，本次只依据其中 {degrade[1]} / {degrade[2]} 段生成</> : null}，
          正文首段列出了未纳入的区间。点右上「重新生成」可再试一次（多半是当时 LLM 通道拥塞），
          或按那些区间人工补录。
        </div>
      ) : null}
      {bodyOn ? (
        <div className="doc-tools" onMouseDown={(e) => e.preventDefault()}>
          <button type="button" onClick={() => exec("bold")} title="粗体（作用于选中文字或光标处新输入的文字）"><b>B</b></button>
          <button type="button" onClick={() => exec("formatBlock", "h4")} title="把当前行变成小标题">小标题</button>
          <button type="button" onClick={() => exec("formatBlock", "p")} title="把当前行恢复为正文段落">正文</button>
          <button type="button" onClick={() => exec("insertUnorderedList")} title="项目符号列表（再点一次取消）">• 列表</button>
          <span className="dt-sep" />
          <button type="button" onClick={() => wrapSel("fs-lg")} title="选中文字后加大字号">A+</button>
          <button type="button" onClick={() => wrapSel("fs-sm")} title="选中文字后减小字号">A-</button>
        </div>
      ) : null}

      {noContent && !bodyOn ? (
        <div className="doc doc-void"><p className="doc-hint">{voidHint}</p></div>
      ) : (
        // 信任边界在服务端: 落库前必过 sanitizeMinuteHtml(白名单 p/h4/ul/li/strong/span.hl，
        // 属性一律丢，注释与 CDATA 先整段删)，AI 生成与人工修订两条路径共用同一份实现。
        // 前端刻意不做二次清洗: 再洗一遍就是第二套口径, 两边规则一旦漂开, 症状是
        // "服务端认为合法的排版在页面上凭空消失", 而没人能从报错里看出是这个原因。
        // (docHtml() 把 contentEditable 造的 div/br 换成 p, 那是"喂给白名单的形状", 不是清洗)
        <div
          className={`doc${noContent ? " doc-void" : ""}`}
          id="docBody"
          ref={docRef}
          data-ph={noContent ? voidHint : undefined}
          contentEditable={bodyOn || undefined}
          suppressContentEditableWarning
          dangerouslySetInnerHTML={{ __html: m.content ?? "" }}
        />
      )}
      <div className="snote" style={{ marginTop: 10 }}>
        生成即归档：散会由 AI 自动生成初稿；主持人 {m.hostName} 可修订正文，改动留修订记录但不设审批环节。
      </div>

      <div className="sec-t" style={{ marginTop: 16 }}>
        关键词
        {canEdit ? (
          <Button type="link" onClick={() => (kwOn ? saveKw() : startKw())}>
            {kwOn ? <><Icon name="check" />保存</> : "修改"}
          </Button>
        ) : null}
      </div>
      {kwOn ? (
        <Input
          ref={kwRef}
          style={{ width: "100%" }}
          value={kwText}
          onChange={(e) => setKwText(e.target.value)}
          onPressEnter={saveKw}
          placeholder="多个关键词用逗号分隔，例如：CPK，沟槽深度"
        />
      ) : (
        <div className="row wrap" id="kwWrap" style={{ gap: 7 }}>
          {m.keywords?.length
            ? m.keywords.map((k) => (
              <span key={k} className="chip" title="到管理库按这个关键词检索" onClick={() => onKeyword(k)}>{k}</span>
            ))
            : <span className="muted" style={{ fontSize: "11.8px" }}>暂无</span>}
        </div>
      )}

      <AttachmentSection
        code={code}
        minuteExists={minuteExists}
        canEdit={canEdit}
        list={Array.isArray(attachments) ? attachments : []}
        onChanged={onChanged}
      />
    </>
  );
}

export default function MinuteDetailPage() {
  const { code: codeParam } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { companyOf, categoryOf, companies, categories, identity, isAdmin } = useMinutes();

  const res = useResource(async () => {
    try {
      return await getMinute(codeParam);
    } catch (e) {
      // 404 有两种真相(档案号写错 / 涉密且你不在名单内), 而后端刻意让它们逐字相同。
      // 转成 data 而不是继续抛: useResource 只留 message, 状态码一丢就分不清
      // "看不见"(该渲染上锁块)与"服务不可达"(该给重试)。
      if (e?.status === 404) return { notFound: true };
      throw e;
    }
  }, [codeParam]);

  const m = res.data?.minute;
  // 门户多标签：详情数据到位后把标签占位标题换成真实会议主题（独立部署下是 no-op）
  useEffect(() => {
    const t = String(m?.title ?? "").trim();
    if (t) setPortalTabTitle(t);
  }, [m?.title]);
  /**
   * 详情「返回」：在门户里 = 关掉本 iframe 所在的那个标签（列表标签原样留着），
   * 独立部署 = 照常跳管理库。closePortalTab 只是通知、等不到门户回话，所以本地
   * 一并导航兜底 —— 门户认协议的话这个 iframe 马上就被销毁，看不到这次跳转；
   * 不认（旧门户）则退化成原来的「当前页回列表」。
   */
  const backToLibrary = useCallback(() => {
    closePortalTab();
    navigate(PLATFORM_PATHS.library);
  }, [navigate]);
  const vis = res.data?.vis ?? (m ? "meta" : "");
  const masked = vis !== "full";
  const editableKey = m?.code ?? codeParam;

  const [tab, seen, goTab] = useTabs(searchParams, setSearchParams, masked);

  // 后端 403 就把编辑入口收掉: 能不能改由 editPermissionOf 说了算, 前端不预判(预判就是
  // 第二套口径), 只能"试一次、被拒了就别再挂按钮"。
  const [denied, setDenied] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState("");
  const [visBusy, setVisBusy] = useState(false);
  const [upgradeAsk, setUpgradeAsk] = useState(false); // 只读被授权人的「申请读写」弹层
  const [regenAsk, setRegenAsk] = useState(false);
  // 出席名单编辑弹窗: 名单本身就是阅读权的依据, 入口只对超管/主持人开(见 canEditAttendees)
  const [attEdit, setAttEdit] = useState(false);
  const [regen, setRegen] = useState({ busy: false, tries: 0, exhausted: false });
  const [playT, setPlayT] = useState(null);  // 播放器当前秒(只在转写页签可见时上报)
  const [seek, setSeek] = useState(null);    // { sec, nonce }
  // 「修改记录」页签的刷新信号: 页签容器"切走只藏不卸", RevisionsTab 只靠 [code] 依赖的话,
  // 看过一眼之后就再也不取新数据。凡是会产生留痕的写操作(改背景/正文/关键词、重出纪要、
  // 传删附件)成功后都经 reloadDetail +1, 已挂载的页签据此重取。
  const [revTick, setRevTick] = useState(0);
  const reloadDetail = useCallback(() => {
    setRevTick((t) => t + 1);
    res.reload();
  }, [res.reload]);
  // 最后一次听到的播放位置。切走转写页签时 playT 会清成 null 少一半重渲染(每 ~250ms 一次
  // setState 会重绘两三百行转写), 但位置本身得留着 —— 在别的页签里按下播放时靠它补回,
  // 切回转写那一屏高亮才是立刻在的, 不用等下一次 timeupdate。
  const lastTRef = useRef(null);
  // 是否在播由 PlayerCard 上报: <audio> 只在它手里, 而"在播"要点亮两处(当前句的竖条、页签上的
  // 圆点), 那两处都在别的子树里。
  const [playing, setPlaying] = useState(false);
  /** recId -> <audio> 实测秒数: 各段真实长度回传后重算轴(见下方轴构造) */
  const [measuredDur, setMeasuredDur] = useState({});
  const aliveRef = useRef(true);
  useEffect(() => () => { aliveRef.current = false; }, []);

  // 兜底引用要稳定: 直接在渲染里写 `|| []` 会让下面轴构造的 memo 每次渲染都重算
  const recSrc = m?.recordings;
  const recordings = useMemo(() => (Array.isArray(recSrc) ? recSrc : []), [recSrc]);
  /** 服务端算的各段时长之和(列表派生列)。轴上用的是实测/库值逐段算出的 coveredSec,
   *  两者只在"一段都还没落定成文件"时才有分工: 那时轴是空的, 只有这个数还能说话。 */
  const audioSec = Number(m?.audioSec) || 0;

  // 页签只藏不卸(见下方渲染), 转写取数也必须跟着"打开过"而不是"当前在看": 从别的页签
  // 切回来时不该再等一次网络, 而没打开过就不该发请求(正文上锁时更是根本不该拉转写)。
  // 「提问」页签也在意这份数据: 斜杠菜单里的发言人必须是**真的发过言**的人, 而发言人
  // 只能从转写段里取(见 useTranscript 头) —— 拿门单当名单会问出空答案。
  const needTr = !masked && (seen.has("trans") || seen.has("ask"));
  const tr = useTranscript(m?.meetingId, { all: true, enabled: needTr });
  // 优先服务端算好的 speakerCount(全量口径); 转写拉回来后在没有该字段时才退回本地人数
  const speakerN = Number(m?.speakerCount) || tr.speakers.length;

  /**
   * 播放轴 = 「会议真实时间」，与「转写原文」那一列同一把尺(见 PlayerCard 文件头)。
   *
   * 零点**恒取会议开始时刻**，绝不随转写是否加载而改口。这里曾有过的错法是"优先取首句转写":
   * 首句往往比会议开始晚得多(发言人要入会、要开口才有第一句 —— 实测过晚 74 秒的那一场)，
   * 于是"转写还没加载"和"转写加载完"两种时刻会算出两个零点，同一条轴在页面上悄悄换尺:
   *   - 录音开头那几十秒被挪到零点左侧 -> 轴上不存在、也点不到;
   *   - 轴总长跟着从 7:06 变成 7:00;
   *   - 空洞从 5 秒"长成"68 秒，界面上凭空多出一行「未录」。
   * 时间列与播放器要同一把尺是对的，但那把尺的零点是**会议开始**，两边都用它即可 ——
   * 首句显示 1:14 而不是 0:00 正是事实，不是偏差。
   * 会议时刻缺失时才退回首段录音起点(轴至少还能自洽地讲录音)。
   */
  const axisOriginMs = useMemo(() => {
    const meet = toMs(m?.startedAt);
    if (Number.isFinite(meet)) return meet;
    const firstRec = recordings.find((r) => Number.isFinite(toMs(r?.startedAt)));
    return firstRec ? toMs(firstRec.startedAt) : NaN;
  }, [m?.startedAt, recordings]);

  /**
   * 可播段先过滤再交给轴(上锁 meta 态与未落定段都没有文件, 自然被滤掉)。
   * `measuredDur` 是播放器从 <audio> 实测到的各段真实秒数: 轴先用库里 durationMs 画出来,
   * 元数据到位后逐段校正 —— 段多时这个校正决定"最后一段有没有被画短一截"。
   */
  const { spans, coveredSec, totalSec: tot, gapSec } = useMemo(() => buildPlaybackAxis(
    recordings.filter(isPlayable),
    {
      originMs: axisOriginMs,
      totalSec: meetingSpanSec(m, tr.segments, axisOriginMs),
      durations: measuredDur,
    },
  ), [recordings, axisOriginMs, m, tr.segments, measuredDur]);
  const hasAudio = spans.length > 0;
  /** 侧栏那张卡吃的摘要: 与主区播放器同一个来源, 不再各自判一遍(见 SideCards 注释) */
  const audioState = {
    hasAudio,
    segN: spans.length,
    coveredSec,
    totalSec: tot,
    gapSec,
    firstFromSec: spans[0]?.fromSec ?? 0,
  };

  /**
   * 问答留档清单在**页级**取, 不在页签里取。
   *
   * 原因不是性能: 右侧那张卡的 kpi 叫「我的问答」, 而服务端详情给的 qaCount 是**这一场
   * 全部人**的问答条数(sqlServerStore.minuteDerivedCols 里那条 COUNT 没有按 Actor 过滤)。
   * 拿它填「我的问答」就是句假话 —— 只有把清单本身拉下来数一遍才是对的数。
   * (2026-10-15 起 /api/qa-history 已按验签身份只返回本人提问, qaItems 即"我的"清单,
   *  徽标与 kpi 同源; 上锁态(masked)不拉取的判断保持不变。)
   */
  const openMeetingId = masked ? null : (m?.meetingId ?? null);
  const qaHist = useResource(
    () => (openMeetingId ? getMeetingQa(openMeetingId) : Promise.resolve({ items: [] })),
    [openMeetingId],
  );
  // 聊天留档同样在页级取: 只为页签上那个条数徽标, 与问答一个道理(藏在页签里取,
  // 未点开的页签就永远显示不出"这场其实聊过 3 句")。
  const chatHist = useResource(
    () => (openMeetingId ? getMeetingChat(openMeetingId) : Promise.resolve({ items: [] })),
    [openMeetingId],
  );
  const qaItems = useMemo(
    () => (Array.isArray(qaHist.data?.items) ? qaHist.data.items : []),
    [qaHist.data],
  );
  const chatItems = useMemo(
    () => (Array.isArray(chatHist.data?.items) ? chatHist.data.items : []),
    [chatHist.data],
  );
  // "我"只认服务端验签出来的身份(与 MeetingQa.Actor 同一个命名空间); 匿名提问不可归属
  const qaMine = qaItems.filter((t) => t.actorKnown && t.actor && t.actor === identity).length;

  const startEdit = () => {
    setDraft({
      companyKey: m.companyKey ?? "",
      categoryKey: m.categoryKey ?? "",
      recorder: m.recorder ?? "",
      background: m.background ?? "",
      visibility: m.visibility ?? "normal",
    });
    setConflict("");
    setEditing(true);
  };

  /** 被后端 403 时的统一收口: 记下原因, 让上层把编辑入口收掉 */
  const handleWriteError = (e, fallback) => {
    if (e?.status === 403) {
      setDenied(e.message || "没有修订权限");
      toast.error(e.message || "没有修订权限");
    } else {
      toast.error(e.message || fallback);
    }
  };

  /**
   * 保存正文(contenteditable 的 innerHTML)。
   *
   * 写之前先比对 contentRev。详情接口没有 canEdit 之类的字段, 也没有乐观锁回执,
   * 唯一可靠的办法是在写之前再问一次当前版本: 不一致就说明有人在你编辑期间动过正文,
   * 而 updateMinuteContent 是无条件覆盖 —— 直接把草稿盖上去会静默丢掉对方的修订。
   * @returns {Promise<boolean>} true = 已保存, 调用方据此退出编辑态
   */
  const saveContent = async (html) => {
    setBusy(true);
    setConflict("");
    try {
      const fresh = await getMinute(editableKey);
      const nowRev = Number(fresh?.minute?.contentRev ?? 0);
      if (nowRev !== Number(m.contentRev ?? 0)) {
        setConflict(
          `服务端正文已更新到 rev=${nowRev}（你这份基于 rev=${m.contentRev}）。` +
          "继续保存会覆盖对方的修订，所以这次没有提交。请取消本次编辑、刷新后把改动并入最新正文。",
        );
        toast.warn("正文已被他人更新，未保存");
        return false;
      }
      await updateMinute(editableKey, { content: html });
      toast.success("已保存修订");
      reloadDetail();
      return true;
    } catch (e) {
      handleWriteError(e, "保存失败");
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** 关键词(原型 editKw 那一支); 与正文分开提交, 不带动 ContentRev */
  const saveKeywords = async (list) => {
    setBusy(true);
    try {
      await updateMinute(editableKey, { keywords: list });
      toast.success("关键词已更新");
      reloadDetail();
      return true;
    } catch (e) {
      handleWriteError(e, "关键词保存失败");
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** 会议背景行内修订; 与正文一样是纯文本 PATCH, 不带动 ContentRev(口径同关键词) */
  const saveBackground = async (text) => {
    setBusy(true);
    try {
      await updateMinute(editableKey, { background: text.trim() || null });
      toast.success("会议背景已更新");
      reloadDetail();
      return true;
    } catch (e) {
      handleWriteError(e, "背景保存失败");
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** 归档字段(会议信息)修订 */
  const saveMeta = async () => {
    setBusy(true);
    try {
      await updateMinute(editableKey, {
        companyKey: draft.companyKey || null,
        categoryKey: draft.categoryKey || null,
        recorder: draft.recorder || null,
        background: draft.background || null,
        visibility: draft.visibility,
      });
      toast.success("已保存修订");
      setEditing(false);
      setDraft(null);
      reloadDetail();
    } catch (e) {
      handleWriteError(e, "保存失败");
    } finally {
      setBusy(false);
    }
  };

  /**
   * 涉密开关(原型 toggleRestricted, 主持人或管理员那一支渲染, 见 canManageVis)。
   * 显不显示只管入口, 真正的裁决在 token-service 的 editPermissionOf + PUT 白名单里
   * —— 与本页其它写入口同一套口径, 不自建第二套。
   */
  const restricted = m?.visibility === "restricted";
  const isHost = !!identity && !!m?.hostName && m.hostName === identity;
  // 密级管理的准入与后端 editPermissionOf 同口径: 主持人 ∨ 管理员。只写 isHost 会出现
  // "管理员看别人的会时按钮消失、但接口其实允许他改"的前后端口径错位。
  const canManageVis = isHost || isAdmin;
  const toggleRestricted = async () => {
    setVisBusy(true);
    try {
      await updateMinute(editableKey, { visibility: restricted ? "normal" : "restricted" });
      toast.success(restricted ? "已取消涉密：恢复默认可见性推导" : "已设为涉密：非参会人一律不可见，查阅申请由管理员审批");
      res.reload();
    } catch (e) {
      handleWriteError(e, "调整密级失败");
    } finally {
      setVisBusy(false);
    }
  };

  /** 轮询到生成落定为止; 返回 true 表示拿到了终态 */
  const waitGen = async (key) => {
    for (let i = 0; i < REGEN_MAX_TRIES; i += 1) {
      const delay = REGEN_DELAYS[Math.min(i, REGEN_DELAYS.length - 1)];
      await new Promise((r) => setTimeout(r, delay));
      if (!aliveRef.current) return false;
      setRegen((s) => ({ ...s, tries: i + 1 }));
      try {
        const d = await getMinute(key);
        const g = d?.minute?.genStatus;
        if (g && g !== "running" && g !== "pending") {
          if (aliveRef.current) reloadDetail();
          return true;
        }
      } catch {
        /* 单次轮询失败不终止: 网关抖一下不等于生成失败, 下一轮还会再看 */
      }
    }
    if (aliveRef.current) {
      setRegen((s) => ({ ...s, exhausted: true }));
      reloadDetail();
    }
    return false;
  };

  const doRegenerate = async () => {
    setRegenAsk(false);
    setRegen({ busy: true, tries: 0, exhausted: false });
    try {
      const r = await regenerateMinute(editableKey);
      if (r?.skipped) {
        toast.info("已有生成任务在跑，等它跑完");
        await waitGen(editableKey);
      } else if (r?.pending) {
        await waitGen(editableKey);
      } else if (r?.ok && r.applied === false) {
        toast.warn("生成完成，但这篇是人工稿：后端按保护规则没有覆盖正文");
        reloadDetail();
      } else {
        toast.success("正文已按当前转写重出");
        reloadDetail();
      }
    } catch (e) {
      handleWriteError(e, "重新生成失败");
    } finally {
      setRegen((s) => ({ ...s, busy: false }));
    }
  };

  const clickRegen = () => {
    // contentSource='manual' 时后端不会覆盖正文(finishMinuteGen 的单条 UPDATE 里
    // Content/AiSummary/Keywords 三处都带 ContentSource<>'manual' 条件)。不先把这件事
    // 说清楚就弹确认, 用户会以为点完能拿回一份新稿 —— 那是一次必然落空的承诺。
    if (m.contentSource === "manual") setRegenAsk(true);
    else doRegenerate();
  };

  /**
   * 点一句转写 -> 播放器跳到那一刻。轴本身就是会议时间, 所以"那一行写着 1:24"与"播放器
   * 显示 1:24"是同一个数, 不再需要任何段内/全局换算(那正是旧压平轴对不上的地方)。
   *
   * at.charIdx >= 0 时落到**段内**被点的那个字附近(见 seekSecAtChar): 一行动辄十几秒几十个字,
   * 一律跳到段首等于"看着末尾的字、听着开头的话", 就是被报上来的那句"声音和文字对不上"。
   * 估不出来(缺 endMs / 点到空白 / 命中在元素上)时照旧跳段首 —— 段首是个对得上的承诺,
   * 乱插出来的是一个对不上的承诺, 后者更糟。
   *
   * 没命中段落时分三种说法讲清"为什么没声音": 夹在两段之间(这场中途关过转文字)、早于第一段、
   * 晚于最后一段。只回一句"不在时间区间内"等于让人自己拿计算器对段与段的边界。
   */
  const jumpToRecording = (seg, at) => {
    if (!hasAudio) return;
    const g = at
      ? seekSecAtChar(seg, axisOriginMs, at.charIdx, at.textLen)
      : wallOffsetSec(Number(seg.startMs), axisOriginMs);
    if (!Number.isFinite(g)) { toast.info("这句话没有时间戳，无法定位到录音"); return; }
    if (spans.some((s) => g >= s.fromSec && g < s.toSec)) {
      setSeek({ sec: g, nonce: Date.now() });
      return;
    }
    const nextI = spans.findIndex((s) => s.fromSec > g);
    const prevI = spans.reduce((acc, s, i) => (s.toSec <= g ? i : acc), -1);
    if (nextI < 0) {
      toast.info(`这句话晚于第 ${spans.length} 段录音的结尾，那段没有录到声音`);
      return;
    }
    toast.info(prevI >= 0
      ? `第 ${prevI + 1} 段与第 ${nextI + 1} 段之间没有录音，已跳到第 ${nextI + 1} 段开头`
      : `录音从会议第 ${fmtDur(spans[nextI].fromSec)} 才开始，已跳到第 ${nextI + 1} 段开头`);
    setSeek({ sec: g, nonce: Date.now() });
  };

  /**
   * 页签卡「吸顶 + 卡内滚」的开关(口径见 detail.css 文件头): 整页滚到卡片顶边贴上吸顶线
   * 之后才挂 .pin, 由 CSS 那组 .card-flex.pin 规则接管定高、卡体内滚、工具条吸顶、输入卡钉底。
   *
   * 节点刻意用 state 交接而不是 ref: 本页有三个提前 return(加载中/出错/不在可见范围),
   * 那些渲染里卡片根本不存在, 直接读 ref 的 effect 会空跑一次且卡片出现后再也不回来。
   */
  const [pinCard, setPinCard] = useState(null);
  const [pin, setPin] = useState(false);
  useEffect(() => {
    const view = pinCard?.closest(".view");
    if (!pinCard || !view) return undefined;
    // 矮屏保底: 视口剩余高不够一屏正文就别吸顶(旧口径 .card-flex 上 min-height:300 的同一
    // 层顾虑), 退回整页滚 —— 把正文挤成一条比让人多滚两下更糟。
    const MIN_H = 480;
    let raf = 0;
    // 卡片顶边在"整页没滚"时距滚动视口顶的距离(= 上内边距 + 页头卡 + 播放器 + 间距)。
    // 只在未吸顶时刷新: 吸顶后 rect 被 sticky 夹在吸顶线上, 量出来是 0 而不是这个偏移。
    let topAtRest = 0;
    const sync = () => {
      raf = 0;
      const h = view.clientHeight;
      const rect = pinCard.getBoundingClientRect();
      const line = view.getBoundingClientRect().top
        + (parseFloat(getComputedStyle(view).paddingTop) || 0) + 1;
      const stuck = h >= MIN_H && rect.top <= line;
      if (!stuck) topAtRest = rect.top - view.getBoundingClientRect().top + view.scrollTop;
      // 定高/兜底高要的数都写在卡片自己身上, 与上面判定的 rect 同一个 .view 量出来, 同源不打折
      pinCard.style.setProperty("--detail-view-h", `${h}px`);
      // 兜底撑满: 让卡片至少从"它本来的位置"铺到视口下沿留 18px。整页滚不动的大窗口全靠这条
      // 才有"输入框置底"的效果(口径见 detail.css 里 min-height 那条); 300 是地板: 页头就把
      // 视口占满时宁可留一点真实跑道, 让吸顶还能靠滚动触发。
      pinCard.style.setProperty("--detail-fill-h", `${Math.max(300, h - 18 - topAtRest)}px`);
      setPin(stuck);
    };
    // 一次滚动事件里量一回就够: rAF 合帧, 免得每 tick 两次强制重排
    const schedule = () => { if (!raf) raf = requestAnimationFrame(sync); };
    sync();
    const ro = new ResizeObserver(schedule);
    ro.observe(view);
    view.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      view.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [pinCard]);

  if (res.loading && !res.data) {
    return <div className="page detail-page"><Loading text="读取纪要…" /></div>;
  }
  if (res.error) {
    return (
      <div className="page detail-page">
        <div className="card"><div className="card-bd">
          <Failed error={res.error} onRetry={res.reload} text="纪要详情加载失败" />
        </div></div>
      </div>
    );
  }
  // visOf='none' 的专属页(原型第 1439-1444 行)。刻意不用通用 404: "涉密且你不在名单内"
  // 与"链接失效"表现一致正是这套可见性要的效果, 文案逐字照原型。
  if (res.data?.notFound || !m) {
    return (
      <div className="page detail-page">
        <div className="card"><div className="card-bd"><div className="locked">
          <div className="li"><Icon name="shield" /></div>
          <h3>这篇纪要不存在于你的可见范围</h3>
          <p>
            它被标记为涉密，且你不在参会名单内。系统不会向你暴露它的标题、时间与参会人，
            因此这里与"链接失效"表现一致 —— 这正是要的效果。
          </p>
          <Button size="small" style={{ marginTop: 12 }} onClick={backToLibrary}>
            <Icon name="back" />返回纪要管理库
          </Button>
        </div></div></div>
      </div>
    );
  }

  // 页签徽标 = 「问答记录」这一屏实际列出的条数, 与右侧「我的问答」那个 kpi 同一个数、
  // 同一个来源(不是两个口径): /api/qa-history 会把验签出来的 actor 带给 gateway 的 /qa,
  // 返回的本就是"这一场里你提过的"。所以徽标不能改填服务端详情给的 qaCount —— 那个 COUNT
  // 没有按 Actor 过滤(sqlServerStore.minuteDerivedCols), 填进来就变成一个比列表大的数,
  // 而人点进去只会看到自己那几条, 差额看起来像"有几条被藏起来了"。
  const counts = { trans: m.transcriptCount || 0, qa: qaItems.length, chat: chatItems.length };
  // canEditContent 由详情接口下发(token-service 与写侧 PUT 的准入同源算出: 主持人/名单内/
  // 记录人/建档人/管理员, 或被批了「读写」授权)。只读授权(vis=full 但生效级别=read)的人
  // 拿到 false —— 行内「修改」整排不渲染, 而不是点了保存才吃 403。
  const canEdit = !masked && !denied && res.data?.canEditContent !== false;
  // 只读被授权人(不在名单内、被批过 read): 给「申请读写」入口走新一轮审批。
  // 服务端 createAccessRequest 只复用 pending 单 —— approved 读 + 新建写是两条独立申请;
  // 写单被批后 AccessGrant upsert 成 write, canEditContent 随之翻 true, 入口自动消失。
  const readOnlyGrantee = !masked && !denied && !canEdit && m.grantAccessLevel === "read";
  const upgradePending = readOnlyGrantee && m.myRequest?.status === "pending";
  // 问答留档的"依据编号": 本平台的 MeetingQa 是按场次存的(一次提问只召回这一场),
  // 所以等价于原型 findRefs 的聚焦态 —— refs 恒等于本篇。未建档时没有档案号, 给会议号。
  const qaRefs = [m.code || `会议 #${m.meetingId}`];

  /**
   * 三个页签的内容。在这里建好交给 Tabs 的 items —— antd 的面板是"访问过才挂载、
   * 切走只藏不卸"(destroyOnHidden 默认 false), 与本页原实现的约定一致: 转写列表卸掉再
   * 装回来要重取一次全量, 播放高亮也会跟着丢。
   */
  const panes = {
    body: editing ? (
      <EditPane
        draft={draft}
        setDraft={setDraft}
        companies={companies}
        categories={categories}
        busy={busy}
        onSave={saveMeta}
        onCancel={() => { setEditing(false); setDraft(null); setConflict(""); }}
      />
    ) : (
      <BodyTab
        m={m}
        canEdit={canEdit}
        code={m.code}
        minuteExists={m.minuteExists}
        attachments={m.attachments}
        onChanged={reloadDetail}
        conflict={conflict}
        onSaveContent={saveContent}
        onSaveKeywords={saveKeywords}
        onSaveBackground={saveBackground}
        onKeyword={(kw) => {
          // 门户多标签：在管理库检索 = 请门户切回（并激活）列表标签本身，本页不动；
          // 门户没回执（旧版）或独立部署则照常本地跳
          const href = `${PLATFORM_PATHS.library}?${new URLSearchParams({ q: kw }).toString()}`;
          openPortalTab(href).then((acked) => { if (!acked) navigate(href); });
        }}
      />
    ),
    trans: (
      <TranscriptTab
        tr={tr}
        meetingId={m.meetingId}
        minute={m}
        spans={spans}
        axisOriginMs={axisOriginMs}
        playT={playT}
        playing={playing}
        onJump={jumpToRecording}
        canPlay={hasAudio}
        audioPending={!hasAudio && audioSec > 0}
      />
    ),
    qa: (
      <QaTab
        items={qaItems}
        loading={qaHist.loading}
        error={qaHist.error}
        onRetry={qaHist.reload}
        refs={qaRefs}
        onAsk={(q) => navigate(PLATFORM_PATHS.aiAsk(m.code ? [m.code] : [], q))}
        canAsk={AI_SEARCH_ENABLED}
      />
    ),
    ask: (
      <AskTab
        meetingId={m.meetingId}
        speakers={tr.speakers}
        // 卡片吸顶后滚动层换成了页签卡体, 问完一轮"滚到最新一条"要知道该滚哪一层
        pinned={pin}
        // 问完一轮就把「问答记录」的清单重取一遍: 页签徽标与右侧「我的问答」都数这个,
        // 不刷就成了"明明问了, 数字还是 0"。reload 保留旧数据只翻 loading, 不会闪空态。
        onPersisted={qaHist.reload}
      />
    ),
    chat: (
      <ChatTab
        items={chatItems}
        loading={chatHist.loading}
        error={chatHist.error}
        onRetry={chatHist.reload}
        me={identity}
      />
    ),
    revisions: <RevisionsTab code={m.code} tick={revTick} />,
  };

  /** 页签条与内容区都交给 antd Tabs; activeKey/onChange 仍只认 URL 里的 ?tab=(见 useTabs) */
  const tabItems = TABS.map((t) => {
    return {
      key: t.k,
      label: (
        <>
          {t.n}
          {counts[t.k] != null ? <span className="c">{counts[t.k]}</span> : null}
          {/* 录音还在播而这一屏看不见当前句 = 用户随时可能丢掉上下文; 页签上留个呼吸点,
              切去「AI 纪要」改字时也还看得见进度没停。 */}
          {t.k === "trans" && playing ? <i className="tab-live" aria-hidden /> : null}
        </>
      ),
      // 刻意不给页签节点写行内 display: antd 靠 `.ant-tabs-content-hidden{display:none}`
      // 藏切走的面板, 行内样式会把它顶掉、让三个页签同时可见
      children: (
        <div className={FILL_PANES.has(t.k) ? "card-bd card-bd-fill" : "card-bd"}
          style={t.k === "trans" && pin ? BD_STYLE_TRANS : BD_STYLE}>
          {/* 保持原有 DOM 层级: 卡体 .card-bd 包着页签容器 .tab-pane, 再是各页签内容。
              正文/转写两屏的 .tab-pane 额外挂一个 .card-bd —— 原型这两个 panel 的根节点本身就是
              `<div class="card-bd">`(1495 / 1518 行), 于是内容离卡片左边是 18+16=34px。
              问答两屏(留档 / 当场提问)的根节点是个纯 flex 容器(1536 行), 不叠这 16px, 改用
              .pane-fill 把 detail.css 的高度链一路续到它身上(输入条才贴得到卡片下沿)。
              卡片本身撑满剩余高度对各页签一致, 见 detail.css。 */}
          <div className={FILL_PANES.has(t.k) ? "tab-pane pane-fill" : "tab-pane card-bd"}>
            {panes[t.k]}
          </div>
        </div>
      ),
    };
  });

  return (
    // 页面根不挂 page-fit(那会把整页钉死、页头一上来就滚不动): 起手随 .view 整页滚,
    // 滚到页签那一行后由下面那张卡片的 .pin 接管"页签吸顶 + 卡内滚"。口径见 detail.css 文件头。
    <div className="page detail-page">
      <HeadCard
        m={m}
        masked={masked}
        companyOf={companyOf}
        categoryOf={categoryOf}
        onBack={backToLibrary}
      >
        {masked ? null : (
          canManageVis ? (
            <Button size="small" onClick={toggleRestricted} disabled={visBusy}>
              <Icon name="lock" />{restricted ? "取消涉密" : "设为涉密"}
            </Button>
          ) : null
        )}
        {readOnlyGrantee ? (
          <Button
            size="small"
            type="primary"
            disabled={upgradePending}
            onClick={() => setUpgradeAsk(true)}
            title={upgradePending ? "已有读写申请在审批中" : "你当前是只读授权，提交读写申请走新一轮审批"}
          >
            <Icon name="key" />{upgradePending ? "读写审批中" : "申请读写"}
          </Button>
        ) : null}
      </HeadCard>

      {readOnlyGrantee ? (
        <RequestAccessModal
          open={upgradeAsk}
          minute={m}
          defaultLevel="write"
          onCancel={() => setUpgradeAsk(false)}
          onDone={() => { setUpgradeAsk(false); res.reload(); }}
        />
      ) : null}

      {denied ? (
        <div className="card" style={{ marginBottom: 14 }}><div className="card-bd">
          <div className="note note-warn"><Icon name="lock" />　{denied}（编辑入口已隐藏；需要改动请找该场主持人或管理员）</div>
        </div></div>
      ) : null}

      {regen.exhausted && !regen.busy ? (
        <div className="card" style={{ marginBottom: 14 }}><div className="card-bd">
          <div className="note note-warn">
            本轮等待已到上限，服务端仍在生成中。
            <Button type="link" style={{ padding: 0 }} onClick={() => res.reload()}>再查一次</Button>
          </div>
        </div></div>
      ) : null}

      {masked ? (
        <LockPanel m={m} onApplied={res.reload} />
      ) : (
        <>
          {hasAudio ? (
            <PlayerCard
              spans={spans}
              tot={tot}
              coveredSec={coveredSec}
              gapSec={gapSec}
              seek={seek}
              // 只在转写页签可见时上报播放进度: 每 ~250ms 一次 setState 会重渲染整页
              // (含两三百行转写), 而高亮只有在那一屏才看得见。位置本身仍记进 lastTRef。
              onProgress={(t) => { lastTRef.current = t; setPlayT(tab === "trans" ? t : null); }}
              // 各段真实长度回传 → 重算轴。等值直接返回原对象, 省掉一次无谓的整页重渲染。
              onMeasured={(id, sec) => setMeasuredDur((prev) => (prev[id] === sec ? prev : { ...prev, [id]: sec }))}
              // 播放态要冒上来点亮两处: 当前句的竖条、页签上的小圆点。在别的页签时顺手把
              // playT 补回来, 切回转写那一屏高亮才是立刻在的, 不用等下一次 timeupdate。
              onPlaying={(v) => { setPlaying(v); if (v && tab !== "trans") setPlayT(lastTRef.current); }}
            />
          // 无录音引导条只在「确实没有录音」时出现(原型第 1479 行的条件是 !m.audioSec):
          // audioSec>0 但各段还没落定成可下载文件时宁可不给播放器, 也不能说"本会议未开启
          // 录音" —— 那是句会被拿去对质的事实错误(侧栏那句话说的是"处理中", 见 SideCards)。
          ) : (!audioSec && (m.transcriptCount || 0) > 0) ? (
            <NoRecordingCard />
          ) : null}

          <div className="grid g-2-1" style={{ alignItems: "stretch" }}>
            {/* card-flex = detail.css 里 Tabs 高度链的挂点; .pin 是"定高 + 卡内滚 + 页内
                sticky"那一整组规则的唯一开关(判据与口径见上方 pin 那段与 detail.css 文件头) */}
            <div className={`card card-flex${pin ? " pin" : ""}`} ref={setPinCard}>
              {/* 页签条与内容区都交给 antd Tabs: 未访问过不挂载, 访问过的切走只藏不卸 ——
                  播放器在页签外面, 转写列表卸掉再装回来要重取一次全量、高亮位置也会丢。 */}
              <Tabs
                activeKey={tab}
                onChange={(k) => {
                  // 修改记录是审计信息, 每次点进来都要"现在还成立吗"的新鲜度: 切进来时
                  // bump revTick 让已挂载的 RevisionsTab 重取(页签只藏不卸, 靠它自己不会刷新)。
                  if (k === "revisions") setRevTick((t) => t + 1);
                  goTab(k);
                }}
                items={tabItems}
              />
            </div>

            <SideCards
              m={m}
              companyOf={companyOf}
              speakerN={speakerN}
              qaMine={qaMine}
              audio={audioState}
              audioSec={audioSec}
              canEditAttendees={res.data?.canEditAttendees === true}
              onEditAttendees={() => setAttEdit(true)}
              canGrantAccess={res.data?.canGrantAccess === true}
            />
          </div>
        </>
      )}

      <ConfirmModal
        open={regenAsk}
        title="这篇正文已人工修订"
        okText="仍然重新生成"
        onCancel={() => setRegenAsk(false)}
        onOk={doRegenerate}
      >
        <p style={{ fontSize: 13, lineHeight: 1.85, marginBottom: 8 }}>
          后端的回写对 <span className="mono">ContentSource='manual'</span> 的正文有硬保护：
          它会照常跑一次 AI、把 <span className="mono">GenStatus</span> 置成 ready、归档并刷新生成时间，
          但<b>正文、摘要、关键词都不会被覆盖</b>，<span className="mono">ContentSource</span> 也保持 manual，
          只在 <span className="mono">GenError</span> 里留一条 “kept-manual-content(人工稿未覆盖)” 的痕。
        </p>
        <p style={{ fontSize: 13, lineHeight: 1.85 }}>
          也就是说：这次点击不会换回一份新正文。要真的用 AI 稿覆盖人工稿，得先在数据库里把
          ContentSource 改回 ai —— 那是产品拍板过的"人工稿不被误覆盖"，界面上没有开关。
        </p>
      </ConfirmModal>

      {/* 出席名单编辑: 基线取当前详情的 attendees/excludedAttendees(两者同源同刻, 见
          gateway 的 getMinuteDetail), 保存后整页 reload —— 名单变了, "出席(N)"、悬浮名单、
          以及我自己还有没有阅读权都可能跟着变, 局部补丁式更新一定会漏掉其中一处。 */}
      <AttendeeEditModal
        open={attEdit}
        onClose={() => setAttEdit(false)}
        code={m?.code ?? code}
        title={m?.title}
        attendees={m?.attendees ?? []}
        excluded={m?.excludedAttendees ?? []}
        // reloadDetail = res.reload() + revTick+1: 名单变了要整页刷新, 修改记录页签
        // 也得跟着重取 —— 只 res.reload() 的话留痕列表停在旧数据(留痕是独立 useResource)。
        onSaved={() => reloadDetail()}
      />
    </div>
  );
}

/** 页签状态。放在 URL 里而不是 useState: 工作台的问答条目深链到 ?tab=qa、纪要库的图标按钮
 *  深链到 ?tab=ask，详情页内部再存一份就会出现"链接说 qa、页面显示 body"。 */
function useTabs(searchParams, setSearchParams, masked) {
  const want = searchParams.get("tab");
  const tab = masked ? "body" : (TABS.some((t) => t.k === want) ? want : "body");
  const [seen, setSeen] = useState(() => new Set([tab]));
  useEffect(() => {
    setSeen((s) => (s.has(tab) ? s : new Set(s).add(tab)));
  }, [tab]);
  const goTab = useCallback((k) => {
    const next = new URLSearchParams(searchParams);
    if (k === "body") next.delete("tab");
    else next.set("tab", k);
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  return [tab, seen, goTab];
}

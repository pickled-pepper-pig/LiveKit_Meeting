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
import { Button, Input, Modal, Select, Tabs } from "antd";
import { useMinutes } from "../MinutesContext.jsx";
import {
  getMinute, updateMinute, regenerateMinute, createAccessRequest,
  deleteAttachment, attachmentDownloadUrl, requestAttachmentUploadUrl,
  fmtDur, fmtYMDHM,
} from "../api.js";
import { PLATFORM_PATHS } from "../routes.jsx";
import { POPUP_CLASS } from "../antdTheme.js";
import useResource from "../useResource.js";
import Icon from "../icons.jsx";
import { toast } from "../toast.jsx";
import { CompanyTag, CategoryTag, Avatar } from "../components/Tags.jsx";
import { Failed, Loading } from "../components/PageState.jsx";
import ConfirmModal from "../components/ConfirmModal.jsx";
import { useTranscript, speakerOf } from "../components/useTranscript.js";
import { getMeetingQa, fmtSize, getRecordingUrl } from "../../core/api/recording.js";
import { exportTranscript } from "../../core/transcript/export.js";
import { buildTimeline, findActiveIndex, findCoveringRecording } from "../../core/transcript/playback.js";
import Markdown from "../../meeting/Markdown.jsx";
import "./detail.css";

/** 原型 tabDefs 只有这三项 */
const TABS = [
  { k: "body", n: "纪要正文" },
  { k: "trans", n: "转写原文" },
  { k: "qa", n: "问答留档" },
];
/** 页签卡体的内边距(与右侧各卡一致) */
const BD_STYLE = { padding: "16px 18px" };
/**
 * 「问答正文撑满卡片」这条高度链在换 antd Tabs 之后会断: detail.css 用的是
 * `.card-flex > .card-bd` / `.card-flex > .card-bd > .tab-pane` 两组直系子选择器,
 * 而 Tabs 在中间插了 `.ant-tabs-body` 与页签节点(`.ant-tabs-content`),  css 文件不在
 * 本次改动范围内 —— 所以把同一组 flex 值就地写进行内样式, 只给需要它的问答页签。
 * (另外两个页签按自然高度排: 内容比容器高时套 flex 反而会被压扁。)
 */
const QA_TABS_STYLES = { body: { display: "flex", flexDirection: "column", minHeight: 0, height: "100%" } };
const QA_PANE_STYLE = { flexGrow: 1, minHeight: 0 };
const QA_BD_STYLE = { ...BD_STYLE, display: "flex", flexDirection: "column", minHeight: 0, height: "100%" };
const QA_FLEX_STYLE = { flex: 1, display: "flex", flexDirection: "column", minHeight: 0 };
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
/** 会议开始 -> 首段录音开始 的偏移(原型 m.audioFrom 的等价物; 算不出给 0 即"全程覆盖") */
function audioFromOf(startedAt, firstRecStartedAt) {
  const a = toMs(startedAt);
  const b = toMs(firstRecStartedAt);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, (b - a) / 1000);
}

/**
 * 查阅申请弹层。理由必填 —— 后端也必填(sqlServerStore.createAccessRequest 对空 Reason 回
 * 400), 在前端先挡一次是为了让审批人有得看, 而不是把"申请了个寂寞"推给服务端。
 */
function RequestAccessModal({ open, minute, onCancel, onDone }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setReason(""); }, [open]);

  const submit = async () => {
    const why = reason.trim();
    if (!why) { toast.warn("请填写申请理由"); return; }
    setBusy(true);
    try {
      await createAccessRequest({ code: minute.code ?? minute.meetingId, reason: why });
      toast.success("申请已提交，等待管理员或该场参会人处理");
      onDone();
    } catch (e) {
      toast.error(e.message || "提交失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal className="plf" open={open} title="申请查阅" width={520} onCancel={onCancel} footer={null}>
      <div className="fm" style={{ gridTemplateColumns: "1fr" }}>
        <div className="f full">
          <label>申请理由(审批人据此判断，会随申请一并留档)</label>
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
        批准后对该篇长期可读，并留一条审计。涉密纪要对非参会人完全隐身，不在可申请之列。
      </div>
      <div className="row" style={{ justifyContent: "flex-end", marginTop: 16 }}>
        <Button onClick={onCancel} disabled={busy}>取消</Button>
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
          <h2 style={{ fontSize: 19, fontWeight: 700, letterSpacing: "-.3px", lineHeight: 1.4, margin: 0 }}>{m.title}</h2>
          <span className="mono muted" style={{ fontSize: 12 }}>{m.code || `会议 #${m.meetingId} · 未建档`}</span>
        </div>
        <div className="row" style={{ gap: 9, flexWrap: "wrap" }}>
          <CompanyTag companyOf={companyOf} k={m.companyKey} />
          <CategoryTag categoryOf={categoryOf} k={m.categoryKey} />
          {masked ? (
            <span className="pill" style={{ color: "#a8b1c2", borderColor: "#dfe4ec" }}><Icon name="lock" />仅目录可见</span>
          ) : null}
          <span className="pill"><Icon name="cal" />{fmtYMDHM(m.startedAt)}</span>
          {m.durationMin ? <span className="pill"><Icon name="clock" />{m.durationMin} 分钟</span> : null}
          <span className="pill"><Icon name="people" />{m.attendeeCount || 0} 人</span>
          {!masked && m.roomName ? <span className="pill mono">房间 {m.roomName}</span> : null}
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
              {[m.hostName, ...m.attendees.map((a) => a.name)].filter(Boolean).join(" · ")}
            </p>
          ) : null}

          {req?.status === "pending" ? (
            <div className="snote" style={{ maxWidth: 520, margin: "14px auto 0", textAlign: "left" }}>
              <Icon name="check" />　你已提交查阅申请，等待 <b>管理员或该场会议的参会人</b> 处理。批准后长期有效，并留一条审计。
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
 * 录音播放器(原型第 1468-1478 行的 .player)。
 *
 * 原型假设整场只有一份混音 MP3; 真实后端按「开始/停止录制」切成多段 Recording, 所以这里
 * 把它们**按完成顺序首尾相接**成同一条时间轴: 全局秒 = 该段在全局轴上的起点 + 段内
 * currentTime。服务端给的 audioSec 正是各段 DurationMs 之和, 于是 p-tot 与
 * 「混音录音 MP3」这句话都仍然站得住。代价: 段与段之间的空档被压平, 轴上没有"没录的那几分钟"。
 *
 * <audio> 全部 display:none 挂在 .player 外面(控件条不能进 flex)。签名直接取而不走
 * useSignedAudioUrl —— 那个 hook 靠 IntersectionObserver 判定"这一行看得见的", 隐藏的
 * audio 元素永远不 intersect, 链接就永远取不到。
 */
function PlayerCard({ spans, tot, speakerN, audioFrom, seek, onProgress }) {
  const els = useRef([]);
  const appliedRef = useRef(0);
  const [src, setSrc] = useState({}); // recId -> { url } | { error }
  const [ui, setUi] = useState({ playing: false, idx: 0, cur: 0, rate: 1 });
  const idKey = spans.map((s) => s.rec.id).join(",");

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

  const cur = (spans[ui.idx]?.from ?? 0) + ui.cur;
  const pct = tot > 0 ? Math.min(100, (cur / tot) * 100) : 0;

  const playAt = async (i, local) => {
    const el = els.current[i];
    const s = spans[i];
    if (!el || !s) return;
    const got = src[s.rec.id];
    if (!got?.url) { toast.error(got?.error || "录音地址尚未就绪，请稍后重试"); return; }
    el.currentTime = Math.max(0, local);
    el.playbackRate = ui.rate;
    setUi((x) => ({ ...x, idx: i, cur: local }));
    try { await el.play(); } catch { /* 浏览器自动播放策略: 用户再点一次就好 */ }
  };

  const seekGlobal = (sec) => {
    if (!spans.length) return;
    const t = Math.max(0, Math.min(tot || 0, sec));
    let i = spans.length - 1;
    for (let k = 0; k < spans.length; k += 1) {
      if (t < spans[k].from + spans[k].dur) { i = k; break; }
    }
    spans.forEach((_, k) => { if (k !== i) els.current[k]?.pause(); });
    playAt(i, Math.max(0, t - spans[i].from));
  };

  // 从转写页签跳过来(nonce 保证同一次点击只生效一遍, 重渲染不会重复 seek)
  useEffect(() => {
    if (!seek || seek.nonce === appliedRef.current) return;
    appliedRef.current = seek.nonce;
    seekGlobal(seek.sec);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seek]);

  const onTrack = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (!box.width || !tot) return;
    seekGlobal(Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) * tot);
  };

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-bd" style={{ padding: "12px 16px" }}>
        <div className="player">
          <span
            className="p-play"
            title={ui.playing ? "暂停" : "播放"}
            onClick={() => {
              if (ui.playing) { els.current[ui.idx]?.pause(); return; }
              playAt(ui.idx, ui.cur);
            }}
          >
            <Icon name={ui.playing ? "pause" : "play"} />
          </span>
          <span className="p-cur">{fmtDur(cur)}</span>
          <span className="p-track" onClick={onTrack}>
            <i style={{ width: `${pct}%` }} />
            <b style={{ left: `${pct}%` }} />
          </span>
          <span className="p-tot">{fmtDur(tot)}</span>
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
          <span className="pill"><Icon name="audio" />混音录音 MP3 · {speakerN} 位发言人</span>
        </div>
        {audioFrom > 1 ? (
          <div className="snote" style={{ marginTop: 9 }}>
            <Icon name="clock" />录音于会议第 {fmtDur(audioFrom)} 处开启，仅覆盖 {fmtDur(audioFrom)}–{fmtDur(audioFrom + tot)}；
            此前内容仅存转写，播放器时间轴对应录音本身。
          </div>
        ) : null}
        {spans.map((s, i) => (
          <audio
            key={s.rec.id}
            ref={(n) => { els.current[i] = n; }}
            src={src[s.rec.id]?.url ?? undefined}
            preload="none"
            style={{ display: "none" }}
            onPlay={() => setUi((x) => ({ ...x, playing: true, idx: i }))}
            onPause={() => setUi((x) => (x.idx === i ? { ...x, playing: false } : x))}
            onTimeUpdate={(e) => {
              const t = e.currentTarget.currentTime;
              setUi((x) => (x.idx === i && Math.abs(x.cur - t) < 0.25 ? x : { ...x, idx: i, cur: t }));
              onProgress?.((spans[i]?.from ?? 0) + t);
            }}
            onEnded={() => {
              if (i + 1 < spans.length) playAt(i + 1, 0);
              else { setUi((x) => ({ ...x, playing: false, cur: 0 })); onProgress?.(0); }
            }}
            onError={() => {
              if (src[s.rec.id]?.url) setSrc((m) => ({ ...m, [s.rec.id]: { error: "音频加载失败（链接可能已过期）" } }));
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
 * (归属公司 / 会议类别 / 记录人 / 密级)在本平台**只有这里能改** ——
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
          <label>法人公司</label>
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

/** 侧栏两张卡(原型 side 第 1559-1580 行): 会议信息 + 音频与转写资产 */
function SideCards({ m, companyOf, speakerN, qaMine, audioFrom, audioSec }) {
  const coverPct = m.durationMin ? Math.round((audioSec / 60 / m.durationMin) * 100) : 0;
  return (
    <div className="stack" style={{ display: "flex", flexDirection: "column" }}>
      {/* flex:0 覆盖 platform.css 对 .g-2-1 侧栏卡的 flex:1 拉伸: 左栏正文很长时,
          被拉伸的两张卡下半截全是空白(内容只有几行)。这里让卡按内容自然高度排布。 */}
      <div className="card" style={{ flex: "0 0 auto" }}>
        <div className="card-hd"><h3>会议信息</h3></div>
        <div className="card-bd" style={{ padding: 12 }}>
          <div className="flds" style={{ gridTemplateColumns: "1fr" }}>
            <div className="fld">
              <div className="k">主持人</div>
              <div className="v">
                <span className="row" style={{ gap: 6 }}>
                  {m.hostName ? <><Avatar name={m.hostName} size={20} />{m.hostName}</> : "—"}
                </span>
              </div>
            </div>
            <div className="fld">
              <div className="k">纪要生成</div>
              <div className="v">
                <span className="row" style={{ gap: 6 }}>
                  <Icon name="ai" />AI 自动生成 · 主持人可修订
                </span>
              </div>
            </div>
            <div className="fld">
              <div className="k">归属</div>
              <div className="v">
                {companyOf(m.companyKey).name}
              </div>
            </div>
            <div className="fld full">
              <div className="k">出席（{m.attendees?.length ?? m.attendeeCount ?? 0}）</div>
              <div className="row wrap" style={{ gap: 6, marginTop: 4 }}>
                {m.attendees?.length
                  ? m.attendees.map((a) => (
                    <span key={a.id ?? a.name} className="pill" style={{ paddingRight: 8 }} title={a.role === "host" ? "主持人" : undefined}>
                      <Avatar name={a.name} size={18} />{a.name}
                    </span>
                  ))
                  : <span className="muted" style={{ fontSize: "11.8px" }}>门单为空</span>}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="card" style={{ flex: "0 0 auto" }}>
        <div className="card-hd"><h3>音频与转写资产</h3></div>
        <div className="card-bd" style={{ padding: 12 }}>
          <div className="grid g2" style={{ gap: 9 }}>
            <div className="kpi" style={{ padding: "11px 12px", boxShadow: "none" }}>
              <div className="lb">转写句数</div>
              <div className="vl" style={{ fontSize: 20, color: "var(--pri)" }}>{m.transcriptCount || 0}</div>
            </div>
            <div className="kpi" style={{ padding: "11px 12px", boxShadow: "none" }}>
              <div className="lb">录音时长</div>
              <div className="vl" style={{ fontSize: 20, color: "var(--cyan)" }}>{audioSec ? fmtDur(audioSec) : "—"}</div>
            </div>
            <div className="kpi" style={{ padding: "11px 12px", boxShadow: "none" }}>
              <div className="lb">发言人</div>
              <div className="vl" style={{ fontSize: 20, color: "var(--purple)" }}>{speakerN}</div>
            </div>
            <div className="kpi" style={{ padding: "11px 12px", boxShadow: "none" }}>
              <div className="lb">我的问答</div>
              <div className="vl" style={{ fontSize: 20, color: "var(--green)" }}>{qaMine}</div>
            </div>
          </div>
          {audioFrom > 1 ? (
            <div className="snote" style={{ marginTop: 9 }}>
              录音区间 {fmtDur(audioFrom)}–{fmtDur(audioFrom + audioSec)} · 覆盖会议 {coverPct}%
            </div>
          ) : !audioSec ? (
            <div className="snote" style={{ marginTop: 9 }}>本会议无混音录音，仅逐路转写。</div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * 转写页签。时间列与原型一致，显示"相对本场第一条转写"的偏移(m:ss)而不是墙上时刻：
 * 一屏十几行时 HH:MM:SS 那六个字符会挤掉真正要看的说话人，而翻页时相对位置反而更有用。
 * 需要墙上时刻的地方另有两处：行内 title 与导出 txt 的「时间零点」行
 * (startMs 本身就是墙上时间戳，见 core/transcript/playback.js 文件头的实测说明，
 * 所以点一句跳到录音的位置是按墙上时间换算的，不受这里显示成相对值的影响)。
 *
 * 高亮"正在播的那一句"要求把每条转写映射到播放器的全局轴上(见 PlayerCard 的拼接口径):
 * 逐条 findCoveringRecording + buildTimeline, 得到它落在第几段录音的哪一秒, 再叠上该段
 * 的全局起点。findActiveIndex 取"最后一条 t0 <= 当前秒", 句间静音时保持上一条高亮。
 */
function TranscriptTab({ tr, meetingId, minute, speakerN, spans, playT, onJump }) {
  const [limit, setLimit] = useState(TRANSCRIPT_CHUNK);
  const segs = tr.segments;
  const origin = Number(segs[0]?.startMs);
  const recs = useMemo(() => spans.map((s) => s.rec), [spans]);
  const wantCues = playT != null && spans.length > 0;
  const cues = useMemo(() => {
    if (!wantCues) return null;
    return segs.map((s) => {
      const rec = findCoveringRecording(recs, Number(s.startMs));
      if (!rec) return { t0: NaN, playable: false };
      const span = spans.find((x) => x.rec.id === rec.id);
      const cue = buildTimeline([s], rec).cues?.[0];
      return cue?.playable && span ? { t0: span.from + cue.t0, playable: true } : { t0: NaN, playable: false };
    });
  }, [wantCues, segs, recs, spans]);
  const activeIdx = cues ? findActiveIndex(cues, playT) : -1;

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
      <div className="row" style={{ gap: 9, marginBottom: 9, flexWrap: "wrap" }}>
        <span className="pill"><Icon name="mic" />双模型转写 · paraformer / SenseVoice 热切换</span>
        <span className="pill">声纹归属 {speakerN} 人</span>
        <span className="sp" />
        <span className="muted" style={{ fontSize: "11.8px" }}>点击任意一句跳到录音对应位置</span>
        <Button
          type="link"
          style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 10px", background: "rgba(28,82,222,.06)" }}
          onClick={doExport}
        >
          <Icon name="out" />导出 txt
        </Button>
      </div>
      <div className="tr-list">
        {shown.map((s, i) => {
          const who = speakerOf(s);
          const wallMs = Number(s.startMs);
          return (
            <div
              key={s.id ?? `${i}-${s.startMs}`}
              className={`tr-i${i === activeIdx ? " on" : ""}`}
              title={`跳到录音对应位置 · 墙上时刻 ${Number.isFinite(wallMs) ? hhmm(wallMs) : "未知"}`}
              onClick={() => onJump(s)}
            >
              <span className="tr-t">{Number.isFinite(wallMs) ? clockOf(wallMs - origin) : "—"}</span>
              <span className="tr-sp"><Avatar name={who} size={20} /></span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="tr-nm">{who}</div>
                <div className="tr-x">{String(s.text ?? "").replace(/[【】]/g, "")}</div>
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
 * 问答留档页签(原型第 1535-1557 行)。
 *
 * 面板只负责"回看": 每一条 .qa-i 悬停给出当时的 AI 回答快照与依据编号, 底部的输入框
 * 是**离开本页**的入口 —— 按原型的 askInline 把问题交给 AI 跨纪要检索页并自动发送
 * (带本篇档案号做聚焦, 等价于原型的 AI_FOCUS; 平台侧的流式问答与发言人过滤在那一页)。
 * 这里不再就地起流: 原型详情页没有"当场回答"这件事, 两套问答入口只会让同一句话有两种答法。
 *
 * 清单由上层取(见 MinuteDetailPage 里 qaHist 那段): 页签徽标与右侧「我的问答」两个数字
 * 都要用它, 放在本页里就得为了一个数字把整张列表再拉一遍。
 */
function QaTab({ items, loading, error, onRetry, me, refs, onAsk }) {
  const [q, setQ] = useState("");

  const submit = () => {
    const s = q.trim();
    if (!s) return;
    onAsk(s);
  };

  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 420 }}>
      <div style={{ flex: 1 }}>
        {loading && !items.length ? <Loading text="读取问答留档…" /> : error ? (
          <Failed error={error} onRetry={onRetry} text="问答留档加载失败" />
        ) : items.length ? items.map((t) => {
          const when = fmtYMDHM(t.createdAt);
          const answer = String(t.answer ?? "").trim();
          const who = t.actorKnown ? (t.actor === me ? "我" : t.actor) : "未验签";
          return (
            <div className="qa-i" key={t.id ?? t.question}>
              <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
                <span style={{ color: "var(--pri)", flex: "0 0 auto", marginTop: 2 }}><Icon name="search" /></span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 500 }}>{t.question}</div>
                  <div className="muted" style={{ fontSize: "11.4px", marginTop: 3 }}>
                    {who} 提问于 {when || "—"} · <span className="qa-hint">悬停查看当时的 AI 回答</span>
                  </div>
                </div>
              </div>
              <div className="qa-pop">
                <div className="qa-pop-hd"><Icon name="ai" />AI 回答 · {when || "—"}</div>
                <div className="qa-pop-tx">{answer ? <Markdown md={answer} /> : "（该记录未存留回答快照）"}</div>
                <div className="qa-pop-ref">
                  依据 {refs.length} 篇纪要：
                  {refs.map((r, i) => (
                    <React.Fragment key={r}>{i ? "、" : ""}<span className="mono">{r}</span></React.Fragment>
                  ))}
                </div>
              </div>
            </div>
          );
        }) : <div className="empty">本篇还没有问答记录</div>}
      </div>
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
    </div>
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
  conflict, onSaveContent, onSaveKeywords, onKeyword,
}) {
  const docRef = useRef(null);
  const kwRef = useRef(null);
  const [bodyOn, setBodyOn] = useState(false);
  const [kwOn, setKwOn] = useState(false);
  const [kwText, setKwText] = useState("");

  const gen = m.genStatus;
  const noContent = !m.content;

  const saveBody = async () => {
    const html = docRef.current?.innerHTML ?? "";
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

  return (
    <>
      {m.background ? (
        <>
          <div className="sec-t">会议背景</div>
          <div style={{ fontSize: "13.2px", color: "#26303f", lineHeight: 1.8, marginBottom: 14 }}>{m.background}</div>
        </>
      ) : null}

      <div className="sec-t">
        会议纪要正文
        {canEdit && !noContent ? (
          <Button type="link" onClick={() => (bodyOn ? saveBody() : setBodyOn(true))}>
            {bodyOn ? <><Icon name="check" />保存</> : "修改"}
          </Button>
        ) : null}
      </div>

      {bodyOn ? (
        <div className="note note-warn" style={{ marginBottom: 9 }}>
          正文是 <b>受限 HTML</b>：服务端只放行 <span className="mono">p / h4 / ul / li / strong / span.hl</span>，
          其余标签与属性在保存时被丢弃。
        </div>
      ) : null}
      {conflict ? (
        <div className="note note-warn" style={{ marginBottom: 9 }}>{conflict}</div>
      ) : null}

      {noContent ? (
        <div className="state-box">
          {gen === "running" || gen === "pending"
            ? "正文还在生成中，散会后由 AI 自动出稿，稍后刷新即可。"
            : (gen === "failed"
              ? `正文生成失败：${m.genError || "未知原因"}。可用「重新生成」再试一次。`
              : "这篇还没有正文。")}
        </div>
      ) : (
        // 信任边界在服务端: 落库前必过 sanitizeMinuteHtml(白名单 p/h4/ul/li/strong/span.hl，
        // 属性一律丢，注释与 CDATA 先整段删)，AI 生成与人工修订两条路径共用同一份实现。
        // 前端刻意不做二次清洗: 再洗一遍就是第二套口径, 两边规则一旦漂开, 症状是
        // "服务端认为合法的排版在页面上凭空消失", 而没人能从报错里看出是这个原因。
        <div
          className="doc"
          id="docBody"
          ref={docRef}
          contentEditable={bodyOn || undefined}
          suppressContentEditableWarning
          dangerouslySetInnerHTML={{ __html: m.content }}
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
  const { companyOf, categoryOf, companies, categories, identity } = useMinutes();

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
  const [regenAsk, setRegenAsk] = useState(false);
  const [regen, setRegen] = useState({ busy: false, tries: 0, exhausted: false });
  const [playT, setPlayT] = useState(null);  // 播放器当前秒(只在转写页签可见时上报)
  const [seek, setSeek] = useState(null);    // { sec, nonce }
  const aliveRef = useRef(true);
  useEffect(() => () => { aliveRef.current = false; }, []);

  // 兜底引用要稳定: 直接在渲染里写 `|| []` 会让下面 spans 的 memo 每次渲染都重算
  const recSrc = m?.recordings;
  const recordings = useMemo(() => (Array.isArray(recSrc) ? recSrc : []), [recSrc]);
  // 可播段拼成的全局时间轴(见 PlayerCard 文件头): 无 filePath 的段(未录完/上锁)自然被滤掉
  const { spans, tot } = useMemo(() => {
    let acc = 0;
    const list = recordings.filter((r) => r.filePath).map((rec) => {
      const dur = Number(rec.durationMs) > 0 ? Number(rec.durationMs) / 1000 : 0;
      const from = acc;
      acc += dur;
      return { rec, from, dur };
    });
    return { spans: list, tot: acc > 0 ? acc : (Number(m?.audioSec) || 0) };
  }, [recordings, m?.audioSec]);
  const audioSec = Number(m?.audioSec) || 0;
  const hasAudio = spans.length > 0;
  const audioFrom = hasAudio ? audioFromOf(m?.startedAt, spans[0].rec.startedAt) : 0;

  // 页签只藏不卸(见下方渲染), 转写取数也必须跟着"打开过"而不是"当前在看": 从别的页签
  // 切回来时不该再等一次网络, 而没打开过就不该发请求(正文上锁时更是根本不该拉转写)。
  const needTr = !masked && seen.has("trans");
  const tr = useTranscript(m?.meetingId, { all: true, enabled: needTr });
  // 优先服务端算好的 speakerCount(全量口径); 转写拉回来后在没有该字段时才退回本地人数
  const speakerN = Number(m?.speakerCount) || tr.speakers.length;

  /**
   * 问答留档清单在**页级**取, 不在页签里取。
   *
   * 原因不是性能: 右侧那张卡的 kpi 叫「我的问答」, 而服务端详情给的 qaCount 是**这一场
   * 全部人**的问答条数(sqlServerStore.minuteDerivedCols 里那条 COUNT 没有按 Actor 过滤)。
   * 拿它填「我的问答」就是句假话 —— 只有把清单本身拉下来按验签身份数一遍才是对的数。
   * 上锁态(masked)不去拉: /api/qa-history 走的是"能看到转写的人就能看到它的衍生"那套
   * 口径, 平台这边替一个只该看见目录的人去试探它, 等于绕过刚判给他的可见性。
   */
  const qaMeetingId = masked ? null : (m?.meetingId ?? null);
  const qaHist = useResource(
    () => (qaMeetingId ? getMeetingQa(qaMeetingId) : Promise.resolve({ items: [] })),
    [qaMeetingId],
  );
  const qaItems = useMemo(
    () => (Array.isArray(qaHist.data?.items) ? qaHist.data.items : []),
    [qaHist.data],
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
      res.reload();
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
      res.reload();
      return true;
    } catch (e) {
      handleWriteError(e, "关键词保存失败");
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
      res.reload();
    } catch (e) {
      handleWriteError(e, "保存失败");
    } finally {
      setBusy(false);
    }
  };

  /**
   * 涉密开关(原型 toggleRestricted, 只有主持人那一支渲染)。
   * "是不是主持人"这里只决定按钮显不显示, 真正的裁决在 token-service 的
   * editPermissionOf + PUT 白名单里 —— 与本页其它写入口同一套口径, 不自建第二套。
   */
  const restricted = m?.visibility === "restricted";
  const isHost = !!identity && !!m?.hostName && m.hostName === identity;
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
          if (aliveRef.current) res.reload();
          return true;
        }
      } catch {
        /* 单次轮询失败不终止: 网关抖一下不等于生成失败, 下一轮还会再看 */
      }
    }
    if (aliveRef.current) {
      setRegen((s) => ({ ...s, exhausted: true }));
      res.reload();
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
        res.reload();
      } else {
        toast.success("正文已按当前转写重出");
        res.reload();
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

  /** 点一句转写 -> 播放器跳到那一句对应的录音位置(没有录音时按原型不响应, 不报错) */
  const jumpToRecording = (seg) => {
    if (!hasAudio) return;
    const rec = findCoveringRecording(spans.map((s) => s.rec), Number(seg.startMs));
    if (!rec) { toast.info("这句话不在任何一段已完成录音的时间区间内"); return; }
    const cue = buildTimeline([seg], rec).cues?.[0];
    const span = spans.find((s) => s.rec.id === rec.id);
    if (!cue?.playable || !span) { toast.info("这句话落在录音窗口之外"); return; }
    setSeek({ sec: span.from + cue.t0, nonce: Date.now() });
  };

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
          <Button size="small" style={{ marginTop: 12 }} onClick={() => navigate(PLATFORM_PATHS.library)}>
            <Icon name="back" />返回纪要管理库
          </Button>
        </div></div></div>
      </div>
    );
  }

  // 页签徽标是"这一屏能看到几条", 与右侧「我的问答」是两个口径(前者含他人的提问留档)
  const counts = { trans: m.transcriptCount || 0, qa: qaItems.length };
  const canEdit = !masked && !denied;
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
        onChanged={res.reload}
        conflict={conflict}
        onSaveContent={saveContent}
        onSaveKeywords={saveKeywords}
        onKeyword={(kw) => navigate(`${PLATFORM_PATHS.library}?${new URLSearchParams({ q: kw }).toString()}`)}
      />
    ),
    trans: (
      <TranscriptTab
        tr={tr}
        meetingId={m.meetingId}
        minute={m}
        speakerN={speakerN}
        spans={spans}
        playT={playT}
        onJump={jumpToRecording}
      />
    ),
    qa: (
      <QaTab
        items={qaItems}
        loading={qaHist.loading}
        error={qaHist.error}
        onRetry={qaHist.reload}
        me={identity}
        refs={qaRefs}
        onAsk={(q) => navigate(PLATFORM_PATHS.aiAsk(m.code ? [m.code] : [], q))}
      />
    ),
  };

  /** 页签条与内容区都交给 antd Tabs; activeKey/onChange 仍只认 URL 里的 ?tab=(见 useTabs) */
  const tabItems = TABS.map((t) => {
    const stretch = t.k === "qa";
    return {
      key: t.k,
      label: (
        <>
          {t.n}
          {counts[t.k] != null ? <span className="c">{counts[t.k]}</span> : null}
        </>
      ),
      // 刻意不给页签节点写行内 display: antd 靠 `.ant-tabs-content-hidden{display:none}`
      // 藏切走的面板, 行内样式会把它顶掉、让三个页签同时可见
      ...(stretch ? { style: QA_PANE_STYLE } : null),
      // 保持原有 DOM 层级: 卡体 .card-bd 包着页签容器 .tab-pane, 再是各页签内容。
      // 正文/转写两屏的 .tab-pane 额外挂一个 .card-bd —— 原型这两个 panel 的根节点本身就是
      // `<div class="card-bd">`(1495 / 1518 行), 于是内容离卡片左边是 18+16=34px;
      // 问答那屏的根节点是个纯 flex 容器(1536 行), 不叠这 16px。
      children: (
        <div className="card-bd" style={stretch ? QA_BD_STYLE : BD_STYLE}>
          <div className={stretch ? "tab-pane" : "tab-pane card-bd"} style={stretch ? QA_FLEX_STYLE : undefined}>
            {panes[t.k]}
          </div>
        </div>
      ),
    };
  });

  return (
    <div className="page detail-page">
      <HeadCard
        m={m}
        masked={masked}
        companyOf={companyOf}
        categoryOf={categoryOf}
        onBack={() => navigate(PLATFORM_PATHS.library)}
      >
        {masked ? null : (
          <>
            {isHost ? (
              <Button size="small" onClick={toggleRestricted} disabled={visBusy}>
                <Icon name="lock" />{restricted ? "取消涉密" : "设为涉密"}
              </Button>
            ) : null}
            {canEdit ? (
              <>
                {editing ? null : (
                  <Button size="small" onClick={startEdit} title="修订会议信息与密级">
                    <Icon name="doc" />修订
                  </Button>
                )}
                <Button size="small" onClick={clickRegen} disabled={regen.busy} title="让 AI 按当前转写重出正文">
                  <Icon name="ai" />{regen.busy ? `生成中（第 ${regen.tries} 次确认）` : "重新生成"}
                </Button>
              </>
            ) : null}
          </>
        )}
      </HeadCard>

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
              speakerN={speakerN}
              audioFrom={audioFrom}
              seek={seek}
              // 只在转写页签可见时上报播放进度: 每 ~250ms 一次 setState 会重渲染整页
              // (含两三百行转写), 而高亮只有在那一屏才看得见。
              onProgress={(t) => setPlayT(tab === "trans" ? t : null)}
            />
          // 无录音引导条只在「确实没有录音」时出现(原型第 1479 行的条件是 !m.audioSec):
          // audioSec>0 但各段还没落定成可下载文件时宁可不给播放器, 也不能说"本会议未开启
          // 录音" —— 那是句会被拿去对质的事实错误。
          ) : (!audioSec && (m.transcriptCount || 0) > 0) ? (
            <NoRecordingCard />
          ) : null}

          <div className="grid g-2-1" style={{ alignItems: "stretch" }}>
            <div className={`card${tab === "qa" ? " card-flex" : ""}`}>
              {/* 页签条与内容区都交给 antd Tabs: 未访问过不挂载, 访问过的切走只藏不卸 ——
                  播放器在页签外面, 转写列表卸掉再装回来要重取一次全量、高亮位置也会丢。
                  style/styles 两组行内值是为问答页签补的高度链(见 QA_TABS_STYLES 上方注释)。 */}
              <Tabs
                activeKey={tab}
                onChange={goTab}
                items={tabItems}
                style={tab === "qa" ? { flex: 1, minHeight: 0 } : undefined}
                styles={tab === "qa" ? QA_TABS_STYLES : undefined}
              />
            </div>

            <SideCards
              m={m}
              companyOf={companyOf}
              speakerN={speakerN}
              qaMine={qaMine}
              audioFrom={hasAudio ? audioFrom : 0}
              audioSec={audioSec}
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
    </div>
  );
}

/** 页签状态。放在 URL 里而不是 useState: 工作台/列表的「提问」是深链到 ?tab=qa 进来的，
 *  详情页内部再存一份就会出现"链接说 qa、页面显示 body"。 */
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

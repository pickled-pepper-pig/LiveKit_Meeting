// 历史会议页
//
// 数据源:
//   /api/meetings?page=&pageSize=&from=&to=&q=  混排行集(会议场次 + "仅录音"房间),
//                                             服务端排序分页, 同时带回当页各行名下的录音
//   /api/transcript-history?meetingId=          点开某场时按需加载该场转写
//
// 排序/分页/录音归属(含孤儿判定)全部在 gateway 的 SQL 侧完成: 本页只持有当页若干行,
// 判定若放前端, 不在当页的会议其录音会被全部误判成孤儿。
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import silanLogo from "../assets/silan.png";
import { DeleteRecordingDialog } from "./RecordingPanel.jsx";
import ConfirmDialog from "./ConfirmDialog.jsx";
import Markdown from "./Markdown.jsx";
import useSignedAudioUrl from "./useSignedAudioUrl.js";
import { exportTranscript } from "../core/transcript/export.js";
import { buildTimeline, findActiveIndex, findCoveringRecording, offsetLabel } from "../core/transcript/playback.js";
import {
  REC_STATUS,
  fmtClock,
  fmtDateTime,
  fmtDuration,
  fmtShortTime,
  fmtSize,
  getMeetingTranscript,
  getMeetingQa,
  getMeetingChat,
  getMeetingAi,
  updateMeetingAiItem,
  isRecordingLive,
  listMeetingHistory,
  removeRecording,
  deleteMeetings,
  removeRecordings,
} from "../core/api/recording.js";
import { message } from "../core/ui/message.jsx";
import { avColor } from "./avatarColor.js";

const toneVar = (tone) =>
  tone === "live" ? "var(--danger)"
    : tone === "warn" ? "var(--warn)"
      : tone === "ok" ? "#3ddc84"
        : "var(--muted)";

// 抽屉主体是"上固定 + 下滚动"的两段布局(见 .hist-drawer-body), 提示文案必须落在
// 滚动区里, 否则长错误信息会被外层的 overflow: hidden 裁掉。
const drawerHint = (text, warn) => (
  <div className="hist-scroll">
    <div className="hint" style={warn ? { color: "var(--warn)" } : undefined}>{text}</div>
  </div>
);

// 会议场次的详情容器: 录音 + 转写放在一起, 二者才能共享"当前联动到哪段录音"的状态。
//
// 联动语义(以墙上时间轴为桥):
//   点转写句 -> audio.currentTime = (seg.startMs - rec.startedAt)/1000 并播放
//   播放中   -> 按 audio.currentTime 反推当前句并高亮 + 滚动进可视区
// 录制是在会议进行中才点的, 所以录音起点通常晚于首条转写: 早于录音的句子标灰且不可点。
//
// 拆成 TranscriptTab 是为了让外层 MeetingBody 只当 Tab 外壳: 「转写」与「问答」两组
// 内容不共享任何状态, 各自独立挂载也让转写↔录音联动的十几个 hook 不被问答 Tab 连带执行。
function TranscriptTab({ meeting, recordings, onDelete }) {
  const meetingId = meeting.id;
  const [state, setState] = useState({ loading: true, error: null, segments: [] });
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState(null);
  // 当前用于联动的录音 id(多段录音时以播放器所在段为准)
  const [activeRecId, setActiveRecId] = useState(null);
  // 播放器音频元素的真实时长: 比库里 durationMs 更准, 拿到后重算时间轴
  const [audioDurations, setAudioDurations] = useState({});

  useEffect(() => {
    let alive = true;
    setState({ loading: true, error: null, segments: [] });
    setActiveRecId(null);
    setAudioDurations({});
    getMeetingTranscript(meetingId)
      .then((d) => alive && setState({ loading: false, error: null, segments: d.segments ?? [] }))
      .catch((e) => alive && setState({ loading: false, error: e.message, segments: [] }));
    return () => { alive = false; };
  }, [meetingId]);

  const segments = state.segments;
  // 可联动的录音必须已 completed 且有文件
  const playableRecs = useMemo(
    () => (recordings ?? []).filter((r) => r.status === "completed" && !!r.filePath),
    [recordings]
  );

  // 默认联动第一段可播录音; 也可由播放器点击切换(见 onPlaying)
  const activeRec = useMemo(
    () => playableRecs.find((r) => r.id === activeRecId) ?? playableRecs[0] ?? null,
    [playableRecs, activeRecId]
  );

  const { cues, verdict, playableCount } = useMemo(
    () => buildTimeline(segments, activeRec, audioDurations[activeRec?.id]),
    [segments, activeRec, audioDurations]
  );

  // 点转写句 -> 交给对应录音的播放器 seek。按"墙上时间"寻址而非下标,
  // 这样句子属于另一段录音时也能先切段、再用同一个入口跳(不必等 cues 重算)。
  const audioRefs = useRef(new Map());
  const playAtWallMs = useCallback((ms, rec) => {
    if (!rec || !Number.isFinite(ms)) return;
    const el = audioRefs.current.get(rec.id);
    if (!el) return;
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Infinity;
    const t = (ms - new Date(rec.startedAt).getTime()) / 1000;
    if (!(t >= 0) || t >= dur) return;
    el.currentTime = t;
    el.play().catch(() => {});
    setActiveRecId(rec.id);
    setCurTime({ id: rec.id, t });
  }, []);

  const seekTo = useCallback(
    (idx) => playAtWallMs(Number(segments[idx]?.startMs), activeRec),
    [playAtWallMs, segments, activeRec]
  );

  // 播放位置(仅 active 录音上报): timeupdate 原生事件约 4Hz, 无需额外节流
  const [curTime, setCurTime] = useState(null);
  useEffect(() => { setCurTime(null); }, [activeRec?.id]);
  const onTime = useCallback(
    (id, t) => setCurTime((prev) => (prev?.id === id && prev.t === t ? prev : { id, t })),
    []
  );
  const activeIndex =
    verdict === "ok" && curTime?.id === activeRec?.id
      ? findActiveIndex(cues, curTime.t)
      : -1;

  // 句子不在当前录音窗口但落在别的录音里 -> 给"切到那段"入口(按原下标遍历, 不用 indexOf)
  const coveringRecs = useMemo(() => {
    if (verdict !== "ok" || playableRecs.length < 2) return null;
    return segments.map((s, i) => {
      if (cues[i]?.playable) return null;
      const r = findCoveringRecording(playableRecs, s?.startMs);
      return r && r.id !== activeRec?.id ? r : null;
    });
  }, [verdict, playableRecs, segments, cues, activeRec]);
  const seekOther = useCallback(
    (idx, rec) => playAtWallMs(Number(segments[idx]?.startMs), rec),
    [playAtWallMs, segments]
  );

  // 整场转写与录音时间轴完全不相交 -> 大概率 Recording.MeetingId 挂错, 明确提示而非静默跳错
  const alignWarn =
    verdict === "no-overlap"
      ? "转写时间与该录音完全不相交，可能归属了错误的场次，已停用跳转联动。"
      : verdict === "bad-window"
        ? "该录音缺少可用的起止时间，无法与转写对齐。"
        : null;

  // 导出走 all=1 重取整场: 面板展示用的那份被 HISTORY_MAX 截过, 长会议会缺开头
  const doExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const d = await getMeetingTranscript(meetingId, true, true);
      exportTranscript({
        segments: d.segments ?? [],
        room: d.room ?? meeting.roomName,
        title: meeting.title ?? null,
        meetingId,
        startedAt: meeting.startedAt ?? null,
      });
    } catch (e) {
      setExportError(e.message);
    } finally {
      setExporting(false);
    }
  }, [meetingId, meeting, exporting]);

  const registerAudio = useCallback((id, el) => {
    if (el) audioRefs.current.set(id, el);
    else audioRefs.current.delete(id);
  }, []);

  const onDuration = useCallback((id, sec) => {
    setAudioDurations((prev) =>
      prev[id] && Math.abs(prev[id] - sec) < 0.5 ? prev : { ...prev, [id]: sec }
    );
  }, []);

  // 三个早退分支同样不能裸返回: 交给调用方的内容要有一致的间距与提示样式。
  if (state.loading) return drawerHint("转写加载中…");
  if (state.error) return drawerHint(`转写加载失败：${state.error}`, true);
  if (segments.length === 0) return drawerHint("本场会议没有转写记录（可能未开启 AI 转写）。");

  return (
    <>
      {/* 上半部固定: 只有播放器钉在顶部, 转写流(含导出条与提示)自己滚。
          播放器钉住 —— 播放中跟着高亮往下翻时, 控件要始终在手边;
          导出条和提示不钉 —— 它们只在滚到转写流时才用得上, 钉住白白吃掉高度。
          代价是录音多段时会吃掉不少高度, 故 .hist-drawer-fixed 自身设了上限可滚。 */}
      <div className="hist-drawer-fixed">
        <div className="hist-section-title">录音</div>
        {(recordings ?? []).length === 0 ? (
          <div className="hint">本场会议没有录音。</div>
        ) : (
          recordings.map((r) => (
            <RecordingItem
              key={r.id}
              rec={r}
              onDelete={onDelete}
              active={activeRec?.id === r.id}
              registerAudio={registerAudio}
              onDuration={onDuration}
              onTime={onTime}
              onPlaying={() => setActiveRecId(r.id)}
            />
          ))
        )}
      </div>

      <div className="hist-scroll">
        <div className="hist-section-title">转写</div>
        <div className="hist-export">
          <span className="hint">导出整场转写</span>
          <div className="hist-export-btns">
            <button
              className="hist-exp-btn"
              disabled={exporting}
              title="纯文本，含说话人与相对时间"
              onClick={doExport}
            >
              {exporting ? "导出中…" : "txt"}
            </button>
          </div>
        </div>
        {exportError && <div className="hint" style={{ color: "var(--warn)" }}>导出失败：{exportError}</div>}

        {alignWarn && <div className="hist-hint warn">{alignWarn}</div>}
        {!alignWarn && playableRecs.length > 0 && (
          <div className="hist-hint">
            {verdict === "ok" && playableCount < segments.length
              ? `本录音覆盖其中 ${playableCount}/${segments.length} 句（录制晚于会议开始，更早的句子不在此音频内）；点句子可跳转播放`
              : "点句子可从该句开始播放录音"}
          </div>
        )}

        <TranscriptList
          segments={segments}
          cues={verdict === "ok" ? cues : null}
          activeRec={activeRec}
          activeIndex={activeIndex}
          coveringRecs={coveringRecs}
          onSeek={seekTo}
          onSeekOther={seekOther}
        />
      </div>
    </>
  );
}

/**
 * 抽屉主体 = Tab 外壳(转写 / 问答 / 聊天 / 纪要)。
 *
 * 页签默认恒显示, 不因为"本场计数为 0"就把问答/聊天/纪要页签藏起来: 用户要的是
 * "问答/聊天/纪要在历史里能被看到", 一个只在有数据时才出现的页签等于让"这个功能到底
 * 存不存在"取决于手头那场会议碰巧问没问过/发没发过 —— 可发现性比少一次空点击更重要。
 * 空态交给页签自己说明。qaCount/chatCount 为 null 是对端还没返回该字段(旧 gateway),
 * 此时不显示数字即可, 页签照在。
 *
 * SHOW_NOTES_ENTRY=false: 「纪要」页签暂时隐藏(与会内 MeetingRoom 同名开关同一决定)。
 * 只隐藏入口 —— NotesTab、/api/meeting-ai* 接口、滚动摘要抽取全部照常, 恢复开关后
 * 历史数据完好。
 */
const SHOW_NOTES_ENTRY = false;

function MeetingBody({ meeting, recordings, qaCount, chatCount, onDelete }) {
  const [tab, setTab] = useState("transcript");

  return (
    <>
      <div className="hist-tabs" role="tablist">
        <button
          role="tab"
          aria-selected={tab === "transcript"}
          className={`hist-tab${tab === "transcript" ? " on" : ""}`}
          onClick={() => setTab("transcript")}
        >
          转写
        </button>
        <button
          role="tab"
          aria-selected={tab === "qa"}
          className={`hist-tab${tab === "qa" ? " on" : ""}`}
          onClick={() => setTab("qa")}
        >
          问答{qaCount > 0 ? <span className="hist-tab-n">{qaCount}</span> : null}
        </button>
        <button
          role="tab"
          aria-selected={tab === "chat"}
          className={`hist-tab${tab === "chat" ? " on" : ""}`}
          onClick={() => setTab("chat")}
        >
          聊天{chatCount > 0 ? <span className="hist-tab-n">{chatCount}</span> : null}
        </button>
        {SHOW_NOTES_ENTRY && (
          <button
            role="tab"
            aria-selected={tab === "notes"}
            className={`hist-tab${tab === "notes" ? " on" : ""}`}
            onClick={() => setTab("notes")}
          >
            纪要
          </button>
        )}
      </div>
      {tab === "transcript" ? (
        <TranscriptTab meeting={meeting} recordings={recordings} onDelete={onDelete} />
      ) : tab === "qa" ? (
        <QaTab meetingId={meeting.id} />
      ) : tab === "chat" ? (
        <ChatTab meetingId={meeting.id} />
      ) : (
        <NotesTab meetingId={meeting.id} />
      )}
    </>
  );
}

// 某一场的问答记录回看。
// 打开抽屉时并不拉它(见 MeetingBody 的注释: 只数了条数), 切到本页签才按需加载 ——
// 绝大多数抽屉只翻转写, 每开一个抽屉就多打一次跨服务查询不值。
function QaTab({ meetingId }) {
  const [state, setState] = useState({ loading: true, error: null, items: [] });

  useEffect(() => {
    let alive = true;
    setState({ loading: true, error: null, items: [] });
    getMeetingQa(meetingId)
      .then((d) => alive && setState({ loading: false, error: null, items: d.items ?? [] }))
      .catch((e) => alive && setState({ loading: false, error: e.message, items: [] }));
    return () => { alive = false; };
  }, [meetingId]);

  if (state.loading) return drawerHint("问答加载中…");
  if (state.error) return drawerHint(`问答加载失败：${state.error}`, true);
  if (state.items.length === 0) {
    return drawerHint("本场会议没有问答记录。");
  }

  return (
    <div className="qa-msgs hist-qa hist-scroll">
      {state.items.map((it) => (
        <div className="qa-turn" key={it.id}>
          <div className="hist-qa-meta">
            {fmtDateTime(it.createdAt)}
            {it.speakerFilter ? ` · 仅 ${it.speakerFilter}` : ""}
            {it.contextSegs ? ` · 基于 ${it.contextSegs} 条转写` : ""}
          </div>
          <div className="qa-msg qa-msg-user">
            {/* 提问人贴着问题气泡标在右上方(与气泡同侧对齐): 一轮问答里问题、答案、
                时间、上下文条数并存, 归属写在整轮开头那行灰字里, 事后翻看起来根本对不上
                是谁问的 —— 尤其一场会有多人提问时。
                actorKnown=0 必然同时没有名字(身份只在 join token 验签成功时才有),
                所以这里不存在"有名但存疑"的中间态, 直接标成"未知"并说明原因。 */}
            <div className="hist-qa-actor">{it.actor ?? "未知提问人（未验签）"}</div>
            <div className="qa-bubble qa-bubble-user">
              {/* 指定了发言人时在问题气泡内标"🙋 谁", 与会内一致(同色)。
                  时间行的"仅 X"灰字与这里重复, 但气泡标签才是回看时一眼看到的归属。 */}
              {it.speakerFilter && (
                <span className="qa-tag" style={{ borderColor: avColor(it.speakerFilter) }}>🙋 {it.speakerFilter}</span>
              )}
              {it.question}
            </div>
          </div>
          <div className="qa-msg qa-msg-ai">
            <div className="qa-bubble qa-bubble-ai">
              <Markdown md={it.answer} />
            </div>
            {/* 覆盖范围如实标注: 只有分母(totalSegs)才能说明"这个答案覆盖了全场吗"
                —— contextSegs 120 条既可能是整场就 120 条, 也可能是 3 小时会议的后 120 条 */}
            {it.totalSegs != null && it.contextSegs != null && it.contextSegs < it.totalSegs && (
              <div className="qa-coverage-note">
                ⚠ 本回答未覆盖全场：基于 {it.contextSegs}/{it.totalSegs} 条发言
                {it.coveredFromMs ? `（自 ${new Date(it.coveredFromMs).toLocaleTimeString()} 起）` : ""}
                ，已按时间分块压缩处理。
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

// 某一场的聊天消息回看。
// 与 QaTab 同款骨架: 切到本页签才按需加载。会中聊天只走 DataChannel 广播,
// 每条消息由发送者旁路上报一份落库(服务端验签取 Actor), 这里读的就是那份存档。
function ChatTab({ meetingId }) {
  const [state, setState] = useState({ loading: true, error: null, items: [] });

  useEffect(() => {
    let alive = true;
    setState({ loading: true, error: null, items: [] });
    getMeetingChat(meetingId)
      .then((d) => alive && setState({ loading: false, error: null, items: d.items ?? [] }))
      .catch((e) => alive && setState({ loading: false, error: e.message, items: [] }));
    return () => { alive = false; };
  }, [meetingId]);

  if (state.loading) return drawerHint("聊天加载中…");
  if (state.error) return drawerHint(`聊天加载失败：${state.error}`, true);
  if (state.items.length === 0) {
    return drawerHint("本场会议没有聊天记录。");
  }

  return (
    <div className="hist-scroll">
      <div className="hist-seg-list">
        {state.items.map((it) => (
          <div className="seg hist-seg" key={it.id}>
            <div className="head">
              {/* 与问答页签同一口径: 署名只在 join token 验签成功时才有,
                  actorKnown=0 必然没有名字, 直接标"未知"并说明原因 */}
              <b>{it.actor ?? "未知发言人（未验签）"}</b>
              <span>{it.createdAt ? fmtShortTime(it.createdAt) : ""}</span>
            </div>
            <div className="txt">{it.text}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// 某一场的 AI 纪要(决议/待办)回看。
// 会中由滚动摘要自动抽取落库(见 docs §11 4.1); 历史页照常读, 并可人工勾选待办完成、
// 删除条目 —— 与会内纪要面板同一个 /api/meeting-ai 窄口(增量追加不会覆盖人工编辑)。
// 服务端对该操作无主持人校验(仅需内部 token, 经 token-service 代理), 故历史页直接开放。
function NotesTab({ meetingId }) {
  const [state, setState] = useState({ loading: true, error: null, ai: null, updating: null });

  const load = useCallback(async (silent = false) => {
    if (!silent) setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const ai = await getMeetingAi(meetingId);
      setState((s) => ({ ...s, loading: false, ai, error: null }));
    } catch (e) {
      setState((s) => ({
        ...s,
        loading: false,
        error: e.status === 503 ? "纪要暂不可用（内存模式无此场次或数据库未就绪）" : e.message,
      }));
    }
  }, [meetingId]);

  useEffect(() => { load(); }, [load]);

  const update = useCallback(
    async (kind, itemId, op, status) => {
      setState((s) => ({ ...s, updating: `${kind}:${itemId}`, error: null }));
      try {
        await updateMeetingAiItem(meetingId, kind, itemId, op, status);
        await load(true);
        setState((s) => ({ ...s, updating: null }));
      } catch (e) {
        setState((s) => ({ ...s, updating: null, error: e.message }));
      }
    },
    [meetingId, load]
  );

  if (state.loading) return drawerHint("纪要加载中…");
  if (state.error) return drawerHint(`纪要加载失败：${state.error}`, true);

  const ai = state.ai;
  const decisions = ai?.decisions ?? [];
  const todos = ai?.todos ?? [];
  if (decisions.length === 0 && todos.length === 0) {
    return drawerHint("本场会议没有 AI 纪要（未开启转写，或会议未产生决议/待办）。");
  }

  const busy = (k, id) => state.updating === `${k}:${id}`;
  const openTodos = todos.filter((t) => t.status !== "done");
  const doneTodos = todos.filter((t) => t.status === "done");

  const item = (kind, it, opts = {}) => (
    <div className={`notes-item${opts.done ? " done" : ""}${busy(kind, it.id) ? " busy" : ""}`} key={it.id}>
      <div className="notes-txt">
        {it.text}
        {it.owner ? <span className="notes-owner">@{it.owner}</span> : null}
      </div>
      <div className="notes-ops">
        {opts.toggle && (
          <button
            className="notes-check"
            title={opts.done ? "标记为未完成" : "标记为已完成"}
            disabled={busy(kind, it.id)}
            onClick={() => update(kind, it.id, "status", opts.done ? "open" : "done")}
          >
            {opts.done ? "✓" : "○"}
          </button>
        )}
        <button
          className="notes-del"
          title="删除这条"
          disabled={busy(kind, it.id)}
          onClick={() => update(kind, it.id, "delete")}
        >
          ✕
        </button>
      </div>
    </div>
  );

  return (
    <div className="hist-scroll">
      {state.error && <div className="hint" style={{ color: "var(--warn)" }}>{state.error}</div>}
      <div className="notes">
        {decisions.length > 0 && (
          <div className="notes-group">
            <div className="notes-group-h">✅ 已达成决定</div>
            {decisions.map((d) => item("decisions", d))}
          </div>
        )}
        {todos.length > 0 && (
          <div className="notes-group">
            <div className="notes-group-h">📌 待办事项</div>
            {openTodos.map((t) => item("todos", t, { toggle: true }))}
            {doneTodos.length > 0 && (
              <>
                <div className="notes-done-h">已完成</div>
                {doneTodos.map((t) => item("todos", t, { toggle: true, done: true }))}
              </>
            )}
          </div>
        )}
      </div>
      <div className="hint" style={{ marginTop: 12 }}>可勾选待办完成或删除条目（改动会同步到会内纪要面板）。</div>
    </div>
  );
}

// 最近的滚动祖先; 一路到根都没有滚动区时返回 null, 表示"跟随页面滚动"。
// 转写列表本身不再固定 max-height(抽屉里由抽屉主体统一滚), 所以自动跟读不能
// 再假定滚动容器就是列表自己 —— 盒中盒会滚错层。
function scrollParentOf(el) {
  let n = el?.parentElement ?? null;
  while (n && n !== document.documentElement) {
    const oy = getComputedStyle(n).overflowY;
    if (oy === "auto" || oy === "scroll") return n;
    n = n.parentElement;
  }
  return null;
}

// 转写列表 + 回放联动渲染
//
// cues 为 null 表示不可联动(对齐体检未通过 / 没有可播录音), 退化为纯文本列表。
// 当前播放句自动滚进可视区: 只在该列表**自己**滚动时校正, 用户正在上翻时不打断。
function TranscriptList({ segments, cues, activeRec, activeIndex, coveringRecs, onSeek, onSeekOther }) {
  const boxRef = useRef(null);
  const activeRef = useRef(null);
  const lastUserScrollRef = useRef(0);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return undefined;
    const target = scrollParentOf(el) ?? window;
    const mark = () => { lastUserScrollRef.current = Date.now(); };
    target.addEventListener("wheel", mark, { passive: true });
    target.addEventListener("touchstart", mark, { passive: true });
    target.addEventListener("scroll", mark, { passive: true });
    return () => {
      target.removeEventListener("wheel", mark);
      target.removeEventListener("touchstart", mark);
      target.removeEventListener("scroll", mark);
    };
  }, []);

  useEffect(() => {
    const el = boxRef.current, act = activeRef.current;
    if (!el || !act) return;
    // 3s 内用户自己滚过就让位给他, 否则播放跟读会把人正看的内容拽走
    if (Date.now() - lastUserScrollRef.current < 3000) return;
    const box = scrollParentOf(el);
    // 页面滚动时以视口为框(documentElement 的 rect 高度是内容总高, 不能用)
    const top = box ? box.getBoundingClientRect().top : 0;
    const bottom = box ? box.getBoundingClientRect().bottom : window.innerHeight;
    const r = act.getBoundingClientRect();
    // 只补最小位移: 上溢上补、下溢下补, 本就在可视区内则完全不动
    const d = r.top < top ? r.top - top - 16 : r.bottom > bottom ? r.bottom - bottom + 16 : 0;
    if (!d) return;
    if (box) box.scrollTop += d;
    else window.scrollBy({ top: d });
  }, [activeIndex]);

  return (
    <div className="hist-seg-list" ref={boxRef}>
      {segments.map((s, i) => {
        const linked = !!cues;
        const cue = cues?.[i];
        const playable = !!cue?.playable;
        const other = coveringRecs?.[i] ?? null;
        const cls = ["seg hist-seg"];
        if (linked) cls.push(playable ? "seekable" : "dim");
        if (i === activeIndex) cls.push("playing");
        return (
          <div
            key={i}
            ref={i === activeIndex ? activeRef : null}
            className={cls.join(" ")}
            onClick={playable ? () => onSeek(i) : undefined}
            title={playable ? "从这句开始播放" : undefined}
          >
            <div className="head">
              <b>{s.speakerLabel || s.speaker || s.participant}</b>
              {playable && <span className="hist-seg-off">{offsetLabel(s.startMs, activeRec)}</span>}
              <span>{s.createdAt ? fmtShortTime(s.createdAt) : ""}</span>
            </div>
            <div className="txt">{s.text}</div>
            {other && (
              <button
                className="hist-seg-jump"
                title={`这段不在当前录音里，在第 ${fmtShortTime(other.startedAt)} 那段录音中`}
                onClick={(e) => { e.stopPropagation(); onSeekOther(i, other); }}
              >
                在第 {fmtShortTime(other.startedAt)} 段录音中 ▶
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

// 段落播放器: 通过 registerAudio 把 <audio> 元素交给上层, 让转写列表能直接 seek;
// 时长/播放位置回传上层用于对齐换算与高亮。
//
// 四个回调全给默认空实现: "仅有录音、无转写"的仅录音行里没有转写可联动,
// 是直接裸渲染本组件的(见抽屉的 orphan 分支), 不给默认值就会在 <audio> 挂载时
// 调 undefined 而整页崩掉。
function RecordingItem({
  rec,
  onDelete,
  active,
  registerAudio = () => {},
  onDuration = () => {},
  onTime = () => {},
  onPlaying = () => {},
}) {
  const conf = REC_STATUS[rec.status] ?? { label: rec.status, tone: "muted" };
  const playable = rec.status === "completed" && !!rec.filePath;
  const { ref, url, error: err, loading, reload, markFailed } = useSignedAudioUrl({ id: rec.id, playable });

  return (
    <div ref={ref} className={`hist-rec${active ? " active" : ""}`}>
      <div className="hist-rec-head">
        <span className="rec-dot" style={{ background: toneVar(conf.tone) }} />
        <b>{fmtShortTime(rec.startedAt)}</b>
        <span className="rec-meta">
          {rec.title ? `${rec.title} · ` : ""}
          {rec.durationMs != null ? fmtClock(rec.durationMs) : conf.label}
          {rec.fileSize ? ` · ${fmtSize(rec.fileSize)}` : ""}
        </span>
        {/* 录制发起人: 旧数据 operator 为 NULL(当时未记录), 标"未知" */}
        <span className="rec-operator" title="录制发起人">{rec.operator ? `👤 ${rec.operator}` : "未知录制人"}</span>
        <span style={{ color: toneVar(conf.tone) }}>{conf.label}</span>
        {onDelete && !isRecordingLive(rec.status) && (
          <button
            className="rec-del"
            title="删除这段录音（含录音文件，不可恢复）"
            onClick={() => onDelete(rec)}
          >
            删除
          </button>
        )}
      </div>
      {playable && (
        <div className="rec-player">
          {url && !err ? (
            // preload=metadata: 浏览器会预读一次文件头(MinIO 支持 Range, 只拉头部那一小段),
            // 于是点播放前就能显示总时长, 顺带 onDuration 也有值。代价是原生控件会把预读到的
            // 字节画成一截"已缓冲"的浅色块 —— 想彻底消掉只能改成 preload="none", 但那样时长
            // 又会退回 0:00 / 0:00, 二者在原生控件上互斥。
            <audio
              controls
              preload="metadata"
              src={url}
              onError={markFailed}
              ref={(el) => registerAudio(rec.id, el)}
              onLoadedMetadata={(e) => onDuration(rec.id, e.currentTarget.duration)}
              onTimeUpdate={(e) => onTime(rec.id, e.currentTarget.currentTime)}
              onPlay={() => onPlaying(rec.id)}
            />
          ) : (
            <button className="rec-retry" disabled={loading} onClick={reload}>
              {loading ? "获取中…" : "获取试听链接"}
            </button>
          )}
          {url && !err && <a className="rec-dl" href={url} download target="_blank" rel="noreferrer" title="下载录音">⬇</a>}
        </div>
      )}
      {(rec.error || err) && (
        <div className="rec-err">
          <span>{rec.error ? `失败原因：${rec.error}` : err}</span>
          {!rec.error && (
            <button className="rec-retry" disabled={loading} onClick={reload}>
              {loading ? "获取中…" : "重新获取"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// 列表页的时间范围筛选: 全部按"自然日"取整(与后台常见看板一致), 近 N 天含今天,
// 所以起点是 N-1 天前的 00:00, 不是滚动 24h。
export const RANGE_PRESETS = [
  { key: "all", label: "全部" },
  { key: "today", label: "今天" },
  { key: "7d", label: "近 7 天" },
  { key: "30d", label: "近 30 天" },
  { key: "custom", label: "自定义" },
];
const DAY_MS = 86_400_000;
const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
/** @returns {[number, number]} 闭区间毫秒边界(用 ±Infinity 表示不设限) */
export function rangeBounds(range, from, to) {
  if (range === "today") return [startOfToday(), Infinity];
  if (range === "7d") return [startOfToday() - 6 * DAY_MS, Infinity];
  if (range === "30d") return [startOfToday() - 29 * DAY_MS, Infinity];
  if (range === "custom") {
    // 无时区后缀的 date-time 字符串按本地时区解析(ES2016+), 正是我们要的"本地日"
    const a = from ? new Date(`${from}T00:00:00`).getTime() : NaN;
    const b = to ? new Date(`${to}T23:59:59.999`).getTime() : NaN;
    return [Number.isFinite(a) ? a : -Infinity, Number.isFinite(b) ? b : Infinity];
  }
  return [-Infinity, Infinity];
}

/** 行展示派生: 服务端返回的行是"会议场次"或"仅录音房间"两种, 表格/抽屉共用同一套口径 */
const rowTitle = (r) => r.title || r.roomName;
// 是否有"标题 + 房间名"两截信息可展示。Title 目前是预留列(恒 NULL, Phase 4 AI 纪要才填),
// 没标题时标题列就退化成房间名, 再补一遍括号等于把同一个名字写两遍。
const rowHasTitle = (r) => !!r.title && r.title !== r.roomName;
// 仅录音房间没有场次记录, 不知道会议起止 -> 时长留空, 而不是拿录音时间冒充
const rowDur = (r) => (r.kind === "orphan" ? null : fmtDuration(r.startedAt, r.endedAt));
const rowStatus = (r) =>
  r.kind === "orphan" ? { label: "仅录音", cls: " orphan" }
    : r.status === "active" ? { label: "进行中", cls: " active" }
      : { label: "已结束", cls: "" };

/** 页码窗口: 首尾恒显, 当前页左右各 1 页, 其余折叠成一个省略号 */
export function pageWindow(cur, pages) {
  const out = [];
  for (let i = 1; i <= pages; i++) {
    if (i === 1 || i === pages || Math.abs(i - cur) <= 1) out.push(i);
    else if (out[out.length - 1] !== "…") out.push("…");
  }
  return out;
}

export function Pager({ page, pageSize, total, onPage, onPageSize, sizes = [10, 20, 50] }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="hist-pager">
      <span className="total">共 {total} 条</span>
      <button disabled={page <= 1} onClick={() => onPage(page - 1)} title="上一页">‹</button>
      {pageWindow(page, pages).map((p, i) =>
        p === "…"
          ? <span className="dots" key={`d${i}`}>…</span>
          : (
            <button key={p} className={p === page ? "on" : ""} onClick={() => onPage(p)}>
              {p}
            </button>
          )
      )}
      <button disabled={page >= pages} onClick={() => onPage(page + 1)} title="下一页">›</button>
      <select value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))} title="每页条数">
        {sizes.map((n) => <option key={n} value={n}>{n} 条/页</option>)}
      </select>
    </div>
  );
}

export default function MeetingHistory({ identity, onBack }) {
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState("");
  const [q, setQ] = useState("");
  const [range, setRange] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  // 详情抽屉打开的行 key(m:<meetingId> / room:<roomName>)
  const [detailKey, setDetailKey] = useState(null);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [removing, setRemoving] = useState(false);
  const [deleteError, setDeleteError] = useState(null);
  // 多选删除: selected 为选中的行 key(m:<meetingId> / room:<roomName>); 仅会议场次可删,
  // "仅录音"行(orphan)由单条录音删除兜底, 不进多选 —— 见下方 canBulkDelete。
  const [selected, setSelected] = useState(() => new Set());
  const [bulkRemoving, setBulkRemoving] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);

  // 关键词输入防抖: 每敲一个字就打一次跨服务查询没意义
  useEffect(() => {
    const t = setTimeout(() => setQ(filter.trim()), 350);
    return () => clearTimeout(t);
  }, [filter]);

  const [lo, hi] = rangeBounds(range, from, to);
  const fromMs = Number.isFinite(lo) ? lo : null;
  const toMs = Number.isFinite(hi) ? hi : null;

  // 筛选条件变化回到第一页
  useEffect(() => { setPage(1); }, [q, range, from, to, pageSize]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const d = await listMeetingHistory({ page, pageSize, from: fromMs, to: toMs, q });
      // 录音"仅发起人可见可听": 历史页不在会中、没有 join token, 无法像会中那样由服务端
      // 按验签身份过滤, 只能在此用当前用户名(identity, 自报)对当页各行名下的录音做过滤。
      // operator 为 NULL(该列上线前的旧录音)时保留展示, 不凭空隐藏。
      // recCount 随之重算, 抽屉/批量删除都读 row.recordings, 因此三处口径自动一致。
      const me = (identity ?? "").trim();
      const visibleRows = me
        ? (d.rows ?? []).map((r) => {
            const mine = (r.recordings ?? []).filter((x) => !x.operator || x.operator === me);
            return mine.length === (r.recordings ?? []).length
              ? r
              : { ...r, recordings: mine, recCount: mine.length };
          })
        : (d.rows ?? []);
      setRows(visibleRows);
      setTotal(d.total ?? 0);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, fromMs, toMs, q, identity]);

  useEffect(() => { load(); }, [load]);

  // 删掉当页最后一条后页码会越界(服务端会返回空页), 往前退一页
  useEffect(() => {
    if (!loading && !error && rows.length === 0 && total > 0 && page > 1) setPage(page - 1);
  }, [loading, error, rows.length, total, page]);

  // 抽屉的行取自当页数据: 翻页/改筛选后原行不在本页, 抽屉随之关闭
  const detailRow = useMemo(
    () => (detailKey ? rows.find((r) => r.key === detailKey) ?? null : null),
    [rows, detailKey]
  );
  // MeetingBody 沿用"会议对象"入参(id/roomName/title/startedAt), 从行里取出同一份口径
  const detailMeeting = useMemo(() => {
    if (detailRow?.kind !== "meeting") return null;
    return {
      id: detailRow.meetingId,
      roomName: detailRow.roomName,
      title: detailRow.title,
      startedAt: detailRow.startedAt,
    };
  }, [detailRow]);

  useEffect(() => {
    if (!detailKey) return undefined;
    const onKey = (e) => { if (e.key === "Escape") setDetailKey(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detailKey]);

  const handleDelete = useCallback(async () => {
    if (!pendingDelete || removing) return;
    setRemoving(true);
    setDeleteError(null);
    try {
      // 本页无 join token(用户不在会中), 请求不带 Authorization:
      //   已结束会议(房间已消失) => 服务端无从校验主持人, 放行并记审计日志;
      //   仍在进行的会议 => 403, 需回到会议室内由主持人删除。
      // (原先传 caller=identity 做自报校验, 谁都能改名绕过, 已废弃)
      await removeRecording(pendingDelete.id, { room: pendingDelete.roomName });
      setPendingDelete(null);
      await load();
    } catch (e) {
      setDeleteError(e.message);
      setPendingDelete(null);
    } finally {
      setRemoving(false);
    }
  }, [pendingDelete, removing, load]);

  // ---- 多选删除 ----
  // 两类行都可多选:
  //   - meeting 行(kind=meeting, 有 meetingId): 删整场会议(转写/问答/聊天/参与人/录音)。
  //   - orphan 行(kind=orphan, 仅录音无场次): 删该行名下所有录音(含 MinIO 文件)。
  // 选中集合在翻页/刷新后可能与当页脱节, 但删除用的是行自身的数据(meetingId / recordings),
  // 不受分页影响。
  const bulkRows = useMemo(
    () => rows.filter((r) => (r.kind === "meeting" && r.meetingId != null) || r.kind === "orphan"),
    [rows]
  );
  const bulkSelected = useMemo(
    () => bulkRows.filter((r) => selected.has(r.key)),
    [bulkRows, selected]
  );
  const allBulkChecked = bulkRows.length > 0 && bulkSelected.length === bulkRows.length;
  const toggleSelect = useCallback((key) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const toggleSelectAll = useCallback(() => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (bulkRows.every((r) => next.has(r.key))) {
        for (const r of bulkRows) next.delete(r.key);
      } else {
        for (const r of bulkRows) next.add(r.key);
      }
      return next;
    });
  }, [bulkRows]);
  const handleBulkDelete = useCallback(async () => {
    if (bulkRemoving || !bulkSelected.length) return;
    setBulkRemoving(true);
    try {
      const meetings = bulkSelected.filter((r) => r.kind === "meeting" && r.meetingId != null);
      const orphans = bulkSelected.filter((r) => r.kind === "orphan");
      // 孤儿行: 删该行名下所有录音(含 MinIO 文件)
      const recIds = orphans.flatMap((r) => (r.recordings ?? []).map((x) => x.id));
      // 会议行: 删整场会议(级联删转写/问答/聊天/参与人/录音)
      const meetingIds = meetings.map((r) => r.meetingId);

      let recDeleted = 0, recFailed = 0;
      if (recIds.length) {
        const rr = await removeRecordings(recIds);
        recDeleted = Number(rr?.deleted ?? 0);
        recFailed = Array.isArray(rr?.failed) ? rr.failed.length : 0;
      }

      let delCount = 0, missing = 0;
      if (meetingIds.length) {
        const res = await deleteMeetings(meetingIds);
        delCount = Number(res?.deleted ?? 0);
        missing = Array.isArray(res?.notFound) ? res.notFound.length : 0;
      }

      setSelected(new Set());
      setBulkDeleteOpen(false);
      // 组装提示: 孤儿(录音)与会议(整场)分别计数
      const parts = [];
      if (delCount || meetingIds.length) {
        parts.push(
          missing > 0
            ? `已删除 ${delCount} 场会议，另有 ${missing} 场不存在（可能已删）`
            : `已删除 ${delCount} 场会议`
        );
      }
      if (recIds.length) {
        parts.push(
          recFailed > 0
            ? `已删除 ${recDeleted} 段录音，另有 ${recFailed} 段失败`
            : `已删除 ${recDeleted} 段录音`
        );
      }
      if (parts.length) message.success(parts.join("；"));
      await load();
    } catch (e) {
      message.error(`删除失败：${e.message}`);
      setBulkDeleteOpen(false);
    } finally {
      setBulkRemoving(false);
    }
  }, [bulkRemoving, bulkSelected, load]);

  return (
    <div className="hist-wrap">
      <div className="hist-card wide">
        <div className="hist-head">
          <div className="pj-brand">
            <img className="pj-logo" src={silanLogo} alt="SiLan" title="SiLan" />
            <h1>历史会议</h1>
          </div>
        </div>

        <div className="hist-toolbar">
          <div className="hist-ranges">
            {RANGE_PRESETS.map((r) => (
              <button
                key={r.key}
                className={`hist-range${range === r.key ? " on" : ""}`}
                onClick={() => setRange(r.key)}
              >
                {r.label}
              </button>
            ))}
          </div>
          {range === "custom" && (
            <div className="hist-dates">
              <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
              <span>—</span>
              <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
            </div>
          )}
          <div className="hist-tools">
            <input
              className="hist-filter"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="按会议名/房间名筛选…"
            />
            {bulkSelected.length > 0 && (
              <button className="danger" onClick={() => setBulkDeleteOpen(true)} disabled={bulkRemoving}>
                {bulkRemoving ? "删除中…" : `删除所选 ${bulkSelected.length} 项`}
              </button>
            )}
            <button onClick={load}>刷新</button>
            <button className="primary" onClick={onBack}>返回创建会议</button>
          </div>
        </div>

        {error && <div className="hint" style={{ color: "var(--warn)" }}>加载失败：{error}（audio-gateway / egress-ctl 是否已启动？）</div>}
        {deleteError && <div className="hint" style={{ color: "var(--danger)" }}>删除失败：{deleteError}</div>}
        {/* 分页/筛选都在服务端, total 已是筛选后的条数, 无法再区分"库里就没数据"和
            "有数据但没匹配上"。只有在没设任何筛选时, 空结果才能断定是前者。 */}
        {!loading && !error && total === 0 && !q && range === "all" && (
          <div className="hint">还没有会议记录。开一场会并开启 AI 转写后，这里就会出现会议场次、转写与录音。</div>
        )}
        {!loading && !error && total === 0 && (q || range !== "all") && (
          <div className="hint">没有符合筛选条件的记录，换个时间范围或清空筛选试试。</div>
        )}

        {rows.length > 0 || loading ? (
          <>
            <div className={`hist-table-wrap${loading && rows.length === 0 ? " loading-empty" : ""}`}>
              {loading && (
                <div className="hist-table-mask">
                  <span className="qa-spinner" />
                  <span>加载中…</span>
                </div>
              )}
              <table className="hist-table">
                <colgroup>
                  <col className="w-select" />
                  <col className="w-time" />
                  <col className="w-title" />
                  <col className="w-dur" />
                  <col className="w-num" />
                  <col className="w-num" />
                  <col className="w-num" />
                </colgroup>
                <thead>
                  <tr>
                    <th className="w-select">
                      <input
                        type="checkbox"
                        checked={allBulkChecked}
                        onChange={toggleSelectAll}
                        aria-label="全选本页会议/录音"
                        title={bulkRows.length ? "全选/取消本页会议与录音" : "本页无可多选删除的项"}
                      />
                    </th>
                    <th>时间</th>
                    <th title="会议标题（AI 纪要生成后填充，未生成时显示房间名）；括号内为 LiveKit 房间名">会议/房间</th>
                    <th title="会议开始到结束的时长；未结束的会议不显示">时长</th>
                    {/* 计数列的数字是右对齐的(.num), 表头必须同侧: 列宽拉宽后
                        "表头靠左、数字靠右"会错开得很难看 */}
                    <th className="num" title="曾加入过本场的人数（含中途离开）">人数</th>
                    <th className="num" title="AI 转写句数">转写</th>
                    <th className="num" title="录音段数">录音</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    // 会议行(有场次)与孤儿行(仅录音)都可多选删除
                    const selectable = (r.kind === "meeting" && r.meetingId != null) || r.kind === "orphan";
                    return (
                      <tr
                        key={r.key}
                        onClick={() => setDetailKey(r.key)}
                        className={selected.has(r.key) ? "hist-row-selected" : undefined}
                      >
                        <td className="w-select" onClick={(e) => e.stopPropagation()}>
                          {selectable ? (
                            <input
                              type="checkbox"
                              checked={selected.has(r.key)}
                              onChange={() => toggleSelect(r.key)}
                              aria-label={`选择 ${rowTitle(r)}`}
                            />
                          ) : (
                            <span className="sel-disabled" title="仅录音房间无场次可删，录音请在抽屉内删除">–</span>
                          )}
                        </td>
                        <td className="num">{fmtDateTime(r.startedAt)}</td>
                        <td>
                          <span className="cell-ell" title={rowHasTitle(r) ? `${r.title} (${r.roomName})` : r.roomName}>
                            {rowTitle(r)}
                            {rowHasTitle(r) && <span className="hist-room"> ({r.roomName})</span>}
                          </span>
                        </td>
                        <td className="dur">{rowDur(r) ?? "—"}</td>
                        <td className="num">{r.participantCount ?? "—"}</td>
                        <td className="num">{r.segmentCount}</td>
                        <td className="num">{r.recCount}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <Pager
              page={page}
              pageSize={pageSize}
              total={total}
              onPage={setPage}
              onPageSize={setPageSize}
            />
          </>
        ) : null}
      </div>

      {/* 详情抽屉: 录音与转写必须同屏, 二者才能共享"当前联动到哪段录音"的状态 */}
      {detailRow && (
        <>
          <div className="hist-mask" onClick={() => setDetailKey(null)} />
          <aside className="hist-drawer" role="dialog" aria-modal="true" aria-label="会议详情">
            <header className="hist-drawer-head">
              <div className="hist-drawer-title">
                <b title={rowTitle(detailRow)}>{rowTitle(detailRow)}</b>
                <span className={`hist-status${rowStatus(detailRow).cls}`}>{rowStatus(detailRow).label}</span>
              </div>
              <div className="hist-drawer-meta">
                <span>{fmtDateTime(detailRow.startedAt)}</span>
                {rowDur(detailRow) && <span>· {rowDur(detailRow)}</span>}
                {detailRow.participantCount != null && <span>· {detailRow.participantCount} 人</span>}
                <span>· {detailRow.segmentCount} 条转写</span>
                <span>· {detailRow.recCount} 段录音</span>
              </div>
              <button className="hist-drawer-close" onClick={() => setDetailKey(null)} title="关闭（Esc）">✕</button>
            </header>
            <div className="hist-drawer-body" key={detailRow.key}>
              {detailRow.kind === "meeting" ? (
                <MeetingBody
                  meeting={detailMeeting}
                  recordings={detailRow.recordings ?? []}
                  qaCount={detailRow.qaCount ?? null}
                  chatCount={detailRow.chatCount ?? null}
                  onDelete={setPendingDelete}
                />
              ) : (
                <div className="hist-scroll">
                  <div className="hint">该会议未开启 AI 转写，因此没有转写场次记录，仅有录音。</div>
                  <div className="hist-section-title">录音</div>
                  {(detailRow.recordings ?? []).map((r) => <RecordingItem key={r.id} rec={r} onDelete={setPendingDelete} />)}
                </div>
              )}
            </div>
          </aside>
        </>
      )}

      <DeleteRecordingDialog
        target={pendingDelete}
        busy={removing}
        onConfirm={handleDelete}
        onCancel={() => setPendingDelete(null)}
      />

      {bulkDeleteOpen && (
        <ConfirmDialog
          title="批量删除会议"
          confirmText="确认删除"
          danger
          busy={bulkRemoving}
          onConfirm={handleBulkDelete}
          onCancel={() => setBulkDeleteOpen(false)}
        >
          <p>确定要删除这 <b>{bulkSelected.length}</b> 项吗？会议场次会连同转写、问答、聊天、参与人与录音（含录音文件）一并删除；仅录音行会删除其名下全部录音。<b>不可恢复</b>。</p>
          <ul className="bulk-delete-list">
            {bulkSelected.map((r) => (
              <li key={r.key}>
                {rowTitle(r)}
                <span className="muted">· {fmtDateTime(r.startedAt)} · {r.segmentCount} 条转写 · {r.recCount} 段录音</span>
              </li>
            ))}
          </ul>
        </ConfirmDialog>
      )}
    </div>
  );
}

// 历史会议页
//
// 数据源:
//   /api/meetings                    会议场次(audio-gateway Meeting 表, 含转写条数)
//   /api/recordings                  全部录音(egress-ctl Recording 表)
//   /api/transcript-history?meetingId=  点开某场时按需加载该场转写
//
// 录音归属场次: 优先 Recording.MeetingId; 早期行为 NULL 时按"同房间+时间窗"兜底
// (见 recording.js 的 groupRecordingsByMeeting)。
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import silanLogo from "../assets/silan.png";
import { DeleteRecordingDialog } from "./RecordingPanel.jsx";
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
  groupRecordingsByMeeting,
  isRecordingLive,
  listMeetings,
  listRecordings,
  removeRecording,
} from "../core/api/recording.js";

const toneVar = (tone) =>
  tone === "live" ? "var(--danger)"
    : tone === "warn" ? "var(--warn)"
      : tone === "ok" ? "#3ddc84"
        : "var(--muted)";

// 会议场次的详情容器: 录音 + 转写放在一起, 二者才能共享"当前联动到哪段录音"的状态。
//
// 联动语义(以墙上时间轴为桥):
//   点转写句 -> audio.currentTime = (seg.startMs - rec.startedAt)/1000 并播放
//   播放中   -> 按 audio.currentTime 反推当前句并高亮 + 滚动进可视区
// 录制是在会议进行中才点的, 所以录音起点通常晚于首条转写: 早于录音的句子标灰且不可点。
function MeetingBody({ meeting, recordings, onDelete }) {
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
      const d = await getMeetingTranscript(meetingId, true);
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
  const bodyHint = (text, warn) => (
    <div className="hint" style={warn ? { color: "var(--warn)" } : undefined}>{text}</div>
  );
  if (state.loading) return bodyHint("转写加载中…");
  if (state.error) return bodyHint(`转写加载失败：${state.error}`, true);
  if (segments.length === 0) return bodyHint("本场会议没有转写记录（可能未开启 AI 转写）。");

  return (
    <>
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
    </>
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
              <b>{s.speaker || s.participant}</b>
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
// 四个回调整个给默认空实现: "仅有录音、无转写"的兜底分组里没有转写可联动,
// 是直接裸渲染本组件的(见文件末尾的 orphanRooms), 不给默认值就会在 <audio> 挂载时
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
const RANGE_PRESETS = [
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
function rangeBounds(range, from, to) {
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

/** 页码窗口: 首尾恒显, 当前页左右各 1 页, 其余折叠成一个省略号 */
function pageWindow(cur, pages) {
  const out = [];
  for (let i = 1; i <= pages; i++) {
    if (i === 1 || i === pages || Math.abs(i - cur) <= 1) out.push(i);
    else if (out[out.length - 1] !== "…") out.push("…");
  }
  return out;
}

function Pager({ page, pageSize, total, onPage, onPageSize }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="hist-pager">
      <span>共 {total} 条</span>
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
        {[10, 20, 50].map((n) => <option key={n} value={n}>{n} 条/页</option>)}
      </select>
    </div>
  );
}

export default function MeetingHistory({ identity, onBack }) {
  const [meetings, setMeetings] = useState([]);
  const [recordings, setRecordings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState("");
  const [range, setRange] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  // 详情抽屉打开的行 key(m:<meetingId> / room:<roomName>)
  const [detailKey, setDetailKey] = useState(null);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [removing, setRemoving] = useState(false);
  const [deleteError, setDeleteError] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ms, rs] = await Promise.all([listMeetings(), listRecordings()]);
      setMeetings(ms);
      setRecordings(rs);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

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

  const grouping = useMemo(() => groupRecordingsByMeeting(meetings, recordings), [meetings, recordings]);
  const recByMeeting = grouping.byMeeting;
  // 未关联任何会议场次的录音(只录制没开 AI 转写的会议没有 Meeting 记录), 按房间归组兜底展示
  const orphanRooms = useMemo(() => {
    const map = new Map();
    for (const r of grouping.orphans) {
      if (!map.has(r.roomName)) map.set(r.roomName, []);
      map.get(r.roomName).push(r);
    }
    return [...map.entries()];
  }, [grouping]);

  // 会议场次与"仅录音"房间合成同一套行模型, 才能共用一张表 / 一套筛选 / 一次分页。
  const allRows = useMemo(() => {
    const rows = meetings.map((m) => ({
      key: `m:${m.id}`,
      kind: "meeting",
      meeting: m,
      roomName: m.roomName,
      title: m.title || m.roomName,
      startedAt: m.startedAt,
      dur: fmtDuration(m.startedAt, m.endedAt),
      participantCount: m.participantCount,
      segmentCount: m.segmentCount ?? 0,
      recCount: (recByMeeting.get(m.id) ?? []).length,
    }));
    for (const [roomName, recs] of orphanRooms) {
      rows.push({
        key: `room:${roomName}`,
        kind: "orphan",
        roomName,
        title: roomName,
        startedAt: recs.map((r) => r.startedAt).filter(Boolean).sort()[0] ?? null,
        // 没有场次记录就不知道会议起止, 时长/人数留空而不是拿录音时间冒充
        dur: null,
        participantCount: null,
        segmentCount: 0,
        recCount: recs.length,
      });
    }
    const ts = (v) => {
      const n = v ? new Date(v).getTime() : 0;
      return Number.isFinite(n) ? n : 0;
    };
    return rows.sort((a, b) => ts(b.startedAt) - ts(a.startedAt));
  }, [meetings, recByMeeting, orphanRooms]);

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const [lo, hi] = rangeBounds(range, from, to);
    const ts = (v) => {
      const n = v ? new Date(v).getTime() : NaN;
      return Number.isFinite(n) ? n : null;
    };
    return allRows.filter((r) => {
      if (q && !(r.roomName || "").toLowerCase().includes(q) && !(r.title || "").toLowerCase().includes(q)) return false;
      const t = ts(r.startedAt);
      // 时间无法解析的行(理论上不存在)保留: 宁可在筛选结果里多看见一条, 也不静默隐藏数据
      if (t === null) return true;
      return t >= lo && t <= hi;
    });
  }, [allRows, filter, range, from, to]);

  // 筛选条件变化回到第一页; 删除后条数变少导致页码越界时按末页收敛
  useEffect(() => { setPage(1); }, [filter, range, from, to, pageSize]);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const cur = Math.min(page, pages);
  const shown = useMemo(
    () => rows.slice((cur - 1) * pageSize, cur * pageSize),
    [rows, cur, pageSize]
  );

  // 抽屉要拿未筛选/未分页的全量行查: 否则一改筛选词或翻到下页, 已打开的抽屉就会自己关掉
  const detailRow = useMemo(
    () => (detailKey ? allRows.find((r) => r.key === detailKey) ?? null : null),
    [allRows, detailKey]
  );

  useEffect(() => {
    if (!detailKey) return undefined;
    const onKey = (e) => { if (e.key === "Escape") setDetailKey(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detailKey]);

  const detailRecs = detailRow
    ? (detailRow.kind === "meeting" ? recByMeeting.get(detailRow.meeting.id) ?? [] : orphanRooms.find(([rm]) => rm === detailRow.roomName)?.[1] ?? [])
    : [];

  return (
    <div className="hist-wrap">
      <div className="hist-card wide">
        <div className="hist-head">
          <div className="pj-brand">
            <img className="pj-logo" src={silanLogo} alt="SiLan" title="SiLan" />
            <h1>历史会议</h1>
          </div>
          <div className="hist-head-actions">
            <input
              className="hist-filter"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="按房间名/会议名筛选…"
            />
            <button onClick={load}>刷新</button>
            <button className="primary" onClick={onBack}>返回创建会议</button>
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
        </div>

        {loading && <div className="hint">加载中…</div>}
        {error && <div className="hint" style={{ color: "var(--warn)" }}>加载失败：{error}（audio-gateway / egress-ctl 是否已启动？）</div>}
        {deleteError && <div className="hint" style={{ color: "var(--danger)" }}>删除失败：{deleteError}</div>}
        {!loading && !error && allRows.length === 0 && (
          <div className="hint">还没有会议记录。开一场会并开启 AI 转写后，这里就会出现会议场次、转写与录音。</div>
        )}
        {!loading && !error && allRows.length > 0 && rows.length === 0 && (
          <div className="hint">没有符合筛选条件的记录，换个时间范围或清空筛选试试。</div>
        )}

        {rows.length > 0 && (
          <>
            <div className="hist-table-wrap">
              <table className="hist-table">
                <colgroup>
                  <col className="w-time" />
                  <col className="w-title" />
                  <col className="w-room" />
                  <col className="w-num" />
                  <col className="w-num" />
                  <col className="w-num" />
                  <col className="w-num" />
                  <col className="w-status" />
                  <col className="w-act" />
                </colgroup>
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>会议</th>
                    <th>房间</th>
                    <th title="会议开始到结束的时长；未结束的会议不显示">时长</th>
                    <th title="曾加入过本场的人数（含中途离开）">人数</th>
                    <th title="AI 转写句数">转写</th>
                    <th title="录音段数">录音</th>
                    <th>状态</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.key} onClick={() => setDetailKey(r.key)}>
                      <td className="num">{fmtDateTime(r.startedAt)}</td>
                      <td><span className="cell-ell" title={r.title}>{r.title}</span></td>
                      <td><span className="hist-room cell-ell" title={r.roomName}>{r.roomName}</span></td>
                      <td>{r.dur ?? "—"}</td>
                      <td className="num">{r.participantCount ?? "—"}</td>
                      <td className="num">{r.segmentCount}</td>
                      <td className="num">{r.recCount}</td>
                      <td>
                        <span className={`hist-status${r.kind === "orphan" ? " orphan" : r.meeting.status === "active" ? " active" : ""}`}>
                          {r.kind === "orphan" ? "仅录音" : r.meeting.status === "active" ? "进行中" : "已结束"}
                        </span>
                      </td>
                      <td>
                        <button
                          className="hist-detail-btn"
                          onClick={(e) => { e.stopPropagation(); setDetailKey(r.key); }}
                        >
                          详情
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager
              page={cur}
              pageSize={pageSize}
              total={rows.length}
              onPage={setPage}
              onPageSize={setPageSize}
            />
          </>
        )}
      </div>

      {/* 详情抽屉: 录音与转写必须同屏, 二者才能共享"当前联动到哪段录音"的状态 */}
      {detailRow && (
        <>
          <div className="hist-mask" onClick={() => setDetailKey(null)} />
          <aside className="hist-drawer" role="dialog" aria-modal="true" aria-label="会议详情">
            <header className="hist-drawer-head">
              <div className="hist-drawer-title">
                <b title={detailRow.title}>{detailRow.title}</b>
                <span className={`hist-status${detailRow.kind === "orphan" ? " orphan" : detailRow.meeting.status === "active" ? " active" : ""}`}>
                  {detailRow.kind === "orphan" ? "仅录音" : detailRow.meeting.status === "active" ? "进行中" : "已结束"}
                </span>
              </div>
              <div className="hist-drawer-meta">
                <span>{fmtDateTime(detailRow.startedAt)}</span>
                {detailRow.dur && <span>· {detailRow.dur}</span>}
                {detailRow.participantCount != null && <span>· {detailRow.participantCount} 人</span>}
                <span>· {detailRow.segmentCount} 条转写</span>
                <span>· {detailRow.recCount} 段录音</span>
              </div>
              <button className="hist-drawer-close" onClick={() => setDetailKey(null)} title="关闭（Esc）">✕</button>
            </header>
            <div className="hist-drawer-body" key={detailRow.key}>
              {detailRow.kind === "meeting" ? (
                <MeetingBody
                  meeting={detailRow.meeting}
                  recordings={detailRecs}
                  onDelete={setPendingDelete}
                />
              ) : (
                <>
                  <div className="hint">该会议未开启 AI 转写，因此没有转写场次记录，仅有录音。</div>
                  <div className="hist-section-title">录音</div>
                  {detailRecs.map((r) => <RecordingItem key={r.id} rec={r} onDelete={setPendingDelete} />)}
                </>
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
    </div>
  );
}

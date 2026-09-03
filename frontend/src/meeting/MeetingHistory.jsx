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
  fmtDuration,
  fmtShortTime,
  fmtSize,
  fmtTime,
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

  if (state.loading) return <div className="hint">转写加载中…</div>;
  if (state.error) return <div className="hint" style={{ color: "var(--warn)" }}>转写加载失败：{state.error}</div>;
  if (segments.length === 0) return <div className="hint">本场会议没有转写记录（可能未开启 AI 转写）。</div>;

  return (
    <div className="hist-item-body">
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
    </div>
  );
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
    const box = boxRef.current;
    if (!box) return undefined;
    const mark = () => { lastUserScrollRef.current = Date.now(); };
    box.addEventListener("wheel", mark, { passive: true });
    box.addEventListener("touchstart", mark, { passive: true });
    box.addEventListener("scroll", mark, { passive: true });
    return () => {
      box.removeEventListener("wheel", mark);
      box.removeEventListener("touchstart", mark);
      box.removeEventListener("scroll", mark);
    };
  }, []);

  useEffect(() => {
    const box = boxRef.current, el = activeRef.current;
    if (!box || !el) return;
    // 3s 内用户自己滚过就让位给他, 否则播放跟读会把人正看的内容拽走
    if (Date.now() - lastUserScrollRef.current < 3000) return;
    const top = el.offsetTop - box.offsetTop;
    if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - el.offsetHeight) {
      box.scrollTop = Math.max(0, top - box.clientHeight / 3);
    }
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
function RecordingItem({ rec, onDelete, active, registerAudio, onDuration, onTime, onPlaying }) {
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
            <audio
              controls
              preload="none"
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

export default function MeetingHistory({ identity, onBack }) {
  const [meetings, setMeetings] = useState([]);
  const [recordings, setRecordings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  const [filter, setFilter] = useState("");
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
      await removeRecording(pendingDelete.id, { room: pendingDelete.roomName, caller: identity });
      setPendingDelete(null);
      await load();
    } catch (e) {
      setDeleteError(e.message);
      setPendingDelete(null);
    } finally {
      setRemoving(false);
    }
  }, [pendingDelete, removing, identity, load]);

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
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return meetings;
    return meetings.filter((m) => (m.roomName || "").toLowerCase().includes(q) || (m.title || "").toLowerCase().includes(q));
  }, [meetings, filter]);

  return (
    <div className="hist-wrap">
      <div className="hist-card">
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
              placeholder="按房间名筛选…"
            />
            <button onClick={load}>刷新</button>
            <button className="primary" onClick={onBack}>返回创建会议</button>
          </div>
        </div>

        {loading && <div className="hint">加载中…</div>}
        {error && <div className="hint" style={{ color: "var(--warn)" }}>加载失败：{error}（audio-gateway / egress-ctl 是否已启动？）</div>}
        {deleteError && <div className="hint" style={{ color: "var(--danger)" }}>删除失败：{deleteError}</div>}
        {!loading && !error && shown.length === 0 && orphanRooms.length === 0 && (
          <div className="hint">还没有会议记录。开一场会并开启 AI 转写后，这里就会出现会议场次、转写与录音。</div>
        )}

        <div className="hist-list">
          {shown.map((m) => {
            const recs = recByMeeting.get(m.id) ?? [];
            const expanded = expandedId === m.id;
            const dur = fmtDuration(m.startedAt, m.endedAt);
            return (
              <div className={`hist-item${expanded ? " expanded" : ""}`} key={m.id}>
                <button className="hist-item-head" onClick={() => setExpandedId(expanded ? null : m.id)}>
                  <div className="hist-item-title">
                    <b>{m.title || m.roomName}</b>
                    {m.title && m.roomName !== m.title && <span className="hist-room">{m.roomName}</span>}
                    <span className={`hist-status ${m.status === "active" ? "active" : ""}`}>
                      {m.status === "active" ? "进行中" : "已结束"}
                    </span>
                  </div>
                  <div className="hist-item-meta">
                    <span>{fmtTime(m.startedAt)}</span>
                    {dur && <span>· {dur}</span>}
                    {/* 人数 = 曾加入过本场的人数(含中途离开; 数据源 MeetingParticipant, 与转写无关) */}
                    {m.participantCount != null && <span>· {m.participantCount} 人</span>}
                    <span>· {m.segmentCount} 条转写</span>
                    <span>· {recs.length} 段录音</span>
                    <span className="hist-caret">{expanded ? "▲" : "▼"}</span>
                  </div>
                </button>

                {expanded && <MeetingBody meeting={m} recordings={recs} onDelete={setPendingDelete} />}
              </div>
            );
          })}
        </div>

        {/* 未关联会议场次的录音: 只录制没开 AI 转写的会议不会生成 Meeting 场次,
            单独兜底展示, 避免录音"录了但在历史页找不到" */}
        {orphanRooms.length > 0 && (
          <div className="hist-orphan">
            <div className="hist-section-title">仅有录音、无转写记录的会议</div>
            <div className="hint hist-orphan-tip">
              这些录音所在会议未开启 AI 转写，因此没有转写场次记录，仅可按房间查看录音。
            </div>
            <div className="hist-list">
              {orphanRooms.map(([roomName, recs]) => {
                const key = `room:${roomName}`;
                const expanded = expandedId === key;
                return (
                  <div className={`hist-item${expanded ? " expanded" : ""}`} key={key}>
                    <button className="hist-item-head" onClick={() => setExpandedId(expanded ? null : key)}>
                      <div className="hist-item-title">
                        <b className="hist-room">{roomName}</b>
                        <span className="hist-status">仅录音</span>
                      </div>
                      <div className="hist-item-meta">
                        <span>{fmtShortTime(recs[0]?.startedAt)}</span>
                        <span>· {recs.length} 段录音</span>
                        <span className="hist-caret">{expanded ? "▲" : "▼"}</span>
                      </div>
                    </button>
                    {expanded && (
                      <div className="hist-item-body">
                        {recs.map((r) => <RecordingItem key={r.id} rec={r} onDelete={setPendingDelete} />)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <DeleteRecordingDialog
        target={pendingDelete}
        busy={removing}
        onConfirm={handleDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}

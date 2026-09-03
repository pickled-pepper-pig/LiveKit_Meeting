// 历史会议页
//
// 数据源:
//   /api/meetings                    会议场次(audio-gateway Meeting 表, 含转写条数)
//   /api/recordings                  全部录音(egress-ctl Recording 表)
//   /api/transcript-history?meetingId=  点开某场时按需加载该场转写
//
// 录音归属场次: 优先 Recording.MeetingId; 早期行为 NULL 时按"同房间+时间窗"兜底
// (见 recording.js 的 groupRecordingsByMeeting)。
import React, { useCallback, useEffect, useMemo, useState } from "react";
import silanLogo from "../assets/silan.png";
import { DeleteRecordingDialog } from "./RecordingPanel.jsx";
import useSignedAudioUrl from "./useSignedAudioUrl.js";
import { exportTranscript } from "../core/transcript/export.js";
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

function MeetingTranscript({ meeting }) {
  const meetingId = meeting.id;
  const [state, setState] = useState({ loading: true, error: null, segments: [] });
  const [exporting, setExporting] = useState(null);
  const [exportError, setExportError] = useState(null);

  useEffect(() => {
    let alive = true;
    setState({ loading: true, error: null, segments: [] });
    getMeetingTranscript(meetingId)
      .then((d) => alive && setState({ loading: false, error: null, segments: d.segments ?? [] }))
      .catch((e) => alive && setState({ loading: false, error: e.message, segments: [] }));
    return () => { alive = false; };
  }, [meetingId]);

  // 导出走 all=1 重取整场: 面板展示用的那份被 HISTORY_MAX 截过, 长会议会缺开头
  const doExport = useCallback(
    async (format) => {
      if (exporting) return;
      setExporting(format);
      setExportError(null);
      try {
        const d = await getMeetingTranscript(meetingId, true);
        exportTranscript(format, {
          segments: d.segments ?? [],
          room: d.room ?? meeting.roomName,
          title: meeting.title ?? null,
          meetingId,
          startedAt: meeting.startedAt ?? null,
        });
      } catch (e) {
        setExportError(e.message);
      } finally {
        setExporting(null);
      }
    },
    [meetingId, meeting, exporting]
  );

  if (state.loading) return <div className="hint">转写加载中…</div>;
  if (state.error) return <div className="hint" style={{ color: "var(--warn)" }}>转写加载失败：{state.error}</div>;
  if (state.segments.length === 0) return <div className="hint">本场会议没有转写记录（可能未开启 AI 转写）。</div>;
  return (
    <>
      <div className="hist-export">
        <span className="hint">导出整场转写</span>
        <div className="hist-export-btns">
          {["txt", "vtt", "srt"].map((f) => (
            <button
              key={f}
              className="hist-exp-btn"
              disabled={exporting !== null}
              title={f === "txt" ? "纯文本，含说话人与相对时间" : `${f.toUpperCase()} 字幕，可导入播放器/剪辑工具`}
              onClick={() => doExport(f)}
            >
              {exporting === f ? "导出中…" : f}
            </button>
          ))}
        </div>
      </div>
      {exportError && <div className="hint" style={{ color: "var(--warn)" }}>导出失败：{exportError}</div>}
      <div className="hist-seg-list">
        {state.segments.map((s, i) => (
          <div className="seg" key={i}>
            <div className="head">
              <b>{s.speaker || s.participant}</b>
              <span>{s.createdAt ? fmtShortTime(s.createdAt) : ""}</span>
            </div>
            <div className="txt">{s.text}</div>
          </div>
        ))}
      </div>
    </>
  );
}

function RecordingItem({ rec, onDelete }) {
  const conf = REC_STATUS[rec.status] ?? { label: rec.status, tone: "muted" };
  const playable = rec.status === "completed" && !!rec.filePath;
  const { ref, url, error: err, loading, reload, markFailed } = useSignedAudioUrl({ id: rec.id, playable });

  return (
    <div ref={ref} className="hist-rec">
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
            <audio controls preload="none" src={url} onError={markFailed} />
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

                {expanded && (
                  <div className="hist-item-body">
                    <div className="hist-section-title">录音</div>
                    {recs.length === 0 ? (
                      <div className="hint">本场会议没有录音。</div>
                    ) : (
                      recs.map((r) => <RecordingItem key={r.id} rec={r} onDelete={setPendingDelete} />)
                    )}
                    <div className="hist-section-title">转写</div>
                    <MeetingTranscript meeting={m} />
                  </div>
                )}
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

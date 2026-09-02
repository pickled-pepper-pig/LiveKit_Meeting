// 录制面板(侧边栏 panel="recording" 的内容)
//
// 上半区: 当前进行中的录制 + 启停按钮(仅主持人可操作, 全员可见)
// 下半区: 本房间录制列表, completed 内嵌 <audio> 试听 + 下载
//
// presigned URL: 列表里 completed 行自带 downloadUrl(TTL 3600s);
// 试听/下载失败多为链接过期, 点"重新获取"单独取一条新签名(列表里其它行不受影响)。
import React, { useCallback, useState } from "react";
import {
  REC_STATUS,
  fmtClock,
  fmtSize,
  fmtShortTime,
  getRecordingUrl,
  isRecordingLive,
} from "../core/api/recording.js";

const toneVar = (tone) =>
  tone === "live" ? "var(--danger)"
    : tone === "warn" ? "var(--warn)"
      : tone === "ok" ? "#3ddc84"
        : "var(--muted)";

function RecordingRow({ rec }) {
  // 手动"重新获取"得到的新签名链接(优先于列表里可能已过期的 downloadUrl)
  const [freshUrl, setFreshUrl] = useState(null);
  const [urlErr, setUrlErr] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const conf = REC_STATUS[rec.status] ?? { label: rec.status, tone: "muted" };
  const url = freshUrl ?? rec.downloadUrl ?? null;
  const playable = rec.status === "completed" && !!rec.filePath;

  const retry = useCallback(async () => {
    setRetrying(true);
    try {
      const d = await getRecordingUrl(rec.id);
      setFreshUrl(d.url);
      setUrlErr(null);
    } catch (e) {
      setUrlErr(e.message);
    } finally {
      setRetrying(false);
    }
  }, [rec.id]);

  return (
    <div className={`rec-row${isRecordingLive(rec.status) ? " live" : ""}`}>
      <div className="rec-row-head">
        <span className="rec-dot" style={{ background: toneVar(conf.tone) }} />
        <b>{fmtShortTime(rec.startedAt)}</b>
        <span className="rec-meta">
          {rec.title ? `${rec.title} · ` : ""}
          {rec.durationMs != null ? fmtClock(rec.durationMs) : conf.label}
          {rec.fileSize ? ` · ${fmtSize(rec.fileSize)}` : ""}
        </span>
        <span className="rec-status" style={{ color: toneVar(conf.tone) }}>{conf.label}</span>
      </div>

      {playable && (
        <div className="rec-player">
          {url ? (
            <audio
              controls
              preload="none"
              src={url}
              onError={() => setUrlErr("音频加载失败（链接可能已过期）")}
            />
          ) : (
            <button className="rec-retry" disabled={retrying} onClick={retry}>
              {retrying ? "获取中…" : "获取试听链接"}
            </button>
          )}
          {url && (
            <a className="rec-dl" href={url} download target="_blank" rel="noreferrer" title="下载录音">
              ⬇
            </a>
          )}
        </div>
      )}

      {(rec.error || urlErr) && (
        <div className="rec-err">
          <span>{rec.error ? `失败原因：${rec.error}` : urlErr}</span>
          {!rec.error && (
            <button className="rec-retry" disabled={retrying} onClick={retry}>
              {retrying ? "获取中…" : "重新获取"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default function RecordingPanel({
  active,
  elapsedMs,
  recordings,
  isHost,
  busy,
  onStart,
  onStop,
  onRefresh,
}) {
  return (
    <div className="rec-panel">
      {/* 当前录制 + 启停 */}
      <div className={`rec-current${active ? " on" : ""}`}>
        <div className="rec-current-row">
          {active ? (
            <>
              <div className="rec-current-main">
                <span
                  className={`rec-dot${active.status === "stopping" ? "" : " pulse"}`}
                  style={{ background: active.status === "stopping" ? "var(--warn)" : "var(--danger)" }}
                />
                <b>{active.status === "stopping" ? "正在停止，等待落盘…" : "正在录制"}</b>
                <span className="rec-clock">{fmtClock(elapsedMs)}</span>
              </div>
              <button
                className="danger rec-btn"
                disabled={!isHost || busy || active.status === "stopping"}
                title={isHost ? "停止录制" : "仅主持人可停止录制"}
                onClick={onStop}
              >
                {busy ? "处理中…" : "⏹ 停止"}
              </button>
            </>
          ) : (
            <>
              <div className="rec-current-main">
                <span className="rec-dot" style={{ background: "var(--muted)" }} />
                <b>当前未在录制</b>
              </div>
              <button
                className="primary rec-btn"
                disabled={!isHost || busy}
                title={isHost ? "开始录制本次会议音频" : "仅主持人可开始录制"}
                onClick={onStart}
              >
                {busy ? "处理中…" : "⏺ 开始录制"}
              </button>
            </>
          )}
        </div>
        {!isHost && <div className="hint rec-hint">录制由主持人控制；你可以试听和下载已完成的录音。</div>}
      </div>

      {/* 本房间录制列表 */}
      <div className="rec-list-head">
        <span>本房间录音</span>
        <button className="rec-refresh" onClick={onRefresh}>刷新</button>
      </div>
      {recordings.length === 0 ? (
        <div className="hint">还没有录音。主持人点「开始录制」后，会议全部音频会混音存成 MP3。</div>
      ) : (
        <div className="rec-list">
          {recordings.map((r) => <RecordingRow key={r.id} rec={r} />)}
        </div>
      )}
    </div>
  );
}

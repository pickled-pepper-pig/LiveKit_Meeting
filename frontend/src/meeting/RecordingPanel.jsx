// 录制面板(侧边栏 panel="recording" 的内容)
//
// 上半区: 当前进行中的录制 + 启停按钮
// 下半区: 本人的录制列表, completed 内嵌 <audio> 试听 + 下载
//
// 录制是"每人一路"的私有操作: 同房间每个人各自开各自的(内容都是整场混音),
// 面板/顶栏胶囊只反映本人那一路, 列表也只列本人发起的录制 —— 服务端按验签身份过滤,
// 别人的录制行根本不会下发。
//
// presigned URL: 列表接口不返回 downloadUrl; 每行进入可视区才按需签一条
// (useSignedAudioUrl), 播放失败(链接过期)点"重新获取"重签。
//
// 删除: 二次确认后删除记录 + MinIO 文件; 进行中的录音不提供删除(后端也会拒)。
// 删除权与录制权一致 = 仅发起人: 列表里本就只有本人的录音, 故每行都给删除按钮
// (token-service 注入验签身份 -> egress-ctl 做归属校验, 前端不做二次判定)。
import React, { useEffect, useState } from "react";
import ConfirmDialog from "./ConfirmDialog.jsx";
import useSignedAudioUrl from "./useSignedAudioUrl.js";
import {
  REC_STATUS,
  fmtClock,
  fmtSize,
  fmtShortTime,
  fmtTime,
  isRecordingLive,
} from "../core/api/recording.js";

const toneVar = (tone) =>
  tone === "live" ? "var(--danger)"
    : tone === "warn" ? "var(--warn)"
      : tone === "ok" ? "#3ddc84"
        : "var(--muted)";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 删除确认框里展示的关键信息, 让操作对象明确到"哪一段录音" */
export function RecordingBrief({ rec }) {
  return (
    <div className="confirm-rec">
      <div><b>{fmtTime(rec.startedAt)}</b></div>
      <div className="hint">
        房间 {rec.roomName}
        {rec.title ? ` · ${rec.title}` : ""}
        {rec.durationMs != null ? ` · 时长 ${fmtClock(rec.durationMs)}` : ""}
        {rec.fileSize ? ` · ${fmtSize(rec.fileSize)}` : ""}
      </div>
    </div>
  );
}

function RecordingRow({ rec, canDelete, onDelete, deleting }) {
  const conf = REC_STATUS[rec.status] ?? { label: rec.status, tone: "muted" };
  const playable = rec.status === "completed" && !!rec.filePath;
  const { ref, url, error: urlErr, loading: loadingUrl, reload, markFailed } = useSignedAudioUrl({ id: rec.id, playable });

  return (
    <div ref={ref} className={`rec-row${isRecordingLive(rec.status) ? " live" : ""}`}>
      <div className="rec-row-head">
        <span className="rec-dot" style={{ background: toneVar(conf.tone) }} />
        <b>{fmtShortTime(rec.startedAt)}</b>
        <span className="rec-meta">
          {rec.title ? `${rec.title} · ` : ""}
          {rec.durationMs != null ? fmtClock(rec.durationMs) : conf.label}
          {rec.fileSize ? ` · ${fmtSize(rec.fileSize)}` : ""}
        </span>
        {/* 录制发起人: 旧数据 operator 为 NULL(当时未记录), 标"未知" */}
        <span className="rec-operator" title="录制发起人">{rec.operator ? `👤 ${rec.operator}` : "未知录制人"}</span>
        <span className="rec-status" style={{ color: toneVar(conf.tone) }}>{conf.label}</span>
        {canDelete && !isRecordingLive(rec.status) && (
          <button
            className="rec-del"
            title="删除这段录音（含录音文件，不可恢复）"
            disabled={deleting}
            onClick={() => onDelete(rec)}
          >
            删除
          </button>
        )}
      </div>

      {playable && (
        <div className="rec-player">
          {url && !urlErr ? (
            // preload=metadata: 浏览器预读一次文件头(MinIO 支持 Range, 只拉头部那一小段),
            // 点播放前就能显示总时长。代价是原生控件会把预读到的字节画成一截"已缓冲"的
            // 浅色块 —— 改成 preload="none" 可以消掉它, 但时长会退回 0:00 / 0:00,
            // 二者在原生控件上互斥。
            <audio controls preload="metadata" src={url} onError={markFailed} />
          ) : (
            <button className="rec-retry" disabled={loadingUrl} onClick={reload}>
              {loadingUrl ? "获取中…" : "获取试听链接"}
            </button>
          )}
          {url && !urlErr && (
            <a className="rec-dl" href={url} download target="_blank" rel="noreferrer" title="下载录音">
              ⬇
            </a>
          )}
        </div>
      )}

      {(rec.error || urlErr) && (
        <div className="rec-err">
          <span>{rec.error ? `失败原因：${rec.error}` : `试听链接获取失败：${urlErr}`}</span>
          {!rec.error && (
            <button className="rec-retry" disabled={loadingUrl} onClick={reload}>
              {loadingUrl ? "获取中…" : "重新获取"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 待删除确认状态: 由调用方持有(target + 处理函数), 面板与历史页共用同一交互。
 */
export function DeleteRecordingDialog({ target, busy, onConfirm, onCancel }) {
  if (!target) return null;
  return (
    <ConfirmDialog
      title="删除录音"
      confirmText="确认删除"
      danger
      busy={busy}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <p>确定要删除这段录音吗？录音文件会一并删除，<b>不可恢复</b>。</p>
      <RecordingBrief rec={target} />
    </ConfirmDialog>
  );
}

export default function RecordingPanel({
  active,
  elapsedMs,
  recordings,
  busy,
  pendingDelete,
  onStart,
  onStop,
  onDelete,
  onCancelDelete,
  onConfirmDelete,
  onRefresh,
}) {
  // 手动刷新反馈: 按钮转圈+文案变化、列表短暂置灰、完成后一行"已更新"提示。
  // 只在请求期间反馈, 轮询自动刷新不打扰。
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState("");
  const doRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshMsg("");
    // 与请求并发下限 600ms: 本地接口常 <100ms 返回, 不加下限转圈一闪而过等于没反馈
    const [res] = await Promise.all([Promise.resolve(onRefresh?.()), sleep(600)]);
    setRefreshing(false);
    // 失败(refresh 内部已 toast 并返回 null)时不报"已更新", 避免与错误提示矛盾
    if (res) {
      const hidden = res.total - res.shown;
      // hidden 含两类: 上一场残留 + 同房间别人发起的录制 —— 不细分, 统一说"未显示"
      setRefreshMsg(hidden > 0
        ? `已更新 · 我的录音 ${res.shown} 条(另有 ${hidden} 条未显示)`
        : `已更新 · 我的录音 ${res.shown} 条`);
    }
  };
  useEffect(() => {
    if (!refreshMsg) return undefined;
    const t = setTimeout(() => setRefreshMsg(""), 4000);
    return () => clearTimeout(t);
  }, [refreshMsg]);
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
                disabled={busy || active.status === "stopping"}
                title="停止录制"
                onClick={onStop}
              >
                {active.status === "stopping" ? "处理中…" : "⏹ 停止"}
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
                disabled={busy}
                title="开始录制本次会议音频"
                onClick={onStart}
              >
                {busy ? "处理中…" : "⏺ 开始录制"}
              </button>
            </>
          )}
        </div>
      </div>

      {/* 本人的录制列表 */}
      <div className="rec-list-head">
        <span>我的录音</span>
        <button
          className={`rec-refresh${refreshing ? " spinning" : ""}`}
          onClick={doRefresh}
          disabled={refreshing}
          title="立即重新拉取我的录音列表"
        >
          <svg className="rec-refresh-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
            <path d="M20 11a8 8 0 1 0-2.3 6" />
            <path d="M20 4v7h-7" />
          </svg>
          {refreshing ? "刷新中…" : "刷新"}
        </button>
      </div>
      {refreshMsg && <div className="rec-refresh-hint">{refreshMsg}</div>}
      {recordings.length === 0 ? (
        <div className="hint">还没有你的录音。点「开始录制」后，会议全部音频会混音存成 MP3；其他成员各自录制的内容不会出现在这里。</div>
      ) : (
        <div className={`rec-list${refreshing ? " refreshing" : ""}`}>
          {recordings.map((r) => (
            <RecordingRow
              key={r.id}
              rec={r}
              canDelete
              deleting={pendingDelete?.id === r.id}
              onDelete={onDelete}
            />
          ))}
        </div>
      )}

      <DeleteRecordingDialog
        target={pendingDelete}
        busy={busy}
        onConfirm={onConfirmDelete}
        onCancel={onCancelDelete}
      />
    </div>
  );
}

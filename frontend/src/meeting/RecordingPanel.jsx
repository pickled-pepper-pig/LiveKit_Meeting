// 录制面板(侧边栏 panel="recording" 的内容) —— 只读展示
//
// 上半区: 本场是否正在录制 + 这一路计时 + 本场累计(段数/总时长)
// 下半区: 本场录音分段列表, completed 段内嵌 <audio> 试听 + 下载
//
// 这里没有「开始/停止录制」按钮, 也没有删除按钮。录音跟随**会议级 AI 实时转写开关**
// 自动启停(主持人开转写=开录, 关转写=停录), 由服务端在写房间元数据的那一次请求里联动;
// 会中不提供删除(误删等于删掉全场的录音)。
//
// 列表是会议级的: 本场录音所有成员都看得到、都可试听。
// 但它**不是整场只有一路**: 每开一次「语音转文字」就起一路 egress, 关掉即落盘存成一段,
// 于是主持人反复开关会在同一场次下留下多段录音。这里按 startedAt 正序渲染并标「第 N 段」
// (sortRecordings 收口顺序 —— 后端 /api/recordings 是 DESC, 不排就会和历史抽屉段号对不上);
// 进行中的那一路同样参与编号, 且因为开始时间最晚, 永远排在最后一段, 段数增长时前面的号不变。
// 每行的「👤 某某」表示的是谁的开关触发了这一段, 不再表示"这是谁的私有录音"。
//
// presigned URL: 列表接口不返回 downloadUrl; 每行进入可视区才按需签一条
// (useSignedAudioUrl), 播放失败(链接过期)点"重新获取"重签。
//
// 「这一段能不能播」只看服务端给的 playable(见 core/api/recording.js 的 isPlayable):
// 列表行已不再下发 filePath —— 那个对象存储路径按房间名分目录, 发给浏览器等于把入会门票
// 换个字段名再发一遍。试听是按 id 走 /api/recordings/:id/url, 那条路由会先判调用方是不是
// 本场成员, 再签地址。
import React, { useEffect, useMemo, useState } from "react";
import useSignedAudioUrl from "./useSignedAudioUrl.js";
import {
  REC_STATUS,
  fmtClock,
  fmtSize,
  fmtShortTime,
  isPlayable,
  isRecordingLive,
  sortRecordings,
  sumDurationSec,
} from "../core/api/recording.js";

const toneVar = (tone) =>
  tone === "live" ? "var(--danger)"
    : tone === "warn" ? "var(--warn)"
      : tone === "ok" ? "#3ddc84"
        : "var(--muted)";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function RecordingRow({ rec, segNo }) {
  const conf = REC_STATUS[rec.status] ?? { label: rec.status, tone: "muted" };
  const playable = isPlayable(rec);
  const { ref, url, error: urlErr, loading: loadingUrl, reload, markFailed } = useSignedAudioUrl({ id: rec.id, playable });

  return (
    <div ref={ref} className={`rec-row${isRecordingLive(rec.status) ? " live" : ""}`}>
      <div className="rec-row-head">
        <span className="rec-dot" style={{ background: toneVar(conf.tone) }} />
        {/* 段号 = 正序下标 + 1, 与顶部「本场已录 N 段」、侧栏 tab 角标同一口径 */}
        <span className="rec-seg">第 {segNo} 段</span>
        <b>{fmtShortTime(rec.startedAt)}</b>
        <span className="rec-meta">
          {rec.title ? `${rec.title} · ` : ""}
          {rec.durationMs != null ? fmtClock(rec.durationMs) : conf.label}
          {rec.fileSize ? ` · ${fmtSize(rec.fileSize)}` : ""}
        </span>
        {/* 触发这一段录音的人(旧数据 operator 为 NULL, 标"未知") */}
        <span className="rec-operator" title="开启转写触发录音的人">{rec.operator ? `👤 ${rec.operator}` : "未知"}</span>
        <span className="rec-status" style={{ color: toneVar(conf.tone) }}>{conf.label}</span>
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

export default function RecordingPanel({
  active,
  elapsedMs,
  recordings,
  aiTranscribe,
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
      setRefreshMsg(hidden > 0
        ? `已更新 · 本场录音 ${res.shown} 条(另有 ${hidden} 条属于更早的会议)`
        : `已更新 · 本场录音 ${res.shown} 条`);
    }
  };
  useEffect(() => {
    if (!refreshMsg) return undefined;
    const t = setTimeout(() => setRefreshMsg(""), 4000);
    return () => clearTimeout(t);
  }, [refreshMsg]);

  // 分段统一正序(第 1 段在最上)。不在这里收口就会跟着后端 DESC 渲染成"最新在上",
  // 段号也会和历史抽屉/纪要详情里的同一段对不上。
  const segments = useMemo(() => sortRecordings(recordings), [recordings]);
  // 累计时长: 已完成段用服务端落盘的 durationMs; 进行中那一路还没有这个字段,
  // 用顶部同一份 elapsedMs 补上 —— stopping 期间它是定格值, 不会出现"停止后时长还在涨"。
  // 计入进行中这段是为了和「本场已录 N 段」的 N 对齐(N 含这一路, 只算已完成段会少一段)。
  const totalSec = useMemo(
    () => sumDurationSec(segments.filter((r) => r.id !== active?.id)) + (active ? elapsedMs / 1000 : 0),
    [segments, active, elapsedMs],
  );

  return (
    <div className="rec-panel">
      {/* 当前录制状态(无按钮: 启停由 AI 转写开关驱动) */}
      <div className={`rec-current${active ? " on" : ""}`}>
        <div className="rec-current-row">
          <div className="rec-current-main">
            <span
              className={`rec-dot${active && active.status !== "stopping" ? " pulse" : ""}`}
              style={{
                background: active
                  ? (active.status === "stopping" ? "var(--warn)" : "var(--danger)")
                  : "var(--muted)",
              }}
            />
            <b>
              {!active
                ? "当前未在录制"
                : active.status === "stopping" ? "正在停止，等待落盘…" : "正在录制"}
            </b>
            {active ? <span className="rec-clock">{fmtClock(elapsedMs)}</span> : null}
          </div>
        </div>
        {/* 整场只有一路的旧文案已经过期: 反复开关转写会留下多段, 只看"这一路"会低估
            本场实际录了多少。这里给一个跨段的累计口径(与下方列表段数一致)。 */}
        {segments.length > 0 && (
          <div className="hint-sub">
            本场已录 {segments.length} 段 · 累计 {fmtClock(totalSec * 1000)}
          </div>
        )}
        <div className="hint">
          {active
            // 反过来(在录但转写已关)也要说清: 成员改动转写开关不影响录音, 于是会出现
            // "字幕停了、录音还在写"的错配。不写出来, 主持人会以为关转写就等于关录音。
            ? (aiTranscribe
              ? "录音跟随本场的 AI 实时转写：主持人关闭转写即停止录制并落盘。"
              : "AI 转写已关闭，但本场录音仍在进行（转写开关被非主持人改动时不影响录音）。请主持人开关一次「AI 实时转写」即可停止并落盘。")
            : aiTranscribe
              // 转写在跑却没有录音 = 联动没成功(egress 起不来 / 改开关的不是主持人),
              // 说清楚而不是留一个看起来一切正常的"未录制"。
              ? "AI 转写已开启，但本场没有进行中的录音。录音由主持人的转写开关触发，若非主持人开启，请让主持人重新开关一次「AI 转写」。"
              : "开启「AI 实时转写」后本场会自动开始录音，关闭即停止；无需单独操作录制。"}
        </div>
      </div>

      {/* 本场录音分段列表(全员可见, 按开始时间正序: 第 1 段在最上) */}
      <div className="rec-list-head">
        <span>本场录音</span>
        <button
          className={`rec-refresh${refreshing ? " spinning" : ""}`}
          onClick={doRefresh}
          disabled={refreshing}
          title="立即重新拉取本场录音列表"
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
        <div className="hint">本场还没有录音。开启「AI 实时转写」后自动开始录制，关闭即落盘存成一段；反复开关会留下多段。会议音频混音存成 MP3，会中全员都能在这里试听与下载。</div>
      ) : (
        <div className={`rec-list${refreshing ? " refreshing" : ""}`}>
          {segments.map((r, i) => (
            <RecordingRow key={r.id} rec={r} segNo={i + 1} />
          ))}
        </div>
      )}
    </div>
  );
}

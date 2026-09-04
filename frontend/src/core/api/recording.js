// 会议录制 / 历史会议 API 封装
//
// 前端只与 token-service(:7890, 与页面同源)通信, 由其转发:
//   /api/recording/*  -> egress-ctl(:7889)   启停需主持人(token-service 侧校验)
//   /api/recordings*  -> egress-ctl(:7889)   全员可看
//   /api/meetings     -> audio-gateway(:7882) 会议场次列表
//   /api/transcript-history?meetingId= -> gateway 指定场次转写
//
// 录制状态机(egress-ctl): starting -> recording -> stopping -> completed | failed | aborted
// 注意 stop 只把状态推进到 stopping, 终态由 LiveKit egress_ended webhook 异步写入,
// 因此调用 stop 后必须继续轮询列表, 不能据响应判定"录制已完成"。

import { authedFetch } from "./joinToken.js";

/** 录制状态展示配置: label 文案 / tone 语义色 / live 是否属于"进行中" */
export const REC_STATUS = {
  starting: { label: "启动中", tone: "warn", live: true },
  recording: { label: "录制中", tone: "live", live: true },
  stopping: { label: "处理中", tone: "warn", live: true },
  completed: { label: "已完成", tone: "ok", live: false },
  failed: { label: "录制失败", tone: "danger", live: false },
  aborted: { label: "已中止", tone: "danger", live: false },
};

export const recStatusLabel = (s) => REC_STATUS[s]?.label ?? s;
export const isRecordingLive = (s) => !!REC_STATUS[s]?.live;

/** 进行中的录制(用于恢复"别人已开的录制"状态) */
export const activeRecording = (list) =>
  (list ?? []).find((r) => isRecordingLive(r.status)) ?? null;

/**
 * 把"本房间录音"限定到当前会议(房间名会被复用, 只按 room 查会带出历次录音)。
 *
 * 分界 = max(roomCreatedAtMs, sessionStartMs) —— 两者都只在"本轮会议开始"时产生,
 * 全员一致:
 *   - roomCreatedAtMs: LiveKit 房间创建时刻。房间因 empty_timeout 销毁后重建即刷新,
 *     不依赖上一场是否点了"结束会议"(直接关页面时房间还活 5 分钟, 元数据会残留)
 *   - sessionStartMs : 服务端在新一轮首位入会者声明主持人时写入房间元数据
 * 注意不能用 meeting.startedAt 参与分界: 那是 AI 转写场次开始时间, 可能晚于本场
 * 内更早的录音, 会把本轮自己的录音误过滤掉(它只用于 meetingId 精确匹配)。
 * 都拿不到 -> 不过滤, 退回全量(该房间无任何本轮依据)。
 *
 * 保留规则:
 *   - 进行中的录制始终保留(别人先开的必须可见)
 *   - meetingId 精确命中当前场次 -> 保留(覆盖"录制先发起、场次后注册导致
 *     meetingId 归到上一场"的错归场景之外的正常归属)
 *   - 开始时间不早于分界(容差 1 分钟) -> 保留
 */
export function filterCurrentMeet(recordings, { meeting, sessionStartMs, roomCreatedAtMs } = {}) {
  const list = recordings ?? [];
  const cands = [roomCreatedAtMs, sessionStartMs].filter((v) => Number.isFinite(v));
  if (!cands.length) return list;
  const win = Math.max(...cands) - 60_000;
  return list.filter((r) => {
    if (isRecordingLive(r.status)) return true;
    if (meeting?.id != null && r.meetingId === meeting.id) return true;
    const t = r.startedAt ? new Date(r.startedAt).getTime() : NaN;
    return Number.isFinite(t) && t >= win;
  });
}

// 特权接口(录制启停/删除)由 token-service 验签 join token 取操作者身份,
// 因此必须经 authedFetch 附 Authorization —— 请求体里的 caller 已不参与鉴权。
async function req(path, { method = "GET", body, timeout = 20000 } = {}) {
  const r = await authedFetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data?.error || `HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return data;
}

// ---------------- 录制控制(需主持人) ----------------

export const startRecording = ({ room, title }) =>
  req("/api/recording/start", { method: "POST", body: { room, title } });

export const stopRecording = ({ room }) =>
  req("/api/recording/stop", { method: "POST", body: { room } });

// ---------------- 录制查询(全员) ----------------

/** @param {{ room?: string, meetingId?: number }} [f] */
export async function listRecordings(f = {}) {
  const q = new URLSearchParams();
  if (f.room) q.set("room", f.room);
  if (f.meetingId != null) q.set("meetingId", String(f.meetingId));
  const d = await req(`/api/recordings?${q}`);
  return d.recordings ?? [];
}

/**
 * 单条 presigned 试听/下载 URL(TTL 3600s)。
 * 列表接口不返回 downloadUrl —— 播放哪条就签哪条, 避免列表随条数线性做 S3 签名。
 */
export const getRecordingUrl = (id) => req(`/api/recordings/${id}/url`);

/**
 * 删除一条录音(连带删除 MinIO 文件, 不可恢复)。
 * room 供 token-service 定位房间做主持人校验; 身份取自入会 token, 不再自报。
 * 会议已结束(历史页)时房间已消失 -> 后端无从校验只记审计日志。
 */
export const removeRecording = (id, { room } = {}) => {
  const q = new URLSearchParams();
  if (room) q.set("room", room);
  const qs = q.toString();
  return req(`/api/recordings/${id}${qs ? `?${qs}` : ""}`, { method: "DELETE" });
};

// ---------------- 历史会议 ----------------

/** 会议场次列表 @returns {Promise<Array>} */
export async function listMeetings() {
  const d = await req("/api/meetings");
  return d.meetings ?? [];
}

/**
 * 指定场次的转写 @returns {Promise<{room,meetingId,meeting,count,segments}>}
 * @param {boolean} [all] 取整场不截断(导出用)。默认后端按 HISTORY_MAX 只回最近 500 条,
 *   那是给 LLM 问答上下文设的窗口, 导出长会议会被悄悄截掉开头。
 */
export const getMeetingTranscript = (meetingId, all = false) =>
  req(`/api/transcript-history?meetingId=${encodeURIComponent(meetingId)}${all ? "&all=1" : ""}`);

/**
 * 把录音归到对应会议场次。
 * 优先精确匹配 meetingId; 早期行该列为 NULL, 退回"同房间 + 开始时间落在场次时间窗内"。
 *
 * 两者都匹配不上时进 orphans 而不是丢弃 —— Meeting 场次只在链路A(AI 转写)注册参会者时
 * 创建, "只录制没开转写"的会议根本没有场次记录, 直接丢弃会让录音在历史页凭空消失。
 *
 * @param {Array} meetings /api/meetings 结果
 * @param {Array} recordings /api/recordings 结果
 * @returns {{ byMeeting: Map<number, Array>, orphans: Array }}
 */
export function groupRecordingsByMeeting(meetings, recordings) {
  const byMeeting = new Map((meetings ?? []).map((m) => [m.id, []]));
  const orphans = [];
  const ts = (v) => (v ? new Date(v).getTime() : NaN);
  for (const r of recordings ?? []) {
    let hit = r.meetingId != null ? byMeeting.get(r.meetingId) : null;
    if (!hit) {
      const t = ts(r.startedAt);
      for (const m of meetings ?? []) {
        if (m.roomName !== r.roomName) continue;
        // 结束时间未知(会议仍 active)时放宽 24h, 避免录制收尾略晚于场次结束时间就漏配
        const start = ts(m.startedAt);
        const end = m.endedAt ? ts(m.endedAt) : start + 24 * 3600 * 1000;
        if (t >= start - 60_000 && t <= end + 60_000) {
          hit = byMeeting.get(m.id);
          break;
        }
      }
    }
    if (hit) hit.push(r);
    else orphans.push(r);
  }
  return { byMeeting, orphans };
}

// ---------------- 展示格式化 ----------------

/** 毫秒 -> h:mm:ss / mm:ss */
export function fmtClock(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${String(m).padStart(2, "0")}:${ss}`;
}

/** ISO 字符串 -> 已录制时长(本地每秒推进) */
export const elapsedFrom = (iso) => {
  const t = iso ? new Date(iso).getTime() : NaN;
  return Number.isFinite(t) ? Math.max(0, Date.now() - t) : 0;
};

/** 会议时长(开始→结束; 未结束返回 null) */
export function fmtDuration(startIso, endIso) {
  const a = startIso ? new Date(startIso).getTime() : NaN;
  const b = endIso ? new Date(endIso).getTime() : NaN;
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  const mins = Math.round((b - a) / 60000);
  if (mins < 1) return "不足 1 分钟";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h} 小时 ${m} 分钟` : `${m} 分钟`;
}

export function fmtSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let v = bytes, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
}

export const fmtTime = (iso) => {
  const t = iso ? new Date(iso) : null;
  return t && !Number.isNaN(t.getTime()) ? t.toLocaleString() : "—";
};

/** 列表「时间」列用: 固定 YYYY-MM-DD HH:mm:ss, 不用 toLocaleString
 *  (它的输出随系统区域设置变化, 中文环境是 2026/9/3 16:20:01, 列宽会跟着抖) */
export function fmtDateTime(iso) {
  const t = iso ? new Date(iso) : null;
  if (!t || Number.isNaN(t.getTime())) return "—";
  const p = (n) => String(n).padStart(2, "0");
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
}

export const fmtShortTime = (iso) => {
  const t = iso ? new Date(iso) : null;
  if (!t || Number.isNaN(t.getTime())) return "—";
  const today = new Date();
  const sameDay = t.toDateString() === today.toDateString();
  const time = t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return `今天 ${time}`;
  return `${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")} ${time}`;
};

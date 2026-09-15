// 会议录制 / 历史会议 API 封装
//
// 前端只与 token-service(:18890, 与页面同源)通信, 由其转发:
//   /api/recording/*  -> egress-ctl(:18889)   启停需主持人(token-service 侧校验)
//   /api/recordings*  -> egress-ctl(:18889)   全员可看
//   /api/meetings     -> audio-gateway(:18882) 会议场次列表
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

/**
 * 按 id 批量删除录音(含 MinIO 文件)。孤儿(仅录音)行多选删除走这里。
 * 经 token-service 透传 egress-ctl 的 /api/recordings/bulk-delete。
 * @param {number[]} ids
 * @returns {Promise<{deleted:number, skipped:number[], failed:Array}>}
 */
export const removeRecordings = (ids) =>
  req("/api/recordings/bulk-delete", {
    method: "POST",
    // 与 deleteMeetings 同理: 这里传对象即可, req() 内部会 JSON.stringify 一次。
    body: { ids },
    timeout: 25000,
  });

/**
 * 批量删除会议场次(历史页多选删除): 整场连转写/问答/聊天/参与人/录音(含 MinIO 文件)一起删。
 * 走 token-service /api/meetings/delete —— 它会先经 gateway 级联删会议数据, 再经
 * egress-ctl 删该场次名下的录音文件。
 * @param {number[]} meetingIds
 * @returns {Promise<{ok:boolean, deleted:number, recordingIds:number[], notFound:number[], recordingResult?:object}>}
 */
export const deleteMeetings = (meetingIds) =>
  req("/api/meetings/delete", {
    method: "POST",
    // 这里传对象即可: req() 内部会 JSON.stringify 一次。若在此处先 stringify,
    // req() 会再包一层, 服务端 JSON.parse 得到的是字符串而非对象 -> 读不到 meetingIds
    // (症状: 历史页多选删除报 "meetingIds is required")。
    body: { meetingIds },
    timeout: 25000,
  });

// ---------------- 历史会议 ----------------

/**
 * 历史页统一行集: 会议场次 + "仅录音"房间混排, 服务端排序 + 分页。
 *
 * 混排与"孤儿录音"判定都在 gateway 的 SQL 里做(见 sqlServerStore.listHistoryRows):
 * 本页只持有当页若干行, 判定若放前端, 不在当页的会议其录音会被全部误判成孤儿。
 *
 * @param {{page?: number, pageSize?: number, from?: number|null, to?: number|null, q?: string|null}} [f]
 *   from/to: 本地日边界的 epoch 毫秒; q: 房间名/会议名模糊词
 * @returns {Promise<{total: number, page: number, pageSize: number, rows: Array}>}
 */
export async function listMeetingHistory(f = {}) {
  const q = new URLSearchParams();
  q.set("page", String(f.page ?? 1));
  q.set("pageSize", String(f.pageSize ?? 20));
  if (f.from != null && Number.isFinite(f.from)) q.set("from", String(f.from));
  if (f.to != null && Number.isFinite(f.to)) q.set("to", String(f.to));
  if (f.q) q.set("q", f.q);
  return req(`/api/meetings?${q}`);
}

/**
 * 指定场次的转写 @returns {Promise<{room,meetingId,meeting,count,segments}>}
 * @param {boolean} [all] 取整场不截断(导出与问答上下文都用)。默认后端按 HISTORY_MAX 只回
 *   最近 500 条, 那是给 LLM 问答上下文设的窗口, 导出长会议会被悄悄截掉开头。
 * @param {boolean} [isExport] 声明这是导出(才会记 transcript.export 审计)。问答上下文也
 *   拉全量(all=1), 但它是高频只读, 不能当导出记进审计 —— 二者在服务端已按此解耦。
 */
export const getMeetingTranscript = (meetingId, all = false, isExport = false) =>
  req(`/api/transcript-history?meetingId=${encodeURIComponent(meetingId)}${all ? "&all=1" : ""}${isExport ? "&export=1" : ""}`);

/**
 * 某一场会议的问答记录(「问答记录」页签: 只回看当场, 从主持人创建会议到结束
 * 期间落在该 MeetingId 行下的问答)。
 * @returns {Promise<{meetingId,roomName,items}>} items: [{ id, actor, actorKnown,
 *   question, answer, speakerFilter, createdAt, ... }]
 */
export const getMeetingQa = (meetingId) =>
  req(`/api/qa-history?meetingId=${encodeURIComponent(meetingId)}`);

/**
 * 指定场次的聊天消息 @returns {Promise<{meetingId,roomName,items}>}
 * items: [{ id, actor, actorKnown, text, createdAt }]
 */
export const getMeetingChat = (meetingId) =>
  req(`/api/chat-history?meetingId=${encodeURIComponent(meetingId)}`);

/**
 * 会中聊天旁路上报(落库用)。实时收发走 LiveKit DataChannel, 这里只是抄一份存档。
 * 必须经 authedFetch: 服务端 Actor 只从 join token 验签取得。
 * 失败刻意不抛: 消息已广播出去, 存档失败不该影响聊天本身(服务端日志留痕)。
 */
export function reportChat({ room, text }) {
  return req("/api/chat", { method: "POST", body: { room, text }, timeout: 8000 })
    .catch((e) => console.warn("[chat] 存档上报失败:", e.message));
}

/**
 * 某场会议的 AI 纪要(决议/待办) @returns {Promise<{meetingId, roomName, title, decisions, todos}>}
 * decisions: [{ id, text, owner, sourceStartMs, createdAt }]
 * todos:     [{ id, text, owner, status: "open"|"done", sourceStartMs, createdAt }]
 * 会中由滚动摘要自动抽取(见 docs §11 4.1); 服务端 503 表示内存模式无此场次/库不可用。
 */
export const getMeetingAi = (meetingId) =>
  req(`/api/meeting-ai?meetingId=${encodeURIComponent(meetingId)}`);

/**
 * 人工维护单条纪要: 待办勾选完成/恢复(仅 todos), 或删除任意一条。
 * @param {'todos'|'decisions'} kind
 * @param {'status'|'delete'} op
 */
export const updateMeetingAiItem = (meetingId, kind, itemId, op, status) =>
  req(`/api/meeting-ai/${encodeURIComponent(meetingId)}/${kind}/${encodeURIComponent(itemId)}`, {
    method: "PUT",
    body: { op, ...(status ? { status } : {}) },
    timeout: 10000,
  });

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

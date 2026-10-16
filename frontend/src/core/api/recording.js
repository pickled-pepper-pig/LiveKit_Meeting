// 会议录制 / 历史会议 API 封装
//
// 前端只与 token-service(:18890, 与页面同源)通信, 由其转发:
//   /api/recordings*  -> egress-ctl(:18889)   本场录音全员可见可试听
//   /api/meetings     -> audio-gateway(:18882) 会议场次列表
//   /api/transcript-history?meetingId= -> gateway 指定场次转写
//
// 本模块**不提供**启停/删除录音的封装: 录音跟随会议级 AI 转写开关自动启停
// (联动发生在 /api/room-state 那一次请求里, 见 MeetingRoom.jsx 的 applyAiTranscribe),
// 会中也不提供删除。服务端仍保留 /api/recording/start|stop(仅主持人)作为运维逃生口,
// 但前端没有对应入口, 也就不再封装一份"没人会调、却与产品规则相悖"的 API。
//
// 录制状态机(egress-ctl): starting -> recording -> stopping -> completed | failed | aborted
// 注意 stop 只把状态推进到 stopping, 终态由 LiveKit egress_ended webhook 异步写入,
// 因此关闭转写后必须继续轮询列表, 不能据开关那一刻判定"录音已完成"。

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

/** 进行中的录制(用于恢复"本场已在录"状态: 晚入会/刷新页面也要看到主持人已开启的录音) */
export const activeRecording = (list) =>
  (list ?? []).find((r) => isRecordingLive(r.status)) ?? null;

/**
 * 「这一段的声音现在能不能播」的唯一判据。
 *
 * 后端两条录音列表(/api/recordings 与 /api/meetings 行内的 recordings)都只给一个
 * `playable` 布尔, 不再下发 `filePath` —— 那个路径按房间名分目录, 发出去等于把入会门票
 * 换个字段名再发一遍。所以正常路径下本函数只会走到第一行。
 * 后面两分支是给"前端已更新、后端还是旧包"的发布空档兜底(两侧不同容器、分两次发):
 * 判据退回旧的 `status==='completed' && filePath` 时表现与从前一致, 不至于整列变灰。
 */
export function isPlayable(rec) {
  if (!rec) return false;
  if (typeof rec.playable === "boolean") return rec.playable;
  if (rec.status) return rec.status === "completed" && Boolean(rec.filePath);
  return Boolean(rec.filePath);
}

/**
 * 分段录音的统一展示顺序: **开始时间正序**(第 1 段在最上)。
 *
 * 三个后端列表的排序方向本就不一致 —— /api/recordings 是 StartedAt DESC、历史行与纪要详情是
 * ASC, 而前端各处都原样渲染, 于是会中面板"最新在上"、历史抽屉"最早在上", 段号还会两边对不上。
 * 分段这件事必须有一个全场一致的编号口径(段号 = 本函数排序后的下标 + 1), 所以在前端收口一次。
 */
export function sortRecordings(list) {
  return [...(list ?? [])].sort((a, b) => {
    const ta = a?.startedAt ? new Date(a.startedAt).getTime() : NaN;
    const tb = b?.startedAt ? new Date(b.startedAt).getTime() : NaN;
    if (!Number.isFinite(ta) && !Number.isFinite(tb)) return (a?.id ?? 0) - (b?.id ?? 0);
    if (!Number.isFinite(ta)) return 1;   // 时间取不到的排最后, 不打乱已有段的人读顺序
    if (!Number.isFinite(tb)) return -1;
    return ta - tb || (a?.id ?? 0) - (b?.id ?? 0);
  });
}

/** 分段录音的累计时长(秒): 各段之和, 不含段间空档 —— 与后端 audioSec 同口径 */
export const sumDurationSec = (list) =>
  (list ?? []).reduce((n, r) => n + Math.max(0, Number(r?.durationMs) / 1000 || 0), 0);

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
 *   - 进行中的录制始终保留(本场只有一路, 任何人入会都必须看得见)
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

// 录制启停/删除不在这里: 启停跟随 /api/room-state 的会议级 AI 转写开关(服务端联动),
// 会中不提供删除。所以下面只有只读查询。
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

// ---------------- 录制查询(本场全员) ----------------

/**
 * 本场的录音列表。
 *
 * 两条契约(都在 token-service 那一层落实, 见 /api/recording* 的闸门与 stripRecordingTicket):
 *   - **必须带 room**: 录音按房间归属, 服务端不再提供"不带房间的全库列举"(那是收口前
 *     匿名拖走整场录音的入口)。行内不含 roomName / filePath / downloadUrl, 能不能播看 playable。
 *   - 需要可信身份(本场 join token 或门户登录态且该场 vis=full), 否则 401/403。
 *     authedFetch 会自动带令牌, 无需传参; 会中面板靠这一条天然通过。
 *
 * @param {{ room?: string, meetingId?: number }} [f]
 */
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
 * 服务端按**这条录音自己的房间**判权(不信调用方自报的 room), 响应里也不含 filePath。
 */
export const getRecordingUrl = (id) => req(`/api/recordings/${id}/url`);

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
 * 两条契约(都在 token-service 的 /api/meetings 那一层落实, 见 stripHistoryTicket):
 *   - 行与行内 recordings 都**不含 roomName / filePath** —— 房间名就是入会门票, 不再经手
 *     前端; 录音能不能播看 recordings[].playable。
 *   - 需要可识别身份(门户登录态或入会令牌), 否则 401。authedFetch 会自动带令牌, 无需传参。
 *
 * @param {{page?: number, pageSize?: number, from?: number|null, to?: number|null, q?: string|null}} [f]
 *   from/to: 本地日边界的 epoch 毫秒; q: 会议名模糊词(服务端也匹配房间名, 但界面不再提示)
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
 * 按 meetingId 取时 `room` 恒为 null(服务端不给凭场次 id 反查房间名留门), meeting 对象里
 * 也没有 roomName —— 别指望这里能拿回入会地址。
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

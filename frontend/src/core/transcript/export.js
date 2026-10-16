// 转写导出: 纯文本 txt
//
// 时间轴: TranscriptSegment.StartMs/EndMs 存的是**墙上时间戳**
// (participantAsrSession: sessionStartWallMs + ASR 段内秒偏移), 因此跨参会者可直接比较,
// 但没有共同零点。导出统一以"本场最早一条"为零点换算相对时间; txt 头部另写会议开始时刻,
// 便于由相对时间回推墙钟。
//
// 除 downloadText 外本模块不依赖 React/DOM, 可被 node 测试脚本直接 import 断言
// (frontend/tests/test_transcript_export.mjs)。

/** 一条话轮至少占用的时长: ASR 未给出有效 endMs 时用它兜底, 避免正文缺时间信息 */
const MIN_TURN_MS = 600;

const pad = (n, w = 2) => String(n).padStart(w, "0");

/**
 * 清洗 + 排序 + 换算相对时间轴。
 * 输入字段容错: speaker 缺失回退 participant; startMs 无效回退 createdAt。
 * @param {Array<{speaker?:string,participant?:string,text:string,startMs?:number,endMs?:number,createdAt?:string}>} segments
 * @returns {{ items: Array<{speaker:string,text:string,t0:number,t1:number}>, originMs: number }}
 */
export function normalizeSegments(segments = []) {
  const items = [];
  for (const s of segments ?? []) {
    const text = String(s?.text ?? "").replace(/\r\n/g, "\n").trim();
    if (!text) continue;
    const speaker = String(s.speaker || s.participant || "").trim() || "未知";

    let start = Number(s.startMs);
    if (!Number.isFinite(start) || start <= 0) {
      const c = Date.parse(s.createdAt ?? "");
      start = Number.isFinite(c) ? c : NaN;
    }
    // 完全没有时间信息 -> 无法落进时间轴, 丢弃(不如不导, 避免造出错误时间戳)
    if (!Number.isFinite(start)) continue;

    let end = Number(s.endMs);
    if (!Number.isFinite(end) || end <= start) end = start + MIN_TURN_MS;
    items.push({ speaker, text, startMs: start, endMs: end });
  }

  items.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (items.length === 0) return { items: [], originMs: 0 };

  const originMs = items[0].startMs;
  for (const it of items) {
    it.t0 = it.startMs - originMs;
    it.t1 = Math.max(it.endMs, it.startMs + MIN_TURN_MS) - originMs;
  }
  // 话轮首尾相接: 前一条的终点不超过后一条的起点(重叠插话时收缩), 便于核算会议时间跨度
  for (let i = 0; i + 1 < items.length; i++) {
    if (items[i].t1 > items[i + 1].t0) items[i].t1 = Math.max(items[i].t0, items[i + 1].t0);
  }

  return {
    items: items.map((it) => ({ speaker: it.speaker, text: it.text, t0: it.t0, t1: it.t1 })),
    originMs,
  };
}

/** 相对毫秒 -> 时刻 hh:mm:ss (txt 正文用) */
export function formatClock(ms) {
  const v = Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
  const h = Math.floor(v / 3_600_000);
  const m = Math.floor((v % 3_600_000) / 60_000);
  const s = Math.floor((v % 60_000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/** 墙上时间戳 -> 本地可读时刻 */
export function formatWallClock(ms) {
  const t = new Date(ms);
  if (!Number.isFinite(ms) || Number.isNaN(t.getTime())) return "—";
  return (
    `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ` +
    `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`
  );
}

/**
 * @param {object} doc
 * @param {Array} doc.segments 原始转写段
 * @param {string} [doc.room] 房间名
 * @param {string|null} [doc.title] 会议标题
 * @param {number|string|null} [doc.meetingId]
 * @param {string|number|null} [doc.startedAt] 会议开始时间(写入 txt 头部)
 */
export function buildTxt(doc) {
  const { items, originMs } = normalizeSegments(doc.segments);
  const lines = [
    "会议转写",
    "────────────────────────────────────────",
    // 房间名缺省时整行不印: 历史页与"未获全文权限"的详情页都拿不到它(那是入会门票,
    // 服务端不下发), 留一行「房间: —」只会让人以为文件坏了。场次号那行足够定位。
    doc.room ? `房间: ${doc.room}` : null,
    `主题: ${doc.title || "(未命名会议)"}`,
    doc.meetingId != null ? `场次: #${doc.meetingId}` : null,
    `开始: ${formatWallClock(toMs(doc.startedAt))}`,
    `时间零点: ${formatWallClock(originMs)}(下方时间戳为相对该零点的偏移)`,
    `条数: ${items.length}`,
    `导出: ${formatWallClock(Date.now())}`,
    "────────────────────────────────────────",
    "",
  ].filter((l) => l !== null);

  if (items.length === 0) lines.push("(本场会议没有转写记录)");
  for (const it of items) {
    lines.push(`[${formatClock(it.t0)}] ${it.speaker}: ${it.text}`);
  }
  // Windows 记事本按 GBK 猜编码, 无 BOM 的中文 UTF-8 会乱码
  return { text: "\ufeff" + lines.join("\r\n") + "\r\n", mime: "text/plain;charset=utf-8", ext: "txt" };
}

/** ISO 字符串 / 毫秒 / Date -> 毫秒(无效则 NaN) */
function toMs(v) {
  if (typeof v === "number") return v;
  if (v instanceof Date) return v.getTime();
  const t = Date.parse(v ?? "");
  return Number.isFinite(t) ? t : NaN;
}

/** 下载文件名: 去掉文件系统/URL 非法字符与空白 */
export function buildFilename(doc, ext) {
  const clean = (s) =>
    String(s ?? "")
      .replace(/[\\/:*?"<>|\s]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 60);
  // 文件名优先用房间名(会中导出时手里就有), 其次用主题 —— 历史页拿不到房间名,
  // 全部落到 "meeting" 的话一天导五份就分不出谁是谁了。
  const room = clean(doc.room) || clean(doc.title) || "meeting";
  const t = toMs(doc.startedAt);
  const d = Number.isFinite(t) ? new Date(t) : null;
  const stamp = d
    ? `-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
    : "";
  return `${room}${stamp}${doc.meetingId != null ? `-meeting${doc.meetingId}` : ""}.${ext}`;
}

/** 浏览器端触发下载(唯一依赖 DOM 的导出) */
export function downloadText(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 立即 revoke 在部分浏览器会中断下载, 延后释放
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * 生成 txt 并触发浏览器下载。
 * @param {object} doc 见 buildTxt
 */
export function exportTranscript(doc) {
  const out = buildTxt(doc);
  downloadText(buildFilename(doc, out.ext), out.text, out.mime);
  return out;
}

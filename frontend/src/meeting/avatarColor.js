// 头像色板(Jitsi 用身份哈希取色, 同一人各处颜色一致)。
// 会内(MeetingRoom)与纪要详情页(MinuteDetailPage)共用: 同一发言人在两处的身份色必须一致,
// 否则"指定了 Fan"的标签在会内和会后回看会变成两种颜色。
const AV_COLORS = ["#4a69bd", "#6ab04c", "#e58e26", "#c23616", "#8e44ad", "#1289a7", "#d980fa", "#38ada9"];

export function avColor(name) {
  let h = 0;
  for (let i = 0; i < (name || "").length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return AV_COLORS[h % AV_COLORS.length];
}

export const avInitial = (name) => (name || "?").trim().slice(0, 1).toUpperCase();

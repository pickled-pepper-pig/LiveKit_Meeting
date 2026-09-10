// 现状测算: 从 TranscriptSegment 量化两条链路的端到端延迟与段风格
//   延迟 = CreatedAt(落库≈识别完成) - StartMs(话说完)  —— 转写"迟到"多久
//   (Azure SQL Edge 不支持 PERCENTILE_CONT, 分位数在 JS 侧算)
//
// 用法: node backend/audio-gateway/tests/measure_latency.mjs   (需在 audio-gateway 目录下跑, 依赖其 mssql)
import sql from "mssql";

// SQL Server 表名前缀: 服务器(公司库)为 "Meet_", 本地库为 ""
const pfx = process.env.DB_TABLE_PREFIX ?? "";

const cfg = {
 server: "localhost",
 port: 18433,
 user: "sa",
 password: process.env.MSSQL_SA_PASSWORD ?? "YourStrong@Passw0rd",
 database: process.env.DB_NAME ?? "Framework_Silan",
 tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
 options: { encrypt: false, trustServerCertificate: true },
};

const pool = await new sql.ConnectionPool({ ...cfg, pool: { max: 2 } }).connect();
const q = async (s) => (await pool.request().query(s)).recordset;

// CreatedAt 是 datetime2, 不能与 bigint 直接比较, 时间筛选放到 JS 侧
const rows = (await q(`
  SELECT Link, Text, StartMs, EndMs, CreatedAt
  FROM ${pfx}TranscriptSegment
  WHERE StartMs > 0
`)).filter((r) => new Date(r.CreatedAt).getTime() > Number(r.StartMs));

const pctl = (sorted, p) => {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo));
};

const byLink = {};
for (const r of rows) (byLink[r.Link ?? "?"] ??= []).push(r);

console.log("\n端到端延迟(话说完 StartMs -> 识别完成落库 CreatedAt):");
const summary = [];
for (const [link, list] of Object.entries(byLink)) {
  const lat = list.map((r) => new Date(r.CreatedAt).getTime() - Number(r.StartMs)).sort((a, b) => a - b);
  // 用户真正感知的延迟: 话说完(EndMs) 到 出字(落库) —— 扣除说话本身耗时
  const afterEnd = list
    .map((r) => new Date(r.CreatedAt).getTime() - Number(r.EndMs ?? r.StartMs))
    .filter((v) => v > -500)
    .sort((a, b) => a - b);
  const speech = list
    .map((r) => Number(r.EndMs ?? r.StartMs) - Number(r.StartMs))
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
  const avgChars = Math.round(list.reduce((s, r) => s + (r.Text?.length ?? 0), 0) / list.length);
  summary.push({
    Link: link,
    条数: lat.length,
    "说完→出字 p50(s)": (pctl(afterEnd, 0.5) / 1000).toFixed(2),
    "说完→出字 p90(s)": (pctl(afterEnd, 0.9) / 1000).toFixed(2),
    "说完→出字 最大(s)": (afterEnd.at(-1) / 1000).toFixed(2),
    "段首→出字 p50(s)": (pctl(lat, 0.5) / 1000).toFixed(2),
    "语音时长 均值(s)": (avg(speech) / 1000).toFixed(2),
    "文本 均字数": avgChars,
  });
}
console.table(summary);
console.log(
  "\n说明: Link=A 走当前默认模型(SenseVoice 外部 API)。" +
  "\n  「说完→出字」才是字幕滞后体感; 它 = 静音判尾(SV_SILENCE_DURATION) + 攒段 + 网络往返 + 推理。" +
  "\n  「语音时长均值」偏大说明攒段激进, 会直接抬高延迟。\n"
);
await pool.close();

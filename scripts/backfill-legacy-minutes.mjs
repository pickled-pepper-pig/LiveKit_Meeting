// 一次性回填: 给存量纪要补「会议主题」(Meet_Meeting.Title), 并按新规则重刷纪要正文与会议背景。
//
// 规则口径(与 token-service 的 MINUTE_GEN_SYSTEM_PROMPT 一致):
//   · 纪要正文尽量 150 字以内(转写短则更短, 长可略放宽)
//   · 会议背景两句话以内
//   · 会议主题由人工手写, AI 不产出 —— 本脚本只是把历史 8 篇的空主题一次性填上
//
// 重刷走 POST /internal/generate-minute + source=manual:
//   只有 manual 才会把"旧稿过长的背景"判为待压缩并覆盖(见 compileMinuteInput / finishMinuteGen);
//   散会自动触发永远没资格改人工填的背景。
//   ContentSource='manual'(记录人改过正文)的篇目一律跳过并报告, 不冲人工稿。
//
// 用法(仓库内任意目录):
//   node scripts/backfill-legacy-minutes.mjs            # 预览: 只列要写的主题与待重刷篇目
//   node scripts/backfill-legacy-minutes.mjs --apply    # 写主题 + 逐篇重跑生成
//   node scripts/backfill-legacy-minutes.mjs --apply --codes SL-20260924-874d95e1,...
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "../backend/audio-gateway/node_modules/mssql/index.js";

const APPLY = process.argv.includes("--apply");
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : "";
};
const ONLY = (arg("codes") || "").split(",").map((s) => s.trim()).filter(Boolean);

// ---- 会议主题(人工口径的短标题, 一事一名) ----
const TITLES = {
  "SL-20260924-874d95e1": "AI 辅助研发与算力策略评审会",
  "SL-20260921-b9781d73": "OA 立项流程分组与 ePort 归档需求沟通",
  "SL-20260921-abdd8097": "GS 智能文档处理产品介绍会（X Pass / Do Flow）",
  "SL-20260915-a2fe8057": "包装年周拆并盒标签打印方案决策会",
  "SL-20260915-9f496371": "包装年周记录与 TKC 标签取数方案讨论",
  "SL-20260914-d92a006d": "IT 系统开发与流程优化推进会",
  "SL-20260914-ff1368c4": "会议纪要系统测试与推广计划沟通",
  "SL-20260914-cf7d25b1": "AI 报销与统一身份认证需求决策会",
};

// ---- 连接参数与线上服务同源(不在此另抄一份值) ----
const here = path.dirname(fileURLToPath(import.meta.url));
const unquote = (v) => String(v ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
const readEnv = (rel) => {
  try {
    return fs.readFileSync(path.join(here, "..", rel), "utf8");
  } catch {
    return "";
  }
};
const dbEnv = readEnv("backend/audio-gateway/.env");
const g = (k) => unquote((dbEnv.match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1]);
const rootEnv = readEnv(".env");
const INTERNAL_TOKEN = unquote((rootEnv.match(/^INTERNAL_TOKEN=(.*)$/m) || [])[1])
  || (process.env.INTERNAL_TOKEN ?? "").trim();
const TOKEN_HTTP = (arg("token") || process.env.TOKEN_SERVICE_HTTP || "http://127.0.0.1:18890").replace(/\/+$/, "");
const PFX = g("DB_TABLE_PREFIX") || "Meet_";

// 本机脚本直连宿主机上的 db-relay(容器里才用 host.docker.internal)
const pool = await new sql.ConnectionPool({
  server: "127.0.0.1", port: Number(g("DB_PORT") || 18434),
  database: g("DB_NAME"), user: g("DB_USER"), password: g("DB_PASSWORD"),
  options: { encrypt: false, trustServerCertificate: true },
}).connect();

const want = Object.keys(TITLES).filter((c) => !ONLY.length || ONLY.includes(c));
const rows = (await pool.request().query(`
  SELECT mn.Code, mn.ContentSource, m.Title, m.RoomName, m.Id AS MeetingId
    FROM dbo.${PFX}Minute mn JOIN dbo.${PFX}Meeting m ON m.Id = mn.MeetingId
   WHERE mn.Code IN (${want.map((c) => `'${c.replace(/'/g, "''")}'`).join(",")})`)).recordset;

console.log(`${APPLY ? "🔧 执行" : "🔍 预览(加 --apply 生效)"}: 命中 ${rows.length}/${want.length} 篇\n`);

// ---- 1) 回填会议主题 ----
// 只覆盖"从没维护过"的标题(NULL 或等于房间名): 人已手写过一次的主题, 脚本没有资格改回去。
for (const r of rows) {
  const title = TITLES[r.Code];
  const untouched = r.Title == null || String(r.Title).trim() === "" || String(r.Title).trim() === r.RoomName;
  if (!untouched) {
    console.log(`  [主题] ${r.Code} 已有主题「${r.Title}」, 跳过`);
    continue;
  }
  if (!APPLY) {
    console.log(`  [主题] ${r.Code} 「${title}」`);
    continue;
  }
  await pool.request()
    .input("t", sql.NVarChar(256), title)
    .input("id", sql.BigInt, Number(r.MeetingId))
    .query(`UPDATE dbo.${PFX}Meeting SET Title = @t WHERE Id = @id;`);
  console.log(`  [主题] ${r.Code} ← 「${title}」`);
}

// ---- 2) 逐篇重跑生成(串行: 单次生成最长按 100s 计, 并发只会互相抢 LLM 出口) ----
const pure = (html) => String(html ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, "");
const results = [];
for (const r of rows) {
  if (!APPLY) {
    console.log(`\n  [重刷] ${r.Code} ${r.ContentSource === "manual" ? "(人工稿, 将跳过)" : ""}`);
    continue;
  }
  if (r.ContentSource === "manual") {
    console.log(`\n  ⚠ 跳过 ${r.Code}: 正文是人工修订稿(ContentSource=manual), 不覆盖`);
    results.push({ code: r.Code, skipped: "人工稿" });
    continue;
  }
  console.log(`\n  ⏳ 重刷 ${r.Code} …`);
  let out;
  try {
    const res = await fetch(`${TOKEN_HTTP}/internal/generate-minute`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(INTERNAL_TOKEN ? { "x-internal-token": INTERNAL_TOKEN } : {}) },
      body: JSON.stringify({ code: r.Code, source: "manual" }),
      signal: AbortSignal.timeout(240_000),
    });
    out = await res.json();
  } catch (e) {
    console.log(`     ✗ 调用失败: ${e.message}`);
    results.push({ code: r.Code, error: e.message });
    continue;
  }
  if (out?.skipped) console.log(`     ↷ 让路(GenStatus=${out.currentStatus})`);
  else if (out?.ok === false) console.log(`     ✗ 生成失败: ${out.error}`);
  else console.log(`     ✓ 完成: 正文 HTML ${out.contentChars} 字, ${out.compiledNotes ? `${out.compiledNotes} 段笔记` : `${out.segments} 段原文`}`);
  results.push({ code: r.Code, ...(out?.ok === false ? { error: out.error } : {}), raw: out });
}

// ---- 3) 复核: 正文字数与背景句数是否落到新口径 ----
if (APPLY) {
  const after = (await pool.request().query(`
    SELECT mn.Code, mn.Content, mn.Background, mn.ContentSource
      FROM dbo.${PFX}Minute mn JOIN dbo.${PFX}Meeting m ON m.Id = mn.MeetingId
     WHERE mn.Code IN (${want.map((c) => `'${c.replace(/'/g, "''")}'`).join(",")})`)).recordset;
  console.log("\n复核(纯文本字数 / 背景句数):");
  for (const a of after) {
    const bg = String(a.Background ?? "");
    const sents = (bg.match(/[。！？；]/g) || []).length;
    const n = pure(a.Content).length;
    const flag = n > 250 ? " ⚠偏长" : sents > 2 ? " ⚠背景超 2 句" : "";
    console.log(`  ${a.Code}  正文 ${n} 字｜背景 ${sents} 句(${bg.length} 字)｜${a.ContentSource}${flag}`);
  }
  const bad = results.filter((x) => x.error);
  if (bad.length) console.log(`\n❗ ${bad.length} 篇未重刷成功: ${bad.map((b) => b.code).join(", ")}`);
}

await pool.close();

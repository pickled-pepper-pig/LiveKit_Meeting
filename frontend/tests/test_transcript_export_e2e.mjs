// 转写导出端到端: 拉真实场次数据 -> 生成 txt/vtt/srt -> 校验结构与时间轴单调性
//
// 用法: node frontend/tests/test_transcript_export_e2e.mjs [meetingId]
// 前置: token-service(:7890) + audio-gateway(:7882) + mssql-dev
//
// 说明: core/api/recording.js 走浏览器同源相对路径, node 里不可用,
//      故此处自行以绝对地址请求 token-service; 只复用与 DOM 无关的 formatter。
import { buildTxt, buildVtt, buildSrt, normalizeSegments } from "../src/core/transcript/export.js";

const API = process.env.API_BASE ?? "http://localhost:7890";
const get = async (p) => {
  const r = await fetch(API + p);
  if (!r.ok) throw new Error(`GET ${p} -> HTTP ${r.status}`);
  return r.json();
};

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

const argId = Number(process.argv[2] ?? 0);
const meetings = (await get("/api/meetings")).meetings ?? [];
const withSeg = meetings.filter((m) => m.segmentCount > 0);
if (withSeg.length === 0) { console.log("库里没有带转写的场次, 无法验证"); process.exit(2); }
const m = (argId && withSeg.find((x) => x.id === argId)) || withSeg[0];
console.log(`\n场次 #${m.id} room=${m.roomName} 转写=${m.segmentCount} 条\n`);

const d = await get(`/api/transcript-history?meetingId=${m.id}&all=1`);
ok("接口返回该场数据", d.meetingId === m.id || d.meeting?.id === m.id, `resp=${d.meetingId ?? d.meeting?.id}`);
ok("整场条数与 /meetings 的 segmentCount 一致",
  d.segments.length === m.segmentCount, `all=1 拉到=${d.segments.length} 期望=${m.segmentCount}`);

// all=1 的核心目的: 绕开 HISTORY_MAX(LLM 问答上下文窗口)。
// 用 HISTORY_MAX=5 启动 token-service 并置 EXPECT_TRUNCATED=1 时可硬验证该差异。
if (process.env.EXPECT_TRUNCATED === "1") {
  const clipped = await get(`/api/transcript-history?meetingId=${m.id}`);
  ok(`默认请求被 HISTORY_MAX 截断(${clipped.segments.length} 条)`, clipped.segments.length < d.segments.length,
    `默认=${clipped.segments.length} all=1=${d.segments.length}`);
  ok("all=1 未被截断", d.segments.length === m.segmentCount);
} else if (d.segments.length > 500) {
  const clipped = await get(`/api/transcript-history?meetingId=${m.id}`);
  ok("长会议默认只回 500 条, all=1 回全量", clipped.segments.length === 500 && d.segments.length > 500,
    `默认=${clipped.segments.length} all=1=${d.segments.length}`);
} else {
  console.log("  SKIP  截断差异断言(该场 <=HISTORY_MAX 条; 用 HISTORY_MAX=5 + EXPECT_TRUNCATED=1 可强制验证)");
}

const doc = {
  segments: d.segments,
  room: d.room ?? m.roomName,
  title: m.title ?? null,
  meetingId: m.id,
  startedAt: m.startedAt ?? null,
};
const { items } = normalizeSegments(d.segments);
ok("归一化后条数等于接口条数", items.length === d.segments.length, `${items.length} vs ${d.segments.length}`);
ok("首条相对时间为 0", items[0]?.t0 === 0, `t0=${items[0]?.t0}`);
ok("时间轴单调不减", items.every((it, i) => i === 0 || it.t0 >= items[i - 1].t1));
const spanMin = Math.round((items.at(-1)?.t1 ?? 0) / 60000);
ok("时间跨度合理(>0)", spanMin > 0, `跨度≈${spanMin} 分钟`);
ok("跨度不超过会议时长量级(容差 6h)", spanMin <= 360, `跨度≈${spanMin} 分钟`);

const fmts = { txt: buildTxt(doc), vtt: buildVtt(doc), srt: buildSrt(doc) };
for (const [k, out] of Object.entries(fmts)) {
  ok(`${k} 非空`, out.text.length > 100, `${out.text.length} 字符`);
}
ok("VTT cue 数一致", fmts.vtt.text.split("\n\n").length - 1 === items.length,
  `cue=${fmts.vtt.text.split("\n\n").length - 1}`);
const srtBlocks = fmts.srt.text.replace(/^\ufeff/, "").trim().split("\n\n");
ok("SRT 块数一致", srtBlocks.length === items.length, `块=${srtBlocks.length}`);
ok("txt 行数 = 头部 + 条数", fmts.txt.text.split("\r\n").filter((l) => /^\[\d{2}:\d{2}:\d{2}\]/.test(l)).length === items.length);

// 导出内容与库里最后一条转写对得上(端到端真的取到了正文)
const last = d.segments.at(-1);
ok("正文含最后一条转写", items.at(-1)?.text.includes(String(last.text).trim()), `"${(items.at(-1)?.text ?? "").slice(0, 20)}…"`);

// 落盘供人工用播放器/记事本核验
const { writeFileSync } = await import("node:fs");
for (const [k, out] of Object.entries(fmts)) {
  const p = `/tmp/transcript-meeting${m.id}.${k}`;
  writeFileSync(p, out.text, "utf8");
  console.log(`  写出 ${p} (${out.text.length} 字符)`);
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

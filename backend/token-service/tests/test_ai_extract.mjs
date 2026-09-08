// aiExtract.js 纯函数回归(分块 / 抽取解析 / 预算分配 / 问答 prompt 覆盖范围)
//
// 为什么必须有这个文件: aiExtract.js 是"长会议失忆"改动里唯一"错了也看不出来"的部分
// (见 docs/技术方案.md §11 4.4) —— 分块切在半句话中间、JSON 解析漏掉一条待办,
// 界面上一切正常, 只是答案悄悄少了内容。这些函数是纯函数(数组进、数组出), 直接喂样本断言。
//
// 用法: node backend/token-service/tests/test_ai_extract.mjs
// 依赖: 无(不碰网络/数据库, 与 test_meeting_ai.mjs 的 HTTP/SQL 段不同)
import {
  buildChunks,
  parseExtraction,
  planQaBudget,
  buildQaUserPrompt,
  formatLine,
  msOf,
} from "../src/aiExtract.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

// ---------------- 1. buildChunks 分块 ----------------
console.log("\n== buildChunks: 按说话人轮次分块, 切点不落半句 ==");
{
  const items = [];
  for (let i = 0; i < 100; i++) {
    items.push({ text: `第${i}句内容`, speaker: i % 2 ? "A" : "B", ts: i * 10000, endMs: i * 10000 + 5000, id: i + 1 });
  }
  const small = buildChunks(items, { maxChars: 400, gapMs: 50000 });
  ok("小预算切成多块", small.length > 1, `chunks=${small.length}`);
  ok("块总数=原条数(无丢失)", small.reduce((a, c) => a + c.count, 0) === 100);
  ok("块 Id 区间与正文同源", small.every((c) => c.fromId >= 1 && c.toId <= 100 && c.fromId <= c.toId));
  ok("块正文由 formatLine 渲染", small[0].text.includes("[") && small[0].text.includes("]"));
  ok("块间时间升序", small.every((c, i) => i === 0 || c.fromMs >= small[i - 1].toMs));

  ok("空输入返回空", buildChunks([]).length === 0 && buildChunks(null).length === 0);
  ok("纯空白条目被过滤", buildChunks([{ text: "  " }]).length === 0);

  // 单个超长轮次(一个人连说超过预算): 整条保留、不硬切 —— 切断句子会让摘要脑补语义,
  // 整条保留只是预算超标, 不丢内容(这是刻意选择, 与"宁可切不动不丢内容"一致)
  const huge = buildChunks([{ text: "x".repeat(50000), speaker: "A", ts: 1, id: 1 }], { maxChars: 10000 });
  ok("超长单条整条保留", huge.length === 1 && huge[0].count === 1);
}

// ---------------- 2. parseExtraction 结果解析 ----------------
console.log("\n== parseExtraction: 模型输出归一(格式容错, 失败不降级) ==");
{
  ok("正常解析: summary/decisions/todos", (() => {
    const r = parseExtraction(JSON.stringify({
      summary: "达成 T1 方案", decisions: [{ text: "量产用 T1", owner: "张三" }], todos: [{ text: "输出封测排期" }],
    }));
    return r.ok && r.summary === "达成 T1 方案" && r.decisions[0].owner === "张三" && r.todos.length === 1;
  })());
  ok("```json 围栏可解析", (() => {
    const r = parseExtraction("```json\n" + JSON.stringify({ summary: "s", decisions: [], todos: [] }) + "\n```");
    return r.ok;
  })());
  ok("前后解释文字剥离", parseExtraction('好的，这是结果：{"summary":"s","decisions":[],"todos":[]} 完毕').ok);
  ok("空正文项丢弃", (() => {
    const r = parseExtraction(JSON.stringify({ summary: "s", decisions: [{ text: "  " }], todos: [null, {}] }));
    return r.ok && r.decisions.length === 0 && r.todos.length === 0;
  })());
  ok("缺 summary 返回失败(不推进游标)", parseExtraction(JSON.stringify({ decisions: [] })).ok === false);
  ok("非 JSON 返回失败", parseExtraction("随便写点什么").ok === false);
  ok("空串返回失败", parseExtraction("").ok === false);
}

// ---------------- 3. planQaBudget 预算分配 ----------------
console.log("\n== planQaBudget: 原文从后往前、摘要从新往旧, 总预算是硬约束 ==");
{
  // 预算下限: tail 至少 1000 字符, 全部原文装得下 -> 摘要轮为 0
  const b1 = planQaBudget({ summaryLens: [100, 100, 100, 100], tailLines: ["a".repeat(100), "b".repeat(100), "c".repeat(100)], maxChars: 500, tailRatio: 0.5 });
  ok("tail 预算下限 1000, 3 条原文全装下", b1.tail.length === 3, `tail=${b1.tail.length}`);
  // 原文 303 字符 + 每条摘要 140 -> 总预算 500 只装得下 1 条(303+140<=500, 再加 140 超限)
  ok("剩余预算装 1 条摘要(硬约束 500)", b1.keptSummaries === 1, `kept=${b1.keptSummaries}`);

  // 原文小 -> 剩余预算装摘要(从最新一轮起, 丢弃最旧)
  const b2 = planQaBudget({ summaryLens: [100, 100], tailLines: ["短"], maxChars: 500, tailRatio: 0.5 });
  ok("剩余预算装下摘要", b2.keptSummaries >= 1, `kept=${b2.keptSummaries}`);
  ok("丢弃数 = 总轮数 - 保留轮数", b2.droppedSummaries === 2 - b2.keptSummaries);

  // 原文无论多长至少保留一条(模型不能只看得到问题)
  const b3 = planQaBudget({ summaryLens: [], tailLines: ["x".repeat(99999)], maxChars: 100, tailRatio: 0 });
  ok("预算再小也至少保留一条原文", b3.tail.length === 1);

  ok("非法入参不抛异常", (() => {
    const r = planQaBudget({ summaryLens: undefined, tailLines: null, maxChars: 0 });
    return r.tail.length === 0 && r.keptSummaries === 0;
  })());
}

// ---------------- 4. buildQaUserPrompt 覆盖范围如实告知 ----------------
console.log("\n== buildQaUserPrompt: 覆盖范围写进 prompt ==");
{
  const p = buildQaUserPrompt({
    question: "q", tail: ["t1"], summaryBlocks: ["s1"],
    coverage: { totalSegs: 500, coveredSegs: 120, coveredFromMs: 1725000000000 },
  });
  ok("写明转写规模", p.includes("500 条发言"));
  ok("覆盖范围标注时间起点", p.includes("覆盖自") && p.includes("起的发言"));
  ok("问题保留在末尾", p.includes("用户的问题：q"));

  const p2 = buildQaUserPrompt({ question: "q", coverage: {} });
  ok("无覆盖数字时用'若干'兜底", p2.includes("若干"));

  const p3 = buildQaUserPrompt({
    question: "她提的方案可行吗", speaker: "Alice",
    tail: ["[10:00:00] Alice：方案 A"], summaryBlocks: ["[摘要段] 全场讨论"],
    coverage: { totalSegs: 30, coveredSegs: 30 },
  });
  ok("限定发言人时标注发言人与指代落点", p3.includes("限定发言人") && p3.includes("Alice"));
  // 摘要是全场口径、原文是按人过滤后的 —— 不点破就会把别人的观点算到 Alice 头上
  ok("点明摘要/原文两种口径不同", p3.includes("全场的讨论") && p3.includes("只含本人发言"));
  ok("未限定发言人时不出现该标注", !buildQaUserPrompt({ question: "q", coverage: {} }).includes("限定发言人"));
}

// ---------------- 5. formatLine / msOf ----------------
console.log("\n== formatLine / msOf: 时间口径与兜底 ==");
{
  ok("msOf 优先 ts", msOf({ ts: 5, startMs: 9 }) === 5);
  ok("msOf 缺字段按 0", msOf({}) === 0);
  ok("formatLine 缺 speaker 兜底 unknown", formatLine({ text: "hi" }).endsWith("unknown：hi"));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

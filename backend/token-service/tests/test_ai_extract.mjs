// aiExtract.js 纯函数回归(分块 / 块采样 / 抽取解析 / 预算分配 / 问答 prompt 覆盖范围)
//
// 为什么必须有这个文件: aiExtract.js 是"长会议失忆"改动里唯一"错了也看不出来"的部分
// (见 docs/技术方案.md §11 4.4) —— 分块切在半句话中间、JSON 解析漏掉一条待办,
// 界面上一切正常, 只是答案悄悄少了内容。这些函数是纯函数(数组进、数组出), 直接喂样本断言。
//
// 用法: node backend/token-service/tests/test_ai_extract.mjs
// 依赖: 无(不碰网络/数据库, 与 test_meeting_ai.mjs 的 HTTP/SQL 段不同)
import {
  buildChunks,
  pickChunks,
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
    tail: ["[10:00:00] Alice：方案 A"],
    coverage: { totalSegs: 30, coveredSegs: 30 },
  });
  ok("限定发言人时标注发言人与指代落点", p3.includes("限定发言人") && p3.includes("Alice"));
  // 个人分支的料只有此人自己的(全场摘要已被 answerQuestion 刻意排除) —— prompt 必须
  // 声明这一点, 否则模型可能因"看不到别人的话"而推断会议没发生过别的讨论
  ok("点明材料只含本人发言且不含他人内容",
    p3.includes("只含 Alice 本人的发言") && p3.includes("不含其他人的内容"));
  ok("不再出现全场摘要混入的旧口径警示", !p3.includes("全场的讨论"));
  ok("未限定发言人时不出现该标注", !buildQaUserPrompt({ question: "q", coverage: {} }).includes("限定发言人"));
}

// ---------------- 4.5 会议元信息: 时间范围/条数不再靠模型数行数 ----------------
// 回归的缺陷(13widpq8ee 实测): 会议 10:01 开始, 但总结写"时间范围 10:32 起"、
// "约 60 条" —— 因为摘要无时间戳, 模型只能从原文尾巴行首时间戳和行数推。
// 修复 = 组装器把已知事实(开始时刻/提问时刻/人数/条数构成)写进 prompt。
console.log("\n== buildQaUserPrompt: 会议元信息与条数构成 ==");
{
  const pm = buildQaUserPrompt({
    question: "请生成本次会议的总结。",
    tail: ["[10:50:35] GS：好"],
    summaryBlocks: ["[摘要段] 前面的讨论"],
    coverage: {
      totalSegs: 443, coveredSegs: 270, coveredFromMs: 1725000000000,
      meetingStartedMs: 1725000000000, questionAtMs: 1725000300000,
      participantCount: 3, summarySegs: 210, tailSegs: 60,
      tailFromMs: 1725000000000, tailToMs: 1725000200000,
    },
  });
  ok("渲染会议元信息段", pm.includes("【会议元信息】") && pm.includes("开始于 "));
  ok("元信息带提问时刻与设备数", pm.includes("本次提问发生于") && pm.includes("共 3 台设备加入"));
  ok("条数构成拆开(摘要+原文)", pm.includes("270 条") && pm.includes("210 条为更早讨论的压缩摘要") && pm.includes("60 条为最近的转写原文"));
  ok("规模行标注未含全部", pm.includes("共 443 条发言") && pm.includes("未含全部"));

  // 进行中场次: 无 meetingEndedMs -> 用提问时刻; 传了则如实写"已于…结束"
  const live = buildQaUserPrompt({ question: "q", coverage: { totalSegs: 5, coveredSegs: 5, meetingStartedMs: 1725000000000, questionAtMs: 1725000300000 } });
  ok("进行中会议写提问时刻", live.includes("本次提问发生于") && !live.includes("已结束"));
  const done = buildQaUserPrompt({ question: "q", coverage: { totalSegs: 5, coveredSegs: 5, meetingStartedMs: 1725000000000, meetingEndedMs: 1725000900000 } });
  ok("已结束会议写结束时刻", done.includes("已于") && done.includes("结束"));

  // 全部覆盖时如实写"全部"
  const all = buildQaUserPrompt({ question: "q", tail: ["x"], coverage: { totalSegs: 50, coveredSegs: 50, tailSegs: 50 } });
  ok("全覆盖时不谎称有摘要", all.includes("全部") && !all.includes("压缩摘要"));

  // 老式入参(无任何新字段): 退回原行为, 不渲染元信息
  const bare = buildQaUserPrompt({ question: "q", tail: ["x"], coverage: { totalSegs: 9, coveredSegs: 9 } });
  ok("无元信息时不渲染该段", !bare.includes("【会议元信息】"));
}

// ---------------- 5. formatLine / msOf ----------------
console.log("\n== formatLine / msOf: 时间口径与兜底 ==");
{
  ok("msOf 优先 ts", msOf({ ts: 5, startMs: 9 }) === 5);
  ok("msOf 缺字段按 0", msOf({}) === 0);
  ok("formatLine 缺 speaker 兜底 unknown", formatLine({ text: "hi" }).endsWith("unknown：hi"));
}

// ---------------- 6. pickChunks: 超长转写降级时的块采样 ----------------
// 这个函数决定"降级稿到底看了哪些内容", 而它的产物是喂给模型的文本 —— 采错一块不会报错,
// 只会让一份稿子看起来完整而实际上缺了某段。所以断言的重点不是"取了几块", 而是
// **缺口有没有被如实算出来**(gaps 必须与 picked 互补, 且时间端点取自真实块边界)。
console.log("\n== pickChunks: 均匀采样、首尾必取、gaps 与 picked 互补 ==");
{
  const mk = (n) => Array.from({ length: n }, (_, i) => ({
    text: `块${i} 正文`, count: 10, fromMs: i * 60_000, toMs: i * 60_000 + 55_000,
  }));

  const noCut = pickChunks(mk(5), 12);
  ok("块数不超上限时原样返回且无缺口", noCut.picked.length === 5 && noCut.gaps.length === 0);
  ok("不降级时 pickedSegs = totalSegs", noCut.pickedSegs === 50 && noCut.totalSegs === 50);
  ok("空输入不炸", pickChunks([], 6).picked.length === 0 && pickChunks(null, 6).picked.length === 0);

  const s = pickChunks(mk(30), 6);
  ok("采到上限块数", s.picked.length === 6);
  ok("首块必取(开头定议题)", s.picked[0].fromMs === 0);
  ok("末块必取(结论与分工几乎总在尾声)", s.picked[5].toMs === 29 * 60_000 + 55_000);
  ok("picked 保持时间升序", s.picked.every((c, i) => i === 0 || c.fromMs > s.picked[i - 1].fromMs));
  ok("段数自洽(picked + gaps = 全场)", s.pickedSegs + s.gaps.reduce((a, g) => a + g.count, 0) === s.totalSegs);
  ok("gaps 是连续块区间而非逐块", s.gaps.length === 5 && s.gaps.every((g) => g.count > 0));
  // 均匀性: 采样索引应大致等距(30 块取 6 -> 0,6,12,18,23/24,29)。取"相邻间隔极差 <=2"作判据:
  // 既挡住"取前 6 块"那种退化, 也不把四舍五入的合法抖动写死成断言。
  const idx = s.picked.map((c) => c.fromMs / 60_000);
  const gapsBetween = idx.slice(1).map((v, i) => v - idx[i]);
  ok("采样在时间上均匀(间隔极差 <=2)", Math.max(...gapsBetween) - Math.min(...gapsBetween) <= 2,
    `间隔=${gapsBetween.join(",")}`);

  const one = pickChunks(mk(30), 1);
  ok("max=1 不除零且只取首块", one.picked.length === 1 && one.picked[0].fromMs === 0 && one.gaps.length === 1);
  ok("max=1 时缺口覆盖其余全部", one.gaps[0].count === 290);
  const zero = pickChunks(mk(4), 0);
  ok("max 非法(0/负)按 1 块兜底而非取空", zero.picked.length === 1);

  // 空白块被过滤: 否则会占掉一个采样名额却给模型一个字都没有
  const dirty = mk(10).map((c, i) => (i === 3 ? { ...c, text: "   " } : c));
  const d = pickChunks(dirty, 10);
  ok("空白块不占名额", d.picked.length === 9 && d.totalSegs === 90);
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

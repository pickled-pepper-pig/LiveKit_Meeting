// aiExtract.js 纯函数回归(分块 / 块采样 / 缺口重算 / 抽取解析 / 预算分配 / 问答 prompt 覆盖范围)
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
  coverageGaps,
  compileCapByBudget,
  nextCompileEta,
  parseExtraction,
  planQaBudget,
  buildQaUserPrompt,
  formatLine,
  splitSpeakerLabel,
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
  // 措辞是"最早的内容始于", 不是从前那句"覆盖自 X 起的发言": 后者承诺了 X 之后是连续的,
  // 而中间有缺口时这句假话会直接教模型把空洞当成"没讨论过"(见 4.5 那组用例)
  ok("覆盖范围标注时间起点", p.includes("最早的内容始于") && p.includes("更早的发言不在这里"));
  ok("问题保留在末尾", p.includes("用户的问题：q"));

  const p2 = buildQaUserPrompt({ question: "q", coverage: {} });
  ok("无覆盖数字时用'若干'兜底", p2.includes("若干"));

  const p3 = buildQaUserPrompt({
    question: "她提的方案可行吗", speaker: "Alice",
    tail: ["[10:00:00] Alice：方案 A"],
    coverage: { totalSegs: 30, coveredSegs: 30 },
  });
  ok("限定发言人时标注发言人与指代落点", p3.includes("限定的发言人口径") && p3.includes("Alice"));
  // 个人分支的料只来自一路(全场摘要已被 answerQuestion 刻意排除) —— prompt 必须声明
  // 边界, 否则模型会因"看不到别人的话"而推断会议没发生过别的讨论。
  // 但措辞只能说"这一口径的内容", 不能说"本人": 实测 SpeakerLabel 里根本没有裸人名,
  // 而 Speaker 是采集端注册名 —— 一台设备旁围坐多人时他人的话也在这一路里。
  ok("点明材料只含这一口径且不含他人内容",
    p3.includes("只含这一口径的内容") && p3.includes("其他人的发言不在本次输入里"));
  ok("不再冒充『只含本人发言』", !p3.includes("本人的发言"));
  ok("裸名按采集端口径声明边界", p3.includes("这一路麦克风采到的发言") && p3.includes("亲口说的每一句"));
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

// ---------------- 4.5 buildQaUserPrompt: 中间缺口与压缩笔记 ----------------
// 采样/刹车/单块失败都会在材料中间留下空洞。不说, 模型就有关于"会议没讨论过 X"的底气;
// 而说成"覆盖自 X 起的发言"更是一句假话(它承诺了 X 之后连续) —— 两条都在这里钉住。
console.log("\n== buildQaUserPrompt: 中间缺口必须显式说出来 ==");
{
  const gapped = buildQaUserPrompt({
    question: "预算定了吗？",
    compiled: ["【14:10:00 前后】讨论了排期"],
    tail: ["[16:20:00] A：好"],
    coverage: {
      totalSegs: 900, coveredSegs: 480, coveredFromMs: 1725000000000,
      summarySegs: 200, tailSegs: 80,
      gapText: "14:55:00-15:20:00、15:40:00-16:00:00", gapSegs: 420,
    },
  });
  ok("报出未纳入的区间", gapped.includes("未纳入本次输入：14:55:00-15:20:00、15:40:00-16:00:00"));
  ok("禁止模型拿缺口当'没讨论过'", /禁止推断或补写/.test(gapped));
  ok("声明材料不连续", /时间上\*\*不连续\*\*/.test(gapped));
  ok("不再承诺'X 起是连续的'", !/覆盖自 .* 起的发言/.test(gapped) && /最早的内容始于/.test(gapped));
  ok("左端与中间的缺口两句话并存", /更早的发言不在这里/.test(gapped) && /中间还有.*若干时段缺失/.test(gapped));

  const clean = buildQaUserPrompt({
    question: "q",
    tail: ["[16:20:00] A：好"],
    coverage: { totalSegs: 9, coveredSegs: 9, tailSegs: 9 },
  });
  ok("无缺口时一个字都不多说", !clean.includes("未纳入本次输入") && !clean.includes("不连续"));

  // 压缩笔记是第三路料: 漏报它会让"包含其中 700 条"与"200 条摘要 + 400 条原文"对不上账
  const mixed = buildQaUserPrompt({
    question: "q",
    compiled: ["【14:10:00 前后】笔记"],
    tail: ["[16:20:00] A：好"],
    coverage: { totalSegs: 605, coveredSegs: 605, summarySegs: 200, compiledSegs: 195, tailSegs: 10 },
  });
  ok("条数构成单列压缩笔记", mixed.includes("195 条为更早讨论的分段压缩笔记"));
  ok("构成相加等于已覆盖条数", /200 条/.test(mixed) && /195 条/.test(mixed) && /10 条/.test(mixed));
  ok("全覆盖但有压缩料时不许说'均为转写原文'",
    mixed.includes("其中部分为压缩记录") && !mixed.includes("均为转写原文"));
}

// ---------------- 5. formatLine / msOf ----------------
console.log("\n== formatLine / msOf: 时间口径与兜底 ==");
{
  ok("msOf 优先 ts", msOf({ ts: 5, startMs: 9 }) === 5);
  ok("msOf 缺字段按 0", msOf({}) === 0);
  ok("formatLine 缺 speaker 兜底 unknown", formatLine({ text: "hi" }).endsWith("unknown：hi"));
}

// ---------------- 5.5 声纹簇标签不是人名 ----------------
// SpeakerLabel 的取值形如 "GS·说话人3": 前缀就是采集端注册名, 后半是会话内聚类序号。
// 从前它**优先**占用署名位, 于是模型读到 "GS·说话人3：……" 必然当成一个人名写进纪要,
// 而"观点总结 · GS"的提示词又断言"只含 GS 本人" —— 一句假话套着另一句假话。
// 现在: 署名只用采集端, 簇号降级为括号附注; 声明按 X 的形态各说各的实话。
console.log("\n== 声纹簇标签: 署名不冒充人名, 声明不冒充归属 ==");
{
  ok("拆开采集端与簇号", JSON.stringify(splitSpeakerLabel("GS·说话人3")) === JSON.stringify({ channel: "GS", cluster: "说话人3" }));
  ok("裸名字没有簇", splitSpeakerLabel("张三").cluster === "");
  ok("尾部间隔号脏数据不炸", splitSpeakerLabel("张三·").channel === "张三·");

  const line = formatLine({ speaker: "GS", speakerLabel: "GS·说话人3", text: "预算先压一压", ts: 1725000000000 });
  ok("署名位是采集端而不是簇标签", /^\[\d{2}:\d{2}:\d{2}\] GS（声纹：说话人3）：预算先压一压$/.test(line), line);
  ok("簇标签整串不再出现在署名位置", !line.includes("] GS·说话人3："));
  ok("没有采集端名时用标签前缀兜底而不是 unknown",
    formatLine({ speakerLabel: "GS·说话人2", text: "x" }).includes("GS（声纹：说话人2）："));

  const byChannel = buildQaUserPrompt({ question: "q", speaker: "GS", tail: ["[16:20:00] GS：好"], coverage: {} });
  ok("按采集端提问时说清边界是一路而非本人",
    byChannel.includes("这一路麦克风采到的发言") && !byChannel.includes("本人的发言"), byChannel.slice(0, 0));
  ok("不再出现『不要把观点归给 X 之外的任何人』那句", !/不要把观点归给 .* 之外的任何人/.test(byChannel));

  const byCluster = buildQaUserPrompt({ question: "q", speaker: "GS·说话人3", tail: [], coverage: {} });
  ok("按簇提问时说明这是算法聚类结论", byCluster.includes("算法聚类结论") && byCluster.includes("「说话人3」"));
  ok("按簇提问时不谎称整路都是他", !byCluster.includes("这一路麦克风采到的发言"));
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

// ---------------- 6.5 coverageGaps: 中途刹车后按"实际压过的块"重算缺口 ----------------
// 钉的是 compileMinuteInput 里最容易写错的一条路径: 降级档计划取 cap 块, 压到第 k 块发现
// 剩余墙钟不够就主动刹车。此时若沿用 pickChunks 带的 gaps, "计划内却没跑完"的那几块既没有
// 笔记、也不算缺口 —— 正文首段就会声明一组与喂给模型的笔记对不上的区间(用过的没说、
// 说了的没用), 那份声明从"如实"变成"误导", 比缺口本身更糟。
console.log("\n== coverageGaps: 实取块优先于计划 gaps ==");
{
  const mk = (n) => Array.from({ length: n }, (_, i) => ({
    text: `块${i} 正文`, count: 10, fromMs: i * 60_000, toMs: i * 60_000 + 55_000,
  }));
  const all = mk(10); // 100 段, 每块 10 段
  ok("全部实取时无缺口", coverageGaps(all, all).length === 0);
  ok("空输入不炸", coverageGaps([], []).length === 0 && coverageGaps(null, null).length === 0);

  const plan = pickChunks(all, 4); // 索引 0,3,6,9
  ok("计划只报「未采样」的缺口", plan.gaps.length === 3 && plan.gaps.every((g) => g.count > 0));

  // 跑到第 2 块(索引 0、3)就刹车: 索引 6、9 也要变成缺口
  const braked = plan.picked.slice(0, 2);
  const g = coverageGaps(all, braked);
  ok("刹车后把「计划内未跑」的块算进缺口", g.reduce((a, x) => a + x.count, 0) === 80,
    `runs=${g.map((x) => `${Math.round(x.fromMs / 60000)}-${Math.round(x.toMs / 60000)}`).join(",")}`);
  ok("缺口与实取块互补(条数自洽)",
    braked.reduce((a, c) => a + c.count, 0) + g.reduce((a, x) => a + x.count, 0) === 100);
  ok("缺口区间不与实取块重叠",
    g.every((x) => !braked.some((c) => c.fromMs < x.toMs && x.fromMs < c.toMs)));
  ok("缺口仍按连续区间聚合而非逐块", g.length === 2, `runs=${g.length}`);

  // 按对象身份认块: 内容一样的副本不算实取(调用方必须把 picked 那批对象原样交回)
  const lookAlike = all.map((c) => ({ ...c }));
  ok("同内容副本不算实取", coverageGaps(all, lookAlike).length === 1);
  // 空白块与 pickChunks 同口径(先滤掉): 滤掉后不该凭空多出一段 10 段的缺口
  const dirty = mk(6).map((c, i) => (i === 2 ? { ...c, text: "  " } : c));
  ok("空白块不计入缺口",
    coverageGaps(dirty, [dirty[0], dirty[5]]).reduce((a, x) => a + x.count, 0) === 30);
}

// ---------------- 6.6 降级档的墙钟账: 敢开几块 / 单块耗时怎么估 ----------------
// 这两个纯函数管的是"超长正文会不会整篇失败"。默认的 MINUTE_GEN_DEADLINE_MS(540s) 减去
// 留给正文的 150s = 390s, 除以单块 15s = 26 块 > 上限 24 —— 也就是说**正常情况下墙钟不该
// 改变计划**; 只有网关真的变慢时才应当刹车。这条基线要是被算反了(比如常态就砍到 6 块),
// L2 那一档等于被悄悄废掉, 而症状只是"稿子比以前粗"。
console.log("\n== compileCapByBudget / nextCompileEta: 墙钟反推块数 ==");
{
  const cap = (availableMs, etaMs, max) => compileCapByBudget({ availableMs, etaMs, max });
  ok("默认账(390s ÷ 15s)不砍计划块数", cap(390_000, 15_000, 24) === 24);
  ok("预算充裕时仍不越过块数上限", cap(10 * 60_000, 15_000, 24) === 24);
  ok("网关慢到 60s/块时按实际砍块", cap(390_000, 60_000, 24) === 6, `cap=${cap(390_000, 60_000, 24)}`);
  ok("不足一块时按 1 块兜底而非 0", cap(1_000, 15_000, 24) === 1);
  ok("剩余时间为负(已越过刹车线)也给 1 块机会", cap(-50_000, 15_000, 24) === 1);
  ok("eta 非法不除零", cap(390_000, 0, 24) >= 1 && cap(390_000, NaN, 24) >= 1);
  ok("max 非法按 1 块", cap(390_000, 15_000, 0) === 1 && cap(390_000, 15_000, undefined) === 1);

  const eta = (floorMs, spentSum, done) => nextCompileEta({ floorMs, spentSum, done });
  ok("一块没跑时回配置值(不除零)", eta(15_000, 0, 0) === 15_000);
  ok("实测更快时不下调(配置值是托底)", eta(15_000, 4_000, 1) === 15_000);
  ok("实测更慢时按均值抬高", eta(15_000, 40_000, 2) === 20_000);
  ok("入参脏值不产 NaN", Number.isFinite(eta(NaN, undefined, undefined)) && Number.isFinite(eta(15_000, NaN, 2)));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// AI 抽取(会中滚动摘要 + 决议/待办)与长会议上下文**纯逻辑**: 分块、提示词、结果解析。
//
// 取数与落库在 index.js: 只有它持有 LLM 配置, 也只有它封装了带内部令牌的 gateway 调用。
//
// 为什么单独一个文件: 这几段逻辑是整套"长会议失忆"改动里唯一**错了也看不出来**的部分 ——
// 分块切在一句话中间、JSON 解析漏掉一条待办, 界面上一切正常, 只是答案悄悄少了内容
// (见 docs/技术方案.md §11 4.4 的"静默失忆")。纯函数(数组进、数组出)才能直接喂样本断言,
// 而这些函数比任何接口都更值得有测试。

/** 规范化时间戳: 问答路径给 ts, 转写路径给 startMs; 缺失时按 0(而非猜测) */
export const msOf = (it) => Number(it?.ts ?? it?.startMs) || 0;
/** 结束时间: 缺 endMs 时退回起始时间(单条转写本来就极短) */
export const endMsOf = (it) => Number(it?.endMs) || msOf(it);

// 会议用户在中国, 时间一律按北京时间(UTC+8)展示。
// ⚠ 容器基础镜像是 node:22-alpine, 未设 TZ 时 Node 的 toLocaleTimeString 按 **UTC** 输出
//    —— 实测 00:37 的转写会被格式化成 "00:37" 而非 "08:37", 问答总结的时间范围/发言
//    时间全错 8 小时(用户看到"00:37:XX 开始"却明明是早上 8 点多)。必须显式指定时区,
//    不能依赖容器/宿主机环境变量。
const CN_TZ = "Asia/Shanghai";
const fmtTime = (ms) =>
  Number(ms) > 0 ? new Date(Number(ms)).toLocaleTimeString("zh-CN", { timeZone: CN_TZ, hour12: false }) : "??:??";
/** 含日期的完整时刻: 会议开始/结束时间是跨天事实, 只给 HH:MM:SS 会被模型当成"今天" */
const fmtDateTime = (v) => {
  const d = v == null ? NaN : new Date(v).getTime();
  return Number.isFinite(d) && d > 0
    ? new Date(d).toLocaleString("zh-CN", { timeZone: CN_TZ, hour12: false }).replace(/\//g, "-")
    : "";
};

/**
 * 拆声纹簇标签。`SpeakerLabel` 的取值形如 **"GS·说话人3"**(见 schema.sql 与 asr-service 的
 * spk_mode=diarize): 前缀**就是采集端注册名**(实测全库 2039 条标签, 前缀与 Speaker 列
 * 不一致的有 0 条), 后半是 asr-service 在这一路音频里在线聚类的序号。
 *
 * 它不是人名, 也没有"簇 → 姓名"的映射 —— 唯一带人名含义的字段 SpkSimOtherName(1:N 最像谁)
 * 目前全库为空。所以任何把 SpeakerLabel 当"声纹认出的这个人"来断言的话都是假话。
 *
 * @returns {{channel:string, cluster:string}} 无间隔号时 cluster 为空串
 */
export function splitSpeakerLabel(label) {
  const s = String(label ?? "").trim();
  if (!s) return { channel: "", cluster: "" };
  const i = s.lastIndexOf("·");
  if (i <= 0 || i === s.length - 1) return { channel: s, cluster: "" };
  return { channel: s.slice(0, i), cluster: s.slice(i + 1) };
}

/**
 * 一条转写渲染成模型看到的一行。问答与抽取共用, 保证两处时间格式的口径一致。
 *
 * 名字位**只放采集端注册名**, 不再像从前那样让 speakerLabel 抢先: 那样模型读到的"说话人"
 * 是 "GS·说话人3" 这种串, 而它一定会当成一个人名写进纪要并据此归因观点 —— 那正是"把别人的
 * 话硬安到某个名字头上"。簇号是有用的事实(同一路上声纹听出了不同的人), 所以照实带上,
 * 但以"（声纹：说话人N）"的形式标注它的来源与性质, 而不是冒充姓名。
 */
export function formatLine(item) {
  const t = fmtTime(msOf(item));
  const { channel, cluster } = splitSpeakerLabel(item?.speakerLabel);
  const base = String(item?.speaker || item?.sender || channel || "");
  const who = `${base || "unknown"}${cluster ? `（声纹：${cluster}）` : ""}`;
  return `[${t}] ${who}：${String(item?.text ?? "")}`;
}

/** 时间间隙超过这个值就断开轮次(两个人隔十分钟各说一句, 不是一轮发言) */
const TURN_GAP_MS = Number(process.env.LLM_TURN_GAP_MS ?? 120_000);

/**
 * 把转写切成若干块, 每块字符数不超过 maxChars, **且切点只落在"说话人轮次"之间**。
 *
 * 为什么不按字符数硬切: 长会议做 map-reduce 时, 一个块 = 一次独立的 LLM 调用。若切点
 * 落在半句话中间(通常是长句被 ASR 断成的两条), 两边的摘要会各自脑补出一段完整语义,
 * 合并后就是自相矛盾的纪要。按轮次切则每块都是"若干段完整的发言"。
 *
 * 轮次 = 同一说话人连续若干条、且相邻两条间隔小于 TURN_GAP_MS。
 * 极端情况(一个人连说超过 maxChars)才退化为按条切, 单条仍超长则硬切 —— 切不动总比丢内容好。
 *
 * @param {Array<{text:string, speaker?:string, ts?:number, startMs?:number, endMs?:number}>} items
 * @returns {Array<{text:string, count:number, fromMs:number, toMs:number}>} 保持原顺序
 */
export function buildChunks(items, { maxChars = 40_000, gapMs = TURN_GAP_MS } = {}) {
  const list = (Array.isArray(items) ? items : []).filter((it) => String(it?.text ?? "").trim());
  if (!list.length) return [];

  // 1) 归并轮次
  const turns = [];
  for (const it of list) {
    // 这里的身份**刻意与 formatLine 不同**: 分组要的是"最细的可用信号"(声纹簇), 因为同一
    // 采集端连说两句若被声纹判成两个人, 并成一轮就会让切块把两个声音的话混成一段。
    // 而渲染出来的名字必须是采集端注册名(见 formatLine), 不能拿簇号冒充人名。
    // 两者不一致不是 bug, 是"分组键"与"署名"各自的口径。
    const who = it?.speakerLabel || it?.speaker || it?.sender || "unknown";
    const prev = turns[turns.length - 1];
    if (prev && prev.who === who && msOf(it) - prev.lastEnd < gapMs) {
      prev.items.push(it);
      prev.lastEnd = endMsOf(it);
      continue;
    }
    turns.push({ who, items: [it], lastEnd: endMsOf(it) });
  }

  // 2) 轮次装进块。push 一个"条目数组"即封一块, 保证起止时间/Id 区间与正文永远同源
  const chunks = [];
  const emit = (its) => {
    if (!its.length) return;
    chunks.push({
      text: its.map(formatLine).join("\n"),
      count: its.length,
      fromMs: msOf(its[0]),
      toMs: endMsOf(its[its.length - 1]),
      // Id 区间: 抽取成功后要把转写游标推进到 toId(见 index.js 的 /internal/summarize)。
      // 必须与正文同源 —— 若另算一次, "摘了 120 条却把游标推到 130"就会静默漏掉 10 条。
      fromId: Number(its[0].id) || null,
      toId: Number(its[its.length - 1].id) || null,
    });
  };
  const cost = (it) => formatLine(it).length + 1;

  let buf = [];
  let size = 0;
  const seal = () => {
    emit(buf);
    buf = [];
    size = 0;
  };
  for (const turn of turns) {
    const turnSize = turn.items.reduce((n, it) => n + cost(it), 0);
    // 单个轮次就超预算: 这一轮逐条装满即封块, 不再讲轮次完整性 —— 此时已没有
    // "更好的切点"可选, 而把块撑大或丢内容是二选一, 丢内容更糟。
    if (turnSize > maxChars) {
      seal();
      for (const it of turn.items) {
        if (size + cost(it) > maxChars) seal();
        buf.push(it);
        size += cost(it);
      }
      seal();
      continue;
    }
    if (size + turnSize > maxChars) seal();
    buf.push(...turn.items);
    size += turnSize;
  }
  seal();
  return chunks;
}

/** 抽取任务系统提示词; index.js 会在其后拼接术语表(与问答同一份词表) */
export const EXTRACT_SYSTEM_PROMPT = `你是会议纪要抽取器。输入是一场会议的转写片段，只输出一个 JSON 对象，不要输出其它文字，也不要用 Markdown 代码块包裹。

JSON 结构：
{
  "summary": "这一段讨论的摘要，150-300 字，纯文本",
  "decisions": [ { "text": "已达成的决定", "owner": "负责人，没有就省略该字段" } ],
  "todos": [ { "text": "需要跟进的任务", "owner": "负责人，没有就省略该字段" } ]
}

要求：
1. summary 只写这段转写里实际讨论的内容：议题、关键分歧、结论。不复述原话，不写"讨论热烈"这类无信息量的话。
2. decisions 只收**已经达成**的决定（有明确结论、选型、时间点或分工）。正在讨论、待定、"再看看"一律不算——宁可漏收，也不能把没定的事写成定了。
3. todos 只收**动作明确**的待办，一条一件事，动词开头，不超过 40 字，能确定负责人就带上。
4. 转写来自实时语音识别：断句破碎、口语化、有同音错字。请容忍这些噪声从中提炼；但绝不允许编造转写里没有的人名、数字、日期。
5. 输入可能只是整场会议的一个片段。不要因为"看不到前因后果"就拒绝抽取，也不要替它补写上下文。
6. 没有可抽取的决议或待办时，对应数组返回 []。`;

/**
 * 抽取用的 user prompt。
 * @param {string} chunkText buildChunks 产出一块的正文
 * @param {string} [timeRange] 该块的时间范围(给人看的标注, 让模型知道自己在处理片段)
 */
export function buildExtractUserPrompt(chunkText, timeRange = "") {
  return [
    timeRange ? `以下是 ${timeRange} 期间的会议转写：\n` : "以下是会议转写：\n",
    chunkText,
    "\n请按要求只输出 JSON 对象。",
  ].join("\n");
}

/** 单轮抽取最多采纳多少条决议/待办: 模型偶尔会"热情发作"刷几十条, 上限是止损而非裁剪 */
const MAX_ITEMS = 30;

function normItems(raw) {
  const out = [];
  for (const it of Array.isArray(raw) ? raw : []) {
    const text = typeof it?.text === "string" ? it.text.trim() : "";
    if (!text) continue;
    const owner = typeof it?.owner === "string" && it.owner.trim() ? it.owner.trim() : undefined;
    out.push(owner ? { text, owner } : { text });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

/**
 * 解析模型返回的抽取结果。
 *
 * 只做**格式层**容错(去掉模型无视指令加的 ```json 围栏、前后多余的解释文字),
 * 绝不做"解析失败就把整段文本当成一条待办"这种降级 —— 那等于把散文写进待办表,
 * 用户看到的是脏数据而非"这轮失败了"。解析失败时返回 ok:false, 调用方**不推进游标**,
 * 下一轮会连这段一起重摘, 失败自愈。
 */
export function parseExtraction(text) {
  const raw = String(text ?? "").trim();
  const bad = (msg) => ({ ok: false, error: msg, summary: "", decisions: [], todos: [] });
  if (!raw) return bad("模型未返回内容");

  const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return bad(`返回中未找到 JSON 对象: ${raw.slice(0, 120)}`);

  let obj;
  try {
    obj = JSON.parse(stripped.slice(start, end + 1));
  } catch (e) {
    return bad(`JSON 解析失败: ${e.message}`);
  }
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  if (!summary) return bad("缺少 summary 字段");
  return {
    ok: true,
    summary,
    decisions: normItems(obj.decisions),
    todos: normItems(obj.todos),
  };
}

/** 每轮摘要前的标注行开销(时间范围 + 空行), 见 buildQaContext */
const SUMMARY_LABEL_COST = 40;

/**
 * map-reduce 的 map 步: 把一个片段压缩成要点(不做 JSON, 输出纯文本)。
 *
 * 为什么与抽取任务分两个提示词: 抽取要的是**可入库的结构化条目**, 而 map 步要的是
 * **给人/给下一步读的笔记** —— 后者必须保留"谁主张什么、分歧在哪"这类无法结构化成
 * 决议或待办、却正是「某人观点总结」最需要的信息。共用一个提示词只会让两边都缩水。
 */
export const COMPILE_SYSTEM_PROMPT = `你是会议记录压缩器。输入是一场会议的一个片段，请把它压缩成要点笔记，供后续合成整场总结时使用。

要求：
1. 用中文短句分条列出，不用 Markdown 标题，不写引言和结语。
2. 必须覆盖：讨论了什么议题、达成了什么结论、有哪些未解决的分歧、各发言人的立场（谁说了什么要写清是谁）。
3. 待办与负责人如果片段里有，照原意列出。
4. 保留片段中出现的时间点、数字、指标、人名、术语原词。
5. 总长度控制在 400 字以内。只基于输入内容，不得推断或补写片段里没有的信息。
6. 输入可能只是整场会议的一段，不要为它补写前因后果，也不要写"本片段未涉及"这类元描述。`;

export function buildCompileUserPrompt(chunkText, timeRange = "") {
  return [
    timeRange ? `以下是 ${timeRange} 期间的会议转写：\n` : "以下是会议转写：\n",
    chunkText,
    "\n请输出要点笔记。",
  ].join("\n");
}

/** 秒级时间(与 formatLine 同一口径), 用于给模型标注片段的时间范围 */
export const hhmmss = (ms) => fmtTime(ms);

/**
 * 问答/总结的 user prompt。
 *
 * 关键约束(整套改动的动机): **必须把覆盖范围如实写给模型**。旧写法在截断时只说
 * "仅保留最近 N 条发言", 模型会以为整场就这么多, 于是把两小时的会自信地总结成后半段。
 * 这里显式写出"本场共 N 条 / 摘要覆盖到何时 / 最近原文自何时起", 让模型知道自己看到的
 * 是局部, 从而在结论里带上范围, 而不是假装全知。
 *
 * @param {object} p
 * @param {string} p.question
 * @param {string} [p.speaker] 本轮提问限定的发言人(经 SQL 侧过滤); 空 = 全场
 * @param {string[]} [p.summaryBlocks] 各轮摘要(已含标注行), 时间升序
 * @param {string[]} [p.compiled] map 步压缩出的片段笔记, 时间升序(与 summaryBlocks 二选一)
 * @param {string[]} [p.tail] 最近原文行, 时间升序
 * @param {object} [p.coverage] 覆盖范围说明用的数字; 除 totalSegs/coveredSegs/coveredFromMs/
 *   droppedSummaries 外, 还可带服务端已知的事实(缺省即不渲染对应行):
 *   meetingStartedMs/questionAtMs/participantCount/summarySegs/compiledSegs/tailSegs/
 *   tailFromMs/tailToMs/gapText(未纳入的**中间**时段, 形如 "10:12:03-10:41:55、11:02:10-11:30:00")
 */
export function buildQaUserPrompt({ question, speaker = "", summaryBlocks = [], compiled = [], tail = [], coverage = {} }) {
  const parts = [];
  const total = Number(coverage.totalSegs) || 0;
  const coveredSegs = Number(coverage.coveredSegs) || 0;
  const summarySegs = Number(coverage.summarySegs) || 0;
  const compiledSegs = Number(coverage.compiledSegs) || 0;
  const tailSegs = Number(coverage.tailSegs) || 0;

  // 【会议元信息】: 开始时间/提问时刻/人数是"组装器知道、模型看不到"的事实 —— 摘要与压缩
  // 笔记都是无时间戳的散文, 模型能读到的时间只有原文行首的 HH:MM:SS。不把这些写进来,
  // 总结里的"时间范围"就会从原文尾巴第一行开始(实测 10:01 的会被写成 10:32 开始)、
  // "发言条数"就变成对原文行数的清点(实测 270 条的会被写成"约 60 条")。
  const metaBits = [];
  if (Number(coverage.meetingStartedMs) > 0) metaBits.push(`开始于 ${fmtDateTime(coverage.meetingStartedMs)}`);
  if (Number(coverage.meetingEndedMs) > 0) {
    // 已结束场次的结束时刻是事实; 进行中场次没有它, 模型按提示词退回"最后一条原文时间"
    metaBits.push(`已于 ${fmtDateTime(coverage.meetingEndedMs)} 结束`);
  } else if (Number(coverage.questionAtMs) > 0) {
    metaBits.push(`本次提问发生于 ${fmtDateTime(coverage.questionAtMs)}`);
  }
  if (Number(coverage.participantCount) > 0) metaBits.push(`共 ${Number(coverage.participantCount)} 台设备加入`);
  if (metaBits.length) {
    parts.push(`【会议元信息】(服务端记录的事实，总结中的开始时间、结束时间、参与设备数以此为准) ${metaBits.join("，")}。`);
  }

  if (total > 0 && coveredSegs > 0) {
    // 条数构成如实拆开: 模型据此写"发言条数"，覆盖不全时也不会把尾巴当成整场
    const detail = [];
    if (summarySegs > 0) detail.push(`${summarySegs} 条为更早讨论的压缩摘要`);
    if (compiledSegs > 0) detail.push(`${compiledSegs} 条为更早讨论的分段压缩笔记`);
    if (tailSegs > 0) {
      const range =
        Number(coverage.tailFromMs) > 0 && Number(coverage.tailToMs) > 0
          ? `（${hhmmss(coverage.tailFromMs)} - ${hhmmss(coverage.tailToMs)}）`
          : "";
      detail.push(`${tailSegs} 条为最近的转写原文${range}`);
    }
    // "全部"后面能不能补一句"均为转写原文", 取决于构成里有没有压缩料 —— 那是模型判断
    // "我看到的逐字记录有多少"的依据, 说错了它会把自己压出来的笔记当原文引用。
    const whole = coveredSegs >= total
      ? `（全部${detail.length > 1 ? "，其中部分为压缩记录" : "，均为转写原文"}）`
      : "（未含全部）";
    parts.push(
      `【本场会议转写规模】共 ${total} 条发言；本次输入包含其中 ${coveredSegs} 条${whole}` +
        (detail.length ? `：${detail.join("，")}。` : "。")
    );
  } else {
    parts.push(`【本场会议转写规模】共 ${total || "若干"} 条发言。`);
  }
  // 限定发言人时必须显式说出来: 用户的问题几乎总用代词("她刚才提的方案可行吗"),
  // 指代没有落点就只能靠猜。同时声明材料口径 —— 本分支的原文与压缩笔记都只含这一路的
  // 发言(全场摘要刻意不入上下文: 它没有发言人颗粒度, 混进来只会污染观点归属), 不写清楚,
  // 模型可能因"看不到别人的话"而推断会议没发生过别的讨论。
  //
  // 但"只含 X 本人的发言"这句是假话, 已改掉: 服务端按人过滤的真实口径是
  // `Speaker = X OR Participant = X OR SpeakerLabel = X`(见 sqlServerStore 三处过滤),
  // 而 X 有两种来路 —— ① 采集端注册名: 单路采集多人时, 这一路里别人的话也会一起进来
  //   (实测一场里 "GS" 这一路声纹分出 7 个簇);
  // ② 完整簇标签 "GS·说话人3"(会议内 "/" 选发言人就是走这条): 那是声纹的**聚类结论**,
  //   未经人工确认, 相邻簇可能互相串。
  // 两种都不是"某个人"的保证, 所以按 X 的形态各说各的实话, 让模型自己带着这个保留去答题。
  if (speaker) {
    const { channel, cluster } = splitSpeakerLabel(speaker);
    const 口径 = cluster
      ? `这是声纹在「${channel}」那一路音频里分出的「${cluster}」，属**算法聚类结论**而非人工确认：` +
        `同一个人的话可能被拆进相邻的簇，别的簇的话也不在这里。`
      : `这里的边界是**「${speaker}」这一路麦克风采到的发言**，不等于"${speaker} 亲口说的每一句"：` +
        `一台设备旁围坐多人时，其他人的话同样会进这一路（材料里以（声纹：说话人N）标出的，正是声纹认为不属于同一人的段落）。`;
    parts.push(
      `\n【本次提问限定的发言人口径】${speaker}。用户问题里的"他/她/这位"都指 ${speaker}。` +
        `下面的「压缩记录」（若有）与「转写原文」都只含这一口径的内容，其他人的发言不在本次输入里：` +
        `${口径}` +
        `引用观点时按材料里的署名来，材料分不清是谁的就说分不清，不要替${cluster ? "这一路" : speaker}补齐身份。` +
        `也不要因为材料里只有一路就断言会议只有这一个人在说话。`
    );
  }

  const blocks = [...summaryBlocks, ...compiled];
  if (blocks.length) {
    parts.push(`\n【此前讨论的压缩记录】(按时间顺序，来自更早的转写)：\n${blocks.join("\n\n")}`);
  }
  if (tail.length) {
    parts.push(`\n【最近的转写原文】：\n${tail.join("\n")}`);
  }
  if (coverage.droppedSummaries > 0) {
    parts.push(`\n(注意：更早的 ${coverage.droppedSummaries} 轮讨论因长度限制未纳入。)`);
  }
  // **中间的缺口**与上面的"更早的部分"是两件事, 必须分开说: 前者是采样/压缩失败/取数上限
  // 造成的时间空洞, 而模型拿到的材料读起来仍是一段段连续散文 —— 不说, 它对"会议没讨论过 X"
  // 这类结论毫无保留。少一段内容是质量问题, 把缺口当成"没有内容"是事实问题。
  // (与正文生成降级稿的 gapNotice 同一条立场: 声明由服务端拼, 绝不指望模型自觉写。)
  const gapText = String(coverage.gapText ?? "").trim();
  if (gapText) {
    parts.push(
      `\n(注意：以上内容在时间上**不连续**。以下区间的发言未纳入本次输入：${gapText}。` +
        `这些区间里讨论过什么你完全不知道 —— 禁止推断或补写, 也不要用"会议还讨论了其它议题"` +
        `这类含糊话糊过去; 问题若正落在这段区间上, 请直接说明该时段未纳入本次回答的依据。)`
    );
  }
  if (coverage.coveredFromMs && total > 0 && Number(coverage.coveredSegs) < total) {
    // 措辞用"最早的内容始于", 不用"覆盖自 X 起": 后者在有中间缺口时是一句假话(它承诺了
    // X 之后是连续的), 而那正是这一整套改动要消灭的东西 —— 声明必须与实喂的材料对得上。
    parts.push(
      `\n(注意：本次输入最早的内容始于 ${hhmmss(coverage.coveredFromMs)}，更早的发言不在这里` +
        (gapText ? "，且中间还有上面列出的若干时段缺失。" : "。") +
        `回答涉及全局的问题时，请明确说明结论所依据的范围，不要把上面这些当成整场会议的全部内容。)`
    );
  }
  parts.push(`\n用户的问题：${question || "请生成本次会议的总结。"}`);
  return parts.join("\n");
}

/**
 * 问答上下文预算分配(纯算术, 无 I/O)。
 *
 * 长会议问答的上下文有三类料: ① 已经摘好的滚动摘要 ② 最近若干条原文 ③ 提问。
 * 原文比摘要信息密度高, 所以**先给原文划定上限**(tailRatio), 摘要用剩下的;
 * 原文没用完的预算自动让给摘要(总预算才是硬约束)。摘要装不下时从**最旧**一轮
 * 开始丢弃 —— 最近讨论的内容更可能是问题所指。
 *
 * @param {object} p
 * @param {number[]} p.summaryLens 各轮摘要的字符数, 按时间升序
 * @param {string[]} p.tailLines   最近原文(已格式化), 按时间升序
 * @param {number} p.maxChars      整个 user prompt 的字符预算
 * @param {number} [p.tailRatio]   原文的预算占比上限
 * @returns {{keptSummaries:number, tail:string[], droppedSummaries:number, used:number}}
 *   keptSummaries = 从**末尾**起保留的摘要轮数; tail = 纳入的最近原文行
 */
export function planQaBudget({ summaryLens, tailLines, maxChars, tailRatio = 0.7 }) {
  const lens = Array.isArray(summaryLens) ? summaryLens.map((n) => Math.max(0, Number(n) || 0)) : [];
  const tailBudget = Math.max(1000, Math.floor(Math.max(0, Number(maxChars) || 0) * tailRatio));

  // 原文从后往前装(至少要留下一条, 否则模型只看得到问题、看不到任何转写)
  const tail = [];
  let used = 0;
  for (const line of [...(Array.isArray(tailLines) ? tailLines : [])].reverse()) {
    const text = String(line);
    if (used + text.length + 1 > tailBudget && tail.length) break;
    tail.unshift(text);
    used += text.length + 1;
  }

  // 摘要从新往旧装, 装不下即停(丢弃的是最旧的几轮)
  let kept = 0;
  for (const n of [...lens].reverse()) {
    const cost = n + SUMMARY_LABEL_COST;
    if (used + cost > maxChars && kept) break;
    used += cost;
    kept += 1;
  }
  // 只回条数: 调用方拿 items.slice(-kept) 即可, 不必在这里搬动摘要正文
  return { keptSummaries: kept, tail, droppedSummaries: lens.length - kept, used };
}

/** 把"未被采纳"的连续块聚成区间; pickChunks 与 coverageGaps 共用, 免得两套口径漂开。
 *  isChosen(块, 下标) 由调用方决定按什么认块: 前者按下标(计划采样), 后者按对象身份(实取)。 */
function runsOfExcluded(list, isChosen) {
  const gaps = [];
  let run = null;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (isChosen(c, i)) {
      if (run) { gaps.push(run); run = null; }
      continue;
    }
    if (!run) run = { fromMs: Number(c.fromMs) || 0, toMs: Number(c.toMs) || 0, count: Number(c.count) || 0 };
    else { run.toMs = Number(c.toMs) || run.toMs; run.count += Number(c.count) || 0; }
  }
  if (run) gaps.push(run);
  return gaps;
}

/**
 * 降级档(map 压缩)**实际敢开几块**: 由剩余墙钟与单块耗时反推, 而不是照抄块数上限。
 *
 * 为什么块数上限不够用: MINUTE_GEN_DEGRADE_COMPILES(24) 是"愿意为一篇标注了覆盖不全的稿子
 * 等多久"的价值判断, 它不知道网关今天有多慢。而 callLlmRaw 内部还带一轮重试 —— 单块从十几秒
 * 变成一分多钟是常事。按固定 24 块跑的真实下场是跑到中途被 MINUTE_GEN_DEADLINE_MS 掐死,
 * 那一掐是整次生成失败: 前面十几块的笔记白压缩, 读者连那六成内容都拿不到。**主动少压几块并
 * 把缺口写进声明, 永远优于什么都不出。**
 *
 * availableMs 必须是"距刹车线"而不是"距硬截止": 调用方要先扣掉留给 reduce(整篇正文那一次
 * 调用)与回写的余量。不扣的症状是笔记全压齐了、正文生成却被自己的截止掐死。
 *
 * 下限取 1 而不是 0: 时间不够到一块都跑不完时, 交出一份零笔记的稿子比判失败更坏(gapNotice
 * 会写成"只依据 0 段生成"), 所以这种情况由调用方按"一块都没压出来"另行判失败。
 *
 * @param {object} p
 * @param {number} p.availableMs 距刹车线还剩多少毫秒(可负, 按 0 处理)
 * @param {number} p.etaMs 单块压缩的经验耗时(毫秒, 已被实测均值抬高过)
 * @param {number} p.max 块数上限(MINUTE_GEN_DEGRADE_COMPILES)
 * @returns {number} 本次计划采纳的块数(>=1)
 */
export function compileCapByBudget({ availableMs, etaMs, max }) {
  const avail = Math.max(0, Math.floor(Number(availableMs) || 0));
  const per = Math.max(1, Math.floor(Number(etaMs) || 1));
  const cap = Math.floor(avail / per);
  return Math.max(1, Math.min(Math.max(1, Math.floor(Number(max) || 0)), cap));
}

/**
 * 单块耗时的下一次估计: **只上调不下调**, 配置值在这里是托底而非上限。
 *
 * 一次特别快的调用多半赶上的是短块(或模型提前收尾), 拿它当均值会把后面的长块乐观地排进来,
 * 于是这一整个函数要防的那次"被 deadline 掐死"又被请回来了。
 *
 * @param {number} p.floorMs 配置的经验值(下限)
 * @param {number} p.spentSum 已压完各块的耗时之和
 * @param {number} p.done 已压完的块数(0 时直接回 floorMs, 不除零)
 * @returns {number}
 */
export function nextCompileEta({ floorMs, spentSum, done }) {
  const floor = Math.max(1, Math.floor(Number(floorMs) || 1));
  const n = Math.max(0, Math.floor(Number(done) || 0));
  if (!n) return floor;
  return Math.max(floor, Math.round((Number(spentSum) || 0) / n));
}

/**
 * 块数超过上限时, 从 chunks 里最多取 max 块 —— **时间上均匀分布且首尾必取**。
 *
 * 为什么不取"前 max 块": 那是最省事的写法, 但它产出的东西长得像完整稿 —— 后半段整段
 * 消失, 而正文里没有任何一处提到这件事。正是这套逻辑一开始要消灭的"静默失忆"。
 * 均匀采样把缺口摊开在中间,gaps 又能聚合成人话的一句「某某时段未纳入」, 读的人一眼看得出
 * 这份稿子偏在哪。首尾必取是因为一场会的结论与分工几乎总落在尾声, 开头则定了议题。
 *
 * max 大于等于块数时原样返回且 gaps 为空 —— 调用方因此可以无脑走这一条路径,
 * "全覆盖"与"降级"在代码里是同一个函数的两个结果, 不存在第二套分支会漂开。
 *
 * ⚠ 这里的 gaps 描述的是"**计划**取 max 块"。计划跑不完时(降级档被墙钟中途刹车)必须改用
 * coverageGaps 按实取块重算, 否则缺口声明会与真正喂给模型的笔记对不上。
 *
 * @param {Array<{text:string,count:number,fromMs:number,toMs:number}>} chunks buildChunks 的产物
 * @param {number} max 最多采纳几块
 * @returns {{picked:Array, gaps:Array<{fromMs:number,toMs:number,count:number}>,
 *   pickedSegs:number, totalSegs:number}} gaps = 未被任何 picked 块覆盖的**连续**块区间
 */
export function pickChunks(chunks, max) {
  const list = Array.isArray(chunks) ? chunks.filter((c) => String(c?.text ?? "").trim()) : [];
  const cap = Math.max(1, Math.trunc(Number(max) || 0));
  const totalSegs = list.reduce((n, c) => n + (Number(c?.count) || 0), 0);
  const segsOf = (arr) => arr.reduce((n, c) => n + (Number(c?.count) || 0), 0);
  if (list.length <= cap) return { picked: list, gaps: [], pickedSegs: totalSegs, totalSegs };

  // cap===1 时那条等比公式会除以 0, 单独退化成"只取开头一块"
  const chosen = new Set(
    cap === 1 ? [0] : Array.from({ length: cap }, (_, i) => Math.round((i * (list.length - 1)) / (cap - 1)))
  );
  const picked = [...chosen].sort((a, b) => a - b).map((i) => list[i]);

  return { picked, gaps: runsOfExcluded(list, (_c, i) => chosen.has(i)), pickedSegs: segsOf(picked), totalSegs };
}

/**
 * 已知"**实际**采纳了哪几块"时反推缺口区间。
 *
 * 为什么 pickChunks 带的 gaps 不够用: 那一句描述的是"**计划**取哪几块"。而串行压缩跑到中途
 * 会因为墙钟不够而主动刹车(见 compileMinuteInput 的 L2), 此时真正有笔记的只是 picked 的
 * 一个前缀 —— 沿用计划里的 gaps 会漏掉"计划内却没来得及跑"的那几块, 于是正文首段声明的
 * 区间与实际喂给模型的笔记对不上: 用过的没说、说了的没用。后者比缺口本身更糟, 因为它让
 * 那份声明从"如实"变成"误导"。
 *
 * 按**对象身份**认块, 所以调用方要把 picked 里那同一批对象交回来(它们本就是 buildChunks
 * 的产物, 中途别 map/序列化)。空正文的块与 pickChunks 同样先滤掉, 再计入缺口。
 *
 * @param {Array} chunks 全量块(buildChunks 的产物)
 * @param {Array} picked 实际压缩过的块(必须取自 chunks)
 * @returns {Array<{fromMs:number,toMs:number,count:number}>}
 */
export function coverageGaps(chunks, picked) {
  const list = (Array.isArray(chunks) ? chunks : []).filter((c) => String(c?.text ?? "").trim());
  const taken = new Set(Array.isArray(picked) ? picked : []);
  return runsOfExcluded(list, (c) => taken.has(c));
}

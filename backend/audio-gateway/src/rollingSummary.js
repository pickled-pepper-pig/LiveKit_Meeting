// 会中滚动摘要的**触发器**(摘要内容由 token-service 生成, 见其 /internal/summarize)
//
// 为什么触发器在 audio-gateway: 这里知道"会议此刻正在这台进程上进行"——roomALinks
// 与转写落库回调都在本地, 不需要为了回答"要不要摘一轮"而去问数据库或维护一个
// "哪些会议在跑"的视图(那种视图一旦要处理进程重启就再也写不对了)。
//
// 为什么抽取动作在 token-service: 只有它持有 LLM 配置。gateway 保持"不碰 LLM"的
// 现状, 也就继续不需要 OUTBOUND_ALLOWED 那套 egress 白名单 —— 出网面维持在一处。
//
// 本模块负责四件事: 判断该不该摘、防止并发/重复摘同一段、把结果落库、以及**散会之后
// 替失败的轮次再想办法**(scanOnce —— 前三件都只在"会正在开"时才有机会发生)。
// 摘要正文与纪要项都经 token-service 回传给 transcriptStore 落库, 本模块不留状态
// (补偿扫描的退避计数是唯一例外, 且它丢了也不要紧: 游标本身在库里)。

/**
 * @param {object} opts
 * @param {{getRollingSummary:Function,countSegmentsAfter:Function,listSegmentsAfter:Function,appendRollingSummary:Function}} opts.store
 * @param {string} opts.tokenServiceHttp token-service 基址; 留空 = 整个功能关闭
 * @param {string} [opts.internalToken]
 * @param {number} [opts.everySec] 未覆盖转写的**时间跨度**满多少秒摘一轮(主口径; 0 或负数 = 关闭摘要)
 * @param {number} [opts.everySegs] 未覆盖**条数**的硬兜底(成本上限, 时长未到也可能先触发; 0 = 不设兜底)
 * @param {number} [opts.checkStride] 粗筛步长(纯内存, 决定"多久问一次库")
 * @param {number} [opts.timeoutMs] 单次抽取超时(LLM 生成整段摘要, 需要比内部调用宽松)
 * @param {number} [opts.scanLimit] 补偿扫描每轮最多看几场
 * @param {number} [opts.scanConcurrency] 补偿扫描同时在飞几轮(摘要很重, 默认串行)
 * @param {number} [opts.scanOlderThanSec] 散会多久以后才补偿(刚散会的让给 flushMeeting)
 * @param {number} [opts.minLagSegs] 欠多少条才值得补一轮
 * @param {number} [opts.withinDays] 只碰最近几天的会(防进程一起来为陈年会议烧 LLM)
 * @param {number} [opts.maxAttempts] 同一场连败几次就熔断
 * @param {number} [opts.capReleaseMs] 熔断多久后自动再试一次(没有人工入口, 不能永久封)
 * @param {(room:string)=>boolean} [opts.isRoomActive] 该房间此刻是否正在本进程开会
 */
export function createRollingSummary({
  store,
  tokenServiceHttp = "",
  internalToken = "",
  everySec = 1200,
  everySegs = 600,
  checkStride = 50,
  timeoutMs = 120_000,
  scanLimit = 10,
  scanConcurrency = 1,
  scanOlderThanSec = 300,
  minLagSegs = 50,
  withinDays = 7,
  maxAttempts = 3,
  capReleaseMs = 24 * 3600_000,
  isRoomActive = () => false,
}) {
  const enabled = !!tokenServiceHttp && everySec > 0;

  // 每场同一时刻最多一轮在飞。没有这道闸: 一条转写的落库回调是 fire-and-forget,
  // 摘要一轮要跑几十秒, 期间新转写还会进来若干条, 于是同一区间会被并发摘好几次 ——
  // 既白花 token, 又会把同一批决议/待办抽 N 遍。
  const inflight = new Set();
  // 粗筛: 距上次"问库"过了多少条。用转写 Id 的差值近似(同场内 Id 连续, 差值即条数;
  // 换场时 Id 跳变会让粗筛提前通过, 由随后的精确计数纠正, 无害)。
  const lastCheckAt = new Map();
  // 补偿扫描的退避: meetingId -> {n, nextAt}。只在扫描路径里用, 实时路径不写它 ——
  // 会中每 everySec 秒本来就会再撞一次, 给它加退避只会让摘要更落后于字幕。
  const attempts = new Map();
  // 熔断表: meetingId -> 熔断时刻。**到期自动解除**(见 capReleaseMs): 摘要这件事没有
  // 任何人工入口(页面上没有"重新摘要"按钮), 永久封等于"这场会的早期内容从此不可恢复",
  // 而失败多半来自 LLM 网关抖动, 几小时后重跑就是好的。代价是一天最多再试 maxAttempts 轮。
  const capped = new Map();

  const stats = {
    fired: 0, ok: 0, failed: 0, busy: 0, lastAt: 0, lastError: "", lastMeetingId: null,
    // 补偿扫描的四个数: 只报"发生过什么", 不代表当前健康度(当前欠账看 lagMax/cappedNow)
    scans: 0, compensated: 0, deferred: 0, waiting: 0, lagMax: 0, cappedNow: 0,
  };

  async function runRound(meetingId, room, fromSegId) {
    stats.fired += 1;
    stats.lastAt = Date.now();
    stats.lastMeetingId = meetingId;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${tokenServiceHttp}/internal/summarize`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          ...(internalToken ? { "x-internal-token": internalToken } : {}),
        },
        body: JSON.stringify({ meetingId, room, fromSegId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { status: res.status });
      stats.ok += 1;
      stats.lastError = "";
      console.log(
        `[rolling-summary] #${meetingId} ${room}: 覆盖至 seg ${data.coveredToSegId}` +
          `(本轮 ${data.segCount} 条)｜新增决议 ${data.decisionsAdded}、待办 ${data.todosAdded}` +
          (data.decisionsSkipped + data.todosSkipped ? `｜去重跳过 ${data.decisionsSkipped + data.todosSkipped}` : "")
      );
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 该不该摘一轮: **时长优先, 条数兜底**。
   *
   * 为什么不再按条数: 转写的"一段"多长由 ASR 的攒段策略决定, 不是会议的性质决定的 ——
   * 攒段口径一改(SenseVoice 从 15s 硬切改成按句间静音落刀), 同样一场会的段数就翻倍以上,
   * 于是"每 150 条一轮"会悄悄变成"每 12 分钟一轮", 而会议本身没有任何变化。时长量的是
   * 墙上毫秒(StartMs), 与段长无关, 摘要节奏因此稳定。
   * everySegs 退为**成本硬兜底**: 单位时间的段数异常高(满屏"嗯""对")时它也拦一道。
   *
   * 跨度 = "游标后第一条未覆盖转写的 StartMs" 到此刻。取不到时间戳(store 不支持
   * listSegmentsAfter、或该场没有链路A 时间)时退回按条数判定, 与改动前逐字同行为。
   */
  async function reachedCadence(meetingId, covered, pending) {
    if (everySegs > 0 && pending >= everySegs) return true;
    if (typeof store.listSegmentsAfter !== "function") return pending >= everySegs;
    const first = await store.listSegmentsAfter(meetingId, covered, 1);
    const fromMs = Number(Array.isArray(first) ? first[0]?.startMs : NaN);
    if (!Number.isFinite(fromMs) || fromMs <= 0) return pending >= everySegs;
    return Date.now() - fromMs >= everySec * 1000;
  }

  /**
   * 一条转写落库后调用。全程吞异常: 摘要失败绝不能反过来影响字幕链路
   * (调用点本身就在 transcript 的 fire-and-forget 回调里)。
   * @param {{id:number,meetingId:number,room:string}} row appendSegment 的返回
   * @param {boolean} [force] 会议收尾时置真: 不足一个阈值也把剩下的摘掉
   */
  async function maybeFire(row, force = false) {
    if (!enabled || !row) return;
    const meetingId = Number(row.meetingId);
    const segId = Number(row.id);
    if (!Number.isFinite(meetingId) || !Number.isFinite(segId) || segId < 0) return;
    if (inflight.has(meetingId)) { stats.busy += 1; return; }

    // 粗筛放在问库之前: 转写是每条一个回调, 每条都去查库纯属浪费(一轮是 everySec 秒的
    // 话, 问一次库的间隔本就该以分钟计)。步长按条数取, 它只决定"多久问一次", 不决定
    // "何时触发", 所以段长变短时问库会变勤, 而触发点最多比 everySec 晚一个步长的时间。
    if (!force) {
      const last = lastCheckAt.get(meetingId);
      if (last != null && segId - last < checkStride) return;
      lastCheckAt.set(meetingId, segId);
    }

    try {
      const view = await store.getRollingSummary(meetingId);
      if (!view) return;
      const covered = view.coveredToSegId;
      const pending = await store.countSegmentsAfter(meetingId, covered);
      // 为什么不能用 segId - covered 当"新增条数": TranscriptionSegment.Id 是跨会议
      // 共享的 IDENTITY, 一个房间开新场时 Id 会跳过别的会议的号段, 差值远大于本场条数。
      if (pending <= 0) return;
      if (!force && !(await reachedCadence(meetingId, covered, pending))) return;
      inflight.add(meetingId);
      try {
        await runRound(meetingId, row.room, covered);
        // 实时路径成功也要清退避: 一场会可能先由补偿扫描连着失败两次, 之后在会中摘成功了,
        // 留着计数会让下一轮的补偿扫描把这场(若又出现欠账)误判成"已经快熔断了"。
        attempts.delete(meetingId);
      } catch (e) {
        stats.failed += 1;
        stats.lastError = e.message;
        // 不打 meetingId 以外的上下文: 摘要内容可能含会议正文, 日志会离开本容器
        console.error(`[rolling-summary] #${meetingId} 抽取失败(游标仍停在 ${covered}, 会中下一轮或散会后由补偿扫描重试): ${e.message}`);
      } finally {
        inflight.delete(meetingId);
      }
    } catch (e) {
      console.error(`[rolling-summary] 判定失败(忽略): ${e.message}`);
    }
  }

  /**
   * 会议收尾时把"不足一个周期的尾巴"也摘掉。
   *
   * 不做这一步的话, 每场会议最后那不满 everySec 秒的段落永远进不了摘要 —— 而那往往正是会议
   * 尾声敲定决议和分工的段落, 是纪要里最值钱的部分。
   *
   * 这里**只尽力一次**, 失败不在这条路径上重试(收尾回调里挂定时器是最难查的一种写法)。
   * 兜底交给 scanOnce: 散会 scanOlderThanSec 秒后, 欠账会被补偿扫描捞回来。
   *
   * @param {string} room
   */
  async function flushMeeting(room) {
    if (!enabled) return;
    try {
      const m = await store.getMeeting?.(room);
      if (!m?.id) return;
      // id 只是占位: force 分支不看它(粗筛被跳过, 判定改用精确计数)
      await maybeFire({ id: Number.MAX_SAFE_INTEGER, meetingId: Number(m.id), room }, true);
    } catch (e) {
      console.error(`[rolling-summary] 收尾摘要失败 room=${room}: ${e.message}`);
    }
  }

  /**
   * 补偿扫描: 把"已结束但摘要还欠着"的场次捞回来重摘。
   *
   * 为什么必须有这一条路: 实时触发只挂在"新转写落库"上, 而会一散这个动作就永远停了。
   * 于是最后那轮摘要要是失败(LLM 抖、网关 429、进程正好重启), 游标就卡在那里没人再碰,
   * 症状却出现在别处 —— 问答会**安静地**退化成"只有滚动摘要 + 最近一段尾巴": 答案照样给,
   * 措辞照样自信, 只是早半场会的讨论再也不在里面。这是全套长会逻辑里最难被发现的一种失败。
   *
   * 只处理已结束的场次(判据在 store.listMeetingsPendingSummary 的 SQL 里, 含四道省钱护栏):
   * 进行中的会由实时路径负责, 两条路按 m.Status 划界, 因此不会并发摘同一区间、也不会插出
   * 重叠轮次。退避与熔断都是内存态, 重启即清零 —— 刻意不为此加表: 游标在库里, 重启后最坏
   * 是同一区间多摘一轮(决议/待办按 TextKey 去重兜住), 而换来的是"抖了一晚, 早上自动补完"。
   *
   * @param {string} [trigger] 仅用于日志
   * @returns {Promise<Set<number>>} **本轮真的补摘成功**的场次 id。调用方(正文兜底扫描)
   *   据此把这几场的正文生成推迟一轮, 好让新摘要能进素材。刻意不含"失败/熔断/退避中"的场:
   *   那些情况下继续生成正文只是素材粗一点, 而一直推迟下去就是这篇纪要永远出不来。
   */
  async function scanOnce(trigger = "timer") {
    const refreshed = new Set();
    if (!enabled || typeof store.listMeetingsPendingSummary !== "function") return refreshed;
    stats.scans += 1;
    let rows = null;
    try {
      rows = await store.listMeetingsPendingSummary({ limit: scanLimit, olderThanSec: scanOlderThanSec, minLag: minLagSegs, withinDays });
    } catch (e) {
      console.error(`[rolling-summary] ${trigger} 补偿扫描查询失败(跳过本轮): ${e.message}`);
      return refreshed;
    }
    if (!rows) return refreshed; // 库不可用时 store 回 null: 安静跳过, 不当成失败刷计数

    const now = Date.now();
    stats.lagMax = rows.reduce((mx, r) => Math.max(mx, Number(r.pending) || 0), 0);
    // 清掉库里已无欠账的计数与墓碑。两条路径都留不得: attempts 留着会把这场将来偶发的
    // 一次失败算成"第 N 次"而提前熔断; capped 留着就是永久封。
    const lagging = new Set(rows.map((r) => Number(r.meetingId)));
    for (const [id, a] of attempts) if (!lagging.has(id) && now >= a.nextAt) attempts.delete(id);
    for (const [id, at] of capped) {
      if (!lagging.has(id) || now - at >= capReleaseMs) capped.delete(id);
    }
    stats.cappedNow = capped.size;
    if (!rows.length) return refreshed;

    let slots = Math.max(1, scanConcurrency);
    let ran = 0;
    for (const r of rows) {
      const meetingId = Number(r.meetingId);
      if (!Number.isFinite(meetingId) || meetingId <= 0) continue;
      if (isRoomActive(r.room)) continue; // 本进程正在开这个房间: 交给实时路径, 它看得见游标
      if (inflight.has(meetingId)) { stats.busy += 1; continue; }
      if (capped.has(meetingId)) continue; // 到期解除在扫描开始时统一做, 这里只读
      const a = attempts.get(meetingId);
      if (a && now < a.nextAt) { stats.waiting += 1; continue; }
      if (slots <= 0) { stats.deferred += 1; continue; }
      slots -= 1;
      ran += 1;
      inflight.add(meetingId);
      try {
        await runRound(meetingId, r.room, Number(r.coveredToSegId) || 0);
        attempts.delete(meetingId);
        stats.compensated += 1;
        refreshed.add(meetingId);
        console.log(`[rolling-summary] ${trigger} 补偿成功 #${meetingId} ${r.room}(原欠 ${r.pending} 条)`);
      } catch (e) {
        stats.failed += 1;
        stats.lastError = e.message;
        const n = (a?.n ?? 0) + 1;
        // 指数退避 5m → 10m → 20m…封顶 45min: 扫描周期是 5 分钟, 没有退避就等于对着一台
        // 正在抖的 LLM 网关每 5 分钟撞一次, 连续几天, 还把日志刷满。
        attempts.set(meetingId, { n, nextAt: Date.now() + Math.min(45 * 60_000, 5 * 60_000 * 2 ** (n - 1)) });
        console.error(`[rolling-summary] ${trigger} 补偿失败 #${meetingId} ${r.room}(第 ${n}/${maxAttempts} 次): ${e.message}`);
        if (n >= maxAttempts) {
          capped.set(meetingId, Date.now());
          attempts.delete(meetingId);
          console.error(
            `[rolling-summary] #${meetingId} ${r.room} 摘要连续失败 ${n} 轮, 暂停补偿` +
              `(游标停在 ${r.coveredToSegId}, 该场问答只剩滚动摘要 + 最近尾巴; ${Math.round(capReleaseMs / 3600_000)}h 后自动再试)`
          );
        }
      } finally {
        inflight.delete(meetingId);
      }
    }
    if (ran) console.log(`[rolling-summary] ${trigger} 补偿扫描: 欠账 ${rows.length} 场(最多欠 ${stats.lagMax} 条), 本轮尝试 ${ran} 轮`);
    return refreshed;
  }

  return {
    enabled,
    maybeFire,
    flushMeeting,
    scanOnce,
    stats,
    everySec,
    everySegs,
    checkStride,
    // 补偿扫描的几个额度: 只为启动日志与 /metrics 能如实说出"现在配成了什么"而暴露 ——
    // 这个功能平时一言不发, 出问题时唯一能核对的就是这几个数, 不该靠翻环境变量猜。
    scanLimit,
    scanConcurrency,
    scanOlderThanSec,
    minLagSegs,
    withinDays,
    maxAttempts,
  };
}

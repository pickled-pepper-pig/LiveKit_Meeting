// 会中滚动摘要的**触发器**(摘要内容由 token-service 生成, 见其 /internal/summarize)
//
// 为什么触发器在 audio-gateway: 这里知道"会议此刻正在这台进程上进行"——roomALinks
// 与转写落库回调都在本地, 不需要为了回答"要不要摘一轮"而去问数据库或维护一个
// "哪些会议在跑"的视图(那种视图一旦要处理进程重启就再也写不对了)。
//
// 为什么抽取动作在 token-service: 只有它持有 LLM 配置。gateway 保持"不碰 LLM"的
// 现状, 也就继续不需要 OUTBOUND_ALLOWED 那套 egress 白名单 —— 出网面维持在一处。
//
// 本模块只负责三件事: 判断该不该摘、防止并发/重复摘同一段、把结果落库。
// 摘要正文与纪要项都经 token-service 回传给 transcriptStore 落库, 本模块不留状态。

/**
 * @param {object} opts
 * @param {{getRollingSummary:Function,countSegmentsAfter:Function,appendRollingSummary:Function}} opts.store
 * @param {string} opts.tokenServiceHttp token-service 基址; 留空 = 整个功能关闭
 * @param {string} [opts.internalToken]
 * @param {number} opts.everySegs 每多少条转写摘一轮
 * @param {number} [opts.checkStride] 粗筛步长(纯内存, 决定"多久问一次库")
 * @param {number} [opts.timeoutMs] 单次抽取超时(LLM 生成整段摘要, 需要比内部调用宽松)
 */
export function createRollingSummary({
  store,
  tokenServiceHttp = "",
  internalToken = "",
  everySegs = 150,
  checkStride = 50,
  timeoutMs = 120_000,
}) {
  const enabled = !!tokenServiceHttp && everySegs > 0;

  // 每场同一时刻最多一轮在飞。没有这道闸: 一条转写的落库回调是 fire-and-forget,
  // 摘要一轮要跑几十秒, 期间新转写还会进来若干条, 于是同一区间会被并发摘好几次 ——
  // 既白花 token, 又会把同一批决议/待办抽 N 遍。
  const inflight = new Set();
  // 粗筛: 距上次"问库"过了多少条。用转写 Id 的差值近似(同场内 Id 连续, 差值即条数;
  // 换场时 Id 跳变会让粗筛提前通过, 由随后的精确计数纠正, 无害)。
  const lastCheckAt = new Map();

  const stats = { fired: 0, ok: 0, failed: 0, busy: 0, lastAt: 0, lastError: "", lastMeetingId: null };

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

    // 粗筛放在问库之前: 转写是每条一个回调, 每条都去查库纯属浪费(阈值是 150 条一轮,
    // 犯不着每 2 秒问一次)。步长取阈值的约 1/3, 让实际触发点最多比 everySegs 晚一个步长。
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
      if (!force && pending < everySegs) return;
      inflight.add(meetingId);
      try {
        await runRound(meetingId, row.room, covered);
      } catch (e) {
        stats.failed += 1;
        stats.lastError = e.message;
        // 不打 meetingId 以外的上下文: 摘要内容可能含会议正文, 日志会离开本容器
        console.error(`[rolling-summary] #${meetingId} 抽取失败(游标仍停在 ${covered}, 下轮重试): ${e.message}`);
      } finally {
        inflight.delete(meetingId);
      }
    } catch (e) {
      console.error(`[rolling-summary] 判定失败(忽略): ${e.message}`);
    }
  }

  /**
   * 会议收尾时把"不足一个阈值的尾巴"也摘掉。
   *
   * 不做这一步的话, 每场会议的最后 <everySegs 条永远进不了摘要 —— 而那往往正是会议
   * 尾声敲定决议和分工的段落, 是纪要里最值钱的部分。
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

  return { enabled, maybeFire, flushMeeting, stats, everySegs, checkStride };
}

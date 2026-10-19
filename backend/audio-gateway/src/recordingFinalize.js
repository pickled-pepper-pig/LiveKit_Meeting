// 散会时收尾「音频资产」的触发器 —— 把该房间仍在进行的录制(RoomCompositeEgress)停掉。
//
// 为什么必须由本服务来按这一下: 「这场会真的说完了」这个时刻只在这里存在
// (链路A 连接归零, 与 transcriptStore.endMeeting / rollingSummary.flushMeeting /
// minuteGenerate 是同一瞬间)。而工具栏那个「结束会议」按钮在前端只是一次路由跳转,
// 没有任何请求打到后端 —— 于是录制成了散会时唯一没人收尾的东西。
// RoomCompositeEgress 绑在房间上, 房间要等 LiveKit 的 empty_timeout(300s) 才销毁,
// 而销毁时 egress 是**被中止**的: 文件不落盘, 这一路的音频资产永久丢失(实测留下的是一行
// error="对账判定失败: egress EG_xxx 在 LiveKit 侧已不存在(卡滞 3xx s)" 的 failed)。
//
// 为什么要等一个宽限期才发: 链路A 归零不等于散会 —— 刷新页面/网络抖动会让连接断几秒又回来,
// 而 store 侧的判据是「归零后 MEETING_IDLE_GRACE_MS 内重连算同一场会议正在进行」(见
// _meetingForJoin 的 lastEmptyAt)。在那一刻就停录制, 会把一场**还在继续**的会截成
// 「正文与场次连着、后半程却没有录音」。故先等过宽限期, 再确认链路A 仍无人, 才真的发。
//
// 为什么直接打 egress-ctl 而不绕 token-service: /api/recording/stop-all 本就是为
// 「散会前把录制停干净」而生的幂等口子(已是 stopping/终态的行原样返回, 不重复下发),
// 而此刻要的正是「发一次就不管」。多塞一层 token-service 只新增一个故障点, 换来的还是同一个调用。
//
// 容错口径与滚动摘要/正文生成一致: 收尾失败只 warn, 绝不影响散会链路。
// egress_ended webhook 与 egress-ctl 的周期对账能把状态标成终态, 但**补不出一个从未落盘的
// 文件** —— 所以这里是唯一还能救回这段录音的地方。

import { MEETING_IDLE_GRACE_MS } from "./persistence/sqlServerStore.js";

/**
 * @param {object} opts
 * @param {string} [opts.egressCtlHttp] egress-ctl 基址; 留空 = 整个功能关闭
 * @param {string} [opts.internalToken] 内部令牌(egress-ctl 除 /health 与 /webhook 外都要)
 * @param {(room:string)=>boolean} [opts.stillActive] 「这场会其实还在进行」的判据(网关传
 *   roomALinks.has(room)): 宽限期内有人回到链路A 就放弃这次收尾, 交给下一次的归零。
 * @param {number} [opts.graceMs] 归零后等多久再确认。默认比 store 的会议续用宽限期晚 2s,
 *   保证「重连后会场被续上」那条路径已经走完, 不会出现两边各判一次。
 * @param {number} [opts.timeoutMs] 单次派单超时
 */
export function createRecordingFinalizer({
  egressCtlHttp = "",
  internalToken = "",
  stillActive = () => false,
  graceMs = MEETING_IDLE_GRACE_MS + 2000,
  timeoutMs = 8000,
} = {}) {
  const enabled = !!egressCtlHttp;
  // 已排定收尾的房间 -> 定时器。同一次归零只排一单; 归零反复发生(多人陆续离开)时
  // 后一次会重新计时, 于是定时器总数上限就是房间数, 且 unref 过, 不拖住进程退出。
  const pending = new Map();
  const stats = { fired: 0, sent: 0, stopped: 0, failed: 0, resumed: 0, lastRoom: "", lastError: "" };

  async function postStopAll(room) {
    stats.fired += 1;
    stats.lastRoom = room;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${egressCtlHttp}/api/recording/stop-all`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          ...(internalToken ? { "x-internal-token": internalToken } : {}),
        },
        body: JSON.stringify({ room }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { status: res.status });
      const stopped = Number(data?.stopped ?? 0);
      stats.sent += 1;
      stats.stopped += stopped;
      stats.lastError = "";
      // stopped=0 是常态且正确: 没开转写就没有录制, 关转写时也已经停过一路
      if (stopped > 0) {
        console.log(`[recording-finalize] ${room}: 已推进 ${stopped}/${data.total ?? stopped} 路进行中录制 -> stopping, 待 egress_ended 落盘`);
      }
      return true;
    } catch (err) {
      stats.failed += 1;
      stats.lastError = err?.message ?? String(err);
      console.warn(`[recording-finalize] ⚠ ${room} 停录制失败(这段录音可能随房间销毁而丢): ${stats.lastError}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 会议结束时调用(链路A 归零)。永不 reject, 也不等结果。
   * @param {string} room
   */
  function onMeetingEnded(room) {
    if (!enabled || !room) return;
    clearTimeout(pending.get(room));
    const t = setTimeout(() => {
      pending.delete(room);
      if (stillActive(room)) {
        // 宽限期内有人回到链路A: 这场会还在进行(与 store 续用同一场是同一个判定), 不能停录制。
        // 真正的散会会再走一次归零、再排一单, 所以这里放弃不会把录音漏到最后。
        stats.resumed += 1;
        return;
      }
      postStopAll(room);
    }, graceMs);
    t.unref?.();
    pending.set(room, t);
  }

  /**
   * 立刻收尾, 不等宽限期。给「运行期对账结掉的孤儿场次」用 —— 那条路径的判据本就是
   * 空闲超过 10 分钟且 roomALinks 里没有这个房间, 已经没有「会还在继续」的余地。
   * @param {string} room
   * @returns {Promise<boolean>}
   */
  function finalizeNow(room) {
    if (!enabled || !room) return Promise.resolve(false);
    clearTimeout(pending.get(room));
    pending.delete(room);
    return postStopAll(room);
  }

  return { onMeetingEnded, finalizeNow, enabled, stats };
}

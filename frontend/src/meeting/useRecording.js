// 会议录制状态 Hook —— 只读
//
// 录音不再是"每人一路、自己点的私有操作": 它跟随**会议级 AI 转写开关**自动启停
// (主持人在本端点开关转写 -> token-service 的 /api/room-state 顺带驱动 egress-ctl),
// 会中也不提供删除。所以本 Hook 里既没有 start/stop 也没有 remove ——
// 它现在只负责"看见本场录音": 列表、进行中那一路、计时、分段计数。
//
// 可见性也是会议级的: 服务端已不再按 operator 过滤下发, 同房间每个人都看到同一份列表。
// 这里过去有一层"identity 二次过滤"兜住服务端漏传 operator 的窗口期, 规则反过来了,
// 那层过滤连同 identity 入参一并删掉 —— 留着它等于把成员该看到的本场录音又藏起来了。
//
// 但"会议级可见"不等于"匿名可见": /api/recordings 自 2026-10 起要求可信身份(本场 join
// token 或门户登录态), 行里也不再带 filePath —— 能不能播只看服务端给的 playable(经
// isPlayable 统一判定, 与历史抽屉同一份判据)。
//
// 职责:
//   1. 常驻轮询录制列表 —— 空闲 15s(别人/晚入会也能看到已开启的录制),
//      有进行中录制时 5s(等 egress_ended webhook 把 stopping 收敛成 completed);
//   2. 录制计时本地每秒推进(不依赖轮询频率); stopping 期间冻结(见下方 effect 注释);
//   3. 录制服务不可用时只提示一次(常驻轮询下每次都 toast 会刷屏)。
//
// pollSignal: 调用方每次改转写开关后自增, 让开关引起的录音变化立刻反映到界面,
//   而不是等下一个空闲轮询(最长 15s)。
import { useCallback, useEffect, useRef, useState } from "react";
import {
  activeRecording,
  elapsedFrom,
  filterCurrentMeet,
  listRecordings,
} from "../core/api/recording.js";

const POLL_MS = 5000;       // 有进行中录制: 等 egress_ended webhook 写终态
const IDLE_POLL_MS = 15000; // 空闲: 发现主持人开关转写带来的录音变化
const FAST_RETRY_MS = 1500; // 上一次 401(多半是入会令牌还没到手): 别按空闲间隔干等 15s

export default function useRecording({
  roomName, notify,
  meeting = null, sessionStartMs = null, roomCreatedAtMs = null,
  pollSignal = 0,
}) {
  const [recordings, setRecordings] = useState([]);
  const [active, setActive] = useState(null);   // 进行中的录制行(starting/recording/stopping)
  const [, setTick] = useState(0);              // 驱动录制计时每秒重绘
  const mountedRef = useRef(true);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const meetingRef = useRef(meeting);
  meetingRef.current = meeting;
  const sessionStartRef = useRef(sessionStartMs);
  sessionStartRef.current = sessionStartMs;
  const roomCreatedAtRef = useRef(roomCreatedAtMs);
  roomCreatedAtRef.current = roomCreatedAtMs;
  const servedDownRef = useRef(false); // 录制服务不可用只提示一次, 避免轮询刷屏
  // 401 后的快速重试标记(见 refresh 的注释): 下一次排期改成 1.5s 而不是 15s
  const fastRetryRef = useRef(false);
  // stopping 期间定格的时长(见下方 effect 注释)
  const frozenForRef = useRef(null);
  const frozenMsRef = useRef(null);

  useEffect(() => () => { mountedRef.current = false; }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await listRecordings({ room: roomName });
      if (!mountedRef.current) return null;
      servedDownRef.current = false;
      fastRetryRef.current = false;
      // 展示列表限定到本轮会议(房间名会被复用, 新会议不该看到上一场的录音);
      // active 检测基于全量, 上一场残留在 stopping 的录制也要能被发现并收敛
      const visible = filterCurrentMeet(list, {
        meeting: meetingRef.current,
        sessionStartMs: sessionStartRef.current,
        roomCreatedAtMs: roomCreatedAtRef.current,
      });
      setRecordings(visible);
      const cur = activeRecording(visible);
      setActive((prev) => {
        // 状态未变则复用旧引用, 避免每秒计时被无关数据打断
        if (prev && cur && prev.id === cur.id && prev.status === cur.status) return prev;
        return cur;
      });
      // 返回本轮计数, 供手动刷新给出确切反馈(计数不必等列表重渲染)。
      // hidden = 上一场/更早场次残留的录音(本场录音全员可见, 不再包含"别人的")。
      return { total: list.length, shown: visible.length };
    } catch (e) {
      // 录音读路径自 2026-10 起要求可信身份(见 token-service 的 /api/recording* 闸门),
      // 而本 Hook 第一次轮询发生在挂载那一刻 —— 那时 MeetingRoom 可能还没把 join token
      // 取回来(setJoinToken 在 fetchToken 之后), 于是必然吃到一次 401。
      // 这不是故障: 报"录制服务不可用"会把用户引去查后端, 而真正要做的只是等令牌到手。
      // 所以 401 只把下一次排期提到 1.5s(fastRetryRef), 不打 toast、不置 servedDown。
      if (e.status === 401) {
        fastRetryRef.current = true;
        return null;
      }
      // 录制服务未起(egress-ctl 未部署)属可容忍状态: 提示一次即可,
      // 常驻轮询下每次失败都 toast 会变成刷屏
      if (mountedRef.current && e.status !== undefined && !servedDownRef.current) {
        servedDownRef.current = true;
        notifyRef.current?.(e.status === 403
          ? "没有收听从场录音的权限(仅主持人与参会成员可听)"
          : `录制服务不可用: ${e.message}`);
      }
      return null;
    }
  }, [roomName]);

  // 常驻轮询: 进行中 5s(等 webhook 写终态), 空闲 15s(发现录音状态变化)。
  //
  // 注意不能写成"仅在发现进行中录制时才续期"的自终止递归 —— 那样若进页面时
  // 没有录制, 链条跑完第一次就永久终止, 之后录音状态变化也永远停在旧值
  // 不会自动更新。这里每次 tick 后都无条件重新排期, active 变化时
  // (依赖里带上它)effect 重建并把间隔切到 POLL_MS。
  // meetingId / sessionStartMs / roomCreatedAtMs 变化(当前场次、本轮分界异步就绪)时立即重拉,
  // 保证列表按本轮会议过滤生效; pollSignal 变化(改了转写开关)同理立刻重拉。
  useEffect(() => {
    let stopped = false;
    let timer = null;
    const schedule = () => {
      // fastRetryRef 由上一次 refresh 置位(读的是 ref, 不需要进依赖数组重排 effect)
      timer = setTimeout(tick, fastRetryRef.current ? FAST_RETRY_MS : (active ? POLL_MS : IDLE_POLL_MS));
    };
    const tick = async () => {
      if (stopped) return;
      await refresh();
      schedule();
    };
    tick(); // 首次立即拉一次
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [refresh, active, pollSignal, meeting?.id, sessionStartMs, roomCreatedAtMs]);

  // 每秒重绘计时 —— 仅 recording 状态需要; stopping 已定格, 不必再重绘。
  useEffect(() => {
    if (active?.status !== "recording" && active?.status !== "starting") return undefined;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [active]);

  // stopping 期间冻结计时: 真实时长要等 egress_ended webhook 写入 durationMs,
  // 这段时间若继续按墙上时间累加, 界面会显示"停止后时间还在涨", 误导成仍在录制。
  // 进入 stopping 的那一刻定格, completed 后 active 转空、列表改用真实 durationMs。
  useEffect(() => {
    if (active?.status === "stopping") {
      if (frozenForRef.current !== active.id) {
        frozenForRef.current = active.id;
        frozenMsRef.current = elapsedFrom(active.startedAt);
      }
    } else {
      frozenForRef.current = null;
      frozenMsRef.current = null;
    }
  }, [active]);

  return {
    recordings,
    // 本场分段数(含进行中那一路): 主持人反复开关转写就会攒出多段,
    // 侧栏 tab 角标与顶栏胶囊提示靠它给出"本场到底录了几段", 不必再解列表长度。
    segmentCount: recordings.length,
    active,
    // stopping 用定格值, 避免"停止后计时仍在上涨"
    elapsedMs: active
      ? (active.status === "stopping" ? (frozenMsRef.current ?? elapsedFrom(active.startedAt)) : elapsedFrom(active.startedAt))
      : 0,
    refresh,
  };
}

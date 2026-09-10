// 会议录制状态 Hook
//
// 职责:
//   1. 常驻轮询录制列表 —— 空闲 15s(发现他人已开启的录制, 刷新页面/晚入会也能看到),
//      有进行中录制时 5s(等 egress_ended webhook 把 stopping 收敛成 completed);
//   2. 录制计时本地每秒推进(不依赖轮询频率); stopping 期间冻结(见下);
//   3. 启停/删除错误原文透出(403 非主持人 / 409 已有录制 / 房间无人等语义由后端给出)。
//
// 操作者身份: 启停/删除由 core/api/recording.js 统一附 join token, 服务端验签判定,
// 本 Hook 不再往请求体里塞 caller(自报身份已不参与鉴权)。
import { useCallback, useEffect, useRef, useState } from "react";
import {
  activeRecording,
  elapsedFrom,
  filterCurrentMeet,
  listRecordings,
  removeRecording as apiRemove,
  startRecording as apiStart,
  stopRecording as apiStop,
} from "../core/api/recording.js";

const POLL_MS = 5000;       // 有进行中录制: 等 egress_ended webhook 写终态
const IDLE_POLL_MS = 15000; // 空闲: 用于发现他人(主持人)开启的录制

export default function useRecording({
  roomName, isHost, notify,
  meeting = null, sessionStartMs = null, roomCreatedAtMs = null,
  identity = null,
}) {
  const [recordings, setRecordings] = useState([]);
  const [active, setActive] = useState(null);   // 进行中的录制行(starting/recording/stopping)
  const [busy, setBusy] = useState(false);      // 启停/删除请求进行中
  const [pendingDelete, setPendingDelete] = useState(null); // 待二次确认的录音行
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
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const servedDownRef = useRef(false); // 录制服务不可用只提示一次, 避免轮询刷屏
  // stopping 期间定格的时长(见下方 effect 注释)
  const frozenForRef = useRef(null);
  const frozenMsRef = useRef(null);

  useEffect(() => () => { mountedRef.current = false; }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await listRecordings({ room: roomName });
      if (!mountedRef.current) return null;
      servedDownRef.current = false;
      // 展示列表限定到本轮会议(房间名会被复用, 新会议不该看到上一场的录音);
      // active 检测基于全量, 上一场残留在 stopping 的录制也要能被发现并收敛
      const visible = filterCurrentMeet(list, {
        meeting: meetingRef.current,
        sessionStartMs: sessionStartRef.current,
        roomCreatedAtMs: roomCreatedAtRef.current,
      });
      // 录制仅自己可见: 列表只显示本人发起的录制(operator === 我的 identity)。
      // 服务端(token-service 注入验签身份 -> egress-ctl SQL 侧过滤)已经做了同一件事,
      // 这里再过滤一次是为了"身份已知但服务端未按 operator 返回"的窗口期: 令牌签发前
      // 的入会首屏、以及服务回滚到旧版本时, 都不能把别人的录制横幅/停止按钮渲染出来。
      // operator 为 NULL(旧数据)时回退显示, 避免老录制凭空消失。
      const self = identityRef.current;
      const mine = self ? visible.filter((r) => !r.operator || r.operator === self) : visible;
      setRecordings(mine);
      // 进行中状态只看"我这一路": 取全量会让 B 看到 A 发起的录制, 并给出一个
      // 点了就报 403/404 的「停止」按钮(录制已改成每人一路的私有操作)。
      const cur = activeRecording(mine);
      setActive((prev) => {
        // 状态未变则复用旧引用, 避免每秒计时被无关数据打断
        if (prev && cur && prev.id === cur.id && prev.status === cur.status) return prev;
        return cur;
      });
      // 返回本轮计数, 供手动刷新给出确切反馈(计数不必等列表重渲染)。
      // hidden = 本轮及以前的录音中不属于我的部分(别人的录制 + 上一场残留)。
      return { total: list.length, shown: mine.length };
    } catch (e) {
      // 录制服务未起(egress-ctl 未部署)属可容忍状态: 提示一次即可,
      // 常驻轮询下每次失败都 toast 会变成刷屏
      if (mountedRef.current && e.status !== undefined && !servedDownRef.current) {
        servedDownRef.current = true;
        notifyRef.current?.(`录制服务不可用: ${e.message}`);
      }
      return null;
    }
  }, [roomName]);

  // 常驻轮询: 进行中 5s(等 webhook 写终态), 空闲 15s(发现他人开启的录制)。
  //
  // 注意不能写成"仅在发现进行中录制时才续期"的自终止递归 —— 那样若进页面时
  // 没有录制, 链条跑完第一次就永久终止, 之后点「停止」也永远停在「处理中」
  // 不会自动变「已完成」。这里每次 tick 后都无条件重新排期, active 变化时
  // (依赖里带上它)effect 重建并把间隔切到 POLL_MS。
  // meetingId / sessionStartMs / roomCreatedAtMs 变化(当前场次、本轮分界异步就绪)时立即重拉,
  // 保证列表按本轮会议过滤生效。
  useEffect(() => {
    let stopped = false;
    let timer = null;
    const schedule = () => {
      timer = setTimeout(tick, active ? POLL_MS : IDLE_POLL_MS);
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
  }, [refresh, active, meeting?.id, sessionStartMs, roomCreatedAtMs]);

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

  const start = useCallback(async () => {
    // 全员可录制(整场混音内容相同, 任何成员发起都一样); 服务端验签 join token 记录发起人
    setBusy(true);
    try {
      await apiStart({ room: roomName });
      notifyRef.current?.("开始录制本次会议");
      await refresh();
      return true;
    } catch (e) {
      notifyRef.current?.(`开始录制失败: ${e.message}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, [roomName, refresh]);

  const stop = useCallback(async () => {
    // 全员可停止(与 start 同权); 身份仍验签供审计
    setBusy(true);
    try {
      await apiStop({ room: roomName });
      // stop 只推进到 stopping; 终态由 webhook 异步写入, 靠轮询收敛
      notifyRef.current?.("已停止录制，正在等待文件落盘…");
      await refresh();
      return true;
    } catch (e) {
      notifyRef.current?.(`停止录制失败: ${e.message}`);
      await refresh();
      return false;
    } finally {
      setBusy(false);
    }
  }, [roomName, refresh]);

  /** 删除一条录音(含 MinIO 文件); 二次确认由调用方负责 */
  const remove = useCallback(async (rec) => {
    if (!rec) return false;
    setBusy(true);
    try {
      // room 供服务端判断"会议是否仍在进行"(据此决定强校验还是审计放行);
      // 主持人身份由 join token 验签得出, 不再传 caller
      await apiRemove(rec.id, { room: roomName });
      notifyRef.current?.(`已删除录音(${rec.roomName ?? roomName})`);
      setPendingDelete(null);
      await refresh();
      return true;
    } catch (e) {
      notifyRef.current?.(`删除录音失败: ${e.message}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, [roomName, refresh]);

  return {
    recordings,
    active,
    busy,
    pendingDelete,
    // stopping 用定格值, 避免"停止后计时仍在上涨"
    elapsedMs: active
      ? (active.status === "stopping" ? (frozenMsRef.current ?? elapsedFrom(active.startedAt)) : elapsedFrom(active.startedAt))
      : 0,
    start,
    stop,
    remove,
    askDelete: setPendingDelete,
    cancelDelete: () => setPendingDelete(null),
    refresh,
  };
}

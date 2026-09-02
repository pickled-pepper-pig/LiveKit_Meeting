// 会议录制状态 Hook
//
// 职责:
//   1. 入会时拉一次录制列表 —— 恢复"别人(主持人)已经开启的录制"状态, 刷新页面/晚入会也能看到;
//   2. 有进行中录制时每 5s 轮询, 直到状态进入终态(egress_ended webhook 是异步写入的);
//   3. 录制计时本地每秒推进(不依赖轮询频率);
//   4. 启停错误原文透出(403 非主持人 / 409 已有录制 / 房间无人等语义由后端给出)。
import { useCallback, useEffect, useRef, useState } from "react";
import {
  activeRecording,
  elapsedFrom,
  listRecordings,
  startRecording as apiStart,
  stopRecording as apiStop,
} from "../core/api/recording.js";

const POLL_MS = 5000;

export default function useRecording({ roomName, identity, isHost, notify }) {
  const [recordings, setRecordings] = useState([]);
  const [active, setActive] = useState(null);   // 进行中的录制行(starting/recording/stopping)
  const [busy, setBusy] = useState(false);      // 启停请求进行中
  const [, setTick] = useState(0);              // 驱动录制计时每秒重绘
  const mountedRef = useRef(true);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  useEffect(() => () => { mountedRef.current = false; }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await listRecordings({ room: roomName });
      if (!mountedRef.current) return null;
      setRecordings(list);
      const cur = activeRecording(list);
      setActive((prev) => {
        // 状态未变则复用旧引用, 避免每秒计时被无关数据打断
        if (prev && cur && prev.id === cur.id && prev.status === cur.status) return prev;
        return cur;
      });
      return list;
    } catch (e) {
      // 录制服务未起(egress-ctl 未部署)属可容忍状态: 面板内提示, 不打断会议
      if (mountedRef.current && e.status !== undefined) {
        notifyRef.current?.(`录制服务不可用: ${e.message}`);
      }
      return null;
    }
  }, [roomName]);

  // 入会拉一次 + 有进行中录制时轮询到终态
  useEffect(() => {
    let stopped = false;
    let timer = null;
    const run = async () => {
      const list = await refresh();
      if (stopped) return;
      if (list && activeRecording(list)) {
        timer = setTimeout(run, POLL_MS);
      }
    };
    run();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [refresh]);

  // 录制计时(仅进行中才需要每秒重绘)
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [active]);

  const start = useCallback(async () => {
    if (!isHost) {
      notifyRef.current?.("仅主持人可开始录制");
      return false;
    }
    setBusy(true);
    try {
      await apiStart({ room: roomName, caller: identity });
      notifyRef.current?.("开始录制本次会议");
      await refresh();
      return true;
    } catch (e) {
      notifyRef.current?.(`开始录制失败: ${e.message}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, [isHost, roomName, identity, refresh]);

  const stop = useCallback(async () => {
    if (!isHost) {
      notifyRef.current?.("仅主持人可停止录制");
      return false;
    }
    setBusy(true);
    try {
      await apiStop({ room: roomName, caller: identity });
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
  }, [isHost, roomName, identity, refresh]);

  return {
    recordings,
    active,
    busy,
    elapsedMs: active ? elapsedFrom(active.startedAt) : 0,
    start,
    stop,
    refresh,
  };
}

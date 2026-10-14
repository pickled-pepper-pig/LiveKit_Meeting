// 转写取数的共用封装(详情页的「转写」与「问答」两个页签都要用)
//
// 为什么抽出来: 两个页签都需要"这一场有哪些发言人"。QaShared 的斜杠菜单要拿它做服务端
// 过滤参数(见 meeting/QaShared.jsx 的注释), 而发言人只能取自转写段 —— 门单上的人可能整场
// 没说话, 拿名单当发言人列表会让"总结某人的观点"问出一个空答案。两处各拉一次、各自
// 抽一遍, 就会出现"转写页签里有 5 个人、问答页签的 / 菜单里只有 3 个"。
//
// 与历史抽屉(meeting/MeetingHistory.jsx)保持同一套字段容错口径: gateway 在不同版本里
// 用过 speaker / participant / speakerLabel 三种列名, 只认一个就会渲染出"unknown 发言人"。
import { useMemo } from "react";
import { getMeetingTranscript } from "../../core/api/recording.js";
import useResource from "../useResource.js";

/** 一条转写段的发言人标签(容错顺序与历史抽屉一致) */
export const speakerOf = (s) =>
  s?.speakerLabel || s?.speaker || s?.participantName || s?.participant || "unknown";

/** 按出现顺序去重收集发言人(带 text 的空段不算发言) */
export function collectSpeakers(segments = []) {
  const seen = new Set();
  const out = [];
  for (const s of segments) {
    if (!s?.text) continue;
    const w = speakerOf(s);
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

/**
 * @param {number|null|undefined} meetingId 场次 id(未建档的会议也有, 与档案号无关)
 * @param {{all?: boolean, enabled?: boolean}} [opts]
 *   all=true 取整场不截断(导出与发言人统计用); 默认后端按 HISTORY_MAX 只回最近 500 条。
 *   enabled=false 时不发请求 —— 页签是懒加载的, 且正文上锁时根本不该去拉转写。
 */
export function useTranscript(meetingId, { all = false, enabled = true } = {}) {
  const res = useResource(
    () => (enabled && meetingId != null ? getMeetingTranscript(meetingId, all) : Promise.resolve({ segments: [] })),
    [meetingId, all, enabled],
  );
  const segments = useMemo(
    () => (enabled ? (Array.isArray(res.data?.segments) ? res.data.segments : []) : []),
    [enabled, res.data],
  );
  return {
    loading: enabled && res.loading && !res.data,
    error: enabled ? res.error : "",
    segments,
    speakers: useMemo(() => collectSpeakers(segments), [segments]),
    reload: res.reload,
  };
}

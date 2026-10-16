// 会议室功能分步引导(聚光灯式: 卡片贴着目标元素, 目标用呼吸光圈高亮)
//
// 交互约定:
//   - 遮罩由"挖孔"实现(高亮框的巨型 box-shadow 压暗其余区域), 全程 pointer-events:none
//     -> 被圈住的真实按钮可以直接点, 用户能边看说明边操作, 而不是只看动画。
//   - 每步通过 [data-tour=xxx] 定位目标元素; 需要面板的步骤先让上层把面板切出来,
//     再测量目标位置(面板滑入 + 停靠过渡共约 .3s, 故测量有一段跟随期)。
//   - 有真实副作用的动作(开 AI 转写、复制邀请链接)不替用户执行, 由卡片内按钮触发。
//   - 目标找不到(面板没开成/元素被隐藏)时退回居中卡片, 不阻塞引导。
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

// target: 目标元素选择器(空 -> 卡片居中); place: 卡片优先摆放的方位; panel: 该步要切出的面板
//   dev: 该步要圈住「设备设置」浮层(条件渲染, 需上层先把它展开)
export const TOUR_STEPS = [
  {
    id: "welcome", icon: "👋", title: "欢迎来到会议纪要",
    desc: "这里能开会、实时转写、录制录音，还能让 AI 基于会议内容回答提问。接下来几步会逐个圈出这些功能的位置，随时可以退出。",
    tip: "被圈住的就是真实按钮，引导期间可以直接点它试试。",
  },
  {
    id: "host", icon: "👑", target: "[data-tour=invite]", place: "bottom",
    title: "房间与主持人",
    desc: "房间名一样就是同一场会议，点这个图标复制邀请链接发给同事就能进来。先进房间的人自动当主持人，可以帮别人闭麦、关摄像头。",
    action: "invite",
  },
  {
    id: "ai", icon: "✨", target: "[data-tour=ai-transcribe]", place: "bottom",
    panel: "caption", title: "AI 实时转写",
    desc: "点这个开关，大家的发言会实时变成字幕显示在右侧。旁边的按钮可以换识别模型（SenseVoice / Paraformer）：你一换，所有人跟着一起换；字幕里会画出一条分割线，上面是旧模型转的，下面是新模型转的。",
    action: "ai",
  },
  {
    id: "voiceprint", icon: "🔉", target: "[data-tour=voiceprint]", place: "bottom",
    panel: "caption", title: "声纹识别（区分说话人）",
    desc: "一台设备前坐着好几个人时，开这个能让字幕标出「说话人1 / 说话人2」，所有人看到的标注一致。它要先开启上一步的 AI 转写才可用；编号只在本场会议内有效，不跨会议、不进档案。两个人声音很像时可能分不开，离麦克风近一些会更准。",
  },
  {
    id: "audio", icon: "🎙", target: "[data-tour=dev-audio]", place: "right",
    dev: true, title: "回声消除 / 降噪 / 自动增益",
    desc: "这三项是浏览器对你的麦克风做的处理，默认全开：回声消除避免别人从你这里听到外放回音，降噪压掉风扇空调声，自动增益把忽大忽小的音量拉平。右侧徽标是浏览器实际生效值 —— 勾上不代表一定生效。它们直接影响字幕质量，声纹分人也受影响，识别不准时可以回这里调。",
  },
  {
    id: "qa", icon: "💬", target: "[data-tour=tab-qa]", place: "bottom",
    panel: "qa", title: "纪要问答",
    desc: "这个标签下能就着本场会议的内容问 AI，比如「刚才决定了什么」「某人持什么观点」，也能一键生成整场会议的总结。",
  },
  {
    // 录制 tab 已从最末挪到「问答和聊天之间」(更贴近"问答—回听—互动"的叙事),
    // 引导里同步换位与改文案: 仍讲同一件事(怎么录、怎么听、怎么下), 但目标元素
    // 改圈 tab 而非顶栏胶囊, 因为顶栏胶囊会在工具栏说明里再提一次, 不重复圈。
    id: "rec", icon: "⏺", target: "[data-tour=tab-recording]", place: "bottom",
    panel: "recording", title: "会议录音",
    desc: "点这里切到录制标签。录音不用单独开关：开启「AI 实时转写」就自动开始录，关闭就停止并把整场声音混音存成 MP3；录制中顶栏会出现红点 + 计时，这里列表里也会多出对应的条目。开关由主持人操作才算数，录出来的本场录音所有成员都能试听，会议进行中不提供删除。",
  },
  {
    id: "chat", icon: "📝", target: "[data-tour=tab-chat]", place: "bottom",
    panel: "chat", title: "聊天与互动",
    desc: "开会时可以在这里发文字消息（新消息还会以弹幕形式在左下角冒出来）。底部工具栏还有个「举手」，想发言时点一下，主持人就能看到。",
  },
  {
    id: "done", icon: "🎉", target: "[data-tour=tour-replay]", place: "bottom",
    title: "随时重看，历史可回放",
    desc: "会议结束后，转写文字和录音都会归档进平台的「纪要管理库」，点开就能边听录音边看文字。以后想再看一遍这份引导，点这个 ? 就行。",
  },
];

const GAP = 14;   // 卡片与高亮框的间距
const PAD = 6;    // 高亮框相对目标元素的外扩
const EDGE = 8;   // 卡片与视口边缘的最小留白

// SSR(测试环境 renderToString)无 window: 给个够大的兜底视口, 不影响浏览器行为
const vwOf = () => (typeof window === "undefined" ? 1280 : window.innerWidth);
const vhOf = () => (typeof window === "undefined" ? 800 : window.innerHeight);

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

/**
 * 由目标矩形推导: 高亮框 + 卡片位置 + 指向箭头。
 * 优先放在 place 指定的方位，放不下就依次试其他方位；全都放不下则用首选方位并夹回视口内。
 * 具名导出仅为便于对纯几何逻辑做单元测试。
 */
export function layout(rect, box, placeHint, vw, vh) {
  const spot = {
    top: rect.top - PAD, left: rect.left - PAD,
    width: rect.width + PAD * 2, height: rect.height + PAD * 2,
  };
  const cx = spot.left + spot.width / 2;
  const cy = spot.top + spot.height / 2;
  const cand = {
    bottom: { x: cx - box.w / 2, y: spot.top + spot.height + GAP },
    top: { x: cx - box.w / 2, y: spot.top - GAP - box.h },
    right: { x: spot.left + spot.width + GAP, y: cy - box.h / 2 },
    left: { x: spot.left - GAP - box.w, y: cy - box.h / 2 },
  };
  const fits = (k) => {
    const p = cand[k];
    return p.x >= EDGE && p.y >= EDGE && p.x + box.w <= vw - EDGE && p.y + box.h <= vh - EDGE;
  };
  const order = placeHint
    ? [placeHint, ...["bottom", "top", "left", "right"].filter((s) => s !== placeHint)]
    : ["bottom", "top", "left", "right"];
  const side = order.find(fits) ?? placeHint ?? "bottom";
  const p = cand[side];
  const x = clamp(p.x, EDGE, Math.max(EDGE, vw - box.w - EDGE));
  const y = clamp(p.y, EDGE, Math.max(EDGE, vh - box.h - EDGE));
  // 箭头贴在高亮框一侧的边上, 并沿卡片边缘滑动到正对目标中心
  const arrow = { x: clamp(cx - x, 20, box.w - 20), y: clamp(cy - y, 20, box.h - 20) };
  return { spot, card: { x, y }, side, arrow };
}

/**
 * 跟随目标元素位置。
 * 目标可能"稍后才出现/才移动"(面板滑入 + 停靠过渡), 所以先高频跟随一段时间,
 * 之后降到轮询 + 窗口尺寸变化时立即重测 —— 比常驻 rAF 省, 又能跟住布局变化。
 *
 * ready 表示"位置已确定, 卡片可以显示了": 要么量到了目标, 要么等满 1.2s 仍未出现
 * 而放弃(退回居中卡片)。没有这个兜底, 目标缺失会让卡片永久透明、用户卡死在这一步。
 */
const FOLLOW_MS = 1200;

function useTargetRect(target) {
  const [state, setState] = useState(() => ({ rect: null, ready: !target }));
  useEffect(() => {
    if (!target) { setState({ rect: null, ready: true }); return undefined; }
    let alive = true;
    let fast = 0;
    let slow = null;
    let last = null;
    const put = (rect, ready) => {
      if (!alive) return;
      setState((prev) => {
        const same = prev.ready === ready
          && ((!prev.rect && !rect) || (prev.rect && rect
            && Math.abs(prev.rect.top - rect.top) < 0.5 && Math.abs(prev.rect.left - rect.left) < 0.5
            && Math.abs(prev.rect.width - rect.width) < 0.5 && Math.abs(prev.rect.height - rect.height) < 0.5));
        return same ? prev : { rect, ready };
      });
    };
    // forceReady: 已过放弃时限 —— 此后即使目标消失也不再隐藏卡片,
    // 否则"用户把面板关掉"会让卡片重新变透明、永久卡在这一步。
    const read = (forceReady) => {
      if (!alive) return;
      const el = document.querySelector(target);
      const r = el?.getBoundingClientRect();
      // 量不到(元素未挂载/被隐藏)时 rect 为 null -> 卡片退回居中
      last = (!r || (!r.width && !r.height)) ? null : { top: r.top, left: r.left, width: r.width, height: r.height };
      put(last, forceReady || !!last);
    };
    const deadline = Date.now() + FOLLOW_MS;
    const onResize = () => read(true);
    const tickFast = () => {
      if (!alive) return;
      read(false);
      if (Date.now() < deadline) fast = requestAnimationFrame(tickFast);
      else { read(true); slow = setInterval(() => read(true), 400); }
    };
    read(false);
    fast = requestAnimationFrame(tickFast);
    window.addEventListener("resize", onResize);
    return () => {
      alive = false;
      cancelAnimationFrame(fast);
      if (slow) clearInterval(slow);
      window.removeEventListener("resize", onResize);
    };
  }, [target]);
  return state;
}

// 步骤进度由本组件内部维护: MeetingRoom 用条件渲染, 每次打开都是全新挂载 -> 回到第一步。
export default function TourModal({ onClose, onStep, onAction }) {
  const [idx, setIdx] = useState(0);
  const s = TOUR_STEPS[Math.min(idx, TOUR_STEPS.length - 1)];
  const last = idx === TOUR_STEPS.length - 1;
  const cardRef = useRef(null);
  const [box, setBox] = useState({ w: 336, h: 260 });
  const [vw, setVw] = useState(vwOf);
  const [vh, setVh] = useState(vhOf);
  const { rect, ready } = useTargetRect(s.target);

  // 卡片尺寸随文案变化(高度不固定), 量准了才能算出不会溢出视口的位置
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    setBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    setVw(window.innerWidth);
    setVh(window.innerHeight);
  }, [s.id]);

  useEffect(() => {
    const onResize = () => { setVw(window.innerWidth); setVh(window.innerHeight); };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 步骤变化 -> 通知上层把对应面板切出来(重开/退出后步骤不再变化, 面板保持不动)
  useEffect(() => { onStep?.(s); }, [s, onStep]);

  const go = (d) => setIdx((i) => Math.min(TOUR_STEPS.length - 1, Math.max(0, i + d)));
  // 退出时把最后停留的步骤告知上层(经 ref 取当前步骤, Esc 监听只注册一次)
  const stepIdRef = useRef(s.id);
  stepIdRef.current = s.id;
  const quit = useCallback(() => onClose?.(stepIdRef.current), [onClose]);

  // Esc 退出引导
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") quit(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [quit]);

  // 量到目标则贴着它摆, 否则(无 target 或放弃等待)居中; ready 前卡片透明避免跳变
  const geo = rect ? layout(rect, box, s.place, vw, vh) : null;

  return (
    <>
      {/* 挖孔压暗 + 呼吸光圈: 两者都不接收点击, 被圈住的按钮照常可点 */}
      <div className="tour-mask">
        {geo ? (
          <>
            <div
              className="tour-spot"
              style={{ top: geo.spot.top, left: geo.spot.left, width: geo.spot.width, height: geo.spot.height }}
            />
            <div
              className="tour-ring"
              style={{ top: geo.spot.top, left: geo.spot.left, width: geo.spot.width, height: geo.spot.height }}
            />
          </>
        ) : (
          <div className="tour-spot-full" />
        )}
      </div>

      <div
        ref={cardRef}
        className="tour-card"
        role="dialog"
        aria-label="功能引导"
        data-place={geo?.side ?? "center"}
        style={{
          left: geo ? geo.card.x : (vw - box.w) / 2,
          top: geo ? geo.card.y : (vh - box.h) / 2,
          opacity: ready ? 1 : 0,
          "--ax": `${geo?.arrow.x ?? box.w / 2}px`,
          "--ay": `${geo?.arrow.y ?? box.h / 2}px`,
        }}
      >
        <i className="tour-arrow" aria-hidden="true" />
        <button className="tour-close" title="退出引导 (Esc)" onClick={quit}>✕</button>
        <div className="tour-icon">{s.icon}</div>
        <div className="tour-title">{s.title}</div>
        <div className="tour-desc">{s.desc}</div>
        {s.tip && <div className="tour-tip">{s.tip}</div>}
        {s.action === "ai" && (
          <button className="primary tour-act" onClick={() => onAction?.("ai")}>
            立即体验：开启 AI 转写
          </button>
        )}
        {s.action === "invite" && (
          <button className="tour-act" onClick={() => onAction?.("invite")}>
            🔗 复制邀请链接
          </button>
        )}
        <div className="tour-foot">
          <div className="tour-dots" aria-label={`第 ${idx + 1} 步，共 ${TOUR_STEPS.length} 步`}>
            {TOUR_STEPS.map((t, i) => (
              <button
                key={t.id}
                className={`tour-dot${i === idx ? " on" : ""}`}
                title={`第 ${i + 1} 步`}
                onClick={() => setIdx(i)}
              />
            ))}
          </div>
          <div className="tour-btns">
            <button className="tour-skip" onClick={quit}>跳过引导</button>
            {idx > 0 && <button onClick={() => go(-1)}>上一步</button>}
            {last
              ? <button className="primary" onClick={quit}>完成</button>
              : <button className="primary" onClick={() => go(1)}>下一步</button>}
          </div>
        </div>
      </div>
    </>
  );
}

// 会议问答共享组件(会中面板 MeetingRoom 与历史抽屉 MeetingHistory 共用)
//
// 为什么抽出来: 两处此前各维护一份输入卡与欢迎卡, 而"输入 / 指定发言人"这套交互
// (斜杠菜单 / 发言人胶囊 / 光标重设)是纯 UI 状态机, 不依赖任何一方特有数据。双份实现
// 意味着每次交互调整都要记得改两处, 且很可能只改了一处 —— 问答是最常被打扰的功能,
// 界面行为不一致比没有更糟。
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { avColor } from "./avatarColor.js";

/**
 * 会中/历史那套默认文案。刻意做成常量而不是散在 JSX 里的字面量: 平台侧(跨纪要问答)
 * 复用同一套输入卡/欢迎卡, 它要盖掉的是"本场会议"这个前提 —— 两处都改字面量的话,
 * 共享实现就又退化成两份了(参数化 + 默认值不变, 才是"只有一处实现"能长期成立的前提)。
 */
const SUMMARIZE_QUESTION = "请生成本次会议的总结。";
const DEFAULT_COMPOSER_QUICK = { label: "📝 总结会议", question: SUMMARIZE_QUESTION };

/**
 * 底部输入卡: 渐变描边 + 「📝 总结会议」快捷 chip + 圆形发送 + / 斜杠指定发言人。
 * 发言人作为胶囊独立展示(不混进文本), 提交时经 onAsk(question, speaker) 交回调用方;
 * speaker 会作为服务端过滤参数(见 MeetingRoom 的注释: 它本该是过滤条件而非提示词)。
 *
 * @param {object} p
 * @param {string[]} [p.speakers] 可指定的发言人(发过言的人)
 * @param {boolean} [p.busy]     有请求在飞(禁用输入与按钮)
 * @param {(question:string, speaker:string|null)=>void} [p.onAsk] 提交回调
 * @param {string|null|false} [p.placeholder] 输入框提示语; 不传按"有没有发言人可选"给默认
 * @param {{label:string,question:string}|null} [p.quick] 快捷提问 chip; 传 null 隐藏
 *   (平台跨纪要问答没有"本场会议"可总结, 留着那颗按钮等于挂一个必然答非所问的动作)
 */
export function QaComposer({ speakers = [], busy = false, onAsk, placeholder, quick = DEFAULT_COMPOSER_QUICK }) {
  const [input, setInput] = useState("");
  const [speaker, setSpeaker] = useState(null);
  // 斜杠菜单(输入 / 唤起发言人列表): open=是否展开, idx=键盘高亮项, filter=/ 后的过滤串
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const [slashFilter, setSlashFilter] = useState("");
  const inputRef = useRef(null); // 斜杠菜单插入 @姓名 后要重设光标
  const slashItemsRef = useRef(null); // 滚动窗(.qa-slash-items 有 max-height)

  // 键盘导航要把高亮项保持在滚动窗内: 列表有 max-height, 高亮移出可见区后
  // 用户看不到选中在动, "按到末尾再按回第一行"看起来像乱跳。
  // block:"nearest" 让已在窗内的项(含鼠标悬停改 idx)完全不产生滚动。
  useEffect(() => {
    if (!slashOpen) return;
    slashItemsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [slashIdx, slashOpen]);

  // 候选: 按 / 后输入的子串过滤(不区分大小写)
  const slashList = useMemo(() => {
    const f = slashFilter.trim().toLowerCase();
    return f ? speakers.filter((s) => s.toLowerCase().includes(f)) : speakers;
  }, [speakers, slashFilter]);

  // 选中发言人: 清掉 "/xxx" 片段, 发言人作为胶囊独立展示(不写进输入文本), 光标回到文本
  const insertSpeaker = useCallback((name) => {
    const cur = inputRef.current?.value ?? input;
    setInput(cur.replace(/(^|\s)\/\S*$/, "$1"));
    setSpeaker(name);
    setSlashOpen(false);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        const n = el.value.length;
        el.setSelectionRange(n, n);
      }
    });
  }, [input]);

  const submit = useCallback(() => {
    const q = input.trim();
    if (!q || busy) return;
    const s = speaker;
    // 发言人是"本轮提问"的范围, 不跨轮沿用 —— 否则下一问悄悄继承上一问的过滤,
    // 而界面上已看不到胶囊, 会变成"我问全场、它只答某人"且无从察觉。
    setInput("");
    setSpeaker(null);
    onAsk?.(q, s);
  }, [input, speaker, busy, onAsk]);

  return (
    <form className="qa-composer" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      {/* 斜杠菜单: 定位在输入卡上方, 不挤压布局 */}
      {slashOpen && (
        <div className="qa-slash" role="listbox" aria-label="选择发言人">
          <div className="qa-slash-title">🙋 选择发言人{slashFilter ? `（匹配“${slashFilter}”）` : ""}</div>
          {slashList.length ? (
            <div className="qa-slash-items" ref={slashItemsRef}>
              {slashList.map((s, i) => (
                <button
                  key={s}
                  type="button"
                  role="option"
                  aria-selected={i === slashIdx}
                  className={`qa-slash-item${i === slashIdx ? " sel" : ""}`}
                  onMouseEnter={() => setSlashIdx(i)}
                  onClick={() => insertSpeaker(s)}
                >
                  <span className="qa-slash-dot" style={{ background: avColor(s) }} />
                  <span className="qa-slash-name">{s}</span>
                  {i === slashIdx && <span className="qa-slash-enter">Enter ↵</span>}
                </button>
              ))}
            </div>
          ) : (
            <div className="qa-slash-empty">暂无匹配的发言人</div>
          )}
        </div>
      )}
      <div className="qa-composer-box">
        <div className="qa-composer-inner">
          <div className={`qa-input-row${speaker ? " has-pill" : ""}`}>
            {speaker && (
              <span className="qa-pill" style={{ borderColor: avColor(speaker) }}>
                <span className="qa-slash-dot" style={{ background: avColor(speaker) }} />
                {speaker}
                <button
                  type="button"
                  className="qa-pill-x"
                  aria-label={`取消限定 ${speaker}`}
                  onMouseDown={(e) => e.preventDefault() /* 别抢走 textarea 焦点 */}
                  onClick={() => setSpeaker(null)}
                >
                  ×
                </button>
              </span>
            )}
            {/* 这里刻意保留裸 textarea, 没换成 antd Input.TextArea(平台侧"交互件一律
                antd"的边界在 QaComposer 上止步): ① 本组件与会议室/历史抽屉共用, 换成
                antd 会把浅色主题带进那套深色界面; ② antd 的 ref 指向的是包装实例,
                .value/setSelectionRange 要改走 .resizableTextArea.textArea, 而下面
                insertSpeaker 正是靠直接操作原生 textarea 才能把光标放回文本末尾。
                斜杠菜单是键盘状态机, 换控件的收益为零、回归风险却是全体问答。 */}
            <textarea
              ref={inputRef}
              className="qa-input"
              rows={2}
              value={input}
              onChange={(e) => {
                const v = e.target.value;
                setInput(v);
                // 斜杠菜单: 输入以 / 结尾(或 / 前只有空白, / 后可跟过滤子串)时展开。
                // 没有候选人(speakers 为空, 例如平台跨纪要问答)时不展开 —— 否则会弹出一个
                // 只有"暂无匹配的发言人"的空菜单, 看起来像坏了。
                const m = v.match(/(^|\s)\/([^\s/]*)$/);
                if (m && speakers.length) {
                  setSlashFilter(m[2] ?? "");
                  setSlashIdx(0);
                  setSlashOpen(true);
                } else {
                  setSlashOpen(false);
                }
              }}
              onKeyDown={(e) => {
                // 斜杠菜单展开时优先处理导航/确认, 不触发发送
                if (slashOpen) {
                  if (e.key === "ArrowDown" && slashList.length) {
                    e.preventDefault();
                    setSlashIdx((i) => (i + 1) % slashList.length);
                    return;
                  }
                  if (e.key === "ArrowUp" && slashList.length) {
                    e.preventDefault();
                    setSlashIdx((i) => (i - 1 + slashList.length) % slashList.length);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setSlashOpen(false);
                    return;
                  }
                  if ((e.key === "Enter" && !e.shiftKey || e.key === "Tab") && slashList.length) {
                    e.preventDefault();
                    insertSpeaker(slashList[Math.min(slashIdx, slashList.length - 1)]);
                    return;
                  }
                }
                // 胶囊整体删除: 光标停在文本最前(含输入框已空)时退格删掉整个发言人。
                // 名字不在 textarea 里, 浏览器无从代删 —— 不拦下这一次按键, 表现就是
                // "退格按了没反应", 用户会以为界面卡住。
                if (
                  e.key === "Backspace" && speaker &&
                  e.target.selectionStart === 0 && e.target.selectionEnd === 0
                ) {
                  e.preventDefault();
                  setSpeaker(null);
                  return;
                }
                // Enter 发送, Shift+Enter 换行
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (!busy && input.trim()) submit();
                }
              }}
              placeholder={
                speaker
                  ? "向这位发言人提问…"
                  : placeholder ??
                    (speakers.length ? "输入你感兴趣的内容，输入 / 可指定发言人" : "输入你感兴趣的内容，回车发送")
              }
              disabled={busy}
            />
          </div>
          <div className="qa-composer-bar">
            {quick ? (
              <button type="button" className="qa-chip" disabled={busy} onClick={() => onAsk?.(quick.question, null)}>
                {quick.label}
              </button>
            ) : null}
            {/* 刻意不再逐个列出发言人: 一人一枚 chip 会把工具栏挤满
                (人一多就换行成一片), 且与输入 / 选人是同一件事的两个入口。
                限定发言人统一走输入框的 / + 胶囊, 它会真正参与服务端过滤。 */}
            <button className="qa-send" type="submit" disabled={busy || !input.trim()} title="发送">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="22" y1="2" x2="11" y2="13" />
                <polygon points="22 2 15 22 11 13 2 9 22 2" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}

/**
 * 空态欢迎卡: 助手介绍 + 「总结会议」按钮 + 观点总结发言人 + 输入提示。
 * 空态下没有可回看的问答流, 用这张卡把"能做什么"一次讲清, 并给出最常用的一键总结。
 *
 * 四个文案位(intro/quick/speakerTips/hint)都可以被调用方换掉或关掉, 默认值就是
 * 会中/历史原来那段硬编码 —— 平台的「跨纪要检索」没有"本场会议", 拿同一张卡却挂着
 * "总结本次会议 / 观点总结"是错的, 但为它另画一张空态卡更是错的(两处实现必然漂移)。
 *
 * @param {object} p
 * @param {number} [p.count]     本场转写条数(按钮副标)
 * @param {string[]} [p.speakers] 发过言的人(观点总结 chips; 空则显示"有人发言后")
 * @param {boolean} [p.busy]
 * @param {(question:string, speaker?:string|null)=>void} [p.onAsk]
 * @param {string} [p.intro]     首行介绍文案
 * @param {{label:string,sub?:string,question:string}|false|null} [p.quick] 一键提问按钮
 * @param {boolean} [p.speakerTips] 是否展示"观点总结"那一块(无发言人概念时关掉)
 * @param {string|false|null} [p.hint] 末行输入提示
 */
export function QaWelcome({
  count = 0,
  speakers = [],
  busy = false,
  onAsk,
  intro = "👋 嗨，这里是会议AI，可以实时总结会议内容，回答各种会议相关问题",
  quick,
  speakerTips = true,
  hint,
}) {
  const quickCard =
    quick === undefined
      ? { label: "📝 总结会议内容：快速回顾会议", sub: `基于本场会议 ${count} 条转写记录`, question: SUMMARIZE_QUESTION }
      : quick;
  const hintText =
    hint === undefined ? "💬 也可以直接在下方输入问题，例如：这次会议决定了什么？" : hint;

  return (
    <div className="qa-welcome">
      <div className="qa-welcome-hi">{intro}</div>
      {quickCard ? (
        <button className="qa-quick" disabled={busy} onClick={() => onAsk?.(quickCard.question, null)}>
          {quickCard.label}
          {quickCard.sub ? <span className="qa-quick-sub">{quickCard.sub}</span> : null}
        </button>
      ) : null}
      {speakerTips ? (
        speakers.length > 0 ? (
          <div className="qa-quick qa-quick-speakers">
            🙋 观点总结：选择发言人，总结其观点与立场
            <div className="qa-spk-row">
              {speakers.map((s) => (
                <button key={s} className="qa-spk-chip" disabled={busy} title={`总结 ${s} 的观点`}
                  onClick={() => onAsk?.(`请只总结「${s}」在本次会议中的观点和立场。`, s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="qa-quick qa-quick-off">🙋 观点总结：有人发言后可总结其观点</div>
        )
      ) : null}
      {hintText ? <div className="qa-quick qa-quick-off">{hintText}</div> : null}
    </div>
  );
}

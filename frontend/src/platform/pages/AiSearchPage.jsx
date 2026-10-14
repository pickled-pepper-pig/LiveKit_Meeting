// AI 跨纪要检索(/ai) —— 原型 PAGES.ai(第 1629-1663 行)的 React 版
//
// 版面与原型一致: 一个卡片, 卡头是标题 + 聚焦态/范围切换 + 两个数字 pill, 卡体是
// 聊天流 + 「试试」+ 输入卡。原型这一页**没有**关键词检索栏(关键词检索在纪要管理库,
// 走的是同一条 listMinuteRows 谓词), 所以这里也不摆一份第二入口。
//
// 与原型唯一刻意保留的实现差: 输入卡复用会中那套共享组件(meeting/QaShared.jsx 的
// QaComposer)。项目规则是"改问答交互只改一处", 而原型这里是裸 textarea + ask() ——
// 照搬会长出第二套光标重设/胶囊/斜杠菜单逻辑, 那些已经在会中调圆的问题会被重新踩一遍。
// 共享组件在浅色平台下的配色中和见 pages/peripherals.css 顶部。空态卡是纯静态文案
// (原型逐字), 不承载交互, 所以按原型内联而不是套 QaWelcome。
//
// 两条口径必须写在这里以免后来者"顺手优化"掉:
//   1) 召回集由服务端按当前身份收敛(/api/platform/qa 内部与列表同源鉴权), 前端只是
//      转达问题; vis=meta 的篇目连摘要都不参与召回 —— 检索侧泄漏正文是这个功能最坏的
//      一种事故。
//   2) 收尾 chunk 的 coverage 一定要展示: 没有"依据 N 篇 / 已截断 / M 篇上锁", 一个残缺
//      的答案与一个答错的答案在界面上长得一样。
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "antd";
import { QaComposer } from "../../meeting/QaShared.jsx";
import Markdown from "../../meeting/Markdown.jsx";
import { useMinutes } from "../MinutesContext.jsx";
import { askPlatformQaStream, getMinute, getPlatformStats, listMyQa } from "../api.js";
import useResource from "../useResource.js";
import { PLATFORM_PATHS } from "../routes.jsx";
import ScopeChip from "../components/ScopeChip.jsx";
import { Loading } from "../components/PageState.jsx";
import Icon from "../icons.jsx";
import "./peripherals.css";

/**
 * 前端应答看门狗。后端没有超时(跨库取材 + LLM 流式), 而 fetch 一旦卡在流上不会自己报错,
 * 界面就永远停在"思考中" —— 90s 是给"整库检索 + 长答案"留的余量, 到点先明说超时并放开输入,
 * 迟到的增量因为 settled 闸门被丢弃(不再往已经判失败的那轮里写字)。
 */
const QA_TIMEOUT_MS = 90_000;

/** 「试试」一排给几条(原型 AI_SUGGEST 就是 5 条) */
const SUGGEST_MAX = 5;

/** 原型 initials(): 取名字里第一个汉字或字母, 只有它才配进 30px 的头像方块 */
const initials = (n) => String(n || "").replace(/[^一-龥a-zA-Z]/g, "").slice(0, 1) || "?";


/**
 * 「仅管理员可见」的落地页态。
 *
 * 为什么放在本页导出: 组件不能进 routes.jsx —— 那里一旦 import 页面就会形成
 * routes → PlatformShell → 页面 → routes 的循环依赖。集团概览与本页都可能用到,
 * 与其为它单独再开一个文件, 不如让两个同为"外围页"的模块共用这一处。
 *
 * 三条分支都是"看得见的原因": 识别中 / 识别失败 / 确认不是管理员。
 * 静默跳回工作台会被读成"菜单坏了", 白屏更糟 —— 用户不知道自己缺什么。
 */
export function AdminGate() {
  const { isAdmin, meLoading, meError, identity, reloadMe } = useMinutes();
  if (isAdmin) return null;
  if (meLoading && !identity) return <div className="page"><Loading text="正在识别你的身份…" /></div>;
  return (
    <div className="page">
      <div className="locked">
        <div className="li"><Icon name="lock" /></div>
        <h3>该模块仅管理员可见</h3>
        <p>
          集团概览的分母是「当前范围内的全部纪要」，包含你没有权限阅读正文的篇目，
          因此只对管理员开放。你自己的工作台与纪要管理库看到的数字都是「按你」的口径，两者本来就不该相等。
        </p>
        <p className="muted" style={{ fontSize: "12px" }}>
          当前身份：{identity || "未登录（匿名）"}
          {meError ? `　身份接口最后一次报错：${meError}` : ""}
        </p>
        <div style={{ marginTop: 12 }}>
          <Button size="small" onClick={reloadMe}>重新识别身份</Button>
        </div>
      </div>
    </div>
  );
}

/**
 * 回答的依据与局限(收尾 chunk 的 coverage)。totalSegs/coveredSegs 在跨纪要问答里恒为 0, 不参与展示。
 *
 * 尾那条"另有 N 篇未纳入本次检索"是原型的固定收口(answerOf 的 tail), 不是可选装饰:
 * 可见范围里有正文上锁的篇目时, 答案天然只是"你有权看到的全部答案", 不写出来就会被读成"全库就这些"。
 */
function Coverage({ cov, titles, onOpen }) {
  if (!cov) return null;
  const codes = (Array.isArray(cov.codes) ? cov.codes : []).filter(Boolean);
  const locked = (Array.isArray(cov.locked) ? cov.locked : []).filter(Boolean);
  const n = cov.minutes ?? codes.length;
  if (!n && !locked.length) return null;
  return (
    <>
      <div className="cov-line">
        {n ? <span className="pill"><Icon name="lib" />依据 {n} 篇纪要</span> : null}
        {cov.truncated ? (
          <span className="pill" style={{ color: "var(--orange)", borderColor: "#f2d9b3" }}>
            <Icon name="warn" />材料超出上下文预算，已截断后作答
          </span>
        ) : null}
        {cov.speaker ? <span className="pill"><Icon name="people" />仅 {cov.speaker} 的发言</span> : null}
      </div>
      {codes.length ? (
        <span className="cite">
          <span className="ct">原文出处（点击查看对应段落与录音位置）</span>
          {codes.map((c) => (
            <a key={c} onClick={() => onOpen(c)}>
              <Icon name="doc" />{c}{titles[c] ? ` · ${String(titles[c]).slice(0, 14)}` : ""}
            </a>
          ))}
        </span>
      ) : null}
      {locked.length ? (
        <div className="snote" style={{ marginTop: 9 }}>
          <Icon name="lock" />　另有 <b>{locked.length}</b> 篇在可见范围内的纪要未纳入本次检索
          —— 它们的正文对你上锁。这里给出的不是「全部答案」，只是「你有权看到的全部答案」。
        </div>
      ) : null}
    </>
  );
}

/** 一轮问答：提问在右、回答在左(原型 .msg.me/.msg.ai 的结构; 范围是提问那一刻的范围) */
function Turn({ t, me, titles, onOpenCode }) {
  return (
    <>
      <div className="msg me">
        <span className="av">{initials(me)}</span>
        <div className="bx">
          <div className="who">{me}</div>
          <div className="bub">{t.q}</div>
        </div>
      </div>
      <div className="msg ai">
        <span className="av"><Icon name="ai" /></span>
        <div className="bx">
          <div className="who">纪要检索助手{t.scope ? ` · 范围 ${t.scope}` : ""}</div>
          <div className="bub">
            {t.pending && !t.a ? (
              <span className="qa-thinking"><span className="qa-spinner" />思考中…</span>
            ) : (
              <>
                <Markdown md={t.a || "（空）"} />
                {t.pending ? <span className="qa-cursor" /> : null}
              </>
            )}
            {!t.pending && !t.failed ? <Coverage cov={t.coverage} titles={titles} onOpen={onOpenCode} /> : null}
          </div>
          {t.failed ? <div className="qa-coverage-note">{t.failText}</div> : null}
        </div>
      </div>
    </>
  );
}

/**
 * 空态(原型 PAGES.ai 的 .empty, 第 1637-1640 行)。
 *
 * 那句"检索范围限定在「X」内你可读正文的 N 篇纪要"里的 N 来自 /stats 的 mine.visibleFull,
 * 统计没回来时不能拿 0 顶上(0 篇是"你这库是空的"的意思, 与"还没数完"是两回事),
 * 所以那一小句整个省掉, 只留下不依赖数字的后半句。
 */
function EmptyState({ scopeName, readable, lockedN }) {
  return (
    <div className="empty" style={{ padding: "44px 20px" }}>
      <div
        style={{
          width: 44,
          height: 44,
          borderRadius: 13,
          background: "linear-gradient(135deg,#eef3ff,#f5efff)",
          border: "1px solid #d9e3fb",
          color: "var(--pri)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          margin: "0 auto 12px",
        }}
      >
        <Icon name="ai" />
      </div>
      <div style={{ fontSize: "13.4px", fontWeight: 600, color: "var(--t2)" }}>就你有权阅读的纪要与转写原文提问</div>
      <div className="snote" style={{ marginTop: 5 }}>
        检索范围限定在「{scopeName}」内你可读正文的{readable === null ? "纪要" : ` ${readable} 篇纪要`}
        {lockedN ? `；另有 ${lockedN} 篇仅目录可见，不会进入召回` : ""}。回答附原文出处，可跳转到对应录音时间轴。
      </div>
    </div>
  );
}

export default function AiSearchPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { me, scope, scopeName } = useMinutes();

  // 卡头那两个数字(你可读 N 篇 / M 篇未索引)与空态里的同一句话同源: /stats 的 mine.*
  // 是服务端按当前身份 + 当前范围算好的篇数口径, 前端只搬运不重算。
  // 注: 原型这一行还写着「· K 句转写」, 而 /api/platform/stats 没有跨篇的转写句数合计
  // (mine 只给篇数), 为了一个装饰性数字去翻整库明细不值得, 拿 0 冒充更不行 —— 只显示能给的那半句。
  const stats = useResource(() => getPlatformStats({ scope }), [scope]);
  const mine = stats.data?.mine;
  const readable = mine ? Number(mine.visibleFull ?? 0) : null;
  const lockedN = mine ? Math.max(0, Number(mine.visibleTotal ?? 0) - Number(mine.visibleFull ?? 0)) : null;

  // 聚焦某几篇(codes 非空时问答只在这些篇里召回)。放在地址栏而不是本地 state, 是为了
  // 让详情页的「提问」能把人带到一个可分享、可回退的状态上。
  // 详情页那边的约定是 PLATFORM_PATHS.aiAsk([code], q) → /ai?codes=<档案号>&q=<问题>,
  // 参数名以 routes.jsx 为唯一出处, 本页只读这两个键。
  const focusCodes = useMemo(
    () => (params.get("codes") || "").split(",").map((s) => s.trim()).filter(Boolean),
    [params],
  );

  const [turns, setTurns] = useState([]);
  const turnsRef = useRef([]);
  turnsRef.current = turns; // 给下面的"补标题"effect 读最新值, 又不必把 turns 放进依赖(流式期间每帧都在变)
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // 闭包里的 busy 状态在连续两次快速点击时都还是旧值
  const logRef = useRef(null);

  // 档案号从地址栏/引用里进来时前端不知道标题: 逐码取一次详情只为一行标题,
  // 拿不到就退回只显示编号(卡头的聚焦 pill 与答案下的原文出处都用这张表)。
  const [titles, setTitles] = useState({});
  const triedRef = useRef(new Set());
  useEffect(() => {
    const wanted = new Set(focusCodes);
    turnsRef.current.forEach((t) => {
      (Array.isArray(t.coverage?.codes) ? t.coverage.codes : []).forEach((c) => c && wanted.add(c));
    });
    const missing = [...wanted].filter((c) => !titles[c] && !triedRef.current.has(c));
    if (!missing.length) return undefined;
    missing.forEach((c) => triedRef.current.add(c));
    let alive = true;
    Promise.all(
      missing.map((c) =>
        getMinute(c)
          .then((d) => [c, String(d?.minute?.title ?? "").trim()])
          .catch(() => [c, ""]),
      ),
    ).then((pairs) => {
      if (alive) setTitles((prev) => ({ ...prev, ...Object.fromEntries(pairs.filter(([, n]) => n)) }));
    });
    return () => { alive = false; };
  }, [focusCodes, titles]);

  const focusTitle = focusCodes.length
    ? focusCodes.map((c) => titles[c] || c).join("、")
    : "";

  // 原型的「试试」是 AI_SUGGEST 里写死的 5 条演示问题(客户 A 的样片 / 秋招编制…)。
  // 真实库里没有这些名词, 点了必然空答 —— 一排空答会被读成"这个助手不灵", 而不是
  // "我这库里没这事"。所以取自本人问答留档: listMyQa 只回当前验签身份提过的问题,
  // 一条都没有时整行不渲染(空态比假建议诚实)。这一行没有加载骨架: 它只是提示, 不是数据。
  const qaHist = useResource(() => listMyQa({ limit: 8 }), []);
  const suggests = useMemo(() => {
    const items = Array.isArray(qaHist.data?.items) ? qaHist.data.items : [];
    const seen = new Set();
    const out = [];
    for (const it of items) {
      const q = String(it?.question ?? "").trim();
      if (!q || seen.has(q)) continue;
      seen.add(q);
      out.push(q);
      if (out.length >= SUGGEST_MAX) break;
    }
    return out;
  }, [qaHist.data]);

  const ask = useCallback(async (question, speaker = null) => {
    const text = String(question ?? "").trim();
    if (!text || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const id = `t${Date.now()}`;
    const codes = focusCodes; // 本轮提问的聚焦范围: 发出去之后改地址栏不该回改已提交的那轮
    const askedScope = scopeName; // 回答标的是"当时那轮的范围", 之后切范围不能回头改历史
    setTurns((prev) => [...prev, { id, q: text, a: "", scope: askedScope, pending: true, coverage: null, failed: false, failText: "" }]);
    const patch = (fn) => setTurns((prev) => prev.map((t) => (t.id === id ? fn(t) : t)));
    const scrollToBottom = () => { const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; };
    scrollToBottom();

    let answer = "";
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      patch((t) => ({
        ...t,
        pending: false,
        failed: true,
        failText: `应答超时（${Math.round(QA_TIMEOUT_MS / 1000)} 秒未返回）。可以换个更具体的提法，或用「针对此篇提问」把范围收到一篇上。`,
      }));
      busyRef.current = false;
      setBusy(false);
    }, QA_TIMEOUT_MS);

    try {
      const r = await askPlatformQaStream(
        { question: text, scope, ...(speaker ? { speaker } : {}), ...(codes.length ? { codes } : {}) },
        {
          onDelta: (d) => { if (settled) return; answer += d; patch((t) => ({ ...t, a: answer })); scrollToBottom(); },
          onCoverage: (c) => { if (settled) return; patch((t) => ({ ...t, coverage: c })); },
        },
      );
      if (settled) return;
      settled = true;
      if (r.errored) {
        // errored=true 时 text 是服务端的错误文案, 不是答案 —— 标成失败态而不是当答案铺开,
        // 否则"LLM_API_KEY 未配置"会以正文形式出现, 看起来像助手在胡说。
        patch((t) => ({ ...t, pending: false, failed: true, failText: r.text || "回答失败，可重新提问。" }));
      } else {
        // 问答留档由服务端在回答完成时落库(listMyQa 取的就是它), 前端不再写一份(原型那句
        // QA_LOG.unshift 是演示内存数组的等价物)。
        patch((t) => ({ ...t, a: r.text || "（没有返回内容）", coverage: r.coverage ?? t.coverage, pending: false }));
      }
    } catch (e) {
      if (settled) return;
      settled = true;
      patch((t) => ({ ...t, pending: false, failed: true, failText: `网络错误：${e.message}` }));
    } finally {
      clearTimeout(timer);
      busyRef.current = false;
      setBusy(false);
      scrollToBottom();
    }
  }, [focusCodes, scope, scopeName]);

  // 详情页「提问」带过来的问题: 自动问一次, 并把 q 从地址栏抹掉 ——
  // 留着它会让"刷新一下"变成"再花一次 token 问同一句话"。
  const autoAsked = useRef(false);
  useEffect(() => {
    const q0 = String(params.get("q") || "").trim();
    if (!q0 || autoAsked.current) return;
    autoAsked.current = true;
    ask(q0, null);
    const next = new URLSearchParams(params);
    next.delete("q");
    setParams(next, { replace: true });
  }, [params, ask, setParams]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns]);

  const clearFocus = useCallback(() => {
    const next = new URLSearchParams(params);
    next.delete("codes");
    next.delete("q");
    setParams(next, { replace: true });
  }, [params, setParams]);

  return (
    <div className="page">
      <div className="card">
        <div className="card-hd" style={{ flexWrap: "wrap", rowGap: 6 }}>
          <h3>AI 智能检索</h3><span className="sp" />
          {focusCodes.length ? (
            <>
              <span
                className="pill"
                title="提问将只针对本篇纪要召回"
                style={{ color: "var(--pri)", borderColor: "var(--pri-b)", background: "var(--pri-s)" }}
              >
                <Icon name="ai" />针对《{focusTitle}》<Icon name="x" />
              </span>
              <Button size="small" onClick={clearFocus}>取消聚焦</Button>
            </>
          ) : (
            // 原型只在 概览/管理库/检索 三页的卡头内嵌范围切换器(见 components/ScopeChip.jsx)
            <ScopeChip />
          )}
          {stats.error ? (
            <span className="pill" style={{ color: "var(--orange)", borderColor: "#f2d9b3" }} title="可读篇数取自 /api/platform/stats">
              <Icon name="warn" />篇数统计未就绪
              <Button size="small" onClick={stats.reload}>重试</Button>
            </span>
          ) : (
            <>
              {stats.loading && readable === null ? <span className="pill">篇数统计加载中…</span> : null}
              {readable !== null ? (
                <span className="pill"><Icon name="lib" />你可读 {readable} 篇</span>
              ) : null}
              {lockedN ? (
                <span className="pill" style={{ color: "#a8b1c2", borderColor: "#dfe4ec" }} title="这些篇目只到目录，不会进入召回">
                  <Icon name="lock" />{lockedN} 篇未索引
                </span>
              ) : null}
            </>
          )}
        </div>
        <div className="card-bd ai-chat">
          <div className="chat">
            <div className="chat-log" ref={logRef}>
              {turns.length
                ? turns.map((t) => (
                  <Turn
                    key={t.id}
                    t={t}
                    me={me}
                    titles={titles}
                    onOpenCode={(c) => navigate(PLATFORM_PATHS.minute(c))}
                  />
                ))
                : <EmptyState scopeName={scopeName} readable={readable} lockedN={lockedN} />}
            </div>
            {suggests.length ? (
              <div className="row wrap ai-suggest" style={{ gap: 7, marginBottom: 11 }}>
                <span className="muted" style={{ fontSize: "11.6px" }}>试试</span>
                {suggests.map((s) => (
                  <button type="button" key={s} className="chip" disabled={busy} title={s} onClick={() => ask(s, null)}>
                    {s}
                  </button>
                ))}
              </div>
            ) : null}
            <QaComposer
              // 跨纪要没有"这一场的发言人"名单可列, 传空数组即不弹斜杠菜单;
              // "总结本次会议"那颗快捷钮在这里必然答非所问, 一并关掉。
              speakers={[]}
              busy={busy}
              onAsk={ask}
              quick={null}
              // 原型非聚焦态的提示语带一个演示数据专有的例子(「客户 A 要求的样片节点是哪天？」),
              // 照抄会让人问一句注定空答的话, 所以只留不依赖数据的前半句。
              placeholder={focusCodes.length ? `针对《${focusTitle}》提问，回车发送` : "用自然语言提问，回车发送"}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

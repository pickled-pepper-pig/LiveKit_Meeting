// 审计日志查询页
//
// 入口在创建页(不在历史页内): 它面向的是"管这套系统的人", 不是"回看自己会议的人"。
//
// 三道必须显式呈现给使用者的状态, 不能合并成一句"加载失败":
//   401  -> 口令未填/不对/本部署没启用该功能 => 给口令输入框
//   503  -> 查不到(库不可用或 DB_ENABLED=false 的内存模式) => 明确说"这里查不到",
//           而不是显示空表。空表等于宣称"没有任何操作记录", 那是假的安全感。
//   200 + 0 条 -> 才是真的没有命中记录
//
// ActorKnown 列必须展示: 它区分「join token 验签出的身份」与「无从校验的自报值」。
// 混在一列里就等于没有审计 —— 看的人无法判断某一条能不能信。
import React, { useCallback, useEffect, useMemo, useState } from "react";
import silanLogo from "../assets/silan.png";
import { Pager, RANGE_PRESETS, rangeBounds } from "./MeetingHistory.jsx";
import { fmtDateTime } from "../core/api/recording.js";
import {
  AUDIT_ACTIONS,
  auditActionLabel,
  getAuditToken,
  getAuditViewer,
  listAuditLogs,
  setAuditToken,
  setAuditViewer,
} from "../core/api/audit.js";

const KNOWN_TITLE =
  "身份来自验签通过的 join token, 可信";
const UNKNOWN_TITLE =
  "身份为自报值或无从校验(例如会议已结束、房间已销毁时的操作), 仅作线索, 不可作为定责依据";

export default function AuditLogView({ onBack }) {
  const [token, setToken] = useState(getAuditToken());
  const [viewer, setViewer] = useState(getAuditViewer());
  // 口令闸门状态: "unknown" 表示还没试过一次, 不预设失败也不预设成功
  const [gated, setGated] = useState("unknown");

  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [unavailable, setUnavailable] = useState(null);

  const [action, setAction] = useState("");
  const [actor, setActor] = useState("");
  const [room, setRoom] = useState("");
  const [knownOnly, setKnownOnly] = useState(false);
  const [range, setRange] = useState("7d");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  // 口令是在请求时现读 sessionStorage 的(不是 React state), 改完不会自动重查;
  // 且 page 可能本来就是 1, 靠 setPage(1) 唤不起 effect —— 用显式计数器强制重跑一次
  const [nonce, setNonce] = useState(0);

  const [lo, hi] = rangeBounds(range, from, to);
  const fromMs = Number.isFinite(lo) ? lo : null;
  const toMs = Number.isFinite(hi) ? hi : null;

  useEffect(() => { setPage(1); }, [action, actor, room, knownOnly, range, from, to, pageSize]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnavailable(null);
    try {
      const d = await listAuditLogs({
        page, pageSize, action, actor, room, knownOnly, from: fromMs, to: toMs,
      });
      setRows(d.rows ?? []);
      setTotal(d.total ?? 0);
      setGated("ok");
    } catch (e) {
      if (e.status === 401) setGated("denied");
      else if (e.status === 503) { setUnavailable(e.message); setGated("ok"); }
      else setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, action, actor, room, knownOnly, fromMs, toMs]);

  useEffect(() => { load(); }, [load, nonce]);

  // 越界页回退(与历史页同一处理)
  useEffect(() => {
    if (!loading && !error && !unavailable && rows.length === 0 && total > 0 && page > 1) setPage(page - 1);
  }, [loading, error, unavailable, rows.length, total, page]);

  const applyCredentials = useCallback(() => {
    setAuditToken(token.trim());
    setAuditViewer(viewer.trim());
    setGated("unknown");
    setPage(1);
    setNonce((n) => n + 1);
  }, [token, viewer]);

  // 当前结果里出现了哪些 actor —— 给"只看某人"一个免手输的入口
  const actorChips = useMemo(() => {
    const s = new Map();
    for (const r of rows) {
      const k = r.actor || "(无身份)";
      s.set(k, (s.get(k) ?? 0) + 1);
    }
    return [...s.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  }, [rows]);

  return (
    <div className="hist-wrap">
      <div className="hist-card wide">
        <div className="hist-head">
          <div className="pj-brand">
            <img className="pj-logo" src={silanLogo} alt="SiLan" title="SiLan" />
            <h1>审计日志</h1>
          </div>
        </div>

        {/* 口令闸门: 只在从未成功过或被拒时才占版面。已通过后这行收起,
            免得每次查询都在眼前提醒"这是共享口令"反而诱导用户把它抄到别处。 */}
        {gated !== "ok" && (
          <div className="audit-gate">
            <div className="audit-gate-tip">
              {gated === "denied"
                ? "口令无效，或本部署未启用审计查询（服务端需配置 AUDIT_VIEW_TOKEN）。"
                : "查看审计需要只读口令。它是共享凭据、无法区分个体，本次查看本身也会被记入审计。"}
            </div>
            <div className="audit-gate-form">
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && applyCredentials()}
                placeholder="查看口令"
                autoComplete="off"
              />
              <input
                value={viewer}
                onChange={(e) => setViewer(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && applyCredentials()}
                placeholder="我是谁（写入审计记录）"
              />
              <button className="primary" onClick={applyCredentials}>进入</button>
            </div>
          </div>
        )}

        {gated === "ok" && (
          <>
            <div className="hist-toolbar">
              <div className="hist-ranges">
                {RANGE_PRESETS.map((r) => (
                  <button
                    key={r.key}
                    className={`hist-range${range === r.key ? " on" : ""}`}
                    onClick={() => setRange(r.key)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
              {range === "custom" && (
                <div className="hist-dates">
                  <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
                  <span>—</span>
                  <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
                </div>
              )}
              <div className="hist-tools">
                <select value={action} onChange={(e) => setAction(e.target.value)} title="按动作筛选">
                  {AUDIT_ACTIONS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
                </select>
                <input
                  className="hist-filter"
                  value={actor}
                  onChange={(e) => setActor(e.target.value)}
                  placeholder="按操作者筛选…"
                />
                <input
                  className="hist-filter"
                  value={room}
                  onChange={(e) => setRoom(e.target.value)}
                  placeholder="按房间筛选…"
                />
                <label className="audit-known" title={`只保留身份经 join token 验签的记录。${KNOWN_TITLE}`}>
                  <input
                    type="checkbox"
                    checked={knownOnly}
                    onChange={(e) => setKnownOnly(e.target.checked)}
                  />
                  仅可信身份
                </label>
                <button onClick={load}>刷新</button>
                <button onClick={onBack}>返回</button>
              </div>
            </div>

            {actorChips.length > 1 && (
              <div className="audit-chips">
                <span className="audit-chips-label">本页操作者：</span>
                {actorChips.map(([name, n]) => (
                  <button
                    key={name}
                    className={`audit-chip${actor === name ? " on" : ""}`}
                    // 「(无身份)」不是真身份, 点它等于查 actor='(无身份)' 必然零命中
                    onClick={() => setActor(name === "(无身份)" ? "" : name)}
                    title={name === "(无身份)" ? "清空操作者筛选" : `只看 ${name}`}
                  >
                    {name} <em>{n}</em>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {loading && <div className="hint">加载中…</div>}
        {error && <div className="hint" style={{ color: "var(--warn)" }}>查询失败：{error}</div>}
        {/* 与"零条命中"严格区分: 这里查不到 != 没有人做过任何操作 */}
        {unavailable && !loading && (
          <div className="hint" style={{ color: "var(--danger)" }}>
            审计日志当前不可查询：{unavailable}
            <div className="hint-sub">
              这是「查不到」而不是「没有记录」—— 内存模式（DB_ENABLED=false）下审计只写进程日志、未落库。
            </div>
          </div>
        )}
        {gated === "ok" && !loading && !error && !unavailable && total === 0 && (
          <div className="hint">该条件下没有操作记录。放宽时间范围或清空筛选再试。</div>
        )}

        {rows.length > 0 && (
          <>
            <div className="hist-table-wrap">
              <table className="hist-table audit-table">
                <colgroup>
                  <col className="w-time" />
                  <col className="w-actor" />
                  <col className="w-action" />
                  <col className="w-room" />
                  <col className="w-target" />
                  <col className="w-result" />
                </colgroup>
                <thead>
                  <tr>
                    {/* 库里按 UTC 存(SYSUTCDATETIME), 但驱动带回的是带时区的 datetime,
                        fmtDateTime 渲染成**本地**时间 —— 表头标 UTC 会误导对时间的人。 */}
                    <th>时间</th>
                    <th>操作者</th>
                    <th>动作</th>
                    <th>房间</th>
                    <th>对象 / 详情</th>
                    <th>结果</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td className="dur">{fmtDateTime(r.createdAt)}</td>
                      <td>
                        <span className="audit-actor" title={r.actorKnown ? KNOWN_TITLE : UNKNOWN_TITLE}>
                          {r.actor || "—"}
                          {/* 成色标记: 可信身份不打标记, 存疑的显式标出。
                              宁可视觉上刺眼, 也不能让看的人以为两者可信度相同。 */}
                          {!r.actorKnown && <span className="audit-unverified">存疑</span>}
                        </span>
                      </td>
                      <td>{auditActionLabel(r.action)}</td>
                      <td>{r.room || "—"}</td>
                      <td className="audit-detail" title={`${r.target ?? ""}\n${r.detail ?? ""}\nIP: ${r.ip ?? "—"}\nUA: ${r.userAgent ?? "—"}`}>
                        {r.target && <span className="audit-target">{r.target}</span>}
                        {r.detail && <span className="audit-detail-text">{r.detail}</span>}
                        {!r.target && !r.detail && "—"}
                      </td>
                      <td>
                        <span className={`audit-result ${r.result === "ok" ? "ok" : "fail"}`}>{r.result}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager
              page={page}
              pageSize={pageSize}
              total={total}
              onPage={setPage}
              onPageSize={setPageSize}
              sizes={[20, 50, 100]}
            />
          </>
        )}
      </div>
    </div>
  );
}

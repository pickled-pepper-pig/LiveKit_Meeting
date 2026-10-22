// 「邀请他人」弹窗: 两种邀请姿势并存
//   1) 站内通知 —— 从门户组织架构里多选同事, 确认后对方「消息中心」收到带服务端现签链接的通知
//      (对外文案一律说「消息中心」, 别说"铃铛": 那是门户那个图标, 不是这个功能的名字)
//   2) 复制链接 —— 原有能力: 现签一枚邀请凭证复制到剪贴板(由父组件的 invite 回调完成,
//      连带把凭证同步进地址栏, 保持"复制地址栏喊人"的习惯不破)
// 组织架构数据来自门户后端(/portal/auth/directory), 经 token-service 以 app 凭证转发,
// 前端不持有任何门户凭证; 入会链接由服务端拼装, 弹窗只提交"选了谁"。
import React, { useEffect, useMemo, useState } from "react";
import { fetchOrgDirectory, peekOrgDirectory, inviteNotify } from "../core/api/joinToken.js";

const MAX_RECIPIENTS = 50; // 与服务端裁剪上限一致
const RENDER_CAP = 200;    // 门户近 2000 人: 不缩范围时只渲染前 200 行, 提示用搜索/选部门

/** 收集某部门节点及其全部子孙的 id: 选中部门 = 该部门及下级的人都可见 */
function collectDeptIds(node, acc = new Set()) {
  if (!node) return acc;
  acc.add(node.id);
  (node.children || []).forEach((c) => collectDeptIds(c, acc));
  return acc;
}

function findDept(nodes, id) {
  for (const n of nodes || []) {
    if (n.id === id) return n;
    const hit = findDept(n.children, id);
    if (hit) return hit;
  }
  return null;
}

function DeptNode({ node, depth, selDeptId, onSelect, autoExpand }) {
  // 搜索时默认展开(见调用处的 autoExpand): 命中的部门常埋在三四级里, 不展开等于没搜到
  const [open, setOpen] = useState(!!autoExpand || depth === 0);
  const kids = node.children || [];
  return (
    <div>
      <div className={`inv-dept-row${selDeptId === node.id ? " on" : ""}`} style={{ paddingLeft: 6 + depth * 14 }}>
        {kids.length > 0 ? (
          <button type="button" className="inv-caret" onClick={() => setOpen(!open)}>{open ? "▾" : "▸"}</button>
        ) : (
          <span className="inv-caret" />
        )}
        <button type="button" className="inv-dept-name" onClick={() => onSelect(node)}>{node.label}</button>
      </div>
      {open && kids.length > 0 && kids.map((c) => (
        <DeptNode key={c.id} node={c} depth={depth + 1} selDeptId={selDeptId} onSelect={onSelect} autoExpand={autoExpand} />
      ))}
    </div>
  );
}

export default function InviteDialog({ room, showState, invite, onClose }) {
  // 目录在进会议室时就预取过了(见 MeetingRoom 的 prefetchOrgDirectory), 命中缓存则直接出
  // 名单、连一帧加载态都不必画; 没命中(直开本页/预取失败/预取还在路上)才走下面的 load。
  const cached = peekOrgDirectory();
  const [tab, setTab] = useState("notify"); // notify | link
  const [loading, setLoading] = useState(!cached);
  const [loadErr, setLoadErr] = useState("");
  const [depts, setDepts] = useState(cached?.depts || []);
  const [users, setUsers] = useState(cached?.users || []);
  const [selDept, setSelDept] = useState(() => {
    const first = cached?.depts?.[0];
    return first ? { id: first.id, label: first.label } : null; // 与 load() 同口径: 默认选中首个顶层部门
  });
  const [kw, setKw] = useState("");
  const [deptKw, setDeptKw] = useState(""); // 组织架构自己的过滤词(与右栏的人员搜索互不干扰)
  const [picked, setPicked] = useState([]); // [{key, name, employeeId, deptName}]
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoading(true);
    setLoadErr("");
    try {
      const d = await fetchOrgDirectory();
      const ds = Array.isArray(d?.depts) ? d.depts : [];
      const us = Array.isArray(d?.users) ? d.users : [];
      setDepts(ds);
      setUsers(us);
      // 默认选中第一个顶层部门, 免得右栏 2000 行全量铺开
      if (ds.length) {
        setSelDept({ id: ds[0].id, label: ds[0].label });
      }
    } catch (e) {
      setLoadErr(e?.message || "组织架构获取失败");
    } finally {
      setLoading(false);
    }
  };
  // 预取仍在路上时 cached 也是 null, 这里照样调 load(): fetchOrgDirectory 内部会并到
  // 同一枚进行中的请求上, 不会重复打门户。
  useEffect(() => { if (!cached) load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const visibleUsers = useMemo(() => {
    const k = kw.trim();
    if (k) {
      return users.filter((u) =>
        String(u.nickName ?? "").includes(k) ||
        String(u.userName ?? "").includes(k) ||
        String(u.employeeId ?? "").includes(k));
    }
    if (selDept) return users.filter((u) => collectDeptIds(findDept(depts, selDept.id)).has(u.deptId));
    return users;
  }, [kw, users, depts, selDept]);

  const pickedKeys = useMemo(() => new Set(picked.map((p) => p.key)), [picked]);

  /**
   * 组织架构按关键词过滤。规则: 命中的节点**只保留自己**(要看它的人去右栏点它), 没命中但
   * 底下有命中的节点保留作路径 —— 否则搜到「器件芯片事业部」却看不出它挂在哪个公司下面。
   */
  const deptTree = useMemo(() => {
    const k = deptKw.trim();
    if (!k) return depts;
    const walk = (nodes) => nodes
      .map((n) => ({ ...n, children: walk(n.children || []) }))
      .filter((n) => String(n.label || "").includes(k) || n.children.length > 0);
    return walk(depts);
  }, [depts, deptKw]);

  const userKey = (u) => `${u.employeeId || ""}|${u.nickName || u.userName || ""}`;
  const addUser = (u) => {
    const key = userKey(u);
    setPicked((prev) => {
      if (prev.some((p) => p.key === key)) return prev;
      if (prev.length >= MAX_RECIPIENTS) {
        showState?.(`一次最多邀请 ${MAX_RECIPIENTS} 人`, 3000);
        return prev;
      }
      return [...prev, {
        key,
        name: u.nickName || u.userName || "",
        employeeId: u.employeeId || "",
        deptName: u.deptName || "",
      }];
    });
  };
  const removeUser = (key) => setPicked((prev) => prev.filter((p) => p.key !== key));

  const allVisiblePicked = visibleUsers.length > 0 && visibleUsers.slice(0, MAX_RECIPIENTS).every((u) => pickedKeys.has(userKey(u)));
  const toggleAll = () => {
    if (allVisiblePicked) {
      const keys = new Set(visibleUsers.map(userKey));
      setPicked((prev) => prev.filter((p) => !keys.has(p.key)));
    } else {
      visibleUsers.slice(0, MAX_RECIPIENTS).forEach(addUser);
    }
  };

  const send = async () => {
    if (!picked.length || busy) return;
    setBusy(true);
    try {
      const { sent } = await inviteNotify(room, picked.map((p) => ({ name: p.name, employeeId: p.employeeId })));
      showState?.(`已发送会议邀请给 ${sent} 位同事，对方可在「消息中心」查看`, 3500);
      onClose?.();
    } catch (e) {
      showState?.(e?.message || "发送失败，请稍后重试", 6000);
    } finally {
      setBusy(false);
    }
  };

  // Esc 关闭(与 ConfirmDialog 同约定)
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !busy) onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const shown = visibleUsers.slice(0, RENDER_CAP);

  return (
    <div className="modal-mask" onClick={() => !busy && onClose?.()}>
      <div className="modal inv-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>邀请他人参会</span>
          <button type="button" className="inv-close" onClick={onClose} title="关闭">×</button>
        </div>
        <div className="inv-tabs">
          <button type="button" className={tab === "notify" ? "on" : ""} onClick={() => setTab("notify")}>发送站内通知</button>
          <button type="button" className={tab === "link" ? "on" : ""} onClick={() => setTab("link")}>复制会议链接</button>
        </div>

        {tab === "notify" && (
          loading ? (
            <div className="modal-body inv-tip">加载组织架构中…</div>
          ) : loadErr ? (
            <div className="modal-body inv-tip inv-err">
              {loadErr}
              <button type="button" onClick={load}>重试</button>
            </div>
          ) : (
            <>
              <div className="inv-cols">
                <div className="inv-pane">
                  <div className="inv-col-title">组织架构</div>
                  <input
                    className="inv-search"
                    placeholder="搜索部门"
                    value={deptKw}
                    onChange={(e) => setDeptKw(e.target.value)}
                  />
                  {/* key 随过滤词变化 = 换一次搜索就把结果整棵展开: 命中项多在三四层, 沿用上一次
                      的收起状态会让它们"搜到了却看不见" */}
                  <div className="inv-scroll" key={`dept-${deptKw.trim()}`}>
                    {deptTree.map((d) => (
                      <DeptNode key={d.id} node={d} depth={0} selDeptId={selDept?.id} autoExpand={!!deptKw.trim()}
                        onSelect={(n) => { setSelDept({ id: n.id, label: n.label }); setKw(""); }} />
                    ))}
                    {!deptTree.length && <div className="inv-tip">没有匹配的部门</div>}
                  </div>
                </div>
                <div className="inv-pane">
                  <div className="inv-col-title">{kw.trim() ? "搜索结果" : selDept?.label || "人员"}</div>
                  <input
                    className="inv-search"
                    placeholder="搜索姓名 / 工号 / 账号"
                    value={kw}
                    onChange={(e) => setKw(e.target.value)}
                  />
                  <div className="inv-scroll">
                    {shown.map((u) => {
                      const key = userKey(u);
                      const on = pickedKeys.has(key);
                      return (
                        <label key={key} className={`inv-user-row${on ? " on" : ""}`}>
                          <input type="checkbox" checked={on} onChange={() => (on ? removeUser(key) : addUser(u))} />
                          <span className="inv-user-name">{u.nickName || u.userName}</span>
                          {u.employeeId && <span className="inv-user-dept">{u.employeeId}</span>}
                          <span className="inv-user-dept">{u.deptName}</span>
                        </label>
                      );
                    })}
                    {!visibleUsers.length && <div className="inv-tip">这里没有在职人员</div>}
                    {visibleUsers.length > RENDER_CAP && (
                      <div className="inv-tip">仅显示前 {RENDER_CAP} 条，请用搜索或选部门缩小范围</div>
                    )}
                  </div>
                  {/* 恒渲染、不足两人时置灰: 原先整只按钮随结果条数出现/消失, 列表框下沿会跳 29px。
                      文案也只在真正可全选时才切成「取消全选」, 免得出现灰着的「取消全选」。 */}
                  <button type="button" className="inv-all" onClick={toggleAll} disabled={visibleUsers.length < 2}>
                    {visibleUsers.length > 1 && allVisiblePicked ? "取消全选" : "全选当前列表"}
                  </button>
                </div>
              </div>
              <div className="inv-picked">
                {picked.map((p) => (
                  <span key={p.key} className="inv-chip">
                    {p.name}
                    <button type="button" onClick={() => removeUser(p.key)}>×</button>
                  </span>
                ))}
                {!picked.length && <span className="inv-picked-hint">从左侧选择要邀请的同事（最多 {MAX_RECIPIENTS} 人）</span>}
              </div>
              <div className="confirm-actions">
                <button onClick={onClose} disabled={busy}>取消</button>
                <button className="primary" onClick={send} disabled={busy || !picked.length}>
                  {busy ? "发送中…" : `发送通知${picked.length ? `(${picked.length})` : ""}`}
                </button>
              </div>
            </>
          )
        )}

        {tab === "link" && (
          <>
            <div className="modal-body inv-link">
              <p>生成一枚带签名与有效期的邀请链接。链接走门户，同事打开门户的「加入会议」页即可入会（需门户登录态）。</p>
            </div>
            {/* 与「发送站内通知」页签同一套底部操作条: 取消 + 主操作靠右 */}
            <div className="confirm-actions">
              <button onClick={onClose}>取消</button>
              <button className="primary" onClick={invite}>生成并复制邀请链接</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

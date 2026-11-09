// 组织架构选人控件(左部门树 + 右姓名/工号/账号列表 + 已选 chips)。
//
// 从会中的「邀请他人参会」弹窗里抽出来的(见 meeting/InviteDialog.jsx) —— 那套树/列表/搜索/
// 「全选当前列表」的逻辑本来就是纯前端的目录裁剪, 与"邀请"这个动作无关, 平台端改出席名单也要
// 用同一套。刻意**只管选人**: 弹窗壳、页签、发送按钮、提交后的提示都留在调用方, 因为两边的
// 容器与后续动作完全不同(会中是 .modal + inviteNotify, 平台是 antd Modal className="plf" +
// 名单写接口)。共用一份的是"怎么从两千人里挑出这几个人", 不是"挑完了干什么"。
// 放在 core/ui 而不是 platform/components: 会中(meeting/)与平台端(platform/)两边都要用,
// 让 meeting/ 反向 import platform/ 是把分层倒过来了。
//
// 目录数据: 门户 /portal/auth/directory 经 token-service 转发(见 core/api/joinToken.js 的
// fetchOrgDirectory, 带模块级缓存)。**没有服务端搜索/分页**, 过滤全在这里的内存里做 ——
// 两千人的量级下这比给门户加一层缓存更划算, 但也意味着不要把 RENDER_CAP 调大: 一次性渲染
// 全量列表会让弹窗打开明显卡顿。
import React, { useEffect, useMemo, useState } from "react";
import { fetchOrgDirectory, peekOrgDirectory } from "../api/joinToken.js";

const RENDER_CAP = 200; // 不缩范围时只渲染前 200 行, 提示用搜索/选部门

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

/** 目录里一个人的稳定键: 工号优先, 无工号的新同事回落姓名(与服务端 invite-notify 同口径) */
export const orgUserKey = (u) => `${u.employeeId || ""}|${u.nickName || u.userName || ""}`;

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

/**
 * @param {object} p
 * @param {Array<{key,name,employeeId,deptName}>} p.picked   已选(受控)
 * @param {(next: Array) => void} p.onChange                 选/撤都走这一个回调
 * @param {number} [p.max=50]                                可选人数上限(与服务端一致)
 * @param {Iterable<string>} [p.excludeKeys]                 不可再选的人(如名单里已有的出席人)
 * @param {string} [p.blockedLabel]                          置灰行悬浮上去的原因文案
 *   默认"已在名单中"(改名单的场景)。发授权那边说的是另一件事("他本就有全文权"), 猜不出来
 *   —— 而这一行是唯一的解释入口, 写错会让人以为控件坏了。
 * @param {boolean} [p.showPicked=true]                      要不要画底部 chips 行
 * @param {(msg: string) => void} [p.onNotice]               超限等提示(交给调用方的 toast 体系)
 */
export default function OrgPicker({ picked = [], onChange, max = 50, excludeKeys, blockedLabel = "已在名单中", showPicked = true, onNotice }) {
  // 目录在进会议室时可能已预取过(MeetingRoom 的 prefetchOrgDirectory), 命中缓存则直接出
  // 名单、连一帧加载态都不必画; 没命中(直开本页/预取失败/预取还在路上)才走 load()。
  const cached = peekOrgDirectory();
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
      if (ds.length) setSelDept({ id: ds[0].id, label: ds[0].label });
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
  // 已经"算在里面"的人(名单里已有的出席人): 复选框置灰而不是消失 —— 让人看见"他已经在名单里
  // 所以不用再加", 比从列表里抹掉更少让人重复搜索。
  const blockedKeys = useMemo(() => new Set(excludeKeys || []), [excludeKeys]);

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

  const toggleUser = (u) => {
    const key = orgUserKey(u);
    if (pickedKeys.has(key)) return onChange?.(picked.filter((p) => p.key !== key));
    // 上限在这里挡而不是在 onChange 之后: 让人一眼看到"没加上"是因为满了, 而不是以为选上了
    if (picked.length >= max) return onNotice?.(`最多只能选 ${max} 人`);
    return onChange?.([...picked, {
      key,
      name: u.nickName || u.userName || "",
      employeeId: u.employeeId || "",
      deptName: u.deptName || "",
    }]);
  };
  const removeUser = (key) => onChange?.(picked.filter((p) => p.key !== key));

  const selectable = useMemo(() => visibleUsers.filter((u) => !blockedKeys.has(orgUserKey(u))), [visibleUsers, blockedKeys]);
  const allVisiblePicked = selectable.length > 0 && selectable.slice(0, RENDER_CAP).every((u) => pickedKeys.has(orgUserKey(u)));
  const toggleAll = () => {
    if (allVisiblePicked) {
      const keys = new Set(selectable.map(orgUserKey));
      onChange?.(picked.filter((p) => !keys.has(p.key)));
    } else {
      const next = [...picked];
      for (const u of selectable.slice(0, RENDER_CAP)) {
        const key = orgUserKey(u);
        if (next.some((p) => p.key === key)) continue;
        if (next.length >= max) break;
        next.push({ key, name: u.nickName || u.userName || "", employeeId: u.employeeId || "", deptName: u.deptName || "" });
      }
      onChange?.(next);
    }
  };

  if (loading) return <div className="modal-body inv-tip">加载组织架构中…</div>;
  if (loadErr) {
    return (
      <div className="modal-body inv-tip inv-err">
        {loadErr}
        <button type="button" onClick={load}>重试</button>
      </div>
    );
  }

  const shown = visibleUsers.slice(0, RENDER_CAP);
  return (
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
              const key = orgUserKey(u);
              const on = pickedKeys.has(key);
              const blocked = blockedKeys.has(key);
              return (
                <label key={key} className={`inv-user-row${on ? " on" : ""}${blocked ? " off" : ""}`} title={blocked ? blockedLabel : undefined}>
                  {/* disabled 而不是 checked: 灰着的复选框要能被看出"不是漏勾, 是不需要勾" */}
                  <input type="checkbox" checked={on || blocked} disabled={blocked} onChange={() => toggleUser(u)} />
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
          <button type="button" className="inv-all" onClick={toggleAll} disabled={selectable.length < 2}>
            {selectable.length > 1 && allVisiblePicked ? "取消全选" : "全选当前列表"}
          </button>
        </div>
      </div>
      {showPicked && (
        <div className="inv-picked">
          {picked.map((p) => (
            <span key={p.key} className="inv-chip">
              {p.name}
              <button type="button" onClick={() => removeUser(p.key)}>×</button>
            </span>
          ))}
          {!picked.length && <span className="inv-picked-hint">从上方选择同事（最多 {max} 人）</span>}
        </div>
      )}
    </>
  );
}

// 入会卡片(/join) —— 从原 App.jsx 的 view==='join' 分支原样搬来, 不重写逻辑
//
// 搬动时只有三处不得不改, 都是为了"路由化之后行为等价":
//   1) 视图切换 setView('meeting') → navigate('/meeting?…', { replace: true })。
//      必须 replace: 旧版入会不产生历史记录, 用户按后退什么都不会发生; 若 push,
//      会中按后退就等于静默掉线。
//   2) micOn/camOn 不再由父级透传, 直接读同一份 localStorage —— 键与旧版一致,
//      旧用户的偏好照样生效, 也省得把设备开关塞进可被分享的 URL 里。
//   3) 房间锁定(?room= 受邀)看的是**整页首载那一刻**的 URL(见 ENTRY_HAS_ROOM),
//      而不是每次挂载: 离开会议跳回本页时 URL 也带 ?room=(为了刷新能回到同一场会),
//      若每帧重算会把主持人自己开场误判成受邀锁定, 🎲 就点不动了。
import React, { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { usePortalIdentity } from "../core/portalIdentity.js";
import BuildStamp from "../core/ui/BuildStamp.jsx";
import { startUpdateCheck } from "../core/updateCheck.js";
import { PLATFORM_PATHS } from "../platform/routes.jsx";
import silanLogo from "../assets/silan.png";

// 随机生成 10 位小写字母+数字组合的房间名
function generateRoomName() {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 10; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

// 模块求值期取值: 此时兼容层还没改写 URL, 看到的正是用户手里那条地址(见文件头第 3 条)
const ENTRY_HAS_ROOM = (() => {
  try {
    return !!new URLSearchParams(window.location.search).get("room");
  } catch {
    return false;
  }
})();

// 邀请凭证(?invite=): 与 ?room= 一起构成一条**可用**的邀请链接。
// 入会收紧后光有房间名换不到令牌(见 token-service 的 admissionOfJoin), 所以链接里有没有
// 这一枚, 直接决定"我是被请进来的"还是"我得本来就有权限"。取值时机必须和 ENTRY_HAS_ROOM
// 同一刻 —— 凭证同样只在首载时读一次, 之后冻结进 handleJoin 的跳转参数里。
const ENTRY_INVITE = (() => {
  try {
    return new URLSearchParams(window.location.search).get("invite") || "";
  } catch {
    return "";
  }
})();

// 审计入口暂时隐藏: 功能未定稿前不让普通用户看到这个图标。
// 只隐藏入口 —— 视图组件、/api/audit-logs 接口、服务端口令门槛都原样保留;
// 恢复时把此开关改回 true 重新构建即可。
const SHOW_AUDIT_ENTRY = false;

export default function JoinPage() {
  const navigate = useNavigate();
  const { search } = useLocation();
  const portalName = usePortalIdentity();

  // 支持邀请链接 ?room=xxx 直达指定会议室; 否则默认就是随机房间名
  // (等价于进页即点一次 🎲 —— 固定默认房名会让不同会议的人撞进同一房间)
  const [roomName, setRoomName] = useState(() => {
    try {
      return new URLSearchParams(search).get("room") || generateRoomName();
    } catch {
      return generateRoomName();
    }
  });
  const [identity, setIdentity] = useState(() => {
    // 诊断/自动化用: ?identity=xxx 时由 /meeting 直接入房; 在本页 ?identity= 与 ?name=
    // 都只当"回填用户名"用。门户(qiankun)嵌入预填走 ?name=xxx —— 停在入会页不自动进会。
    try {
      const q = new URLSearchParams(search);
      return (
        q.get("identity") ||
        q.get("name") ||
        localStorage.getItem("lm_identity") ||
        ""
      );
    } catch {
      return "";
    }
  });
  // 入会设备开关(钉钉式): 默认开, 记忆上次选择
  const [micOn, setMicOn] = useState(() => localStorage.getItem("lm_join_mic") !== "0");
  const [camOn, setCamOn] = useState(() => localStorage.getItem("lm_join_cam") !== "0");

  // 邀请链接模式: URL 带 ?room= 即视为"受邀进入" —— 房间名与 🎲 锁定, 只能进那个房间。
  const roomLocked = ENTRY_HAS_ROOM;

  // 门户票兑换是异步的(见 usePortalIdentity): 兑换完成后这一栏以门户昵称为准并锁掉。
  // 不再是"只补空、不抢用户敲的字" —— 入会收紧后服务端签令牌时的 identity 一律取验签
  // 身份(见 token-service 的 admissionOfJoin), 留着可编辑就是给一个人改了不生效的框:
  // 症状是"我明明填的张三, 字幕上怎么是李四", 而没人会怀疑到入会页这一栏。
  useEffect(() => {
    if (portalName) setIdentity(portalName);
  }, [portalName]);

  // 非受邀模式下把 ?room=/?identity= 从地址栏摘掉: 刷新页面仍是"随机开新会",
  // 而不是被锁进上一次那间房。刻意用 replaceState 而不是 router 的 navigate ——
  // router 不感知 replaceState 因此不会重渲染, 这正是我们要的(表单 state 不能被冲掉)。
  useEffect(() => {
    if (roomLocked) return;
    try {
      const u = new URL(location.href);
      if (!u.searchParams.has("room") && !u.searchParams.has("identity") && !u.searchParams.has("invite")) return;
      u.searchParams.delete("room");
      u.searchParams.delete("identity");
      // 凭证同样是一次性的入会意图: 不摘的话, 下一次刷新会把人重新锁进那间房 ——
      // 而邀请本来就该只用一次(点链接进来的人不该从此再也开不了自己的会)。
      u.searchParams.delete("invite");
      history.replaceState(null, "", u);
    } catch { /* 隐私模式等异常环境: 放弃同步, 不影响入会 */ }
  }, [roomLocked]);

  // ---- 入会预探测: 该房间是否正在开会(第二、三个用户看到的是「加入会议」而非「创建会议」) ----
  // 输入防抖 + 5s 轮询(同事可能刚开场, 按钮要自己会变)。
  // 查询失败静默按"没在开"处理 —— 最坏只是文案没切换, 不阻塞入会。
  const [roomStatus, setRoomStatus] = useState(null); // null=未知 | { active, participants }
  useEffect(() => {
    const room = roomName.trim();
    if (!room) { setRoomStatus(null); return undefined; }
    let alive = true;
    let seq = 0;
    const probe = async () => {
      const q = ++seq;
      try {
        const r = await fetch(`/api/room-status?room=${encodeURIComponent(room)}`);
        const j = await r.json();
        if (alive && q === seq) setRoomStatus({ active: !!j.active, participants: Number(j.participants) || 0 });
      } catch {
        if (alive && q === seq) setRoomStatus(null);
      }
    };
    setRoomStatus(null);
    const t = setTimeout(probe, 350);
    const iv = setInterval(probe, 5000);
    return () => { alive = false; clearTimeout(t); clearInterval(iv); };
  }, [roomName]);

  // ---- 发版后自动换新代码: 只在创建页(没有任何进行中的事)自动刷新 ----
  // 会议进行中绝不自动刷新(会打断发言、丢未保存状态), 那条提示在 MeetingPage 里。
  const [updateReady, setUpdateReady] = useState(false);
  useEffect(() => {
    const stop = startUpdateCheck(() => setUpdateReady(true));
    return stop;
  }, []);
  useEffect(() => {
    if (updateReady) location.reload();
  }, [updateReady]);

  const toggleMic = () => setMicOn((v) => { localStorage.setItem("lm_join_mic", v ? "0" : "1"); return !v; });
  const toggleCam = () => setCamOn((v) => { localStorage.setItem("lm_join_cam", v ? "0" : "1"); return !v; });

  const handleJoin = (e) => {
    e.preventDefault();
    const name = identity.trim() || `user-${Math.floor(Math.random() * 1000)}`;
    setIdentity(name);
    // 记住用户名, 下次进入创建页直接回填
    localStorage.setItem("lm_identity", name);
    const q = new URLSearchParams({ room: roomName, identity: name });
    // 凭证原样带下去: /meeting 只在挂载瞬间读一次 URL, 这一跳丢了, 断线重连就没了一条
    // 不依赖台账的来路(主持人会中被网络抖一下, 就再也回不到自己开的会)。
    if (ENTRY_INVITE) q.set("invite", ENTRY_INVITE);
    navigate(`${PLATFORM_PATHS.meeting}?${q}`, { replace: true });
  };

  const meetingActive = roomStatus?.active ?? false;

  return (
    <div className="pj-wrap">
      {/* 右上角常驻图标入口: 历史会议 / 审计日志(暂隐藏, 见 SHOW_AUDIT_ENTRY)
          审计真正的门槛在服务端口令(AUDIT_VIEW_TOKEN), 未配置时点进来只会
          看到"口令无效"。刻意不按身份隐藏入口 —— 本服务在 SSO 之前无从判断谁是谁。 */}
      <nav className="pj-corner-nav" aria-label="功能入口">
        <button
          type="button"
          className="pj-corner-btn"
          title="查看历史会议与录音"
          aria-label="查看历史会议与录音"
          onClick={() => navigate(PLATFORM_PATHS.historyLegacy)}
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 12a9 9 0 1 0 3-6.7" /><polyline points="3 4 3 8 7 8" /><polyline points="12 7 12 12 15.5 14" />
          </svg>
          <span>历史会议</span>
        </button>
        {SHOW_AUDIT_ENTRY && (
          <button
            type="button"
            className="pj-corner-btn"
            title="查看审计日志"
            aria-label="查看审计日志"
            onClick={() => navigate(PLATFORM_PATHS.auditLegacy)}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8" /><path d="M8 12h8" /><path d="M8 16h5" />
            </svg>
            <span>审计日志</span>
          </button>
        )}
        {/* 平台入口: 开完会回工作台看纪要(散会后 AI 自动归档) */}
        <button
          type="button"
          className="pj-corner-btn"
          title="会议纪要平台"
          aria-label="会议纪要平台"
          onClick={() => navigate(PLATFORM_PATHS.dashboard)}
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" />
          </svg>
          <span>纪要平台</span>
        </button>
      </nav>
      <form className="pj-card" onSubmit={handleJoin}>
        <div className="pj-head">
          <div className="pj-brand">
            <img className="pj-logo" src={silanLogo} alt="SiLan" title="SiLan" />
            <h1>会议纪要</h1>
          </div>
        </div>
        <div className="pj-sep" />

        <div className="pj-field">
          <label>房间名</label>
          <div className="pj-room-group">
            <input
              value={roomName}
              onChange={(e) => setRoomName(e.target.value.toLowerCase())}
              disabled={roomLocked}
              placeholder="请输入房间名，或点击右侧 🎲 随机生成"
            />
            <button
              type="button"
              className="pj-dice"
              title={roomLocked ? "通过邀请链接进入，房间已固定" : "随机生成房间名"}
              aria-label="随机生成房间名"
              disabled={roomLocked}
              onClick={() => setRoomName(generateRoomName())}
            >
              🎲
            </button>
          </div>
          {/* 状态一行说完: 🔒受邀锁定 / ● 进行中新(替代原两行长文提示) */}
          {(roomLocked || meetingActive) && (
            <div className="pj-room-status">
              {roomLocked && (
                <span
                  title={ENTRY_INVITE
                    ? "通过邀请链接进入，房间已固定"
                    : "这条链接不带邀请凭证（收紧入会前发出的旧链接），点进去会被拒；请让主持人重新点一次「邀请」"}
                >
                  🔒 房间已固定{ENTRY_INVITE ? "" : " · 链接缺凭证"}
                </span>
              )}
              {meetingActive && (
                <span className="live"><span className="dot" />进行中 · {roomStatus.participants} 人</span>
              )}
            </div>
          )}
        </div>

        <div className="pj-field">
          <label>用户名</label>
          <input
            value={identity}
            onChange={(e) => setIdentity(e.target.value)}
            placeholder="请输入你的名字"
            // 门户身份到位即锁定(理由见上方 useEffect): 服务端签的 identity 以验签身份为准
            disabled={!!portalName}
            title={portalName ? "以门户登录身份入会" : undefined}
          />
        </div>

        {/* 入会设备开关(钉钉式): 麦克风 / 摄像头 */}
        <div className="pj-dev-row">
          <button
            type="button"
            className={`pj-dev-btn${micOn ? "" : " off"}`}
            title={micOn ? "麦克风已开，点击关闭" : "麦克风已关，点击开启"}
            onClick={toggleMic}
          >
            {micOn ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" /><path d="M19 10v1a7 7 0 0 1-14 0v-1" /><line x1="12" y1="18" x2="12" y2="22" />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 4.6 2.5" /><path d="M19 10v1a7 7 0 0 1-10.9 5.8" /><line x1="12" y1="18" x2="12" y2="22" /><line x1="3" y1="3" x2="21" y2="21" />
              </svg>
            )}
            <span>{micOn ? "麦克风开启" : "麦克风关闭"}</span>
          </button>
          <button
            type="button"
            className={`pj-dev-btn${camOn ? "" : " off"}`}
            title={camOn ? "摄像头已开，点击关闭" : "摄像头已关，点击开启"}
            onClick={toggleCam}
          >
            {camOn ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2" y="6" width="13" height="12" rx="2" /><path d="M15 10l6-3v10l-6-3z" />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 10l6-3v10l-4-2" /><path d="M2 8a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z" /><line x1="3" y1="3" x2="21" y2="21" />
              </svg>
            )}
            <span>{camOn ? "摄像头开启" : "摄像头关闭"}</span>
          </button>
        </div>

        <button className="primary pj-join-btn" type="submit">{meetingActive ? "加入会议" : "创建会议"}</button>

        <div className="pj-tips">
          <div className="pj-tips-title">使用说明</div>
          <ul>
            <li>{meetingActive
              ? "本场会议已由他人开场，点「加入会议」即可进入"
              : "房间名相同即为同一场会议；先加入的人是主持人，可管控他人麦克风/摄像头"}</li>
            <li>请勿开 VPN，否则页面可能会无法加载</li>
          </ul>
        </div>
      </form>
      <BuildStamp />
    </div>
  );
}

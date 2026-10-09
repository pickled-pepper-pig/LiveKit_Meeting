// livekit_meeting - App 根
// 视图(不引入路由库): join(创建/入会页) | meeting(会议室) | history(历史会议) | audit(审计日志)
//   识别模型/AI转写 在会议室内控制(会议级同步); 历史会议列出各场次转写与录音;
//   审计面向运维/合规, 需要独立的只读口令(见 core/api/audit.js)
import React, { useEffect, useState } from "react";
import MeetingRoom from "./meeting/MeetingRoom.jsx";
import MeetingHistory from "./meeting/MeetingHistory.jsx";
import AuditLogView from "./meeting/AuditLogView.jsx";
import { startUpdateCheck } from "./core/updateCheck.js";
import silanLogo from "./assets/silan.png";
// 页面右下角常显的构建版本: 唯一来源是 frontend/version.json(构建期内联), 不手写、不另立一处。
// 刻意不放 package.json: Dockerfile.app 在装依赖**之前**就 COPY 了 package.json,
// 改它会让 `npm ci` 那层缓存失效、每次发版都要重新联网拉依赖(服务器容器内 npm 常超时失败);
// version.json 落在 `COPY frontend/` 之后, 改它不会带出重装依赖。
// 排查"改完却不生效"时先看这一行: 版本没变就是浏览器跑了旧包, 不必怀疑代码。
// 发版时如何确定下一个版本号, 见 skill: livekit-release。
import { version as APP_VERSION } from "../version.json";

// 随机生成 10 位小写字母+数字组合的房间名
function generateRoomName() {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 10; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

// 审计入口暂时隐藏: 功能未定稿前不让普通用户看到这个图标。
// 只隐藏入口 —— 视图组件、/api/audit-logs 接口、服务端口令门槛都原样保留;
// 恢复时把此开关改回 true 重新构建即可。
const SHOW_AUDIT_ENTRY = false;

// 门户身份票的防重复消费闸门(模块级, 跨 React 重挂载存活):
// 票是一次性的, 同一张票换两次第二次必 401 —— StrictMode 双跑 / 组件重挂都靠它挡住。
let portalTicketHandled = "";

/** 右下角常显的构建版本标记。刻意做成 pointer-events:none, 不挡任何操作。 */
function BuildStamp() {
  return <div className="build-stamp" title="当前前端构建版本">v{APP_VERSION}</div>;
}

export default function App() {
  // 支持邀请链接 ?room=xxx 直达指定会议室; 否则默认就是随机房间名
  // (等价于进页即点一次 🎲 —— 固定默认房名会让不同会议的人撞进同一房间)
  const [roomName, setRoomName] = useState(() => {
    try {
      return new URLSearchParams(location.search).get("room") || generateRoomName();
    } catch {
      return generateRoomName();
    }
  });
  const [identity, setIdentity] = useState(() => {
    // 诊断/自动化用: ?identity=xxx 时跳过表单直接入房; 否则回填上次使用的用户名。
    // 门户(qiankun)嵌入预填走 ?name=xxx —— 只回填用户名、停在入会页,
    // 与 ?identity= 的"直达入会"语义区分开(门户打开面板时不应立刻进会)。
    try {
      const q = new URLSearchParams(location.search);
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
  // 当前视图: join | meeting | history(?identity= 时直接入会)
  const [view, setView] = useState(() => {
    try {
      return new URLSearchParams(location.search).get("identity") ? "meeting" : "join";
    } catch {
      return "join";
    }
  });
  // 入会设备开关(钉钉式): 默认开, 记忆上次选择
  const [micOn, setMicOn] = useState(() => localStorage.getItem("lm_join_mic") !== "0");
  const [camOn, setCamOn] = useState(() => localStorage.getItem("lm_join_cam") !== "0");

  // 邀请链接模式: URL 带 ?room= 即视为"受邀进入" —— 房间名与 🎲 锁定, 只能进那个房间。
  // 锁定与否在进页一刻判定(此时 URL 还没被本端改写过): 主持人自己开场用的干净 URL 不受影响。
  const [roomLocked] = useState(() => {
    try {
      return !!new URLSearchParams(location.search).get("room");
    } catch {
      return false;
    }
  });

  // 会中把房间号同步进 URL(?room=), 地址栏即邀请链接, 复制就能喊人;
  // 回到首页(非邀请模式)再把参数摘掉, 刷新页面仍是"随机开新会"而不是被锁进旧房间。
  useEffect(() => {
    try {
      const u = new URL(location.href);
      if (view === "meeting") u.searchParams.set("room", roomName);
      else if (!roomLocked) u.searchParams.delete("room");
      history.replaceState(null, "", u);
    } catch { /* 隐私模式等异常环境: 放弃同步, 不影响入会 */ }
  }, [view, roomName, roomLocked]);

  // ---- P1: 门户身份票兑换(qiankun 嵌入模式首载) ----
  // 门户在 iframe 首载/手动刷新前往 URL 注入一次性票(60s)。这里立刻经**自家后端**
  // 兑换成 PortalIdentity 快照存 sessionStorage, 并 replaceState 清 URL —— 之后用户
  // 复制地址、F5、截图都不会再泄漏票。快照无过期时间, 标签页开着就一直有效,
  // 会议长会话因此与门户会话解耦(票换完即死, 不存在"开到一半票过期")。
  // 兑换失败(票过期/门户没配)静默停在匿名态: 用户名照常走 ?name= 预填或手输。
  useEffect(() => {
    let cancelled = false;
    try {
      const ticket = new URLSearchParams(location.search).get("ticket");
      if (!ticket || ticket === portalTicketHandled) return undefined;
      portalTicketHandled = ticket;
      // 先清 URL 再兑换: 兑换在途时用户复制/截图地址栏也不带票
      const u = new URL(location.href);
      u.searchParams.delete("ticket");
      history.replaceState(null, "", u);
      fetch("/api/portal-identity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
      })
        .then((r) => r.json())
        .then((j) => {
          if (cancelled || !j?.userName) return;
          sessionStorage.setItem("portal_identity", JSON.stringify(j));
          // 用户名已填(?name= 预填/手输)则不覆盖 —— 兑换只补空, 不抢用户的输入
          setIdentity((prev) => prev || j.nickName || j.userName || "");
        })
        .catch(() => { /* 401(票过期/已用)或服务不可达: 保持匿名态即可 */ });
    } catch { /* 隐私模式等: 放弃身份, 不影响入会 */ }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- 入会预探测: 该房间是否正在开会(第二、三个用户看到的是「加入会议」而非「创建会议」) ----
  // 只在创建页探测: 输入防抖 + 5s 轮询(同事可能刚开场, 按钮要自己会变)。
  // 查询失败静默按"没在开"处理 —— 最坏只是文案没切换, 不阻塞入会。
  const [roomStatus, setRoomStatus] = useState(null); // null=未知 | { active, participants }
  useEffect(() => {
    if (view !== "join") return undefined;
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
  }, [view, roomName]);

  // ---- 发版后自动换新代码 ----
  // 会议进行中绝不自动刷新(会打断发言、丢未保存状态), 只挂一条提示;
  // 回到创建页/历史页(空闲)才真正刷新 —— 用户感知为"下次进去就是新版"。
  const [updateReady, setUpdateReady] = useState(false);
  useEffect(() => {
    const stop = startUpdateCheck(() => setUpdateReady(true));
    return stop;
  }, []);
  useEffect(() => {
    // 只在创建页(没有任何进行中的事)自动刷新; 会议室正在开会, 只挂提示条(见下),
    // 历史页正在看内容, 不刷新也不打扰 —— 用户点"返回"回到创建页时自然换新代码
    if (updateReady && view === "join") location.reload();
  }, [updateReady, view]);

  const toggleMic = () => setMicOn((v) => { localStorage.setItem("lm_join_mic", v ? "0" : "1"); return !v; });
  const toggleCam = () => setCamOn((v) => { localStorage.setItem("lm_join_cam", v ? "0" : "1"); return !v; });

  const handleJoin = (e) => {
    e.preventDefault();
    const name = identity.trim() || `user-${Math.floor(Math.random() * 1000)}`;
    setIdentity(name);
    // 记住用户名, 下次进入创建页直接回填
    localStorage.setItem("lm_identity", name);
    setView("meeting");
  };

  if (view === "meeting") {
    return (
      <>
        <MeetingRoom
          roomName={roomName}
          identity={identity}
          micOn={micOn}
          camOn={camOn}
          onLeave={() => setView("join")}
        />
        {/* 会中发现新版本: 只提示不打断会议, 离开会议后自动换新代码(见上面 effect) */}
        {updateReady && (
          <div className="update-banner">
            新版本已就绪，离开本次会议后会自动生效
            <button type="button" onClick={() => location.reload()}>立即更新</button>
          </div>
        )}
        <BuildStamp />
      </>
    );
  }

  if (view === "history") {
    return (
      <>
        <MeetingHistory identity={identity} onBack={() => setView("join")} />
        <BuildStamp />
      </>
    );
  }

  if (view === "audit") {
    return (
      <>
        <AuditLogView onBack={() => setView("join")} />
        <BuildStamp />
      </>
    );
  }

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
          onClick={() => setView("history")}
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
            onClick={() => setView("audit")}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8" /><path d="M8 12h8" /><path d="M8 16h5" />
            </svg>
            <span>审计日志</span>
          </button>
        )}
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
              {roomLocked && <span title="通过邀请链接进入，房间已固定">🔒 房间已固定</span>}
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
            {/* <li>填好房间名和用户名，点「创建会议」即可入会</li> */}
            <li>{meetingActive
              ? "本场会议已由他人开场，点「加入会议」即可进入"
              : "房间名相同即为同一场会议；先加入的人是主持人，可管控他人麦克风/摄像头"}</li>
            {/* <li>语音转写：入会后在顶栏开启，实时字幕可在「字幕」面板查看</li> */}
            <li>请勿开 VPN，否则页面可能会无法加载</li>
          </ul>
        </div>
      </form>
      <BuildStamp />
    </div>
  );
}

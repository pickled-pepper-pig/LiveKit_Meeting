// livikit_meeting - App 根
// 三态视图(不引入路由库): join(创建/入会页) | meeting(会议室) | history(历史会议)
//   识别模型/AI转写 在会议室内控制(会议级同步); 历史会议列出各场次转写与录音
import React, { useEffect, useState } from "react";
import MeetingRoom from "./meeting/MeetingRoom.jsx";
import MeetingHistory from "./meeting/MeetingHistory.jsx";
import { startUpdateCheck } from "./core/updateCheck.js";
import silanLogo from "./assets/silan.png";

// 随机生成 10 位小写字母+数字组合的房间名
function generateRoomName() {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 10; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

export default function App() {
  // 支持邀请链接 ?room=xxx 直达指定会议室; 否则使用固定默认房间名(🎲 按钮仍可随机)
  const [roomName, setRoomName] = useState(() => {
    try {
      return new URLSearchParams(location.search).get("room") || "seminar-aec";
    } catch {
      return "seminar-aec";
    }
  });
  const [identity, setIdentity] = useState(() => {
    // 诊断/自动化用: ?identity=xxx 时跳过表单直接入房; 否则回填上次使用的用户名
    try {
      return new URLSearchParams(location.search).get("identity") || localStorage.getItem("lm_identity") || "";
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
      </>
    );
  }

  if (view === "history") {
    return <MeetingHistory identity={identity} onBack={() => setView("join")} />;
  }

  return (
    <div className="pj-wrap">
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
              placeholder="请输入房间名，或点击右侧 🎲 随机生成"
            />
            <button
              type="button"
              className="pj-dice"
              title="随机生成房间名"
              aria-label="随机生成房间名"
              onClick={() => setRoomName(generateRoomName())}
            >
              🎲
            </button>
          </div>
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

        <button className="primary pj-join-btn" type="submit">创建会议</button>
        <button className="pj-history-btn" type="button" onClick={() => setView("history")}>
          📚 查看历史会议与录音
        </button>

        <div className="pj-tips">
          <div className="pj-tips-title">使用说明</div>
          <ul>
            {/* <li>填好房间名和用户名，点「创建会议」即可入会</li> */}
            <li>房间名相同即为同一场会议；先加入的人是主持人，可管控他人麦克风/摄像头</li>
            <li>语音转写：入会后在顶栏开启，实时字幕可在「字幕」面板查看</li>
            <li>请勿开 VPN，否则页面可能会无法加载</li>
          </ul>
        </div>
      </form>
    </div>
  );
}

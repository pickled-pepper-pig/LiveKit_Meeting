// 会议室路由页(/meeting) —— 原 App.jsx 里 view==='meeting' 的分支
//
// 刻意只做"从 URL 取参数 + 渲染 MeetingRoom", 会议室内部一行没动:
// MeetingRoom 承载了麦克风采集、LiveKit 连接、字幕 WS、录制、问答面板等大量时序敏感
// 的逻辑, 任何"顺手重构"都可能造成会中掉线。本页唯一职责是把入会参数的来源从原来的
// React state 换成 URL —— 路由化之后, 刷新页面必须还能回到同一场会。
//
// 参数口径沿用旧版 App.jsx:
//   ?identity=  用户名(必填)。旧版正是"有 identity 才直达入会"的那条判定。
//   ?transcribe=1  由「发起会议」建档页带来: 开会自动打开语音转文字(见下方 autoTranscribe)
//   ?room=      房间号(必填)。由 /join 的表单提交写入, 或由邀请链接带进来。
//   ?name=      门户预填的用户名(旧版在入会页只回填; 到这里已决定进会, 故一并接受)
// 任一必填项缺失 → 回 /join 并把原参数带回去, 让入会卡片按旧规则处理(锁定房间/回填名字)。
// 绝不替用户编一个名字进会: 空/随机身份会让字幕说话人、主持人判定、录制归属全部错乱。
//
// 【为什么参数只读一次并冻结进 state】MeetingRoom 的进房 effect 依赖 [roomName, identity],
// 这两个值只要在挂载后发生变化, 就会触发 disconnect + 重新 connect —— 表现为会中掉线重连。
// 因此这里绝不把 usePortalIdentity() 的异步结果接到 identity 上(门户票要一次网络往返才落
// sessionStorage), 只在挂载瞬间同步读一次"已兑换"的快照作为兜底。
import React, { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { portalDisplayName, usePortalIdentity } from "../core/portalIdentity.js";
import BuildStamp from "../core/ui/BuildStamp.jsx";
import { startUpdateCheck } from "../core/updateCheck.js";
import { PLATFORM_PATHS } from "../platform/routes.jsx";
import MeetingRoom from "./MeetingRoom.jsx";

// 挂载瞬间算出进房参数(见文件头"冻结"说明)。以地址栏为准: 兼容层改写之后 router 与
// 地址栏一致, 而直连/刷新 /meeting 时地址栏才是事实。
function resolveBootParams(fallbackSearch) {
  let room = "";
  let name = "";
  let transcribe = false;
  try {
    const q = new URLSearchParams(window.location.search || fallbackSearch || "");
    room = q.get("room") || "";
    // 建档页勾了「语音转文字」才带这个参数(没勾 = 不带, 与历史默认一致)
    transcribe = q.get("transcribe") === "1";
    name =
      q.get("identity") ||
      q.get("name") ||
      portalDisplayName() ||
      localStorage.getItem("lm_identity") ||
      "";
  } catch {
    /* 隐私模式等异常环境: 取不到就当没参数, 交给下面的回退分支 */
  }
  return { room, name, transcribe };
}

/** 回入会页时把还有效的参数原样带回去, 让 JoinPage 按旧规则继续处理(锁定房间/回填名字) */
function joinHref(room) {
  const q = room ? `?room=${encodeURIComponent(room)}` : "";
  return `${PLATFORM_PATHS.join}${q}`;
}

export default function MeetingPage() {
  const navigate = useNavigate();
  const { search } = useLocation();
  // 带票直接落在 /meeting 时也要把票消费掉(先清 URL 再兑换, 见 portalIdentity.js)。
  // 兑换结果本页不用: identity 已冻结, 改它会掉线。
  usePortalIdentity();

  const [boot] = useState(() => resolveBootParams(search));
  const ready = !!(boot.room && boot.name);

  // 入会设备开关(与 JoinPage 同一份 localStorage): MeetingRoom 只在首挂载时取用
  const [devices] = useState(() => {
    try {
      return {
        micOn: localStorage.getItem("lm_join_mic") !== "0",
        camOn: localStorage.getItem("lm_join_cam") !== "0",
      };
    } catch {
      return { micOn: true, camOn: true };
    }
  });

  // ---- 发版后自动换新代码: 会中只挂提示条, 绝不自动刷新 ----
  // 会议进行中刷新会打断发言、丢未保存状态; 由用户点「立即更新」, 或离开会议回到创建页
  // 后由 JoinPage 那份检查自动刷新(与旧版 view==='join' 才 reload 的口径一致)。
  const [updateReady, setUpdateReady] = useState(false);
  useEffect(() => {
    if (!ready) return undefined;
    const stop = startUpdateCheck(() => setUpdateReady(true));
    return stop;
  }, [ready]);

  // 参数不全: replace 回入会页(不该在历史里留一条进不去的 /meeting)
  useEffect(() => {
    if (!ready) navigate(joinHref(boot.room), { replace: true });
  }, [ready, boot.room, navigate]);

  // 会中把房间号同步进 URL(?room=), 地址栏即邀请链接, 复制就能喊人。
  // 用 replaceState 而不是 router 的 navigate: 既不能产生历史记录(后退=掉线),
  // 也不能触发重渲染(会让 MeetingRoom 的进房 effect 依赖发生变化)。
  //
  // 顺手摘掉 ?transcribe=1: 它是"建档 → 入会"这一跳的**一次性**意图, 已经冻结在 boot 里
  // 并随首次入会投递出去了。留在地址栏的症状很实在: 用户会中手动关掉转写, 一刷新又开了;
  // 而把这个链接转发给别人, 等于替别人做了"开转写"的决定。
  useEffect(() => {
    if (!ready) return;
    try {
      const u = new URL(location.href);
      let dirty = false;
      if (u.searchParams.get("room") !== boot.room) {
        u.searchParams.set("room", boot.room);
        dirty = true;
      }
      if (u.searchParams.has("transcribe")) {
        u.searchParams.delete("transcribe");
        dirty = true;
      }
      if (dirty) history.replaceState(null, "", u);
    } catch { /* 隐私模式等异常环境: 放弃同步, 不影响入会 */ }
  }, [ready, boot.room]);

  if (!ready) return null;

  return (
    <>
      <MeetingRoom
        roomName={boot.room}
        identity={boot.name}
        micOn={devices.micOn}
        camOn={devices.camOn}
        // 建档页的「语音转文字」意图(只在这一跳为 true); MeetingRoom 首次入会消费一次
        autoTranscribe={boot.transcribe}
        // 离开会议 replace 回入会页, 并把房间号带回去 —— 旧版离开后房间名仍留在输入框里
        // (误点离开的人可以立刻点「加入会议」回到同一场会)。用 replace 是因为旧版切 view
        // 不产生历史记录; 若 push, 用户按后退会重新进房 —— 像"退不出去"。
        onLeave={() => navigate(joinHref(boot.room), { replace: true })}
      />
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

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
//   ?room=      房间号(必填)。由「发起 / 加入会议」页写入, 或由邀请链接带进来。
//   ?name=      门户预填的用户名(旧版在入会页只回填; 到这里已决定进会, 故一并接受)
// 任一必填项缺失 → 回「发起 / 加入会议」页并把房间号与凭证带回去, 由它的加入分段接着处理。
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
  let invite = "";
  let transcribe = false;
  try {
    const q = new URLSearchParams(window.location.search || fallbackSearch || "");
    room = q.get("room") || "";
    // 邀请凭证(主持人链接带来): 与 room 一样只在挂载瞬间取一次并冻结。
    // 它绝不能进 MeetingRoom 的进房依赖 —— 值一变就是 disconnect + 重连, 会中掉线。
    invite = q.get("invite") || "";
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
  return { room, name, invite, transcribe };
}

/**
 * 参数不全时的退路: 回平台的「发起 / 加入会议」页, 并把还有效的参数带过去。
 * 房间号与凭证必须一起带回 —— 否则"链接进来 → 参数不全 → 退回开会页"这一跳会把受邀
 * 身份丢掉, 用户在两页之间来回, 每一跳都要重新找主持人要链接。带上了, 开会页的加入
 * 分段就是回填好的, 点一下「加入会议」即可。
 */
function newMeetingHref(room, invite) {
  const q = new URLSearchParams();
  if (room) q.set("room", room);
  if (invite) q.set("invite", invite);
  const qs = q.toString();
  return `${PLATFORM_PATHS.newMeeting}${qs ? `?${qs}` : ""}`;
}

export default function MeetingPage() {
  const navigate = useNavigate();
  const { search } = useLocation();
  // 带票直接落在 /meeting 时也要把票消费掉(先清 URL 再兑换, 见 portalIdentity.js)。
  // 兑换结果本页不用: identity 已冻结, 改它会掉线。
  usePortalIdentity();

  const [boot] = useState(() => resolveBootParams(search));
  const ready = !!(boot.room && boot.name);

  // 入会设备开关(与「发起 / 加入会议」页同一份 localStorage): MeetingRoom 只在首挂载时取用
  // 摄像头默认关: 没显式开过就不碰摄像头(不申请设备、灯不亮), 麦克风仍沿用「默认开」口径
  const [devices] = useState(() => {
    try {
      return {
        micOn: localStorage.getItem("lm_join_mic") !== "0",
        camOn: localStorage.getItem("lm_join_cam") === "1",
      };
    } catch {
      return { micOn: true, camOn: false };
    }
  });

  // ---- 发版后自动换新代码: 会中只挂提示条, 绝不自动刷新 ----
  // 会议进行中刷新会打断发言、丢未保存状态; 由用户点「立即更新」, 或离开会议回到开会页
  // 后由 NewMeetingPage 那份检查自动刷新(与旧版 view==='join' 才 reload 的口径一致)。
  const [updateReady, setUpdateReady] = useState(false);
  useEffect(() => {
    if (!ready) return undefined;
    const stop = startUpdateCheck(() => setUpdateReady(true));
    return stop;
  }, [ready]);

  // 参数不全: replace 回开会页(不该在历史里留一条进不去的 /meeting)
  useEffect(() => {
    if (!ready) navigate(newMeetingHref(boot.room, boot.invite), { replace: true });
  }, [ready, boot.room, boot.invite, navigate]);

  // 会中把房间号同步进 URL(?room=)。
  // 注意口径变化: 入会收紧后**光有 ?room= 不再是有效邀请**(服务端不再凭房间名发令牌),
  // 链接要能用必须再带一枚 ?invite=。凭证由 MeetingRoom 的「邀请」按钮现签并补进地址栏,
  // 所以"复制地址栏"这件事仍然成立, 只是前提是主持人事先点过一次邀请。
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
        // 邀请凭证(可空): 主持人直接建档进会时没有它, 靠 vis=full 也能进;
        // 受邀者从 ?invite= 链接进来时带着它, 断线重连与令牌续期都靠这条来路。
        invite={boot.invite}
        micOn={devices.micOn}
        camOn={devices.camOn}
        // 建档页的「语音转文字」意图(只在这一跳为 true); MeetingRoom 首次入会消费一次
        autoTranscribe={boot.transcribe}
        // 离开/结束会议统一回平台的「发起 / 加入会议」页(/new-meeting)。
        // 用 replace 是沿用旧口径: 若 push, 用户按后退会重新进房 —— 像"退不出去"。
        // (旧版这里回的是 /join 卡片并把房间号回填; 平台占根后"结束会议"的归宿
        //  就是平台开会页, 重进靠它的「加入会议」页签或邀请链接, 不再回旧卡片。)
        onLeave={() => navigate(PLATFORM_PATHS.newMeeting, { replace: true })}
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

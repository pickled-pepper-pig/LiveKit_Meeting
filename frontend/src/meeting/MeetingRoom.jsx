// livekit_meeting - MeetingRoom (Jitsi 式交互)
// 交互对齐 Jitsi:
//   - 视频即主角: 全屏舞台; 演讲者模式(大画面模糊铺满 + 顶部横排缩略条) / 画廊模式
//   - 顶栏与底部工具栏悬停浮现、空闲 3.5s 自动隐藏(连鼠标指针一起藏)
//   - 瓦片悬停出现 pin 钉选; 钉选者优先作为大画面; 新共享自动接管焦点
//   - 工具栏: 静音/摄像头/共享/聊天/举手/参会者/字幕/⋯菜单/挂断(「布局」暂不露出, 见 SHOW_LAYOUT_TOGGLE)
//   - ⋯ 菜单: 邀请 / 全屏 / 快捷键; 快捷键: M V Shift+H F Esc
// 数据链路(不动): livekit-client 进会发布订阅 + 链路A PCM 直推 gateway + 字幕面板
import React, { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import silanLogo from "../assets/silan.png";
import {
  Room,
  RoomEvent,
  DisconnectReason,
  LocalAudioTrack,
  TrackEvent,
  createLocalScreenTracks,
} from "livekit-client";
import { AudioCaptureLinkA, probeCaptureSupport } from "../core/audio/audioCaptureLinkA.js";
import { createSpeechGate } from "../core/audio/speechGate.js";
import { TranscriptClient } from "../core/audio/transcriptClient.js";
import DeviceSettings from "./DeviceSettings.jsx";
import RecordingPanel from "./RecordingPanel.jsx";
import TourModal from "./TourModal.jsx";
import ConfirmDialog from "./ConfirmDialog.jsx";
import InviteDialog from "./InviteDialog.jsx";
import Markdown from "./Markdown.jsx";
import { QaComposer, QaWelcome } from "./QaShared.jsx";
import useRecording from "./useRecording.js";
import { fmtClock, reportChat, getMeetingAi, updateMeetingAiItem, getMeetingChat } from "../core/api/recording.js";
import { askQaStream } from "../core/api/qa.js";
import { setJoinToken, configureTokenRefresh, authedFetch, getJoinToken, issueRoomInvite, prefetchOrgDirectory } from "../core/api/joinToken.js";
// 旧「历史会议」抽屉已退役, 会内所有"会后去哪回看"的指引统一指向平台纪要库;
// 路径从 platform/routes.jsx 取, 不在这里手写字面量(改路径时只有一处真源)。
import { PLATFORM_PATHS } from "../platform/routes.jsx";
// 嵌入门户判定: 复制邀请链接时据此改用门户壳地址(见下方 portalInviteBase 的说明)
import IS_EMBEDDED from "../core/embedMode.js";
// 头像色板/首字母: 与历史页共用同一实现(同一人在会内/回看处颜色一致)
import { avColor, avInitial } from "./avatarColor.js";
// 进行中会议的记忆(sessionStorage)与防误触上报: 见 core/liveMeeting.js 文件头
import { rememberLiveMeeting, forgetLiveMeeting } from "../core/liveMeeting.js";

/**
 * 嵌入门户时的邀请链接基底: 门户壳的「发起 / 加入会议」frame 路由。
 *
 * 门户把本应用整页嵌进 iframe(门户 https 9443 → 本应用反代 9444, 跨源), 同事点开
 * 复制出来的链接应当走门户壳(带门户导航、与站内通知一致), 而不是 iframe 自己的
 * 9444 裸地址 —— 那是绕过门户的入口, 版本/证书/可达性都没有承诺。
 *
 * 跨源 iframe 读不到顶层地址(window.top.location 抛 SecurityError), 能拿到的只有
 * document.referrer —— 跨源下按默认策略(strict-origin-when-cross-origin)恰好回
 * 「仅源不含路径」, 路径部分用这里的固定落点。该路径 = 门户菜单「会议-发起/加入会议」
 * 的 frame 路由(入口号 meeting_summary_v1), 是门户库里的配置; 若门户侧改了菜单名
 * 或入口号, 这里要跟着改 —— 与会议应用相邻的 invite() 注释是同一件事的另一面。
 */
const PORTAL_JOIN_FRAME_PATH = "/frame/meeting_summary_v1/会议-发起/加入会议";

function portalInviteBase() {
  if (!IS_EMBEDDED) return "";
  try {
    const ref = new URL(document.referrer, window.location.origin);
    if (ref.protocol !== "https:" && ref.protocol !== "http:") return "";
    return `${ref.origin}${PORTAL_JOIN_FRAME_PATH}`;
  } catch {
    return "";
  }
}

/**
 * 「布局」切换(演讲者/画廊)这个功能先不露出: 舞台恒为默认的演讲者模式。
 * 画廊的渲染分支、layout state 与 setLayout 都原样留着 —— 翻回 true 整套即回来。
 * 但三个入口必须共用这一个开关: 只藏按钮会留下"按 L 还能切"和"快捷键说明里还写着 L"
 * 这两种比少一个按钮更糟的不一致。
 */
const SHOW_LAYOUT_TOGGLE = false;

async function fetchToken(room, identity, invite) {
  const held = getJoinToken();
  const res = await fetch("/api/token", {
    method: "POST",
    // 带上手里的旧令牌: 续期/重连时服务端靠它认出"这人本来就在这间房里", 不必再依赖
    // 邀请凭证没过期或台账可用(第一条来路, 见 admissionOfJoin)。
    headers: {
      "Content-Type": "application/json",
      ...(held ? { Authorization: `Bearer ${held}` } : {}),
    },
    body: JSON.stringify({ room, identity, ...(invite ? { invite } : {}) }),
  });
  if (!res.ok) {
    // 准入被拒时服务端给的是一句给人看得懂的话(见 token-service 的 admissionOfJoin):
    // "该会议未对你开放, 请向主持人索取邀请链接" / "入会需要门户登录身份…"。
    // 退化成固定文案会让用户以为是网络故障而反复重点按钮, 拿不到"该去找谁"这个关键信息。
    const body = await res.json().catch(() => ({}));
    throw Object.assign(
      new Error(body?.error || `入会申请被拒绝(HTTP ${res.status})`),
      { status: res.status }
    );
  }
  return res.json(); // { token, serverUrl, identity, room }
}

// 采集实际生效设置上报(排障用): 各内核满足 AEC 约束的方式不同, 光看代码无法知道
// 某台设备本次到底有没有真的做回声消除。上报失败不影响会议, 静默忽略。
// requested 是**我们请求的值**: 服务端要靠它区分"浏览器没生效"与"用户主动关掉"——
// 只看实际值的话, 用户自己关了 AEC 会被统计成"这个浏览器 AEC 失效"。
function reportCaptureSettings(room, identity, info, requested) {
  if (!info) return;
  fetch("/api/capture-report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      room,
      identity,
      ...info,
      echoCancellationRequested: requested?.echoCancellation ?? null,
      noiseSuppressionRequested: requested?.noiseSuppression ?? null,
      autoGainControlRequested: requested?.autoGainControl ?? null,
    }),
    keepalive: true,
  }).catch(() => {});
}

// livekit-client 未从顶层导出 TrackSource 枚举, 这里用其协议字符串值
const SRC_SCREEN = "screen_share";

// 麦克风配置: 显式开启 浏览器 AEC/NS/AGC, 单声道 (技术方案 §7.2)
const AUDIO_CONSTRAINTS = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
};

// 会内「纪要」页签暂时隐藏: 展示形态未定稿前不对用户开放(与此前隐藏审计入口同一做法)。
// 只隐藏入口 —— NotesPanel、/api/meeting-ai* 链路、会中滚动摘要抽取(rollingSummary)全部照常运行,
// 数据照常累积; 恢复时把此开关改回 true 重新构建即可, 之前抽出的决议/待办一条不丢。
const SHOW_NOTES_ENTRY = false;

// 可选识别模型(会议室顶栏切换, 会议级共享)
// 这里刻意不写 CER 数字: 仓库里没有任何评测脚本或标注数据集能产出它(Phase 2 尚未开始),
// 摆在用户可见的文案里等于给出无凭据的准确率承诺。要恢复必须先做 asr-service 的 CER 基准。
const ASR_MODELS = [
  { value: "SenseVoiceSmall", name: "SenseVoice-Small", desc: "段批处理｜适合高准度纪要" },
  { value: "paraformer-zh-streaming", name: "Paraformer-zh-streaming", desc: "流式 chunk｜低延迟字幕" },
];

// 右侧面板宽度: 默认 340, 可拖拽范围 300~560, 且不挤掉视频区(至少留 480)
const SIDE_W_DEFAULT = 340;
const SIDE_W_MIN = 300;
const SIDE_W_MAX = 560;
const clampSideW = (w) => {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const max = Math.min(SIDE_W_MAX, Math.max(SIDE_W_MIN, vw - 480));
  return Math.round(Math.min(Math.max(w, SIDE_W_MIN), max));
};

// 聊天弹幕(左下角浮层)停留时长; 需与 index.css 中 danmaku-life 动画时长一致
const DANMAKU_MS = 6000;

// 采集正常但无字幕时的提示阈值。
// 两个电平门限对齐识别服务的丢弃判据(asr-service/server.py, 均可用环境变量覆盖):
//   SV_SPEECH_THRESHOLD   = 0.010 固定 —— 帧能量低于此值算静音
//   SV_MIN_SPEECH_RATIO   = 0.3   —— 语音帧占比不足则片段被丢
//   SV_MIN_SEGMENT_ENERGY = 0.020 —— 整段 RMS 低于此值直接丢弃
// 即峰值长期低于 0.010 时无论说多久都不会出字; 0.010~0.020 之间则高度依赖说话是否连贯。
const CAP_NO_TEXT_MS = 20000;
const CAP_LEVEL_SILENT = 0.0035;
const CAP_LEVEL_QUIET = 0.020;
const CAP_PCT = (v) => `${Math.round(v * 1000) / 10}%`;
// 转写开启但麦克风静音时的提示(模块级常量: 文案相同就保持原引用, 2s 一跳的检查不重渲染)
const CAP_MUTED_NOTICE = {
  level: "warn",
  text: "AI 转写已开启，但麦克风处于静音状态 —— 点按左下角「静音」解除静音后，你的发言才会被转写。",
};

// 稳定的空集合常量: 说话集合的 setter 都以"内容相同返回原引用"为重渲染防线,
// 空态也必须共用同一引用(相关 effect 每 100ms~300ms 跑一次)
const EMPTY_SET = new Set();

// "正在说话"的判定统一走 ../core/audio/speechGate.js(自适应噪声本底门限)。
// 不能用 LiveKit 的 ActiveSpeakersChanged: 那是服务端按固定上行音量算的, 低增益设备
// (实测说话 RMS 只有 0.003~0.006)根本不被认为在说话 -> 描边与说话提示永远不出来。
// 也不能用固定 RMS 门限: 原先取 0.008(按某台"静音 0.0009 / 说话 0.01~0.03"的设备校准),
// 换台机器或改系统输入音量就整体失效。

export default function MeetingRoom({ roomName, identity, invite: inviteToken = "", onLeave, micOn: micOnInit = true, camOn: camOnInit = true, autoTranscribe = false }) {
  // 会内跳平台纪要库用(旧「历史会议」入口的替代)。会议室始终渲染在 BrowserRouter 内,
  // 因此这里可以安全用 hook; 会后回看一律落平台纪要库(旧「历史会议」界面已删除)。
  const navigate = useNavigate();
  // webAudioMix=false(SDK 默认值): 远端音频走 <audio> 元素直出, 由 RemoteAudioSink 显式挂载。
  // (若开启 webAudioMix, 元素会被强制静音并依赖 AudioContext, 是"没声音"的常见根因)
  const roomRef = useRef(new Room({ webAudioMix: false }));
  const linkARef = useRef(null);
  // publishTrack 返回的本地音轨 publication, 静音按钮直接用它 (不能用 getTrackPublication("mic"))
  const audioPubRef = useRef(null);
  // 轨道数字静默自愈状态: 限频 + 封顶, 防止"轨道持续静默"时每 3s 重取一次麦克风死循环
  const silentSelfHealRef = useRef({ lastAt: 0, attempts: 0 });
  // 入会后"麦克风是否真的开着"自检(见下方 selfCheckMic): 定时器句柄 + 供入会 effect 取用的引用
  // (入会 effect 依赖为空且声明在前, 直接引用后面的函数会踩 TDZ, 故走 ref)
  const selfCheckMicRef = useRef(null);
  const micCheckTimersRef = useRef([]);
  const camPubRef = useRef(null);        // 摄像头 publication(开=发布, 关=unpublish+stop 释放设备)
  const screenPubRef = useRef(null);     // 屏幕共享 publication
  const [localVideo, setLocalVideo] = useState(null);
  const [camOn, setCamOn] = useState(camOnInit); // 创建页可选择入会时不带摄像头
  const [sharing, setSharing] = useState(false);
  // 本地共享开始时间(通过 attributes 广播, 全员按同一规则选出同一个焦点)
  const sharingAtRef = useRef(0);
  const [state, setState] = useState("");
  // 顶栏黄条的唯一写入口。
  // 必须集中在这里: 原先十几处调用各自 setTimeout(...,2500~5000) 排队清除,
  // 后一次提示不会取消前一次的定时器 —— 连点两次「邀请」时, 第一次的定时器会提前
  // 抹掉第二次的提示, 单独点时它又活满 2.5s, 于是停留时长看起来忽长忽短。
  // 传 0 表示常驻(入会流程分步进度、主持人离开倒计时等由调用方自己决定何时清除)。
  const stateTimer = useRef(null);
  const showState = useCallback((msg, ms = 3500) => {
    clearTimeout(stateTimer.current);
    setState(msg);
    if (msg && ms > 0) stateTimer.current = setTimeout(() => setState(""), ms);
  }, []);
  useEffect(() => () => clearTimeout(stateTimer.current), []);
  // 进行中会议的记忆(core/liveMeeting.js): 挂载写、卸载清。整页刷新时卸载钩子
  // 不会跑 —— 恰好只有"误触刷新"那一种场景需要保留, 语义正好。room/invite 由
  // MeetingPage 的 boot 冻结传入, 挂载后不变, 这对钩子一生只跑一轮。
  useEffect(() => {
    rememberLiveMeeting({ room: roomName, invite: inviteToken });
    return () => forgetLiveMeeting();
  }, [roomName]);
  const [transcripts, setTranscripts] = useState([]);
  // 采集能力探测(纯同步、只跑一次): 不支持的浏览器不会自己报错, 只会表现为
  // "字幕永远出不来", 必须在入会前后都显式告知原因。
  // getUserMedia 缺失不在此列 —— 入会路径已有专门的安全上下文报错, 避免同一问题双重提示。
  const capProbe = useMemo(() => probeCaptureSupport(), []);
  const [muted, setMuted] = useState(!micOnInit); // 创建页可选择入会时闭麦
  const [subInfo, setSubInfo] = useState({ connected: false, received: 0 });
  // 链路A 上行 WS 状态: connected | reconnecting | down (断线重连可见化)
  const [linkAStatus, setLinkAStatus] = useState("connected");
  // ASR 服务侧异常提示(容量满/会话中断), 恢复出字后自动清除
  const [asrNotice, setAsrNotice] = useState("");
  // AEC 收敛门控提示: 网关在收敛窗口开始/结束时广播 aec_gating(phase=start|end)。
  // 提示"你的语音正被回声防护暂时拦下, 字幕可能缺失" —— 没有它, 外放者会以为字幕坏了,
  // 而真相是网关在喂静音防回声(见 docs §2.2 AEC 门控)。end 丢失时按 convMs+缓冲自动清除。
  const [aecGateSec, setAecGateSec] = useState(0);
  const aecGateTimerRef = useRef(null);
  // 本端采集异常提示: {level:"warn"|"error", text} | null
  // 上行一切正常但长时间不出字幕时, 用客户端实测电平告诉用户真正的原因(输入音过低/选错设备),
  // 否则用户只会以为"这台浏览器的字幕坏了"。自己产出 final 后自动清除。
  const [capNotice, setCapNotice] = useState(null);
  // 输入电平峰值(由 AudioWorklet 每 ~100ms 上报, 按评估窗口清零)
  const inputLevelRef = useRef({ peak: 0, lastAt: 0 });
  // 本端"正在说话"的自适应判定器(见 core/audio/speechGate.js)。
  // 回调闭包建在空依赖的入会 effect 里读不到 state, 故由独立 effect 轮询映射成布尔。
  const selfGateRef = useRef(null);
  if (!selfGateRef.current) selfGateRef.current = createSpeechGate();
  const [selfSpeakingByLevel, setSelfSpeakingByLevel] = useState(false);
  // 电平诊断(字幕面板常驻行): worklet 电平回调的窗口计数按评估窗(2s)汇总展示。
  // 排障价值: "说话动画不亮"时能当场区分「worklet 没上报 / 上报了但过不了门限 / 过得了门限是别处的问题」。
  const levelCountersRef = useRef({ win: 0, loud: 0, max: 0, floor: 0, gate: 0 });
  const [levelDiag, setLevelDiag] = useState(null);
  // 自己上一次产出 final 的时刻: 判定"长时间没出字幕"的起点
  const lastSelfFinalRef = useRef(Date.now());
  // ---- 会议级共享状态(LiveKit 房间元数据为唯一事实源, 全员实时同步) ----
  //   aiTranscribe: AI 转写开关(只控链路A/ASR, 不影响麦克风发布)
  //   asrModel:     识别模型(会议内可切换, 切换后链路A 以新模型重连)
  //   host:         主持人 identity(第一个入会者声明, 先到先得)
  // AI 转写默认关闭: 新建会议不再自动开启转写(用户手动点「AI转写」才开)。
  // 入会后以房间元数据为准 —— 加入已有会议时他人已开启的转写会照常同步过来。
  const [aiTranscribe, setAiTranscribe] = useState(false);
  const aiOnRef = useRef(aiTranscribe);
  // 建档页勾的「语音转文字」: **只消费一次**(首次入会那一下)。用 ref 而不是 state 是因为
  // 进房 effect 会被断线重连重跑, 若每次都重放这个意图, 就会盖掉用户会中手动关掉的选择 ——
  // "开会自动开转写"是**开场**的默认值, 不是**每次连接**的强制值。
  const autoTranscribeRef = useRef(autoTranscribe);
  aiOnRef.current = aiTranscribe;
  const [asrModel, setAsrModel] = useState(() => localStorage.getItem("lm_asr_model") || "SenseVoiceSmall");
  const asrModelRef = useRef(asrModel);
  asrModelRef.current = asrModel;
  // 声纹识别(单设备多人分离): 会议级开关, 随房间元数据全员同步。默认关闭 ——
  // 它会把 ASR 会话重建一次(与模型热切同路径), 且标签效果依赖 asr-service 声纹模型可用。
  const [spkVoiceprint, setSpkVoiceprint] = useState(false);
  const spkVpRef = useRef(spkVoiceprint);
  spkVpRef.current = spkVoiceprint;
  // 本场已识别出的说话人数(asr-service 上报, null=还没收到任何一段声纹)。
  // 刻意只是"数出来几个人"这个事实, 不是"能不能分开发言人"的结论 —— 实测证明无法从
  // 声纹分布可靠区分"确实只有一个人在说"与"多人声纹相近分不开", 所以服务端不下结论,
  // 这里也不下: 停在 1 时把两种可能一起讲清楚, 而不是猜一个给用户。
  const [spkCount, setSpkCount] = useState(null);
  const [hostIdentity, setHostIdentity] = useState(null);
  const hostRef = useRef(null);
  hostRef.current = hostIdentity;
  const isHost = !!hostIdentity && hostIdentity === identity;
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  // 会议已结束(主持人离开 / 主持人主动结束): 全员提示后回创建页
  const [meetingEnded, setMeetingEnded] = useState(false);
  const meetingEndedRef = useRef(false);
  const [endedReason, setEndedReason] = useState("会议已结束");
  const onLeaveRef = useRef(onLeave);
  onLeaveRef.current = onLeave;
  const hostLeaveTimer = useRef(null);
  // 本端选择的扬声器(新挂载的远端 <audio> 也要设 sinkId, 故用 state 驱动)
  const [sinkId, setSinkId] = useState("");

  // 结束会议并回创建页。主持人主动结束全员会议时也会走到这里 ——
  // ended 标记写进房间元数据后, 服务端会把 RoomMetadataChanged 广播给**包括发起者本人**
  // 在内的所有客户端, 故主持人无需特殊处理, 与全员同步退出(行为一致、无竞态)。
  const endMeeting = useCallback((reason) => {
    if (meetingEndedRef.current) return;
    meetingEndedRef.current = true;
    setEndedReason(reason || "会议已结束");
    try { linkARef.current?.stop(); } catch {}
    setMeetingEnded(true);
    // 展示提示 1.8s 后自动回到创建页
    setTimeout(() => onLeaveRef.current?.(), 1800);
  }, []);
  const endMeetingRef = useRef(endMeeting);
  endMeetingRef.current = endMeeting;

  // 主持人管控参会人(闭麦/开麦、关/开视频) —— 经 token-service /api/moderate
  // (服务端验签 join token + 双条件判定主持人; 被控端 livekit-client 收到远程 mute 后
  //  自动静音本地轨道并经 TrackMuted/Unmuted 全员同步 UI)
  const moderateFailedRef = useRef(false);
  const hostModerate = useCallback(async (target, patch) => {
    if (moderateFailedRef.current) {
      showState("管控服务未就绪(请重新构建/重启 token-service)");
      return;
    }
    try {
      const r = await authedFetch("/api/moderate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // caller 已废弃: 操作者身份由服务端验签 Authorization 里的 join token 得出
        body: JSON.stringify({ room: roomName, target, ...patch }),
      });
      const j = await r.json().catch(() => ({}));
      // 仅"接口不存在"(旧版 token-service 无此端点)才标记服务未就绪;
      // 业务性 404(目标不在会/无对应轨道)只提示本次失败, 不影响后续点击
      if (r.status === 404 && (j.error === "not found" || !j.error)) {
        moderateFailedRef.current = true;
        showState("管控服务未就绪(请重新构建/重启 token-service)");
        return;
      }
      if (!r.ok) {
        showState(j.error || `管控失败(HTTP ${r.status})`);
      }
    } catch (e) {
      showState(`管控请求失败: ${e.message}`);
    }
  }, [roomName, identity, showState]);

  // 主持人主动结束全员会议: 走 /api/moderate {end:true} 把 ended 写进房间元数据,
  // 服务端广播 RoomMetadataChanged -> 全员(含主持人自己)同步退出回创建页;
  // 服务端随后(延迟 5s)真正销毁房间。
  // 与「离开会议」的区别: 后者只是本端退出, 其余人还要等 15s 宽限才判定会议结束。
  const [endAllOpen, setEndAllOpen] = useState(false);
  const [endingAll, setEndingAll] = useState(false);
  // 「邀请他人」弹窗: 站内通知(组织架构选人) + 复制链接两页签; 顶栏/⋯菜单/参会者面板共用
  const [inviteOpen, setInviteOpen] = useState(false);
  const openInvite = useCallback(() => {
    setMoreOpen(false);
    setInviteOpen(true);
  }, []);
  const confirmEndAll = useCallback(async () => {
    setEndingAll(true);
    try {
      const r = await authedFetch("/api/moderate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ room: roomName, end: true }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        // 失败时不开遮罩, 主持人留在会议里可重试
        setEndAllOpen(false);
        setEndingAll(false);
        showState(j.error || `结束会议失败(HTTP ${r.status})`, 4000);
        return;
      }
      // 成功: 保持遮罩, 等 ended 元数据广播回来触发 endMeeting
      setEndAllOpen(false);
    } catch (e) {
      setEndAllOpen(false);
      setEndingAll(false);
      showState(`结束会议请求失败: ${e.message}`, 4000);
    }
  }, [roomName, identity]);

  // 房间元数据 -> 本地应用(两个 apply 的 ref 在下方定义后赋值, 避免声明顺序问题)
  const applyAiTranscribeRef = useRef(null);
  const applyAsrModelRef = useRef(null);
  const applyVoiceprintRef = useRef(null);
  // 本轮会话起点(ms, 来自房间元数据 sessionStart): 录制列表按它过滤同名房间上一场的录音
  const [sessionStartMs, setSessionStartMs] = useState(null);
  // LiveKit 房间创建时刻(ms): 房间重建即刷新, 不受上一场元数据残留影响, 是最可靠的分界
  const [roomCreatedAtMs, setRoomCreatedAtMs] = useState(null);
  // 改一次转写开关就自增一次: 录音跟随该开关在服务端自动启停, 而录制列表是 15s 空闲轮询,
  // 不推一把的话"点了开转写、录音胶囊却十几秒后才亮"会像是没生效(本项目反复踩过"看起来
  // 没反应"这一类误判)。它只作为 useRecording 轮询 effect 的依赖使用。
  const [recPoll, setRecPoll] = useState(0);

  // 应用房间元数据(入会读取 + roomMetadataChanged 事件共用)
  // ignoreEnded: 入会初始读取时为 true —— 上一场会议遗留的 ended 标记由服务端
  // 在本次入会 seed/claimHost 请求中清除, 本地不应据此结束本场会议
  const applyRoomMeta = useCallback((meta, self, ignoreEnded = false) => {
    try {
      if (!ignoreEnded && meta?.ended === true) {
        endMeetingRef.current?.("会议已结束(主持人结束)");
        return;
      }
      if (typeof meta?.aiTranscribe === "boolean") applyAiTranscribeRef.current?.(meta.aiTranscribe, false);
      if (typeof meta?.asrModel === "string" && meta.asrModel) applyAsrModelRef.current?.(meta.asrModel, false);
      if (typeof meta?.spkVoiceprint === "boolean") applyVoiceprintRef.current?.(meta.spkVoiceprint, false);
      // 本轮会话起点(服务端在首位入会者 claimHost 时写入, 全员一致):
      // 录制面板用它过滤掉同名房间上一场的录音
      if (typeof meta?.sessionStart === "string" && meta.sessionStart) {
        const t = new Date(meta.sessionStart).getTime();
        if (Number.isFinite(t)) setSessionStartMs(t);
      }
      setHostIdentity(typeof meta?.host === "string" && meta.host ? meta.host : self);
    } catch {}
  }, []);
  const applyRoomMetaRef = useRef(applyRoomMeta);
  applyRoomMetaRef.current = applyRoomMeta;

  // 应用/广播 AI 转写开关。
  //   broadcast=true  -> 本地切换, 写入房间元数据(经 LiveKit 广播全员, 含之后入会者)
  //   broadcast=false -> 由房间元数据变更驱动(其他端改的), 只本地应用不再广播
  //
  // 这个开关同时是**本场录音的启停开关**: 服务端在写元数据的那一次请求里顺带驱动
  // egress-ctl 起/停录制(仅当改开关的人是主持人), 结果经响应的 `recording` 字段带回。
  // 录音失败不阻断转写(字幕是主链路), 但必须说出来 —— 否则"会在开、录音静默没起",
  // 会后才发现整场没有录音, 是最难补救的一类失败。
  const applyAiTranscribe = useCallback(async (next, broadcast) => {
    next = !!next;
    if (next !== aiOnRef.current) {
      aiOnRef.current = next;
      setAiTranscribe(next);
      const linkA = linkARef.current;
      const pub = audioPubRef.current;
      if (next) {
        // 开启转写 = 一次自愈时机: 重置静默自愈预算, 让看门狗重新有弹药
        // (此前预算耗尽后轨道再死就永久静默, 用户唯一的自救手段就是关开一次开关)
        silentSelfHealRef.current.attempts = 0;
        silentSelfHealRef.current.lastAt = 0;
      }
      if (linkA) {
        if (next) {
          if (!pub?.track?.isMuted) {
            await linkA.start().catch((e) => {
              console.error("[linkA] start failed", e);
              // 失败必须可见: 此前只进 console, UI 仍显示"已开启", 用户对着没字幕的
              // 开关干等。提示里给出动作 —— 再关开一次会触发链路A 的自愈重建。
              showState("语音转写开启失败，请重试一次或刷新页面", 4000);
            });
          }
        } else {
          // 关闭转写只停 WS 推流, 采集图保留 —— 本端"正在说话"的描边还要靠它取电平
          linkA.stopTranscribe();
        }
      }
    }
    if (broadcast) {
      try {
        const r = await authedFetch("/api/room-state", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ room: roomName, aiTranscribe: next }),
        });
        const j = await r.json().catch(() => ({}));
        const rec = j?.recording;
        if (rec && !rec.ok) {
          showState(
            `AI 转写已${next ? "开启" : "关闭"}，但${next ? "自动录音开启失败" : "自动停止录音失败"}: ${rec.error}`,
            6000
          );
        } else if (rec?.ok) {
          showState(next ? "AI 转写已开启，本场录音同时开始" : "AI 转写已关闭，本场录音停止并落盘", 3500);
        }
      } catch (e) {
        console.warn("[ai] 广播转写开关失败:", e.message);
      }
      // 开关一落地就重拉录音列表, 不等下一个空闲轮询(见 recPoll 注释)
      setRecPoll((n) => n + 1);
    }
  }, [roomName, showState]);
  const applyAiRef = useRef(applyAiTranscribe);
  applyAiRef.current = applyAiTranscribe;
  applyAiTranscribeRef.current = applyAiTranscribe;

  // 应用/广播识别模型(会议级): 链路A 正在采集时用新模型重连(网关会重建 ASR session)
  const applyAsrModel = useCallback(async (next, broadcast) => {
    next = String(next || "").trim();
    if (!next) return;
    if (next !== asrModelRef.current) {
      asrModelRef.current = next;
      setAsrModel(next);
      localStorage.setItem("lm_asr_model", next);
      const linkA = linkARef.current;
      // 与 setVoiceprint 同理, 不能用 isRunning 做门槛: 这里要区分两件事 ——
      // "更新链路A 上的模型字段"(必须无条件)与"发控制帧"(setAsrModel 内部按连接态自行决定)。
      // 曾条件跳过: 跳过时 linkA.asrModel 仍是旧值, 于是**下一次注册帧带旧模型**,
      // 断线重连/重新开转写都会把刚选的模型悄悄退回上一个 —— 比当下不生效更难查。
      if (linkA) await linkA.setAsrModel(next).catch((e) => console.error("[linkA] setAsrModel failed", e));
    }
    if (broadcast) {
      try {
        await authedFetch("/api/room-state", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ room: roomName, asrModel: next }),
        });
      } catch (e) {
        console.warn("[ai] 广播识别模型失败:", e.message);
      }
    }
  }, [roomName]);
  const applyModelRef = useRef(applyAsrModel);
  applyModelRef.current = applyAsrModel;
  applyAsrModelRef.current = applyAsrModel;

  // 应用/广播声纹识别开关(会议级)。开启后网关以 spk_mode=diarize 重建 ASR 会话,
  // asr-service 在房间内做在线说话人聚类, final 段附带 spk_label(会话内临时标签)。
  // 注意 setVoiceprint 不能像 setAsrModel 那样用 isRunning 做门槛: 转写关着时 WS 未建,
  // 但字段必须更新, 否则下次开启转写的注册帧带旧值, 开关状态会与全员不一致。
  const applyVoiceprint = useCallback(async (next, broadcast) => {
    next = !!next;
    if (next !== spkVpRef.current) {
      spkVpRef.current = next;
      setSpkVoiceprint(next);
      const linkA = linkARef.current;
      if (linkA) await linkA.setVoiceprint(next).catch((e) => console.error("[linkA] setVoiceprint failed", e));
      // 字幕流插一条标记: 标签口径在这一刻起变了(之前的句子没有标签, 之后的才有),
      // 用户回看时需要知道分界在哪。刻意不走网关 asr_status —— 全员各自的 session 都会
      // 因这次开关重建, 每人一条事件会把分割线刷成 N 条。
      // 列表为空时不插(入会同步开关状态也会走到这里, 空列表插分割线会顶掉"暂无转写"提示)。
      setTranscripts((prev) => (prev.length === 0
        ? prev
        : [...prev.slice(-299), { kind: "vp", on: next, endMs: Date.now() }]));
      // 人数跟着场次走: 关闭再开启会重建 ASR 会话(新的说话人注册表),
      // 旧计数若留着, 会出现"刚开启就显示上一场人数"的假象。
      setSpkCount(null);
    }
    if (broadcast) {
      try {
        await authedFetch("/api/room-state", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ room: roomName, spkVoiceprint: next }),
        });
      } catch (e) {
        console.warn("[ai] 广播声纹开关失败:", e.message);
      }
    }
  }, [roomName]);
  const applyVpRef = useRef(applyVoiceprint);
  applyVpRef.current = applyVoiceprint;
  applyVoiceprintRef.current = applyVoiceprint;

  // ---- Jitsi 式交互状态 ----
  const [remotes, setRemotes] = useState([]);       // {identity, tracks, handRaised, sharingAt}
  const [chat, setChat] = useState([]);             // {from, text, ts}
  const [chatInput, setChatInput] = useState("");
  const [unread, setUnread] = useState(0);
  // 聊天弹幕(左下角浮层): 每条停留 DANMAKU_MS 后自动消失
  const [danmaku, setDanmaku] = useState([]);       // {id, from, text}
  const danmakuSeq = useRef(0);
  const pushDanmaku = useCallback((from, text) => {
    const id = ++danmakuSeq.current;
    setDanmaku((prev) => [...prev.slice(-3), { id, from, text }]);
    setTimeout(() => setDanmaku((prev) => prev.filter((d) => d.id !== id)), DANMAKU_MS);
  }, []);
  const [handRaised, setHandRaised] = useState(false);
  const [panel, setPanel] = useState(null);         // null | caption | chat | people | qa
  // panel 的 ref 镜像: 字幕/问答的未读计数在长生命周期回调里累加(闭包捕获不到最新
  // panel), 必须经 ref 判"当前面板是否已打开" —— 已打开就不计未读。
  const panelRef = useRef(null);
  useEffect(() => { panelRef.current = panel; }, [panel]);
  // 字幕 / 问答 未读计数: 有新 final 字幕(或新问答答案)且对应面板未打开时累加,
  // 打开面板(togglePanel)即清零。与聊天 unread 同口径。
  const [captionUnread, setCaptionUnread] = useState(0);
  const [qaUnread, setQaUnread] = useState(0);
  // 面板停靠模式: true=视频区收窄与面板并排展示; false=面板悬浮覆盖在视频上。
  // 与 lm_identity / lm_join_mic 同一套"记忆上次选择"逻辑: 只有显式关过("0")才是关,
  // 从没记录过时默认停靠(首次打开聊天/字幕就是并排展示, 与旧行为一致)。
  const [docked, setDocked] = useState(() => localStorage.getItem("lm_panel_docked") !== "0");
  // 只在用户点这个开关时落盘: 开启 AI 转写、功能引导等也会 setDocked(true),
  // 那是"这一次要这样展示"而不是用户的偏好, 一并写进去会覆盖掉他真正的选择。
  const toggleDocked = useCallback(() => {
    const next = !docked;
    setDocked(next);
    try { localStorage.setItem("lm_panel_docked", next ? "1" : "0"); } catch {}
  }, [docked]);
  // 右侧面板宽度(可拖拽左边缘调整, 记忆上次选择)
  const [sideWidth, setSideWidth] = useState(() => clampSideW(Number(localStorage.getItem("lm_side_w")) || 340));
  const [sideResizing, setSideResizing] = useState(false);

  // 拖拽调整面板宽度: 左边缘手柄(指针捕获, 支持触屏)
  const startSideResize = useCallback((e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sideWidth;
    setSideResizing(true);
    const onMove = (ev) => setSideWidth(clampSideW(startW + (startX - ev.clientX)));
    const onUp = () => {
      setSideResizing(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  }, [sideWidth]);

  // 双击手柄恢复默认宽度
  const resetSideWidth = useCallback(() => {
    setSideWidth(SIDE_W_DEFAULT);
    localStorage.setItem("lm_side_w", String(SIDE_W_DEFAULT));
  }, []);

  // 宽度落盘(拖拽结束后); 视口变窄时收敛宽度避免挤掉视频区
  useEffect(() => {
    if (!sideResizing) localStorage.setItem("lm_side_w", String(sideWidth));
  }, [sideWidth, sideResizing]);
  useEffect(() => {
    const onResize = () => setSideWidth((w) => clampSideW(w));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // 当前会议场次({id, startedAt}): 房间名会被复用, 录制面板靠它只显示本场录音。
  // 由 loadHistory(拉转写历史)顺带填充 —— gateway 响应里带 meeting 字段。
  const [currentMeeting, setCurrentMeeting] = useState(null);
  // 入会时 /api/room-state 返回的**当前场次 id**(服务端权威): 同名房间会复用,
  // 问答若用 room 让服务端猜"最新一场"会命中 StartedAt 最新但可能 0 条的空场次
  // (症状: 有转写的会问不出内容 / 返回"暂无转写")。问答优先用它定位场次。
  const [roomMeetingId, setRoomMeetingId] = useState(null);
  // 供 transcript 实时事件回调读取最新场次/历史长度(闭包捕获的是首渲染旧值, 需 ref):
  // 实时转写到达且 history 为空时, 说明 roomMeetingId 还停在过时空场次 -> 触发重定位。
  const roomMeetingIdRef = useRef(null);
  const historyLenRef = useRef(0);
  roomMeetingIdRef.current = roomMeetingId;
  // ---- 会议录制(只读: 列表/进行中那一路/计时见 useRecording) ----
  // 启停不在这儿 —— 录音跟随上面的 aiTranscribe 开关在服务端自动启停。
  const notifyToast = useCallback((msg) => showState(msg, 3500), [showState]);
  const recording = useRecording({
    roomName, notify: notifyToast,
    meeting: currentMeeting, sessionStartMs, roomCreatedAtMs,
    pollSignal: recPoll,
  });

  // ---- 会议纪要问答(经 token-service /api/qa 调 LLM, 复用 jitsi 总结接口逻辑) ----
  // 输入文本/发言人胶囊/斜杠菜单等纯 UI 状态在共享组件 QaComposer 内部(与历史抽屉
  // 问答同一实现, 见 QaShared.jsx); 这里只保留问答流与在飞标记。
  const [qaList, setQaList] = useState([]);         // {q, a, ts, pending}
  const [qaLoading, setQaLoading] = useState(false);
  const [joinedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [layout, setLayout] = useState("speaker");  // speaker | gallery
  const [pinnedKey, setPinnedKey] = useState(null); // 钉选的视觉流 key
  const [moreOpen, setMoreOpen] = useState(false);
  const [showKbd, setShowKbd] = useState(false);
  // 功能分步引导: 首次进入会议室自动弹一次(localStorage 记录), 顶栏 ? 可随时重开
  // 步骤进度由 TourModal 内部维护(每次打开都是全新挂载, 自然回到第一步)
  const [tourOpen, setTourOpen] = useState(false);
  const [isFull, setIsFull] = useState(false);
  // 底部工具栏自动隐藏: 鼠标移动显示, 空闲 3.5s 隐藏(顶栏不受影响, 始终常驻)
  const [toolbarShown, setToolbarShown] = useState(true);
  const toolbarTimer = useRef(null);
  // 设备设置弹层 + 当前麦克风设置(设备/降噪开关, 设备切换后同步链路A)
  const [devSettingsOpen, setDevSettingsOpen] = useState(false);
  const [micSettings, setMicSettings] = useState({ ...AUDIO_CONSTRAINTS });
  // 请求值的 ref 副本, 专给采集上报用: onTrackSettings 挂在建房的 effect 里, 闭包捕获的是
  // 首次的 micSettings; 用户中途关掉 AEC 后, 上报若读闭包会一直报"请求了 AEC",
  // 于是"用户主动关掉"会被服务端误记成"浏览器没生效"。ref 保证读到当下值。
  const micSettingsRef = useRef({ ...AUDIO_CONSTRAINTS });
  // 链路A 从 getSettings 读回的采集**实际生效值**(onTrackSettings 写入, 内容去重后才会来)。
  // 与 micSettings(我们请求的值)分开存: 二者背离正是排障要看的信号。
  // null = 还没采集过 / 采集图未建(未授权麦克风), 面板此时不显示徽标而不是显示"未生效"。
  const [captureInfo, setCaptureInfo] = useState(null);
  // dominant speaker(自动焦点): 当前主说话人 identity
  const [dominantIdentity, setDominantIdentity] = useState(null);
  // 当前正在说话的所有 identity(描边/头像波纹用)。
  // 必须与 dominantIdentity 分开: 后者带 800ms 防抖 + 1.2s 延迟清除(为了焦点不来回跳),
  // 直接拿来画高亮会让人说话后半秒才亮、停一秒才灭。
  const [speakingIds, setSpeakingIds] = useState(() => new Set());
  // 远端音频能否播放(false = 被浏览器自动播放策略拦截, 顶栏出现提示)
  const [audioBlocked, setAudioBlocked] = useState(false);
  // 已挂载的远端 <audio> 元素池(用于手势后统一重试播放)
  const audioElsRef = useRef(new Set());
  const lastRetryRef = useRef(0);

  // 重试播放所有远端音频元素。livekit-client 不会自动把远端音轨挂到元素上
  // (由 RemoteAudioSink 显式挂载), 且挂载时的自动 play() 可能被自动播放策略拦截,
  // 故在任意用户手势 / 回到前台 / 新轨道订阅时统一重试。
  const retryAudio = useCallback(() => {
    // 节流: keydown 会随按键重复高频触发
    const t = Date.now();
    if (t - lastRetryRef.current < 300) return;
    lastRetryRef.current = t;
    // startAudio: 恢复 SDK 侧音频状态(iOS 需要它创建静音元素解锁播放)
    try { roomRef.current.startAudio?.()?.catch?.(() => {}); } catch {}
    const els = Array.from(audioElsRef.current);
    if (!els.length) return;
    Promise.allSettled(els.map((el) => el.play() ?? Promise.resolve())).then((rs) => {
      setAudioBlocked(
        rs.some((r) => r.status === "rejected" && r.reason?.name === "NotAllowedError")
      );
    });
  }, []);

  const registerAudioEl = useCallback((el, on) => {
    if (!el) return;
    if (!on) { audioElsRef.current.delete(el); return; }
    audioElsRef.current.add(el);
    // 新元素立即尝试一次(attach 内的 play 可能已被更早的手势授权, 此处兜住时序)
    Promise.resolve(el.play()).then(() => setAudioBlocked(false)).catch(() => {});
  }, []);

  useEffect(() => {
    const onGesture = () => retryAudio();
    const onVisible = () => { if (!document.hidden) retryAudio(); };
    document.addEventListener("click", onGesture, true);
    document.addEventListener("keydown", onGesture, true);
    document.addEventListener("touchstart", onGesture, true);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("click", onGesture, true);
      document.removeEventListener("keydown", onGesture, true);
      document.removeEventListener("touchstart", onGesture, true);
      document.removeEventListener("visibilitychange", onVisible);
      audioElsRef.current.clear();
    };
  }, [retryAudio]);

  // 会议计时(顶部时钟)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const clock = useMemo(() => {
    const s = Math.max(0, Math.floor((now - joinedAt) / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const mm = String(m).padStart(2, "0"), ss = String(sec).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }, [now, joinedAt]);

  // 底部工具栏自动隐藏: 鼠标移动/按键唤醒, 空闲 3.5s 收起(Jitsi 行为)。
  // 打开面板/菜单/弹窗/有状态提示时常驻, 不收 —— 那些情况下用户需要立刻能点到按钮。
  // 注意只作用于 .toolbar 与底部渐变, 顶栏(会议信息/AI转写/录制/邀请)始终常驻。
  const wake = useCallback(() => {
    setToolbarShown(true);
    clearTimeout(toolbarTimer.current);
    toolbarTimer.current = setTimeout(() => setToolbarShown(false), 3500);
  }, []);
  useEffect(() => {
    wake();
    window.addEventListener("mousemove", wake);
    window.addEventListener("keydown", wake);
    return () => {
      window.removeEventListener("mousemove", wake);
      window.removeEventListener("keydown", wake);
      clearTimeout(toolbarTimer.current);
    };
  }, [wake]);
  const toolbarHidden =
    !toolbarShown && !panel && !moreOpen && !showKbd && !devSettingsOpen && !state && !tourOpen;

  const refreshRemotes = useCallback((r) => {
    const list = [];
    for (const p of r.remoteParticipants.values()) {
      list.push({
        identity: p.identity,
        tracks: Array.from(p.trackPublications.values()),
        handRaised: !!p.attributes?.handRaised,
        // 共享开始时间(由共享者通过 attributes 广播): 全员按同一规则选焦点
        sharingAt: Number(p.attributes?.sharingAt || 0),
      });
    }
    setRemotes(list);
  }, []);

  useEffect(() => {
    const room = roomRef.current;
    let cancelled = false;

    const onChange = () => refreshRemotes(room);
    const onData = (payload, participant, _kind, topic) => {
      try {
        const msg = JSON.parse(new TextDecoder().decode(payload));
        // 主持人控制帧带独立 topic(lk.moderate), 优先按 topic 分流;
        // 聊天帧无 topic, 仍按 msg.type 判定。
        const isModerate = topic === "lk.moderate" || (!topic && msg.type === "moderate");
        if (msg.type === "chat") {
          const from = participant?.identity ?? "?";
          const text = String(msg.text ?? "").slice(0, 2000);
          setChat((prev) => [...prev.slice(-199), { from, text, ts: Date.now() }]);
          setUnread((u) => u + 1);
          pushDanmaku(from, text);
        } else if (isModerate && !participant && Array.isArray(msg.cmds)) {
          // 主持人管控(服务端定向下发, participant 为空): 真正静音/恢复本地轨道并同步 UI
          for (const c of msg.cmds) {
            if (c.kind === "audio") {
              const pub = audioPubRef.current;
              if (pub?.track) {
                (c.muted ? pub.track.mute() : pub.track.unmute()).catch(() => {});
                setMuted(!!c.muted);
                // 静音期间不再产出转写, 但采集图保留(轨道 enabled=false 自然输出静音)
                if (c.muted) linkARef.current?.stopTranscribe();
                else if (aiOnRef.current) linkARef.current?.start().catch(() => {});
              }
            } else if (c.kind === "video") {
              const pub = camPubRef.current;
              if (pub?.track) {
                (c.muted ? pub.track.mute() : pub.track.unmute()).catch(() => {});
                setCamOn(!c.muted);
              }
            }
          }
        }
      } catch {}
    };
    const onAttrs = () => refreshRemotes(room);
    // 房间元数据变更 -> 同步会议级共享状态(转写开关/识别模型/主持人)
    const onRoomMeta = (metadata) => {
      let m = {};
      try { m = JSON.parse(metadata || "{}"); } catch {}
      applyRoomMetaRef.current?.(m, room.localParticipant.identity);
    };

    // 本地轨道被(主持人经服务端)远程静音/取消静音 -> 同步本地工具栏 UI
    // 只处理本地参与者: RoomEvent.TrackMuted 对远端轨道静音也会触发,
    // 否则主持人管控他人时会误改自己的麦/视频按钮状态
    const selfIdentity = room.localParticipant.identity;
    const onLocalTrackMute = (pub, participant) => {
      if (participant && participant.identity !== selfIdentity) {
        refreshRemotes(room); // 主持人管控他人后, 刷新列表里的对方图标状态
        return;
      }
      if (pub?.kind === "audio") setMuted(!!pub.track?.isMuted);
      else if (pub?.kind === "video") setCamOn(!pub.track?.isMuted);
    };

    // 主持人离开 -> 会议对所有人结束(回到创建页)
    // 15s 宽限: 主持人刷新页面/瞬时断线需要重新加载页面+重连+重新发布轨道,
    // 3.5s 会误判为离开把全员踢出; 主持人重连回来(onParticipantBack)即取消倒计时。
    const onParticipantLeft = (p) => {
      refreshRemotes(room);
      // 离开者不再有任何 partial/final 事件来清掉其"正在处理…"提示, 就地清除,
      // 否则会变成永久残留的幽灵条目(如 Fan 离开后仍挂着"正在处理…")。
      if (p?.identity) {
        setTranscripts((prev) =>
          prev.filter((t) => !(t.kind === "partial" && t.participantName === p.identity))
        );
      }
      if (p?.identity && hostRef.current && p.identity === hostRef.current && !meetingEndedRef.current) {
        clearTimeout(hostLeaveTimer.current);
        // 常驻(ms=0): 这条要一直显示到主持人回来或倒计时结束, 不能自动消失。
        // 走 showState 而不是裸 setState —— 否则上一条提示残留的定时器会把它提前抹掉。
        showState(`主持人已离开，等待重新连接…`, 0);
        hostLeaveTimer.current = setTimeout(() => {
          showState("", 0);
          endMeetingRef.current?.("主持人已离开，会议结束");
        }, 15000);
      }
    };
    const onParticipantBack = (p) => {
      onChange();
      if (p?.identity && hostRef.current && p.identity === hostRef.current) {
        clearTimeout(hostLeaveTimer.current); // 主持人重连回来了 -> 会议继续
        showState("", 0);
      }
    };

    // dominant speaker: 缓存最新主说话人 identity(供焦点计算使用)
    const dominantRef = { current: null };
    const dominantTimer = { current: null };
    const onActiveSpeakers = (speakers) => {
      const list = (speakers || []).filter((p) => p.isSpeaking !== false);
      const ids = list.map((p) => p.identity);
      // 高亮用即时集合(不防抖), 停 speak 立刻灭。
      // 内容相同必须返回原引用: 本事件约每 300ms 触发一次, 每次给新 Set 会持续重渲染整个舞台。
      setSpeakingIds((cur) => {
        if (cur.size === ids.length && ids.every((id) => cur.has(id))) return cur;
        return new Set(ids);
      });
      // 防抖: 主说话人保持稳定 800ms 才切焦点, 避免双人交替说话时画面来回跳
      const next = ids[0] ?? null;
      if (next === dominantRef.current) return;
      clearTimeout(dominantTimer.current);
      if (!next) {
        dominantTimer.current = setTimeout(() => {
          dominantRef.current = null;
          setDominantIdentity(null);
        }, 1200); // 无人说话 1.2s 后清除(期间保留上一个, 防停顿闪回)
        return;
      }
      clearTimeout(dominantTimer.current);
      dominantTimer.current = setTimeout(() => {
        dominantRef.current = next;
        setDominantIdentity(next);
      }, 800);
    };

    room
      .on(RoomEvent.TrackSubscribed, onChange)
      .on(RoomEvent.TrackUnsubscribed, onChange)
      .on(RoomEvent.TrackPublished, onChange)
      .on(RoomEvent.ParticipantConnected, onParticipantBack)
      .on(RoomEvent.ParticipantDisconnected, onParticipantLeft)
      .on(RoomEvent.DataReceived, onData)
      .on(RoomEvent.ParticipantAttributesChanged, onAttrs)
      .on(RoomEvent.RoomMetadataChanged, onRoomMeta)
      .on(RoomEvent.ActiveSpeakersChanged, onActiveSpeakers)
      .on(RoomEvent.TrackMuted, onLocalTrackMute)
      .on(RoomEvent.TrackUnmuted, onLocalTrackMute)
      // 兜底: 主持人结束会议后服务端会 deleteRoom(见 token-service), 房间销毁会以
      // ROOM_DELETED 掐断所有人的连接。正常路径下大家已先收到 ended 元数据广播走了
      // endMeeting, 这里只兜住"错过广播"的端(迟到入会/正在重连), 避免它们停在
      // "自动重连"却永远连不上。本端主动离会是 CLIENT_INITIATED, 不会命中这里。
      .on(RoomEvent.Disconnected, (reason) => {
        if (reason === DisconnectReason.ROOM_DELETED) {
          endMeetingRef.current?.("会议已结束");
        }
      });

    (async () => {
      try {
        showState("正在申请 token…", 0);
        const { token, serverUrl } = await fetchToken(roomName, identity, inviteToken);
        if (cancelled) return;
        // 令牌持有: 后续特权接口(room-state / moderate / 录制)都要带上它,
        // 服务端据此验签取操作者身份(见 core/api/joinToken.js)。
        // 同时注册续期回调: 长会跨过 6h TTL 时自动重新签发, 只换本地副本、
        // 不动 LiveKit 连接, 用户无感(媒体连接本身由 LiveKit 原生 RefreshToken 续期)。
        setJoinToken(token);
        configureTokenRefresh(() => fetchToken(roomName, identity, inviteToken).then((r) => r.token));

        showState("正在获取麦克风/摄像头…", 0);
        // 关键: 先拿到 浏览器 AEC/NS/AGC 处理后的音频轨道, 发布 + 采集用同一条
        // getUserMedia 仅在安全上下文(HTTPS 或 localhost)可用; http://IP 访问时 mediaDevices 为 undefined
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error(
            `当前页面(${location.protocol}//${location.host})不是安全上下文(HTTPS 或 localhost)，浏览器拒绝麦克风权限。` +
              "跨设备请用 SSH 隧道后打开 http://localhost:18080，或用已装本机证书的 https 地址访问。"
          );
        }
        // 创建页选择「不开视频」时不申请摄像头(摄像头灯不亮), 会中开启时再获取
        const micStream = await navigator.mediaDevices.getUserMedia({
          audio: AUDIO_CONSTRAINTS,
          video: camOnInit ? { width: 1280, height: 720, aspectRatio: 16 / 9 } : false,
        });
        if (cancelled) {
          micStream.getTracks().forEach((t) => t.stop());
          return;
        }
        const nativeAudioTrack = micStream.getAudioTracks()[0];
        const localVideoTrack = micStream.getVideoTracks()[0];
        // 包成 livekit LocalAudioTrack(仍持有同一原生轨道, 保留 AEC)
        const localAudioTrack = nativeAudioTrack
          ? new LocalAudioTrack(nativeAudioTrack, nativeAudioTrack.getConstraints(), true)
          : null;

        showState("连接 LiveKit…", 0);
        await room.connect(serverUrl, token);
        // 进了房间就把「邀请他人」要用的门户组织架构预取下来(近 2000 人 / 约 280KB, 走我们
        // 自己的服务端, 与下面的 room-state 并行)。不预取的话, 主持人点开弹窗才开始转圈,
        // 而那往往正是会议刚开始急着喊人的时候。失败静默: 弹窗里会显示原因并可重试。
        prefetchOrgDirectory();

        // 会议级共享状态同步: 房间元数据存在则以其为准(全员一致);
        // 同时声明主持人(服务端先到先得, 房间已有 host 则不覆盖 -> 第一个入会的人是主持人)。
        // seed 只带本机偏好(asrModel): 转写/声纹开关**不**通过 seed 上传 —— 新一轮会议由
        // 服务端强制关(见 room-state 的 resetSwitches)。前端此刻的 aiOnRef 可能已被上面
        // applyRoomMeta 读到的上一场残留元数据污染, 拿它当默认值上传会让"重开必关"落空。
        // 唯一的例外是下面 wantAutoOn: 那是建档页上用户刚勾的意图, 走**显式字段**而非 seed
        // (服务端对显式布尔是"照单收下", 对 seed 才是"仅在该项没被设过时兜底")。
        const wantAutoOn = autoTranscribeRef.current;
        autoTranscribeRef.current = false;
        let meta = {};
        try { meta = JSON.parse(room.metadata || "{}"); } catch { meta = {}; }
        // ignoreEnded=true: 上一场遗留的 ended 标记不作数(本次入会请求会清除它)
        applyRoomMetaRef.current?.(meta, identity, true);
        try {
          const r = await authedFetch("/api/room-state", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              room: roomName,
              claimHost: identity,
              seed: { asrModel: asrModelRef.current },
              ...(wantAutoOn ? { aiTranscribe: true } : {}),
            }),
          });
          const rj = await r.json().catch(() => ({}));
          // 房间创建时刻: 独立于 aiTranscribe/asrModel/host 是否返回, 必须解析
          if (typeof rj?.roomCreatedAt === "string") {
            const t = new Date(rj.roomCreatedAt).getTime();
            if (Number.isFinite(t)) setRoomCreatedAtMs(t);
          }
          // 当前场次 id(服务端权威): 问答/历史定位场次用, 避免按 room 猜"最新一场"
          // 命中 StartedAt 最新但 0 条的空场次(见 roomMeetingId 声明注释)。
          if (Number.isFinite(Number(rj?.meetingId)) && Number(rj.meetingId) > 0) {
            setRoomMeetingId(Number(rj.meetingId));
          }
          // 新一轮会议(服务端已开新场次): mount 那次 loadHistory 与本请求并发,
          // 可能早于开轮、拿到的是上一场的场次与转写 -> 用新场次 id 重拉对齐。
          // 直接传 id 而不依赖刚 set 的 roomMeetingId: state 更新是异步的, 闭包仍持旧值。
          if (rj?.freshRound) loadHistoryRef.current?.(Number(rj.meetingId));
          if (r.ok && rj && (typeof rj.aiTranscribe === "boolean" || rj.asrModel || rj.host)) {
            applyRoomMetaRef.current?.(rj, identity);
          }
        } catch {}

        showState("发布音视频…", 0);
        if (localAudioTrack) {
          audioPubRef.current = await room.localParticipant.publishTrack(localAudioTrack);
          // 创建页选择「不开麦」入会: 轨道照常发布但置静音(会中可随时打开)
          if (!micOnInit) await localAudioTrack.mute().catch(() => {});
          // LiveKit 可能**内部**换掉音轨(轨道 ended -> 回退默认设备等), 此时 SDK 的
          // track.mediaStreamTrack 已是新轨道, 而链路A 仍绑着旧轨 —— 旧轨被 stop 后输出恒 0,
          // 表现正是"麦克风开着却没字幕"(见 onSilentTrack 注释)。这里监听 Restarted,
          // SDK 一换轨就把链路A 同步过去, 而不是等 3s 静默看门狗再重取麦克风。
          const onTrackRestarted = () => {
            const pub = audioPubRef.current;
            const nt = pub?.track?.mediaStreamTrack;
            const linkA = linkARef.current;
            if (linkA && nt && nt !== linkA.track) {
              console.warn("[linkA] track restarted by SDK, re-binding capture");
              linkA.replaceTrack(nt).catch((e) => console.warn("[linkA] rebind after restart failed", e?.message ?? e));
            }
          };
          localAudioTrack.on(TrackEvent.Restarted, onTrackRestarted);
          audioPubRef.current._onTrackRestarted = onTrackRestarted;
        }
        if (localVideoTrack) {
          camPubRef.current = await room.localParticipant.publishTrack(localVideoTrack);
          setLocalVideo(localVideoTrack);
          // 创建页选择「不开视频」入会: 同上
          if (!camOnInit) await localVideoTrack.mute().catch(() => {});
        }

        // ---- 链路A: 对同一路 AEC 处理音轨做 PCM 采集直推 gateway ----
        showState("启动链路A…", 0);
        linkARef.current = new AudioCaptureLinkA(nativeAudioTrack, {
          room: roomName,
          participant: identity,
          gatewayWsUrl: AudioCaptureLinkA.wsUrlFromLocation(),
          asrModel: asrModelRef.current,
          // 房内其他参会者数(每次注册帧实时求值): 让 gateway 知道"会议正在进行中",
          // 避免安静超宽限后刷新被误判成新场次(见 AudioCaptureLinkA.getPeers 注释)
          getPeers: () => room.remoteParticipants?.size ?? 0,
          // 声纹识别开关: 入会时房间元数据可能已把它打开(applyRoomMeta 早于本行执行),
          // 必须在构造时就带上, 否则首场注册帧带 false、开启状态要等到第一次控制帧才生效
          spkVoiceprint: spkVpRef.current,
          // 上行 WS 断线时让字幕面板可见地提示(不重连成功前用户必须能感知字幕已中断)
          onStatus: (s) => setLinkAStatus(s),
          // 采集实际生效设置: 控制台日志 + 上报服务端(排障) + 存进 state
          // (设备面板的"已生效/未生效"徽标就吃这份数据, 见 DeviceSettings)
          // 连同"请求值"一起报: 服务端要能区分"浏览器没生效"与"用户自己关掉了",
          // 只有实际值的话, 后者会被算进前者的计数里。
          onTrackSettings: (info) => {
            setCaptureInfo(info);
            reportCaptureSettings(roomName, identity, info, {
              echoCancellation: micSettingsRef.current.echoCancellation,
              noiseSuppression: micSettingsRef.current.noiseSuppression,
              autoGainControl: micSettingsRef.current.autoGainControl,
            });
          },
          // 输入电平: 1) 供字幕面板判断"麦克风没信号 / 输入音过小"
          //           2) 喂给自适应判定器 -> 驱动本端"正在说话"(见 core/audio/speechGate.js)
          onInputLevel: (rms) => {
            const now = Date.now();
            const w = inputLevelRef.current;
            if (rms > w.peak) w.peak = rms;
            w.lastAt = now;

            const gate = selfGateRef.current;
            const on = gate.push(rms, now);
            const { floor, gate: g } = gate.snapshot();
            const c = levelCountersRef.current;
            c.win++;
            if (rms > c.max) c.max = rms;
            c.floor = floor;
            c.gate = g;
            if (on) c.loud++;
            // 恢复了非零电平: 重置自愈计数(下次再静默可以重新开始试)
            if (rms > 0.001) silentSelfHealRef.current.attempts = 0;
          },
          // 轨道数字静默看门狗(采集图在跑但输入连续 3s 全为 0): 本端采集坏了, 与"没说话"无关。
          // 这与"静音按钮"(enabled=false 是有意的)不同 —— 用户麦克风是开着的却没声音,
          // 常见于 LiveKit 静音切换/系统换设备后链路A 仍采样旧轨道(旧轨道已 stop 输出恒 0)。
          // 处理: 就地重取音轨并重绑链路A(见 healSilentTrack, 内含限频/封顶)。
          onSilentTrack: (facts) => {
            healSilentTrackRef.current?.(facts);
          },
        });
        // 采集图常驻: 只要拿到了麦克风就建 AudioContext + worklet(先以 level-only 跑)。
        // 转写默认关闭, 若只在推流时才采集, 本端"正在说话"的描边在默认状态下根本不会亮。
        // 采集失败不该阻断入会: 语音通话本身不依赖链路A, 只是没了字幕与本端描边。
        await linkARef.current.startCapture().catch((e) => {
          console.warn("[linkA] 采集图启动失败(不影响通话):", e?.message ?? e);
        });
        if (cancelled) return;

        // 入会后自检"麦克风是否真的开着"(见 selfCheckMic): 意图开麦 ≠ 链路真的在产出。
        // 1.5s/4s/8s 三轮, 每轮只补当前需要的那一级; 三轮都救不活才向用户开口。
        micCheckTimersRef.current = [1500, 4000, 8000].map((ms, i, all) =>
          setTimeout(() => {
            if (!cancelled) selfCheckMicRef.current?.(i === all.length - 1);
          }, ms)
        );

        // 转写开启(入会即为开)才真正推流; 房间内还没人设置过开关则把本端默认值广播出去
        if (aiOnRef.current && micOnInit) await linkARef.current.start().catch(() => {});
        else if (!room.metadata) applyAiRef.current(aiOnRef.current, true);
        if (cancelled) return;

        showState("", 0);
        refreshRemotes(room);
      } catch (err) {
        console.error(err);
        // 常驻(ms=0): 入会进度条本身是常驻的, 它的终态错误若 3.5s 就消失, 用户只会看到
        // 一个"能点但没声音"的空房间 —— 非安全上下文被拒麦克风时尤其容易误判成设备坏了。
        showState(`错误: ${err.message}`, 0);
      }
    })();

    return () => {
      cancelled = true;
      clearTimeout(dominantTimer.current);
      clearTimeout(hostLeaveTimer.current);
      micCheckTimersRef.current.forEach(clearTimeout);
      micCheckTimersRef.current = [];
      // 摘掉 Restarted 监听, 防止离会后 SDK 再换轨时回调访问已停的链路A
      if (audioPubRef.current?._onTrackRestarted) {
        try { audioPubRef.current.track?.off?.(TrackEvent.Restarted, audioPubRef.current._onTrackRestarted); } catch {}
      }
      if (linkARef.current) { linkARef.current.stop(); linkARef.current = null; }
      // disconnect 不会停止 MediaStreamTrack: 不显式 stop 则离会后摄像头灯仍亮着
      if (camPubRef.current?.track) { try { camPubRef.current.track.stop(); } catch {} camPubRef.current = null; }
      room.disconnect().catch(() => {});
      // 离会只注销续期回调(停掉定时器, 不再重新签发), **令牌本身保留**:
      // 历史会议页的提问(/api/qa)同样靠验签确定提问人, 令牌若随离会清掉,
      // 会后提问会全部落 ActorKnown=0("未知提问人(未验签)")。令牌已持久化到
      // sessionStorage(joinToken.js), 关标签页即失效; 再入会时 setJoinToken 覆盖。
      configureTokenRefresh(null);
    };
  }, [roomName, identity, refreshRemotes]);

  // 订阅 transcript
  useEffect(() => {
    const tc = new TranscriptClient((evt) => {
      // P1-A: 字幕只走链路A(真实ASR), 过滤掉链路B 等非 A 来源, 保证面板干净
      if (evt.link && evt.link !== "A") return;
      // 房间级兜底: 网关按订阅 room 过滤后本不该再有他房字幕, 但网关若为旧版/订阅
      // 连接重连瞬间带不上 room, 仍可能串入 —— 这里再按本房间名丢弃一次。
      if (evt.room && evt.room !== roomName) return;
      setTranscripts((prev) => {
        // partial(识别中/正在处理)是瞬时提示, 每人只保留最新一条:
        //   - 按 participant 清理(不能按 trackId —— ASR session 重建会换 trackId,
        //     旧 session 的 processing partial 会永远卡在"正在处理…"变成幽灵条目)
        //   - 该人产出 final 时, 其未完成的 partial 提示一并清除
        const rest = prev.filter(
          (t) => !(t.kind === "partial" && t.participantName === evt.participantName)
        );
        return [...rest.slice(-299), evt];
      });
      // 我自己的字幕恢复产出 -> 清掉 ASR 异常提示
      if (evt.participantName === identity && evt.kind === "final") {
        setAsrNotice("");
        lastSelfFinalRef.current = Date.now();
        setCapNotice(null);
      }
      // 字幕未读计数: 任何 final 字幕(正式转写)到达且字幕面板未打开时累加;
      // 打开字幕面板(togglePanel)即清零。partial 不算(瞬时预览, 见下).
      if (evt.kind === "final" && panelRef.current !== "caption") {
        setCaptionUnread((u) => u + 1);
      }
      // 实时转写到达但 history 仍为空(roomMeetingId 停在过时空场次) -> 触发 loadHistory
      // 重定位: 它会用 ?room= 取"该房间最新一场"并纠正 roomMeetingId, 让问答/聊天/历史
      // 不再锁死在 0 条空场次(症状: 字幕有内容但总结"暂无转写")。history 非空后不再触发。
      if (evt.kind === "final" && historyLenRef.current === 0 && roomMeetingIdRef.current) {
        loadHistoryRef.current?.();
      }
    }, (connected, received) => setSubInfo({ connected, received }), (msg) => {
      if (msg?.type !== "asr_status") return;
      // 识别模型热切换: 网关已把旧模型积压的音频冲刷成 final(先于本事件到达),
      // 此处插入分割线条目 -> 字幕流呈现「旧模型文本 / 分割线 / 新模型文本」
      if (msg.status === "model_switching") {
        setTranscripts((prev) => {
          // 切换后旧 session 的 partial 提示不会再有 final 来清掉, 顺手移除防幽灵条目
          const next = prev.filter((t) => !(t.kind === "partial" && t.participantName === msg.participant));
          // 高亮旧模型的"话尾": 从尾部回溯, 同一发言人、仍是旧模型、且刚产出不久
          // (冲刷发生在切换瞬间, 距分割线到达不会超过 END_FLUSH_MS=15s) 的连续 final,
          // 标记 legacyTail 供渲染层加高亮样式; 更早的普通旧句子不标, 免得满屏高亮
          const now = Date.now();
          for (let i = next.length - 1, n = 0; i >= 0 && n < 5; i--, n++) {
            const t = next[i];
            if (
              t.kind === "final" && !t.legacyTail &&
              t.participantName === msg.participant && t.asrModel === msg.fromModel &&
              (!t.endMs || now - t.endMs <= 20000)
            ) {
              next[i] = { ...t, legacyTail: true };
            } else break;
          }
          return [
            ...next.slice(-299),
            {
              kind: "divider",
              room: msg.room,
              participantName: msg.participant || "",
              fromModel: msg.fromModel,
              toModel: msg.toModel,
              endMs: Date.now(),
            },
          ];
        });
        return;
      }
      // 本场已识别出的说话人数: 服务端只在**数量变化**时下发, 所以这里是覆盖式更新。
      // 关闭声纹开关会重建 session, 服务端不会补发"归零", 必须借开关回调清零
      // (见 applyVoiceprint 里的 setSpkCount), 否则上一场的人数会常驻。
      // 服务端刻意只报数不报结论 —— 见下方 vp-desc 为什么停在 1 时不能断言。
      if (msg.status === "spk_count") {
        setSpkCount(msg.count);
        return;
      }
      // AEC 收敛门控边沿(网关 gateObserver 只在窗口开始/结束各发一次):
      // 提示只发给当事人才有意义 —— 门控拦的是"这个人的麦克风正收着别人的外放"。
      // 倒计时用服务端回传的 convMs(收敛窗口配置值)倒数, 让用户知道"这不是坏了, 多久后恢复"。
      if (msg.status === "aec_gating" && msg.participant === identity) {
        clearInterval(aecGateTimerRef.current);
        if (msg.phase === "start") {
          const sec = Math.max(1, Math.round((Number(msg.convMs) || 15000) / 1000));
          setAecGateSec(sec);
          // 每秒倒数; 到 0 即清除(也覆盖 end 事件丢失的情况; 订阅者断线重连错过 end 同理)
          aecGateTimerRef.current = setInterval(() => {
            setAecGateSec((s) => (s <= 1 ? 0 : s - 1));
          }, 1000);
        } else {
          setAecGateSec(0);
        }
        return;
      }
      // ASR 服务侧异常(容量已满/会话重连耗尽)只发给当事人才提示, 免得全员误以为字幕坏了
      if (msg.participant !== identity) return;
      if (msg.status === "capacity_exceeded") setAsrNotice("AI 转写并发已满, 你的语音暂未接入识别");
      else if (msg.status === "session_failed") setAsrNotice("识别会话中断, 正在自动恢复");
    }, { room: roomName });
    tc.start();
    return () => {
      tc.stop();
      clearInterval(aecGateTimerRef.current);
    };
  }, []);

  // 本端"正在说话"(电平驱动): 把自适应判定器的状态映射成布尔。
  // 必须放在独立 effect 里 —— onInputLevel 回调建在空依赖的入会 effect 内, 闭包读不到最新 state。
  useEffect(() => {
    const timer = setInterval(() => {
      setSelfSpeakingByLevel(selfGateRef.current.speakingAt());
    }, 250);
    return () => clearInterval(timer);
  }, []);

  // ---- 远端"正在说话"的本地检测 ----
  // 同样不能只信 LiveKit 的 ActiveSpeakersChanged: 那是服务端按固定上行音量算的, 对低增益
  // 输入设备的远端会整场漏判(表现为"服务器上看不到谁在说话")。这里在浏览器侧对已订阅的
  // 远端音轨做电平分析: 每人一个 AnalyserNode 共用一个 AudioContext, 判定口径与本端完全一致
  // (同一个 speechGate 工厂), 保证同场会议里本端与远端的表现不会出现两套标准。
  // 注意: 分析节点只从源取数据、不接 destination —— 声音仍由 RemoteAudioSink 的 <audio> 播放,
  // 否则会造成双份播放/回声。
  const remoteMapRef = useRef(new Map()); // identity -> { track, src, an, gate, buf }
  const remoteCtxRef = useRef(null);
  const [remoteSpeakingIds, setRemoteSpeakingIds0] = useState(() => EMPTY_SET);
  const remoteSpeakingRef = useRef(EMPTY_SET);
  const setRemoteSpeakingIds = useCallback((next) => {
    const cur = remoteSpeakingRef.current;
    if (cur.size === next.size && [...next].every((x) => cur.has(x))) return;
    remoteSpeakingRef.current = next;
    setRemoteSpeakingIds0(next);
  }, []);

  // 自动播放策略会把新建的 AudioContext 压在 suspended, 此时分析读数全 0。
  // 复用与 retryAudio 相同的手势时机(独立注册, 不并进上面的 effect: 那边早于本块声明,
  // 引用这里的回调会踩 TDZ)。
  //
  // 顺带把**上行**的采集图也纳进来: 它同样是被自动播放策略压在 suspended 的 AudioContext,
  // 而原先只有 start()(开转写/解除静音那一刻)会去 resume —— 于是"转写关着 + 入会即被挂起"
  // 的机器上, 采集图一路死到用户自己察觉"好像没录音"去点麦克风按钮(那次点击顺带当了手势)。
  // 现在任意一次手势/回到前台都试着拉活, 用户不必知道这件事存在。
  // 限流 1s: keydown 会随按键重复触发, 而救不活时每键一次就会整套重建一次。
  useEffect(() => {
    let lastCaptureAt = 0;
    const unlock = () => {
      const ctx = remoteCtxRef.current;
      if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
      const linkA = linkARef.current;
      if (!linkA) return;
      const now = Date.now();
      if (now - lastCaptureAt < 1000) return;
      lastCaptureAt = now;
      // 只读一眼就放行: 采集图正常(running)时不必走一遍 await
      if (linkA.captureCtxState === "running") return;
      linkA.ensureLive().catch(() => {});
    };
    document.addEventListener("click", unlock, true);
    document.addEventListener("keydown", unlock, true);
    document.addEventListener("touchstart", unlock, true);
    document.addEventListener("visibilitychange", unlock);
    return () => {
      document.removeEventListener("click", unlock, true);
      document.removeEventListener("keydown", unlock, true);
      document.removeEventListener("touchstart", unlock, true);
      document.removeEventListener("visibilitychange", unlock);
    };
  }, []);

  // 随远端轨道增删维护分析节点。依赖 remotes(远端轨道列表)而非 entries:
  // entries 是渲染期才构造的普通变量, 本 effect 在其声明之前, 引用会踩 TDZ。
  useEffect(() => {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return undefined;
    if (!remoteCtxRef.current) remoteCtxRef.current = new Ctor();
    const ctx = remoteCtxRef.current;
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const map = remoteMapRef.current;

    const wanted = new Map();
    for (const r of remotes) {
      const pub = r.tracks.find((t) => t.kind === "audio" && t.isSubscribed && t.track && !t.track.isMuted);
      // 静音的麦不建节点: 轨道 enabled=false 时读数恒 0, 留着只会让状态判定空转
      if (pub) wanted.set(r.identity, pub.track);
    }
    for (const [id, n] of map) {
      if (wanted.get(id) === n.track) continue;
      try { n.src.disconnect(); n.an.disconnect(); } catch {}
      map.delete(id);
      setRemoteSpeakingIds(new Set([...remoteSpeakingRef.current].filter((x) => x !== id)));
    }
    for (const [id, track] of wanted) {
      if (map.has(id)) continue;
      try {
        const src = ctx.createMediaStreamSource(new MediaStream([track]));
        const an = ctx.createAnalyser();
        an.fftSize = 1024;
        an.smoothingTimeConstant = 0; // 自己算时域 RMS, 不需要 SDK 那套指数平滑
        src.connect(an);
        map.set(id, { track, src, an, gate: createSpeechGate(), buf: new Float32Array(an.fftSize) });
      } catch (err) {
        // 拿不到分析节点只影响说话高亮, 不该影响通话
        console.warn("[remoteLevel] 分析节点创建失败:", err?.message ?? err);
      }
    }
    return undefined;
  }, [remotes, setRemoteSpeakingIds]);

  // 轮询读数(100ms, 与本端 worklet 上报节奏一致)。
  // AudioContext 未 running 时整轮跳过且**不清空集合**: 半更新会让说话状态忽亮忽灭。
  useEffect(() => {
    const timer = setInterval(() => {
      const ctx = remoteCtxRef.current;
      const map = remoteMapRef.current;
      if (!ctx || ctx.state !== "running" || map.size === 0) return;
      const now = Date.now();
      const next = new Set();
      for (const [id, n] of map) {
        n.an.getFloatTimeDomainData(n.buf);
        let sum = 0, peak = 0;
        for (let i = 0; i < n.buf.length; i++) {
          const v = n.buf[i];
          sum += v * v;
          const a = v < 0 ? -v : v;
          if (a > peak) peak = a;
        }
        // 全 0 = 这条轨目前没有可分析的样本(被自动播放策略拦下 / 尚未解码):
        // 不喂判定器(免得把本底误学到 0), 只沿用保持窗内的旧状态
        if (peak === 0) {
          if (n.gate.speakingAt(now)) next.add(id);
          continue;
        }
        n.gate.push(Math.sqrt(sum / n.buf.length), now);
        if (n.gate.speakingAt(now)) next.add(id);
      }
      setRemoteSpeakingIds(next);
    }, 100);
    return () => clearInterval(timer);
  }, [setRemoteSpeakingIds]);

  // 离会彻底释放(上面的维护 effect 随 remotes 反复跑, 销毁只能在卸载时做)
  useEffect(() => {
    const map = remoteMapRef.current;
    return () => {
      for (const [, n] of map) {
        try { n.src.disconnect(); n.an.disconnect(); } catch {}
      }
      map.clear();
      remoteCtxRef.current?.close().catch(() => {});
      remoteCtxRef.current = null;
    };
  }, []);

  // 电平诊断行(字幕面板): 每 2s 汇总 worklet 电平上报情况并清零计数。
  // 判据用「最近是否收到过 level 上报」—— 采集图常驻(不依赖转写开关), 收不到只可能是
  // worklet 没跑(采集图启动失败/context 未拉起), 与网络无关(level 不经网络)。
  useEffect(() => {
    const timer = setInterval(() => {
      const w = inputLevelRef.current;
      const c = levelCountersRef.current;
      const active = Date.now() - w.lastAt < 3000;
      setLevelDiag({ active, peak: w.peak, win: c.win, loud: c.loud, floor: c.floor, gate: c.gate });
      w.peak = 0;
      // floor/gate 不清零: 它们是本底跟踪的当前值, 清零会让诊断行在安静时显示 0
      c.win = 0; c.loud = 0; c.max = 0;
    }, 2000);
    return () => clearInterval(timer);
  }, []);

  // 采集正常但迟迟不出字幕 -> 用实测输入电平给出可读的原因。
  // 判据是「音频上行链路一切正常」: 转写开着 + 没闭麦 + WS 已连 + 采集在跑。
  // 这种状态下服务端仍不出字, 绝大多数是被识别侧的质量过滤丢弃(片段过短/过轻),
  // 而不是浏览器不支持 —— 提示必须指向输入音与输入设备, 否则用户会误判成浏览器问题。
  useEffect(() => {
    const timer = setInterval(() => {
      const linkA = linkARef.current;
      const now = Date.now();
      // 判据必须是「正在向网关推 PCM」而非「采集图在跑」:
      // 转写关闭时采集图也常驻(供本端说话描边取电平), 那时没字幕是正常的, 不该提示。
      if (
        !aiOnRef.current || muted || linkAStatus !== "connected" ||
        !linkA?.isTranscribing || !subInfo.connected
      ) {
        inputLevelRef.current = { peak: 0, lastAt: 0 };
        lastSelfFinalRef.current = now; // 恢复采集后重新计时, 不拿旧时刻立刻报错
        // 转写开着但麦克风静音, 是"开了转写却没字幕"里最容易被误读成"系统坏了"的一种。
        // 静音时不推流是刻意设计(静音者不应产出转写), 但得把原因说出来 —— 不替用户
        // 解除静音: 静音是隐私状态, 只提示、不越权。
        if (aiOnRef.current && muted) {
          setCapNotice((prev) => (prev?.text === CAP_MUTED_NOTICE.text ? prev : CAP_MUTED_NOTICE));
        } else {
          setCapNotice((prev) => (prev ? null : prev));
        }
        return;
      }
      if (now - lastSelfFinalRef.current < CAP_NO_TEXT_MS) return;
      const w = inputLevelRef.current;
      // 清掉已消费的窗口, 下一次评估只看新数据
      const peak = w.peak;
      const reported = w.lastAt && now - w.lastAt < 3000;
      inputLevelRef.current = { peak: 0, lastAt: w.lastAt };
      // 采集在跑却一条电平都没有 -> worklet 没产出(设备被占用/系统权限异常)
      if (!reported) {
        setCapNotice({
          level: "error",
          text: "字幕一直没有结果：本端没有采集到任何音频。请检查麦克风是否被其他应用占用，或到「设备设置」重新选择输入设备。",
        });
      } else if (peak < CAP_LEVEL_SILENT) {
        setCapNotice({
          level: "error",
          text: `字幕一直没有结果：麦克风几乎没有声音（峰值 ${CAP_PCT(peak)}）。请确认输入设备选对了，并调高系统输入音量后对着麦克风说几句。`,
        });
      } else if (peak < CAP_LEVEL_QUIET) {
        setCapNotice({
          level: "warn",
          text: `字幕一直没有结果：输入音量太小（峰值 ${CAP_PCT(peak)}），语音片段会被识别服务当作噪声丢弃。请调高系统输入音量，或离麦克风近一些。`,
        });
      } else {
        setCapNotice({
          level: "warn",
          text: "已开启 AI 转写，但本端还没有出现字幕。请确认正在说话、且输入设备选择正确（识别服务会丢弃过短或过轻的语音片段）。",
        });
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [muted, linkAStatus, subInfo.connected]);

  const toggleMute = useCallback(async () => {
    const pub = audioPubRef.current;
    const linkA = linkARef.current;
    if (!pub?.track) return;
    // livekit-client v2.x 本地轨道用 mute()/unmute()(异步)
    // 判断的是"当前状态", 所以已静音时要 unmute(打开麦克风)、未静音时才 mute。
    // (这里曾把两个分支写串: 两边都调用了与当前状态相同的方法, 按钮点了毫无变化,
    //  且 stopTranscribe 落在错误分支上 —— 静音后链路A 仍在产出转写)
    if (pub.track.isMuted) {
      await pub.track.unmute();
      if (aiOnRef.current) linkA?.start().catch((e) => console.error("[linkA] restart failed", e));
    } else {
      await pub.track.mute();
      linkA?.stopTranscribe(); // 静音者不应再产出 transcript(采集图保留, 本端描边仍需电平)
    }
    setMuted(pub.track.isMuted);
    // 记住入会习惯: 创建页麦克风开关按最近一次状态展示
    localStorage.setItem("lm_join_mic", pub.track.isMuted ? "0" : "1");
  }, []);

  // AI 转写开关(顶栏按钮): 本地启停链路A + 写入房间元数据广播全员
  const toggleAiTranscribe = useCallback(() => {
    const next = !aiOnRef.current;
    applyAiRef.current(next, true);
    // 开启时自动弹出右侧字幕面板, 让用户立刻看到转写效果;
    // 面板已开(无论当前是哪个标签)只切到字幕页, 不关面板。
    // 停靠与否交给 docked(已按上次选择恢复) —— 这里曾强制 setDocked(true),
    // 于是"关过悬浮"的用户每次开转写都被拽回停靠, 记忆等于没生效。
    if (next) {
      setPanel("caption");
      // 经由 AI 转写按钮切到字幕面板: 同视为"看过", 清掉字幕未读
      setCaptionUnread(0);
    }
  }, []);

  const toggleCam = useCallback(async () => {
    const room = roomRef.current;
    // 入会时选了「不开视频」: 首次开启才申请摄像头并发布
    if (!camPubRef.current?.track) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: 1280, height: 720, aspectRatio: 16 / 9 },
        });
        const vt = stream.getVideoTracks()[0];
        if (!vt) throw new Error("未获取到摄像头轨道");
        const pub = await room.localParticipant.publishTrack(vt);
        camPubRef.current = pub;
        setLocalVideo(vt);
        setCamOn(true);
        localStorage.setItem("lm_join_cam", "1");
      } catch (e) {
        console.error("[cam] acquire failed", e);
        showState(`摄像头开启失败: ${e.message}`, 4000);
      }
      return;
    }
    const pub = camPubRef.current;
    if (pub.track.isMuted) {
      await pub.track.unmute();
      setCamOn(true);
      localStorage.setItem("lm_join_cam", "1");
    } else {
      // 关闭 = 真正释放设备: mute 只是停发帧, 摄像头仍被页面占用(Mac 摄像头灯不灭)。
      // unpublish + stop 后, 再开启走上方"无轨道则重新 getUserMedia 并发布"的路径。
      try { await room.localParticipant.unpublishTrack(pub.track); } catch {}
      try { pub.track.stop(); } catch {}
      camPubRef.current = null;
      setLocalVideo(null);
      setCamOn(false);
      localStorage.setItem("lm_join_cam", "0");
    }
  }, []);

  // ---- 设备设置(麦克风/降噪/扬声器/摄像头) ----
  // 麦克风或降噪开关变化: restartTrack 重新获取音轨(保留浏览器 AEC/NS/AGC),
  // 再用 replaceTrack 同步重建链路A, 保证 ASR 消费新轨道的 PCM。
  const applyMicChange = useCallback(async (settings) => {
    const pub = audioPubRef.current;
    const linkA = linkARef.current;
    if (!pub?.track) return;
    const wasMuted = pub.track.isMuted;
    const constraints = { ...AUDIO_CONSTRAINTS, ...settings };
    // 必须在 restartTrack **之前**记请求值: 新轨道一拿到就会走一次 settings 上报,
    // 若等 restart 成功再记, 那次上报读到的还是旧请求值 —— 用户刚关掉 AEC 就被记成
    // "请求了 AEC 却没生效"。restart 失败时不会有新轨道、也就不会有新上报,
    // 此时多记的这份请求值不会被读到, 不必回滚。
    micSettingsRef.current = constraints;
    await pub.track.restartTrack(constraints); // 失败会抛错, 由弹层回退选择
    const newTrack = pub.track.mediaStreamTrack;
    // replaceTrack 会按原模式重建采集图: 转写关着时只恢复 level-only, 不会误开推流
    await linkA?.replaceTrack(newTrack);
    if (wasMuted) await pub.track.mute();
    setMicSettings(constraints);
  }, []);

  const applyCamChange = useCallback(async (deviceId) => {
    await roomRef.current.switchActiveDevice("videoinput", deviceId);
  }, []);

  // ---- 轨道数字静默自愈 ----
  // 触发: 链路A 报"采集图在跑但输入连续 3s 全为 0"。此时用户麦克风开着、worklet 也在产帧,
  // 唯独采样对象是死的 —— 最常见是 LiveKit 静音切换/系统换设备后链路A 仍绑着旧轨道。
  // 处理: 重取音轨并重绑(与 applyMicChange 同法), 但**不**重发静音按钮状态。
  // 限频/封顶: 看门狗每 3s 报一次, 无闸会一直重取麦克风; 每场最多 2 次, 且两次间隔 ≥10s。
  const healSilentTrack = useCallback(async () => {
    const pub = audioPubRef.current;
    const linkA = linkARef.current;
    if (!pub?.track || !linkA) return;
    // 有意静音时轨道 enabled=false, 采样同样全为 0 —— 那不是故障, 不该重取麦克风
    if (pub.track.isMuted) return;
    const now = Date.now();
    const st = silentSelfHealRef.current;
    if (now - st.lastAt < 10000) return; // 距离上次尝试不足 10s: 等下一轮看门狗
    if (st.attempts >= 2) return;        // 已试过 2 次仍静默: 说明不是轨道问题, 停下别刷
    st.lastAt = now;
    st.attempts += 1;
    console.warn(`[linkA] silent-track self-heal attempt ${st.attempts}/2`);
    try {
      // 重取音轨(与设备切换同法): restartTrack 由 SDK 重新 getUserMedia(保留请求值)。
      // 成功后 SDK 会 emit Restarted, onTrackRestarted 监听在轨道**身份变了**时重绑链路A;
      // 若 SDK 复用同一轨道对象(同设备重启), 监听里的 `nt !== linkA.track` 不成立,
      // 这里显式重绑一次兜底。
      await pub.track.restartTrack({ ...AUDIO_CONSTRAINTS, ...micSettingsRef.current });
      const nt = pub.track.mediaStreamTrack;
      if (nt && nt !== linkA.track) await linkA.replaceTrack(nt);
    } catch (e) {
      console.warn(`[linkA] silent-track self-heal failed: ${e?.message ?? e}`);
    }
  }, []);
  const healSilentTrackRef = useRef(healSilentTrack);
  healSilentTrackRef.current = healSilentTrack;

  // ---- 入会后"麦克风是否真的开着"自检 ----
  // 开会前那个「麦克风开启」开关只代表**意图**; 意图落地是一串异步动作(publishTrack →
  // 建 AudioContext+worklet → 推 WS), 每一环都可能悄悄不成立而界面上一切正常:
  //   - 自动播放策略把新建的 AudioContext 压在 suspended, 而 resume 要有用户手势才可能成
  //     (本机实测症状: 入会后一路没声音, 直到用户自己去点一下麦克风按钮 —— 那次点击顺带
  //      充当了手势, 于是"必须点一下才好"看起来像玄学)
  //   - 轨道被系统/设备切换打成 ended, 或 SDK 内部换轨后本地仍留在静音
  //   - 采集图构建失败(入会路径只 warn, 不阻断通话)
  // 共同表现: 字幕/转写一直不出、本端"正在说话"的描边不亮(而语音通话本身走 LiveKit 发布,
  // 对方往往仍然听得到你 —— 于是更难判断是坏了还是没开)。原先只能靠用户"感觉好像没录音"
  // 再补一次点击。这里把那条隐式路径改成显式的自检 + 逐级自救, 实在救不活才向用户开口。
  const [micBlocked, setMicBlocked] = useState(false);
  const selfCheckMic = useCallback(async (isLast = false) => {
    const pub = audioPubRef.current;
    const linkA = linkARef.current;
    if (!pub?.track || !linkA) return;
    const readyState = pub.track.mediaStreamTrack?.readyState ?? "live";
    // worklet 约 10Hz 上报电平: 2.5s 一条都没有 = 采集图根本没跑(与"没人说话"是两回事,
    // 安静时电平照样来, 只是数值小)
    const producing = Date.now() - linkA.lastLevelAt < 2500;
    // 入会前明确选了「闭麦」的人不该被算成故障 —— 那是意图, 不是坏了
    const mutedUnexpectedly = pub.track.isMuted && micOnInit;
    if (!mutedUnexpectedly && readyState === "live" && producing) {
      setMicBlocked(false);
      return;
    }
    console.warn(
      `[micCheck] 麦克风未真正工作 (静音=${pub.track.isMuted} 轨道=${readyState} ` +
        `采集图=${linkA.captureCtxState} 最近电平=${linkA.lastLevelAt ? `${Date.now() - linkA.lastLevelAt}ms前` : "从未"})`
    );
    // ① 意图开麦却被静音: 解除并补推流。刻意**不**写 lm_join_mic —— 那是"上次选择"的记忆位,
    //    本次是系统纠错, 不该反过来把下次入会也带成闭麦。
    if (mutedUnexpectedly) {
      try {
        await pub.track.unmute();
        setMuted(false);
        if (aiOnRef.current) await linkA.start().catch(() => {});
        showState("检测到麦克风未真正打开，已自动为你开启", 5000);
        return;
      } catch { /* 解不开就继续往下试 */ }
    }
    // ② 轨道已死(设备被回收/拔出): 与数字静默自愈同法重取音轨
    if (readyState !== "live") {
      healSilentTrackRef.current?.();
      return;
    }
    // ③ 采集图没产出: 原地 resume(此刻可能仍缺手势), 救不活就整套重建
    await linkA.ensureLive().catch((e) => console.warn("[micCheck] 采集图自救失败", e?.message ?? e));
    // ④ 三轮下来仍不产出 → 常驻提示: 剩下的可能只有浏览器要的那一次手势, 得让人点得到
    if (isLast && Date.now() - linkA.lastLevelAt >= 2500) setMicBlocked(true);
  }, [micOnInit]);
  selfCheckMicRef.current = selfCheckMic;

  // 提示条唯一的消失条件: 电平真的流起来(用户点了提示条/麦克风按钮, 或某次手势顺带解锁了采集图)
  useEffect(() => {
    if (!micBlocked) return undefined;
    const t = setInterval(() => {
      const la = linkARef.current;
      if (la && Date.now() - la.lastLevelAt < 2500) setMicBlocked(false);
    }, 2000);
    return () => clearInterval(t);
  }, [micBlocked]);

  const applySpeakerChange = useCallback(async (deviceId) => {
    // SDK 会对所有已挂载的远端音频元素 setSinkId; 失败(如 Safari 不支持)则抛错由面板回退
    await roomRef.current.switchActiveDevice("audiooutput", deviceId);
    // 成功后记录: 之后新订阅的远端音频元素挂载时同样应用该输出设备
    setSinkId(deviceId || "");
  }, []);

  // ---- 屏幕共享 ----
  // 焦点规则(Jitsi 语义): 所有"正在共享"的人里取共享开始时间最新的一个,
  // 开始时间通过 participant attributes(sharingAt) 广播, 全员算出的焦点一致。
  const stopShare = useCallback(async () => {
    const room = roomRef.current;
    const pub = screenPubRef.current;
    if (!pub) return;
    screenPubRef.current = null;
    sharingAtRef.current = 0;
    setSharing(false);
    try {
      await room.localParticipant.setAttributes({ sharingAt: "" });
    } catch {}
    try { await room.localParticipant.unpublishTrack(pub.track); } catch {}
  }, []);

  const startShare = useCallback(async () => {
    const room = roomRef.current;
    if (screenPubRef.current) return;
    let tracks;
    try {
      // 共享不带系统音频(会议声音走麦克风链路, 避免回声路径复杂化)
      // selfBrowserSurface:"exclude": 让 Chrome 不把"发起共享的本标签页"采进画面
      // (选了含本页面的窗口/整屏时, 该标签页在流里被替换成占位)。不加的话, 本页面
      // 被采集、又被本页面渲染, 就成了无限镜像 —— 共享单个标签页时 Chrome 天然剔除,
      // 所以只有共享窗口/整屏才复现。不支持此选项的浏览器会按 IDL 字典忽略未知成员。
      // 注意: livekit-client 2.22.x 的 createLocalScreenTracks 直接返回 Array<LocalTrack>
      // contentHint:"text" —— 共享的内容几乎全是审批表单/文档(静态高密度小字), 这个取值让
      // Chrome 优先保文字锐利度、主动降帧(规范里比 "detail" 更强的取向, 与 maxFramerate 取小)。
      // 若以后出现"共享视频/动画演示"变卡, 把它退回 "detail" 即可(其余参数不用动)。
      const res = await createLocalScreenTracks({
        audio: false,
        selfBrowserSurface: "exclude",
        contentHint: "text",
      });
      tracks = Array.isArray(res) ? res : (res?.videoTracks ?? []);
    } catch (err) {
      console.warn("[share] capture cancelled/failed", err);
      return; // 用户在浏览器选择框点了取消, 不打扰
    }
    const vt = tracks.find((t) => t.kind === "video") ?? tracks[0];
    if (!vt) {
      console.error("[share] no video track", res);
      showState("共享屏幕失败：未获取到视频轨道", 4000);
      tracks.forEach((t) => t.stop?.());
      return;
    }
    try {
      // 画质关键三项, 都不用 SDK 默认值(默认是给"视频会议画面"调的, 共享文档会糊):
      //  - simulcast:false        默认 true 会同时推 q/h/f 三层, 上行码率被摊薄; 关成单层全分辨率。
      //  - maxBitrate             默认走 ScreenSharePresets.h1080fps15 = **2.5Mbps**(每帧不到 20KB),
      //                           整屏小字表单最先丢的就是文字边缘高频细节 —— 这是"共享发虚"的主因。
      //                           注意 preset 名里的 1080 并不做下采样(encoding 只含码率/帧率/优先级),
      //                           所以 2K/4K 屏同样只给 2.5Mbps, 屏越高分糊得越明显。
      //  - priority:"high"        默认 medium, 与摄像头轨同级抢上行带宽; 共享是当下主内容, 应优先保它。
      // ⚠ 必须用 screenShareEncoding 而不是 videoEncoding: computeVideoEncodings 里对共享轨是
      //   `if (isScreenShare) videoEncoding = options.screenShareEncoding` —— 无条件覆盖,
      //   写 videoEncoding 会被静默忽略(不报错, 只是参数根本没生效)。
      // 刻意不换 VP9/AV1: SDK 对「screenshare + SVC 编码器」会强制把 contentHint 改成
      // 'motion'(源码自陈是 untested 的 workaround), 取向是牺牲细节换流畅, 对文字反而更糟。
      const pub = await room.localParticipant.publishTrack(vt, {
        source: SRC_SCREEN,
        name: "screen",
        simulcast: false,
        screenShareEncoding: { maxBitrate: 8_000_000, maxFramerate: 15, priority: "high" },
      });
      screenPubRef.current = pub;
      setSharing(true);
      // 广播开始时间, 供全员(含自己)按"最新共享"统一选焦点
      sharingAtRef.current = Date.now();
      try {
        await room.localParticipant.setAttributes({ sharingAt: String(sharingAtRef.current) });
      } catch {}
      // 用户从浏览器 UI 停止共享 -> 自动下架
      vt.mediaStreamTrack?.addEventListener("ended", () => stopShare());
    } catch (err) {
      console.error("[share] publish failed", err);
      showState(`共享屏幕失败: ${err.message}`, 5000);
      vt.stop?.();
    }
  }, [stopShare]);

  // ---- 聊天 (DataChannel, token 已带 canPublishData) ----
  // 注意: livekit-client 2.x 的 API 是 localParticipant.publishData(data, {reliable}),
  //       不存在 sendData / {kind: "reliable"}
  const sendChat = useCallback(async (e) => {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text) return;
    const room = roomRef.current;
    try {
      await room.localParticipant.publishData(
        new TextEncoder().encode(JSON.stringify({ type: "chat", text })),
        { reliable: true }
      );
      setChat((prev) => [...prev.slice(-199), { from: identity, text, ts: Date.now() }]);
      setChatInput("");
      pushDanmaku(identity, text);
      // 旁路存档: 每条消息只由发送者上报一次(接收方不上报, 天然去重), 服务端验签取 Actor。
      // 失败不影响聊天本身, reportChat 内部已吞错。
      reportChat({ room: roomName, text });
    } catch (err) {
      console.warn("[chat] send failed", err);
    }
  }, [chatInput, identity, roomName]);

  // ---- 会议纪要问答/总结 ----
  // 服务端转写历史(整场会议的持久化记录). 实时字幕只含"本页面打开后"收到的事件,
  // 刷新/晚入会会缺前半段, 故问答上下文 = 历史 ∪ 实时(按 发言人+文本+时间 去重)。
  const [history, setHistory] = useState([]);
  // 拉取转写历史: target(meetingId) 为空则按 room 取"该房间最新一场"。
  // 独立成函数供 loadHistory 的兜底分支复用(meetingId 命中空场次时回退按 room 取)。
  const _fetchHistory = useCallback(async (target) => {
    // all=1 拿整场: 长会议若被 HISTORY_MAX(500 条)截掉开头, 问答会"悄悄失忆"且
    // 模型把残缺当全貌(见 docs §11 的 4.4)。all=1 只是读全量, 不触发导出审计
    // (服务端已把"读全量"与"导出"解耦, 见 fetch 的 export 参数)。
    const qs = target
      ? `meetingId=${encodeURIComponent(String(target))}`
      : `room=${encodeURIComponent(roomName)}`;
    const res = await fetch(`/api/transcript-history?${qs}&all=1`);
    if (!res.ok) return null;
    return res.json();
  }, [roomName]);
  const loadHistory = useCallback(async (mid) => {
    try {
      // 用服务端权威的**当前场次 id**定位(roomMeetingId): 同名房间会被复用(每场一行
      // Meeting), 只传 room 会让服务端按"最近一场"取数, 入会瞬间可能命中上一场
      // (症状: 概览/纪要/待办混入往期内容)。mid 参数供"开轮后立即重拉"直接带新 id。
      const target = mid != null && Number(mid) > 0 ? Number(mid) : roomMeetingId;
      let data = await _fetchHistory(target);
      const segs0 = Array.isArray(data?.segments) ? data.segments : [];
      // 兜底: meetingId 命中**空转写**场次(入会时 room-state 返回的过时快照, 或已被
      // 宽限判"空闲过久"关掉的空场) -> 回退用 ?room= 取"该房间最新一场"并纠正场次 id,
      // 否则问答/聊天/历史会一直停在空场次(症状: 字幕有内容但总结"暂无转写")。
      if (target && segs0.length === 0) {
        data = await _fetchHistory(null);
        const segsR = Array.isArray(data?.segments) ? data.segments : [];
        if (segsR.length > 0) {
          const rMid = Number(data?.meeting?.id);
          if (Number.isFinite(rMid) && rMid > 0) setRoomMeetingId(rMid);
        }
      }
      const segs = Array.isArray(data?.segments) ? data.segments : [];
      setHistory(segs);
      historyLenRef.current = segs.length;
      if (data?.meeting?.startedAt) {
        setCurrentMeeting((prev) =>
          prev?.id === data.meeting.id && prev?.startedAt === data.meeting.startedAt && prev?.title === data.meeting.title
            ? prev
            : { id: data.meeting.id ?? null, status: data.meeting.status ?? null, startedAt: data.meeting.startedAt, title: data.meeting.title ?? null }
        );
        // 同步"当前场次 id": roomMeetingId 是入会时 room-state 返回的一次性快照,
        // 可能因换场/重连而过时(指向 0 条的空场次, 症状: 字幕有内容但总结"暂无转写")。
        // 历史响应的 meeting.id 是服务端**权威当前场次**, 用它纠正, 让问答/聊天/历史
        // 始终定位到真正有转写的场次。值不变时不触发重跑(无死循环)。
        const mid = Number(data.meeting.id);
        if (Number.isFinite(mid) && mid > 0 && mid !== roomMeetingId) {
          setRoomMeetingId(mid);
        }
      }
      return segs;
    } catch {
      return null;
    }
  }, [_fetchHistory, roomName, roomMeetingId]);
  // 聊天历史加载: 临时加入的用户能看到本场之前所有人的聊天(与已在成员一致)。
  // 实时聊天经 LiveKit DataChannel 广播(新加入者只收"入会之后"的), 故必须从服务端
  // 补拉当前场次的历史聊天并合并进 chat(state 按 from/text/ts 去重)。
  // getMeetingChat 返回 { meetingId, roomName, items: [{id, actor, actorKnown, text, createdAt}] }。
  const loadChatHistory = useCallback(async () => {
    if (!roomMeetingId) return;
    try {
      const d = await getMeetingChat(roomMeetingId);
      const items = Array.isArray(d?.items) ? d.items : [];
      if (!items.length) return;
      setChat((prev) => {
        // 去重: 历史已含"入会前"的消息, 实时广播可能与之重复, 按 from+text+ts 合并
        const map = new Map();
        for (const m of prev) map.set(`${m.from}|${m.text}|${m.ts}`, m);
        for (const it of items) {
          const from = it.actor ?? "?";
          const ts = it.createdAt ? new Date(it.createdAt).getTime() : Date.now();
          map.set(`${from}|${it.text}|${ts}`, { from, text: String(it.text ?? ""), ts });
        }
        return [...map.values()].sort((a, b) => a.ts - b.ts).slice(-199);
      });
    } catch {
      // 聊天历史不可用(服务未起/库不可达)不打扰: 聊天本身经 DataChannel 实时照常收发
    }
  }, [roomMeetingId]);
  // 入会流程(join effect 定义在本函数之前)需要在"新一轮会议"开启后重拉历史 ——
  // mount 那次与 room-state 并发, 可能早于服务端开轮、拿到上一场的场次与转写。
  // 用 ref 做后绑定(与 applyRoomMetaRef 同一模式), 避开 const 先引用后初始化的问题。
  const loadHistoryRef = useRef(loadHistory);
  loadHistoryRef.current = loadHistory;
  useEffect(() => {
    loadHistory();
    // 入会即补拉本场聊天历史(roomMeetingId 就绪后): 新加入者/刷新页面都能看到
    // 之前所有人的聊天, 不必等用户切到聊天面板。
    loadChatHistory();
  }, [loadHistory, loadChatHistory]);

  // 打开问答/录制面板时刷新一次: 问答补转写上下文; 录制面板补当前场次信息
  // (场次要等链路A注册后才存在, 入会晚于转写开启时 mount 那次拿到的是 null)
  // 纪要面板同样需要场次 id, 打开时补一次 history 避免拿到旧场次或 null
  useEffect(() => {
    if (panel === "qa" || panel === "recording" || panel === "notes") loadHistory();
    // 打开聊天面板时补拉本场聊天历史(临时加入者/刷新页面都能看到之前所有人的聊天)
    if (panel === "chat") loadChatHistory();
  }, [panel, loadHistory, loadChatHistory]);

  // 问答上下文: 历史 + 实时 去重合并, 按时间升序(纯函数, 便于提问时用最新历史)
  const mergeContext = useCallback((segs, finals) => {
    const map = new Map();
    // 身份统一取"声纹说话人标签 > 采集端" —— 历史与实时必须用同一取法,
    // 否则同一句话会以"说话人N"(历史)与"采集端账号"(实时)两个身份重复进上下文。
    const whoOf = (it) => it?.speakerLabel || it?.speaker || it?.participantName || it?.participant || "unknown";
    for (const s of segs ?? []) {
      if (!s?.text) continue;
      const who = whoOf(s);
      map.set(`${who}|${s.text}|${Math.round(s.endMs || 0)}`, { sender: who, text: s.text, ts: s.endMs || 0 });
    }
    for (const t of finals ?? []) {
      const who = whoOf(t);
      map.set(`${who}|${t.text}|${Math.round(t.endMs || 0)}`, { sender: who, text: t.text, ts: t.endMs || Date.now() });
    }
    return [...map.values()].sort((a, b) => a.ts - b.ts);
  }, []);

  // 问答上下文: 只取服务端**权威全量历史**。实时 final(本页面打开后收到)是历史的
  // 子集, 合并只会让计数既非实时也非全量, 出现"44 条字幕 vs 66 条总结"的困惑。
  // 实际总结内容由服务端按 meetingId 自组装(不受本数组影响), 这里仅用于
  // 问答输入卡「/ 指定发言人」的候选人列表。
  const qaContext = useMemo(
    () => mergeContext(history, []),
    [history, mergeContext]
  );

  // 字幕面板展示条目 = 服务端全量历史 ∪ 实时 final(去重)。历史段的发言人是
  // participant/speaker/speakerLabel, 实时段是 participantName —— 统一归一到 participantName。
  // 这样临时加入的用户与已在成员看到**一致**的本场字幕(含入会前的内容)。
  // partial(实时瞬时提示)不参与历史合并, 保留在 transcripts 里的原样由面板单独渲染。
  const panelItems = useMemo(() => {
    const map = new Map();
    const put = (it) => {
      const name = it.participantName || it.participant || it.speaker || "";
      const key = `${name}|${it.text || ""}|${Math.round(it.endMs || 0)}`;
      // 实时条目优先覆盖历史(实时带 latencyMs, 且可能是更晚的修正结果)
      map.set(key, it);
    };
    for (const s of history) {
      put({ ...s, participantName: s.participantName || s.participant || s.speaker || "" });
    }
    for (const t of transcripts) {
      if (t.kind !== "partial") put(t);
    }
    return [...map.values()].sort((a, b) => (a.endMs || 0) - (b.endMs || 0));
  }, [history, transcripts]);

  // 「已确认 N 条」的口径: 与字幕面板**完全同源**(panelItems = 服务端历史 ∪ 实时 final)。
  // 早前用的是"本页面订阅后收到的 final 数", 于是晚入会/刷新的人永远显示 1 条左右,
  // 而同会议室其他人显示几十条 —— 面板内容明明一致, 只有这个数字不一致, 看着像字幕丢了。
  // 排除 divider / vp 这类无正文的标记行。
  const confirmedCount = useMemo(
    () => panelItems.filter((it) => it.kind !== "partial" && it.text).length,
    [panelItems]
  );

  // 发过言的人(供问答输入卡的 / 指定发言人)
  const speakers = useMemo(() => {
    const s = new Set();
    for (const it of qaContext) s.add(it.sender);
    return [...s];
  }, [qaContext]);

  // 把问题发给 /api/qa(token-service 代理 LLM)。请求参数对齐 OpenAI /v1/chat/completions:
  //   messages(最后一条 user 消息即问题) + stream:true; 上下文**仍由服务端组装**(走 gateway
  //   /qa-context: 滚动摘要覆盖全场 + 游标后最近原文 + 分块压缩) —— 前端只传问题, 不再上传
  //   转写, 那曾是每问一次打包 45KB 转写上传、且 500 条只约等于 77 分钟而"悄悄失忆"的根源
  //   (见 docs §11 的 4.4)。speaker 非空时服务端过滤 -> "观点总结"。
  const askQA = useCallback(async (question, speaker = null) => {
    const q = String(question ?? "").trim();
    if (!q || qaLoading) return;
    const tsIdx = qaList.length;
    setQaList((prev) => [...prev, { q, a: "", ts: Date.now(), startAt: Date.now(), pending: true, coverage: null, speaker }]);
    // 输入框清空与"发言人只作用于本轮"由 QaComposer 内部负责(与历史抽屉同一实现)
    setQaLoading(true);
    // 局部 patch 该轮气泡(避免闭包拿到旧的 qaList)
    const patch = (p) => setQaList((prev) => prev.map((it, i) => (i === tsIdx ? { ...it, ...p } : it)));
    try {
      // 请求与 SSE 解析在共享封装里(历史抽屉问答同款, 见 core/api/qa.js)
      let answer = "";
      const r = await askQaStream(
        {
          // 优先用当前场次 id(服务端权威, 入会 room-state 带回)定位上下文:
          // 只传 room 会让服务端按"该房间最新一场"取数, 同名房间复用时可能命中
          // StartedAt 最新但 0 条的空场次, 表现为"有转写却答不出/返回暂无转写"。
          ...(roomMeetingId ? { meetingId: roomMeetingId } : { room: roomName }),
          question: q,
          // 限定发言人时一并上报: 服务端据此在 SQL 侧过滤上下文(而不是把全场转写发给
          // 模型让它自己找人), 并落库 —— 否则事后在历史页分不清"问了全场"和
          // "只问了 Alice"—— 两者的问题文本可能一模一样
          speaker,
        },
        {
          onDelta: (d) => patch({ a: (answer += d) }),
          onCoverage: (c) => patch({ coverage: c }),
        }
      );
      if (r.errored) patch({ a: r.text });
      // 流提前断开但没收到 [DONE](网络抖动): 已展示的内容保留, 标注未完成
      patch({ pending: false });
    } catch (e) {
      patch({ a: `网络错误: ${e.message}`, pending: false });
    } finally {
      setQaLoading(false);
      // 问答未读计数: 本轮问答答案已完成(成功或失败都算, 已写入 qaList)且问答面板
      // 未打开时累加 —— 用户在面板里发起提问时面板正开着, 不算未读; 若他在别处
      // 发起(顶栏快捷键/弹窗)或问完关掉面板等答案, 答案落地时提示"问答有结果了"。
      if (panelRef.current !== "qa") setQaUnread((u) => u + 1);
    }
  }, [qaList.length, qaLoading, roomName, roomMeetingId]);

  const togglePanel = useCallback((p) => {
    setPanel((cur) => {
      const next = cur === p ? null : p;
      // 只在**打开**(而非关闭)对应面板时清零未读: 点开即视为看过;
      // 若该 tab 已是当前面板, 这次点击是关闭, 不清零。
      if (next === p) {
        if (p === "chat") setUnread(0);
        else if (p === "caption") setCaptionUnread(0);
        else if (p === "qa") setQaUnread(0);
      }
      return next;
    });
    setMoreOpen(false);
  }, []);

  // ---- 举手 (participant attributes, 对新加入者也同步) ----
  const toggleHand = useCallback(async () => {
    const room = roomRef.current;
    const next = !handRaised;
    setHandRaised(next);
    try {
      await room.localParticipant.setAttributes({ handRaised: next ? String(Date.now()) : "" });
    } catch (err) {
      console.warn("[hand] setAttributes failed", err);
    }
  }, [handRaised]);

  // 邀请链接必须带服务端签的凭证: 裸 ?room= 从入会收紧起进不去了(见 token-service 的
  // admissionOfJoin —— 那里挡掉的就是"知道房间名"这一条)。
  // 每次点击重新签一枚、不缓存: 凭证有 TTL, 缓存下来转出去的链接会在某天突然打不开,
  // 而"我上周存的链接怎么失效了"这种问题没人能从界面上自查。
  // 签失败必须显式报错: 沉默地复制一个进不去的链接, 比当场报错糟糕得多。
  const invite = useCallback(async () => {
    setMoreOpen(false);
    let url = "";
    try {
      const { room, invite: ticket } = await issueRoomInvite(roomName);
      const q = new URLSearchParams({ room: room || roomName });
      if (ticket) q.set("invite", ticket);
      // 嵌入门户时落在门户壳的 frame 路由上(见 portalInviteBase 的说明), 门户侧会把
      // ?room=&invite= 透传进 iframe; 拿不到门户源(referrer 缺失)则退回自身地址,
      // 链接照样能用 —— 只是绕开门户, 不该为此拒绝复制。
      const portalBase = portalInviteBase();
      const base = portalBase || `${location.origin}${location.pathname}`;
      url = `${base}?${q}`;
      // 顺手把这枚凭证补进地址栏: "复制地址栏喊人"是这里已有的肌肉记忆(会中一直在往
      // URL 里同步房间号), 地址栏里缺凭证会让那条习惯静默失灵 —— 而症状出现在别人身上
      // ("你给的链接打不开"), 排查方向很容易被带到网络或对端浏览器上去。
      // replaceState 而非 navigate: 不能产生历史记录, 也不能触发重渲染(会掉线)。
      try {
        const u = new URL(location.href);
        u.searchParams.set("room", room || roomName);
        if (ticket) u.searchParams.set("invite", ticket);
        history.replaceState(null, "", u);
      } catch { /* 取不到 URL: 链接已复制到剪贴板, 本次邀请不受影响 */ }
    } catch (e) {
      showState(e?.message || "邀请链接生成失败，请稍后重试", 6000);
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      showState("邀请链接已复制到剪贴板", 2500);
    } catch {
      // 兜底展示完整链接, 比短提示需要更长的阅读/选中时间
      showState(`邀请链接: ${url}`, 8000);
    }
  }, [roomName, showState]);

  // ---- 功能分步引导 ----
  // 首次进入会议室自动弹一次; 引导期间切到该步对应的面板, 让用户边看边试。
  // 自动开启转写等"有副作用"的动作不替用户做, 由卡片内按钮触发。
  // 步骤进度由 TourModal 内部维护(条件渲染 -> 每次打开都是全新挂载, 自然回到第一步)
  const openTour = useCallback(() => setTourOpen(true), []);
  const closeTour = useCallback(() => {
    setTourOpen(false);
    // 引导里为「回声消除/降噪/自动增益」那一步展开的设备浮层, 退出时必须收掉:
    // 引导结束后再没人负责关它, 会一直杵在左下角挡住工具栏。
    setDevSettingsOpen(false);
    try { localStorage.setItem("lm_tour_seen", "1"); } catch {}
  }, []);
  // 引导切到该步对应面板并停靠(视频与面板并排, 左侧留给引导卡片);
  // 无面板的步骤(welcome/done)不动已有面板 —— 从顶栏重开引导时不该关掉用户
  // 正开着的面板。
  // 设备设置浮层是条件渲染, 只有 audio 步需要它; 其余步骤显式关掉, 否则从该步
  // 往后走时浮层会一直挂着(它自身的「点外部关闭」在引导期间被 pinned 抑制了)。
  const tourOnStep = useCallback((step) => {
    if (step?.panel) {
      setPanel(step.panel);
      setDocked(true);
    }
    setDevSettingsOpen(Boolean(step?.dev));
  }, []);
  const tourOnAction = useCallback((key) => {
    if (key === "ai") {
      if (!aiOnRef.current) toggleAiTranscribe();
      setPanel("caption");
    } else if (key === "invite") {
      invite();
    }
  }, [invite, toggleAiTranscribe]);
  // 首次进入自动弹出: 延迟 1.2s 等入会 UI(连接/发布)稳定后再弹, 避免与加载提示抢视线
  useEffect(() => {
    let seen = null;
    try { seen = localStorage.getItem("lm_tour_seen"); } catch { return undefined; }
    if (seen === "1") return undefined;
    const t = setTimeout(() => setTourOpen(true), 1200);
    return () => clearTimeout(t);
  }, []);

  // ---- 全屏 ----
  const toggleFullscreen = useCallback(() => {
    setMoreOpen(false);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  }, []);
  useEffect(() => {
    const onFs = () => setIsFull(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  // ---- 快捷键 (Jitsi 风格): M 静音 / V 摄像头 / Shift+H 举手 / F 全屏 / Esc 关闭 ----
  // L(切换布局)随「布局」入口一起收起, 见 SHOW_LAYOUT_TOGGLE
  useEffect(() => {
    const onKey = (e) => {
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) {
        if (e.key === "Escape") t.blur();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        // 引导打开时 Esc 交给 TourModal 处理(只退出引导, 保留它切出来的面板)
        if (tourOpen) return;
        if (devSettingsOpen) setDevSettingsOpen(false);
        else if (showKbd) setShowKbd(false);
        else if (moreOpen) setMoreOpen(false);
        else if (panel) setPanel(null);
        return;
      }
      const k = e.key.toLowerCase();
      if (k === "m") toggleMute();
      else if (k === "v") toggleCam();
      else if (e.shiftKey && k === "h") toggleHand();
      else if (SHOW_LAYOUT_TOGGLE && k === "l") setLayout((l) => (l === "speaker" ? "gallery" : "speaker"));
      else if (k === "f") toggleFullscreen();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleMute, toggleCam, toggleHand, toggleFullscreen, showKbd, moreOpen, panel, devSettingsOpen, tourOpen]);

  const allHands = [
    ...(handRaised ? [{ identity, color: avColor(identity) }] : []),
    ...remotes.filter((r) => r.handRaised).map((r) => ({ identity: r.identity, color: avColor(r.identity) })),
  ];

  // ---- 视觉流条目(画廊/filmstrip/焦点 统一数据源): 一人一格 ----
  // 屏幕共享并入本人瓦片(共享时该格直接显示共享画面), 不再产生"同一人两个方框"。
  const isScreen = (t) => t.kind === "video" && t.source === SRC_SCREEN && t.isSubscribed && t.track;
  const camOf = (r) =>
    r.tracks.find((t) => t.kind === "video" && t.source !== SRC_SCREEN && t.isSubscribed && t.track && !t.track.isMuted);
  const micMutedOf = (r) => !!r.tracks.find((t) => t.kind === "audio" && t.isSubscribed && t.track?.isMuted);

  const entries = [];
  // 说话状态一律取「服务端判定 ∪ 本地电平判定」的并集: 服务端判定(ActiveSpeakersChanged)
  // 按固定上行音量算, 对低增益设备失灵; 本地电平判定覆盖不到对端发错设备之类的情况。
  // 本端电平来自链路A的 worklet, 远端电平来自浏览器侧 AnalyserNode(见上方远端检测)。
  const selfSpeaking = speakingIds.has(identity) || selfSpeakingByLevel;
  // 共享源若包含本会议页, 本端渲染它就会无限镜像(钉钉之所以没有, 是原生客户端能把自家窗口
  // 从采集里抠掉; Web 做不到)。判断"共享源是否包含本页面"唯一可用的线索是
  // displaySurface, 但它并不可靠 —— 实测共享窗口时也会上报 "browser"(浏览器上报的是
  // 约束值而非真实源类型), 于是本端把自家共享当标签页渲染, 既套娃又裁切。
  // 结论: 本端**一律不渲染**自己的共享画面 —— 自己那格退回摄像头/头像 + 「共享中」标记,
  // 和钉钉一致(他人视角照常看到共享画面, 不受影响)。
  const selfScreenTrack = screenPubRef.current?.track ?? null;
  const selfShareMirrored = Boolean(selfScreenTrack);
  entries.push({
    key: identity, identity, self: true,
    track: camOn && localVideo ? localVideo : null,
    screen: false,
    hand: handRaised, micMuted: muted, sharing, sharingAt: sharingAtRef.current || 0, speaking: selfSpeaking,
  });
  for (const r of remotes) {
    const cam = camOf(r);
    // 服务端判定 ∪ 本地电平判定; 焦点(dominantIdentity)另有防抖, 不受这里影响
    const speaking = speakingIds.has(r.identity) || remoteSpeakingIds.has(r.identity);
    // 远端音轨需显式挂到 <audio> 才会发声(livekit-client 不自动挂载) -> RemoteAudioSink 消费
    const audioPub = r.tracks.find((t) => t.kind === "audio" && t.isSubscribed && t.track);
    const st = r.tracks.find(isScreen);
    // 共享中: 这一格直接显示共享画面(一人一格, 不再另立"屏幕共享格")
    entries.push({
      key: r.identity, identity: r.identity,
      track: st ? st.track : (cam ? cam.track : null),
      audioTrack: audioPub?.track ?? null,
      screen: Boolean(st),
      hand: r.handRaised, micMuted: micMutedOf(r), sharing: Boolean(st), sharingAt: r.sharingAt || 0, speaking,
    });
  }
  // 字幕面板「正在说话…」提示条的数据源: 与瓦片描边完全同口径的并集(服务端 ∪ 本地电平)。
  // 独立于 entries 计算, 避免自/共享两条重复条目混进提示条。
  const speakingNow = [];
  if (selfSpeaking) speakingNow.push(identity);
  for (const r of remotes) {
    if (speakingIds.has(r.identity) || remoteSpeakingIds.has(r.identity)) speakingNow.push(r.identity);
  }

  // 焦点优先级: 钉选 > 共享中(Jitsi 语义, 全员一致) > 主说话人(自动) > 首个远端 > 自己
  // (一人一格后 screen=true 的条目即"正在共享的那个人"; 本端镜像屏蔽已在建条目时处理)
  const sharers = entries.filter((e) => e.screen);
  const latestSharer = sharers.length
    ? sharers.reduce((a, b) =>
        b.sharingAt > a.sharingAt || (b.sharingAt === a.sharingAt && b.identity > a.identity) ? b : a
      )
    : null;
  const dominantEntry = dominantIdentity
    ? entries.find((e) => e.identity === dominantIdentity && !e.screen)
    : null;
  // 本端自己的共享画面被屏蔽不渲染(见建条目处), 所以"自己"这一格只是个占位。
  // 焦点该不该落在自己格, 与远端 sharer 用**同一把尺子** —— 共享开始时间:
  //   - 只有自己在共享, 或自己比所有人都晚开始 -> 焦点在自己格;
  //     否则 B 一边共享一边满屏看着 A 的共享, 观感就是"没顶掉 A";
  //   - 有人比自己更晚开始共享 -> 焦点让给那个人(A 共享中也能立刻看到 B 刚开的共享)。
  // 旧实现把"自己在共享"无条件排在 latestSharer 之前, 于是 A 共享后焦点被永久钉在自己格,
  // B 再开共享也顶不上来 —— 这正是"A 看不到 B 的共享"的原因。
  const selfEntry = entries.find((e) => e.self) ?? null;
  const selfSharingAt = selfShareMirrored ? (sharingAtRef.current || 0) : 0;
  const selfIsLatestSharer = selfShareMirrored && selfSharingAt >= (latestSharer?.sharingAt ?? 0);
  const focus =
    entries.find((e) => e.key === pinnedKey) ??
    (selfIsLatestSharer ? selfEntry : null) ??
    latestSharer ??
    dominantEntry ??
    entries.find((e) => !e.self && e.track) ??
    entries[0];

  // 有人开始新共享 -> 清除钉选, 全员焦点回到共享内容(Jitsi 行为)
  const prevSharersRef = useRef("");
  useEffect(() => {
    const cur = sharers.map((s) => s.key).join(",");
    if (prevSharersRef.current && cur !== prevSharersRef.current && sharers.length > 0) {
      const pinnedIsSharer = sharers.some((s) => s.key === pinnedKey);
      if (!pinnedIsSharer) setPinnedKey(null);
    }
    prevSharersRef.current = cur;
  }, [sharers.map((s) => s.key).join(","), pinnedKey]);

  const togglePin = useCallback((key) => {
    setPinnedKey((cur) => (cur === key ? null : key));
  }, []);

  // 同一时刻只允许一人共享: 有人比我更晚开始共享 -> 自动停掉我的共享(后开者胜, 与钉钉一致)。
  // 判定口径与焦点完全同源(sharingAt 由 participant attributes 广播, 全员算出同一结果):
  // 每个客户端各自收敛到"最新那个共享"—— A 本地把自己下架、B 保留, 两端自然看到同一画面,
  // 不需要额外加"抢占"信令。并列(同一毫秒)时用 identity 比大小, 与焦点排序的 tie-break 一致,
  // 否则两边都可能判自己该停, 互相把对方顶掉。
  useEffect(() => {
    if (!sharing) return;
    const mine = sharingAtRef.current || 0;
    const newer = sharers.find(
      (s) => !s.self && (s.sharingAt > mine || (s.sharingAt === mine && s.identity > identity))
    );
    if (!newer) return;
    stopShare();
    showState(`${newer.identity} 开始了共享，已自动停止你的屏幕共享`, 4000);
  }, [sharing, sharers.map((s) => `${s.key}:${s.sharingAt}`).join(","), identity, stopShare, showState]);

  // 一人一格后无需再剔除条目
  const galleryItems = entries;
  // 钉钉式: 顶部一排展示全员(含大画面成员)
  const stripItems = galleryItems;

  return (
    <div
      className={`meet${toolbarHidden ? " toolbar-hide" : ""}${panel && docked ? " docked" : ""}${sideResizing ? " side-resizing" : ""}`}
      style={{ "--side-w": `${sideWidth}px` }}
    >
      {meetingEnded && (
        <div className="ended-mask">
          <div className="ended-card">
            <div className="ended-icon">🚪</div>
            <div className="ended-title">{endedReason}</div>
            <div className="ended-sub">正在返回「发起 / 加入会议」页…</div>
          </div>
        </div>
      )}
      <div className="grad-top" />
      <div className="grad-bottom" />

      {/* 远端音频必须显式挂到 <audio> 元素才会发声(livekit-client 不自动挂载) */}
      <RemoteAudioSink entries={entries} sinkId={sinkId} onEl={registerAudioEl} />

      {/* 被浏览器自动播放策略拦截时提示(点任意处即可恢复, 见 retryAudio 兜底) */}
      {audioBlocked && (
        <div className="audio-blocked-pill">🔇 浏览器已拦截声音，点击页面任意处解除</div>
      )}

      {/* 上行自检三轮仍没救回来的兜底(见 selfCheckMic): 剩下的往往只差浏览器要的那一次手势,
          所以这粒提示本身可点 —— 点它既充当手势, 也立刻再跑一遍自救; 电平一流起来就自动收。 */}
      {micBlocked && (
        <button
          type="button"
          className="audio-blocked-pill mic-blocked"
          onClick={() => selfCheckMicRef.current?.(false)}
        >
          🎙 麦克风未采集到声音，点这里恢复
        </button>
      )}

      {/* 顶部信息条(悬停浮现) */}
      <header className="topbar">
        <img className="brand" src={silanLogo} alt="SiLan" title="SiLan" />
        <div className="center">
          <span className="pill">
            <span className="room-name" title={currentMeeting?.title ? `房间号: ${roomName}` : undefined}>
              {currentMeeting?.title || roomName}
            </span>
            {hostIdentity && (
              <span className="host-badge" title={`主持人: ${hostIdentity}`}>👑 {hostIdentity === identity ? "我" : hostIdentity}</span>
            )}
            <span className="clock">{clock}</span>
          </span>
          {state && <span className="pill state">{state}</span>}
        </div>
        <div className="right">
          {allHands.length > 0 && (
            <span className="hands-pill" title="有人举手">✋ {allHands.map((h) => h.identity).join("、")}</span>
          )}
          {/* AI 听记组合控件: 转写开关 + 识别模型(均为会议级共享, 切换全员同步) */}
          {/* data-tour=ai-transcribe 圈住整组(开关+模型), 引导时一并高亮 */}
          <div className={`ai-pill${aiTranscribe ? " on" : ""}`} data-tour="ai-transcribe">
            <button
              className="ai-part"
              title={
                aiTranscribe
                  ? "AI 实时转写进行中，点击关闭（本场录音同时停止）"
                  : "AI 转写已关闭，点击开启实时字幕（本场录音同时开始）"
              }
              onClick={toggleAiTranscribe}
            >
              <span className="ai-dot" />
              AI转写
              <span className="ai-switch" aria-hidden="true"><i /></span>
            </button>
            <span className="ai-sep" />
            <div className="model-wrap">
              {/* AI 转写未开启时模型不可选(置灰) */}
              <button
                className="ai-part model-toggle"
                disabled={!aiTranscribe}
                title={aiTranscribe ? "识别模型(全员同步)" : "请先开启 AI 转写"}
                onClick={() => setModelMenuOpen((o) => !o)}
              >
                🎙 {asrModel === "SenseVoiceSmall" ? "SenseVoice" : "Paraformer"}
                <span className={`pj-chevron ${modelMenuOpen ? "open" : ""}`}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </span>
              </button>
              {modelMenuOpen && aiTranscribe && (
                <div className="model-menu">
                  {ASR_MODELS.map((m) => (
                    <button
                      key={m.value}
                      className={`model-option${asrModel === m.value ? " active" : ""}`}
                      onClick={() => { setModelMenuOpen(false); applyModelRef.current(m.value, true); }}
                    >
                      <span className="model-name">{m.name}</span>
                      <span className="model-desc">{m.desc}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          {/* 录制胶囊(常驻顶栏): 反映**本场**的录音(整场混音、全员可见)。
              未录制=入口按钮; 录制中=红点+计时; 点击展开录制面板。
              胶囊本身不启停 —— 录音跟随「AI 转写」开关自动启停。
              注意一场里可能有多段(每开一次转写存一段), 所以未在录时把段数放进 title:
              胶囊看着像"没录过", 实际本场可能已经攒了几段, 只在悬停提示里交代。 */}
          <button
            className={`rec-pill${recording.active ? ` on ${recording.active.status}` : ""}`}
            title={
              recording.active
                ? "本场正在录制，点击查看录音"
                : recording.segmentCount > 0
                  ? `本场未在录制（开启 AI 实时转写后自动开始录音）· 本场已录 ${recording.segmentCount} 段，点击查看`
                  : "本场未在录制（开启 AI 实时转写后自动开始录音）"
            }
            onClick={() => togglePanel("recording")}
          >
            <span className="rec-pill-dot" />
            {recording.active ? fmtClock(recording.elapsedMs) : "录制"}
          </button>
          <button className="icon-btn" data-tour="invite" title="邀请他人" onClick={openInvite}><InviteIcon /></button>
          <button className="icon-btn tour-btn" data-tour="tour-replay" title="功能引导（首次进入自动播放）" onClick={openTour}>?</button>
        </div>
      </header>

      {/* 舞台(有顶部缩略条时挂 has-strip: 清晰前景/头像为其让位, 共享内容不被盖住) */}
      <main className={`stage ${layout}${stripItems.length > 0 && layout === "speaker" ? " has-strip" : ""}`}>
        {layout === "speaker" && focus && (
          <Spotlight
            entry={focus}
            hasStrip={stripItems.length > 0}
            pinned={pinnedKey === focus.key}
            onUnpin={() => setPinnedKey(null)}
          />
        )}

        {layout === "gallery" && (
          <div className="grid">
            {galleryItems.map((e) => (
              <Tile
                key={e.key}
                entry={e}
                pinned={pinnedKey === e.key}
                onPin={() => {
                  if (pinnedKey !== e.key) {
                    setPinnedKey(e.key);
                    setLayout("speaker"); // 画廊单击: 钉选并跳转大画面
                  } else {
                    setPinnedKey(null);
                  }
                }}
              />
            ))}
          </div>
        )}
      </main>

      {/* 聊天弹幕(左下角浮层): 淡入 -> 停留 -> 淡出, 最多同屏 4 条 */}
      {danmaku.length > 0 && (
        <div className="danmaku-box">
          {danmaku.map((d) => (
            <div className="danmaku" key={d.id} style={{ animationDuration: `${DANMAKU_MS}ms` }}>
              <b>{d.from}</b>
              <span>{d.text}</span>
            </div>
          ))}
        </div>
      )}

      {/* filmstrip(演讲者模式顶部横排缩略条, 点选=钉选) */}
      {layout === "speaker" && stripItems.length > 0 && (
        <aside className="filmstrip">
          {stripItems.map((e) => (
            <Tile key={e.key} entry={e} strip pinned={pinnedKey === e.key} onPin={() => togglePin(e.key)} />
          ))}
        </aside>
      )}

      {/* 底部悬浮工具栏 */}
      <nav className="toolbar">
        <div className="mic-wrap">
          <Tb title={`静音 (M)`} label={muted ? "已静音" : "静音"} onClick={toggleMute} off={muted} alert={muted}>
            {muted ? <MicOffIcon /> : <MicIcon />}
          </Tb>
          <button className="dev-gear" title="设备设置(麦克风/扬声器/回声消除/降噪/自动增益)" onClick={() => setDevSettingsOpen((v) => !v)}>
            <CaretUpIcon size={12} />
          </button>
          {devSettingsOpen && (
            <DeviceSettings
              room={roomRef.current}
              audioPub={audioPubRef.current}
              micSettings={micSettings}
              captureInfo={captureInfo}
              aecSupported={capProbe.aecSupported}
              onMicChange={applyMicChange}
              onSpeakerChange={applySpeakerChange}
              onClose={() => setDevSettingsOpen(false)}
              pinned={tourOpen}
            />
          )}
        </div>
        <Tb title={`摄像头 (V)`} label={camOn ? "摄像头" : "已关闭"} onClick={toggleCam} off={!camOn} alert={!camOn}>
          {camOn ? <CamIcon /> : <CamOffIcon />}
        </Tb>
        <Tb title={sharing ? "停止共享屏幕" : "共享屏幕"} label={sharing ? "停止共享" : "共享"} onClick={sharing ? stopShare : startShare} on={sharing}>
          <ScreenIcon />
        </Tb>
        <Tb title="聊天" label="聊天" onClick={() => togglePanel("chat")} on={panel === "chat"}>
          <ChatIcon />
          {unread > 0 && panel !== "chat" && <span className="dot">{unread > 9 ? "9+" : unread}</span>}
        </Tb>
        <Tb title={`举手 (Shift+H)`} label={handRaised ? "已举手" : "举手"} onClick={toggleHand} on={handRaised} alert={handRaised}>
          <HandIcon />
        </Tb>
        <Tb title="参会者" label="参会者" onClick={() => togglePanel("people")} on={panel === "people"}>
          <PeopleIcon />
        </Tb>
        <Tb title="实时字幕" label="字幕" onClick={() => togglePanel("caption")} on={panel === "caption"}>
          <CaptionIcon />
          {/* 未读徽标: 与聊天同口径 —— 有新 final 字幕且字幕面板未打开时显示未读数,
              红色; 点开字幕面板即清零。原先显示的是"已确认条数"(总数)且为绿色,
              既不是未读、看过也不消失, 与「看过即清」的语义不符。 */}
          {captionUnread > 0 && panel !== "caption" && <span className="dot">{captionUnread > 99 ? "99+" : captionUnread}</span>}
        </Tb>
        {/* 「布局」入口先收起, 见文件头 SHOW_LAYOUT_TOGGLE */}
        {SHOW_LAYOUT_TOGGLE && (
          <Tb title={`切换布局 (L)`} label="布局" onClick={() => setLayout((l) => (l === "speaker" ? "gallery" : "speaker"))}>
            <LayoutIcon />
          </Tb>
        )}
        <div className="more-wrap">
          <Tb title="更多" label="更多" onClick={() => setMoreOpen((v) => !v)} on={moreOpen}>
            <MoreIcon />
          </Tb>
          {moreOpen && (
            <div className="more-menu">
              <button className="menu-row" onClick={openInvite}><InviteIcon size={17} /> 邀请他人</button>
              {/* 设备设置走麦克风旁的齿轮; 视图切换(布局)入口目前整体收起, 见 SHOW_LAYOUT_TOGGLE */}
              <button className="menu-row" onClick={toggleFullscreen}><FullIcon size={17} /> {isFull ? "退出全屏" : "进入全屏"}</button>
              {/* 「结束全员会议」只在真的有其他人时出现: 独自开会时"全员"就是自己,
                  点「结束会议」离会后房间随即因 empty_timeout 销毁, 效果完全相同 ——
                  多摆一个红色危险项只会增加误点成本, 不带来任何能力。
                  用 remotes(不含本端)判人数: 它只影响这个临时菜单是否显示, 入会瞬间
                  列表尚未同步完导致短暂不显示, 无副作用。 */}
              {isHost && remotes.length > 0 && (
                <>
                  <div className="menu-sep" />
                  <button
                    className="menu-row danger-row"
                    title="结束整场会议：所有人立即退回「发起 / 加入会议」页"
                    onClick={() => { setMoreOpen(false); setEndAllOpen(true); }}
                  >
                    <PowerIcon size={17} /> 结束全员会议
                  </button>
                </>
              )}
              <div className="menu-sep" />
              <button className="menu-row" onClick={() => { setShowKbd(true); setMoreOpen(false); }}><KbdIcon size={17} /> 查看快捷键</button>
            </div>
          )}
        </div>
        <div className="tb-hold">
          <Tb title="离开会议" label="结束会议" onClick={onLeave} danger>
            <PhoneIcon />
          </Tb>
        </div>
      </nav>

      {/* 「邀请他人」弹窗: 站内通知(选人) + 复制链接两页签; invite 回调即原有
          "签凭证 -> 同步地址栏 -> 复制剪贴板"的完整链路, 弹窗只换了个入口 */}
      {inviteOpen && (
        <InviteDialog
          room={roomName}
          showState={showState}
          invite={invite}
          onClose={() => setInviteOpen(false)}
        />
      )}

      {/* 主持人结束全员会议: 二次确认 */}
      {endAllOpen && (
        <ConfirmDialog
          title="结束全员会议"
          confirmText="确认结束"
          busy={endingAll}
          danger
          onConfirm={confirmEndAll}
          onCancel={() => setEndAllOpen(false)}
        >
          <div>
            会议将立即结束，<b>所有 {remotes.length + 1} 位</b>参会者都会退回「发起 / 加入会议」页。
            <div className="hint" style={{ marginTop: 8 }}>
              已生成的转写与录音会归档到「纪要管理库」，会后随时可回看。
              {/* 会内唯一指向旧「历史会议」的文案，改成平台入口。点它等于离开本场会
                  (卸载 MeetingRoom 会 disconnect)，而本弹窗的语义正是"结束会议"，
                  所以此时跳走没有误伤; 带修饰键的点击则放行给浏览器开新标签 ——
                  "想现在去看库但不想把会开了"也是真实诉求。 */}
              <a
                href={PLATFORM_PATHS.library}
                style={{ display: "inline-block", marginTop: 6, cursor: "pointer", color: "var(--accent)" }}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  setEndAllOpen(false);
                  navigate(PLATFORM_PATHS.library);
                }}
              >
                前往纪要管理库 →
              </a>
            </div>
          </div>
        </ConfirmDialog>
      )}

      {/* 快捷键弹窗 */}
      {showKbd && (
        <div className="modal-mask" onClick={() => setShowKbd(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              快捷键
              <button className="icon-btn" onClick={() => setShowKbd(false)}><CloseIcon /></button>
            </div>
            <div className="modal-body">
              <div className="kbd-row"><span>静音 / 取消静音</span><kbd>M</kbd></div>
              <div className="kbd-row"><span>开启 / 关闭摄像头</span><kbd>V</kbd></div>
              <div className="kbd-row"><span>举手 / 放下手</span><kbd>Shift + H</kbd></div>
              {SHOW_LAYOUT_TOGGLE && <div className="kbd-row"><span>切换布局(演讲者/画廊)</span><kbd>L</kbd></div>}
              <div className="kbd-row"><span>进入 / 退出全屏</span><kbd>F</kbd></div>
              <div className="kbd-row"><span>关闭弹窗 / 面板</span><kbd>Esc</kbd></div>
            </div>
          </div>
        </div>
      )}

      {/* 右侧滑出面板 */}
      {panel && (
        <aside className="side">
          {/* 左边缘拖拽手柄: 拖动调整面板宽度, 双击恢复默认 */}
          <div
            className="side-resizer"
            role="separator"
            aria-orientation="vertical"
            title="拖动调整面板宽度（双击恢复默认）"
            onPointerDown={startSideResize}
            onDoubleClick={resetSideWidth}
          />
          <div className="side-head">
            <div className="tabs">
              <button className={`tab ${panel === "caption" ? "active" : ""}`} onClick={() => togglePanel("caption")}>
                字幕{captionUnread > 0 && panel !== "caption" ? <span className="tab-badge">{captionUnread > 99 ? "99+" : captionUnread}</span> : null}
              </button>
              <button className={`tab ${panel === "qa" ? "active" : ""}`} data-tour="tab-qa" onClick={() => togglePanel("qa")}>
                问答{qaUnread > 0 && panel !== "qa" ? <span className="tab-badge">{qaUnread > 9 ? "9+" : qaUnread}</span> : null}
              </button>
              <button className={`tab ${panel === "recording" ? "active" : ""}`} data-tour="tab-recording" onClick={() => togglePanel("recording")}>
                {/* 红点=这一路正在录; 角标=本场累计段数(每开一次转写存一段, 反复开关就有多段)。
                    一段时不打扰, 两段以上才提示 —— 面板里只列一段是常态, 多段才需要留意。
                    段数不封顶成 9+: 它要和面板里的「第 N 段」/「已录 N 段」对上同一个数。 */}
                录制{recording.active && panel !== "recording" ? <span className="tab-rec-dot" /> : null}
                {recording.segmentCount >= 2 && panel !== "recording" ? (
                  <span className="tab-badge" title={`本场已录 ${recording.segmentCount} 段录音`}>{recording.segmentCount}</span>
                ) : null}
              </button>
              <button className={`tab ${panel === "chat" ? "active" : ""}`} data-tour="tab-chat" onClick={() => togglePanel("chat")}>
                聊天{unread > 0 && panel !== "chat" ? <span className="tab-badge">{unread > 9 ? "9+" : unread}</span> : null}
              </button>
              <button className={`tab ${panel === "people" ? "active" : ""}`} onClick={() => togglePanel("people")}>参会者</button>
              {SHOW_NOTES_ENTRY && (
                <button className={`tab ${panel === "notes" ? "active" : ""}`} onClick={() => togglePanel("notes")}>纪要</button>
              )}
            </div>
            <button
              className={`icon-btn${docked ? " on" : ""}`}
              title={docked ? "切换为悬浮覆盖视频" : "停靠到右侧(视频与面板并排显示)"}
              onClick={toggleDocked}
            >
              <DockIcon />
            </button>
            <button className="icon-btn" title="关闭" onClick={() => setPanel(null)}><CloseIcon /></button>
          </div>

          {panel === "caption" && (
            <>
              {/* 声纹识别(单设备多人分离): 会议级共享开关, 开启后字幕附带 说话人N 标签。
                  标签由 asr-service 会话内聚类产生, 只在会议内稳定, 不跨会议/不存库。
                  放在字幕面板内而非顶栏: 它是字幕的展示属性(改了归属才看得见), 顶栏那排
                  是会议级能力开关, 语义不同; 且顶栏已排满, 加一项会把录制/参会挤下去。
                  结构上刻意做成 side-body 的**兄弟节点**而非其子节点: .side 是 flex 列,
                  本条 flex:none 天然常驻滚动区外。放进 side-body 就得靠 sticky+负边距+阴影
                  三件套模拟置顶, 实测在滚动中间态会把下方内容切出半行残影。 */}
              <div className={`vp-bar${spkVoiceprint ? " vp-on" : ""}`} data-tour="voiceprint">
                <span className="vp-icon">🔉</span>
                <span className="vp-name">声纹识别</span>
                {/* 这里只放"状态", 完整解释交给 title: 侧栏宽度有限, 说明文字一长就被
                    截断成「说…」—— 截断的文案比没有文案更糟, 用户会以为功能坏了。
                    "说话人编号仅本场有效"这类必须告知但不用常驻的细节, 放 hover 里。
                    人数只报事实: 停在 1 时到底是"只有一个人在说"还是"多人声纹相近分不开",
                    服务端无法判定(见 asr-service spk_count 注释里的三份录音实测), 所以这里
                    不替用户下结论, 只在 hover 里把两种可能都讲出来。 */}
                <span className="vp-desc">
                  {!aiTranscribe
                    ? "需先开启 AI 转写"
                    : !spkVoiceprint
                      ? "未开启"
                      : spkCount >= 2
                        ? `已开启 · 已识别 ${spkCount} 位发言人`
                        : spkCount === 1
                          ? "已开启 · 目前 1 位发言人"
                          : "已开启 · 标注说话人N"}
                </span>
                <button
                  className="vp-toggle"
                  role="switch"
                  aria-checked={!!spkVoiceprint}
                  disabled={!aiTranscribe}
                  title={
                    !aiTranscribe
                      ? "请先开启 AI 转写"
                      : spkVoiceprint && spkCount === 1
                        ? "目前只识别出 1 位发言人：可能确实只有一个人在发言；也可能是多人声纹特征过于接近而分不开（离麦克风更近、发言距离保持一致后重新开启会更准）。编号仍会照常标注，仅本场有效"
                        : spkVoiceprint
                          ? "声纹识别进行中：同一台设备的不同发言人会标注「说话人N」（全员同步），编号仅本场有效，点击关闭"
                          : "开启声纹识别：区分同一台设备前的不同发言人（全员同步）"
                  }
                  onClick={() => applyVpRef.current(!spkVpRef.current, true)}
                >
                  <i />
                </button>
              </div>
              <div className="side-notices">
              {/* 输入电平提示(常驻, 但只挑用户看得懂的状态说人话):
                  - 采集未启动: 红色 + 可操作指引(唯一需要告诉用户"该怎么办"的场景);
                  - 其它一切状态(正常说话/安静期/低增益设备)都不显示, 不刷专业计数。
                  旧版本把所有原始计数都甩到面板上("噪声本底/说话门限/达标 N 帧"), 对终端用户毫无意义,
                  留给开发者的诊断日志放在 console。 */}
              {levelDiag && !levelDiag.active && (
                <div className="hint" style={{ marginTop: 0, marginBottom: 12, color: "#ff5d5d" }}>
                  麦克风没有采集到任何声音。请检查浏览器/系统是否允许使用麦克风、是否被其他程序占用，或重新加入会议。
                </div>
              )}
              {/* 能力缺失要排在最前, 且常驻不自动消失: 它不是本次会话的偶发故障,
                  换浏览器之前一直成立, 自动消失等于没告知。
                  两档后果不同 —— 缺 AudioWorklet 是"你的字幕必然出不来"(error);
                  只缺 AEC 则字幕正常、但你会给其他人带回声, 所以是 warn 且要说清影响的是别人。 */}
              {!capProbe.workletSupported ? (
                <div className="hint" style={{ marginTop: 0, marginBottom: 12, color: "#ff5d5d" }}>
                  当前浏览器不支持 AudioWorklet，无法采集你的语音，字幕不会出现。请改用较新版本的 Chrome / Edge。
                </div>
              ) : !capProbe.aecSupported ? (
                <div className="hint" style={{ marginTop: 0, marginBottom: 12, color: "#e5b03d" }}>
                  当前浏览器不支持回声消除（AEC），你的字幕不受影响，但你这边外放的声音会被其他人听到回声。建议改用 Chrome / Edge，或佩戴耳机。
                </div>
              ) : null}
              {linkAStatus !== "connected" && (
                <div className="hint" style={{ marginTop: 0, marginBottom: 12, color: linkAStatus === "down" ? "#ff5d5d" : "#e5b03d" }}>
                  {linkAStatus === "reconnecting" ? "你的语音上行断开，正在重连…" : "你的语音上行多次重连失败，字幕暂停（其余人不受影响）"}
                </div>
              )}
              {asrNotice && (
                <div className="hint" style={{ marginTop: 0, marginBottom: 12, color: "#e5b03d" }}>{asrNotice}</div>
              )}
              {aecGateSec > 0 && (
                <div className="hint" style={{ marginTop: 0, marginBottom: 12, color: "#e5b03d" }}>
                  外放回声防护中：浏览器回声消除还在收敛，你的语音可能被暂时拦下
                  （你的字幕会缺这几句，其他人的不受影响），约 {aecGateSec} 秒后自动恢复。佩戴耳机可完全避免此问题。
                </div>
              )}
              {capNotice && (
                <div
                  className="hint"
                  style={{
                    marginTop: 0,
                    marginBottom: 12,
                    color: capNotice.level === "error" ? "#ff5d5d" : "#e5b03d",
                  }}
                >
                  {capNotice.text}
                </div>
              )}
              </div>
              <div className="side-body">
                <div className="hint" style={{ marginTop: 0, marginBottom: 12, color: subInfo.connected ? "#3ddc84" : "#e59" }}>
                  {subInfo.connected ? `字幕通道已连接 · 已确认 ${confirmedCount} 条` : "字幕通道未连接/重连中"}
                </div>
                <TranscriptPanel items={panelItems} aiOn={aiTranscribe} speaking={speakingNow} />
              </div>
            </>
          )}

          {panel === "chat" && (
            <>
              <div className="side-body">
                {chat.length === 0 ? (
                  <div className="hint">还没有消息。<br /></div>
                ) : (
                  <div className="chat-list">
                    {chat.map((m, i) => (
                      <div className="chat-msg" key={i}>
                        <div className="who">
                          <span className="avatar sm" style={{ background: avColor(m.from) }}>{avInitial(m.from)}</span>
                          <b style={{ color: m.from === identity ? "#9db4ff" : undefined }}>{m.from}</b>
                          <span className="t">{new Date(m.ts).toLocaleTimeString()}</span>
                        </div>
                        <div className="body">{m.text}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <form className="chat-form" onSubmit={sendChat}>
                <input value={chatInput} onChange={(e) => setChatInput(e.target.value)} placeholder="发送消息…" />
                <button className="primary" type="submit">发送</button>
              </form>
            </>
          )}

          {panel === "qa" && (
            <>
              <div className="side-body qa-chat">
                {qaList.length === 0 ? (
                  <QaWelcome />
                ) : (
                  <div className="qa-msgs">
                    {qaList.map((it, i) => (
                      <div key={i} className="qa-turn">
                        <div className="qa-msg qa-msg-user">
                          <div className="qa-bubble qa-bubble-user">
                            {it.speaker && (
                              <span className="qa-tag" style={{ borderColor: avColor(it.speaker) }}>🙋 {it.speaker}</span>
                            )}
                            {it.q}
                          </div>
                        </div>
                        <div className="qa-msg qa-msg-ai">
                          <div className="qa-bubble qa-bubble-ai">
                            {/* 流式期间一旦有首个 token 就实时渲染 it.a, 不再用"思考中…"
                                挡住已在流入的答案。旧写法 it.pending ? 思考中 : Markdown 会让
                                pending 全程只显示占位, 答案直到 finish_reason 才整段出现 ——
                                后端/代理/SSE 解析都在逐字流, 唯独渲染层把增量藏起来, 表现成"不流式"。
                                仅"仍在等待且尚无任何内容"时才显示占位。 */}
                            {it.pending && !it.a ? (
                              <span className="qa-thinking">
                                <span className="qa-spinner" />
                                <span>思考中…</span>
                              </span>
                            ) : (
                              <>
                                <Markdown md={it.a} />
                                {/* 流式光标: 还在输出(pending)时在文末闪竖条, 结束即消失 */}
                                {it.pending && <span className="qa-cursor" />}
                              </>
                            )}
                          </div>
                          {it.coverage && it.coverage.complete === false && (
                            <div className="qa-coverage-note">
                              ⚠ 本回答未覆盖全场：基于 {it.coverage.coveredSegs}/{it.coverage.totalSegs} 条发言
                              {it.coverage.coveredFromMs ? `（自 ${new Date(it.coverage.coveredFromMs).toLocaleTimeString()} 起）` : ""}
                              ，已按时间分块压缩处理。
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 底部输入卡(渐变描边 + / 斜杠指定发言人 + 圆形发送): 与历史抽屉问答
                  共用 QaComposer, 输入文本/胶囊/斜杠菜单等状态都在组件内部 */}
              <QaComposer speakers={speakers} busy={qaLoading} onAsk={askQA} />
            </>
          )}

          {panel === "notes" && (
            <div className="side-body">
              <NotesPanel meetingId={roomMeetingId} isHost={isHost} />
            </div>
          )}

          {panel === "people" && (
            <div className="side-body">
              {isHost && (
                <div className="mod-hint">你是主持人：可对其他参会人闭麦</div>
              )}
              <PeopleRow name={identity} me hand={handRaised} mic={muted} cam={camOn} sharing={sharing} color={avColor(identity)} host={isHost} />
              {remotes.map((r) => (
                <PeopleRow
                  key={r.identity}
                  name={r.identity}
                  hand={r.handRaised}
                  mic={micMutedOf(r)}
                  cam={!!camOf(r)}
                  sharing={r.tracks.some((t) => isScreen(t))}
                  color={avColor(r.identity)}
                  host={hostIdentity === r.identity}
                  // 主持人: 点击该行的麦图标即可管控其音频(闭麦/开麦)。
                  // 摄像头**不**开放管控: 远端的摄像头状态只读(见 PeopleRow 注释)。
                  onToggleMic={isHost ? () => hostModerate(r.identity, { muteAudio: !micMutedOf(r) }) : undefined}
                />
              ))}
              <div style={{ marginTop: 14 }}>
                <button onClick={invite} style={{ width: "100%" }}>🔗 复制邀请链接</button>
              </div>
            </div>
          )}
          {panel === "recording" && (
            <div className="side-body">
              <RecordingPanel
                active={recording.active}
                elapsedMs={recording.elapsedMs}
                recordings={recording.recordings}
                aiTranscribe={aiTranscribe}
                onRefresh={recording.refresh}
              />
            </div>
          )}
        </aside>
      )}

      {/* 功能分步引导(遮罩不拦截点击, 右侧面板仍可操作) */}
      {tourOpen && (
        <TourModal onClose={closeTour} onStep={tourOnStep} onAction={tourOnAction} />
      )}
    </div>
  );
}

/* ---------------- 舞台组件 ---------------- */

// 演讲者大画面: 轨道自身模糊铺底 + 清晰前景(Jitsi 式无黑边体验)
// hasStrip: 顶部有 filmstrip 时, 右上角按钮下移避开缩略条
function Spotlight({ entry, hasStrip, pinned, onUnpin }) {
  const isOff = !entry.track || (entry.track.isMuted && !entry.screen);
  const wrapRef = useRef(null);
  const [isFs, setIsFs] = useState(false);

  // 全屏态只认"全屏的是本大画面"这一种 —— 卡片里还有个整页全屏(⋯ 菜单), 别混淆。
  useEffect(() => {
    const onFs = () => setIsFs(document.fullscreenElement === wrapRef.current);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);
  const toggleFs = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    // 已在全屏(不论全屏的是谁) -> 先退出, 避免叠两层
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen().catch(() => {});
  }, []);

  // 按钮纵向起点: 全屏时没有缩略条, 贴回顶部
  const actionTop = isFs ? 12 : (hasStrip ? 170 : 66);
  // 自己的画面是占位格(本端不渲染自家共享), 全屏无意义 -> 只在看别人的画面时给全屏按钮
  const showFs = !entry.self;

  return (
    <div className={`spot-wrap${isFs ? " is-fs" : ""}`} ref={wrapRef}>
      {!isOff && (
        <>
          <video className="spot-bg" autoPlay playsInline muted />
          <video className="spot-fg" autoPlay playsInline muted={!!entry.self} />
        </>
      )}
      {isOff && (
        <div className="spot-avatar">
          <div className="avatar xl" style={{ background: avColor(entry.identity) }}>{avInitial(entry.identity)}</div>
        </div>
      )}
      <VideoTwin track={!isOff ? entry.track : null} muted={!!entry.self} sel=".spot-bg" sel2=".spot-fg" />
      <span className="tag">
        {entry.screen ? <><ScreenIcon size={13} /> {entry.identity} 正在共享屏幕</> :
          <>
            {entry.micMuted ? <MicOffIcon size={13} /> : <MicIcon size={13} />}
            {entry.identity}{entry.self ? "（我）" : ""}{entry.self && entry.sharing ? " · 共享中" : ""}
          </>}
      </span>
      {entry.hand && <span className="hand-badge">✋</span>}
      {/* 右上角操作区: 用 flex 排一行, 免得靠 right 像素猜宽度(带文字的按钮宽度是变的) */}
      <div className="spot-actions" style={{ top: actionTop }}>
        {pinned && (
          <button className="pin-btn pinned-on" title="取消钉选" onClick={onUnpin}>
            <PinIcon size={15} />
          </button>
        )}
        {/* 全屏观看常显且带文字: 图标太隐晦, 用户压根不知道能全屏(见问题反馈)。
            自己的画面是占位格, 全屏无意义, 故只在看别人的画面时出现。 */}
        {showFs && (
          <button
            className="fs-btn"
            title={isFs ? "退出全屏 (Esc)" : "全屏观看"}
            onClick={toggleFs}
          >
            {isFs ? <FullExitIcon size={15} /> : <FullIcon size={15} />}
            <span>{isFs ? "退出全屏" : "全屏观看"}</span>
          </button>
        )}
      </div>
    </div>
  );
}

// 把同一条轨道 attach 到主画面+模糊背景两个 <video>(兄弟节点, 从父容器查询)
function VideoTwin({ track, muted, sel, sel2 }) {
  const hostRef = useRef(null);
  useEffect(() => {
    if (!track || !hostRef.current) return undefined;
    const root = hostRef.current.parentElement;
    const vids = [root?.querySelector(sel), root?.querySelector(sel2)].filter(Boolean);
    const els = vids.map((el) => (typeof track.attach === "function" ? track.attach(el) : attachFallback(el, track)));
    vids.forEach((el) => { if (muted) el.muted = true; });
    return () => els.forEach((el, i) => (track.detach ? track.detach(vids[i]) : (vids[i].srcObject = null)));
  }, [track, muted]);
  return <span ref={hostRef} style={{ display: "none" }} />;
}

function Tile({ entry, strip, pinned, onPin }) {
  const isOff = !entry.track || (entry.track.isMuted && !entry.screen);
  return (
    <div
      className={`tile${strip ? " fs-tile" : ""}${pinned ? " pinned" : ""}${entry.speaking ? " speaking" : ""}`}
      title={strip ? "点击设为大画面" : "单击钉选为大画面"}
      onClick={onPin}
    >
      {isOff ? (
        <div className="avatar-box">
          <div className={`avatar ${strip ? "md" : "lg"}`} style={{ background: avColor(entry.identity) }}>
            {avInitial(entry.identity)}
          </div>
        </div>
      ) : (
        <VideoView track={entry.track} muted={!!entry.self} />
      )}
      {!strip && (
        <button
          className={`pin-btn${pinned ? " pinned-on" : ""}`}
          title={pinned ? "取消钉选" : "钉选(设为大画面)"}
          onClick={(e) => { e.stopPropagation(); onPin(); }}
        >
          <PinIcon size={15} />
        </button>
      )}
      {entry.hand && <span className="hand-badge">✋</span>}
      <span className="tag">
        {entry.screen ? <ScreenIcon size={12} /> : entry.micMuted ? <MicOffIcon size={12} /> : <MicIcon size={12} />}
        {entry.identity}{entry.self ? "（我）" : ""}{entry.self && entry.sharing ? " · 共享中" : ""}
      </span>
    </div>
  );
}

function Tb({ title, onClick, off, on, alert, danger, label, children }) {
  const cls = ["tb"];
  if (danger) cls.push("danger-pill");
  else if (off) cls.push("alert");
  else if (on) cls.push("on");
  if (alert && !off) cls.push("alert");
  return (
    <button className={cls.join(" ")} title={title} aria-label={title} onClick={onClick}>
      {children}
      {label && <span className="tb-label">{label}</span>}
    </button>
  );
}

// 参会者行。麦/摄像头图标:
//   - 传了 onToggleMic/onToggleCam 才渲染为可点击的管控按钮;
//   - 不传则只读显示状态。产品上摄像头**不**开放主持人管控, 故远端行 onToggleCam
//     恒不传(摄像头仅显示开/关, 点击无动作), 音频仍可管控(闭麦/开麦)。
function PeopleRow({ name, me, hand, mic, cam, sharing, color, host, onToggleMic, onToggleCam }) {
  return (
    <div className="p-row">
      <span className="avatar md" style={{ background: color }}>{avInitial(name)}</span>
      <span className="name">
        {name}{me ? "（我）" : ""}
        {host && <span className="host-tag" title="主持人">👑 主持人</span>}
      </span>
      <span className="st">
        {hand && <span title="举手">✋</span>}
        {sharing && <span title="共享屏幕"><ScreenIcon size={15} /></span>}
        {onToggleMic ? (
          <button
            className={`st-btn${mic ? " off" : ""}`}
            title={mic ? "点击允许其开启麦克风" : "点击要求其闭麦"}
            onClick={onToggleMic}
          >
            {mic ? <MicOffIcon size={15} /> : <MicIcon size={15} />}
          </button>
        ) : (
          <span title={mic ? "麦克风已关" : "麦克风开启"}>{mic ? <MicOffIcon size={15} /> : <MicIcon size={15} />}</span>
        )}
        {onToggleCam ? (
          <button
            className={`st-btn${cam ? "" : " off"}`}
            title={cam ? "点击要求其关闭摄像头" : "点击允许其开启摄像头"}
            onClick={onToggleCam}
          >
            {cam ? <CamIcon size={15} /> : <CamOffIcon size={15} />}
          </button>
        ) : (
          <span title={cam ? "摄像头开启" : "摄像头已关"}>{cam ? <CamIcon size={15} /> : <CamOffIcon size={15} />}</span>
        )}
      </span>
    </div>
  );
}

function attachFallback(el, track) {
  const raw = track.mediaStreamTrack ?? track;
  el.srcObject = new MediaStream([raw]);
  el.play().catch(() => {});
  return el;
}

/**
 * 远端音频挂载: livekit-client 要求应用显式把音频轨 attach 到媒体元素, 否则不会发声。
 * 每个远端音轨挂到一个离屏 <audio>; 元素注册回上层用于「用户手势后重试播放」。
 */
function RemoteAudioSink({ entries, sinkId, onEl }) {
  const tracks = entries
    .filter((e) => !e.self && e.audioTrack)
    .map((e) => ({ key: e.key, track: e.audioTrack }));
  if (tracks.length === 0) return null;
  return (
    <div className="audio-sink" aria-hidden="true">
      {tracks.map((t) => (
        <AudioEl key={t.key} track={t.track} sinkId={sinkId} onEl={onEl} />
      ))}
    </div>
  );
}

function AudioEl({ track, sinkId, onEl }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !track) return undefined;
    // attach 会置 autoplay 并调用 play(); 被自动播放策略拦截时由 retryAudio 兜底重试
    if (typeof track.attach === "function") {
      track.attach(el);
    } else {
      attachFallback(el, track);
    }
    onEl?.(el, true);
    return () => {
      onEl?.(el, false);
      if (track.detach) track.detach(el);
      else el.srcObject = null;
    };
  }, [track, onEl]);
  // 切换输出设备: 直接对元素 setSinkId(Safari 不支持, 忽略即可 —— 声音走系统默认输出)
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof el.setSinkId !== "function") return;
    el.setSinkId(sinkId || "default").catch(() => {});
  }, [sinkId]);
  return <audio ref={ref} autoPlay />;
}

function VideoView({ track, muted }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !track) return;
    // 优先用 LiveKit 官方 attach(处理 muted/autoplay/replaceTrack 时序), 回退手工 srcObject
    if (typeof track.attach === "function") {
      track.attach(el);
      if (muted) el.muted = true;
      return () => track.detach?.(el);
    }
    return attachFallback(el, track) && (() => { el.srcObject = null; });
  }, [track, muted]);
  return <video ref={ref} autoPlay playsInline muted={!!muted} />;
}

// 模型短名(与顶栏切换按钮口径一致)
function shortModel(m) {
  if (!m) return "?";
  if (m === "SenseVoiceSmall") return "SenseVoice";
  if (m === "paraformer-zh-streaming") return "Paraformer";
  return m;
}

/* 字幕面板的「XXX 正在说话…」提示条。
   存在的意义: ASR 出字有延迟(断句 + 识别), 没有这条过渡, 面板会在人开口后
   沉默一两秒再突然蹦出文字, 看不出"是没人在说"还是"说了但没识别出来"。
   刻意按 .seg.live 的"进行中条目"形态排版而非独立卡片: 卡片夹在流动的对话流里
   像贴上去的公告, 对话形态才读得出"这条马上要出字了"。
   handoff 规则: 某人已经出现 .seg.live(partial) 时隐去他的提示条 ——
   识别已追上, 再显示会造成同一人两行并存。 */
function SpeakingBar({ names }) {
  return (
    <>
      {names.map((n) => (
        <div className="seg live speaking" key={n}>
          <div className="head">
            <span className="dot" style={{ background: avColor(n) }} title={`${n} 的身份色`} />
            <b style={{ color: "#9db4ff" }}>{n}</b>
          </div>
          <div className="speaking-line">
            <span>正在说话</span>
            <span className="bdots" aria-hidden="true"><span className="d" /><span className="d" /><span className="d" /></span>
          </div>
        </div>
      ))}
    </>
  );
}

function TranscriptPanel({ items, aiOn, speaking = [] }) {
  // 已有 partial 的人由 .seg.live 表达"正在说话", 提示条只兜还没出字的人。
  // 转写关闭时不渲染: 这条提示的语义是"ASR 马上会出字", 关着就永远不会出字,
  // 与同面板的"AI 转写当前已关闭"直接矛盾(电平采集常驻是给瓦片描边用的, 与此无关)。
  const liveNames = new Set(items.filter((it) => it.kind === "partial").map((it) => it.participantName));
  const pending = aiOn ? (speaking || []).filter((n) => !liveNames.has(n)) : [];
  const speakingBar = pending.length > 0 ? <SpeakingBar names={pending} /> : null;
  if (items.length === 0) {
    return (
      <div className="transcript-empty">
        <div className="empty-title">暂无转写</div>
        <div className="empty-sub">
          {!aiOn
            ? "AI 转写当前已关闭，请点击顶栏「AI转写」开启后再试。"
            : "请说话或让远端说话。"}
        </div>
        {speakingBar && <hr className="empty-sep" />}
        {speakingBar}
      </div>
    );
  }
  const latBadge = (it) =>
    it.latencyMs != null ? (
      <span style={{ color: it.latencyMs < 800 ? "#3ddc84" : it.latencyMs < 2500 ? "#f2c94c" : "#ff6b6b" }}>
        · {it.latencyMs}ms
      </span>
    ) : null;
  const finals = items.filter((it) => it.kind !== "partial");
  const liveMap = new Map();
  for (const it of items) {
    if (it.kind === "partial") liveMap.set(`${it.participantName}:${it.trackId || it.link || "?"}`, it);
  }
  const live = [...liveMap.values()];
  return (
    <div>
      {finals.map((it, idx) =>
        it.kind === "divider" ? (
          <div className="seg-divider" key={`div-${idx}`}>
            <span className="line" />
            <span className="tag">
              🎙 识别模型已切换：{shortModel(it.fromModel)} → {shortModel(it.toModel)}
              {it.participantName ? `（${it.participantName}）` : ""}
            </span>
            <span className="line" />
          </div>
        ) : it.kind === "vp" ? (
          <div className="seg-divider" key={`vp-${idx}`}>
            <span className="line" />
            {/* 标签只说"发生了什么"。原先那句带了「此后的字幕按发言人标注(说话人编号
                本场有效)」, 在窄侧栏里会把整行撑成胶囊长条, 反而看不出这是一条分界。
                细则移到 title; 常驻的状态说明已由面板置顶条负责, 不必在此重复。 */}
            <span className="tag" title={it.on
              ? "此后的字幕按发言人标注，说话人编号仅本场有效"
              : "此后不再标注说话人"}>
              🔉 声纹识别{it.on ? "已开启" : "已关闭"}
            </span>
            <span className="line" />
          </div>
        ) : (
          <div className={`seg${it.legacyTail ? " legacy-tail" : ""}`} key={idx}>
            <div className="head">
              <b>{it.participantName}</b>
              {/* 声纹分离标签: 设备主人名字保持原样(审计口径), 标签作补充。
                  speakerLabel 已含 "名字·说话人N" 前缀, 这里只截说话人部分展示 */}
              {it.speakerLabel && (
                <span className={`spk-tag${it.speakerOverlap ? " overlap" : ""}`}
                  title={it.speakerOverlap
                    ? "该段疑似多人同时说话，标签取最相似的发言人，仅供参考"
                    : "声纹识别的会话内标签，跨会议不保证一致"}>
                  {it.speakerLabel.includes("·") ? it.speakerLabel.slice(it.speakerLabel.lastIndexOf("·") + 1) : it.speakerLabel}
                  {it.speakerOverlap ? "？" : ""}
                </span>
              )}
              <span>
                {new Date(it.endMs).toLocaleTimeString()}
                {latBadge(it)}
                {it.asrModel ? ` · ${it.asrModel}` : ""}
                {it.legacyTail ? " · 切换前话尾" : ""}
              </span>
            </div>
            <div className="txt">{it.text}</div>
          </div>
        )
      )}
      {live.map((it, idx) => (
        <div className="seg live" key={`live-${idx}`}>
          <div className="head">
            <b style={{ color: "#9db4ff" }}>{it.participantName}</b>
            <span>{it.isProcessing ? "正在处理…" : "识别中…"}{latBadge(it)}</span>
          </div>
          <div className="txt">{it.isProcessing ? "…" : `${it.text}…`}</div>
        </div>
      ))}
      {speakingBar}
    </div>
  );
}

/* ---------------- 会议总结 Markdown 渲染: 见 ./Markdown.jsx(与历史页共用) ---------------- */

/* ---------------- 内联 SVG 图标(继承 currentColor) ---------------- */
const svg = (size, d, extra) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    {d}
    {extra}
  </svg>
);
const MicIcon = ({ size = 20 }) => svg(size, <><path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" /><path d="M19 10v1a7 7 0 0 1-14 0v-1" /><line x1="12" y1="18" x2="12" y2="22" /></>);
const MicOffIcon = ({ size = 20 }) => svg(size, <><path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 4.6 2.5" /><path d="M19 10v1a7 7 0 0 1-10.9 5.8" /><line x1="12" y1="18" x2="12" y2="22" /><line x1="3" y1="3" x2="21" y2="21" /></>);
const CamIcon = ({ size = 20 }) => svg(size, <><rect x="2" y="6" width="13" height="12" rx="2" /><path d="M15 10l6-3v10l-6-3z" /></>);
const CamOffIcon = ({ size = 20 }) => svg(size, <><path d="M15 10l6-3v10l-4-2" /><path d="M2 8a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z" /><line x1="3" y1="3" x2="21" y2="21" /></>);
const ScreenIcon = ({ size = 20 }) => svg(size, <><rect x="2" y="4" width="20" height="13" rx="2" /><line x1="9" y1="21" x2="15" y2="21" /><path d="M12 11V7m0 0l-2 2m2-2l2 2" /></>);
const ChatIcon = ({ size = 20 }) => svg(size, <><path d="M21 12a8 8 0 0 1-8 8H8l-4 3v-4.5A8 8 0 1 1 21 12z" /></>);
const HandIcon = ({ size = 20 }) => svg(size, <><path d="M8 12V4.5a1.5 1.5 0 0 1 3 0V11" /><path d="M11 11V3.5a1.5 1.5 0 0 1 3 0V11" /><path d="M14 11.5V5.5a1.5 1.5 0 0 1 3 0V13" /><path d="M8 12v-1a1.5 1.5 0 0 0-3 0v3a7 7 0 0 0 7 7h1a6 6 0 0 0 6-6" /></>);
const PeopleIcon = ({ size = 20 }) => svg(size, <><circle cx="9" cy="8" r="3.2" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M16 5.5a3.2 3.2 0 0 1 0 6.2" /><path d="M17.5 20a6.5 6.5 0 0 0-2.2-4.9" /></>);
const CaptionIcon = ({ size = 20 }) => svg(size, <><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M7 13.5a2.5 2.5 0 1 1 0-3" /><path d="M16 13.5a2.5 2.5 0 1 1 0-3" /></>);
const InviteIcon = ({ size = 18 }) => svg(size, <><circle cx="9" cy="8" r="3.2" /><path d="M2.5 19a6.5 6.5 0 0 1 13 0" /><line x1="19" y1="7" x2="19" y2="13" /><line x1="16" y1="10" x2="22" y2="10" /></>);
const PhoneIcon = ({ size = 20 }) => svg(size, <><path d="M4.5 4.5h3.2l1.3 3.6-2 1.4a11 11 0 0 0 5.5 5.5l1.4-2 3.6 1.3v3.2a1.5 1.5 0 0 1-1.7 1.5A15.5 15.5 0 0 1 3 6.2 1.5 1.5 0 0 1 4.5 4.5z" transform="rotate(135 12 12)" /></>);
const CloseIcon = ({ size = 18 }) => svg(size, <><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></>);
const MoreIcon = ({ size = 20 }) => svg(size, <><circle cx="5" cy="12" r="1.4" fill="currentColor" /><circle cx="12" cy="12" r="1.4" fill="currentColor" /><circle cx="19" cy="12" r="1.4" fill="currentColor" /></>);
const LayoutIcon = ({ size = 20 }) => svg(size, <><rect x="3" y="4" width="8" height="7" rx="1.5" /><rect x="13" y="4" width="8" height="7" rx="1.5" /><rect x="3" y="13" width="8" height="7" rx="1.5" /><rect x="13" y="13" width="8" height="7" rx="1.5" /></>);
const PinIcon = ({ size = 16 }) => svg(size, <><path d="M12 16v6" /><path d="M8 4h8l-1 6 3 2H6l3-2-1-6z" /></>);
const FullIcon = ({ size = 17 }) => svg(size, <><path d="M4 9V4h5" /><path d="M20 9V4h-5" /><path d="M4 15v5h5" /><path d="M20 15v5h-5" /></>);
// "退出全屏": 四角箭头朝内(与 FullIcon 特意反相, 一眼区分当前状态)
const FullExitIcon = ({ size = 17 }) => svg(size, <><path d="M9 4v5H4" /><path d="M15 4v5h5" /><path d="M9 20v-5H4" /><path d="M15 20v-5h5" /></>);
const KbdIcon = ({ size = 17 }) => svg(size, <><rect x="2" y="6" width="20" height="12" rx="2" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" /></>);
const PowerIcon = ({ size = 17 }) => svg(size, <><path d="M12 3v9" /><path d="M18.4 6.6a9 9 0 1 1-12.8 0" /></>);
const CaretUpIcon = ({ size = 14 }) => svg(size, <polyline points="5 14 12 8 19 14" />);
const DockIcon = ({ size = 18 }) => svg(size, <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M14 4v16" /><rect x="14" y="4" width="7" height="16" rx="1" fill="currentColor" fillOpacity=".45" stroke="none" /></>);

/* ---------------- 会中 AI 纪要面板(决议/待办, 见 docs §11 4.1) ----------------
   数据来源: gateway 滚动摘要触发器定期调 token-service /internal/summarize 抽取落库。
   本组件只做「读取 + 主持人维护」: 打开时拉一次, 之后每 25s 静默刷新(摘要按转写量
   分批产出, 新决议/待办会陆续出现); 面板关闭即卸载, 定时器随之停止。 */
function NotesPanel({ meetingId, isHost }) {
  const [state, setState] = useState({ loading: true, error: null, ai: null, updating: null });

  const load = useCallback(
    async (silent = false) => {
      if (!meetingId) {
        setState((s) => ({ ...s, loading: false, ai: null, error: null }));
        return;
      }
      if (!silent) setState((s) => ({ ...s, loading: true, error: null }));
      try {
        const ai = await getMeetingAi(meetingId);
        setState((s) => ({ ...s, loading: false, ai, error: null }));
      } catch (e) {
        setState((s) => ({
          ...s,
          loading: false,
          error: e.status === 503 ? "纪要暂不可用（内存模式无此场次或数据库未就绪）" : e.message,
        }));
      }
    },
    [meetingId]
  );

  useEffect(() => {
    load();
    const t = setInterval(() => load(true), 25000);
    return () => clearInterval(t);
  }, [load]);

  const update = useCallback(
    async (kind, itemId, op, status) => {
      setState((s) => ({ ...s, updating: `${kind}:${itemId}`, error: null }));
      try {
        await updateMeetingAiItem(meetingId, kind, itemId, op, status);
        await load(true);
        setState((s) => ({ ...s, updating: null }));
      } catch (e) {
        setState((s) => ({ ...s, updating: null, error: e.message }));
      }
    },
    [meetingId, load]
  );

  if (!meetingId) {
    return (
      <div className="hint">
        还没有本场会议纪要。
        <div>开启顶栏「AI转写」后，AI 会随会议进展自动抽取决议与待办。</div>
      </div>
    );
  }
  if (state.loading && !state.ai) return <div className="hint">纪要加载中…</div>;
  if (state.error && !state.ai) {
    return (
      <div className="hint" style={{ color: "#ff5d5d" }}>
        {state.error}
        <button onClick={() => load()} style={{ display: "block", marginTop: 8 }}>重试</button>
      </div>
    );
  }

  const ai = state.ai;
  const decisions = ai?.decisions ?? [];
  const todos = ai?.todos ?? [];
  const busy = (k, id) => state.updating === `${k}:${id}`;
  const openTodos = todos.filter((t) => t.status !== "done");
  const doneTodos = todos.filter((t) => t.status === "done");

  const row = (kind, it, opts = {}) => (
    <div className={`notes-item${opts.done ? " done" : ""}${busy(kind, it.id) ? " busy" : ""}`} key={it.id}>
      <div className="notes-txt">
        {it.text}
        {it.owner ? <span className="notes-owner">@{it.owner}</span> : null}
      </div>
      <div className="notes-ops">
        {opts.toggle && (
          <button
            className="notes-check"
            title={opts.done ? "标记为未完成" : "标记为已完成"}
            disabled={busy(kind, it.id)}
            onClick={() => update(kind, it.id, "status", opts.done ? "open" : "done")}
          >
            {opts.done ? "✓" : "○"}
          </button>
        )}
        {isHost && (
          <button
            className="notes-del"
            title="删除这条"
            disabled={busy(kind, it.id)}
            onClick={() => update(kind, it.id, "delete")}
          >
            ✕
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="notes">
      {state.error && <div className="hint" style={{ color: "#e5b03d" }}>{state.error}</div>}
      <div className="notes-group">
        <div className="notes-group-h">✅ 已达成决定</div>
        {decisions.length === 0 ? (
          <div className="hint">暂无已抽取的决议。</div>
        ) : (
          decisions.map((d) => row("decisions", d))
        )}
      </div>
      <div className="notes-group">
        <div className="notes-group-h">📌 待办事项</div>
        {todos.length === 0 ? (
          <div className="hint">暂无已抽取的待办。</div>
        ) : (
          <>
            {openTodos.map((t) => row("todos", t, { toggle: true }))}
            {doneTodos.length > 0 && (
              <>
                <div className="notes-done-h">已完成</div>
                {doneTodos.map((t) => row("todos", t, { toggle: true, done: true }))}
              </>
            )}
          </>
        )}
      </div>
      {!isHost && (
        <div className="hint" style={{ marginTop: 12 }}>
          主持人可勾选待办完成或删除条目；非主持人仅可查看。
        </div>
      )}
    </div>
  );
}

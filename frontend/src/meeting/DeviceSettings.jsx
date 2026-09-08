// livikit_meeting - 设备设置面板(Jitsi 式浮层)
// 样式对齐截图: 浮动面板(无遮罩), 顶部"麦克风 / 扬声器"分组,
// 每项: 左侧蓝色竖条(选中) + 对勾(选中) + 设备名; 底部浏览器处理开关(回声消除/降噪/自动增益)。
// 切换麦克风或任一开关由 onMicChange(restartTrack) 重新获取音轨,
// MeetingRoom 同步调用 linkA.replaceTrack() 让 ASR 消费新轨道 PCM。
import React, { useEffect, useRef, useState } from "react";

const DEFAULT_AUDIO = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
};

// 三个浏览器处理开关。勾选态是**请求值**(restartTrack 下发的约束), 右侧徽标是
// getSettings 读回的**实际生效值** —— 两者可以背离: 有的内核会忽略约束, Safari
// 干脆不回报 NS/AGC。只画勾会让用户以为"勾了=AEC 在工作"。
// title 里的取舍说明是给"想关掉开关"的人看的: 默认全开是对的, 关掉的代价要说清楚。
const TOGGLES = [
  {
    key: "echoCancellation",
    label: "回声消除 (AEC)",
    tip: "消除外放被麦克风收回造成的回声。关闭后你的字幕不受影响，但其他参会人会从你这里听到回声。",
  },
  {
    key: "noiseSuppression",
    label: "降噪",
    tip: "压制稳态背景噪声（风扇/空调）。对识别通常有利，但个别内核会连轻声细语一起削弱。",
  },
  {
    key: "autoGainControl",
    label: "自动增益",
    tip: "把音量拉到统一水平。离麦远近不一时更稳定；声纹/音量判据依赖绝对音量时，过强增益可能带来波动。",
  },
];

// 实际生效徽标三态: true 已生效 / false 未生效 / null 浏览器不回报(Safari 的 NS、AGC)
const effBadge = (captureInfo, key) => {
  if (!captureInfo) return null; // 首次采集报告还没回来, 不猜
  const v = captureInfo[key];
  if (v === true) return { cls: "ok", text: "已生效" };
  if (v === false) return { cls: "bad", text: "未生效" };
  return { cls: "na", text: "浏览器未回报" };
};

const micGroupLabel = (i, fallback) => fallback || `麦克风 ${i + 1}`;
const spkGroupLabel = (i, fallback) => fallback || `扬声器 ${i + 1}`;

// 非安全上下文(http://局域网IP)下浏览器根本不暴露 mediaDevices, 此时设备面板无事可做:
// enumerateDevices/getUserMedia 全部不可用, 与其抛 "Cannot read properties of undefined"
// 让人以为是设备坏了, 不如直接说明该怎么访问(HTTPS 或 localhost)。
const SECURE_HINT =
  "当前页面不是安全上下文（http + 局域网 IP），浏览器已禁用设备枚举与麦克风权限。" +
  "请改用 https 访问，或用 SSH 隧道后打开 http://localhost:18080。";

export default function DeviceSettings({
  room,
  audioPub,
  micSettings,
  captureInfo,
  aecSupported,
  onMicChange,
  onSpeakerChange,
  onClose,
  // 功能引导圈住本浮层时置 true: 忽略「点外部就关闭」。引导遮罩虽 pointer-events:none,
  // 但卡片上的「下一步」等按钮仍会冒泡到 document 的 mousedown, 于是每点一次浮层就自己
  // 关掉、目标随之消失, 引导卡片退回居中 —— 圈不住任何东西。
  pinned = false,
}) {
  const [micDevices, setMicDevices] = useState([]);
  const [speakerDevices, setSpeakerDevices] = useState([]);
  const [selMic, setSelMic] = useState("");
  const [selSpeaker, setSelSpeaker] = useState("");
  const [toggles, setToggles] = useState({
    echoCancellation: micSettings?.echoCancellation ?? DEFAULT_AUDIO.echoCancellation,
    noiseSuppression: micSettings?.noiseSuppression ?? DEFAULT_AUDIO.noiseSuppression,
    autoGainControl: micSettings?.autoGainControl ?? DEFAULT_AUDIO.autoGainControl,
  });
  const [err, setErr] = useState("");
  // setSinkId 在 Safari 上不可用, 此时不提供输出设备切换
  const sinkSupported = typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
  // 引导(audio 步)锚点: .dev-popover 是 max-height:70vh + overflow-y:auto, 设备一多
  // 这三个开关就落在折叠线以下。引导按 getBoundingClientRect 量位置, 那时量到的是
  // "被滚动容器裁掉"的矩形 —— 光圈会画在浮层外的空白处, 圈错地方。故进入该步时滚进视野。
  const tourAnchorRef = useRef(null);
  useEffect(() => {
    if (pinned) tourAnchorRef.current?.scrollIntoView({ block: "nearest" });
  }, [pinned]);

  // ---- 枚举设备 + 读取当前选中 ----
  useEffect(() => {
    let alive = true;
    // 先判可用性: 非安全上下文下 mediaDevices 为 undefined, 直接调用会在 try 内抛
    // TypeError, 文案被包成"无法枚举设备: Cannot read properties of undefined"——
    // 看着像 bug, 实则是访问方式问题。故提前 return 并给出可执行的处置。
    if (!navigator.mediaDevices?.enumerateDevices) {
      setMicDevices([]);
      setSpeakerDevices([]);
      setErr(SECURE_HINT);
      return undefined;
    }
    const load = async () => {
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        if (!alive) return;
        const mic = list.filter((d) => d.kind === "audioinput" && d.deviceId);
        const spk = list.filter((d) => d.kind === "audiooutput" && d.deviceId);
        setMicDevices(mic);
        setSpeakerDevices(spk);

        const activeMic =
          room?.getActiveDevice("audioinput") ||
          audioPub?.track?.mediaStreamTrack?.getSettings?.().deviceId ||
          "";
        const activeSpk = room?.getActiveDevice("audiooutput") || "";
        setSelMic((cur) =>
          cur && mic.some((d) => d.deviceId === cur) ? cur : activeMic || mic[0]?.deviceId || ""
        );
        setSelSpeaker((cur) =>
          cur && spk.some((d) => d.deviceId === cur) ? cur : activeSpk || spk[0]?.deviceId || ""
        );
      } catch (e) {
        if (alive) setErr(`无法枚举设备: ${e.message}`);
      }
    };
    load();
    const onDevChange = () => load();
    navigator.mediaDevices?.addEventListener?.("devicechange", onDevChange);
    return () => {
      alive = false;
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDevChange);
    };
  }, [room, audioPub]);

  // 点击外部关闭(挂在 mousedown 阶段, 避免冒泡误触)
  useEffect(() => {
    if (pinned) return undefined; // 引导期间不自动关, 见 props 注释
    const onDoc = (e) => {
      const el = e.target;
      if (el.closest?.(".dev-popover")) return;
      // 也允许再次点击齿轮: 浮层/齿轮都在 .dev-popover 内, 由 stopPropagation 处理
      if (el.closest?.(".dev-gear")) return;
      onClose?.();
    };
    // 用 mousedown: 避免按下时触发, 抬起时浮层已卸载造成的"卡顿"
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [onClose, pinned]);

  // ---- 麦克风选择 / 降噪开关变更: 统一走 restartTrack, 失败回退 ----
  const applyMic = async (settings) => {
    try {
      await onMicChange(settings);
      setErr("");
    } catch (e) {
      setErr(e.message || "切换麦克风失败");
      throw e;
    }
  };

  const changeMic = async (deviceId) => {
    if (!deviceId) return;
    const prev = selMic;
    setSelMic(deviceId);
    try {
      await applyMic({ deviceId, ...toggles });
    } catch {
      setSelMic(prev);
    }
  };

  const changeToggle = async (key, val) => {
    const prev = toggles;
    setToggles((t) => ({ ...t, [key]: val }));
    try {
      await applyMic({ deviceId: selMic || micSettings?.deviceId, ...toggles, [key]: val });
    } catch {
      setToggles(prev);
    }
  };

  const changeSpeaker = async (deviceId) => {
    if (!deviceId) return;
    const prev = selSpeaker;
    setSelSpeaker(deviceId);
    try {
      await onSpeakerChange(deviceId);
      setErr("");
    } catch (e) {
      setSelSpeaker(prev);
      setErr(e.message || "切换扬声器失败");
    }
  };

  return (
    <div className="dev-popover" onMouseDown={(e) => e.stopPropagation()}>
      {err && <div className="dev-err">{err}</div>}

      <GroupHeader icon={<MicIcon />} title="麦克风" />
      <div className="dev-list">
        {micDevices.length === 0 ? (
          <div className="dev-empty">未检测到麦克风</div>
        ) : (
          micDevices.map((d, i) => {
            const isSel = d.deviceId === selMic;
            return (
              <button
                key={d.deviceId}
                type="button"
                className={`dev-item${isSel ? " sel" : ""}`}
                onClick={() => changeMic(d.deviceId)}
                title={d.label || micGroupLabel(i)}
              >
                <span className="dev-check"><CheckIcon /></span>
                <span className="dev-label">{micGroupLabel(i, d.label)}</span>
              </button>
            );
          })
        )}
      </div>

      <div className="dev-divider" />

      <GroupHeader icon={<SpkIcon />} title="扬声器" />
      <div className="dev-list">
        {!sinkSupported ? (
          <div className="dev-empty">当前浏览器不支持切换输出设备（声音走系统默认输出）</div>
        ) : speakerDevices.length === 0 ? (
          <div className="dev-empty">未检测到扬声器</div>
        ) : (
          speakerDevices.map((d, i) => {
            const isSel = d.deviceId === selSpeaker;
            return (
              <button
                key={d.deviceId}
                type="button"
                className={`dev-item${isSel ? " sel" : ""}`}
                onClick={() => changeSpeaker(d.deviceId)}
                title={d.label || spkGroupLabel(i)}
              >
                <span className="dev-check"><CheckIcon /></span>
                <span className="dev-label">{spkGroupLabel(i, d.label)}</span>
              </button>
            );
          })
        )}
      </div>

      <div className="dev-divider" />

      {/* data-tour: 功能引导(audio 步)圈住的是这一整组而非单个开关, 故包一层容器作锚点。
          .dev-popover 不是 flex, 子项本就是块级堆叠, 多包一层不改变布局。 */}
      <div data-tour="dev-audio">
        {TOGGLES.map((t) => {
          // 浏览器根本不认得 AEC 约束时(老内核), 开关勾上也不会生效 —— 与其给一个
          // 拨了没用的勾, 不如明确告知"不支持", 并给出真正有效的建议(换浏览器/戴耳机)
          const unsupported = t.key === "echoCancellation" && aecSupported === false;
          const badge = effBadge(captureInfo, t.key);
          const tip = unsupported
            ? "当前浏览器不支持回声消除（AEC），勾选不会生效。建议改用 Chrome / Edge，或佩戴耳机"
            : t.tip;
          return (
            <button
              key={t.key}
              type="button"
              className="dev-toggle-row"
              title={tip}
              disabled={unsupported}
              onClick={() => changeToggle(t.key, !toggles[t.key])}
            >
              <span className={`dev-cb${toggles[t.key] && !unsupported ? " on" : ""}`}>
                {toggles[t.key] && !unsupported && <CheckIcon size={12} />}
              </span>
              <span className="dev-label">{t.label}</span>
              {badge && !unsupported && (
                <span className={`dev-eff ${badge.cls}`} title={`浏览器实际生效值: ${badge.text}`}>
                  {badge.text}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function GroupHeader({ icon, title }) {
  return (
    <div className="dev-group-head">
      <span className="dev-group-icon">{icon}</span>
      <span>{title}</span>
    </div>
  );
}

/* ---------------- 内联 SVG 图标 ---------------- */
const svg = (size, d) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    {d}
  </svg>
);
const MicIcon = ({ size = 16 }) => svg(size, <><path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" /><path d="M19 10v1a7 7 0 0 1-14 0v-1" /><line x1="12" y1="18" x2="12" y2="22" /></>);
const SpkIcon = ({ size = 16 }) => svg(size, <><path d="M11 5L6 9H2v6h4l5 4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.5 5.5a9 9 0 0 1 0 13" /></>);
const CheckIcon = ({ size = 13 }) => svg(size, <polyline points="5 12 10 17 19 7" />);

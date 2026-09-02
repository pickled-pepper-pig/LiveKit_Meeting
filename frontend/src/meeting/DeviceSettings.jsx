// livikit_meeting - 设备设置面板(Jitsi 式浮层)
// 样式对齐截图: 浮动面板(无遮罩), 顶部"麦克风 / 扬声器"分组,
// 每项: 左侧蓝色竖条(选中) + 对勾(选中) + 设备名; 底部"降噪"勾选行。
// 切换麦克风或降噪开关由 onMicChange(restartTrack) 重新获取音轨,
// MeetingRoom 同步调用 linkA.replaceTrack() 让 ASR 消费新轨道 PCM。
import React, { useEffect, useState } from "react";

const DEFAULT_AUDIO = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
};

const micGroupLabel = (i, fallback) => fallback || `麦克风 ${i + 1}`;
const spkGroupLabel = (i, fallback) => fallback || `扬声器 ${i + 1}`;

export default function DeviceSettings({
  room,
  audioPub,
  micSettings,
  onMicChange,
  onSpeakerChange,
  onClose,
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

  // ---- 枚举设备 + 读取当前选中 ----
  useEffect(() => {
    let alive = true;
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
  }, [onClose]);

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

      <button
        type="button"
        className="dev-toggle-row"
        onClick={() => changeToggle("noiseSuppression", !toggles.noiseSuppression)}
      >
        <span className={`dev-cb${toggles.noiseSuppression ? " on" : ""}`}>
          {toggles.noiseSuppression && <CheckIcon size={12} />}
        </span>
        <span className="dev-label">降噪</span>
      </button>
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

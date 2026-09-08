// ASR 服务协议适配层: backend/asr-service (从 jitsi/silan-asr-service 迁移)
//
// 契约(JSON over 原生 WebSocket, 默认 ws://localhost:18891):
//   发 {action:"start_session", room, participant, speaker_name, asr_model, spk_mode?, diar_epoch?}
//     -> {session_started:true, session_id}
//     spk_mode: "self"(默认) | "diarize"(单采集端多人分离, asr-service 侧会议内聚类)
//     diar_epoch: 场次代号(见 asrSessionManager 的 _roomEpoch)。说话人注册表在
//                 asr-service 侧按 (room, diar_epoch) 归并 —— 只按房间名会把历次会议
//                 并进同一册, 新一场第一句就命中旧质心(2026-09-04 全场"说话人1"事故)
//   发 {action:"audio_chunk", audio: base64(pcm_s16le 16k mono)}
//     -> {text} partial / {processing:true} SenseVoice识别中
//     -> {segments:[{text,start,end,spk_sim_self?,spk_label?,spk_overlap?}]} final
//        spk_sim_self: 声纹观测值, 仅 asr-service SPK_ENABLED=true 且历史样本足够时才有
//   发 {action:"end_session"} -> {transcript, segments:[...]}
//
// asr_model: "paraformer-zh-streaming"(本地流式) | "SenseVoiceSmall"(SiLAN API)
// 本模块只做"协议编解码 + 连接建立", 状态机/重连在 participantAsrSession.js。
import { WebSocket } from "ws";

export function createAsrAdapter({ url, onMessage, onOpen, onClose, onError }) {
  let ws = null;
  let closedByUs = false;

  ws = new WebSocket(url);
  ws.on("open", () => onOpen?.());
  ws.on("message", (buf) => {
    let data;
    try {
      data = JSON.parse(buf.toString("utf8"));
    } catch {
      return;
    }
    onMessage?.(data);
  });
  ws.on("error", (err) => onError?.(err));
  ws.on("close", (code) => {
    if (!closedByUs) onClose?.(code);
  });

  const send = (obj) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };

  return {
    startSession({ room, participant, speakerName, asrModel, spkMode, diarEpoch }) {
      send({
        action: "start_session", room, participant,
        speaker_name: speakerName, asr_model: asrModel,
        ...(spkMode ? { spk_mode: spkMode } : null),
        ...(diarEpoch ? { diar_epoch: diarEpoch } : null),
      });
    },
    sendAudio(base64) {
      send({ action: "audio_chunk", audio: base64 });
    },
    endSession() {
      send({ action: "end_session" });
    },
    close() {
      closedByUs = true;
      try {
        ws?.close();
      } catch {}
    },
  };
}

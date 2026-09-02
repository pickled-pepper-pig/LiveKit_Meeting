// ASR 服务协议适配层: backend/asr-service (从 jitsi/silan-asr-service 迁移)
//
// 契约(JSON over 原生 WebSocket, 默认 ws://localhost:7891):
//   发 {action:"start_session", room, participant, speaker_name, asr_model}
//     -> {session_started:true, session_id}
//   发 {action:"audio_chunk", audio: base64(pcm_s16le 16k mono)}
//     -> {text} partial(累积全文) / {processing:true} SenseVoice识别中
//     -> {segments:[{text,start,end}]} final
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
    startSession({ room, participant, speakerName, asrModel }) {
      send({ action: "start_session", room, participant, speaker_name: speakerName, asr_model: asrModel });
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

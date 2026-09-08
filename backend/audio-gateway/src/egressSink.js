import { WebSocketServer } from "ws";

// livikit_meeting Phase 0 - 链路B: LiveKit Track Egress 接收端
//
// LiveKit 官方 Track Egress 可将单独 audio track 以 raw PCM (pcm_s16le)
// 实时 WebSocket 推送到自建服务器。
// -- 文档: https://docs.livekit.io/transport/media/ingress-egress/egress/track.md
//
// 链路B约定:
//   egress 通过 websocket_url 的 query 参数标识来源, 例如:
//     ws://gateway:18882/ws/egress?room=<room>&participant=<identity>&track=<trackID>
//   egress 会发送 二进制帧(PCM) 与 文本帧({muted:true/false} 等事件)。
//
// 本模块把收到的 PCM 归一为 audio-gateway 的 per-participant 处理,
// 复用 feedParticipant 产出真实验证两链路的 transcript。

export function attachEgressSink(wss, { feedParticipant, linkStats, activeLinks }) {
  const connections = new Map(); // url -> {room, participant, track}

  const server = new WebSocketServer({
    noServer: true,
  });

  server.on("connection", (ws, req) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const room = url.searchParams.get("room") || "room-0";
    const participant = url.searchParams.get("participant") || "anon";
    const track = url.searchParams.get("track") || `TR_${Date.now()}`;
    connections.set(ws, { room, participant, track });
    activeLinks.B.add(ws);
    console.log(`[egress-sink(链路B)] connected: room=${room} participant=${participant} track=${track}`);

    // 必须挂 error 监听器: ws 的协议错误(畸形帧/非法 opcode)emit 成 socket 的 "error",
    // 无监听器时 EventEmitter 会抛成 uncaught exception => **整个 gateway 进程退出**。
    // terminate() 会接着触发下面的 close, 所以 activeLinks.B / connections 仍能正常清理。
    ws.on("error", (err) => {
      console.error(
        `[egress-sink(链路B)] 连接异常, 断开该对端(不影响其他会议) room=${room} ` +
          `code=${err?.code ?? err?.constructor?.name}: ${err?.message ?? err}`
      );
      try { ws.terminate(); } catch { /* 已断开: 正是要的效果 */ }
    });

    // 文本帧: {muted:true} 等 (仅记录, 不参与 ASR 分段)
    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        const meta = connections.get(ws);
        try {
          const txt = JSON.parse(data.toString());
          if (txt.muted !== undefined) {
            console.log(`[egress-sink] ${meta.participant} muted=${txt.muted}`);
          }
        } catch {}
        return;
      }
      // 二进制帧: PCM pcm_s16le 48k mono
      const meta = connections.get(ws);
      feedParticipant({
        link: "B",
        room: meta.room,
        participant: meta.participant,
        track: meta.track,
        sampleRate: 48000,
        channels: 1,
        bytesPerSample: 2,
      }, data);
    });

    ws.on("close", () => {
      activeLinks.B.delete(ws);
      connections.delete(ws);
    });
  });

  return server;
}

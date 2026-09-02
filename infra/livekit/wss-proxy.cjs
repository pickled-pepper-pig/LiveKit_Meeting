// livikit_meeting - 轻量 WSS -> WS 转发代理 (Phase 0 跨设备验证用)
// 背景: LiveKit v1.9 主服务器不支持原生 TLS; https 页面连 ws:// 会被浏览器拦截(混合内容)。
//       本代理在宿主机用 mkcert 证书对外提供 wss, 转发到 LiveKit 的明文 ws。
// 依赖 ws 模块(与 audio-gateway 共用), 运行:
//   NODE_PATH=/Users/apple/Projects/silan/meeting/livikit_meeting/backend/audio-gateway/node_modules \
//     node infra/livekit/wss-proxy.cjs
// 对外: wss://<宿主机IP>:7443  ->  ws://127.0.0.1:7880 (LiveKit)
// 证书: infra/livekit/certs (mkcert 生成, 客户端设备需信任同一 CA)
const { createServer } = require("node:https");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { WebSocketServer, WebSocket } = require("ws");

const PORT = Number(process.env.WSS_PROXY_PORT ?? 7443);
const LIVEKIT_WS = process.env.LIVEKIT_WS ?? "ws://127.0.0.1:7880";
const CERT_DIR = path.join(__dirname, "certs");

const server = createServer({
  key: readFileSync(path.join(CERT_DIR, "key.pem")),
  cert: readFileSync(path.join(CERT_DIR, "cert.pem")),
});

const wss = new WebSocketServer({ server });

wss.on("connection", (client, req) => {
  // 与 LiveKit 建立上行连接; 必须带上客户端请求的原始路径(如 /rtc/v1),
  // 否则 LiveKit 在根路径不响应 WebSocket 升级。透传 Host/Origin 让校验正常。
  // 注意: 非浏览器客户端(如 Node/curl)可能不带 Origin, 缺失时不能设 undefined, 否则进程崩溃。
  const headers = {};
  if (req.headers.host) headers.Host = req.headers.host;
  if (req.headers.origin) headers.Origin = req.headers.origin;
  const upstream = new WebSocket(LIVEKIT_WS + (req.url ?? ""), { headers });
  let closed = false;
  const closeBoth = () => {
    if (closed) return;
    closed = true;
    try { client.close(); } catch {}
    try { upstream.close(); } catch {}
  };
  client.on("message", (d) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(d); });
  client.on("close", closeBoth);
  client.on("error", closeBoth);
  upstream.on("message", (d) => { if (client.readyState === WebSocket.OPEN) client.send(d); });
  upstream.on("close", closeBoth);
  upstream.on("error", closeBoth);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[wss-proxy] wss://0.0.0.0:${PORT} -> ${LIVEKIT_WS}`);
});

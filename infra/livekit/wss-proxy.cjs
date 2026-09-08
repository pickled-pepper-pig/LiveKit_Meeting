// livikit_meeting - 轻量 WSS -> WS 转发代理 (Phase 0 跨设备验证用)
// 背景: LiveKit v1.9 主服务器不支持原生 TLS; https 页面连 ws:// 会被浏览器拦截(混合内容)。
//       本代理在宿主机用 mkcert 证书对外提供 wss, 转发到 LiveKit 的明文 ws。
// 依赖 ws 模块(与 audio-gateway 共用), 运行:
//   NODE_PATH=/Users/apple/Projects/silan/meeting/livikit_meeting/backend/audio-gateway/node_modules \
//     node infra/livekit/wss-proxy.cjs
// 对外: wss://<宿主机IP>:18443  ->  ws://127.0.0.1:18880 (LiveKit)
// 证书: infra/livekit/certs (mkcert 生成, 客户端设备需信任同一 CA)
const { createServer } = require("node:https");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { WebSocketServer, WebSocket } = require("ws");
// 共享优雅关闭工具是 ESM; 本文件是 CJS。shutdown.mjs 无依赖、无顶层 await,
// 可被 require(esm) 同步加载(Node >= 20.19 / 22.12 默认支持)。
const { installShutdown, runSteps } = require("../../shared/shutdown.mjs");

const PORT = Number(process.env.WSS_PROXY_PORT ?? 18443);
const LIVEKIT_WS = process.env.LIVEKIT_WS ?? "ws://127.0.0.1:18880";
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

// 优雅关闭: 先停监听, 再给所有客户端发关闭帧(1001 going away)。
// 客户端 livekit-client 收到 1001 会走重连逻辑, 比 TCP 被硬断更快恢复。
// 注意 close() 的回调要等最后一个连接结束才触发, 所以先发起 close()(它本身立即返回,
// 只是停止监听), 断开全部客户端之后再等它 —— 反序会卡死在第一步。
installShutdown("wss-proxy", async () => {
  let listening;
  await runSteps([
    [
      "https listen",
      () => {
        server.closeIdleConnections?.();
        listening = new Promise((r) => server.close(r));
      },
    ],
    ["ws clients", () => { for (const c of wss.clients) c.close(1001, "server shutting down"); }],
    ["ws server", () => new Promise((r) => wss.close(r))],
    ["https server", () => listening],
  ]);
});

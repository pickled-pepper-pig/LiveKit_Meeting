#!/usr/bin/env node
// 宿主机侧 LLM CONNECT 代理。
//
// 用途: 某些内网 LLM 网关对"非宿主机来源"的 TLS 连接做 SNI 级重置 —— 容器到
//       slapi.silan.com.cn 的 TCP 能建立、TLS 握手被断, 而宿主机直连正常。
//       本代理跑在宿主机上, 容器把 LLM 出站指过来(token-service 的 LLM_PROXY_URL),
//       由宿主机代为拨号, 握手即走宿主机路径; TLS 仍端到端, 代理不碰内容。
//
// 安全: 只监听 127.0.0.1; 默认只放行 slapi.silan.com.cn:443, 防被当成开放代理。
//
// 用法:
//   node infra/app/llm-proxy.mjs                 # 默认 18899, 只放行 slapi:443
//   node infra/app/llm-proxy.mjs --port 18899 --allow host1:port1,host2:port2
import { createServer } from "node:http";
import { connect } from "node:net";

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = Number(argValue("--port", "18899"));
const ALLOW = argValue("--allow", "slapi.silan.com.cn:443")
  .split(",").map((s) => s.trim()).filter(Boolean);

function allowed(host, port) {
  return ALLOW.some((rule) => rule === `${host}:${port}` || rule === host);
}

const server = createServer();

// CONNECT 请求在 http server 上以 'connect' 事件给出, 拿到的是裸 socket
server.on("connect", (req, clientSocket, head) => {
  const [host, portStr] = req.url.split(":");
  const port = Number(portStr) || 443;
  if (!allowed(host, port)) {
    clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    console.warn(`[llm-proxy] 拒绝非白名单目标 ${host}:${port}`);
    return;
  }
  const upstream = connect({ host, port }, () => {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
    console.log(`[llm-proxy] tunnel ${host}:${port}`);
  });
  upstream.on("error", (e) => {
    clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n${e.message}\r\n`);
  });
  clientSocket.on("error", () => upstream.destroy());
  upstream.on("close", () => clientSocket.destroy());
  clientSocket.on("close", () => upstream.destroy());
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[llm-proxy] http://127.0.0.1:${PORT} allow=${ALLOW.join(",")}`);
});

function shutdown() {
  console.log("[llm-proxy] shutting down");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

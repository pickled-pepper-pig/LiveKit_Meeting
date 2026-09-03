import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";

// dev proxy 访问 gateway(:7882) 需要内部 token。Vite 的 .env 只注入 import.meta.env,
// 不会进 process.env, 故在此显式读仓库根 .env(INTERNAL_TOKEN 等跨服务配置)。
if (!process.env.INTERNAL_TOKEN) {
  const envFile = new URL("../.env", import.meta.url);
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  }
}
const GW_HEADERS = process.env.INTERNAL_TOKEN
  ? { "x-internal-token": process.env.INTERNAL_TOKEN }
  : undefined;

// Phase 0: 开发时代理后端 API / WS
// HTTPS: mkcert 本地证书, 使局域网 IP 访问也属于安全上下文(否则浏览器拒绝 getUserMedia)
// 重新生成: cd frontend && mkcert -key-file certs/key.pem -cert-file certs/cert.pem localhost 127.0.0.1 <本机IP>
export default defineConfig({
  plugins: [react()],
  build: {
    // 禁止把资源内联成 data: URL(如 AudioWorklet 的 pcm-capture-processor.js)。
    // Chrome 的 audioWorklet.addModule() 要求同源 http(s) URL, data: URL 会被拒绝。
    assetsInlineLimit: 0,
  },
  server: {
    host: true,
    port: 5173,
    https: {
      key: fs.readFileSync("certs/key.pem"),
      cert: fs.readFileSync("certs/cert.pem"),
    },
    proxy: {
      "/api/token": {
        target: "http://localhost:7890",
        changeOrigin: true,
      },
      // 问答/转写历史/会议状态等均走 token-service
      "/api/": {
        target: "http://localhost:7890",
        changeOrigin: true,
      },
      "/ws/audio": {
        target: "ws://localhost:7882",
        ws: true,
        changeOrigin: true,
        // gateway 已启用内部鉴权; token 只在 dev server 与 gateway 之间流转, 不进浏览器
        headers: GW_HEADERS,
      },
      "/health": {
        target: "http://localhost:7882",
        changeOrigin: true,
        headers: GW_HEADERS,
      },
      "/stats": {
        target: "http://localhost:7882",
        changeOrigin: true,
        headers: GW_HEADERS,
      },
    },
  },
});

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";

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
      },
      "/health": {
        target: "http://localhost:7882",
        changeOrigin: true,
      },
      "/stats": {
        target: "http://localhost:7882",
        changeOrigin: true,
      },
    },
  },
});

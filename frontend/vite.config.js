import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";

// dev proxy 访问 gateway(:18882) 需要内部 token。Vite 的 .env 只注入 import.meta.env,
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
//
// 证书缺失时退化为 http dev server, 而不是让配置加载抛错。必须这么写的原因是:
// 本文件在 `vite build` 时同样会被加载, 若无条件 readFileSync 一个 gitignore 的证书,
// clean checkout / 容器里的 `npm run build` 会直接失败 —— 而 build 根本不用 TLS。
const CERT_KEY = new URL("certs/key.pem", import.meta.url);
const CERT_PEM = new URL("certs/cert.pem", import.meta.url);
const HAS_CERT = fs.existsSync(CERT_KEY) && fs.existsSync(CERT_PEM);
if (!HAS_CERT) {
  console.warn(
    "[vite] 未找到 certs/key.pem|cert.pem, dev server 以 http 启动。" +
      " 局域网 IP 访问会因非安全上下文而拿不到麦克风, 生成方式见上方注释。"
  );
}

export default defineConfig({
  plugins: [react()],
  build: {
    // 禁止把资源内联成 data: URL(如 AudioWorklet 的 pcm-capture-processor.js)。
    // Chrome 的 audioWorklet.addModule() 要求同源 http(s) URL, data: URL 会被拒绝。
    assetsInlineLimit: 0,
  },
  server: {
    host: true,
    port: 18173,
    // 证书存在才构造 https: 见上方 HAS_CERT 注释
    https: HAS_CERT ? { key: fs.readFileSync(CERT_KEY), cert: fs.readFileSync(CERT_PEM) } : undefined,
    proxy: {
      "/api/token": {
        target: "http://localhost:18890",
        changeOrigin: true,
      },
      // 问答/转写历史/会议状态等均走 token-service
      "/api/": {
        target: "http://localhost:18890",
        changeOrigin: true,
      },
      "/ws/audio": {
        target: "ws://localhost:18882",
        ws: true,
        changeOrigin: true,
        // gateway 已启用内部鉴权; token 只在 dev server 与 gateway 之间流转, 不进浏览器
        headers: GW_HEADERS,
      },
      "/health": {
        target: "http://localhost:18882",
        changeOrigin: true,
        headers: GW_HEADERS,
      },
      "/stats": {
        target: "http://localhost:18882",
        changeOrigin: true,
        headers: GW_HEADERS,
      },
    },
  },
});

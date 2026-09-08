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

// LiveKit 明文信令地址(dev 代理目标)。
const LIVEKIT_HTTP = "http://localhost:18880";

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
        // serverUrl 改写为同源(与 plain-frontend 同一机制): token-service 返回的
        // ws://localhost:18880 里的 localhost 是**浏览器自己的机器** —— 本机开发时
        // 恰好也是这台机器所以看不出来，局域网第二台设备拿它会去连自己的 18880，
        // 症状是"页面卡在入会、房间里看不见对方"，而服务端日志里那个人根本没入会。
        // 改成同源后信令走下面的 /rtc 代理，用什么 host 访问页面就连什么 host。
        // scheme 跟 dev server 自身走: https 页面配 ws:// 是混合内容，会被浏览器拦。
        // selfHandleResponse 必须开: 否则 http-proxy 已自动把上游响应写给客户端,
        // 我们在 proxyRes 里再 writeHead 会 ERR_HTTP_HEADERS_SENT 直接击穿 dev server。
        selfHandleResponse: true,
        configure(proxy) {
          proxy.on("error", (err, _req, res) => {
            // token-service 未启动等: selfHandleResponse 下没人兜底就会挂住请求
            if (res && !res.headersSent) {
              res.writeHead(502, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "dev proxy: " + err.message }));
            }
          });
          proxy.on("proxyRes", (proxyRes, req, res) => {
            let body = "";
            proxyRes.on("data", (c) => (body += c));
            proxyRes.on("end", () => {
              if (proxyRes.statusCode === 200) {
                try {
                  const obj = JSON.parse(body);
                  const host = req.headers.host || "localhost:18173";
                  obj.serverUrl = `${HAS_CERT ? "wss" : "ws"}://${host}`;
                  body = JSON.stringify(obj);
                } catch {}
              }
              const { "transfer-encoding": _te, ...fwdHeaders } = proxyRes.headers;
              res.writeHead(proxyRes.statusCode, {
                // body 已被我们整体缓冲并可能改写, 上游若是 chunked 编码须去掉,
                // 否则与下面的 content-length 冲突(须解构剔除, 置 undefined 会报
                // ERR_HTTP_INVALID_HEADER_VALUE)
                ...fwdHeaders,
                "content-length": Buffer.byteLength(body),
              });
              res.end(body);
            });
          });
        },
      },
      // LiveKit PSRPC 信令(POST fetch)与 WS 升级都走 /rtc* -> 18880。
      // 缺了它, 同源 serverUrl 只能得到 vite 的 SPA 兜底 404 —— 入会静默失败。
      "/rtc": {
        target: LIVEKIT_HTTP,
        ws: true,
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

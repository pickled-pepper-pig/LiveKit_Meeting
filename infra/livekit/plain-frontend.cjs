// livekit_meeting - 免 CA 跨设备验证用纯 HTTP 前端服务 (配合 SSH 隧道)
// 背景: 第二台设备(尤其 Windows)给每个用户装 CA 不可行; 且浏览器只对 localhost 放行麦克风
//       (安全上下文), http://IP 会拒绝 getUserMedia。
// 方案: 第二台设备用 SSH 端口转发把本机 localhost:<port> 指到这台 Mac 的该服务,
//       浏览器打开 http://localhost:<port> -> 天然安全上下文, 全程免 CA。
// 本服务职责(全部走单端口同源):
//   1) 静态托管 frontend/dist
//   2) /api/*    -> 代理到 token-service(18890); 并把返回的 serverUrl 改写为
//                  浏览器实际访问的同源地址(避免浏览器直连 LiveKit IP 被
//                  Chrome PNA/网络策略拦截 -> "could not establish signal connection: Failed to fetch")
//   3) /rtc*     -> HTTP(PSRPC fetch 信令)与 WebSocket 升级 都转发到 LiveKit(18880),
//                  使信令与页面同源, 远端设备只需一条隧道
//   4) /ws/audio -> WebSocket 转发到 audio-gateway(18882), 支撑链路A PCM 直推 + 字幕订阅
// 运行:
//   NODE_PATH=/Users/apple/Projects/silan/meeting/livekit_meeting/backend/audio-gateway/node_modules \
//     node infra/livekit/plain-frontend.cjs
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { WebSocketServer, WebSocket } = require("ws");
// 共享优雅关闭工具是 ESM; 本文件是 CJS。shutdown.mjs 无依赖、无顶层 await,
// 可被 require(esm) 同步加载(Node >= 20.19 / 22.12 默认支持)。
const { installShutdown, runSteps } = require("../../shared/shutdown.mjs");

const PORT = Number(process.env.PLAIN_FRONTEND_PORT ?? 18080);
const DIST = path.join(__dirname, "..", "..", "frontend", "dist");

// 加载仓库根 .env(跨服务共享配置 INTERNAL_TOKEN)
(function loadDotenv() {
  const f = path.join(__dirname, "..", "..", ".env");
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
})();

const TOKEN_API = process.env.TOKEN_API ?? "http://localhost:18890";
const GATEWAY_WS = process.env.GATEWAY_WS ?? "ws://localhost:18882";
// gateway(:18882) 已启用内部共享密钥鉴权; WS 握手无法自定义 header, 只能以 query 透传。
const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN ?? "").trim();

const LIVEKIT_HTTP = process.env.LIVEKIT_HTTP ?? "http://127.0.0.1:18880";
// WS 升级走裸 TCP 管道, 需要 host/port 而非完整 URL, 故从 LIVEKIT_HTTP 解析而不是
// 再引入一个可能与之矛盾的变量。端口优先取 URL 里显式写的, 缺省回退 LIVEKIT_PORT。
const LIVEKIT_ORIGIN = new URL(LIVEKIT_HTTP);
const LIVEKIT_HOST = LIVEKIT_ORIGIN.hostname;
const LIVEKIT_PORT = Number(
  LIVEKIT_ORIGIN.port || process.env.LIVEKIT_PORT || 18880
);

/**
 * 打到上游的出站请求**一律不复用连接**。
 *
 * Node 的 http.globalAgent 自 v19 起默认 keepAlive: true，所以本代理发给 token-service
 * 的请求会落在一个连接池里 —— 而 /api 这一段恰好同时承载普通 JSON 与**问答的 SSE 长流**。
 * 2026-11-03 在现网抓到实锤: 一条跑完 19KB 流式回答的池化连接闲置 3 秒后被复用，
 * token-service 立刻对那条连接上的**下一个无辜请求**回了 47 字节的
 * `HTTP/1.1 400 Bad Request`(零 body) 并关闭连接 —— 同一个 GET、同样的头、同样的大 Cookie，
 * 在同一个窗口里另外两次都是 200。即"字节无毒，是那条连接的状态有毒": 上一轮流式/中断把
 * 服务端的读位置与客户端错开，下一个请求就成了替罪羊。
 * 症状是界面偶现一句毫无信息量的「HTTP 400」(前端取 data.error 取不到东西)，重试即好，
 * 因此极难从代码层面归因。
 *
 * 关复用的代价只是同机容器间多一次 TCP 握手(微秒级)，换来整类错位问题不再可能发生。
 * 注意 nginx(:10010) -> 本服务那一段带 Connection: close 本就不复用，无需处理。
 */
const NO_REUSE = new http.Agent({ keepAlive: false });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "application/octet-stream",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

const server = http.createServer((req, res) => {
  const urlPath = req.url.split("?")[0];

  // 本进程是浏览器直连的第一跳, 转发给 token-service 时必须补 XFF,
  // 否则 token-service 只能看到 127.0.0.1 —— 审计日志里的 Ip 列会全部退化成代理地址。
  // 前面若已有可信代理(当前部署没有), 追加到既有链尾而不是覆盖。
  const peerIp = req.socket.remoteAddress ?? "";
  const incomingXff = req.headers["x-forwarded-for"];
  const forwardedFor =
    typeof incomingXff === "string" && incomingXff.trim()
      ? `${incomingXff.trim()}, ${peerIp}`
      : peerIp;

  // 1) API 代理 -> token-service
  //    /api/token 额外把响应里的 serverUrl 改写为同源地址(浏览器用什么 host 访问, 就用什么 host 连信令)
  if (urlPath.startsWith("/api/")) {
    const apiTarget = new URL(TOKEN_API);
    let upstreamRes = null; // 上游响应(流式时要在浏览器断开后显式销毁)
    const proxyReq = http.request(
      TOKEN_API + req.url,
      {
        method: req.method,
        agent: NO_REUSE,
        headers: {
          ...req.headers,
          host: apiTarget.host,
          "x-livekit-insecure": "1",
          "x-forwarded-for": forwardedFor,
        },
      },
      (proxyRes) => {
        upstreamRes = proxyRes;
        const isToken = urlPath === "/api/token";
        if (!isToken) {
          res.writeHead(proxyRes.statusCode, { ...proxyRes.headers, "Access-Control-Allow-Origin": "*" });
          proxyRes.pipe(res);
          return;
        }
        let body = "";
        proxyRes.on("data", (c) => (body += c));
        proxyRes.on("end", () => {
          try {
            const obj = JSON.parse(body);
            const host = req.headers.host || `localhost:${PORT}`;
            // 同源信令: livekit-client 会把 ws(s)->http(s) 走 /rtc* 代理。
            // scheme 跟随客户端请求: 本地 http 部署仍是 ws://(行为不变);
            // 生产前面挂 Caddy/nginx 反代 https 后, 若仍回明文 ws://, 浏览器会以
            // 混合内容拦掉信令(https 页面连明文 WS)。反代是 TLS 终结者, 本进程
            // socket 并不加密, 只能靠 X-Forwarded-Proto 判断 —— 取第一个
            // (多级代理时那是离客户端最近的一层)。
            const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim();
            obj.serverUrl = `${proto === "https" ? "wss" : "ws"}://${host}`;
            body = JSON.stringify(obj);
          } catch {}
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Content-Length": Buffer.byteLength(body),
          });
          res.end(body);
        });
      }
    );
    proxyReq.on("error", () => {
      // 已经开始往浏览器吐了就没有"改写状态码"的余地; 且客户端断开时这里收到的是
      // 下面主动 destroy 触发的错误, 不该再写任何东西。
      if (res.headersSent) return;
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("bad gateway");
    });
    req.pipe(proxyReq);
    // 浏览器侧断开(切页/刷新/AbortController)时必须主动拆掉上游: pipe 只搬运数据、
    // 不传播中断, 否则 token-service 会对着一条没人读的连接持续产出(问答 SSE 正是如此),
    // 而这正是上面那条池化连接被打脏的来路。
    res.on("close", () => {
      if (res.writableEnded) return;
      proxyReq.destroy();
      upstreamRes?.destroy();
    });
    return;
  }

  // 2) LiveKit PSRPC 信令代理: POST /rtc... (fetch 信令) -> 18880
  //    livekit-client v2 默认 fetch(PSRPC) 建信令, 必须与页面同源以避开 PNA/CORS
  if (urlPath.startsWith("/rtc")) {
    const target = new URL(LIVEKIT_HTTP);
    const proxyReq = http.request(
      LIVEKIT_HTTP + req.url,
      {
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on("error", (e) => {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("bad gateway: " + e.message);
    });
    req.pipe(proxyReq);
    return;
  }

  // 3) 静态托管 dist (SPA fallback 到 index.html)
  //    缓存策略: index.html 不缓存(每次校验), 带 hash 的 assets 长缓存.
  //    否则重新构建后浏览器启发式缓存旧 index.html -> 引用已被删除的旧 hash 产物 -> 界面停留在旧版
  let p = path.join(DIST, urlPath === "/" ? "index.html" : urlPath);
  try {
    if (!fs.statSync(p).isFile()) p = path.join(DIST, "index.html");
  } catch {
    p = path.join(DIST, "index.html");
  }
  const headers = { "Content-Type": MIME[path.extname(p)] || "application/octet-stream" };
  if (p.startsWith(path.join(DIST, "assets"))) {
    headers["Cache-Control"] = "public, max-age=31536000, immutable";
  } else {
    headers["Cache-Control"] = "no-cache";
  }
  res.writeHead(200, headers);
  fs.createReadStream(p).pipe(res);
});

// 4) WebSocket 升级分发: /ws/audio -> gateway; /rtc* -> LiveKit(原始 TCP 管道, 保留握手)
const wss = new WebSocketServer({ noServer: true });

// /rtc 走的是裸 TCP 双向管道, 不经 ws 库 => 无法从 wss.clients 拿到, 只能自行记账
// 以便优雅关闭时统一销毁(否则 server.close() 后进程仍被这条连接挂住)。
const rawPipes = new Set();

server.on("upgrade", (req, socket, head) => {
  const urlPath = req.url.split("?")[0];

  if (urlPath === "/ws/audio") {
    wss.handleUpgrade(req, socket, head, (client) => handleAudioClient(client, req));
    return;
  }

  if (urlPath.startsWith("/rtc")) {
    // 信令 WS(客户端回退路径/RTC over TCP 场景): 重建升级请求原样透传到 LiveKit
    rawPipes.add(socket);
    // 目标主机从 LIVEKIT_HTTP 取, 不能写死 127.0.0.1: 宿主机上两者恰好等价,
    // 而本服务容器化后 LiveKit 在宿主机(host.docker.internal)，写死等于连自己 ->
    // 信令 WS 全部连不上，页面表现为"正在连接"卡死，而 /api 一切正常、很难联想到这里。
    const upstream = net.connect(LIVEKIT_PORT, LIVEKIT_HOST, () => {
      const headerLines = Object.entries(req.headers)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
        .join("\r\n");
      upstream.write(`GET ${req.url} HTTP/1.1\r\n${headerLines}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    rawPipes.add(upstream);
    const die = () => {
      rawPipes.delete(socket);
      rawPipes.delete(upstream);
      socket.destroy();
      upstream.destroy();
    };
    upstream.on("error", die);
    socket.on("error", die);
    socket.on("close", () => { rawPipes.delete(upstream); upstream.destroy(); });
    upstream.on("close", () => { rawPipes.delete(socket); socket.destroy(); });
    return;
  }

  socket.destroy();
});

function handleAudioClient(client, req) {
  console.log(`[pf] /ws/audio connect: ${req.url}`);
  const q = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
  // 内部 token 由本代理注入(浏览器不持有、也无法伪造出直连权限)
  const authSep = q.includes("?") ? "&" : "?";
  const auth = INTERNAL_TOKEN ? `${authSep}internal_token=${encodeURIComponent(INTERNAL_TOKEN)}` : "";
  const upstream = new WebSocket(GATEWAY_WS + "/ws/audio" + q + auth);
  let closed = false;
  // 修复竞态: upstream 未就绪前客户端(链路A)可能已发送注册帧/PCM,
  // 若此时直接丢弃会导致 gateway 永远收不到 identity 注册。
  // 缓存里必须连同帧类型一起存 —— 见下面 client "message" 的注释。
  const pending = []; // { data, isBinary }
  const closeBoth = () => {
    if (closed) return;
    closed = true;
    try { client.close(); } catch {}
    try { upstream.close(); } catch {}
  };
  // 客户端 -> 网关也必须保留帧类型(与下面网关 -> 客户端是同一个坑, 之前只修了那一边):
  // ws 的 message 回调给的是 Buffer, 转发时不带 {binary: isBinary} 会一律发成**二进制帧**,
  // 而网关正是用 !isBinary 区分"JSON 帧(注册帧 / 控制帧)"与"256 字节头 + PCM"。
  // 后果: 链路A 的 {type:"set_model"} / {type:"set_voiceprint"} 控制帧被当成 PCM 丢弃
  //       -> 会议内切识别模型、开声纹识别全部毫无反应(直连网关却正常, 极难从日志发现)。
  client.on("message", (d, isBinary) => {
    if (upstream.readyState === WebSocket.OPEN) upstream.send(d, { binary: isBinary });
    else pending.push({ data: d, isBinary }); // upstream 连接中先缓存, open 后统一 flush
  });
  client.on("close", () => {
    console.log(`[pf] client close: ${req.url}`);
    closeBoth(); // 必须关闭 upstream, 否则 gateway 侧残留僵尸订阅/计数
  });
  client.on("error", closeBoth);
  upstream.on("open", () => {
    console.log(`[pf] upstream open: ${req.url}`);
    for (const { data, isBinary } of pending) upstream.send(data, { binary: isBinary });
    pending.length = 0;
  });
  // 关键: 转发时必须保留帧类型(isBinary)。ws 库 message 回调默认给 Buffer,
  // 若直接 client.send(Buffer) 会转成二进制帧, 浏览器端 evt.data 变成 Blob,
  // JSON.parse(Blob) 失败 -> 字幕订阅永久收不到(命令行测试却正常, 因为 Node 里 Buffer 可隐式转字符串)。
  upstream.on("message", (d, isBinary) => { if (client.readyState === WebSocket.OPEN) client.send(d, { binary: isBinary }); });
  upstream.on("close", closeBoth);
  upstream.on("error", closeBoth);
}

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[plain-frontend] http://0.0.0.0:${PORT} (dist=${DIST})`);
  console.log(`  /api/*    -> ${TOKEN_API} (token 的 serverUrl 改写为同源)`);
  console.log(`  /rtc*     -> ${LIVEKIT_HTTP} (LiveKit 信令: PSRPC fetch + WS 升级)`);
  console.log(`  /ws/audio -> ${GATEWAY_WS}/ws/audio`);
});

// 优雅关闭。server.close() 只「停止监听」并立即返回, 它的回调要等最后一个连接结束
// 才触发 —— 已建立的 WS / 裸 TCP 管道不算在途请求, 只要还连着就永远不回调。
// 因此顺序是: 停监听 -> 断开所有存量连接 -> 最后再等 close() 的 Promise。
//   - keep-alive 的空闲 HTTP 长连接由 closeIdleConnections() 断开;
//   - /ws/audio 的客户端在 wss.clients 里, 显式发 1001(closeBoth 会连带关掉上游);
//   - /rtc 的 WS 是裸 TCP 管道, 不经过 wss, 只能靠 rawPipes 记账后销毁。
installShutdown("plain-frontend", async () => {
  let listening;
  await runSteps([
    [
      "http listen",
      () => {
        server.closeIdleConnections?.();
        listening = new Promise((r) => server.close(r));
      },
    ],
    ["audio ws clients", () => { for (const c of wss.clients) c.close(1001, "server shutting down"); }],
    ["audio ws server", () => new Promise((r) => wss.close(r))],
    ["rtc raw sockets", () => { for (const s of rawPipes) s.destroy(); rawPipes.clear(); }],
    ["http server", () => listening],
  ]);
}, 10_000);

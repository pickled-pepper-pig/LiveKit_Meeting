#!/usr/bin/env node
// 宿主机侧 SQL Server TCP 中继（容器 → 本机 → 公司内网库）。
//
// 为什么需要它（不是"多此一举"，是 Docker Desktop 的网段撞车）:
//   公司这套内网服务全在 192.168.65.0/24（SQL Server .127、门户的库 .161、会议网关 .124…），
//   而 **Docker Desktop 自己就把 192.168.65.0/24 用作"宿主机↔VM"的内部网段**
//   （容器里 `host.docker.internal` 解析出来的 192.168.65.254 就是它）。
//   于是容器发往 192.168.65.127 的包被当成"同网段本地链路"投递，永远 EHOSTUNREACH ——
//   宿主机上 node -e 连得上、容器里连不上，症状却是"数据库配置错了"。
//   本中继让容器只连 host.docker.internal:<本端口>（这个方向是通的），
//   由宿主机代它拨公司库，等价于 infra/app/llm-proxy.mjs 在 TLS 那头干的事。
//
// 安全: 目标是**单个固定地址**（DB_RELAY_TARGET），不做通用转发；且只监听 127.0.0.1
//   （与 llm-proxy.mjs 同口径 —— Docker Desktop 会把 host.docker.internal 直接送到宿主机
//   回环，容器不需要它绑到网卡上；绑 0.0.0.0 只会把这台机器变成内网 TCP 开放代理）。
//
// 用法:
//   node infra/app/db-relay.mjs                                   # 默认 18434 → 192.168.65.127:1433
//   DB_RELAY_TARGET=192.168.65.161:1433 DB_RELAY_PORT=18435 node infra/app/db-relay.mjs
//   （日常请通过 scripts/start-all.sh db-relay 启停，别开裸前台进程 —— 会话一结束就被杀，
//    症状是"过一会儿所有查询报连不上库"，见 .trae/rules 里 llm-proxy 的同款教训）
import { createServer, createConnection } from "node:net";

const PORT = Number(process.env.DB_RELAY_PORT || 18434);
const BIND = process.env.DB_RELAY_HOST || "127.0.0.1";
const [T_HOST, T_PORT_STR] = String(process.env.DB_RELAY_TARGET || "192.168.65.127:1433").split(":");
const T_PORT = Number(T_PORT_STR) || 1433;

if (!T_HOST) {
  console.error("[db-relay] DB_RELAY_TARGET 为空: 中继必须有唯一目标, 不做通用转发");
  process.exit(1);
}

let seq = 0;
const server = createServer((client) => {
  const id = ++seq;
  client.setNoDelay(true); // TDS 是小包同步协议, 攒延迟会拖慢每一次转写落库
  const upstream = createConnection({ host: T_HOST, port: T_PORT }, () => {
    console.log(`[db-relay] #${id} 转发 ${client.remoteAddress} → ${T_HOST}:${T_PORT}`);
    upstream.setNoDelay(true);
    // 双向裸管道: 不做任何解析, TLS/TDS 内容对中继透明
    client.pipe(upstream);
    upstream.pipe(client);
  });
  // 拨号失败也要把两侧一起收掉: 只毁上游的话, 连接池那边会挂着一个永不返回的 socket，
  // 表现成"查询卡满超时"而不是"连不上库"。
  upstream.on("error", (e) => {
    console.warn(`[db-relay] #${id} 上游错误: ${e.code || ""} ${e.message}`);
    client.destroy();
  });
  client.on("error", () => upstream.destroy());
  const drop = () => { upstream.destroy(); client.destroy(); };
  client.on("close", drop);
  upstream.on("close", drop);
});

server.listen(PORT, BIND, () => {
  console.log(`[db-relay] 监听 ${BIND}:${PORT} → ${T_HOST}:${T_PORT}`);
});

function shutdown(sig) {
  console.log(`[db-relay] ${sig}, 退出`);
  server.close(() => process.exit(0));
  // 已建立的转发不挡退出: 2s 后强走, 让 stop-all.sh 不必 SIGKILL
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// livekit_meeting - 容器健康探针
//
// 用法(由 infra/app/docker-compose.yml 的 healthcheck 调用):
//   node /healthcheck.mjs 18890
//   node /healthcheck.mjs 18882 /health      # 与默认路径相同时可省略
//
// ── 为什么不是 curl/wget ───────────────────────────────────────────────
// node:22-alpine 里两者都没有。为此 apk add curl 会让每个镜像多几 MB 与一条
// 「为什么镜像里有个 curl」的疑问；把这段写进 compose 的 healthcheck 则是五份
// 需要正确转义的 shell + node -e 内联脚本(引号嵌套极易写错，且错了只能等容器 unhealthy)。
// 单独一个文件能被 node --check、能本地手跑、能一眼看出退出码语义。
//
// ── 为什么必须带 token ─────────────────────────────────────────────────
// gateway(:18882) 与 egress-ctl(:18889) 除 /health 外全部接口都要内部 token，
// 而 /health 刻意免鉴权(只有 ok 与计数)。这里仍然透传 INTERNAL_TOKEN:
// 万一将来有人把 /health 也收进鉴权范围，探针会立刻变红 —— 宁可探针跟着一起改，
// 也不要出现「容器健康但所有真实调用 401」这种编排系统在替它掩盖的故障。
const port = Number(process.argv[2]);
const path = process.argv[3] ?? "/health";

if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error("[healthcheck] 用法: node /healthcheck.mjs <port> [path]");
  process.exit(2);
}

const token = (process.env.INTERNAL_TOKEN ?? "").trim();

// 超时必须有: 探针不带超时的话，进程卡死(事件循环被同步推理/大 JSON 序列化占住)时
// fetch 会一直挂着，docker 要等到 interval*retries 之后才判失败 —— 那正是探针最该
// 发挥作用的时候。timeout 秒数由 compose 的 healthcheck.timeout 兜底，这里先自己断。
const ac = new AbortController();
const timer = setTimeout(() => ac.abort(), 3000);

try {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: ac.signal,
    headers: token ? { "x-internal-token": token } : {},
  });
  process.exitCode = res.ok ? 0 : 1;
} catch (e) {
  // 连不上/超时都算不健康; 错误写进 docker inspect 的 log 字段，排查时能看见
  console.error(`[healthcheck] :${port}${path} 失败: ${e.name === "AbortError" ? "超时" : e.message}`);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  // 显式退出: 未完成的 fetch 句柄会让事件循环多挂一会儿，把秒级探活拖成读超时。
  process.exit(process.exitCode);
}

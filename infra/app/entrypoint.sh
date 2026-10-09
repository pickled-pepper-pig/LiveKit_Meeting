#!/bin/sh
# livekit_meeting - 容器入口
#
# 唯一职责是 exec node。看着多余，但少了它会丢一件重要的事：
# Docker 的 SIGTERM 只发给 PID 1。若这里是 sh 而 node 是它的子进程，容器被 stop 时
# 信号落在 sh 上、node 收不到 —— 五个服务各自 installShutdown 做的优雅关闭
# (关 DB 连接池、给 WebSocket 发关闭帧、等在途落库收尾)全都白写，实际表现是
# 每次重启都可能截断一条正在收尾的转写落库。
# exec 让 node 顶替 sh 成为 PID 1，信号直达；这是本文件存在的全部理由。
#
# ENTRY 由镜像构建时按服务 baked 成 ENV(见 Dockerfile.app 的 --build-arg ENTRY)。
set -eu

if [ -z "${ENTRY:-}" ]; then
  echo "[entrypoint] 缺少 ENTRY 环境变量(镜像构建参数不完整)" >&2
  exit 2
fi

cd "/app/${SVC_DIR:?缺少 SVC_DIR}"

# NODE_OPTIONS 由 compose 注入时(如 --max-old-space-size)自动生效，这里不覆盖
exec node --enable-source-maps "$ENTRY" "$@"

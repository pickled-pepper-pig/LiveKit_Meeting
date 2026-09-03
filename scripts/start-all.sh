#!/usr/bin/env bash
# livikit_meeting - 一键后台启动所有宿主机服务 (nohup + PID + 日志, 不占用终端)
# 用法:
#   scripts/start-all.sh              # 全部启动
#   scripts/start-all.sh gateway      # 只启动指定服务
# 服务名: token / gateway / egress-ctl / plain-frontend / wss-proxy
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$ROOT/.run"
LOG_DIR="$ROOT/logs"
mkdir -p "$RUN_DIR" "$LOG_DIR"

# 服务定义: name|端口|工作目录|启动命令
NODE_PATH_GATEWAY="$ROOT/backend/audio-gateway/node_modules"
SERVICES=(
  "token|7890|$ROOT/backend/token-service|node src/index.js"
  "asr-service|7891|$ROOT/backend/asr-service|python3 server.py"
  "gateway|7882|$ROOT/backend/audio-gateway|node src/index.js"
  "egress-ctl|7889|$ROOT/backend/egress-ctl|node src/index.mjs"
  "plain-frontend|8080|$ROOT/infra/livekit|env NODE_PATH=$NODE_PATH_GATEWAY node plain-frontend.cjs"
  "wss-proxy|7443|$ROOT/infra/livekit|env NODE_PATH=$NODE_PATH_GATEWAY node wss-proxy.cjs"
)

port_listen() { lsof -ti "tcp:$1" -sTCP:LISTEN 2>/dev/null || true; }

start_one() {
  local def="$1" rest name port dir cmd holder
  name="${def%%|*}"; rest="${def#*|}"
  port="${rest%%|*}"; rest="${rest#*|}"
  dir="${rest%%|*}"; cmd="${rest#*|}"

  if [ -f "$RUN_DIR/$name.pid" ] && kill -0 "$(cat "$RUN_DIR/$name.pid")" 2>/dev/null; then
    echo "[skip] $name 已在运行 (pid $(cat "$RUN_DIR/$name.pid"))"; return
  fi
  holder="$(port_listen "$port")"
  if [ -n "$holder" ]; then
    echo "[warn] $name 端口 $port 被占用(pid $holder), 跳过。若是终端里的开发服务请先停掉再 start。"; return
  fi

  # 追加而非覆盖: 重启丢历史日志会让"上一场会议为什么没出字幕"这类问题无从排查
  # (注意: 日志只增不减, 长期运行需自行轮转/清理)
  # 后台任务必须写成"简单命令"再取 $!: 若写成 `cd d && nohup cmd &`,
  # bash 会把整个 && 列表 fork 成一个 job, $! 记到的是包装子 shell 而非 node 本身,
  # status.sh 据此判活就会误报(曾出现 pid 记成 start-all.sh 自己 / 已退出的 941)。
  ( cd "$dir" || exit 1
    nohup $cmd >>"$LOG_DIR/$name.log" 2>&1 &
    echo $! >"$RUN_DIR/$name.pid" )
  echo "[ok]   $name 已后台启动 -> logs/$name.log (pid $(cat "$RUN_DIR/$name.pid"))"
}

if [ $# -eq 0 ]; then
  for s in "${SERVICES[@]}"; do start_one "$s"; done
else
  for want in "$@"; do
    matched=0
    for s in "${SERVICES[@]}"; do
      if [ "${s%%|*}" = "$want" ]; then start_one "$s"; matched=1; fi
    done
    [ "$matched" = "1" ] || echo "[err] 未知服务: $want (可选: token/gateway/egress-ctl/plain-frontend/wss-proxy)"
  done
fi

echo "--- 状态: scripts/status.sh ---"

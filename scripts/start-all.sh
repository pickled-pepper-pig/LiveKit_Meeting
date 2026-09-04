#!/usr/bin/env bash
# livikit_meeting - 一键后台启动所有宿主机服务 (nohup + PID + 日志, 不占用终端)
# 用法:
#   scripts/start-all.sh              # 全部启动
#   scripts/start-all.sh gateway      # 只启动指定服务
# 服务名: token / gateway / egress-ctl / plain-frontend / wss-proxy
#
# 日志: logs/<服务名>.log 追加写。单个文件超过 LOG_MAX_BYTES 时在启动前轮转,
#       保留 LOG_KEEP 份。两个阈值都可用环境变量覆盖, 例如:
#         LOG_MAX_BYTES=$((50*1024*1024)) LOG_KEEP=3 scripts/start-all.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$ROOT/.run"
LOG_DIR="$ROOT/logs"
mkdir -p "$RUN_DIR" "$LOG_DIR"

LOG_MAX_BYTES="${LOG_MAX_BYTES:-$((10 * 1024 * 1024))}"
LOG_KEEP="${LOG_KEEP:-5}"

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

# 轮转单个服务的日志: gateway.log -> gateway.log.1 -> ... 最多保留 LOG_KEEP 份。
# 只在「确实要启动该服务」时调用 —— 此刻没有进程持有该文件的 fd, 所以用 mv 就够了。
# (若在服务运行中 mv, 老进程会继续往改名后的文件里写, 新文件永远是空的;
#  需要"运行中轮转"的场景请用 logrotate 的 copytruncate, 见 scripts/logrotate.livikit.conf)
rotate_log() {
  local f="$LOG_DIR/$1.log" size
  [ -f "$f" ] || return 0
  size=$(wc -c <"$f" | tr -d ' ')
  [ "${size:-0}" -gt "$LOG_MAX_BYTES" ] || return 0

  local i
  rm -f "$f.$LOG_KEEP"                      # 先丢掉最老的一份, 保证保留数封顶
  for i in $(seq $((LOG_KEEP - 1)) -1 1); do
    [ -f "$f.$i" ] && mv "$f.$i" "$f.$((i + 1))"
  done
  mv "$f" "$f.1"
  echo "[log]  $1.log 已达 $((size / 1024))KB, 轮转为 .1 (保留 ${LOG_KEEP} 份)"
}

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

  rotate_log "$name"

  # 追加而非覆盖: 重启丢历史日志会让"上一场会议为什么没出字幕"这类问题无从排查
  # (轮转策略见上面的 rotate_log; 长期常驻不重启的部署请改用 logrotate)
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

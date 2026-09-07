#!/usr/bin/env bash
# livikit_meeting - 停止后台服务 (按 .run/<服务名>.pid)
# 用法:
#   scripts/stop-all.sh                 # 停止全部
#   scripts/stop-all.sh gateway         # 只停指定服务(可跟多个)
#
# 服务清单来自 scripts/services.sh(与 start-all.sh 同一份定义)。
# 名字写错会明确报错并退出非零, 不会退化成"停止全部" —— 否则会重演误停:
# 传了 gateway 却把 token/plain-frontend 一起停掉, 正在开的会议直接断线。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$ROOT/.run"
# shellcheck source=./services.sh
. "$ROOT/scripts/services.sh"

stop_one() {
  local name="$1" pidf="$RUN_DIR/$1.pid" pid
  if [ ! -e "$pidf" ]; then
    echo "[gone] $name 没有 pid 文件(未启动过, 或不是本脚本启动的)"
    echo "       若该服务确在运行, 先跑 scripts/start-all.sh $name 让它按端口反查并认领。"
    return
  fi
  pid="$(cat "$pidf")"
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null && echo "[stop] $name (pid $pid)" || echo "[fail] $name 停止失败"
  else
    echo "[gone] $name (pid $pid 已不在运行)"
  fi
  rm -f "$pidf"
}

if [ $# -eq 0 ]; then
  found=0
  for pidf in "$RUN_DIR"/*.pid; do
    [ -e "$pidf" ] || continue
    stop_one "$(basename "$pidf" .pid)"
    found=1
  done
  [ "$found" = "1" ] || echo "没有在运行的后台服务(.run 无 pid 文件)"
else
  for want in "$@"; do
    if ! service_names | grep -qx "$want"; then
      echo "[err] 未知服务: $want (可选: $(service_names | tr '\n' ' '))"
      exit 1
    fi
    stop_one "$want"
  done
fi

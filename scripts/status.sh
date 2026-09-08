#!/usr/bin/env bash
# livikit_meeting - 查看后台服务状态
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$ROOT/.run"

for pidf in "$RUN_DIR"/*.pid; do
  [ -e "$pidf" ] || continue
  name="$(basename "$pidf" .pid)"
  pid="$(cat "$pidf")"
  if kill -0 "$pid" 2>/dev/null; then
    echo "[running] $name (pid $pid)"
  else
    echo "[stopped] $name (pid $pid 已退出, 看 logs/$name.log)"
  fi
done

echo "--- 端口监听 ---"
for p in 18890:token 18891:asr-service 18882:gateway 18889:egress-ctl 18080:plain-frontend 18443:wss-proxy; do
  port="${p%%:*}"; label="${p#*:}"
  if lsof -ti "tcp:$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "  :$port ($label) LISTENING"
  else
    echo "  :$port ($label) 未监听"
  fi
done

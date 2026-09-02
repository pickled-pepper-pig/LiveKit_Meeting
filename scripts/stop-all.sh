#!/usr/bin/env bash
# livikit_meeting - 停止所有后台服务 (按 .run/*.pid)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$ROOT/.run"

found=0
for pidf in "$RUN_DIR"/*.pid; do
  [ -e "$pidf" ] || continue
  name="$(basename "$pidf" .pid)"
  pid="$(cat "$pidf")"
  found=1
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null && echo "[stop] $name (pid $pid)" || echo "[fail] $name 停止失败"
  else
    echo "[gone] $name (pid $pid 已不在运行)"
  fi
  rm -f "$pidf"
done

[ "$found" = "1" ] || echo "没有在运行的后台服务(.run 无 pid 文件)"

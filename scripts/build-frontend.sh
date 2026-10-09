#!/usr/bin/env bash
# livekit_meeting - 前端构建(dist 重建)
# 流程: 改前端代码 -> scripts/build-frontend.sh -> frontend/dist
#       dist 由 plain-frontend(:18080) 托管, 构建后无需重启
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/frontend"

[ -d node_modules ] || { echo "安装依赖中..."; npm i; }

npm run build
echo "构建完成 -> frontend/dist (plain-frontend :18080 会直接托管新产物)"

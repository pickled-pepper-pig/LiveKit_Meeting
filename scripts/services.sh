# 宿主机服务的唯一定义(被 start-all.sh / stop-all.sh 共同 source)。
# 为什么抽出来: 服务清单原先在 start-all.sh 与 stop-all.sh 各写一份, 两边都漂移过
# (docs/技术方案.md §5.5 记的"错误提示漏写 asr-service"就是它)。现在认领 pid 的逻辑
# 还要读同一份 目录/命令 定义, 一处定义、多处消费才不会再对不上。
#
# 格式: name|端口|工作目录|启动命令   —— 用 | 分隔, 因为启动命令里含空格与 =。
# 依赖调用方先定义 $ROOT(仓库根)与 $NODE_PATH_GATEWAY。
NODE_PATH_GATEWAY="${NODE_PATH_GATEWAY:-$ROOT/backend/audio-gateway/node_modules}"
SERVICES=(
  "token|18890|$ROOT/backend/token-service|node src/index.js"
  "asr-service|18891|$ROOT/backend/asr-service|python3 server.py"
  "gateway|18882|$ROOT/backend/audio-gateway|node src/index.js"
  "egress-ctl|18889|$ROOT/backend/egress-ctl|node src/index.mjs"
  "plain-frontend|18080|$ROOT/infra/livekit|env NODE_PATH=$NODE_PATH_GATEWAY node plain-frontend.cjs"
  "wss-proxy|18443|$ROOT/infra/livekit|env NODE_PATH=$NODE_PATH_GATEWAY node wss-proxy.cjs"
  # 宿主机侧 LLM CONNECT 代理(infra/app/llm-proxy.mjs): 本环境容器直连 slapi 会被
  # SNI 级重置, token-service 配了 LLM_PROXY_URL 指向这里。它曾是游离的临时进程,
  # 会话一结束就被杀 -> 问答/摘要全体 "fetch failed"(排查很绕)。纳入服务清单后,
  # start-all 拉起、stop-all 收尾、status 可见, 不会再悄悄掉线。
  "llm-proxy|18899|$ROOT/infra/app|node llm-proxy.mjs"
)

# 只取服务名(给"未知服务"的报错与校验用), 从 SERVICES 派生而非另写一份清单。
service_names() {
  local s
  for s in "${SERVICES[@]}"; do printf '%s\n' "${s%%|*}"; done
}

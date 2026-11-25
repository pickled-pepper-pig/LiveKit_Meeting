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
  # 宿主机侧 SQL Server TCP 中继(infra/app/db-relay.mjs): 公司内网库在 192.168.65.0/24,
  # 而这个网段正是 Docker Desktop 自己占用的"宿主机↔VM"内部网段 —— 容器发往 .127/.161 的
  # 包被当成同网段本地链路投递, 恒 EHOSTUNREACH(宿主机连得上, 容器连不上)。DB 后端是
  # gateway/egress-ctl, 它们跑在容器里, 于是 DB_HOST 写 host.docker.internal:18434 由这里
  # 代拨公司库。掉线的症状是"过一会儿所有查询报连不上库", 与 llm-proxy 同款, 故一并纳管。
  "db-relay|18434|$ROOT/infra/app|node db-relay.mjs"
  # 宿主机侧门户兑票 TCP 中继: 生产门户后端在 192.168.65.86:9000 —— 与上面的公司库
  # 同撞 Docker Desktop 占用的 192.168.65.0/24, 容器兑票 fetch 恒 "门户不可达: fetch
  # failed"(表现为门户进来永远是匿名, 且前端静默不报错)。本机 token-service 的
  # PORTAL_EXCHANGE_URL 指 host.docker.internal:18500 由这里代拨。
  "portal-relay|18500|$ROOT/infra/app|env DB_RELAY_TARGET=192.168.65.86:9000 DB_RELAY_PORT=18500 node db-relay.mjs"
  # 宿主机侧门户库 TCP 中继: 会议室三页直连门户库 SilanPortalTest(192.168.65.161:1433),
  # 与上面两条撞的是同一个 Docker Desktop 网段问题。token-service 的 PORTAL_DB_HOST 指
  # host.docker.internal:18435 由这里代拨; 服务器侧容器可直接拨真地址, 不需要这一路。
  "portal-db-relay|18435|$ROOT/infra/app|env DB_RELAY_TARGET=192.168.65.161:1433 DB_RELAY_PORT=18435 node db-relay.mjs"
)

# 只取服务名(给"未知服务"的报错与校验用), 从 SERVICES 派生而非另写一份清单。
service_names() {
  local s
  for s in "${SERVICES[@]}"; do printf '%s\n' "${s%%|*}"; done
}

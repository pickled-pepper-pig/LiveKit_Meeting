#!/usr/bin/env bash
# livekit_meeting - 服务器端一键部署（在**服务器上**跑，不依赖 ssh 免密）
#
# 用法:
#   scripts/deploy.sh              # 预检 + 起基础设施栈 + 构建并起应用栈 + 验收
#   scripts/deploy.sh --check      # 只做预检，不动任何容器（第一次上服务器先跑这个）
#   scripts/deploy.sh --no-build   # 不重新构建镜像，只按当前镜像收敛容器
#
# 代码需自行先同步到服务器（git clone / rsync）；本脚本只管"代码到位之后"的部分。
#
# ── 为什么预检占了大半篇幅 ──────────────────────────────────────────────
# 这套系统的失败模式几乎全是"服务都 healthy 但链路不通"：密钥不一致是入会失败、
# NODE_IP 没填是信令通而 RTC 不通、S3_PUBLIC_ENDPOINT 是列表正常而播放必挂、
# ASR 内存不足是字幕静静不出。docker 的健康检查一条都抓不到 —— 它只看端口通不通。
# 所以这里逐条查"配置层面的必然失败"，能在起容器前说出来的绝不留到事后翻日志。
#
# ── .env 只在缺失时从 example 生成，绝不覆盖 ────────────────────────────
# 服务器上的 NODE_IP / S3_PUBLIC_ENDPOINT 填的是这台机器的地址，本机那份 .env 里
# 是没有这些值的。覆盖一次就把人配好的地址冲掉，而症状要等别人来连才发现。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

INFRA_COMPOSE="infra/livekit/docker-compose.yml"
APP_COMPOSE="infra/app/docker-compose.yml"

DO_BUILD=1
CHECK_ONLY=0
for a in "$@"; do
  case "$a" in
    --check) CHECK_ONLY=1 ;;
    --no-build) DO_BUILD=0 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "未知参数: ${a}（可用: --check / --no-build）"; exit 2 ;;
  esac
done

FAIL=0
ok()   { printf '  [ok]   %s\n' "$*"; }
warn() { printf '  [warn] %s\n' "$*"; }
die()  { printf '  [FAIL] %s\n' "$*"; FAIL=1; }

# compose 命令: v2 子命令优先，退回独立二进制
if docker compose version >/dev/null 2>&1; then
  compose() { docker compose "$@"; }
elif command -v docker-compose >/dev/null 2>&1; then
  compose() { docker-compose "$@"; }
else
  echo "找不到 docker compose（v2 子命令或 docker-compose 均可）"; exit 1
fi

# 从 infra/app/.env 取值，未设置时用 compose 里的默认值 —— 与 compose 的 ${VAR:-默认} 对齐
appvar() {
  local v
  v="$(sed -nE "s/^$1=//p" infra/app/.env 2>/dev/null | tail -1)"
  printf '%s' "${v:-$2}"
}

echo "=== 1/4 预检 ==="

# ---------- Docker 可用性 ----------
if ! docker info >/dev/null 2>&1; then
  die "docker daemon 不可达（服务未起，或当前用户不在 docker 组：usermod -aG docker \$USER 后重新登录）"
else
  ok "docker 可用（$(docker version -f '{{.Server.Version}}' 2>/dev/null)）"
fi

# ---------- .env：缺失时提示，绝不覆盖已有 ----------
# 服务器上的 NODE_IP / S3_PUBLIC_ENDPOINT 填的是这台机器的地址，本机那份 .env 里没有
# 这些值；覆盖一次就把人配好的地址冲掉，而症状要等别人来连才发现。
printf '%s\n' "  -- 配置文件 --"
env_file_value() { sed -nE "s/^$2=//p" "$1" 2>/dev/null | tail -1; }
# 取「实际生效值」：文件里有就用，没有就用代码里的 ?? 默认值。
# 必须按生效值校验而不是按文件是否存在 —— egress-ctl 历史上就没有 .env，
# 它的密钥/口令全部来自代码默认值，文件不存在反而是正常工作状态。
eff() { local v; v="$(env_file_value "$1" "$2")"; printf '%s' "${v:-$3}"; }

# 这些必须有：里面是无默认值的凭据与业务配置
for f in .env infra/livekit/.env backend/audio-gateway/.env backend/asr-service/.env backend/token-service/.env; do
  if [ -f "$f" ]; then ok "$f 已存在"
  elif [ -f "$f.example" ]; then
    [ "$CHECK_ONLY" = 1 ] && die "$f 不存在（首次部署: cp $f.example $f 后填写）" \
                          || warn "$f 不存在（稍后由 $f.example 生成，**需手工填写**）"
  else
    die "$f 不存在，且没有 $f.example 可用"
  fi
done
# infra/app/.env 刻意不强制: 里面全是编排参数，compose 每项都有默认值，且默认值是
# 上游规范名。而 example 里的 NODE_BASE/PYTHON_BASE 指向 daocloud 镜像源(本机网络
# 直连 docker.io 超时的产物) —— 服务器能直连时，"没有这个文件"反而比"从 example 生成"更正确。
if [ -f infra/app/.env ]; then ok "infra/app/.env 已存在"
else warn "infra/app/.env 不存在 => 全部用 compose 默认值（上游规范镜像名、CPU 推理、5g 内存上限）"; fi
# egress-ctl 允许缺席（compose 里是 required: false），下面按生效值校验
[ -f backend/egress-ctl/.env ] && ok "backend/egress-ctl/.env 已存在" \
  || warn "backend/egress-ctl/.env 不存在 —— 正常，该服务历史上全靠代码默认值运行"


# ---------- LiveKit 密钥三处一致 ----------
# 实测: token-service/.env 不设 LIVEKIT_API_KEY、egress-ctl/.env 曾经不存在，
# 两处都靠代码里的默认值兜底(= devkey/devsecret_...)，恰好等于 infra 那份才跑得通。
# 于是"出于安全把 infra 那份换成随机值"会让两处静默失效，症状是入会失败 + 录制起不来，
# 而所有容器都显示 healthy。
printf '%s\n' "  -- LiveKit 密钥一致性 --"
k_infra="$(env_file_value infra/livekit/.env LIVEKIT_API_KEY)"
s_infra="$(env_file_value infra/livekit/.env LIVEKIT_API_SECRET)"
# 代码默认值（token-service 与 egress-ctl 在变量缺失时的回退值）
DEF_KEY="devkey"
DEF_SECRET="devsecret_please_change_in_production"
check_pair() {
  local f="$1" k s who
  who="$(basename "$(dirname "$f")")"
  k="$(eff "$f" LIVEKIT_API_KEY "$DEF_KEY")"
  s="$(eff "$f" LIVEKIT_API_SECRET "$DEF_SECRET")"
  if [ -z "$(env_file_value "$f" LIVEKIT_API_KEY)" ]; then
    warn "$who/.env 未设 LIVEKIT_API_KEY => 用代码默认值（infra 那份一改它就静默失效）"
  fi
  if [ "$k" != "$k_infra" ] || [ "$s" != "$s_infra" ]; then
    die "$who 的 LiveKit 密钥与 infra/livekit/.env 不一致 —— 会表现为入会失败/录制起不来，但容器全 healthy"
  else
    ok "$who 与 LiveKit 服务端密钥一致"
  fi
}
check_pair backend/token-service/.env
check_pair backend/egress-ctl/.env

# ---------- MinIO 口令一致性（同一个坑，egress-ctl 那份也是代码默认值） ----------
printf '%s\n' "  -- 对象存储口令一致性 --"
mu="$(env_file_value infra/livekit/.env MINIO_ROOT_USER)"
mp="$(env_file_value infra/livekit/.env MINIO_ROOT_PASSWORD)"
eu="$(eff backend/egress-ctl/.env S3_ACCESS_KEY livikitmgmt)"
ep="$(eff backend/egress-ctl/.env S3_SECRET_KEY livikitmgmt_secret)"
if [ "$eu" != "$mu" ] || [ "$ep" != "$mp" ]; then
  die "egress-ctl 的 S3 口令与 MinIO 不一致 —— 录制能跑但文件传不上去/试听必失败"
else
  ok "egress-ctl 与 MinIO 口令一致"
fi
eb="$(eff backend/egress-ctl/.env S3_BUCKET egress)"
ib="$(env_file_value infra/livekit/.env EGRESS_S3_BUCKET)"
[ -z "$ib" ] || [ "$eb" = "$ib" ] || warn "桶名不一致: egress-ctl=$eb infra(egress 节点)=$ib"


# ---------- NODE_IP：跨设备可达性 ----------
printf '%s\n' "  -- 对外可达地址 --"
NODE_IP_V="$(sed -nE 's/^NODE_IP=//p' infra/livekit/.env | tail -1)"
if [ -z "$NODE_IP_V" ]; then
  warn "infra/livekit/.env 的 NODE_IP 为空 => LiveKit 自行探测，探到的是容器内网地址。"
  warn "  同机自测没问题；从别的设备/机器连会「信令通、RTC 不通」（入会一直转圈）。"
else
  ok "NODE_IP=$NODE_IP_V"
fi

# ---------- S3_PUBLIC_ENDPOINT：presigned URL 交给浏览器解析 ----------
S3PUB="$(appvar S3_PUBLIC_ENDPOINT http://localhost:18900)"
case "$S3PUB" in
  *host.docker.internal*)
    die "S3_PUBLIC_ENDPOINT=$S3PUB 是容器内 DNS，宿主机和浏览器都解析不了（症状：录音列表正常，点播放必失败）" ;;
  http://localhost*|http://127.0.0.1*)
    warn "S3_PUBLIC_ENDPOINT=$S3PUB 只覆盖同机浏览器；从别的设备访问须改成 http://$NODE_IP_V:18900" ;;
  *) ok "S3_PUBLIC_ENDPOINT=$S3PUB" ;;
esac

# ---------- ASR 模型权重 ----------
# 挂错/挂空的后果不是启动失败，而是容器起来后静默重下 2G+，期间字幕完全不出。
printf '%s\n' "  -- ASR 模型权重 --"
CACHE="$(appvar ASR_MODEL_CACHE ./asr-models)"
case "$CACHE" in "~"*) CACHE="${HOME}${CACHE#\~}" ;; esac
# 相对路径必须按 infra/app/ 解析: compose 的 bind mount 以 project directory(默认
# compose 文件所在目录)为基准，不是仓库根。写成 $ROOT 会查错目录 —— 明明挂的是
# infra/app/asr-models 却去查 $ROOT/asr-models，报一个假的 [ok] 或假的 [FAIL]。
case "$CACHE" in
  /*) : ;;
  *) CACHE="$ROOT/infra/app/$CACHE" ;;
esac
# --check 必须完全只读: 缺目录就报缺，不要顺手建出来
if [ -d "$CACHE" ]; then :; elif [ "$CHECK_ONLY" = 1 ]; then
  die "权重目录不存在: $CACHE"
else
  mkdir -p "$CACHE" 2>/dev/null
fi
# 三个生产模型 + 各自的权重文件名（不统一: CAM++ 是 .bin，另两个是 .pt，实测而来）。
# 查具体权重而不是查目录: 目录存在但权重不全（下载被中断）同样会在首次识别时才失败。
ASR_REQUIRED=(
  "speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-online|model.pt"
  "punc_ct-transformer_cn-en-common-vocab471067-large|model.pt"
  "speech_campplus_sv_zh-cn_16k-common|campplus_cn_common.bin"
)
missing=0
for e in "${ASR_REQUIRED[@]}"; do
  m="${e%%|*}"; w="${e##*|}"
  if [ ! -f "$CACHE/models/iic/$m/$w" ]; then
    die "缺少权重 $CACHE/models/iic/$m/$w"
    missing=1
  fi
done
if [ "$missing" = 0 ]; then
  ok "三个生产模型齐备（$(du -sh "$CACHE" 2>/dev/null | cut -f1)）: paraformer 流式 / ct-punc / CAM++"
  warn "  生产只需这三个(约 2G)。若整目录 rsync 了 modelscope 缓存，SenseVoiceSmall/seaco_paraformer 共约 1.8G 是不会被加载的"
fi


# ---------- 内存上限 vs 机器实际内存 ----------
ASR_MEM="$(appvar ASR_MEM_LIMIT 5g)"
mem_kb="$(awk '/MemTotal/{print $2; exit}' /proc/meminfo 2>/dev/null)"
[ -n "$mem_kb" ] || mem_kb="$(($(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1024))"
asr_mb="${ASR_MEM%[gG]}"; case "$ASR_MEM" in *[gG]*) asr_mb=$((asr_mb * 1024)) ;; *[mM]*) asr_mb="${ASR_MEM%[mM]}" ;; esac
if [ "${mem_kb:-0}" -gt 0 ]; then
  mem_mb=$((mem_kb / 1024))
  if [ "$asr_mb" -ge "$mem_mb" ]; then
    die "ASR_MEM_LIMIT=${ASR_MEM} 已达到机器总内存 $((mem_mb / 1024))G —— CPU 版三个模型稳态约 4G，须留出余量"
  else
    ok "ASR_MEM_LIMIT=${ASR_MEM}（机器内存 $((mem_mb / 1024))G）"
  fi
fi
# 线程数与 CPU 配额不一致会让多路会话互相抢核，表现为字幕延迟抖动且不报错
threads="$(appvar ASR_OMP_THREADS 4)"; cpulim="$(appvar ASR_CPU_LIMIT 4)"
[ "$threads" = "$cpulim" ] || warn "ASR_OMP_THREADS=$threads 与 ASR_CPU_LIMIT=$cpulim 不一致 => 并发时字幕延迟会抖"

# ---------- 转写落库 ----------
DBEN="$(sed -nE 's/^DB_ENABLED=//p' backend/audio-gateway/.env | tail -1)"
if [ "$DBEN" != "true" ]; then
  warn "backend/audio-gateway/.env 的 DB_ENABLED=${DBEN:-false} => 转写只进内存，**重启即丢**（日志里那行 transcript store: memory 就是它）"
else
  ok "DB_ENABLED=true，转写落 SQL Server"
fi

if [ "$CHECK_ONLY" = 1 ]; then
  echo; [ "$FAIL" = 0 ] && echo "预检通过" || echo "预检有问题，见上方 [FAIL]"
  exit "$FAIL"
fi
[ "$FAIL" = 0 ] || { echo; echo "预检有问题，先按上方 [FAIL] 处理再部署（--check 可重跑预检）"; exit 1; }

# 走到这里预检全过：缺失的配置此时才从 example 生成（--check 阶段是只读的）。
# 生成后立刻要求人工填写并退出 —— example 里全是占位值，直接起服务只会得到一堆
# 「密钥不一致」类的运行期故障，不如在这里停一次。
generated=""
for f in .env infra/livekit/.env backend/token-service/.env backend/audio-gateway/.env backend/asr-service/.env; do
  if [ ! -f "$f" ] && [ -f "$f.example" ]; then
    cp "$f.example" "$f"
    generated="${generated:+$generated }$f"
  fi
done
if [ -n "$generated" ]; then
  echo
  echo "已生成以下配置（内容全是占位值），请逐项填写后重跑:"
  for f in $generated; do echo "    vi $f"; done
  exit 1
fi

# ---------- 宿主机进程占用（本仓库另有 scripts/start-all.sh 会起同样六个端口）----------
printf '%s\n' "  -- 端口占用 --"
for p in "$(appvar TOKEN_PUBLISH_PORT 18890)" "$(appvar GATEWAY_PUBLISH_PORT 18882)" "$(appvar EGRESS_PUBLISH_PORT 18889)"; do
  if lsof -ti "tcp:$p" -sTCP:LISTEN >/dev/null 2>&1 || ss -ltn 2>/dev/null | grep -qE "[:.]$p[[:space:]]"; then
    warn "端口 $p 已被监听：若宿主机进程（scripts/start-all.sh）还开着，先 scripts/stop-all.sh，否则容器会端口冲突重启"
  fi
done

echo
echo "=== 2/4 基础设施栈 ==="
# mssql-dev / egress 必须显式点名：漏掉 egress 是录制完全不可用，
# 漏掉 mssql 是转写不落库**且不报错**（gateway 静默退回内存实现）。
compose -f "$INFRA_COMPOSE" up -d livekit livekit-redis minio egress mssql-dev
compose -f "$INFRA_COMPOSE" ps

echo
echo "=== 3/4 应用栈 ==="
if [ "$DO_BUILD" = 1 ]; then
  compose -f "$APP_COMPOSE" up -d --build
else
  compose -f "$APP_COMPOSE" up -d
fi

printf '%s\n' "  等待健康检查…"
# 不等健康就跑验收会拿到一片 connection refused，看不出是真挂了还是 merely 没起完。
# 注意 asr-service 的 start_period 是 600s（模型冷启动），所以它的超时单独放宽。
wait_healthy() {
  local svc="$1" limit="$2" i st
  for ((i = 0; i < limit; i += 5)); do
    st="$(compose -f "$APP_COMPOSE" ps --format '{{.Name}} {{.Status}}' 2>/dev/null | grep -- "-${svc}-" | head -1)"
    case "$st" in *healthy*) ok "${st}"; return 0 ;; *restarting*|*Exit*|*exited*)
      die "${st} —— 看 logs: compose -f $APP_COMPOSE logs $svc"; return 1 ;; esac
    sleep 5
  done
  die "$svc 在 ${limit}s 内未 healthy：$(compose -f "$APP_COMPOSE" ps | grep -- "-${svc}-" || echo 未找到该容器)"
  return 1
}
wait_healthy token-service 90 || true
wait_healthy gateway 120 || true
wait_healthy egress-ctl 90 || true
wait_healthy plain-frontend 90 || true
wait_healthy asr-service 720 || true

echo
echo "=== 4/4 验收 ==="
TKP="$(appvar TOKEN_PUBLISH_PORT 18890)"
GWP="$(appvar GATEWAY_PUBLISH_PORT 18882)"
ASRP="$(appvar ASR_PUBLISH_PORT 18891)"
FE_PORT="$(appvar FRONTEND_PUBLISH_PORT 18080)"

probe() {
  local label="$1" url="$2" want="$3" code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$url" 2>/dev/null || echo 000)"
  if [ "$code" = "$want" ]; then ok "$label -> $code"
  else die "${label} 期望 ${want}，实得 ${code}（${url}）"; fi
}
probe "token-service /health" "http://127.0.0.1:$TKP/health" 200
probe "audio-gateway /health" "http://127.0.0.1:$GWP/health" 200
probe "asr-service /health" "http://127.0.0.1:$ASRP/health" 200
probe "浏览器入口" "http://127.0.0.1:$FE_PORT/" 200
# 全链路探针：签一枚令牌 → 拿它调 room-state → 期望 409「房间不存在」。
# 为什么非要绕这一步：room-state 在无令牌时先返回 401（验签在查房间之前），
# 直接裸调永远只能看到 401，看不出 LiveKit 通不通 —— 那才是这个探针真正要验的事。
# 走到 409 才同时证明了三件事：token-service 能签、能验签、RoomServiceClient 真打到了 LiveKit。
PROBE_ROOM="__deploy_probe__"
# 入会收紧后 /api/token 带准入判定：既无门户 Cookie 又无邀请凭证的请求会被 403 挡掉，
# 探针这类"凭空签一枚令牌验链路"的调用必须走内部令牌旁路。
# 三个 .env 依次找（compose 注入源不止一处），取不到就当场说清楚该配什么 ——
# 让它落到下面那句"未能签发令牌"，人就会去翻 LiveKit，而真相只是少配一行环境变量。
PROBE_ITK="$(env_file_value backend/token-service/.env INTERNAL_TOKEN)"
[ -z "$PROBE_ITK" ] && PROBE_ITK="$(appvar INTERNAL_TOKEN '')"
[ -z "$PROBE_ITK" ] && PROBE_ITK="$(env_file_value .env INTERNAL_TOKEN)"
if [ -z "$PROBE_ITK" ]; then
  die "INTERNAL_TOKEN 未配置 —— 发布探针无法通过入会准入旁路（该旁路 fail-closed，生产必须配置）"
fi
probe_token="$(curl -s --max-time 10 -X POST -H 'content-type: application/json' \
  -H "x-internal-token: $PROBE_ITK" \
  -d "{\"room\":\"$PROBE_ROOM\",\"identity\":\"deploy-probe\"}" \
  "http://127.0.0.1:$TKP/api/token" 2>/dev/null \
  | sed -nE 's/.*"token":"([^"]+)".*/\1/p')"
if [ -z "$probe_token" ]; then
  die "/api/token 未能签发令牌 —— 无法继续验证 LiveKit 链路"
else
  ok "/api/token 签发正常"
  rs_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X POST \
    -H 'content-type: application/json' -H "Authorization: Bearer $probe_token" \
    -d "{\"room\":\"$PROBE_ROOM\"}" \
    "http://127.0.0.1:$TKP/api/room-state" 2>/dev/null || echo 000)"
  if [ "$rs_code" = 409 ]; then
    ok "room-state -> 409 房间不存在（token-service 签发/验签 + LiveKit API 三处均通）"
  else
    die "room-state 期望 409，实得 $rs_code —— 多半是 LIVEKIT_WS_API_URL 没打通 LiveKit（容器内应形如 ws://host.docker.internal:18880）"
  fi
fi


# ASR OOM 是静默的：现象只有"字幕出不来"，唯一可靠证据在容器状态里
# 注意 ${oom} 的大括号不能省: 后面紧跟全角括号时，bash 会把多字节字节并进变量名，
# set -u 下直接 unbound variable 退出（实测踩过）。
oom="$(docker inspect livikit-app-asr-service-1 -f '{{.State.OOMKilled}} {{.State.ExitCode}} {{.RestartCount}}' 2>/dev/null)"
case "$oom" in
  true*) die "ASR 容器被 OOMKill（${oom}）—— 调大 infra/app/.env 的 ASR_MEM_LIMIT（CPU 版稳态实测约 4G）" ;;
  ?*) ok "ASR 未发生 OOMKill（${oom}）" ;;
esac

echo
if [ "$FAIL" = 0 ]; then
  echo "部署完成。浏览器访问  http://${NODE_IP_V:-<服务器IP>}:${FE_PORT}"
  echo "看日志:  docker compose -f $APP_COMPOSE logs -f gateway asr-service"
  echo "仍需人工确认（脚本测不出来）："
  echo "  1) 从**另一台设备**入会 —— 同机测不出 NODE_IP 的问题"
  echo "  2) 录制 → 停止 → 播放录音 —— 这一步才真正验到 S3_PUBLIC_ENDPOINT"
else
  echo "部署有问题，见上方 [FAIL]。查状态: docker compose -f $APP_COMPOSE ps"
fi
exit "$FAIL"

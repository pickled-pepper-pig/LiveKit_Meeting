#!/usr/bin/env bash
# livikit_meeting - 一键后台启动所有宿主机服务 (nohup + PID + 日志, 不占用终端)
# 用法:
#   scripts/start-all.sh              # 全部启动
#   scripts/start-all.sh gateway      # 只启动指定服务(可跟多个)
# 服务名以 scripts/services.sh 为准; 写错只报错不启动该服务, 末尾退出非零。
#
# 已在运行时的两种处理:
#   - .run/<name>.pid 有效            -> [skip] 直接跳过
#   - pid 丢了但端口有人监听(手动 nohup / 上次会话遗留)
#                                     -> 反查端口: 确认是本服务就 [take] 把 pid 记回来,
#                                        认不出就 [warn] 跳过。**任何情况都不会 kill 现有进程**
#
# 日志: logs/<服务名>.log 追加写。单个文件超过 LOG_MAX_BYTES 时在启动前轮转,
#       保留 LOG_KEEP 份。两个阈值都可用环境变量覆盖, 例如:
#         LOG_MAX_BYTES=$((50*1024*1024)) LOG_KEEP=3 scripts/start-all.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$ROOT/.run"
LOG_DIR="$ROOT/logs"
mkdir -p "$RUN_DIR" "$LOG_DIR"

# 未知服务名的退出码: 跑完全部参数再以此码退出(见下面 else 分支的注释)
EXIT_CODE=0

LOG_MAX_BYTES="${LOG_MAX_BYTES:-$((10 * 1024 * 1024))}"
LOG_KEEP="${LOG_KEEP:-5}"

# 服务定义: name|端口|工作目录|启动命令 —— 唯一定义在 scripts/services.sh(stop-all.sh 同源)
# shellcheck source=./services.sh
. "$ROOT/scripts/services.sh"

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

# 进程的工作目录(macOS 无 /proc, 只能靠 lsof)。取不到时返回空 —— 调用方据此判"不认领"。
svc_cwd() { lsof -p "$1" -a -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1; }

# 从"启动命令"里取出[解释器之外]的部分(入口脚本 + 参数):
#   env K=V node plain-frontend.cjs -> "node plain-frontend.cjs" 里的 env 会被 exec 替换掉,
#   ps 看不见; 解释器本身也不能比对(asr-service 启动命令写 python3, ps 里却是
#   /Library/.../Python.app/Contents/MacOS/Python —— 同一个解释器的不同写法)。
# 于是认领的判据落在"工作目录 + 入口脚本"这一组合上: 两者相同就足以确定是同一份代码的
# 同一个入口(token 与 gateway 的入口都叫 src/index.js, 但目录不同, 因此仍可区分)。
cmd_rest_of_def() {
  local c="$1"
  # shellcheck disable=SC2086  # 按空白拆词是有意的: 各服务命令的 token 内不含空格
  set -- $c
  if [ "${1:-}" = "env" ]; then
    shift
    while [ $# -gt 0 ] && [ "${1%%=*}" != "$1" ]; do shift; done
  fi
  # if 而非 `[ -gt 0 ] && shift`: 后者在参数耗尽时让函数返回非零, 经命令替换的赋值
  # 传给 set -e 就是整个脚本退出。
  if [ $# -gt 0 ]; then shift; fi
  printf '%s' "$*"
}
cmd_rest_of_pid() {
  local a="$1"
  # shellcheck disable=SC2086
  set -- $a
  if [ $# -gt 0 ]; then shift; fi
  printf '%s' "$*"
}

# 认领"已经在跑、但不是本脚本起的"进程(典型: 手动 nohup / 上个会话遗留 / pid 文件已丢)。
# 三条判据都齐才敢记 pid:
#   1) 该端口只有一个监听者 —— 多于一人(如 docker 映射 + 宿主机进程)时无法判定该记谁;
#   2) 它的工作目录 = 该服务的启动目录;
#   3) 它的入口脚本与参数 = 该服务的入口(解释器名不比, 见 cmd_rest_of_def)。
# 只写 pid 文件、绝不 kill: 此刻端口后面可能正跑着一场会议, 误杀是用户不可接受的后果。
# 认领不上就保持原样跳过并说明, 让人去手工处理 —— "宁可少做, 不可做错"。
takeover_one() {
  local name="$1" port="$2" dir="$3" cmd="$4" holders n holder cwd argv want got
  holders="$(port_listen "$port")"
  [ -n "$holders" ] || return 1
  n="$(printf '%s\n' "$holders" | grep -c .)"
  if [ "$n" -ne 1 ]; then
    echo "[warn] $name 端口 $port 有 $n 个监听进程(pids $(printf '%s ' $holders)), 不认领。"
    echo "       多半是 docker 端口映射与宿主机进程同时占用, 请用 ps/lsof 确认后手工处理。"
    return 1
  fi
  holder="$holders"
  cwd="$(svc_cwd "$holder")"
  argv="$(ps -o command= -p "$holder" 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  want="$(cmd_rest_of_def "$cmd")"
  got="$(cmd_rest_of_pid "$argv")"
  if [ "$cwd" = "$dir" ] && [ "$got" = "$want" ]; then
    echo "$holder" >"$RUN_DIR/$name.pid"
    echo "[take] $name 认领已在运行的进程 (pid $holder), 已写入 .run/$name.pid"
    return 0
  fi
  echo "[warn] $name 端口 $port 被 pid $holder 占用, 但不是本服务, 不认领。"
  echo "       实际: cwd=${cwd:-?} entry=${got:-?}"
  echo "       期望: cwd=$dir entry=$want"
  echo "       若是终端里的开发服务请先停掉再 start; 确属本服务请手工写 .run/$name.pid。"
  return 1
}

start_one() {
  local def="$1" rest name port dir cmd
  name="${def%%|*}"; rest="${def#*|}"
  port="${rest%%|*}"; rest="${rest#*|}"
  dir="${rest%%|*}"; cmd="${rest#*|}"

  if [ -f "$RUN_DIR/$name.pid" ] && kill -0 "$(cat "$RUN_DIR/$name.pid")" 2>/dev/null; then
    echo "[skip] $name 已在运行 (pid $(cat "$RUN_DIR/$name.pid"))"; return
  fi
  # pid 文件缺失/失效不代表端口空闲: 先反查端口, 能确认是本服务就认领, 而不是直接跳过
  # (不认领就留下"服务活着但没有 pid 文件"的半记账状态 —— stop-all 漏杀、status 误报,
  #  而 rotate_log 又会 mv 掉一个正被打开的日志: 老进程继续往改名后的文件里写,
  #  新建的 logs/$name.log 永远是空的, 看起来像"服务没产出日志")
  if [ -n "$(port_listen "$port")" ]; then
    # takeover_one 返回 1 只代表"没认领上"(它自己已经告警说明原因), 不是致命错误。
    # 但绝不能让它原样透出去: 这里的调用处在 if 的**执行体**里而不是条件里, set -e 会
    # 当场掐断整个脚本 —— `start-all.sh egress-ctl plain-frontend` 会变成"第一个告警、
    # 第二个根本没处理"的半启动(实测踩过)。吞掉返回值, 改用 EXIT_CODE 表达"有问题"。
    if ! takeover_one "$name" "$port" "$dir" "$cmd"; then EXIT_CODE=1; fi
    return 0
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
  bad=0
  for want in "$@"; do
    matched=0
    for s in "${SERVICES[@]}"; do
      if [ "${s%%|*}" = "$want" ]; then start_one "$s"; matched=1; fi
    done
    # 与 stop-all 不同: 那里必须立刻 exit(名字写错却继续=误停别的服务), 这里启动是无害操作,
    # 中途退出反而会让同一行里的后续服务没被拉起(半启动更难排查)。记失败、继续跑完、末尾退出非零。
    if [ "$matched" != "1" ]; then
      echo "[err] 未知服务: $want (可选: $(service_names | tr '\n' ' '))"
      bad=1
    fi
  done
  [ "$bad" = "0" ] || EXIT_CODE=1
fi

echo "--- 状态: scripts/status.sh ---"
exit "$EXIT_CODE"

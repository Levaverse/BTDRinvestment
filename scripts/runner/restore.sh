#!/usr/bin/env bash
# 恢复备份（plan 第 11 节）：默认只恢复到隔离库。要覆盖正式库：先停 runner，并由发起人输入目标库名确认。
# 用法：sudo RESTORE_DATABASE_URL=… scripts/runner/restore.sh <备份文件> <私钥文件>
#       sudo RESTORE_PRODUCTION_DATABASE_URL=… scripts/runner/restore.sh <备份文件> <私钥文件> --overwrite-production
# 两个连接串都由发起人只在这一次命令的环境里临时给（隔离库先按运行手册建好表结构）；私钥文件从发起人自己的介质读，用完不留在服务器上。
# 备份是只含数据的导出（表没有外键和触发器），恢复时先清空备份里出现的那些表，再在一个事务里灌回。
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root

file="${1:-}"; key="${2:-}"; mode="${3:-}"
[ -f "$file" ] && [ -f "$key" ] || die "用法：restore.sh <备份文件> <私钥文件> [--overwrite-production]"
if [ -f "$file.sha256" ]; then sha256sum -c --quiet "$file.sha256" || die "备份的校验值不符"; fi

if [ "$mode" = "--overwrite-production" ]; then
  url="${RESTORE_PRODUCTION_DATABASE_URL:-}"
  [ -n "$url" ] || die "设置 RESTORE_PRODUCTION_DATABASE_URL（只在这次命令里）"
  systemctl is-active --quiet btdr-runner.timer && die "runner 还在运行：先 systemctl stop btdr-runner.timer btdr-runner.service"
  systemctl is-active --quiet btdr-runner.service && die "runner 还在运行"
  target="$(psql "$url" -Atc 'select current_database()')"
  printf '要覆盖正式库。输入目标库名确认：'
  read -r typed
  [ "$typed" = "$target" ] || die "库名不符，没有恢复"
else
  url="${RESTORE_DATABASE_URL:-}"
  [ -n "$url" ] || die "设置 RESTORE_DATABASE_URL（隔离库，不能是正式库）"
  # 不比主机名（同一个库的直连与池化主机名不同）：目标要带隔离库标记，正式库要读得到且不带；读不到就拒绝（运行手册第 5 节）。
  # 正式库的标记在 runner 的环境里读，连接串不经过这个 shell。
  target_marker="$(psql "$url" -Atc "$RESTORE_MARKER_SQL")" || die "读不到目标库的隔离标记，没有恢复"
  prod_marker="$(as_runner bash -c 'psql "$WORKER_LOCK_DATABASE_URL" -Atc "$1"' _ "$RESTORE_MARKER_SQL")" || die "读不到正式库，无法确认目标是隔离库，没有恢复"
  isolation_markers_ok "$target_marker" "$prod_marker" || die "目标不是带标记（btdr.restore_target = isolated）的隔离库，或正式库也带了标记：没有恢复"
fi

plain="$(mktemp)"
trap 'rm -f "$plain"' EXIT
chmod 600 "$plain"
age -d -i "$key" "$file" > "$plain"
tables="$(pg_restore -l "$plain" | awk '$4 == "TABLE" && $5 == "DATA" { printf "%s\"%s\".\"%s\"", sep, $6, $7; sep = ", " }')"
[ -n "$tables" ] || die "备份里没有表数据"
{
  printf 'begin;\ntruncate table %s;\n' "$tables"
  pg_restore --data-only --no-owner --no-privileges -f - "$plain"
  printf 'commit;\n'
} | psql "$url" -v ON_ERROR_STOP=1 -q
if [ "$mode" = "--overwrite-production" ]; then
  say "已覆盖正式库。下一步：以全停状态启动（set-pause.sh all），和交易所再核对一次，发起人用动态码恢复。"
else
  say "已恢复到隔离库。下一步：在隔离库里和交易所核对成交、挂单、余额，补核备份之后的充值、赎回、付款单和链上付款（plan 第 11 节）。"
fi

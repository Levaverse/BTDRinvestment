#!/usr/bin/env bash
# 恢复备份（plan 第 11 节）：默认只恢复到隔离库。要覆盖正式库：先停 runner，并由发起人输入目标库名确认。
# 用法：sudo scripts/runner/restore.sh <备份文件> <私钥文件> [--overwrite-production]
# 连接串由发起人在提示下输入（不回显，不进命令行、不进 shell 历史）；隔离库先按运行手册建好表结构。
# 也可以用环境变量 RESTORE_DATABASE_URL / RESTORE_PRODUCTION_DATABASE_URL 给，但那样会出现在 sudo 的命令行上，不推荐。
# 私钥文件从发起人自己的介质读，用完不留在服务器上。
# 备份是只含数据的导出（表没有外键和触发器），恢复时先清空备份里出现的那些表，再在一个事务里灌回；
# 同一个事务里把 live 的状态改成全停、跟投开关关闭（restore-lockdown.sql），提交之后才算恢复完。
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root

file="${1:-}"; key="${2:-}"; mode="${3:-}"
[ -f "$file" ] && [ -f "$key" ] || die "用法：restore.sh <备份文件> <私钥文件> [--overwrite-production]"
if [ -f "$file.sha256" ]; then sha256sum -c --quiet "$file.sha256" || die "备份的校验值不符"; fi
lockdown="$(dirname "$0")/restore-lockdown.sql"
[ -f "$lockdown" ] || die "缺 restore-lockdown.sql"

# 连接串只放在这个 shell 的变量和导出给 pg-env.mjs 的环境里（第四次审查 F16）。
read_url() {
  local prompt="$2" value="${!1:-}"
  if [ -z "$value" ]; then
    printf '%s' "$prompt" >&2
    read -rs value
    printf '\n' >&2
  fi
  [ -n "$value" ] || die "没有给连接串"
  export BTDR_RESTORE_URL="$value"
}
target_sql() { pg_run BTDR_RESTORE_URL psql -X -At -v ON_ERROR_STOP=1 -c "$1"; }
production_sql() { as_runner node "$CURRENT_LINK/scripts/runner/pg-env.mjs" WORKER_LOCK_DATABASE_URL -- psql -X -At -v ON_ERROR_STOP=1 -c "$1"; }

if [ "$mode" = "--overwrite-production" ]; then
  # 要有 runner 已停的正面证据：定时器和服务都是 inactive（或 failed）。deactivating、查询出错都不算（第四次审查 F11）。
  runner_stopped || die "runner 没有确认停下：先 systemctl stop btdr-runner.timer btdr-runner.service，等它们都是 inactive"
  read_url RESTORE_PRODUCTION_DATABASE_URL "正式库的连接串（不回显）："
  # 目标必须就是 runner 配置的正式库（第四次审查 F12）：两边各读一次身份，完全相同才继续；只比库名不够，同名的别的项目也会通过。
  target_id="$(target_sql "$IDENTITY_SQL")" || die "读不到目标库，没有恢复"
  prod_id="$(production_sql "$IDENTITY_SQL")" || die "读不到 runner 配置的正式库，无法确认目标，没有恢复"
  [ -n "$target_id" ] && [ "$target_id" = "$prod_id" ] || die "目标库不是 runner 配置的正式库：没有恢复"
  target_marker="$(target_sql "$RESTORE_MARKER_SQL")" || die "读不到目标库的隔离标记，没有恢复"
  [ "$target_marker" != "isolated" ] || die "目标带隔离库标记，不是正式库：没有恢复"
  target="${target_id%%|*}"
  printf '要覆盖正式库。输入目标库名确认：'
  read -r typed
  [ "$typed" = "$target" ] || die "库名不符，没有恢复"
else
  read_url RESTORE_DATABASE_URL "隔离库的连接串（不回显）："
  # 不比主机名（同一个库的直连与池化主机名不同）：目标要带隔离库标记，正式库要读得到且不带；读不到就拒绝（运行手册第 5 节）。
  # 正式库的标记在 runner 的环境里读，连接串不经过这个 shell。
  target_marker="$(target_sql "$RESTORE_MARKER_SQL")" || die "读不到目标库的隔离标记，没有恢复"
  prod_marker="$(production_sql "$RESTORE_MARKER_SQL")" || die "读不到正式库，无法确认目标是隔离库，没有恢复"
  isolation_markers_ok "$target_marker" "$prod_marker" || die "目标不是带标记（btdr.restore_target = isolated）的隔离库，或正式库也带了标记：没有恢复"
fi

plain="$(mktemp)"
trap 'rm -f "$plain"' EXIT
chmod 600 "$plain"
age -d -i "$key" "$file" > "$plain"
tables="$(pg_restore -l "$plain" | awk '$4 == "TABLE" && $5 == "DATA" { printf "%s\"%s\".\"%s\"", sep, $6, $7; sep = ", " }')"
[ -n "$tables" ] || die "备份里没有表数据"
# 备份里的表都在同一个业务 schema 里；锁定语句在这个 schema 里执行。
schemas="$(pg_restore -l "$plain" | awk '$4 == "TABLE" && $5 == "DATA" { print $6 }' | sort -u)"
[[ "$schemas" =~ ^business_[a-z]+$ ]] || die "备份里的表不在唯一一个 business_ schema 里"
{
  printf 'begin;\ntruncate table %s;\n' "$tables"
  pg_restore --data-only --no-owner --no-privileges -f - "$plain"
  # 以全停状态启动、跟投开关保持关闭（plan 第 11 节，第四次审查 F13）：和灌回的数据同一个事务提交，
  # 备份里的 live、未暂停、跟投 on 不会生效哪怕一刻。
  printf 'set local search_path to %s, pg_catalog;\n' "$schemas"
  cat "$lockdown"
  printf 'commit;\n'
} | pg_run BTDR_RESTORE_URL psql -X -v ON_ERROR_STOP=1 -q
if [ "$mode" = "--overwrite-production" ]; then
  say "已覆盖正式库：live 已是全停、跟投开关已关。下一步：启动 runner，和交易所再核对一次成交、挂单、余额，补核充值、赎回、付款单和链上付款；有差异就保持全停、跟投开关保持关闭；都对上了再由发起人用动态码恢复。"
else
  say "已恢复到隔离库（live 已标全停、跟投开关已关）。下一步：在隔离库里和交易所核对成交、挂单、余额，补核备份之后的充值、赎回、付款单和链上付款（plan 第 11 节）。"
fi

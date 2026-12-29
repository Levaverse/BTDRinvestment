#!/usr/bin/env bash
# scripts/runner/*.sh 共用的常量与函数（plan 1.6、第 3 节"生产 runner"）。只写路径和变量名，不写任何密钥。
set -euo pipefail

RUNNER_USER="${RUNNER_USER:-btdr-runner}"
CODEX_USER="${CODEX_USER:-btdr-codex}"
AGENT_USER="${AGENT_USER:-agent}"
BASE_DIR="${BASE_DIR:-/opt/btdr}"
REPO_DIR="$BASE_DIR/repo"
RELEASES_DIR="$BASE_DIR/releases"
CURRENT_LINK="$BASE_DIR/current"
PREVIOUS_LINK="$BASE_DIR/previous"
ETC_DIR="${ETC_DIR:-/etc/btdr-runner}"
ENV_FILE="$ETC_DIR/runner.env"
EVIDENCE_FILE="$ETC_DIR/evidence.json"
STATE_DIR="${STATE_DIR:-/var/lib/btdr-runner}"
# 备份目录的每一级上级都归 root、runner 写不了（第四次审查 F15）：不能放在 runner 自己的 $STATE_DIR 下面，
# 否则 runner 能把整个目录挪走、换成自己的，root 的定时备份下一次就写进 runner 控制的路径。
BACKUP_DIR="${BACKUP_DIR:-/var/backups/btdr-runner}"
CODEX_HOME_DIR="${CODEX_HOME_DIR:-/var/lib/btdr-codex}"
CODEX_OUTER="/usr/local/libexec/btdr-codex-exec"
CODEX_INNER="/usr/local/libexec/btdr-codex-inner"
SUDOERS_FILE="/etc/sudoers.d/btdr-codex"
# 生产库的业务 schema（模板的隔离范围：测试 business_test、生产 business_prod）。
PROD_SCHEMA="${PROD_SCHEMA:-business_prod}"
UNIT_DIR="/etc/systemd/system"

say() { printf '%s\n' "$*"; }
die() { printf '拒绝：%s\n' "$*" >&2; exit 3; }

require_root() {
  [ "$(id -u)" -eq 0 ] || die "要用 root 运行（sudo）"
}

# 以 runner 用户、带 runner 的环境文件运行一条命令（环境文件由 systemd 以 root 读出，不经过命令行或 ps）。
as_runner() {
  local cwd="$CURRENT_LINK"
  systemd-run --quiet --wait --pipe --collect \
    -p "User=$RUNNER_USER" -p "Group=$RUNNER_USER" \
    -p "EnvironmentFile=$ENV_FILE" -p "WorkingDirectory=$cwd" \
    -p "Environment=RUNNER_ENV=production" \
    -- "$@"
}

# 授权清单只认 main 上的那一份（AGENTS.md 第 5 节）：先 fetch，再读 origin/main 的 docs/ops/authorizations.md。
# 取最新失败或文件不在就什么都不输出并返回非 0，调用方当作没有授权；不退回读本地旧的 origin/main 或发布目录里的副本（第四次审查 F2）。
AUTH_MARKER="@@BTDR-AUTHORIZATIONS-FROM-ORIGIN-MAIN@@"
main_authorizations() {
  git -C "$REPO_DIR" fetch --quiet origin main 2>/dev/null || return 1
  git -C "$REPO_DIR" show origin/main:docs/ops/authorizations.md 2>/dev/null
}

# runner 用户下的管理命令（src/runner/admin.ts）。核对记录从标准输入传入；要看授权的命令（set-mode、set-follow）
# 后面再接一行 AUTH_MARKER 和刚取到的授权清单（src/runner/evidence.ts#parseAdminInput）。
admin() {
  local evidence="{}" auth=""
  [ -r "$EVIDENCE_FILE" ] && evidence="$(cat "$EVIDENCE_FILE")"
  case "${1:-}" in
    set-mode|set-follow) auth="$(main_authorizations)" || auth="" ;;
  esac
  { printf '%s' "$evidence"; if [ -n "$auth" ]; then printf '\n%s\n%s\n' "$AUTH_MARKER" "$auth"; fi; } \
    | as_runner "$CURRENT_LINK/node_modules/.bin/tsx" --conditions=react-server "$CURRENT_LINK/src/runner/admin.ts" "$@"
}

# runner 的定时器和服务都确实停了：systemctl is-active 只认 inactive、failed；deactivating、activating、查询出错、
# 输出为空都不算已停（第四次审查 F8、F11）。
runner_stopped() {
  local u state
  for u in btdr-runner.timer btdr-runner.service; do
    state="$(systemctl is-active "$u" 2>/dev/null)" || true
    case "$state" in inactive|failed) ;; *) return 1 ;; esac
  done
}

# 停 runner（plan 第 11 节）：systemctl stop 失败，或停完核对不是已停，就拒绝，不往下切发布链接、不改模式。
stop_runner() {
  systemctl stop btdr-runner.timer btdr-runner.service || die "停不下 runner（systemctl stop 失败）：没有切换"
  runner_stopped || die "runner 没有确认停下（定时器或服务不是 inactive）：没有切换"
}

# 跟投回退下限（plan 第 11 节）：runner.env 里配了 FOLLOW_ROLLBACK_FLOOR，要部署或回退到的提交就必须包含它。
# deploy.sh 和 rollback.sh 都走这里（第四次审查 F9）。下限写得不是 40 位提交号、或在仓库里查不到，也拒绝。
check_rollback_floor() {
  local sha="$1" floor
  floor="$(env_value FOLLOW_ROLLBACK_FLOOR)"
  [ -z "$floor" ] && return 0
  [[ "$floor" =~ ^[0-9a-f]{40}$ ]] || die "FOLLOW_ROLLBACK_FLOOR 不是 40 位提交号"
  git -C "$REPO_DIR" merge-base --is-ancestor "$floor" "$sha" 2>/dev/null || die "$sha 早于跟投回退下限 $floor（或查不到下限）"
}

# sudo -l -U <用户> 的输出（LC_ALL=C）里"may run the following commands"之后的规则行，一行一条，去掉缩进。
sudo_rules() {
  printf '%s\n' "$1" | awk 'found && NF { sub(/^[ \t]+/, ""); print } /may run the following commands/ { found = 1 }'
}
# agent 一条 sudo 规则都没有（plan 1.6）：只认 sudo 明说"不允许"，或者列不出任何规则；任何一条（不管是不是 root）都不过（第四次审查 F17）。
sudo_none() {
  printf '%s\n' "$1" | grep -q 'is not allowed to run sudo' && return 0
  printf '%s\n' "$1" | grep -q 'may run the following commands' || return 1
  [ -z "$(sudo_rules "$1")" ]
}
# runner 正好只有一条规则：以 Codex 用户免密码运行内层脚本。多一条（含要密码的、同一行逗号带出的别的命令）都不过。
sudo_only_codex() {
  local rules
  rules="$(sudo_rules "$1")"
  [ "$rules" = "($CODEX_USER) NOPASSWD: $CODEX_INNER" ]
}

# 用环境变量里的连接串运行 psql、pg_dump（第四次审查 F16）：连接串拆成 libpq 的 PG* 环境变量交给子进程，不出现在命令行上。
# 用法：pg_run <放连接串的变量名> <命令> [参数…]
pg_run() {
  local var="$1"; shift
  node "$(dirname "${BASH_SOURCE[0]}")/pg-env.mjs" "$var" -- "$@"
}

# 把 runner.env 里某个变量改成新值（文件保持 root 所有、600）。
set_env_var() {
  local name="$1" value="$2" tmp
  [[ "$name" =~ ^[A-Z_]+$ ]] || die "变量名不合规"
  [[ "$value" =~ ^[A-Za-z0-9._:-]*$ ]] || die "值只许字母、数字和 ._:-"
  tmp="$(mktemp "$ETC_DIR/.runner.env.XXXXXX")"
  chmod 600 "$tmp"
  grep -v "^${name}=" "$ENV_FILE" > "$tmp" || true
  printf '%s=%s\n' "$name" "$value" >> "$tmp"
  mv -f "$tmp" "$ENV_FILE"
  chown root:root "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

# 发布目录：归 root、谁都不能写，但 runner 要能进入和读（mktemp -d 建出来是 700，只去掉写权限不够）。
# 目录 755，文件 644，原来可执行的文件 755。
release_perms() {
  chmod -R u+rwX,go+rX,go-w "$1"
}

# 覆盖正式库时核对目标就是 runner 配置的正式库（第四次审查 F12）：两条连接各读一次库名、库的 oid 和实例启动时间，三者都相同才算同一个库。
# 同名的别的项目、同一项目的分支（隔离库）启动时间不同；同一个库的直连与池化连的是同一个实例，读到的相同。
# 启动时间取 epoch，不受两边会话时区、日期格式设置不同的影响。
IDENTITY_SQL="select current_database() || '|' || (select oid from pg_database where datname = current_database()) || '|' || extract(epoch from pg_postmaster_start_time())::text"

# 隔离库的身份（restore.sh）：不比主机名（同一个库的直连与池化主机名不同）。
# 隔离库建好后由发起人用库主执行一次 alter database <库名> set btdr.restore_target = 'isolated'；正式库永远不设。
# 两边各自读这个标记：目标必须是 isolated，正式库必须读得到且不是 isolated；任一边读不到都由调用方拒绝。
RESTORE_MARKER_SQL="select coalesce(current_setting('btdr.restore_target', true), '')"
isolation_markers_ok() {
  local target="$1" production="$2"
  [ "$target" = "isolated" ] && [ "$production" != "isolated" ]
}

env_value() {
  local name="$1"
  grep -E "^${name}=" "$ENV_FILE" | tail -n1 | cut -d= -f2- || true
}

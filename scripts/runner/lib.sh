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
BACKUP_DIR="$STATE_DIR/backups"
CODEX_HOME_DIR="${CODEX_HOME_DIR:-/var/lib/btdr-codex}"
CODEX_OUTER="/usr/local/libexec/btdr-codex-exec"
CODEX_INNER="/usr/local/libexec/btdr-codex-inner"
SUDOERS_FILE="/etc/sudoers.d/btdr-codex"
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

# runner 用户下的管理命令（src/runner/admin.ts）。核对记录从标准输入传入。
admin() {
  local evidence="{}"
  [ -r "$EVIDENCE_FILE" ] && evidence="$(cat "$EVIDENCE_FILE")"
  printf '%s' "$evidence" | as_runner "$CURRENT_LINK/node_modules/.bin/tsx" --conditions=react-server "$CURRENT_LINK/src/runner/admin.ts" "$@"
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

#!/usr/bin/env bash
# 在 runner 服务器上安装（plan 第 3 节"生产 runner"、1.6）。可重复运行。只建用户、目录、单元和 Codex 命令行；
# 不写密钥（runner.env 由发起人按 docs/ops/runner-runbook.md 手动填），不做 ChatGPT 登录（发起人在 Codex 用户下用设备码做一次）。
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root

CODEX_VERSION="${CODEX_VERSION:?设置 CODEX_VERSION（D1 冒烟验过的 Codex 命令行版本，写进运行手册）}"
REPO_URL="${REPO_URL:?设置 REPO_URL（本仓库的克隆地址）}"
here="$(cd "$(dirname "$0")" && pwd)"

say "== 系统包"
apt-get update -qq
apt-get install -y -qq git postgresql-client age sudo ca-certificates curl >/dev/null

say "== 用户（runner 与 Codex 各一个，和 $AGENT_USER 没有共同的组）"
id "$RUNNER_USER" >/dev/null 2>&1 || useradd --system --user-group --home-dir "$STATE_DIR" --shell /usr/sbin/nologin "$RUNNER_USER"
id "$CODEX_USER" >/dev/null 2>&1 || useradd --system --user-group --create-home --home-dir "$CODEX_HOME_DIR" --shell /bin/bash "$CODEX_USER"

say "== 目录"
install -d -m 755 -o root -g root "$BASE_DIR" "$RELEASES_DIR"
install -d -m 700 -o root -g root "$ETC_DIR"
install -d -m 750 -o "$RUNNER_USER" -g "$RUNNER_USER" "$STATE_DIR"
# 备份目录不在 runner 能写的目录下面（第四次审查 F15）：$STATE_DIR 归 runner，放在它里面 runner 就能把整个目录挪走、换成自己的。
install -d -m 700 -o root -g root "$BACKUP_DIR"
case "$BACKUP_DIR/" in "$STATE_DIR"/*) die "BACKUP_DIR 不能放在 $STATE_DIR 下面" ;; esac
if [ -d "$STATE_DIR/backups" ]; then
  say "注意：旧的备份目录 $STATE_DIR/backups 还在；它在 runner 可写的目录下，里面的文件不再可信。核对校验值后由发起人决定搬到 $BACKUP_DIR 还是删掉。"
fi
install -d -m 700 -o "$CODEX_USER" -g "$CODEX_USER" "$CODEX_HOME_DIR" "$CODEX_HOME_DIR/work" "$CODEX_HOME_DIR/.codex"
[ -f "$ENV_FILE" ] || { install -m 600 -o root -g root /dev/null "$ENV_FILE"; say "已建空的 $ENV_FILE：按运行手册填变量"; }
[ -f "$EVIDENCE_FILE" ] || { printf '{}\n' > "$EVIDENCE_FILE"; chmod 600 "$EVIDENCE_FILE"; }

say "== /proc 以 hidepid=invisible 挂载（别的用户看不到 runner 的进程信息）"
if ! grep -Eq '^proc\s+/proc\s+proc\s+.*hidepid' /etc/fstab; then
  printf 'proc /proc proc defaults,hidepid=invisible 0 0\n' >> /etc/fstab
fi
mount -o remount,hidepid=invisible /proc

say "== 代码仓库（root 所有，$AGENT_USER 只读）"
[ -d "$REPO_DIR/.git" ] || git clone --quiet "$REPO_URL" "$REPO_DIR"
chown -R root:root "$REPO_DIR"
chmod -R go-w "$REPO_DIR"

say "== Codex 命令行（锁定版本 $CODEX_VERSION，装在 $CODEX_USER 下）"
[[ "$CODEX_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "CODEX_VERSION 要写成 x.y.z"
runuser -u "$CODEX_USER" -- bash -c "mkdir -p ~/.local/bin ~/.local/codex && npm install --silent --no-fund --no-audit --prefix ~/.local/codex @openai/codex@$CODEX_VERSION >/dev/null && ln -sf ~/.local/codex/node_modules/.bin/codex ~/.local/bin/codex"
install -m 755 -o root -g root "$here/codex-exec.sh" "$CODEX_OUTER"
install -m 755 -o root -g root "$here/codex-inner.sh" "$CODEX_INNER"
printf '%s ALL=(%s) NOPASSWD: %s\nDefaults:%s env_reset, !setenv\n' "$RUNNER_USER" "$CODEX_USER" "$CODEX_INNER" "$RUNNER_USER" > "$SUDOERS_FILE.tmp"
chmod 440 "$SUDOERS_FILE.tmp"
visudo -cf "$SUDOERS_FILE.tmp" >/dev/null
mv -f "$SUDOERS_FILE.tmp" "$SUDOERS_FILE"

say "== systemd 单元"
for u in btdr-runner.service btdr-runner.timer btdr-backup.service btdr-backup.timer; do
  install -m 644 -o root -g root "$here/systemd/$u" "$UNIT_DIR/$u"
done
systemctl daemon-reload
say "装好了。下一步：填 $ENV_FILE，在 $CODEX_USER 下做一次 codex login --device-auth，再运行 deploy.sh <提交号>。"

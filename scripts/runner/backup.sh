#!/usr/bin/env bash
# 每日备份（plan 第 3 节）：从 Neon 导出 live 数据，用公钥加密后存在 runner 本机，保留 90 份。私钥由发起人保管，不放服务器。
# systemd 定时器每天 21:00（美东）运行；也可以手动：sudo scripts/runner/backup.sh
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root

pub="$(env_value BACKUP_PUBLIC_KEY)"
[ -n "$pub" ] || die "BACKUP_PUBLIC_KEY 没有设置"
[[ "$pub" =~ ^age1[0-9a-z]+$ ]] || die "BACKUP_PUBLIC_KEY 要是 age 公钥"
stamp="$(TZ=America/New_York date +%Y%m%d-%H%M%S)"
out="$BACKUP_DIR/btdr-$stamp.dump.age"
tmp="$(mktemp "$BACKUP_DIR/.partial.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

# 连接串只在 runner 的环境里展开，不出现在命令行上；以后台角色导出，行级权限只放出 live 范围。
as_runner bash -c 'pg_dump --dbname="$WORKER_LOCK_DATABASE_URL" --format=custom --data-only --enable-row-security --no-owner --no-privileges' \
  | age -r "$pub" > "$tmp"
[ -s "$tmp" ] || die "备份是空的"
mv "$tmp" "$out"
chmod 600 "$out"
sha256sum "$out" | tee "$out.sha256" >/dev/null
chmod 600 "$out.sha256"
ls -1t "$BACKUP_DIR"/btdr-*.dump.age 2>/dev/null | tail -n +91 | while read -r old; do rm -f "$old" "$old.sha256"; done
say "BACKUP $(basename "$out") $(cut -d' ' -f1 "$out.sha256")"

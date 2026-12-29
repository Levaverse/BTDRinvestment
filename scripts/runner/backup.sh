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

# 以后台角色导出（行级权限只放出 live 范围）。连接串留在 runner 的环境里，经 pg-env.mjs 拆成 PG* 变量交给 pg_dump，
# 不出现在任何命令行上（第四次审查 F16）。只导出业务 schema（$PROD_SCHEMA）里的业务表：迁移工具的两张账本只授权给迁移角色，
# 后台角色读不到，整库导出会因此失败（第四次审查 F14）；破坏性迁移的备份 schema 也不授给后台角色。
as_runner node "$CURRENT_LINK/scripts/runner/pg-env.mjs" WORKER_LOCK_DATABASE_URL -- \
  pg_dump --format=custom --data-only --enable-row-security --no-owner --no-privileges \
    --schema="$PROD_SCHEMA" --exclude-table="$PROD_SCHEMA._business_migrations" --exclude-table="$PROD_SCHEMA._business_releases" \
  | age -r "$pub" > "$tmp"
[ -s "$tmp" ] || die "备份是空的"
mv "$tmp" "$out"
chmod 600 "$out"
sha256sum "$out" | tee "$out.sha256" >/dev/null
chmod 600 "$out.sha256"
ls -1t "$BACKUP_DIR"/btdr-*.dump.age 2>/dev/null | tail -n +91 | while read -r old; do rm -f "$old" "$old.sha256"; done
say "BACKUP $(basename "$out") $(cut -d' ' -f1 "$out.sha256")"

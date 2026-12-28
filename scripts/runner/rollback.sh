#!/usr/bin/env bash
# 回退到上一个版本（或给定的已部署提交号），以 watch 运行。跟投回退下限见 docs/ops/runner-runbook.md：有人存过钱后不能低于它。
# 用法：sudo scripts/runner/rollback.sh [提交号]
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root

target=""
if [ -n "${1:-}" ]; then
  [[ "$1" =~ ^[0-9a-f]{40}$ ]] || die "要给 40 位提交号"
  target="$RELEASES_DIR/$1"
else
  [ -L "$PREVIOUS_LINK" ] || die "没有上一个版本"
  target="$(readlink -f "$PREVIOUS_LINK")"
fi
[ -d "$target" ] || die "$target 不存在"
floor="$(env_value FOLLOW_ROLLBACK_FLOOR)"
sha="$(basename "$target")"
if [ -n "$floor" ] && ! git -C "$REPO_DIR" merge-base --is-ancestor "$floor" "$sha"; then
  die "$sha 早于跟投回退下限 $floor"
fi

"$(dirname "$0")/check-isolation.sh" || die "隔离检查没过"
systemctl stop btdr-runner.timer btdr-runner.service 2>/dev/null || true
cur="$(readlink -f "$CURRENT_LINK")"
ln -sfn "$target" "$CURRENT_LINK.new" && mv -Tf "$CURRENT_LINK.new" "$CURRENT_LINK"
ln -sfn "$cur" "$PREVIOUS_LINK.new" && mv -Tf "$PREVIOUS_LINK.new" "$PREVIOUS_LINK"
set_env_var RUNNER_REVISION "$sha"
set_env_var TRADING_MODE watch
admin set-mode watch "rollback to $sha" || die "切回 watch 失败"
systemctl start btdr-runner.timer
say "已回退到 $sha，以 watch 运行。"

#!/usr/bin/env bash
# 切换运行模式（plan 1.3）：watch → shadow → trial → live，只能一级一级往上；往下随时可以。
# 用法：sudo scripts/runner/set-mode.sh <watch|shadow|trial|live> [理由]
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root

mode="${1:-}"
shift || true
case "$mode" in watch|shadow|trial|live) ;; *) die "用法：set-mode.sh <watch|shadow|trial|live> [理由]" ;; esac
flags=()
if [ "$mode" = trial ] || [ "$mode" = live ]; then
  "$(dirname "$0")/check-isolation.sh" || die "隔离检查没过"
  flags+=(--isolation-ok)
fi
admin set-mode "$mode" "$@" "${flags[@]}" || exit 3
# 库里的模式与 runner 配置要一致（不一致不下单，src/lib/adapters/exchange#assertMainnetAllowed）。
set_env_var TRADING_MODE "$mode"
# 真实下单闸 ALLOW_MAINNET 由发起人按运行手册另外打开；往下切到 watch、shadow 时这里顺手关上。
if [ "$mode" = watch ] || [ "$mode" = shadow ]; then set_env_var ALLOW_MAINNET false; fi
say "模式已切到 $mode；下一轮 runner 生效。"

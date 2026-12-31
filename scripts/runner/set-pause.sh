#!/usr/bin/env bash
# 在服务器上暂停（plan 第 3 节，CR-002，Q9）：和网页的"暂停全部交易"写同一个暂停状态。buy 只停买，all 买卖都停。
# 只能升级；恢复要在网页上用动态码（plan 1.5）。用法：sudo scripts/runner/set-pause.sh <buy|all> <理由>
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root
level="${1:-}"
shift || true
case "$level" in buy|all) ;; *) die "用法：set-pause.sh <buy|all> <理由>" ;; esac
[ "$#" -ge 1 ] || die "要写理由"
admin set-pause "$level" "$@" || exit 3

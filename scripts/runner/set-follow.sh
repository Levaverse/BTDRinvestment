#!/usr/bin/env bash
# 跟投开关（plan 1.3，CR-002）：off 随时可以；test 只给 V-11；on 要 live、V-11 通过、授权第 16 节第 3、4 行。
# 用法：sudo scripts/runner/set-follow.sh <off|test|on> [理由]
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root
sw="${1:-}"
shift || true
case "$sw" in off|test|on) ;; *) die "用法：set-follow.sh <off|test|on> [理由]" ;; esac
admin set-follow "$sw" "$@" || exit 3
say "跟投开关已设为 $sw。"

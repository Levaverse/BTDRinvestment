#!/usr/bin/env bash
# Exit 0 only when wait-checks.sh recorded an actual failure for this PR.
# Exit 1 for an absent result, timeout, query error, or successful gate.
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }

pr=${1:-}
[[ "$pr" =~ ^[1-9][0-9]*$ ]] || exit 1
result_file=$(git rev-parse --git-path cezar-ci-result)
sha=$(git rev-parse HEAD)
[[ -f "$result_file" && "$(cat "$result_file")" == "red $pr $sha" ]]

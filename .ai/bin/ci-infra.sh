#!/usr/bin/env bash
# Usage: ci-infra.sh quota|wait
# quota: exit 0 only when the current commit's failure was classified infra-quota.
# wait:  exit 0 only when it was classified infra-slot or infra-net.
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }

mode=${1:-}
[[ "$mode" == quota || "$mode" == wait ]] || exit 1
result_file=$(git rev-parse --git-path cezar-ci-result)
class_file=$(git rev-parse --git-path cezar-ci-class)
sha=$(git rev-parse HEAD)
[[ -f "$result_file" && -f "$class_file" ]] || exit 1
read -r state pr result_sha < "$result_file" || exit 1
[[ "$state" == red && "$pr" =~ ^[1-9][0-9]*$ && "$result_sha" == "$sha" ]] || exit 1
read -r class class_pr class_sha _reason < "$class_file" || exit 1
[[ "$class_pr" == "$pr" && "$class_sha" == "$sha" ]] || exit 1
if [[ "$mode" == quota ]]; then [[ "$class" == infra-quota ]]; else [[ "$class" =~ ^infra-(slot|net)$ ]]; fi

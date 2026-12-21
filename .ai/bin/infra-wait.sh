#!/usr/bin/env bash
# Usage: infra-wait.sh <minutes>
# After an infra-slot or infra-net failure: wait, re-check the PR, then rerun only
# the workflow runs bound to the failed named checks. Never edits code and never
# counts as a repair. Exit 1 when the failure is not of that kind, the PR changed,
# or no bound run could be rerun (check the token's Actions permission).
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }

minutes=${1:-}
[[ "$minutes" =~ ^[0-9]{1,2}$ ]] || { echo 'Minutes are required.' >&2; exit 1; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
bash "$here/ci-infra.sh" wait || { echo 'The current commit has no infra-slot or infra-net failure.' >&2; exit 1; }
read -r _state pr sha < "$(git rev-parse --git-path cezar-ci-result)"
events="$(git rev-parse --git-common-dir)/cezar-infra-events.jsonl"
sleep $((10#$minutes * 60))
head=$(timeout 30s gh pr view "$pr" --json headRefOid,state -q 'select(.state=="OPEN") | .headRefOid' 2>/dev/null) || head=''
[[ "$head" == "$sha" && "$(git rev-parse HEAD)" == "$sha" ]] || { echo 'The pull request closed or its head changed while waiting.' >&2; exit 1; }
ids=$(node "$here/classify-failure.mjs" --bound-runs "$pr" "$sha") || ids=''
# The marker time is taken before any rerun is requested, so a result that finishes
# after the request can never look older than the marker.
now=$(date -u +%s)
accepted=()
for id in $ids; do
  [[ "$id" =~ ^[1-9][0-9]*$ ]] || continue
  if timeout 30s gh run rerun "$id" --failed >/dev/null 2>&1; then accepted+=("$id"); fi
done
if (( ${#accepted[@]} == 0 )); then
  printf '{"v":1,"event":"rerun-denied","at":"%s","pr":%s,"sha":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$pr" "$sha" >> "$events"
  echo '重跑被拒或没有可重跑的运行，检查令牌的 Actions 权限。' >&2
  exit 1
fi
printf '%s %s %s %s\n' "$now" "$pr" "$sha" "$(IFS=,; echo "${accepted[*]}")" > "$(git rev-parse --git-path cezar-ci-rerun)"
printf '{"v":1,"event":"rerun","at":"%s","pr":%s,"sha":"%s","runs":[%s]}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$pr" "$sha" "$(IFS=,; echo "${accepted[*]}")" >> "$events"
echo "Waited $minutes minutes and reran ${#accepted[@]} bound runs on $sha."

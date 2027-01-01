#!/usr/bin/env bash
# Usage: wait-checks.sh <pull-request> <minutes>. Zero minutes checks once.
# Exit 0: the required checks of the delivery branch passed on the current, published commit (delivery-base.mjs --required-checks:
# verify, guard, e2e and Vercel on integration; on main the checks its ruleset requires, at least verify and guard).
# Exit 1: a check failed, timed out, or could not be verified. ci-red.sh
# distinguishes an actual failure from an unavailable or incomplete result.
# On a failure it records the result first, then classifies it with classify-failure.mjs (90 s cap).
# When e2e is red it first asks the verified test preview's /api/health?deep=1 (health-probe.mjs); an unavailable probe is ignored.
# The probe runs from a trusted export of origin/main (trusted-export.mjs), never from this worktree, and the preview bypass secret is
# never in this script's environment: it is removed on entry, and only the probe reads it, from its owner-only file (manual B.7).
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }

# The bypass secret must not reach the task's process tree (this script, gh, node ...). It is not used from the environment at all.
if [[ -n ${VERCEL_AUTOMATION_BYPASS_SECRET+x} ]]; then
  unset VERCEL_AUTOMATION_BYPASS_SECRET
  printf '%s\n' 'VERCEL_AUTOMATION_BYPASS_SECRET was set in this environment; it was removed and is not used. Put it in the probe secret file instead (manual B.7).' >&2
fi

pr=${1:-}
minutes=${2:-}
result_file=$(git rev-parse --git-path cezar-ci-result)
head_file=$(git rev-parse --git-path cezar-ci-head)
class_file=$(git rev-parse --git-path cezar-ci-class)
red_file=$(git rev-parse --git-path cezar-ci-red)
rerun_file=$(git rev-parse --git-path cezar-ci-rerun)
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
rm -f -- "$result_file" "$head_file" "$class_file" "$red_file"

finish() {
  printf '%s %s %s\n' "$1" "$pr" "${sha:-none}" > "$result_file"
  printf '%s\n' "$2" >&2
  exit 1
}

[[ "$pr" =~ ^[1-9][0-9]*$ && "$minutes" =~ ^[0-9]{1,3}$ ]] ||
  finish query-error 'A pull request number and a timeout in minutes are required.'
given=${CEZ_BASE:-}
delivery=$(node "$here/delivery-base.mjs") || finish query-error 'The delivery branch could not be read.'
if [[ "${given#origin/}" != "$delivery" ]]; then
  finish query-error 'The CI gate requires a delivery task.'
fi
checks=$(node "$here/delivery-base.mjs" --required-checks) || finish query-error 'The required checks could not be read.'
# 子任务（fix/foundation-<n>，地基修订、勘误、类型同步）：guard 按类别本来就红，e2e 要等批准记录合入后才有槽位，这里只等其余几项；
# 放不放行由合并入口按类别判定（merge-gate.mjs 对这几类另核 e2e），这里只决定什么时候去审查。
if [[ ${CEZ_BRANCH:-} =~ ^fix/foundation-[1-9][0-9]*$ ]]; then
  checks=$(printf '%s' "$checks" | tr ',' '\n' | grep -vxE 'guard|e2e' | paste -sd, -)
  [[ -n $checks ]] || finish query-error 'No checks are left to wait for.'
fi
[[ -n ${CEZ_BRANCH:-} && "$(git branch --show-current)" == "$CEZ_BRANCH" ]] ||
  finish query-error 'The worktree does not match the task branch.'
sha=$(git rev-parse HEAD)
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || finish query-error 'Could not determine the submitted commit.'
# A marker written by infra-wait.sh for this exact PR and commit makes the failures that completed before it stale.
rerun_after=0
if [[ -f "$rerun_file" ]]; then
  read -r t rpr rsha _ < "$rerun_file" || true
  if [[ "$rpr" == "$pr" && "$rsha" == "$sha" && "$t" =~ ^[0-9]{1,12}$ ]]; then rerun_after=$((10#$t)); else rm -f -- "$rerun_file"; fi
fi
deadline=$((SECONDS + 60 * 10#$minutes))

pr_head() {
  local data
  data=$(timeout 20s gh pr view "$pr" --json headRefOid,baseRefName,headRefName,state,isCrossRepository,isDraft 2>/dev/null) ||
    return 1
  jq -er --arg branch "$CEZ_BRANCH" --arg base "$delivery" '
    select(.baseRefName==$base and .headRefName==$branch and
      .state=="OPEN" and .isCrossRepository==false and .isDraft==true)
    | .headRefOid | select(test("^[0-9a-f]{40}$"))' <<< "$data"
}

# The required checks ($checks, comma separated) as {name, url, state}; state is green, red or pending. A failure that completed before the rerun
# marker (infra-wait.sh) is an old verdict and counts as pending; a success is never made stale by it.
checks_jq='
  def named_checks:
    if length!=2 or (.[0]|type)!="array" or (.[1]|type)!="array" or
      (.[0]|length)==0 or (.[1]|length)==0 or
      any(.[0][]; (.check_runs|type)!="array") or any(.[1][]; type!="array")
    then error("invalid response") else . end
    | (.[0] | map(.check_runs[]) | map(select(.head_sha==$sha and .app.slug=="github-actions"))) as $actions
    | (.[1] | add | map(select(.context=="Vercel" and .creator.login=="vercel[bot]")) | first) as $vercel
    | ($checks | split(",")) as $names
    | ($names | map(select(. != "Vercel") | . as $name |
        ($actions | map(select(.name==$name)) | max_by(.id)) as $item |
        { name: $name, url: ($item.details_url // ""), state:
          (if $item.status!="completed" then "pending"
           elif $item.conclusion=="success" then "green"
           elif $after > 0 and (($item.completed_at // "1970-01-01T00:00:00Z") | fromdateiso8601) < $after then "pending"
           elif $item.conclusion=="failure" or $item.conclusion=="timed_out" or
                $item.conclusion=="startup_failure" or $item.conclusion=="action_required" then "red"
           else "pending" end) })) +
      (if ($names | index("Vercel")) == null then [] else
        [{ name: "Vercel", url: ($vercel.target_url // ""), state:
          (if $vercel.state=="success" then "green"
           elif $vercel.state=="failure" or $vercel.state=="error" then "red"
           else "pending" end) }] end);
'

# Keeps the two responses in globals so a red result can be listed and classified from the same data.
fetch_checks() {
  local repo='repos/{owner}/{repo}'
  runs_json=$(timeout 20s gh api "$repo/commits/$sha/check-runs?filter=latest&per_page=100" --paginate --slurp 2>/dev/null) ||
    return 1
  statuses_json=$(timeout 20s gh api "$repo/commits/$sha/statuses?per_page=100" --paginate --slurp 2>/dev/null) ||
    return 1
}

check_state() {
  printf '%s\n%s\n' "$runs_json" "$statuses_json" | jq -ers --arg sha "$sha" --arg checks "$checks" --argjson after "$rerun_after" "$checks_jq"'
    named_checks | map(.state)
    | if any(.[]; .=="red") then "red"
      elif all(.[]; .=="green") then "green"
      else "pending" end'
}

# One line per red named check: "<name> <details_url>" (Vercel: its target_url). Same rules as check_state.
# tr removes the carriage returns a Windows jq adds to its output, since this goes into a file.
red_checks() {
  printf '%s\n%s\n' "$1" "$2" | jq -ers --arg sha "$sha" --arg checks "$checks" --argjson after "$rerun_after" "$checks_jq"'
    named_checks | .[] | select(.state=="red") | .name + " " + .url' | tr -d '\r'
}

# Prints --slot-exhausted when the newest preview-schema status from github-actions says no slot was free.
slot_exhausted() {
  printf '%s\n' "$1" | jq -er '
    add | map(select(.context=="preview-schema" and .creator.login=="github-actions[bot]")) | max_by(.id)
    | select((.description // "") | contains("No free preview schema slot")) | "--slot-exhausted"'
}

# Prints the probe word (ok, db_quota, db_unreachable or something else, which the caller ignores). health-probe.mjs and everything it imports come from
# a fixed commit of origin/main exported outside the worktree (the same pattern as automerge.sh's review check), so a task branch cannot change the code
# that holds the bypass secret. Any failure before the probe runs returns non-zero. Each step has its own time cap.
trusted_probe() (
  boot=''
  trap '[[ -z $boot ]] || rm -rf -- "$boot"' EXIT
  timeout 20s git fetch --no-tags -q origin main >/dev/null 2>&1 || exit 1
  main_sha=$(git rev-parse --verify 'origin/main^{commit}' 2>/dev/null) || exit 1
  [[ "$main_sha" =~ ^[0-9a-f]{40}$ ]] || exit 1
  boot=$(mktemp -d "$(git rev-parse --git-common-dir)/probe-boot-XXXXXX") || exit 1
  git show "$main_sha:.ai/bin/trusted-export.mjs" > "$boot/trusted-export.mjs" 2>/dev/null || exit 1
  trusted=$(timeout 40s node "$boot/trusted-export.mjs" "$main_sha" 2>/dev/null) || exit 1
  [[ -f "$trusted/.ai/bin/health-probe.mjs" ]] || exit 1
  timeout 30s env -u VERCEL_AUTOMATION_BYPASS_SECRET node "$trusted/.ai/bin/health-probe.mjs" "$pr" "$sha" 2>/dev/null
)

while true; do
  [[ "$(git rev-parse HEAD)" == "$sha" ]] || finish query-error 'The local commit changed while waiting for CI.'
  observed=$(pr_head) || finish query-error 'Could not verify the open delivery draft.'
  if [[ "$observed" == "$sha" ]]; then
    fetch_checks || finish query-error 'Could not retrieve the required CI results.'
    state=$(check_state) || finish query-error 'Could not retrieve the required CI results.'
    if [[ "$state" != pending ]]; then
      confirmed=$(pr_head) || finish query-error 'Could not recheck the pull request head.'
      [[ "$confirmed" == "$sha" && "$(git rev-parse HEAD)" == "$sha" ]] ||
        finish query-error 'The pull request commit changed during the CI check.'
      if [[ "$state" == red ]]; then
        printf '%s %s %s\n' red "$pr" "$sha" > "$result_file"
        red_checks "$runs_json" "$statuses_json" > "$red_file" || true
        slot_flag=$(slot_exhausted "$statuses_json") || slot_flag=''
        probe_flag=''
        if grep -q '^e2e ' "$red_file" 2>/dev/null; then
          probe=$(trusted_probe) || probe=unavailable
          case "$probe" in ok|db_quota|db_unreachable) probe_flag="--probe $probe" ;; esac
        fi
        timeout 90s node "$here/classify-failure.mjs" "$pr" "$sha" $slot_flag $probe_flag > /dev/null 2>&1 || true
        printf '%s\n' 'A required check failed on the current commit.' >&2
        exit 1
      fi
      [[ "$state" == green ]] || finish query-error 'Unexpected CI result.'
      printf '%s\n' "$sha" > "$head_file"
      printf 'green %s\n' "$pr" > "$result_file"
      if (( rerun_after > 0 )) && [[ -f "$rerun_file" ]]; then
        printf '{"v":1,"event":"recovered","at":"%s","pr":%s,"sha":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$pr" "$sha" \
          >> "$(git rev-parse --git-common-dir)/cezar-infra-events.jsonl" 2>/dev/null || true
        rm -f -- "$rerun_file"
      fi
      printf '%s\n' "$sha"
      exit 0
    fi
  fi
  remaining=$((deadline - SECONDS))
  (( remaining > 0 )) || finish timeout 'The current commit did not receive all required successful checks before the deadline.'
  if (( remaining < 10 )); then sleep "$remaining"; else sleep 10; fi
done

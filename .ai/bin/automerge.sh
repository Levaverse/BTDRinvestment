#!/usr/bin/env bash
# Usage: automerge.sh <PR> or automerge.sh --disarm [<PR>].
# Exit 0: the reviewed SHA was merged, or disarm found no open PR/safely drafted it.
# Exit 3: the approved commit changed, the PR has conflicts, or it is behind integration and overlaps the new
#         integration changes or touches protected shared files (overlap.mjs says sync-needed). The PR is back in
#         draft; sync the base and review again. module.md counts this as one failed attempt.
# Exit 1: the PR, approval record, or requested operation could not be verified. That includes failing to read
#         integration: stop as blocked. It is not a sync request and is not counted as one.
#         It is also exit 1 when the independent review is invalid (stale head, changes, or a receipt that no longer passes).
# Exit 5: the independent review is still missing, still running or could not be read; retry later. Also exit 5 when
#         MERGE_LOCK_TOKEN is set (merge-pr.sh) and the merge lock was lost before merging; retry without counting a failure.
# Before marking the PR ready it rewrites the title (delivery.sh title); it refuses any PR whose title is still a failure title.
# Being behind is judged from the Git ancestry (base_check), not from GitHub's mergeStateStatus, which may say CLEAN
# when the ruleset does not require an up-to-date branch. A PR that is behind but shares no files with the new
# integration changes, and does not meet new protected shared files, is merged as it is, bound to the reviewed SHA.
# The few seconds between the last base check and the server-side merge stay open here; serializing that window is
# the job of the single merge entry point (merge-pr.sh holds the merge lock and passes its token in MERGE_LOCK_TOKEN).
# This script only keeps the window as short as it can. The delivery branch is CEZ_BASE (integration, or main on the minimal tier).
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }
# shellcheck source=integration-pr.sh
source "$(dirname "$0")/integration-pr.sh"
# shellcheck source=failure-title.sh
source "$(dirname "$0")/failure-title.sh"

fail() {
  printf '%s\n' "$2" >&2
  exit "$1"
}

require_integration_task || fail 1 'Expected a delivery task worktree (the base must be the delivery branch, which is read from origin/main).'
delivery=${CEZ_BASE#origin/}
if [[ ${1:-} == --disarm ]]; then
  pr=${2:-}
  if [[ -z "$pr" ]]; then
    pr=$(timeout 20s gh pr list --head "$CEZ_BRANCH" --state open --limit 2 --json number \
      --jq 'if length==0 then "none" elif length==1 then .[0].number else "ambiguous" end' 2>/dev/null) ||
      fail 1 'Could not determine whether an open PR exists.'
    [[ "$pr" != none ]] || exit 0
  fi
  [[ "$pr" =~ ^[1-9][0-9]*$ ]] || fail 1 'Expected one open pull request.'
  restore_draft "$pr" || fail 1 'Could not confirm a safe draft PR.'
  exit 0
fi

pr=${1:-}
[[ "$pr" =~ ^[1-9][0-9]*$ ]] || fail 1 'A pull request number is required.'
read_approved_sha "$pr" || fail 1 'The approved CI commit record is missing.'
read_integration_pr "$pr" || fail 1 'Could not verify the integration PR.'
if [[ "$pr_state" == MERGED && "$pr_sha" == "$approved_sha" ]]; then
  exit 0
fi
[[ "$pr_state" == OPEN ]] || fail 1 'The integration PR is no longer open.'

# Sets checked_base and base_state (current | behind-clean | behind-overlap).
# Returns 1 when integration cannot be read; that is a query failure, not a sync request.
base_check() {
  local verdict=0
  timeout 30s git fetch --no-tags origin "$delivery" >/dev/null 2>&1 || return 1
  checked_base=$(git rev-parse --verify "origin/$delivery") || return 1
  if git merge-base --is-ancestor "$checked_base" "$approved_sha"; then base_state=current; return 0; fi
  node "$(dirname "$0")/overlap.mjs" "$approved_sha" "$checked_base" >/dev/null 2>&1 || verdict=$?
  case $verdict in 0) base_state=behind-clean ;; 3) base_state=behind-overlap ;; *) return 1 ;; esac
}

# Runs base_check and turns the outcome into exit codes: 1 when the delivery branch cannot be read, 3 when the PR is behind
# and overlaps. Either way the PR goes back to draft first. current and behind-clean carry on.
check_base() {
  if ! base_check; then
    restore_draft "$pr" || fail 1 'Could not safely return the PR to draft.'
    fail 1 "Could not read $delivery; stopped without counting a sync."
  fi
  if [[ "$base_state" == behind-overlap ]]; then
    restore_draft "$pr" || fail 1 'Could not safely return the PR to draft.'
    fail 3 'The PR is behind and overlaps new integration changes; sync and review again.'
  fi
}

# Exit 3 when the approved commit changed or GitHub reports a conflict. With "behind" as $1, a BEHIND report counts
# too: after GitHub refuses the merge request it means the ruleset requires an up-to-date branch again.
check_unchanged() {
  [[ "$pr_state" == OPEN ]] || fail 1 'The integration PR is no longer open.'
  if [[ "$pr_sha" != "$approved_sha" || "$(git rev-parse HEAD)" != "$approved_sha" || "$pr_policy" == DIRTY ||
        ( "${1:-}" == behind && "$pr_policy" == BEHIND ) ]]; then
    restore_draft "$pr" || fail 1 'Could not safely return the changed PR to draft.'
    fail 3 'The PR changed or needs a base sync; review is required again.'
  fi
}

check_approval() {
  check_unchanged
  check_base
  [[ "$pr_auto" == false ]] || fail 1 'The PR still has auto-merge enabled.'
}

if [[ "$pr_auto" == true ]]; then
  restore_draft "$pr" || fail 1 'Could not clear pre-existing auto-merge.'
fi
check_approval
title_phase=module; [[ ${CEZ_BRANCH:-} == report/* ]] && title_phase=report
CEZ_BASE="$CEZ_BASE" bash "$(dirname "$0")/delivery.sh" title "$title_phase" "$pr" >/dev/null || {
  restore_draft "$pr" || true; fail 1 'Could not set the delivery title before merging.'; }
if [[ "$pr_draft" == true ]]; then
  timeout 20s gh pr ready "$pr" >/dev/null 2>&1 || fail 1 'Could not mark the reviewed pull request ready.'
fi
read_integration_pr "$pr" || fail 1 'Could not recheck the ready pull request.'
check_approval
[[ "$pr_draft" == false ]] || fail 1 'Could not confirm the PR is ready.'

# The delivery branch may have moved while the PR was being made ready: look again right before the merge request, at most
# 3 more times. Still moving after that, stop (not a sync request).
rechecks=0
while true; do
  latest=$(timeout 30s git fetch --no-tags origin "$delivery" >/dev/null 2>&1 && git rev-parse --verify "origin/$delivery") || latest=''
  [[ -n "$latest" && "$latest" == "$checked_base" ]] && break
  if (( rechecks >= 3 )); then
    restore_draft "$pr" || fail 1 'Could not safely return the PR to draft.'
    fail 1 "$delivery kept changing; stopped without counting a sync."
  fi
  rechecks=$((rechecks + 1))
  check_base
done

# Independent review (M6-B 2.7b): the approved commit must carry a trusted approval. The check never runs code from this
# worktree (the task branch can change its own copy of review-record.mjs, change-classes.mjs, tier.mjs ...): origin/main is
# refreshed and pinned to one commit, trusted-export.mjs is taken from that commit into a directory outside the worktree and
# run from there, and review-record.mjs verify runs from the export it makes (every import loads from the export as well).
# Called through M6-A's trusted-run.sh (TRUSTED_DIR and TRUSTED_MAIN_SHA set, this script itself inside TRUSTED_DIR) the
# export already exists and is used as it is. Any failure before verify is "could not be read" (exit code 2, below).
review_rc=0
review_out=$(
  trusted=
  main_sha=
  if [[ -n ${TRUSTED_DIR:-} && ${TRUSTED_MAIN_SHA:-} =~ ^[0-9a-f]{40}$ &&
        "$(cd "$(dirname "$0")/../.." 2>/dev/null && pwd -P)" == "$(cd "$TRUSTED_DIR" 2>/dev/null && pwd -P)" ]]; then
    trusted=$TRUSTED_DIR
    main_sha=$TRUSTED_MAIN_SHA
  else
    timeout 30s git fetch --no-tags origin main >/dev/null 2>&1 || { echo 'review: could not refresh origin/main' >&2; exit 2; }
    main_sha=$(git rev-parse --verify 'origin/main^{commit}' 2>/dev/null) || { echo 'review: could not read origin/main' >&2; exit 2; }
    boot=$(mktemp -d "$(git rev-parse --git-common-dir)/review-boot-XXXXXX") || exit 2
    trap 'rm -rf "$boot"' EXIT
    git show "$main_sha:.ai/bin/trusted-export.mjs" >"$boot/trusted-export.mjs" 2>/dev/null || { echo 'review: origin/main has no .ai/bin/trusted-export.mjs' >&2; exit 2; }
    trusted=$(node "$boot/trusted-export.mjs" "$main_sha") || { echo 'review: could not export the trusted copy' >&2; exit 2; }
  fi
  TRUSTED_MAIN_SHA=$main_sha node "$trusted/.github/scripts/review-record.mjs" verify --pr "$pr" --sha "$approved_sha" 2>&1
) || review_rc=$?
case $review_rc in
  0) ;;
  2|3) printf '%s\n' "$review_out" >&2
     fail 5 'Independent review is missing, still running or could not be read; retry later.' ;;
  *) printf '%s\n' "$review_out" >&2
     restore_draft "$pr" || fail 1 'Could not return the unreviewed PR to draft.'
     fail 1 'The approved commit has no valid independent review.' ;;
esac

current_title=$(timeout 20s gh pr view "$pr" --json title --jq .title 2>/dev/null) || current_title=''
if [[ -z "$current_title" ]] || is_failure_title "$current_title"; then
  restore_draft "$pr" || true; fail 1 'The PR title is unreadable or still a failure title; it was not merged.'
fi

# The merge lock (merge-pr.sh) may have expired and been taken over while this script waited: stop before the merge request.
if [[ -n ${MERGE_LOCK_TOKEN:-} ]] && ! node "$(dirname "$0")/claim.mjs" check-lock --base "${CEZ_BASE#origin/}" --token "$MERGE_LOCK_TOKEN" >/dev/null; then
  restore_draft "$pr" || true
  fail 5 'The merge lock was lost; retry later.'
fi

# Immediate merge with a server-side SHA constraint. No queued approval can
# carry forward to a later commit.
merged=$(timeout 20s gh api --method PUT "repos/{owner}/{repo}/pulls/$pr/merge" \
  --field "sha=$approved_sha" --field merge_method=squash --field "commit_title=$current_title (#$pr)" --jq '.merged' 2>/dev/null) || merged=''
if [[ "$merged" == true ]]; then
  exit 0
fi
read_integration_pr "$pr" || fail 1 'Merge outcome could not be confirmed.'
if [[ "$pr_state" == MERGED && "$pr_sha" == "$approved_sha" ]]; then
  exit 0
fi
check_unchanged behind
[[ "$pr_auto" == false ]] || fail 1 'The PR still has auto-merge enabled.'
restore_draft "$pr" || fail 1 'Merge did not complete and draft status could not be restored.'
fail 1 'GitHub did not accept the immediate merge.'

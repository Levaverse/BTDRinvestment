#!/usr/bin/env bash
# Usage: report-facts.sh install [--from <file>]   write docs/run-report.md: the skeleton plus the script-made facts block
#        report-facts.sh check   [--from <file>]   exit 0 only if the facts block is byte-for-byte the one in <file> and nothing else changed
#        report-facts.sh reset   [--from <file>]   undo every change, back to the start commit install recorded, then write the skeleton with "AI narration not generated"
#        report-facts.sh verify                    after the commit: the committed facts block is the one install saved, the start commit is on the delivery
#                                                   branch, and every commit after it touches only docs/run-report.md (no merges)
# install records the commit the branch stood on before the AI ran (<git dir>/cezar-report-start) and a copy of the facts block
# (<git dir>/cezar-report-facts.md). Commits the AI made on its own are undone by reset, which goes back to that commit.
# Run at the root of the report branch worktree (report/YYYY-MM-DD). Without --from the facts file is
# <git common dir>/cezar-report/<date>.md (cloud). Exit 1 when the facts file, the branch or the check does not hold.
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }

START='<!-- run-report:facts:start v1 -->'
END='<!-- run-report:facts:end -->'
report=docs/run-report.md

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

action=${1:-}
shift || true
from=''
while [[ $# -gt 0 ]]; do
  case "$1" in
    --from) [[ $# -ge 2 ]] || fail 'Usage: --from <file>'; from=$2; shift 2 ;;
    *) fail 'Usage: report-facts.sh install|check|reset [--from <file>]' ;;
  esac
done

branch=$(git branch --show-current)
[[ "$branch" =~ ^report/([0-9]{4}-[0-9]{2}-[0-9]{2})$ ]] || fail 'Expected a report/YYYY-MM-DD branch.'
date=${BASH_REMATCH[1]}
start_file=$(git rev-parse --git-path cezar-report-start)
saved_facts=$(git rev-parse --git-path cezar-report-facts.md)
if [[ -z "$from" ]]; then
  if [[ "$action" == verify ]]; then from=$saved_facts; else from="$(git rev-parse --git-common-dir)/cezar-report/$date.md"; fi
fi
[[ -f "$from" ]] || fail "The facts file is missing: $from"

# The block between the markers (markers included), or nothing.
block() {
  awk -v start="$START" -v end="$END" '$0 == start { on = 1 } on { print } $0 == end && on { exit }' "$1"
}

facts=$(block "$from")
[[ -n "$facts" && "${facts##*$'\n'}" == "$END" ]] || fail 'The facts file has no complete facts block.'

# The recorded start commit, or exit 1.
read_start() {
  local value
  [[ -f "$start_file" && ! -L "$start_file" ]] || fail 'The report start commit was not recorded (run report-facts.sh install first).'
  value=$(cat "$start_file")
  [[ "$value" =~ ^[0-9a-f]{40}$ ]] || fail 'The recorded report start commit is invalid.'
  git cat-file -e "$value^{commit}" 2>/dev/null || fail 'The recorded report start commit does not exist.'
  printf '%s\n' "$value"
}

# Every commit after <start> must descend from it, not be a merge, and touch only the report file.
range_clean() {
  local names
  git merge-base --is-ancestor "$1" HEAD || fail 'HEAD no longer descends from the report start commit.'
  [[ -z "$(git rev-list --min-parents=2 "$1..HEAD" --)" ]] || fail 'Merge commits are not allowed on the report branch.'
  names=$(git log --no-renames --format= --name-only "$1..HEAD" -- | sed '/^$/d' | sort -u) || fail 'Could not inspect the report commits.'
  [[ -z "$names" || "$names" == "$report" ]] || fail 'Commits other than docs/run-report.md were made after the report start.'
}

write_skeleton() {
  local conclusion=$1 pending=$2
  mkdir -p docs
  {
    printf '# 总报告：%s\n\n' "$date"
    printf '> 一句话结论：%s\n\n' "$conclusion"
    printf '%s\n\n' "$facts"
    printf '## 需要你决定\n\n%s\n\n' "$pending"
    printf '## 替你做的决定里影响最大的 5 条\n\n%s\n\n' "$pending"
    printf '## 其余\n\n%s\n' "$pending"
    if [[ -f .ai/bin/debt.mjs ]]; then
      local base=${CEZ_BASE:-integration} rendered='' errors reason=''
      base=${base#origin/}
      errors=$(mktemp)
      printf '\n'
      if rendered=$(node .ai/bin/debt.mjs render --head "origin/$base" 2>"$errors"); then
        printf '%s\n' "$rendered"
      else
        reason=$(head -n 1 "$errors" | tr -d '\000-\037' | cut -c1-120 || true)
        printf '审查遗留生成失败：%s\n' "$reason"
      fi
      rm -f -- "$errors"
    fi
  } > "$report"
}

case "$action" in
  install)
    if [[ -e "$start_file" || -L "$start_file" ]]; then
      start=$(read_start)
      range_clean "$start"
    else
      git rev-parse --verify --quiet 'HEAD^{commit}' > "$start_file" || fail 'Could not record the report start commit.'
    fi
    printf '%s\n' "$facts" > "$saved_facts"
    write_skeleton '（AI 待写）' '（AI 待写）'
    ;;
  check)
    [[ -f "$report" ]] || fail 'docs/run-report.md is missing.'
    [[ "$(block "$report")" == "$facts" ]] || fail 'The facts block in docs/run-report.md was changed.'
    git status --porcelain --untracked-files=all | awk -v keep="$report" '{ $1 = ""; sub(/^ /, ""); if ($0 != keep) bad = 1 } END { exit bad }' ||
      fail 'Files other than docs/run-report.md were changed.'
    start=$(read_start)
    range_clean "$start"
    ;;
  verify)
    start=$(read_start)
    base=${CEZ_BASE:-integration}
    base=${base#origin/}
    git merge-base --is-ancestor "$start" "refs/remotes/origin/$base" || fail 'The report start commit is not on the delivery branch.'
    range_clean "$start"
    [[ "$(block <(MSYS_NO_PATHCONV=1 git show "HEAD:$report" 2>/dev/null))" == "$facts" ]] || fail 'The committed facts block is not the one install saved.'
    ;;
  reset)
    start=$(read_start)
    git reset -q --hard "$start" && git clean -fdq
    write_skeleton 'AI 叙述没有生成，以事实表和批次摘要为准。' '（AI 叙述没有生成）'
    ;;
  *) fail 'Usage: report-facts.sh install|check|reset [--from <file>]' ;;
esac

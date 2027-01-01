#!/usr/bin/env bash
# Exit 0: the requested delivery operation was confirmed. Exit 1: stop delivery.
# Foundation repairs (manual E1b "foundation repair task card"): the cockpit opens a new branch for every run, so a repair runs on
# stage-0-<suffix> (Cezar adds the suffix because stage-0 exists). "scope" moves such a fresh branch onto origin/stage-0 (and merges new
# main commits), and refuses while another foundation worktree holds work that is not on origin/stage-0. "land" fast-forwards
# refs/heads/stage-0 on GitHub to the pushed repair head (never forced) and deletes the repair branch; "pr" finds or opens the one
# draft PR whose head is stage-0 and prints its number.
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }
# shellcheck source=failure-title.sh
source "$(dirname "$0")/failure-title.sh"

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

action=${1:-}
phase=${2:-}
branch=${CEZ_BRANCH:-}
[[ -n "$branch" && "$(git branch --show-current)" == "$branch" ]] || fail 'Unexpected task branch.'

case "$phase" in
  foundation)
    base=main
    case "$branch" in
      stage-0) repair=false ;;
      stage-0-*)
        [[ "$branch" =~ ^stage-0-[A-Za-z0-9._-]{1,60}$ ]] || fail 'Invalid foundation repair branch.'
        repair=true
        ;;
      *) fail 'Foundation must use stage-0 or a stage-0-<suffix> repair branch.' ;;
    esac
    pr_head=stage-0
    item=foundation
    note=docs/stage0-report.md
    review_task=stage-0
    ;;
  module)
    base=$(node "$(dirname "$0")/delivery-base.mjs") || fail 'The delivery branch could not be read.'
    case "$branch" in
      module/*) item=${branch#module/}; review_task=$item ;;
      fix/*)
        item=${branch#fix/}
        [[ "$item" =~ -[0-9]+$ ]] || fail 'A fix branch must include its sequence number.'
        review_task="${item%-*}-fix-${item##*-}"
        item=${item%-*}
        ;;
      *) fail 'Expected a module or fix branch.' ;;
    esac
    [[ "$item" =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ ]] || fail 'Invalid module ID.'
    note="docs/decisions/$item.md"
    ;;
  report)
    base=$(node "$(dirname "$0")/delivery-base.mjs") || fail 'The delivery branch could not be read.'
    [[ "$branch" =~ ^report/[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || fail 'Expected a dated report branch.'
    item=report
    note=docs/run-report.md
    ;;
  *) fail 'Unknown delivery phase.' ;;
esac
[[ ${CEZ_BASE:-} == "$base" || ${CEZ_BASE:-} == "origin/$base" ]] || fail 'Unexpected delivery base.'
pr_head=${pr_head:-$branch}

mode_file=$(git rev-parse --git-path cezar-delivery-mode)
# Why a module stopped for a person (park-cause): one fixed code, written by the graph node that leads into prepare_human (or by the decide
# node for its own must_human), copied into the draft's body as <!-- park-cause v1 code=<code> --> so the submit service can read it.
cause_file=$(git rev-parse --git-path cezar-park-cause)
park_cause_valid() {
  case "${1:-}" in
    contract-missing|schema-change|spec-suspect|type-sync|infra|ai-deferred|judge-ask|judge-error|other|must-human:[1-7]) return 0 ;;
  esac
  return 1
}
mode() {
  local value=${1:-}
  if [[ -z "$value" && -f "$mode_file" ]]; then value=$(cat "$mode_file"); fi
  case "$value" in
    handoff|needs-human|blocked) printf '%s\n' "$value" ;;
    '') printf 'blocked\n' ;;
    *) fail 'Invalid delivery mode.' ;;
  esac
}

read_pr() {
  local data values
  data=$(timeout 20s gh pr view "$1" --json baseRefName,headRefName,state,isCrossRepository,isDraft,autoMergeRequest 2>/dev/null) ||
    fail 'Could not read the delivery pull request.'
  values=$(jq -er --arg head "$pr_head" --arg base "$base" '
    select(.baseRefName==$base and .headRefName==$head and .isCrossRepository==false and
      .state=="OPEN" and (.isDraft|type)=="boolean") | [.isDraft,.autoMergeRequest!=null] | @tsv' <<< "$data") ||
    fail 'The pull request is outside this delivery scope.'
  IFS=$'\t' read -r draft auto <<< "$values"
}

# The foundation's own half of "scope": bring a fresh repair branch onto origin/stage-0, then allow one foundation run at a time.
foundation_scope() {
  local has_stage0=false here busy path head name
  if timeout 30s git ls-remote --exit-code --heads origin stage-0 >/dev/null 2>&1; then
    timeout 60s git fetch -q --no-tags origin '+refs/heads/stage-0:refs/remotes/origin/stage-0' >/dev/null 2>&1 || fail 'Could not fetch stage-0.'
    has_stage0=true
  fi
  if [[ "$repair" == true ]]; then
    [[ "$has_stage0" == true ]] || fail 'A repair branch needs origin/stage-0. Deliver the foundation first; if it was never delivered, delete the leftover local stage-0 branch so the cockpit can use that name.'
    if ! git merge-base --is-ancestor refs/remotes/origin/stage-0 HEAD; then
      [[ -z "$(git status --porcelain --untracked-files=no)" ]] || fail 'The repair worktree has changes before the repair starts.'
      [[ "$(git rev-list --count "refs/remotes/origin/$base..HEAD")" == 0 ]] || fail 'The repair branch has commits that are not on stage-0.'
      git reset -q --hard refs/remotes/origin/stage-0 || fail 'Could not move the repair branch onto stage-0.'
      printf 'Repair branch %s now starts at origin/stage-0.\n' "$branch" >&2
    fi
    if ! git merge-base --is-ancestor "refs/remotes/origin/$base" HEAD; then
      if ! git merge -q --no-edit "refs/remotes/origin/$base" >/dev/null 2>&1; then
        git merge --abort >/dev/null 2>&1 || true
        fail 'New commits on main conflict with stage-0. Merge main into stage-0 by hand (manual E2 action 3), then submit the repair again.'
      fi
      printf 'Merged the new commits of %s into %s.\n' "$base" "$branch" >&2
    fi
  fi
  [[ "$has_stage0" == true ]] || return 0
  here=$(git rev-parse --show-toplevel) || fail 'Not inside a repository.'
  busy=$(git worktree list --porcelain | awk -v here="$here" '
    /^worktree /{path=substr($0, 10)}
    /^HEAD /{head=$2}
    /^branch /{ref=$2; if (path != here && (ref == "refs/heads/stage-0" || ref ~ /^refs\/heads\/stage-0-/)) printf "%s\t%s\t%s\n", path, head, substr(ref, 12)}')
  while IFS=$'\t' read -r path head name; do
    [[ -n "$path" ]] || continue
    git merge-base --is-ancestor "$head" refs/remotes/origin/stage-0 2>/dev/null ||
      fail "Another foundation run holds work that is not on origin/stage-0: branch $name in $path. Make sure no foundation task is running in the cockpit, back up that worktree's local/, then remove it with: git worktree remove --force $path"
  done <<< "$busy"
}

# 续做（手册 3.5.3"续做"）：板块分支在远端已经有、而且正好有一个开着的、目标是交付分支的 PR 时，这一次运行接着那个分支做：
# 这个新开的分支还没有自己的提交，就对到远端的头，再合进交付分支的新提交（冲突就停下）；之后推送是快进，Cezar 开 PR 时接过那个 PR。
# 提交服务只在台账记了续做时才会在分支已有开着的 PR 时提交任务（batch-cycle.mjs prepareResume），否则先转待对账。
module_resume() {
  local remote open current carry part original
  [[ "$phase" == module && "$branch" == module/* ]] || return 0
  # Cezar 发现同名分支时给新分支加 -<8 位> 后缀；原分支还有开着的 PR 时，这样的运行接不上它，会从交付分支头整个重写：停下。
  if [[ "$branch" =~ ^(module/[a-z0-9-]+)-[0-9a-f]{8}$ ]]; then
    original=${BASH_REMATCH[1]}
    open=$(timeout 20s gh pr list --head "$original" --base "$base" --state open --limit 3 --json number --jq 'length' 2>/dev/null) ||
      fail 'Could not look up the open pull requests of the module branch.'
    [[ "$open" == 0 ]] || fail "This run got the branch $branch while $original has an open pull request: it would rewrite the earlier work."
  fi
  remote=$(timeout 30s git ls-remote origin "refs/heads/$branch" 2>/dev/null | cut -f1) || fail 'Could not read the remote module branch.'
  [[ -n "$remote" ]] || return 0
  open=$(timeout 20s gh pr list --head "$branch" --base "$base" --state open --limit 3 --json number --jq 'length' 2>/dev/null) ||
    fail 'Could not look up the open pull requests of the module branch.'
  [[ "$open" == 0 ]] && return 0
  [[ "$open" == 1 ]] || fail "More than one open pull request comes from $branch."
  timeout 60s git fetch -q --no-tags origin "+refs/heads/$branch:refs/remotes/origin/$branch" "+refs/heads/$base:refs/remotes/origin/$base" >/dev/null 2>&1 ||
    fail 'Could not fetch the module branch to resume it.'
  current=$(git rev-parse HEAD)
  # 已经包含远端头（本地版在自己的分支上接着做、多了还没推送的提交）：不动，只合交付分支
  if ! git merge-base --is-ancestor "refs/remotes/origin/$branch" HEAD; then
    [[ -z "$(git status --porcelain --untracked-files=no)" ]] || fail 'The worktree has changes before the resume.'
    [[ "$(git rev-list --count "refs/remotes/origin/$base..HEAD")" == 0 ]] || fail 'This run already has commits that are not on the resumed branch.'
    git reset -q --hard "refs/remotes/origin/$branch" || fail 'Could not move the run onto the resumed branch.'
    printf 'Resumed %s at %s (its open pull request is reused).\n' "$branch" "$(git rev-parse --short HEAD)" >&2
    # 提交服务移除旧工作树前存下的审查与判断记录（<公共 git 目录>/resume-carry/<板块>/），拷回这个工作树的 local/：轮次和判断次数接着算
    carry="$(git rev-parse --git-common-dir)/resume-carry/$item"
    if [[ -d "$carry" ]]; then
      mkdir -p local
      for part in review judge; do
        if [[ -d "$carry/$part" ]]; then mkdir -p "local/$part" && cp -R "$carry/$part/." "local/$part/"; fi
      done
      rm -rf -- "$carry"
      printf 'Restored the review and judgement records of the earlier attempt.\n' >&2
    fi
  fi
  if ! git merge-base --is-ancestor "refs/remotes/origin/$base" HEAD; then
    if ! git merge -q --no-edit "refs/remotes/origin/$base" >/dev/null 2>&1; then
      git merge --abort >/dev/null 2>&1 || true
      fail "New commits on $base conflict with the resumed $branch: resolve them on that branch, then submit the module again."
    fi
    printf 'Merged the new commits of %s into %s.\n' "$base" "$branch" >&2
  fi
}

case "$action" in
  scope)
    if [[ "$phase" == foundation ]]; then foundation_scope; fi
    module_resume
    git merge-base --is-ancestor "refs/remotes/origin/$base" HEAD ||
      fail 'The delivery branch does not include its base.'
    ;;
  land)
    [[ "$phase" == foundation ]] || fail 'Only the foundation lands on stage-0.'
    if [[ "$repair" == false ]]; then exit 0; fi
    head=$(git rev-parse HEAD) || fail 'Could not read HEAD.'
    timeout 60s git fetch -q --no-tags origin '+refs/heads/stage-0:refs/remotes/origin/stage-0' >/dev/null 2>&1 || fail 'Could not fetch stage-0.'
    git merge-base --is-ancestor refs/remotes/origin/stage-0 HEAD ||
      fail "stage-0 moved while this repair ran; nothing was pushed to it. The repair stays on $branch."
    pushed=$(timeout 30s git ls-remote origin "refs/heads/$branch" | cut -f1) || fail 'Could not read the pushed repair branch.'
    [[ "$pushed" == "$head" ]] || fail 'The repair branch on origin is not this repair head.'
    timeout 30s gh api -X PATCH "repos/{owner}/{repo}/git/refs/heads/stage-0" -f sha="$head" -F force=false >/dev/null 2>&1 ||
      fail "Could not fast-forward stage-0 to $head. The repair stays on $branch."
    now=$(timeout 30s git ls-remote origin refs/heads/stage-0 | cut -f1) || fail 'Could not read stage-0 back.'
    [[ "$now" == "$head" ]] || fail 'stage-0 on origin does not point at the repair head.'
    timeout 60s git fetch -q --no-tags origin '+refs/heads/stage-0:refs/remotes/origin/stage-0' >/dev/null 2>&1 || true
    if ! timeout 30s gh api -X DELETE "repos/{owner}/{repo}/git/refs/heads/$branch" >/dev/null 2>&1; then
      printf 'stage-0 now points at %s, but the repair branch %s could not be deleted; delete it on GitHub.\n' "$head" "$branch" >&2
    fi
    printf 'stage-0 fast-forwarded to %s.\n' "$head" >&2
    ;;
  pr)
    [[ "$phase" == foundation ]] || fail 'Only the foundation looks up its pull request here.'
    title='Stage 0 foundation draft'
    if [[ "${3:-}" == failure ]]; then title='[未通过] 地基交付受阻（正文更新中）'; fi
    number=$(timeout 20s gh pr list --head stage-0 --base main --state open --limit 2 --json number \
      --jq 'if length==0 then "none" elif length==1 then .[0].number else "ambiguous" end' 2>/dev/null) ||
      fail 'Could not look up the foundation pull request.'
    if [[ "$number" == none ]]; then
      url=$(timeout 30s gh pr create --draft --base main --head stage-0 --title "$title" --body '占位，由 delivery.sh body 覆盖' 2>/dev/null) ||
        fail 'Could not open the foundation draft pull request.'
      number=${url##*/}
    fi
    [[ "$number" =~ ^[1-9][0-9]*$ ]] || fail 'Expected one open foundation pull request.'
    printf '%s' "$number"
    ;;
  park-cause)
    [[ "$phase" == module ]] || fail 'Only module deliveries record a park cause.'
    park_cause_valid "${3:-}" || fail 'Unknown park cause.'
    # The branch goes with the code: a local session reuses one worktree for many modules, and an old code must not follow the next one.
    printf '%s %s\n' "$branch" "$3" > "$cause_file"
    printf '%s\n' "$3"
    ;;
  mode)
    value=$(mode "${3:-}") || exit 1
    printf '%s\n' "$value" > "$mode_file"
    printf '%s\n' "$value"
    ;;
  validate)
    [[ -z "$(git ls-files -u)" ]] || fail 'The worktree has unresolved conflicts.'
    MSYS_NO_PATHCONV=1 git cat-file -e "HEAD:$note" 2>/dev/null && git diff --quiet HEAD -- "$note" ||
      fail 'The delivery note has not been recorded.'
    [[ -f "$note" && ! -L "$note" && -s "$note" ]] || fail 'The delivery note is empty or invalid.'
    changes=$(git diff --no-renames --name-only "refs/remotes/origin/$base"...HEAD --) ||
      fail 'Could not inspect the proposed changes.'
    [[ -n "$changes" ]] || fail 'No delivery changes are present.'
    if [[ "$phase" == report && "$changes" != "$note" ]]; then fail 'Only the final report may be published.'; fi
    # The pushed history, not just the final tree: every commit after the recorded start touches only the report, and the facts block is the saved one.
    if [[ "$phase" == report ]]; then bash "$(dirname "$0")/report-facts.sh" verify || exit 1; fi
    ;;
  draft)
    if [[ "$phase" == module ]]; then exec bash "$(dirname "$0")/automerge.sh" --disarm; fi
    number=$(timeout 20s gh pr list --head "$pr_head" --state open --limit 2 --json number \
      --jq 'if length==0 then "none" elif length==1 then .[0].number else "ambiguous" end' 2>/dev/null) ||
      fail 'Could not verify whether a delivery pull request exists.'
    [[ "$number" != none ]] || exit 0
    [[ "$number" =~ ^[1-9][0-9]*$ ]] || fail 'Expected one open delivery pull request.'
    read_pr "$number"
    if [[ "$auto" == true ]]; then
      timeout 20s gh pr merge "$number" --disable-auto >/dev/null 2>&1 || fail 'Could not disable auto-merge.'
    fi
    if [[ "$draft" == false ]]; then
      timeout 20s gh pr ready "$number" --undo >/dev/null 2>&1 || fail 'Could not restore draft status.'
    fi
    read_pr "$number"
    [[ "$draft" == true && "$auto" == false ]] || fail 'Could not confirm a safe draft.'
    ;;
  title)
    number=${3:-}
    [[ "$number" =~ ^[1-9][0-9]*$ ]] || fail 'A delivery pull request number is required.'
    read_pr "$number"
    new=$(delivery_title "$branch") || fail 'No success title for this branch.'
    current=$(timeout 20s gh pr view "$number" --json title --jq .title 2>/dev/null) || fail 'Could not read the pull request title.'
    if is_failure_title "$current" && [[ "$phase" != report ]]; then
      body=$(mktemp); trap 'rm -f -- "$body"' EXIT
      printf '## 完成内容\n\n见本 PR 的改动与 %s。\n\n## 决策\n\n见 %s。\n\n## 需要地基变更\n\n如有要求，见 %s。\n\n## 卡点\n\n无（本次尝试已通过检查与审查）。\n' "$note" "$note" "$note" > "$body"
      timeout 20s gh pr edit "$number" --title "$new" --body-file "$body" >/dev/null 2>&1 || fail 'Could not rewrite the delivery title.'
    else
      timeout 20s gh pr edit "$number" --title "$new" >/dev/null 2>&1 || fail 'Could not rewrite the delivery title.'
    fi
    printf '%s\n' "$new"
    ;;
  body)
    number=$(printf '%s' "${3:-}" | tr -d '[:space:]')
    [[ "$number" =~ ^[1-9][0-9]*$ ]] || fail 'A delivery pull request number is required.'
    read_pr "$number"
    [[ "$draft" == true && "$auto" == false ]] || fail 'Only a safe draft may be updated.'
    value=$(mode "${4:-}") || exit 1
    case "$value" in
      blocked) title="[未通过] $item"; blocking="本次交付停在检查或审查。处理记录见 $note。" ;;
      needs-human) title="[需要你决定] $item"; blocking="需要维护者决定。推荐与后续步骤见 $note。" ;;
      handoff) title="[待验收] $item"; blocking="待维护者验收草稿。交接步骤见 $note。" ;;
    esac
    body=$(mktemp)
    trap 'rm -f -- "$body"' EXIT
    printf '## 完成内容\n\n本次变更见 PR，交付状态见 %s。\n\n## 决策\n\n见 %s。\n\n## 需要地基变更\n\n如有要求，见 %s。\n\n## 卡点\n\n%s\n' \
      "$note" "$note" "$note" "$blocking" > "$body"
    if [[ "$value" == blocked && -n "${review_task:-}" ]]; then
      # 审查回执被拒、直接转进受阻时，审查者写出的意见原文只留在本工作树的 local/review/ 下（不进仓库）：列出路径，返修时接力（手册"地基返修任务卡"）。
      # 分块审查（手册 3.2）每块的回复在 r<轮次>/chunks/<块>/result.md。
      found=$( { compgen -G "local/review/$review_task/r*/result.md" || true; compgen -G "local/review/$review_task/r*/chunks/*/result.md" || true; } | sort -V | head -n 20) || true
      if [[ -n "$found" ]]; then
        printf '\n审查者写出的意见原文留在本次任务工作树里，不在仓库里；删工作树之前先备份，返修时整理进返修任务卡：\n\n' >> "$body"
        while IFS= read -r path; do printf -- '- `%s`\n' "$path" >> "$body"; done <<< "$found"
      fi
    fi
    if [[ "$value" == needs-human && -f "$note" ]]; then
      # 按行截（不按字节截，避免截断半个汉字）；|| true：节超过 40 行时 awk 收到 SIGPIPE，不能让 pipefail 把整个脚本带停。
      section=$(awk '/^## 人工单[[:space:]]*$/{f=1;print;next} f&&/^## /{exit} f' "$note" | head -n 40) || true
      if [[ -n "$section" ]]; then
        printf '\n%s\n' "$section" >> "$body"
      else
        printf '\n## 人工单\n\n说明文件里没有人工单，见 %s。\n' "$note" >> "$body"
      fi
    fi
    if [[ "$value" == needs-human && "$phase" == module ]]; then
      cause=other
      if [[ -f "$cause_file" ]]; then
        read -r recorded_branch recorded _ < "$cause_file" || true
        if [[ "${recorded_branch:-}" == "$branch" ]] && park_cause_valid "${recorded:-}"; then cause=$recorded; fi
      fi
      printf '\n<!-- park-cause v1 code=%s -->\n' "$cause" >> "$body"
    fi
    timeout 20s gh pr edit "$number" --title "$title" --body-file "$body" >/dev/null 2>&1 ||
      fail 'Could not update the delivery draft.'
    ;;
  log)
    project=${CEZ_PROJECT_ID:-}
    run=${CEZ_RUN_ID:-}
    [[ "$project" =~ ^[A-Za-z0-9_-]{1,100}$ && "$run" =~ ^[A-Za-z0-9_-]{1,100}$ ]] || fail 'Missing run identity.'
    umask 077
    directory="$HOME/cezar-logs/$project"
    mkdir -p "$directory"
    printf -- '- %s · %s · %s · Cezar %s。交付未能确认，详见运行事件和 %s。\n' \
      "$(date -u +'%FT%TZ')" "$item" "$(mode)" "$run" "$note" >>"$directory/blocker-log.md"
    ;;
  notify)
    value=$(mode "${3:-}") || exit 1
    if [[ "$value" == handoff ]]; then value=needs-human; fi
    exec bash "$HOME/cezar-bin/notify.sh" "$item" "$value"
    ;;
  *) fail 'Unknown delivery operation.' ;;
esac

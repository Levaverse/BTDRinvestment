#!/usr/bin/env bash
# Usage: merge-pr.sh <PR> [--as-maintainer --sha <40-hex head>]
# The only merge entry. It always runs from a verified export of origin/main (trusted-run.sh; an inherited TRUSTED_DIR is only reused
# when it is the export of the current origin/main, this script lives in it and its manifest checks out) and asks
# merge-gate.mjs (default mode) from that export before merging. Ordinary module, fix and report PRs
# into integration go through automerge.sh in the task worktree; every other allowed PR is merged at the
# exact head and target the gate allowed. --as-maintainer only works in an interactive terminal, only for
# PRs the default gate hands to the maintainer (handoff: maintainer), and only after merge-gate.mjs
# --as maintainer --expect-head <sha> --expect-target <target> says allow. The gate path and the ordinary path never pass --as.
# Both gate calls are pinned to the PR head and the target tip read just before (--expect-head, --expect-target); a different head or
# target comes back as head-changed/target-changed and the judgment starts over (three tries, then exit 5 moving-target).
# Known limit: GitHub's merge API only pins the PR head (sha=), not the target branch. The target is protected by the merge lock
# (claim.mjs lock-merge, shared with automerge.sh) plus one last ls-remote right before the request, and checked again after the
# merge (merge-gate.mjs --post-merge). A writer that bypasses the lock (a manual merge on the web page, a direct push) can still move the
# target inside that last window; then the merge lands on another commit and only the post-merge warning tells (see step 10 in land()).
# If the merge request went through but the read-back failed (merge-unconfirmed), rerunning sees the PR as already merged and still does the
# unfinished post-merge check from the target saved in the state file (postMerge=pending), so the warning and the notice are not lost.
# Exit 0 merged and read back (an approval-record follow-up has landed too). 1 refused or not verifiable.
# 2 usage. 3 the reviewed commit changed or the PR is behind; sync first. 5 waiting (checks, review,
# approval record, lock or board); rerun later, not a failure. 6 the maintainer must merge.
# The last line of stdout is one JSON object: {"result","pr","head","target","classId","reason","mergeSha","integration","next"}
# MERGE_PR_RESULT_FILE (optional): the last JSON line is also appended to that file (approvals.mjs decide hands its terminal to this script,
# so it cannot read stdout). It is only a copy of the result and changes no decision; the terminal check for --as-maintainer stays as it is.
# Test seams (they only change waiting times, never a decision): MERGE_PR_POLL_SECONDS (default 30, approval-record waits),
# MERGE_PR_READBACK_SECONDS (default 10, between the three read-backs after the merge request), and MERGE_PR_TEST_TERMINAL=yes
# (treat stdin and stdout as a terminal for --as-maintainer: that check only keeps an AI session from calling the mode by
# mistake; it is a convention, not a security boundary).
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }

# A Windows jq ends its lines with CR; strip it here, in bash, without another process.
jq() { local out rc=0; out=$(command jq "$@") || rc=$?; printf '%s\n' "${out//$'\r'/}"; return "$rc"; }

pr='' as_maintainer=false sha_arg=''
head='' target='' class_id='' tier='' merge_method='' follow_up='' merge_sha='' integration='' next_text=''
lock_token='' lock_base='' made_ready=false retry=false gate_json='{}' gate_rc=0
g_decision='' g_reason='' g_handoff='' g_class='' g_tier='' g_follow='' g_method='' g_target='' g_head='' g_review='' g_cap='' g_debt='' g_link=''
pr_state='' pr_base='' pr_head_ref='' pr_head='' pr_cross='' pr_draft='' pr_title='' pr_merge_oid=''
# 绝对路径：批准记录流程会 cd 进临时工作树，相对路径到那里就失效了。
state_dir=$(cd "$(git rev-parse --git-common-dir)" && pwd)/merge-pr
poll=${MERGE_PR_POLL_SECONDS:-30}
readback_wait=${MERGE_PR_READBACK_SECONDS:-10}
conflict_next='同一个 PR、同一目标的批准记录已经在 main 上，绑的是旧头，不能再追加。关闭这个 PR，从当前头另开一个新 PR（新编号就是新键），或等目标前进后再合；不要重复运行批准记录流程'

warn() { printf '%s\n' "$*" >&2; }

# finish <exit code> <result> <reason> [<next step>]：打印最后一行 JSON 并退出（EXIT 钩子会释放合并锁）。
finish() {
  local code=$1 result=$2 why=$3 note=${4:-} json
  json=$(jq -nc --arg result "$result" --arg pr "$pr" --arg head "$head" --arg target "$target" --arg class_id "$class_id" \
    --arg why "$why" --arg merge_sha "$merge_sha" --arg integration "$integration" --arg note "$note" '
    def nul: if . == "" then null else . end;
    { result: $result, pr: (if $pr == "" then null else ($pr | tonumber) end), head: ($head | nul), target: ($target | nul),
      classId: ($class_id | nul), reason: $why, mergeSha: ($merge_sha | nul), integration: ($integration | nul), next: $note }')
  printf '%s\n' "$json"
  # approvals.mjs decide 把终端直接交给本脚本（标准输入、输出都不能是管道），读不到标准输出，所以结果行另存一份到它指定的文件；只是回传结果，不改任何判定，也不替代终端检查。
  if [[ -n ${MERGE_PR_RESULT_FILE:-} ]]; then printf '%s\n' "$json" >> "$MERGE_PR_RESULT_FILE" 2>/dev/null || true; fi
  exit "$code"
}

usage() {
  warn 'Usage: merge-pr.sh <PR> [--as-maintainer --sha <40-hex head>]'
  if [[ $# -gt 0 ]]; then warn "$1"; fi
  exit 2
}

# 门禁路径第 1 步之前（M6-B 2.7b 插入点 b）：极简档目标 main 的板块 PR 到这里，merge-gate.mjs 不查它的审查。
review_gate_module() {
  local review_out review_rc=0
  if [[ $class_id != module ]]; then return 0; fi
  review_out=$(node "$TRUSTED_DIR/.github/scripts/review-record.mjs" verify --pr "$pr" --sha "$head" 2>&1) || review_rc=$?
  printf '%s\n' "$review_out" >&2
  # 退出码与 automerge.sh 里的同一核对一致：3 没有回执（后台启动审查，等）；2 核对自己出错（读不到状态、运行、产物，或用法错）也是等，
  # 不启动审查（缺回执才启动，读不出来不等于没有），不算失败；0 通过；其余（1：头变了、有未处理的意见、回执不合规）拒绝。
  if [[ $review_rc -eq 3 ]]; then
    node "$TRUSTED_DIR/.ai/bin/review-run.mjs" review "$pr" --detached --wait-minutes 0 >&2 || true
    finish 5 waiting review-pending "$(review_next)"
  elif [[ $review_rc -eq 2 ]]; then
    finish 5 waiting review-pending '独立审查的核对这一次没能读出结果（见上面的输出，多半是 GitHub 暂时读不了）：不算失败，稍后原样重跑同一条命令。'
  elif [[ $review_rc -ne 0 ]]; then
    finish 1 refused review-invalid '这个头没有合规的独立审查批准（头变了、有未处理的意见或回执不再合规）：见上面审查核对的输出。'
  fi
}

# 合并锁在每一种退出方式上都释放（10 分钟后也会自己过期）；自举用的临时目录也在这里删掉。
boot_dir=''
release_lock() {
  if [[ -z $lock_token ]]; then return 0; fi
  node "$TRUSTED_DIR/.ai/bin/claim.mjs" unlock-merge --base "$lock_base" --token "$lock_token" >/dev/null 2>&1 ||
    warn 'Warning: the merge lock could not be released; it expires after 10 minutes.'
  lock_token=''
}
drop_boot() { if [[ -n $boot_dir ]]; then rm -rf -- "$boot_dir"; boot_dir=''; fi; }
on_exit() { release_lock; drop_boot; }
trap on_exit EXIT

# origin 的 main 只经这两个函数读：fetch_main 把它抓进 refs/remotes/origin/main，read_main 再按全名精确读这一个引用（git show-ref --verify），
# 核对它指向的是提交，打印提交号；之后的读取、导出、执行一律用这个提交号。从不解析简写 origin/main：同名的标签、本地分支会先于远端跟踪引用匹配，
# 顶替掉真正的 main（同仓库的写入者推一个叫 origin/main 的标签就行）。抓取失败不退回本地残留的引用。
fetch_main() { git fetch --no-tags -q origin +refs/heads/main:refs/remotes/origin/main 2>/dev/null; }
read_main() {
  local line sha
  line=$(git show-ref --verify refs/remotes/origin/main 2>/dev/null) || return 1
  sha=${line%% *}
  [[ $line == "$sha refs/remotes/origin/main" && $sha =~ ^[0-9a-f]{40}$ && $(git cat-file -t "$sha" 2>/dev/null) == commit ]] || return 1
  printf '%s\n' "$sha"
}

# ───────── 0. 可信副本：公开入口一律由固定提交的 origin/main 引导 ─────────
# 环境里继承来的 TRUSTED_DIR、TRUSTED_MAIN_SHA 只是声明，不是证据（旧的 shell、别的任务留下的、被人手写的都可能）。只有下面四条全部满足才复用，
# 子进程递归运行本脚本（批准记录流程 A5）走的就是这条路；任何一条不满足，就忽略这两个变量，从 origin/main 重新引导：
#   a. TRUSTED_MAIN_SHA 是 40 位小写十六进制，TRUSTED_DIR 就是 <git 公共目录>/review-trusted/<这个提交号>（目录名里的提交号与它一致）；
#   b. 本脚本自己就在 TRUSTED_DIR 里（任务工作树里的脚本即使带着这两个变量，也不能凭它们跳过引导）；
#   c. 这个提交号等于刚 fetch 到的 origin/main（按 refs/remotes/origin/main 精确读，不解析简写；旧目录、main 已经前进了都不复用）；
#   d. 目录通过 trusted-export.mjs --verify 的清单校验（提交号一致、文件清单与 git ls-tree 一致、没有多余文件、每个文件的内容哈希相符）；
#      校验工具取自那个提交的 git 对象，不用目录里的那份。
# 重新引导最多嵌套 3 层（MERGE_PR_BOOT_DEPTH）：导出的副本每次都校验不过时拒绝，不会无限地互相引导。
trusted_env_reusable() {
  local sha=${TRUSTED_MAIN_SHA:-} dir=${TRUSTED_DIR:-} self fetched want rc=0
  [[ $sha =~ ^[0-9a-f]{40}$ && -n $dir && -d $dir ]] || return 1
  dir=$(cd "$dir" 2>/dev/null && pwd -P) || return 1
  [[ ${dir##*/} == "$sha" ]] || return 1
  want=$(cd "$(git rev-parse --git-common-dir)/review-trusted/$sha" 2>/dev/null && pwd -P) || return 1
  [[ $dir == "$want" ]] || return 1
  self=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd -P) || return 1
  [[ $self == "$dir" ]] || return 1
  fetch_main || return 1
  fetched=$(read_main) || return 1
  [[ $fetched == "$sha" ]] || return 1
  boot_dir=$(mktemp -d "$(git rev-parse --git-common-dir)/m6a-trusted-tool-XXXXXX") || return 1
  if MSYS_NO_PATHCONV=1 git show "$sha:.ai/bin/trusted-export.mjs" > "$boot_dir/trusted-export.mjs" 2>/dev/null; then
    node "$boot_dir/trusted-export.mjs" --verify "$sha" >/dev/null 2>&1 || rc=$?
  else
    rc=1
  fi
  drop_boot
  return "$rc"
}

if ! trusted_env_reusable; then
  unset TRUSTED_DIR TRUSTED_MAIN_SHA
  boot_depth=${MERGE_PR_BOOT_DEPTH:-0}
  [[ $boot_depth =~ ^[0-9]{1,3}$ ]] || boot_depth=99
  if (( boot_depth >= 3 )); then
    finish 1 refused trusted-copy 'The exported trusted copy did not pass its own check three times in a row; refusing to bootstrap again. Look at .git/review-trusted and the output above.'
  fi
  export MERGE_PR_BOOT_DEPTH=$((boot_depth + 1))
  boot_dir=$(mktemp -d "$(git rev-parse --git-common-dir)/m6a-trusted-run-XXXXXX") || finish 1 refused trusted-copy 'The trusted copy could not be prepared.'
  fetch_main ||
    finish 1 refused trusted-copy 'Could not fetch origin/main, so the trusted copy cannot be exported. Fix the network and rerun.'
  boot_main=$(read_main) ||
    finish 1 refused trusted-copy 'Could not read origin/main, so the trusted copy cannot be exported.'
  MSYS_NO_PATHCONV=1 git show "$boot_main:.ai/bin/trusted-run.sh" > "$boot_dir/trusted-run.sh" 2>/dev/null ||
    finish 1 refused trusted-copy 'origin/main has no .ai/bin/trusted-run.sh yet: merge the change that adds it into main first.'
  boot_rc=0
  bash "$boot_dir/trusted-run.sh" merge-pr.sh "$@" || boot_rc=$?
  exit "$boot_rc"
fi

# ───────── 1. 参数 ─────────
is_terminal() { [[ ( -t 0 && -t 1 ) || ${MERGE_PR_TEST_TERMINAL:-} == yes ]]; }
while (( $# )); do
  arg=$1; shift
  case $arg in
    --as-maintainer) as_maintainer=true ;;
    --sha) if [[ $# -eq 0 ]]; then usage; fi; sha_arg=$1; shift ;;
    -*) usage "Unknown option $arg" ;;
    *) if [[ -n $pr ]]; then usage 'Only one PR number.'; fi; pr=$arg ;;
  esac
done
[[ $pr =~ ^[1-9][0-9]{0,8}$ ]] || usage 'A pull request number is required.'
if [[ $as_maintainer == true ]]; then
  [[ $sha_arg =~ ^[0-9a-f]{40}$ ]] || usage '--as-maintainer needs --sha <the 40-hex head you reviewed>.'
  is_terminal || usage '--as-maintainer only works in an interactive terminal.'
elif [[ -n $sha_arg ]]; then
  usage '--sha only goes with --as-maintainer.'
fi
state_path="$state_dir/$pr.json"
holder=${MERGE_HOLDER:-"$(git config user.name 2>/dev/null || printf merge)-$$"}
holder=${holder//[$'\n\r']/ }

# shellcheck source=failure-title.sh
source "$TRUSTED_DIR/.ai/bin/failure-title.sh"

# ───────── 状态文件：<git common dir>/merge-pr/<PR>.json ─────────
# 一次读出用得到的键（没有状态文件时全空）
s_follow='' s_phase='' s_notified='' s_checked='' s_via='' s_class='' s_merge='' s_head='' s_target='' s_post=''
state_load() {
  local line=''
  s_follow='' s_phase='' s_notified='' s_checked='' s_via='' s_class='' s_merge='' s_head='' s_target='' s_post=''
  if [[ -f $state_path ]]; then
    line=$(jq -r '[.followUp, .recordPhase, .notified, .integrationChecked, .via, .classId, .mergeSha, .head, .target, .postMerge] | map(if . == null or . == false then "" else tostring end) | join("\u0001")' < "$state_path" 2>/dev/null) || line=''
    IFS=$'\001' read -r s_follow s_phase s_notified s_checked s_via s_class s_merge s_head s_target s_post <<< "$line"
  fi
}
# state_set <键> <JSON 值> [<键> <JSON 值>…]
state_set() {
  local file tmp key n=0 expr='.'
  local -a args=()
  file=$state_path
  mkdir -p "$state_dir"
  if [[ ! -f $file ]]; then printf '{}\n' > "$file"; fi
  while (( $# >= 2 )); do
    key=$1; n=$((n + 1))
    args+=(--argjson "v$n" "$2")
    expr+=" | .[\"$key\"] = \$v$n"
    shift 2
  done
  tmp=$(mktemp "$state_dir/.state-XXXXXX")
  jq "${args[@]}" "$expr" < "$file" > "$tmp"
  mv -f "$tmp" "$file"
}
state_new() {   # state_new <via> <phase>
  local file=$state_path
  mkdir -p "$state_dir"
  jq -nc --argjson pr "$pr" --arg head "$head" --arg target "$target" --arg base "$pr_base" --arg class_id "$class_id" --arg tier "$tier" \
    --arg via "$1" --arg phase "$2" --arg follow "$follow_up" '
    def nul: if . == "" then null else . end;
    { pr: $pr, head: $head, target: ($target | nul), base: $base, classId: ($class_id | nul), tier: ($tier | nul), via: $via, phase: $phase,
      followUp: ($follow | nul), recordPhase: (if $follow == "" then null else "pending" end), notified: false, integrationChecked: false }' > "$file.new"
  mv -f "$file.new" "$file"
}

# ───────── 读 PR 与判定 ─────────
read_pr() {
  local data line
  data=$(timeout 30s gh pr view "$pr" --json number,state,baseRefName,headRefName,headRefOid,isCrossRepository,isDraft,title,mergeCommit 2>/dev/null) || return 1
  line=$(jq -er '
    select((.state | IN("OPEN", "MERGED", "CLOSED")) and (.baseRefName | type == "string" and . != "") and (.headRefName | type == "string" and . != "") and
      (.headRefOid | type == "string" and test("^[0-9a-f]{40}$")) and (.isCrossRepository | type == "boolean") and (.isDraft | type == "boolean") and (.title | type == "string"))
    | [.state, .baseRefName, .headRefName, .headRefOid, (.isCrossRepository | tostring), (.isDraft | tostring), (.mergeCommit.oid // ""), .title] | join("\u0001")' <<< "$data") || return 1
  IFS=$'\001' read -r pr_state pr_base pr_head_ref pr_head pr_cross pr_draft pr_merge_oid pr_title <<< "$line"
}

# run_gate [额外参数]：默认模式不带 --as；结果在 gate_json、gate_rc。
run_gate() {
  gate_rc=0
  gate_json=$(node "$TRUSTED_DIR/.github/scripts/merge-gate.mjs" --pr "$pr" "$@" 2>/dev/null) || gate_rc=$?
}
# 判定之前先读一次目标分支现在的提交（结果在 pinned_target），连同 PR 头一起钉给 merge-gate.mjs：判定只对这一个头、这一个目标成立。
# 读不出就拒绝，不退回不钉目标的判定。
pinned_target=''
pin_target() {
  pinned_target=$(timeout 30s git ls-remote origin "refs/heads/$pr_base" 2>/dev/null | cut -f1) || pinned_target=''
  [[ $pinned_target =~ ^[0-9a-f]{40}$ ]] ||
    finish 1 refused target-unreadable "读不出目标分支 $pr_base 现在的提交（检查网络与登录），不能钉住判定的目标：稍后重跑。"
}
# 输出必须恰好一行合法 JSON，decision 与退出码对得上；allow 必须带 40 位的头与目标。
gate_valid() {
  [[ $(printf '%s\n' "$gate_json" | wc -l) -eq 1 ]] || return 1
  jq -e --argjson rc "$gate_rc" '
    type == "object" and (.reason | type == "string") and
    ((.decision == "allow" and $rc == 0) or (.decision == "deny" and $rc == 1) or (.decision == "wait" and $rc == 3)) and
    (if .decision == "allow" then ((.head | type == "string" and test("^[0-9a-f]{40}$")) and (.target | type == "string" and test("^[0-9a-f]{40}$"))) else true end)' \
    <<< "$gate_json" >/dev/null 2>&1
}
# 一次 jq 取出用得到的字段（用 \u0001 分隔，空字段不会被吞掉）。
parse_gate() {
  local line
  line=$(jq -r '[.decision, .reason, .handoff, .classId, .tier, .followUp, .mergeMethod, .target, .head, .checks.review, .checks.migrationCap, .checks.debtG2, .links.pr]
    | map(. // "") | join("\u0001")' <<< "$gate_json") || line=''
  IFS=$'\001' read -r g_decision g_reason g_handoff g_class g_tier g_follow g_method g_target g_head g_review g_cap g_debt g_link <<< "$line"
}
short() { printf '%s' "${1:0:12}"; }

# 通知：云端走服务器上的转发脚本；本地在终端打印并追加到 local/batch/merge-log.md。通知失败不改退出码。
notify() {   # notify <事件名> <一行文字>
  local event=$1 text=$2 project=${CEZAR_PROJECT_NAME:-${CEZ_PROJECT_ID:-}}
  if [[ -f "$HOME/cezar-bin/notify.sh" ]]; then
    printf '%s\n' "$text" | bash "$HOME/cezar-bin/notify.sh" "${project:-project}" "$event" >/dev/null 2>&1 || return 1
  else
    printf '%s\n' "$text" >&2
    mkdir -p local/batch && printf '%s\n' "$text" >> local/batch/merge-log.md || return 1
  fi
}

# 可信入口（云端版服务器，手册 D3 第 1 步"可信入口怎么装"）：判定允许、门禁路径正要合并时，装了入口、入口给这个仓库存了机器账号令牌，
# 就把这个 PR 整个交给入口：它在自己的副本里停在 origin/main，照常重新判定一次再合并。机器账号在越过名单里（守卫为红的修订、进 main 的
# 批准记录、极简档的板块、发布都要它），agent 的开发令牌做不了。审查、检查这些前置留在这边做完；已经在入口里（CEZAR_TRUST_INSIDE）、
# 没装入口（本地版）不转，入口回答"没存令牌"（退出 3）就照旧自己合。
trust_handoff() {
  local entry=${CEZAR_TRUST_ENTRY:-/usr/local/bin/cezar-trust} user=${CEZAR_TRUST_USER:-cezar-trust} repo rc=0
  [[ -z ${CEZAR_TRUST_INSIDE:-} && -f $entry ]] && command -v sudo >/dev/null 2>&1 || return 0
  repo=$(timeout 20s gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null | tr -d '\r') || repo=''
  [[ $repo =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 0
  sudo -n -u "$user" "$entry" has "$repo" >/dev/null 2>&1 || rc=$?
  if [[ $rc -eq 0 ]]; then exec sudo -n -u "$user" "$entry" merge "$repo" "$pr"; fi
  if [[ $rc -ne 3 ]]; then
    finish 1 refused trust-entry "可信入口 $entry 用不了（sudo 要密码，或入口坏了）：按手册 D3 第 1 步\"可信入口怎么装\"核对，再原样重跑。"
  fi
}

# 取合并锁：退出 3 是别人拿着（5 lock-busy），其余失败都是看板读写故障（5 board-unavailable：看板故障只让合并等待，不算失败）。
take_lock() {   # take_lock <目标分支> <头>
  local rc=0 token=''
  token=$(node "$TRUSTED_DIR/.ai/bin/claim.mjs" lock-merge --base "$1" --pr "$pr" --holder "$holder" --head "$2" 2>/dev/null) || rc=$?
  case $rc in
    0) lock_token=$token; lock_base=$1 ;;
    3) finish 5 waiting lock-busy '别的合并正持有合并锁（10 分钟自动过期）：稍后原样重跑同一条命令。' ;;
    *) finish 5 waiting board-unavailable '认领看板暂时读写不了（不算失败）：稍后原样重跑；长时间不好就检查 ops-board 分支与令牌权限。' ;;
  esac
}

# ───────── 合并之后 ─────────
integration_check() {
  local out
  if out=$(git ls-remote --heads origin integration 2>/dev/null); then
    if [[ -n $out ]]; then integration=present; else integration=missing; fi
  else
    integration=unknown
  fi
}

schema_success() {   # S 上最新一条 integration-schema 状态是不是 success
  local latest
  latest=$(timeout 30s gh api "repos/{owner}/{repo}/commits/$1/statuses" 2>/dev/null |
    jq -r '[.[] | select(.context == "integration-schema")] | sort_by(.id // 0) | last | .state // empty' 2>/dev/null) || return 1
  [[ $latest == success ]]
}

# 合并后核对第一父等于判定时的目标（合并已发生，不一致只告警）。
post_merge_check() {
  local rc=0
  if [[ -z $target ]]; then return 0; fi
  node "$TRUSTED_DIR/.github/scripts/merge-gate.mjs" --post-merge --pr "$pr" --expect-target "$target" >/dev/null 2>&1 || rc=$?
  if [[ $rc -ne 0 ]]; then
    state_set postMerge '"target-moved"'
    warn "Warning: the merge commit's first parent is not the target the gate judged (${target:0:12}); the target moved just before the merge. Run a full e2e on the delivery branch."
    notify blocked "PR #$pr 已合并，但合并提交的第一父不是判定时的目标 $(short "$target")：目标在判定与合并之间前进了，请在集成后跑一次完整 e2e 核对。" || true
  else
    state_set postMerge '"ok"'
  fi
}

# 合并已经发生之后：状态文件里没做过的事都做一遍。返回 0；极简档地基修订的批准记录还没落地时返回 5。
post_merge() {
  local follow phase notified checked line link kind extra='' evidence
  state_load
  follow=$s_follow; phase=$s_phase; notified=$s_notified; checked=$s_checked
  link=$g_link
  if [[ -z $link ]]; then link="PR #$pr"; fi
  kind=${class_id:-$s_class}
  # 发布 PR 经维护者路径合并、且只因超预授权由你合：生产迁移不会自动触发
  if [[ $pr_head_ref == integration && $pr_base == main && $g_cap == maintainer && $s_via == maintainer ]]; then
    extra='发布已合并；生产迁移不会自动触发：核对后在 Actions 里手动运行 migrate.yml 的生产模式（附录 B.5）'
    next_text=$extra
  fi
  if [[ $notified != true ]]; then
    if [[ $pr_head_ref =~ ^report/[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
      line="总报告已合入 $pr_base：$link · 合并 $(short "$merge_sha")。请看 docs/run-report.md（结论、要你决定的事、审查遗留都在里面）。"
      if notify report-merged "$line"; then state_set notified true; fi
    elif [[ $pr_base == main ]]; then
      evidence=$(jq -r '[.links // {} | to_entries[] | .value] | join(" ")' <<< "$gate_json" 2>/dev/null) || evidence=''
      line="$link · ${kind:-未分类} · 头 $(short "$head") · 合并 $(short "$merge_sha") · 证据：${evidence:-无}"
      if [[ -n $extra ]]; then line="$line · $extra"; fi
      if notify merged-main "$line"; then state_set notified true; fi
    fi
  fi
  if [[ $pr_head_ref == integration && $pr_base == main && $checked != true ]]; then
    integration_check
    if [[ $integration != present ]]; then
      local rebuild="git push origin $head:refs/heads/integration"
      if [[ $integration == missing ]]; then
        next_text="发布已合并，但 integration 分支不见了：先按 B.6 关掉合并后自动删除头分支，再用发布 PR 的头提交重建：$rebuild（不要从 main 重建）"
      else
        next_text="发布已合并，但读不出 integration 分支是否还在：请核对（不在就按 B.6 关掉合并后自动删除头分支，再 $rebuild 重建，不要从 main 重建）"
      fi
      notify blocked "$next_text" || true
    fi
    state_set integrationChecked true
  fi
  if [[ $follow == approval-record && $phase != done ]]; then
    local rc=0 s=$s_merge
    approval_issue after "$s" || rc=$?
    # 0：记录 PR 刚合并；5：记录早就落地了，不再签发（重跑不会循环签发）。两种都要等到 S 上最新一条 integration-schema 状态是 success 才算落地
    if [[ $rc -eq 0 || $rc -eq 5 ]]; then
      local i landed=false
      for (( i = 0; i < 16; i++ )); do
        if schema_success "$s"; then landed=true; break; fi
        if (( poll > 0 )); then sleep "$poll"; fi
      done
      if [[ $landed == true ]]; then state_set recordPhase '"done"'; else return 5; fi
    fi
  fi
  return 0
}

# ───────── 批准记录流程（不持锁）─────────
# approval_issue <before|after> [<合并提交 S>]：返回 0 记录 PR 已合并；返回 5 记录早已落地（不再签发）；别的失败直接 finish。
approval_issue() {
  local merged=${2:-} rec rc=0 branch="approval/pr-$pr" wt old_head open rec_pr='' reuse=false approval_base
  mkdir -p "$state_dir"
  rec=$(mktemp "$state_dir/record-XXXXXX")
  local -a args=(--pr "$pr" --print-approval --review)
  if [[ -n $merged ]]; then args+=(--merged "$merged"); fi
  node "$TRUSTED_DIR/.github/scripts/release-preview.mjs" "${args[@]}" > "$rec" 2>/dev/null || rc=$?
  case $rc in
    0) ;;
    4) rm -f "$rec"; finish 1 refused approval-record-conflict "$conflict_next" ;;
    5) rm -f "$rec"; return 5 ;;
    *) rm -f "$rec"; finish 1 refused approval-flow '批准记录没能生成（release-preview.mjs --print-approval 出错）：先在终端里单独运行它看原因。' ;;
  esac
  # A2：看远端记录分支与它的开放 PR；要复用就比完整绑定（只比目标会反复复用一条头已变的失效记录）
  fetch_main || { rm -f "$rec"; finish 1 refused approval-flow 'Could not fetch origin/main.'; }
  approval_base=$(read_main) || { rm -f "$rec"; finish 1 refused approval-flow 'Could not read origin/main.'; }
  old_head=$(git ls-remote origin "refs/heads/$branch" 2>/dev/null | cut -f1) || old_head=''
  open=$(timeout 30s gh pr list --head "$branch" --state open --json number --limit 2 2>/dev/null | jq -r '.[0].number // empty') || open=''
  if [[ -n $open ]]; then
    git fetch -q --no-tags origin "refs/heads/$branch:refs/remotes/origin/$branch" 2>/dev/null || true
    MSYS_NO_PATHCONV=1 git show "origin/$branch:.github/release-approvals.json" 2>/dev/null |
      jq -c --argjson n "$pr" '[.approvals[] | select(.pr == $n)] | last // empty' > "$rec.prev" 2>/dev/null || : > "$rec.prev"
    if [[ -s $rec.prev ]] && node --input-type=module -e 'import { pathToFileURL as u } from "node:url"; import fs from "node:fs"; const { sameApprovalBinding: s } = await import(u(process.argv[1] + "/.github/scripts/change-classes.mjs").href); const r = f => JSON.parse(fs.readFileSync(f, "utf8")); process.exit(s(r(process.argv[2]), r(process.argv[3])) ? 0 : 1)' "$TRUSTED_DIR" "$rec.prev" "$rec" >/dev/null 2>&1; then
      reuse=true; rec_pr=$open
    else
      timeout 30s gh pr close "$open" >/dev/null 2>&1 || true
      if [[ -n $old_head ]]; then git push -q "--force-with-lease=refs/heads/$branch:$old_head" origin ":refs/heads/$branch" >/dev/null 2>&1 || true; fi
    fi
  elif [[ -n $old_head ]]; then
    git push -q "--force-with-lease=refs/heads/$branch:$old_head" origin ":refs/heads/$branch" >/dev/null 2>&1 || true
  fi
  rm -f "$rec.prev"
  if [[ $reuse != true ]]; then
    # A3、A4：最新 main 上的工作树，追加记录，推送，开记录 PR
    wt="$state_dir/approval-$pr"
    if [[ -e $wt ]]; then git worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt"; git worktree prune >/dev/null 2>&1 || true; fi
    git worktree add -q --detach "$wt" "$approval_base" >/dev/null 2>&1 || { rm -f "$rec"; finish 1 refused approval-flow 'Could not prepare the approval record worktree.'; }
    local url='' pushed=false name email
    name=$(git config user.name 2>/dev/null || printf merge-pr); email=$(git config user.email 2>/dev/null || printf 'merge-pr@localhost')
    if ( cd "$wt" &&
         git switch -q -C "$branch" &&
         node -e 'const fs = require("fs"); const f = ".github/release-approvals.json"; const data = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : { approvals: [] }; data.approvals.push(JSON.parse(fs.readFileSync(process.argv[1], "utf8"))); fs.writeFileSync(f, JSON.stringify(data, null, 2) + "\n")' "$rec" &&
         git add .github/release-approvals.json &&
         git -c "user.name=$name" -c "user.email=$email" commit -q -m "chore(release): 批准记录 PR #$pr" &&
         git push -q -u origin "$branch" ) >/dev/null 2>&1; then
      pushed=true
      url=$(cd "$wt" && timeout 60s gh pr create --base main --head "$branch" --title "chore(release): 批准记录 PR #$pr" --body '由 merge-pr.sh 按 independent-review 生成（M5 2.3a 第 23 项）。' 2>/dev/null) || url=''
    fi
    git worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt"
    git worktree prune >/dev/null 2>&1 || true
    rm -f "$rec"
    if [[ $pushed != true || ! ${url##*/} =~ ^[1-9][0-9]*$ ]]; then
      finish 1 refused approval-flow '批准记录分支没能推送或没能开 PR（别人刚推过同名分支？）：原样重跑同一条命令。'
    fi
    rec_pr=${url##*/}
  else
    rm -f "$rec"
  fi
  # A5：对记录 PR 递归运行本入口（子进程，目标 main，另一把锁），退出 5 就继续等，最多 20 分钟
  local i child
  for (( i = 0; i < 40; i++ )); do
    child=0
    bash "$TRUSTED_DIR/.ai/bin/merge-pr.sh" "$rec_pr" >&2 || child=$?
    case $child in
      0) return 0 ;;
      5) if (( poll > 0 )); then sleep "$poll"; fi ;;
      *) finish 1 refused approval-flow "批准记录 PR #$rec_pr 没能合并（退出码 $child）：先看它自己的输出。" ;;
    esac
  done
  finish 5 waiting approval-record-pending "批准记录 PR #$rec_pr 还在等检查或锁：稍后原样重跑同一条命令。"
}

# ───────── 路径 ─────────
undo_ready() {
  if [[ $made_ready == true ]]; then
    timeout 20s gh pr ready "$pr" --undo >/dev/null 2>&1 || warn 'Warning: could not return the PR to draft.'
    made_ready=false
  fi
}

# 把失败标题改成交付标题（失败标题的 PR 同时换正文，报告除外），再读一次；读不出或仍是失败标题就拒绝。
fix_title() {
  local want body item note current
  want=$(bash "$TRUSTED_DIR/.ai/bin/failure-title.sh" title-for "$pr_head_ref" 2>/dev/null) || want=''
  if [[ -n $want && $want != "$pr_title" ]]; then
    # The foundation PR (stage-0) keeps its body: it is the handoff note pointing at docs/stage0-report.md, not a board's failure note; only the title changes.
    if is_failure_title "$pr_title" && [[ ! $pr_head_ref =~ ^report/ && $pr_head_ref != stage-0 ]]; then
      case $pr_head_ref in
        module/*) item=${pr_head_ref#module/} ;;
        fix/*) item=${pr_head_ref#fix/}; item=${item%-*} ;;
        *) item=$pr_head_ref ;;
      esac
      note="docs/decisions/$item.md"
      body=$(mktemp)
      printf '## 完成内容\n\n见本 PR 的改动与 %s。\n\n## 决策\n\n见 %s。\n\n## 需要地基变更\n\n如有要求，见 %s。\n\n## 卡点\n\n无（本次尝试已通过检查与审查）。\n' "$note" "$note" "$note" > "$body"
      timeout 20s gh pr edit "$pr" --title "$want" --body-file "$body" >/dev/null 2>&1 || true
      rm -f "$body"
    else
      timeout 20s gh pr edit "$pr" --title "$want" >/dev/null 2>&1 || true
    fi
  fi
  current=$(timeout 20s gh pr view "$pr" --json title --jq .title 2>/dev/null | tr -d '\r') || current=''
  if [[ -z $current ]] || is_failure_title "$current"; then
    undo_ready
    finish 1 refused failure-title 'PR 标题读不出，或仍是失败标题（[未通过]、[需要你决定]、[待验收]…）：先把标题改成交付标题再合并。'
  fi
  pr_title=$current
}

# 门禁路径第 1 到 13 步与维护者路径第 2、3 步共用（维护者路径取锁之前的人工证据判定由调用方做完）。via 是 gate 或 maintainer。
# 头或目标变了就把 retry 置真并返回，由主循环从判定表第 2 行重来；别的结果都直接 finish。
land() {
  local via=$1 base_before readable=false i rc why ls_out
  base_before=$pr_base
  take_lock "$pr_base" "$head"
  # 2. 重读 PR：仍开着、头等于判定的 head、目标分支没变
  if ! read_pr || [[ $pr_state != OPEN || $pr_head != "$head" || $pr_base != "$base_before" ]]; then
    release_lock; retry=true; return 0
  fi
  # 3. 在任务工作树里运行时，本地提交与已审提交都必须等于判定的头
  if [[ $via == gate && -n ${CEZ_BRANCH:-} && $CEZ_BRANCH == "$pr_head_ref" ]]; then
    local ci_file ci_head='' local_head
    ci_file=$(git rev-parse --git-path cezar-ci-head)
    if [[ -f $ci_file ]]; then ci_head=$(<"$ci_file"); fi
    local_head=$(git rev-parse HEAD 2>/dev/null) || local_head=''
    if [[ $local_head != "$head" || $ci_head != "$head" ]]; then
      finish 3 sync head-changed '任务工作树里的提交或已审提交与判定的头不一致：先同步任务分支、重新等检查，再重跑。'
    fi
  fi
  # 3a. 在可信入口里（CEZAR_TRUST_INSIDE）：改护栏文件的 PR 不经入口合并，交给你。钉在判定的目标与头上核对（入口开头那次按 PR 当时的文件
  #   列表，拦不住之后又推上来的提交）：入口运行的就是 main 上的这些代码，main 上的它们只能由你改。进 main 的批准记录那一个文件除外。
  if [[ -n ${CEZAR_TRUST_INSIDE:-} ]]; then
    local changed guarded
    changed=$(timeout 60s gh api "repos/{owner}/{repo}/compare/$target...$head" --jq 'if (.files | length) >= 300 then error("too many files") else .files[].filename end' 2>/dev/null) || {
      release_lock; finish 6 maintainer guardrail-unverifiable '可信入口核对不了这个 PR 改了哪些文件（读不到，或超过 300 个）：交给你合并。'; }
    guarded=$(grep -E '^(\.github/|\.ai/|\.claude/|\.codex/|\.gemini/)|^(AGENTS|CLAUDE|GEMINI)\.md$|^docs/(tier\.md|ops/authorizations\.md|review-scope\.md)$' <<< "$changed" || true)
    if [[ -n $guarded && $guarded != .github/release-approvals.json ]]; then
      release_lock; finish 6 maintainer guardrail-change '这个 PR 改了护栏文件（.ai/、.github/、AGENTS.md、档位、授权或审查范围）：可信入口不合，交给你合并。'
    fi
  fi
  # 4. 极简档目标 main：PR 分支要先合进 main 的最新头
  if [[ $via == gate && $tier == minimal && $pr_base == main ]]; then
    git fetch -q --no-tags origin main >/dev/null 2>&1 || true
    git fetch -q --no-tags origin "refs/pull/$pr/head" >/dev/null 2>&1 || true
    if ! git cat-file -e "$head^{commit}" 2>/dev/null || ! git merge-base --is-ancestor "$target" "$head" 2>/dev/null; then
      finish 3 sync behind '先把 main 的最新头合进 PR 分支（或按 requeue 同步），再重跑'
    fi
  fi
  # 5. 标题
  fix_title
  # 6. 草稿转就绪，再读：头变了就撤回
  if [[ $pr_draft == true ]]; then
    timeout 20s gh pr ready "$pr" >/dev/null 2>&1 || finish 1 refused merge-refused 'Could not mark the PR ready.'
    made_ready=true
    if ! read_pr; then undo_ready; finish 1 refused pr-unreadable 'Could not recheck the PR after marking it ready.'; fi
    if [[ $pr_head != "$head" ]]; then undo_ready; finish 3 sync head-changed 'PR 的头在转就绪之后变了：重新等检查和审查，再重跑。'; fi
    if [[ $pr_draft == true ]]; then undo_ready; finish 1 refused merge-refused 'The PR is still a draft.'; fi
  fi
  # 7. 发布 PR：M5 没给债务门结果时的后备。放在最后的锁核对与目标核对之前：它最长要 30 秒，不能夹在"最后一次读目标"与合并请求之间。
  if [[ $via == gate && $pr_head_ref == integration && $pr_base == main && $g_debt != pass && -f $TRUSTED_DIR/.ai/bin/debt.mjs ]]; then
    rc=0
    node "$TRUSTED_DIR/.ai/bin/debt.mjs" check --gate G2 --ref "$head" >/dev/null 2>&1 || rc=$?
    if [[ $rc -ne 0 ]]; then
      undo_ready
      case $rc in 1) why=debt-blocking ;; 2) why=debt-ledger-missing ;; 3) why=debt-ledger-stale ;; *) why=debt-gate-unavailable ;; esac
      finish 1 refused "$why" '审查遗留（债务门）没过：先处理审查遗留台账。'
    fi
  fi
  # 8. 锁还在吗（旧持有者在锁被接管后恢复，到这里停下）
  if ! node "$TRUSTED_DIR/.ai/bin/claim.mjs" check-lock --base "$lock_base" --token "$lock_token" >/dev/null 2>&1; then
    undo_ready
    lock_token=''
    finish 5 waiting lock-lost '合并锁已经丢了（过期被别人接管）：稍后原样重跑，不算失败。'
  fi
  # 9. 合并方式取判定值，没有时按后备表（main-lock 只允许 merge commit）
  if [[ -z $merge_method ]]; then
    if [[ $pr_base == integration || $tier == minimal ]]; then merge_method=squash; else merge_method=merge; fi
  fi
  # 10. 最后一次读目标并核对：目标必须还是判定时钉住的那个提交，否则不发合并请求，撤回就绪、解锁、回到判定重来。
  #   GitHub 的合并接口（PUT pulls/<n>/merge）只认 PR 头（sha=），没有"目标分支必须还在这个提交"的参数，合并请求本身约束不了目标。
  #   所以靠四层缩小窗口：①判定时就把头和目标钉给 merge-gate.mjs（--expect-head、--expect-target）；②目标分支上的合并都经 claim.mjs lock-merge 串行
  #   （本入口与 automerge.sh 用同一把锁，取到锁之后才重读 PR）；③这次读取排在所有准备动作（债务门后备、锁核对、方式选择）之后，紧挨着合并请求，
  #   中间只剩写状态文件；④合并后用 merge-gate.mjs --post-merge 核对第一父。窗口是这一次 ls-remote 到合并请求之间的几百毫秒，不是零：
  #   不经这把锁写目标分支的人（网页上手动合并、有越过权限的直接推送）仍可能在其中让目标前进，那时合并已经落在别的提交上，只能靠第④层事后告警，
  #   要在目标分支上跑一次完整 e2e 核对。
  ls_out=$(timeout 30s git ls-remote origin "refs/heads/$pr_base" 2>/dev/null | cut -f1) || ls_out=''
  if [[ $ls_out != "$target" ]]; then undo_ready; release_lock; retry=true; return 0; fi
  # 11. 状态文件，紧接着合并请求，带 sha=头。postMerge=pending 记下"合并后的第一父核对还没做"：合并请求成功但读回失败时，重跑走"已合并"，
  #   按这里存下的目标（target）补做那一次 --post-merge，告警与通知不会因此丢掉（post_merge_check 做完把它改成 ok 或 target-moved）。
  state_new "$via" merging
  state_set postMerge '"pending"'
  timeout 60s gh api --method PUT "repos/{owner}/{repo}/pulls/$pr/merge" -f "sha=$head" -f "merge_method=$merge_method" -f "commit_title=$pr_title (#$pr)" >/dev/null 2>&1 || true
  # 12. 不论响应如何都读回（最多 3 次，间隔 10 秒）
  for (( i = 0; i < 3; i++ )); do
    if read_pr; then readable=true; break; fi
    if (( readback_wait > 0 )); then sleep "$readback_wait"; fi
  done
  if [[ $readable != true ]]; then
    finish 1 refused merge-unconfirmed '合并请求发出后读不回 PR 状态：状态文件留着，原样重跑同一条命令会按"已合并"补做后续，不会再发合并请求。'
  fi
  if [[ $pr_state != MERGED ]]; then
    undo_ready
    finish 1 refused merge-refused 'GitHub 没有接受合并请求（头、目标或规则集不符）：PR 已转回草稿。'
  fi
  if [[ $pr_head != "$head" ]]; then
    finish 1 refused merge-unconfirmed 'PR 已合并，但合并时的头与判定的头不一致：先核对 PR 页面。'
  fi
  merge_sha=$pr_merge_oid
  made_ready=false
  state_set phase '"merged"' mergeSha "\"$merge_sha\""
  # 13. 解锁，做合并后的事
  release_lock
  post_merge_check
  rc=0
  post_merge || rc=$?
  if [[ $rc -eq 5 ]]; then
    finish 5 waiting approval-record-pending '修订已合并，批准记录还没落地（等发布链补发一次信号运行）：稍后原样重跑同一条命令接着做。'
  fi
  finish 0 merged ok "$next_text"
}

# 普通路径（integration 上的板块、返修与报告 PR）：取锁，调用可信副本里的 automerge.sh，不论结果都解锁。
ordinary_path() {
  local rc=0 errors review_tier=''
  if [[ -z ${CEZ_BRANCH:-} || $CEZ_BRANCH != "$pr_head_ref" || "$(git branch --show-current)" != "$CEZ_BRANCH" ]]; then
    finish 1 refused needs-task-worktree "普通板块、返修和报告 PR 要在它自己的任务工作树里合并：cd 到 $pr_head_ref 的工作树（CEZ_BASE、CEZ_BRANCH 取自 local/env.sh），再运行 bash .ai/bin/merge-pr.sh $pr。"
  fi
  take_lock "$pr_base" "$head"
  if [[ $pr_head_ref =~ ^report/[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
    state_new gate merging
    state_set classId '"report"'
    # 独立审查（M6-B 2.7b 插入点 d）：高保障档 integration 规则集要求 independent-review，报告 PR 不审查，只发 exempt 状态
    review_tier=$(node "$TRUSTED_DIR/.github/scripts/review-record.mjs" tier 2>/dev/null | tr -d '\r') || review_tier=''
    if [[ $review_tier == high ]]; then
      node "$TRUSTED_DIR/.ai/bin/review-run.mjs" exempt "$pr" >&2 ||
        finish 5 waiting review-pending '高保障档的报告 PR 还没拿到 exempt 状态：稍后原样重跑同一条命令。'
    fi
  fi
  errors=$(mktemp)
  MERGE_LOCK_TOKEN=$lock_token bash "$TRUSTED_DIR/.ai/bin/automerge.sh" "$pr" 2> "$errors" || rc=$?
  cat "$errors" >&2
  case $rc in
    0)
      rm -f "$errors"
      if read_pr && [[ $pr_state == MERGED ]]; then
        merge_sha=$pr_merge_oid
        if [[ $pr_head_ref =~ ^report/[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
          state_set phase '"merged"' mergeSha "\"$merge_sha\""
          release_lock
          post_merge || true
        fi
      fi
      finish 0 merged ok "$next_text"
      ;;
    3) rm -f "$errors"; finish 3 sync head-changed '被审的提交变了、有冲突，或 PR 落后且与交付分支的新改动重叠：先同步任务分支，再重新检查、重新审查。' ;;
    5)
      if grep -q 'merge lock was lost' "$errors"; then rm -f "$errors"; finish 5 waiting lock-lost '合并锁已经丢了：稍后原样重跑，不算失败。'; fi
      rm -f "$errors"
      finish 5 waiting review-pending '独立审查还没好（缺记录、在运行或读不出）：稍后原样重跑同一条命令。' ;;
    *) rm -f "$errors"; finish 1 refused merge-refused 'automerge.sh 拒绝了这次合并（原因见上面的输出）。' ;;
  esac
}

maintainer_next() {   # maintainer_next <原因码>
  case $1 in
    maintainer-required) printf '%s' "要你合并：先用 node .ai/bin/approvals.mjs digest 和 decide；要手动合并，在你的终端运行 bash .ai/bin/merge-pr.sh $pr --as-maintainer --sha $head。它会先用 merge-gate.mjs --as maintainer 替你核对审查、证据、批准记录、债务门和迁移安全性，缺哪一项会拒绝并写明原因（只改档位或授权文件的 PR 不需要审查，你自己看改动）" ;;
    migration-cap) printf '%s' "发布 PR 只因新增迁移数超出预授权上限停下（审查、检查、债务门、迁移安全性都已通过）：核对后运行 bash .ai/bin/merge-pr.sh $pr --as-maintainer --sha $head，合并后自己触发 migrate.yml 的生产模式（附录 B.5；你触发不受上限限制，但要求同一提交的 e2e 已绿）" ;;
    *) printf '%s' "要你合并（$1）：先用 node .ai/bin/approvals.mjs digest 和 decide；要手动合并，运行 bash .ai/bin/merge-pr.sh $pr --as-maintainer --sha $head" ;;
  esac
}
review_next() { printf '%s' "审查已在后台启动（或已在运行），稍后原样重跑 bash .ai/bin/merge-pr.sh $pr"; }

# 判定 wait review-pending：启动后备审查（M6-B 2.7b 插入点 c），退出 5。审查命令退出 20（例如作者家族不明）时，它最后一行原因写进 next。
start_review() {
  local started=0 out last
  out=$(node "$TRUSTED_DIR/.ai/bin/review-run.mjs" review "$pr" --detached --wait-minutes 0 2>&1) || started=$?
  printf '%s\n' "$out" >&2
  if [[ $started -eq 20 ]]; then
    last=${out##*$'\n'}
    finish 5 waiting review-pending "审查没能自动启动（$last）：补上 --author <作者家族> 手动发起审查，之后原样重跑 bash .ai/bin/merge-pr.sh $pr"
  fi
  finish 5 waiting review-pending "$(review_next)"
}

# 维护者路径第 1 步（取锁之前）：人工证据判定只有一份，merge-gate.mjs --as maintainer。之后的头、目标、合并方式都取这次输出。
# 头钉成 --sha（你看过的那个），目标钉成默认判定读到的那个；目标在两次判定之间前进了就回到判定表第 2 行重来（retry 置真），头变了才拒绝。
maintainer_gate() {
  local decision why
  [[ $target =~ ^[0-9a-f]{40}$ ]] || finish 1 refused gate-output 'merge-gate.mjs 没有给出 40 位的目标提交，无法钉住目标。'
  run_gate --as maintainer --expect-head "$sha_arg" --expect-target "$target"
  gate_valid || finish 1 refused gate-output 'merge-gate.mjs --as maintainer 的输出不是一行合法的 JSON，或与退出码对不上。'
  parse_gate
  decision=$g_decision; why=$g_reason
  head=$g_head; target=$g_target; class_id=$g_class; tier=$g_tier; merge_method=$g_method; follow_up=$g_follow
  case $decision in
    allow)
      [[ $head == "$sha_arg" ]] || finish 1 refused gate-output 'merge-gate.mjs 返回的头不等于 --sha。' ;;
    wait)
      if [[ $why == review-pending ]]; then start_review; fi
      finish 5 waiting "$why" '等检查出结果，再原样重跑同一条命令。' ;;
    *)
      case $why in
        target-changed) retry=true ;;
        head-changed) finish 1 refused head-changed 'PR 的头在你看过之后变了：重新看一遍改动，再用新的头运行' ;;
        maintainer-config-mixed) finish 1 refused maintainer-config-mixed '这个 PR 同时改了档位或授权文件和别的文件：拆成只改配置文件的 PR' ;;
        approval-record-missing) finish 1 refused approval-record-missing "高保障档的地基修订要你先生成批准记录：node .github/scripts/release-preview.mjs --pr $pr --print-approval --review，把记录追加进 main 的 .github/release-approvals.json（附录 B.5），再重跑" ;;
        approval-record-conflict) finish 1 refused approval-record-conflict "$conflict_next" ;;
        *) finish 1 refused "$why" "判定没通过：$why。这条路径一项不少地核对审查、证据、债务门和迁移安全性（只有'超预授权上限'不比），先按原因修" ;;
      esac ;;
  esac
}

record_rounds=0

# ───────── 判定表第 2 到 14 行（头或目标变了就从第 2 行重来，最多 3 次）─────────
evaluate() {
  local decision why handoff rc
  # 2
  read_pr || finish 1 refused pr-unreadable 'gh pr view 读不出这个 PR：检查登录与网络后重跑。'
  head=$pr_head
  # 3
  [[ $pr_cross == false ]] || finish 1 refused cross-repository '跨仓库的 PR 不合并。'
  # 4
  if [[ $pr_state == MERGED ]]; then
    merge_sha=$pr_merge_oid
    state_load
    class_id=$s_class
    if [[ -n $s_head ]]; then head=$s_head; fi
    if [[ -n $s_target ]]; then target=$s_target; fi
    if [[ -f $state_path && -z $s_merge ]]; then state_set mergeSha "\"$merge_sha\"" phase '"merged"'; fi
    # 合并请求发出过、第一父核对还没做（PUT 成功但读回失败，这一次重跑才看到已合并）：按状态文件里存的判定时目标补做，退出码不变，告警与通知照发。
    if [[ $s_post == pending ]]; then post_merge_check; fi
    rc=0
    post_merge || rc=$?
    if [[ $rc -eq 5 ]]; then finish 5 waiting approval-record-pending '修订已合并，批准记录还没落地：稍后原样重跑同一条命令接着做。'; fi
    finish 0 merged already-merged "$next_text"
  fi
  # 5
  [[ $pr_state == OPEN ]] || finish 1 refused closed 'PR 已关闭、没有合并。'
  # 6
  node "$TRUSTED_DIR/.github/scripts/merge-gate.mjs" --self-check >/dev/null 2>&1 ||
    finish 1 refused trusted-copy '可信副本自检没通过（main 上缺依赖文件，例如 .ai/bin/debt.mjs）：先让缺的文件合进 main，再重跑。'
  # 7：判定带着头和目标一起钉住（--expect-head、--expect-target）；判定读到的头或目标与钉住的不同，说明在读 PR 之后又前进了，回到第 2 行重来
  pin_target
  run_gate --expect-head "$head" --expect-target "$pinned_target"
  gate_valid || finish 1 refused gate-output 'merge-gate.mjs 的输出不是一行合法的 JSON，或与退出码对不上。'
  parse_gate
  decision=$g_decision; why=$g_reason; handoff=$g_handoff
  class_id=$g_class; tier=$g_tier; follow_up=$g_follow; merge_method=$g_method; target=$g_target
  if [[ -n $g_head ]]; then head=$g_head; fi
  if [[ $decision == deny && ( $why == head-changed || $why == target-changed ) ]]; then retry=true; return 0; fi
  # 8
  if [[ $handoff == maintainer || $as_maintainer == true ]]; then
    if [[ $handoff == maintainer && $as_maintainer == true ]]; then
      maintainer_gate
      if [[ $retry == true ]]; then return 0; fi
      land maintainer
      return 0
    elif [[ $handoff == maintainer ]]; then
      finish 6 maintainer "$why" "$(maintainer_next "$why")"
    fi
    finish 1 refused not-maintainer-item '维护者模式只用于默认判定交给你的项（改档位或授权文件、高保障档里守卫为红的类别与豁免文件、超预授权的发布）；这个 PR 不是，报告 PR 也不例外。'
  fi
  # 9
  if [[ $why == ordinary-path || ( ( $class_id == module || $class_id == report ) && $pr_base == integration ) ]]; then
    ordinary_path
  fi
  # 10
  if [[ $decision == wait ]]; then
    if [[ $why == review-pending ]]; then start_review; fi
    finish 5 waiting "$why" '等检查出结果，再原样重跑同一条命令。'
  fi
  # 11
  if [[ $why == approval-record-missing ]]; then
    if [[ $g_review != pass ]]; then
      finish 5 waiting review-pending "要先有通过的严格审查，批准记录才能签发：先等审查（后台审查已在运行，或补 --author 手动发起），再原样重跑。"
    fi
    record_rounds=$((record_rounds + 1))
    if (( record_rounds > 2 )); then finish 1 refused approval-flow '批准记录签发了两轮，判定仍报缺记录：先对照 release-preview.mjs --print-approval 的输出与 main 上 .github/release-approvals.json。'; fi
    rc=0
    approval_issue before || rc=$?
    retry=true
    return 0
  fi
  # 11a
  if [[ $why == behind ]]; then finish 3 sync behind '先把 main 的最新头合进 PR 分支（或按 requeue 同步），再重跑'; fi
  # 11b
  if [[ $why == approval-record-conflict ]]; then finish 1 refused approval-record-conflict "$conflict_next"; fi
  # 12
  if [[ $decision == deny ]]; then finish 1 refused "$why" "判定没通过：$why。"; fi
  # 13
  if [[ $decision == allow ]]; then
    review_gate_module
    trust_handoff
    land gate
    return 0
  fi
  # 14
  finish 1 refused gate-output 'merge-gate.mjs 给了不认识的判定。'
}

attempts=0
while true; do
  attempts=$((attempts + 1))
  if (( attempts > 3 )); then finish 5 waiting moving-target '头或目标在判定与合并之间一直在变：稍后原样重跑同一条命令。'; fi
  retry=false
  evaluate
  if [[ $retry != true ]]; then finish 1 refused gate-output 'merge-pr.sh ended without a result (this is a bug).'; fi
done

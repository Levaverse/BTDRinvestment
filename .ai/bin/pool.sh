#!/usr/bin/env bash
# 池位与工作树。用法：
#   bash .ai/bin/pool.sh prepare [<工作树目录>] [<环境文件>]   复制测试环境、按锁文件装依赖（原 setup-worktree.sh）
#   bash .ai/bin/pool.sh claim <池位 1-6> <分支> [--base origin/<分支>] [--no-prepare] [--env <环境文件>]
#   bash .ai/bin/pool.sh check <分支> [<完整提交号>]           在池位根目录运行，核对这里就是领到的池位
#   bash .ai/bin/pool.sh release <池位 1-6> [--abandon]
#   bash .ai/bin/pool.sh status
#   bash .ai/bin/pool.sh sync-home [--follow integration|main]
#   bash .ai/bin/pool.sh audit [--precheck]          只读盘点：全部工作树和 module/*、fix/* 本地分支，给建议命令，不删任何东西
# 退出码：0 成功或无事可做；1 拒绝或核对失败，现场不变；2 用法错误；4 池位已建好但核对或准备环境失败，现场保留。
# 支持：Linux、Windows Git Bash；macOS 需 GNU coreutils【待验证】。只读 GitHub（gh pr list），不合并、不推送、不改 GitHub。
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }

POOL_DIR=local/pool
SLOTS="1 2 3 4 5 6"
PROTECTED_BRANCHES="main integration smoke-base stage-0"
# 游离 HEAD 的池位一律不由普通 release 回收（判定表第 7 条）：说明文字是常量，release --abandon 靠它放行（cmd_release 的 case），改字时两处一起改。
MSG_DETACHED_KEEP='游离池位请先把提交落到分支再回收（或 --abandon）'
die() { printf '%s\n' "$2" >&2; exit "$1"; }
usage() { grep '^#   bash' "$0" >&2; exit 2; }

# ---------------------------------------------------------------------------
# 公共函数（8.2 sync-home、3.5 audit、3.7 audit --precheck 复用）。
# 注意：在 `$(...)`、`if`、`||` 里调用的函数里 set -e 不生效，所以下面这些函数都自己检查每一步的结果。
# ---------------------------------------------------------------------------

# 进程启动一次 git 在 Windows 上要几百毫秒，所以主副本根、--git-common-dir 和工作树登记各只读一次（require_main_root、load_worktrees 填）。
MAIN_ROOT=''
COMMON_DIR=''
WT_LOADED=0
WT_RECORDS=()
# release 回收游离 HEAD 的池位时占着的那个池位的 HEAD.lock（reclaim_final 占，删除成功或任何失败都清；退出时也清，见 pool_lock 的 trap）。
HEAD_LOCK_FILE=''

# 主副本根目录：git rev-parse --show-toplevel 的原样输出（Git 规范化的写法）。
main_root() {
  if [[ -n "$MAIN_ROOT" ]]; then printf '%s\n' "$MAIN_ROOT"; else git rev-parse --show-toplevel; fi
}
common_dir() {
  if [[ -n "$COMMON_DIR" ]]; then printf '%s\n' "$COMMON_DIR"; else git rev-parse --path-format=absolute --git-common-dir; fi
}

# 两个路径是不是同一个写法；Windows（msys、cygwin）下盘符和目录名的大小写不区分。
same_path() {
  [[ "$1" == "$2" ]] && return 0
  case "${OSTYPE:-}" in
    msys*|cygwin*) [[ "${1,,}" == "${2,,}" ]] ;;
    *) return 1 ;;
  esac
}

# 只在主副本根目录放行：不是工作树（--git-dir 等于 --git-common-dir），也不嵌套在别的仓库里
# （local/run/ 的执行副本、local/pool/ 下的东西都会被拒）。
require_main_root() {
  local info gd outer top=''
  gd=''
  info=$(git rev-parse --path-format=absolute --show-toplevel --git-dir --git-common-dir 2>/dev/null) || info=''
  { read -r top; read -r gd; read -r COMMON_DIR; } <<<"$info" || true
  outer=$(git -C .. rev-parse --is-inside-work-tree 2>/dev/null) || outer=''
  if [[ -z "$top" || -z "$gd" || "$gd" != "$COMMON_DIR" || "$outer" == true ]]; then
    COMMON_DIR=''
    die 1 '只能在主副本根目录运行（这里是池位、执行副本或嵌套在别的仓库里的克隆）。'
  fi
  MAIN_ROOT=$top
}

# 锁：<git-common-dir>/pool.lock 目录，mkdir 抢锁；claim、release、sync-home 进入时调用，退出时（含 die）自动删。
pool_lock() {
  local lock owner
  lock="$(common_dir)/pool.lock"
  if ! mkdir -- "$lock" 2>/dev/null; then
    owner=$(cat -- "$lock/owner" 2>/dev/null) || owner='未知'
    die 1 "另一个 pool.sh 正在运行（$owner）；确认没有在运行后删掉目录 $lock"
  fi
  POOL_LOCK_DIR=$lock
  trap 'rm -rf -- "$POOL_LOCK_DIR"; if [[ -n "${HEAD_LOCK_FILE:-}" ]]; then rm -f -- "$HEAD_LOCK_FILE"; fi' EXIT
  printf 'pid=%s cmd=%s time=%s\n' "$$" "${cmd:-?}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$lock/owner" || true
}

# 池位路径：<主副本根>/local/pool/<n>；<n> 只能是 1 到 6。
slot_path() {
  [[ "${1:-}" =~ ^[1-6]$ ]] || die 2 '池位只能是 1 到 6。'
  printf '%s/%s/%s\n' "$(main_root)" "$POOL_DIR" "$1"
}

claim_file() { printf '%s/pool/%s.claim\n' "$(common_dir)" "$1"; }
# 读领用记录里的某一项（branch、start、base、time）；没有记录或没有这一项时输出空。
claim_get() {
  local f key=$2 line
  f=$(claim_file "$1") || return 0
  [[ -f "$f" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    if [[ "$line" == "$key="* ]]; then printf '%s\n' "${line#*=}"; return 0; fi
  done < "$f"
  return 0
}

# git worktree list 的记录，NUL 分隔（-z，中文和空格路径不会被转义）；Git 太旧不认 -z 时退回逐行输出。
worktree_records() {
  git worktree list --porcelain -z 2>/dev/null ||
    git -c core.quotepath=false worktree list --porcelain | tr '\n' '\0'
}

# 读一次登记表放进 WT_RECORDS；增删工作树之后要再调用一次。在 `$(...)` 里调用的函数读不到之后才读的表，所以调用方先读。
load_worktrees() {
  local rec
  WT_RECORDS=()
  while IFS= read -r -d '' rec; do WT_RECORDS+=("$rec"); done < <(worktree_records)
  WT_LOADED=1
}

# 该路径是否登记为工作树：和 `worktree <路径>` 行逐字相等（两边都是 Git 输出的写法）。
registered() {
  local want=$1 rec
  ((WT_LOADED)) || load_worktrees
  for rec in "${WT_RECORDS[@]}"; do
    if [[ "$rec" == 'worktree '* ]] && same_path "${rec#worktree }" "$want"; then return 0; fi
  done
  return 1
}

# 别的工作树是否已经检出了该分支。
branch_checked_out() {
  local want="branch refs/heads/$1" rec
  ((WT_LOADED)) || load_worktrees
  for rec in "${WT_RECORDS[@]}"; do
    [[ "$rec" == "$want" ]] && return 0
  done
  return 1
}

# 远程跟踪引用（origin/<名>）对应的提交号：只认完整引用名 refs/remotes/origin/<名> 本身，不走 Git 的简写规则
# （简写会先匹配同名的标签和本地分支，让 origin/main 指到别的提交）。引用不存在、不是提交时输出空。
# 引用只读一次：git show-ref --verify 要求精确的引用路径，一步取出它的对象号；之后全程按这个对象号（全长十六进制，永远按对象号解析，
# 不再回到引用名）取提交。不能先验证存在、再 git rev-parse 完整引用名：引用在两步之间被清掉时，rev-parse 会退回别的写法，
# 例如一个叫 refs/remotes/origin/main 的本地分支（refs/heads/refs/remotes/origin/main）。
remote_commit() {
  local ref="refs/remotes/$1" out oid
  out=$(git show-ref --verify -- "$ref" 2>/dev/null) || return 0
  out=${out%$'\r'}
  oid=${out%% *}
  [[ "${out#* }" == "$ref" && "$oid" =~ ^[0-9a-f]{40,64}$ ]] || return 0
  oid=$(git rev-parse --verify -q "$oid^{commit}" 2>/dev/null) || oid=''
  [[ -z "$oid" ]] || printf '%s\n' "$oid"
}

# 当前档位：minimal、two-layer 或 unknown。参数是已经解析好的 origin/main 提交号（remote_commit origin/main 读出的那个，claim 就这么传）：
# 档位就读这个提交上的 docs/tier.md，不经 Git 的引用简写（同名的本地分支、标签不能改档位）。
# 不给参数时自己用 remote_commit 读一次 origin/main 的提交号（sync-home 这样调用）；读不到提交号、tier.mjs 读不出
# （没有 tier.mjs、node 报错、输出不是这两个词）一律 unknown。给了参数就只认这个参数，哪怕是空串（claim 第一次读 origin/main 没读到时就这样传）：
# 空串不能让它再去读一次引用（再读一次读到的可能是另一个提交，与调用方手里的"没读到"对不上，也违背"每个远程引用只读一次"）。
read_tier() {
  local oid out
  if (($# > 0)); then oid=$1; else oid=$(remote_commit origin/main); fi
  [[ "$oid" =~ ^[0-9a-f]{40,64}$ ]] || { printf '%s\n' unknown; return 0; }
  out=$(node --input-type=module -e 'import { pathToFileURL } from "node:url"; const m = await import(pathToFileURL(process.argv[1]).href); console.log(m.allowsDirectMain(m.readTier(process.argv[2])) ? "minimal" : "two-layer");' "$(main_root)/.github/scripts/tier.mjs" "$oid" 2>/dev/null) || out=''
  out=${out%$'\r'}
  case "$out" in
    minimal|two-layer) printf '%s\n' "$out" ;;
    *) printf '%s\n' unknown ;;
  esac
}

# 一次查询返回的 PR 行数上限：查到的行数达到它，就当结果可能被截断（不完整）。
PR_LIMIT=200

# 分支的 PR 证据（只读 gh）。输出一行：ERROR | NONE | OPEN <编号> | DONE <编号> | AHEAD。
# 只认同仓库（isCrossRepository 为 false）、分支名完全相同的 PR；gh 失败、超时、行格式不对、开放 PR 的查询结果不完整，一律 ERROR（调用方判"保留"）。
# 分两次查：① 开放的 PR 单独查（--state open），结果行数达到 PR_LIMIT 就是可能被截断，除非已经看到同仓库的开放 PR 否则 ERROR——
# 同名分支的别的仓库 PR 一多，一次查全部状态的 30 条会把开放 PR 挤出范围，结果还会被当成"没有 PR""已结束"而回收；
# ② 再查全部状态取终态（MERGED、CLOSED）：有一条的 headRefOid 等于 <HEAD>，或该对象在本地存在且 HEAD 是它的祖先 → DONE；
# 没找到而查询结果可能被截断（满额）→ ERROR（说不准是没有还是被挤掉了）；其余没有终态行 → NONE，有但都对不上 → AHEAD。
pr_evidence() {
  local b=$1 head=$2 phase out line num state cross name oid extra rows
  local open_num='' done_num='' seen=0 truncated=0 item
  local -a terminal=()
  for phase in open all; do
    out=$(timeout 20 gh pr list --head "$b" --state "$phase" --limit "$PR_LIMIT" \
      --json number,state,isCrossRepository,headRefName,headRefOid \
      --jq '.[] | "\(.number)\t\(.state)\t\(.isCrossRepository)\t\(.headRefName)\t\(.headRefOid)"' 2>/dev/null) || { echo ERROR; return 0; }
    rows=0
    while IFS= read -r line; do
      line=${line%$'\r'}
      [[ -n "$line" ]] || continue
      rows=$((rows + 1))
      IFS=$'\t' read -r num state cross name oid extra <<<"$line" || true
      if [[ -n "${extra:-}" || -z "${oid:-}" || ! "$num" =~ ^[0-9]+$ || ! "$cross" =~ ^(true|false)$ ||
            ! "$state" =~ ^(OPEN|MERGED|CLOSED)$ || ! "$oid" =~ ^[0-9a-f]{40,64}$ ]]; then
        echo ERROR; return 0
      fi
      [[ "$name" == "$b" && "$cross" == false ]] || continue
      if [[ "$state" == OPEN ]]; then
        [[ -n "$open_num" ]] || open_num=$num
      elif [[ "$phase" == all ]]; then
        seen=1
        terminal+=("$num $oid")
      fi
    done <<<"$out"
    # 已经看到开放的 PR：不管结果完不完整，结论都是保留。
    if [[ -n "$open_num" ]]; then echo "OPEN $open_num"; return 0; fi
    if ((rows >= PR_LIMIT)); then
      # 开放 PR 的查询满额：可能还有被挤掉的开放 PR，没法确认没有，不能放行。
      if [[ "$phase" == open ]]; then echo ERROR; return 0; fi
      truncated=1
    fi
  done
  for item in "${terminal[@]}"; do
    num=${item%% *}; oid=${item#* }
    if [[ "$oid" == "$head" ]]; then done_num=$num; break; fi
    if git cat-file -e "$oid^{commit}" 2>/dev/null && git merge-base --is-ancestor "$head" "$oid" 2>/dev/null; then
      done_num=$num; break
    fi
  done
  if [[ -n "$done_num" ]]; then echo "DONE $done_num"; return 0; fi
  if ((truncated)); then echo ERROR; return 0; fi
  if ((seen == 0)); then echo NONE; else echo AHEAD; fi
}

# tree_verdict 的输出拆成 V_KIND、V_HEAD、V_BRANCH、V_MSG（分支可以为空，所以不能用 IFS 制表符的 read：连续制表符会合并）。
split_verdict() {
  local rest=$1
  V_KIND=${rest%%$'\t'*}; rest=${rest#*$'\t'}
  V_HEAD=${rest%%$'\t'*}; rest=${rest#*$'\t'}
  V_BRANCH=${rest%%$'\t'*}; V_MSG=${rest#*$'\t'}
}

verdict_line() { printf '%s\t%s\t%s\t%s\n' "$1" "${2:--}" "${3:-}" "$4"; }

# 工作树判定：输出一行 `<结论>\t<HEAD 完整提交号或 ->\t<分支或空>\t<说明>`，结论是 empty、broken、keep、reclaim 之一。
# 调用方在锁内并先 git fetch origin --prune（status、audit 用已有的远程引用）。按下表自上而下第一条命中：
#  1 目录不存在且没登记 → empty        2 目录不存在但仍登记 → broken
#  3 目录存在但没登记、--git-common-dir 与主副本不同、或根本不是链接工作树（主副本、嵌套克隆）→ broken
#  4 检出保护分支 → keep                5 有进行中的合并或变基 → keep
#  6 有未提交改动 → keep                7 游离 HEAD 且提交已在远程 → keep，说明 $MSG_DETACHED_KEEP（游离 HEAD 一律不由普通 release 回收：提交一旦失去引用就找不回来，
#                                         脚本没法在回收的瞬间拦住池位里的会话再提交；领用记录里的原分支 PR 还开着 → keep，说明同第 11 条；查不到 PR 状态 → keep，说明同第 9 条）
#  8 游离 HEAD 其余 → keep（游离提交没有推送）
#  9 PR 状态 ERROR → keep               10 NONE → keep    11 OPEN → keep    12 AHEAD → keep    13 DONE → reclaim
tree_verdict() {
  local p=$1 info top common gitdir mcommon head branch st protected gp pr kind num
  local -a ops
  mcommon=$(common_dir 2>/dev/null) || mcommon=''
  if [[ ! -d "$p" ]]; then
    if registered "$p"; then
      verdict_line broken - '' '目录不见了但仍登记：人工看 git worktree list 后只处理这一项'
    else
      verdict_line empty - '' '空闲'
    fi
    return 0
  fi
  top=''; common=''; gitdir=''
  info=$(git -C "$p" rev-parse --path-format=absolute --show-toplevel --git-common-dir --git-dir 2>/dev/null) || info=''
  { read -r top; read -r common; read -r gitdir; } <<<"$info" || true
  if [[ -z "$top" || -z "$mcommon" || -z "$common" || -z "$gitdir" ]] ||
     ! { same_path "$top" "$p" || [[ "$top" -ef "$p" ]]; } ||
     ! registered "$top" || ! same_path "$common" "$mcommon" || same_path "$gitdir" "$common"; then
    verdict_line broken - '' '不是本仓库在这个位置登记的工作树，人工处理'
    return 0
  fi
  head=$(git -C "$p" rev-parse HEAD 2>/dev/null) || head=''
  branch=$(git -C "$p" symbolic-ref -q --short HEAD 2>/dev/null) || branch=''
  if [[ -z "$head" ]]; then
    verdict_line keep - "$branch" '读不到 HEAD，不回收'
    return 0
  fi
  for protected in $PROTECTED_BRANCHES; do
    if [[ "$branch" == "$protected" ]]; then
      verdict_line keep "$head" "$branch" '检出的是保护分支'
      return 0
    fi
  done
  mapfile -t ops < <(git -C "$p" rev-parse --path-format=absolute --git-path MERGE_HEAD --git-path CHERRY_PICK_HEAD \
    --git-path REVERT_HEAD --git-path rebase-merge --git-path rebase-apply 2>/dev/null)
  for gp in "${ops[@]}"; do
    if [[ -n "$gp" && -e "$gp" ]]; then
      verdict_line keep "$head" "$branch" '有进行中的合并或变基'
      return 0
    fi
  done
  if ! st=$(git --no-optional-locks -C "$p" status --porcelain 2>/dev/null); then
    verdict_line keep "$head" "$branch" '读不到工作树状态，不回收'
    return 0
  fi
  if [[ -n "$st" ]]; then
    verdict_line keep "$head" "$branch" '有未提交改动，绝不动'
    return 0
  fi
  if [[ -z "$branch" ]]; then
    if [[ -n "$(git -C "$p" branch -r --contains "$head" 2>/dev/null)" ]]; then
      # 游离 HEAD 没有分支可查：看领用记录里的原分支。它的 PR 还开着，或查不到 PR 状态，都保留（说明文字沿用第 11、9 条，--abandon 靠它们放行）。
      # 其余（没有领用记录、没有开放的 PR）也保留，说明是 MSG_DETACHED_KEEP：游离 HEAD 没有分支可以带旧值删除兜底，
      # 回收前读到的 HEAD 与删除之间池位里的会话再提交，提交就失去引用；脚本拦不住会话，所以不自动回收，由人先把提交落到分支，或明说放弃（--abandon）。
      local rn=${p##*/} rb=''
      if [[ "$rn" =~ ^[1-6]$ ]]; then rb=$(claim_get "$rn" branch); fi
      if [[ -n "$rb" ]]; then
        pr=$(pr_evidence "$rb" "$head")
        kind=${pr%% *}; num=${pr#* }
        case "$kind" in
          NONE|AHEAD|DONE) ;;
          OPEN) verdict_line keep "$head" '' "PR #$num 还开着"; return 0 ;;
          *) verdict_line keep "$head" '' '查不到 PR 状态，不回收'; return 0 ;;
        esac
      fi
      verdict_line keep "$head" '' "$MSG_DETACHED_KEEP"
    else
      verdict_line keep "$head" '' '游离提交没有推送'
    fi
    return 0
  fi
  pr=$(pr_evidence "$branch" "$head")
  kind=${pr%% *}; num=${pr#* }
  case "$kind" in
    NONE) verdict_line keep "$head" "$branch" '分支还没有 PR，可能还在做（不做了就用 release --abandon）' ;;
    OPEN) verdict_line keep "$head" "$branch" "PR #$num 还开着" ;;
    AHEAD) verdict_line keep "$head" "$branch" '本地有没进 PR 的提交' ;;
    DONE) verdict_line reclaim "$head" "$branch" "PR #$num 已结束，本地提交都在 PR 里" ;;
    *) verdict_line keep "$head" "$branch" '查不到 PR 状态，不回收' ;;
  esac
  return 0
}

# 回收前复核（早退出用）：先看改动状态，再看 HEAD 与分支（它们最后读）。都还是判定时的样子才返回 0；变了（或读不出）打印 $4 并返回 1。
reclaim_recheck() {
  local p=$1 b=${2:-} expect=$3 why=$4 st head cur
  st=$(git --no-optional-locks -C "$p" status --porcelain 2>/dev/null) || st='?'
  head=$(git -C "$p" rev-parse HEAD 2>/dev/null) || head=''
  cur=$(git -C "$p" symbolic-ref -q --short HEAD 2>/dev/null) || cur=''
  if [[ -n "$st" || "$head" != "$expect" || "$cur" != "$b" ]]; then
    printf '%s\n' "$why" >&2
    return 1
  fi
}

# 引用 $1（完整引用名）指向的对象号；引用不存在输出空。只认精确的引用路径（git show-ref --verify），不走 rev-parse 的简写规则
# （rev-parse 在 refs/pool-backup/… 不存在时会退回同名的 refs/heads/refs/pool-backup/…）。
ref_oid() {
  local out
  out=$(git show-ref --verify -- "$1" 2>/dev/null) || return 0
  out=${out%$'\r'}
  [[ "${out#* }" == "$1" ]] || return 0
  printf '%s\n' "${out%% *}"
}

# 放掉 reclaim_final 占的 HEAD.lock（没占就什么也不做）。
reclaim_unlock() {
  if [[ -n "$HEAD_LOCK_FILE" ]]; then rm -f -- "$HEAD_LOCK_FILE"; fi
  HEAD_LOCK_FILE=''
}

# 删除前的最后一轮复核，顺序不能换：① 改动状态；② 游离 HEAD 的池位先占住它的 HEAD.lock；③ 给 <预期提交> 建保留引用 <保留引用>
# （refs/pool-backup/…；已经有、并且正指向预期提交就沿用）并读回确认；④ HEAD 与分支放在最后一步读（离 git worktree remove 最近）。
# 游离 HEAD 的池位没有分支可以带旧值删除兜底：池位里的会话在 HEAD 读完之后再提交，提交就失去最后的引用。所以 ② 占住池位自己的 HEAD.lock
# （<git-common-dir>/worktrees/<名>/HEAD.lock，git 更新 HEAD 前都要先建它，已经存在就失败）：占住之后池位里的 git commit、switch、reset 全部失败，
# ④ 读到的 HEAD 到 git worktree remove 之间不可能再变，管理目录连同这把锁随池位一起删掉；任何一步失败都放掉它（reclaim_unlock）。
# 占不住（池位里有 git 正在更新 HEAD，或残留着 HEAD.lock），或仓库不用 files 引用格式（reftable 的锁在别处，这把锁拦不住提交）→ 不删。
# 复核不过就删掉刚建的保留引用（沿用的那个不删；池位还在，提交还有它自己的引用）。返回 0 才可以删。
RECLAIM_KEEP_MADE=0
reclaim_final() {
  local p=$1 b=${2:-} expect=$3 keep=$4 why=$5 st head cur got fmt hl
  RECLAIM_KEEP_MADE=0
  st=$(git --no-optional-locks -C "$p" status --porcelain 2>/dev/null) || st='?'
  if [[ -n "$st" ]]; then
    printf '%s\n' "$why" >&2
    return 1
  fi
  if [[ -z "$b" ]]; then
    fmt=$(git -C "$p" rev-parse --show-ref-format 2>/dev/null) || fmt=files
    case "$fmt" in
      files|--show-ref-format|'') ;;
      *)
        printf '%s\n' "这个仓库的引用格式是 $fmt，没法在删除前拦住池位里的提交（HEAD.lock 只对 files 格式有用），没删；先在池位里 git switch -c <分支> 把提交落到分支上再回收" >&2
        return 1 ;;
    esac
    hl=$(git -C "$p" rev-parse --path-format=absolute --git-path HEAD.lock 2>/dev/null) || hl=''
    if [[ -z "$hl" ]] || ! ( set -o noclobber; : > "$hl" ) 2>/dev/null; then
      printf '%s\n' "游离 HEAD 的池位没占住 HEAD 锁（池位里有 git 正在更新 HEAD，或残留着 ${hl:-HEAD.lock}），没删；等它结束，确认没有 git 在跑再删掉这个文件" >&2
      return 1
    fi
    HEAD_LOCK_FILE=$hl
  fi
  if git update-ref "$keep" "$expect" '' 2>/dev/null; then
    RECLAIM_KEEP_MADE=1
  fi
  got=$(ref_oid "$keep")
  if [[ "$got" != "$expect" ]]; then
    if ((RECLAIM_KEEP_MADE)); then git update-ref -d "$keep" 2>/dev/null || true; RECLAIM_KEEP_MADE=0; fi
    reclaim_unlock
    if [[ -z "$got" ]]; then
      printf '%s\n' "建不出保留引用 $keep，没删" >&2
    else
      printf '%s\n' "保留引用 $keep 已经存在而且指向别的提交 ${got:0:8}，没删" >&2
    fi
    return 1
  fi
  head=$(git -C "$p" rev-parse HEAD 2>/dev/null) || head=''
  cur=$(git -C "$p" symbolic-ref -q --short HEAD 2>/dev/null) || cur=''
  if [[ "$head" != "$expect" || "$cur" != "$b" ]]; then
    if ((RECLAIM_KEEP_MADE)); then git update-ref -d "$keep" "$expect" 2>/dev/null || true; RECLAIM_KEEP_MADE=0; fi
    reclaim_unlock
    printf '%s\n' "$why" >&2
    return 1
  fi
}

# local/ 是否"没有任何东西要备份"：不存在、或确认是空目录才返回 0；其他一律返回 1（有东西、是文件或链接、读不了、find 出错）。
# 不用 $(ls -A …) 判空：文件名只有换行符时 GNU ls 的非终端输出只有换行，命令替换会把它去掉，被判成"空"，
# 备份和删除前复核都跳过，git worktree remove 连同被忽略的文件一起删。find 打印的是带目录前缀的路径，名字再怪也不会变成空串；
# find 失败（读不了）按"有东西"处理，后面的备份和核对会因为同样的原因失败并中止删除，绝不回退成"当作空"。
local_is_empty() {
  local d=$1 out
  if [[ ! -e "$d" && ! -L "$d" ]]; then return 0; fi
  [[ -d "$d" && ! -L "$d" ]] || return 1
  out=$(find "$d" -mindepth 1 -print -quit 2>&1) || return 1
  [[ -z "$out" ]]
}

# 回收一个池位（只在锁内调用）：reclaim <路径> <分支或空> <预期提交>。成功返回 0；任何一步失败返回 1 并打印原因，不调用 die。
# ① 早退出：改动状态、HEAD、分支都还是判定时的样子；② 池位里非空的 local/ 先备份到 <主副本>/local/pool-archive/<名>-<UTC 时间>/local；
# ③ 备份之后、删除之前的最后一轮（reclaim_final：先改动状态，游离 HEAD 的池位占住 HEAD.lock，再给预期提交建保留引用并读回，HEAD 与分支最后读；
#    备份要花时间，池位里的会话在这期间仍能提交、切换 HEAD；git worktree remove 自己不核对 HEAD），变了就不删；
# ④ git worktree remove（不加 --force）；⑤ 分支非空时带旧值原子删除本地分支（远程不动；分支在 ④ 前后被会话推进了，带旧值的删除失败，分支和新提交都留着）。
# 备份目录写进 RECLAIM_ARCHIVE（有备份时），保留引用 refs/pool-backup/<UTC 时间>-<池位> 写进 RECLAIM_KEEP_REF，并记进备份目录的 pool-backup-ref.txt；
# 保留引用不自动删（确认不需要了：git update-ref -d <引用>）。
# 池锁只拦住别的 pool.sh，拦不住池位里的会话：调用 release 之前，池位里的 AI 会话、编辑器、开发服务器都要先结束。
# 提交的窗口：分支池位靠⑤的带旧值删除兜住（最后一轮复核到 remove 之间会话提交，分支带着新提交留下）；游离 HEAD 的池位靠 HEAD.lock 拦住
# （③ 之后池位里提交不了）。提交、切换 HEAD、未提交改动在 ① 和 ③ 两轮里能发现；改动状态在 ③ 读完之后写入的文件、会话往被忽略的 local/ 里写的东西
# 发现不了（备份之后写入的也不会进备份），所以要先结束会话。
reclaim() {
  local p=$1 b=${2:-} expect=$3 name root arch='' ts keep why
  RECLAIM_ARCHIVE=''
  RECLAIM_KEEP_REF=''
  name=${p##*/}
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  reclaim_recheck "$p" "$b" "$expect" '回收前状态变了，没删' || return 1
  why='回收前状态变了（删除前复核），没删'
  if ! local_is_empty "$p/local"; then
    root=$(main_root) || return 1
    arch="$root/local/pool-archive/$name-$ts"
    mkdir -p -- "$arch" || return 1
    if ! cp -R -- "$p/local" "$arch/local"; then
      printf '%s\n' '池位里的 local/ 备份失败，没删' >&2
      return 1
    fi
    RECLAIM_ARCHIVE=$arch
    why="回收前状态变了（备份之后复核），没删；已备份的 local/ 留在 $arch，不需要时自己删"
  fi
  keep="refs/pool-backup/$ts-$name"
  reclaim_final "$p" "$b" "$expect" "$keep" "$why" || return 1
  if ! git worktree remove -- "$p"; then
    if ((RECLAIM_KEEP_MADE)); then git update-ref -d "$keep" "$expect" 2>/dev/null || true; fi
    reclaim_unlock
    return 1
  fi
  HEAD_LOCK_FILE=''   # 池位的管理目录（连同 HEAD.lock）已经随工作树删掉
  RECLAIM_KEEP_REF=$keep
  if [[ -n "$arch" ]]; then
    printf 'ref=%s\ncommit=%s\nbranch=%s\n' "$keep" "$expect" "$b" > "$arch/pool-backup-ref.txt" 2>/dev/null ||
      printf '%s\n' "（$arch/pool-backup-ref.txt 没写成；保留引用是 $keep）" >&2
  fi
  if [[ -n "$b" ]]; then
    if ! git update-ref -d "refs/heads/$b" "$expect"; then
      printf '%s\n' "池位目录已删，但本地分支 $b 没删（它在复核之后被推进了？）：分支和保留引用 $keep 都留着，提交没丢" >&2
      return 1
    fi
    git config --remove-section "branch.$b" 2>/dev/null || true
  fi
  return 0
}

# Windows（Git Bash、MSYS、Cygwin）：NTFS 没有 600 这套权限位，install -m 0600 在那里不起作用。
# 复制 .env.local 之后用 icacls 去掉继承来的权限、只留当前用户：icacls <文件> /inheritance:r /grant:r "<当前用户>:F"。
# 失败只警告，不中断（D1 的核对会再查一次：node .ai/bin/file-perm.mjs check，不通过就先 lock 再复检）。别的系统什么都不做。
lock_env_local_windows() {
  case "$(uname -s 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*) ;; *) return 0 ;; esac
  local file=$1 who winfile
  # 写 icacls.exe：有的 Windows 机器的 System32 里有个同名的空文件 icacls，bash 会先执行它，什么都不做却返回成功。
  if ! command -v icacls.exe >/dev/null 2>&1; then
    echo '警告：没找到 icacls，.env.local 的访问权限没有收紧；之后运行 node .ai/bin/file-perm.mjs lock .env.local 补上。' >&2
    return 0
  fi
  who=${USERDOMAIN:+$USERDOMAIN\\}${USERNAME:-$(whoami)}
  winfile=$(cygpath -w -- "$file" 2>/dev/null) || winfile=$file
  if ! MSYS_NO_PATHCONV=1 icacls.exe "$winfile" /inheritance:r /grant:r "$who:F" >/dev/null 2>&1; then
    echo '警告：没能收紧 .env.local 的访问权限（icacls 没成功）；之后运行 node .ai/bin/file-perm.mjs lock .env.local 再试一次。' >&2
  fi
  return 0
}

# ---------------------------------------------------------------------------
# prepare：原环境准备脚本逐字搬入（只改用法文字和缺省目录），保留 umask 077。
# 用法：pool.sh prepare [<工作树目录>] [<环境文件>]
# ---------------------------------------------------------------------------
cmd_prepare() {
  umask 077

  target=${1:-.}
  source_env=${2:-${CEZAR_WORKTREE_ENV_FILE:-}}
  if [[ -n "$source_env" ]]; then
    [[ -f "$source_env" && ! -L "$source_env" ]] || { echo '提供普通测试环境文件。' >&2; exit 1; }
    source_env=$(realpath -e -- "$source_env")
  fi

  for tool in git node corepack install timeout; do
    command -v "$tool" >/dev/null || { echo "缺少工具 $tool。" >&2; exit 1; }
  done

  cd -- "$target"
  worktree_root=$(git rev-parse --show-toplevel)
  if [[ "$(pwd -P)" != "$(cd -- "$worktree_root" && pwd -P)" ||
        ! -f pnpm-lock.yaml || ! -f .env.example || ! -f scripts/check-stage0.mjs ||
        ! -f .ai/bin/delivery.sh ]]; then
    echo '请在已同步地基、锁文件、环境校验脚本和 Cezar 脚本的工作树根目录运行。' >&2
    exit 1
  fi

  if [[ -z "$source_env" ]]; then
    common_dir=$(git rev-parse --path-format=absolute --git-common-dir)
    clone_dir=${common_dir%/*}
    project=${CEZAR_PROJECT_NAME:-${clone_dir##*/}}
    [[ "$project" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] ||
      { echo '用 CEZAR_WORKTREE_ENV_FILE 指定该项目的测试环境文件。' >&2; exit 1; }
    source_env="$HOME/secrets/$project.env.local"
  fi

  [[ -f "$source_env" && ! -L "$source_env" && ! -L .env.local ]] ||
    { echo '请检查项目的测试环境文件与工作树目标。' >&2; exit 1; }
  git check-ignore -q .env.local || { echo '先从 Git 排除 .env.local。' >&2; exit 1; }
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major !== 24 || minor < 13) process.exit(1)' ||
    { echo '安装 Node 24.13 或更高的 24.x 版本。' >&2; exit 1; }
  expected=$(node -p 'require("./package.json").packageManager.split("@")[1]')
  [[ "$(corepack pnpm --version)" == "$expected" ]] ||
    { echo '用 Corepack 获取 packageManager 固定的 pnpm。' >&2; exit 1; }

  node scripts/check-stage0.mjs --env-file "$source_env"
  tmp=$(mktemp .env.local.XXXXXX)
  trap 'rm -f -- "$tmp"' EXIT
  install -m 0600 -- "$source_env" "$tmp"
  mv -fT -- "$tmp" .env.local
  lock_env_local_windows .env.local
  corepack pnpm install --frozen-lockfile
  if ! timeout 20 node --input-type=module -e 'import { chromium } from "@playwright/test"; const browser = await chromium.launch(); await browser.close()'; then
    echo '安装当前项目锁定的浏览器及系统依赖：corepack pnpm exec playwright install --with-deps chromium' >&2
    exit 1
  fi
}

# 用本脚本（主副本这份）另起一个 bash 运行 prepare：不影响调用者的工作目录和 trap，prepare 里的 exit 只结束那个进程。
# 不能写成 `( cmd_prepare … ) || …` 或 `if ! ( cmd_prepare … )`：在 ||、if 的条件里 set -e 整个不生效，
# prepare 里依赖 set -e 的几步（校验器、复制、装依赖）失败时不会停。返回子进程的退出码。
run_prepare() {
  "$BASH" "${BASH_SOURCE[0]}" prepare "$@"
}

# ---------------------------------------------------------------------------
# claim：领一个池位。退出码 1 = 池位还没建（现场不变，fetch 只更新远程引用）；4 = 池位已建并保留。
# ---------------------------------------------------------------------------
cmd_claim() {
  require_main_root
  local n=${1:-} b=${2:-} base='' no_prepare=0 env_opt='' slot root
  [[ -n "$n" && -n "$b" ]] || usage
  shift 2
  while (($#)); do
    case "$1" in
      --base) (($# >= 2)) || usage; base=$2; shift 2 ;;
      --no-prepare) no_prepare=1; shift ;;
      --env) (($# >= 2)) || usage; env_opt=$2; shift 2 ;;
      *) usage ;;
    esac
  done
  slot=$(slot_path "$n") || exit $?
  root=$(main_root)
  local protected
  for protected in $PROTECTED_BRANCHES; do
    [[ "$b" != "$protected" ]] || die 2 '池位不能检出 main、integration 等保护分支（主副本要跟它们）'
  done
  [[ "$b" != -* && "$b" != HEAD ]] && git check-ref-format "refs/heads/$b" 2>/dev/null ||
    die 2 "分支名不合法：$b"
  [[ -z "$base" || "$base" =~ ^origin/. ]] || die 2 '--base 必须形如 origin/<名>。'
  if [[ -n "$env_opt" && ! -f "$env_opt" ]]; then die 2 "--env 指向的文件不存在：$env_opt"; fi

  pool_lock

  local ac
  ac=$(git config --get core.autocrlf 2>/dev/null) || ac=''
  if [[ "$ac" == true || "$ac" == input ]]; then
    die 1 '先在主副本运行 git config core.autocrlf false（第 7 节）'
  fi
  git check-ignore -q "$POOL_DIR/$n" || die 1 'local/ 没有被 Git 忽略，先在 .gitignore 加 /local/'

  local verdict
  load_worktrees
  verdict=$(tree_verdict "$slot")
  split_verdict "$verdict"
  [[ "$V_KIND" == empty ]] || die 1 "池位 $n 正在用（$V_MSG）：先 release"

  if git show-ref --verify -q "refs/heads/$b" || branch_checked_out "$b"; then
    die 1 "分支 $b 已在本地存在或被别处检出：先弄清它的去向（分支名由认领入口分配，不在这里改名）"
  fi

  git fetch origin --prune >&2 || die 1 '取不到远程，没有建池位'

  # 选起点。每个远程引用只读一次（remote_commit：完整引用 refs/remotes/<名>，一步取出提交号），之后全程按这个提交号：
  # 同名的本地分支、标签（例如叫 origin/main 的）不能改变解析出来的提交，引用被并发清理也不会回退到简写。
  # 档位读的是同一次读出的 origin/main 提交上的 docs/tier.md（read_tier 收提交号，不经简写）。
  local start_name resume=0 tier S main_oid
  main_oid=$(remote_commit origin/main)
  S=$(remote_commit "origin/$b")
  if [[ -n "$S" ]]; then
    start_name="origin/$b"; resume=1
    [[ -z "$base" ]] || printf '%s\n' "远程已有 $b，接着它做，忽略 --base。" >&2
  elif [[ -n "$base" ]]; then
    start_name=$base
    # origin/main 已经读过一次（main_oid），不再读第二次：两次读之间远程引用可能被 fetch 换掉，起点和 d1 核对用的就不是同一个提交了。
    if [[ "$base" == origin/main ]]; then S=$main_oid; else S=$(remote_commit "$base"); fi
  elif [[ "$b" == d1/* ]]; then
    start_name=origin/main; S=$main_oid
  else
    tier=$(read_tier "$main_oid")
    case "$tier" in
      minimal) start_name=origin/main; S=$main_oid ;;
      *)
        [[ "$tier" != unknown ]] || printf '%s\n' '读不到档位，按两层处理' >&2
        S=$(remote_commit origin/integration)
        if [[ -n "$S" ]]; then
          start_name=origin/integration
        else
          start_name=origin/main; S=$main_oid
        fi ;;
    esac
  fi
  [[ -n "$S" ]] || die 1 "找不到起点 ${start_name}，没有建池位"
  if ((resume)) && [[ "$b" == d1/* ]]; then
    git merge-base --is-ancestor "$main_oid" "$S" 2>/dev/null || die 1 '远程 d1 分支不是从 main 起步的'
  fi
  # 只有从 origin/main、origin/integration 的完整远程跟踪引用解析出来的这个提交可以自动准备环境（把环境文件交给检出的代码）；
  # 自动准备那一步还会核对池位 HEAD 就是它。续领和自定义起点一律不是。
  local trusted=''
  case "$start_name" in
    origin/main|origin/integration) trusted=$S ;;
  esac

  # 建工作树
  local add_rc=0
  git worktree add --no-track -b "$b" -- "$slot" "$S" >&2 || add_rc=$?
  if ((add_rc != 0)); then
    if [[ -d "$slot" ]]; then
      printf '%s\n' "池位已建但 git worktree add 报错（退出码 $add_rc），停下人工看" >&2
      exit 4
    fi
    die 1 "git worktree add 失败（退出码 $add_rc），没有建池位"
  fi
  if ((resume)); then
    git -C "$slot" branch --set-upstream-to="origin/$b" >&2 || die 4 '池位已建，但设置上游失败，停下人工看'
  fi

  # 身份核对
  local info top='' common='' mcommon cur head
  load_worktrees
  info=$(git -C "$slot" rev-parse --path-format=absolute --show-toplevel --git-common-dir 2>/dev/null) || info=''
  { read -r top; read -r common; } <<<"$info" || true
  mcommon=$(common_dir)
  cur=$(git -C "$slot" symbolic-ref -q --short HEAD 2>/dev/null) || cur=''
  head=$(git -C "$slot" rev-parse HEAD 2>/dev/null) || head=''
  if [[ -z "$top" ]] || ! registered "$top" || ! same_path "$common" "$mcommon" || [[ "$cur" != "$b" || "$head" != "$S" ]]; then
    die 4 '池位已建但核对不符，停下人工看'
  fi

  # 领用记录
  {
    mkdir -p -- "$(dirname -- "$(claim_file "$n")")" &&
    printf 'branch=%s\nstart=%s\nbase=%s\ntime=%s\n' "$b" "$S" "$start_name" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$(claim_file "$n")"
  } || die 4 '池位已建，但领用记录写入失败，停下人工看'

  # 准备环境
  local state='未准备' env_file='' prep_rc=0
  if ((no_prepare)); then
    state='未准备（--no-prepare）'
  elif [[ -z "$trusted" || "$(git -C "$slot" rev-parse HEAD 2>/dev/null)" != "$trusted" ]]; then
    printf '%s\n' "这个起点不是 main 或 integration，没有自动准备环境；看过代码后在主副本运行 bash .ai/bin/pool.sh prepare $slot"
    state='未准备（起点不是 main 或 integration）'
  elif [[ ! -f "$slot/scripts/check-stage0.mjs" ]]; then
    printf '%s\n' '地基还没交付，跳过环境准备'
    state='未准备（地基还没交付）'
  else
    local candidate
    for candidate in "$env_opt" "${CEZAR_WORKTREE_ENV_FILE:-}" "$root/.env.local"; do
      if [[ -n "$candidate" && -f "$candidate" ]]; then env_file=$candidate; break; fi
    done
    if [[ -z "$env_file" ]]; then
      printf '%s\n' '缺测试环境文件，没有准备环境'
      state='未准备（缺测试环境文件）'
    else
      env_file=$(realpath -e -- "$env_file") || env_file=$env_file
      run_prepare "$slot" "$env_file" >&2 || prep_rc=$?
      if ((prep_rc != 0)); then
        die 4 "池位已建好，环境准备失败（退出码 $prep_rc）：修好后在主副本运行 bash .ai/bin/pool.sh prepare $slot，或 release $n --abandon"
      fi
      state='已准备'
    fi
  fi

  if ((resume == 0)); then printf '%s\n' "首次推送：cd \"$slot\" && git push -u origin $b"; fi
  printf '池位 %s：%s，起点 %s %s，状态 %s\n' "$n" "$b" "$start_name" "$S" "$state"
  printf '进入后先运行：cd "%s" && bash .ai/bin/pool.sh check %s %s\n' "$slot" "$b" "$S"
}

# ---------------------------------------------------------------------------
# check：在池位根目录运行，核对这里就是领到的池位（不联网）。
# ---------------------------------------------------------------------------
cmd_check() {
  local b=${1:-} want=${2:-}
  [[ -n "$b" ]] || usage
  local info gd='' cd_='' top='' mroot n rel cur head start
  info=$(git rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel 2>/dev/null) || die 1 '读不到 .git 目录'
  { read -r gd; read -r cd_; read -r top; } <<<"$info" || true
  if [[ "$gd" == "$cd_" ]]; then die 1 'check 要在池位目录里运行：cd 到 claim 给出的目录再跑'; fi
  COMMON_DIR=$cd_
  mroot=$(git -C "$(dirname -- "$cd_")" rev-parse --show-toplevel 2>/dev/null) || mroot=''
  [[ -n "$mroot" ]] || die 1 '核对失败：找不到主副本根目录'
  rel=''
  n=''
  for n in $SLOTS; do
    if same_path "$top" "$mroot/$POOL_DIR/$n"; then rel=$n; break; fi
  done
  [[ -n "$rel" ]] || die 1 "核对失败：这里不是主副本下 $POOL_DIR/1 到 6 的池位（当前 $top）"
  n=$rel
  cur=$(git symbolic-ref -q --short HEAD 2>/dev/null) || cur=''
  [[ "$cur" == "$b" ]] || die 1 "核对失败：池位 $n 当前分支是「${cur:-游离 HEAD}」，不是 $b"
  head=$(git rev-parse HEAD)
  if [[ -n "$want" ]]; then
    [[ "$head" == "$want" ]] || die 1 "核对失败：池位 $n 的 HEAD 是 ${head:0:8}，不是给定的提交号"
  else
    local rb
    rb=$(claim_get "$n" branch); start=$(claim_get "$n" start)
    [[ -n "$rb" ]] || die 1 "核对失败：池位 $n 没有领用记录，请给出提交号"
    [[ "$rb" == "$b" ]] || die 1 "核对失败：领用记录里池位 $n 的分支是 $rb，不是 $b"
    git merge-base --is-ancestor "$start" "$head" 2>/dev/null ||
      die 1 "核对失败：池位 $n 的领用起点 ${start:0:8} 不是当前 HEAD 的祖先"
  fi
  printf '池位 %s 核对通过：%s %s\n' "$n" "$b" "${head:0:8}"
}

# ---------------------------------------------------------------------------
# release：回收池位（目录和本地分支一起删，远程不动）。
# 运行前先结束池位里的 AI 会话、编辑器和开发服务器：池锁拦不住它们，备份与删除之间它们仍能写（见 reclaim 的注释）。
# 游离 HEAD 的池位普通 release 一律不回收（判定表第 7 条，说明 MSG_DETACHED_KEEP）：先在池位里 git switch -c <分支> 把提交落到分支上，或者明说不要了（--abandon）；
# --abandon 回收游离池位时，reclaim 先占住池位的 HEAD.lock、给 HEAD 提交建保留引用并读回确认，再删目录（见 reclaim_final）。
# ---------------------------------------------------------------------------
cmd_release() {
  require_main_root
  local n=${1:-} abandon=0 slot
  [[ -n "$n" ]] || usage
  shift
  while (($#)); do
    case "$1" in
      --abandon) abandon=1; shift ;;
      *) usage ;;
    esac
  done
  slot=$(slot_path "$n") || exit $?
  pool_lock
  git fetch origin --prune >&2 || die 1 "取不到远程，池位 $n 全部保留"
  local verdict
  load_worktrees
  verdict=$(tree_verdict "$slot")
  split_verdict "$verdict"
  local kind=$V_KIND head=$V_HEAD branch=$V_BRANCH msg=$V_MSG
  local rec_branch rec_start
  rec_branch=$(claim_get "$n" branch); rec_start=$(claim_get "$n" start)

  if [[ "$kind" == empty ]]; then
    rm -f -- "$(claim_file "$n")"
    printf '池位 %s 已空\n' "$n"
    return 0
  fi
  if [[ "$kind" == broken ]]; then
    die 1 "池位 $n 不回收：$msg"
  fi
  # 领用记录里的分支必须等于池位当前分支（游离 HEAD 没有当前分支，不比较）：被人换用成别的分支的池位不回收。
  if [[ -n "$rec_branch" && -n "$branch" && "$rec_branch" != "$branch" ]]; then
    [[ "$kind" != reclaim ]] || { kind=keep; msg='和领用记录不符'; }
    abandon=0
  fi
  local note=''
  if [[ "$kind" == keep && $abandon -eq 1 ]]; then
    local allowed=0
    case "$msg" in
      '游离提交没有推送'|"$MSG_DETACHED_KEEP"|'分支还没有 PR，'*|'PR #'*' 还开着'|'本地有没进 PR 的提交') allowed=1 ;;
    esac
    if ((allowed)); then
      if [[ -n "$rec_start" && "$head" == "$rec_start" ]] ||
         [[ -n "$(git -C "$slot" branch -r --contains "$head" 2>/dev/null)" ]]; then
        [[ "$msg" != 'PR #'*' 还开着' ]] || note="${msg%% 还开着*} 还开着，记得关掉"
        kind=reclaim
      else
        msg="$msg；而且有只在本地的提交，--abandon 也不回收"
      fi
    fi
  fi
  if [[ "$kind" != reclaim ]]; then
    die 1 "池位 $n 不回收：$msg"
  fi
  reclaim "$slot" "$branch" "$head" || exit 1
  rm -f -- "$(claim_file "$n")"
  if [[ -n "$RECLAIM_ARCHIVE" ]]; then
    printf '已回收池位 %s（目录和本地分支已删，远程不动；池位里的 local/ 已存到 local/pool-archive/）\n' "$n"
  else
    printf '已回收池位 %s（目录和本地分支已删，远程不动；池位里没有 local/ 需要备份）\n' "$n"
  fi
  printf '最后的提交留了保留引用 %s（不自动删；确认不需要了再运行 git update-ref -d %s）\n' "$RECLAIM_KEEP_REF" "$RECLAIM_KEEP_REF"
  [[ -z "$note" ]] || printf '%s\n' "$note"
}

# ---------------------------------------------------------------------------
# status：六个池位的状态和能不能回收；不加锁、不联网。
# ---------------------------------------------------------------------------
cmd_status() {
  require_main_root
  local n slot verdict state rec
  load_worktrees
  printf '%s\n' '注：用的是上次 fetch 的远程状态（status 不联网刷新）。'
  printf '池位\t状态\t分支\t提交\t领用记录\t结论\n'
  for n in $SLOTS; do
    slot=$(slot_path "$n") || exit $?
    verdict=$(tree_verdict "$slot")
    split_verdict "$verdict"
    case "$V_KIND" in
      empty) state=空闲 ;;
      keep) state=占用 ;;
      reclaim) state=可回收 ;;
      *) state=异常 ;;
    esac
    rec=$(claim_get "$n" branch)
    rec=${rec:+有（$rec）}
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$n" "$state" "${V_BRANCH:--}" "${V_HEAD:0:8}" "${rec:-无}" "$V_MSG"
  done
}

# ---------------------------------------------------------------------------
# sync-home：主副本只读、只快进地跟 GitHub（M7B 8.2）。不推送、不 reset、不 rebase、不加 --force、不改 GitHub、不删池位。
# 报警 = 在标准错误打印原因 + 往 <主副本>/local/sync-home.log 追加一行 `<UTC 时间 ISO 8601>\t<原因>`（UTF-8）+ 退出 1。
# 所有检查（步骤 3 到 13）都在改检出之前做完；只有步骤 14（切分支）和 15（快进）会动检出，各自失败时的状态写在报警文字里。
# `--follow` 给错或缺值退出 2（不写日志）；抢不到锁退出 1（不写日志）。
# ---------------------------------------------------------------------------
sync_log() {
  local msg="${1//[$'\t\r\n']/ }" log
  log="$(main_root)/local/sync-home.log"
  { mkdir -p -- "${log%/*}" && printf '%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$msg" >> "$log"; } 2>/dev/null ||
    printf '%s\n' '（local/sync-home.log 写不进去，原因只在上面这一行）' >&2
}
sync_alarm() {
  printf '%s\n' "$1" >&2
  sync_log "$1"
  exit 1
}

# 不区分大小写的工作树（Windows 的 NTFS、macOS 默认）上，同一个磁盘条目有多种拼写：磁盘上叫 cfg.local，索引里已跟踪的却是 CFG.local。
# Git 在建库、克隆时探测所在的文件系统，把结果记进 core.ignorecase；SYNC_ICASE 在第 12 步前读一次（1 = 不区分大小写，读不出按 0，宁可多拦）。
# 区分大小写的文件系统上 CFG.local 和 cfg.local 是两个文件，别名不算已跟踪。
SYNC_ICASE=0

# 路径 $1 在当前检出的索引里是不是以另一种大小写拼写跟踪着（只在 SYNC_ICASE=1 时有意义）。是返回 0。
# git check-ignore 只按传入的拼写匹配索引，认不出别名：已跟踪的 CFG.local 用 cfg.local 去问，会被当成未跟踪的文件再套忽略规则（模板的 *.local），
# 误报成"挡路的被忽略文件"，主副本就一直同步失败。已跟踪的文件内容已经在提交里（第 9 步保证没有未提交改动），Git 换掉它不会丢东西。
# 拼写完全一致的已跟踪路径不在这里处理（check-ignore 自己认得，它读不出来时仍按挡着算）；ls-files 读不出也按"不是别名"算（宁可多拦）。
sync_tracked_alias() {
  local p=$1 name found=1
  ((SYNC_ICASE)) || return 1
  while IFS= read -r -d '' name; do
    [[ "$name" != "$p" ]] || return 1
    if [[ "${name,,}" == "${p,,}" ]]; then found=0; fi
  done < <(git -c core.quotePath=false ls-files -z -- ":(icase,literal)$p" 2>/dev/null)
  return "$found"
}

# 覆盖检查用：磁盘上有没有被忽略的东西挡在 $1（快进或切换要新建的路径，相对当前检出是新增）前面。有就返回 0，并把挡路的那个
# 文件放进全局 BLOCKER；没有返回 1。三种情况：① 同名是被忽略的文件或符号链接；② 同名是目录、里面有被忽略的文件（目录变文件）；
# ③ 某一级上级是被忽略的文件或符号链接（文件变目录）。②③ 读不出忽略状态时按挡着算（宁可多拦）；① 沿用 check-ignore 的结果。
# 不区分大小写的工作树上（SYNC_ICASE=1）：①③ 里被忽略规则命中的那个文件如果是已跟踪文件的大小写别名，它就是已跟踪的文件，不算挡路（sync_tracked_alias）；
# ② 按不区分大小写匹配目录名（磁盘上的目录叫 Cfg 而新增路径写成 cfg 时，目录里被忽略的文件照样挡路）。
BLOCKER=''
sync_blocker() {
  local p=$1 rest=$1 pre='' seg rc out spec
  spec=":(literal)$p"
  if ((SYNC_ICASE)); then spec=":(icase,literal)$p"; fi
  BLOCKER=''
  while [[ "$rest" == */* ]]; do
    seg=${rest%%/*}
    rest=${rest#*/}
    pre+="${pre:+/}$seg"
    if [[ -L "$pre" || ( -e "$pre" && ! -d "$pre" ) ]]; then
      rc=0
      git check-ignore -q -- "$pre" 2>/dev/null || rc=$?
      ((rc != 1)) || return 1
      if sync_tracked_alias "$pre"; then return 1; fi
      BLOCKER=$pre
      return 0
    fi
    [[ -d "$pre" ]] || return 1
  done
  if [[ -d "$p" && ! -L "$p" ]]; then
    out=$(git -c core.quotePath=false ls-files -o -i --exclude-standard -- "$spec" 2>/dev/null) || out=$p
    [[ -n "$out" ]] || return 1
    BLOCKER=${out%%$'\n'*}
    return 0
  fi
  if [[ -e "$p" || -L "$p" ]] && git check-ignore -q -- "$p" 2>/dev/null; then
    if sync_tracked_alias "$p"; then return 1; fi
    BLOCKER=$p
    return 0
  fi
  return 1
}

cmd_sync_home() {
  require_main_root
  local follow=''
  while (($#)); do
    case "$1" in
      --follow)
        (($# >= 2)) && [[ "$2" == integration || "$2" == main ]] || usage
        follow=$2; shift 2 ;;
      *) usage ;;
    esac
  done
  pool_lock

  # 3 联网：只更新远程引用
  git fetch origin --prune >&2 || sync_alarm '取不到远程（联网或凭据），主副本没动'

  # 4 当前状态（游离 HEAD 时 cur 为空）
  local cur old
  cur=$(git symbolic-ref -q --short HEAD 2>/dev/null) || cur=''
  old=$(git rev-parse --verify -q 'HEAD^{commit}' 2>/dev/null) || old=''
  [[ -n "$old" ]] || sync_alarm '主副本读不到当前提交，没动'

  # 5 选目标：--follow 优先；极简档固定 main；其余档位在 origin/integration 还没并入 origin/main 时跟 integration，否则跟 main
  local tgt tier rc
  if [[ -n "$follow" ]]; then
    tgt=$follow
  else
    tier=$(read_tier)
    tgt=main
    if [[ "$tier" != minimal ]]; then
      [[ "$tier" != unknown ]] || printf '%s\n' '读不到档位，按两层处理'
      if [[ -n "$(remote_commit origin/integration)" ]]; then
        rc=0
        git merge-base --is-ancestor refs/remotes/origin/integration refs/remotes/origin/main 2>/dev/null || rc=$?
        if ((rc == 1)); then tgt=integration; fi
      fi
    fi
  fi

  # 6 防掩盖误删：正跟着 integration 时它从远程消失，不切到别处去"自愈"
  if [[ "$cur" == integration && -z "$(remote_commit origin/integration)" ]]; then
    sync_alarm '远程 integration 不见了：可能被误删，不要强制同步，先查清'
  fi

  # 7 目标必须在远程；之后只用固定下来的 T
  local T
  T=$(remote_commit "origin/$tgt")
  [[ -n "$T" ]] || sync_alarm "远程 $tgt 不存在，主副本没动"

  # 8 进行中的合并、摘樱桃、回退、变基
  local -a ops
  local gp
  mapfile -t ops < <(git rev-parse --path-format=absolute --git-path MERGE_HEAD --git-path CHERRY_PICK_HEAD \
    --git-path REVERT_HEAD --git-path rebase-merge --git-path rebase-apply 2>/dev/null)
  ((${#ops[@]} == 5)) || sync_alarm '读不到主副本状态，没动'
  for gp in "${ops[@]}"; do
    if [[ -n "$gp" && -e "$gp" ]]; then sync_alarm '主副本有进行中的合并或变基，没动'; fi
  done

  # 9 未提交改动（含未跟踪、未被忽略的新文件）
  local st
  st=$(git --no-optional-locks status --porcelain 2>/dev/null) || sync_alarm '读不到主副本状态，没动'
  [[ -z "$st" ]] || sync_alarm '主副本有未提交改动（主副本只读，改动要在池位里做），没动'

  # 10 当前提交必须已在某个远程分支里（没有上游、上游已删、游离 HEAD 都由它覆盖，不读 @{u}）
  local contained
  contained=$(git branch -r --contains HEAD 2>/dev/null) || contained=''
  [[ -n "$contained" ]] || sync_alarm '主副本有远程没有的提交（领先或分叉），没动'

  # 11 只快进：本地已有的目标分支和当前提交都得是 T 的祖先
  if git show-ref --verify -q "refs/heads/$tgt"; then
    git merge-base --is-ancestor "refs/heads/$tgt" "$T" 2>/dev/null ||
      sync_alarm "本地 $tgt 或当前检出与远程分叉，没动"
  fi
  git merge-base --is-ancestor "$old" "$T" 2>/dev/null || sync_alarm "本地 $tgt 或当前检出与远程分叉，没动"

  # 12 覆盖检查：Git 默认会悄悄覆盖、替换本地被忽略的文件，所以先拦下。要检查的是实际会经过的树，不只是最终的 T：
  #    本地已有目标分支而当前不在它上面时，第 14 步先检出的是它的旧树（可能带着当前检出和 T 都已没有的路径），再从那里快进到 T。
  #    每棵树里"相对当前检出新增"的路径，磁盘上有被忽略的同名文件、文件与目录互换的挡路物，都报警（见 sync_blocker）。
  #    不区分大小写的工作树（core.ignorecase=true）上，已跟踪文件的大小写别名不算挡路的被忽略文件（见 sync_tracked_alias）。
  SYNC_ICASE=0
  if [[ "$(git config --bool core.ignorecase 2>/dev/null)" == true ]]; then SYNC_ICASE=1; fi
  local -a roads=("$T")
  if [[ "$cur" != "$tgt" ]] && git show-ref --verify -q "refs/heads/$tgt"; then roads=("refs/heads/$tgt" "$T"); fi
  local road added f shown='' hits=0 blockers=$'\n'
  for road in "${roads[@]}"; do
    added=$(git diff --no-renames --name-only -z --diff-filter=A "$old" "$road" 2>/dev/null | tr '\0' '\n') ||
      sync_alarm '读不到远程的改动，没动'
    while IFS= read -r f; do
      [[ -n "$f" ]] || continue
      sync_blocker "$f" || continue
      [[ "$blockers" != *$'\n'"$BLOCKER"$'\n'* ]] || continue
      blockers+="$BLOCKER"$'\n'
      hits=$((hits + 1))
      if ((hits <= 5)); then shown+="${shown:+、}$BLOCKER"; fi
    done <<<"$added"
  done
  if ((hits > 0)); then sync_alarm "快进会覆盖本地被忽略的文件 $shown，先挪走，没动"; fi

  # 13 脚本变化：先记下来，快进之后打印并写日志（不停下）
  local S='' s_files
  s_files=$(git diff --no-renames --name-only -z "$old" "$T" -- .ai/bin .github/scripts 2>/dev/null | tr '\0' '\n') ||
    sync_alarm '读不到远程的改动，没动'
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    S+="${S:+、}$f"
  done <<<"$s_files"

  # 14 改检出：切到目标分支（本地没有就建一个跟踪远程的）；失败时检出没变
  #    --no-overwrite-ignore 是第 12 步之后的最后一道保护（检查之后又有被忽略的文件冒出来时 Git 中止，而不是悄悄覆盖）
  if [[ "$cur" != "$tgt" ]]; then
    if git show-ref --verify -q "refs/heads/$tgt"; then
      git switch -q --no-overwrite-ignore "$tgt" ||
        sync_alarm "切不到 $tgt（有池位检出了它？池位不能检出 main、integration），没动（若 git 提示被忽略的文件会被覆盖，先把它们挪走）"
    else
      git switch -q --no-overwrite-ignore -c "$tgt" --track "refs/remotes/origin/$tgt" ||
        sync_alarm "切不到 $tgt（有池位检出了它？池位不能检出 main、integration），没动（若 git 提示被忽略的文件会被覆盖，先把它们挪走）"
    fi
  fi

  # 15 快进（同样带 --no-overwrite-ignore）；失败时检出可能已切到目标分支但没前进
  local now new
  now=$(git rev-parse HEAD 2>/dev/null) || now=''
  if [[ "$now" != "$T" ]]; then
    git merge --ff-only --no-overwrite-ignore -q "$T" ||
      sync_alarm "已切到 $tgt，但快进到 ${T:0:8} 失败（现在在 $(git rev-parse HEAD 2>/dev/null | cut -c1-8)）：查明原因后再跑一次 sync-home"
  fi
  new=$(git rev-parse HEAD 2>/dev/null) || new=''

  # 16 结论；脚本变了就列出文件、写日志
  if [[ "$old" == "$T" ]]; then
    printf '主副本已是最新：%s %s\n' "$tgt" "${T:0:8}"
  else
    printf '主副本已快进：%s %s → %s\n' "$tgt" "${old:0:8}" "${new:0:8}"
  fi
  if [[ -n "$S" ]]; then
    local note="本次快进更新了你本机会运行的脚本：$S（看差异：git diff ${old:0:8} ${new:0:8} -- .ai/bin .github/scripts）"
    printf '%s\n' "$note"
    sync_log "$note"
  fi

  # 17 只报告可以回收的池位，不删；每个池位单独捕获错误
  local n slot verdict list=''
  load_worktrees
  for n in $SLOTS; do
    slot=$(slot_path "$n") || continue
    verdict=$(tree_verdict "$slot") || continue
    split_verdict "$verdict"
    if [[ "$V_KIND" == reclaim ]]; then list+="${list:+、}$n"; fi
  done
  if [[ -n "$list" ]]; then
    printf '可以回收：池位 %s（确认会话都结束后运行 pool.sh release <n>）\n' "$list"
  fi
  return 0
}

# 候选工作树的"备份并删除"建议命令（一行，原样粘贴执行）：删除是备份成功和删除前复核的后续步骤，用 && 串联，
# 备份失败（磁盘满、没权限）、盘点之后提交/分支/改动变了、备份期间又变了，都不会走到 git worktree remove
# （它不加 --force 也会连同被忽略的 local/ 一起删掉）。local/ 是否存在、是否非空在执行时再看（盘点之后新建的也会被备份）。
# 备份之后、删除之前再核对 local/ 与备份逐文件一致（diff -rq；读不了、对不上都不删）：chk 只看 HEAD、分支和 git status，
# 看不见被忽略的 local/ 里复制期间或复制之后又写入的文件。核对到删除之间仍有一小段无法互斥，所以执行前要先停掉这个工作树里的写入者
# （会话、终端、watch）；audit 的"是否仍被运行引用"一列也这样提醒。
# 用子 shell，函数和变量不留在执行者的 shell 里；每个值都用 %q 转义。参数：路径 完整提交号 分支 项目名 日期 目录名。
candidate_remove_cmd() {
  local p=$1 oid=$2 br=$3 proj=$4 day=$5 dir=$6
  printf '(p=%s; o=%s; b=%s; a=~/cezar-archive/%s/%s; n=%s; ' "$(printf '%q' "$p")" "$(printf '%q' "$oid")" "$(printf '%q' "$br")" \
    "$(printf '%q' "$proj")" "$day" "$(printf '%q' "$dir-local")"
  # shellcheck disable=SC2016  # 下面是要原样打印的命令文字
  printf '%s' 'chk() { [ "$(git -C "$p" rev-parse HEAD 2>&1)" = "$o" ] && [ "$(git -C "$p" symbolic-ref -q --short HEAD 2>&1)" = "$b" ] && [ -z "$(git --no-optional-locks -C "$p" status --porcelain 2>&1)" ] || { printf "%s\n" "$1" >&2; return 1; }; }; '
  # shellcheck disable=SC2016
  printf '%s' 'em() { [ ! -e "$p/local" ] && [ ! -L "$p/local" ] && return 0; [ -d "$p/local" ] && [ ! -L "$p/local" ] && [ -z "$(find "$p/local" -mindepth 1 -print -quit 2>&1 || printf x)" ]; }; '
  # shellcheck disable=SC2016
  printf '%s' 'bk() { em || { mkdir -p "$a" && cp -R "$p/local" "$a/$n"; } || { printf "%s\n" "local/ 备份失败，没删" >&2; return 1; }; }; '
  # shellcheck disable=SC2016
  printf '%s' 'vf() { if em; then return 0; fi; diff -rq "$p/local" "$a/$n" >/dev/null 2>&1 || { printf "%s\n" "$1" >&2; return 1; }; }; '
  # shellcheck disable=SC2016
  printf '%s\n' 'chk "盘点之后这个工作树变了（提交、分支或未提交改动），没删" && bk && chk "备份期间这个工作树变了，没删；已备份的 local/ 在 $a，不需要时自己删" && vf "备份之后 local/ 又变了或没法核对（有进程还在写它？），没删；已备份的 local/ 在 $a，先停掉这个工作树里的写入者再重新运行 audit" && git worktree remove -- "$p")'
}

# ---------------------------------------------------------------------------
# audit：只读盘点（M7B 3.5；服务器上以 agent 在 ~/projects/<项目名> 运行，本机在主副本根目录运行）。
# 不加锁、不 fetch（用已有的远程引用）、不写任何文件（索引也不刷新：tree_verdict 里的 status 都带 --no-optional-locks）、
# 不删任何东西，只读 GitHub（gh pr list）。输出三段，字段用制表符分隔，首行是一行"注："：
#   # 工作树（不含主副本）：  <路径>\t<分支或 (游离)>\t<提交前 8 位>\t<目录最后修改日期或 ->\t<可回收|候选|保留|异常>\t<说明>\t<缺的证据或 ->
#   # module/* 与 fix/* 本地分支（没有被任何工作树检出的）：  <分支>\t<提交前 8 位>\t<可删|保留>\t<说明>
#   # 建议命令（只列"可回收""候选""可删"）：  每行一条可以原样复制的命令
# 池位（主副本 local/pool/1 到 6）用 tree_verdict 的结论；池外的工作树（服务器上主要是 Cezar 建的）最高只给"候选"，游离 HEAD 一律"保留"：
# 本脚本读不到运行状态，是否仍被运行引用要人对照驾驶舱的运行中与等待中列表和台账。
# 退出码：列完为 0（即使有些行是"查不到"）；git worktree list 或本地分支读不出为 1；参数错为 2。
# --precheck：开跑前核对会撞名的本地分支（见 audit_precheck），只做这一件事，不出三段盘点。
# ---------------------------------------------------------------------------
# audit --precheck（M7B 3.7）：开跑前、提交服务启动前运行。按 origin/main 上 docs/modules.json 的板块 ID（不含 foundation）核对本地分支：
#   module/<id>（本批会给这个板块建同名分支）、module/<id>-*（疑似已撞过名，Cezar 会把分支建成 module/<id>-<编号>）、
#   fix/<id>-*（本批若给它建返修会撞名）。有就每项一行 `<分支>\t<原因>`，再给下一步，退出 1；没有退出 0。
# 读不到或形状不对的计划退出 1（绝不当成"没有撞名"）。不加锁、不 fetch（F1 前一条已 fetch）、不写任何东西、不删分支。
audit_precheck() {
  local plan ids id refs ref b hits=0 why exact
  plan=$(MSYS_NO_PATHCONV=1 git show 'origin/main:docs/modules.json' 2>/dev/null) || plan=''
  # shellcheck disable=SC2016  # 下面是 node 的程序文字
  ids=$(printf '%s' "$plan" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; }).on("end", () => {
      try {
        const j = JSON.parse(s);
        if (!j || !Array.isArray(j.modules)) process.exit(3);
        const out = [];
        for (const m of j.modules) {
          if (!m || typeof m.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(m.id)) process.exit(3);
          if (m.id !== "foundation") out.push(m.id);
        }
        process.stdout.write(out.join("\n") + (out.length ? "\n" : ""));
      } catch (e) { process.exit(3); }
    });' 2>/dev/null) || die 1 '读不到 origin/main 上的 docs/modules.json（没有这个文件、不是 {"modules":[{"id":…}]} 的形状，或这台机器没有 node）：没有核对，不能当成"没有会撞名的分支"。'
  refs=$(git for-each-ref --format='%(refname)' refs/heads/module refs/heads/fix 2>/dev/null) ||
    die 1 '读不到本地分支，没有核对'
  while IFS= read -r ref; do
    [[ "$ref" == refs/heads/module/* || "$ref" == refs/heads/fix/* ]] || continue
    b=${ref#refs/heads/}
    why='' exact=''
    while IFS= read -r id; do
      [[ -n "$id" ]] || continue
      if [[ "$b" == "module/$id" ]]; then why="本批要给板块 $id 建这个分支，会撞名"; exact=1; break; fi
    done <<<"$ids"
    if [[ -z "$exact" ]]; then
      while IFS= read -r id; do
        [[ -n "$id" ]] || continue
        if [[ "$b" == "module/$id-"* ]]; then why="疑似已经撞过名：板块 $id 的分支被建成了带后缀的名字"; break; fi
        if [[ "$b" == "fix/$id-"* ]]; then why="本批若给板块 $id 建返修，会撞上这个分支"; break; fi
      done <<<"$ids"
    fi
    if [[ -n "$why" ]]; then
      printf '%s\t%s\n' "${b//[$'\t\r\n']/ }" "$why"
      hits=$((hits + 1))
    fi
  done <<<"$refs"
  if ((hits)); then
    printf '%s\n' '先按 3.5.3"残留分支"处理：运行 bash .ai/bin/pool.sh audit 看哪些可删'
    return 1
  fi
  printf '%s\n' '没有会撞名的本地分支'
}

cmd_audit() {
  require_main_root
  local precheck=0
  while (($#)); do
    case "$1" in
      --precheck) precheck=1 ;;
      *) usage ;;
    esac
    shift
  done
  if ((precheck)); then audit_precheck; return; fi
  load_worktrees
  ((${#WT_RECORDS[@]})) || die 1 '读不到 git worktree list，没有盘点'
  local refs
  refs=$(git for-each-ref --format='%(refname)%09%(objectname)' refs/heads/module refs/heads/fix 2>/dev/null) ||
    die 1 '读不到本地分支，没有盘点'

  local proj today rec p n slot vpath date_col branch_col label why miss dir shown ref oid b pr kind num
  local -a cmds=()
  proj=${MAIN_ROOT##*/}
  today=$(date +%Y-%m-%d)

  printf '%s\n' '注：用的是上次 fetch 的远程状态；先 git fetch origin --prune 再看更准'
  printf '%s\n' '# 工作树（不含主副本）'
  for rec in "${WT_RECORDS[@]}"; do
    [[ "$rec" == 'worktree '* ]] || continue
    p=${rec#worktree }
    if same_path "$p" "$MAIN_ROOT" || [[ "$p" -ef "$MAIN_ROOT" ]]; then continue; fi
    slot=''
    for n in $SLOTS; do
      if same_path "$p" "$MAIN_ROOT/$POOL_DIR/$n"; then slot=$n; break; fi
    done
    vpath=$p
    [[ -z "$slot" ]] || vpath="$MAIN_ROOT/$POOL_DIR/$slot"
    split_verdict "$(tree_verdict "$vpath")"
    miss=-
    if [[ -n "$slot" ]]; then
      case "$V_KIND" in
        reclaim) label=可回收; cmds+=("bash .ai/bin/pool.sh release $slot") ;;
        keep) label=保留 ;;
        *) label=异常 ;;
      esac
      why=$V_MSG
    else
      case "$V_KIND" in
        keep|reclaim)
          if [[ "$V_HEAD" != - && -z "$V_BRANCH" ]]; then
            label=保留; why='游离：可能是运行中或等待中的任务'
          elif [[ "$V_KIND" == reclaim ]]; then
            label=候选; why=$V_MSG
            miss='是否仍被运行引用：未知，删前对照驾驶舱的运行中与等待中列表和台账；执行前先停掉该工作树里的写入者（会话、终端、watch）'
            dir=${p##*/}
            cmds+=("$(candidate_remove_cmd "$p" "$V_HEAD" "$V_BRANCH" "$proj" "$today" "$dir")")
          else
            label=保留; why=$V_MSG
          fi ;;
        *) label=异常; why=$V_MSG ;;
      esac
    fi
    date_col=$(date -r "$p" +%Y-%m-%d 2>/dev/null) || date_col=''
    if [[ "$V_HEAD" == - ]]; then branch_col=-; else branch_col=${V_BRANCH:-(游离)}; fi
    shown=${p//[$'\t\r\n']/ }
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$shown" "$branch_col" "${V_HEAD:0:8}" "${date_col:--}" "$label" "$why" "$miss"
  done

  printf '%s\n' '# module/* 与 fix/* 本地分支（没有被任何工作树检出的）'
  while IFS=$'\t' read -r ref oid; do
    [[ "$ref" == refs/heads/module/* || "$ref" == refs/heads/fix/* ]] || continue
    b=${ref#refs/heads/}
    if branch_checked_out "$b"; then continue; fi
    pr=$(pr_evidence "$b" "$oid")
    kind=${pr%% *}; num=${pr#* }
    label=保留
    case "$kind" in
      DONE) label=可删; why="PR #$num 已结束，提交都在 PR 里"; cmds+=("git update-ref -d $(printf '%q' "refs/heads/$b") $oid") ;;
      OPEN) why="PR #$num 还开着；失败留下的草稿 PR 按账本重做流程处理" ;;
      NONE) why='没有 PR：可能是运行中的任务，先看台账' ;;
      AHEAD) why='有没进 PR 的提交' ;;
      *) why='查不到 PR 状态' ;;
    esac
    printf '%s\t%s\t%s\t%s\n' "${b//[$'\t\r\n']/ }" "${oid:0:8}" "$label" "$why"
  done <<<"$refs"

  printf '%s\n' '# 建议命令（只列"可回收""候选""可删"；本脚本没有执行，也没有删除任何东西）'
  if ((${#cmds[@]})); then printf '%s\n' "${cmds[@]}"; fi
  return 0
}

cmd=${1:-}; [[ -n "$cmd" ]] || usage; shift
case "$cmd" in
  prepare|claim|check|release|status|sync-home|audit) "cmd_${cmd//-/_}" "$@" ;;
  *) usage ;;
esac

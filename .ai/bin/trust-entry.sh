#!/usr/bin/env bash
# 服务器上的可信入口（云端版，手册 D3 第 1 步"可信入口"）：装成 /usr/local/bin/cezar-trust，属主 root，以单独的系统用户 cezar-trust 运行。
# 机器账号的令牌只放在这个用户的家目录里（~/tokens/<owner>__<repo>/machine-token，目录名一律小写，权限 600），agent、Cezar、提交服务都读不到；
# agent 只能经一条 sudo 规则调用本脚本（agent ALL=(cezar-trust) NOPASSWD: /usr/local/bin/cezar-trust），本脚本只做下面几件固定的事：
#   cezar-trust has <owner/repo>              这个仓库有没有存机器账号的令牌（退出 0 有，3 没有；不读令牌）
#   cezar-trust check <owner/repo>            用令牌读一次 gh api user，打印账号名（令牌本身不打印）
#   cezar-trust dispatch-review <owner/repo>  从标准输入读审查回执的触发载荷（review-run.mjs 组好的 {"pr","nonce","receipt"}），
#                                             核对形状后用机器账号触发 independent-review.yml（签发工作流只认维护者或机器账号触发）
#   cezar-trust merge <owner/repo> <PR>       在本用户自己的仓库副本里（~/repos/<owner>__<repo>，停在 origin/main）照常运行合并入口
#                                             trusted-run.sh merge-pr.sh <PR>（从 origin/main 导出的可信副本重新判定），机器账号令牌只给这一个进程。
#                                             merge-pr.sh 在门禁路径判定允许、正要合并时把 PR 交到这里（守卫为红的修订、批准记录、极简档的板块、发布
#                                             都要机器账号的越过权限）。改护栏文件的 PR 一律不合（退出 6，交给你）：入口跑的就是 main 上的这些代码。
# 这样 agent 自己的 GitHub 登录可以只是开发令牌（不在任何越过名单里），审查照样签发。它挡的是"令牌落进 worker 手里"；
# 回执内容仍是 agent 那边生成的（同一系统用户上的残留限制，手册 3.5"GitHub 令牌"）。
# 退出码：0 成功；2 用法错误或载荷不合格；3 这个仓库没有令牌或令牌文件不安全；其他是 gh 的退出码。
# sudo 要保留默认的 env_reset 和 secure_path（第一行的 env bash 靠它找到系统的 bash，也不让 agent 带进 GH_*、代理之类的变量）。
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
umask 077
PATH=/usr/local/bin:/usr/bin:/bin
# sudo 会换掉大部分环境变量；这里再把会影响 gh 的都去掉，只留下面显式设的。
unset GH_TOKEN GITHUB_TOKEN GH_HOST GH_REPO GH_CONFIG_DIR GH_ENTERPRISE_TOKEN HTTPS_PROXY HTTP_PROXY https_proxy http_proxy 2>/dev/null || true

fail() {
  printf 'cezar-trust: %s\n' "$1" >&2
  exit "${2:-1}"
}

action=${1:-}
repo=${2:-}
pr=${3:-}
usage='usage: cezar-trust has|check|dispatch-review <owner/repo> | cezar-trust merge <owner/repo> <PR>'
[[ "$repo" =~ ^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$ && "$repo" != *..* ]] || fail "$usage" 2
if [[ "$action" == merge ]]; then
  [[ $# -eq 3 && "$pr" =~ ^[1-9][0-9]{0,8}$ ]] || fail "$usage" 2
else
  [[ $# -eq 2 ]] || fail "$usage" 2
fi
home=$(getent passwd "$(id -un)" | cut -d: -f6)
[[ -n "$home" && -d "$home" ]] || fail 'cannot find the home directory of the trusted user' 1
export HOME="$home" GH_CONFIG_DIR="$home/.config/gh"
cd "$home"
# GitHub 的 owner/repo 不分大小写：令牌目录一律用小写，免得写法不同就找不到。
key=${repo/\//__}
key=${key,,}
dir="$home/tokens/$key"
token_file="$dir/machine-token"

case "$action" in
  has) [[ -f "$token_file" && ! -L "$token_file" && -s "$token_file" ]] && exit 0 || exit 3 ;;
  check|dispatch-review|merge) ;;
  *) fail "$usage" 2 ;;
esac

# 令牌文件：普通文件、不是链接、属于本用户、权限 600、非空、只有一行令牌。
[[ -f "$token_file" && ! -L "$token_file" ]] || fail "no machine token for $repo: put it in $token_file (manual D3, trusted entry)" 3
[[ "$(stat -c '%U %a' "$token_file")" == "$(id -un) 600" ]] || fail "$token_file must belong to $(id -un) with mode 600" 3
token=$(head -n 1 "$token_file" | tr -d '[:space:]')
[[ "$token" =~ ^(github_pat_|gh[pousr]_)[A-Za-z0-9_]{20,255}$ ]] || fail "$token_file does not hold a GitHub token" 3
export GH_TOKEN="$token"
unset token

log() {
  mkdir -p "$home/logs"
  printf '%s %s %s %s\n' "$(date -u +'%FT%TZ')" "$action" "$repo" "${1:-}" >> "$home/logs/$key.log" 2>/dev/null || true
}

case "$action" in
  check)
    login=$(timeout 30s gh api user --jq .login) || fail 'the machine token was refused by GitHub' 1
    log "$login"
    printf '%s\n' "$login"
    ;;
  dispatch-review)
    # 载荷至多 256 KiB；只许三个键：pr（PR 编号）、nonce（16 位十六进制）、receipt（base64url，至多 60000 字，同签发侧的上限）。
    payload=$(head -c 262145)
    (( ${#payload} <= 262144 )) || fail 'the payload is too large' 2
    command -v jq >/dev/null || fail 'jq is required' 1
    # -s：整段输入必须恰好是一份 JSON（几份连在一起时 jq -e 只看最后一份）。
    jq -es 'length == 1 and (.[0] | type == "object" and (keys == ["nonce", "pr", "receipt"]) and
      (.pr | type == "string" and test("^[1-9][0-9]{0,8}$")) and
      (.nonce | type == "string" and test("^[0-9a-f]{16}$")) and
      (.receipt | type == "string" and test("^[A-Za-z0-9_-]{1,60000}$")))' <<< "$payload" >/dev/null ||
      fail 'the payload is not a review receipt dispatch' 2
    pr=$(jq -r .pr <<< "$payload")
    log "pr=$pr"
    printf '%s' "$payload" | timeout 60s gh workflow run independent-review.yml -R "$repo" --ref main --json
    ;;
  merge)
    # 出错时也按合并入口的约定给出最后一行结果 JSON（调用方读它）。
    refuse() {
      jq -nc --arg pr "$pr" --arg why "$1" --arg note "$2" '{ result: "refused", pr: ($pr | tonumber), reason: $why, next: $note }'
      exit "${3:-1}"
    }
    command -v node >/dev/null && command -v jq >/dev/null || fail 'node and jq are required' 1
    # 护栏不经入口合并：改 .ai/、.github/（进 main 的批准记录那一个文件除外）、代理说明、档位、授权与审查范围的 PR，交给你。
    # 入口跑的是 origin/main 上的合并脚本；这样 main 上的这些文件只有你能改，入口运行的代码也就一直是你认可的那份。
    files=$(timeout 60s gh api --paginate "repos/$repo/pulls/$pr/files" --jq '.[].filename' 2>/dev/null) ||
      refuse pr-unreadable 'could not read the files of the pull request' 1
    guarded=$(grep -E '^(\.github/|\.ai/|\.claude/|\.codex/|\.gemini/)|^(AGENTS|CLAUDE|GEMINI)\.md$|^docs/(tier\.md|ops/authorizations\.md|review-scope\.md)$' <<< "$files" || true)
    if [[ -n "$guarded" && "$guarded" != ".github/release-approvals.json" ]]; then
      log "pr=$pr refused guardrail"
      refuse guardrail-change 'this pull request changes guardrail files (.ai/, .github/, AGENTS.md, docs/tier.md, authorizations): the maintainer merges it' 6
    fi
    # 同一个仓库同时只跑一次：副本、它的合并状态和临时工作树都只在锁里改；上次中断留下的 git 锁在锁里清掉。
    clone="$home/repos/$key"
    mkdir -p "$home/repos"
    exec 9>"$home/repos/$key.lock"
    flock -w 900 9 || refuse entry-busy 'another merge of this repository is still running in the trusted entry' 5
    helper='!/usr/bin/gh auth git-credential'
    if [[ ! -d "$clone/.git" ]]; then
      rm -rf -- "$clone"
      timeout 300s git -c credential.helper= -c "credential.helper=$helper" clone -q "https://github.com/$repo.git" "$clone" ||
        refuse clone-failed "could not clone $repo (the machine token needs Contents read/write)" 1
      git -C "$clone" config credential.helper "$helper"
    fi
    cd "$clone"
    rm -f .git/index.lock .git/HEAD.lock
    git worktree prune >/dev/null 2>&1 || true
    timeout 120s git fetch -q --no-tags --prune origin || refuse fetch-failed 'could not fetch origin' 1
    git checkout -q -f --detach refs/remotes/origin/main || refuse checkout-failed 'could not check out origin/main' 1
    git clean -q -fdx -e local/ >/dev/null 2>&1 || true
    log "pr=$pr"
    runner=$(mktemp "$home/trusted-run-XXXXXX")
    trap 'rm -f -- "$runner"' EXIT
    MSYS_NO_PATHCONV=1 git show refs/remotes/origin/main:.ai/bin/trusted-run.sh > "$runner" || refuse no-trusted-run 'origin/main has no .ai/bin/trusted-run.sh' 1
    # CEZAR_TRUST_INSIDE：merge-pr.sh 在入口里运行，不再把目标是 main 的合并转回入口（批准记录流程会递归调用它）。
    rc=0
    CEZAR_TRUST_INSIDE=1 bash "$runner" merge-pr.sh "$pr" || rc=$?
    exit "$rc"
    ;;
esac

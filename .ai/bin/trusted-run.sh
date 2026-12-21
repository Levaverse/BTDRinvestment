#!/usr/bin/env bash
# Usage: trusted-run.sh merge-pr.sh <args>   Runs the named script from a verified export of origin/main.
# Only merge-pr.sh may be run this way. Every call fetches origin/main into refs/remotes/origin/main, pins that one commit (the exact ref
# read with `git show-ref --verify`, object type checked; the short name origin/main is never resolved, a tag or local branch of that
# name would win the lookup), takes trusted-export.mjs from the same commit (never from the worktree), and exports .ai/bin and .github/scripts of the commit into
# <git common dir>/review-trusted/<commit>/ (the directory name is the commit; an existing directory is reused only after its
# manifest check passes: same commit, same file list, no extra file, every file's content hash equal to git's). The script then runs
# from that copy with TRUSTED_MAIN_SHA and TRUSTED_DIR set, so a task branch cannot change the merge entry that judges it.
# The export covers merge-gate.mjs's TRUSTED_COPY_PATHS. The copy is shared by every run of the same commit and is not removed here.
# Exit: the exit code of the named script; 1 when origin/main cannot be fetched or exported; 2 for any other script name.
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }
name=${1:-}; shift || true
[[ "$name" == merge-pr.sh ]] || { printf '%s\n' 'Only merge-pr.sh runs through trusted-run.sh.' >&2; exit 2; }
git fetch --no-tags -q origin +refs/heads/main:refs/remotes/origin/main || { printf '%s\n' 'Could not fetch origin/main.' >&2; exit 1; }
main_ref=$(git show-ref --verify refs/remotes/origin/main) || { printf '%s\n' 'Could not read origin/main.' >&2; exit 1; }
main_sha=${main_ref%% *}
[[ $main_ref == "$main_sha refs/remotes/origin/main" && $main_sha =~ ^[0-9a-f]{40}$ && $(git cat-file -t "$main_sha" 2>/dev/null) == commit ]] ||
  { printf '%s\n' 'origin/main is not a commit.' >&2; exit 1; }
tool=$(mktemp -d "$(git rev-parse --git-common-dir)/trusted-tool-XXXXXX") || exit 1
trap 'rm -rf -- "$tool"' EXIT
MSYS_NO_PATHCONV=1 git show "$main_sha:.ai/bin/trusted-export.mjs" > "$tool/trusted-export.mjs" 2>/dev/null ||
  { printf '%s\n' 'origin/main has no .ai/bin/trusted-export.mjs yet: merge the change that adds it into main first.' >&2; exit 1; }
dir=$(node "$tool/trusted-export.mjs" "$main_sha" | tr -d '\r') && [[ -n $dir ]] ||
  { printf '%s\n' 'Could not export the trusted copy.' >&2; exit 1; }
[[ -d $dir && -f $dir/.ai/bin/$name ]] || { printf '%s\n' "The trusted copy has no .ai/bin/$name." >&2; exit 1; }
TRUSTED_MAIN_SHA=$main_sha TRUSTED_DIR=$dir bash "$dir/.ai/bin/$name" "$@"

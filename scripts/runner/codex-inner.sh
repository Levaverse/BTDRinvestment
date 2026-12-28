#!/usr/bin/env bash
# 以 Codex 用户运行（sudoers 只放行这一条）：每次新建一个空目录，只留 Codex 需要的环境变量，跑完就删。
set -euo pipefail
model="$1"
schema_b64="$2"
[[ "$model" =~ ^[A-Za-z0-9._-]+$ ]] || exit 64
[[ "$schema_b64" =~ ^[A-Za-z0-9+/=]+$ ]] || exit 64
home="$(getent passwd "$(id -un)" | cut -d: -f6)"
work="$(mktemp -d "$home/work/run.XXXXXX")"
trap 'rm -rf "$work"' EXIT
printf '%s' "$schema_b64" | base64 -d > "$work/schema.json"
cd "$work"
env -i HOME="$home" PATH="$home/.local/bin:/usr/bin:/bin" CODEX_HOME="$home/.codex" \
  "$home/.local/bin/codex" exec --ephemeral --skip-git-repo-check -s read-only -m "$model" \
  --output-schema "$work/schema.json" -o "$work/result.json" --json - 2>/dev/null && status=0 || status=$?
[ -f "$work/result.json" ] && cat "$work/result.json" >&2
exit "$status"

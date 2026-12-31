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
# 超时由这里自己管（plan 3.1"超过 5 分钟就结束"，第四次审查 F18）：runner 的适配器到 5 分钟只能杀掉它自己启动的外层进程，
# 杀不到 sudo 之后以 Codex 用户运行的这一层。timeout 把 codex 放进自己的进程组，到时连同它的子进程一起结束：
# 270 秒先发 TERM，再过 10 秒还在就 KILL，总共 280 秒，早于适配器的 300 秒；超时退出码非 0，适配器按没读成处理。
env -i HOME="$home" PATH="$home/.local/bin:/usr/bin:/bin" CODEX_HOME="$home/.codex" \
  timeout --signal=TERM --kill-after=10 270 \
  "$home/.local/bin/codex" exec --ephemeral --skip-git-repo-check -s read-only -m "$model" \
  --output-schema "$work/schema.json" -o "$work/result.json" --json - 2>/dev/null && status=0 || status=$?
[ -f "$work/result.json" ] && cat "$work/result.json" >&2
exit "$status"

#!/usr/bin/env bash
# CODEX_LAUNCHER（plan 1.6，CR-006）：runner 调用它，它以 Codex 用户运行固定的内层脚本。
# 只接受 src/lib/adapters/llm/parse.ts#codexArgs 那一种参数形状；提示词走标准输入；结果写回 runner 给的 -o 文件。
set -euo pipefail
CODEX_USER="${CODEX_USER:-btdr-codex}"
INNER="/usr/local/libexec/btdr-codex-inner"

[ "$#" -eq 13 ] || { echo "参数形状不对" >&2; exit 64; }
[ "$1" = exec ] && [ "$2" = --ephemeral ] && [ "$3" = --skip-git-repo-check ] && [ "$4" = -s ] && [ "$5" = read-only ] && [ "$6" = -m ] || { echo "参数形状不对" >&2; exit 64; }
model="$7"
[ "$8" = --output-schema ] && [ "${10}" = -o ] && [ "${12}" = --json ] && [ "${13}" = - ] || { echo "参数形状不对" >&2; exit 64; }
schema_file="$9"
output_file="${11}"
[[ "$model" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "模型名不合规" >&2; exit 64; }
[ -f "$schema_file" ] && [ "$(dirname "$schema_file")" = "$(dirname "$output_file")" ] || { echo "输出文件要和格式文件在同一个临时目录" >&2; exit 64; }

schema_b64="$(base64 -w0 < "$schema_file")"
# 内层把事件流写到标准输出、最后一条消息写到标准错误；这里把后者存进 runner 自己的临时目录。
# 用 exec：适配器结束的就是 sudo 本身，不会留下一个孤立的外层 shell；内层自己在 280 秒内结束（codex-inner.sh）。
exec sudo -n -u "$CODEX_USER" "$INNER" "$model" "$schema_b64" 2> "$output_file"

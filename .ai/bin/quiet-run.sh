#!/usr/bin/env bash
# 跑一条检查命令（本地检查、类型检查、测试），完整输出写进日志文件，屏幕上只留短的一段：通过时一行；没通过时，最多 40 行看起来像
# 失败的行（FAIL、Error、✗ 这类），再加最后 40 行。AI 会话每一轮都会把屏幕上的输出重读一遍，所以只留够修的那几行
# （手册 3.1 AGENTS.md 第 7 节"省着读"）。要看全文就按行号读日志里需要的那一段。
#   bash .ai/bin/quiet-run.sh <日志文件> <命令> [参数…]
# 例：bash .ai/bin/quiet-run.sh local/logs/verify.log corepack pnpm verify
# 退出码：那条命令自己的退出码；用法不对是 2。
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
  { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }

log=${1:-}
if [[ -z "$log" || $# -lt 2 ]]; then
  printf '%s\n' '用法：bash .ai/bin/quiet-run.sh <日志文件> <命令> [参数…]' >&2
  exit 2
fi
shift
mkdir -p "$(dirname -- "$log")"

set +e
"$@" >"$log" 2>&1
code=$?
set -e

lines=$(wc -l <"$log" | tr -d ' ')
plain() { sed -E $'s/\x1b\\[[0-9;?]*[A-Za-z]//g' "$log"; }
if [[ $code -eq 0 ]]; then
  printf '通过：%s（完整输出 %s，共 %s 行）\n' "$*" "$log" "$lines"
  exit 0
fi
printf '没通过（退出码 %s）：%s\n完整输出在 %s，共 %s 行；要看别的部分，按行号读那个文件。\n' "$code" "$*" "$log" "$lines"
printf '%s\n' '--- 看起来像失败的行（最多 40 行，前面是行号）---'
plain | grep -nE 'FAIL|Fail|✗|✕|×|Error|ERR!|error TS|AssertionError|[Ee]xpected|not ok|failed' | head -n 40 || true
printf '%s\n' '--- 最后 40 行 ---'
plain | tail -n 40
exit "$code"

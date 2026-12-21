#!/usr/bin/env bash
# Usage: ledger.sh status|redo|adopt|reopen|amend ... (see the header of ledger.mjs). Writes need the submit service's lock.
# Exit 2 means a usage error or missing environment; 4 means the submit service is running and holds the lock.
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
project=${CEZAR_PROJECT_NAME:-}; root=${CEZAR_PROJECT_ROOT:-}
[[ "$project" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ && "$root" == /* && -d "$root" && -n ${CEZAR_BATCH:-} ]] ||
  { printf '%s\n' '先运行 set -a; source ~/cezar-state/submit-modules.env; set +a 再用本命令。' >&2; exit 2; }
for arg in "$@"; do [[ "$arg" == --dry-run ]] && exec node "$root/.ai/bin/ledger.mjs" "$@"; done
[[ "${1:-}" == status ]] && exec node "$root/.ai/bin/ledger.mjs" "$@"
exec 9>"$HOME/cezar-state/$project/submit-modules.lock"
flock -n 9 || { printf '%s\n' '提交服务正在运行（它持有项目锁），不能改账本。先停：systemctl --user stop submit-modules（系统级服务用 sudo systemctl stop submit-modules），改完再启动。' >&2; exit 4; }
export CEZAR_LEDGER_LOCK_FD=9
exec node "$root/.ai/bin/ledger.mjs" "$@"

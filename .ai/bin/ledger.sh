#!/usr/bin/env bash
# Usage: ledger.sh status|redo|adopt|reopen|amend ... (see the header of ledger.mjs). Writes need the submit service's lock.
# Settings: whatever is already set in the environment wins; what is not set comes from the project's own settings
# file ~/cezar-state/<project>/submit-modules.env (manual 3.5.3 "提交服务的设置"; the project is CEZAR_PROJECT_NAME, else the name of
# the checkout this script is in). GH_TOKEN comes from ~/cezar-state/<project>/github.env when it is not set already. Both files are read
# the way systemd reads them (one NAME=value per line, surrounding quotes removed), never run as shell code.
# Exit 2 means a usage error or missing or mismatched settings; 4 means the submit service is running and holds the lock.
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
load_settings() {
  local line key value
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*(#|$) ]] && continue
    [[ $line =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    key=${BASH_REMATCH[1]}; value=${BASH_REMATCH[2]}
    value=${value#"${value%%[![:space:]]*}"}; value=${value%"${value##*[![:space:]]}"}
    if [[ $value =~ ^\"(.*)\"$ || $value =~ ^\'(.*)\'$ ]]; then value=${BASH_REMATCH[1]}; fi
    [[ -n ${!key:-} ]] && continue
    printf -v "$key" '%s' "$value"
    export "${key?}"
  done < "$1"
}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
project=${CEZAR_PROJECT_NAME:-$(basename "$here")}
if [[ "$project" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]]; then
  state="$HOME/cezar-state/$project"
  if [[ -f "$state/submit-modules.env" ]]; then
    load_settings "$state/submit-modules.env"
    # A settings file copied from another project would edit that project's ledger.
    [[ -z ${CEZAR_PROJECT_NAME:-} || "$CEZAR_PROJECT_NAME" == "$project" ]] ||
      { printf '%s\n' "$state/submit-modules.env 写的项目是 $CEZAR_PROJECT_NAME，不是 $project：改对这个文件再运行。" >&2; exit 2; }
  fi
  if [[ -f "$state/github.env" ]]; then load_settings "$state/github.env"; fi
fi
export CEZAR_PROJECT_NAME=${CEZAR_PROJECT_NAME:-$project} CEZAR_PROJECT_ROOT=${CEZAR_PROJECT_ROOT:-} CEZAR_BATCH=${CEZAR_BATCH:-}
project=$CEZAR_PROJECT_NAME; root=$CEZAR_PROJECT_ROOT
[[ "$project" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ && "$root" == /* && -d "$root" && -n $CEZAR_BATCH ]] ||
  { printf '%s\n' "缺 CEZAR_PROJECT_NAME、CEZAR_PROJECT_ROOT 或 CEZAR_BATCH：直接给出这三个变量，或写进 ~/cezar-state/${project:-<项目名>}/submit-modules.env（提交服务的设置文件，手册 3.5.3）。" >&2; exit 2; }
for arg in "$@"; do [[ "$arg" == --dry-run ]] && exec node "$root/.ai/bin/ledger.mjs" "$@"; done
[[ "${1:-}" == status ]] && exec node "$root/.ai/bin/ledger.mjs" "$@"
exec 9>"$HOME/cezar-state/$project/submit-modules.lock"
flock -n 9 || { printf '%s\n' "提交服务正在运行（它持有项目锁），不能改账本。先停：systemctl --user stop submit-modules@$project（系统级服务用 sudo systemctl stop submit-modules@$project），改完再启动。" >&2; exit 4; }
export CEZAR_LEDGER_LOCK_FD=9
exec node "$root/.ai/bin/ledger.mjs" "$@"

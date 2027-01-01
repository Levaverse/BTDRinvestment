#!/usr/bin/env bash
# Exit 0 means the batch finished or another invocation already owns the lock.
# Exit nonzero means configuration or a required local operation failed; 78 means a setting has to be fixed first (no restart helps).
# Started by submit-modules@<project>.service (manual 3.5.3 "提交服务的设置") with the project's settings file loaded.
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
umask 077
export PATH="$HOME/.local/bin:$PATH"

batch=${1:-}
project=${CEZAR_PROJECT_NAME:-}
root=${CEZAR_PROJECT_ROOT:-}
if [[ ! "$batch" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ || ! "$project" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ||
      "$root" != /* || ! -d "$root" ]]; then
  printf '%s\n' 'Set CEZAR_PROJECT_ROOT, CEZAR_PROJECT_NAME and pass a valid batch name.' >&2
  exit 1
fi
# The instance name (submit-modules@<project>) and the settings file must name the same project: a copied settings file would
# otherwise run another project's batch under this unit.
if [[ -n ${CEZAR_UNIT_PROJECT:-} && "$CEZAR_UNIT_PROJECT" != "$project" ]]; then
  printf '%s\n' "This unit is for project $CEZAR_UNIT_PROJECT but its settings name $project (~/cezar-state/$CEZAR_UNIT_PROJECT/submit-modules.env)." >&2
  exit 78
fi
directory="$HOME/cezar-state/$project"
mkdir -p "$directory"
exec 9>"$directory/submit-modules.lock"
if ! flock -n 9; then
  printf '%s\n' 'A submit service already owns this project lock.'
  exit 0
fi
# Run inside the checkout: the failure classifier and the minimal tier's merge evidence call gh and git in the current directory.
cd "$root"
exec node "$root/.ai/bin/submit-modules.mjs" "$batch"

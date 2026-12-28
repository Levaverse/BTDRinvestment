#!/usr/bin/env bash
# 隔离检查（plan 1.6）：部署和切换到 trial、live 时都运行，任一项不过就以非 0 退出。
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root

fail=0
check() {
  local label="$1"; shift
  if "$@"; then say "PASS $label"; else say "FAIL $label"; fail=1; fi
}
not() { ! "$@"; }
as_user() { local u="$1"; shift; runuser -u "$u" -- "$@" 2>/dev/null; }

agent_groups="$(id -nG "$AGENT_USER" 2>/dev/null || true)"
runner_groups="$(id -nG "$RUNNER_USER" 2>/dev/null || true)"
codex_groups="$(id -nG "$CODEX_USER" 2>/dev/null || true)"

check "用户 $RUNNER_USER、$CODEX_USER 存在" id "$RUNNER_USER" >/dev/null
check "用户 $CODEX_USER 存在" id "$CODEX_USER" >/dev/null
check "$AGENT_USER 没有 sudo" not sh -c "sudo -l -U '$AGENT_USER' 2>/dev/null | grep -q '(ALL\\|(root'"
for g in sudo wheel admin docker lxd libvirt disk adm; do
  check "$AGENT_USER 不在 $g 组" not sh -c "printf ' %s ' $agent_groups | grep -q ' $g '"
done
shared=""
for g in $agent_groups; do
  for h in $runner_groups $codex_groups; do [ "$g" = "$h" ] && shared="$shared $g"; done
done
check "$AGENT_USER 与 runner、Codex 用户没有共同的组" test -z "$shared"
check "密钥文件归 root、权限 600" sh -c "[ \"\$(stat -c '%U %a' '$ENV_FILE')\" = 'root 600' ]"
check "$AGENT_USER 读不到密钥文件" not as_user "$AGENT_USER" test -r "$ENV_FILE"
check "$CODEX_USER 读不到密钥文件" not as_user "$CODEX_USER" test -r "$ENV_FILE"
check "$AGENT_USER 写不了代码目录" not as_user "$AGENT_USER" test -w "$RELEASES_DIR"
if [ -e "$CURRENT_LINK" ]; then
  check "$AGENT_USER 写不了当前版本" not as_user "$AGENT_USER" test -w "$(readlink -f "$CURRENT_LINK")"
  check "$RUNNER_USER 写不了当前版本" not as_user "$RUNNER_USER" test -w "$(readlink -f "$CURRENT_LINK")"
fi
check "/proc 以 hidepid 挂载（别的用户看不到 runner 的进程）" sh -c "findmnt -no OPTIONS /proc | grep -Eq 'hidepid=(2|invisible)'"
check "$AGENT_USER 读不到 Codex 的登录文件" not as_user "$AGENT_USER" test -r "$CODEX_HOME_DIR/.codex/auth.json"
check "$RUNNER_USER 读不到 Codex 的登录文件" not as_user "$RUNNER_USER" test -r "$CODEX_HOME_DIR/.codex/auth.json"
check "$RUNNER_USER 以 $CODEX_USER 只能运行那一条命令" sh -c "[ \"\$(sudo -l -U '$RUNNER_USER' 2>/dev/null | grep -c NOPASSWD)\" = 1 ] && sudo -l -U '$RUNNER_USER' 2>/dev/null | grep -q '($CODEX_USER) NOPASSWD: $CODEX_INNER\$'"
check "Codex 启动脚本归 root、别人改不了" sh -c "[ \"\$(stat -c '%U %a' '$CODEX_OUTER')\" = 'root 755' ] && [ \"\$(stat -c '%U %a' '$CODEX_INNER')\" = 'root 755' ]"

if [ "$fail" -ne 0 ]; then
  say "ISOLATION FAIL"
  exit 1
fi
say "ISOLATION PASS"

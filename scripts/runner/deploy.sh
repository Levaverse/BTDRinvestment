#!/usr/bin/env bash
# 部署（plan 第 11 节第 5 步）：只接受 main 上由发起人指定的 40 位提交号；先跑隔离检查；以 watch 启动，等心跳变绿。
# 用法：sudo scripts/runner/deploy.sh <提交号> [--first-start]
#   每次部署都按同样的条件核对（第四次审查 F10）：六个板块已交付、evidence.json 的 migration 就是这个提交号（第 11 节第 3 步的收据）、
#   不早于跟投回退下限；--first-start 只为兼容旧写法，不再改变检查内容。
#   启动之后等一次由 runner 自己发出的成功心跳（心跳任务只在本轮应跑的任务都成功后才发，plan 4.7），超时就停 runner、拒绝。
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root

sha="${1:-}"
extra="${2:-}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "要给 40 位提交号"
[ -z "$extra" ] || [ "$extra" = "--first-start" ] || die "用法：deploy.sh <提交号> [--first-start]"
wait_min="${HEARTBEAT_WAIT_MINUTES:-75}"
[[ "$wait_min" =~ ^[0-9]+$ ]] && [ "$wait_min" -ge 1 ] || die "HEARTBEAT_WAIT_MINUTES 要是正整数"

say "== 隔离检查"
"$(dirname "$0")/check-isolation.sh" || die "隔离检查没过，不部署"

say "== 核对提交号在 main 上"
git -C "$REPO_DIR" fetch --quiet origin main
git -C "$REPO_DIR" merge-base --is-ancestor "$sha" origin/main || die "$sha 不在 origin/main 上"
# 有人存过钱后不能低于跟投回退下限（plan 第 11 节）：部署和回退同一个检查（第四次审查 F9）。
check_rollback_floor "$sha"

release="$RELEASES_DIR/$sha"
if [ ! -d "$release" ]; then
  say "== 取出 $sha"
  tmp="$(mktemp -d "$RELEASES_DIR/.tmp.XXXXXX")"
  git -C "$REPO_DIR" archive "$sha" | tar -x -C "$tmp"
  (cd "$tmp" && corepack pnpm install --frozen-lockfile --prod=false >/dev/null)
  chown -R root:root "$tmp"
  release_perms "$tmp"
  mv "$tmp" "$release"
fi

say "== 停 runner"
# 停不下来或停完不是 inactive 就拒绝：旧的一轮可能还在跑，不切发布链接、不改模式（第四次审查 F8）。
stop_runner

old=""
[ -L "$CURRENT_LINK" ] && old="$(readlink -f "$CURRENT_LINK")"
ln -sfn "$release" "$CURRENT_LINK.new" && mv -Tf "$CURRENT_LINK.new" "$CURRENT_LINK"
if [ -n "$old" ] && [ "$old" != "$release" ]; then ln -sfn "$old" "$PREVIOUS_LINK.new" && mv -Tf "$PREVIOUS_LINK.new" "$PREVIOUS_LINK"; fi
set_env_var RUNNER_REVISION "$sha"
set_env_var RUNNER_ENV production
set_env_var TRADING_MODE watch

say "== 启动前核对：交付、这个提交的迁移收据"
admin deploy-check "$sha" || die "启动 runner 的条件不满足（runner 保持停止；要回到上一个版本用 rollback.sh）"
admin set-mode watch "deploy $sha" || die "切回 watch 失败"

started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
systemctl enable --now btdr-runner.timer btdr-backup.timer
say "== 等心跳变绿（最多 $wait_min 分钟）"
deadline=$(( $(date +%s) + wait_min * 60 ))
until admin heartbeat-since "$started" >/dev/null 2>&1; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    stop_runner
    die "$wait_min 分钟内心跳没有变绿：runner 已停。查清原因，或用 rollback.sh 回到上一个版本"
  fi
  sleep 60
done
say "已部署 $sha，以 watch 运行，心跳已变绿。查清未了结订单、对账通过后，再用 set-mode.sh 恢复原来的模式；在运行手册的发布记录里记一行。"

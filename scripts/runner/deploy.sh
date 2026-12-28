#!/usr/bin/env bash
# 部署（plan 第 11 节第 5 步）：只接受 main 上由发起人指定的 40 位提交号；先跑隔离检查；以 watch 启动。
# 用法：sudo scripts/runner/deploy.sh <提交号> [--first-start]
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root

sha="${1:-}"
first="${2:-}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "要给 40 位提交号"

say "== 隔离检查"
"$(dirname "$0")/check-isolation.sh" || die "隔离检查没过，不部署"

say "== 核对提交号在 main 上"
git -C "$REPO_DIR" fetch --quiet origin main
git -C "$REPO_DIR" merge-base --is-ancestor "$sha" origin/main || die "$sha 不在 origin/main 上"

release="$RELEASES_DIR/$sha"
if [ ! -d "$release" ]; then
  say "== 取出 $sha"
  tmp="$(mktemp -d "$RELEASES_DIR/.tmp.XXXXXX")"
  git -C "$REPO_DIR" archive "$sha" | tar -x -C "$tmp"
  (cd "$tmp" && corepack pnpm install --frozen-lockfile --prod=false >/dev/null)
  chown -R root:root "$tmp"
  chmod -R go-w "$tmp"
  mv "$tmp" "$release"
fi

say "== 停 runner"
systemctl stop btdr-runner.timer btdr-runner.service 2>/dev/null || true

old=""
[ -L "$CURRENT_LINK" ] && old="$(readlink -f "$CURRENT_LINK")"
ln -sfn "$release" "$CURRENT_LINK.new" && mv -Tf "$CURRENT_LINK.new" "$CURRENT_LINK"
if [ -n "$old" ] && [ "$old" != "$release" ]; then ln -sfn "$old" "$PREVIOUS_LINK.new" && mv -Tf "$PREVIOUS_LINK.new" "$PREVIOUS_LINK"; fi
set_env_var RUNNER_REVISION "$sha"
set_env_var RUNNER_ENV production
set_env_var TRADING_MODE watch

if [ "$first" = "--first-start" ]; then
  say "== 首次启动：按「进入 watch」的条件核对"
  admin first-start-check || die "进入 watch 的条件不满足"
else
  say "== 先以 watch 启动"
  admin set-mode watch "deploy $sha" || die "切回 watch 失败"
fi

systemctl enable --now btdr-runner.timer btdr-backup.timer
say "已部署 $sha，以 watch 运行。查清未了结订单、对账通过后，再用 set-mode.sh 恢复原来的模式；在运行手册的发布记录里记一行。"

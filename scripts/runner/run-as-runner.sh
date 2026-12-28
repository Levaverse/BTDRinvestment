#!/usr/bin/env bash
# 以 runner 用户、带 runner 的环境文件，在当前版本目录里运行一条命令（例如 V-2：node scripts/runner/binance-readonly-check.mjs）。
set -euo pipefail
. "$(dirname "$0")/lib.sh"
require_root
[ "$#" -ge 1 ] || die "用法：run-as-runner.sh <命令> [参数…]"
as_runner "$@"

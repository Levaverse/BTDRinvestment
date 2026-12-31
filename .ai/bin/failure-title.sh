#!/usr/bin/env bash
# Usage: failure-title.sh is-failure <title>   exit 0 yes, 1 no, 2 usage
#        failure-title.sh title-for <branch>   prints the success title, exit 2 for an unknown branch
# Also sourced by delivery.sh, automerge.sh and merge-pr.sh. No branch, phase or base checks here.
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8
is_failure_title() {
  [[ "$1" == '[未通过]'* || "$1" == '[需要你决定]'* || "$1" == '[待验收]'* || "$1" == '[blocked'* || "$1" == 'Draft: delivery blocked'* ]]
}
delivery_title() {
  case "$1" in
    module/*) printf 'feat(%s): 交付板块 %s\n' "${1#module/}" "${1#module/}" ;;
    fix/*-[0-9]*) local rest=${1#fix/}; printf 'fix(%s): 返修 %s\n' "${rest%-*}" "$rest" ;;
    report/*) printf 'docs(report): %s 总报告\n' "${1#report/}" ;;
    stage-0) printf 'feat(foundation): 交付地基\n' ;;
    *) return 2 ;;
  esac
}
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  case "${1:-}" in
    is-failure) [[ $# -eq 2 ]] || exit 2; is_failure_title "$2" && exit 0 || exit 1 ;;
    title-for) [[ $# -eq 2 ]] || exit 2; delivery_title "$2" || exit 2 ;;
    *) exit 2 ;;
  esac
fi

# shellcheck shell=bash
# #1547: an add right after a remove of the same name. R2 refuses to create a bucket name for 60 s after its delete
# (HTTP 409, code 10073; measured 2026-11-28, deploy/provision/ops.mjs). site.sh up retries the workspace apply through
# this, ONLY on that code and for a bounded time. A plain 409 "bucket exists" (no 10073) is a bucket that may not be this
# site's, and every other failure is a failure: both are returned at once, never retried.
#   R2_NAME_WAIT_S  the bound, 1 to 300 (default 90: the 60 s block plus a margin)
#   R2_NAME_POLL_S  seconds between tries (default 10)
# apply_r2_name_retry <logfile> <command...>: runs the command with its stderr in <logfile>; prints that stderr; returns
# the command's status.
apply_r2_name_retry() {
  local log=$1 cap=${R2_NAME_WAIT_S:-90} poll=${R2_NAME_POLL_S:-10} t0 rc
  shift
  [[ "$cap" =~ ^[0-9]+$ ]] && [ "$cap" -ge 1 ] && [ "$cap" -le 300 ] || { echo "R2_NAME_WAIT_S must be 1 to 300 seconds, not $cap" >&2; return 2; }
  [[ "$poll" =~ ^[1-9][0-9]*$ ]] || { echo "R2_NAME_POLL_S must be a whole number of seconds above 0, not $poll" >&2; return 2; }
  t0=$(date +%s)
  while :; do
    rc=0; "$@" 2> "$log" >/dev/null || rc=$?
    cat "$log" >&2
    [ "$rc" != 0 ] || return 0
    grep -Eq '(^|[^0-9])10073([^0-9]|$)' "$log" || return "$rc"
    [ $(( $(date +%s) - t0 )) -lt "$cap" ] || { echo "the R2 bucket name is still blocked (code 10073) after $cap s; run the add again" >&2; return "$rc"; }
    echo "the R2 bucket name was deleted less than a minute ago (code 10073); trying again in $poll s (bound $cap s)" >&2
    sleep "$poll"
  done
}

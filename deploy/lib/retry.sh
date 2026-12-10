# shellcheck shell=bash
# A bounded retry for one command that reaches a host we do not run (the Terraform provider registry; #2071).
# Sourced, not run.
#   retry_bounded <tries> <base delay s> <cmd> [args...]
# Runs the command up to <tries> times; between attempt N and N+1 it sleeps <base delay> * N seconds (a linear backoff).
# Returns 0 on the first success, else the status of the LAST attempt. It never skips the command's own checks: a
# command that verifies (terraform init with -lockfile=readonly) verifies on every attempt. Each failed attempt is
# noted on stderr. RETRY_SLEEP replaces `sleep` (the tests set it to a no-op).
retry_bounded() {
  local tries=$1 delay=$2 i=1 rc
  shift 2
  while :; do
    "$@"
    rc=$?
    [ "$rc" = 0 ] && return 0
    [ "$i" -ge "$tries" ] && return "$rc"
    echo "retry_bounded: attempt $i of $tries failed (status $rc): $*; next in $((delay * i)) s" >&2
    ${RETRY_SLEEP:-sleep} "$((delay * i))"
    i=$((i + 1))
  done
}

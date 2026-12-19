# shellcheck shell=bash
# A bounded retry for one command that reaches a host we do not run (the Terraform provider registry; #2071).
# Sourced, not run.
#   retry_bounded <tries> <base delay s> <cmd> [args...]
# <tries> is 1 to 6 and <base delay> is 0 to 20, plain integers; anything else returns 2 and runs nothing.
# Runs the command up to <tries> times; between attempt N and N+1 it sleeps <base delay> * N seconds (a linear backoff).
# Returns 0 on the first success, else the status of the LAST attempt. It never skips the command's own checks: a
# command that verifies (terraform init with -lockfile=readonly) verifies on every attempt. Each failed attempt is
# noted on stderr. RETRY_SLEEP replaces `sleep` (the tests set it to a no-op).
retry_bounded() {
  local tries=${1-} delay=${2-} i=1 rc
  # A count or a delay that is not a plain integer in range is REFUSED (rc 2, the command never runs): with a typo the "i >= tries"
  # test below would fail on every loop and a persistent failure would retry forever (#3092 review). Tries 1 to 6, delay 0 to 20.
  # No leading zero: Bash reads 08 as octal (an arithmetic error on 3.2) and 010 as 8. Only 1 to 3 plain digits pass; a plain 0 is a delay.
  case $tries in [1-9] | [1-9][0-9] | [1-9][0-9][0-9]) ;; *) tries=bad ;; esac
  case $delay in 0 | [1-9] | [1-9][0-9] | [1-9][0-9][0-9]) ;; *) delay=bad ;; esac
  if [ "$tries" = bad ] || [ "$tries" -lt 1 ] || [ "$tries" -gt 6 ]; then echo "retry_bounded: tries must be a plain integer from 1 to 6; refused" >&2; return 2; fi
  if [ "$delay" = bad ] || [ "$delay" -gt 20 ]; then echo "retry_bounded: delay must be a plain integer from 0 to 20; refused" >&2; return 2; fi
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

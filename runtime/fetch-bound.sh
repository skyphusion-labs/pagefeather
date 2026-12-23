#!/bin/bash
# #1316: a bounded curl for the build's local requests (file-trace.sh). Each request gives up after
# FILE_TRACE_CURL_MAX_S seconds (default 180: a cold local boot plus WooCommerce admin pages fit well inside it).
# On any transport failure, a timeout included (curl exit 28), it prints one STOP line naming the URL and returns
# curl's exit code, so a caller under `set -e` stops with a reason instead of waiting forever. HTTP status is
# unchanged: pass -f where a 4xx or 5xx should fail, as before.
bcurl() {
  local max=${FILE_TRACE_CURL_MAX_S:-180} rc=0 url
  url=${!#}
  # #1317 review: `|| rc=$?`, so a caller under set -e still reaches the STOP line below; the return then stops it.
  curl -q --max-time "$max" "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then
    if [ "$rc" = 28 ]; then
      echo "file-trace: STOP: no answer from $url within $max s (curl -q exit 28)" >&2
    else
      echo "file-trace: STOP: a request to $url failed (curl -q exit $rc)" >&2
    fi
  fi
  return "$rc"
}
# #4132: the local dev server can stop answering in the middle of a build (1 of 60 builds, 2026-12-22: a page that took
# 0.5 s earlier in the same build got no answer in 180 s). hang_retry runs a build step, and runs it once more only when it
# ended with exit 28, the timeout of bcurl. The step stops its own server and starts a fresh one, so the second run shares
# nothing with the hung one. Any other failure, and a second hang, is returned as it is.
hang_retry() { # <step name> <command> [args]
  local step=$1 rc=0
  shift
  "$@" || rc=$?
  [ "$rc" = 28 ] || return "$rc"
  echo "$step: the local dev server stopped answering; running this step once more on a fresh server (#4132)" >&2
  "$@"
}

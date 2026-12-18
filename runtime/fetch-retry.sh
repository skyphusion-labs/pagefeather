#!/bin/bash
# #3072: a retried fetch for the build's downloads from wordpress.org (runtime/build.sh). One transient 4xx or 5xx
# from the host failed opcache-build with a bare curl exit 22 (-s hid the error, no retry). Sourced, not run.
#   fetch_retry <url> <out>
# Tries up to FETCH_ATTEMPTS times (default 3), FETCH_DELAY seconds apart (default 2), to a .part file, then moves
# it to <out>, so a failed or cut-short try never leaves a half file that a later run takes for the cache. A bounded
# loop, not curl --retry: plain --retry skips a 403 or 404, and --retry-all-errors needs curl 7.71. On the last
# failure it names the URL and returns 2. It checks no checksum: the caller pins and checks the sha.
fetch_retry() {
  local url=$1 out=$2 attempts=${FETCH_ATTEMPTS:-3} delay=${FETCH_DELAY:-2} i=1
  while :; do
    if curl -q -fsSL -o "$out.part" "$url"; then
      mv "$out.part" "$out"
      return 0
    fi
    rm -f "$out.part"
    if [ "$i" -ge "$attempts" ]; then
      echo "fetch-retry.sh: could not fetch $url after $attempts attempts" >&2
      return 2
    fi
    echo "fetch-retry.sh: attempt $i of $attempts failed for $url; retrying in $delay s" >&2
    i=$((i + 1))
    sleep "$delay"
  done
}

#!/bin/bash
# #3072: a retried fetch for the build's downloads from wordpress.org (runtime/build.sh). One transient 4xx or 5xx
# from the host failed opcache-build with a bare curl exit 22 (-s hid the error, no retry). Sourced, not run.
#   fetch_retry <url> <out>
# Tries up to FETCH_ATTEMPTS times (default 3), FETCH_DELAY seconds apart (default 2), to a temp file of its own beside <out>, then moves
# it to <out>, so a failed or cut-short try never leaves a half file that a later run takes for the cache. A bounded
# loop, not curl --retry: plain --retry skips a 403 or 404, and --retry-all-errors needs curl 7.71. On the last
# failure it names the URL and returns 2. FETCH_ATTEMPTS must be 1 to 10 and FETCH_DELAY 0 to 60, whole numbers: a
# value that is not (a typo, an empty string) is refused with return 2 before any fetch, because a non-number would
# make the attempt test error and the loop run forever. It checks no checksum: the caller pins and checks the sha.
fetch_retry() {
  local url=$1 out=$2 attempts=${FETCH_ATTEMPTS-3} delay=${FETCH_DELAY-2} i=1
  case $attempts in ''|*[!0-9]*|???*) attempts=bad ;; *) { [ "$attempts" -ge 1 ] && [ "$attempts" -le 10 ]; } || attempts=bad ;; esac
  case $delay in ''|*[!0-9]*|???*) delay=bad ;; *) [ "$delay" -le 60 ] || delay=bad ;; esac
  if [ "$attempts" = bad ] || [ "$delay" = bad ]; then
    echo "fetch-retry.sh: FETCH_ATTEMPTS must be 1 to 10 and FETCH_DELAY 0 to 60 (whole numbers); not fetching $url" >&2
    return 2
  fi
  while :; do
    # A file of its own per try, in the destination directory (so mv is a rename): two builds on one cache never
    # share a temp name, and cleanup removes only this try's file.
    tmp=$(mktemp "$out.XXXXXX") || { echo "fetch-retry.sh: could not make a temp file beside $out" >&2; return 2; }
    if curl -q -fsSL -o "$tmp" "$url"; then
      # Checked: under `if fetch_retry ...` set -e is off, and an unchecked failed mv would read as success.
      mv -f "$tmp" "$out" || { rm -f "$tmp"; echo "fetch-retry.sh: could not move the download of $url to $out" >&2; return 2; }
      return 0
    fi
    rm -f "$tmp"
    if [ "$i" -ge "$attempts" ]; then
      echo "fetch-retry.sh: could not fetch $url after $attempts attempts" >&2
      return 2
    fi
    echo "fetch-retry.sh: attempt $i of $attempts failed for $url; retrying in $delay s" >&2
    i=$((i + 1))
    sleep "$delay"
  done
}

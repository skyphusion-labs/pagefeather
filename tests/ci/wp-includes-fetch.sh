#!/bin/bash
# The four wp-includes files of the pinned WordPress that the memory trace hooks test reads (#504), for ci (#4693).
#   bash tests/ci/wp-includes-fetch.sh <dir> [<sums file>]
# A file that is already in <dir> (restored from the Actions cache) is not downloaded. EVERY file is checked against its
# sha256, from the cache or from the download, and a wrong hash fails. A file that cannot be downloaded fails too: there is
# no path that skips the test. ci passes no sums file; only tests/ci/wp-includes-fetch-test.sh does.
# Time limit: the four downloads share LIMIT_S. curl waits 1, 2, 4 ... 128 s between up to 8 retries, and no retry starts
# after the limit, so the script ends within about LIMIT_S plus one try (30 s).
set -u
LIMIT_S=300
base=https://raw.githubusercontent.com/WordPress/WordPress/7.2/wp-includes
dir=${1:?usage: wp-includes-fetch.sh <dir> [<sums file>]}
sums=${2:-$(dirname "$0")/wp-includes-7.2.sha256}
mkdir -p "$dir" || exit 1
deadline=$((SECONDS + LIMIT_S))
n=0
while read -r sum name; do
  src=cache
  if [ ! -f "$dir/$name" ]; then
    src=download
    left=$((deadline - SECONDS))
    [ "$left" -gt 0 ] || { echo "::error::$name is not in the cache and the ${LIMIT_S} s download limit is used up; the test did not run"; exit 1; }
    rc=0
    curl -q -fsSL --retry 8 --retry-all-errors --retry-max-time "$left" --connect-timeout 10 --max-time 30 -o "$dir/$name.part" "$base/$name" || rc=$?
    if [ "$rc" -ne 0 ]; then
      rm -f "${dir:?}/${name:?}.part"
      echo "::error::$name is not in the cache and raw.githubusercontent.com did not give it after retries (download exit status $rc); the test did not run"
      exit 1
    fi
    mv "$dir/$name.part" "$dir/$name" || exit 1
  fi
  echo "$sum  $dir/$name" | sha256sum -c - || { echo "::error::$name sha256 mismatch (from the $src; for a cache hit, delete the entry with gh cache delete)"; exit 1; }
  n=$((n + 1))
done < "$sums"
[ "$n" -eq 4 ] || { echo "::error::$sums named $n files, not 4; refused"; exit 1; }

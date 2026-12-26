#!/bin/bash
# The four wp-includes files of the pinned WordPress that the memory trace hooks test reads (#504), for ci (#4693).
#   bash tests/ci/wp-includes-fetch.sh <dir> [<sums file>]
# A file that is already in <dir> (restored from the Actions cache) is not downloaded. EVERY file is checked against its
# sha256, from the cache or from the download, and a wrong hash fails. A file that cannot be downloaded fails too: there is
# no path that skips the test. ci passes no sums file; only tests/ci/wp-includes-fetch-test.sh does.
# Time limit: no download starts after LIMIT_S. One download has --retry-max-time 120 and up to 8 retries with waits of 1, 2,
# 4 ... s; a wait that starts before 120 s can end after it (at most 64 s later), and one 30 s try follows, so one download
# takes at most about 214 s and the whole script about 334 s. runtime/tests/git-clone-retry-test.sh (#3084) reads the curl line.
set -u
LIMIT_S=120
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
    [ "$SECONDS" -lt "$deadline" ] || { echo "::error::$name is not in the cache and the ${LIMIT_S} s download limit is used up; the test did not run"; exit 1; }
    rc=0
    curl -q -fsSL --retry 8 --retry-all-errors --retry-max-time 120 --connect-timeout 10 --max-time 30 -o "$dir/$name.part" "$base/$name" || rc=$?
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

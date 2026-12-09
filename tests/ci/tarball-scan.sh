#!/bin/bash
# The tarball secret scan (pagefeather#2003; ernst TM-NP1209-8). secret-scan.sh is a `git grep` over TRACKED files, so it
# cannot see what `npm pack` puts in the tarball. This unpacks the tarball and scans the FILES in it:
#   1. the key shapes of tests/ci/secret-scan.sh (the pattern is read from that file, so the two cannot drift);
#   2. a topology pass: the 32-hex ids of the reference account, the site map and the SaaS zone (read from the two
#      deploy/provision wrangler tomls at run time, not written here) must appear in no file.
#
#   tests/ci/tarball-scan.sh [<package>.tgz]   scan that tarball; with none, `npm pack` makes one first
#   tests/ci/tarball-scan.sh --dir <folder>    scan an unpacked folder (used by tarball-scan-test.sh)
# Limits: a shape scan cannot see an encoded or compressed value (base64, a .gz or .zip member), a key split by string
# concatenation, or a token with no known prefix. Files are read as bytes (grep -a), so a NUL byte hides nothing.
# Exit 0 clean, 1 a hit, 2 the scan could not run (an unread pattern or id list is a failure, never a pass).
set -u
cd "$(dirname "$0")/../.." || exit 2
root=$PWD

pattern=$(sed -n "s/^if git grep -nE '\\(.*\\)'; then.*/\\1/p" tests/ci/secret-scan.sh)
if [ -z "$pattern" ]; then echo "tarball-scan: could not read the key pattern from tests/ci/secret-scan.sh"; exit 2; fi
ids=$(cat deploy/provision/wrangler.toml deploy/provision/wrangler.demo.toml 2>/dev/null | grep -oE '[0-9a-f]{32}' | sort -u)
if [ -z "$ids" ]; then echo "tarball-scan: no reference ids read from the wrangler tomls (the topology pass would be empty)"; exit 2; fi

scan_dir() {
  local d=$1 hit=0 n
  n=$(find "$d" -type f | wc -l | tr -d ' ')
  if [ "$n" -eq 0 ]; then echo "tarball-scan: $d holds no file"; return 2; fi
  if grep -rnaE -e "$pattern" "$d"; then echo "tarball-scan: possible secret in the package"; hit=1; fi
  while IFS= read -r id; do
    if grep -rlai -F -e "$id" "$d"; then echo "tarball-scan: a reference topology id is in the package"; hit=1; fi
  done <<< "$ids"
  echo "tarball-scan: scanned $n file(s), $(echo "$ids" | wc -l | tr -d ' ') reference id(s), hit=$hit"
  return $hit
}

if [ "${1:-}" = "--dir" ]; then scan_dir "${2:?a folder}"; exit $?; fi

work=$(mktemp -d "${TMPDIR:-/tmp}/tarball-scan.XXXXXX") || exit 2
trap 'rm -rf "$work"' EXIT
tgz=${1:-}
if [ -z "$tgz" ]; then
  name=$(cd "$root" && npm pack --silent --ignore-scripts --pack-destination "$work" | tail -n 1) || { echo "tarball-scan: npm pack failed"; exit 2; }
  tgz="$work/$name"
fi
mkdir "$work/unpacked" && tar -xzf "$tgz" -C "$work/unpacked" || { echo "tarball-scan: could not unpack $tgz"; exit 2; }
scan_dir "$work/unpacked"

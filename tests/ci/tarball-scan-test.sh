#!/bin/bash
# The tarball scan can go red (pagefeather#2003): a clean tarball passes; a key shape planted in an unpacked folder, a
# reference topology id planted in a file, and a key planted INSIDE a repacked tarball each turn it red. The planted values are
# built at run time so this file holds none (tests/ci/secret-scan.sh runs over it too).
set -u
cd "$(dirname "$0")/../.." || exit 1
work=$(mktemp -d "${TMPDIR:-/tmp}/tarball-scan-test.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
fail=0
expect() { # name, wanted exit, got exit
  if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (wanted exit $2, got $3)"; fail=1; fi
}
name=$(npm pack --silent --ignore-scripts --pack-destination "$work" | tail -n 1) || { echo "FAIL npm pack"; exit 1; }
bash tests/ci/tarball-scan.sh "$work/$name" > "$work/clean.out" 2>&1; expect "a clean tarball passes" 0 $?
grep -q 'scanned [1-9][0-9]* file' "$work/clean.out" || { echo "FAIL the clean run scanned no file"; fail=1; }

mkdir "$work/a" && tar -xzf "$work/$name" -C "$work/a"
key="gh""p_$(printf 'k%.0s' $(seq 1 36))"
echo "token=$key" > "$work/a/package/planted.txt"
bash tests/ci/tarball-scan.sh --dir "$work/a" > "$work/key.out" 2>&1; expect "a key shape in the unpacked folder fails the scan" 1 $?
grep -q 'possible secret' "$work/key.out" || { echo "FAIL the key hit did not say why"; fail=1; }
rm "$work/a/package/planted.txt"

id=$(grep -oE '[0-9a-f]{32}' deploy/provision/wrangler.toml | head -n 1)
echo "account = \"$id\"" > "$work/a/package/planted.txt"
bash tests/ci/tarball-scan.sh --dir "$work/a" > "$work/topo.out" 2>&1; expect "a reference topology id in a file fails the scan" 1 $?
grep -q 'topology id' "$work/topo.out" || { echo "FAIL the topology hit did not say why"; fail=1; }
rm "$work/a/package/planted.txt"

echo "AKIA$(printf 'Z%.0s' $(seq 1 16))" > "$work/a/package/planted.txt"
tar -czf "$work/planted.tgz" -C "$work/a" package
bash tests/ci/tarball-scan.sh "$work/planted.tgz" > /dev/null 2>&1; expect "a key planted inside a repacked tarball fails the scan" 1 $?
bash tests/ci/tarball-scan.sh "$work/does-not-exist.tgz" > /dev/null 2>&1; expect "a missing tarball is exit 2, never a pass" 2 $?
exit "$fail"

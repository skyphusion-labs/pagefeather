#!/bin/bash
# Mutation check of sample-store-sources-test.sh (psi1205, pagefeather#1772): each new source has an edit that makes
# its test go red. A STAYED GREEN would mean the test cannot see that defect. Each edit is made on a COPY of
# sample-store-source.sh (the tree is never touched); the test prints the path it loaded, and the runner requires the
# mutated copy's path in that output (the edit LOADED) and a byte difference from the original.
#   tests/fixtures/tests/sample-store-sources-mutate.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd); FX=$(cd "$HERE/.." && pwd)
ORIG=$FX/sample-store-source.sh
T=$(mktemp -d "${TMPDIR:-/tmp}/sample-store-mutate.XXXXXX")
trap 'rm -rf "$T"' EXIT
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }

SAMPLE_STORE_SOURCE_SH=$ORIG "$HERE/sample-store-sources-test.sh" > "$T/control.out" 2>&1; rc=$?
check "control: the unmutated source passes the test" "$rc" 0

mutate() { # mutate <name> <old> <new>
  local name=$1 m=$T/$1.sh
  python3 -I -c '
import sys
src, dst, old, new = sys.argv[1:5]
t = open(src).read()
if t.count(old) != 1:
    sys.exit("mutation anchor found %d times: %s" % (t.count(old), old))
open(dst, "w").write(t.replace(old, new))' "$ORIG" "$m" "$2" "$3" || { echo "FAIL $name: the edit did not apply"; fails=$((fails + 1)); return; }
  check "$name: the mutated copy differs from the original" "$(cmp -s "$ORIG" "$m" && echo same || echo differs)" differs
  SAMPLE_STORE_SOURCE_SH=$m "$HERE/sample-store-sources-test.sh" > "$T/$name.out" 2>&1; rc=$?
  check "$name: the test LOADED the mutated copy" "$(grep -c -F "source under test: $m" "$T/$name.out")" 1
  check "$name: the test goes red (exit 1)" "$rc" 1
  echo "     red checks: $(grep -c '^FAIL' "$T/$name.out"): $(grep '^FAIL' "$T/$name.out" | head -3 | cut -c1-110 | tr '\n' '|')"
}

mutate deploy-token-from-wrong-output 'terraform output -raw spike_token > "$WORK/tok"' 'terraform output -raw admin_password > "$WORK/tok"'
mutate registry-secret-wrong-name '"name": "SPIKE_TOKEN"' '"name": "WP_SALT"'
mutate registry-no-read-back '      [ "$code" = 200 ] && break' '      break'
mutate registry-no-script-check 'if sc != "site-" + sys.argv[1] or not re.fullmatch' 'if not re.fullmatch'
mutate registry-cred-dir-without-host '}/pagefeather/sites}/$HOST' '}/pagefeather/sites/$HOST}'
mutate registry-stale-file-mode 'try:
    os.unlink(path)
except FileNotFoundError:
    pass
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
os.fchmod(fd, 0o600)
os.write(fd, v.encode())' 'fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, v.encode())'

echo "sample-store-sources-mutate: $fails failing"
exit $((fails > 0))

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

# The mutants run in PARALLEL (#1847): each is a background worker, at most NJ at once (the CPU count; each takes about 30 s alone, the
# retry loops of the code under test run out their waits on a red path). A worker writes its lines and its failure count to files; the
# lines print in the listed order, so the output is stable; a worker that died without a verdict is a FAIL; a mutant that stays GREEN
# still fails the run. The control above is run first and alone.
NJ=$( (nproc || getconf _NPROCESSORS_ONLN || sysctl -n hw.ncpu) 2> /dev/null | head -1)
case $NJ in ''|*[!0-9]*|0) NJ=2 ;; esac
RES=$T/res; mkdir -p "$RES"; mi=0; mdone=0; mpid=()
mutate_work() { # mutate_work <idx> <name> <old> <new>: its lines go to $RES/<idx>.out, its failure count to $RES/<idx>.fails
  local idx=$1 name=$2 m=$T/$2.sh f=0
  {
  if python3 -I -c '
import sys
src, dst, old, new = sys.argv[1:5]
t = open(src).read()
if t.count(old) != 1:
    sys.exit("mutation anchor found %d times: %s" % (t.count(old), old))
open(dst, "w").write(t.replace(old, new))' "$ORIG" "$m" "$3" "$4"; then
    local d; d=$(cmp -s "$ORIG" "$m" && echo same || echo differs)
    if [ "$d" = differs ]; then echo "PASS $name: the mutated copy differs from the original"; else echo "FAIL $name: the mutated copy differs from the original: got [$d], want [differs]"; f=$((f + 1)); fi
    SAMPLE_STORE_FAILFAST=1 SAMPLE_STORE_SOURCE_SH=$m "$HERE/sample-store-sources-test.sh" > "$T/$name.out" 2>&1; local rc=$?
    local l; l=$(grep -c -F "source under test: $m" "$T/$name.out")
    if [ "$l" = 1 ]; then echo "PASS $name: the test LOADED the mutated copy"; else echo "FAIL $name: the test LOADED the mutated copy: got [$l], want [1]"; f=$((f + 1)); fi
    if [ "$rc" = 1 ]; then echo "PASS $name: the test goes red (exit 1)"; else echo "FAIL $name: the test goes red (exit 1): got [$rc], want [1]"; f=$((f + 1)); fi
    echo "     red checks: $(grep -c '^FAIL' "$T/$name.out"): $(grep '^FAIL' "$T/$name.out" | head -3 | cut -c1-110 | tr '\n' '|')"
  else
    echo "FAIL $name: the edit did not apply"; f=$((f + 1))
  fi
  } > "$RES/$idx.out.tmp" 2>&1
  echo "$f" > "$RES/$idx.fails"; mv "$RES/$idx.out.tmp" "$RES/$idx.out"
}
mutate() { # mutate <name> <old> <new>: queue one mutant; at most NJ workers run at once (oldest first, so this works in bash 3.2 too)
  mi=$((mi + 1))
  mutate_work "$mi" "$@" > /dev/null 2>&1 &
  mpid[$mi]=$!
  if [ $((mi - mdone)) -ge "$NJ" ]; then mdone=$((mdone + 1)); wait "${mpid[$mdone]}" 2> /dev/null; fi
}
mutate_flush() {
  local i
  for i in $(seq 1 "$mi"); do wait "${mpid[$i]}" 2> /dev/null; done
  for i in $(seq 1 "$mi"); do
    if [ -s "$RES/$i.out" ] && [ -s "$RES/$i.fails" ]; then cat "$RES/$i.out"; fails=$((fails + $(cat "$RES/$i.fails")))
    else echo "FAIL mutant #$i produced no verdict (its worker died)"; fails=$((fails + 1)); fi
  done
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

mutate_flush
echo "sample-store-sources-mutate: $fails failing"
exit $((fails > 0))

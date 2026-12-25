#!/bin/bash
# tests/ci/wp-includes-fetch.sh (#4693) against a fake curl: offline. Then the three ci.yml steps that use it.
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd) || exit 1
S=$ROOT/tests/ci/wp-includes-fetch.sh
T=$(mktemp -d "${TMPDIR:-/tmp}/wpinc.XXXXXX") || exit 1
trap 'rm -rf "${T:?}"' EXIT
bad=0
ok() { echo "PASS $1"; }
no() { echo "FAIL $1"; cat "$T/out"; bad=1; }

mkdir "$T/bin" "$T/good"
for f in a.php b.php c.php d.php; do echo "content of $f" > "$T/good/$f"; done
( cd "$T/good" && sha256sum a.php b.php c.php d.php ) > "$T/sums"
cat > "$T/bin/curl" <<'FAKE'
#!/bin/bash
# FAKE_CURL: good, wrong or down. Every call is logged.
echo "$*" >> "$FAKE_LOG"
out=""; url=""
while [ $# -gt 0 ]; do case $1 in -o) out=$2; shift ;; https://*) url=$1 ;; esac; shift; done
case $FAKE_CURL in
  good) cp "$FAKE_GOOD/${url##*/}" "$out" ;;
  wrong) echo other > "$out" ;;
  *) echo partial > "$out"; exit 22 ;;
esac
FAKE
chmod +x "$T/bin/curl"

run() {  # run <fake curl mode> <dir>
  : > "$T/log"
  PATH="$T/bin:$PATH" FAKE_CURL=$1 FAKE_LOG="$T/log" FAKE_GOOD="$T/good" bash "$S" "$2" "$T/sums" > "$T/out" 2>&1
  rc=$?
}

cp -R "$T/good" "$T/hit"
run down "$T/hit"
[ "$rc" = 0 ] && [ ! -s "$T/log" ] && ok "cache hit with the host down: passes, no download" || no "cache hit with the host down (rc=$rc)"

cp -R "$T/good" "$T/poison"; echo tampered > "$T/poison/c.php"
run good "$T/poison"
[ "$rc" = 1 ] && [ ! -s "$T/log" ] && grep -q '::error::c.php sha256 mismatch (from the cache' "$T/out" \
  && ok "wrong bytes in the cache: fails, not downloaded again" || no "wrong bytes in the cache (rc=$rc)"

run down "$T/empty"
[ "$rc" = 1 ] && grep -q '::error::a.php is not in the cache and raw.githubusercontent.com did not give it after retries (download exit status 22); the test did not run' "$T/out" \
  && [ -z "$(ls "$T/empty")" ] && ok "host down and no cache: fails with one clear line, no part file left" || no "host down and no cache (rc=$rc)"

run good "$T/fresh"
[ "$rc" = 0 ] && [ "$(ls "$T/fresh" | wc -l)" -eq 4 ] && [ "$(wc -l < "$T/log")" -eq 4 ] && ok "no cache: downloads the four files" || no "no cache, good host (rc=$rc)"
head -1 "$T/log" | grep -q '^-q -fsSL --retry 8 --retry-all-errors --retry-max-time [0-9]* --connect-timeout 10 --max-time 30 -o ' \
  && ok "the download has 8 retries with curl's growing delay and a time limit" || no "curl arguments"

run wrong "$T/badnet"
[ "$rc" = 1 ] && grep -q '::error::a.php sha256 mismatch (from the download' "$T/out" && ok "wrong bytes downloaded: fails" || no "wrong bytes downloaded (rc=$rc)"

head -3 "$T/sums" > "$T/three"
cp -R "$T/good" "$T/short"
bash "$S" "$T/short" "$T/three" > "$T/out" 2>&1
[ $? = 1 ] && ok "a sums file that names fewer than four files is refused" || no "short sums file"

# The wiring in ci.yml: restore, fetch, save (only after the checked fetch), then the test. The key holds the four sha256.
python3 -I - "$ROOT" > "$T/out" 2>&1 <<'PY'
import os, sys
root = sys.argv[1]
ci = open(os.path.join(root, ".github/workflows/ci.yml"), encoding="utf-8").read()
sums = [l.split()[0] for l in open(os.path.join(root, "tests/ci/wp-includes-7.2.sha256"))]
assert len(sums) == 4, sums
key = "          key: wp-includes-7.2-" + "-".join(sums) + "\n"  # gitleaks:allow (false positive: an Actions cache key name built from public file hashes)
pin = "0057852bfaa89a56745cba8c7296529d2fc39830 # v4.3.0\n"
path = "          path: ${{ runner.temp }}/wp-includes\n"
want = [
    "        uses: actions/cache/restore@" + pin + "        with:\n" + path + key,
    '        run: bash tests/ci/wp-includes-fetch.sh "$RUNNER_TEMP/wp-includes"\n',
    "        uses: actions/cache/save@" + pin + "        with:\n" + path + key,
    'php runtime/tests/mem-trace-hooks-test.php "$d"',
]
for w in want:
    assert ci.count(w) == 1, "ci.yml must hold exactly once: %r" % w
assert [ci.index(w) for w in want] == sorted(ci.index(w) for w in want), "order must be restore, fetch, save, test"
assert ci.count("wp-includes-7.2-") == 2, "another key or restore-key names this cache"
PY
[ $? = 0 ] && ok "ci.yml restores, fetches and checks, saves, then tests; the key holds the four sha256" || no "ci.yml wiring"

[ "$bad" = 0 ] && echo "0 failing" || exit 1

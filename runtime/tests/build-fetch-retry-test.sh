#!/bin/bash
# #3072: runtime/build.sh retries its wordpress.org fetches and names the URL it could not fetch. A copy of
# build.sh runs in a temp dir against a fake curl (and a fake git) on PATH, so the real build tree is not touched.
# The fake curl fails the first call to each URL (FAKE_FAIL_FIRST=1), fails every call after it writes part of a
# body (FAKE_FAIL_ALL=1), fails only URLs that match FAKE_FAIL_RE, or always serves.
# Each case ends at or before build.sh's checksum steps; the fake git proves the build never went past them.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
fails=0
check() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got '$2', want '$3'"; fails=$((fails + 1)); fi; }
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/rt" || exit 1
cp "$HERE/build.sh" "$HERE/fetch-retry.sh" "$T/rt/" || exit 1
cat > "$T/bin/curl" <<'FAKE'
#!/bin/bash
# fake curl: the last argument is the URL, -o names the output. Counts calls per URL in $FAKE_DIR.
url=${*: -1}; out=""
while [ $# -gt 0 ]; do [ "$1" = -o ] && { out=$2; break; }; shift; done
k="$FAKE_DIR/$(echo "$url" | tr -c 'A-Za-z0-9' _)"
n=$(cat "$k" 2>/dev/null || echo 0); n=$((n + 1))
echo "$n" > "$k"
echo "$url" >> "$FAKE_DIR/calls"
fail() { printf 'part' > "$out"; exit 22; } # a transfer cut short leaves bytes at -o
[ "${FAKE_FAIL_ALL:-0}" = 1 ] && fail
[ -n "${FAKE_FAIL_RE:-}" ] && [[ "$url" =~ $FAKE_FAIL_RE ]] && fail
[ "${FAKE_FAIL_FIRST:-0}" = 1 ] && [ "$n" = 1 ] && fail
case "$url" in *.sha1) printf '%s' "${FAKE_SHA1:-0000}" > "$out" ;; *) printf 'zip' > "$out" ;; esac
exit 0
FAKE
cat > "$T/bin/git" <<'FAKE'
#!/bin/bash
# fake git: build.sh reaches git only after both checksum steps of the WordPress zip.
echo "$*" >> "$FAKE_DIR/git"
exit 0
FAKE
chmod +x "$T/bin/curl" "$T/bin/git"
run() { # env... ; fresh cache and logs unless KEEP=1
  if [ "${KEEP:-0}" != 1 ]; then rm -rf "$T/rt/build" "$T/calls.d"; fi
  mkdir -p "$T/calls.d"; : > "$T/calls.d/calls"
  ( cd "$T/rt" && env PATH="$T/bin:$PATH" FAKE_DIR="$T/calls.d" FETCH_DELAY=0 "$@" ./build.sh ) > "$T/out" 2> "$T/err"; echo $?
}
WP_SHA1=$(sed -n 's/^WP_SHA1=//p' "$HERE/build.sh")
ZIPRE='^https://wordpress.org/wordpress-[0-9.]*\.zip$'
cache="$T/rt/build/cache"

rc=$(run FAKE_FAIL_FIRST=1)
check "a first-call failure of each URL is retried: build.sh reaches its own sha1 check (exit 1)" "$rc" 1
check "the sha1 mismatch message is the failure, not a bare fetch exit" "$(grep -c "is not WP_SHA1" "$T/err")" 1
check "the zip URL was called twice" "$(grep -c "$ZIPRE" "$T/calls.d/calls")" 2
check "the sha1 URL was called twice" "$(grep -c '\.zip\.sha1$' "$T/calls.d/calls")" 2

rc=$(run FAKE_FAIL_ALL=1)
check "a fetch that always fails stops the build, nonzero" "$([ "$rc" != 0 ] && echo yes || echo no)" yes
check "and names the URL it could not fetch" "$(grep -c 'could not fetch https://wordpress.org/wordpress-.*\.zip after 3 attempts' "$T/err")" 1
check "it tried the URL 3 times, no more" "$(grep -c "$ZIPRE" "$T/calls.d/calls")" 3
# The fake wrote bytes to -o before each failure, so these can go red (the temp file and a half zip are real).
check "no temp file is left in the cache" "$(find "$cache" -type f | wc -l | tr -d ' ')" 0
check "no half-written zip is left in the cache" "$(find "$cache" -name 'wordpress-*' | wc -l | tr -d ' ')" 0

# #3072 review: a run that got the zip but exhausted retries on the .sha1 must not strand the cache.
rc=$(run FAKE_FAIL_RE='\.sha1$')
check "the .sha1 fetch exhausting its retries stops the build, nonzero" "$([ "$rc" != 0 ] && echo yes || echo no)" yes
check "the zip is in the cache and the .sha1 is not" "$([ -f "$cache/wordpress-7.2.zip" ] && [ ! -e "$cache/wordpress-7.2.zip.sha1" ] && echo yes || echo no)" yes
rc=$(KEEP=1 run FAKE_SHA1="$WP_SHA1")
# The cache holds the fake zip bytes, so the rerun passes the sha1 text compare, then shasum fails on the bytes (exit 1).
check "the rerun exits 1, shasum's failure on the fake zip bytes (not an early exit)" "$rc" 1
check "the rerun asked for the .sha1 exactly once" "$(grep -c '\.zip\.sha1$' "$T/calls.d/calls")" 1
check "the rerun asked for the zip zero times" "$(grep -c "$ZIPRE" "$T/calls.d/calls")" 0
check "the rerun passed the sha1 text compare" "$(grep -c "is not WP_SHA1" "$T/err")" 0
check "the rerun reached shasum, which reports the mismatch" "$(grep -ci 'did NOT match\|FAILED' "$T/err")" 1
check "the rerun never reached git" "$(cat "$T/calls.d/git" 2>/dev/null | wc -l | tr -d " ")" 0

# #3072 review: a failed mv is a failure, even where set -e is off (inside `if`).
cat > "$T/bin/mv" <<'FAKE'
#!/bin/bash
[ "${FAKE_MV_FAIL:-0}" = 1 ] && exit 1
exec /bin/mv "$@"
FAKE
chmod +x "$T/bin/mv"
mkdir -p "$T/mvcase"
mvrc=$(PATH="$T/bin:$PATH" FAKE_DIR="$T/calls.d" FAKE_MV_FAIL=1 bash -c 'if . "$1"; fetch_retry https://wordpress.org/x.zip "$2/x.zip"; then echo 0; else echo $?; fi' _ "$HERE/fetch-retry.sh" "$T/mvcase" 2> "$T/mverr")
check "a failing mv makes fetch_retry return 2 under if" "$mvrc" 2
check "and says it could not move the download" "$(grep -c 'could not move the download' "$T/mverr")" 1
check "and leaves no file behind" "$(find "$T/mvcase" -type f | wc -l | tr -d ' ')" 0
mvrc=$(PATH="$T/bin:$PATH" FAKE_DIR="$T/calls.d" bash -c 'if . "$1"; fetch_retry https://wordpress.org/x.zip "$2/x.zip"; then echo 0; else echo $?; fi' _ "$HERE/fetch-retry.sh" "$T/mvcase" 2>/dev/null)
check "the same call with a working mv returns 0 and publishes the file" "$mvrc$([ -f "$T/mvcase/x.zip" ] && echo f)" 0f

# The sha1 check is not weakened: a served sha1 that is not the pin still fails.
rc=$(run FAKE_SHA1=feedface)
check "a wrong sha1 from the host still fails build.sh (exit 1)" "$rc" 1
check "a wrong sha1 prints the mismatch message" "$(grep -c "is not WP_SHA1" "$T/err")" 1
check "a wrong sha1 never reaches git" "$(cat "$T/calls.d/git" 2>/dev/null | wc -l | tr -d ' ')" 0
# The pinned sha1 with a zip whose bytes do not match: the shasum step must stop the build before git.
rc=$(run FAKE_SHA1="$WP_SHA1")
check "the pinned sha1 with wrong zip bytes still fails build.sh, nonzero" "$([ "$rc" != 0 ] && echo yes || echo no)" yes
check "the failure is shasum's, not the sha1 text compare" "$(grep -c "is not WP_SHA1" "$T/err")" 0
check "shasum reports the mismatch" "$(grep -ci 'did NOT match\|FAILED' "$T/err")" 1
check "the build never reached git past verification" "$(cat "$T/calls.d/git" 2>/dev/null | wc -l | tr -d ' ')" 0

# #3072 review: a non-number in FETCH_ATTEMPTS or FETCH_DELAY is refused, never an unbounded loop.
for bad in FETCH_ATTEMPTS=bad FETCH_ATTEMPTS= FETCH_ATTEMPTS=0 FETCH_ATTEMPTS=11 FETCH_ATTEMPTS=-1 FETCH_DELAY=bad FETCH_DELAY=61; do
  rc=$(run FAKE_FAIL_ALL=1 "$bad"); calls=$(wc -l < "$T/calls.d/calls" 2>/dev/null | tr -d ' ')
  check "$bad is refused (nonzero), with a message, and fetches nothing" "$([ "$rc" != 0 ] && grep -q 'must be 1 to 10' "$T/err" && [ "${calls:-0}" = 0 ] && echo yes || echo no)" yes
done
# A real loop that never ends would hang here; the cases above finish, so each refusal returned.
rc=$(run FAKE_FAIL_ALL=1 FETCH_ATTEMPTS=2)
check "FETCH_ATTEMPTS=2 is honored: 2 tries" "$(grep -c "$ZIPRE" "$T/calls.d/calls")" 2

# Every curl in build.sh goes through fetch_retry: a bare curl would bring the defect back.
check "build.sh has no bare curl call" "$(grep -cE '^[^#]*\bcurl ' "$HERE/build.sh")" 0
if [ "$fails" = 0 ]; then echo "build-fetch-retry-test: ok"; else echo "build-fetch-retry-test: $fails FAILED"; exit 1; fi

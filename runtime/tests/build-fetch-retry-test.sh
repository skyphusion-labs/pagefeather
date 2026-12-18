#!/bin/bash
# #3072: runtime/build.sh retries its wordpress.org fetches and names the URL it could not fetch. A copy of
# build.sh runs in a temp dir against a fake curl on PATH, so the real build tree is not touched. The fake fails
# the first call to each URL (FAKE_FAIL_FIRST=1), fails every call (FAKE_FAIL_ALL=1) or always serves.
# Each case ends at the sha1 check, build.sh's own next step, so no zip is unpacked.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
fails=0
check() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got '$2', want '$3'"; fails=$((fails + 1)); fi; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/rt"
cp "$HERE/build.sh" "$HERE/fetch-retry.sh" "$T/rt/"
cat > "$T/bin/curl" <<'FAKE'
#!/bin/bash
# fake curl: the last argument is the URL, -o names the output. Counts calls per URL in $FAKE_DIR.
url=${*: -1}; out=""
while [ $# -gt 0 ]; do [ "$1" = -o ] && { out=$2; break; }; shift; done
n=$(cat "$FAKE_DIR/$(echo "$url" | tr -c 'A-Za-z0-9' _)" 2>/dev/null || echo 0); n=$((n + 1))
echo "$n" > "$FAKE_DIR/$(echo "$url" | tr -c 'A-Za-z0-9' _)"
echo "$url" >> "$FAKE_DIR/calls"
[ "${FAKE_FAIL_ALL:-0}" = 1 ] && exit 22
[ "${FAKE_FAIL_FIRST:-0}" = 1 ] && [ "$n" = 1 ] && exit 22
case "$url" in *.sha1) printf '%s' "${FAKE_SHA1:-0000}" > "$out" ;; *) printf 'zip' > "$out" ;; esac
exit 0
FAKE
chmod +x "$T/bin/curl"
run() { # name, env... ; fresh cache and call log per case
  rm -rf "$T/rt/build" "$T/calls.d"; mkdir -p "$T/calls.d"
  ( cd "$T/rt" && env PATH="$T/bin:$PATH" FAKE_DIR="$T/calls.d" FETCH_DELAY=0 "$@" ./build.sh ) > "$T/out" 2> "$T/err"; echo $?
}
WP_SHA1=$(sed -n 's/^WP_SHA1=//p' "$HERE/build.sh")

rc=$(run FAKE_FAIL_FIRST=1)
check "a first-call failure of each URL is retried: build.sh reaches its own sha1 check (exit 1)" "$rc" 1
check "the sha1 mismatch message is the failure, not a bare fetch exit" "$(grep -c "is not WP_SHA1" "$T/err")" 1
check "the zip URL was called twice" "$(grep -c '^https://wordpress.org/wordpress-[0-9.]*\.zip$' "$T/calls.d/calls")" 2
check "the sha1 URL was called twice" "$(grep -c '\.zip\.sha1$' "$T/calls.d/calls")" 2

rc=$(run FAKE_FAIL_ALL=1)
check "a fetch that always fails stops the build, nonzero" "$([ "$rc" != 0 ] && echo yes || echo no)" yes
check "and names the URL it could not fetch" "$(grep -c 'could not fetch https://wordpress.org/wordpress-.*\.zip after 3 attempts' "$T/err")" 1
check "it tried the URL 3 times, no more" "$(grep -c '^https://wordpress.org/wordpress-[0-9.]*\.zip$' "$T/calls.d/calls")" 3
check "no .part file is left in the cache" "$(ls "$T"/rt/build/cache/*.part 2>/dev/null | wc -l | tr -d ' ')" 0

# The sha1 check is not weakened: a served sha1 that is not the pin still fails, and the pin still passes it.
rc=$(run FAKE_SHA1=feedface)
check "a wrong sha1 from the host still fails build.sh (exit 1)" "$rc" 1
check "a wrong sha1 prints the mismatch message" "$(grep -c "is not WP_SHA1" "$T/err")" 1
rc=$(run FAKE_SHA1="$WP_SHA1")
check "the pinned sha1 gets past the sha1 compare, then fails on the fake zip bytes (shasum -c)" "$(grep -c "is not WP_SHA1" "$T/err")" 0
# Every curl in build.sh goes through fetch_retry: a bare curl would bring the defect back.
check "build.sh has no bare curl call" "$(grep -cE '^[^#]*\bcurl ' "$HERE/build.sh")" 0
[ "$fails" = 0 ] && echo "build-fetch-retry-test: ok" || { echo "build-fetch-retry-test: $fails FAILED"; exit 1; }

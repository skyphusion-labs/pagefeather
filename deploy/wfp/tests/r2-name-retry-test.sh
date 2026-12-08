#!/bin/bash
# #1547: lib apply_r2_name_retry (deploy/wfp/r2-name-retry.sh) retries ONLY on code 10073, bounded.
#   deploy/wfp/tests/r2-name-retry-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# shellcheck source=../r2-name-retry.sh
. "$HERE/../r2-name-retry.sh"
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
# A stand-in apply: fails with MSG for the first FAILS calls, then succeeds. It counts its calls.
cat > "$T/apply" <<'SH'
#!/bin/bash
n=$(cat "$COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$COUNT"
if [ "$n" -le "$FAILS" ]; then echo "$MSG" >&2; exit 1; fi
exit 0
SH
chmod +x "$T/apply"
export COUNT=$T/count R2_NAME_POLL_S=1
run() { rm -f "$COUNT"; rc=0; apply_r2_name_retry "$T/log" "$T/apply" > "$T/out" 2>&1 || rc=$?; calls=$(cat "$COUNT" 2>/dev/null || echo 0); }

FAILS=2 MSG='Error: creating R2 bucket: 409 Conflict {"errors":[{"code":10073,"message":"blocked until T+60s"}]}' R2_NAME_WAIT_S=30 run
check "code 10073 twice, then ok: returns 0 after 3 calls" "$rc:$calls" "0:3"
FAILS=99 MSG='409 code 10073' R2_NAME_WAIT_S=2 run
check "code 10073 forever: stops at the bound with the failure, not at 99 calls" "$([ "$rc" = 1 ] && [ "$calls" -le 4 ] && echo ok || echo "rc=$rc calls=$calls")" ok
check "  and says to run the add again" "$(grep -c 'still blocked (code 10073)' "$T/out")" 1
FAILS=99 MSG='Error: 409 Conflict: the bucket wp-wfp-x-media already exists (code 10004)' R2_NAME_WAIT_S=30 run
check "a plain 409 bucket exists: refused at once, one call" "$rc:$calls" "1:1"
FAILS=99 MSG='Error: 500 internal error' R2_NAME_WAIT_S=30 run
check "another failure: one call, its status returned" "$rc:$calls" "1:1"
FAILS=99 MSG='code 100731 and 210073' R2_NAME_WAIT_S=30 run
check "a number that only contains 10073 does not retry" "$rc:$calls" "1:1"
FAILS=0 MSG= run
check "success on the first call: 0, one call" "$rc:$calls" "0:1"
FAILS=1 MSG='x' R2_NAME_WAIT_S=0 run
check "a bad bound is refused, no call" "$rc:$calls" "2:0"
check "site.sh up applies the workspace through it" "$(grep -c 'apply_r2_name_retry "\$W/apply.err" tfr site apply' "$HERE/../site.sh")" 1
echo "$fails failing check(s)"
exit $fails

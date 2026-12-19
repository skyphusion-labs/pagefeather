#!/usr/bin/env bash
# The conformance broker scan must find nothing in the admin password hint that deploy/deploy.sh (and variants/c1.sh) print at the end of a deploy.
# Round cqx83u (v0.6.0-rc.1, fb28166c): every Paid box ended SCAN_HIT, pattern password-assign, class "value", 0 pinned secret hits. The hint
# read "(admin; password: cd deploy/terraform ...)": the word, a colon, then the value char "c". It is a command to run, not a credential, and it lands
# in add-<site>.log of the standalone kinds (approach-a, paid-dosql) only, never in the WfP path. The fix is at the writer: no "password:" in the text.
# Offline: real broker families, real lines cut out of the real scripts.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
hits() {  # hits <file>: the real broker's pattern hits of stdin-free file text, as "name=count" words; empty = none
  python3 -I - "$ROOT" "$1" <<'PY'
import sys
sys.path.insert(0, sys.argv[1] + "/tests/conformance/broker")
import broker
d = open(sys.argv[2], "rb").read()
print(" ".join("%s=%d" % kv for kv in sorted(broker.scan_patterns(d).items())))
PY
}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
for f in deploy/deploy.sh deploy/variants/c1.sh; do
  grep -n 'terraform output -raw admin_password' "$ROOT/$f" | grep -i 'admin; ' > "$T/hint" || true
  ok "$f: the hint line is found (the instrument can read it)" "$([ -s "$T/hint" ] && echo 1 || echo 0)"
  ok "$f: the scan finds no pattern hit in the hint (got '$(hits "$T/hint")')" "$([ -z "$(hits "$T/hint")" ] && echo 1 || echo 0)"
done
# red without the fix: the old text is a hit, and a real assignment still is
printf '%s\n' '(admin; password: cd deploy/terraform && terraform workspace select x && terraform output -raw admin_password)' > "$T/old"
ok "the OLD hint text hits password-assign (the case is real)" "$([ "$(hits "$T/old")" = password-assign=1 ] && echo 1 || echo 0)"
printf '%s\n' 'ADMIN_PASSWORD=abc123' > "$T/real"
ok "a real password assignment still hits (the scanner is not narrowed)" "$([ "$(hits "$T/real")" = password-assign=1 ] && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "deploy-pw-hint-scan-test: all ok" || { echo "deploy-pw-hint-scan-test: $fails FAILED"; exit 1; }

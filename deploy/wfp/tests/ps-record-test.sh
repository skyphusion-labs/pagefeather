#!/bin/bash
# #1749: ps_record.py (the PlanetScale record in the site bucket) against fake-s3.py, and adopt_env.py's PS_ORG,
# PS_DATABASE and MADE_BY keys (all three or none, each checked). Offline.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); python3 -I "$HERE/fake-s3.py" "$T/port" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
export WFP_S3_ENDPOINT="http://127.0.0.1:$(cat "$T/port")" WFP_S3_KEY_ID=test-key WFP_S3_SECRET=test-secret CLOUDFLARE_ACCOUNT_ID=test ACCOUNT_ID=test CLOUDFLARE_API_TOKEN=test
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
R() { python3 -I "$HERE/../ps_record.py" "$@" 2>/dev/null; echo $?; }
B=wp-wfp-one-media
check "get with no record: exit 3" "$(R get $B "$T/o.json")" 3
check "put: exit 0" "$(R put $B org-1 db_1)" 0
check "get: exit 0 and the record" "$(R get $B "$T/o.json")$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["org"], d["database"], d["made_by"], d.get("deleted"))' "$T/o.json")" "0org-1 db_1 onboard None"
check "mark-deleted: exit 0" "$(R mark-deleted $B)" 0
check "get after mark-deleted: deleted is true" "$(R get $B "$T/o.json" >/dev/null; python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["deleted"])' "$T/o.json")" True
check "mark-deleted with no record: exit 1" "$(R mark-deleted wp-wfp-two-media)" 1
check "put refuses a bad org name (exit 2)" "$(R put $B 'o;rm' db)" 2
check "put refuses a database that starts with a hyphen (exit 2)" "$(R put $B org --force)" 2
check "a bad bucket name is refused (exit 2)" "$(R get ../x "$T/o.json")" 2
# adopt_env.py
f=$T/onboard.env
mk() { printf '%s' "$1" > "$f"; chmod 600 "$f"; python3 -I "$HERE/../adopt_env.py" "$f" 2>&1; echo "rc=$?"; }
ID=$(printf '%032x' 5)
out=$(mk "HYPERDRIVE_ID=$ID
PS_ORG=my-org
PS_DATABASE=my-db
MADE_BY=onboard
")
check "adopt_env prints the three PS keys when all are given" "$(printf '%s' "$out" | grep -cE '^(PS_ORG my-org|PS_DATABASE my-db|MADE_BY onboard)$')" 3
check "  rc 0" "$(printf '%s' "$out" | tail -1)" "rc=0"
out=$(mk "HYPERDRIVE_ID=$ID
PS_ORG=my-org
")
check "adopt_env refuses one PS key alone" "$(printf '%s' "$out" | tail -1)" "rc=2"
out=$(mk "HYPERDRIVE_ID=$ID
PS_ORG=my-org
PS_DATABASE=my-db
MADE_BY=someone
")
check "adopt_env refuses MADE_BY other than onboard" "$(printf '%s' "$out" | tail -1)" "rc=2"
out=$(mk "HYPERDRIVE_ID=$ID
PS_ORG=-my-org
PS_DATABASE=my-db
MADE_BY=onboard
")
check "adopt_env refuses an org name that starts with a hyphen" "$(printf '%s' "$out" | tail -1)" "rc=2"
out=$(mk "HYPERDRIVE_ID=$ID
")
check "adopt_env with no PS keys is unchanged (a database you brought has no record)" "$(printf '%s' "$out" | grep -c '^PS_')/$(printf '%s' "$out" | tail -1)" "0/rc=0"
echo "$fails failing check(s)"
exit $fails

#!/bin/bash
# #1749: ps_record.py (the PlanetScale record in the site bucket) against fake-s3.py, and adopt_env.py's PS_ORG,
# PS_DATABASE and MADE_BY keys (all three or none, each checked). Offline.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); python3 -I "$HERE/fake-s3.py" "$T/port" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
export WFP_S3_ENDPOINT="http://127.0.0.1:$(cat "$T/port")" WFP_S3_KEY_ID=test-key WFP_S3_SECRET=test-secret CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CLOUDFLARE_API_TOKEN=test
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
# #2305: az_record.py (the Azure record in the site bucket), same fake-s3
AR() { python3 -I "$HERE/../az_record.py" "$@" 2>/dev/null; echo $?; }
AH=pf-mysql-test.mysql.database.azure.com
check "az_record get with no record: exit 3" "$(AR get $B "$T/oa.json")" 3
check "az_record put: exit 0" "$(AR put $B $AH pfsite1 u1abc23)" 0
check "az_record get: the record" "$(AR get $B "$T/oa.json")$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["host"], d["database"], d["user"], d["made_by"], d.get("deleted"))' "$T/oa.json")" "0$AH pfsite1 u1abc23 onboard None"
check "az_record mark-deleted: exit 0, then deleted is true" "$(AR mark-deleted $B)$(AR get $B "$T/oa.json" >/dev/null; python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["deleted"])' "$T/oa.json")" "0True"
check "az_record mark-deleted with no record: exit 1" "$(AR mark-deleted wp-wfp-three-media)" 1
check "az_record put refuses a host with a longer suffix (exit 2)" "$(AR put $B $AH.example.com pfsite1 u1abc23)" 2
check "az_record put refuses a database name with an underscore (exit 2)" "$(AR put $B $AH pf_site u1abc23)" 2
check "az_record put refuses a user name with a quote (exit 2)" "$(AR put $B $AH pfsite1 "u'x")" 2
check "az_record: a bad bucket name is refused (exit 2)" "$(AR get ../x "$T/oa.json")" 2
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
# #2305: adopt_env.py's AZ_DATABASE, AZ_USER and MADE_BY keys (the Azure record): both with MADE_BY, or none; never with the PS keys.
out=$(mk "HYPERDRIVE_ID=$ID
AZ_DATABASE=pfsite1
AZ_USER=u1abc23
MADE_BY=onboard
")
check "adopt_env prints the Azure keys when AZ_DATABASE, AZ_USER and MADE_BY are given" "$(printf '%s' "$out" | grep -cE '^(AZ_DATABASE pfsite1|AZ_USER u1abc23|MADE_BY onboard)$')/$(printf '%s' "$out" | tail -1)" "3/rc=0"
out=$(mk "HYPERDRIVE_ID=$ID
AZ_DATABASE=pfsite1
MADE_BY=onboard
")
check "adopt_env refuses AZ_DATABASE without AZ_USER" "$(printf '%s' "$out" | tail -1)" "rc=2"
out=$(mk "HYPERDRIVE_ID=$ID
AZ_DATABASE=pfsite1
AZ_USER=u1abc23
")
check "adopt_env refuses the Azure keys without MADE_BY" "$(printf '%s' "$out" | tail -1)" "rc=2"
out=$(mk "HYPERDRIVE_ID=$ID
AZ_DATABASE=pf_site1
AZ_USER=u1abc23
MADE_BY=onboard
")
check "adopt_env refuses an Azure database name with an underscore" "$(printf '%s' "$out" | tail -1)" "rc=2"
out=$(mk "HYPERDRIVE_ID=$ID
AZ_DATABASE=pfsite1
AZ_USER=u1abc23
MADE_BY=someone
")
check "adopt_env refuses MADE_BY other than onboard (Azure keys)" "$(printf '%s' "$out" | tail -1)" "rc=2"
out=$(mk "HYPERDRIVE_ID=$ID
AZ_DATABASE=pfsite1
AZ_USER=u1abc23
PS_ORG=my-org
PS_DATABASE=my-db
MADE_BY=onboard
")
check "adopt_env refuses the PlanetScale keys and the Azure keys together" "$(printf '%s' "$out" | tail -1)" "rc=2"
echo "$fails failing check(s)"
exit $fails

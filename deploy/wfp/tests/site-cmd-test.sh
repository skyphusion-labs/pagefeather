#!/bin/bash
# Test of the refusals of deploy/wfp/site (issue #35, slice 3): against
# fake-account.py and a stand-in terraform on PATH. A refused command must
# exit 2 and send NO write to the account.
#   deploy/wfp/tests/site-cmd-test.sh [another site]
# Cases:
#   add one       site one exists (workspace and every part): refused
#   add three     only three's bucket is left: refused, the part named
#   add four      four's workspace is left, no part: refused
#   add five      only five's search index is left (#330): refused, the part named
#   remove nine   nothing of nine exists: refused
#   remove cli1   a site the provisioning core made (no workspace, an entry with kind): refused whole (#294)
#   remove bad1   no workspace, an entry that is not JSON: refused (who made it is unknown)
#   add Bad_Name  a bad name: refused before any call
#   add probe     the reserved name: refused
#   import one    no SQLITE or DUMP: refused before any call
#   import nine   nothing of nine exists: refused
#   import Bad_Name  a bad name: refused before any call
#   (psi1205, #1745) no ACCOUNT_ID: derived when the token sees exactly one account; several are listed and refused; none
#   falls back to "set ACCOUNT_ID"; a given ACCOUNT_ID or CLOUDFLARE_ACCOUNT_ID is never replaced by a listing.
# Exits 0 only when every case gives what it must. Needs bash, curl, python3, node.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
SITE=${1:-$HERE/../site}
T=$(mktemp -d)
export HOME="$T/home"; mkdir -p "$HOME" # the site lock is written under HOME (#5089): two test runs must not share it
cat > "$T/state.json" <<'JSON'
{"sites": {
 "one": {"dispatcher": {"etag": "d1", "modified_on": "t1"}, "script": {"etag": "u1", "modified_on": "m1"}, "entry": "{}", "bucket": [], "title": "one"},
 "three": {"bucket": []},
 "five": {"search": true},
 "cli1": {"script": {"etag": "u2", "modified_on": "m2"}, "entry": "{\"script\":\"site-cli1\",\"kind\":\"wp\",\"installed\":true}", "bucket": []},
 "bad1": {"entry": "not json"}},
 "ns_list_shape": "top"}
JSON
python3 -I "$HERE/fake-account.py" "$T/port" "$T/state.json" & pid=$!
python3 -I "$HERE/fake-accounts-list.py" "$T/aport" "$T/accts.json" & apid=$!
echo '[]' > "$T/accts.json"
trap 'kill $pid $apid 2>/dev/null; wait $pid $apid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && [ -s "$T/aport" ] && break; sleep 0.1; done
mkdir -p "$T/bin"
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
# A stand-in terraform: the shared output, and the workspaces one and four.
case "$*" in
  init*) exit 0 ;;
  "output -raw kv_namespace_id") printf kv1 ;;
  "output -json") echo '{"kv_namespace_id":{"value":"kv1"}}' ;;
  "workspace list") printf '* default\n  four\n  one\n' ;;
  *) echo "stand-in terraform: $* is not expected in a refused command" >&2; exit 9 ;;
esac
SH
chmod +x "$T/bin/terraform"
export PATH="$T/bin:$PATH" WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN=test NAMESPACE=wp-wfp ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
unset CLOUDFLARE_ACCOUNT_ID
A1=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; A2=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
export DERIVE_CF_API="http://127.0.0.1:$(cat "$T/aport")"
fails=0
run_case() {
	local args=$1 want=$2 rc out
	rm -f "$T/state.json.writes"
	out=$("$SITE" $args 2>&1); rc=$?
	local writes; writes=$(cat "$T/state.json.writes" 2>/dev/null | wc -l | tr -d ' ')
	if [ "$rc" = 2 ] && [ "$writes" = 0 ] && printf '%s' "$out" | grep -q -- "$want"; then echo "PASS site $args: refused, 0 writes"; else echo "FAIL site $args: exit $rc, $writes write(s) (want exit 2, 0 writes, \"$want\")"; fails=$((fails + 1)); fi
	printf '%s\n' "$out" | sed 's/^/   /'
}
# No account: refused before any call, with the variable named (no default account).
ACCOUNT_ID= run_case "add one" "set ACCOUNT_ID"
# psi1205 (#1745): the account derived from the token. No ACCOUNT_ID: one visible account is used, and shown.
echo "[{\"id\":\"$A1\",\"name\":\"One\"}]" > "$T/accts.json"
out=$(ACCOUNT_ID= "$SITE" add one 2>&1); rc=$?
if [ "$rc" = 2 ] && printf '%s' "$out" | grep -q "derived: ACCOUNT_ID=$A1" && printf '%s' "$out" | grep -q "already exists"; then echo "PASS site add one: the one account is derived, shown, and the run goes on"; else echo "FAIL site add one with one account: exit $rc"; printf '%s\n' "$out" | sed 's/^/   /'; fails=$((fails + 1)); fi
echo "[{\"id\":\"$A1\",\"name\":\"One\"},{\"id\":\"$A2\",\"name\":\"Two\"}]" > "$T/accts.json"
ACCOUNT_ID= run_case "add one" "can see 2 accounts"
out=$(ACCOUNT_ID= "$SITE" add one 2>&1)
if printf '%s' "$out" | grep -q "$A1" && printf '%s' "$out" | grep -q "$A2"; then echo "PASS site add one: both accounts are listed in the refusal"; else echo "FAIL the refusal does not list both accounts"; fails=$((fails + 1)); fi
: > "$T/accts.json.hits"
ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa run_case "add one" "already exists"
ACCOUNT_ID= CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa run_case "add one" "already exists"
if [ ! -s "$T/accts.json.hits" ]; then echo "PASS a given ACCOUNT_ID or CLOUDFLARE_ACCOUNT_ID makes no /accounts call"; else echo "FAIL an account was listed although one was given"; fails=$((fails + 1)); fi
echo '[]' > "$T/accts.json"
run_case "add one" "already exists"
run_case "add three" "bucket yes"
run_case "add four" "workspace four"
run_case "add five" "search yes"
run_case "remove nine" "no site nine"
run_case "remove cli1" "the provisioning core"
run_case "remove bad1" "is unknown"
run_case "add Bad_Name" "bad site name"
run_case "add probe" "bad site name"
run_case "remove wfp-outbound" "bad site name"
run_case "remove dispatch" "bad site name"
run_case "remove cacheprobe" "bad site name"
run_case "import one" "needs SQLITE"
SQLITE=/dev/null run_case "import nine" "no site nine"
SQLITE=/dev/null run_case "import Bad_Name" "bad site name"
echo "$fails failing case(s)"
exit $fails

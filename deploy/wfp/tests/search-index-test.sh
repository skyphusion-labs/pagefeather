#!/bin/bash
# Test of lib.sh ensure_search_index and remove_search_index (#330) against fake-vectorize.py.
#   deploy/wfp/tests/search-index-test.sh [another lib.sh]
# Cases (exit, writes):
#   ensure absent       0, 1 POST with the bge-large preset   the index is made
#   ensure present      2, 0   (#1915)                         an existing index that is not proven this site's is REFUSED, nothing written
#   ensure refused      1, 1                                   a refused create stops
#   remove present      0, 1 DELETE                            then it reads 404
#   remove absent       0, 0                                   nothing to remove
#   remove sticks       1, 1                                   a delete that does not take stops
#   remove to 410       0, 1 DELETE   then 410 + 3005 vectorize.index.deleted: gone (#338, live)
#   remove already 410  0, 0          an index already deleted (410 + 3005): nothing to remove
#   remove bare 410     1, 0          a 410 with no 3005 is NOT read as gone
#   remove 403          1, 0          a real error (403) is NOT read as gone
#   ensure after 410    0, 1 POST     a deleted (410 + 3005) index is made again
# #1915 (TM-FI1211-21 to 27): the proof of ownership, the create as the lock, the unreadable answers, the exact-name replace, and the
# read-back that removes an index this run made. The stand-in terraform answers snapshot_token (the site's marker is a hash of it);
# fake-vectorize.py answers the descriptions, the vector counts and the live bindings. The MUTANT line puts the old behaviour back
# in a copy of lib.sh and expects the refusal to go away (so a green run shows the edit LOADED).
# Exits 0 only when every case gives what it must. Needs bash, curl, python3.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=${1:-$HERE/../lib.sh}
T=$(mktemp -d); trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
echo '{"indexes": []}' > "$T/state.json"
python3 -I "$HERE/fake-vectorize.py" "$T/port" "$T/state.json" & pid=$!
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
fails=0
mkdir -p "$T/bin"
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
case "$*" in
  "output -raw snapshot_token") [ -z "${TF_NOTOKEN:-}" ] || exit 1; printf 'snap-token-one' ;;
  *) exit 9 ;;
esac
SH
chmod +x "$T/bin/terraform"
export PATH="$T/bin:$PATH"
unset WFP_STATE WFP_SEARCH_REPLACE_INDEX
# the marker of site "one": the hash of its snapshot_token, as lib.sh search_marker makes it
MARK_ONE="pagefeather-site:one:$(printf 'pf-search-marker\nsnap-token-one' | python3 -I -c 'import hashlib, sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest()[:32])')"
run_case() { # run_case <label> <fn> <site> <state json> <want rc> <want writes> [want text] [extra env: VAR=value]
	local label=$1 fn=$2 s=$3 state=$4 want_rc=$5 want_w=$6 want_text=${7:-} extra=${8:-} rc out w
	echo "$state" > "$T/state.json"; rm -f "$T/state.json.writes"
	out=$(
		WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN=test ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
		export WFP_API CLOUDFLARE_API_TOKEN ACCOUNT_ID
		# shellcheck disable=SC2163
		[ -z "$extra" ] || export "$extra"
		# shellcheck disable=SC1090
		. "$LIB"
		SITE_TF_WORKSPACE=$s # the callers name the workspace before search_marker reads (#5089); set after the source, which unsets it
		"$fn" "$s" 2>&1
	); rc=$?
	w=$(wc -l 2>/dev/null < "$T/state.json.writes" | tr -d ' '); w=${w:-0}
	local ok=1
	[ "$rc" = "$want_rc" ] && [ "$w" = "$want_w" ] || ok=0
	[ -z "$want_text" ] || { grep -q -- "$want_text" <<< "$out$(cat "$T/state.json.writes" 2>/dev/null)" || ok=0; }
	if [ $ok = 1 ]; then echo "PASS $label: exit $rc, $w write(s)"; else echo "FAIL $label: exit $rc, $w write(s) (want exit $want_rc, $want_w${want_text:+, \"$want_text\"})"; fails=$((fails + 1)); fi
	printf '%s\n' "$out" | sed 's/^/   /'
}
run_case "ensure absent" ensure_search_index one '{"indexes": []}' 0 1 '"preset": "@cf/baai/bge-large-en-v1.5"'
run_case "ensure absent (the name)" ensure_search_index one '{"indexes": []}' 0 1 '"name": "wp-wfp-one-search"'
run_case "ensure present, no marker, no live binding (a leftover): REFUSED, exit 2, nothing written, names the index" ensure_search_index one '{"indexes": ["wp-wfp-one-search"]}' 2 0 "wp-wfp-one-search already exists and is not proven"
run_case "  ...and names the exact-name replace option" ensure_search_index one '{"indexes": ["wp-wfp-one-search"]}' 2 0 "WFP_SEARCH_REPLACE_INDEX=wp-wfp-one-search"
run_case "ensure refused" ensure_search_index one '{"indexes": [], "create_status": 403}' 1 1 "create answered 403"
run_case "remove present" remove_search_index one '{"indexes": ["wp-wfp-one-search", "wp-wfp-two-search"]}' 0 1 "is gone (404, or 410 vectorize.index.deleted)"
run_case "remove absent" remove_search_index one '{"indexes": ["wp-wfp-two-search"]}' 0 0 "none"
run_case "remove sticks" remove_search_index one '{"indexes": ["wp-wfp-one-search"], "delete_sticks": true}' 1 1 "NOT gone"
run_case "remove to 410" remove_search_index one '{"indexes": ["wp-wfp-one-search"], "delete_to_410": true}' 0 1 "is gone (404, or 410 vectorize.index.deleted)"
run_case "remove already 410" remove_search_index one '{"indexes": [], "deleted": ["wp-wfp-one-search"]}' 0 0 "none"
run_case "remove bare 410" remove_search_index one '{"indexes": [], "deleted": ["wp-wfp-one-search"], "bare_410": true}' 1 0 "unknown 410"
run_case "remove 403" remove_search_index one '{"indexes": [], "get_status": {"wp-wfp-one-search": 403}}' 1 0 "unknown 403"
run_case "ensure after 410" ensure_search_index one '{"indexes": [], "deleted": ["wp-wfp-one-search"]}' 0 1 "made"
# TM-FI1211-27 (a) to (e) and the rest of 21 to 26, on the stub API.
run_case "27a add: the index is there (GET 200) with another site marker: exit 2, zero writes (no POST, no DELETE)" ensure_search_index one '{"indexes": ["wp-wfp-one-search"], "descs": {"wp-wfp-one-search": "pagefeather-site:one:0000"}}' 2 0 "not proven"
run_case "27a add: the index has this site marker (a re-run of up, an update): kept, zero writes" ensure_search_index one "{\"indexes\": [\"wp-wfp-one-search\"], \"descs\": {\"wp-wfp-one-search\": \"$MARK_ONE\"}}" 0 0 "its marker is this site"
run_case "27b GET 404 then the create answers 409 (the race): refused, exit 2, one POST, no DELETE" ensure_search_index one '{"indexes": ["wp-wfp-one-search"], "hidden_get": ["wp-wfp-one-search"]}' 2 1 "answered 409"
run_case "27c GET 403 with search on: stops, exit 1, zero writes" ensure_search_index one '{"indexes": [], "get_status": {"wp-wfp-one-search": 403}}' 1 0 "unknown 403"
run_case "27c GET 500: stops, exit 1, zero writes" ensure_search_index one '{"indexes": [], "get_status": {"wp-wfp-one-search": 500}}' 1 0 "unknown 500"
run_case "27d update of a site made before the fix (no marker, its live Worker binds the index): passes, zero writes" ensure_search_index one '{"indexes": ["wp-wfp-one-search"], "bindings": {"site-one": [{"type": "vectorize", "name": "SEARCH_INDEX", "index_name": "wp-wfp-one-search"}]}}' 0 0 "live Worker already binds it"
run_case "27d ...but a live Worker that binds ANOTHER index is no proof: refused" ensure_search_index one '{"indexes": ["wp-wfp-one-search"], "bindings": {"site-one": [{"type": "vectorize", "name": "SEARCH_INDEX", "index_name": "wp-wfp-two-search"}]}}' 2 0 "not proven"
run_case "27d ...and unreadable bindings are no proof: refused" ensure_search_index one '{"indexes": ["wp-wfp-one-search"], "bindings_status": 403}' 2 0 "not proven"
run_case "another site marker plus a live binding is still refused (the marker names another site)" ensure_search_index one '{"indexes": ["wp-wfp-one-search"], "descs": {"wp-wfp-one-search": "pagefeather-site:one:0000"}, "bindings": {"site-one": [{"type": "vectorize", "name": "SEARCH_INDEX", "index_name": "wp-wfp-one-search"}]}}' 2 0 "its marker is another site"
run_case "the create carries the marker in the create call itself" ensure_search_index one '{"indexes": []}' 0 1 "\"description\": \"$MARK_ONE\""
run_case "replace: the exact name deletes, makes it again with the marker, reads 0 vectors, binds (DELETE + POST)" ensure_search_index one '{"indexes": ["wp-wfp-one-search"], "descs": {"wp-wfp-one-search": "pagefeather-site:other:1"}}' 0 2 "$MARK_ONE" WFP_SEARCH_REPLACE_INDEX=wp-wfp-one-search
run_case "replace: another name (not the exact one) does not replace: refused, zero writes" ensure_search_index one '{"indexes": ["wp-wfp-one-search"]}' 2 0 "not proven" WFP_SEARCH_REPLACE_INDEX=wp-wfp-two-search
run_case "replace: an index that does not read 0 vectors is removed and not bound (DELETE, POST, DELETE)" ensure_search_index one '{"indexes": ["wp-wfp-one-search"], "vectors": {"wp-wfp-one-search": 40}}' 1 3 "does not read 0 vectors" WFP_SEARCH_REPLACE_INDEX=wp-wfp-one-search
run_case "the create made an index that reads back with no marker: it is removed again (POST, DELETE), exit 1" ensure_search_index one '{"indexes": [], "marker_drop": true}' 1 2 "removing the index this run made"
run_case "malformed description stops despite a live binding" ensure_search_index one '{"indexes":["wp-wfp-one-search"],"descs":{"wp-wfp-one-search":42},"bindings":{"site-one":[{"type":"vectorize","name":"SEARCH_INDEX","index_name":"wp-wfp-one-search"}]}}' 1 0 "description could not be read"
run_case "S1 the description read fails after the state read answered present: exit 1, zero writes, not read as no marker" ensure_search_index one '{"indexes": ["wp-wfp-one-search"], "get_fail_after": {"wp-wfp-one-search": 1}, "bindings": {"site-one": [{"type": "vectorize", "name": "SEARCH_INDEX", "index_name": "wp-wfp-one-search"}]}}' 1 0 "description could not be read"
run_case "no snapshot_token to make the marker from: stops before the create, zero writes" ensure_search_index one '{"indexes": []}' 1 0 "marker cannot be made" TF_NOTOKEN=1
# Another site's index is never touched: after "remove present", two's is still there.
echo '{"indexes": ["wp-wfp-one-search", "wp-wfp-two-search"]}' > "$T/state.json"
( WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN=test ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; export WFP_API CLOUDFLARE_API_TOKEN ACCOUNT_ID
  # shellcheck disable=SC1090
  . "$LIB"; remove_search_index one >/dev/null 2>&1 )
if python3 -I -c 'import json, sys; sys.exit(0 if json.load(open(sys.argv[1]))["indexes"] == ["wp-wfp-two-search"] else 1)' "$T/state.json"; then echo "PASS remove leaves another site index"; else echo "FAIL remove leaves another site index"; fails=$((fails + 1)); fi
# S2 (RV-2188-ERNST-1): "zero wrangler calls" is proven here by the order of the lines in both callers and a mutant on them, not by a run of
# site.sh up (that needs a built site and Terraform). The function level is run against the stub API above.
# Wiring (#1915): both callers pass the refusal's status on (exit 2 / return 2), before any upload, and the status is read in the same line.
W=$(dirname "$LIB")
callers_ok() { # callers_ok <site.sh> <site>
	grep -qF 'ensure_search_index "$s" || { rc=$?; rm -f "$W/secrets.json"; exit "$rc"; }' "$1" &&
		grep -qF 'ensure_search_index "$s" || { rc=$?; rm -rf "$W"; [ -n "$SAVED" ] && rm -rf "$SAVED"; return "$rc"; }' "$2"
}
if callers_ok "$W/site.sh" "$W/site"; then echo "PASS site.sh up and site update pass the refusal rc on (no flattened exit 1)"; else echo "FAIL a caller of ensure_search_index flattens the refusal to 1"; fails=$((fails + 1)); fi
# the upload comes after the ensure in both callers
if [ "$(grep -n 'ensure_search_index' "$W/site.sh" | head -1 | cut -d: -f1)" -lt "$(grep -nF 'deploy --config "$CONF"' "$W/site.sh" | head -1 | cut -d: -f1)" ] && [ "$(grep -n 'ensure_search_index' "$W/site" | head -1 | cut -d: -f1)" -lt "$(grep -nF 'deploy --config "$CONF"' "$W/site" | head -1 | cut -d: -f1)" ]; then echo "PASS in both callers the ensure comes before the wrangler upload"; else echo "FAIL the ensure is not before the upload"; fails=$((fails + 1)); fi
# MUTANT: a caller back to the old exit 1: the wiring check must go red.
mutc=$T/mutc; mkdir -p "$mutc"; sed 's/exit "\$rc"; }/exit 1; }/' "$W/site.sh" > "$mutc/site.sh"
if callers_ok "$mutc/site.sh" "$W/site"; then echo "FAIL MUTANT site.sh back to exit 1 was not seen"; fails=$((fails + 1)); else echo "PASS MUTANT site.sh back to exit 1: the wiring check goes red"; fi
# MUTANT: the old ensure (present = kept) in a copy of lib.sh. The refusal must go away, so a green run shows the check LOADED.
mut=$T/mut; mkdir -p "$mut"; cp -R "$(dirname "$LIB")" "$mut/wfp"; cp -R "$(dirname "$LIB")/../lib" "$mut/lib"; cp "$(dirname "$LIB")/../object-time.sh" "$mut/"; cp -R "$(dirname "$LIB")/../purge-budget" "$mut/"
python3 -I - "$mut/wfp/lib.sh" <<'PY'
import sys
s = open(sys.argv[1]).read()
old = '  d=$(search_index_desc "$1") || { echo "search index $n: its description'
assert s.count(old) == 1, "the text to mutate is not in lib.sh"
open(sys.argv[1], "w").write(s.replace(old, '  echo "  search index $n exists"; return 0\n' + old))
PY
echo '{"indexes": ["wp-wfp-one-search"], "descs": {"wp-wfp-one-search": "pagefeather-site:one:0000"}}' > "$T/state.json"; rm -f "$T/state.json.writes"
mout=$( WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN=test ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; export WFP_API CLOUDFLARE_API_TOKEN ACCOUNT_ID
  # shellcheck disable=SC1091
  . "$mut/wfp/lib.sh"; SITE_TF_WORKSPACE=one; ensure_search_index one 2>&1 ); mrc=$?
if [ "$mrc" = 0 ]; then echo "PASS MUTANT the old 'present is kept': another site index is bound (exit 0), so case 27a goes red"; else echo "FAIL MUTANT did not load (exit $mrc)"; fails=$((fails + 1)); fi
echo "$fails failing case(s)"
exit $fails

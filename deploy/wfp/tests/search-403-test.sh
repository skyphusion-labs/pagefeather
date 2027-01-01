#!/bin/bash
# #1785 (code part): the start-here token has no Vectorize Read, so the search index read answers HTTP 403.
# Offline: fake-account.py, a stand-in terraform, and a COPY of the deploy tree with stand-ins for site.sh (down) and
# site_settings.py (the recorded settings). The real deploy/wfp/site and lib.sh run.
#   add:    search off + 403 on the search read only: the add goes on, "could not check search: HTTP 403"
#           search ON + 403, search off + any other code, any other part unreadable (entry 500): refused, the part named
#           a real part present is never hidden by the downgrade
#   remove: search off by the recorded settings (or none recorded, search off now) + 403: goes on, says "not checked",
#           never "every part is gone"; recorded ON + 403: exit non-zero, LEFT BEHIND; unreadable record or another code: stops
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
export HOME="$T/home"; mkdir -p "$HOME" # the site lock is written under HOME (#5089): two test runs must not share it
mkdir -p "$T/root"
cp -R "$HERE/../.." "$T/root/deploy"
W=$T/root/deploy/wfp
SITE=$W/site
# A stand-in down: records itself, writes the "search not checked" marker when asked, and clears the site's parts.
cat > "$W/site.sh" <<'SH'
#!/bin/bash
echo "$*" >> "$STUB_LOG"
[ -z "${STUB_UNCHECKED:-}" ] || echo off > "${SEARCH_UNCHECKED_FILE:-/dev/null}"
python3 -I - "$STATE" "$2" <<'PY'
import json, sys
s = json.load(open(sys.argv[1])); n = sys.argv[2]
s["sites"][n] = {k: v for k, v in s["sites"][n].items() if k in ("search_status",)}
json.dump(s, open(sys.argv[1], "w"))
PY
exit 0
SH
chmod +x "$W/site.sh"
# A stand-in for the recorded settings (site_settings.py get <bucket> <out>): REC=none | unreadable | on | off.
cat > "$W/site_settings.py" <<'PY'
import json, os, sys
rec = os.environ.get("REC", "none")
if sys.argv[1] != "get":
    sys.exit(2)
if rec == "none":
    sys.exit(3)
if rec == "unreadable":
    sys.exit(1)
v = {"set": True, "value": "1"} if rec == "on" else {"set": False, "value": ""}
json.dump({"v": 1, "settings": {"WP_VECTORIZE_SEARCH": v}, "secrets": []}, open(sys.argv[3], "w"))
PY
export STATE=$T/state.json
cat > "$STATE" <<'JSON'
{"kv_delete": true, "sites": {
 "s1": {"search_status": 403},
 "s2": {"search_status": 500},
 "s3": {"search_status": 403, "entry_status": 500},
 "s4": {"search_status": 403, "bucket": []},
 "s5": {"search_status": 403, "bucket": [], "entry": "{\"script\":\"site-s5\"}"},
 "s6": {"search_status": 403, "bucket": [], "entry": "{\"script\":\"site-s6\"}"},
 "s7": {"search_status": 403, "bucket": [], "entry": "{\"script\":\"site-s7\"}"},
 "s8": {"search_status": 403, "bucket": [], "entry": "{\"script\":\"site-s8\"}"},
 "s9": {"search_status": 500, "bucket": [], "entry": "{\"script\":\"site-s9\"}"}},
 "ns_list_shape": "top"}
JSON
python3 -I "$HERE/fake-account.py" "$T/port" "$STATE" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
mkdir -p "$T/bin"
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
case "$*" in
  init*) exit 0 ;;
  "output -raw kv_namespace_id") printf kv1 ;;
  "output -json") echo '{"kv_namespace_id":{"value":"kv1"}}' ;;
  "workspace list") printf '* default\n' ;;
  "workspace select"*) exit 1 ;;
  *) echo "stand-in terraform: $* is not expected" >&2; exit 9 ;;
esac
SH
chmod +x "$T/bin/terraform"
export PATH="$T/bin:$PATH" WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN=test NAMESPACE=wp-wfp ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export STUB_LOG=$T/stub.log GONE_WAIT_S=1 GONE_POLL_S=1
unset CLOUDFLARE_ACCOUNT_ID WFP_STATE WP_VECTORIZE_SEARCH
fails=0
# case <label> <env assignments or -> <args> <want rc> <must match> <must NOT match>
case_run() {
  local label=$1 envs=$2 args=$3 wantrc=$4 yes=$5 no=$6 rc out ok=1
  rm -f "$STUB_LOG"
  [ "$envs" = - ] && envs=""
  # shellcheck disable=SC2086
  out=$(env $envs "$SITE" $args 2>&1); rc=$?
  [ "$rc" = "$wantrc" ] || ok=0
  [ -z "$yes" ] || printf '%s' "$out" | grep -q -- "$yes" || ok=0
  [ -z "$no" ] || ! printf '%s' "$out" | grep -q -- "$no" || ok=0
  if [ $ok = 1 ]; then echo "PASS $label: exit $rc"; else echo "FAIL $label: exit $rc (want $wantrc; match [$yes]; not [$no])"; fails=$((fails + 1)); fi
  printf '%s\n' "$out" | sed 's/^/   /'
}
# add: past the gate means the later "b-dosql is not built" refusal (exit 2) is what stops it
case_run "add s1, search off, 403: goes on, says it did not check" - "add s1" 2 "could not check search: HTTP 403" "already exists"
case_run "  and it passed the gate (stops at the build check)" - "add s1" 2 "b-dosql is not built" "could not check search: HTTP 403; "
case_run "add s1, search ON, 403: refused, part named" WP_VECTORIZE_SEARCH=1 "add s1" 2 "could not check search: HTTP 403" "b-dosql is not built"
case_run "add s2, search off, 500: refused, part named" - "add s2" 2 "could not check search: HTTP 500" "b-dosql is not built"
case_run "add s3, entry 500 (and search 403): refused, entry named" - "add s3" 2 "could not check entry: HTTP 500" "b-dosql is not built"
case_run "add s4, search 403 but a bucket exists: still refused as existing" - "add s4" 2 "bucket yes" "b-dosql is not built"
# remove: the real site, the stand-in down. The marker says the search index was not checked.
case_run "remove s5, 403, marker: not 'every part is gone', says not checked" STUB_UNCHECKED=1 "remove s5" 0 "search index was NOT checked" "every part is gone"
case_run "remove s6, 403, no marker (a clean search read is not claimed)" - "remove s6" 1 "" "search index was NOT checked"
case_run "remove s9, 500: the remove stops, exit non-zero" - "remove s9" 1 "" "done, every part is gone"
# remove_search_index: sourced from the copy
unit() { # unit <label> <REC> <env WP_VECTORIZE_SEARCH or -> <site> <want rc> <must match> <marker yes|no>
  local label=$1 rec=$2 sv=$3 s=$4 wantrc=$5 yes=$6 marker=$7 rc out ok=1 f=$T/marker
  rm -f "$f"
  out=$(
    export REC=$rec SEARCH_UNCHECKED_FILE=$f; [ "$sv" = - ] || export WP_VECTORIZE_SEARCH=$sv
    # shellcheck disable=SC1091
    . "$W/lib.sh"; remove_search_index "$s" 2>&1
  ); rc=$?
  [ "$rc" = "$wantrc" ] || ok=0
  printf '%s' "$out" | grep -q -- "$yes" || ok=0
  if [ "$marker" = yes ]; then [ -s "$f" ] || ok=0; else [ ! -s "$f" ] || ok=0; fi
  if [ $ok = 1 ]; then echo "PASS $label: exit $rc"; else echo "FAIL $label: exit $rc (want $wantrc; [$yes]; marker $marker)"; fails=$((fails + 1)); fi
  printf '%s\n' "$out" | sed 's/^/   /'
}
python3 - <<'PY'
import json, os
p = os.environ["STATE"]; s = json.load(open(p))
s["sites"]["u1"] = {"search_status": 403}; s["sites"]["u2"] = {"search_status": 500}
json.dump(s, open(p, "w"))
PY
unit "remove_search_index 403, recorded OFF: goes on, marker" off - u1 0 "the recorded settings show search off" yes
unit "remove_search_index 403, nothing recorded, search off now: goes on, marker, and does not claim a record" none - u1 0 "no settings are recorded, so search is treated as off" yes
out=$(REC=none SEARCH_UNCHECKED_FILE=$T/m2 bash -c ". '$W/lib.sh'; remove_search_index u1" 2>&1)
if printf '%s' "$out" | grep -q "recorded settings show"; then echo "FAIL no-record case still says the recorded settings show search off"; fails=$((fails + 1)); else echo "PASS no-record case does not say the recorded settings show search off"; fi
unit "remove_search_index 403, recorded ON: LEFT BEHIND, exit 1" on - u1 1 "LEFT BEHIND" no
unit "remove_search_index 403, record unreadable: stops" unreadable - u1 1 "LEFT BEHIND" no
unit "remove_search_index 403, nothing recorded, search ON now: stops" none 1 u1 1 "LEFT BEHIND" no
unit "remove_search_index 500, recorded OFF: stops (other codes refuse)" off - u2 1 "unknown 500" no
echo "$fails failing case(s)"
exit $fails

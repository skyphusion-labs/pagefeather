#!/bin/bash
# #1547: "site remove" of a site with NO workspace here (a failed add, or state kept elsewhere).
# Offline: fake-account.py, a stand-in terraform, and a COPY of the deploy tree whose site.sh is a stub that only
# records "down <name>" (the real one calls wrangler). The real deploy/wfp/site runs.
#   remove orph1  entry with no kind, script site-orph1, user Worker gone, no dispatcher: the key is deleted by name
#   remove orph2  the entry names another script: refused, nothing deleted
#   remove orph3  the user Worker is still there: refused, WFP_STATE named, nothing deleted
#   remove orph4  the dispatcher is still there: refused, WFP_STATE named, nothing deleted
#   remove orph5  the entry is a core entry (kind): refused, nothing deleted
#   remove orph6  the entry is not JSON: refused, nothing deleted
#   remove orph7  no entry, only a bucket: the by-name down still runs (a failed add that stopped at the bucket)
#   remove orph8  no entry, the user Worker is there: refused (no workspace, so no proof it is ours)
#   remove hdna-hdnd (orph1's shape; mr1214 canary c11): the Hyperdrive list answers 403 (no Hyperdrive Read). With KIND=b-dosql declared the remove
#                 finishes; with no KIND or KIND=a it still stops (a read that fails is not absence); a 500 stops whatever KIND says
# R2 name block (code 10073) retry: deploy/wfp/tests/r2-name-retry-test.sh.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
export HOME="$T/home"; mkdir -p "$HOME" # the site lock is written under HOME (#5089): two test runs must not share it
mkdir -p "$T/root"
cp -R "$HERE/../.." "$T/root/deploy"
SITE=$T/root/deploy/wfp/site
cat > "$T/root/deploy/wfp/site.sh" <<'SH'
#!/bin/bash
echo "$*" >> "$STUB_LOG"
exit 0
SH
chmod +x "$T/root/deploy/wfp/site.sh"
cat > "$T/state.json" <<'JSON'
{"kv_delete": true, "sites": {
 "orph1": {"entry": "{\"script\":\"site-orph1\",\"installed\":false,\"build\":\"b1\"}"},
 "orph2": {"entry": "{\"script\":\"site-someone\",\"installed\":false}"},
 "orph3": {"entry": "{\"script\":\"site-orph3\"}", "script": {"etag": "u", "modified_on": "m"}},
 "orph4": {"entry": "{\"script\":\"site-orph4\"}", "dispatcher": {"etag": "d", "modified_on": "t"}},
 "orph5": {"entry": "{\"script\":\"site-orph5\",\"kind\":\"wp\"}"},
 "orph6": {"entry": "not json"},
 "orph7": {"bucket": []},
 "orph8": {"script": {"etag": "u", "modified_on": "m"}},
 "hdna": {"entry": "{\"script\":\"site-hdna\",\"installed\":false}"},
 "hdnb": {"entry": "{\"script\":\"site-hdnb\",\"installed\":false}"},
 "hdnc": {"entry": "{\"script\":\"site-hdnc\",\"installed\":false}"},
 "hdnd": {"entry": "{\"script\":\"site-hdnd\",\"installed\":false}"}},
 "ns_list_shape": "top"}
JSON
python3 -I "$HERE/fake-account.py" "$T/port" "$T/state.json" & pid=$!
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
unset CLOUDFLARE_ACCOUNT_ID WFP_STATE
fails=0
# run_case <site> <want exit> <want deletes> <want stub down: yes|no> <grep or ->
run_case() {
  local s=$1 wantrc=$2 wantdel=$3 wantdown=$4 want=$5 rc out dels down
  rm -f "$T/state.json.writes" "$STUB_LOG"
  out=$("$SITE" remove "$s" 2>&1); rc=$?
  dels=$(grep -c '^DELETE /storage/kv/namespaces/kv1/values/' "$T/state.json.writes" 2>/dev/null); dels=${dels:-0}
  down=no; grep -qx "down $s" "$STUB_LOG" 2>/dev/null && down=yes
  if [ "$rc" = "$wantrc" ] && [ "$dels" = "$wantdel" ] && [ "$down" = "$wantdown" ] && { [ "$want" = - ] || printf '%s' "$out" | grep -q -- "$want"; }; then
    echo "PASS remove $s: exit $rc, $dels key delete(s), down $down"
  else
    echo "FAIL remove $s: exit $rc (want $wantrc), $dels delete(s) (want $wantdel), down $down (want $wantdown), want text [$want]"; fails=$((fails + 1))
  fi
  printf '%s\n' "$out" | sed 's/^/   /'
}
run_case orph1 0 1 yes "every part is gone"
run_case orph2 2 0 no "not provably this site"
run_case orph3 2 0 no "WFP_STATE"
run_case orph4 2 0 no "WFP_STATE"
run_case orph5 2 0 no "the provisioning core"
run_case orph6 2 0 no "is unknown"
run_case orph7 1 0 yes -
run_case orph8 2 0 no "WFP_STATE"
# mr1214: the lane token has no Hyperdrive Read (the list answers 403) and the site never made a config.
hd_status() { python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); d["hd_list_status"] = int(sys.argv[2]); json.dump(d, open(sys.argv[1], "w"))' "$T/state.json" "$1"; }
hd_status 403
run_case hdna 1 1 yes "not every part is gone"
KIND=b-dosql run_case hdnb 0 1 yes "every part is gone"
KIND=a run_case hdnc 1 1 yes "not every part is gone"
hd_status 500
KIND=b-dosql run_case hdnd 1 1 yes "not every part is gone"
echo "$fails failing case(s)"
exit $fails

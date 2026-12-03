#!/bin/bash
# pc1202 stage s2, PHASE 3 of 3: the TRUSTED JOB. Root, WITH the creds, started by the box only after: the untrusted phase exited 0,
# every pfjob process is dead (read back), build-done is marked, and /root/creds.env arrived. It fetches NOTHING from the network
# but the Cloudflare API, the two sites and Vultr-independent R2 state: no zip, no package, no clone.
# creds.env names (values never printed): CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID PC_LOG_TOKEN, and from the laptop prep PC_ADMIN_PASSWORD_A
#   (the kind a admin password, already installed there) and A_PREP_AT (the UTC time of the prep record). NO database name: this box never gets one.
# Outputs (BOX_OUTPUTS="out.tgz STOP.txt"): /root/out/ stays EMPTY until finalize ships the scanned copy. A failed step stops the job
# (set -e) and an empty out.tgz marks the box FAILED (box.py, M6).
# Order: stage check -> deploy both -> bindings read-back -> sample store b -> counts a and b -> identity install -> harness (kind a then
# b-dosql, each its own events window) -> finalize (sites removed, values masked, scan with control, tar scanned, extracted copy shipped).
# NOT RUN yet: the first real run is s2. Steps marked CHECK stop the job when the read-back does not hold.
set -euo pipefail
export HOME=/root
RT=/root; OUT=$RT/out; O=$RT/stage; PFD=$RT/pf; RAW=$RT/job.raw; HOMEJ=/home/pfjob/work
SS=/root/sample-store.sql.gz           # RT, not ROOT: deploy/wfp/lib.sh reassigns ROOT (#1656); lib.sh is sourced only in subshells here
APP=$PFD/spikes/b2-wordpress
mkdir -p "$OUT" "$O"; chmod 700 "$OUT" "$O"; : > "$RAW"; chmod 600 "$RAW"; : > "$RT/vals.extra"; chmod 600 "$RT/vals.extra"
exec >> "$RAW" 2>&1
log() { echo "$(date -u +%FT%TZ) $*"; }
addval() { printf '%s\n' "$1" >> "$RT/vals.extra"; }
SITE_A=pc1202a; SITE_B=pc1202b; ADDED=""   # pc1202a (made in s1, store loaded there) is NOT removed by this job: the lead removes it at item 7. ADDED lists only sites this job adds.
cd "$PFD"; C=tests/conformance; S=$PFD/$C
set -a; . "$RT/creds.env"; set +a
for v in "$CLOUDFLARE_API_TOKEN" "${PC_LOG_TOKEN:-}" "${PC_ADMIN_PASSWORD_A:-}"; do [ -z "$v" ] || addval "$v"; done
[ -n "${PC_ADMIN_PASSWORD_A:-}" ] || { log "creds.env has no PC_ADMIN_PASSWORD_A (the laptop prep makes it)"; exit 16; }
[[ ${A_PREP_AT:-} =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || { log "creds.env has no A_PREP_AT as a UTC time"; exit 17; }
A_LOAD_PATH="SQL client load in s1 from the laptop (#1478); laptop prep record $A_PREP_AT"   # every tier A row states how its store got there
cfapi() { curl -fsS -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1"; }
tid=$(cfapi tokens/verify | jq -r .result.id); [ -n "$tid" ] && [ "$tid" != null ] || { log "token verify FAILED"; exit 14; }
printf %s "$(cfapi tokens/verify)" | python3 -I "$S/token-expiry.py" --budget 28800 || [ $? != 4 ] || { log "token expires before the run can end"; exit 18; }
export AWS_ACCESS_KEY_ID=$tid AWS_SECRET_ACCESS_KEY; AWS_SECRET_ACCESS_KEY=$(printf %s "$CLOUDFLARE_API_TOKEN" | sha256sum | cut -d" " -f1); addval "$AWS_SECRET_ACCESS_KEY"
. deploy/wfp/reference.env; export ACCOUNT_ID WFP_STATE=r2
SUB=$(cfapi workers/subdomain | jq -r .result.subdomain); [ -n "$SUB" ] && [ "$SUB" != null ] || { log "no workers subdomain"; exit 15; }
tf_out() { ( . deploy/wfp/lib.sh && tfr site init -input=false >/dev/null && tfr site workspace select "$1" >/dev/null && tfr site output -raw "$2" ); }

# ---- finalize: the shape of tests/conformance/box-job.sh (RV-1629 lessons): remove the sites, mask by value, scan with a control, tar, scan the tar, ship the EXTRACTED copy
finalize() {
  local rc=$? s stop="" vf=$RT/vals.txt x="" n
  trap - EXIT; log "finalize start (job rc $rc)"
  for s in $SITE_A $ADDED; do for n in admin_password spike_token snapshot_token invoice_token wp_salt; do v=$(tf_out "$s" "$n" 2>/dev/null) || v=""; [ -z "$v" ] || addval "$v"; done; done
  for s in $ADDED; do ( . deploy/wfp/reference.env; export WFP_STATE=r2; timeout 900 deploy/wfp/site remove "$s" ) > "$O/remove-$s.log" 2>&1 || { log "SITE $s STILL UP"; stop="site $s still up (remove failed)"; rc=${rc:-21}; [ $rc != 0 ] || rc=21; }; done
  cp "$RAW" "$O/job.log"
  python3 -I "$S/scan.py" gather --out "$vf" --need CLOUDFLARE_API_TOKEN --env CLOUDFLARE_API_TOKEN,AWS_SECRET_ACCESS_KEY,PC_LOG_TOKEN,PC_ADMIN_PASSWORD_A --env-file "$RT/creds.env" --lines-file "$RT/vals.extra" > "$RT/gather.out" 2>&1 || stop="${stop:-could not gather the secret values}"
  [ -n "$stop" ] || { python3 -I "$S/redact.py" --values-file "$vf" --enforce "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"; }
  [ -n "$stop" ] || { python3 -I "$S/scan.py" check --values-file "$vf" "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed"; }
  [ -n "$stop" ] || { tar -czf "$RT/out.tgz.tmp" -C "$O" . || stop="tar failed"; }
  if [ -z "$stop" ]; then x=$(mktemp -d "$RT/tarcheck.XXXXXX"); tar -xzf "$RT/out.tgz.tmp" -C "$x" && python3 -I "$S/scan.py" scan --values-file "$vf" "$x" >> "$O/finalize.log" 2>&1 || stop="the scan of the tar contents failed"; fi
  if [ -n "$stop" ]; then find "$O" -mindepth 1 -delete; find "$OUT" -mindepth 1 -delete; rm -f "$RT/out.tgz.tmp"; [ -z "$x" ] || rm -rf "$x"; printf 'STOPPED: %s\n' "$stop" > "$OUT/STOP.txt"; exit $(( rc > 20 ? rc : 20 )); fi
  for f in "$x"/*; do [ -f "$f" ] && [ ! -L "$f" ] && mv "$f" "$OUT/"; done; rm -rf "$x"; find "$O" -mindepth 1 -delete
  mv "$RT/out.tgz.tmp" "$OUT/out.tgz"; log "finalize ok"; exit "$rc"
}
trap finalize EXIT

# ---- 1. the staged builds: DATA from the untrusted phase, checked, then extracted into the root-owned clone
# BEGIN tgzcheck
# tgz_check <tgz> <workdir> (B4): prints the refusal and returns its code, 0 when clean. The listing is written to a FILE, tar's own exit
# status is read, and the checks read the whole file with awk. NEVER `tar ... | grep -q` here: under pipefail a lister killed by the
# closed pipe turns a hit into status 141 and the refusal is skipped, and the untrusted phase chooses the length of the list.
tgz_check() {
  local tgz=$1 w=$2 L=$2/list.txt V=$2/listv.txt
  tar -tzf "$tgz" > "$L" 2> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed"; return 30; }
  tar -tvzf "$tgz" > "$V" 2>> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed (verbose)"; return 30; }
  [ -s "$L" ] || { echo "CHECK: build tarball is empty"; return 30; }
  if ! awk 'substr($0,1,1) !~ /^[-d]$/ { bad = 1 } END { exit bad }' "$V"; then
    echo "CHECK: build tarball holds a link or a special file: refused"
    # pc1202s2c: the refusal named no entry. Log at most 20 as DATA (the listing line, which carries a link's target; never followed), every
    # byte that is not printable replaced by ?, each line cut to 300 characters.
    LC_ALL=C awk 'substr($0,1,1) !~ /^[-d]$/ { n++; if (n <= 20) print "  entry: " substr($0,1,300) } END { if (n > 20) print "  ... and " n - 20 " more" }' "$V" | LC_ALL=C tr -c '[:print:]\n' '?'
    return 31
  fi
  awk '$0 ~ /^\// || $0 ~ /(^|\/)\.\.(\/|$)/ { bad = 1 } END { exit bad }' "$L" || { echo "CHECK: build tarball has an absolute or .. path: refused"; return 32; }
  awk '$0 !~ /^build\// { bad = 1 } END { exit bad }' "$L" || { echo "CHECK: build tarball has an entry outside build/: refused"; return 33; }
  return 0
}
# END tgzcheck
for t in a b; do
  [ -s "$HOMEJ/build-$t.tgz" ] || { log "CHECK: no build-$t.tgz"; exit 30; }
  cp "$HOMEJ/build-$t.tgz" "$RT/build-$t.tgz"   # root's own copy is what is checked and extracted (pfjob is dead and locked by now)
  w=$(mktemp -d "$RT/tgzchk.XXXXXX"); trc=0; tmsg=$(tgz_check "$RT/build-$t.tgz" "$w") || trc=$?; rm -rf "$w"
  [ "$trc" = 0 ] || { log "$tmsg ($t)"; exit "$trc"; }
done
read_id() { awk -v t="$1" '$1==t {print $2}' "$HOMEJ/build-ids.txt"; }
# BEGIN buildid
# A build id has the form of pc_lib.BUILD_ID_RE. The staged id is checked against it before it goes to terraform, to an R2 key (the rollback
# artifact) or to the harness (RV4-PACKS NIT). staged_id <a|b|b-dosql>: the recorded id of that tier, or return 72 when it is empty or malformed.
id_form_ok() { local re='^[0-9a-f]{12}(-dirty)?(-a)?(-e[0-9a-f]{8})?(-wpcli)?(-c[0-9a-f]{8})?(-wooprimed)?$'; [[ $1 =~ $re ]]; }
staged_id() { local t=${1%%-*} id; id=$(read_id "$t"); id_form_ok "$id" || return 72; printf '%s' "$id"; }
# END buildid
stage() {  # stage <a|b>: build/ of this tier into the trusted clone, no link, build id equals the recorded one
  rm -rf "$APP/build"; tar -xzf "$RT/build-$1.tgz" -C "$APP" --no-same-owner --no-same-permissions
  chown -R root:root "$APP/build"
  [ -z "$(find "$APP/build" -type l | head -1)" ] || { log "CHECK: a link in the staged build ($1)"; exit 34; }
  id_form_ok "$(read_id "$1")" || { log "CHECK: the recorded build id of $1 is not a build id: STOP"; exit 38; }
  [ "$(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js")" = "$(read_id "$1")" ] || { log "CHECK: staged build id differs from the recorded one ($1)"; exit 35; }
  log "staged build $1: $(read_id "$1")"
}

# ---- 2. deploy with BUILD=0, flags as the conformance throwaways, NO HTTP_ALLOW_HOSTS (the default of three hosts), no mail/AI/search/queue binding
TS="TURNSTILE_LOGIN=off TURNSTILE_LOSTPASSWORD=off TURNSTILE_SITEKEY=1x00000000000000000000AA TURNSTILE_SECRET=1x0000000000000000000000000000000AA"
deploy_site() {  # deploy_site <add|update> <site> <a|b> [extra env]
  local verb=$1 s=$2 t=$3; stage "$t"
  ( eval "export $TS"; export CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1 WOO_ACTIVE=1 BUILD=0
    if [ "$t" = a ]; then export KIND=a PLACEMENT=azure:westus2; fi
    if [ "$t" = a ]; then deploy/wfp/site update "$s"; else deploy/wfp/site add "$s"; fi ) > "$O/deploy-$s.log" 2>&1 || { log "deploy $s FAILED"; exit 40; }
  [ "$t" = a ] || ADDED="$ADDED $s"   # a site this job added is removed at finalize
  grep -q 'fetch.sh' "$O/deploy-$s.log" && { log "CHECK: a fetch.sh line after the creds arrived ($s)"; exit 41; } || true
}
deploy_site update "$SITE_A" a
deploy_site add "$SITE_B" b
KV_ID=$( . deploy/wfp/lib.sh && tfr shared init -input=false >/dev/null && tfr shared output -raw kv_namespace_id ); [ -n "$KV_ID" ] || { log "KV_ID unreadable"; exit 33; }
for s in $SITE_A $SITE_B; do
  ( NAMESPACE=wp-wfp KV_ID=$KV_ID python3 -I deploy/wfp/bindings.py "$s" ) > "$O/bindings-$s.json" 2> "$O/bindings-$s.err" || { log "bindings check FAILED ($s)"; exit 34; }
  if grep -aEq '"(browser|ai|queue|analytics_engine|vectorize) ' "$O/bindings-$s.json"; then log "a forbidden binding type is present ($s): STOP"; exit 35; fi
  cfapi "workers/dispatch/namespaces/wp-wfp/scripts/site-$s/bindings" | jq -r '[.. | objects | select(.name=="HTTP_ALLOW_HOSTS") | .text][0] // "absent (engine default)"' > "$O/http-allow-hosts-$s.txt"
  grep -q 'absent' "$O/http-allow-hosts-$s.txt" || { log "CHECK: HTTP_ALLOW_HOSTS is set on $s"; exit 36; }
  cfapi "workers/dispatch/namespaces/wp-wfp/scripts/site-$s/bindings" | jq -e '[.result[]? | select(.name=="MAIL_FROM")] | length == 0' >/dev/null || { log "CHECK: MAIL_FROM is set on $s"; exit 37; }
done
# the site was built with the pc1202 build id: read it back through the tier's one route (the harness does the same, token only there)
# ---- 3. the sample store on b-dosql (kind a was loaded in s1 from the laptop; it is read back in 3b, never imported, and the box holds no database credential)
( . tests/fixtures/sample-store.env; SAMPLE_STORE=$SS WFP_STATE=r2 tests/fixtures/load-sample-store.sh "$SITE_B" ) > "$O/sample-store-$SITE_B.log" 2>&1 || { log "CHECK: sample store did not load on $SITE_B: STOP"; echo "sample store: NOT loaded on $SITE_B" >> "$O/conditions.txt"; exit 50; }
echo "sample store: loaded on $SITE_B (2609 / 900 / 1 read back by the loader)" >> "$O/conditions.txt"
# ---- 3b. kind a: NO import here (409 on kind a, #1478) and NO database credential or route on this box. The store was loaded in s1 from the laptop; the
# laptop prep (pc1202-s2-a-prep.sh) read the orders, installed the versions table if missing and the admin password. This job only READS the Store API and /_ocversions status.
# BEGIN apre
ocv_complete() {  # the object-cache versions table is there, with exactly its 3 triggers, and the site calls it complete
  python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if d.get("ok") is True and d.get("table") and len(d.get("triggers") or []) == 3 and d.get("complete") is True else 1)' "$1" 2>/dev/null
}
a_pre() {  # a_pre: READ-ONLY on kind a. This box has no database credential and no route to it. Any mismatch returns non-zero BEFORE any plugin row.
  local url="https://wp-$SITE_A.$SUB.workers.dev" tok products st
  products=$(curl -s -o /dev/null -D - -m 120 "$url/?rest_route=/wc/store/v1/products&per_page=1&nocache=$RANDOM" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-wp-total"{print $2}') || products=""
  [ "$products" = 2609 ] || { log "CHECK: published products on $SITE_A (Store API) are '$products', not 2609: STOP"; return 51; }
  tok=$(tf_out "$SITE_A" spike_token); addval "$tok"
  st=$(curl -s -f -m 60 -K <(printf 'header = "x-spike-token: %s"\n' "$tok") "$url/_ocversions?op=status") || st='{}'
  ocv_complete "$st" || { log "CHECK: the versions table with its 3 triggers is not complete on $SITE_A (the laptop prep installs it; this job never does): STOP"; return 60; }
  echo "sample store: kind a read back here, not imported: 2609 products by the Store API, versions table complete with 3 triggers. Orders 900, the prefix and the identity were read and installed by the laptop prep at ${A_PREP_AT}. Load path: ${A_LOAD_PATH}" >> "$O/conditions.txt"
}
a_identity_files() {  # a_identity_files <site> <dir>: the env file and the run record from the password the LAPTOP installed (creds PC_ADMIN_PASSWORD_A); the record is built by pc_lib itself
  local s=$1 d=$2
  PC_A_PW=${PC_ADMIN_PASSWORD_A:-} python3 -I -c 'import json,os,sys
sys.path.insert(0, "tests/plugins"); import pc_lib as P
site, env, rec = sys.argv[1:4]; pw = os.environ["PC_A_PW"]
assert pw and not pw.startswith("-") and all(c.isalnum() or c in "_-" for c in pw)
for path, body in ((env, "PC_ADMIN_PASSWORD=%s\n" % pw), (rec, json.dumps({"site": site, "source": P.IDENTITY_SOURCE, "email": P.admin_identity(site)[1], "login_used": False}, sort_keys=True) + "\n")):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f: f.write(body)' "$s" "$d/env" "$d/rec"
}
tag_rows() {  # tag_rows <rows.jsonl> <text>: every row gets "load_path"; none, or a row that is not an object, fails
  python3 -I -c 'import json,sys
rows=[json.loads(l) for l in open(sys.argv[1]) if l.strip()]
assert rows and all(isinstance(r,dict) for r in rows)
for r in rows: r["load_path"]=sys.argv[2]
open(sys.argv[1]+".tmp","w").write("".join(json.dumps(r,sort_keys=True)+"\n" for r in rows))' "$1" "$2" && mv "$1.tmp" "$1"
}
# END apre
a_pre || { arc=$?; echo "sample store: kind a NOT intact" >> "$O/conditions.txt"; exit "$arc"; }

# ---- 4. the harness identity: a random admin password per site, put into WordPress's admin row (ID 1) in its native form, then ONE login by pc_run
install_identity() {  # install_identity <site> <a|b>: the password goes through a 600 file and stdin, never argv
  local s=$1 t=$2 d; d=$(mktemp -d "$RT/ident.XXXXXX"); chmod 700 "$d"
  if [ "$t" = a ]; then a_identity_files "$s" "$d" || { log "CHECK: identity files for $s"; exit 62; }; log "identity for $s: from the laptop prep, installed there"; IDENT_DIR=$d; return 0; fi
  python3 -I tests/plugins/pc_lib.py identity "$s" "$RT/vals.extra" "$d/env" "$d/rec" >/dev/null
  # shellcheck disable=SC1091
  . "$d/env"; printf %s "$PC_ADMIN_PASSWORD" > "$d/pw"; unset PC_ADMIN_PASSWORD
  php -r '$p = stream_get_contents(STDIN); echo "\$wp" . password_hash(base64_encode(hash_hmac("sha384", $p, "wp-sha384", true)), PASSWORD_BCRYPT);' < "$d/pw" > "$d/hash"
  local tok; tok=$(tf_out "$s" spike_token); addval "$tok"; local O_="https://wp-$s.$SUB.workers.dev" r
  python3 -I -c 'import json,sys; print(json.dumps({"sql": "UPDATE wp_users SET user_pass = ?, user_activation_key = ? WHERE ID = 1", "params": [open(sys.argv[1]).read(), ""]}))' "$d/hash" > "$d/q.ndjson"
  r=$(curl -s -m 120 -X POST -K <(printf 'header = "x-spike-token: %s"\n' "$tok") -H 'content-type: application/x-ndjson' --data-binary "@$d/q.ndjson" "$O_/_dbimport?append=1")
  case "$r" in *'"ok":true'*'"statements":1'*) log "identity installed on $s" ;; *) log "CHECK: identity install FAILED on $s"; exit 61 ;; esac
  rm -f "$d/pw" "$d/hash" "$d/q.ndjson" "$d/q.sql"; IDENT_DIR=$d
}

# ---- 5. the harness, per tier. The operator token goes to the tier's ONE route to read the build id, never in a plugin window (pc_run, tests in pc_test.py)
run_harness() {  # run_harness <site> <a|b-dosql>
  local s=$1 tier=$2 d host bid; host="wp-$s.$SUB.workers.dev"
  # B6: the harness is given the STAGED build id and stops (before any row) when the live site reports another one (pc_run, PC_BUILD_ID), for both tiers.
  bid=$(staged_id "$tier") || { log "CHECK: no valid staged build id for tier $tier: STOP"; return 72; }
  install_identity "$s" "$([ "$tier" = a ] && echo a || echo b)"; d=$IDENT_DIR
  ( . "$d/env"
    env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root PC_BASE="https://$host" PC_BUILD_ID="$bid" PC_ZONE="$SUB.workers.dev" PC_ADMIN_PASSWORD="$PC_ADMIN_PASSWORD" PC_OP_TOKEN="$(tf_out "$s" spike_token)" \
      PC_SECRET_VALUES_FILE="$RT/vals.extra" PC_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" PC_SERVICE="site-$s" PC_LOG_TOKEN="$PC_LOG_TOKEN" \
      python3 -I tests/plugins/pc_run.py --tier "$tier" --live --identity "$d/rec" --work "$RT/work-$s" --out "$O/rows-$s" ) > "$O/pc-run-$s.log" 2>&1
  local rx=$?; log "pc_run_${s}_exit:$rx"
  [ -f "$O/rows-$s/rows.jsonl" ] && cp "$O/rows-$s/rows.jsonl" "$O/rows-$s.jsonl"
  if [ "$tier" = a ]; then tag_rows "$O/rows-$s.jsonl" "$A_LOAD_PATH" || { log "CHECK: the kind a rows are not tagged with the load path"; [ "$rx" != 0 ] || rx=71; }; fi
  rm -rf "$O/rows-$s" "$d"
  return $rx
}
HX=0
run_harness "$SITE_A" a || HX=$?
run_harness "$SITE_B" b-dosql || { rb=$?; [ "$HX" -ge "$rb" ] || HX=$rb; }
echo "vantage: Vultr lax box; kind a placement azure:westus2 on Hyperdrive to the wpref database; sample store loaded on b (2609/900/1) and read back on a (loaded in s1 from the laptop, no import); conformance build flags; HTTP_ALLOW_HOSTS default; no mail/AI/search/queue binding; BUILD=0 deploys of a build made by pfjob" >> "$O/conditions.txt"
[ "$HX" = 0 ] || { log "harness exit $HX"; exit "$HX"; }
log "job end"

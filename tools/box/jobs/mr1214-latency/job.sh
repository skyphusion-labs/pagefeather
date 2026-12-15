#!/bin/bash
# mr1214 latency attribution (#2549), PHASE 3 of 3: the TRUSTED JOB. Root, WITH creds.env, started by the box only after the untrusted phase exited 0 and
# build-done is marked. MEASURE ONLY: no product change; the product under test is PF_SHA. One Cloudflare account (32ce15b8), names mr1214l- only.
#
# Operator step before create: replace __RUN__ (letters and digits, the window label, for example w1) and __CONFIGS__ (a space list from a-c20 a-c100 b; the
# same text as untrusted.sh) with sed, then read the file back. The job refuses anything else before any call.
# Also replace __INVOCATION_LOGS__ (0 or 1) and __LOGS_SETTLE_S__ (whole seconds, 0 to 300; 90 is the measured-safe default). 1 turns the invocation
# log on for the throwaway Workers: it is the only event that carries cpuTimeMs, so with 0 the cpu part of the attribution reads 0 ("cpu channel off"
# in notes.txt). With 1, Workers Logs of account 32ce15b8 hold the URL (query redacted), selected cf fields and request headers (client IP) of every
# request to those Workers for up to 7 days, and deleting a Worker does not delete them; the full answers stay in $RT (logs-*.jsonl, logs-probe-*.json),
# never in the shipped $O. After the last cell the logs are read once (settle wait, then a read of at most 300 s, both clipped so that the read ends 420 s
# after the last cell could start, leaving 480 s of the 900 s teardown margin); a read that fails is noted as NOT RUN and the rows are kept.
#   One window: CONFIGS="a-c20 a-c100 b", one box, one 6 h token (plan.json states why). Two windows also work: "a-c20 a-c100" and "b". Each ends with a teardown read back to zero.
#
# creds.env keys (a FIXED list per CONFIGS, checked before the file is read; a key not in the list, or a missing one, stops the job):
#   always:       CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
#   any a-*:      AZ_MYSQL_HOST HD_CA_CERT_ID   (the resident CA certificate id: a UUID with dashes, 36 characters, passed and compared unchanged)
#   a-c20:        C20_USER C20_PASSWORD C20_DATABASE
#   a-c100:       C100_USER C100_PASSWORD C100_DATABASE
# BOX_PUBLIC_KEYS (names, not secrets): CLOUDFLARE_ACCOUNT_ID AZ_MYSQL_HOST HD_CA_CERT_ID C20_USER C20_DATABASE C100_USER C100_DATABASE
#
# Names: the Workers are mr1214l-a20, mr1214l-a100 and mr1214l-b; the Hyperdrive configs mr1214l-hd20 and mr1214l-hd100; the standalone path adds
# pf-sa-<worker>-media (R2) and pf-sa-<worker>-oc (KV). Every create and delete goes through a name check (lat_cf.py: mr1214l-* and pf-sa-mr1214l-* only).
# The database host must be the exact sprint host (lat_cf.py SPRINT_HOST). The resident CA certificate is referenced by id and never changed.
#
# Outputs (BOX_OUTPUTS="out.tgz STOP.txt?"): /root/out stays EMPTY until finalize ships the redacted, scanned copy. Inside out.tgz: raw.jsonl, joined-*.jsonl,
# results-*.json and .md, windows.txt (UTC start and end of every cell, for the Azure metrics read), mysql-status-*.txt, errlog.jsonl, inventory-*.json,
# notes.txt (every cell not run and why), steps.txt, job.log, the step logs.
# NOT RUN yet: the first real run is the proof.
set -uo pipefail
export HOME=${BOX_ROOT:-/root}
RUN=__RUN__
CONFIGS="__CONFIGS__"
INVOCATION_LOGS=__INVOCATION_LOGS__
LOGS_SETTLE_S=__LOGS_SETTLE_S__
[[ $RUN =~ ^[a-z0-9]{1,8}$ ]] || { echo "RUN is not letters and digits (the operator replaces __RUN__)"; exit 9; }
[[ $INVOCATION_LOGS =~ ^[01]$ ]] || { echo "INVOCATION_LOGS is not 0 or 1 (the operator replaces __INVOCATION_LOGS__)"; exit 9; }
[[ $LOGS_SETTLE_S =~ ^[0-9]{1,3}$ ]] && [ "$LOGS_SETTLE_S" -le 300 ] || { echo "LOGS_SETTLE_S is not a whole number of seconds from 0 to 300 (the operator replaces __LOGS_SETTLE_S__)"; exit 9; }
for c in $CONFIGS; do case $c in a-c20|a-c100|b) ;; *) echo "CONFIGS holds a name that is not a-c20, a-c100 or b"; exit 9;; esac; done
[ -n "${CONFIGS// /}" ] || { echo "CONFIGS is empty"; exit 9; }
RT=${BOX_ROOT:-/root}; OUT=$RT/out; O=$RT/stage; PFD=$RT/pf; RAW=$RT/job.raw; HOMEJ=${BOX_PFJOB_WORK:-/home/pfjob/work}; ST=$RT/state   # BOX_ROOT and BOX_PFJOB_WORK: test hooks (tools/box/tests/mr1214-test.py)
LAT=$PFD/tools/box/jobs/mr1214-latency/lat_cf.py; ATT=$PFD/tests/load/attrib.py
mkdir -p "$OUT" "$O" "$ST"; chmod 700 "$OUT" "$O" "$ST"; : > "$RAW"; chmod 600 "$RAW"; : > "$RT/vals.extra"; chmod 600 "$RT/vals.extra"
exec >> "$RAW" 2>&1
log() { echo "$(date -u +%FT%TZ) $*"; }
epoch() { date -u +%s; }
addval() { [ -n "${1-}" ] || return 0; printf '%s\n' "$1" >> "$RT/vals.extra"; }
FAILED_STEP=""; STEPN=0; TORN_DOWN=0
: > "$O/notes.txt"; : > "$O/windows.txt"; : > "$O/steps.txt"
note() { echo "$*" >> "$O/notes.txt"; }
die() { FAILED_STEP="$1"; log "STOP: $1"; exit "${2:-22}"; }
step() {  # step <name> <command...>: output to its own file; a non-zero exit stops the job
  local name=$1 rc=0 t0; shift
  STEPN=$((STEPN + 1)); t0=$(epoch)
  "$@" > "$O/step-$(printf %02d "$STEPN")-$name.log" 2>&1 || rc=$?
  printf '%02d %s rc %s start %s end %s\n' "$STEPN" "$name" "$rc" "$t0" "$(epoch)" >> "$O/steps.txt"
  if [ "$rc" != 0 ]; then FAILED_STEP="$STEPN $name"; log "STEP $STEPN $name FAILED (rc $rc)"; exit 22; fi
  log "step $STEPN $name ok"
}
# soft: the same, but a failure is a note, never a stop (a measurement that could not be taken is data, not a failed job)
soft() { local name=$1 rc=0; shift; "$@" > "$O/soft-$name.log" 2>&1 || rc=$?; [ "$rc" = 0 ] || note "could not measure: $name (rc $rc)"; return 0; }
pfjob_file() { [ -f "$1" ] && [ "$(readlink -f -- "$1")" = "$1" ]; }
has() { case " $CONFIGS " in *" $1 "*) return 0;; *) return 1;; esac; }
has_a() { has a-c20 || has a-c100; }

# ---- the creds: key names first, then the file is sourced
creds_keys_ok() {
  local f=$1 want=$2 line k v n=0 seen=" "
  [ -r "$f" ] || { echo "creds.env cannot be read"; return 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1)); [ -n "$line" ] || continue
    [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || { echo "creds.env line $n is not KEY=value"; return 1; }
    k=${BASH_REMATCH[1]}; v=${BASH_REMATCH[2]}
    case " $want " in *" $k "*) ;; *) echo "creds.env line $n has a key that is not in the fixed list"; return 1 ;; esac
    case $seen in *" $k "*) echo "creds.env names the key $k twice"; return 1 ;; esac
    seen="$seen$k "
    [[ $v =~ ^[A-Za-z0-9_.:@+/=-]*$ ]] || { echo "creds.env: the value of $k has a character outside A-Za-z0-9_.:@+/=-"; return 1; }
  done < "$f"
  for k in $want; do case $seen in *" $k "*) ;; *) echo "creds.env lacks the key $k"; return 1 ;; esac; done
}
WANT="CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID"
has_a && WANT="$WANT AZ_MYSQL_HOST HD_CA_CERT_ID"
has a-c20 && WANT="$WANT C20_USER C20_PASSWORD C20_DATABASE"
has a-c100 && WANT="$WANT C100_USER C100_PASSWORD C100_DATABASE"

# ---- teardown and finalize
HDMADE=$RT/hd-made.txt; : > "$HDMADE"
SITES_MADE=$RT/sites-made.txt; : > "$SITES_MADE"
status_of() { curl -q -s -o /dev/null -w '%{http_code}' -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1"; }
teardown_site() {  # teardown_site <name> <kind a|wp>: worker remove, the media bucket of an A site, the Hyperdrive config; each read back
  local name=$1 kind=$2 rc=0 hid
  log "teardown $name"
  if [ "$kind" = wp ]; then node "$PFD/bin/pagefeather.mjs" worker remove "$name" --delete-data > "$O/teardown-$name.log" 2>&1 || rc=$?
  else node "$PFD/bin/pagefeather.mjs" worker remove "$name" >> "$O/teardown-$name.log" 2>&1 || rc=$?; fi
  if [ "$rc" != 0 ] || [ "$(status_of "workers/scripts/$name")" != 404 ]; then
    note "teardown $name: worker remove rc $rc; the owned-name fallback deletes the Worker"
    python3 -I "$LAT" worker-delete "$name" >> "$O/teardown-$name.log" 2>&1 || note "teardown $name: the Worker did not delete: remove it by name"
  fi
  if [ "$kind" = a ]; then
    python3 -I "$LAT" r2-delete "pf-sa-$name-media" >> "$O/teardown-$name.log" 2>&1 || note "teardown $name: the media bucket did not delete: remove it by name"
    while read -r hid hname; do
      case $hname in mr1214l-hd*) python3 -I "$LAT" hyperdrive-delete "$hid" --made-file "$HDMADE" >> "$O/teardown-$name.log" 2>&1 || note "teardown $name: Hyperdrive $hname did not delete" ;; esac
    done < "$HDMADE"
  fi
}
teardown_all() {
  [ "$TORN_DOWN" = 0 ] || return 0
  TORN_DOWN=1
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || return 0
  local n k
  while read -r n k; do [ -n "$n" ] && teardown_site "$n" "$k"; done < "$SITES_MADE"
  python3 -I "$LAT" inventory > "$O/inventory-end.json" 2> "$O/inventory-end.err"
  if python3 -I "$LAT" inventory-clean > /dev/null 2>&1; then echo "END: every mr1214l- name reads absent (lists read whole)" >> "$O/notes.txt"
  else echo "END: NOT CLEAN: see inventory-end.json; remove those names by hand" >> "$O/notes.txt"; echo "STOPPED: not clean at the end: see inventory-end.json" >> "$O/STOP.txt"; fi
}
finalize() {
  local rc=$? S=$PFD/tests/conformance stop="" vf=$RT/vals.txt x="" f
  local -a missed=()
  trap - EXIT
  set +e; set +o pipefail
  log "finalize start (job rc $rc)"
  teardown_all
  cp "$RT/findings-prep.txt" "$O/findings-prep.txt" 2> /dev/null || true
  cp "$RAW" "$O/job.log" || true
  [ "$rc" = 0 ] || printf 'STOPPED: job rc %s at step %s. Sites, Hyperdrive configs and database users may still exist: read inventory-end.json, remove by name.\n' "$rc" "${FAILED_STEP:-before the first step}" >> "$O/STOP.txt"
  python3 -I "$S/scan.py" gather --out "$vf" --need CLOUDFLARE_API_TOKEN --env CLOUDFLARE_API_TOKEN,C20_PASSWORD,C100_PASSWORD --env-file "$RT/creds.env" --lines-file "$RT/vals.extra" > "$RT/gather.out" 2>&1 || stop="could not gather the secret values"
  [ -n "$stop" ] || { python3 -I "$S/redact.py" --values-file "$vf" --enforce "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"; }
  [ -n "$stop" ] || { python3 -I "$S/scan.py" check --values-file "$vf" "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed"; }
  [ -n "$stop" ] || { tar -czf "$RT/out.tgz.tmp" -C "$O" . || stop="tar failed"; }
  if [ -z "$stop" ]; then x=$(mktemp -d "$RT/tarcheck.XXXXXX"); tar -xzf "$RT/out.tgz.tmp" -C "$x" && python3 -I "$S/scan.py" scan --values-file "$vf" "$x" >> "$O/finalize.log" 2>&1 || stop="the scan of the tar contents failed"; fi
  if [ -n "$stop" ]; then find "$O" -mindepth 1 -delete; find "$OUT" -mindepth 1 -delete; rm -f "$RT/out.tgz.tmp"; [ -z "$x" ] || rm -rf "$x"; printf 'STOPPED: %s\n' "$stop" > "$OUT/STOP.txt"; exit $(( rc > 20 ? rc : 20 )); fi
  for f in "$x"/*; do
    if [ -f "$f" ] && [ ! -L "$f" ] && ! mv "$f" "$OUT/"; then missed+=("${f##*/}"); fi
  done
  for f in "${missed[@]}"; do printf 'STOPPED: could not move %s into the output\n' "$f" >> "$OUT/STOP.txt"; done
  rm -rf "$x"; find "$O" -mindepth 1 -delete
  if ! mv "$RT/out.tgz.tmp" "$OUT/out.tgz"; then printf 'STOPPED: the final move of out.tgz failed\n' >> "$OUT/STOP.txt"; rm -f "$RT/out.tgz.tmp"; exit $(( rc > 20 ? rc : 20 )); fi
  log "finalize ok"; exit "$rc"
}
trap finalize EXIT

ckmsg=$(creds_keys_ok "$RT/creds.env" "$WANT") || { log "CHECK: $ckmsg: STOP"; printf 'STOPPED: %s\n' "$ckmsg" > "$O/STOP.txt"; exit 19; }
set -a; . "$RT/creds.env"; set +a
addval "$CLOUDFLARE_API_TOKEN"; addval "${C20_PASSWORD-}"; addval "${C100_PASSWORD-}"
export CLOUDFLARE_ACCOUNT_ID
unset ACCOUNT_ID
cd "$PFD" || die "no trusted clone" 22
case $CLOUDFLARE_ACCOUNT_ID in 32ce15b8*) ;; *) die "the account is not the Paid test account 32ce15b8 (a prefix check on the id)" 23 ;; esac
SPRINT_HOST=rc1212-mysql.mysql.database.azure.com
if has_a; then [ "$AZ_MYSQL_HOST" = "$SPRINT_HOST" ] || die "the database host is not the exact sprint host" 23; fi

# ---- the bundles: DATA from the untrusted phase, checked, then extracted into root's own directory
bundles_stage() {
  local w; w=$(mktemp -d "$RT/tgzchk.XXXXXX")
  pfjob_file "$HOMEJ/bundles.tgz" || { echo "CHECK: no bundles.tgz, or it is reached through a link"; return 30; }
  cp "$HOMEJ/bundles.tgz" "$RT/bundles.tgz"
  tar -tzf "$RT/bundles.tgz" > "$w/list.txt" 2> "$w/tar.err" || { echo "CHECK: tarball cannot be listed"; return 30; }
  tar -tvzf "$RT/bundles.tgz" > "$w/listv.txt" 2>> "$w/tar.err" || { echo "CHECK: tarball cannot be listed (verbose)"; return 30; }
  [ -s "$w/list.txt" ] || { echo "CHECK: tarball is empty"; return 30; }
  awk 'substr($0,1,1) !~ /^[-d]$/ { bad = 1 } END { exit bad }' "$w/listv.txt" || { echo "CHECK: a link or special file: refused"; return 31; }
  awk '$0 ~ /^\// || $0 ~ /(^|\/)\.\.(\/|$)/ { bad = 1 } END { exit bad }' "$w/list.txt" || { echo "CHECK: an absolute or .. path: refused"; return 32; }
  awk '$0 != "./" && $0 !~ /^\.\/bundle-(a|b)(\/|$)/ { bad = 1 } END { exit bad }' "$w/list.txt" || { echo "CHECK: an entry outside bundle-a/ and bundle-b/: refused"; return 33; }
  rm -rf "$w" "$RT/bundles"; mkdir -p "$RT/bundles"
  tar -xzf "$RT/bundles.tgz" -C "$RT/bundles" --no-same-owner --no-same-permissions || return 34
  has_a && { [ -f "$RT/bundles/bundle-a/modules/index-a-lean.js" ] || { echo "CHECK: no approach A main module"; return 35; }; }
  has b && { [ -f "$RT/bundles/bundle-b/modules/index.js" ] || { echo "CHECK: no b-dosql main module"; return 35; }; }
  echo "staged: $(ls "$RT/bundles" | tr '\n' ' ')"
}

# ---- before any write: the token life, and the account holds no mr1214l- name (a baseline of zero, or the run stops)
step token-check python3 -I "$LAT" token-check
step baseline python3 -I "$LAT" inventory-clean
cp "$O/step-"*"-baseline.log" "$O/inventory-start.json" 2> /dev/null || true
step bundles bundles_stage
SECONDS_LEFT=$(python3 -I -c 'import json,sys; print(json.loads(open(sys.argv[1]).read().splitlines()[0])["seconds_left"])' "$O/step-01-token-check.log") || die "token life unreadable" 22
DEADLINE=$(( $(epoch) + SECONDS_LEFT - 900 ))   # the job stops starting cells 15 min before the token ends: teardown needs it
log "token seconds left $SECONDS_LEFT; no cell starts after epoch $DEADLINE"

# ---- the cell matrix: class:clients:seconds:reps. Every class at 1 and 100 clients; guest-uncached also at 25 and 50 (the knee, errors began at 25).
CELLS="guest-cached:1:60:3 guest-cached:100:30:3 guest-uncached:1:90:3 guest-uncached:25:45:3 guest-uncached:50:45:3 guest-uncached:100:45:3 admin-page:1:90:3 admin-page:100:45:3 rest-write:1:60:3 rest-write:100:45:3 woo-admin:1:60:3 woo-admin:100:45:3"
COLD_IDLE_S=300
STATUS_NAMES="'Aborted_connects','Aborted_clients','Connection_errors_max_connections','Max_used_connections','Threads_connected','Slow_queries','Connections'"
CA_PEM=$RT/azure-ca.pem
node -e "import('$PFD/deploy/onboard/azure-ca.mjs').then(m=>process.stdout.write(m.AZURE_CA_PEM.trim()+'\n'))" > "$CA_PEM" 2> /dev/null || : > "$CA_PEM"

mysql_status() {  # mysql_status <tag> <label> <user> <pwvar> <db>: SHOW GLOBAL STATUS counters appended to a file. The password is in MYSQL_PWD for the one command, never argv.
  local tag=$1 label=$2 user=$3 pwvar=$4 db=$5
  # TM-MR1214 MUST 20 (e): before a connection is opened, the host must be the exact sprint host; anything else is refused and nothing connects
  [ "$AZ_MYSQL_HOST" = "$SPRINT_HOST" ] || { echo "REFUSED: the database host is not the exact sprint host" >> "$O/mysql-status-$tag.txt"; return 0; }
  command -v mysql > /dev/null || { echo "no mysql client on the box: could not measure" > "$O/mysql-status-$tag.txt"; return 0; }
  [ -s "$CA_PEM" ] || { echo "no CA file: could not measure" > "$O/mysql-status-$tag.txt"; return 0; }
  { echo "== $label $(date -u +%FT%TZ)"; MYSQL_PWD=${!pwvar} timeout 30 mysql --host="$AZ_MYSQL_HOST" --user="$user" --database="$db" --ssl-mode=VERIFY_IDENTITY --ssl-ca="$CA_PEM" --batch --skip-column-names -e "SHOW GLOBAL STATUS WHERE Variable_name IN ($STATUS_NAMES)" 2>&1; } >> "$O/mysql-status-$tag.txt"
  return 0
}

site_url() {  # the workers.dev address of an owned Worker: the account subdomain is read from the API
  local sub; sub=$(curl -q -fsS -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["result"]["subdomain"])') || return 1
  [[ $sub =~ ^[a-z0-9-]+$ ]] && echo "https://$1.$sub.workers.dev"
}

deploy_cfg() {  # deploy_cfg <cfg>: sets NAME KIND URL TOKF ADMF
  local cfg=$1 hid hn user pwvar db rc
  TOKF=$ST/$cfg.token; ADMF=$ST/$cfg.admin.json
  case $cfg in
    a-c20)  NAME=mr1214l-a20;  KIND=a;  hn=mr1214l-hd20;  user=$C20_USER;  pwvar=C20_PASSWORD;  db=$C20_DATABASE ;;
    a-c100) NAME=mr1214l-a100; KIND=a;  hn=mr1214l-hd100; user=$C100_USER; pwvar=C100_PASSWORD; db=$C100_DATABASE ;;
    b)      NAME=mr1214l-b;    KIND=wp ;;
  esac
  if [ "$KIND" = a ]; then
    hid=$(python3 -I "$LAT" hyperdrive-create "$hn" --host "$AZ_MYSQL_HOST" --port 3306 --database "$db" --user "$user" --password-env "$pwvar" --ca-id "$HD_CA_CERT_ID" --made-file "$HDMADE") || return 1
    echo "$NAME a" >> "$SITES_MADE"
    python3 -I "$LAT" hyperdrive-verify "$hid" --ca-id "$HD_CA_CERT_ID" --user "$user" --database "$db" || return 1
    A_BUNDLE_DIR=$RT/bundles/bundle-a/modules node "$PFD/bin/pagefeather.mjs" worker add --kind a "$NAME" --hyperdrive "$hid" --placement azure:eastus --token-file "$TOKF" --admin-file "$ADMF" || return 1
  else
    echo "$NAME wp" >> "$SITES_MADE"
    BDOSQL_BUNDLE_DIR=$RT/bundles/bundle-b/modules node "$PFD/bin/pagefeather.mjs" worker add --kind wp "$NAME" --token-file "$TOKF" --admin-file "$ADMF" || return 1
  fi
  [ -s "$TOKF" ] && [ -s "$ADMF" ] || { echo "no token file or admin file after worker add"; return 1; }
  addval "$(tr -d '\n' < "$TOKF")"
  addval "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["password"])' "$ADMF")"
  URL=$(site_url "$NAME"); [ -n "$URL" ] || { echo "no site URL for $NAME in worker list"; return 1; }
  echo "$URL"
}

in_window() { [ "$(epoch)" -lt "$DEADLINE" ]; }

fetch_logs() {  # fetch_logs <script> <from_s> <to_s> <file> <budget_s>: the Workers Logs of a window, appended, read within budget_s. Returns 1 on a failed read (no header fallback).
  local script=$1 from=$2 to=$3 f=$4 budget=$5
  python3 -I "$LAT" logs-query "$script" $(( (from - 30) * 1000 )) $(( (to + 60) * 1000 )) --probe --budget-s "$budget" >> "$f" 2> "$O/logs-call-$script.txt" || { cat "$O/logs-call-$script.txt"; return 1; }
}

sweep_join() {  # sweep_join <cfg> <raw> <logf> <from_s>: keep the rows, read the logs of the run once, join. A read that cannot be made is NOT RUN, never a lost row.
  local cfg=$1 raw=$2 logf=$3 from=$4 room settle budget
  cp "$raw" "$O/raw-$cfg.jsonl"   # the rows are shipped whatever the read does
  # the token ends at DEADLINE + 900: the read must end by DEADLINE + 420, so teardown keeps 480 s. settle and budget share the room.
  room=$(( DEADLINE + 420 - $(epoch) ))
  settle=$LOGS_SETTLE_S; [ "$settle" -gt $(( room / 3 )) ] && settle=$(( room / 3 )); [ "$settle" -lt 0 ] && settle=0
  budget=$(( room - settle )); [ "$budget" -gt 300 ] && budget=300
  if [ "$budget" -lt 20 ]; then
    note "NOT RUN: the join for $cfg (no time left before teardown for a log read: ${budget} s); the rows are in raw-$cfg.jsonl"
    cp "$raw" "$O/joined-$cfg.jsonl"; return 0
  fi
  sleep "$settle"
  if ! fetch_logs "$NAME" "$from" "$(epoch)" "$logf" "$budget"; then
    note "NOT RUN: the join for $cfg (the Workers Logs read failed; the call and status are in logs-call-$NAME.txt); the rows are in raw-$cfg.jsonl"
    cp "$raw" "$O/joined-$cfg.jsonl"; return 0
  fi
  python3 -I "$ATT" join --raw "$raw" --logs "$logf" --out "$O/joined-$cfg.jsonl" > "$O/join-$cfg.txt" 2>&1 || { note "NOT RUN: the join failed for $cfg; the rows are in raw-$cfg.jsonl"; cp "$raw" "$O/joined-$cfg.jsonl"; return 0; }
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if (d.get("join_rate") or 0) >= 0.95 and not d.get("truncated_windows") else 1)' "$O/join-$cfg.txt" || note "$cfg: join rate under 95 percent or a truncated log window: $(cat "$O/join-$cfg.txt")"
  python3 -I -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("cpu_joined") else 1)' "$O/join-$cfg.txt" || note "$cfg: cpu channel off (no row joined a cpuTimeMs): the cpu part reads 0"
  return 0
}

run_cfg() {  # run_cfg <cfg>
  local cfg=$1 cell cls users secs reps rep t0 t1 url
  local raw=$RT/raw-$cfg.jsonl logf=$RT/logs-$cfg.jsonl
  : > "$raw"; : > "$logf"
  step "deploy-$cfg" deploy_cfg "$cfg"
  url=$(tail -1 "$O/step-$(printf %02d "$STEPN")-deploy-$cfg.log")
  [[ $url =~ ^https://mr1214l-[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$ ]] || die "the site URL is not a mr1214l- workers.dev URL" 22
  python3 -I "$ATT" floor --site "$url" --cfg "$cfg" --raw "$raw" > /dev/null 2>&1 || note "floor probe failed for $cfg"
  # the instrument first: a token request must carry a timing source, else the cell would read as "unattributed" and look like a result
  local probe_id
  probe_id="a$(printf '%011x' $((RANDOM * RANDOM)))"
  curl -q -s -D "$O/probe-$cfg.hdr" -o /dev/null -K <(printf 'header = "x-spike-token: %s"\nheader = "x-perf-id: %s"\n' "$(tr -d '\n' < "$TOKF")" "$probe_id") "$url/?nocache=probe" || die "probe request failed for $cfg" 22
  if [ "$KIND" = a ]; then
    grep -qi '^x-php-ms:' "$O/probe-$cfg.hdr" || die "the token request carries no x-php-ms: the instrument cannot produce a reading" 24
    # INVOCATION_LOGS=1 also records the invocation event (client IP, URL with the query redacted): its cpuTimeMs is the Worker CPU channel
    step "obs-$cfg" python3 -I "$LAT" obs-on "$NAME" --invocation-logs "$INVOCATION_LOGS"
    local t_probe; t_probe=$(epoch)
    local tries=0 found=0
    while [ "$tries" -lt 12 ] && [ "$found" = 0 ]; do
      sleep 15; tries=$((tries + 1))
      curl -q -s -o /dev/null -K <(printf 'header = "x-spike-token: %s"\nheader = "x-perf-id: %s"\n' "$(tr -d '\n' < "$TOKF")" "$probe_id") "$url/?nocache=probe2" || true
      python3 -I "$LAT" logs-query "$NAME" $(( (t_probe - 60) * 1000 )) $(( ($(epoch) + 30) * 1000 )) --probe > "$RT/logs-probe-$cfg.json" 2> "$O/logs-probe-$cfg.err" || { cat "$O/logs-probe-$cfg.err" >> "$O/notes.txt"; die "the Workers Logs query failed (call and status in notes.txt); no header fallback" 25; }
      grep -q "$probe_id" "$RT/logs-probe-$cfg.json" && found=1
    done
    [ "$found" = 1 ] || die "the Workers Logs query answers but the perf line of the probe id never appeared in 180 s (the join cannot be made)" 25
    log "logs join probe ok for $cfg"
    # the probe answer holds request headers and client IPs when the invocation log is on: it stays in $RT, and only these two facts go to $O
    if grep -q '"cpuTimeMs"' "$RT/logs-probe-$cfg.json"; then log "the Worker CPU channel (cpuTimeMs) is present for $cfg"
    elif [ "$INVOCATION_LOGS" = 0 ]; then note "$cfg: cpu channel off (INVOCATION_LOGS=0): the cpu part reads 0"
    else note "$cfg: cpu channel off (INVOCATION_LOGS=1 but no cpuTimeMs in the probe window's events): the cpu part reads 0"; fi
  else
    grep -qi '^server-timing:' "$O/probe-$cfg.hdr" || die "the token request carries no server-timing: the instrument cannot produce a reading" 24
  fi
  # a woo-admin cell runs only when WooCommerce answers on the Store API
  local woo=0
  [ "$(curl -q -s -o /dev/null -w '%{http_code}' "$url/?rest_route=/wc/store/v1/products")" = 200 ] && woo=1
  # cold: after the idle gap, 20 requests, one client (n is small: its p95 is not stated)
  log "cold idle ${COLD_IDLE_S}s for $cfg"; sleep "$COLD_IDLE_S"
  local sweep_from; sweep_from=$(epoch)   # the logs of the whole run of this config are read once, from here, after the last cell
  t0=$(epoch)
  python3 -I "$ATT" cell --site "$url" --cfg "$cfg" --cls guest-uncached --users 1 --seconds 60 --max-requests 20 --rep 1 --phase cold --raw "$raw" --errlog "$O/errlog.jsonl" --token-file "$TOKF" >> "$O/windows.txt" 2>&1
  # warm-up (rep 0, not reported)
  python3 -I "$ATT" cell --site "$url" --cfg "$cfg" --cls guest-uncached --users 5 --seconds 90 --rep 0 --phase warm --raw "$raw" --errlog "$O/errlog.jsonl" --token-file "$TOKF" >> "$O/windows.txt" 2>&1
  for cell in $CELLS; do
    IFS=: read -r cls users secs reps <<< "$cell"
    if [ "$cls" = woo-admin ] && [ "$woo" = 0 ]; then note "$cfg $cls $users: not run (WooCommerce does not answer on the Store API of this site)"; continue; fi
    rep=1
    while [ "$rep" -le "$reps" ]; do
      if ! in_window || [ $(( $(epoch) + secs + 60 )) -ge "$DEADLINE" ]; then note "$cfg $cls $users clients rep $rep onward: NOT RUN (the window ended; resume point)"; break; fi
      [ "$KIND" = a ] && mysql_status "$cfg" "before $cls $users rep $rep" "$STAT_USER" "$STAT_PWVAR" "$STAT_DB"
      t0=$(epoch)
      python3 -I "$ATT" cell --site "$url" --cfg "$cfg" --cls "$cls" --users "$users" --seconds "$secs" --rep "$rep" --phase warm --raw "$raw" --errlog "$O/errlog.jsonl" --token-file "$TOKF" --admin-file "$ADMF" >> "$O/windows.txt" 2>&1
      [ "$KIND" = a ] && mysql_status "$cfg" "after $cls $users rep $rep" "$STAT_USER" "$STAT_PWVAR" "$STAT_DB"
      sleep 10; rep=$((rep + 1))
    done
  done
  python3 -I "$ATT" floor --site "$url" --cfg "$cfg" --raw "$raw" --rep 0 > /dev/null 2>&1 || true
  if [ "$KIND" = a ]; then
    # One read after the last cell: the cold and warm-up requests are in it, and the logs of the last seconds have had time to arrive.
    # (w4: a read after each cell, capped at 2000 events a query, joined 76 % of the requests; every log line it did return joined.)
    sweep_join "$cfg" "$raw" "$logf" "$sweep_from"
  else cp "$raw" "$O/raw-$cfg.jsonl"; cp "$raw" "$O/joined-$cfg.jsonl"; fi
  python3 -I "$ATT" report --joined "$O/joined-$cfg.jsonl" --out "$O/results-$cfg.json" || note "report failed for $cfg"
  # the cell finished: the site is torn down now, so a later failure cannot leave it
  teardown_site "$NAME" "$KIND"; grep -v "^$NAME " "$SITES_MADE" > "$SITES_MADE.new"; mv "$SITES_MADE.new" "$SITES_MADE"
}

for cfg in $CONFIGS; do
  case $cfg in a-c20) STAT_USER=$C20_USER; STAT_PWVAR=C20_PASSWORD; STAT_DB=$C20_DATABASE ;; a-c100) STAT_USER=$C100_USER; STAT_PWVAR=C100_PASSWORD; STAT_DB=$C100_DATABASE ;; *) STAT_USER=""; STAT_PWVAR=""; STAT_DB="" ;; esac
  run_cfg "$cfg"
done
log "all configs done"
exit 0

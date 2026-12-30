#!/bin/bash
# mr1214 latency attribution (#2549), PHASE 3 of 3: the TRUSTED JOB. Root, WITH creds.env, started by the box only after the untrusted phase exited 0 and
# build-done is marked. MEASURE ONLY: no product change; the product under test is PF_SHA. One Cloudflare account (32ce15b8), names mr1214l- only.
#
# BOX_PREBOX: required
# (the line above makes `box.py create` refuse this job without a fresh pre-box pass: tools/box/prebox.py, #2571; the name is read by box.py, keep it on its own line)
# Operator step before create: replace __RUN__ (letters and digits, the window label, for example w1) and __CONFIGS__ (a space list from a-c70 a-c100 b wa-c100; the
# same text as untrusted.sh) with sed, then read the file back. The job refuses anything else before any call.
# Also replace __INVOCATION_LOGS__ (0 or 1) and __LOGS_SETTLE_S__ (whole seconds, 0 to 300; 90 is the measured-safe default). 1 turns the invocation
# log on for the throwaway Workers: it is the only event that carries cpuTimeMs, so with 0 the cpu part of the attribution reads 0 ("cpu channel off"
# in notes.txt). With 1, Workers Logs of account 32ce15b8 hold the URL (query redacted), selected cf fields and request headers (client IP) of every
# request to those Workers for up to 7 days, and deleting a Worker does not delete them; the full answers stay in $RT (logs-*.jsonl, logs-probe-*.json),
# never in the shipped $O. After the last cell the logs are read once (settle wait, then a read of at most 300 s, both clipped so that the read ends 420 s
# after the last cell could start, leaving 480 s of the 900 s teardown margin); a read that fails is noted as NOT RUN and the rows are kept.
#   One window: CONFIGS="a-c70 a-c100 b wa-c100", one box, one 6 h token (plan.json states why). wa-c100 is the WfP kind a cell (below); it must be the LAST name
#   (a stop inside it then loses only that cell) and it needs the C100_ keys because it runs on the a-c100 database after a-c100 tore down. Each window ends with a
#   teardown read back to zero.
#   Expected run time of the four-cell window: about 1 h per cell (cold idle 300 s, warm-up 90 s, the matrix about 1980 s of load plus 360 s of pauses, the log probe up
#   to 180 s) so about 4 h, plus the WfP cell's stack and site (Terraform, two Wrangler uploads, the WordPress install: expected 10 to 15 minutes, NOT MEASURED) and
#   the teardown (a few minutes). That leaves about 1.5 h of the 6 h token; the job stops starting cells 15 minutes before the token ends.
#
# The token (minted by the lead) holds exactly 6 groups: Workers Scripts Write, Workers KV Storage Write, Workers R2 Storage Write, Hyperdrive Write,
# Workers Observability Read, Account: SSL and Certificates Read. The last one is read by a Hyperdrive create (it answers 403 2000 "SSL Read permission is
# required" without it); token-check reads the CA certificate by id and stops the job first with a clear line.
#
# creds.env keys (a FIXED list per CONFIGS, checked before the file is read; a key not in the list, or a missing one, stops the job):
#   always:       CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
#   any a-*, wa:  AZ_MYSQL_HOST HD_CA_CERT_ID   (the resident CA certificate id: a UUID with dashes, 36 characters, passed and compared unchanged)
#   a-c70:        C70_USER C70_PASSWORD C70_DATABASE
#   a-c100 or wa-c100: C100_USER C100_PASSWORD C100_DATABASE
# BOX_PUBLIC_KEYS (names, not secrets): CLOUDFLARE_ACCOUNT_ID AZ_MYSQL_HOST HD_CA_CERT_ID C70_USER C70_DATABASE C100_USER C100_DATABASE   (unchanged by wa-c100)
#
# Names: the Workers are mr1214l-a70, mr1214l-a100 and mr1214l-b; the Hyperdrive configs mr1214l-hd70, mr1214l-hd100 and mr1214l-hdwa; the standalone path adds
# pf-sa-<worker>-media (R2) and pf-sa-<worker>-oc (KV). The WfP kind a cell (config wa-c100, site mr1214l-wa) owns ONE stack, all from the grammar of TM-MR1214 MUST 4:
#   dispatch namespace mr1214l-wa-ns, outbound Worker mr1214l-wa-out, site map (KV) mr1214l-wa-sites, probe name wp-wfp-probe-mr1214l-wa (never made: the job does
#   not run up.sh), dispatcher wp-mr1214l-wa, user script site-mr1214l-wa (inside the namespace), media bucket wp-wfp-mr1214l-wa-media, object cache KV
#   wp-wfp-mr1214l-wa-oc, and the Hyperdrive config mr1214l-hdwa (made by lat_cf, ADOPTED by the site, so it is the same kind of config as a-c100's).
# The job sets NAMESPACE, WFP_OUTBOUND, WFP_SITEMAP_TITLE and WFP_PROBE itself, uses LOCAL Terraform state on the box (no state bucket), and REFUSES to run when any of them
# is a default (wp-wfp, wp-wfp-sites, wp-wfp-outbound, wp-probe), outside the grammar, or not distinct. It does not run up.sh or down.sh (they make and remove pf-purge-budget,
# wp-cacheprobe and wp-cacheprobe-direct, which have no prefix), sets no zone, no custom domain and no shared dispatcher (workers.dev only), and sets PURGE_BUDGET_BIND=0 so
# the site never binds the account purge budget (the standalone path does not either). Every create and delete goes through a name check (lat_cf.py, one grammar).
# The database host must be the exact sprint host (lat_cf.py SPRINT_HOST). The resident CA certificate is referenced by id and never changed.
#
# The WfP cell, in order: reset the C100 database to NO tables (the site user drops them: DROP right needed, else the job stops with a line), make and verify the
# Hyperdrive config, stage the approach A build from the untrusted phase, bring up the stack (Terraform shared root with local state, then the outbound Worker),
# KIND=a site add with ONBOARD_ENV (adopts the config), read the site token and admin password from the Terraform outputs, then the same probes and cells as a-c100.
# Logs: the user script is site-mr1214l-wa (the service name the product doctor reads for a namespace script); the dispatcher hop is part of what is measured.
#
# Outputs (BOX_OUTPUTS="out.tgz STOP.txt?"): /root/out stays EMPTY until finalize ships the redacted, scanned copy. Inside out.tgz: raw.jsonl, joined-*.jsonl,
# results-*.json and .md, rows-*.jsonl (one kept row per request, plain text so redact.py can scan it), windows.txt (UTC start and end of every cell, for the Azure metrics read), mysql-status-*.txt, errlog.jsonl, inventory-*.json,
# notes.txt (every cell not run and why), steps.txt, job.log, the step logs.
# FAIL FAST (#2571): a smoke cell of each class runs first and any client error stops the job at once (exit 26, STOP.txt, progress line "stopped"); a cell whose
# error share passes attrib.py ERROR_RATE_LIMIT in its first 3 minutes stops and the job goes on to the next cell; a cell that cannot run is NOT RUN with its
# reason in notes.txt; progress.json (cell, state, elapsed, requests, 5xx, aborts, client errors) is put to R2 every 60 s, so `box.py status` shows the run.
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
for c in $CONFIGS; do case $c in a-c70|a-c100|b|wa-c100) ;; *) echo "CONFIGS holds a name that is not a-c70, a-c100, b or wa-c100"; exit 9;; esac; done
[ -n "${CONFIGS// /}" ] || { echo "CONFIGS is empty"; exit 9; }
[ "$(printf '%s\n' $CONFIGS | sort | uniq -d | wc -l | tr -d ' ')" = 0 ] || { echo "CONFIGS names a config twice"; exit 9; }
case " $CONFIGS " in *" wa-c100 "*) [ "${CONFIGS##* }" = wa-c100 ] || { echo "wa-c100 must be the LAST name of CONFIGS (it runs on the a-c100 database after a-c100 tore down)"; exit 9; } ;; esac
RT=${BOX_ROOT:-/root}; OUT=$RT/out; O=$RT/stage; PFD=$RT/pf; RAW=$RT/job.raw; HOMEJ=${BOX_PFJOB_WORK:-/home/pfjob/work}; ST=$RT/state   # BOX_ROOT and BOX_PFJOB_WORK: test hooks (tools/box/tests/mr1214-test.py)
LAT=$PFD/tools/box/jobs/mr1214-latency/lat_cf.py; ATT=$PFD/tests/load/attrib.py
mkdir -p "$OUT" "$O" "$ST"; chmod 700 "$OUT" "$O" "$ST"; : > "$RAW"; chmod 600 "$RAW"; : > "$RT/vals.extra"; chmod 600 "$RT/vals.extra"
exec >> "$RAW" 2>&1
log() { echo "$(date -u +%FT%TZ) $*"; }
epoch() { date -u +%s; }
addval() { [ -n "${1-}" ] || return 0; printf '%s\n' "$1" >> "$RT/vals.extra"; }
FAILED_STEP=""; STEPN=0; TORN_DOWN=0
# ---- fail fast (#2571): a small progress line goes to R2 every BOX_PROGRESS_S (60) seconds, so a broken cell shows in its first minutes and not in out.tgz an hour later.
# The box's user-data makes $RT/progress.cfg (a curl -K file: the presigned PUT url of progress.json and the file to upload; root only, 0600). No cfg (a test, or a box
# made without it) makes the push a no-op. The client (attrib.py cell) rewrites progress.json every 5 s while a cell runs; progress_state writes it between cells.
# The line holds counts and fixed words only (cfg, cell, state, elapsed, requests, 5xx, aborts, client errors, a stop reason): never a url, a name of a person or a value.
PROG=$RT/progress.json; PROGCFG=$RT/progress.cfg; PROG_PID=""
progress_push() { [ -s "$PROG" ] && [ -f "$PROGCFG" ] || return 0; curl -q -fsS -m 15 -o /dev/null -K "$PROGCFG" >> "$RT/progress.put.log" 2>&1 || echo "$(date -u +%FT%TZ) progress put failed" >> "$RT/progress.put.log"; return 0; }
progress_state() {  # progress_state <cfg> <cell> <state> [stop reason]: write the line now and put it now
  python3 -I "$ATT" progress --out "$PROG" --cfg "$1" --cell "$2" --state "$3" ${4:+--stop "$4"} > /dev/null 2>&1 || true
  progress_push
}
progress_loop() { while :; do sleep "${BOX_PROGRESS_S:-60}"; python3 -I "$ATT" progress --out "$PROG" --refresh > /dev/null 2>&1 || true; progress_push; done; }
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
has_a() { has a-c70 || has a-c100 || has wa-c100; }   # a database host and the CA id are needed
has_plain_a() { has a-c70 || has a-c100; }           # the standalone approach A cells (bundle-a)
has_c100() { has a-c100 || has wa-c100; }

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
has a-c70 && WANT="$WANT C70_USER C70_PASSWORD C70_DATABASE"
has_c100 && WANT="$WANT C100_USER C100_PASSWORD C100_DATABASE"


# ---- the WfP kind a cell: the stack names are constants of this file. The BOX_WFPA_* hooks (for the tests) override them, and the same guard (wa_names_ok) judges whatever results
PLACEMENT_A=azure:eastus                      # the placement of every a-* and wa cell (the Azure server is in eastus)
WA_SITE=${BOX_WFPA_SITE:-mr1214l-wa}; WA_NS=${BOX_WFPA_NAMESPACE:-mr1214l-wa-ns}; WA_OUT=${BOX_WFPA_OUTBOUND:-mr1214l-wa-out}
WA_SITEMAP=${BOX_WFPA_SITEMAP:-mr1214l-wa-sites}; WA_PROBE=${BOX_WFPA_PROBE:-wp-wfp-probe-mr1214l-wa}; WA_HD=mr1214l-hdwa
wa_names_ok() {  # prints the refusal and returns 1; 0 only when every stack name is outside the defaults, inside the grammar and distinct
  local v d seen=" "
  for v in "$WA_SITE" "$WA_NS" "$WA_OUT" "$WA_SITEMAP" "$WA_PROBE"; do
    for d in wp-wfp wp-wfp-sites wp-wfp-outbound wp-dispatch wp-probe pf-purge-budget wp-on-cf-tfstate wp-cacheprobe wp-cacheprobe-direct; do
      [ "$v" != "$d" ] || { echo "the stack name [$v] is a default name: refused"; return 1; }
    done
    case $seen in *" $v "*) echo "the stack names are not distinct ([$v] twice): refused"; return 1 ;; esac
    seen="$seen$v "
  done
  [[ $WA_SITE =~ ^mr1214l-[a-z0-9-]{1,16}$ ]] || { echo "the site name is outside mr1214l-<x>: refused"; return 1; }
  [[ $WA_NS =~ ^mr1214l-[a-z0-9-]{1,40}$ ]] || { echo "NAMESPACE is outside mr1214l-<x>: refused"; return 1; }
  [[ $WA_OUT =~ ^mr1214l-[a-z0-9-]{1,40}$ ]] || { echo "WFP_OUTBOUND is outside mr1214l-<x>: refused"; return 1; }
  [[ $WA_SITEMAP =~ ^mr1214l-[a-z0-9-]{1,40}$ ]] || { echo "WFP_SITEMAP_TITLE is outside mr1214l-<x>: refused"; return 1; }
  [[ $WA_PROBE =~ ^wp-wfp-probe-mr1214l-[a-z0-9-]{1,20}$ ]] || { echo "WFP_PROBE is outside wp-wfp-probe-mr1214l-<x>: refused"; return 1; }
  # the one grammar function (lat_cf.py) judges every name the stack and the product make, the ones derived from the site name too
  python3 -I "$LAT" names-check "ns:$WA_NS" "worker:$WA_OUT" "kv:$WA_SITEMAP" "worker:$WA_PROBE" "worker:wp-$WA_SITE" "nsscript:site-$WA_SITE" \
    "bucket:wp-wfp-$WA_SITE-media" "kv:wp-wfp-$WA_SITE-oc" "hd:$WA_HD" || { echo "a stack name is outside the grammar (lat_cf.py names-check): refused"; return 1; }
}
wa_env() {  # in a SUBSHELL, before any lib.sh: the environment of the WfP stack is rebuilt from the constants. Nothing of the caller's WFP_*, TF_VAR_*, zone or default names survives.
  local v
  for v in $(compgen -e); do
    case $v in WFP_*|TF_VAR_*|SHARED_*|NAMESPACE|OUTBOUND|PLACEMENT|SITE_KIND|KIND|HYPERDRIVE_*|ONBOARD_ENV|MYSQL_*|BUILD|PURGE_*|ALLOW_*|ACCOUNT_ID|SAAS_*|SITES|CHECK|CACHE_PROBE|APP|C70_*|C100_*|AZ_MYSQL_*|HD_CA_*|DROP_SETTINGS|OBSERVABILITY|WOO_ACTIVE) unset "$v" ;; esac
  done
  export ACCOUNT_ID=$CLOUDFLARE_ACCOUNT_ID NAMESPACE=$WA_NS WFP_OUTBOUND=$WA_OUT WFP_SITEMAP_TITLE=$WA_SITEMAP WFP_PROBE=$WA_PROBE
}
wa_effective_check() {  # after lib.sh was sourced: the names lib.sh RESOLVED are the constants (a default that crept in shows here), and the state is local
  [ "$NAMESPACE" = "$WA_NS" ] && [ "$OUTBOUND" = "$WA_OUT" ] && [ "${TF_VAR_sitemap_title:-}" = "$WA_SITEMAP" ] && [ "$WFP_PROBE" = "$WA_PROBE" ] \
    && [ -z "${WFP_STATE:-}" ] && [ -z "${WFP_STATE_BUCKET:-}" ] && [ -z "$(compgen -e | grep -E '^(TF_VAR_saas|TF_VAR_zone|WFP_SAAS|WFP_SUBDOMAIN)')" ] && [ "${WFP_CUSTOM_DOMAIN:-0}" = 0 ] \
    && [ "$NAMESPACE" != wp-wfp ] && [ "$OUTBOUND" != wp-wfp-outbound ] || { echo "REFUSED: the stack names lib.sh resolved are not the constants of this job (or a state, zone or custom domain input is set)"; return 1; }
}

# ---- teardown and finalize
HDMADE=$RT/hd-made.txt; : > "$HDMADE"
SITES_MADE=$RT/sites-made.txt; : > "$SITES_MADE"
status_of() { curl -q -s -o /dev/null -w '%{http_code}' -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1"; }
teardown_site() {  # teardown_site <name> <kind a|wp>: worker remove, the media bucket of an A site, the Hyperdrive config; each read back
  local name=$1 kind=$2 rc=0 hid
  log "teardown $name"
  if [ "$kind" = wa ]; then teardown_wa "$name"; return 0; fi
  if [ "$kind" = wp ]; then node "$PFD/bin/pagefeather.mjs" worker remove "$name" --delete-data --confirm "$name" > "$O/teardown-$name.log" 2>&1 || rc=$?
  else node "$PFD/bin/pagefeather.mjs" worker remove "$name" >> "$O/teardown-$name.log" 2>&1 || rc=$?; fi
  if [ "$rc" != 0 ] || [ "$(status_of "workers/scripts/$name")" != 404 ]; then
    note "teardown $name: worker remove rc $rc; the owned-name fallback deletes the Worker"
    python3 -I "$LAT" worker-delete "$name" >> "$O/teardown-$name.log" 2>&1 || note "teardown $name: the Worker did not delete: remove it by name"
  fi
  if [ "$kind" = a ] || [ "$kind" = wp ]; then   # D4: the standalone add makes the bucket AND the object cache KV before the upload; no marked Worker may be left to find them by
    python3 -I "$LAT" r2-delete "pf-sa-$name-media" >> "$O/teardown-$name.log" 2>&1 || note "teardown $name: the media bucket did not delete: remove it by name"
    python3 -I "$LAT" kv-delete "pf-sa-$name-oc" >> "$O/teardown-$name.log" 2>&1 || note "teardown $name: the object cache KV did not delete: remove it by name"
  fi
  if [ "$kind" = a ]; then
    while read -r hid hname; do
      case $hname in mr1214l-hd*) python3 -I "$LAT" hyperdrive-delete "$hid" --made-file "$HDMADE" >> "$O/teardown-$name.log" 2>&1 || note "teardown $name: Hyperdrive $hname did not delete" ;; esac
    done < "$HDMADE"
  fi
}
wa_tf_out() {  # wa_tf_out <output name>: one terraform output of the WfP site workspace, on stdout (a secret goes to a file or a pipe, never argv)
  ( cd "$PFD/deploy/wfp/terraform/site" && TF_WORKSPACE=$WA_SITE terraform output -raw "$1" ) < /dev/null
}
wa_collect_secrets() {  # best effort, BEFORE the redaction: every secret value of the WfP site is added to the mask list, even from a failed add
  local o v
  for o in admin_password spike_token snapshot_token invoice_token wp_salt; do v=$(wa_tf_out "$o" 2> /dev/null) && addval "$v"; done
  return 0
}
wa_site_remove() (
  wa_env; cd "$PFD" || exit 1
  pg_guard_wfp || exit 23   # D2: before the write, in this subshell
  PURGE_BUDGET_BIND=0 ./deploy/wfp/site remove "$WA_SITE" < /dev/null
)
wa_stack_down() (
  wa_env; cd "$PFD" || exit 1
  . deploy/wfp/lib.sh; need_account; saas_inputs down || exit 2
  wa_effective_check || exit 23
  pg_guard_wfp || exit 23   # D2 (TM-FI1211-34): the harness guard, in this subshell and its environment, before the first write
  tfr_init shared -input=false > /dev/null || { echo "terraform init of the shared root failed"; exit 1; }
  shared_namespace_check || exit 2
  log "outbound Worker $OUTBOUND"
  (cd "$ROOT/deploy" && "$ROOT/deploy/wr" delete --name "$OUTBOUND" --force) > /dev/null 2>&1 < /dev/null || true
  gone "outbound Worker" "/workers/scripts/$OUTBOUND"
  log "shared: the site map and namespace $NAMESPACE"
  shared_destroy < /dev/null || exit 1
  gone "namespace $NAMESPACE" "/workers/dispatch/namespaces/$NAMESPACE"
)
teardown_wa() {  # the product remove first, then EVERY owned name by name (each idempotent, each checked by the one grammar), then the stack
  local name=$1 lg="$O/teardown-$1.log" rc=0 hid hname
  wa_collect_secrets
  wa_site_remove >> "$lg" 2>&1 || { rc=$?; note "teardown $name: the product site remove ended rc $rc; the by-name fallback follows"; }
  python3 -I "$LAT" worker-delete "wp-$name" >> "$lg" 2>&1 < /dev/null || note "teardown $name: the dispatcher wp-$name did not delete: remove it by name"
  python3 -I "$LAT" worker-delete "site-$name" --namespace "$WA_NS" >> "$lg" 2>&1 < /dev/null || note "teardown $name: the user script site-$name did not delete: remove it by name"
  python3 -I "$LAT" kv-delete "wp-wfp-$name-oc" >> "$lg" 2>&1 < /dev/null || note "teardown $name: the object cache KV did not delete: remove it by name"
  python3 -I "$LAT" r2-delete "wp-wfp-$name-media" >> "$lg" 2>&1 < /dev/null || note "teardown $name: the media bucket did not delete: remove it by name"
  while read -r hid hname; do
    case $hname in mr1214l-hd*) python3 -I "$LAT" hyperdrive-delete "$hid" --made-file "$HDMADE" >> "$lg" 2>&1 < /dev/null || note "teardown $name: Hyperdrive $hname did not delete" ;; esac
  done < "$HDMADE"
  wa_stack_down >> "$lg" 2>&1 || note "teardown $name: the stack removal ended non-zero; the by-name fallback follows"
  python3 -I "$LAT" worker-delete "$WA_OUT" >> "$lg" 2>&1 < /dev/null || note "teardown $name: the outbound Worker did not delete: remove it by name"
  python3 -I "$LAT" kv-delete "$WA_SITEMAP" >> "$lg" 2>&1 < /dev/null || note "teardown $name: the site map did not delete: remove it by name"
  python3 -I "$LAT" namespace-delete "$WA_NS" >> "$lg" 2>&1 < /dev/null || note "teardown $name: the dispatch namespace did not delete: remove it by name"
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
  local rc=$? S=$PFD/tests/conformance stop="" vf=$RT/vals.txt x="" f gwhy=""
  local -a missed=()
  trap - EXIT
  set +e; set +o pipefail
  log "finalize start (job rc $rc)"
  [ -z "$PROG_PID" ] || kill "$PROG_PID" 2> /dev/null
  if [ "$rc" = 0 ]; then progress_state - job "done"; else progress_state - job stopped "job rc $rc at step ${FAILED_STEP:-before the first step}"; fi
  teardown_all
  cp "$RT/findings-prep.txt" "$O/findings-prep.txt" 2> /dev/null || true
  cp "$RAW" "$O/job.log" || true
  [ "$rc" = 0 ] || printf 'STOPPED: job rc %s at step %s. Sites, Hyperdrive configs and database users may still exist: read inventory-end.json, remove by name.\n' "$rc" "${FAILED_STEP:-before the first step}" >> "$O/STOP.txt"
  python3 -I "$S/scan.py" gather --out "$vf" --need CLOUDFLARE_API_TOKEN --env CLOUDFLARE_API_TOKEN,C70_PASSWORD,C100_PASSWORD --env-file "$RT/creds.env" --lines-file "$RT/vals.extra" > "$RT/gather.out" 2>&1 || stop="could not gather the secret values"
  [ -n "$stop" ] || { python3 -I "$S/redact.py" --values-file "$vf" --enforce "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"; }
  [ -n "$stop" ] || { python3 -I "$S/scan.py" check --values-file "$vf" "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed"; }
  [ -n "$stop" ] || { tar -czf "$RT/out.tgz.tmp" -C "$O" . || stop="tar failed"; }
  if [ -z "$stop" ]; then x=$(mktemp -d "$RT/tarcheck.XXXXXX"); tar -xzf "$RT/out.tgz.tmp" -C "$x" && python3 -I "$S/scan.py" scan --values-file "$vf" "$x" >> "$O/finalize.log" 2>&1 || stop="the scan of the tar contents failed"; fi
  # the wipe keeps the reason: the finalize step that failed, the job rc and step, and scan.py's own last line (key names and counts, never a value; plain characters only)
  gwhy=; [ ! -s "$RT/gather.out" ] || gwhy="; scan.py said: $(tail -n 1 "$RT/gather.out" | tr -cd 'A-Za-z0-9 _.,:()=/-' | head -c 200)"
  if [ -n "$stop" ]; then find "$O" -mindepth 1 -delete; find "$OUT" -mindepth 1 -delete; rm -f "$RT/out.tgz.tmp"; [ -z "$x" ] || rm -rf "$x"; printf 'STOPPED: %s (job rc %s at step %s%s)\n' "$stop" "$rc" "${FAILED_STEP:-before the first step}" "$gwhy" > "$OUT/STOP.txt"; exit $(( rc > 20 ? rc : 20 )); fi
  for f in "$x"/*; do
    if [ -f "$f" ] && [ ! -L "$f" ] && ! mv "$f" "$OUT/"; then missed+=("${f##*/}"); fi
  done
  for f in "${missed[@]}"; do printf 'STOPPED: could not move %s into the output\n' "$f" >> "$OUT/STOP.txt"; done
  rm -rf "$x"; find "$O" -mindepth 1 -delete
  if ! mv "$RT/out.tgz.tmp" "$OUT/out.tgz"; then printf 'STOPPED: the final move of out.tgz failed\n' >> "$OUT/STOP.txt"; rm -f "$RT/out.tgz.tmp"; exit $(( rc > 20 ? rc : 20 )); fi
  log "finalize ok"; exit "$rc"
}
# The creds key check runs BEFORE the finalize trap (#2571, box w5). It needs nothing staged and no token in the environment, and a stop here must keep its real reason:
# before this move the finalize ran first, its `scan.py gather --need CLOUDFLARE_API_TOKEN` found no token in the environment (creds.env was never sourced), wiped the stage and
# wrote only "could not gather the secret values". Now the line goes straight to $OUT/STOP.txt (the box ships it), the progress line says stopped, and the job exits 19.
ckmsg=$(creds_keys_ok "$RT/creds.env" "$WANT") || { log "CHECK: $ckmsg: STOP"; printf 'STOPPED: creds.env: %s\n' "$ckmsg" > "$OUT/STOP.txt"; progress_state - job stopped "creds.env: $ckmsg"; exit 19; }
trap finalize EXIT
progress_state - job starting
progress_loop &
PROG_PID=$!

set -a; . "$RT/creds.env"; set +a
addval "$CLOUDFLARE_API_TOKEN"; addval "${C70_PASSWORD-}"; addval "${C100_PASSWORD-}"
export CLOUDFLARE_ACCOUNT_ID
unset ACCOUNT_ID
cd "$PFD" || die "no trusted clone" 22
# #5200: the finalize gather refuses a secret with a character outside A-Za-z0-9_-. ; the same check here, before any step. It needs the clone. The trap is
# taken off first: finalize would refuse the same value again and write its own reason over this one.
vmsg=$(python3 -I "$PFD/tests/conformance/scan.py" vet --env-file "$RT/creds.env" 2>&1) || { trap - EXIT; kill "$PROG_PID" 2> /dev/null; vmsg=${vmsg##*$'\n'}; log "CHECK: $vmsg: STOP"; printf 'STOPPED: %s\n' "$vmsg" > "$OUT/STOP.txt"; progress_state - job stopped "$vmsg"; exit 19; }
case $CLOUDFLARE_ACCOUNT_ID in 32ce15b8*) ;; *) die "the account is not the Paid test account 32ce15b8 (a prefix check on the id)" 23 ;; esac
# D2 (TM-FI1211-34): the ONE harness guard of the repo (tests/prod-guard.sh): production's account and site map are refused by id, before the first write
# shellcheck source=../../../../tests/prod-guard.sh
. "$PFD/tests/prod-guard.sh" || die "the harness guard file is missing from the trusted clone" 23
pg_check_account "$CLOUDFLARE_ACCOUNT_ID" || die "the harness guard refused the account" 23
SPRINT_HOST=rc1212-mysql.mysql.database.azure.com
if has_a; then [ "$AZ_MYSQL_HOST" = "$SPRINT_HOST" ] || die "the database host is not the exact sprint host" 23; fi
# TM-MR1214 MUST 17 (F2): the C100 login and database are THIS lane's (mr1214l...), checked before the first SQL: the reset drops every table of C100_DATABASE
if has_c100; then
  [[ $C100_USER =~ ^mr1214l[a-z0-9_]*$ ]] && [[ $C100_DATABASE =~ ^mr1214l[a-z0-9_]*$ ]] || die "C100_USER and C100_DATABASE must match mr1214l[a-z0-9_]* (a database of another lane is never reset)" 23
fi
if has a-c70; then
  [[ $C70_USER =~ ^mr1214l[a-z0-9_]*$ ]] && [[ $C70_DATABASE =~ ^mr1214l[a-z0-9_]*$ ]] || die "C70_USER and C70_DATABASE must match mr1214l[a-z0-9_]* (a database of another lane is never reset)" 23
fi
if has wa-c100; then
  wamsg=$(wa_names_ok) || { log "CHECK: $wamsg: STOP"; printf 'STOPPED: %s\n' "$wamsg" > "$O/STOP.txt"; exit 23; }
fi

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
  awk '$0 != "./" && $0 !~ /^\.\/bundle-(a|b|wa)(\/|$)/ { bad = 1 } END { exit bad }' "$w/list.txt" || { echo "CHECK: an entry outside bundle-a/, bundle-b/ and bundle-wa/: refused"; return 33; }
  rm -rf "$w" "$RT/bundles"; mkdir -p "$RT/bundles"
  tar -xzf "$RT/bundles.tgz" -C "$RT/bundles" --no-same-owner --no-same-permissions || return 34
  has_plain_a && { [ -f "$RT/bundles/bundle-a/modules/index-a-lean.js" ] || { echo "CHECK: no approach A main module"; return 35; }; }
  has wa-c100 && { [ -f "$RT/bundles/bundle-wa/build/build-id.js" ] || { echo "CHECK: no approach A build for the WfP cell (bundle-wa/build/build-id.js)"; return 35; }; }
  has b && { [ -f "$RT/bundles/bundle-b/modules/index.js" ] || { echo "CHECK: no b-dosql main module"; return 35; }; }
  echo "staged: $(ls "$RT/bundles" | tr '\n' ' ')"
}

# ---- before any write: the token life, and the account holds no mr1214l- name (a baseline of zero, or the run stops)
TCARGS=(); has_a && TCARGS+=(--ca-id "$HD_CA_CERT_ID"); has wa-c100 && TCARGS+=(--wfp)
step token-check python3 -I "$LAT" token-check ${TCARGS[@]+"${TCARGS[@]}"}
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

mysql_sql() {  # mysql_sql <user> <pwvar> <db>: SQL on stdin, rows on stdout (tab separated, no header). The password is in MYSQL_PWD for the one command, never argv.
  local user=$1 pwvar=$2 db=$3
  # TM-MR1214 MUST 20 (e): the host must be the exact sprint host before a connection is opened
  [ "$AZ_MYSQL_HOST" = "$SPRINT_HOST" ] || { echo "REFUSED: the database host is not the exact sprint host" >&2; return 1; }
  command -v mysql > /dev/null && [ -s "$CA_PEM" ] || { echo "no mysql client or no CA file on the box" >&2; return 1; }
  MYSQL_PWD=${!pwvar} timeout 120 mysql --host="$AZ_MYSQL_HOST" --user="$user" --database="$db" --ssl-mode=VERIFY_IDENTITY --ssl-ca="$CA_PEM" --batch --skip-column-names
}
# reset_schema <user> <pwvar> <db>: the database holds no table before a site is added, for EVERY a cell (#2571: box w4 lost its admin and rest-write cells because a-c70 and
# a-c100 still held WordPress from w3, so `worker add --kind a` kept the old admin password and the admin file's password was wrong). Drops every table with the site user, reads back zero.
reset_schema() {
  local user=$1 pwvar=$2 db=$3 t n tables
  [[ $db =~ ^[A-Za-z0-9_]{1,64}$ ]] || { echo "the database name is not plain"; return 1; }
  [[ $db =~ ^mr1214l[a-z0-9_]*$ ]] && [[ $user =~ ^mr1214l[a-z0-9_]*$ ]] || { echo "the database or the login is not this lane's (mr1214l...): refused"; return 1; }
  tables=$(printf "SELECT table_name FROM information_schema.tables WHERE table_schema='%s'\n" "$db" | mysql_sql "$user" "$pwvar" "$db") || { echo "could not list the tables of the database"; return 1; }
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    [[ $t =~ ^[A-Za-z0-9_]{1,64}$ ]] || { echo "a table name is not plain: refused"; return 1; }
  done <<< "$tables"
  if [ -n "$tables" ]; then
    { echo "SET FOREIGN_KEY_CHECKS=0;"; while IFS= read -r t; do [ -z "$t" ] || printf 'DROP TABLE IF EXISTS `%s`;\n' "$t"; done <<< "$tables"; } | mysql_sql "$user" "$pwvar" "$db" \
      || { echo "the DROP failed: the site user needs the DROP right on its own database (the lead drops the tables by hand, or grants it)"; return 1; }
  fi
  n=$(printf "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='%s'\n" "$db" | mysql_sql "$user" "$pwvar" "$db") || return 1
  echo "tables before: $(printf '%s\n' "$tables" | grep -c . || true); tables after: $n"
  [ "$n" = 0 ] || { echo "the database still holds objects (a view or a table): the lead cleans it by hand"; return 1; }
}
wa_reset_schema() { reset_schema "$C100_USER" C100_PASSWORD "$C100_DATABASE"; }   # the WfP cell (the C100 database)
wa_stage_build() {  # the approach A build of the untrusted phase (DATA, already checked) becomes the build of root's own clone
  [ -f "$RT/bundles/bundle-wa/build/build-id.js" ] || { echo "no staged build"; return 1; }
  rm -rf "$PFD/runtime/build" && cp -R "$RT/bundles/bundle-wa/build" "$PFD/runtime/build" || return 1
  echo "staged build $(sed -n 's/export default "\(.*\)";/\1/p' "$PFD/runtime/build/build-id.js")"
}
wa_stack_up() (
  wa_env; cd "$PFD" || exit 1
  . deploy/wfp/lib.sh; need_account; saas_inputs up || exit 2
  wa_effective_check || exit 23
  pg_guard_wfp --creating || exit 23   # D2: the stack is made here, so a shared state that holds nothing passes; production's site map never does
  mkdir -p "$GEN"
  tfr_init shared -input=false > /dev/null || { echo "terraform init of the shared root failed"; exit 1; }
  log "shared: namespace $NAMESPACE and the site map $WFP_SITEMAP_TITLE (local state)"
  shared_apply "$NAMESPACE" || exit 1
  KV_ID=$(tfr shared output -raw kv_namespace_id) || exit 1
  log "outbound Worker $OUTBOUND"
  render_outbound > "$GEN/outbound.toml"
  wrangler_deploy "$GEN" "$RT/outbound.log" --config outbound.toml || { tail -20 "$RT/outbound.log"; exit 1; }
  echo "stack up: namespace $NAMESPACE, site map id ${KV_ID:0:8}..., outbound $OUTBOUND"
)
wa_site_add() (  # the product's own add: KIND=a, the Hyperdrive config adopted from the onboard file, build from the staged directory (BUILD=0), logs on
  wa_env; cd "$PFD" || exit 1
  pg_guard_wfp || exit 23   # D2
  env BUILD=0 KIND=a WOO_ACTIVE=1 OBSERVABILITY=1 PURGE_BUDGET_BIND=0 PLACEMENT="$PLACEMENT_A" ONBOARD_ENV="$ST/wa.onboard.env" ./deploy/wfp/site add "$WA_SITE" < /dev/null
)
wa_write_secret_files() {  # the site token and the admin login, from the Terraform outputs of the site workspace, to mode 600 files; every value is also added to the mask list
  local o v
  ( umask 077; wa_tf_out spike_token > "$TOKF" ) || return 1
  ( umask 077; wa_tf_out admin_password | python3 -I -c 'import json,sys; print(json.dumps({"user": "admin", "password": sys.stdin.read().strip()}))' > "$ADMF" ) || return 1
  for o in admin_password spike_token snapshot_token invoice_token wp_salt; do v=$(wa_tf_out "$o" 2> /dev/null) && addval "$v"; done
  [ -s "$TOKF" ] && [ -s "$ADMF" ]
}
HD_ORIGIN_LIMIT=60   # Hyperdrive origin_connection_limit of every config (site cap 70 = 60 + headroom 10, pagefeather#2597); sent at create and read back at verify
deploy_cfg() {  # deploy_cfg <cfg>: sets NAME KIND URL TOKF ADMF
  local cfg=$1 hid hn user pwvar db rc
  TOKF=$ST/$cfg.token; ADMF=$ST/$cfg.admin.json
  case $cfg in
    a-c70)  NAME=mr1214l-a70;  KIND=a;  hn=mr1214l-hd70;  user=$C70_USER;  pwvar=C70_PASSWORD;  db=$C70_DATABASE ;;
    a-c100) NAME=mr1214l-a100; KIND=a;  hn=mr1214l-hd100; user=$C100_USER; pwvar=C100_PASSWORD; db=$C100_DATABASE ;;
    b)      NAME=mr1214l-b;    KIND=wp ;;
    wa-c100) NAME=$WA_SITE;    KIND=wa; hn=$WA_HD;       user=$C100_USER; pwvar=C100_PASSWORD; db=$C100_DATABASE ;;
  esac
  if [ "$KIND" = wa ]; then
    echo "$NAME wa" >> "$SITES_MADE"   # first: a failure anywhere below is torn down by name
    wa_reset_schema || return 1
    hid=$(python3 -I "$LAT" hyperdrive-create "$hn" --host "$AZ_MYSQL_HOST" --port 3306 --database "$db" --user "$user" --password-env "$pwvar" --ca-id "$HD_CA_CERT_ID" --origin-connection-limit "$HD_ORIGIN_LIMIT" --made-file "$HDMADE") || return 1
    python3 -I "$LAT" hyperdrive-verify "$hid" --ca-id "$HD_CA_CERT_ID" --user "$user" --database "$db" --origin-connection-limit "$HD_ORIGIN_LIMIT" || return 1
    echo "hyperdrive $hn origin_connection_limit $HD_ORIGIN_LIMIT (read back)"
    ( umask 077; printf 'HYPERDRIVE_ID=%s\nPROVIDER=azure\nPLACEMENT=%s\n' "$hid" "$PLACEMENT_A" > "$ST/wa.onboard.env" ) || return 1
    wa_stage_build || return 1
    wa_stack_up || return 1
    wa_site_add || return 1
    wa_write_secret_files || { echo "no token file or admin file after the site add"; return 1; }
    URL=$(site_url "wp-$NAME"); [ -n "$URL" ] || { echo "no site URL for wp-$NAME"; return 1; }
    echo "$URL"
    return 0
  fi
  if [ "$KIND" = a ]; then
    # an empty database first (w3 left WordPress in both): else `worker add` keeps the old admin password and every admin and rest-write cell fails its login
    reset_schema "$user" "$pwvar" "$db" || return 1
    hid=$(python3 -I "$LAT" hyperdrive-create "$hn" --host "$AZ_MYSQL_HOST" --port 3306 --database "$db" --user "$user" --password-env "$pwvar" --ca-id "$HD_CA_CERT_ID" --origin-connection-limit "$HD_ORIGIN_LIMIT" --made-file "$HDMADE") || return 1
    echo "$NAME a" >> "$SITES_MADE"
    python3 -I "$LAT" hyperdrive-verify "$hid" --ca-id "$HD_CA_CERT_ID" --user "$user" --database "$db" --origin-connection-limit "$HD_ORIGIN_LIMIT" || return 1
    echo "hyperdrive $hn origin_connection_limit $HD_ORIGIN_LIMIT (read back)"
    A_BUNDLE_DIR=$RT/bundles/bundle-a/modules node "$PFD/bin/pagefeather.mjs" worker add --kind a "$NAME" --hyperdrive "$hid" --placement "$PLACEMENT_A" --token-file "$TOKF" --admin-file "$ADMF" || return 1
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

is_a() { [ "$KIND" = a ] || [ "$KIND" = wa ]; }   # the approach A engine: a standalone Worker (a) or a namespace user script (wa)
in_window() { [ "$(epoch)" -lt "$DEADLINE" ]; }

fetch_logs() {  # fetch_logs <script> <from_s> <to_s> <file> <budget_s>: the Workers Logs of a window, appended, read within budget_s. Returns 1 on a failed read (no header fallback).
  local script=$1 from=$2 to=$3 f=$4 budget=$5
  python3 -I "$LAT" logs-query "$script" $(( (from - 30) * 1000 )) $(( (to + 60) * 1000 )) --probe --budget-s "$budget" >> "$f" 2> "$O/logs-call-$script.txt" || { cat "$O/logs-call-$script.txt"; return 1; }
}

sweep_join() {  # sweep_join <cfg> <raw> <logf> <from_s>: keep the rows, read the logs of the run once, join. A read that cannot be made is NOT RUN, never a lost row.
  local cfg=$1 raw=$2 logf=$3 from=$4 room settle budget   # the Workers Logs service is the global set once per cell, never a variable of this function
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
  if ! fetch_logs "$LOGSVC" "$from" "$(epoch)" "$logf" "$budget"; then
    note "NOT RUN: the join for $cfg (the Workers Logs read failed; the call and status are in logs-call-$LOGSVC.txt); the rows are in raw-$cfg.jsonl"
    cp "$raw" "$O/joined-$cfg.jsonl"; return 0
  fi
  python3 -I "$ATT" join --raw "$raw" --logs "$logf" --out "$O/joined-$cfg.jsonl" > "$O/join-$cfg.txt" 2>&1 || { note "NOT RUN: the join failed for $cfg; the rows are in raw-$cfg.jsonl"; cp "$raw" "$O/joined-$cfg.jsonl"; return 0; }
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if (d.get("join_rate") or 0) >= 0.95 and not d.get("truncated_windows") else 1)' "$O/join-$cfg.txt" || note "$cfg: join rate under 95 percent or a truncated log window: $(cat "$O/join-$cfg.txt")"
  python3 -I -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("cpu_joined") else 1)' "$O/join-$cfg.txt" || note "$cfg: cpu channel off (no row joined a cpuTimeMs): the cpu part reads 0"
  return 0
}

# qtrace_request <cfg> <url>: ONE request of /?post_type=product with the spike token the job already holds for this site ($TOKF, written by worker add) and
# x-pf-qtrace: 1 (runtime gate: spike token AND the header). The Worker does NOT answer with the trace: it logs one `m: qtrace` line (keyed by the x-perf-id) to Workers Logs,
# so qtrace_pick reads that line out of the logs the sweep already fetched. No new secret path: no token file means NOT RUN with that reason.
qtrace_request() {
  local cfg=$1 url=$2 qid code
  rm -f "$RT/qtrace-$cfg.id"
  if [ ! -s "$TOKF" ]; then echo "NOT RUN: the job holds no spike token for the site of $cfg (no token file after worker add); no path is built for it" > "$O/qtrace-$cfg.txt"; return 0; fi
  qid="q$(printf '%011x' $((RANDOM * RANDOM)))"
  code=$(curl -q -s -o /dev/null -w '%{http_code}' -m 120 -K <(printf 'header = "x-spike-token: %s"\nheader = "x-pf-qtrace: 1"\nheader = "x-perf-id: %s"\n' "$(tr -d '\n' < "$TOKF")" "$qid") "$url/?post_type=product") || code=000
  if [ "$code" != 200 ]; then echo "NOT RUN: the qtrace request of $cfg answered HTTP $code (expected 200)" > "$O/qtrace-$cfg.txt"; return 0; fi
  echo "$qid" > "$RT/qtrace-$cfg.id"
}
# qtrace_pick <cfg> <logf>: the qtrace line of that request out of the Workers Logs read (after sweep_join). The file is redacted with the other outputs at finalize.
qtrace_pick() {
  local cfg=$1 logf=$2 qid
  [ -s "$RT/qtrace-$cfg.id" ] || return 0   # qtrace_request already wrote the NOT RUN line
  qid=$(cat "$RT/qtrace-$cfg.id")
  if [ ! -s "$logf" ]; then echo "NOT RUN: no Workers Logs were read for $cfg, so the qtrace line of request $qid could not be picked" > "$O/qtrace-$cfg.txt"; return 0; fi
  python3 -I -c '
import json, sys
qid = sys.argv[2]
found = []
def walk(x):
    if isinstance(x, dict):
        if x.get("m") == "qtrace" and x.get("id") == qid:
            found.append(json.dumps(x, sort_keys=True)); return
        for v in x.values(): walk(v)
    elif isinstance(x, list):
        for v in x: walk(v)
    elif isinstance(x, str) and "qtrace" in x and qid in x:
        try: walk(json.loads(x))
        except ValueError: pass
for line in open(sys.argv[1]):
    try: walk(json.loads(line))
    except ValueError: pass
print(found[0] if found else "", end="")
sys.exit(0 if found else 1)
' "$logf" "$qid" > "$O/qtrace-$cfg.txt" || echo "NOT RUN: no qtrace line with id $qid is in the Workers Logs read for $cfg (the log may not have arrived, or the gate was closed)" > "$O/qtrace-$cfg.txt"
}

# One cell through the client. Its output joins windows.txt; the exit code is the client's: 0 done, 3 NOT RUN (a reason on stdout), 4 stopped by the error rate
# (attrib.py ERROR_RATE_LIMIT, first 3 minutes), 5 a smoke cell met an error. The client appends its own line to STOP.txt the moment it stops, and keeps $PROG fresh.
cell_run() {
  local rc=0
  python3 -I "$ATT" cell "$@" --progress-file "$PROG" --stop-file "$O/STOP.txt" > "$RT/cell.out" 2>&1 || rc=$?
  cat "$RT/cell.out" >> "$O/windows.txt"
  return "$rc"
}
cell_reason() { sed -n 's/.*"not_run": "\([^"]*\)".*/\1/p' "$RT/cell.out" | tail -1; }
# cell_verdict <client rc> <cfg> <cls> <users> <rep>: what the rep loop does after a cell, and the note it leaves. Returns 0: go on. 10: nothing was timed (NOT RUN, with its reason),
# leave this cell's reps and read nothing. 11: stopped early by the error rate: the rows so far are kept, so read the window, then leave this cell's reps (the next cell starts).
cell_verdict() {
  case $1 in
    0) return 0 ;;
    3) note "$2 $3 $4 clients rep $5 onward: NOT RUN ($(cell_reason))"; return 10 ;;
    4) note "$2 $3 $4 clients rep $5 onward: STOPPED EARLY by the error rate (attrib.py ERROR_RATE_LIMIT; STOP.txt has the line); the rows so far are kept"; return 11 ;;
    *) note "$2 $3 $4 clients rep $5 onward: NOT RUN (the client exited $1; see STOP.txt)"; return 10 ;;
  esac
}

# Smoke first (#2571): a short cell of each class before any measured cell, in its own raw file (never reported). ANY client error is a STOP at once: the client
# writes STOP.txt, the progress line says stopped, and the job ends (exit 26; the finalize tears down). So a client defect (a login that answers 5xx, a session that
# does not hold, a logs query that is cut) costs minutes, not the box's hour. smoke_cfg <cfg> <url> <woo>
smoke_cfg() {
  local cfg=$1 url=$2 woo=$3 cls users src=0 t0 t1 sraw=$RT/smoke-$1.jsonl slogf=$RT/smoke-logs-$1.jsonl
  : > "$sraw"; : > "$slogf"
  for cls in guest-uncached admin-page rest-write woo-admin; do
    [ "$cls" = woo-admin ] && [ "$woo" = 0 ] && continue
    users=2; [ "$cls" = guest-uncached ] && users=1
    t0=$(epoch); src=0
    python3 -I "$ATT" cell --site "$url" --cfg "$cfg" --cls "$cls" --users "$users" --seconds 20 --max-requests 8 --rep 0 --phase warm --smoke --raw "$sraw" --errlog "$O/errlog-smoke.jsonl" \
      --token-file "$TOKF" --admin-file "$ADMF" --progress-file "$PROG" --stop-file "$O/STOP.txt" > "$RT/smoke.out" 2>&1 || src=$?
    t1=$(epoch)
    cat "$RT/smoke.out" >> "$O/windows-smoke.txt"
    if [ "$src" != 0 ]; then progress_push; die "smoke cell $cls failed (client exit $src): STOP.txt names why" 26; fi
    if is_a; then
      fetch_logs "$LOGSVC" "$t0" "$t1" "$slogf" 120 || { printf 'STOPPED: smoke cell %s %s: the Workers Logs query was cut (call and status in notes.txt)\n' "$cfg" "$cls" >> "$O/STOP.txt"; cat "$O/logs-call-$LOGSVC.txt" >> "$O/notes.txt" 2> /dev/null; progress_state "$cfg" "smoke-$cls" stopped "the Workers Logs query was cut"; die "smoke cell $cls: the Workers Logs query was cut; no header fallback" 25; }
    fi
  done
  log "smoke ok for $cfg"
}

run_cfg() {  # run_cfg <cfg>
  local cfg=$1 cell cls users secs reps rep t0 t1 url
  local raw=$RT/raw-$cfg.jsonl logf=$RT/logs-$cfg.jsonl
  # F5: the WfP cell needs about 75 minutes (stack, site, cells, teardown): it never starts with less before the deadline, so the stack is never left up past the token
  if [ "$cfg" = wa-c100 ] && [ $(( DEADLINE - $(epoch) )) -lt 4500 ]; then log "$cfg: NOT RUN (less than 75 min before the deadline; nothing was made)"; note "$cfg: NOT RUN (less than 75 min before the deadline; nothing was made)"; return 0; fi
  : > "$raw"; : > "$logf"
  progress_state "$cfg" deploy running
  step "deploy-$cfg" deploy_cfg "$cfg"
  url=$(tail -1 "$O/step-$(printf %02d "$STEPN")-deploy-$cfg.log")
  [[ $url =~ ^https://(wp-)?mr1214l-[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$ ]] || die "the site URL is not a mr1214l- workers.dev URL" 22
  # the service name of the Workers Logs: the Worker itself, or for the WfP cell the user script inside the namespace
  if [ "$KIND" = wa ]; then LOGSVC="site-$NAME"; else LOGSVC=$NAME; fi
  python3 -I "$ATT" floor --site "$url" --cfg "$cfg" --raw "$raw" > /dev/null 2>&1 || note "floor probe failed for $cfg"
  # the instrument first: a token request must carry a timing source, else the cell would read as "unattributed" and look like a result
  local probe_id
  probe_id="a$(printf '%011x' $((RANDOM * RANDOM)))"
  curl -q -s -D "$O/probe-$cfg.hdr" -o /dev/null -K <(printf 'header = "x-spike-token: %s"\nheader = "x-perf-id: %s"\n' "$(tr -d '\n' < "$TOKF")" "$probe_id") "$url/?nocache=probe" || die "probe request failed for $cfg" 22
  if is_a; then
    grep -qi '^x-php-ms:' "$O/probe-$cfg.hdr" || die "the token request carries no x-php-ms: the instrument cannot produce a reading" 24
    # INVOCATION_LOGS=1 also records the invocation event (client IP, URL with the query redacted): its cpuTimeMs is the Worker CPU channel
    if [ "$KIND" = wa ]; then step "obs-$cfg" python3 -I "$LAT" obs-on "$LOGSVC" --namespace "$WA_NS" --invocation-logs "$INVOCATION_LOGS"; else step "obs-$cfg" python3 -I "$LAT" obs-on "$NAME" --invocation-logs "$INVOCATION_LOGS"; fi
    local t_probe; t_probe=$(epoch)
    local tries=0 found=0
    while [ "$tries" -lt 12 ] && [ "$found" = 0 ]; do
      sleep 15; tries=$((tries + 1))
      curl -q -s -o /dev/null -K <(printf 'header = "x-spike-token: %s"\nheader = "x-perf-id: %s"\n' "$(tr -d '\n' < "$TOKF")" "$probe_id") "$url/?nocache=probe2" || true
      python3 -I "$LAT" logs-query "$LOGSVC" $(( (t_probe - 60) * 1000 )) $(( ($(epoch) + 30) * 1000 )) --probe > "$RT/logs-probe-$cfg.json" 2> "$O/logs-probe-$cfg.err" || { cat "$O/logs-probe-$cfg.err" >> "$O/notes.txt"; die "the Workers Logs query failed (call and status in notes.txt); no header fallback" 25; }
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
  # a new store redirects wc-admin to its setup wizard until the onboarding profile is skipped or completed (#2649): do it as a shop owner would, and require a 200
  if [ "$woo" = 1 ] && ! python3 -I "$ATT" woo-ready --site "$url" --admin-file "$ADMF" > "$RT/woo-ready.out" 2>&1; then
    printf 'STOPPED: %s: %s\n' "$cfg" "$(tr -d '\n' < "$RT/woo-ready.out" | cut -c1-300)" >> "$O/STOP.txt"; progress_push
    die "woo-ready failed for $cfg: wc-admin would answer a redirect, not the dashboard (STOP.txt names why)" 26
  fi
  progress_state "$cfg" smoke running
  smoke_cfg "$cfg" "$url" "$woo"
  # cold: after the idle gap, 20 requests, one client (n is small: its p95 is not stated)
  progress_state "$cfg" cold-idle running
  log "cold idle ${COLD_IDLE_S}s for $cfg"; sleep "$COLD_IDLE_S"
  local sweep_from; sweep_from=$(epoch)   # the logs of the whole run of this config are read once, from here, after the last cell
  t0=$(epoch)
  cell_run --site "$url" --cfg "$cfg" --cls guest-uncached --users 1 --seconds 60 --max-requests 20 --rep 1 --phase cold --raw "$raw" --errlog "$O/errlog.jsonl" --token-file "$TOKF"; crc=$?
  [ "$crc" = 0 ] || note "$cfg cold cell: $([ "$crc" = 3 ] && echo "NOT RUN ($(cell_reason))" || echo "client exit $crc (see STOP.txt)")"
  # warm-up (rep 0, not reported)
  cell_run --site "$url" --cfg "$cfg" --cls guest-uncached --users 5 --seconds 90 --rep 0 --phase warm --raw "$raw" --errlog "$O/errlog.jsonl" --token-file "$TOKF"; crc=$?
  [ "$crc" = 0 ] || note "$cfg warm-up cell: $([ "$crc" = 3 ] && echo "NOT RUN ($(cell_reason))" || echo "client exit $crc (see STOP.txt)")"
  for cell in $CELLS; do
    IFS=: read -r cls users secs reps <<< "$cell"
    if [ "$cls" = woo-admin ] && [ "$woo" = 0 ]; then note "$cfg $cls $users: not run (WooCommerce does not answer on the Store API of this site)"; continue; fi
    rep=1
    while [ "$rep" -le "$reps" ]; do
      if ! in_window || [ $(( $(epoch) + secs + 60 )) -ge "$DEADLINE" ]; then note "$cfg $cls $users clients rep $rep onward: NOT RUN (the window ended; resume point)"; break; fi
      is_a && mysql_status "$cfg" "before $cls $users rep $rep" "$STAT_USER" "$STAT_PWVAR" "$STAT_DB"
      t0=$(epoch)
      cell_run --site "$url" --cfg "$cfg" --cls "$cls" --users "$users" --seconds "$secs" --rep "$rep" --phase warm --raw "$raw" --errlog "$O/errlog.jsonl" --token-file "$TOKF" --admin-file "$ADMF"; crc=$?
      # no empty cell: a cell that could not run says why in notes.txt and the job goes on to the next cell (its remaining reps would fail the same way)
      cell_verdict "$crc" "$cfg" "$cls" "$users" "$rep"; verdict=$?
      [ "$verdict" = 10 ] && break
      is_a && mysql_status "$cfg" "after $cls $users rep $rep" "$STAT_USER" "$STAT_PWVAR" "$STAT_DB"
      # stopped by the error rate (verdict 11): the rows so far are kept and joined; STOP.txt has the line; the next cell starts now
      [ "$verdict" = 11 ] && break
      sleep 10; rep=$((rep + 1))
    done
  done
  python3 -I "$ATT" floor --site "$url" --cfg "$cfg" --raw "$raw" --rep 0 > /dev/null 2>&1 || true
  if is_a; then
    # One read after the last cell: the cold and warm-up requests are in it, and the logs of the last seconds have had time to arrive.
    # (w4: a read after each cell, capped at 2000 events a query, joined 76 % of the requests; every log line it did return joined.)
    [ "$cfg" = a-c70 ] && qtrace_request "$cfg" "$url"   # after the last cell, before the one log read, so the read holds its line
    sweep_join "$cfg" "$raw" "$logf" "$sweep_from"
    [ "$cfg" = a-c70 ] && qtrace_pick "$cfg" "$logf"
  else cp "$raw" "$O/raw-$cfg.jsonl"; cp "$raw" "$O/joined-$cfg.jsonl"; fi
  python3 -I "$ATT" report --joined "$O/joined-$cfg.jsonl" --out "$O/results-$cfg.json" || note "report failed for $cfg"
  # one kept row per request (a few fields, plain JSONL, bounded; out.tgz compresses it, and redact.py --enforce only ships a plain rows-<name>.jsonl) beside the summary: the tail is read from these (#2548 item 4)
  python3 -I "$ATT" rows --joined "$O/joined-$cfg.jsonl" --out "$O/rows-$cfg.jsonl" > "$O/rows-$cfg.txt" 2>&1 || note "rows failed for $cfg"
  # the cell finished: the site is torn down now, so a later failure cannot leave it
  teardown_site "$NAME" "$KIND"; grep -v "^$NAME " "$SITES_MADE" > "$SITES_MADE.new"; mv "$SITES_MADE.new" "$SITES_MADE"
}

for cfg in $CONFIGS; do
  case $cfg in a-c70) STAT_USER=$C70_USER; STAT_PWVAR=C70_PASSWORD; STAT_DB=$C70_DATABASE ;; a-c100|wa-c100) STAT_USER=$C100_USER; STAT_PWVAR=C100_PASSWORD; STAT_DB=$C100_DATABASE ;; *) STAT_USER=""; STAT_PWVAR=""; STAT_DB="" ;; esac
  run_cfg "$cfg"
done
log "all configs done"
exit 0

#!/bin/bash
# hb1202 conformance at the sprint head (#1593), strummer-hb1202c. One Vultr box, no inbound, creds by one-shot handoff.
# Same harness and method as the #1558 rows (ev1130): vps-run.sh run, Browser Run, 1 worker, WfP b-dosql.
#   site $SITE_WP (default hb1202c): conformance build, sample store (big store), wp suite
#   site $SITE_WC (default hb1202d): conformance build, fresh store, wc
#   site $SITE_WCAPI (default hb1202e): conformance build (wc suite), fresh store, wc-api; its own site, so no store reset (#1676)
# /root/creds.env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, BROWSER_RUN_TOKEN. Outputs in /root/out, redacted.
# The token is per-run, short-lived and holds only the grants the job needs (#1327); it is deleted at teardown. The R2 key
# derived from it has the token's R2 grant, no less (with WFP_STATE=r2 that reaches the shared state bucket), and every
# package this script installs runs as root with the token in its environment (RV-1629 N2, N3): a throwaway box only.
#
# What leaves the box (RV-1629 B1, B2, RV-1629b B1, B2; TM-WC1202 T14). The script logs to /root/job.raw and writes every
# step file to /root/stage, both OUTSIDE /root/out, and nothing reaches /root/box.log. /root/out stays EMPTY until the end,
# so a job that dies any way (SIGKILL, a SIGTERM inside finalize) ships nothing. An EXIT trap (it runs on every exit, a stop
# included) then: reads every sensitive terraform output of each added site (before it removes the site, whatever step
# failed), removes all three sites, copies the raw log into the stage, masks every known secret VALUE (redact.py --values-file;
# raw, URL, JSON, and base64 at 3 alignments), deletes every file that is not an allowlisted regular text file (--enforce),
# runs scan.py check (a positive control first, then the scan), tars, extracts the tar and scans the extracted copy again.
# /root/out is filled ONLY from that extracted copy (new inodes), then the stage is emptied: a process that still holds a
# step log open writes to an inode that is no longer in /root/out (RV-1629c B2). Any failure deletes the stage, leaves one
# STOP.txt in /root/out, and exits 20 or more. A site that was added (or that an arm read from) must give all 5 sensitive
# outputs: fewer is a STOP, "not readable" is not "not there" (RV-1629c B1). That needs tests/conformance/scan.py at PF_SHA.
# Test hooks: BOX_ROOT, BOX_OUT, BOX_FINALIZE_ONLY=1 with BOX_TEST_BODY=<file> (sourced as the job body),
# BOX_TEST_PAUSE=1 (finalize stops after the trap is cleared) and BOX_TEST_AFTERSCAN=<script> (run with the stage dir
# between the scan and the tar); tests/conformance/box-job-test.sh uses them.
set -u
export HOME=/root
ROOT=${BOX_ROOT:-/root}; OUT=${BOX_OUT:-$ROOT/out}; RAW=$ROOT/job.raw; PFD=$ROOT/pf; C=tests/conformance; S=$PFD/$C
O=$ROOT/stage   # EVERY job file is written here, never to $OUT (RV-1629b B1); finalize moves files to $OUT only after the scans pass
mkdir -p "$OUT" "$O"; chmod 700 "$OUT" "$O"; : > "$RAW"; chmod 600 "$RAW"; touch "$ROOT/vals.extra"; chmod 600 "$ROOT/vals.extra"
exec >> "$RAW" 2>&1
SITE_WP=${SITE_WP:-hb1202c}; SITE_WC=${SITE_WC:-hb1202d}; SITE_WCAPI=${SITE_WCAPI:-hb1202e}
SAMPLE_STATUS="not run (the wp site was not added)"; ADDED=""; ADDOK=""; PRESEED_RAN=""   # ADDOK: sites whose add exited 0 or that an arm read from (they must give 5 values); sites this run started to add (the trap removes each); the site a preseed ran on
log() { echo "$(date -u +%FT%TZ) $*"; }
addval() { printf '%s\n' "$1" >> "$ROOT/vals.extra"; }   # a secret value learned mid-run, masked by value at the end
regname() { grep -qx "$2" "$ROOT/reg.$1" 2>/dev/null || echo "$2" >> "$ROOT/reg.$1"; }   # regname <site> <output name>: a name only, never a value
regcount() { sort -u "$ROOT/reg.$1" 2>/dev/null | grep -c . || true; }   # distinct outputs of <site> registered so far
# RV-1629c start: a stale stage or out from an earlier run on this root is emptied before anything is written (a value the new run does not know would ship)
start_clean() { find "$O" "$OUT" -mindepth 1 -delete 2>/dev/null; rm -f "$ROOT"/reg.* "$ROOT/vals.extra"; touch "$ROOT/vals.extra"; chmod 600 "$ROOT/vals.extra"; }

tmo() { timeout "$@"; }   # one place for the time limits; the box is Ubuntu (coreutils timeout)
tf_out() { ( cd "$PFD" && . deploy/wfp/lib.sh && tfr site init -input=false >/dev/null && tfr site workspace select "$1" >/dev/null && tfr site output -raw "$2" ); }
site_secrets() {  # site_secrets <site>: sets APW and STOK for the arm and registers both the moment the job holds them (RV-1629c B1)
  APW=$(tf_out "$1" admin_password); STOK=$(tf_out "$1" spike_token)
  ADDOK="$ADDOK $1"
  [ -z "$APW" ] || { addval "$APW"; regname "$1" admin_password; }
  [ -z "$STOK" ] || { addval "$STOK"; regname "$1" spike_token; }
}
# RV-1629b B2: every sensitive output of a site, read BEFORE the site is removed, registered for value masking.
SITE_SENSITIVE="admin_password spike_token snapshot_token invoice_token wp_salt"
register_site_values() {  # register_site_values <site>: prints a line for finalize.log; never prints a value
  local s=$1 n v got=0 miss=""
  for n in $SITE_SENSITIVE; do
    v=$(tmo 120 bash -c "$(declare -f tf_out); PFD=$PFD; tf_out $s $n" 2>/dev/null) || v=""
    if [ -n "$v" ]; then addval "$v"; regname "$s" "$n"; got=$((got+1)); else miss="$miss $n"; fi
  done
  echo "site $s: $got sensitive output(s) registered for masking; none read for:${miss:- (none missing)}"
}
cron_default() { grep -aoE 'CRON_INTERVAL_MS\)? \|\| [0-9]+' "$PFD/spikes/b2-wordpress/index.js" 2>/dev/null | head -1 | grep -o '[0-9]*$' || true; }
cron_readback() {  # cron_readback <site>: the value the deploy recorded for the site, read from its media bucket
  local s=$1 b j v; j=$ROOT/settings-$s.json
  b=$(tf_out "$s" media_bucket 2>/dev/null) && [ -n "$b" ] || { echo "unreadable (no media bucket name from terraform)"; return 0; }
  ( cd "$PFD" && . deploy/wfp/reference.env && export WFP_STATE=r2 && tmo 60 python3 -I deploy/wfp/site_settings.py get "$b" "$j" ) >/dev/null 2>&1 || { echo "unreadable (no settings record in the bucket)"; return 0; }
  v=$(jq -r '.settings.CRON_INTERVAL_MS // empty' "$j" 2>/dev/null); rm -f "$j"
  echo "${v:-not set in the record (the engine default applies)}"
}

conditions() {  # T12: what the item 6 row needs to compare with hb1202c; no secret in it
  local f=$O/conditions.txt arm s
  {
    echo "recorded $(date -u +%FT%TZ) (a row compares these with hb1202c: fewer tests, a longer cron interval, a preseed, a renamed event or 4 login tries can each lower a count with no fix)"
    echo "pagefeather_sha=$(git -C "$PFD" rev-parse HEAD 2>/dev/null) requested=${PF_SHA:-unset}"
    echo "job_script_sha256=$(sha256sum "$0" 2>/dev/null | cut -d' ' -f1)"
    echo "sites: wp=$SITE_WP wc=$SITE_WC wc-api=$SITE_WCAPI; browser=${PF_BROWSER:-unset} workers=${PF_WORKERS:-unset}"
    echo "cron_interval_ms: engine default $(cron_default | grep . || echo unreadable) (index.js at this sha)"
    for s in $ADDED; do echo "cron_interval_ms site $s (read back from the deploy record): $(cron_readback "$s")"; done
    [ -n "$ADDED" ] || echo "cron_interval_ms: no site was added, nothing to read back"
    if [ -n "$PRESEED_RAN" ]; then echo "preseed: ran on $PRESEED_RAN, a seed with NO store reset first"; else echo "preseed: none ran"; fi
    echo "sample store (wp arm, site $SITE_WP): $SAMPLE_STATUS"
    [ ! -f "$O/sample-store-c.log" ] || grep -a '^  \(ok\|FAIL\) ' "$O/sample-store-c.log" | sed 's/^/  sample readback:/'
    for arm in wp wc wc-api; do
      local rep=$O/report-$arm.json
      if [ -s "$rep" ]; then
        echo "arm $arm tests: $(jq -c '.stats | {expected,unexpected,skipped,flaky,duration}' "$rep" 2>/dev/null || echo unreadable)"
      else echo "arm $arm tests: no report (the arm did not run to a report)"; fi
    done
    for f2 in "$O"/seed-*.log; do [ -f "$f2" ] || continue
      echo "seed $(basename "$f2"): $(grep -aoE 'login_attempts[=\": ]*[0-9]+' "$f2" | tr '\n' ' ' | grep . || echo 'no login_attempts in this log')"
    done
    for ev in write-loss php-fatal frame-stranded frame-rollback-failed frame-recover memory-reset x-write-loss x-platform-error; do
      echo "event-name '$ev' occurs $(git -C "$PFD" grep -c -e "$ev" -- spikes/b2-wordpress 2>/dev/null | awk -F: '{s+=$NF} END {print s+0}') time(s) in spikes/b2-wordpress at this sha (0 = renamed or gone)"
    done
    echo "log query: not run on the box; the row's query must state its cap (2,000 events per slice) and the window of each arm from job.log"
  } > "$f"
}

finalize() {
  local rc=$? s stop="" vf=$ROOT/vals.txt msg x="" live="" n
  trap - EXIT
  log "finalize start (job rc $rc)"
  for s in $ADDED; do register_site_values "$s" >> "$O/finalize-values.txt" 2>&1; done   # B2: before the removal, whatever step failed
  for s in $(printf '%s\n' $ADDOK | sort -u); do   # RV-1629c B1: a site that was added must give all 5 values (early or now); fewer is a STOP
    n=$(regcount "$s")
    [ "$n" -ge 5 ] || { stop="site $s was added but only $n of 5 sensitive outputs were registered (terraform was unreadable): its values cannot all be masked, nothing ships"; log "$stop"; }
  done
  conditions   # BEFORE the removal (#1657): the cron read-back needs the site terraform workspace and its bucket, both gone after remove
  for s in $ADDED; do   # a site left up keeps its admin password live
    ( cd "$PFD" && . deploy/wfp/reference.env && export WFP_STATE=r2 && tmo "${BOX_REMOVE_TIMEOUT:-900}" deploy/wfp/site remove "$s" ) > "$O/remove-$s.log" 2>&1
    local rx=$?; log "site_remove_${s}_exit:$rx"
    [ $rx = 0 ] || { log "SITE $s STILL UP: remove failed; its credential is live"; live="$live $s"; [ $rc != 0 ] || rc=21; }
  done
  if [ -z "$stop" ] && { [ ! -f "$S/scan.py" ] || [ ! -f "$S/redact.py" ]; }; then stop="no scan.py/redact.py at $PFD (PF_SHA must contain them): nothing can be redacted"; fi
  if [ -z "$stop" ]; then
    cp "$RAW" "$O/job.log"
    [ -z "${BOX_TEST_PAUSE:-}" ] || { : > "$ROOT/finalize.paused"; sleep 30; }   # test hook: a kill lands here, raw files are in the stage
    local envf=(); local f
    for f in "$ROOT"/creds.env "$ROOT"/seed-*/creds.env; do [ -f "$f" ] && envf+=(--env-file "$f"); done
    python3 -I "$S/scan.py" gather --out "$vf" --need CLOUDFLARE_API_TOKEN,BROWSER_RUN_TOKEN --env CLOUDFLARE_API_TOKEN,BROWSER_RUN_TOKEN,AWS_SECRET_ACCESS_KEY ${envf[@]+"${envf[@]}"} --lines-file "$ROOT/vals.extra" > "$ROOT/gather.out" 2>&1 \
      || stop="could not gather the secret values: $(tr -d '\n' < "$ROOT/gather.out" | cut -c1-120)"
  fi
  if [ -z "$stop" ]; then
    msg=$(python3 -I "$S/redact.py" --values-file "$vf" --enforce "$O" 2>&1) || stop="redact failed"
    echo "$msg" > "$O/finalize.log"
  fi
  if [ -z "$stop" ]; then
    python3 -I "$S/scan.py" check --values-file "$vf" "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed (see below)"
  fi
  [ -z "${BOX_TEST_AFTERSCAN:-}" ] || bash "$BOX_TEST_AFTERSCAN" "$O"   # test hook: a late writer between the directory scan and the tar
  if [ -z "$stop" ]; then
    tar -czf "$ROOT/out.tgz.tmp" -C "$O" . || stop="tar failed"
  fi
  if [ -z "$stop" ]; then   # the tar is the thing that is uploaded: scan its contents, and ship the EXTRACTED copy (RV-1629c B2)
    x=$(mktemp -d "$ROOT/tarcheck.XXXXXX")
    tar -xzf "$ROOT/out.tgz.tmp" -C "$x" && python3 -I "$S/scan.py" scan --values-file "$vf" "$x" >> "$O/finalize.log" 2>&1 \
      || stop="the scan of the tar contents failed"
  fi
  if [ -n "$stop" ]; then
    local detail="" lv=""; [ ! -f "$O/finalize.log" ] || detail=$(grep -a '^scan: FINDING\|CONTROL FAILED' "$O/finalize.log" | head -20)
    [ -z "$live" ] || lv="LIVE SITE LEFT UP:$live (site remove failed; its admin password and tokens are live; remove it by hand)"
    find "$O" -mindepth 1 -delete; find "$OUT" -mindepth 1 -delete; rm -f "$ROOT/out.tgz.tmp"; [ -z "$x" ] || rm -rf "$x"
    printf 'STOPPED: %s\n%s\n%s\n' "$stop" "$lv" "$detail" > "$OUT/STOP.txt"
    [ -z "$lv" ] || echo "box-job: $lv" >&2
    echo "box-job: STOP: $stop; /root/out holds only STOP.txt" >&2
    exit $(( rc > 20 ? rc : 20 ))
  fi
  local mf   # nothing is in /root/out before this point. /root/out gets the EXTRACTED copy the last scan read: new inodes, so a
  # process that still holds a stage file open cannot write into /root/out (RV-1629c B2). The stage is emptied after.
  for mf in "$x"/*; do [ -f "$mf" ] && [ ! -L "$mf" ] && mv "$mf" "$OUT/"; done
  rm -rf "$x"; find "$O" -mindepth 1 -delete
  mv "$ROOT/out.tgz.tmp" "$OUT/out.tgz"
  log "finalize ok: redacted, allowlisted, scanned with a control, tar scanned (not in job.log, which was copied before this line)"
  exit "$rc"
}
load_sample() {  # load_sample <site>: the sample store into <site>; returns non-zero on any failure (#1656)
  # The path is captured HERE, before deploy/wfp/lib.sh is sourced: lib.sh sets its own ROOT (the repo root), and a
  # $ROOT written after the source pointed at a file that is not there, so the load never ran on the fixture.
  local sample=$ROOT/sample-store.sql.gz
  ( cd "$PFD" && . deploy/wfp/lib.sh && SAMPLE_STORE=$sample tests/fixtures/load-sample-store.sh "$1" ) > $O/sample-store-c.log 2>&1
  local rc=$?
  log "sample_store_c_exit:$rc"
  if [ $rc = 0 ]; then SAMPLE_STATUS="loaded into $1 (exit 0, every readback check passed)"; else SAMPLE_STATUS="NOT loaded into $1 (exit $rc): the arm did not run on it"; fi
  return $rc
}
trap finalize EXIT
# shellcheck disable=SC1090
if [ "${BOX_FINALIZE_ONLY:-}" = 1 ]; then [ -z "${BOX_TEST_BODY:-}" ] || . "$BOX_TEST_BODY"; exit 0; fi   # test hook

start_clean   # RV-1629c N2
PF_SHA=${PF_SHA:?set PF_SHA to the pagefeather commit to test (40 hex)}
case $PF_SHA in *[!0-9a-f]*) log "PF_SHA is not a 40-hex commit"; exit 9;; esac
[ ${#PF_SHA} = 40 ] || { log "PF_SHA is not a 40-hex commit"; exit 9; }
log "job start, pagefeather $PF_SHA"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q && apt-get install -yq git python3 curl unzip ca-certificates jq php-cli composer zip php-sqlite3 php-mbstring php-xml php-curl php-zip php-gd php-intl php-bcmath php-mysql >/dev/null || { log "apt FAILED"; exit 10; }
curl -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null && apt-get install -yq nodejs >/dev/null && npm install -g npm@11 >/dev/null || { log "node FAILED"; exit 11; }
curl -fsSL -o /tmp/tf.zip https://releases.hashicorp.com/terraform/1.17.2/terraform_1.17.2_linux_amd64.zip
echo "e6f16b2f0b137ee5729caa8c4e79a3bae4ee261acd198a1fcfa8584a6296605b  /tmp/tf.zip" | sha256sum -c - || { log "terraform checksum FAILED"; exit 12; }
unzip -oq /tmp/tf.zip -d /usr/local/bin terraform
log "versions: node $(node --version) npm $(npm --version) $(terraform version | head -1) $(python3 --version) $(php --version | head -1) $(uname -r)"
git clone -q https://github.com/skyphusion-labs/pagefeather.git "$PFD" && cd "$PFD" && git checkout -q "$PF_SHA" || { log "clone FAILED"; exit 13; }
log "pagefeather HEAD $(git rev-parse HEAD)"
[ -f "$S/scan.py" ] && [ -f "$S/redact.py" ] && [ -f "$S/token-expiry.py" ] || { log "PF_SHA has no scan.py/redact.py/token-expiry.py: refusing to run a job whose outputs cannot be redacted"; exit 17; }
set -a; . "$ROOT/creds.env"; set +a
printf %s "$BROWSER_RUN_TOKEN" > "$ROOT/br.token"; chmod 600 "$ROOT/br.token"
export PF_BROWSER=browser-run PF_BROWSER_RUN_ACCOUNT=$CLOUDFLARE_ACCOUNT_ID PF_BROWSER_RUN_TOKEN_FILE=$ROOT/br.token PF_WORKERS=1
# the token goes to curl by a config file read from a pipe, never in argv (RV-1629 N1)
cfapi() { curl -fsS -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1"; }
ver=$(cfapi tokens/verify) || ver=""
tid=$(printf %s "$ver" | jq -r .result.id)
[ -n "$tid" ] && [ "$tid" != null ] || { log "token verify FAILED"; exit 14; }
# RV-1629c: the token must outlive the run (the job's own time budget). Refuse to start if its expiry is earlier; say so if it cannot be read.
ARM_SECS=36000; BUDGET=$((3 * ARM_SECS + 7200))   # three arms at their time limit, plus installs, adds and the finalize
printf %s "$ver" | python3 -I "$S/token-expiry.py" --budget "$BUDGET"; texp=$?
[ $texp != 4 ] || { log "token expires before the run can end: refused (mint a token that outlives $BUDGET s)"; exit 18; }
AWS_SECRET_ACCESS_KEY=$(printf %s "$CLOUDFLARE_API_TOKEN" | sha256sum | cut -d" " -f1)
export AWS_ACCESS_KEY_ID=$tid AWS_SECRET_ACCESS_KEY
. deploy/wfp/reference.env; export ACCOUNT_ID WFP_STATE=r2
TS="TURNSTILE_LOGIN=off TURNSTILE_LOSTPASSWORD=off TURNSTILE_SITEKEY=1x00000000000000000000AA TURNSTILE_SECRET=1x0000000000000000000000000000000AA HTTP_ALLOW_HOSTS=.wordpress.org,.woocommerce.com,.gravatar.com,cldup.com"
SUB=$(cfapi workers/subdomain | jq -r .result.subdomain)
log "workers subdomain read: ${SUB:+SET}"
# the sample store fixture: a presigned GET made on the box from the derived R2 key
python3 -I - <<'PY' || { log "fixture presign FAILED"; exit 15; }
import os, sys
sys.path.insert(0, "/root/pf/deploy/box")
import presign
env = open("/root/pf/tests/fixtures/sample-store.env").read()
key = [l.split("=",1)[1].strip() for l in env.splitlines() if l.startswith("SAMPLE_STORE_KEY=")][0]
bk = [l.split("=",1)[1].strip() for l in env.splitlines() if l.startswith("SAMPLE_STORE_BUCKET=")][0]
u = presign.presign("GET", "https://%s.r2.cloudflarestorage.com" % os.environ["CLOUDFLARE_ACCOUNT_ID"], bk, key, os.environ["AWS_ACCESS_KEY_ID"], os.environ["AWS_SECRET_ACCESS_KEY"], 600)
open("/root/fixture.url", "w").write(u)
PY
curl -fsS -o "$ROOT/sample-store.sql.gz" -K <(printf 'url = "%s"\n' "$(cat "$ROOT/fixture.url")") && rm -f "$ROOT/fixture.url" && log "fixture fetched $(wc -c < "$ROOT/sample-store.sql.gz") bytes" || { log "fixture fetch FAILED"; exit 16; }

addsite() {  # addsite <site> <suite>
  local s=$1 suite=$2 line
  ADDED="$ADDED $s"
  line=$(set -o pipefail; bash $C/prepare-content.sh "$ROOT/content-$s" $suite | tail -1) || { log "prepare-content FAILED"; return 1; }
  case $line in IMPORT_CONTENT=*) ;; *) log "prepare-content gave no IMPORT_CONTENT= line: refused"; return 1;; esac
  case $line in *[\;\$\`\&\|\<\>\(\)\\\"]*) log "prepare-content line has a shell metacharacter: refused"; return 1;; esac
  log "site add $s start ($suite)"
  ( cd "$PFD" && eval "export $line $TS"; export CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1 BUILD=1 WOO_ACTIVE=1
    deploy/wfp/site add $s ) > $O/add-$s.log 2>&1
  local rc=$?; log "site_add_${s}_exit:$rc"
  # RV-1629c B1: a good add means terraform holds the site: read all 5 outputs NOW, while the per-run token is fresh
  if [ $rc = 0 ]; then ADDOK="$ADDOK $s"; register_site_values "$s" >> "$O/finalize-values.txt" 2>&1; fi
  grep -a "build id\|build-id\|^build" $O/add-$s.log | tail -3
  log "local build id: $(cat "$PFD/spikes/b2-wordpress/build/build-id.js" 2>/dev/null | tr -d '\n' | cut -c1-160)"
  return $rc
}
runarm() {  # runarm <label> <site> <suite> <seed-extra-env> [theme]
  local label=$1 site=$2 suite=$3 seedenv=$4 theme=${5:-}
  local base="https://wp-$site.$SUB.workers.dev" D=$ROOT/seed-$label-$site R=$ROOT/run-$label W
  case "$suite" in wc-api|wc-cpt) W=$ROOT/work-wc;; *) W=$ROOT/work-$suite;; esac   # same map as vps-run.sh: these suites run in the wc checkout (#1672)
  mkdir -p "$D"; chmod 700 "$D"
  local prev; prev=$(ls -t $ROOT/seed-*-$site/creds.env 2>/dev/null | head -1)
  local APW STOK; site_secrets "$site"
  log "arm $label seed start ($site $suite, from $( [ -n "$prev" ] && echo previous creds || echo terraform admin ))"
  # shellcheck disable=SC1090
  ( set -a; [ -n "$prev" ] && . "$prev"; set +a
    [ -n "$prev" ] && ADMIN_PASSWORD="$WP_PASSWORD" || ADMIN_PASSWORD="$APW"
    export ADMIN_PASSWORD B="$base" SPIKE_TOKEN="$STOK"
    # shellcheck disable=SC2163
    export "$seedenv"
    cd "$PFD" && python3 -I $C/seed.py "$D" ${theme:+--theme $theme} ) > $O/seed-$label.log 2>&1
  local sx=$?; log "arm ${label}_seed_exit:$sx"
  [ -s "$D/creds.env" ] && [ $sx = 0 ] || { log "arm $label: SEED FAILED, STOP (no suite run)"; return 1; }
  ( set -a; . "$D/creds.env"; set +a; python3 -I $C/runner.py prepare --suite $suite --base-url "$base" --cache on --run-dir "$R" ) > $O/prepare-$label.log 2>&1
  local px=$?; log "arm ${label}_prepare_exit:$px"; [ $px = 0 ] || { log "arm $label: prepare refused: STOP"; return 1; }
  log "arm $label BUILD CHECK: live site config for $site read at $(date -u +%FT%TZ)"
  log "arm $label run start"
  PF_TIER=WfP timeout "$ARM_SECS" bash $C/vps-run.sh run $suite "$W" "$R" > $O/run-$label.log 2>&1
  log "arm ${label}_run_exit:$? end"
  python3 -I $C/runner.py summarize --report "$R/report.json" --out "$O/results-$label.json" > $O/summarize-$label.log 2>&1
  log "arm ${label}_summarize_exit:$?"
  cp "$R/report.json" "$O/report-$label.json" 2>/dev/null
}

preseed() {  # preseed <site> <theme>: a seed with no store reset, so the test plugins are active before the reset route is called
  local site=$1 theme=$2 D=$ROOT/seed-pre-$1
  mkdir -p "$D"; chmod 700 "$D"
  local APW STOK; site_secrets "$site"; PRESEED_RAN="${PRESEED_RAN:+$PRESEED_RAN,}$site"
  ( ADMIN_PASSWORD="$APW" B="https://wp-$site.$SUB.workers.dev" SPIKE_TOKEN="$STOK"; export ADMIN_PASSWORD B SPIKE_TOKEN
    cd "$PFD" && python3 -I $C/seed.py "$D" --theme $theme ) > $O/seed-pre-$site.log 2>&1
  log "preseed_${site}_exit:$? (no store reset)"
}
# ---- wp on $SITE_WP (sample store) ----
bash $C/vps-run.sh install wp "$ROOT/work-wp" > $O/install-wp.log 2>&1; log "install_wp_exit:$?"
if addsite "$SITE_WP" "wp wc"; then
  if load_sample "$SITE_WP"; then
    runarm wp "$SITE_WP" wp "SEED_X=1"
  else
    log "arm wp: SAMPLE STORE NOT LOADED, STOP (no suite run on an empty store)"
  fi
fi
# ---- wc on $SITE_WC (fresh store) ----
bash $C/vps-run.sh install wc "$ROOT/work-wc" > $O/install-wc.log 2>&1; log "install_wc_exit:$?"
if addsite "$SITE_WC" wc; then
  preseed "$SITE_WC" twentytwentythree
  runarm wc "$SITE_WC" wc "SEED_RESET_STORE=1" twentytwentythree
fi
# ---- wc-api on $SITE_WCAPI (its own fresh store, no reset: a reset after an hour of wc cost the row, #1676) ----
if addsite "$SITE_WCAPI" wc; then
  preseed "$SITE_WCAPI" twentytwentythree
  runarm wc-api "$SITE_WCAPI" wc-api "SEED_X=1" twentytwentythree
fi
log "job end"
# the EXIT trap removes the sites, then redacts, scans and tars (finalize above)

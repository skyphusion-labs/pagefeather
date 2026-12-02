#!/bin/bash
# hb1202 conformance at the sprint head (#1593), strummer-hb1202c. One Vultr box, no inbound, creds by one-shot handoff.
# Same harness and method as the #1558 rows (ev1130): vps-run.sh run, Browser Run, 1 worker, WfP b-dosql.
#   site $SITE_WP (default hb1202c): conformance build, sample store (big store), wp suite
#   site $SITE_WC (default hb1202d): conformance build, fresh store, wc then wc-api
# /root/creds.env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, BROWSER_RUN_TOKEN. Outputs in /root/out, redacted.
# The token is per-run, short-lived and holds only the grants the job needs (#1327); it is deleted at teardown. The R2 key
# derived from it has the token's R2 grant, no less (with WFP_STATE=r2 that reaches the shared state bucket), and every
# package this script installs runs as root with the token in its environment (RV-1629 N2, N3): a throwaway box only.
#
# What leaves the box (RV-1629 B1, B2; TM-WC1202 T14). The script logs to /root/job.raw, OUTSIDE /root/out, and nothing
# reaches /root/box.log. An EXIT trap (it runs on every exit, a stop included) then: removes both sites, copies the raw
# log into /root/out, masks every known secret VALUE in 4 encodings (redact.py --values-file), deletes every file that is
# not an allowlisted text file (--enforce: traces, HAR, storage state, video, png), runs scan.py check (a positive control
# first, then the scan), tars, and scans the tar's contents again. Any failure there deletes EVERYTHING in /root/out, leaves
# one STOP.txt, and exits 20 or more: nothing unredacted is uploaded. That needs tests/conformance/scan.py at PF_SHA.
# Test hooks: BOX_ROOT, BOX_OUT, BOX_FINALIZE_ONLY=1 (tests/conformance/box-job-test.sh runs only the finalize path).
set -u
export HOME=/root
ROOT=${BOX_ROOT:-/root}; O=${BOX_OUT:-$ROOT/out}; RAW=$ROOT/job.raw; PFD=$ROOT/pf; C=tests/conformance; S=$PFD/$C
mkdir -p "$O"; chmod 700 "$O"; : > "$RAW"; chmod 600 "$RAW"; touch "$ROOT/vals.extra"; chmod 600 "$ROOT/vals.extra"
exec >> "$RAW" 2>&1
SITE_WP=${SITE_WP:-hb1202c}; SITE_WC=${SITE_WC:-hb1202d}
ADDED=""   # sites this run started to add; the trap removes each
log() { echo "$(date -u +%FT%TZ) $*"; }
addval() { printf '%s\n' "$1" >> "$ROOT/vals.extra"; }   # a secret value learned mid-run, masked by value at the end

conditions() {  # T12: what the item 6 row needs to compare with hb1202c; no secret in it
  local f=$O/conditions.txt arm
  {
    echo "recorded $(date -u +%FT%TZ) (a row compares these with hb1202c: fewer tests, a longer cron interval, a preseed, a renamed event or 4 login tries can each lower a count with no fix)"
    echo "pagefeather_sha=$(git -C "$PFD" rev-parse HEAD 2>/dev/null) requested=${PF_SHA:-unset}"
    echo "job_script_sha256=$(sha256sum "$0" 2>/dev/null | cut -d' ' -f1)"
    echo "sites: wp=$SITE_WP wc=$SITE_WC; browser=${PF_BROWSER:-unset} workers=${PF_WORKERS:-unset}"
    echo "cron_interval_ms: env=${CRON_INTERVAL_MS:-unset (engine default 60000, index.js)}"
    echo "preseed: wc site ran a seed with NO store reset first (preseed); wp arm: none"
    for arm in wp wc wc-api; do
      local rep=$O/report-$arm.json
      if [ -s "$rep" ]; then
        echo "arm $arm tests: $(jq -c '.stats | {expected,unexpected,skipped,flaky,duration}' "$rep" 2>/dev/null || echo unreadable)"
      else echo "arm $arm tests: no report (the arm did not run to a report)"; fi
    done
    for f2 in "$O"/seed-*.log; do [ -f "$f2" ] || continue
      echo "seed $(basename "$f2"): login_attempts=$(grep -ao 'login_attempts[=\": ]*[0-9]*' "$f2" | tr '\n' ' ')"
    done
    for ev in write-loss php-fatal frame-stranded frame-rollback-failed frame-recover memory-reset x-write-loss x-platform-error; do
      echo "event-name '$ev' occurs $(git -C "$PFD" grep -c -e "$ev" -- spikes/b2-wordpress 2>/dev/null | awk -F: '{s+=$NF} END {print s+0}') time(s) in spikes/b2-wordpress at this sha (0 = renamed or gone)"
    done
    echo "log query: not run on the box; the row's query must state its cap (2,000 events per slice) and the window of each arm from job.log"
  } > "$f"
}

finalize() {
  local rc=$? s stop="" vf=$ROOT/vals.txt msg
  trap - EXIT
  log "finalize start (job rc $rc)"
  for s in $ADDED; do   # a site left up keeps its admin password live
    ( cd "$PFD" && . deploy/wfp/reference.env && export WFP_STATE=r2 && deploy/wfp/site remove "$s" ) > "$O/remove-$s.log" 2>&1
    local rx=$?; log "site_remove_${s}_exit:$rx"
    [ $rx = 0 ] || { log "SITE $s STILL UP: remove failed; its credential is live"; [ $rc != 0 ] || rc=21; }
  done
  conditions
  if [ ! -f "$S/scan.py" ] || [ ! -f "$S/redact.py" ]; then stop="no scan.py/redact.py at $PFD (PF_SHA must contain them): nothing can be redacted"; fi
  if [ -z "$stop" ]; then
    cp "$RAW" "$O/job.log"
    local envf=(); local f
    for f in "$ROOT"/creds.env "$ROOT"/seed-*/creds.env; do [ -f "$f" ] && envf+=(--env-file "$f"); done
    python3 -I "$S/scan.py" gather --out "$vf" --env CLOUDFLARE_API_TOKEN,BROWSER_RUN_TOKEN,AWS_SECRET_ACCESS_KEY "${envf[@]}" --lines-file "$ROOT/vals.extra" > "$ROOT/gather.out" 2>&1 \
      || stop="could not gather the secret values: $(tr -d '\n' < "$ROOT/gather.out" | cut -c1-120)"
  fi
  if [ -z "$stop" ]; then
    msg=$(python3 -I "$S/redact.py" --values-file "$vf" --users "admin,${WP_USERNAME:-admin}" --enforce "$O" 2>&1) || stop="redact failed"
    echo "$msg" > "$O/finalize.log"
  fi
  if [ -z "$stop" ]; then
    python3 -I "$S/scan.py" check --values-file "$vf" --users "admin,${WP_USERNAME:-admin}" "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed (see below)"
  fi
  if [ -z "$stop" ]; then
    ( cd "$ROOT" && tar -czf "$ROOT/out.tgz.tmp" --exclude="$(basename "$O")/out.tgz" "$(basename "$O")" ) || stop="tar failed"
  fi
  if [ -z "$stop" ]; then   # the tar is the thing that is uploaded: scan its contents, not only the directory
    local x; x=$(mktemp -d "$ROOT/tarcheck.XXXXXX")
    tar -xzf "$ROOT/out.tgz.tmp" -C "$x" && python3 -I "$S/scan.py" scan --values-file "$vf" --users "admin,${WP_USERNAME:-admin}" "$x" >> "$O/finalize.log" 2>&1 \
      || stop="the scan of the tar contents failed"
    rm -rf "$x"
  fi
  if [ -n "$stop" ]; then
    local detail=""; [ ! -f "$O/finalize.log" ] || detail=$(grep -a '^scan: FINDING\|CONTROL FAILED' "$O/finalize.log" | head -20)
    find "$O" -mindepth 1 -delete; rm -f "$ROOT/out.tgz.tmp"
    printf 'STOPPED: %s\n%s\n' "$stop" "$detail" > "$O/STOP.txt"
    echo "box-job: STOP: $stop; /root/out holds only STOP.txt" >&2
    exit $(( rc > 20 ? rc : 20 ))
  fi
  mv "$ROOT/out.tgz.tmp" "$O/out.tgz"
  log "finalize ok: redacted, allowlisted, scanned with a control, tar scanned (not in job.log, which was copied before this line)"
  exit "$rc"
}
trap finalize EXIT
if [ "${BOX_FINALIZE_ONLY:-}" = 1 ]; then [ -z "${BOX_TEST_EMIT:-}" ] || cat "$BOX_TEST_EMIT"; exit 0; fi   # test hook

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
[ -f "$S/scan.py" ] && [ -f "$S/redact.py" ] || { log "PF_SHA has no scan.py/redact.py: refusing to run a job whose outputs cannot be redacted"; exit 17; }
set -a; . "$ROOT/creds.env"; set +a
printf %s "$BROWSER_RUN_TOKEN" > "$ROOT/br.token"; chmod 600 "$ROOT/br.token"
export PF_BROWSER=browser-run PF_BROWSER_RUN_ACCOUNT=$CLOUDFLARE_ACCOUNT_ID PF_BROWSER_RUN_TOKEN_FILE=$ROOT/br.token PF_WORKERS=1
# the token goes to curl by a config file read from a pipe, never in argv (RV-1629 N1)
cfapi() { curl -fsS -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1"; }
tid=$(cfapi tokens/verify | jq -r .result.id)
[ -n "$tid" ] && [ "$tid" != null ] || { log "token verify FAILED"; exit 14; }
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
  grep -a "build id\|build-id\|^build" $O/add-$s.log | tail -3
  log "local build id: $(cat "$PFD/spikes/b2-wordpress/build/build-id.js" 2>/dev/null | tr -d '\n' | cut -c1-160)"
  return $rc
}
tf_out() { ( cd "$PFD" && . deploy/wfp/lib.sh && tfr site init -input=false >/dev/null && tfr site workspace select "$1" >/dev/null && tfr site output -raw "$2" ); }
site_secrets() {  # site_secrets <site>: sets APW and STOK, and registers both for masking by value
  APW=$(tf_out "$1" admin_password); STOK=$(tf_out "$1" spike_token)
  [ -z "$APW" ] || addval "$APW"; [ -z "$STOK" ] || addval "$STOK"
}

runarm() {  # runarm <label> <site> <suite> <seed-extra-env> [theme]
  local label=$1 site=$2 suite=$3 seedenv=$4 theme=${5:-}
  local base="https://wp-$site.$SUB.workers.dev" D=$ROOT/seed-$label-$site R=$ROOT/run-$label W=$ROOT/work-$suite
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
  PF_TIER=WfP timeout 36000 bash $C/vps-run.sh run $suite "$W" "$R" > $O/run-$label.log 2>&1
  log "arm ${label}_run_exit:$? end"
  python3 -I $C/runner.py summarize --report "$R/report.json" --out "$O/results-$label.json" > $O/summarize-$label.log 2>&1
  log "arm ${label}_summarize_exit:$?"
  cp "$R/report.json" "$O/report-$label.json" 2>/dev/null
}

preseed() {  # preseed <site> <theme>: a seed with no store reset, so the test plugins are active before the reset route is called
  local site=$1 theme=$2 D=$ROOT/seed-pre-$1
  mkdir -p "$D"; chmod 700 "$D"
  local APW STOK; site_secrets "$site"
  ( ADMIN_PASSWORD="$APW" B="https://wp-$site.$SUB.workers.dev" SPIKE_TOKEN="$STOK"; export ADMIN_PASSWORD B SPIKE_TOKEN
    cd "$PFD" && python3 -I $C/seed.py "$D" --theme $theme ) > $O/seed-pre-$site.log 2>&1
  log "preseed_${site}_exit:$? (no store reset)"
}
# ---- wp on $SITE_WP (sample store) ----
bash $C/vps-run.sh install wp "$ROOT/work-wp" > $O/install-wp.log 2>&1; log "install_wp_exit:$?"
if addsite "$SITE_WP" "wp wc"; then
  ( cd "$PFD" && . deploy/wfp/lib.sh && SAMPLE_STORE=$ROOT/sample-store.sql.gz tests/fixtures/load-sample-store.sh "$SITE_WP" ) > $O/sample-store-c.log 2>&1
  log "sample_store_c_exit:$?"
  runarm wp "$SITE_WP" wp "SEED_X=1"
fi
# ---- wc and wc-api on $SITE_WC (fresh store) ----
bash $C/vps-run.sh install wc "$ROOT/work-wc" > $O/install-wc.log 2>&1; log "install_wc_exit:$?"
if addsite "$SITE_WC" wc; then
  preseed "$SITE_WC" twentytwentythree
  runarm wc "$SITE_WC" wc "SEED_RESET_STORE=1" twentytwentythree && \
  runarm wc-api "$SITE_WC" wc-api "SEED_RESET_STORE=1" twentytwentythree
fi
log "job end"
# the EXIT trap removes the sites, then redacts, scans and tars (finalize above)

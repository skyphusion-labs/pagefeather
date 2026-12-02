#!/bin/bash
# hb1202 conformance at the sprint head (#1593), strummer-hb1202c. One Vultr box, no inbound, creds by one-shot handoff.
# Same harness and method as the #1558 rows (ev1130): vps-run.sh run, Browser Run, 1 worker, WfP b-dosql.
#   site hb1202c: conformance build, sample store (big store), wp suite
#   site hb1202d: conformance build, fresh store, wc then wc-api
# /root/creds.env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, BROWSER_RUN_TOKEN. Outputs in /root/out, redacted.
set -u
export HOME=/root
PF_SHA=${PF_SHA:?set PF_SHA to the pagefeather commit to test}
O=/root/out; mkdir -p $O; exec > >(tee -a $O/job.log) 2>&1
log() { echo "$(date -u +%FT%TZ) $*"; }
log "job start, pagefeather $PF_SHA"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q && apt-get install -yq git python3 curl unzip ca-certificates jq php-cli composer zip php-sqlite3 php-mbstring php-xml php-curl php-zip php-gd php-intl php-bcmath php-mysql >/dev/null || { log "apt FAILED"; exit 10; }
curl -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null && apt-get install -yq nodejs >/dev/null && npm install -g npm@11 >/dev/null || { log "node FAILED"; exit 11; }
curl -fsSL -o /tmp/tf.zip https://releases.hashicorp.com/terraform/1.17.2/terraform_1.17.2_linux_amd64.zip
echo "e6f16b2f0b137ee5729caa8c4e79a3bae4ee261acd198a1fcfa8584a6296605b  /tmp/tf.zip" | sha256sum -c - || { log "terraform checksum FAILED"; exit 12; }
unzip -oq /tmp/tf.zip -d /usr/local/bin terraform
log "versions: node $(node --version) npm $(npm --version) $(terraform version | head -1) $(python3 --version) $(php --version | head -1) $(uname -r)"
git clone -q https://github.com/skyphusion-labs/pagefeather.git /root/pf && cd /root/pf && git checkout -q "$PF_SHA" || { log "clone FAILED"; exit 13; }
log "pagefeather HEAD $(git rev-parse HEAD)"
set -a; . /root/creds.env; set +a
printf %s "$BROWSER_RUN_TOKEN" > /root/br.token; chmod 600 /root/br.token
export PF_BROWSER=browser-run PF_BROWSER_RUN_ACCOUNT=$CLOUDFLARE_ACCOUNT_ID PF_BROWSER_RUN_TOKEN_FILE=/root/br.token PF_WORKERS=1
tid=$(curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/tokens/verify" | jq -r .result.id)
[ -n "$tid" ] && [ "$tid" != null ] || { log "token verify FAILED"; exit 14; }
export AWS_ACCESS_KEY_ID=$tid AWS_SECRET_ACCESS_KEY=$(printf %s "$CLOUDFLARE_API_TOKEN" | sha256sum | cut -d" " -f1)
. deploy/wfp/reference.env; export ACCOUNT_ID WFP_STATE=r2
C=tests/conformance
TS="TURNSTILE_LOGIN=off TURNSTILE_LOSTPASSWORD=off TURNSTILE_SITEKEY=1x00000000000000000000AA TURNSTILE_SECRET=1x0000000000000000000000000000000AA HTTP_ALLOW_HOSTS=.wordpress.org,.woocommerce.com,.gravatar.com,cldup.com"
SUB=$(curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" | jq -r .result.subdomain)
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
curl -fsS -o /root/sample-store.sql.gz "$(cat /root/fixture.url)" && rm -f /root/fixture.url && log "fixture fetched $(wc -c < /root/sample-store.sql.gz) bytes" || { log "fixture fetch FAILED"; exit 16; }

addsite() {  # addsite <site> <suite>
  local s=$1 suite=$2 line
  line=$(bash $C/prepare-content.sh /root/content-$s $suite | tail -1) || { log "prepare-content FAILED"; return 1; }
  log "site add $s start ($suite)"
  ( cd /root/pf && eval "export $line $TS"; export CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1 BUILD=1 WOO_ACTIVE=1
    deploy/wfp/site add $s ) > $O/add-$s.log 2>&1
  local rc=$?; log "site_add_${s}_exit:$rc"
  grep -a "build id\|build-id\|^build" $O/add-$s.log | tail -3
  log "local build id: $(cat /root/pf/spikes/b2-wordpress/build/build-id.js 2>/dev/null | tr -d '\n' | cut -c1-160)"
  return $rc
}
tf_out() { ( cd /root/pf && . deploy/wfp/lib.sh && tfr site init -input=false >/dev/null && tfr site workspace select "$1" >/dev/null && tfr site output -raw "$2" ); }

runarm() {  # runarm <label> <site> <suite> <seed-extra-env> [theme]
  local label=$1 site=$2 suite=$3 seedenv=$4 theme=${5:-}
  local base="https://wp-$site.$SUB.workers.dev" D=/root/seed-$label-$site R=/root/run-$label W=/root/work-$suite
  mkdir -p "$D"; chmod 700 "$D"
  local prev; prev=$(ls -t /root/seed-*-$site/creds.env 2>/dev/null | head -1)
  local apw; apw=$(tf_out $site admin_password); local stok; stok=$(tf_out $site spike_token)
  log "arm $label seed start ($site $suite, from $( [ -n "$prev" ] && echo previous creds || echo terraform admin ))"
  ( set -a; [ -n "$prev" ] && . "$prev"; set +a
    [ -n "$prev" ] && ADMIN_PASSWORD="$WP_PASSWORD" || ADMIN_PASSWORD="$apw"
    export ADMIN_PASSWORD B="$base" SPIKE_TOKEN="$stok"; eval "export $seedenv"
    cd /root/pf && python3 -I $C/seed.py "$D" ${theme:+--theme $theme} ) > $O/seed-$label.log 2>&1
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
  local site=$1 theme=$2 D=/root/seed-pre-$1
  mkdir -p "$D"; chmod 700 "$D"
  local apw stok; apw=$(tf_out $site admin_password); stok=$(tf_out $site spike_token)
  ( ADMIN_PASSWORD="$apw" B="https://wp-$site.$SUB.workers.dev" SPIKE_TOKEN="$stok"; export ADMIN_PASSWORD B SPIKE_TOKEN
    cd /root/pf && python3 -I $C/seed.py "$D" --theme $theme ) > $O/seed-pre-$site.log 2>&1
  log "preseed_${site}_exit:$? (no store reset)"
}
# ---- wp on hb1202c (sample store) ----
bash $C/vps-run.sh install wp /root/work-wp > $O/install-wp.log 2>&1; log "install_wp_exit:$?"
if addsite hb1202c "wp wc"; then
  ( cd /root/pf && . deploy/wfp/lib.sh && SAMPLE_STORE=/root/sample-store.sql.gz tests/fixtures/load-sample-store.sh hb1202c ) > $O/sample-store-c.log 2>&1
  log "sample_store_c_exit:$?"
  runarm wp hb1202c wp "SEED_X=1"
fi
# ---- wc and wc-api on hb1202d (fresh store) ----
bash $C/vps-run.sh install wc /root/work-wc > $O/install-wc.log 2>&1; log "install_wc_exit:$?"
if addsite hb1202d wc; then
  preseed hb1202d twentytwentythree
  runarm wc hb1202d wc "SEED_RESET_STORE=1" twentytwentythree && \
  runarm wc-api hb1202d wc-api "SEED_RESET_STORE=1" twentytwentythree
fi
# ---- teardown of the sites, read back ----
for s in hb1202c hb1202d; do
  ( cd /root/pf && . deploy/wfp/reference.env && export WFP_STATE=r2 && deploy/wfp/site remove $s ) > $O/remove-$s.log 2>&1; log "site_remove_${s}_exit:$?"
done
bash $C/vps-run.sh redact "$O"/*.log "$O"/*.json >/dev/null 2>&1; log "redact_exit:$?"
python3 -I - <<'PY'
import os, glob
vals = [v for k, v in os.environ.items() if k in ("CLOUDFLARE_API_TOKEN", "BROWSER_RUN_TOKEN", "AWS_SECRET_ACCESS_KEY") and len(v) >= 8]
n = 0
for p in glob.glob("/root/out/*"):
    b = open(p, "rb").read(); c = b
    for v in vals: c = c.replace(v.encode(), b"[scrubbed]")
    if c != b: n += 1; open(p, "wb").write(c)
print("scrub: %d value(s), %d file(s) changed" % (len(vals), n))
PY
log "job end"
cd /root && tar -czf /root/out/out.tgz --exclude=out/out.tgz out

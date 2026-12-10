#!/bin/bash
# pc1202 stage s2, PHASE 1 of 3: PREP. Runs as ROOT on the box, BEFORE any plugin byte is fetched, with NO credential on the box.
# (box.py create <run> pc1202-s2-job.sh --creds-late --prep pc1202-s2-prep.sh --untrusted pc1202-s2-untrusted.sh)
# It installs the tools the trusted job (phase 3) will run WITH the creds, from pinned sources, so that phase 3 fetches and builds
# nothing: node, terraform (sha256 pinned), and a root-owned clone of pagefeather at PF_SHA with its npm packages and engine.
# Phase 2 (untrusted, user pfjob) builds the bundles from its OWN clone; only its build/ output crosses over, as data (phase 3 checks it).
# Operator step before create: replace the two placeholders below (sed), then read the file back. Nothing here is a secret:
#   __PF_SHA__       the 40-hex integration commit (main plus #1652, #1653, #1655, the plugin list), tests/ and tools/box only
#   __FIXTURE_URL__  a presigned GET (1 h) for the sample-store object in wp-test-fixtures, made on the laptop with a read-only token
# NOT RUN yet: the first real run is s2. Everything marked CHECK below is a read-back that stops the box when it does not hold.
set -euo pipefail
PF_SHA=__PF_SHA__
TIER=__TIER__   # S2-ONE: one box per tier; the trusted job reads /root/tier (root-owned), never the untrusted phase's word for it
FIXTURE_URL='__FIXTURE_URL__'
# #1820: what the tier a site is, as inputs (tier b: none for all three). Nothing here is a secret.
A_PLACEMENT=__A_PLACEMENT__   # the database region the Worker is placed in, <cloud>:<region> (aws:us-east-1 for PlanetScale us-east)
A_HOST_LABEL='__A_HOST_LABEL__'   # the database host in words, for conditions.txt (PlanetScale us-east PS-10)
A_OCV=__A_OCV__   # the OBJECT_CACHE_VERSIONS the site records: 0 on PlanetScale (Vitess has no triggers), 1 where the versions table and its 3 triggers exist
case $TIER in a|b) ;; *) echo "TIER is not a or b"; exit 9;; esac
case $PF_SHA in __*|*[!0-9a-f]*) echo "PF_SHA is not a 40-hex commit"; exit 9;; esac
[ ${#PF_SHA} = 40 ] || { echo "PF_SHA is not 40 hex"; exit 9; }
case $FIXTURE_URL in __*|'') echo "FIXTURE_URL not set"; exit 9;; esac
if [ "$TIER" = b ]; then
  [ "$A_PLACEMENT/$A_HOST_LABEL/$A_OCV" = "none/none/none" ] || { echo "tier b: A_PLACEMENT, A_HOST_LABEL and A_OCV must be none"; exit 9; }
else
  [[ $A_PLACEMENT =~ ^[a-z]{3,5}:[a-z0-9-]{3,30}$ ]] || { echo "A_PLACEMENT is not <cloud>:<region>"; exit 9; }
  [[ $A_HOST_LABEL =~ ^[A-Za-z0-9][A-Za-z0-9\ ._-]{2,59}$ ]] || { echo "A_HOST_LABEL is not 3 to 60 plain characters"; exit 9; }
  [[ $A_OCV =~ ^[01]$ ]] || { echo "A_OCV is not 0 or 1"; exit 9; }
fi
export DEBIAN_FRONTEND=noninteractive HOME=/root
apt-get update -q && apt-get install -yq git chrony python3 curl unzip ca-certificates jq php-cli composer zip php-sqlite3 php-mbstring php-xml php-curl php-zip php-gd php-intl php-bcmath php-mysql mysql-client >/dev/null
curl -q -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null && apt-get install -yq nodejs >/dev/null && npm install -g npm@11 >/dev/null
curl -q -fsSL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 --max-time 120 -o /tmp/tf.zip https://releases.hashicorp.com/terraform/1.17.2/terraform_1.17.2_linux_amd64.zip
echo "e6f16b2f0b137ee5729caa8c4e79a3bae4ee261acd198a1fcfa8584a6296605b  /tmp/tf.zip" | sha256sum -c - || { echo "terraform checksum FAILED"; exit 12; }
unzip -oq /tmp/tf.zip -d /usr/local/bin terraform
echo "versions: node $(node --version) npm $(npm --version) $(terraform version | head -1) $(python3 --version) $(php --version | head -1)"
# The trusted clone: root-owned, in /root (closed to pfjob). Its tools are what phase 3 runs with the creds.
git clone -q https://github.com/skyphusion-labs/pagefeather.git /root/pf
cd /root/pf && git checkout -q "$PF_SHA"
[ "$(git rev-parse HEAD)" = "$PF_SHA" ] || { echo "CHECK: clone HEAD is not PF_SHA"; exit 13; }
for f in tests/conformance/scan.py tests/conformance/redact.py tests/conformance/token-expiry.py tests/plugins/pc_run.py tests/plugins/pc_deploy_row.py tests/plugins/pc_events.py deploy/doctor-lib/facts.py tests/plugins/pc-top.txt tests/plugins/pc-fixture.sh tests/fixtures/sample-store.env tests/plugins/pc1202-s2/pc1202-s2-job.sh; do
  [ -f "$f" ] || { echo "CHECK: PF_SHA has no $f"; exit 17; }
done
# Packages and engine for the deploy tools, from the lock file, as root, no creds. (Third-party package scripts run here: trusted by choice, no creds yet.)
( . deploy/wfp/reference.env; export ACCOUNT_ID; . deploy/wfp/lib.sh; cd "$APP"; npm ci --silent; engine_ensure; ./prepare.sh )
( cd deploy/wfp && [ ! -f package-lock.json ] || npm ci --silent )
# The sample store: fetched and pin-checked here (a 1 h url), so phase 3 fetches nothing.
curl -q -fsSL -o /root/sample-store.sql.gz "$FIXTURE_URL"
. tests/fixtures/sample-store.env
echo "$SAMPLE_STORE_SHA256  /root/sample-store.sql.gz" | sha256sum -c - || { echo "CHECK: sample store sha256 is not the pin"; exit 14; }
chmod 600 /root/sample-store.sql.gz
printf %s "$TIER" > /root/tier; chmod 600 /root/tier
printf %s "$A_PLACEMENT" > /root/a-placement; printf %s "$A_HOST_LABEL" > /root/a-host-label; printf %s "$A_OCV" > /root/a-ocv; chmod 600 /root/a-placement /root/a-host-label /root/a-ocv
echo "prep ok"

#!/bin/bash
# mr1214 latency attribution (#2549), PHASE 1 of 3: PREP. Root, on the box, NO credential on the box.
#   box.py create <run> job.sh --creds-late --prep prep.sh --untrusted untrusted.sh
# Installs the tools (apt, Node 22, Terraform for the WfP cell) and makes root's OWN clone at PF_SHA. Root never builds anything from the untrusted phase's tree:
# job.sh checks and extracts the bundle tarballs as DATA. Third-party code that root runs (npm ci, the engine fetch, terraform init) runs HERE, before any credential,
# so the job phase fetches no package and no provider: the Wrangler that deploy/wr runs is installed here too (the WfP cell, config wa-c100; harmless for the others). Operator step before create: replace __PF_SHA__ (a 40-hex commit that holds this file) with sed, then read it back.
# PF_SHA is the head of the PR that adds this job (or its merge commit). The product under test is the SAME sha: the bundles are built from it.
# NOT RUN yet: the first real run is the proof.
set -euo pipefail
PF_SHA=__PF_SHA__
case $PF_SHA in __*|*[!0-9a-f]*) echo "PF_SHA is not a 40-hex commit"; exit 9;; esac
[ ${#PF_SHA} = 40 ] || { echo "PF_SHA is not 40 hex"; exit 9; }
export DEBIAN_FRONTEND=noninteractive HOME=/root
F=/root/findings-prep.txt; : > "$F"
apt-get update -q
apt-get install -yq git curl zip unzip python3 gnupg jq ca-certificates lsb-release mysql-client > /dev/null
curl -q -fsSL https://deb.nodesource.com/setup_22.x | bash - > /dev/null
apt-get install -yq nodejs > /dev/null
# Terraform from the HashiCorp apt repository, as start-here.md names it (the WfP cell's shared and site roots; state is LOCAL on the box)
curl -q -fsSL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 --max-time 120 https://apt.releases.hashicorp.com/gpg | gpg --dearmor -o /usr/share/keyrings/hashicorp.gpg
echo "deb [signed-by=/usr/share/keyrings/hashicorp.gpg] https://apt.releases.hashicorp.com $(lsb_release -cs) main" | tee /etc/apt/sources.list.d/hashicorp.list > /dev/null
apt-get update -q && apt-get install -yq terraform > /dev/null
{
  echo "versions:"
  for c in "git --version" "curl --version" "python3 --version" "node --version" "npm --version" "jq --version" "terraform version"; do echo "  $c: $($c 2>&1 | head -1)"; done
} >> "$F"
# the trusted clone: root-owned, in /root (closed to pfjob). Its tools (bin/pagefeather.mjs, tests/load/attrib.py, tools/box/jobs/mr1214-latency/lat_cf.py,
# tests/conformance/scan.py and redact.py) are what the job runs WITH the credential. It is never built here.
git clone -q https://github.com/skyphusion-labs/pagefeather.git /root/pf
cd /root/pf && git checkout -q "$PF_SHA"
[ "$(git rev-parse HEAD)" = "$PF_SHA" ] || { echo "CHECK: clone HEAD is not PF_SHA"; exit 13; }
for f in deploy/wfp/site deploy/wfp/lib.sh deploy/wfp/terraform/shared/main.tf bin/pagefeather.mjs tests/load/attrib.py tools/box/jobs/mr1214-latency/lat_cf.py tools/box/jobs/mr1214-latency/job.sh tests/conformance/scan.py tests/conformance/redact.py deploy/wfp/obs_settings.py; do
  [ -f "$f" ] || { echo "CHECK: PF_SHA has no $f"; exit 17; }
done
# the deploy tools of the WfP cell: packages from the lock file, the engine, and the Terraform providers of the two roots (as tools/box/jobs/fr1208-proof/prep.sh)
( . deploy/wfp/lib.sh; cd "$APP"; npm ci --silent; engine_ensure; ./prepare.sh )
# F3: the pinned Wrangler of deploy/wr (it runs npm ci at first use, with the token in the environment): installed now, and proved here
( cd deploy/tools && npm ci --silent ) && [ -x deploy/tools/node_modules/.bin/wrangler ] || { echo "CHECK: the pinned wrangler is not installed in deploy/tools"; exit 18; }
( . deploy/wfp/lib.sh; tfr shared init -input=false > /dev/null; tfr site init -input=false > /dev/null )
echo "prep ok"

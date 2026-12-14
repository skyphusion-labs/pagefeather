#!/bin/bash
# mr1214 latency attribution (#2549), PHASE 1 of 3: PREP. Root, on the box, NO credential on the box.
#   box.py create <run> job.sh --creds-late --prep prep.sh --untrusted untrusted.sh
# Installs the tools (apt, Node 22) and makes root's OWN clone at PF_SHA. Root never builds anything from the untrusted phase's tree: job.sh checks and
# extracts two bundle tarballs as DATA. Operator step before create: replace __PF_SHA__ (a 40-hex commit that holds this file) with sed, then read it back.
# PF_SHA is the head of the PR that adds this job (or its merge commit). The product under test is the SAME sha: the bundles are built from it.
# NOT RUN yet: the first real run is the proof.
set -euo pipefail
PF_SHA=__PF_SHA__
case $PF_SHA in __*|*[!0-9a-f]*) echo "PF_SHA is not a 40-hex commit"; exit 9;; esac
[ ${#PF_SHA} = 40 ] || { echo "PF_SHA is not 40 hex"; exit 9; }
export DEBIAN_FRONTEND=noninteractive HOME=/root
F=/root/findings-prep.txt; : > "$F"
apt-get update -q
apt-get install -yq git curl zip unzip python3 gnupg jq ca-certificates mysql-client > /dev/null
curl -q -fsSL https://deb.nodesource.com/setup_22.x | bash - > /dev/null
apt-get install -yq nodejs > /dev/null
{
  echo "versions:"
  for c in "git --version" "curl --version" "python3 --version" "node --version" "npm --version" "jq --version"; do echo "  $c: $($c 2>&1 | head -1)"; done
} >> "$F"
# the trusted clone: root-owned, in /root (closed to pfjob). Its tools (bin/pagefeather.mjs, tests/load/attrib.py, tools/box/jobs/mr1214-latency/lat_cf.py,
# tests/conformance/scan.py and redact.py) are what the job runs WITH the credential. It is never built here.
git clone -q https://github.com/skyphusion-labs/pagefeather.git /root/pf
cd /root/pf && git checkout -q "$PF_SHA"
[ "$(git rev-parse HEAD)" = "$PF_SHA" ] || { echo "CHECK: clone HEAD is not PF_SHA"; exit 13; }
for f in bin/pagefeather.mjs tests/load/attrib.py tools/box/jobs/mr1214-latency/lat_cf.py tools/box/jobs/mr1214-latency/job.sh tests/conformance/scan.py tests/conformance/redact.py deploy/wfp/obs_settings.py; do
  [ -f "$f" ] || { echo "CHECK: PF_SHA has no $f"; exit 17; }
done
echo "prep ok"

#!/bin/bash
# fr1208 run 3 (clean-room proof, epic #1914, #1972), PHASE 1 of 3: PREP. Root, on the box, NO credential on the box.
#   box.py create <run> job.sh --creds-late --creds2 --prep prep.sh --untrusted untrusted.sh
# It installs ONLY the prerequisites that docs/guide/start-here-mysql.md and onboarding.md name, the way they name them:
#   start-here.md step 2 (Ubuntu): git curl zip unzip lsof python3 gnupg, Node.js 22 from NodeSource, Terraform from the HashiCorp apt repository;
#   onboarding.md step 2 (Linux): the pscale .deb from the PlanetScale CLI releases, installed with dpkg -i.
# Nothing else is installed. A prerequisite the job then needs and the docs do not name makes a step fail, and the job ships that exact output;
# findings.txt records each one (see job.sh). Each install line below is the docs line, with these differences, all recorded in findings-prep.txt:
#   - no sudo (this is root); -q and DEBIAN_FRONTEND for a non-interactive box;
#   - the pscale file name and architecture: onboarding.md names the releases page, not the file (a finding);
#   - the third-party installs happen HERE, before any untrusted code and before any credential (TM-FR1208-BOX 2). Root also makes its OWN clone
#     of PF_SHA with its packages and engine, and runs `terraform init` for the two stacks, so the job phase fetches no package and no provider.
# Operator step before create: replace __PF_SHA__ (a 40-hex commit of main) with sed, then read the file back. Nothing here is a secret.
# NOT RUN yet: the first real run is the proof. Everything marked CHECK stops the box when its read-back does not hold.
set -euo pipefail
PF_SHA=__PF_SHA__
PSCALE_VERSION=0.360.0   # the version onboarding.md was measured with (2026-12-08)
case $PF_SHA in __*|*[!0-9a-f]*) echo "PF_SHA is not a 40-hex commit"; exit 9;; esac
[ ${#PF_SHA} = 40 ] || { echo "PF_SHA is not 40 hex"; exit 9; }
export DEBIAN_FRONTEND=noninteractive HOME=/root
F=/root/findings-prep.txt; : > "$F"
echo "FINDING docs name the pscale releases page and a dpkg -i, but no file name and no architecture: this run used pscale_${PSCALE_VERSION}_linux_amd64.deb from the v${PSCALE_VERSION} release" >> "$F"
# start-here.md, Ubuntu or Debian
apt-get update -q
apt-get install -yq git curl zip unzip lsof python3 gnupg > /dev/null
curl -q -fsSL https://deb.nodesource.com/setup_22.x | bash - > /dev/null
apt-get install -yq nodejs > /dev/null
curl -q -fsSL https://apt.releases.hashicorp.com/gpg | gpg --dearmor -o /usr/share/keyrings/hashicorp.gpg
echo "deb [signed-by=/usr/share/keyrings/hashicorp.gpg] https://apt.releases.hashicorp.com $(lsb_release -cs) main" | tee /etc/apt/sources.list.d/hashicorp.list > /dev/null
apt-get update -q && apt-get install -yq terraform > /dev/null
# onboarding.md, Linux
curl -q -fsSL -o /root/pscale.deb "https://github.com/planetscale/cli/releases/download/v${PSCALE_VERSION}/pscale_${PSCALE_VERSION}_linux_amd64.deb"
dpkg -i /root/pscale.deb > /dev/null
{
  echo "versions (the prerequisites the docs name):"
  for c in "git --version" "curl --version" "zip -v" "unzip -v" "lsof -v" "python3 --version" "node --version" "npm --version" "terraform version" "pscale version"; do
    echo "  $c: $($c 2>&1 | head -1)"
  done
} >> "$F"
# the trusted clone: root-owned, in /root (closed to pfjob). Its tools are what the job runs WITH the creds; it is never built here.
git clone -q https://github.com/skyphusion-labs/pagefeather.git /root/pf
cd /root/pf && git checkout -q "$PF_SHA"
[ "$(git rev-parse HEAD)" = "$PF_SHA" ] || { echo "CHECK: clone HEAD is not PF_SHA"; exit 13; }
for f in tests/conformance/scan.py tests/conformance/redact.py deploy/onboard/onboard.mjs deploy/wfp/up.sh deploy/wfp/site deploy/wfp/down.sh deploy/doctor; do
  [ -f "$f" ] || { echo "CHECK: PF_SHA has no $f"; exit 17; }
done
# packages and engine for the deploy tools, from the lock file, and the Terraform providers: third-party code that runs as root HERE, with no credential
( . deploy/wfp/reference.env; export ACCOUNT_ID; . deploy/wfp/lib.sh; cd "$APP"; npm ci --silent; engine_ensure; ./prepare.sh )
( . deploy/wfp/reference.env; export ACCOUNT_ID; . deploy/wfp/lib.sh; tfr shared init -input=false > /dev/null; tfr site init -input=false > /dev/null )
echo "limit: the packages, the engine and the Terraform providers are installed by the pagefeather scripts (npm ci, prepare.sh, terraform init), not by a docs line of their own; root runs them here, before any credential" >> "$F"
echo "prep ok"

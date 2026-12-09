#!/bin/bash
# np1209 npx job (epic #2002, #2051), PHASE 1 of 3: PREP. Root, on the box, NO credential on the box.
#   box.py create <run> job.sh --creds-late --creds2 --prep prep.sh --untrusted untrusted.sh
# The claim under test: the PUBLISHED package `pagefeather@0.4.2` installs a site with NO clone of the repository on the box. So this phase
# installs ONLY what a person needs before the first `npx` line, and nothing else:
#   Node.js 22 (the package's engines.node is >=22; bin/pagefeather.mjs refuses an older one), from NodeSource, as docs/guide/start-here.md names it;
#   the pscale CLI .deb (docs/guide/onboarding.md, step 2, Linux), pinned to a version and a sha256.
# No git clone, no npm ci, no terraform, no pip. A tool a later step finds missing is a FINDING (job.sh writes findings.txt), never a silent add here.
# Operator step before create: none (this file has no placeholder). Nothing here is a secret.
# NOT RUN yet: the first real run is the proof.
set -euo pipefail
PSCALE_VERSION=0.360.0   # the version onboarding.md was measured with (2026-12-08)
PSCALE_SHA256=d837e3a6e3d517d8cef9d911aff91c3a2ea0c501aa092be7f5035722dfbf1f7e   # read twice on 2026-12-09: sha256 of the downloaded .deb, and the release's own checksums file
NODE_MAJOR_MIN=22
export DEBIAN_FRONTEND=noninteractive HOME=/root
F=/root/findings-prep.txt; : > "$F"
echo "FINDING docs name the pscale releases page and a dpkg -i, but no file name and no architecture: this run used pscale_${PSCALE_VERSION}_linux_amd64.deb from the v${PSCALE_VERSION} release" >> "$F"
echo "limit: the NodeSource setup script installs its own prerequisites (apt-transport-https, ca-certificates, curl, gnupg) when the image lacks them; they are not listed by us" >> "$F"
apt-get update -q
curl -q -fsSL https://deb.nodesource.com/setup_22.x | bash - > /dev/null
apt-get install -yq nodejs > /dev/null
curl -q -fsSL -o /root/pscale.deb "https://github.com/planetscale/cli/releases/download/v${PSCALE_VERSION}/pscale_${PSCALE_VERSION}_linux_amd64.deb"
[ "$(sha256sum /root/pscale.deb | cut -d' ' -f1)" = "$PSCALE_SHA256" ] || { echo "CHECK: the pscale .deb does not match its pinned sha256"; exit 12; }
dpkg -i /root/pscale.deb > /dev/null
major=$(node --version | sed -n 's/^v\([0-9][0-9]*\)\..*/\1/p')
[ -n "$major" ] && [ "$major" -ge "$NODE_MAJOR_MIN" ] || { echo "CHECK: node is not ${NODE_MAJOR_MIN} or later"; exit 13; }
{
  echo "versions (the only prerequisites installed):"
  for c in "node --version" "npm --version" "pscale version"; do echo "  $c: $($c 2>&1 | head -1)"; done
  echo "not installed on purpose: git, terraform, a clone of the repository, npm packages (the product is fetched by npx in the job)"
} >> "$F"
# the empty-box record: the job asserts there is no checkout anywhere it will look
! command -v git > /dev/null 2>&1 && echo "git: absent (stock image)" >> "$F" || echo "git: present on the stock image (not used by any step)" >> "$F"
echo "prep ok"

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
curl -q -fsSL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 --max-time 120 https://apt.releases.hashicorp.com/gpg | gpg --dearmor -o /usr/share/keyrings/hashicorp.gpg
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
# memwatch (#2034): attempt 4 lost the dev server in the approach A file trace with no evidence of why. This ROOT watcher (started here, before any
# untrusted code) samples memory every 5 s for the whole box life: MemAvailable, the peak RSS (VmHWM) per process name, and any OOM-killer line in dmesg.
# It writes to the box.log stdout it inherits (shared offset, so its lines interleave safely), so the evidence ships even when the build fails and
# out.tgz is never made; job.sh copies /root/diag into out.tgz. Numbers, process names, and the kernel OOM lines (pid, uid, cgroup, sizes) only: box.log ships unscanned.
mkdir -p /root/diag
cat > /root/memwatch.sh <<'MW'
#!/bin/bash
D=/root/diag; : > "$D/peak.txt"; seen=0; mina=999999; mint=-; last=0; low=0
echo "memwatch start $(date -u +%T): $(nproc) cpu; $(free -m | awk '/^Mem:/{printf "mem %s MiB", $2} /^Swap:/{printf ", swap %s MiB", $2}')"
while :; do
  now=$(date -u +%s); a=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo)
  [ "$a" -lt "$mina" ] && { mina=$a; mint=$(date -u +%T); }
  cat /proc/[0-9]*/status 2> /dev/null | awk '/^Name:/{n=$2} /^VmHWM:/{print n, int($2/1024)}' | cat "$D/peak.txt" - | awk '{if ($2 > m[$1]) m[$1] = $2} END {for (k in m) print k, m[k]}' | sort -k2,2nr | head -12 > "$D/peak.tmp" && mv "$D/peak.tmp" "$D/peak.txt"
  echo "$(date -u +%T) avail $a" >> "$D/mem.log"
  n=$(dmesg 2> /dev/null | grep -ciE 'out of memory|oom-kill|killed process'); n=${n:-0}
  if [ "$n" -gt "$seen" ]; then dmesg | grep -iE 'out of memory|oom-kill|killed process' | tail -n $((n - seen)) | sed 's/^/memwatch OOM: /' | tee -a "$D/oom.log"; seen=$n; fi
  if [ "$a" -lt 150 ] && [ "$low" = 0 ]; then echo "memwatch $(date -u +%T) LOW: MemAvailable $a MiB"; low=1; fi
  if [ $((now - last)) -ge 30 ]; then echo "memwatch $(date -u +%T) avail $a MiB, min $mina MiB at $mint; peak rss: $(head -4 "$D/peak.txt" | awk '{printf "%s %s MiB; ", $1, $2}')"; last=$now; fi
  sleep 5
done
MW
bash /root/memwatch.sh &
echo "limit: a root memory watcher (memwatch, #2034) runs for the whole box life; it is a diagnostic, not a prerequisite" >> "$F"
echo "prep ok"

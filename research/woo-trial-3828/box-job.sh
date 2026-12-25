#!/bin/bash
# The job of the throwaway client box (tools/box). It holds only the trial's own keys, from creds.env.
# Replace __TRIAL_SHA__ with the 40-hex main commit that holds the harness to run, then read the file back.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git python3 >/dev/null
git clone -q https://github.com/skyphusion-labs/pagefeather /root/pf
PIN=__TRIAL_SHA__
git -C /root/pf checkout -q "$PIN"
# A branch name or a short id would check out too. Only the full commit id passes.
[ "$(git -C /root/pf rev-parse HEAD)" = "$PIN" ] || { echo "the checkout is not the pinned commit" >&2; exit 1; }
mkdir -p /root/out
for _ in $(seq 1 240); do [ -f /root/creds.env ] && break; sleep 15; done
[ -f /root/creds.env ]
rc=0
# tools/box makes this url for every job. campaign.py puts each finished case there.
export PF_PROGRESS_CFG=/root/progress.cfg PF_PROGRESS_FILE=/root/progress.json
python3 -I /root/pf/research/woo-trial-3828/campaign.py /root/creds.env /root/results || rc=$?
# Results and logs only. The configs with the keys are in /root/results.private and are not packed.
tar -C /root -czf /root/out/results.tgz results
exit "$rc"

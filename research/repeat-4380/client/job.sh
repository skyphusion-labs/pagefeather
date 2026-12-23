# The job of one window, run by guest.py on the client machine as `bash job.sh`. warm.py, load.py and config.json are
# beside it (payload.py packs them). PF_OUT takes the results. PF_QUOTA_STOP is the guest's stop marker.
set -euo pipefail
rc=0
python3 -B warm.py config.json "$PF_OUT/warm.json" || rc=$?
if [ "$rc" = 0 ]; then
  python3 -B load.py config.json "$PF_OUT/client.json"
  python3 -B -c 'import json, os, sys; sys.exit(75 if json.load(open(os.environ["PF_OUT"] + "/client.json"))["quota_stop"] else 0)' || rc=$?
fi
if [ "$rc" = 75 ]; then
  touch "$PF_QUOTA_STOP"
fi
exit "$rc"

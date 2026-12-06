#!/usr/bin/env python3
"""Reads the JSON of GET .../tokens/verify on stdin; checks that the token outlives the job's own time budget (RV-1629c).
Exit 0: expires later than now + budget. Exit 4: expires earlier (the job refuses to start). Exit 5: no readable expiry (the job
goes on and says so: the token must outlive the run and this check could not confirm it). Prints one line, never a token."""
import argparse, json, sys
from datetime import datetime, timezone

ap = argparse.ArgumentParser()
ap.add_argument("--budget", type=int, required=True, help="seconds the job may need")
ap.add_argument("--now", type=float, default=None, help="test hook: the epoch to compare against")
a = ap.parse_args()
now = a.now if a.now is not None else datetime.now(timezone.utc).timestamp()
try:
    exp = json.load(sys.stdin)["result"].get("expires_on")
    t = datetime.fromisoformat(exp.replace("Z", "+00:00")).timestamp() if exp else None
except Exception:
    t = None
if t is None:
    print("token expiry: NOT READABLE (no expires_on in the verify answer); the token must outlive the run, this was not checked")
    sys.exit(5)
left = int(t - now)
if left < a.budget:
    print("token expiry: expires in %d s, the job needs %d s: refused" % (left, a.budget))
    sys.exit(4)
print("token expiry: expires in %d s, the job needs up to %d s: ok" % (left, a.budget))

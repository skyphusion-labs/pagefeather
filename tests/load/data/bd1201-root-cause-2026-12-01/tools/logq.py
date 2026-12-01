#!/usr/bin/env python3
"""logq.py FROM_ISO TO_ISO [--calc] : Workers Logs events for site-bd1201, JSON lines to stdout (redacted: no query strings)."""
import json, os, sys, urllib.request, urllib.error, datetime, re
acct = os.environ["ACCOUNT_ID"]; tok = os.environ["CLOUDFLARE_API_TOKEN"]
def ms(s): return int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)
def q(body):
    r = urllib.request.Request("https://api.cloudflare.com/client/v4/accounts/%s/workers/observability/telemetry/query" % acct,
        data=json.dumps(body).encode(), method="POST", headers={"Authorization": "Bearer " + tok, "content-type": "application/json"})
    try:
        return json.load(urllib.request.urlopen(r, timeout=120))
    except urllib.error.HTTPError as e:
        return {"success": False, "status": e.code, "body": e.read()[:300].decode()}
svc = os.environ.get("SVC", "site-bd1201")
t0, t1 = ms(sys.argv[1]), ms(sys.argv[2])
filters = [{"key": "$metadata.service", "operation": "eq", "type": "string", "value": svc}]
extra = os.environ.get("MFILTER")
if extra:
    filters.append({"key": "m", "operation": "eq", "type": "string", "value": extra})
body = {"queryId": "bd1201", "timeframe": {"from": t0, "to": t1}, "view": "events", "limit": int(os.environ.get("LIMIT", "2000")),
        "parameters": {"datasets": ["cloudflare-workers"], "filters": filters}}
d = q(body)
if not d.get("success"):
    print(json.dumps(d)[:500], file=sys.stderr); sys.exit(1)
evs = ((d.get("result") or {}).get("events") or {}).get("events") or []
for e in evs:
    print(json.dumps(e, separators=(",", ":")))
print("events=%d" % len(evs), file=sys.stderr)

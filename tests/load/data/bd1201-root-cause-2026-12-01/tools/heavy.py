#!/usr/bin/env python3
"""heavy.py N [tag] : one POST wc/v3/products/batch creating N simple products, with x-mem-ledger and x-perf-id. Prints status, wall, selected headers. Never prints credentials."""
import base64, json, os, shlex, sys, time, urllib.request, urllib.error
B = "https://wp-bd1201.skyphusion.workers.dev"
cred = {}
for l in open(os.path.expanduser("~/scratch/bd1201-rc/seed1/creds.env")):
    l = l.strip()
    if l.startswith("export "):
        k, _, v = l[7:].partition("="); cred[k] = shlex.split(v)[0] if v else ""
auth = "Basic " + base64.b64encode((cred["WP_USERNAME"] + ":" + cred["WP_PASSWORD"]).encode()).decode()
spike = open(os.path.expanduser("~/scratch/bd1201-rc/spike.txt")).read().strip()
n = int(sys.argv[1]); tag = sys.argv[2] if len(sys.argv) > 2 else "h"
body = json.dumps({"create": [{"name": "bd1201 %s %d" % (tag, i), "type": "simple", "regular_price": "9.99", "description": "x" * 400} for i in range(n)]}).encode()
pid = "bd1201-%s-%d" % (tag, n)
req = urllib.request.Request(B + "/wp-json/wc/v3/products/batch", data=body, method="POST", headers={"Authorization": auth, "content-type": "application/json", "x-spike-token": spike, "x-mem-ledger": "1", "x-perf-id": pid, "user-agent": "bd1201-rollins/1"})
t = time.time()
try:
    r = urllib.request.urlopen(req, timeout=180); st = r.status; h = r.headers
except urllib.error.HTTPError as e:
    st = e.code; h = e.headers
print(json.dumps({"n": n, "pid": pid, "status": st, "s": round(time.time() - t, 1), **{k: h.get(k) for k in ("x-wasm-mib", "x-isolate-reset", "x-write-loss", "x-pf-call", "x-d1-failures")}}))

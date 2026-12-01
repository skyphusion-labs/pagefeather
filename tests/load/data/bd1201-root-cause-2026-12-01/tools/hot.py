#!/usr/bin/env python3
"""hot.py SECONDS : light GET /wp-json/ every 10 s (keeps the isolate hot). Prints status and x-wasm-mib per request."""
import sys, time, urllib.request, urllib.error
B = "https://wp-bd1201.skyphusion.workers.dev"
end = time.time() + int(sys.argv[1]); i = 0
while time.time() < end:
    i += 1
    r = urllib.request.Request(B + "/wp-json/?hot=%d" % i, headers={"user-agent": "bd1201-rollins/1", "cache-control": "no-cache"})
    try:
        x = urllib.request.urlopen(r, timeout=60); st = x.status; h = x.headers
    except urllib.error.HTTPError as e:
        st = e.code; h = e.headers
    print(time.strftime("%H:%M:%S", time.gmtime()), st, h.get("x-wasm-mib"), h.get("x-isolate-reset"), h.get("x-write-loss"), flush=True)
    time.sleep(10)

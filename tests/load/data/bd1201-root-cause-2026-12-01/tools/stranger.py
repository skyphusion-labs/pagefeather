#!/usr/bin/env python3
"""stranger.py SECONDS WORKERS : logged-out GETs only, uncached via a changing query. Prints a status histogram."""
import sys, time, threading, collections, urllib.request, urllib.error
B = "https://wp-bd1201.skyphusion.workers.dev"
paths = ["/?s=bd1201&nc=%d", "/shop/?orderby=price&nc=%d", "/wp-json/wc/store/v1/products?per_page=20&nc=%d", "/cart/?nc=%d", "/?p=1&nc=%d", "/wp-json/wp/v2/posts?nc=%d", "/my-account/?nc=%d"]
end = time.time() + int(sys.argv[1]); H = collections.Counter(); lock = threading.Lock(); n = [0]
def w(k):
    i = 0
    while time.time() < end:
        i += 1
        with lock: n[0] += 1; c = n[0]
        r = urllib.request.Request(B + paths[(c + k) % len(paths)] % c, headers={"user-agent": "bd1201-rollins/1", "cache-control": "no-cache"})
        try:
            x = urllib.request.urlopen(r, timeout=60); st = x.status; rs = x.headers.get("x-isolate-reset"); wl = x.headers.get("x-write-loss")
        except urllib.error.HTTPError as e:
            st = e.code; rs = e.headers.get("x-isolate-reset"); wl = e.headers.get("x-write-loss")
        except Exception as e:
            st = type(e).__name__; rs = wl = None
        with lock: H[(st, rs, wl)] += 1
        time.sleep(0.5)
ts = [threading.Thread(target=w, args=(k,)) for k in range(int(sys.argv[2]))]
[t.start() for t in ts]; [t.join() for t in ts]
print(sum(H.values()), dict(H))

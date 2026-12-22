#!/usr/bin/env python3
# Request runner for the #1373 test plan. Env: ORIGIN, SPIKE_TOKEN (never written).
# usage: run.py <arm> <stage>   stage: quick | one650 | full
import http.client, json, os, random, sys, threading, time, uuid
from urllib.parse import urlsplit

arm, stage = sys.argv[1], sys.argv[2]
HOST = urlsplit(os.environ["ORIGIN"]).netloc
TOKEN = os.environ["SPIKE_TOKEN"]
OUT = open(f"results-{arm}-{stage}.jsonl", "a")
LOCK = threading.Lock()
STORE = threading.Semaphore(3)
COOKIE = "woocommerce_items_in_cart=1; woocommerce_cart_hash=probe"

def now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

def rec(**kw):
    with LOCK:
        OUT.write(json.dumps(kw) + "\n")
        OUT.flush()

def get(key, cookie=False, force=None):
    pid = str(uuid.uuid4())
    h = {"accept": "text/html", "user-agent": "pf-probe", "accept-encoding": "identity", "x-pf-probe": pid}
    if cookie:
        h["cookie"] = COOKIE
    if force:
        h["x-pf-force-error"] = force
        h["x-pf-force-token"] = TOKEN
    t = now()
    try:
        c = http.client.HTTPSConnection(HOST, timeout=90)
        c.request("GET", "/?pfk=" + key, headers=h)
        r = c.getresponse()
        body = r.read().decode("utf-8", "replace")
        g = r.getheader
        out = dict(t=t, id=pid, status=r.status, cf=g("cf-cache-status"), age=g("age"), stamp=g("x-pf-rendered"),
                   edgecc=g("x-pf-edge-cc"), ep=g("x-entrypoint"), forced=g("x-pf-forced"),
                   colo=(g("cf-ray") or "-").split("-")[-1])
        if r.status != 200:
            out["body"] = ("error code: 1101" if "1101" in body else body[:200]).strip()
        c.close()
        return out
    except Exception as e:
        # Type only (#3987): the message of a bad header value holds the value, which can be the token.
        return dict(t=t, id=pid, status=0, body=type(e).__name__)

def own_error(r, mode):
    if mode == "500":
        return r.get("status") == 500 and r.get("forced") == "500"
    return r.get("status") == 500 and r.get("body") == "error code: 1101"

def key():
    return f"{arm}-{stage}-" + "%012x" % random.getrandbits(48)

def warm():
    ok, n, start = 0, 0, time.time()
    while ok < 5:
        r = get(key())
        n += 1
        if r["status"] == 200:
            ok += 1
        else:
            ok = 0
            rec(kind="warm-failure", arm=arm, n=n, **r)
            time.sleep(3)
        if time.time() - start > 600:
            rec(kind="warm-gave-up", arm=arm, n=n)
            sys.exit("warm: no 5 stable 200 in 600 s")
    rec(kind="warm-ok", arm=arm, requests=n, seconds=round(time.time() - start), t=now())

def store(k):
    with STORE:
        a = get(k)
        stored_at = time.time()
        time.sleep(1)
        b = get(k)
    return a, b, stored_at

def case(rnd, who, mode, age):
    k = key()
    g1, g2, at = store(k)
    wait = at + age - time.time()
    if wait > 0:
        time.sleep(wait)
    f = get(k, cookie=(who == "cookie"), force=mode)
    time.sleep(2)
    after = get(k)
    s = g1.get("stamp")
    result = "copy" if s and f.get("stamp") == s else "own-error" if own_error(f, mode) else "other"
    rec(kind="case", arm=arm, round=rnd, who=who, mode=mode, age_s=age, key=k, repeats=bool(s) and g2.get("stamp") == s,
        result=result, g1=g1, g2=g2, forced=f, after=after)

def controls(rnd, ages):
    k = key()
    g1, g2, _ = store(k)
    rec(kind="control-A", arm=arm, round=rnd, g1=g1, g2=g2, cookie=get(k, cookie=True))
    for mode in ("500", "throw"):
        for who in ("cookie", "guest"):
            r = get(key(), cookie=(who == "cookie"), force=mode)
            rec(kind="control-B" if who == "cookie" else "control-C", arm=arm, round=rnd, mode=mode,
                ok=own_error(r, mode), req=r)

def control_d(rnd, age):
    k = key()
    g1, g2, at = store(k)
    time.sleep(max(0, at + age - time.time()))
    a = get(k)
    time.sleep(2)
    rec(kind="control-D", arm=arm, round=rnd, age_s=age, g1=g1, g2=g2, at_age=a, after=get(k))

threads = []
def go(fn, *a):
    t = threading.Thread(target=fn, args=a)
    t.start()
    threads.append(t)

warm()
if stage == "one650":
    go(case, 1, "cookie", "500", 650)
else:
    ages = [0, 60] if stage == "quick" else [0, 60, 650]
    for rnd in (1, 2, 3):
        go(controls, rnd, ages)
        for mode in ("500", "throw"):
            for age in ages:
                go(case, rnd, "cookie", mode, age)
                if stage == "full" and age:
                    go(case, rnd, "guest", mode, age)
        for age in ages:
            if age:
                go(control_d, rnd, age)
for t in threads:
    t.join()
print("done", arm, stage, now())

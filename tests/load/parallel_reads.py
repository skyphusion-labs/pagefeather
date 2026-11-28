#!/usr/bin/env python3
"""Parallel REST reads, client-told against a quiet read (#1042; rr1128 exit criterion 1).

  B=https://<site> ADMIN_PASSWORD=... SPIKE_TOKEN=... OUT=runs/reads.jsonl \\
    python3 -I tests/load/parallel_reads.py

A read changes nothing, so "the database read back" is the same route read once with the site quiet
(the baseline). Each round sends READERS parallel logged-in reads (a block-editor load: users/me,
taxonomies, global-styles, a product search, the posts list) and, with WRITERS above 0, the same
number of editors saving a draft at the same time. For every read:
  200 and its body equal to the baseline    ok
  200 and a different body                  DIFFERENT (checked by hand: a write in the window can change a list)
  503 or 5xx                                failed (the headers x-sql-failure, x-write-loss, x-isolate-reset are kept)
  no answer                                 noanswer
Exit 0 when every read in every round is ok or DIFFERENT-by-write and none got no answer; a 5xx is
REPORTED and exits 1, because the issue says concurrent reads answer 200. One JSON line per read and one
summary per round go to OUT. Headers and a body hash only, never a body. Throwaway sites only.
Settings: ROUNDS 10, READERS 12, WRITERS 0, TIMEOUT 120.
"""
import hashlib, json, os, sys, threading, uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "spikes", "b2-wordpress", "tests"))
for k in ("B", "ADMIN_PASSWORD", "SPIKE_TOKEN", "OUT"):
    if not os.environ.get(k):
        sys.exit("parallel-reads: set %s" % k)
import break_lib as BL

ROUNDS = int(os.environ.get("ROUNDS", "10"))
READERS = int(os.environ.get("READERS", "12"))
WRITERS = int(os.environ.get("WRITERS", "0"))
RUN = uuid.uuid4().hex[:6]
ROUTES = ["/wp/v2/users/me?context=edit", "/wp/v2/taxonomies?context=edit", "/wp/v2/types?context=edit",
          "/wp/v2/posts?per_page=3&context=edit&orderby=id&order=asc", "/wp/v2/settings",
          "/wp/v2/categories?per_page=5&context=edit", "/wp/v2/product?context=edit&search=a&per_page=3&orderby=id&order=asc"]
KEEP = ("x-sql-failure", "x-write-loss", "x-isolate-reset", "x-wasm-mib", "retry-after")
lock = threading.Lock()
OUT = open(os.environ["OUT"], "a")


def emit(row):
    with lock:
        OUT.write(json.dumps(row, sort_keys=True) + "\n"); OUT.flush()


def digest(body):
    return hashlib.sha256(body).hexdigest()[:16]


def main():
    base_o = BL.login()
    base = {}
    for route in ROUTES:
        r = BL.rest(base_o, route)
        base[route] = (r["code"], digest(r["body"]))
    print("baseline: %s" % {k: v[0] for k, v in base.items()}, flush=True)
    bad = noans = diff = 0
    for rnd in range(1, ROUNDS + 1):
        readers = [BL.login() for _ in range(READERS)]
        writers = [BL.login() for _ in range(WRITERS)]
        res = []
        def read(i):
            route = ROUTES[i % len(ROUTES)]
            r = BL.rest(readers[i], route)
            res.append((route, r))
        def write(i):
            BL.rest(writers[i], "/wp/v2/posts", {"title": "pr %s r%d w%d" % (RUN, rnd, i), "status": "draft"}, "POST")
        ths = [threading.Thread(target=read, args=(i,)) for i in range(READERS)] + [threading.Thread(target=write, args=(i,)) for i in range(WRITERS)]
        for t in ths:
            t.start()
        for t in ths:
            t.join()
        tally = {"ok": 0, "DIFFERENT": 0, "failed": 0, "noanswer": 0}
        for route, r in res:
            h = r.get("h") or {}
            if r["code"] == "EXC":
                v = "noanswer"
            elif r["code"] == 200:
                v = "ok" if digest(r["body"]) == base[route][1] else "DIFFERENT"
            else:
                v = "failed"
            tally[v] += 1
            emit({"round": rnd, "run": RUN, "route": route, "status": r["code"], "s": r.get("s"), "verdict": v,
                  "headers": {k: h.get(k) for k in KEEP if h and h.get(k) is not None}, "body_sha": digest(r["body"])})
        bad += tally["failed"]; noans += tally["noanswer"]; diff += tally["DIFFERENT"]
        emit({"round": rnd, "run": RUN, "summary": tally})
        print("round %d: %s" % (rnd, json.dumps(tally, sort_keys=True)), flush=True)
    print("parallel-reads: %d rounds x %d readers (%d writers): failed %d, no answer %d, different %d" % (ROUNDS, READERS, WRITERS, bad, noans, diff), flush=True)
    sys.exit(1 if (bad or noans) else 0)


main()

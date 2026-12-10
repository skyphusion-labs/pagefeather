#!/usr/bin/env python3
# ab1210 (#2153 step 2, #2154): the two answers a cache run keeps as evidence, in one JSON file the box job ships.
#   1. ONE x-oc-stats header of a draft save (POST /wp/v2/posts, status draft), then the draft is deleted.
#   2. The GET /_ocversions answer.
# Usage: B=https://<site> ADMIN_PASSWORD=... SPIKE_TOKEN=... python3 -I tests/conformance/oc-evidence.py <out.json>
# Both answers are operator-only (x-oc-stats and /_ocversions need SPIKE_TOKEN). The file holds counters and the signal state, never a
# token, cookie, password or body; the box job redacts and scans it like every other shipped file (.json is on the output allowlist).
# A missing header or a non-200 answer is written into the file AND fails the run (exit 3): an absent answer must not read like a kept one.
import json, os, sys
here = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, os.path.join(here, "..", "..", "runtime", "tests"))
from break_lib import login, rest, req


def parse(v):
    try:
        return json.loads(v)
    except Exception:
        return None


def main(out):
    if not os.environ.get("SPIKE_TOKEN"):
        print("oc-evidence: no SPIKE_TOKEN: x-oc-stats and /_ocversions are operator-only")
        return 2
    o = login()
    res = {"v": 1, "draft_save": {}, "ocversions": {}}
    made = None
    try:
        r = rest(o, "/wp/v2/posts", {"title": "oc-evidence draft", "content": "oc-evidence", "status": "draft"})
        d = parse(r["body"].decode("utf-8", "replace")) or {}
        made = d.get("id") if r["code"] == 201 else None
        h = r.get("h") or {}
        raw = h.get("x-oc-stats") if hasattr(h, "get") else None
        res["draft_save"] = {"http": r["code"], "x_oc_stats_present": bool(raw), "x_oc_stats": parse(raw) if raw else None}
    finally:
        if made:
            dr = rest(o, f"/wp/v2/posts/{made}?force=true", method="DELETE")
            res["draft_save"]["draft_deleted_http"] = dr["code"]
    v = req(o, "/_ocversions")
    res["ocversions"] = {"http": v["code"], "answer": parse(v["body"].decode("utf-8", "replace")) if v["code"] == 200 else None}
    with open(out, "w") as f:
        json.dump(res, f, indent=1, sort_keys=True)
        f.write("\n")
    ds, ov = res["draft_save"], res["ocversions"]
    ok = ds.get("http") == 201 and ds.get("x_oc_stats_present") and ds.get("draft_deleted_http") == 200 and ov["http"] == 200 and ov["answer"] is not None
    print("oc-evidence: draft save HTTP %s, x-oc-stats %s, draft deleted HTTP %s, /_ocversions HTTP %s: %s" % (
        ds.get("http"), "present" if ds.get("x_oc_stats_present") else "ABSENT", ds.get("draft_deleted_http"), ov["http"], "kept" if ok else "NOT kept"))
    return 0 if ok else 3


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: oc-evidence.py <out.json>")
        sys.exit(2)
    sys.exit(main(sys.argv[1]))

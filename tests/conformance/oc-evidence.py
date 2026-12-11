#!/usr/bin/env python3
# ab1210 (#2153 step 2, #2154): the two answers a cache run keeps as evidence, in one JSON file the box job ships.
#   1. ONE x-oc-stats header of a draft save (POST /wp/v2/posts, status draft), then the draft is deleted.
#   2. The GET /_ocversions answer.
# Usage: B=https://<site> ADMIN_PASSWORD=... SPIKE_TOKEN=... python3 -I tests/conformance/oc-evidence.py <out.json>
# Both answers are operator-only (x-oc-stats and /_ocversions need SPIKE_TOKEN). The file holds counters and the signal state, never a
# token, cookie, password or body; the box job redacts and scans it like every other shipped file (.json is on the output allowlist).
# A missing or invalid answer fails the run (exit 3). Keep the HTTP status and omit the invalid value.
import json, math, os, sys
here = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, os.path.join(here, "..", "..", "runtime", "tests"))
from break_lib import login, rest, req


def parse(v):
    try:
        return json.loads(v)
    except Exception:
        return None


def counter(value):
    return type(value) is int and value >= 0


def counts(value):
    # Table and group counts are deltas. A counter reset can make a delta negative.
    return isinstance(value, dict) and all(type(n) is int for n in value.values())


def valid_stats(value):
    if not isinstance(value, dict):
        return False
    ms = value.get("dbMs")
    return (
        all(counter(value.get(key)) for key in ("dbN", "ocKeys", "ocKiB"))
        and (counter(ms) or (type(ms) is float and math.isfinite(ms) and ms >= 0))
        and counts(value.get("tables"))
        and counts(value.get("groups"))
        and ("l2w" not in value or counts(value["l2w"]))
    )


def valid_versions(value):
    if not isinstance(value, dict) or value.get("ok") is not True:
        return False
    if value.get("objectCacheVersions") not in ("on", "off"):
        return False
    if type(value.get("table")) is not bool or type(value.get("complete")) is not bool:
        return False
    if "versions" not in value:
        return False
    versions = value["versions"]
    # Both status functions can return null if the table is absent or its rows could not be read.
    if versions is not None and not isinstance(versions, dict):
        return False
    if "signal" in value or "scheme" in value:
        return value.get("signal") == value.get("scheme") == "seqlock" and (
            versions is None or all(
                isinstance(row, dict) and counter(row.get("v")) and counter(row.get("writers"))
                and type(row.get("hot")) is bool for row in versions.values()
            )
        )
    triggers = value.get("triggers")
    return isinstance(triggers, list) and all(isinstance(name, str) for name in triggers) and (
        versions is None or all(counter(n) for n in versions.values())
    )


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
        made = d.get("id") if r["code"] == 201 and isinstance(d, dict) else None
        h = r.get("h") or {}
        raw = h.get("x-oc-stats") if hasattr(h, "get") else None
        stats = parse(raw) if raw else None
        stats_ok = valid_stats(stats)
        res["draft_save"] = {"http": r["code"], "x_oc_stats_present": bool(raw), "x_oc_stats": stats if stats_ok else None}
    finally:
        if made:
            dr = rest(o, f"/wp/v2/posts/{made}?force=true", method="DELETE")
            res["draft_save"]["draft_deleted_http"] = dr["code"]
    v = req(o, "/_ocversions")
    answer = parse(v["body"].decode("utf-8", "replace")) if v["code"] == 200 else None
    versions_ok = valid_versions(answer)
    res["ocversions"] = {"http": v["code"], "answer": answer if versions_ok else None}
    with open(out, "w") as f:
        json.dump(res, f, indent=1, sort_keys=True)
        f.write("\n")
    ds, ov = res["draft_save"], res["ocversions"]
    ok = ds.get("http") == 201 and stats_ok and ds.get("draft_deleted_http") == 200 and ov["http"] == 200 and versions_ok
    stats_status = "valid" if stats_ok else ("INVALID" if ds["x_oc_stats_present"] else "ABSENT")
    versions_status = "valid" if versions_ok else "INVALID"
    print("oc-evidence: draft save HTTP %s, x-oc-stats %s, draft deleted HTTP %s, /_ocversions HTTP %s %s: %s" % (
        ds.get("http"), stats_status, ds.get("draft_deleted_http"), ov["http"], versions_status, "kept" if ok else "NOT kept"))
    return 0 if ok else 3


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: oc-evidence.py <out.json>")
        sys.exit(2)
    sys.exit(main(sys.argv[1]))

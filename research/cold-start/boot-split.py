#!/usr/bin/env python3
"""Cold start split from the perf lines already in the pagefeather repository. Read only.

    python3 boot-split.py <path to a pagefeather checkout>

Approach A sets only, plus the b-dosql set (b13), which has no bootPh. Medians.
"""
import glob, gzip, json, os, statistics as st, sys

root = os.path.join(sys.argv[1], "docs/results-raw")
SETS = {
    "rc1212-b11 approach A": ["rc1212/perf-b11.jsonl.gz"],
    "rc1212-b12 WfP kind a": ["rc1212/perf-b12.jsonl.gz"],
    "az1212": ["az1212/perf-*.gz"],
    "ab1210 windows 1 to 3": ["ab1210/w*/perf-*.gz"],
}
SCREENS = ["/", "/wp-admin/", "/wp-admin/edit.php", "/wp-admin/admin.php"]


def load(patterns):
    out = []
    for p in patterns:
        for f in sorted(glob.glob(os.path.join(root, p))):
            with gzip.open(f, "rt") as h:
                out += [json.loads(x) for x in h if x.strip()]
    return out


def med(rows, key):
    xs = [key(r) for r in rows]
    return round(st.median(xs)) if xs else None


for name, pats in SETS.items():
    rows = load(pats)
    cold = [r for r in rows if r.get("boot") == 1 and "bootPh" in r]
    timed = [r for r in cold if r.get("wallMs")]
    share = st.median(r["bootPh"]["total"] / r["wallMs"] for r in timed)
    print(f"{name}: {len(cold)} cold of {len(rows)}; PHP start {med(cold, lambda r: r['bootPh']['total'])} ms; "
          f"request {med(timed, lambda r: r['wallMs'])} ms; share {share:.1%}")
    if not name.startswith("rc1212"):
        continue
    for path in SCREENS:
        sel = [r for r in rows if r.get("path") == path and r.get("method") == "GET" and "wallMs" in r]
        c, w = [r for r in sel if r["boot"] == 1], [r for r in sel if r["boot"] == 0]
        if not c or not w:
            continue
        cw, cd = med(c, lambda r: r["wallMs"]), med(c, lambda r: r["dbMs"])
        ww, wd = med(w, lambda r: r["wallMs"]), med(w, lambda r: r["dbMs"])
        # room = half the cold page, less the cold database wait, less the warm page without its database wait
        print(f"   {path}: cold {cw} (db {cd}, n {len(c)}), warm {ww} (db {wd}, n {len(w)}), room {round(cw / 2 - cd - (ww - wd))} ms")

rows = load(["rc1212/perf-b13.jsonl.gz"])
cold = [r for r in rows if r.get("boot") == 1]
print(f"rc1212-b13 b-dosql: {len(cold)} cold of {len(rows)}; start {med(cold, lambda r: r['bootWaitMs'])} ms; "
      f"phpMs {med(cold, lambda r: r['phpMs'])}; pack fetches {med(cold, lambda r: r['rfN'])}; "
      f"MiB {med(cold, lambda r: r['rfKiB'] / 1024)}")

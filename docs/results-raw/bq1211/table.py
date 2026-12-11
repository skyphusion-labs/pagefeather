#!/usr/bin/env python3
"""bq1211 item 4 (#2202): per-candidate table from the probe CSV.

Usage: python3 -I table.py bq1211.csv.txt.gz
p50 and p90 are nearest rank (the value at rank ceil(p x n)), as in the runner.
"""
import csv, gzip, math, sys


def q(v, p):
    v = sorted(v)
    return v[max(0, math.ceil(p * len(v)) - 1)] if v else None


def main(path):
    with gzip.open(path, "rt", newline="") as f:
        rows = list(csv.DictReader(f))

    def sel(**kw):
        out = []
        for r in rows:
            ok = True
            for k, want in kw.items():
                if k == "first":
                    ok = ok and ((r["pos"] == "0") == want)
                elif callable(want):
                    ok = ok and want(r[k])
                else:
                    ok = ok and r[k] == want
            if ok:
                out.append(int(r["wait_ms"]))
        return out

    lines = [
        ("0 floor: cold isolate, later statements, burn none+pre", sel(temp="cold", first=False, burn=lambda b: b != "during")),
        ("1 new connection: cold, order, none, first", sel(temp="cold", mode="order", burn="none", first=True)),
        ("1 new connection: cold, order, none, later", sel(temp="cold", mode="order", burn="none", first=False)),
        ("1 warm isolate: order, none, first", sel(temp="warm", mode="order", burn="none", first=True)),
        ("1 warm isolate: order, none, later", sel(temp="warm", mode="order", burn="none", first=False)),
        ("2 big first result: cold, size, none, first (big)", sel(temp="cold", mode="size", burn="none", first=True)),
        ("2 big later result: cold, size, none, later big", sel(temp="cold", mode="size", burn="none", label="big", first=False)),
        ("3 burn pre: cold, order, first", sel(temp="cold", mode="order", burn="pre", first=True)),
        ("3 burn pre: cold, order, later", sel(temp="cold", mode="order", burn="pre", first=False)),
        ("3 burn pre: cold, size, first (big)", sel(temp="cold", mode="size", burn="pre", first=True)),
        ("3 burn during: cold, order, first (clock limit #2112)", sel(temp="cold", mode="order", burn="during", first=True)),
        ("3 burn during: cold, order, later", sel(temp="cold", mode="order", burn="during", first=False)),
    ]
    print(f"{'candidate / cell':58s} {'n':>5s} {'p50':>5s} {'p90':>5s}")
    for name, v in lines:
        print(f"{name:58s} {len(v):5d} {q(v, .5)!s:>5s} {q(v, .9)!s:>5s}")

    reqs = [r for r in rows if r["pos"] == "0"]
    cold = [r for r in reqs if r["temp"] == "cold"]
    conn = [int(r["connect_ms"]) for r in cold]
    print()
    print(f"requests {len(reqs)}, cold {len(cold)}, distinct isolates {len({r['iso'] for r in rows})}")
    print(f"connect_ms on a cold isolate: n {len(conn)} p50 {q(conn, .5)} p90 {q(conn, .9)}")


if __name__ == "__main__":
    main(sys.argv[1])

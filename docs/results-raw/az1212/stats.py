#!/usr/bin/env python3
"""az1212: per-run statements per request (p50, mean) and DB ms per statement from projected perf lines.
Usage: stats.py <label> <projected.txt> [fromMs toMs]. Counts every perf line with dbN > 0; prints n."""
import json, sys, statistics as st
lab, p = sys.argv[1], sys.argv[2]; lo, hi = (int(sys.argv[3]), int(sys.argv[4])) if len(sys.argv) > 4 else (0, 1 << 62)
R = [json.loads(l) for l in open(p)]; R = [r for r in R if lo <= (r.get('ts') or 0) <= hi]
def row(name, g):
    g = [r for r in g if (r.get('dbN') or 0) > 0]
    if not g: return f"{lab} {name}: n 0"
    n = [r['dbN'] for r in g]; ms = sum(r.get('dbMs') or 0 for r in g)
    return (f"{lab} {name}: req {len(g)} stmts/req p50 {st.median(n):.0f} mean {st.mean(n):.1f} "
            f"stmts {sum(n)} dbMs/stmt {ms/sum(n):.2f} boot-share {sum(1 for r in g if r.get('boot'))/len(g):.2f}")
print(row('all', R)); print(row('warm', [r for r in R if not r.get('boot')])); print(row('boot', [r for r in R if r.get('boot')]))

#!/usr/bin/env python3
"""Tables for the mr1214 latency study (#2549), box w4, guest cells only. Reads files only, runs no request.

  python3 -I tests/load/attrib_tables.py --w4 <dir with the w4 outputs> --out docs/results-raw/mr1214-w4

Inputs (names as the box wrote them): results-a-c20.json, results-a-c100.json (attrib.py report), windows.txt (one JSON line per
cell run, UTC), steps.txt (step start epochs), azure-metrics-rc1212.json (PT1M) or azure-slim.json (this script writes the slim form:
timestamp and values only, no resource ids), mysql-status-a-c20.txt, mysql-status-a-c100.txt.
Outputs (Markdown plus azure-slim.json): guest-tables.md, errors-c20-vs-c100.md, ranked-p95.md.

Limits, printed into the tables: shares come from attrib.py bands (rows near p50 and near p95, shares add to 100 %); a row with no
joined Workers Logs line puts its whole server time in 'unattributed'; the raw per-request rows were not kept in the w4 outputs, so
nothing here can be re-cut by status code or by source.
"""
import argparse, calendar, json, os, re, sys, time

PARTS = ("network", "hop", "queue", "boot", "php", "db", "worker", "send", "unattributed")
SHOWN = ("network", "queue", "boot", "php", "db", "worker", "send", "unattributed")  # hop is b-dosql only
CFGS = ("a-c20", "a-c100")


def epoch(s):
    return calendar.timegm(time.strptime(s, "%Y-%m-%dT%H:%M:%SZ"))


def load_results(w4):
    return {c: json.load(open(os.path.join(w4, "results-%s.json" % c))) for c in CFGS}


def load_windows(w4):
    cut = None
    for line in open(os.path.join(w4, "steps.txt")):
        m = re.match(r"06 deploy-a-c100 rc \d+ start (\d+)", line)
        if m:
            cut = int(m.group(1))
    if cut is None:
        sys.exit("steps.txt has no step 06 deploy-a-c100 line: cannot split the windows by database")
    out = {c: [] for c in CFGS}
    for line in open(os.path.join(w4, "windows.txt")):
        if line.startswith("{"):
            w = json.loads(line)
            out["a-c100" if epoch(w["start_utc"]) >= cut else "a-c20"].append(w)
    return out


def load_azure(w4, out):
    full = os.path.join(w4, "azure-metrics-rc1212.json")
    slim = os.path.join(out, "azure-slim.json")
    if os.path.exists(full):
        d = json.load(open(full))
        s = {m["name"]["value"]: [{"t": p["timeStamp"], "max": p.get("maximum"), "total": p.get("total")} for p in m["timeseries"][0]["data"]]
             for m in d["value"]}
        json.dump(s, open(slim, "w"), indent=1)
    return json.load(open(slim))


def minutes(w):
    """The minute buckets a window touches (start and end minute both, so edge minutes are shared with the next cell)."""
    a, b = epoch(w["start_utc"]) // 60 * 60, epoch(w["end_utc"]) // 60 * 60
    return [a + 60 * i for i in range((b - a) // 60 + 1)]


def azure_cell(az, ws):
    """Per rep: aborted sum, cpu max, active-connection max over the minute buckets of that rep."""
    by = {m: {epoch(p["t"]): p for p in az[m]} for m in ("aborted_connections", "cpu_percent", "active_connections")}
    reps = []
    for w in ws:
        ab = cpu = act = 0.0
        for t in minutes(w):
            ab += (by["aborted_connections"].get(t) or {}).get("total") or 0
            cpu = max(cpu, (by["cpu_percent"].get(t) or {}).get("max") or 0)
            act = max(act, (by["active_connections"].get(t) or {}).get("max") or 0)
        reps.append((ab, cpu, act))
    return reps


def pct(x):
    return "%.0f%%" % (100 * x)


def rng(xs, f="%d"):
    lo, hi = min(xs), max(xs)
    return f % lo if lo == hi else (f + " to " + f) % (lo, hi)


def guest_cells(res, cls=None):
    return [c for c in res["cells"] if c["cls"].startswith("guest") and (cls is None or c["cls"] == cls)]


def order(c):
    return (c["cls"], c["phase"] != "cold", c["users"])


def guest_tables(res):
    L = ["# Guest cells, box w4, share of the p50 and p95 bands per part", "",
         "Source: results-a-c20.json and results-a-c100.json (attrib.py report). Run count = reps (a rep is one timed window); n = rows.",
         "p50 band = rows between the 40th and 60th percentile of total time; p95 band = 92nd to 98th. `b` is the band row count.",
         "`joined` = rows with a Workers Logs perf line. A row without one puts its whole server time in `unattributed`.", ""]
    for cfg in CFGS:
        L += ["## %s (%s)" % (cfg, "20 max connections" if cfg == "a-c20" else "100 max connections"), "",
              "floor (edge probe p50): %.1f ms" % (1000 * res[cfg]["floor_s"][cfg]), "",
              "| class | clients | phase | reps | n | errors | joined | p50 s | p95 s | band | b | " + " | ".join(SHOWN) + " | p50 ms: db, php, queue |",
              "|" + "---|" * (11 + len(SHOWN) + 1)]
        for c in sorted(guest_cells(res[cfg]), key=order):
            joined = c.get("sources", {}).get("a-log", 0)
            for b in ("p50", "p95"):
                x = c.get(b)
                if not x:
                    continue
                ms = ", ".join("%.0f" % x["ms"][k] for k in ("db", "php", "queue"))
                L.append("| %s | %d | %s | %d | %d | %d | %s | %.3f | %.3f | %s | %d | %s | %s |" % (
                    c["cls"], c["users"], c["phase"], c["reps"], c["n"], c["errors"],
                    "%d of %d (%s)" % (joined, c["ok"], pct(joined / c["ok"])), c["total_s"]["p50"], c["total_s"]["p95"], b, x["n"],
                    " | ".join(pct(x["shares"][k]) for k in SHOWN), ms))
        L.append("")
    L += ["Notes:",
          "- Users 5: only the warm-up rep (rep 0) ran; attrib.py report drops rep 0 by design. No 5-client row exists in w4.",
          "- Cold: only guest-uncached at 1 client, 1 rep, n=20, no joined log line (sources none). Cold at 5, 25, 50, 100 clients was not run.",
          "- guest-cached: the answer comes from the cache, no Worker timing line exists (sources none): only network, send and the lump `unattributed` (server and edge, not split) are readable.",
          "- `worker` reads 0 in every cell (in the sampled log lines wallMs equals boot plus php, so the Worker own non-PHP time is 0 by construction and is not readable).",
          "- p95 band row counts under 100 hold few rows: read those shares as rough."]
    return "\n".join(L) + "\n"


def errors_doc(res, wins, az, w4):
    L = ["# Error cause at load: 20 max connections (c20) against 100 (c100), guest-uncached, warm", "",
         "Same box, same head (PF_SHA 9a25aaec), same client, same cell order; only the database user differs. c20 ran first, then c100.", "",
         "## Client side (results-*.json)", "",
         "| clients | db | n | errors | error rate | status counts | p50 s | p95 s |", "|---|---|---|---|---|---|---|---|"]
    for u in (1, 25, 50, 100):
        for cfg in CFGS:
            c = [c for c in guest_cells(res[cfg], "guest-uncached") if c["users"] == u and c["phase"] == "warm"][0]
            L.append("| %d | %s | %d | %d | %.1f%% | %s | %.3f | %.3f |" % (u, cfg, c["n"], c["errors"], 100.0 * c["errors"] / c["n"],
                                                                          json.dumps(c["status"]), c["total_s"]["p50"], c["total_s"]["p95"]))
    L += ["", "## Azure server side (azure-metrics-rc1212.json, PT1M, per rep window; minute buckets, adjacent reps share edge minutes)", "",
          "| cell | clients | db | aborted conns per rep | CPU max % | active conns max |", "|---|---|---|---|---|---|"]
    for cls in ("guest-cached", "guest-uncached"):
        for u in (1, 25, 50, 100):
            for cfg in CFGS:
                ws = [w for w in wins[cfg] if w["cell"] == cls and w["users"] == u and w["phase"] == "warm" and w["rep"] > 0]
                if not ws:
                    continue
                r = azure_cell(az, ws)
                L.append("| %s | %d | %s | %s | %s | %s |" % (cls, u, cfg, rng([x[0] for x in r]), rng([x[1] for x in r], "%.0f"),
                                                             rng([x[2] for x in r])))
    L += ["", "## Server counters read by the box (mysql-status-*.txt, whole server since start, not per user)", ""]
    for cfg in CFGS:
        txt = open(os.path.join(w4, "mysql-status-%s.txt" % cfg)).read()
        ab = [int(x) for x in re.findall(r"^Aborted_connects\t(\d+)", txt, re.M)]
        mx = [int(x) for x in re.findall(r"^Max_used_connections\t(\d+)", txt, re.M)]
        e = len(re.findall(r"^ERROR 1226", txt, re.M))
        n = len(re.findall(r"^== ", txt, re.M))
        L.append("- %s: %d status reads, %d answered `ERROR 1226 max_user_connections (current value: 20)` (the status read used that run database user), "
                 "Aborted_connects seen %s, Max_used_connections seen %s." % (
                     cfg, n, e, ("%d to %d" % (min(ab), max(ab))) if ab else "none", ("%d to %d" % (min(mx), max(mx))) if mx else "none"))
    L += ["", "Notes:", "- The raw rows were not kept: no error body, so the error TEXT per request is not in w4 data. Only the status code counts are.",
          "- Status 404 and 500 and 503 appear only on c20."]
    return "\n".join(L) + "\n"


def ranked_doc(res):
    L = ["# Share of the p95 band by part, guest-uncached, warm", "",
         "Parts sorted by share. `unattributed` is time no channel read (see the limits in guest-tables.md); it ranks like a part but names no cause.", ""]
    for cfg in CFGS:
        for u in (25, 50, 100):
            c = [c for c in guest_cells(res[cfg], "guest-uncached") if c["users"] == u and c["phase"] == "warm"][0]
            x = c["p95"]
            rows = sorted(((k, x["shares"][k], x["ms"][k]) for k in SHOWN), key=lambda r: -r[1])
            L.append("- %s, %d clients, p95 %.3f s, p95-band mean %.3f s, b=%d: " % (cfg, u, c["total_s"]["p95"], x["total_mean_s"], x["n"]) +
                     "; ".join("%s %s (%.0f ms)" % (k, pct(s), ms) for k, s, ms in rows if s >= 0.005))
    return "\n".join(L) + "\n"


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--w4", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    os.makedirs(a.out, exist_ok=True)
    res, wins, az = load_results(a.w4), load_windows(a.w4), load_azure(a.w4, a.out)
    open(os.path.join(a.out, "guest-tables.md"), "w").write(guest_tables(res))
    open(os.path.join(a.out, "errors-c20-vs-c100.md"), "w").write(errors_doc(res, wins, az, a.w4))
    open(os.path.join(a.out, "ranked-p95.md"), "w").write(ranked_doc(res))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

#!/usr/bin/env python3
"""Tables for the mr1214 latency study (#2549), box w4, guest cells only. Reads files only, runs no request.

  python3 -I tests/load/attrib_tables.py --w4 <dir with the w4 outputs> --out docs/results-raw/mr1214-w4 \\
      [--w6 <dir with the w6 outputs> --out6 docs/results-raw/mr1214-w6]

--w6 adds box w6 (cell wa-c100, WfP approach A kind a behind the dispatch namespace, c100 tier): its guest cells join guest-tables.md
after a-c100, and wa-vs-a-c100.md (written to --out6) sets the two side by side. w6 inputs: results-wa-c100.json, mysql-status-wa-c100.txt.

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
ALLCFGS = ("a-c20", "a-c100", "wa-c100")
LABEL = {"a-c20": "box w4, plain approach A, 20 max connections", "a-c100": "box w4, plain approach A, 100 max connections",
         "wa-c100": "box w6, WfP approach A kind a behind the dispatch namespace, 100 max connections"}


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


def wa_doc(res, res6, w6):
    """Client side p50, p95, p99 and error rate, and the p50 and p95 band parts, guest-uncached warm and guest-cached warm, a-c100 (w4) against wa-c100 (w6)."""
    a, wa = res["a-c100"], res6["wa-c100"]
    L = ["# WfP kind a (wa-c100, box w6) against plain approach A (a-c100, box w4), c100 tier, guest cells, warm", "",
         "Two different runs at different times on different boxes (w4, then w6). Same tier (100 max connections). Not one controlled A/B.", "",
         "floor (edge probe p50): a-c100 %.1f ms, wa-c100 %.1f ms" % (1000 * a["floor_s"]["a-c100"], 1000 * wa["floor_s"]["wa-c100"]), "",
         "| class | clients | cell | n | errors | error rate | p50 s | p95 s | p99 s | joined |", "|---|---|---|---|---|---|---|---|---|---|"]
    for cls in ("guest-uncached", "guest-cached"):
        for u in (1, 25, 50, 100):
            for cfg, r in (("a-c100", a), ("wa-c100", wa)):
                cs = [c for c in guest_cells(r, cls) if c["users"] == u and c["phase"] == "warm"]
                if not cs:
                    continue
                c = cs[0]
                j = c.get("sources", {}).get("a-log", 0)
                p99 = c["total_s"].get("p99")
                L.append("| %s | %d | %s | %d | %d | %.1f%% | %.3f | %.3f | %s | %s |" % (
                    cls, u, cfg, c["n"], c["errors"], 100.0 * c["errors"] / c["n"], c["total_s"]["p50"], c["total_s"]["p95"],
                    "%.3f" % p99 if p99 is not None else "not in the report", "%d of %d (%s)" % (j, c["ok"], pct(j / c["ok"]))))
    L += ["", "## Cause split, guest-uncached, warm (share of the band mean; unatt. = unattributed)", "",
          "| clients | cell | band | b | db | queue | php | boot | send | network | unatt. | p50 ms: db, php, queue |", "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for u in (1, 25, 50, 100):
        for cfg, r in (("a-c100", a), ("wa-c100", wa)):
            c = [c for c in guest_cells(r, "guest-uncached") if c["users"] == u and c["phase"] == "warm"][0]
            for b in ("p50", "p95"):
                x = c[b]
                L.append("| %d | %s | %s | %d | %s | %s |" % (u, cfg, b, x["n"], " | ".join(pct(x["shares"][k]) for k in ("db", "queue", "php", "boot", "send", "network", "unattributed")),
                                                          ", ".join("%.0f" % x["ms"][k] for k in ("db", "php", "queue"))))
    txt = open(os.path.join(w6, "mysql-status-wa-c100.txt")).read()
    ab = [int(x) for x in re.findall(r"^Aborted_connects\t(\d+)", txt, re.M)]
    mx = [int(x) for x in re.findall(r"^Max_used_connections\t(\d+)", txt, re.M)]
    L += ["", "## Server counters read by the box (mysql-status-wa-c100.txt)", "",
          "- %d status reads, %d answered ERROR 1226, Aborted_connects seen %s, Max_used_connections seen %s." % (
              len(re.findall(r"^== ", txt, re.M)), len(re.findall(r"^ERROR 1226", txt, re.M)),
              "%d to %d" % (min(ab), max(ab)) if ab else "none", "%d to %d" % (min(mx), max(mx)) if mx else "none"), "",
          "Notes:", "- w6 has no Azure metrics file, so no per rep aborted-connection or CPU series exists for wa-c100.",
          "- Join rate (rows with a Workers Logs perf line) is below 100 percent in wa-c100 (see the joined column); read unattributed as an upper bound.",
          "- p99 is printed only if the attrib.py report carries it."]
    return "\n".join(L) + "\n"


def guest_tables(res):
    L = ["# Guest cells, boxes w4 and w6, share of the p50 and p95 bands per part", "",
         "Source: results-a-c20.json and results-a-c100.json (box w4) and, when given, results-wa-c100.json (box w6); attrib.py report. Run count = reps (a rep is one timed window); n = rows.",
         "p50 band = rows between the 40th and 60th percentile of total time; p95 band = 92nd to 98th. `b` is the band row count.",
         "`joined` = rows with a Workers Logs perf line. A row without one puts its whole server time in `unattributed`.", ""]
    for cfg in [c for c in ALLCFGS if c in res]:
        L += ["## %s (%s)" % (cfg, LABEL[cfg]), "",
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
    ap.add_argument("--w6")
    ap.add_argument("--out6")
    a = ap.parse_args(argv)
    os.makedirs(a.out, exist_ok=True)
    res, wins, az = load_results(a.w4), load_windows(a.w4), load_azure(a.w4, a.out)
    res6 = None
    if a.w6:
        res6 = {"wa-c100": json.load(open(os.path.join(a.w6, "results-wa-c100.json")))}
        os.makedirs(a.out6 or a.out, exist_ok=True)
    open(os.path.join(a.out, "guest-tables.md"), "w").write(guest_tables(dict(res, **(res6 or {}))))
    if res6:
        open(os.path.join(a.out6 or a.out, "wa-vs-a-c100.md"), "w").write(wa_doc(res, res6, a.w6))
    open(os.path.join(a.out, "errors-c20-vs-c100.md"), "w").write(errors_doc(res, wins, az, a.w4))
    open(os.path.join(a.out, "ranked-p95.md"), "w").write(ranked_doc(res))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

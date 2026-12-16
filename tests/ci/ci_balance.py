#!/usr/bin/env python3
"""Balance the ci parts from measured step times (#2635, sprint ct1216). A developer tool; python3 stdlib only.

It reads the step timings of N recent successful `ci` runs from the jobs API (through `gh api`, which holds the
token; no token is read or written here and nothing in ci.yml calls this), takes the MEDIAN time of each step over
those runs, and prints, per part of the ci.yml it is given (default: the working tree's):

  1. the setup time of the part (the steps before the first baseline step) and the work time (the rest);
  2. the biggest steps;
  3. a proposed split of the part into K contiguous runs of its own steps, K being the smallest that brings every
     piece (setup + work + copied npm ci) to the target (default 600 s), and the sums of each piece.

Why contiguous and in file order: ci_split.py keeps every part in the baseline order, so a cut between two
adjacent steps never reorders anything. Why cuts are limited (ernst TM-CT1216-18, TM-CI1207 section 1 point 2): a
step never moves away from the runner state it relies on. A cut is refused INSIDE a runner-state group: from the
first Node switch (a setup-node with a version other than 22), setup-python, or step that reads the MySQL service
(`job.services`, `PF_TEST_MYSQL`) to the end of the part. A piece that starts after a mid-job `npm ci` gets a copy
of that step (same key), so its steps see the same node_modules; the copies and their measured cost are printed.

The medians are per step (a sum of medians is not a median of sums, so the sum can sit below the job's wall time).
The API names a step `x (issue` when the YAML name is `x (issue #5)` (YAML ends a plain scalar at ' #'), so steps are
matched to the file by POSITION when the counts agree, by that truncated name otherwise.

  python3 -I tests/ci/ci_balance.py [--runs N] [--since ISO] [--run ID ...] [--target SECONDS] [--ci FILE] [--json FILE]
  python3 -I tests/ci/ci_balance.py --from-json FILE [--ci FILE]      (re-read a saved sample; no network)
"""
import argparse
import json
import os
import re
import statistics
import subprocess
import sys
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ci_split  # noqa: E402

REPO = "skyphusion-labs/pagefeather"
NOT_STEP = re.compile(r"^(Set up job|Initialize containers|Stop containers|Complete job|Post )")
NPM_CI = re.compile(r"\bnpm ci\b")
STATE = re.compile(r"setup-node@\S+ \[node-version=(?!22\])|setup-python@|job\.services|PF_TEST_MYSQL")


def gh_json(path):
    out = subprocess.run(["gh", "api", path, "--paginate", "--slurp"], check=True, capture_output=True, text=True).stdout
    return json.loads(out)


def recent_runs(n, since):
    pages = gh_json("repos/%s/actions/workflows/ci.yml/runs?status=success&per_page=100" % REPO)
    runs = [r for p in pages for r in p["workflow_runs"] if r["conclusion"] == "success" and r["event"] in ("pull_request", "merge_group")]
    runs.sort(key=lambda r: r["created_at"], reverse=True)
    if since:
        runs = [r for r in runs if r["created_at"] >= since]
    return [r["id"] for r in runs[:n]]


def ts(s):
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").timestamp()


def run_steps(run_id):
    """{job name: [(step name, seconds)]} of one run. Whole-second timestamps: a step under 1 s reads as 0 or 1."""
    out = {}
    for p in gh_json("repos/%s/actions/runs/%s/jobs?per_page=100" % (REPO, run_id)):
        for j in p["jobs"]:
            if j["conclusion"] == "success":
                out[j["name"]] = [(s["name"], ts(s["completed_at"]) - ts(s["started_at"]))
                                  for s in j["steps"] if s.get("started_at") and s.get("completed_at") and s["conclusion"] == "success"]
    return out


def api_name(key):
    if key.startswith("run: "):
        return "Run " + key[5:]
    if key.startswith("uses: "):
        return "Run " + re.sub(r" \[.*\]$", "", key[6:])
    return key.split(" #", 1)[0]


def aligned(steps_of_job, keys):
    """Seconds per file step, or None when the run does not match the file."""
    real = [(n, s) for n, s in steps_of_job if not NOT_STEP.match(n)]
    if len(real) == len(keys):
        return [s for _, s in real]
    byname = {}
    for n, s in real:
        byname.setdefault(n, s)
    got = [byname.get(api_name(k)) for k in keys]
    return got if all(g is not None for g in got) else None


def medians(samples, jobs):
    """-> {job: ([median seconds per step in file order], runs used)}."""
    out = {}
    for job, keys in jobs.items():
        cols = [c for c in (aligned(r[job], keys) for r in samples if job in r) if c is not None]
        if cols:
            out[job] = ([statistics.median(c[i] for c in cols) for i in range(len(keys))], len(cols))
    return out


def step_blocks(parsed, job):
    """[text of each step] of a job, in file order, in the same order as parsed[job]['steps']."""
    blocks, cur, in_steps = [], None, False
    for l in parsed[job]["lines"]:
        if re.match(r"^    steps:\s*$", l):
            in_steps = True
        elif in_steps and re.match(r"^      - ", l):
            cur = [l]
            blocks.append(cur)
        elif in_steps and cur is not None:
            cur.append(l)
    return ["\n".join(b) for b in blocks]


def cut_ok(keys, blocks, nsetup):
    """cut_ok[i]: a cut may sit BEFORE step i. Refused after the first runner-state step, to the end of the part."""
    ok = [True] * len(keys)
    for i in range(nsetup, len(keys)):
        if STATE.search(keys[i] + "\n" + blocks[i]):
            for j in range(i + 1, len(keys)):  # a cut BEFORE the first state step is fine: the group moves whole
                ok[j] = False
            return ok, i
    return ok, None


def best_split(w, ok, k):
    """Contiguous split of w into k pieces (cuts only where ok) minimising the biggest piece, then the sum of squares (the
    even one). -> (biggest, [start index of each piece]); (inf, []) when k pieces cannot be cut."""
    n = len(w)
    pre = [0.0]
    for x in w:
        pre.append(pre[-1] + x)
    inf = (float("inf"), float("inf"))
    dp = [[inf] * (n + 1) for _ in range(k + 1)]
    back = [[0] * (n + 1) for _ in range(k + 1)]
    dp[0][0] = (0.0, 0.0)
    for p in range(1, k + 1):
        for i in range(p, n + 1):
            for j in range(p - 1, i):
                if (j and not ok[j]) or dp[p - 1][j] == inf:
                    continue
                piece = pre[i] - pre[j]
                v = (max(dp[p - 1][j][0], piece), dp[p - 1][j][1] + piece * piece)
                if v < dp[p][i]:
                    dp[p][i], back[p][i] = v, j
    if dp[k][n] == inf:
        return float("inf"), []
    starts, i = [], n
    for p in range(k, 0, -1):
        i = back[p][i]
        starts.append(i)
    return dp[k][n][0], sorted(starts)


def report(ci_text, samples, target):
    parsed = ci_split.parse(ci_text)
    parts = [j for j in parsed if j not in ci_split.EXEMPT]
    med = medians(samples, {j: parsed[j]["steps"] for j in parts})
    out = []
    for job in parts:
        keys = parsed[job]["steps"]
        if job not in med:
            out.append("\n== %s: no run of the sample matches this file's steps" % job)
            continue
        secs, used = med[job]
        blocks = step_blocks(parsed, job)
        nsetup = 0  # the leading steps every part repeats (COPY_KEYS: setup, driver, provider cache, npm ci)
        while nsetup < len(keys) and keys[nsetup] in ci_split.COPY_KEYS:
            nsetup += 1
        setup, work = sum(secs[:nsetup]), sum(secs[nsetup:])
        out.append("\n== %s: %d steps, setup %.0f s, work %.0f s, sum %.1f min (runs used: %d)" % (job, len(keys), setup, work, (setup + work) / 60, used))
        for s, k in sorted(zip(secs, keys), reverse=True)[:5]:
            out.append("   %5.0f s  %s" % (s, k[:92]))
        ok, first_state = cut_ok(keys, blocks, nsetup)
        if first_state is not None:
            out.append("   runner-state group: step %d (%s) to the end, never cut inside it (a cut just before it is fine)" % (first_state + 1, keys[first_state][:70]))
        copies_src = [(i, keys[i], secs[i]) for i in range(nsetup, len(keys)) if NPM_CI.search(blocks[i]) and not re.search(r"--prefix|npm ci --silent", blocks[i]) and keys[i].startswith("b-dosql Worker dependencies")]
        w, wok = secs[nsetup:], ok[nsetup:]
        prev = None
        for k_ in range(1, 9):
            mx, starts = best_split(w, wok, k_)
            if not starts:
                k_ -= 1
                break
            bounds = starts + [len(w)]
            tot = []
            for a, b in zip(bounds, bounds[1:]):
                cp = [c for c in copies_src if c[0] - nsetup < a]
                tot.append(sum(w[a:b]) + setup + sum(c[2] for c in cp))
            if max(tot) <= target or (prev is not None and mx >= prev):
                break
            prev = mx
        out.append("   K=%d pieces, target %.0f s each (setup + work + copied npm ci)" % (k_, target))
        for (a, b), t in zip(zip(bounds, bounds[1:]), tot):
            cp = [c[1][:46] for c in copies_src if c[0] - nsetup < a]
            out.append("   piece steps %d..%d: %.0f s%s" % (a + nsetup + 1, b + nsetup, t, "  [copy: %s]" % "; ".join(cp) if cp else ""))
            if any("job.services" in blocks[i] or "PF_TEST_MYSQL" in blocks[i] for i in range(a + nsetup, b + nsetup)):
                out.append("      NOTE: this piece reads the MySQL service: its part needs the services block of the old part")
            out.append("      first: %s" % keys[a + nsetup][:84])
            out.append("      last:  %s" % keys[b + nsetup - 1][:84])
    return out


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--runs", type=int, default=5)
    ap.add_argument("--since", default="")
    ap.add_argument("--run", type=int, action="append", default=[])
    ap.add_argument("--target", type=float, default=600.0)
    ap.add_argument("--json", default="")
    ap.add_argument("--from-json", default="")
    ap.add_argument("--ci", default=os.path.join(ci_split.ROOT, ".github", "workflows", "ci.yml"))
    a = ap.parse_args(argv[1:])
    if a.from_json:
        saved = json.load(open(a.from_json))
        ids, samples = saved["runs"], [{j: [tuple(x) for x in s] for j, s in run.items()} for run in saved["samples"]]
    else:
        ids = a.run or recent_runs(a.runs, a.since)
        if not ids:
            print("no successful ci run in the sample", file=sys.stderr)
            return 1
        samples = [run_steps(i) for i in ids]
        if a.json:
            json.dump({"runs": ids, "samples": samples}, open(a.json, "w"))
    print("runs in the sample (%d): %s" % (len(ids), " ".join(str(i) for i in ids)))
    print("\n".join(report(open(a.ci, encoding="utf-8").read(), samples, a.target)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

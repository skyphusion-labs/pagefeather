#!/usr/bin/env python3
"""The ci split gate (#1844, ernst TM-CI1207).

ci.yml is several parallel part jobs behind one aggregator job whose id is `ci`, the required check.
This checks the file the way no single job can check itself:

  1. `ci.needs` is every other job except `coverage`, so the aggregator can see every part.
  2. The aggregator has `if: always()`, no `name:`, no `strategy`, `permissions: {}`, no checkout, and
     tests `needs.<part>.result` for every part against `success`.
  3. No part has `if:`, `strategy`, `continue-on-error` or a `name:` that is `ci` or an expression.
  4. No other workflow file defines a job id or job name `ci` or `coverage`.
  5. The step keys of all parts (every job but `ci` and `coverage`) are exactly the committed baseline
     tests/ci/ci-steps-baseline.txt: nothing dropped, nothing renamed, nothing added. Within one part
     the steps keep the baseline order. The key of a step is its name; an unnamed step is its uses
     (plus node-version or python-version) or its first run line.
  6. `|| true` appears once in ci.yml, as in the baseline.

  python3 -I tests/ci/ci_split.py              check the repo (exit 1 on a failure)
  python3 -I tests/ci/ci_split.py --list FILE JOB...   print the step keys of those jobs, in order
It uses no YAML library: ci.yml is read by indent, which is also why a part cannot hide a key.
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EXEMPT = ("ci", "coverage")
# The one step this change adds: it runs this check, so it is in a part but not in the baseline.
EXTRA = ("The ci split gate, every part behind the one ci check (#1844)",)


def unquote(v):
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        return v[1:-1]
    return v


def parse(text):
    """{job id: {"fields": {name: value}, "steps": [key, ...], "lines": [...]}} in file order."""
    jobs = {}
    in_jobs = False
    job = None
    field = None
    step = None
    for line in text.split("\n"):
        if re.match(r"^jobs:\s*$", line):
            in_jobs = True
            continue
        if not in_jobs:
            continue
        if line and not line.startswith(" ") and not line.startswith("#"):
            in_jobs = False
            continue
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            job = jobs.setdefault(m.group(1), {"fields": {}, "steps": [], "lines": [], "needs": []})
            field = None
            step = None
            continue
        if job is None:
            continue
        job["lines"].append(line)
        m = re.match(r"^    ([A-Za-z0-9_-]+):(.*)$", line)
        if m:
            field = m.group(1)
            job["fields"][field] = m.group(2).strip()
            if field == "needs":
                v = m.group(2).strip()
                job["needs"] = [unquote(x) for x in v.strip("[]").split(",") if x.strip()]
            continue
        if field == "needs":
            m = re.match(r"^      - (.+)$", line)
            if m:
                job["needs"].append(unquote(m.group(1)))
            continue
        if field != "steps":
            continue
        m = re.match(r"^      - (.*)$", line)
        if m:
            first = m.group(1)
            step = {"first": first, "key": None}
            mk = re.match(r"^name:\s*(.*)$", first)
            if mk:
                step["key"] = unquote(mk.group(1))
            else:
                mk = re.match(r"^uses:\s*(.*)$", first)
                if mk:
                    step["key"] = "uses: " + mk.group(1).strip().split(" #")[0]
                    step["uses"] = True
                else:
                    mk = re.match(r"^run:\s*(.*)$", first)
                    step["key"] = "run: " + mk.group(1).strip() if mk else "?: " + first
            job["steps"].append(step)
            continue
        if step is not None and step.get("uses"):
            m = re.match(r"^          (node-version|python-version):\s*(.*)$", line)
            if m:
                step["key"] += " [%s=%s]" % (m.group(1), unquote(m.group(2)))
    for j in jobs.values():
        j["steps"] = [s["key"] for s in j["steps"]]
    return jobs


def step_keys(text, names):
    jobs = parse(text)
    out = []
    for n in names:
        out.extend(jobs[n]["steps"])
    return out


def other_job_names(text):
    """Job ids and `name:` values of a workflow file, for the collision check."""
    found = []
    for jid, j in parse(text).items():
        found.append(jid)
        v = j["fields"].get("name")
        if v is not None:
            found.append(unquote(v))
    return found


def check(ci_text, others, baseline):
    """others: {file name: text} of the other workflow files. Returns a list of failures."""
    errs = []
    jobs = parse(ci_text)
    if "ci" not in jobs:
        return ["no job with id ci"]
    agg = jobs["ci"]
    parts = [j for j in jobs if j not in EXEMPT]
    if not parts:
        errs.append("no part jobs")
    if sorted(agg["needs"]) != sorted(parts):
        errs.append("ci.needs %s != the parts %s" % (sorted(agg["needs"]), sorted(parts)))
    f = agg["fields"]
    if f.get("if") != "always()":
        errs.append("aggregator `if:` is not always(): %r" % f.get("if"))
    for bad in ("name", "strategy", "continue-on-error"):
        if bad in f:
            errs.append("aggregator has `%s:`" % bad)
    if f.get("permissions") != "{}":
        errs.append("aggregator permissions is not {}")
    if "timeout-minutes" not in f:
        errs.append("aggregator has no timeout-minutes")
    body = "\n".join(agg["lines"])
    if "checkout" in body:
        errs.append("aggregator checks out the repo")
    for p in parts:
        if "needs.%s.result" % p not in body:
            errs.append("aggregator never reads needs.%s.result" % p)
    if "success" not in body:
        errs.append("aggregator never compares a result to success")
    for p in parts:
        pf = jobs[p]["fields"]
        for bad in ("if", "strategy", "continue-on-error", "needs"):
            if bad in pf:
                errs.append("part %s has `%s:`" % (p, bad))
        if "timeout-minutes" not in pf:
            errs.append("part %s has no timeout-minutes" % p)
        if "name" in pf and (unquote(pf["name"]) in EXEMPT or "${{" in pf["name"]):
            errs.append("part %s has a name that can read as ci: %r" % (p, pf["name"]))
        if re.search(r"^\s+continue-on-error:", "\n".join(jobs[p]["lines"]), re.M):
            errs.append("part %s has a continue-on-error step" % p)
        if "persist-credentials: false" not in "\n".join(jobs[p]["lines"]):
            errs.append("part %s checks out with persist credentials" % p)
    for fname, text in sorted(others.items()):
        for n in other_job_names(text):
            if n in EXEMPT:
                errs.append("%s defines a job named %s" % (fname, n))
    if len(re.findall(r"\|\| true", ci_text)) != 1:
        errs.append("`|| true` count in ci.yml is not 1 (the baseline has one, in a $(...))")
    # the step list
    base = [b for b in baseline if b]
    if len(set(base)) != len(base):
        errs.append("the baseline has a duplicate key")
    index = {k: i for i, k in enumerate(base)}
    union = set()
    for p in parts:
        last = -1
        for k in jobs[p]["steps"]:
            union.add(k)
            if k not in index:
                continue
            if index[k] < last:
                errs.append("part %s runs %r out of the baseline order" % (p, k))
            last = index[k]
    if not set(EXTRA) <= union:
        errs.append("the gate step that runs this check is in no part")
    for k in sorted(set(base) - union):
        errs.append("a step is in no part: %r" % k)
    for k in sorted(union - set(base) - set(EXTRA)):
        errs.append("a step is not in the baseline: %r" % k)
    return errs


def load_others():
    d = os.path.join(ROOT, ".github", "workflows")
    out = {}
    for n in sorted(os.listdir(d)):
        if n.endswith((".yml", ".yaml")) and n != "ci.yml":
            out[n] = open(os.path.join(d, n), encoding="utf-8").read()
    return out


def main(argv):
    if len(argv) >= 3 and argv[1] == "--list":
        text = open(argv[2], encoding="utf-8").read()
        print("\n".join(step_keys(text, argv[3:])))
        return 0
    ci = open(os.path.join(ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8").read()
    base = open(os.path.join(ROOT, "tests", "ci", "ci-steps-baseline.txt"), encoding="utf-8").read().split("\n")
    errs = check(ci, load_others(), base)
    jobs = parse(ci)
    n_steps = sum(len(j["steps"]) for k, j in jobs.items() if k not in EXEMPT)
    for e in errs:
        print("FAIL " + e)
    print("ci_split: %d part(s), %d step entries, %d baseline keys, %d failure(s)"
          % (len([j for j in jobs if j not in EXEMPT]), n_steps, len([b for b in base if b]), len(errs)))
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

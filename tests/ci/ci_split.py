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
  7. The aggregator is one step; each part has an env var from `needs.<part>.result` and a line that
     compares that var to `success` and sets `bad=1`; no step of the aggregator or a part has `if:` or
     `continue-on-error`; a part has no `permissions` or `concurrency`; every part opens with the setup
     steps; the workflow has no path filter and no `concurrency` but the one pull_request-only form (#2632); every job line parses (a trailing
     comment on a job id is fine; anything else that hides a job is a failure).
  8. The `coverage` checkout has `persist-credentials: false`.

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
# Every part opens with these steps, in this order (checkout, PHP, Node 22, the checksum-verified Terraform).
SETUP = (
    "uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "run: php -v",
    "uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 [node-version=22]",
    "Install Terraform 1.17.1 (checksum-verified)",
)
STEP_KEY = re.compile(r"^( {6}- | {8})(if|continue-on-error):", re.M)
EXTRA = ("The ci split gate, every part behind the one ci check (#1844)",)


CONC_GROUP = "github.event.pull_request.number || github.run_id"
CONC_CANCEL = "${{ github.event_name == 'pull_request' }}"


TOP_KEYS = ("name", "on", "permissions", "env", "concurrency", "jobs")
CONC_LINES = [
    "concurrency:",
    "  group: ${{ github.workflow }}-${{ github.event_name }}-" + "${{ " + CONC_GROUP + " }}",
    "  cancel-in-progress: " + CONC_CANCEL,
]


def top_level_keys(text):
    """Every column-0 key of the whole file (a block scalar is indented, so it cannot hide one). Returns (keys, lines)."""
    keys = []
    for n, line in enumerate(text.split("\n")):
        m = re.match(r"^([^\s#:-][^:]*):", line)
        if m or (line and not line[0].isspace() and not line.startswith("#")):
            keys.append((m.group(1) if m else line, n))
    return keys


def concurrency_ok(text):
    """The one workflow-level concurrency block ci.yml may have (#2632, ernst TM-CI1207, TM-CT1216-9): read from the WHOLE file,
    three exact whole lines, so only a pull_request run is cancelled and every other run has its own group (the run id)."""
    lines = text.split("\n")
    at = [n for n, l in enumerate(lines) if l.startswith("concurrency:")]
    if len(at) != 1:
        return False
    n = at[0]
    return lines[n:n + 3] == CONC_LINES and (len(lines) <= n + 3 or not lines[n + 3].startswith(" "))


def unquote(v):
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        return v[1:-1]
    return v


def parse(text):
    return parse_full(text)[0]


def parse_full(text):
    """({job id: {"fields": {name: value}, "steps": [key, ...], "lines": [...]}} in file order, [job lines that did not parse])."""
    jobs = {}
    bad = []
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
        m = re.match(r"^  ([\"']?)([A-Za-z0-9_-]+)\1:\s*(#.*)?$", line)
        if not m and re.match(r"^  [^\s#]", line):
            bad.append(line)
        if m:
            job = jobs.setdefault(m.group(2), {"fields": {}, "steps": [], "lines": [], "needs": []})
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
    return jobs, bad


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
    jobs, bad_lines = parse_full(ci_text)
    for b in bad_lines:
        errs.append("a job line does not parse as `  <id>:` and can hide a job: %r; write each job id alone on its line" % b)
    head = ci_text.split("\njobs:", 1)[0]
    seen = {}
    for k, n in top_level_keys(ci_text):
        if k not in TOP_KEYS:
            errs.append("ci.yml has a top-level key %r (line %d) that is not one of %s; remove it" % (k, n + 1, ", ".join(TOP_KEYS)))
        elif k in seen:
            errs.append("ci.yml has the top-level key %r twice (lines %d and %d); a second one can hide a trigger filter or a concurrency group" % (k, seen[k] + 1, n + 1))
        seen.setdefault(k, n)
    if re.search(r"^\s+(paths|paths-ignore):", head, re.M):
        errs.append("ci.yml has a path filter on a trigger: a skipped workflow leaves the required check missing; remove it")
    if re.search(r"^concurrency:", ci_text, re.M):
        if not concurrency_ok(ci_text):
            errs.append("ci.yml has a workflow-level concurrency: it can cancel the required check; remove it "
                        "(the one allowed form: group has `%s`, cancel-in-progress is exactly `%s`)" % (CONC_GROUP, CONC_CANCEL))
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
    for bad in ("name", "strategy", "continue-on-error", "concurrency"):
        if bad in f:
            errs.append("aggregator has `%s:`" % bad)
    if f.get("permissions") != "{}":
        errs.append("aggregator permissions is not {}")
    if "timeout-minutes" not in f:
        errs.append("aggregator has no timeout-minutes")
    body = "\n".join(agg["lines"])
    if "checkout" in body:
        errs.append("aggregator checks out the repo")
    if len(agg["steps"]) != 1:
        errs.append("the aggregator has %d steps, not 1; keep one step that compares every part result" % len(agg["steps"]))
    if STEP_KEY.search(body):
        errs.append("an aggregator step has `if:` or `continue-on-error:`; a step that can skip or fail open makes ci green; remove it")
    for p in parts:
        mv = re.search(r"^      (\w+): \$\{\{ needs\.%s\.result \}\}\s*$" % re.escape(p), body, re.M)
        if not mv:
            errs.append("aggregator never reads needs.%s.result in an env var; add `      R_X: ${{ needs.%s.result }}`" % (p, p))
            continue
        cmp_re = r'^\s+if \[ "\$%s" != success \]; then [^\n]*bad=1; fi\s*$' % re.escape(mv.group(1))
        if not re.search(cmp_re, body, re.M):
            errs.append("aggregator does not compare $%s (needs.%s.result) to success and set bad=1; add the line back" % (mv.group(1), p))
    if not re.search(r'^\s+\[ "\$bad" = 0 \] \|\| exit 1\s*$', body, re.M):
        errs.append("aggregator never exits 1 when bad is set; add `[ \"$bad\" = 0 ] || exit 1` back")
    for p in parts:
        pf = jobs[p]["fields"]
        for bad in ("if", "strategy", "continue-on-error", "needs", "permissions", "concurrency"):
            if bad in pf:
                errs.append("part %s has `%s:`" % (p, bad))
        if "timeout-minutes" not in pf:
            errs.append("part %s has no timeout-minutes" % p)
        if "name" in pf and (unquote(pf["name"]) in EXEMPT or "${{" in pf["name"]):
            errs.append("part %s has a name that can read as ci: %r" % (p, pf["name"]))
        if re.search(r"^\s+continue-on-error:", "\n".join(jobs[p]["lines"]), re.M):
            errs.append("part %s has a continue-on-error step" % p)
        if STEP_KEY.search("\n".join(jobs[p]["lines"])):
            errs.append("part %s has a step with `if:` or `continue-on-error:`; a skipped step is an unrun check; remove it" % p)
        if tuple(jobs[p]["steps"][:len(SETUP)]) != SETUP:
            errs.append("part %s does not open with the setup steps (checkout, php -v, Node 22, Terraform); restore them" % p)
        if "persist-credentials: false" not in "\n".join(jobs[p]["lines"]):
            errs.append("part %s checks out with persist credentials" % p)
    cov = "\n".join(jobs["coverage"]["lines"]) if "coverage" in jobs else ""
    if "persist-credentials: false" not in cov:
        errs.append("the coverage job checks out with persist credentials; add `with: persist-credentials: false`")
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
        errs.append("a step is in no part: %r; if it was removed or renamed on purpose, change its line in tests/ci/ci-steps-baseline.txt in the same PR (the baseline edit is the reviewed act), else restore it in one part" % k)
    for k in sorted(union - set(base) - set(EXTRA)):
        errs.append("a step is not in the baseline: %r; add it to tests/ci/ci-steps-baseline.txt in the same PR, and put the step in exactly one part" % k)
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

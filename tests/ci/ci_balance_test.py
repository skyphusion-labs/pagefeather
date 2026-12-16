#!/usr/bin/env python3
"""Offline test of tests/ci/ci_balance.py (#2635): the split is optimal, a cut never sits inside a runner-state group, steps are
matched to the API by position (a ` #` truncates the API name), and the report reads a saved sample. No network: the sample is built here.
  python3 -I tests/ci/ci_balance_test.py"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import ci_balance as cb  # noqa: E402
import ci_split as cs  # noqa: E402

fails = 0


def check(label, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + label)
    if not ok:
        fails += 1


# best_split: optimal, even, and it refuses a forbidden cut
mx, st = cb.best_split([5, 5, 5, 5], [True] * 4, 2)
check("[5,5,5,5] in 2 pieces: biggest 10, cut at 2", mx == 10 and st == [0, 2])
mx, st = cb.best_split([9, 1, 1, 9], [True] * 4, 2)
check("[9,1,1,9] in 2 pieces: biggest 10, the even cut (sum of squares) at 2", mx == 10 and st == [0, 2])
mx, st = cb.best_split([9, 1, 1, 9], [True, False, False, False], 2)
check("a cut refused everywhere: 2 pieces are not possible (inf, no starts)", mx == float("inf") and st == [])
mx, st = cb.best_split([4, 4, 4, 4, 4, 4], [True, True, True, False, True, True], 3)
check("a refused cut at 3 is never used: %s" % st, 3 not in st and mx == 8)
mx, st = cb.best_split([470, 5, 5, 5], [True] * 4, 3)
check("one step bigger than the target stays whole: biggest 470", mx == 470 and st[0] == 0)

# alignment: the API names a step `x (issue` for the YAML name `x (issue #5)`
keys = ["uses: actions/checkout@abc", "Release bundle manifest (issue #405)", "Release notices (issue #584)"]
api = [("Set up job", 1.0), ("Run actions/checkout@abc", 2.0), ("Release bundle manifest (issue", 30.0), ("Release notices (issue", 40.0), ("Post Run actions/checkout@abc", 1.0), ("Complete job", 0.0)]
check("steps align by position when the counts agree", cb.aligned(api, keys) == [2.0, 30.0, 40.0])
api2 = [("Run actions/checkout@abc", 2.0), ("Release bundle manifest (issue", 30.0), ("Release notices (issue", 40.0), ("An extra step", 9.0)]
check("a run with another step count is matched by the truncated name", cb.aligned(api2, keys) == [2.0, 30.0, 40.0])
check("a run that matches neither way is skipped (None)", cb.aligned([("Run actions/checkout@abc", 2.0)], keys) is None)
check("api_name cuts at ' #' and keeps a name with '(#'", cb.api_name("x (issue #5)") == "x (issue" and cb.api_name("y (#5)") == "y (#5)")
med = cb.medians([{"j": api}, {"j": [(n, s * 3) for n, s in api]}, {"j": [(n, s * 5) for n, s in api]}], {"j": keys})
check("the median of three runs is the middle one", med["j"][0] == [6.0, 90.0, 120.0] and med["j"][1] == 3)

# the report on the real ci.yml with a made-up sample: every step 1 s, the first step after setup of each part 400 s
ci_text = open(os.path.join(cs.ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8").read()
parsed = cs.parse(ci_text)
run = {}
for j in parsed:
    if j in cs.EXEMPT:
        continue
    n = len(parsed[j]["steps"])
    run[j] = [("Set up job", 1.0)] + [("step %d" % i, 400.0 if i == 7 else 1.0) for i in range(n)] + [("Complete job", 0.0)]
out = "\n".join(cb.report(ci_text, [run, run, run], 600.0))
check("the report names every part of ci.yml", all("== %s:" % j in out for j in parsed if j not in cs.EXEMPT))
# the runner-state group: no proposed piece may START inside it (after its first step)
for j in ("ci-rest-b2",):
    keys_j = parsed[j]["steps"]
    blocks = cb.step_blocks(parsed, j)
    ok, first = cb.cut_ok(keys_j, blocks, 6)
    check("%s: a runner-state step is found (%s) and no cut after it is allowed" % (j, keys_j[first][:40] if first is not None else None),
          first is not None and not any(ok[first + 1:]) and ok[first])
check("planted: a step block with a MySQL service read is a state step too", cb.cut_ok(["a", "b", "c"], ["x", "run: echo ${{ job.services.mysql.ports }}", "y"], 0)[1] == 1)
check("a part with no state step has no refused cut", cb.cut_ok(["a", "b"], ["x", "y"], 0) == ([True, True], None))

# the CLI reads a saved sample and prints its run ids
d = tempfile.mkdtemp(prefix="cibal.", dir=os.environ.get("TMPDIR"))
f = os.path.join(d, "s.json")
json.dump({"runs": [1, 2, 3], "samples": [run, run, run]}, open(f, "w"))
r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "ci_balance.py"), "--from-json", f], capture_output=True, text=True)
check("--from-json prints the run ids and exits 0", r.returncode == 0 and "runs in the sample (3): 1 2 3" in r.stdout)
os.remove(f)
os.rmdir(d)
print("ci_balance_test: %d failure(s)" % fails)
sys.exit(1 if fails else 0)

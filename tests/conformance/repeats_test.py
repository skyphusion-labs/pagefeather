#!/usr/bin/env python3
"""repeats.py: which failed tests a box runs again, and the count file of those runs (#4732, TM-RP1226 N7, N8, N9, N12).

Offline, stdlib only. Run: python3 -I tests/conformance/repeats_test.py
"""
import atexit
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "round"))
import failures as F  # noqa: E402
import repeats as R  # noqa: E402

FAILS = 0


def check(name, ok):
    global FAILS
    print("%s %s" % ("ok  " if ok else "FAIL", name))
    if not ok:
        FAILS += 1


def test(status="unexpected", first="failed", retries=()):
    return {"status": status, "results": [{"status": first}] + [{"status": s} for s in retries]}


def spec(title, file="a.spec.js", line=3, tests=None):
    return {"title": title, "file": file, "line": line, "tests": tests if tests is not None else [test()]}


def report(specs, recording="off", file="a.spec.js"):
    return {"config": {"metadata": {"pfRecording": recording}}, "stats": {},
            "suites": [{"title": file, "file": file, "suites": [{"title": "D", "specs": specs}]}]}


T = tempfile.mkdtemp(prefix="repeats-test.")
atexit.register(shutil.rmtree, T, True)


def path(name):
    return os.path.join(T, name)


def put(name, obj):
    with open(path(name), "w") as f:
        f.write(obj if isinstance(obj, str) else json.dumps(obj))
    return path(name)


def select(specs, baseline=None, tier="w-kind-a", arm="wp"):
    args = ["select", "--report", put("first.json", report(specs)), "--arm", arm, "--tier", tier,
            "--plan", path("plan.json"), "--filters", path("filters"), "--greps", path("greps")]
    if baseline is not None:
        args += ["--baseline", baseline]
    rc = R.main(args)
    if rc != 0:
        return rc, None, None
    with open(path("plan.json")) as f, open(path("filters")) as g:
        return rc, json.load(f), g.read().splitlines()


def count(repeat_report, evidence="ran"):
    """The same report for every selected name; None: each name started and was ended with no report."""
    with open(path("plan.json")) as f:
        chosen = sum(e["reason"] == "" for e in json.load(f)["names"])
    files = {}
    for i in range(1, chosen + 1):
        files["name-%d.started" % i] = ""
        files["name-%d.rc" % i] = "1\n"
        if repeat_report is not None:
            files["name-%d.json" % i] = repeat_report
    d = path("counted")
    shutil.rmtree(d, True)
    os.mkdir(d)
    for fname, obj in files.items():
        put(os.path.join("counted", fname), obj)
    rc = R.main(["count", "--plan", path("plan.json"), "--reports", d, "--arm", "wp", "--evidence", evidence, "--out", path("out.json")])
    if rc != 0:
        return None
    with open(path("out.json")) as f:
        return json.load(f)


def rows(doc):
    return {e["name"]: (e["runs"], e["passed"], e["reason"]) for e in doc["names"]}


def name(title):
    return F._spec_name("a.spec.js", ("a.spec.js", "D"), title)


# ---- selection
rc, plan, filters = select([spec("bad", line=3), spec("good", line=9, tests=[test("expected", "passed")])])
check("only a failed test is selected, as file:line", rc == 0 and filters == ["a.spec.js:3"] and [e["name"] for e in plan["names"]] == [name("bad")])
check("the names are the form failures.py writes", [e["name"] for e in plan["names"]] == F.read_report(json.dumps(report([spec("bad")])).encode())["names"])

# N7: a title is text. No title reaches the filter file or the output of the command.
os.chdir(T)
planted = ["$(touch marker1)", "`touch marker2`", "a; touch marker3", "new\nline", "*", "--config=evil", "x" * 700, "--repeat-each=1"]
rc, plan, filters = select([spec(t, line=10 + i) for i, t in enumerate(planted)])
check("N7: planted titles give only file:line filters", rc == 0 and all(f.startswith("a.spec.js:") and f.split(":")[1].isdigit() for f in filters))
check("N7: no planted title made a marker file", not [f for f in os.listdir(T) if f.startswith("marker")])
check("N7: each writable name has its own entry, the 700 character one is counted as unreadable", len(plan["names"]) == len(planted) - 1 and plan["unreadable"] == 1)

for bad_file, bad_line in (("-a.spec.js", 3), ("--config=x", 3), ("a/../b.js", 3), ("a b.js", 3), ("a.js\n--x", 3), ("a*.js", 3), ("x" * 201, 3),
                           ("a.spec.js", "3"), ("a.spec.js", 0), ("a.spec.js", True), ("a.spec.js", 3.0)):
    rc, plan, filters = select([spec("bad", file=bad_file, line=bad_line)])
    check("N7: location %r:%r is not used" % (bad_file[:20], bad_line), rc == 0 and filters == [] and [e["reason"] for e in plan["names"]] in ([], ["no-location"]))

# N12: the cap on names is a constant, the order is the sorted order of the names
many = [spec("t%02d" % i, line=100 + i) for i in range(R.MAX_NAMES + 3)]
rc, plan, filters = select(list(reversed(many)))
over = [e["name"] for e in plan["names"] if e["reason"] == "over-name-cap"]
check("N12: %d names run, the rest read over-name-cap" % R.MAX_NAMES, len(filters) == R.MAX_NAMES and over == [name("t%02d" % i) for i in range(R.MAX_NAMES, R.MAX_NAMES + 3)])

# the baseline file of the box tree is a hint: it can only leave a known or by-design name out
base = {"suites": {"wp": [{"name": name("known one"), "class": "known", "kinds": ["w-kind-a"]},
                          {"name": name("design"), "class": "by-design", "kinds": ["w-b-dosql"]},
                          {"name": name("shaky"), "class": "unstable", "kinds": ["w-kind-a"]},
                          {"name": name("passed one"), "class": "unstable", "kinds": ["w-kind-a"]}]}}
specs = [spec("known one", line=1), spec("design", line=2), spec("shaky", line=4), spec("new one", line=5), spec("passed one", line=6, tests=[test("expected", "passed")])]
rc, plan, filters = select(specs, baseline=put("base.json", base))
check("hint: a known name of this kind is not run; a by-design name of another kind, an unstable name and a new name are",
      filters == ["a.spec.js:2", "a.spec.js:5", "a.spec.js:4"] and [e["reason"] for e in plan["names"] if e["name"] == name("known one")] == ["hint"])
check("hint: a listed name that did not fail is not added (the hint is only a hint)", name("passed one") not in [e["name"] for e in plan["names"]])
for label, content in (("no file", path("absent.json")), ("not JSON", put("junk", "{")), ("another shape", put("odd", {"suites": {"wp": [1, {"name": 5}]}})),
                       ("deep", put("deep", "[" * 100000))):
    rc, plan, filters = select(specs, baseline=content)
    check("hint: %s gives no hint and every failed name runs" % label, rc == 0 and len(filters) == 4)

# ---- counting
five = [test("expected", "passed")] * 3 + [test()] * 2
rc, plan, filters = select([spec("bad", line=3), spec("bad two", line=4)])
doc = count(report([spec("bad", line=3, tests=five), spec("bad two extra", line=4, tests=[test("expected", "passed")] * 5)]))
check("N8: the count of a name comes only from that exact name", rows(doc) == {name("bad"): (5, 3, "ok"), name("bad two"): (0, 0, "short")})
check("the file has a closed shape", set(doc) == {"schema", "arm", "recording", "evidence", "unreadable", "names"} and doc["schema"] == 1
      and doc["arm"] == "wp" and doc["recording"] == "off" and doc["evidence"] == "ran" and all(set(e) == {"name", "runs", "passed", "reason"} for e in doc["names"]))
doc = count(report([spec("bad", tests=five[:4]), spec("bad two", tests=five + [test()])]))
check("N9: 4 runs is short, 6 runs is ambiguous", rows(doc) == {name("bad"): (4, 3, "short"), name("bad two"): (0, 0, "ambiguous")})
rc, plan, filters = select([spec("bad")])
doc = count(report([spec("bad", tests=[test("expected", "passed")] * 2 + [test("skipped", "skipped"), test("unexpected", "interrupted"), {"status": "skipped", "results": []}])]))
check("a skipped, interrupted or not started test is not a run", rows(doc) == {name("bad"): (2, 2, "short")})
doc = count(report([spec("bad", tests=[test("flaky", "failed", retries=("passed",))] * 5)]))
check("N8: only the first try counts", rows(doc) == {name("bad"): (5, 0, "ok")})
doc = count(report([spec("bad", tests=[test("unexpected", "passed")] * 5)]))
check("a first try that passed but the test is unexpected does not count as passed", rows(doc) == {name("bad"): (5, 0, "ok")})
doc = count(report([spec("bad", tests=five)], recording="on"))
check("a counted run that says recording on gives no count", rows(doc) == {name("bad"): (0, 0, "bad-recording")})
for label, content in (("no report", None), ("junk report", "{"), ("another shape", {"a": 1})):
    doc = count(content, evidence="not-run")
    check("%s: every name reads no-report" % label, doc is not None and rows(doc) == {name("bad"): (0, 0, "no-report")} and doc["evidence"] == "not-run")
rc, plan, filters = select([spec("fine", tests=[test("expected", "passed")])])
doc = count(None, evidence="not-run")
check("nothing failed: the file has an empty name list", filters == [] and doc["names"] == [])
check("every reason is a word of the closed list", set(R.REASONS) == {"ok", "over-name-cap", "no-location", "hint", "short", "ambiguous", "bad-recording", "no-report", "not-started"})

# S1: one report for each selected name; the file of the i-th selected name belongs to that name only
def one(titles_and_files):
    d = path("counted")
    shutil.rmtree(d, True)
    os.mkdir(d)
    for fname, obj in titles_and_files.items():
        put(os.path.join("counted", fname), obj)
    R.main(["count", "--plan", path("plan.json"), "--reports", d, "--arm", "wp", "--evidence", "ran", "--out", path("out.json")])
    with open(path("out.json")) as f:
        return rows(json.load(f))


rc, plan, filters = select([spec("c", line=30), spec("a", line=10), spec("b", line=20), spec("d", line=40), spec("e", line=50)])
check("S1: one filter for each selected name, in the sorted order of the names", filters == ["a.spec.js:%d" % n for n in (10, 20, 30, 40, 50)])
ran5 = report([spec("a", line=10, tests=five)])
got = one({"name-1.started": "", "name-1.rc": "1", "name-1.json": ran5,
           "name-2.started": "", "name-2.rc": "124",                      # ended at its time limit, no report
           "name-3.started": "",                                          # the whole run was killed during it
           "name-4.started": "", "name-4.rc": "2"})                       # ended by itself with no report
check("S1: a finished name keeps its count, a cut name reads short, a lost report reads no-report, a name never started reads not-started",
      got == {name("a"): (5, 3, "ok"), name("b"): (0, 0, "short"), name("c"): (0, 0, "short"), name("d"): (0, 0, "no-report"), name("e"): (0, 0, "not-started")})
got = one({"name-1.started": "", "name-1.rc": "1", "name-1.json": ran5, "name-2.started": "", "name-2.rc": "1", "name-2.json": ran5})
check("N8: the report of another name gives no count", got[name("b")] == (0, 0, "short") and got[name("a")] == (5, 3, "ok"))
check("S1: no folder of the counted run: no name started", one({}) == {name(t): (0, 0, "not-started") for t in "abcde"})

# S2: a name that more than one test of the first report has: no run of one of them belongs to the name
for label, other in (("both with a location", spec("twice", line=8)), ("one with no location", spec("twice", line=0)),
                     ("one that passed", spec("twice", line=8, tests=[test("expected", "passed")]))):
    rc, plan, filters = select([spec("twice", line=7), other, spec("once", line=9)])
    check("S2: a name of two tests (%s) reads ambiguous and does not run" % label,
          filters == ["a.spec.js:9"] and {e["name"]: e["reason"] for e in plan["names"]} == {name("twice"): "ambiguous", name("once"): ""})

# Loops: several names share one file:line. Each name gets an anchored pattern over the title Playwright greps (project, file, suites, title, tags)
loop = ["Home", "Home page", "Cart (1+1) $x", "Caf\u00e9 \"q\" a > b", "new\nline", "\U0001F600"]
rc, plan, filters = select([spec(t, line=7) for t in loop])
with open(path("greps")) as f:
    greps = f.read().splitlines()
ran = [e["name"] for e in plan["names"]]
titles = {name(t): t for t in loop}
grepped = {t: " e2e-pf a.spec.js D @smoke %s @hpos" % t for t in loop}
check("loop: the filters are the one shared line and there is one pattern for each selected name", rc == 0 and filters == ["a.spec.js:7"] * len(ran) and len(greps) == len(ran) > 3)
bmp = [(i, titles[n]) for i, n in enumerate(ran) if all(ord(c) < 0x10000 for c in titles[n])]   # python reads a surrogate pair as two characters, JavaScript as one
check("loop: each pattern matches its own title and no other", all([t for t in loop if re.search(greps[i], grepped[t])] == [mine] for i, mine in bmp) and len(bmp) > 3)
check("loop, N7: a pattern holds no character of a title as itself", all(re.fullmatch(r"\\u0020[A-Za-z0-9\\()?:@+*$]+", g) for g in greps))

# the true shape of a Playwright report of one name with --repeat-each=5 (1.65.1, recording off): five tests under one spec
with open(os.path.join(HERE, "repeat_report_fixture.json"), encoding="utf-8") as fh:
    REAL = json.load(fh)
real_name = "a.spec.js > outer > a trivial one"
put("plan.json", {"names": [{"name": real_name, "reason": ""}], "unreadable": 0})
check("real report shape: recording off is read and the five runs are counted", one({"name-1.started": "", "name-1.rc": "1", "name-1.json": REAL}) == {real_name: (5, 0, "ok")})

# S4: a box with no tier word gets no hint
rc, plan, filters = select(specs, baseline=put("base.json", base), tier="none")
check("S4: tier none: every failed name runs", rc == 0 and len(filters) == 4 and not [e for e in plan["names"] if e["reason"] == "hint"])

# the command line: its own output holds counts only, never a title or a path
put("first.json", report([spec("SECRET-TITLE")]))
p = subprocess.run([sys.executable, "-I", os.path.join(HERE, "repeats.py"), "select", "--report", path("first.json"), "--arm", "wp", "--tier", "w-kind-a",
                    "--plan", path("plan.json"), "--filters", path("filters"), "--greps", path("greps")], capture_output=True, text=True)
check("command: select prints counts only", p.returncode == 0 and p.stdout == "selected 1, not selected 0, unreadable 0\n" and p.stderr == "")
put("first.json", "SECRET-TITLE {")
p = subprocess.run([sys.executable, "-I", os.path.join(HERE, "repeats.py"), "select", "--report", path("first.json"), "--arm", "wp", "--tier", "w-kind-a",
                    "--plan", path("plan.json"), "--filters", path("filters"), "--greps", path("greps")], capture_output=True, text=True)
check("command: a bad report is a fixed line, exit 2, and no text of the file", p.returncode == 2 and "SECRET-TITLE" not in p.stdout + p.stderr and p.stderr == "repeats: refused\n")
check("the baseline tiers of failure_rows are the box site kinds", set(R.TIER_OF.values()) == set(F.FR.TIERS))

# the hint on the committed baseline of the tree (#4739): a report in which every name of an arm failed
with open(os.path.join(HERE, "..", "ci", "name_baseline.json"), encoding="utf-8") as fh:
    TREE = json.load(fh)["suites"]
for arm, entries in sorted(TREE.items()):
    specs_of = []
    for i, e in enumerate(entries):
        # a name of the baseline is the escaped form; a report holds the plain titles
        parts = [re.sub(r"\\x([0-9a-fA-F]{2})", lambda m: chr(int(m.group(1), 16)), x) for x in e["name"].split(" > ")]
        node = {"title": parts[-1], "file": parts[0], "line": i + 1, "tests": [test()]}
        inner = {"title": parts[-2], "specs": [node]} if len(parts) > 2 else None
        for title in reversed(parts[1:-2]):
            inner = {"title": title, "suites": [inner]}
        top = {"title": parts[0], "suites": [inner]} if inner else {"title": parts[0], "specs": [node]}
        specs_of.append(top)
    put("tree.json", {"config": {"metadata": {}}, "stats": {}, "suites": specs_of})
    for tier in sorted(F.FR.TIERS):
        plan, _, _ = R.select(path("tree.json"), arm, tier, os.path.join(HERE, "..", "ci", "name_baseline.json"))
        left_out = {e["name"] for e in plan["names"] if e["reason"] == "hint"}
        want = {e["name"] for e in entries if e["class"] in ("known", "by-design") and tier in e["kinds"]}
        check("tree baseline, %s on %s: the known and by-design names of the kind are not run, and every other name is kept, an unstable one too" % (arm, tier),
              sorted(e["name"] for e in plan["names"]) == sorted(e["name"] for e in entries) and left_out == want)

if FAILS:
    print("FAIL repeats_test: %d" % FAILS)
    sys.exit(1)
print("PASS repeats_test")

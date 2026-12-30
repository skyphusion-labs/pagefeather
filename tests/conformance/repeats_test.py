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
import scan  # noqa: E402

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

# The value mask of the count file (#4732). The count file holds ESCAPED names, so a mask over its text does not find a value with a character that the encoder
# escapes. `mask` works on the raw title of the first report, with the values and patterns of redact.py, so a name also joins the name of the redacted report.
# Every value here is made up.
def masked(titles, values, keep_report=True, describe="D"):
    """(rc, names of the report after redact.py, the count file after `mask` and redact.py) for one box with these failed titles."""
    d = tempfile.mkdtemp(dir=T)
    out = os.path.join(d, "out")
    os.mkdir(out)
    rep = report([spec(t, line=3 + i) for i, t in enumerate(titles)])
    rep["suites"][0]["suites"][0]["title"] = describe
    first = os.path.join(out, "report-wp.json")
    with open(first, "w", encoding="utf-8") as f:
        json.dump(rep, f, indent=2, ensure_ascii=False)   # the form of a Playwright report: one title on each line
    plan, _, _ = R.select(first, "wp", "none", None)
    counts = os.path.join(out, "repeats-wp.json")
    R._write(counts, json.dumps(R.count(plan, os.path.join(d, "none"), "wp", "not-run")) + "\n")
    vals = os.path.join(d, "vals")
    with open(vals, "w", encoding="utf-8") as f:
        f.write("".join(v + "\n" for v in values))
    other = os.path.join(d, "kept.json")
    if not keep_report:
        os.rename(first, other)
    before = None
    if keep_report:
        with open(first, "rb") as f:
            before = f.read()
    rc = R.main(["mask", "--values-file", vals, "--counts", counts, "--report", first])
    if keep_report:
        with open(first, "rb") as f:
            check("mask: the first report has the same bytes after the step (%r)" % titles[0][:40], f.read() == before)
    if not keep_report:
        os.rename(other, first)
    subprocess.run([sys.executable, "-I", os.path.join(HERE, "redact.py"), "--values-file", vals, "--enforce", out], check=True, capture_output=True)
    with open(first, "rb") as f, open(counts) as g:
        return rc, F.read_report(f.read()), json.load(g)


def leaks(doc, values):
    return [v for e in doc["names"] for v in values if v in F.FR.decode_name(e["name"])]


VALUES = {
    "a value with escaped characters": "Dummy!Value@2026",
    "a value with a quote and a backslash": 'Du"mmy\\Value99',
    "a value that is not ASCII": "Dummy\u00e9\u00fc\u4e2dValue",
    "a value with the name separator": "Dummy > Value!",
    "a value with two colons": "Dummy::Value!",
}
for what, v in VALUES.items():
    rc, seen, doc = masked(["logs in with %s now" % v, "a plain one"], [v])
    check("mask, %s: the count file does not hold it" % what, rc == 0 and len(doc["names"]) == 2 and not leaks(doc, [v]))
    check("mask, %s: each name is the name of the redacted report" % what, sorted(e["name"] for e in doc["names"]) == seen["names"])

v = VALUES["a value with escaped characters"]
rc, seen, doc = masked(["one"], [v], describe="Account " + v)
check("mask: a value in a suite title is masked and the name joins", rc == 0 and not leaks(doc, [v]) and [e["name"] for e in doc["names"]] == seen["names"])
rc, seen, doc = masked(["logs in with " + v], [v], keep_report=False)
check("mask: with no first report the value is still masked", rc == 0 and len(doc["names"]) == 1 and not leaks(doc, [v]))

# the shapes of redact.py, with no known value: the two files give one name
SHAPES = ["sends password: Ab!cd to the form", "opens https://admin:pw!x@host.example/a", "sends Authorization: Basic ZHVtbXk6ZHVtbXk= now",
          "keeps cookie: a=b!c > d=e", 'posts {"token": "Ab!cdef"}', "runs curl -u admin:pw!word https://h.example", "a title with no secret: @tag #1"]
for t in SHAPES:
    rc, seen, doc = masked([t], [])
    check("mask, shape %r: the name is the name of the redacted report" % t, rc == 0 and [e["name"] for e in doc["names"]] == seen["names"])

# a title that STARTS with the flag, under a curl title: the report has a quote before the flag, not a space, and the name of the count file has " > " before it
for suite, t, v in (("then curl", "-u root:word99one x", "word99one"),   # gitleaks:allow (a made value of this test, no real login)
                    ("runs curl", "-u root:word99two x", "word99two"),   # gitleaks:allow (the same)
                    ("curl", "--user root:word99tri", "word99tri"),   # gitleaks:allow (the same)
                    ("curl", "-uroot:word99for", "word99for"),   # gitleaks:allow (the same)
                    ("curl", "-u 'root:word99 five'", "word99")):   # gitleaks:allow (the same)
    rc, seen, doc = masked([t], [], describe=suite)
    got = [e["name"] for e in doc["names"]]
    check("mask, %r under %r: the name of the count file is the name of the report" % (t, suite), rc == 0 and len(got) == 1 and got == seen["names"])
    check("mask, %r under %r: neither file holds the password" % (t, suite), not leaks(doc, [v]) and not any(v in n for n in seen["names"]))

# a mask can make a name longer than the cap: it is counted as unreadable, as the report side counts it
longv = "Ab!d99"
long_title = "x" * 570 + " " + longv
rc, seen, doc = masked([long_title, "short one"], [longv])
check("mask: a name over the cap after the mask is not written and is counted unreadable, the same as the report side",
      rc == 0 and [e["name"] for e in doc["names"]] == seen["names"] and doc["unreadable"] == seen["unreadable"])
rc, seen, doc = masked(["fine"], [])
check("mask: the counts, reasons and other fields do not change", rc == 0 and rows(doc) == {seen["names"][0]: (0, 0, "not-started")}
      and (doc["schema"], doc["arm"], doc["recording"], doc["evidence"], doc["unreadable"]) == (1, "wp", "off", "not-run", 0))

# a pattern that needs two parts of one name: the mask works part by part, as the report has one title on each line
rc, seen, doc = masked(["a=b1234 here"], [], describe="sets cookie: x")
check("mask: a pattern does not run across the parts of one name, so the name joins", rc == 0 and [e["name"] for e in doc["names"]] == seen["names"])
# a pattern that needs two lines of the report (a nonce field named in one title, its value in the next): the count file gets the same names
rc, seen, doc = masked(["has name='nonce' set", "has value='abcdef1234' here"], [])
check("mask: a pattern that runs over two lines of the report gives the same names in both files",
      rc == 0 and sorted(e["name"] for e in doc["names"]) == sorted(seen["names"]) and len(seen["names"]) == 2 and not leaks(doc, ["abcdef1234"]))
# redact.py runs over the count file after `mask`: one entry on each line, so a pattern does not join two entries
rc, seen, doc = masked(["a runs curl now", "b passes -u admin:word99 here"], [])   # gitleaks:allow (a made value of this test, no real login)
check("mask: redact.py does not join two entries of the count file, so both names join",
      rc == 0 and sorted(e["name"] for e in doc["names"]) == seen["names"] and len(seen["names"]) == 2)
# two names that differ only inside a known value are one name after the mask: written one time, with no count, as the report side does
two = ["logs in with Dummy!Value@2026", "logs in with Other!Value@2026"]
rc, seen, doc = masked(two, ["Dummy!Value@2026", "Other!Value@2026"])
check("mask: a name that is written already is counted unreadable and the one entry gets no count",
      rc == 0 and [e["name"] for e in doc["names"]] == seen["names"] and len(seen["names"]) == 1 and doc["unreadable"] == seen["unreadable"] == 1
      and (doc["names"][0]["runs"], doc["names"][0]["passed"], doc["names"][0]["reason"]) == (0, 0, "ambiguous"))

# two cases that were stated limits before #3375: redact.py reads each entry again as one line of escaped text, and masked more there than in the report. It must
# give both files one name now (docs/engineering/conformance.md). No value is in either file.
for what, titles, describe in (("a quoted curl pair", ["runs curl -u 'admin:pw word99' https://h.example"], "D"),   # gitleaks:allow (a made value of this test, no real login)
                               ("a curl word in the suite title, a user flag in the test title", ["passes -u admin:word99 here"], "runs curl")):   # gitleaks:allow (the same)
    rc, seen, doc = masked(titles, [], describe=describe)
    got = [e["name"] for e in doc["names"]]
    check("mask, %s: the name of the count file is the name of the report, and holds no password" % what,
          rc == 0 and len(got) == 1 and got == seen["names"] and not leaks(doc, ["word99"]) and not any("word99" in n for n in seen["names"]))

# #4770: the scan reads each name in its plain form, where a mask over the JSON text of the title can stop at a JSON escape. `mask` masks that form too,
# so the count file that the box makes does not stop its own scan.
rc, seen, doc = masked(["rejects a password: \x1b[31mMadePw99 here"], ["Dummy!Value@2026"])
plain = os.path.join(tempfile.mkdtemp(dir=T), "repeats-wp.json")
R._write(plain, json.dumps(doc, sort_keys=True, indent=1) + "\n")
check("mask: a shape that only the plain name has is masked, and the scan of the count file is clean",
      rc == 0 and len(doc["names"]) == 1 and not leaks(doc, ["MadePw99"]) and scan.scan_file(plain, R.RD.all_forms(["Dummy!Value@2026"])) == [])

bad = put("bad-counts.json", "{")
good = put("good-counts.json", {"schema": 1, "arm": "wp", "recording": "off", "evidence": "ran", "unreadable": 0, "names": []})
vals = put("some-values", "Dummy!Value@2026\n")
check("mask: a count file that cannot be read is exit 2", R.main(["mask", "--values-file", vals, "--counts", bad, "--report", path("no-report")]) == 2)
check("mask: a values file that cannot be read is exit 2", R.main(["mask", "--values-file", path("no-values"), "--counts", good, "--report", path("no-report")]) == 2)

# ---- the lines of the failed repeats (#4807): name-<i>.json belongs to the i-th SELECTED name of the plan, not to its i-th entry
d = path("tries")
os.mkdir(d)
plan = {"names": [{"name": name(t), "reason": r} for t, r in (("h", "hint"), ("twice", "ambiguous"), ("first", ""), ("nowhere", "no-location"), ("second", ""))], "unreadable": 0}
put(os.path.join("tries", "plan.json"), plan)
put(os.path.join("tries", "name-1.json"), report([spec("first", tests=[test()])]))
put(os.path.join("tries", "name-2.json"), report([spec("second", tests=[test(), test("expected", "passed"), test()])]))
got = [(n, [run for run, _ in tries]) for n, _file, tries in R.failed_tries(os.path.join(d, "plan.json"), d)]
check("repeat lines: the reports belong to the selected names, past the entries that were not selected", got == [(name("first"), [1]), (name("second"), [1, 3])])

# #4835: only the first try of a repeat counts. A retry that fails after a pass is no failed try; a pass after a failed try does not take it away.
put(os.path.join("tries", "name-1.json"), report([spec("first", tests=[test("flaky", "passed", retries=("failed",)), test("flaky", "failed", retries=("passed",))])]))
got = [(n, [run for run, _ in tries]) for n, _file, tries in R.failed_tries(os.path.join(d, "plan.json"), d)]
check("repeat lines: the first try of a repeat decides, not a later retry", got[0] == (name("first"), [2]))

if FAILS:
    print("FAIL repeats_test: %d" % FAILS)
    sys.exit(1)
print("PASS repeats_test")

#!/usr/bin/env python3
"""Plants each defect the coverage gate exists for and demands a failure (#2636, ernst TM-CT1216-14, -15). A gate that
cannot go red is not a gate. Each case reads the real functions of tests/ci/coverage_gate.py; none needs pcov or node."""
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import coverage_gate as cg  # noqa: E402

fails = 0


def check(label, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + label)
    if not ok:
        fails += 1


HDR = "# floors\n"
BASE = HDR + "php 60.5\njs 70\n"
real = open(os.path.join(cg.ROOT, cg.FLOOR_FILE), encoding="utf-8").read()
check("the real floor file parses with no error", cg.parse_floors(real)[2] == [])

# 1. a coverage drop goes red; a measurement at or above the floor does not
floors = cg.parse_floors(BASE)[0]
check("php below the floor -> red", any("php coverage" in e and "below" in e for e in cg.measure_errs({"php": 60.4, "js": 80.0}, floors)))
check("js below the floor -> red", any("js coverage" in e and "below" in e for e in cg.measure_errs({"php": 61.0, "js": 69.9}, floors)))
check("at the floor -> green", cg.measure_errs({"php": 60.5, "js": 70.0}, floors) == [])

# 2. a lowered floor file goes red, unless it carries the lowering line for exactly that drop
LOW = HDR + "php 55\njs 70\n"
check("php floor lowered, no log line -> red", any("dropped" in e for e in cg.ratchet_errs(LOW, BASE)))
check("floor line deleted -> red", any("no php floor" in e for e in cg.ratchet_errs(HDR + "js 70\n", BASE)))
check("floor raised -> green", cg.ratchet_errs(HDR + "php 61\njs 70\n", BASE) == [])
LOGGED = LOW + "lowered 2026-12-16 php 60.5 55 pagefeather#2636\n"
check("floor lowered with its log line -> green", cg.ratchet_errs(LOGGED, BASE) == [])
check("log line for another drop -> red", any("dropped" in e for e in cg.ratchet_errs(LOW + "lowered 2026-12-16 php 60 55 pagefeather#2636\n", BASE)))
check("log line for the other key -> red", any("dropped" in e for e in cg.ratchet_errs(LOW + "lowered 2026-12-16 js 60.5 55 pagefeather#2636\n", BASE)))
BASE_LOGGED = BASE + "lowered 2026-12-16 php 60.5 55 pagefeather#2636\n"
check("a log line that the base already had is not a new act -> red", any("dropped" in e for e in cg.ratchet_errs(LOGGED, BASE_LOGGED)))
check("a malformed line in the floor file -> red", cg.parse_floors(BASE + "php 1e9\n")[2] != [])
check("the same key twice -> red", cg.parse_floors(BASE + "php 1\n")[2] != [])
check("the base has no floor file (first change) -> only the head is checked", cg.ratchet_errs(BASE, None) == [])
check("the base floor file is unreadable -> red", cg.ratchet_errs(BASE, "garbage\n") != [])

# Conrad 2026-12-16: a lowered floor that passes the ratchet is announced, one line per kind, as a warning and in the job summary
check("lowered with its line -> exactly one warning", cg.lowered_notices(LOGGED, BASE) == [
    "::warning title=FLOOR LOWERED::php 60.5 -> 55 (lowered 2026-12-16 php 60.5 55 pagefeather#2636)"])
TWO = HDR + "php 55\njs 50\nlowered 2026-12-16 php 60.5 55 pagefeather#2636\nlowered 2026-12-16 js 70 50 pagefeather#2636\n"
check("two kinds lowered -> two warnings, one per kind", len(cg.lowered_notices(TWO, BASE)) == 2)
check("an unchanged floor -> none", cg.lowered_notices(BASE, BASE) == [])
check("a raised floor -> none", cg.lowered_notices(HDR + "php 61\njs 70\n", BASE) == [])
check("a drop with no line -> none here (the ratchet fails it)", cg.lowered_notices(LOW, BASE) == [])
check("a log line the base already had -> none", cg.lowered_notices(BASE_LOGGED, BASE_LOGGED) == [])
check("no base floor file -> none", cg.lowered_notices(BASE, None) == [])
import tempfile  # noqa: E402
with tempfile.TemporaryDirectory() as d:
    sp = os.path.join(d, "summary.md")
    cg.announce(cg.lowered_notices(LOGGED, BASE), sp)
    check("the summary file gets the same line", open(sp, encoding="utf-8").read() == "::warning title=FLOOR LOWERED::php 60.5 -> 55 (lowered 2026-12-16 php 60.5 55 pagefeather#2636)\n")
    sp2 = os.path.join(d, "none.md")
    cg.announce([], sp2)
    check("no notice, no summary write", not os.path.exists(sp2))
    cg.announce(cg.lowered_notices(LOGGED, BASE), None)  # no GITHUB_STEP_SUMMARY: stdout only, no error
    check("no summary variable is fine", True)

# 3. a deleted test that removes a JS module from the report goes red: the denominator is every pinned file, in lines
files = ["runtime/index/a.mjs", "runtime/index/b.mjs", "runtime/index/c.mjs"]
full = {"runtime/index/a.mjs": (100, 90), "runtime/index/b.mjs": (100, 80), "runtime/index/c.mjs": (100, 10)}
disk = {f: 100 for f in files}
gone = {k: v for k, v in full.items() if k != "runtime/index/c.mjs"}  # the only test of c.mjs deleted: c leaves the report
before = cg.js_percent(full, files, disk)[0]
after, per = cg.js_percent(gone, files, disk)
naive = 100.0 * sum(h for f, h in gone.values()) / sum(f for f, h in gone.values())  # what a report-only total would say
check("a module out of the report counts its disk lines as found, none hit %s" % (per["runtime/index/c.mjs"],), per["runtime/index/c.mjs"] == (100, 0))
check("the percent after the deletion (%.1f) is lower than before (%.1f)" % (after, before), after < before)
check("a report-only total would have gone UP (%.1f > %.1f): the instrument sees what it must" % (naive, before), naive > before)
check("so the deleted test goes red against the floor", any("js coverage" in e for e in cg.measure_errs({"php": 1.0, "js": after}, {"php": 0.0, "js": round(before, 2)})))
# SHOULD-1 (ernst): five one-line modules at 100 % must not hide a lost test. Pinned list: a module not on the list fails; on the list, lines weigh.
pad = ["runtime/index/zz-pad-%s.mjs" % c for c in "abcde"]
disk_pad = ["runtime/index/a.mjs", "runtime/index/b.mjs", "runtime/index/c.mjs"] + pad
check("a module on disk and not in the pinned list -> red", any("zz-pad-a.mjs is not in" in e for e in cg.module_errs(files, disk_pad)))
check("a pinned module not on disk -> red", any("not on disk" in e for e in cg.module_errs(files + ["runtime/index/gone.mjs"], files)))
check("the pinned list equals the disk -> green", cg.module_errs(files, files) == [])
many = {"runtime/index/m%d.mjs" % i: (200, 100) for i in range(4)}
many["runtime/index/weak.mjs"] = (200, 160)
fm = list(many)
lost = dict(many, **{"runtime/index/weak.mjs": (200, 0)})  # a test lost: weak.mjs drops to 0 hit
padded = dict(lost, **{p: (1, 1) for p in pad})
tot_before = cg.js_percent(many, fm)[0]
tot_padded = cg.js_percent(padded, fm + pad)[0]
check("with line totals, five one-line modules do not hide the lost test (%.2f -> %.2f)" % (tot_before, tot_padded), tot_padded < tot_before - 10)
check("a pinned list line that is not runtime/index/NAME.mjs -> error", cg.parse_modules("runtime/index/a.mjs\n../x.mjs\n")[1] != [])
check("an empty pinned list -> error", cg.parse_modules("# only a comment\n")[1] != [])
check("the real pinned list parses and equals the disk", cg.parse_modules(open(os.path.join(cg.ROOT, cg.MODULES_FILE), encoding="utf-8").read())[1] == []
      and cg.module_errs(cg.parse_modules(open(os.path.join(cg.ROOT, cg.MODULES_FILE), encoding="utf-8").read())[0], cg.index_files()) == [])
# MUST-1 (ernst): any node:coverage directive in a module hides lines
for d in ("/* node:coverage disable */", "/* node:coverage ignore next */", "// node:coverage enable", "/* node:coverage ignore next 3 */"):
    check("the directive %r in a module -> red" % d, cg.directive_errs({"runtime/index/php-request.mjs": "const a = 1;\n" + d + "\nconst b = 2;\n"}) != [])
check("a module with no directive -> green", cg.directive_errs({"runtime/index/a.mjs": "export const a = 1;\n"}) == [])
check("no real runtime/index module holds a node:coverage directive", cg.directive_errs({f: open(os.path.join(cg.ROOT, f), encoding="utf-8").read() for f in cg.index_files()}) == [])

# 4. an unparsable or missing number goes red
good = "coverage php/d1-dialect.php: 70 of 100 lines, 70.0%\n"
check("good php output parses", cg.parse_php(good) == 70.0)
for label, bad in (("empty", ""), ("a changed format", "dialect coverage 70 percent\n"), ("zero lines", "coverage php/d1-dialect.php: 0 of 0 lines, 0.0%\n"),
                   ("two lines", good + good), ("hit over all", "coverage php/d1-dialect.php: 9 of 3 lines, 300.0%\n")):
    check("php output %s -> no number" % label, cg.parse_php(bad) is None)
check("no number -> red", any("no number" in e for e in cg.measure_errs({"php": None, "js": 90.0}, floors)))
check("no js number -> red", any("js coverage: no number" in e for e in cg.measure_errs({"php": 70.0, "js": None}, floors)))
check("a malformed lcov record -> None", cg.parse_lcov("SF:a.mjs\nLF:3\nend_of_record\n") is None)
check("a lcov hit count over the found count -> None", cg.parse_lcov("SF:a.mjs\nLF:3\nLH:9\nend_of_record\n") is None)
check("output with no lcov record (another reporter, a changed format) -> None", cg.parse_lcov("TAP version 13\nok 1 - x\n") is None)
check("a good lcov parses", cg.parse_lcov("SF:./a.mjs\nLF:4\nLH:3\nend_of_record\n") == {"a.mjs": (4, 3)})
check("an empty file list has no percent", cg.js_percent({}, []) is None)
check("a report of zero lines has no percent", cg.js_percent({"a.mjs": (0, 0)}, ["a.mjs"]) is None)

# 5. the base sha: none on a pull_request is a failure, none on a schedule is not
check("no BASE_SHA on pull_request -> error", cg.base_floor_text("", "pull_request")[1] is not None)
check("no BASE_SHA on merge_group -> error", cg.base_floor_text("", "merge_group")[1] is not None)
check("no BASE_SHA on schedule -> allowed", cg.base_floor_text("", "schedule") == (None, None))
check("a BASE_SHA that is not a sha -> error", cg.base_floor_text("main; echo x", "pull_request")[1] is not None)

# SHOULD-2 (ernst): a base without the floor file passes only at the first introduction (the base has no gate script either)
class R:
    def __init__(self, rc=0, out="", err=""):
        self.returncode, self.stdout, self.stderr = rc, out, err


def fake(tree, show="php 1\njs 1\n", fetch_rc=0):
    """A runner over a base tree: the set of paths present at the base."""
    def runner(cmd):
        if cmd[1] == "fetch":
            return R(fetch_rc)
        if cmd[1] == "ls-tree":
            return R(0, cmd[-1] + "\n" if cmd[-1] in tree else "")
        if cmd[1] == "show":
            return R(0, show)
        return R(1, "", "unexpected")
    return runner


SHA = "a" * 40
check("first introduction: the base has neither file -> allowed", cg.base_floor_text(SHA, "pull_request", fake(set())) == (None, None))
check("rename bypass: the base has the gate but not the floor file -> red", cg.base_floor_text(SHA, "pull_request", fake({cg.GATE_FILE}))[1] is not None)
check("the base has both -> its floor text", cg.base_floor_text(SHA, "pull_request", fake({cg.GATE_FILE, cg.FLOOR_FILE})) == ("php 1\njs 1\n", None))
check("the base has the floor file only -> its floor text", cg.base_floor_text(SHA, "pull_request", fake({cg.FLOOR_FILE}))[0] is not None)
# A listed floor can still fail to read. Even plausible stdout must be
# discarded on error. Exercise both event paths that require the base.
def unreadable_floor(cmd):
    if cmd[1] == "show":
        return R(1, "php 1\njs 1\n", "missing blob")
    return fake({cg.GATE_FILE, cg.FLOOR_FILE})(cmd)


for event in ("pull_request", "merge_group"):
    value, error = cg.base_floor_text(SHA, event, unreadable_floor)
    check(event + ": a listed but unreadable floor fails closed",
          value is None and error and "git show" in error and "missing blob" in error)
    check(event + ": a genuinely new gate needs no base floor",
          cg.base_floor_text(SHA, event, fake(set())) == (None, None))

NOSLEEP = []
check("a failed fetch -> red", cg.base_floor_text(SHA, "pull_request", fake(set(), fetch_rc=1), NOSLEEP.append)[1] is not None)


def flaky(fail_first, calls):
    """A runner whose fetch fails the first FAIL_FIRST times (a dropped connection), then answers like fake(set())."""
    inner = fake({cg.GATE_FILE, cg.FLOOR_FILE})

    def runner(cmd):
        if cmd[1] == "fetch":
            calls.append(1)
            return R(1 if len(calls) <= fail_first else 0, "", "fatal: unable to access: Connection timed out after 300016 milliseconds")
        return inner(cmd)
    return runner


# #3084: a dropped fetch of the base is retried, bounded; a fetch that fails on every try is still red.
calls, waits = [], []
check("a fetch that fails 3 times then works -> the floor text, 4 fetches, waits 5 10 15",
      cg.base_floor_text(SHA, "pull_request", flaky(3, calls), waits.append) == ("php 1\njs 1\n", None) and len(calls) == 4 and waits == [5, 10, 15])
calls, waits = [], []
r = cg.base_floor_text(SHA, "pull_request", flaky(99, calls), waits.append)
check("a fetch that fails on every try -> red after exactly 4 fetches, the failure text kept",
      r[0] is None and r[1] is not None and "git fetch of the base" in r[1] and "Connection timed out" in r[1] and len(calls) == 4 and len(waits) == 3)
check("a failed ls-tree is an error, not an absent file", cg.base_floor_text(SHA, "pull_request", lambda c: R(1, "", "boom") if c[1] == "ls-tree" else R(0))[1] is not None)

# #5041: a pull request opened before main raised the floor. base.sha is the older main; the merge checkout has the newer one.
def floor_after_a_raise(repo):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull)

    def git(cmd):
        return subprocess.run(cmd, cwd=repo, env=env, capture_output=True, text=True, timeout=60)

    def do(*args):
        got = git(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid"] + list(args))
        assert got.returncode == 0, got.stderr
        return got.stdout.strip()

    def commit(path, text):
        os.makedirs(os.path.dirname(os.path.join(repo, path)), exist_ok=True)
        with open(os.path.join(repo, path), "w", encoding="utf-8") as fh:
            fh.write(text)
        do("add", "-A")
        do("commit", "-q", "-m", "c")
        return do("rev-parse", "HEAD")

    do("init", "-q")
    do("remote", "add", "origin", repo)
    opened_at = commit(cg.FLOOR_FILE, "php 1\njs 1\n")
    head = commit("product.txt", "pr")
    do("checkout", "-q", "--detach", opened_at)
    commit(cg.FLOOR_FILE, "php 2\njs 2\n")
    do("merge", "-q", "--no-ff", "-m", "m", head)
    pr = {"GITHUB_EVENT_NAME": "pull_request", "PR_HEAD_SHA": head}
    return cg.floor_at_base(repo, pr, git), cg.floor_at_base(repo, dict(pr, PR_HEAD_SHA=opened_at), git)


with tempfile.TemporaryDirectory() as repo:
    newest, refused = floor_after_a_raise(repo)
check("the base floor is that of the first parent of the merge checkout, not of the older base: %r" % (newest,), newest == ("php 2\njs 2\n", None))
check("a merge of another head -> red, with its own text", refused[0] is None and "no base commit: OTHER_HEAD" in refused[1])

print("coverage_gate_test: %d failure(s)" % fails)
sys.exit(1 if fails else 0)

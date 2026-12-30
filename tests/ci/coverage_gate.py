#!/usr/bin/env python3
"""The coverage gate (#2636, ernst TM-CT1216-14, -15, -16).

Measures the PHP dialect coverage (pcov) and the JS coverage of every runtime/index/*.mjs file (node's built-in
--experimental-test-coverage), then fails when a measured percent is below the floor in tests/ci/coverage-floor.txt, when a
floor at head is lower than the floor at the base commit without a lowering log line, or when a number is missing or
cannot be parsed.

  python3 -I tests/ci/coverage_gate.py            measure and enforce (the `coverage` job)
  python3 -I tests/ci/coverage_gate.py --report   measure and print, enforce nothing (to set a floor in a reviewed edit)

Rules (each has a planted proof in tests/ci/coverage_gate_test.py):
  * The percent comes from this run. The floor file holds only the floor, never a result.
  * Floor ratchet (TM-CT1216-14): the floor file at head is compared with the floor file at the base commit (BASE_SHA here; tests/ci/merge_base_sha.py, #5041: the PR base or the merge
    group base). A lower value fails unless the head file carries a line `lowered DATE KEY FROM TO ISSUE` for exactly that
    drop that the base file did not have. That line is the reviewed act. No base sha on a pull_request or merge_group event
    fails; a base without the floor file passes only when it also has no coverage_gate.py (the first introduction); a schedule or workflow_dispatch run has no base, so only the measured-versus-floor check runs there.
  * Fixed denominator (TM-CT1216-15): the JS percent is total lines hit over total lines found across the modules pinned in
    tests/ci/coverage-modules.txt. The list must equal the runtime/index/*.mjs files on disk (a new module fails until it is
    added, a removed one until it is dropped), so five one-line modules cannot hide a lost test. A module that is not in the
    report counts its non-blank lines on disk as found and none as hit, so deleting the one test that loads it cannot raise the
    number. A `node:coverage` directive in any of them fails (it hides lines from the report).
  * Fail closed: a missing or unparsable number is a failure, never 0 and never a pass.
The floor is read from the file, so the job text holds no floor literal (tests/ci/ci_split.py checks that).
"""
import glob
import os
import re
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import merge_base_sha  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FLOOR_FILE = "tests/ci/coverage-floor.txt"
MODULES_FILE = "tests/ci/coverage-modules.txt"
GATE_FILE = "tests/ci/coverage_gate.py"
KEYS = ("php", "js")
NUM = r"[0-9]+(?:\.[0-9]+)?"
FLOOR_LINE = re.compile(r"^(php|js) (%s)$" % NUM)
LOWER_LINE = re.compile(r"^lowered ([0-9]{4}-[0-9]{2}-[0-9]{2}) (php|js) (%s) (%s) ([A-Za-z0-9_.-]+#[0-9]+)$" % (NUM, NUM))
PHP_LINE = re.compile(r"^coverage php/d1-dialect\.php: ([0-9]+) of ([0-9]+) lines, (%s)%%$" % NUM, re.M)


def parse_floors(text):
    """({key: float}, [(date, key, from, to, issue)], [errors]) of a floor file. Blank lines and # comments are skipped."""
    floors, lowered, errs = {}, [], []
    for n, line in enumerate(text.split("\n"), 1):
        if not line.strip() or line.startswith("#"):
            continue
        m = FLOOR_LINE.match(line)
        if m:
            if m.group(1) in floors:
                errs.append("floor file: %s twice (line %d)" % (m.group(1), n))
            floors[m.group(1)] = float(m.group(2))
            continue
        m = LOWER_LINE.match(line)
        if m:
            lowered.append((m.group(1), m.group(2), float(m.group(3)), float(m.group(4)), m.group(5)))
            continue
        errs.append("floor file: line %d is not `php N`, `js N` or `lowered DATE KEY FROM TO repo#N`: %r" % (n, line))
    for k in KEYS:
        if k not in floors:
            errs.append("floor file has no %s floor" % k)
    return floors, lowered, errs


def ratchet_errs(head_text, base_text):
    """Failures of the head floor file against the base one (TM-CT1216-14). base_text None means the base has no floor file."""
    hf, hl, errs = parse_floors(head_text)
    if base_text is None:
        return errs
    bf, bl, berrs = parse_floors(base_text)
    if berrs:
        return errs + ["the floor file at the base is unreadable: %s" % "; ".join(berrs)]
    for k in KEYS:
        if k in hf and hf[k] < bf[k]:
            new = [x for x in hl if x not in bl and x[1] == k and x[2] == bf[k] and x[3] == hf[k]]
            if not new:
                errs.append("the %s floor dropped from %s to %s with no new line `lowered DATE %s %s %s repo#ISSUE` in %s; "
                            "a real decrease is a second, explicit edit in the same PR (the reviewed act)" % (k, bf[k], hf[k], k, bf[k], hf[k], FLOOR_FILE))
    return errs


def lowered_notices(head_text, base_text):
    """One `::warning title=FLOOR LOWERED::KIND OLD -> NEW (the lowered line)` per floor that is lower at head than at the base and
    that the ratchet let pass (a new matching `lowered` line). A drop with no such line is a failure in ratchet_errs, not a notice."""
    if base_text is None:
        return []
    hf, hl, _ = parse_floors(head_text)
    bf, bl, _ = parse_floors(base_text)
    base_lines = set(base_text.split("\n"))
    out = []
    for k in KEYS:
        if k in hf and k in bf and hf[k] < bf[k]:
            for line in head_text.split("\n"):
                m = LOWER_LINE.match(line)
                if m and line not in base_lines and m.group(2) == k and float(m.group(3)) == bf[k] and float(m.group(4)) == hf[k]:
                    out.append("::warning title=FLOOR LOWERED::%s %s -> %s (%s)" % (k, m.group(3), m.group(4), line))
                    break
    return out


def announce(notices, summary_path=None):
    """Print each notice (a GitHub warning annotation on the check) and append it to the job summary file when there is one."""
    for n in notices:
        print(n)
    if summary_path and notices:
        with open(summary_path, "a", encoding="utf-8") as fh:
            for n in notices:
                fh.write(n + "\n")


def parse_php(text):
    """The PHP line percent from coverage.php output, or None when the line is missing or not exactly the known shape."""
    ms = PHP_LINE.findall(text)
    if len(ms) != 1:
        return None
    hit, all_, pct = int(ms[0][0]), int(ms[0][1]), float(ms[0][2])
    if all_ == 0 or hit > all_:
        return None
    return 100.0 * hit / all_  # from the counts: the printed percent has one decimal


def parse_lcov(text):
    """{file: (lines found, lines hit)} from an lcov report, or None when a record is malformed."""
    out = {}
    cur = None
    lf = lh = None
    for line in text.split("\n"):
        if line.startswith("SF:"):
            cur, lf, lh = os.path.normpath(line[3:].strip()), None, None
        elif line.startswith("LF:") and cur:
            lf = int(line[3:]) if line[3:].strip().isdigit() else None
        elif line.startswith("LH:") and cur:
            lh = int(line[3:]) if line[3:].strip().isdigit() else None
        elif line.strip() == "end_of_record" and cur:
            if lf is None or lh is None or lh > lf:
                return None
            out[cur] = (lf, lh)
            cur = None
    return out or None  # no record at all is not a report


def parse_modules(text):
    """[module path, ...] of the pinned list; blank lines and # comments are skipped. Errors for a line that is not runtime/index/NAME.mjs."""
    mods, errs = [], []
    for n, line in enumerate(text.split("\n"), 1):
        if not line.strip() or line.startswith("#"):
            continue
        if not re.fullmatch(r"runtime/index/[A-Za-z0-9_.-]+\.mjs", line):
            errs.append("%s line %d is not runtime/index/NAME.mjs: %r" % (MODULES_FILE, n, line))
        elif line in mods:
            errs.append("%s lists %s twice" % (MODULES_FILE, line))
        else:
            mods.append(line)
    if not mods:
        errs.append("%s lists no module" % MODULES_FILE)
    return mods, errs


def module_errs(pinned, on_disk):
    """The pinned list must be exactly the runtime/index/*.mjs files on disk."""
    errs = []
    for f in sorted(set(on_disk) - set(pinned)):
        errs.append("%s is not in %s: add it in the same PR (a module outside the list is outside the denominator)" % (f, MODULES_FILE))
    for f in sorted(set(pinned) - set(on_disk)):
        errs.append("%s is in %s but not on disk: drop the line in the same PR" % (f, MODULES_FILE))
    return errs


def directive_errs(texts):
    """{file: source text}. A `node:coverage` directive (ignore, disable, enable, ignore next) hides lines from the report (TM-CT1216-15)."""
    return ["%s holds a node:coverage directive: it hides lines from the report, so the percent no longer counts them" % f
            for f, s in sorted(texts.items()) if "node:coverage" in s]


def js_percent(report, files, disk_lines=None):
    """(total lines hit / total lines found over files, {file: (found, hit)}). A file not in the report counts its non-blank
    lines on disk (disk_lines[file], default 1) as found and 0 as hit. None when there is nothing to count."""
    if not files:
        return None
    per = {}
    for f in files:
        if os.path.normpath(f) in report:
            per[f] = report[os.path.normpath(f)]
        else:
            per[f] = ((disk_lines or {}).get(f, 1), 0)
    lf = sum(v[0] for v in per.values())
    if lf == 0:
        return None
    return 100.0 * sum(v[1] for v in per.values()) / lf, per


def measure_errs(measured, floors):
    errs = []
    for k in KEYS:
        v = measured.get(k)
        if v is None:
            errs.append("%s coverage: no number (missing or unparsable output); a missing number is a failure" % k)
        elif k in floors and v + 1e-9 < floors[k]:
            errs.append("%s coverage %.2f %% is below the floor %.2f %%" % (k, v, floors[k]))
    return errs


FETCH_TRIES = 4  # #3084: github.com drops a connection now and then; the fetch of the base is tried 4 times, then it fails
FETCH_DELAY_S = 5  # the wait after try N is 5 * N seconds
FETCH_LIMIT_S = 120  # one try's limit (a dead connection otherwise waits 300 s)


def run(cmd, **kw):
    if cmd[:2] == ["git", "fetch"]:
        kw.setdefault("timeout", FETCH_LIMIT_S)
    try:
        return subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, **kw)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(cmd, 124, "", "timed out after %d s" % kw["timeout"])


def base_floor_text(base_sha, event, runner=None, sleep=None):
    """(text or None, error or None). The floor file at the base commit. None with no error: schedule or workflow_dispatch (no base),
    or the first introduction (the base has neither the floor file nor this script). A base that has the script but not the
    floor file is a failure (a rename of the floor file must not skip the ratchet)."""
    runner = runner or run
    if not base_sha:
        if event in ("schedule", "workflow_dispatch"):
            return None, None
        return None, "no BASE_SHA on a %r event: the floor cannot be compared with the base, which is a failure" % event
    if not re.fullmatch(r"[0-9a-f]{40}", base_sha):
        return None, "BASE_SHA is not a 40 hex sha: %r" % base_sha
    sleep = sleep or time.sleep
    for attempt in range(1, FETCH_TRIES + 1):
        f = runner(["git", "fetch", "-q", "--no-tags", "--depth=1", "origin", base_sha])
        if f.returncode == 0 or attempt == FETCH_TRIES:
            break
        print("coverage_gate: git fetch of the base failed (try %d of %d); next in %d s" % (attempt, FETCH_TRIES, FETCH_DELAY_S * attempt), file=sys.stderr)
        sleep(FETCH_DELAY_S * attempt)
    if f.returncode != 0:
        return None, "git fetch of the base %s failed: %s" % (base_sha, f.stderr.strip())
    present = {}
    for path in (FLOOR_FILE, GATE_FILE):
        r = runner(["git", "ls-tree", "--name-only", base_sha, "--", path])
        if r.returncode != 0:
            return None, "git ls-tree of %s at the base failed: %s" % (path, r.stderr.strip())
        present[path] = r.stdout.strip() == path
    if not present[FLOOR_FILE]:
        if present[GATE_FILE]:
            return None, "the base has %s but no %s: a base without the floor file is a failure once the gate exists (a rename must not skip the ratchet)" % (GATE_FILE, FLOOR_FILE)
        return None, None  # the first introduction of the gate
    s = runner(["git", "show", "%s:%s" % (base_sha, FLOOR_FILE)])
    if s.returncode != 0:
        return None, "git show of the floor file at the base failed: %s" % s.stderr.strip()
    return s.stdout, None


def floor_at_base(root, env, runner=None, sleep=None):
    """base_floor_text() of the base commit that merge_base_sha names for this checkout (#5041). A base it refuses is an error."""
    base_sha, why = merge_base_sha.base_sha(root, env)
    if why:
        return None, "no base commit: " + why
    return base_floor_text(base_sha, env.get("GITHUB_EVENT_NAME", ""), runner, sleep)


def measure_php(floor):
    r = run(["php", "-d", "pcov.enabled=1", "runtime/tests/coverage.php", repr(floor)])
    sys.stdout.write(r.stdout)
    sys.stderr.write(r.stderr)
    return parse_php(r.stdout)


def js_test_files():
    out = []
    for p in sorted(glob.glob(os.path.join(ROOT, "runtime", "tests", "*.test.mjs"))):
        with open(p, encoding="utf-8") as fh:
            if re.search(r"index/[A-Za-z0-9_.-]+\.mjs", fh.read()):
                out.append(os.path.relpath(p, ROOT))
    return out


def index_files():
    return sorted(os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(ROOT, "runtime", "index", "*.mjs")))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as fh:
        return fh.read()


def measure_js(modules):
    tests = js_test_files()
    if not tests:
        return None, "no test file imports runtime/index"
    with tempfile.TemporaryDirectory() as d:
        dest = os.path.join(d, "js.lcov")
        # A test that fails is the other jobs' to report; here it only lowers the percent, and a crash that leaves no report is a failure.
        r = run(["node", "--test", *os.environ.get("NODE_TEST_LIMIT", "").split(), "--experimental-test-coverage", "--test-reporter=lcov", "--test-reporter-destination=" + dest,
                 "--test-reporter=spec", "--test-reporter-destination=stdout"] + tests)
        sys.stdout.write(r.stdout[-3000:])
        if not os.path.exists(dest):
            return None, "node wrote no lcov report (rc %s): %s" % (r.returncode, r.stderr.strip()[-500:])
        with open(dest, encoding="utf-8") as fh:
            report = parse_lcov(fh.read())
    if report is None:
        return None, "the lcov report is malformed"
    disk = {f: sum(1 for l in read(f).split("\n") if l.strip()) for f in modules}
    res = js_percent(report, modules, disk)
    if res is None:
        return None, "no module to count"
    pct, per = res
    for f in sorted(per):
        print("  js %-40s %4d of %4d lines%s" % (f, per[f][1], per[f][0], "" if os.path.normpath(f) in report else "  (not in the report: 0 hit)"))
    return pct, None


def main(argv):
    report_only = "--report" in argv
    with open(os.path.join(ROOT, FLOOR_FILE), encoding="utf-8") as fh:
        head = fh.read()
    floors, _, ferrs = parse_floors(head)
    errs = list(ferrs)
    if not report_only:
        base, berr = floor_at_base(ROOT, os.environ)
        if berr:
            errs.append(berr)
        else:
            r = ratchet_errs(head, base)
            errs.extend(r)
            if not r:
                announce(lowered_notices(head, base), os.environ.get("GITHUB_STEP_SUMMARY"))
    measured = {}
    measured["php"] = measure_php(floors.get("php", 0.0))
    modules, merrs = parse_modules(read(MODULES_FILE))
    disk_files = index_files()
    merrs += module_errs(modules, disk_files)
    merrs += directive_errs({f: read(f) for f in disk_files})
    errs.extend(merrs)
    if merrs:
        measured["js"], jerr = None, "the module list or a source file is wrong (above)"
    else:
        measured["js"], jerr = measure_js(modules)
    if jerr:
        errs.append("js coverage: " + jerr)
    for k in KEYS:
        print("coverage %s: %s" % (k, "%.4f %%" % measured[k] if measured[k] is not None else "NO NUMBER"))
    if not report_only:
        errs.extend(e for e in measure_errs(measured, floors) if not (jerr and e.startswith("js coverage: no number")))
    for e in errs:
        print("FAIL " + e)
    return 1 if errs and not report_only else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

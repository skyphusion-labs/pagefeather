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
  * Floor ratchet (TM-CT1216-14): the floor file at head is compared with the floor file at BASE_SHA (the PR base or the merge
    group base). A lower value fails unless the head file carries a line `lowered DATE KEY FROM TO ISSUE` for exactly that
    drop that the base file did not have. That line is the reviewed act. No base sha on a pull_request or merge_group event
    fails; a schedule or workflow_dispatch run has no base, so only the measured-versus-floor check runs there.
  * Fixed denominator (TM-CT1216-15): the JS percent is the mean of the line percent of EVERY runtime/index/*.mjs file on disk;
    a file that is not in the report counts 0 %, so deleting the one test that loads a module cannot raise the number.
  * Fail closed: a missing or unparsable number is a failure, never 0 and never a pass.
The floor is read from the file, so the job text holds no floor literal (tests/ci/ci_split.py checks that).
"""
import glob
import os
import re
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FLOOR_FILE = "tests/ci/coverage-floor.txt"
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


def js_percent(report, files):
    """(mean line percent over files, per-file {file: pct}); a file not in the report is 0 %. None when there are no files."""
    if not files:
        return None
    per = {}
    for f in files:
        lf, lh = report.get(os.path.normpath(f), (0, 0))
        per[f] = 100.0 * lh / lf if lf else 0.0
    return sum(per.values()) / len(per), per


def measure_errs(measured, floors):
    errs = []
    for k in KEYS:
        v = measured.get(k)
        if v is None:
            errs.append("%s coverage: no number (missing or unparsable output); a missing number is a failure" % k)
        elif k in floors and v + 1e-9 < floors[k]:
            errs.append("%s coverage %.2f %% is below the floor %.2f %%" % (k, v, floors[k]))
    return errs


def run(cmd, **kw):
    return subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, **kw)


def base_floor_text(base_sha, event):
    """(text or None, error or None). The floor file at the base commit."""
    if not base_sha:
        if event in ("schedule", "workflow_dispatch"):
            return None, None
        return None, "no BASE_SHA on a %r event: the floor cannot be compared with the base, which is a failure" % event
    if not re.fullmatch(r"[0-9a-f]{40}", base_sha):
        return None, "BASE_SHA is not a 40 hex sha: %r" % base_sha
    f = run(["git", "fetch", "-q", "--no-tags", "--depth=1", "origin", base_sha])
    if f.returncode != 0:
        return None, "git fetch of the base %s failed: %s" % (base_sha, f.stderr.strip())
    s = run(["git", "show", "%s:%s" % (base_sha, FLOOR_FILE)])
    if s.returncode != 0:
        return None, None  # the base has no floor file: this change adds it
    return s.stdout, None


def measure_php(floor):
    r = run(["php", "-d", "pcov.enabled=1", "runtime/tests/coverage.php", repr(floor)])
    sys.stdout.write(r.stdout)
    sys.stderr.write(r.stderr)
    return parse_php(r.stdout)


def js_test_files():
    out = []
    for p in sorted(glob.glob(os.path.join(ROOT, "runtime", "tests", "*.test.mjs"))):
        with open(p, encoding="utf-8") as fh:
            if re.search(r"index/[a-z-]+\.mjs", fh.read()):
                out.append(os.path.relpath(p, ROOT))
    return out


def index_files():
    return sorted(os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(ROOT, "runtime", "index", "*.mjs")))


def measure_js():
    tests = js_test_files()
    if not tests:
        return None, "no test file imports runtime/index"
    with tempfile.TemporaryDirectory() as d:
        dest = os.path.join(d, "js.lcov")
        # A test that fails is the other jobs' to report; here it only lowers the percent, and a crash that leaves no report is a failure.
        r = run(["node", "--test", "--experimental-test-coverage", "--test-reporter=lcov", "--test-reporter-destination=" + dest,
                 "--test-reporter=spec", "--test-reporter-destination=stdout"] + tests)
        sys.stdout.write(r.stdout[-3000:])
        if not os.path.exists(dest):
            return None, "node wrote no lcov report (rc %s): %s" % (r.returncode, r.stderr.strip()[-500:])
        with open(dest, encoding="utf-8") as fh:
            report = parse_lcov(fh.read())
    if report is None:
        return None, "the lcov report is malformed"
    res = js_percent(report, index_files())
    if res is None:
        return None, "no runtime/index/*.mjs file on disk"
    pct, per = res
    for f in sorted(per):
        print("  js %-40s %6.2f %%%s" % (f, per[f], "" if os.path.normpath(f) in report else "  (not in the report: 0 %)"))
    return pct, None


def main(argv):
    report_only = "--report" in argv
    with open(os.path.join(ROOT, FLOOR_FILE), encoding="utf-8") as fh:
        head = fh.read()
    floors, _, ferrs = parse_floors(head)
    errs = list(ferrs)
    if not report_only:
        base, berr = base_floor_text(os.environ.get("BASE_SHA", ""), os.environ.get("GITHUB_EVENT_NAME", ""))
        if berr:
            errs.append(berr)
        else:
            errs.extend(ratchet_errs(head, base))
    measured = {}
    measured["php"] = measure_php(floors.get("php", 0.0))
    measured["js"], jerr = measure_js()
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

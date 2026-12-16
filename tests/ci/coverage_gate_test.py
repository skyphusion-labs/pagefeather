#!/usr/bin/env python3
"""Plants each defect the coverage gate exists for and demands a failure (#2636, ernst TM-CT1216-14, -15). A gate that
cannot go red is not a gate. Each case reads the real functions of tests/ci/coverage_gate.py; none needs pcov or node."""
import os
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
check("a log line that the base already had is not a new act -> red", any("dropped" in e for e in cg.ratchet_errs(LOGGED, BASE_LOGGED.replace("php 60.5", "php 60.5"))))
check("a malformed line in the floor file -> red", cg.parse_floors(BASE + "php 1e9\n")[2] != [])
check("the same key twice -> red", cg.parse_floors(BASE + "php 1\n")[2] != [])
check("the base has no floor file (first change) -> only the head is checked", cg.ratchet_errs(BASE, None) == [])
check("the base floor file is unreadable -> red", cg.ratchet_errs(BASE, "garbage\n") != [])

# 3. a deleted test that removes a JS module from the report goes red: the denominator is every file on disk
files = ["runtime/index/a.mjs", "runtime/index/b.mjs", "runtime/index/c.mjs"]
full = {"runtime/index/a.mjs": (100, 90), "runtime/index/b.mjs": (100, 80), "runtime/index/c.mjs": (100, 10)}
gone = {k: v for k, v in full.items() if k != "runtime/index/c.mjs"}  # the only test of c.mjs deleted: c leaves the report
before = cg.js_percent(full, files)[0]
after, per = cg.js_percent(gone, files)
naive = sum(100.0 * h / f for f, h in gone.values()) / len(gone)  # what a report-only mean would say
check("a module out of the report scores 0 %% (%s)" % per["runtime/index/c.mjs"], per["runtime/index/c.mjs"] == 0.0)
check("the percent after the deletion (%.1f) is lower than before (%.1f)" % (after, before), after < before)
check("a report-only mean would have gone UP (%.1f > %.1f): the instrument sees what it must" % (naive, before), naive > before)
fl = {"php": 0.0, "js": round(before, 2)}
check("so the deleted test goes red against the floor", any("js coverage" in e for e in cg.measure_errs({"php": 1.0, "js": after}, fl)))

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

# 5. the base sha: none on a pull_request is a failure, none on a schedule is not
check("no BASE_SHA on pull_request -> error", cg.base_floor_text("", "pull_request")[1] is not None)
check("no BASE_SHA on merge_group -> error", cg.base_floor_text("", "merge_group")[1] is not None)
check("no BASE_SHA on schedule -> allowed", cg.base_floor_text("", "schedule") == (None, None))
check("a BASE_SHA that is not a sha -> error", cg.base_floor_text("main; echo x", "pull_request")[1] is not None)

print("coverage_gate_test: %d failure(s)" % fails)
sys.exit(1 if fails else 0)

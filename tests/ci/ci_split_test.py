#!/usr/bin/env python3
"""Runs tests/ci/ci_split.py on the real tree, then plants each defect on a copy and demands a failure
(#1844). A check that cannot go red is not a gate: each planted defect must be named by one failure."""
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ci_split as cs  # noqa: E402

fails = 0


def check(label, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + label)
    if not ok:
        fails += 1


ci = open(os.path.join(cs.ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8").read()
base = open(os.path.join(cs.ROOT, "tests", "ci", "ci-steps-baseline.txt"), encoding="utf-8").read().split("\n")
others = cs.load_others()
real = cs.check(ci, others, base)
check("the real ci.yml has no failure %s" % real[:3], real == [])
# 249 is the count of the unsplit job; each step added after the split raises it (1 so far: the precheck wiring test, #1845).
check("the baseline has 249 keys of the unsplit job plus 1 added since", len([b for b in base if b]) == 249 + 1)


def red(label, text=None, oth=None, bs=None, want=None):
    errs = cs.check(ci if text is None else text, others if oth is None else oth, base if bs is None else bs)
    check("%s -> red%s" % (label, "" if not want else " (%s)" % want),
          bool(errs) and (want is None or any(want in e for e in errs)))


# a part's step dropped: the first test step of ci-rest-a
red("a step dropped from a part", ci.replace("      - name: PHP syntax\n        run: for f in spikes/b2-wordpress/php/*.php spikes/b2-wordpress/tests/*.php deploy/import/*.php; do php -l \"$f\"; done\n", "", 1), want="a step is in no part")
# a part dropped from needs
m = re.search(r"    needs: \[([^\]]*)\]", ci)
parts = [p.strip() for p in m.group(1).split(",")]
red("a part dropped from ci.needs", ci.replace(m.group(0), "    needs: [%s]" % ", ".join(parts[1:]), 1), want="ci.needs")
red("an extra job not in ci.needs", ci.replace("  coverage:\n", "  ci-extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: true\n  coverage:\n", 1), want="ci.needs")
red("the aggregator without if always()", ci.replace("    if: always()\n", "", 1), want="always()")
red("the aggregator with !cancelled()", ci.replace("    if: always()\n", "    if: ${{ !cancelled() }}\n", 1), want="always()")
red("the aggregator with a name", ci.replace("    if: always()\n", "    if: always()\n    name: ci-gate\n", 1), want="name")
red("the aggregator never reads a part", ci.replace("needs.%s.result" % parts[0], "needs.x.result", 1), want="never reads needs.%s.result" % parts[0])
red("a part with an if", ci.replace("  %s:\n" % parts[1], "  %s:\n    if: false\n" % parts[1], 1), want="has `if:`")
red("a part with a matrix", ci.replace("  %s:\n" % parts[1], "  %s:\n    strategy:\n      matrix: {a: [1]}\n" % parts[1], 1), want="strategy")
red("a part named ci", ci.replace("  %s:\n" % parts[1], "  %s:\n    name: ci\n" % parts[1], 1), want="name that can read as ci")
red("a part with a computed name", ci.replace("  %s:\n" % parts[1], "  %s:\n    name: ${{ github.job }}\n" % parts[1], 1), want="name that can read as ci")
red("a continue-on-error step", ci.replace("      - name: PHP syntax\n", "      - name: PHP syntax\n        continue-on-error: true\n", 1), want="continue-on-error")
red("a part without a timeout", ci.replace("    timeout-minutes: 45\n", "", 1), want="timeout-minutes")
red("a checkout that persists credentials", ci.replace("          persist-credentials: false\n", "", 1), want="persist credentials")
red("a new || true", ci.replace("      - run: php -v\n", "      - run: php -v || true\n", 1), want="|| true")
red("a step renamed", ci.replace("      - name: PHP syntax\n", "      - name: PHP syntax, renamed\n", 1), want="not in the baseline")
red("a second workflow with a job ci", None, dict(others, **{"x.yml": "name: x\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"}), want="defines a job named ci")
red("a second workflow whose job is named coverage", None, dict(others, **{"x.yml": "name: x\njobs:\n  a:\n    name: coverage\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"}), want="defines a job named coverage")
red("a step out of the baseline order", None, None, bs=base[:10] + [base[11], base[10]] + base[12:], want="out of the baseline order")
red("a baseline key no part runs", None, None, bs=base + ["a step that no part runs"], want="a step is in no part")
print("ci_split_test: %d failure(s)" % fails)
sys.exit(1 if fails else 0)

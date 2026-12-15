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
keys = [b for b in base if b]
check("the baseline is non-empty and has no duplicate key (its size is not pinned: a baseline edit is the reviewed act)", bool(keys) and len(set(keys)) == len(keys))


def red(label, text=None, oth=None, bs=None, want=None):
    errs = cs.check(ci if text is None else text, others if oth is None else oth, base if bs is None else bs)
    check("%s -> red%s" % (label, "" if not want else " (%s)" % want),
          bool(errs) and (want is None or any(want in e for e in errs)))


# a part's step dropped: the first test step of ci-rest-a
red("a step dropped from a part", ci.replace("      - name: PHP syntax\n        run: for f in runtime/php/*.php runtime/tests/*.php deploy/import/*.php; do php -l \"$f\"; done\n", "", 1), want="a step is in no part")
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
# ernst's planted defects (#1874)
agg_cmp = re.search(r'          if \[ "\$R_CI_BOX" != success \][^\n]*\n', ci).group(0)
red("the aggregator compare for one part deleted", ci.replace(agg_cmp, "", 1), want="does not compare $R_CI_BOX")
red("the aggregator exit line deleted", ci.replace('          [ "$bad" = 0 ] || exit 1\n', "", 1), want="never exits 1")
red("the aggregator reads a part only in a comment", ci.replace("      R_CI_BOX: ${{ needs.ci-box.result }}\n", "      # ${{ needs.ci-box.result }}\n", 1), want="never reads needs.ci-box.result")
red("a step-level if on a part step", ci.replace("      - name: PHP syntax\n", "      - name: PHP syntax\n        if: false\n", 1), want="`if:` or `continue-on-error:`")
red("a step-level if on the aggregator step", ci.replace("      - name: Every part succeeded\n", "      - name: Every part succeeded\n        if: false\n", 1), want="an aggregator step has")
red("continue-on-error on the aggregator step", ci.replace("      - name: Every part succeeded\n", "      - name: Every part succeeded\n        continue-on-error: true\n", 1), want="an aggregator step has")
red("a second aggregator step", ci.replace('          echo "every part succeeded"\n', '          echo "every part succeeded"\n      - run: echo extra\n', 1), want="steps, not 1")
red("a job id with a trailing comment outside needs", ci.replace("  coverage:\n", "  ci-extra: # not in needs\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: true\n  coverage:\n", 1), want="ci.needs")
red("a job in flow style that hides its body", ci.replace("  coverage:\n", "  ci-flow: {runs-on: ubuntu-latest}\n  coverage:\n", 1), want="does not parse")
red("a part with permissions", ci.replace("  %s:\n" % parts[1], "  %s:\n    permissions: write-all\n" % parts[1], 1), want="has `permissions:`")
red("a part with concurrency", ci.replace("  %s:\n" % parts[1], "  %s:\n    concurrency: {group: x, cancel-in-progress: true}\n" % parts[1], 1), want="has `concurrency:`")
red("a path filter on a trigger", ci.replace("  pull_request:\n", "  pull_request:\n    paths: ['docs/**']\n", 1), want="path filter")
conc = re.search(r"^concurrency:\n(?:  [^\n]*\n)+", ci, re.M).group(0)
check("the real ci.yml carries the one allowed concurrency block", conc.count("\n") == 3 and cs.concurrency_ok(ci))
def conc_to(block):
    return ci.replace(conc, block, 1)
CG = "  group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}\n"
CC = "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n"
red("a workflow-level concurrency, cancel-in-progress true", conc_to("concurrency:\n" + CG + "  cancel-in-progress: true\n"), want="workflow-level concurrency")
red("a workflow-level concurrency, a group with no run_id fallback", conc_to("concurrency:\n  group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number }}\n" + CC), want="workflow-level concurrency")
red("a workflow-level concurrency, a fixed group", conc_to("concurrency:\n  group: x\n" + CC), want="workflow-level concurrency")
red("a workflow-level concurrency, cancel keyed on merge_group", conc_to("concurrency:\n" + CG + "  cancel-in-progress: ${{ github.event_name == 'merge_group' }}\n"), want="workflow-level concurrency")
red("a workflow-level concurrency, cancel keyed on push", conc_to("concurrency:\n" + CG + "  cancel-in-progress: ${{ github.event_name == 'push' }}\n"), want="workflow-level concurrency")
red("a workflow-level concurrency, cancel-in-progress missing", conc_to("concurrency:\n" + CG), want="workflow-level concurrency")
red("a workflow-level concurrency, an extra key", conc_to("concurrency:\n" + CG + CC + "  extra: 1\n"), want="workflow-level concurrency")
red("a workflow-level concurrency, cancel-in-progress widened with an or", conc_to("concurrency:\n" + CG + "  cancel-in-progress: ${{ github.event_name == 'pull_request' || true }}\n"), want="workflow-level concurrency")
red("a job-level concurrency on the aggregator", ci.replace("    if: always()\n", "    if: always()\n    concurrency: {group: x, cancel-in-progress: true}\n", 1), want="aggregator has `concurrency:`")
red("a part without its setup step", ci.replace("      - run: php -v\n", "", 1), want="setup steps")
red("the coverage checkout persists credentials", ci.replace("      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n        with:\n          persist-credentials: false\n      - name: Install pcov", "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n      - name: Install pcov", 1), want="coverage job checks out")
# the failure text says the fix
red("a step added to a part says where the baseline is", ci.replace("      - name: PHP syntax\n", "      - name: PHP syntax\n        run: true\n      - name: A new step\n", 1), want="add it to tests/ci/ci-steps-baseline.txt in the same PR")
red("a step dropped says the baseline edit is the reviewed act", ci.replace("      - name: PHP syntax\n        run: for f in runtime/php/*.php runtime/tests/*.php deploy/import/*.php; do php -l \"$f\"; done\n", "", 1), want="the baseline edit is the reviewed act")
# TM-CT1216-9: the whole file is read, not the text before `jobs:`
red("a second top-level concurrency after the jobs", ci.rstrip("\n") + "\n" + conc, want="twice")
red("a top-level concurrency after the jobs and none before", ci.replace(conc, "", 1).rstrip("\n") + "\n" + conc.replace("pull_request.number || github.run_id", "pull_request.number", 1), want="workflow-level concurrency")
red("a top-level key not in the allowlist", ci.rstrip("\n") + "\ndefaults:\n  run:\n    shell: bash\n", want="top-level key 'defaults'")
red("a paths filter under a trigger", ci.replace("  merge_group:\n", "  merge_group:\n    paths: ['docs/**']\n", 1), want="path filter")
red("a second on: after the jobs hiding a path filter", ci.rstrip("\n") + "\non:\n  pull_request:\n    paths: ['x']\n", want="twice")
# the nightly check workflow (#2632): a scheduled job with a write token, so it must stay inert (ernst TM-CI1207, TM-CT1216-26)
chk = open(os.path.join(cs.ROOT, ".github", "workflows", "ci-nightly-check.yml"), encoding="utf-8").read()
def chk_errs(t):
    e = []
    t = re.sub(r"^[ \t]*#[^\n]*\n", "", t, flags=re.M)  # a comment may say the word checkout
    if not re.search(r"^on:\n  schedule:\n    - cron: '[0-9]+ [0-9]+ \* \* \*'\n  workflow_dispatch:\n", t, re.M):
        e.append("trigger")
    if not re.search(r"^permissions: \{\}\s*$", t, re.M):
        e.append("top-level permissions")
    if re.search(r"checkout|download-artifact|^\s+-?\s*uses:", t, re.M):
        e.append("checkout, artifact or action")
    if "${{" in t.split("    steps:\n", 1)[-1]:
        e.append("interpolation in run")
    perms = re.findall(r"^      ([a-z-]+): (\w+)\s*$", t.split("    env:", 1)[0], re.M)
    if perms != [("actions", "read"), ("issues", "write")]:
        e.append("job permissions")
    if not re.search(r"^  check:\n", t, re.M) or re.search(r"^  ci:\n", t, re.M):
        e.append("job id")
    if "max_age=93600 # 26 h" not in t or '"$age" -gt "$max_age"' not in t:
        e.append("26 h bound")
    if "event=schedule" not in t or "branch=main" not in t or "status=completed" not in t:
        e.append("scheduled main run")
    return e
check("the real ci-nightly-check.yml is inert %s" % chk_errs(chk), chk_errs(chk) == [])
for label, mut, want in (
    ("a checkout in the nightly check", chk.replace("    steps:\n", "    steps:\n      - uses: actions/checkout@v4\n", 1), "checkout"),
    ("no top-level permissions in the nightly check", chk.replace("permissions: {}\n", "", 1), "top-level"),
    ("a wider job permission in the nightly check", chk.replace("      issues: write\n", "      issues: write\n      contents: write\n", 1), "job permissions"),
    ("a context interpolated in the nightly run block", chk.replace('title="ci nightly failed on main"', 'title="${{ github.head_ref }}"', 1), "interpolation"),
    ("the 26 h bound removed", chk.replace("max_age=93600 # 26 h in seconds", "max_age=999999999", 1), "26 h bound"),
    ("the age test removed", chk.replace('"$age" -gt "$max_age"', "false", 1), "26 h bound"),
    ("the nightly check query losing status=completed", chk.replace("&status=completed", "", 1), "scheduled main run"),
    ("the nightly check reading any event", chk.replace("event=schedule", "event=push", 1), "scheduled main run"),
    ("the nightly check trigger a push", chk.replace("  schedule:\n    - cron: '23 8 * * *'\n", "  push:\n", 1), "trigger"),
    ("the nightly check job named ci", chk.replace("  check:\n", "  ci:\n", 1), "job id"),
):
    check("%s -> red (%s)" % (label, want), want in " ".join(chk_errs(mut)))
print("ci_split_test: %d failure(s)" % fails)
sys.exit(1 if fails else 0)

#!/usr/bin/env python3
"""Runs tests/ci/ci_split.py on the real tree, then plants each defect on a copy and demands a failure
(#1844). A check that cannot go red is not a gate: each planted defect must be named by one failure."""
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ci_split as cs  # noqa: E402

fails = 0


def check(label, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + label)
    if not ok:
        fails += 1


ci = open(os.path.join(cs.ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8", newline="").read()
nightly = open(os.path.join(cs.ROOT, ".github", "workflows", cs.NIGHTLY_FILE), encoding="utf-8", newline="").read()
base = open(os.path.join(cs.ROOT, "tests", "ci", "ci-steps-baseline.txt"), encoding="utf-8").read().split("\n")
others = cs.load_others()
real = cs.check(ci, others, base, nightly)
check("the real ci.yml has no failure %s" % real[:3], real == [])
keys = [b for b in base if b]
check("the baseline is non-empty and has no duplicate key (its size is not pinned: a baseline edit is the reviewed act)", bool(keys) and len(set(keys)) == len(keys))


def red(label, text=None, oth=None, bs=None, want=None, nt=None, plan=None):
    errs = cs.check(ci if text is None else text, others if oth is None else oth, base if bs is None else bs, nightly if nt is None else nt, plan)
    check("%s -> red%s" % (label, "" if not want else " (%s)" % want),
          bool(errs) and (want is None or any(want in e for e in errs)))


# Removing only one copy must fail even though the union still contains the step.
for part, switches in (("ci-rest-b2", ("python-version: '3.12'",)), ("ci-mgmt", ("node-version: '24'", "python-version: '3.12'")),
                       ("ci-mgmt2", ("node-version: '24'", "python-version: '3.12'"))):
    start = ci.index("  " + part + ":\n")
    for switch in switches:
        end = ci.index("\n", ci.index(switch, start)) + 1
        begin = ci.rindex("      - uses:", start, end)
        red(part + " without " + switch, ci[:begin] + ci[end:], want="runner switch")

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
# ernst MUST-1: the block is read to the next top-level key, past a blank line or a column-0 comment
red("a real concurrency block, a blank line, then a second cancel-in-progress", conc_to(conc + "\n  cancel-in-progress: true\n"), want="workflow-level concurrency")
red("a real concurrency block, a column-0 comment, then a second cancel-in-progress", conc_to(conc + "# note\n  cancel-in-progress: true\n"), want="workflow-level concurrency")
# line separators other than LF
for name, sep in (("U+2028", "\u2028"), ("U+2029", "\u2029"), ("U+0085", "\u0085"), ("a bare CR", "\r")):
    red("ci.yml with %s in a comment" % name, ci.replace("# Cancel a superseded", "# Cancel%sa superseded" % sep, 1), want="line separator")
    red("ci-nightly-check.yml with %s" % name, None, nt=nightly.replace("# ci runs nightly", "# ci%sruns nightly" % sep, 1), want="line separator")
# ernst SHOULD-6: ci.yml holds printable ASCII and LF only; each planted byte is named in the failure
for label, mut, want in (
    ("a U+2019 in a comment", ci.replace("# Cancel a superseded", "# Cancel a superseded\u2019s", 1), "0xE2"),
    ("a tab byte", ci.replace("# Cancel a superseded", "# Cancel\ta superseded", 1), "0x09"),
    ("a NUL", ci.replace("# Cancel a superseded", "# Cancel\x00a superseded", 1), "0x00"),
    ("a 0x7F", ci.replace("# Cancel a superseded", "# Cancel\x7fa superseded", 1), "0x7F"),
    ("a UTF-8 BOM at the start", "\ufeff" + ci, "0xEF"),
):
    red("ci.yml with %s" % label, mut, want=want)
e1 = cs.ascii_errs(ci.replace("# Cancel a superseded", "# Cancel\ta superseded", 1))
want_line = [l.startswith("# Cancel a superseded") for l in ci.split("\n")].index(True) + 1
check("the failure names the line and the byte (0x09, column 9) %s" % e1, len(e1) == 1 and "0x09 at line %d, column 9" % want_line in e1[0])
ctl = ci.replace("# Cancel a superseded", "# Cancel - a superseded, plain ASCII", 1)
check("green control: a plain ASCII edit of the same comment has no ascii failure", cs.ascii_errs(ctl) == [] and cs.ascii_errs(ci) == [])
check("green control: the real ci.yml has no byte outside 0x20..0x7E and LF", all(0x20 <= b <= 0x7E or b == 10 for b in ci.encode("utf-8")))
# the trigger set is pinned
for label, mut in (
    ("pull_request_target added", ci.replace("  merge_group:\n", "  merge_group:\n  pull_request_target:\n", 1)),
    ("workflow_run added", ci.replace("  merge_group:\n", "  merge_group:\n  workflow_run:\n    workflows: [x]\n", 1)),
    ("push put back", ci.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  push:\n    branches: [main]\n", 1)),
    ("schedule removed", ci.replace("  schedule:\n    - cron: '17 5 * * *'\n", "", 1)),
    ("a second cron", ci.replace("    - cron: '17 5 * * *'\n", "    - cron: '17 5 * * *'\n    - cron: '1 1 * * *'\n", 1)),
    ("a flow-style filter on pull_request", ci.replace("  pull_request:\n", "  pull_request: {branches: [nope]}\n", 1)),
    ("a branches filter under pull_request", ci.replace("  pull_request:\n", "  pull_request:\n    branches: [nope]\n", 1)),
):
    red("the trigger set with %s" % label, mut, want="triggers are not exactly")
# ci-nightly-check.yml is pinned by sha256
red("ci-nightly-check.yml with a one-byte change", None, nt=nightly.replace("max_age=93600", "max_age=93601", 1), want="sha256")
red("ci-nightly-check.yml with a trailing newline added", None, nt=nightly + "\n", want="sha256")
# no other workflow may share ci's concurrency group
for label, body in (
    ("the literal ci-pull_request", "name: x\nconcurrency:\n  group: ci-pull_request-1\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"),
    ("the literal ci-schedule", "name: x\nconcurrency:\n  group: ci-schedule-${{ github.run_id }}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"),
    ("group: ci", "name: x\nconcurrency:\n  group: ci\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"),
):
    red("a second workflow with %s as its group" % label, None, dict(others, **{"x.yml": body}), want="could equal ci")
red("a part without its setup step", ci.replace("      - run: php -v\n", "", 1), want="setup steps")
red("the coverage checkout persists credentials", ci.replace("      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n        with:\n          persist-credentials: false\n      - uses: actions/setup-node", "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n      - uses: actions/setup-node", 1), want="coverage job checks out")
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
chk = nightly
check("the real ci-nightly-check.yml has no failure %s" % cs.nightly_errs(chk), cs.nightly_errs(chk) == [])
for label, mut, want in (
    ("a checkout in the nightly check", chk.replace("    steps:\n", "    steps:\n      - uses: actions/checkout@v4\n", 1), "checkout"),
    ("a flow-style uses in the nightly check", chk.replace("    steps:\n", "    steps:\n      - {uses: some/action@v1}\n", 1), "uses:"),
    ("no top-level permissions in the nightly check", chk.replace("permissions: {}\n", "", 1), "permissions: {}"),
    ("a context interpolated in the nightly run block", chk.replace('title="ci nightly failed on main"', 'title="${{ github.head_ref }}"', 1), "expression"),
    ("the 26 h bound removed", chk.replace("max_age=93600 # 26 h in seconds", "max_age=999999999", 1), "sha256"),
    ("the conclusion test replaced", chk.replace('[ "$conclusion" != "success" ]', "false", 1), "sha256"),
    ("the final exit 1 changed to exit 0", chk[:chk.rindex("exit 1")] + "exit 0" + chk[chk.rindex("exit 1") + 6:], "sha256"),
    ("a second job with contents write", chk + "  other:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write\n    steps:\n      - run: true\n", "sha256"),
    ("a pull_request_target trigger", chk.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  pull_request_target:\n", 1), "sha256"),
    ("the query regaining the status filter", chk.replace("&per_page=10", "&status=completed&per_page=10", 1), "sha256"),
    ("the jq dropping the event and branch select", chk.replace(" and .event == \"schedule\" and .head_branch == \"main\"", "", 1), "sha256"),
    ("the jq no longer selecting a completed run", chk.replace("select(.status == \"completed\" and", "select(true and", 1), "sha256"),
    ("a different nightly issue owner", chk.replace("--assignee skyphusion-mackaye", "--assignee someone-else", 1), "sha256"),
    ("a human issue with the same title", chk.replace("--author app/github-actions", "--author someone-else", 1), "sha256"),
    ("the issue lookup losing the author filter", chk.replace(" --author app/github-actions", "", 1), "sha256"),
):
    check("%s changes the nightly workflow" % label, mut != chk)
    check("%s -> red (%s)" % (label, want), any(want in e for e in cs.nightly_errs(mut)))
# ---- #2635: more parts, the Terraform zip cache, a step in one part only (ernst TM-CT1216-13, TM-CT1216-18)
def part_text(name):
    m = re.search(r"^  %s:\n(.*?)(?=^  [A-Za-z0-9_-]+:\n)" % re.escape(name), ci, re.S | re.M)
    return "  %s:\n%s" % (name, m.group(1))
doctor = part_text("ci-doctor")
setup_only = re.search(r"^(  ci-doctor:\n.*?      - name: Fetch the SQLite driver\n        run: \|\n(?:          [^\n]*\n)+)", ci, re.S | re.M).group(1)
def add_part(text, name, body=None, wire_needs=True, wire_agg=True):
    """text + a new part `name` made of the doctor's setup steps only; wired into ci.needs and the aggregator unless told not to."""
    job = (body or setup_only).replace("  ci-doctor:\n", "  %s:\n" % name, 1)
    out = text.replace("  ci:\n    # The required check.", job + "  ci:\n    # The required check.", 1)
    if wire_needs:
        out = out.replace("    needs: [", "    needs: [%s, " % name, 1)
    if wire_agg:
        var = "R_" + name.upper().replace("-", "_")
        out = out.replace("    env:\n      R_CI_DOCTOR:", "    env:\n      %s: ${{ needs.%s.result }}\n      R_CI_DOCTOR:" % (var, name), 1)
        out = out.replace('          bad=0\n', '          bad=0\n          if [ "$%s" != success ]; then echo "::error::%s result: ${%s}"; bad=1; fi\n' % (var, name, var), 1)
    return out
# the relaxation: a new part, wired on purpose, is accepted; each way it can be wired wrong is red
green_new = add_part(ci, "ci-rest-new")
check("a new part wired into ci.needs and the aggregator is accepted %s" % cs.check(green_new, others, base, nightly)[:2], cs.check(green_new, others, base, nightly) == [])
red("a new part missing from ci.needs", add_part(ci, "ci-rest-new", wire_needs=False), want="ci.needs")
red("a new part the aggregator never reads", add_part(ci, "ci-rest-new", wire_agg=False), want="never reads needs.ci-rest-new.result")
red("a new part with an if", add_part(ci, "ci-rest-new").replace("  ci-rest-new:\n", "  ci-rest-new:\n    if: false\n", 1), want="has `if:`")
red("a new part with needs", add_part(ci, "ci-rest-new").replace("  ci-rest-new:\n", "  ci-rest-new:\n    needs: [ci-doctor]\n", 1), want="has `needs:`")
red("a new part with a step-level if", add_part(ci, "ci-rest-new").replace("  ci-rest-new:\n", "  ci-rest-new:\n", 1).replace("      - name: Fetch the SQLite driver\n", "      - name: Fetch the SQLite driver\n        if: false\n", 1), want="`if:` or `continue-on-error:`")
red("a new part with a continue-on-error step", add_part(ci, "ci-rest-new").replace("      - name: Fetch the SQLite driver\n", "      - name: Fetch the SQLite driver\n        continue-on-error: true\n", 1), want="continue-on-error")
np = add_part(ci, "ci-rest-new")
at = np.index("  ci-rest-new:\n")
red("a new part with no timeout", np[:at] + np[at:].replace("    timeout-minutes: 45\n", "", 1), want="part ci-rest-new has no timeout-minutes")
# a step runs in one part: a copy of a test step in a second part is refused, a repeat of a setup or state step is not
dup_step = "      - name: PHP syntax\n        run: for f in runtime/php/*.php runtime/tests/*.php deploy/import/*.php; do php -l \"$f\"; done\n"
red("a test step copied into a second part", add_part(ci, "ci-rest-new").replace("      - name: Fetch the SQLite driver\n", dup_step + "      - name: Fetch the SQLite driver\n", 1), want="is in 2 parts")
red("a step twice in one part", ci.replace(dup_step, dup_step + dup_step, 1), want="runs a step twice")
npm_step = "      - name: " + cs.NPM_KEY + "\n        run: npm ci --prefix runtime --ignore-scripts --no-audit --no-fund\n"
with_npm = add_part(ci, "ci-rest-new", body=setup_only + npm_step)
check("a new part that repeats the npm ci state step is accepted %s" % cs.check(with_npm, others, base, nightly)[:2], cs.check(with_npm, others, base, nightly) == [])
# the Terraform zip cache step is the pinned text, in every part
cache_step = re.search(r"      - name: Cache the Terraform zip \(#2635\)\n(?:        [^\n]*\n|          [^\n]*\n)+", ci).group(0)
n_parts = len([j for j in cs.parse(ci) if j not in cs.EXEMPT])
check("the real ci.yml has the cache step in every part (%d of %d)" % (ci.count(cache_step), n_parts), ci.count(cache_step) == n_parts)
red("restore-keys added to the Terraform zip cache", ci.replace(cache_step, cache_step + "          restore-keys: terraform-zip-\n", 1), want="has restore-keys")
red("restore-keys added to the Terraform zip cache, the pinned text fails too", ci.replace(cache_step, cache_step + "          restore-keys: terraform-zip-\n", 1), want="not the pinned text")
red("the cache step with a step-level if", ci.replace(cache_step, cache_step.replace("        uses:", "        if: always()\n        uses:", 1), 1), want="`if:` or `continue-on-error:`")
red("the cache action moved to another sha", ci.replace(cache_step, cache_step.replace("0057852bfaa89a56745cba8c7296529d2fc39830", "1111111111111111111111111111111111111111", 1), 1), want="not the pinned text")
red("the cache key without the sha256", ci.replace(cache_step, cache_step.replace("-4638628058e71a55212b1c563712eac03b902128f40740f3dc8174df12135061", "", 1), 1), want="not the pinned text")
red("the cache path moved", ci.replace(cache_step, cache_step.replace("terraform_1.17.1_linux_amd64.zip", "tf.zip", 1), 1), want="not the pinned text")
red("the cache step dropped from one part", ci.replace(cache_step, "", 1), want="setup steps")
red("restore-keys on the SQLite driver step", ci.replace("      - name: Fetch the SQLite driver\n        run: |\n", "      - name: Fetch the SQLite driver\n        restore-keys: x\n        run: |\n", 1), want="has restore-keys")
# the install step checks the pinned sha256 on a hit and on a download, before the unzip
sha_check = '          if ! echo "4638628058e71a55212b1c563712eac03b902128f40740f3dc8174df12135061  $RUNNER_TEMP/$zip" | sha256sum -c -; then\n'
red("the sha256 check skipped on a cache hit", ci.replace(sha_check, sha_check.replace("if ! echo", 'if [ "$src" = download ] && ! echo', 1), 1), want="not the pinned text")
red("the sha256 check removed", ci.replace(sha_check, "          if false; then\n", 1), want="not the pinned text")
red("the unzip before the check", ci.replace('          sudo unzip -o -q "$RUNNER_TEMP/$zip" -d /usr/local/bin\n', "", 1).replace(sha_check, '          sudo unzip -o -q "$RUNNER_TEMP/$zip" -d /usr/local/bin\n' + sha_check, 1), want="not the pinned text")
red("the install step with the zip trusted on a hit", ci.replace('          [ -e "$RUNNER_TEMP/$zip" ] || src=download\n', '          [ -e "$RUNNER_TEMP/$zip" ] || src=download\n          [ "$src" = cache ] && { sudo unzip -o -q "$RUNNER_TEMP/$zip" -d /usr/local/bin; exit 0; }\n', 1), want="not the pinned text")
# the ci-box parts (#2691, TM-CT1216-1, -4, -8): one job per part of PART_PLAN, the same text apart from the part number
plan = cs.box_plan_parts()
check("the suite's PART_PLAN is read as parts 1, 2, 3 %s" % plan, plan == ["1", "2", "3"])
def box_job(k):
    m = re.search(r"^  %s:\n.*?(?=^  [A-Za-z0-9_-]+:\n)" % cs.box_job_id(k), ci, re.M | re.S)
    return m.group(0)
def with_job(k, new):
    return ci.replace(box_job(k), new, 1)
b2, b3 = box_job("2"), box_job("3")
red("a box part whose step arg is another part's (3 runs 2)", with_job("3", b3.replace("cibox-run.sh 3", "cibox-run.sh 2", 1)), want="ci-box3 must name part 3")
red("a box part whose step name is another part's", with_job("2", b2.replace("part 2 of 3", "part 1 of 3", 1)), want="ci-box2 must name part 2")
red("a box part with a job-level if (it could skip while another runs)", with_job("2", b2.replace("    runs-on:", "    if: github.event_name == 'schedule'\n    runs-on:", 1)), want="has `if:`")
red("a box part with a step-level if (it could skip while another runs)", with_job("3", b3.replace("        run: bash tests/ci/cibox-run.sh 3", "        if: false\n        run: bash tests/ci/cibox-run.sh 3", 1)), want="`if:` or `continue-on-error:`")
red("a box part that does not run the shared script (the step name stays)", with_job("2", b2.replace("bash tests/ci/cibox-run.sh 2", "python3 -I tools/box/tests/box-test.py", 1)), want="must name part 2")
red("a box part with another event variable (a different decision)", with_job("2", b2.replace("CIBOX_EVENT: ${{ github.event_name }}", "CIBOX_EVENT: pull_request", 1)), want="not the same text as ci-box")
red("a box part with another base sha (a different decision)", with_job("3", b3.replace("CIBOX_PR_BASE: ${{ github.event.pull_request.base.sha }}", "CIBOX_PR_BASE: ${{ github.sha }}", 1)), want="not the same text as ci-box")
red("a box part with a shallow checkout (the decision needs the base commit)", with_job("2", b2.replace("          fetch-depth: 0\n", "", 1)), want="not the same text as ci-box")
red("a box part with an extra env knob", with_job("3", b3.replace("        env:\n", "        env:\n          BOX_PART: '1'\n", 1)), want="not the same text as ci-box")
red("a box part with a different step (an extra step before the suite)", with_job("2", b2.replace("      - run: php -v\n", "      - run: php -v\n      - run: echo extra\n", 1)), want="not the same text as ci-box")
# step and job keys in box parts are an exact allowlist; any other spelling is red. Each spelling is planted on ALL THREE parts at once (the parts stay the same text
# as each other, so the same-text rule cannot see it), at the job level and on the box step.
def all_parts(fn):
    out = ci
    for k in plan:
        bj = box_job(k)
        out = out.replace(bj, fn(bj, k), 1)
    return out
for spelling in ('"if": false', "if : false", "'continue-on-error': true", "? if\n        : false", "continue-on-error : true", "unknown-key: 1"):
    red("all box parts with a job key spelled %r" % spelling.replace("\n", " "), all_parts(lambda bj, k: bj.replace("    runs-on:", "    " + spelling.replace("\n", "\n  ").replace("        :", "    :") + "\n    runs-on:", 1)), want="exact allowlist")
    red("all box parts with a step key spelled %r on the box step" % spelling.replace("\n", " "), all_parts(lambda bj, k: bj.replace("        run: bash tests/ci/cibox-run.sh %s" % k, "        " + spelling + "\n        run: bash tests/ci/cibox-run.sh %s" % k, 1)), want="exact allowlist")
red("all box parts with a flow-mapping step", all_parts(lambda bj, k: bj.replace("      - run: php -v\n", "      - {if: false, run: php -v}\n", 1)), want="exact allowlist")
red("all box parts with a step that opens with if", all_parts(lambda bj, k: bj.replace("      - run: php -v\n", "      - if: false\n        run: php -v\n", 1)), want="exact allowlist")
red("all box parts with a quoted run key", all_parts(lambda bj, k: bj.replace("        run: bash tests/ci/cibox-run.sh %s" % k, "        \"run\": bash tests/ci/cibox-run.sh %s" % k, 1)), want="exact allowlist")
# the box job text is pinned line for line apart from the part number: a value of the box step (a suffix on the run line, another run value, a forced env value) is red on ALL THREE parts at once
RUNL = "        run: bash tests/ci/cibox-run.sh %s"
for what_, fn_ in (("a run line with || :", lambda bj, k: bj.replace(RUNL % k, RUNL % k + " || :", 1)),
                   ("a run line with || exit 0", lambda bj, k: bj.replace(RUNL % k, RUNL % k + " || exit 0", 1)),
                   ("a run line sent to the background with &", lambda bj, k: bj.replace(RUNL % k, RUNL % k + " &", 1)),
                   ("a run line that is true with the script in a trailing comment", lambda bj, k: bj.replace(RUNL % k, "        run: true # bash tests/ci/cibox-run.sh %s" % k, 1)),
                   ("a run line that only echoes the script", lambda bj, k: bj.replace(RUNL % k, "        run: echo bash tests/ci/cibox-run.sh %s" % k, 1)),
                   ("a forced CIBOX_EVENT", lambda bj, k: bj.replace("CIBOX_EVENT: ${{ github.event_name }}", "CIBOX_EVENT: pull_request", 1)),
                   ("a forced CIBOX_PR_BASE", lambda bj, k: bj.replace("CIBOX_PR_BASE: ${{ github.event.pull_request.base.sha }}", "CIBOX_PR_BASE: ${{ github.sha }}", 1)),
                   ("a forced CIBOX_PR_HEAD", lambda bj, k: bj.replace("CIBOX_PR_HEAD: ${{ github.event.pull_request.head.sha }}", "CIBOX_PR_HEAD: ${{ github.sha }}", 1))):
    check("%s: the planted text is in the box job" % what_, all_parts(fn_) != ci)
    red("all box parts with %s" % what_, all_parts(fn_), want="pinned box job text")
red("a box part dropped (the text of ci-box3 removed)", ci.replace(b3, "", 1), want="the box jobs are")
red("a box part dropped and no longer needed (the job, its needs entry and its result var removed)",
    ci.replace(b3, "", 1).replace(", ci-box3", "", 1).replace("      R_CI_BOX3: ${{ needs.ci-box3.result }}\n", "", 1).replace(re.search(r"          if \[ \"\$R_CI_BOX3\" != success \][^\n]*\n", ci).group(0), "", 1), want="the box jobs are")
red("a fourth box job the plan does not have", ci.replace(b3, b3 + b3.replace("ci-box3", "ci-box4").replace("part 3", "part 4").replace("cibox-run.sh 3", "cibox-run.sh 4"), 1), want="the box jobs are")
red("a plan with a part the workflow has no job for", None, plan=["1", "2", "3", "4"], want="the box jobs are")
red("a plan that cannot be read", None, plan=[], want="PART_PLAN could not be read")
import tempfile
with tempfile.TemporaryDirectory() as tmp_:
    os.makedirs(os.path.join(tmp_, "tools", "box", "tests"))
    for what_, body_ in (("no PART_PLAN line", "x = 1\n"), ("a PART_PLAN that is not a literal", "PART_PLAN = {k: 1 for k in range(3)}\n"), ("a PART_PLAN over two lines", "PART_PLAN = {\n'1': ()}\n")):
        open(os.path.join(tmp_, cs.BOX_TEST), "w").write(body_)
        check("PLANTED %s: the plan reads as no parts (so ci_split is red)" % what_, cs.box_plan_parts(tmp_) == [])
# Coverage inherits these settings even when its job text is unchanged (#2843).
for key in ("BASE_SHA", "NODE_OPTIONS", "GIT_CONFIG_GLOBAL"):
    red("workflow env sets " + key, ci.replace("\nenv:\n", "\nenv:\n  " + key + ": override\n", 1),
        want="workflow env")
red("inline workflow env", re.sub(r"(?ms)^env:.*?^jobs:", "env: {NODE_OPTIONS: override}\njobs:", ci, count=1),
    want="workflow env")
red("checkout loses read permission", ci.replace("  contents: read", "  contents: none", 1),
    want="workflow permissions")

# ---- #2636: the coverage job is under the gate (ernst TM-CT1216-16); each defect is planted in the coverage job only
cov_at = ci.index("\n  coverage:\n")
def cov_red(label, old, new, want):
    seg = ci[cov_at:]
    check("%s: the planted text is in the coverage job" % label, old in seg)
    red(label, ci[:cov_at] + seg.replace(old, new, 1), want=want)
COV_RUN = "        run: python3 -I tests/ci/coverage_gate.py\n"
cov_red("a job-level if on coverage", "    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}\n    timeout-minutes: 30\n", "    if: false\n    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}\n    timeout-minutes: 30\n", "the coverage job has `if:`")
cov_red("a job-level continue-on-error on coverage", "    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}\n    timeout-minutes: 30\n", "    continue-on-error: true\n    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}\n    timeout-minutes: 30\n", "the coverage job has `continue-on-error:`")
cov_red("a name on coverage", "    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}\n    timeout-minutes: 30\n", "    name: cov\n    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}\n    timeout-minutes: 30\n", "the coverage job has `name:`")
cov_red("coverage without a timeout", "    timeout-minutes: 30\n", "", "the coverage job has no timeout-minutes")
cov_red("a step-level if in coverage", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n        if: false\n", "a coverage step has")
cov_red("a step-level continue-on-error in coverage", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n        continue-on-error: true\n", "a coverage step has")
cov_red("a step-level if on the self-test step", "      - name: The coverage gate proves itself red (planted defects)\n", "      - name: The coverage gate proves itself red (planted defects)\n        if: false\n", "a coverage step has")
COV_PIN = "          node-version: '^24.18.0'\n"
cov_red("coverage without the pinned Node", "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0\n        with:\n" + COV_PIN, "", "does not pin Node 24.18.0")
cov_red("coverage on Node 22", COV_PIN, "          node-version: '22'\n", "does not pin Node 24.18.0")
cov_red("coverage on any Node 24", COV_PIN, "          node-version: '24'\n", "does not pin Node 24.18.0")
cov_red("coverage without the Node floor step", "      - name: Node 24.18.0 or later, or stop (pagefeather#4989)\n        run: node tests/ci/node_floor.mjs\n", "", "is not the pinned text")

# pagefeather#4989: every step is judged against the Node version it runs on
RT_SWITCH = "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0\n        with:\n          node-version: '^24.18.0'\n"
LOW_SWITCH = RT_SWITCH.replace("'^24.18.0'", "'22'")
FLOOR_STEP = "      - name: Node 24.18.0 or later, or stop (pagefeather#4989)\n        run: node tests/ci/node_floor.mjs\n"


def in_part(part, old, new, nth=0):
    """ci with one edit inside one part, at the nth place old is found there."""
    start = ci.index("\n  " + part + ":\n") + 1
    end = cs.re.search(r"^  [A-Za-z0-9_-]+:\s*$", ci[start + len(part) + 4:], cs.re.M)
    end = len(ci) if end is None else start + len(part) + 4 + end.start()
    body = ci[start:end]
    assert old in body, (part, old)
    at = body.index(old)
    for _ in range(nth):
        at = body.index(old, at + 1)
    return ci[:start] + body[:at] + new + body[at + len(old):] + ci[end:]


for part in ("ci-rest-a2", "ci-rest-a3", "ci-rest-a4", "ci-rest-a5", "ci-rest-b", "ci-rest-b2"):
    red("%s with its runtime steps left on 22" % part, in_part(part, RT_SWITCH, ""), want="it must run on 24.18.0 or later")
    red("%s with a Node 24 that may be older" % part, in_part(part, "          node-version: '^24.18.0'\n", "          node-version: '24'\n"), want="it must run on 24.18.0 or later")
    red("%s without the Node floor step" % part, in_part(part, FLOOR_STEP, ""), want="before the Node floor step")
    red("%s with a floor step that judges nothing" % part, in_part(part, "        run: node tests/ci/node_floor.mjs\n", "        run: 'true'\n"), want="floor step is not the pinned text")
for part in ("ci-rest-a2", "ci-rest-a5", "ci-rest-b2"):
    red("%s with the packed CLI or deploy steps left on 24" % part, in_part(part, LOW_SWITCH, "", nth=1), want="it must run on 22")
both = "      - name: The account purge budget rules, the deploy side (#699)\n        run: node --test deploy/purge-budget/tests/budget-state.test.mjs\n"
red("a step that runs both kinds", ci.replace(both, both.replace("run: node --test ", "run: node --test runtime/tests/mail-from.test.mjs "), 1), want="split it")
for label, code, rt, cli in (
    ("a runtime test", "run: node --test runtime/tests/a.test.mjs", True, False),
    ("a runtime test from runtime/", "working-directory: runtime\n        run: node --test tests/a.test.mjs", True, False),
    ("a continued line", "run: |\n          node --test \\\n            runtime/tests/a.test.mjs", True, False),
    ("a mutation harness", "working-directory: runtime\n        run: bash tests/pack-store-mutations.sh", True, False),
    ("a research test behind a runtime fixture", "run: node --import ./runtime/tests/fixtures/lean/register.mjs --test research/a.test.mjs", False, False),
    ("a deploy test", "run: node deploy/provision/tests/cli-test.mjs", False, True),
    ("a deploy script that runs node", "run: bash deploy/import/tests/run.sh", False, True),
    ("a package test", "run: node tests/package/shell-test.mjs", False, True),
    ("a shell test of runtime/ with no node", "run: bash runtime/tests/git-clone-retry-test.sh", False, False),
):
    text = "      - name: x\n        " + code
    check("%s is runtime=%s cli=%s" % (label, rt, cli), (cs.runs_runtime(text), cs.runs_cli(text)) == (rt, cli))
floor = os.path.join(cs.ROOT, "tests", "ci", "node_floor.mjs")
for version, ok in (("22.24.0", False), ("24.16.0", False), ("24.17.9", False), ("24.18.0", True), ("24.22.3", True), ("26.0.0", True)):
    code = subprocess.run(["node", floor, version], capture_output=True, timeout=60).returncode
    check("the Node floor %s %s" % ("passes" if ok else "stops", version), (code == 0) == ok)
# pagefeather#5009: each `node --test` on Node 24 has the time limit, and the limit is set once
LIMIT = " $NODE_TEST_LIMIT"
for part in ("ci-rest-a2", "ci-rest-a4", "ci-rest-b2", "ci-mgmt", "ci-mgmt2"):
    red("%s with a node --test that has no time limit" % part, in_part(part, "--test" + LIMIT, "--test"), want="with no time limit")
red("the time limit removed from the workflow env", ci.replace(cs.LIMIT_LINE + "\n", "", 1), want="workflow env")
red("a longer time limit", ci.replace(cs.LIMIT_LINE, cs.LIMIT_LINE + "0", 1), want="workflow env")
red("a step that empties the time limit", ci.replace(
    "        run: node tests/ci/node_floor.mjs\n", "        run: node tests/ci/node_floor.mjs\n        env:\n          NODE_TEST_LIMIT: ''\n", 1),
    want="must be set once")
red("a command that empties the time limit", ci.replace("node --test $NODE_TEST_LIMIT", "NODE_TEST_LIMIT= node --test $NODE_TEST_LIMIT", 1), want="must be set once")
cov_red("a floor literal passed on the gate step", COV_RUN, COV_RUN.replace("coverage_gate.py", "coverage_gate.py 0"), "is not exactly")
cov_red("the gate run with --report", COV_RUN, COV_RUN.replace("coverage_gate.py", "coverage_gate.py --report"), "is not exactly")
cov_red("the gate step without PR_HEAD_SHA", "          PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}\n", "          PR_HEAD_SHA: ''\n", "has no `PR_HEAD_SHA")
cov_red("the gate step without MG_BASE_SHA", "          MG_BASE_SHA: ${{ github.event.merge_group.base_sha }}\n", "          MG_BASE_SHA: ''\n", "has no `MG_BASE_SHA")
cov_red("the old literal floor back on coverage.php", COV_RUN, COV_RUN + "      - name: old\n        run: php -d pcov.enabled=1 runtime/tests/coverage.php 0\n", "passes a floor")
cov_red("the gate step removed", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n", "      - name: Coverage floors, renamed\n", "gate steps, not 1")
cov_red("the self-test step removed", "run: python3 -I tests/ci/coverage_gate_test.py", "run: true", "does not run tests/ci/coverage_gate_test.py")
red("coverage with a needs", ci[:cov_at] + ci[cov_at:].replace("    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}\n    timeout-minutes: 30\n", "    needs: [ci-doctor]\n    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}\n    timeout-minutes: 30\n", 1), want="the coverage job has `needs:`")
red("no coverage job", ci.replace("\n  coverage:\n", "\n  coverage-renamed:\n", 1), want="no job with id coverage")
# ernst's plants against the key denylist (pr 2694 review, c01 to c10): each is one edit of the coverage job and must fail the exact pin
PIN = "is not the pinned text"
cov_red("c01 a quoted if on the gate step", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n" + '        "if": false\n', PIN)
cov_red("c02 a quoted continue-on-error on the gate step", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n" + "        'continue-on-error': true\n", PIN)
cov_red("c03 an if with a space before the colon", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n", "      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)\n" + "        if : false\n", PIN)
cov_red("c04 a shell on the gate step that exits 0", COV_RUN, COV_RUN + "        shell: echo {0}\n", PIN)
cov_red("c05 a job-level default shell", "    timeout-minutes: 30\n", "    timeout-minutes: 30\n    defaults:\n      run:\n        shell: echo {0}\n", PIN)
cov_red("c06 a quoted job-level if", "    timeout-minutes: 30\n", "    timeout-minutes: 30\n    \"if\": false\n", PIN)
cov_red("c07 a quoted job-level continue-on-error", "    timeout-minutes: 30\n", "    timeout-minutes: 30\n    \"continue-on-error\": true\n", PIN)
cov_red("c08 MG_BASE_SHA is the head sha, the pinned text kept in a comment", "          MG_BASE_SHA: ${{ github.event.merge_group.base_sha }}\n",
        "          # MG_BASE_SHA: ${{ github.event.merge_group.base_sha }}\n          MG_BASE_SHA: ${{ github.event.merge_group.head_sha }}\n", PIN)
cov_red("c09 a step that rewrites the gate script", "      - name: Coverage floors", "      - name: Rewrite the gate\n        run: echo 'sys.exit(0)' > tests/ci/coverage_gate.py\n      - name: Coverage floors", PIN)
cov_red("c10 a working-directory on the gate step", COV_RUN, COV_RUN + "        working-directory: runtime\n", PIN)
check("the exact pin: a comment line added to the coverage job stays green", cs.check(ci[:cov_at] + ci[cov_at:].replace("      - name: Coverage floors", "      # a comment\n      - name: Coverage floors", 1), others, base, nightly) == [])
check("coverage is not in a path filter and not in ci.needs", "coverage" not in cs.parse(ci)["ci"]["needs"] and not re.search(r"^\s+(paths|paths-ignore):", ci.split("\njobs:", 1)[0], re.M))
# #5046, #5050: a mutant part runs only with --mutants, so each line that runs a listed file is pinned, in each workflow.
FLAG_WANT = "or no mutant of it runs"


def plant(wf, label, old, new):
    if wf == "ci.yml":
        red(label, ci.replace(old, new, 1), want=FLAG_WANT)
    else:
        red(label, oth=dict(others, **{wf: others[wf].replace(old, new, 1)}), want=FLAG_WANT)


for path, wfs in sorted(cs.MUTANT_TESTS.items()):
    for wf, count in sorted(wfs.items()):
        found = [l for l in cs.code_lines(ci if wf == "ci.yml" else others[wf]) if path + " --mutants" in l]
        check("%s: %s passes --mutants %d time(s)" % (path, wf, count), len(found) == count)
        line = found[0] + "\n"
        bare = line.replace(" --mutants", "")
        indent = line[:len(line) - len(line.lstrip())]
        key = "run: " if line.lstrip().startswith("run: ") else ""
        plant(wf, "%s: %s without --mutants" % (path, wf), line, bare)
        plant(wf, "%s: %s does not run it, the line kept in a comment" % (path, wf), line, indent + key + "true\n" + indent + "# " + line.lstrip())
        plant(wf, "%s: %s has a second line with no flag" % (path, wf), line, line + bare)

files = cs.load_test_files()
check("every test file that reads --mutants is in a table", cs.mutant_list_errs(files) == [])
check("a new file that reads --mutants and is in no table -> red",
      cs.mutant_list_errs(dict(files, **{"tests/x/tests/new-test.sh": '[ "$1" != --mutants ] || MU=1\n'})) != [])
check("a comment that names --mutants is not a reader", cs.mutant_list_errs({"tests/x-test.sh": "# run with --mutants\n"}) == [])
for path in cs.MUTANT_TESTS:
    check("%s: the file is there and reads the flag" % path,
          any("--mutants" in files.get(p, "") for p, stands in list(cs.MUTANT_ELSEWHERE.items()) + [(path, path)] if stands == path))

print("ci_split_test: %d failure(s)" % fails)
sys.exit(1 if fails else 0)

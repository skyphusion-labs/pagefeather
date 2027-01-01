#!/usr/bin/env python3
"""The ci split gate (#1844, ernst TM-CI1207).

ci.yml is several parallel part jobs behind one aggregator job whose id is `ci`, the required check.
This checks the file the way no single job can check itself:

  1. `ci.needs` is every other job except `coverage`, so the aggregator can see every part.
  2. The aggregator has `if: always()`, no `name:`, no `strategy`, `permissions: {}`, no checkout, and
     tests `needs.<part>.result` for every part against `success`.
  3. No part has `if:`, `strategy`, `continue-on-error` or a `name:` that is `ci` or an expression.
  4. No other workflow file defines a job id or job name `ci` or `coverage`.
  5. The step keys of all parts (every job but `ci` and `coverage`) are exactly the committed baseline
     tests/ci/ci-steps-baseline.txt: nothing dropped, nothing renamed, nothing added. Within one part
     the steps keep the baseline order. The key of a step is its name; an unnamed step is its uses
     (plus node-version or python-version) or its first run line.
  6. `|| true` appears once in ci.yml, as in the baseline.
  7. The aggregator is one step; each part has an env var from `needs.<part>.result` and a line that
     compares that var to `success` and sets `bad=1`; no step of the aggregator or a part has `if:` or
     `continue-on-error`; a part has no `permissions` or `concurrency`; every part opens with the setup
     steps; the workflow has no path filter and no `concurrency` but the one pull_request-only form (#2632); every job line parses (a trailing
     comment on a job id is fine; anything else that hides a job is a failure).
  8. The `coverage` checkout has `persist-credentials: false`, and the job is under the gate (#2636, TM-CT1216-16): no `if:`,
     `continue-on-error`, `name:` or `needs:`, a `timeout-minutes`, the pinned Node 24.18.0 or later with its floor step, one gate step with no floor in its text.
  9. The Terraform zip cache step and the install step are the pinned text (CACHE_LINES, INSTALL_LINES, #2635, ernst
     TM-CT1216-13): the cache is read back by an exact key, no `restore-keys` in any setup step, and the install step
     checks the pinned sha256 on every path (cache hit or download) before it unzips.
 10. A step key may be in more than one part only if it is a setup or state step a part must repeat (COPY_KEYS); any
     other step runs in exactly one part, and in no part twice (#2635: the balancer moves steps, it never copies a test).
 11. The ci-box parts (#2691, ernst TM-CT1216-1, -4, -8): the jobs that run the tools/box suite are exactly ci-box, ci-box2, ... one per part of
     PART_PLAN in tools/box/tests/box-test.py, and each is the same text as the others apart from its own part number (its step name and the
     argument of `bash tests/ci/cibox-run.sh N`), so all of them take one decision from the same script and list: all run or all skip. A part
     with a different env, checkout, step or `if:`, a part missing, a number twice, or a job for a part the plan does not have, is a failure.

  python3 -I tests/ci/ci_split.py              check the repo (exit 1 on a failure)
  python3 -I tests/ci/ci_split.py --list FILE JOB...   print the step keys of those jobs, in order
It uses no YAML library: ci.yml is read by indent, which is also why a part cannot hide a key.
"""
import hashlib
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EXEMPT = ("ci", "coverage")
# The one step this change adds: it runs this check, so it is in a part but not in the baseline.
# Every part opens with these steps, in this order (checkout, PHP, Node 22, the checksum-verified Terraform).
SETUP = (
    "uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "run: php -v",
    "uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 [node-version=22]",
    "Cache the Terraform zip (#2635)",
    "Install Terraform 1.17.1 (checksum-verified)",
)
# A step key a part may repeat: the setup steps, the driver clone, the two npm ci installs and the provider cache pair of the
# parts that run terraform init. Every other step key is in exactly one part.
NPM_KEY = "Install the runtime locked dependencies, as the earlier engine steps leave them (#2635)"
# The Node version of each step (pagefeather#4989). runtime/tests/** runs in workerd, so Node is only a test tool there, and
# it runs on 24.18.0 or later: before that the parent of `node --test` can fail a large file with "Unable to deserialize
# cloned data" (pagefeather#4983). deploy/**, bin/** and the packed CLI run on 22, the lowest Node that package.json supports.
# A part opens on 22 (SETUP) and may switch between the two as often as its step order needs; the two switch steps are
# therefore outside the baseline, the order check and the once-only check. node_errs checks every step against them.
NODE_RT = "uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 [node-version=^24.18.0]"
NODE_LOW = SETUP[2]
NODE_SWITCHES = (NODE_RT, NODE_LOW)
FLOOR_KEY = "Node 24.18.0 or later, or stop (pagefeather#4989)"
FLOOR_LINES = [
    "      - name: " + FLOOR_KEY,
    "        run: node tests/ci/node_floor.mjs",
]
# The time limit of one test on Node 24 (pagefeather#5009): one value in the workflow env, passed by every `node --test` line
# that runs on Node 24. Node 24 does not end a test that awaits a promise nobody settles; Node 22 does.
LIMIT_LINE = "  NODE_TEST_LIMIT: --test-timeout=300000"
NODE_TEST_LINE = re.compile(r"\bnode\b.*(?<!\S)--test(?![\w-])")
LIMIT_USE = re.compile(r"\$NODE_TEST_LIMIT(?!\w)")
RUNNER_SWITCHES = (
    # The runner switches that ci-rest-b2 makes and the two management parts repeat (#4432).
    "uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 [node-version=24]",
    "uses: actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065 [python-version=3.12]",
)
RUNNER_SWITCH_PARTS = ({"ci-mgmt", "ci-mgmt2"}, {"ci-rest-b2", "ci-mgmt", "ci-mgmt2"})
COPY_KEYS = frozenset(SETUP + (
    "Fetch the tag v0.8.0 (the tests with the older package)",
    "Fetch the SQLite driver",
    NPM_KEY,
    "b-dosql Worker dependencies, as locked (for the arena test)",
    "uses: actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830",
    "Warm the Terraform provider cache (bounded retry, #2071)",
) + RUNNER_SWITCHES + (FLOOR_KEY, NODE_RT))
# The two setup steps that carry the Terraform zip (#2635, ernst TM-CT1216-13), pinned line for line (comments and blank lines
# are skipped). Any edit of them is a change to these constants in the same PR, which is the reviewed act. The cache key holds
# the pinned sha256 and has no restore-keys; the install step checks that sha256 on a hit and on a download, before the unzip.
CACHE_LINES = [
    '      - name: Cache the Terraform zip (#2635)',
    '        uses: actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830 # v4.3.0',
    '        with:',
    '          path: ${{ runner.temp }}/terraform_1.17.1_linux_amd64.zip',
    '          key: terraform-zip-1.17.1-linux-amd64-4638628058e71a55212b1c563712eac03b902128f40740f3dc8174df12135061',
]
INSTALL_LINES = [
    '      - name: Install Terraform 1.17.1 (checksum-verified)',
    '        run: |',
    '          set -euo pipefail',
    '          ver=1.17.1',
    '          zip="terraform_${ver}_linux_amd64.zip"',
    '          src=cache',
    '          [ -e "$RUNNER_TEMP/$zip" ] || src=download',
    '          echo "terraform ${ver} zip: from the ${src}; its sha256 is checked next, on either path"',
    '          if [ "$src" = download ]; then',
    '            curl -q -fsSL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 --max-time 120 -o "$RUNNER_TEMP/$zip" "https://releases.hashicorp.com/terraform/${ver}/${zip}"',
    '          fi',
    '          if ! echo "4638628058e71a55212b1c563712eac03b902128f40740f3dc8174df12135061  $RUNNER_TEMP/$zip" | sha256sum -c -; then',
    '            echo "::error::terraform ${ver} zip sha256 mismatch; refusing to install it (zip from the ${src}; for a cache hit, delete the entry: gh cache delete terraform-zip-1.17.1-linux-amd64-4638628058e71a55212b1c563712eac03b902128f40740f3dc8174df12135061)"',
    '            exit 1',
    '          fi',
    '          sudo unzip -o -q "$RUNNER_TEMP/$zip" -d /usr/local/bin',
    '          terraform version',
]

# The ci-box parts (#2691). The part numbers come from PART_PLAN in the suite itself (one line, a literal dict), so a part added there needs its job here.
BOX_TEST = os.path.join("tools", "box", "tests", "box-test.py")
BOX_STEP_RE = re.compile(r"part (\d) of (\d) \(issue #1327\)")
BOX_RUN_RE = re.compile(r"cibox-run\.sh (\S+)")


def box_plan_parts(root=ROOT):
    """The part numbers of PART_PLAN in the suite, read from its text (a single-line literal dict); [] when it cannot be read."""
    m = re.search(r"^PART_PLAN = (\{.*\})$", open(os.path.join(root, BOX_TEST), encoding="utf-8").read(), re.M)
    if not m:
        return []
    import ast
    try:
        return sorted(ast.literal_eval(m.group(1)))
    except (ValueError, SyntaxError):
        return []


def box_job_id(k):
    return "ci-box" if k == "1" else "ci-box" + k


BOX_JOB_KEYS = ("runs-on", "timeout-minutes", "steps")
BOX_STEP_FIRST = ("name", "uses", "run")
BOX_STEP_KEYS = ("name", "uses", "with", "env", "run", "timeout-minutes", "working-directory")


def box_key_errs(jid, lines):
    """ci_split: step and job keys in box parts are an exact allowlist; any other spelling is red.
    Every line of the job below the step contents (indent under 10) must be one of the bare keys: job keys at indent 4, `- <name|uses|run>:` at indent 6,
    step keys at indent 8. A quoted key, a space before the colon, a `?` key, a flow mapping, a tab, an odd indent or an unknown key is red."""
    errs = []
    for i, l in enumerate(lines):
        if not l.strip() or l.lstrip(" ").startswith("#"):
            continue
        n = len(l) - len(l.lstrip(" "))
        if n >= 10:
            continue
        if n == 4:
            ok = re.fullmatch(r" {4}steps:\s*(#.*)?", l) or re.fullmatch(r" {4}(runs-on|timeout-minutes):( [^ ].*)?", l)
        elif n == 6:
            ok = re.fullmatch(r" {6}- (name|uses|run):( [^ ].*)?", l)
        elif n == 8:
            ok = re.fullmatch(r" {8}(name|uses|with|env|run|timeout-minutes|working-directory):( [^ ].*)?", l) or re.fullmatch(r" {8}(with|env|run):\s*(#.*)?", l)
        else:
            ok = False
        if not ok:
            errs.append("box part %s, line %d of the job: %r is not an allowed bare key (job keys %s, step starts %s, step keys %s); "
                        "step and job keys in box parts are an exact allowlist, any other spelling is red" % (jid, i + 1, l.strip()[:60], BOX_JOB_KEYS, BOX_STEP_FIRST, BOX_STEP_KEYS))
    return errs


# The whole box job, line for line apart from the part number (comments and blank lines are skipped, `@` is the part number): the keys, the step values, the env and the
# run line. A suffix on the run line (`|| :`, `&`, a trailing comment), another run value or a forced env value is a failure; a wanted change is a change to this constant in the
# same PR, which is the reviewed act (the same pin as COVERAGE_LINES). The checks above it only say what went wrong.
BOX_LINES = [
    "    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}",
    '    timeout-minutes: 45',
    '    steps:',
    '      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0',
    '        with:',
    '          persist-credentials: false',
    '          fetch-depth: 0',
    '      - run: php -v',
    '      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0',
    '        with:',
    "          node-version: '22'",
    '      - name: Cache the Terraform zip (#2635)',
    '        uses: actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830 # v4.3.0',
    '        with:',
    '          path: ${{ runner.temp }}/terraform_1.17.1_linux_amd64.zip',
    '          key: terraform-zip-1.17.1-linux-amd64-4638628058e71a55212b1c563712eac03b902128f40740f3dc8174df12135061',
    '      - name: Install Terraform 1.17.1 (checksum-verified)',
    '        run: |',
    '          set -euo pipefail',
    '          ver=1.17.1',
    '          zip="terraform_${ver}_linux_amd64.zip"',
    '          src=cache',
    '          [ -e "$RUNNER_TEMP/$zip" ] || src=download',
    '          echo "terraform ${ver} zip: from the ${src}; its sha256 is checked next, on either path"',
    '          if [ "$src" = download ]; then',
    '            curl -q -fsSL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 --max-time 120 -o "$RUNNER_TEMP/$zip" "https://releases.hashicorp.com/terraform/${ver}/${zip}"',
    '          fi',
    '          if ! echo "4638628058e71a55212b1c563712eac03b902128f40740f3dc8174df12135061  $RUNNER_TEMP/$zip" | sha256sum -c -; then',
    '            echo "::error::terraform ${ver} zip sha256 mismatch; refusing to install it (zip from the ${src}; for a cache hit, delete the entry: gh cache delete terraform-zip-1.17.1-linux-amd64-4638628058e71a55212b1c563712eac03b902128f40740f3dc8174df12135061)"',
    '            exit 1',
    '          fi',
    '          sudo unzip -o -q "$RUNNER_TEMP/$zip" -d /usr/local/bin',
    '          terraform version',
    '      - name: Fetch the SQLite driver',
    '        run: |',
    '          . runtime/git-clone-retry.sh',
    '          git_clone_retry https://github.com/WordPress/sqlite-database-integration runtime/build/cache/sqlite-database-integration',
    '          git -C runtime/build/cache/sqlite-database-integration checkout -q "$SQLITE_DI_REF"',
    '      - name: b-dosql Worker dependencies, as locked (for the arena test)',
    '        working-directory: runtime',
    '        run: npm ci --ignore-scripts --no-audit --no-fund',
    '      - name: tools/box throwaway box tool, part @ of 3 (issue #1327)',
    '        timeout-minutes: 40  # a hung step fails here; the test also has its own watchdog (BOX_TEST_WATCHDOG_S)',
    '        env:',
    '          CIBOX_EVENT: ${{ github.event_name }}',
    '          CIBOX_PR_BASE: ${{ github.event.pull_request.base.sha }}',
    '          CIBOX_PR_HEAD: ${{ github.event.pull_request.head.sha }}',
    '          CIBOX_MG_BASE: ${{ github.event.merge_group.base_sha }}',
    '          CIBOX_MG_HEAD: ${{ github.event.merge_group.head_sha }}',
    '        run: bash tests/ci/cibox-run.sh @',
]


def box_part_errs(jobs, plan):
    """Rule 11: the jobs that run the box suite are one per part of the plan and are the same text apart from the part number."""
    errs = []
    if not plan:
        return ["PART_PLAN could not be read from %s (a single-line literal dict); the ci-box parts cannot be checked" % BOX_TEST]
    box = {j: v for j, v in jobs.items() if "cibox-run.sh" in "\n".join(code_lines("\n".join(v["lines"]))) or any(k.startswith("tools/box throwaway box tool") for k in v["steps"])}
    want = {box_job_id(k): k for k in plan}
    for jid in sorted(box):
        errs.extend(box_key_errs(jid, box[jid]["lines"]))
    if sorted(box) != sorted(want):
        errs.append("the box jobs are %s but PART_PLAN has the parts %s, which want %s" % (sorted(box), plan, sorted(want)))
    base = None
    for jid, k in sorted(want.items()):
        if jid not in box:
            continue
        text = "\n".join(code_lines("\n".join(box[jid]["lines"])))
        names, runs = BOX_STEP_RE.findall(text), BOX_RUN_RE.findall(text)
        if names != [(k, str(len(plan)))] or runs != [k]:
            errs.append("%s must name part %s of %d once and run `bash tests/ci/cibox-run.sh %s` once; it has %s and %s" % (jid, k, len(plan), k, names, runs))
            continue
        norm = BOX_RUN_RE.sub("cibox-run.sh @", BOX_STEP_RE.sub("part @ of %d (issue #1327)" % len(plan), text))
        if norm.split("\n") != BOX_LINES:
            first = next((x for x in zip(norm.split("\n"), BOX_LINES) if x[0] != x[1]), ("(a line count differs)", ""))
            errs.append("%s is not the pinned box job text in tests/ci/ci_split.py (BOX_LINES) apart from the part number (first difference: %r vs %r); the box job text is pinned line for line apart from the part number"
                        % (jid, first[0].strip()[:90], first[1].strip()[:90]))
        if base is None:
            base = (jid, norm)
        elif norm != base[1]:
            a, b = base[1].split("\n"), norm.split("\n")
            first = next((x for x in zip(a, b) if x[0] != x[1]), ("(a line count differs)", "")) if a != b else ("", "")
            errs.append("%s is not the same text as %s apart from the part number (first difference: %r vs %r); every ci-box part must take the one decision, so they must not differ" % (jid, base[0], first[0].strip()[:90], first[1].strip()[:90]))
    return errs


STEP_KEY = re.compile(r"^( {6}- | {8})(if|continue-on-error):", re.M)
EXTRA = ("The ci split gate, every part behind the one ci check (#1844)",)


CONC_GROUP = "github.event.pull_request.number || github.run_id"
CONC_CANCEL = "${{ github.event_name == 'pull_request' }}"


TOP_KEYS = ("name", "on", "permissions", "env", "concurrency", "jobs")
CONC_LINES = [
    "concurrency:",
    "  group: ${{ github.workflow }}-${{ github.event_name }}-" + "${{ " + CONC_GROUP + " }}",
    "  cancel-in-progress: " + CONC_CANCEL,
]


def top_level_keys(text):
    """Every column-0 key of the whole file (a block scalar is indented, so it cannot hide one). Returns (keys, lines)."""
    keys = []
    for n, line in enumerate(text.split("\n")):
        m = re.match(r"^([^\s#:-][^:]*):", line)
        if m or (line and not line[0].isspace() and not line.startswith("#")):
            keys.append((m.group(1) if m else line, n))
    return keys


def block_span(lines, n):
    """The lines after lines[n] up to the next column-0 line that is not a comment and not blank (the next top-level key)."""
    out = []
    for l in lines[n + 1:]:
        if l and not l[0].isspace() and not l.startswith("#"):
            break
        out.append(l)
    return out


def concurrency_ok(text):
    """The one workflow-level concurrency block ci.yml may have (#2632, ernst TM-CI1207, TM-CT1216-9): read from the WHOLE file;
    the key line, then (to the next top-level key, blank lines and column-0 comments skipped) exactly the two pinned indented
    lines, so only a pull_request run is cancelled and every other run has its own group (the run id)."""
    lines = text.split("\n")
    at = [n for n, l in enumerate(lines) if l.startswith("concurrency:")]
    if len(at) != 1 or lines[at[0]] != CONC_LINES[0]:
        return False
    body = [l for l in block_span(lines, at[0]) if l.strip() and not l.startswith("#")]
    return body == CONC_LINES[1:]


# The trigger set of ci.yml, pinned (ernst SHOULD-1): pull_request, merge_group, one nightly schedule, workflow_dispatch.
# Nothing else (a pull_request_target, a workflow_run, a push, a filter) is allowed; comment lines are skipped.
ON_LINES = ["on:", "  pull_request:", "  merge_group:", "  schedule:", "  workflow_dispatch:"]
CRON_LINE = re.compile(r"^    - cron: '[0-9]+ [0-9]+ \* \* \*'$")


def triggers_ok(text):
    lines = text.split("\n")
    at = [n for n, l in enumerate(lines) if l.startswith("on:")]
    if len(at) != 1:
        return False
    body = [lines[at[0]]] + [l for l in block_span(lines, at[0]) if l.strip() and not l.lstrip().startswith("#")]
    return len(body) == 6 and body[:4] == ON_LINES[:4] and bool(CRON_LINE.match(body[4])) and body[5] == ON_LINES[4]


# ci-nightly-check.yml (#2632) holds a write token on a schedule: its whole file is pinned. A change to it is a reviewed
# change to this constant in the same PR (the sha256 of the file bytes: shasum -a 256 .github/workflows/ci-nightly-check.yml).
NIGHTLY_FILE = "ci-nightly-check.yml"
NIGHTLY_SHA256 = "4ede74f4e6570d18b2122e0b083f7a2f1f8787dfa8950b6350a0a450dc94ba2f"
LINE_SEPARATORS = re.compile("[\u2028\u2029\u0085\r]")


def nightly_errs(text):
    """Failures of the nightly check workflow: the readable invariants first, then the whole-file pin."""
    errs = []
    body = re.sub(r"^[ \t]*#[^\n]*\n", "", text, flags=re.M)  # a comment may say the word checkout
    if LINE_SEPARATORS.search(text):
        errs.append("%s has a line separator other than LF (U+2028, U+2029, U+0085 or a bare CR); the gate and YAML would read it differently" % NIGHTLY_FILE)
    if not re.search(r"^permissions: \{\}\s*$", body, re.M):
        errs.append("%s has no top-level `permissions: {}`" % NIGHTLY_FILE)
    if re.search(r"checkout|download-artifact|\buses:", body):
        errs.append("%s has a checkout, an artifact download or a `uses:`" % NIGHTLY_FILE)
    if "${{" in body.split("    steps:\n", 1)[-1]:
        errs.append("%s has an expression inside its steps" % NIGHTLY_FILE)
    got = hashlib.sha256(text.encode("utf-8")).hexdigest()
    if got != NIGHTLY_SHA256:
        errs.append("%s sha256 is %s, not the reviewed pin %s; if the change is wanted, update NIGHTLY_SHA256 in tests/ci/ci_split.py in the same PR (the pin edit is the reviewed act)" % (NIGHTLY_FILE, got, NIGHTLY_SHA256))
    return errs


# Another workflow whose concurrency group could equal ci's would cancel or be cancelled by it. ci's group is
# `ci-<event>-<pr number or run id>`; refuse the literal forms of it, and `group: ci`, in any other workflow file.
OTHER_GROUP = re.compile(r"ci-pull_request|ci-merge_group|ci-schedule|ci-workflow_dispatch|group:\s*[\"']?ci[\"']?\s*$", re.M)


def unquote(v):
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        return v[1:-1]
    return v


def parse(text):
    return parse_full(text)[0]


def parse_full(text):
    """({job id: {"fields": {name: value}, "steps": [key, ...], "lines": [...]}} in file order, [job lines that did not parse])."""
    jobs = {}
    bad = []
    in_jobs = False
    job = None
    field = None
    step = None
    for line in text.split("\n"):
        if re.match(r"^jobs:\s*$", line):
            in_jobs = True
            continue
        if not in_jobs:
            continue
        if line and not line.startswith(" ") and not line.startswith("#"):
            in_jobs = False
            continue
        m = re.match(r"^  ([\"']?)([A-Za-z0-9_-]+)\1:\s*(#.*)?$", line)
        if not m and re.match(r"^  [^\s#]", line):
            bad.append(line)
        if m:
            job = jobs.setdefault(m.group(2), {"fields": {}, "steps": [], "lines": [], "needs": []})
            field = None
            step = None
            continue
        if job is None:
            continue
        job["lines"].append(line)
        m = re.match(r"^    ([A-Za-z0-9_-]+):(.*)$", line)
        if m:
            field = m.group(1)
            job["fields"][field] = m.group(2).strip()
            if field == "needs":
                v = m.group(2).strip()
                job["needs"] = [unquote(x) for x in v.strip("[]").split(",") if x.strip()]
            continue
        if field == "needs":
            m = re.match(r"^      - (.+)$", line)
            if m:
                job["needs"].append(unquote(m.group(1)))
            continue
        if field != "steps":
            continue
        m = re.match(r"^      - (.*)$", line)
        if m:
            first = m.group(1)
            step = {"first": first, "key": None, "lines": [line]}
            mk = re.match(r"^name:\s*(.*)$", first)
            if mk:
                step["key"] = unquote(mk.group(1))
            else:
                mk = re.match(r"^uses:\s*(.*)$", first)
                if mk:
                    step["key"] = "uses: " + mk.group(1).strip().split(" #")[0]
                    step["uses"] = True
                else:
                    mk = re.match(r"^run:\s*(.*)$", first)
                    step["key"] = "run: " + mk.group(1).strip() if mk else "?: " + first
            job["steps"].append(step)
            continue
        if step is not None:
            step["lines"].append(line)
        if step is not None and step.get("uses"):
            m = re.match(r"^          (node-version|python-version):\s*(.*)$", line)
            if m:
                step["key"] += " [%s=%s]" % (m.group(1), unquote(m.group(2)))
    for j in jobs.values():
        j["step_text"] = ["\n".join(s["lines"]) for s in j["steps"]]
        j["steps"] = [s["key"] for s in j["steps"]]
    return jobs, bad


def step_keys(text, names):
    jobs = parse(text)
    out = []
    for n in names:
        out.extend(jobs[n]["steps"])
    return out


def other_job_names(text):
    """Job ids and `name:` values of a workflow file, for the collision check."""
    found = []
    for jid, j in parse(text).items():
        found.append(jid)
        v = j["fields"].get("name")
        if v is not None:
            found.append(unquote(v))
    return found


def ascii_errs(text):
    """Failures for the first byte of a workflow file that is not printable ASCII (0x20..0x7E) or LF (ernst SHOULD-6)."""
    data = text.encode("utf-8")
    for i, b in enumerate(data):
        if not (0x20 <= b <= 0x7E or b == 0x0A):
            line = data.count(b"\n", 0, i) + 1
            col = i - (data.rfind(b"\n", 0, i) + 1) + 1
            return ["ci.yml has a byte that is not printable ASCII or LF: 0x%02X at line %d, column %d (byte offset %d); "
                    "only 0x20 to 0x7E and LF are allowed, so a lookalike, a tab, a NUL, a DEL or a BOM cannot hide in the file" % (b, line, col, i)]
    return []


def code_lines(text):
    return [l for l in text.split("\n") if l.strip() and not l.lstrip().startswith("#")]


def setup_errs(p, job):
    """The Terraform zip cache and install steps of one part (#2635, ernst TM-CT1216-13)."""
    errs = []
    texts = job["step_text"]
    for i, k in enumerate(job["steps"]):
        if (i < len(SETUP) or k in ("Fetch the SQLite driver", NPM_KEY)) and re.search(r"restore-keys\s*:", texts[i]):
            errs.append("part %s step %d (%r) has restore-keys: a cached setup input is read back by its exact key only, "
                        "or an older entry another job saved is restored in its place (ernst TM-CT1216-13)" % (p, i + 1, k))
    if len(texts) >= len(SETUP):
        if code_lines(texts[3]) != CACHE_LINES:
            errs.append("part %s: the Terraform zip cache step is not the pinned text in tests/ci/ci_split.py (CACHE_LINES): "
                        "the action sha, the path, the key or an extra line (if, with, restore-keys) changed" % p)
        if code_lines(texts[4]) != INSTALL_LINES:
            errs.append("part %s: the Terraform install step is not the pinned text in tests/ci/ci_split.py (INSTALL_LINES): "
                        "it must check the pinned sha256 on a cache hit and on a download, before the unzip" % p)
    return errs


# The whole `coverage` job, line for line (#2636, ernst TM-CT1216-16; comments and blank lines are skipped). Any other key, a quoted
# or spaced spelling, a `shell:`, `defaults`, `working-directory`, another BASE_SHA or an extra step is a failure; a wanted change is a
# change to this constant in the same PR, which is the reviewed act. The readable checks below it only say what went wrong.
COVERAGE_LINES = [
    '  coverage:',
    "    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}",
    '    timeout-minutes: 30',
    '    steps:',
    '      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0',
    '        with:',
    '          persist-credentials: false',
    '      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0',
    '        with:',
    "          node-version: '^24.18.0'",
    *FLOOR_LINES,
    '      - name: Install pcov',
    '        run: |',
    '          sudo apt-get update -q && sudo apt-get install -y -q php-cli php-pcov',
    '          v=$(php -r \'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;\')',
    '          echo "runner PHP $v"',
    '          sudo phpenmod -v "$v" -s cli pcov',
    '          php -m | grep -i pcov',
    '      - name: Fetch the SQLite driver',
    '        run: |',
    '          . runtime/git-clone-retry.sh',
    '          git_clone_retry https://github.com/WordPress/sqlite-database-integration runtime/build/cache/sqlite-database-integration',
    '          git -C runtime/build/cache/sqlite-database-integration checkout -q "$SQLITE_DI_REF"',
    '      - name: Install the runtime locked dependencies (the JS tests import fflate)',
    '        run: npm ci --prefix runtime --ignore-scripts --no-audit --no-fund',
    '      - name: The coverage gate proves itself red (planted defects)',
    '        run: python3 -I tests/ci/coverage_gate_test.py',
    '      - name: Coverage floors (PHP dialect and runtime/index/*.mjs)',
    '        env:',
    '          PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}',
    '          MG_BASE_SHA: ${{ github.event.merge_group.base_sha }}',
    '        run: python3 -I tests/ci/coverage_gate.py',
]

COV_GATE_RUN = "run: python3 -I tests/ci/coverage_gate.py"
COV_NODE = NODE_RT
# coverage_gate.py takes its base commit from tests/ci/merge_base_sha.py (#5041), which reads these two.
COV_BASE_ENVS = ("PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}", "MG_BASE_SHA: ${{ github.event.merge_group.base_sha }}")


RUNTIME_JS = re.compile(r"(?<![\w./-])(?:\./)?runtime/tests/[\w./*-]+\.[mc]?js\b")
WD_RUNTIME_JS = re.compile(r"(?<![\w./-])(?:\./)?tests/[\w./*-]+\.[mc]?js\b")
HARNESS = re.compile(r"(?<![\w./-])(?:runtime/)?tests/[\w-]+-mutations\.sh\b")
CLI_PATH = r"(?<![\w.-])(?:\./)?(?:deploy|bin)/[\w./*-]+"
NODE_WORD = re.compile(r"(?:^|[\s;&|(`$\"'/])node(?:[\"']?\s+[-\"$\w.]|[\"']\s*,)", re.M)


def step_code(text):
    """The command lines of a step: no comment, no `name:`, and a continued line joined to the next one."""
    code = "\n".join(code_lines(text))
    code = re.sub(r"^\s*(?:- )?name:.*$", "", code, flags=re.M)
    return re.sub(r"\\\n\s*", " ", code)


def starts_node(path, root):
    """True when the deploy or bin script at path runs node itself. A file that is not there starts nothing."""
    try:
        with open(os.path.join(root, path), encoding="utf-8", errors="replace") as fh:
            body = fh.read()
    except OSError:
        return False
    return bool(NODE_WORD.search(re.sub(r"^\s*#.*$", "", body, flags=re.M)))


def runs_runtime(text):
    """True when the step runs Node on a file of runtime/tests/**, itself or through a mutation harness."""
    code = step_code(text)
    in_runtime = bool(re.search(r"^\s*working-directory:\s*runtime\s*$", code, re.M))
    for line in code.split("\n"):
        if HARNESS.search(line) and (in_runtime or "runtime/tests/" in line):
            return True
        if re.search(r"\bnode\b", line):
            line = re.sub(r"--import[ =]\S+", " ", line)  # a fixture that registers a loader is not a test
            if RUNTIME_JS.search(line) or (in_runtime and WD_RUNTIME_JS.search(line)):
                return True
    return False


def runs_cli(text, root=ROOT):
    """True when the step runs Node on deploy/** or bin/**, itself or through a script there, or tests the packed CLI."""
    code = step_code(text)
    if re.search(r"tests/package/|\bnpm (?:pack|publish)\b", code):
        return True
    if re.search(r"\bnode\b[^\n]*?" + CLI_PATH, code):
        return True
    return any(starts_node(f, root) for f in re.findall(r"(?<![\w.-])(?:\./)?((?:deploy|bin)/[\w./-]+\.(?:sh|py))\b", code))


def node_errs(p, job):
    """Each step of one part against the Node version it runs on (pagefeather#4989)."""
    errs = []
    node, floor = NODE_LOW, False
    for i, (key, text) in enumerate(zip(job["steps"], job["step_text"])):
        if "actions/setup-node@" in key:
            node = key
            continue
        if key == FLOOR_KEY:
            if code_lines(text) != FLOOR_LINES:
                errs.append("part %s: the Node floor step is not the pinned text (FLOOR_LINES in tests/ci/ci_split.py)" % p)
            elif node != NODE_RT:
                errs.append("part %s: the Node floor step is not after the switch to 24.18.0 or later" % p)
            else:
                floor = True
            continue
        if node in (NODE_RT, RUNNER_SWITCHES[0]):
            for line in step_code(text).split("\n"):
                if NODE_TEST_LINE.search(line) and not LIMIT_USE.search(line):
                    errs.append("part %s step %r runs node --test on Node 24 with no time limit: write `node --test "
                                "$NODE_TEST_LIMIT ...` (pagefeather#5009)" % (p, key))
                    break
        rt, cli = runs_runtime(text), runs_cli(text)
        if rt and cli:
            errs.append("part %s step %r runs both runtime/tests and deploy, bin or the packed CLI: split it, the two "
                        "run on different Node versions" % (p, key))
        elif rt and node != NODE_RT:
            errs.append("part %s step %r runs runtime/tests on %s: it must run on 24.18.0 or later" % (p, key, node.split(" ")[-1]))
        elif rt and not floor:
            errs.append("part %s step %r runs runtime/tests before the Node floor step: add it after the first switch" % (p, key))
        elif cli and node != NODE_LOW:
            errs.append("part %s step %r runs deploy, bin or the packed CLI on %s: it must run on 22" % (p, key, node.split(" ")[-1]))
    return errs


def coverage_errs(jobs):
    """The `coverage` job is under the gate (#2636, ernst TM-CT1216-16): no `if:`, `continue-on-error`, `name:` or `needs:`, a timeout,
    the pinned Node, and one gate step that takes no floor from the job text (the floors are in tests/ci/coverage-floor.txt)."""
    if "coverage" not in jobs:
        return ["no job with id coverage"]
    j = jobs["coverage"]
    f = j["fields"]
    errs = []
    if ["  coverage:"] + code_lines("\n".join(j["lines"])) != COVERAGE_LINES:
        errs.append("the coverage job is not the pinned text in tests/ci/ci_split.py (COVERAGE_LINES): a key, a spelling, a `shell:`, "
                    "`defaults`, `working-directory`, a BASE_SHA or a step changed; a wanted change is an edit of COVERAGE_LINES in the same PR (ernst TM-CT1216-16)")
    for bad in ("if", "continue-on-error", "name", "needs", "strategy", "permissions", "concurrency"):
        if bad in f:
            errs.append("the coverage job has `%s:`; the job id is the required context and nothing may skip, soften or rename it (ernst TM-CT1216-16)" % bad)
    if "timeout-minutes" not in f:
        errs.append("the coverage job has no timeout-minutes (ernst TM-CT1216-16)")
    body = "\n".join(j["lines"])
    if STEP_KEY.search(body) or re.search(r"^\s+continue-on-error:", body, re.M):
        errs.append("a coverage step has `if:` or `continue-on-error:`; a skipped or soft step leaves coverage green (ernst TM-CT1216-16)")
    if COV_NODE not in j["steps"]:
        errs.append("the coverage job does not pin Node 24.18.0 or later with the pinned setup-node (ernst TM-CT1216-15)")
    gate = [i for i, k in enumerate(j["steps"]) if k == "Coverage floors (PHP dialect and runtime/index/*.mjs)"]
    if len(gate) != 1:
        errs.append("the coverage job has %d gate steps, not 1" % len(gate))
    else:
        txt = j["step_text"][gate[0]]
        runs = [l.strip() for l in txt.split("\n") if l.strip().startswith("run:")]
        if runs != [COV_GATE_RUN]:
            errs.append("the coverage gate step is not exactly `%s` (no argument, no floor in the job text): %r" % (COV_GATE_RUN, runs))
        for need in COV_BASE_ENVS:
            if need not in txt:
                errs.append("the coverage gate step has no `%s`" % need)
    if re.search(r"coverage\.php\s+[\"']?[0-9$]", body) or re.search(r"coverage_gate\.py[^\n]*--report", body):
        errs.append("the coverage job passes a floor to coverage.php or runs the gate with --report: the floor is only in tests/ci/coverage-floor.txt")
    if "run: python3 -I tests/ci/coverage_gate_test.py" not in body:
        errs.append("the coverage job does not run tests/ci/coverage_gate_test.py (the planted proofs)")
    return errs


# Tests whose mutant part runs only with --mutants (#5046, #5050), so that a local run is not a mutation suite. Every workflow line that
# runs one must pass the flag: without it the test passes and no mutant runs. For each file: the workflows that run it, and how many lines.
_CI = {"ci.yml": 1}
_NPM = {"npm-publish.yml": 1}
MUTANT_TESTS = {
    "deploy/azure-mysql/tests/site-db-test.py": _CI,
    "deploy/release/tests/npm-pin-test.sh": _NPM,
    "deploy/release/tests/npm-publish-workflow-test.sh": _NPM,
    "deploy/release/tests/upload-assets-test.sh": {"npm-publish.yml": 1, "release-bundle.yml": 1},
    "deploy/wfp/tests/access-gate-wiring-test.sh": _CI,
    "deploy/wfp/tests/account-resolve-test.sh": _CI,
    "deploy/wfp/tests/down-saas-teardown-test.py": _CI,
    "deploy/wfp/tests/ocv-install-test.sh": _CI,
    "deploy/wfp/tests/saas-dispatcher-order-test.sh": _CI,
    "deploy/wfp/tests/shared-dispatcher-test.py": _CI,
    "deploy/wfp/tests/update-build0-test.sh": _CI,
    "tests/ci/cibox_run_test.py": _CI,
    "tests/ci/rehearsal_gate_test.py": _CI,
    "tests/conformance/box-job-test.sh": _CI,
    "tests/conformance/broker/run_tests.py": _CI,
    "tests/conformance/serial-flow-test.py": _CI,
    "tests/plugins/pc_deploy_row_test.py": _CI,
    "tests/plugins/pc_test.py": _CI,
}
# A test file that reads the flag but is not run by a workflow line of its own: the entry that stands for it, or None when
# tests/ci/cibox-run.sh passes the flag on the box (tests/ci/cibox_run_test.py pins that).
MUTANT_ELSEWHERE = {
    "tests/ci/cibox-run.sh": None,   # the script that passes the flag to the box tests (#5050)
    "tests/ci/ci_split.py": None,
    "tests/ci/ci_split_test.py": None,
    "tests/conformance/broker/tests/test_scan.py": "tests/conformance/broker/run_tests.py",
    "tests/plugins/pc1202-s2/s2-behaviour-test.sh": None,
    "tools/box/tests/box-test.py": None,
    "tools/box/tests/cf1209-test.py": None,
    "tools/box/tests/np1209-test.py": None,
}


def mutant_flag_errs(flows):
    """flows is {workflow name: text}. Each line that runs a MUTANT_TESTS file passes --mutants, and each workflow has exactly the lines
    the table says. Comment lines and `paths:` filter entries do not count."""
    errs = []
    for path, wfs in sorted(MUTANT_TESTS.items()):
        runner = {".py": "python3 -I ", ".sh": "(?:bash )?"}[os.path.splitext(path)[1]]
        form = re.compile(r"(?:run: )?%s%s --mutants\Z" % (runner, re.escape(path)))
        for name in sorted(set(flows) | set(wfs)):
            runs = [l.strip() for l in code_lines(flows.get(name, "")) if path in l and not l.strip().startswith("- '")]
            if len(runs) != wfs.get(name, 0) or not all(form.match(l) for l in runs):
                errs.append("%s must run %s with --mutants on exactly %d line(s), or no mutant of it runs: %r" % (name, path, wfs.get(name, 0), runs))
    return errs


def mutant_list_errs(files):
    """files is {repo path: text} of the test files. A file that reads --mutants must be in one of the two tables."""
    errs = []
    for path, text in sorted(files.items()):
        code = [l for l in code_lines(text) if not l.lstrip().startswith("//")]
        if any("--mutants" in l for l in code) and path not in MUTANT_TESTS and path not in MUTANT_ELSEWHERE:
            errs.append("%s reads --mutants and is not in MUTANT_TESTS (tests/ci/ci_split.py): no check says that a workflow passes the flag" % path)
    return errs


def load_test_files():
    out = {}
    for top in ("deploy", "runtime", "tests", "tools"):
        for d, dirs, names in os.walk(os.path.join(ROOT, top)):
            dirs[:] = [x for x in dirs if x not in ("node_modules", "__pycache__", ".terraform")]
            if "tests" not in os.path.relpath(d, ROOT).split(os.sep):
                continue
            for n in names:
                if n.endswith((".py", ".sh", ".mjs", ".js")):
                    p = os.path.join(d, n)
                    out[os.path.relpath(p, ROOT).replace(os.sep, "/")] = open(p, encoding="utf-8", errors="replace").read()
    return out


def check(ci_text, others, baseline, nightly=None, plan=None):
    """others: {file name: text} of the other workflow files. plan: the part numbers of the box suite (default: read from the tree). Returns a list of failures."""
    errs = []
    if LINE_SEPARATORS.search(ci_text):
        errs.append("ci.yml has a line separator other than LF (U+2028, U+2029, U+0085 or a bare CR); the gate and YAML would read it differently")
    errs.extend(ascii_errs(ci_text))
    errs.extend(mutant_flag_errs(dict(others, **{"ci.yml": ci_text})))
    if nightly is not None:
        errs.extend(nightly_errs(nightly))
    # Coverage inherits both blocks (#2843). Its job pin alone cannot see a
    # runtime override here. Allow a driver revision bump without a gate edit.
    lines = ci_text.split("\n")
    for key, pattern in (("env", r"env:\n  SQLITE_DI_REF: [0-9a-f]{7,40}\n" + re.escape(LIMIT_LINE)),
                         ("permissions", r"permissions:\n  contents: read")):
        blocks = ["\n".join(code_lines("\n".join([lines[n]] + block_span(lines, n))))
                  for k, n in top_level_keys(ci_text) if k == key]
        if len(blocks) != 1 or not re.fullmatch(pattern, blocks[0]):
            errs.append("workflow %s must match %s so coverage inherits only the reviewed settings" % (key, pattern))
    if len(re.findall(r"NODE_TEST_LIMIT\s*[:=]", "\n".join(code_lines(ci_text)))) != 1:
        errs.append("NODE_TEST_LIMIT must be set once, in the workflow env; a job, step or command must not change it (pagefeather#5009)")
    if not triggers_ok(ci_text):
        errs.append("ci.yml triggers are not exactly pull_request, merge_group, one nightly schedule and workflow_dispatch; "
                    "a pull_request_target, a push, a workflow_run or a filter is refused")
    jobs, bad_lines = parse_full(ci_text)
    for b in bad_lines:
        errs.append("a job line does not parse as `  <id>:` and can hide a job: %r; write each job id alone on its line" % b)
    head = ci_text.split("\njobs:", 1)[0]
    seen = {}
    for k, n in top_level_keys(ci_text):
        if k not in TOP_KEYS:
            errs.append("ci.yml has a top-level key %r (line %d) that is not one of %s; remove it" % (k, n + 1, ", ".join(TOP_KEYS)))
        elif k in seen:
            errs.append("ci.yml has the top-level key %r twice (lines %d and %d); a second one can hide a trigger filter or a concurrency group" % (k, seen[k] + 1, n + 1))
        seen.setdefault(k, n)
    if re.search(r"^\s+(paths|paths-ignore):", head, re.M):
        errs.append("ci.yml has a path filter on a trigger: a skipped workflow leaves the required check missing; remove it")
    if re.search(r"^concurrency:", ci_text, re.M):
        if not concurrency_ok(ci_text):
            errs.append("ci.yml has a workflow-level concurrency: it can cancel the required check; remove it "
                        "(the one allowed form: group has `%s`, cancel-in-progress is exactly `%s`)" % (CONC_GROUP, CONC_CANCEL))
    if "ci" not in jobs:
        return ["no job with id ci"]
    agg = jobs["ci"]
    parts = [j for j in jobs if j not in EXEMPT]
    if not parts:
        errs.append("no part jobs")
    if sorted(agg["needs"]) != sorted(parts):
        errs.append("ci.needs %s != the parts %s" % (sorted(agg["needs"]), sorted(parts)))
    f = agg["fields"]
    if f.get("if") != "always()":
        errs.append("aggregator `if:` is not always(): %r" % f.get("if"))
    for bad in ("name", "strategy", "continue-on-error", "concurrency"):
        if bad in f:
            errs.append("aggregator has `%s:`" % bad)
    if f.get("permissions") != "{}":
        errs.append("aggregator permissions is not {}")
    if "timeout-minutes" not in f:
        errs.append("aggregator has no timeout-minutes")
    body = "\n".join(agg["lines"])
    if "checkout" in body:
        errs.append("aggregator checks out the repo")
    if len(agg["steps"]) != 1:
        errs.append("the aggregator has %d steps, not 1; keep one step that compares every part result" % len(agg["steps"]))
    if STEP_KEY.search(body):
        errs.append("an aggregator step has `if:` or `continue-on-error:`; a step that can skip or fail open makes ci green; remove it")
    for p in parts:
        mv = re.search(r"^      (\w+): \$\{\{ needs\.%s\.result \}\}\s*$" % re.escape(p), body, re.M)
        if not mv:
            errs.append("aggregator never reads needs.%s.result in an env var; add `      R_X: ${{ needs.%s.result }}`" % (p, p))
            continue
        cmp_re = r'^\s+if \[ "\$%s" != success \]; then [^\n]*bad=1; fi\s*$' % re.escape(mv.group(1))
        if not re.search(cmp_re, body, re.M):
            errs.append("aggregator does not compare $%s (needs.%s.result) to success and set bad=1; add the line back" % (mv.group(1), p))
    if not re.search(r'^\s+\[ "\$bad" = 0 \] \|\| exit 1\s*$', body, re.M):
        errs.append("aggregator never exits 1 when bad is set; add `[ \"$bad\" = 0 ] || exit 1` back")
    for p in parts:
        pf = jobs[p]["fields"]
        for bad in ("if", "strategy", "continue-on-error", "needs", "permissions", "concurrency"):
            if bad in pf:
                errs.append("part %s has `%s:`" % (p, bad))
        if "timeout-minutes" not in pf:
            errs.append("part %s has no timeout-minutes" % p)
        if "name" in pf and (unquote(pf["name"]) in EXEMPT or "${{" in pf["name"]):
            errs.append("part %s has a name that can read as ci: %r" % (p, pf["name"]))
        if re.search(r"^\s+continue-on-error:", "\n".join(jobs[p]["lines"]), re.M):
            errs.append("part %s has a continue-on-error step" % p)
        if STEP_KEY.search("\n".join(jobs[p]["lines"])):
            errs.append("part %s has a step with `if:` or `continue-on-error:`; a skipped step is an unrun check; remove it" % p)
        if tuple(jobs[p]["steps"][:len(SETUP)]) != SETUP:
            errs.append("part %s does not open with the setup steps (checkout, php -v, Node 22, Terraform); restore them" % p)
        if "persist-credentials: false" not in "\n".join(jobs[p]["lines"]):
            errs.append("part %s checks out with persist credentials" % p)
        errs.extend(setup_errs(p, jobs[p]))
        own = [k for i, k in enumerate(jobs[p]["steps"]) if i < len(SETUP) or k not in NODE_SWITCHES]
        dup = sorted(k for k in set(own) if own.count(k) > 1)
        if dup:
            errs.append("part %s runs a step twice: %r; a step runs once in a part" % (p, dup[0]))
    in_parts = {}
    for p in parts:
        for k in set(jobs[p]["steps"]):
            in_parts.setdefault(k, []).append(p)
    for key, want in zip(RUNNER_SWITCHES, RUNNER_SWITCH_PARTS):
        if set(in_parts.get(key, [])) != want:
            errs.append("runner switch %r must be in %s, found %s" % (key, ", ".join(sorted(want)), in_parts.get(key, [])))
    for p in parts:
        errs.extend(node_errs(p, jobs[p]))
    for k, ps in sorted(in_parts.items()):
        if len(ps) > 1 and k not in COPY_KEYS:
            errs.append("step %r is in %d parts (%s); only a setup or state step may be repeated (COPY_KEYS in tests/ci/ci_split.py), "
                        "so a step that was moved must be left in exactly one part" % (k, len(ps), ", ".join(ps)))
    errs.extend(box_part_errs(jobs, box_plan_parts() if plan is None else plan))
    cov = "\n".join(jobs["coverage"]["lines"]) if "coverage" in jobs else ""
    if "persist-credentials: false" not in cov:
        errs.append("the coverage job checks out with persist credentials; add `with: persist-credentials: false`")
    errs.extend(coverage_errs(jobs))
    for fname, text in sorted(others.items()):
        if OTHER_GROUP.search(text):
            errs.append("%s has a concurrency group that could equal ci's (ci-pull_request, ci-merge_group, ci-schedule, ci-workflow_dispatch or `group: ci`); pick another group name" % fname)
        for n in other_job_names(text):
            if n in EXEMPT:
                errs.append("%s defines a job named %s" % (fname, n))
    if len(re.findall(r"\|\| true", ci_text)) != 1:
        errs.append("`|| true` count in ci.yml is not 1 (the baseline has one, in a $(...))")
    # the step list
    base = [b for b in baseline if b]
    if len(set(base)) != len(base):
        errs.append("the baseline has a duplicate key")
    index = {k: i for i, k in enumerate(base)}
    union = set()
    for p in parts:
        last = -1
        for i, k in enumerate(jobs[p]["steps"]):
            if i >= len(SETUP) and (k in NODE_SWITCHES or k == FLOOR_KEY):
                continue
            union.add(k)
            if k not in index:
                continue
            if index[k] < last:
                errs.append("part %s runs %r out of the baseline order" % (p, k))
            last = index[k]
    if not set(EXTRA) <= union:
        errs.append("the gate step that runs this check is in no part")
    for k in sorted(set(base) - union):
        errs.append("a step is in no part: %r; if it was removed or renamed on purpose, change its line in tests/ci/ci-steps-baseline.txt in the same PR (the baseline edit is the reviewed act), else restore it in one part" % k)
    for k in sorted(union - set(base) - set(EXTRA)):
        errs.append("a step is not in the baseline: %r; add it to tests/ci/ci-steps-baseline.txt in the same PR, and put the step in exactly one part" % k)
    return errs


def load_others():
    d = os.path.join(ROOT, ".github", "workflows")
    out = {}
    for n in sorted(os.listdir(d)):
        if n.endswith((".yml", ".yaml")) and n != "ci.yml":
            out[n] = open(os.path.join(d, n), encoding="utf-8").read()
    return out


def main(argv):
    if len(argv) >= 3 and argv[1] == "--list":
        text = open(argv[2], encoding="utf-8").read()
        print("\n".join(step_keys(text, argv[3:])))
        return 0
    ci = open(os.path.join(ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8", newline="").read()  # newline="": a bare CR stays visible
    base = open(os.path.join(ROOT, "tests", "ci", "ci-steps-baseline.txt"), encoding="utf-8").read().split("\n")
    nightly = open(os.path.join(ROOT, ".github", "workflows", NIGHTLY_FILE), encoding="utf-8", newline="").read()
    errs = check(ci, load_others(), base, nightly) + mutant_list_errs(load_test_files())
    jobs = parse(ci)
    n_steps = sum(len(j["steps"]) for k, j in jobs.items() if k not in EXEMPT)
    for e in errs:
        print("FAIL " + e)
    print("ci_split: %d part(s), %d step entries, %d baseline keys, %d failure(s)"
          % (len([j for j in jobs if j not in EXEMPT]), n_steps, len([b for b in base if b]), len(errs)))
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

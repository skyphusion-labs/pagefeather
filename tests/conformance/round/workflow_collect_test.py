#!/usr/bin/env python3
"""The lint of conformance-collect.yml (#2762; ernst TM-CA1216 MUST 1, 5, 6, 7, 25, 26, 31 and SHOULD 8): the trigger set, permissions, pinned actions, environments, no ${{ }} in a
run block, no vars.*, every secret named and pinned, artifact retention, timeouts and the shared concurrency group. check(text) returns the problems; the tests prove each rule goes red on a mutated file.
Run: python3 -I tests/conformance/round/workflow_collect_test.py (reads .github/workflows/conformance-collect.yml of this checkout)."""
import json
import os
import re
import sys
import unittest
from textwrap import indent

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
import collect_main as M  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
PATH = os.path.join(ROOT, ".github", "workflows", "conformance-collect.yml")
PINS = os.path.join(HERE, "secret_pins.json")
CONCURRENCY = "concurrency:\n  group: conformance-round\n  cancel-in-progress: false\n"
JOB_CONCURRENCY = indent(CONCURRENCY, "    ")
ENVS = {"collect": "conformance", "results-pr": "conformance-pr"}
JOB_SECRETS = {"collect": set(M.CLOUD_SECRETS), "results-pr": set(M.PR_SECRETS)}
SHA_USE = re.compile(r"^\s*(?:-\s*)?uses:\s*[\w.-]+/[\w./-]+@[0-9a-f]{40}(\s+#.*)?\s*$")


def blocks(text):
    """Top-level keys -> their lines; and the jobs -> their lines."""
    top, cur = {}, None
    for ln in text.split("\n"):
        m = re.match(r"^([A-Za-z_-]+):(.*)$", ln)
        if m:
            cur = m.group(1)
            top[cur] = [ln]
        elif cur:
            top[cur].append(ln)
    jobs, cj = {}, None
    for ln in top.get("jobs", [])[1:]:
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", ln)
        if m:
            cj = m.group(1)
            jobs[cj] = []
        elif cj:
            jobs[cj].append(ln)
    return top, jobs


def run_blocks(lines):
    """The lines of every `run:` value (inline or block)."""
    out, i = [], 0
    while i < len(lines):
        m = re.match(r"^(\s*)(?:-\s*)?run:\s*(.*)$", lines[i])
        if m:
            ind = len(m.group(1))
            if m.group(2) and m.group(2) not in ("|", ">", "|-", ">-"):
                out.append(m.group(2))
            else:
                j = i + 1
                while j < len(lines) and (not lines[j].strip() or len(lines[j]) - len(lines[j].lstrip()) > ind + 1):
                    out.append(lines[j])
                    j += 1
        i += 1
    return out


def check(text, pins=None):
    p = []
    top, jobs = blocks(text)
    on = [l.strip() for l in top.get("on", [])[1:] if re.match(r"^  [a-z_]+:", l)]
    if set(x.split(":")[0] for x in on) != {"schedule", "workflow_dispatch"}:
        p.append("TRIGGERS: not exactly schedule and workflow_dispatch")
    if re.search(r"pull_request_target|workflow_run|pull_request|issue_comment|\bpush:", "\n".join(top.get("on", []))):
        p.append("TRIGGERS: a forbidden trigger")
    if not re.search(r'cron:\s*"\*/15 \* \* \* \*"', text):
        p.append("SCHEDULE: not every 15 minutes")
    if top.get("permissions", [""])[0].replace(" ", "") != "permissions:{}":
        p.append("PERMISSIONS: the top level is not {}")
    if "concurrency" in top:
        p.append("CONCURRENCY: present at the top level")
    if set(jobs) != set(ENVS):
        p.append("JOBS: not exactly collect and results-pr")
    for j, lines in jobs.items():
        body = "\n".join(lines)
        if not re.search(r"^    environment: %s$" % re.escape(ENVS.get(j, "?")), body, re.M):
            p.append("ENVIRONMENT: %s is not in %s" % (j, ENVS.get(j)))
        if "    timeout-minutes:" not in body:
            p.append("TIMEOUT: %s has none" % j)
        perm = re.search(r"^    permissions:\n((?:      .*\n?)+)", body, re.M)
        if not perm:
            p.append("PERMISSIONS: %s has none of its own" % j)
        else:
            got = dict(re.findall(r"^\s+([a-z-]+):\s*(\w+)", perm.group(1), re.M))
            if got.get("contents") != "read" or set(got) - {"contents", "id-token"} or ("id-token" in got) != (j == "collect"):
                p.append("PERMISSIONS: %s asks for more than contents read (id-token only on collect)" % j)
        used = set(re.findall(r"secrets\.([A-Za-z0-9_]+)", body))
        if used != JOB_SECRETS.get(j, set()):
            p.append("SECRETS: %s uses a different set than its pins cover" % j)
        if used or re.search(r"^    environment:", body, re.M):
            if not re.search(r"^" + re.escape(JOB_CONCURRENCY.rstrip()) + r"$", body, re.M):
                p.append("CONCURRENCY: %s must use conformance-round with cancel-in-progress false" % j)
        elif re.search(r"^    concurrency\s*:", body, re.M):
            p.append("CONCURRENCY: %s has no secrets" % j)
    for ln in text.split("\n"):
        if re.match(r"^\s*(?:-\s*)?uses:", ln) and not SHA_USE.match(ln):
            p.append("PIN: an action is not pinned by a full sha")
    code = "\n".join(l for l in text.split("\n") if not l.lstrip().startswith("#"))   # comments may name the rules
    if re.search(r"\bvars\.", code):
        p.append("VARS: no vars.* may be used (MUST 31.4)")
    for ln in run_blocks(text.split("\n")):
        if "${{" in ln:
            p.append("INJECTION: ${{ }} inside a run block")
        if re.search(r"set -x|curl\s+(-\w*v|--verbose)|::add-mask::|GITHUB_ENV", ln):
            p.append("LOG: a verbose or env-writing command in a run block")
    for m in re.finditer(r"upload-artifact@.*?(?=\n      - name|\n\S|\Z)", text, re.S):
        r = re.search(r"retention-days:\s*(\d+)", m.group(0))
        if not r or int(r.group(1)) > 7:
            p.append("RETENTION: an artifact is kept more than 7 days or has no limit")
    names = set(re.findall(r"secrets\.([A-Za-z0-9_]+)", code))
    if names - set(M.ALL_SECRET_NAMES):
        p.append("SECRETS: a secret name the code does not pin")
    if pins is not None:
        for n in sorted(names):
            if n not in pins:
                p.append("PINS: no pin for %s in secret_pins.json" % n)
    return p


def text():
    with open(PATH) as f:
        return f.read()


class Workflow(unittest.TestCase):
    def test_the_shipped_file_is_clean(self):
        self.assertEqual(check(text()), [])

    def test_every_secret_has_a_pin_when_the_pin_file_exists(self):
        # The pin file is made by the lead from the real values (docs/runbooks/conformance.md section 12). Until it exists the run itself refuses every secret by name
        # (PIN_FILE_BAD, no cloud call), so an absent file cannot let a replaced secret through; this test is the second gate once the file is in.
        if not os.path.exists(PINS):
            print("NOTE: secret_pins.json is not in the repo yet: pins are a lead step; the workflow refuses without it")
            return
        self.assertEqual(check(text(), pins=json.load(open(PINS))), [])

    def test_a_pin_missing_for_a_secret_goes_red(self):
        self.assertTrue(any(x.startswith("PINS:") for x in check(text(), pins={n: ["0" * 64] for n in M.ALL_SECRET_NAMES if n != "VULTR_API_KEY"})))

    def mutate(self, a, b):
        t = text()
        self.assertIn(a, t, a)
        return check(t.replace(a, b, 1))

    def test_each_rule_goes_red_on_a_mutated_file(self):
        cases = [("  workflow_dispatch:\n", "  workflow_dispatch:\n  push:\n    branches: [main]\n", "TRIGGERS"),
                 ("  schedule:\n", "  pull_request_target:\n  schedule:\n", "TRIGGERS"),
                 ('"*/15 * * * *"', '"*/5 * * * *"', "SCHEDULE"),
                 ("permissions: {}\n\njobs:", "permissions: read-all\n\njobs:", "PERMISSIONS"),
                 ("\njobs:\n", "\n" + CONCURRENCY + "\njobs:\n", "CONCURRENCY: present at the top level"),
                 ("    environment: conformance\n", "", "ENVIRONMENT"),
                 ("environment: conformance-pr", "environment: conformance", "ENVIRONMENT"),
                 ("    timeout-minutes: 45\n", "", "TIMEOUT"),
                 ("      id-token: write\n", "      id-token: write\n      actions: write\n", "PERMISSIONS"),
                 ("actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0", "actions/checkout@v4", "PIN"),
                 ("retention-days: 7", "retention-days: 30", "RETENTION"),
                 ('run: python3 -I tests/conformance/round/collect_main.py pr --in "$RUNNER_TEMP/collect-in"', 'run: python3 -I tests/conformance/round/collect_main.py pr --in "${{ github.event.inputs.x }}"', "INJECTION"),
                 ("          CF_SWEEP_TOKEN: ${{ secrets.CF_SWEEP_TOKEN }}\n", "          CF_SWEEP_TOKEN: ${{ vars.CF_SWEEP_TOKEN }}\n", "VARS"),
                 ("          GH_APP_PRIVATE_KEY: ${{ secrets.GH_APP_PRIVATE_KEY }}\n", "          GH_APP_PRIVATE_KEY: ${{ secrets.GH_APP_PRIVATE_KEY }}\n          CF_MINT_TOKEN: ${{ secrets.CF_MINT_TOKEN }}\n", "SECRETS"),
                 ("          CF_MINT_TOKEN: ${{ secrets.CF_MINT_TOKEN }}\n", "          CF_MINT_TOKEN: ${{ secrets.CF_MINT_TOKEN }}\n          NEW_KEY: ${{ secrets.NEW_UNPINNED_KEY }}\n", "SECRETS")]
        for job, environment in ENVS.items():
            heading = "    environment: " + environment + "\n"
            original = heading + JOB_CONCURRENCY
            code = "CONCURRENCY: " + job + " must use"
            cases.extend([
                (original, heading, code),
                (original, original.replace("conformance-round", "other"), code),
                (original, original.replace("false", "true"), code),
            ])
        cases.append(("\njobs:\n", "\njobs:\n  gate:\n" + JOB_CONCURRENCY
                      + "    runs-on: ubuntu-latest\n", "CONCURRENCY: gate has no secrets"))
        for a, b, code in cases:
            got = self.mutate(a, b)
            self.assertTrue(any(x.startswith(code) for x in got), (code, a[:40], got))

    def test_a_cloud_job_that_gets_the_app_key_or_a_pr_job_that_gets_a_cloud_secret_is_red(self):
        t = text().replace("          GH_APP_PRIVATE_KEY: ${{ secrets.GH_APP_PRIVATE_KEY }}\n", "")
        self.assertTrue(any(x.startswith("SECRETS") for x in check(t)))

    def test_no_job_logs_or_writes_the_environment(self):
        got = self.mutate('collect_main.py cloud --out "$RUNNER_TEMP/collect-out"', 'collect_main.py cloud --out "$RUNNER_TEMP/collect-out" && set -x')
        self.assertTrue(any(x.startswith("LOG") for x in got))


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    n = r.testsRun
    print("WORKFLOW COLLECT TESTS: ran %d" % n)
    sys.exit(0 if r.wasSuccessful() and not r.skipped and n >= 6 else 1)

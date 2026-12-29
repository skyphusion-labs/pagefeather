#!/usr/bin/env python3
"""The lint of conformance-collect.yml (#2762; ernst TM-CA1216 MUST 1, 5, 6, 7, 25, 26, 31 and SHOULD 8): the trigger set, permissions, pinned actions, environments, no ${{ }} in a
run block, no vars.*, every secret named and pinned, artifact retention, timeouts and the shared concurrency group. check(text) returns the problems; the tests prove each rule goes red on a mutated file.
Run: python3 -I tests/conformance/round/workflow_collect_test.py (reads .github/workflows/conformance-collect.yml of this checkout)."""
import json
import os
import re
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from textwrap import dedent, indent

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
import collect_main as M  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
PATH = os.path.join(ROOT, ".github", "workflows", "conformance-collect.yml")
PINS = os.path.join(HERE, "secret_pins.json")
CONCURRENCY = "concurrency:\n  group: conformance-round\n  cancel-in-progress: false\n"
JOB_CONCURRENCY = indent(CONCURRENCY, "    ")
ENVS = {"collect": "conformance", "results-pr": "conformance-pr", "delivered": "conformance"}
JOB_SECRETS = {"collect": set(M.CLOUD_SECRETS), "results-pr": set(M.PR_SECRETS), "delivered": set(M.DELIVERED_SECRETS)}
SHA_USE = re.compile(r"^\s*(?:-\s*)?uses:\s*[\w.-]+/[\w./-]+@[0-9a-f]{40}(\s+#.*)?\s*$")
NEWEST_RUN_CHECK = """\
if ! latest_run=$(gh api "repos/$GH_REPO/actions/workflows/conformance-collect.yml/runs?per_page=5" --jq '.workflow_runs[0].id' 2>/dev/null) ||
    ! [[ "$latest_run" =~ ^[0-9]+$ ]]; then
  echo "again: could not determine the newest COLLECT run"
  exit 1
fi
if [ "$latest_run" != "$GITHUB_RUN_ID" ]; then
  echo "again: a newer COLLECT run exists; this chain ends"
  exit 0
fi"""
DISPATCH_COMMAND = """\
dispatch() {
  gh api --silent --method POST "repos/$GH_REPO/actions/workflows/conformance-collect.yml/dispatches" -f ref=main >/dev/null 2>&1
}"""
DISPATCH_RETRY = """\
if ! dispatch; then
  echo "again: COLLECT dispatch failed; retrying in 30 seconds"
  sleep 30
  if ! dispatch; then
    echo "again: COLLECT dispatch retry failed"
    exit 1
  fi
fi"""


VERDICT_JOB = """    needs: collect
    if: ${{ always() }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions: {}
    steps:
      - name: Make the run red for a verdict that is not a pass
        env:
          VERDICT: ${{ needs.collect.outputs.verdict }}
          RESULT: ${{ needs.collect.result }}
          BASELINE: ${{ needs.collect.outputs.baseline }}
        run: |
          case "$VERDICT" in
            pass|new_failures|not_measured)
              case "$BASELINE" in
                current) ;;
                owed) echo "::warning::the baseline of this verdict owes a round. Do not judge a release candidate from it." ;;
                old_pins) echo "::warning::the baseline of this verdict has older pins than this checkout. Do not judge a release candidate from it." ;;
                *) echo "::warning::it is not known if the baseline of this verdict is current. Read the results pull request before you judge a release candidate." ;;
              esac ;;
          esac
          case "$VERDICT" in
            none) echo "verdict: no round closed in this pass" ;;
            pass) echo "verdict: pass" ;;
            new_failures) echo "verdict: new failures"; exit 1 ;;
            not_measured) echo "verdict: not measured"; exit 1 ;;
            *)
              case "$RESULT" in
                success) echo "verdict: no readable word (collect job: success)" ;;
                failure) echo "verdict: no readable word (collect job: failure)" ;;
                cancelled) echo "verdict: no readable word (collect job: cancelled)" ;;
                skipped) echo "verdict: no readable word (collect job: skipped)" ;;
                *) echo "verdict: no readable word (collect job: unknown)" ;;
              esac
              exit 1 ;;
          esac"""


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
    if set(jobs) != set(ENVS) | {"again", "verdict"} or list(jobs)[-2:] != ["again", "verdict"]:
        p.append("JOBS: expected collect, results-pr and delivered, then again, with verdict last")
    for j, lines in jobs.items():
        body = "\n".join(lines)
        if j in ENVS and not re.search(r"^    environment: %s$" % re.escape(ENVS[j]), body, re.M):
            p.append("ENVIRONMENT: %s is not in %s" % (j, ENVS.get(j)))
        if "    timeout-minutes:" not in body:
            p.append("TIMEOUT: %s has none" % j)
        if j == "verdict":   # its whole text is fixed below
            continue
        perm = re.search(r"^    permissions:\n((?:      .*\n?)+)", body, re.M)
        if not perm:
            p.append("PERMISSIONS: %s has none of its own" % j)
        else:
            got = dict(re.findall(r"^\s+([a-z-]+):\s*(\w+)", perm.group(1), re.M))
            expected = {"actions": "write"} if j == "again" else {"contents": "read"}
            if j == "collect":
                expected["id-token"] = "write"
            if got != expected:
                p.append("PERMISSIONS: %s does not have its exact permissions" % j)
        used = set(re.findall(r"secrets\.([A-Za-z0-9_]+)", body))
        if used != JOB_SECRETS.get(j, set()):
            p.append("SECRETS: %s uses a different set than its pins cover" % j)
        if used or re.search(r"^    environment:", body, re.M):
            if not re.search(r"^" + re.escape(JOB_CONCURRENCY.rstrip()) + r"$", body, re.M):
                p.append("CONCURRENCY: %s must use conformance-round with cancel-in-progress false" % j)
        elif re.search(r"^    concurrency\s*:", body, re.M):
            p.append("CONCURRENCY: %s has no secrets" % j)
    if "\n".join(jobs.get("verdict", [])).strip("\n") != VERDICT_JOB.strip("\n"):
        p.append("VERDICT: the job that judges the word is not the fixed one (no permission, no secret, no environment, no action)")
    if "      verdict: ${{ steps.flag.outputs.verdict }}" not in jobs.get("collect", []):
        p.append("OUTPUT: collect must expose the flag step's verdict word")
    if "      baseline: ${{ steps.flag.outputs.baseline }}" not in jobs.get("collect", []):
        p.append("OUTPUT: collect must expose the flag step's baseline word")
    done = "\n".join(jobs.get("delivered", []))
    if not re.search(r"^    needs: \[collect, results-pr\]\n    if: \$\{\{ always\(\) && needs\.results-pr\.result == 'success' \}\}$", done, re.M):
        p.append("DELIVERED: only a green results-pr may mark a round delivered")
    again = "\n".join(jobs.get("again", []))
    if re.search(r"environment:|secrets\.|uses:|id-token:", again):
        p.append("ISOLATION: again has an environment, secret, action or id-token")
    if not re.search(r"^    needs: collect\n    if: \$\{\{ always\(\) && needs\.collect\.outputs\.again == 'yes' \}\}$", again, re.M):
        p.append("AGAIN: must depend on collect and require always() with again=yes")
    if "      again: ${{ steps.flag.outputs.again }}" not in jobs.get("collect", []):
        p.append("OUTPUT: collect must expose the flag step's again word")
    again_runs = run_blocks(jobs.get("again", []))
    script = dedent("\n".join(again_runs[1:])).strip()
    if not script.startswith(NEWEST_RUN_CHECK + "\n\n"):
        p.append("NEWEST: again must confirm this is the newest run before dispatch")
    if ("          GH_TOKEN: ${{ github.token }}\n          GH_REPO: ${{ github.repository }}\n        run: |" not in again
            or "\n\n" + DISPATCH_COMMAND + "\n\n" not in script):
        p.append("DISPATCH: again must dispatch conformance-collect.yml on main")
    if not script.endswith("\n\n" + DISPATCH_RETRY):
        p.append("RETRY: again must wait 30 seconds and retry dispatch once, then fail")
    timeout = re.search(r"^    timeout-minutes: (\d+)$", again, re.M)
    if not timeout or int(timeout.group(1)) <= 13 or again_runs[:1] != ["sleep 780"]:
        p.append("WAIT: again must sleep 13 minutes with time left to dispatch")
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
        with open(PINS) as f:
            self.assertEqual(check(text(), pins=json.load(f)), [])

    def test_a_pin_missing_for_a_secret_goes_red(self):
        self.assertTrue(any(x.startswith("PINS:") for x in check(text(), pins={n: ["0" * 64] for n in M.ALL_SECRET_NAMES if n != "VULTR_API_KEY"})))

    def mutate(self, a, b):
        t = text()
        self.assertIn(a, t, a)
        return check(t.replace(a, b, 1))

    def test_the_verdict_step_is_green_only_for_a_pass_or_no_closed_round(self):   # M1: fail closed
        _top, jobs = blocks(text())
        script = dedent("\n".join(run_blocks(jobs["verdict"])))
        for word, want in (("none", 0), ("pass", 0), ("new_failures", 1), ("not_measured", 1), ("unreadable", 1), ("", 1), ("PASS", 1), ("pass ", 1), ("$(exit 0)", 1), ("*", 1)):
            got = subprocess.run(["bash", "-e", "-c", script], env={"PATH": os.environ.get("PATH", ""), "VERDICT": word}, capture_output=True, text=True, timeout=30)
            self.assertEqual(got.returncode, want, (word, got.stdout))
            self.assertNotIn("$(", got.stdout)
        for result, want in (("success", "success"), ("failure", "failure"), ("cancelled", "cancelled"), ("skipped", "skipped"), ("$(exit 0)", "unknown"), ("", "unknown")):
            got = subprocess.run(["bash", "-e", "-c", script], env={"PATH": os.environ.get("PATH", ""), "VERDICT": "", "RESULT": result}, capture_output=True, text=True, timeout=30)
            self.assertEqual((got.returncode, got.stdout), (1, "verdict: no readable word (collect job: %s)\n" % want), result)

    def test_the_verdict_job_warns_when_the_list_of_a_closed_round_is_not_current(self):
        _top, jobs = blocks(text())
        script = dedent("\n".join(run_blocks(jobs["verdict"])))
        owes = "::warning::the baseline of this verdict owes a round. Do not judge a release candidate from it."
        older = "::warning::the baseline of this verdict has older pins than this checkout. Do not judge a release candidate from it."
        unknown = "::warning::it is not known if the baseline of this verdict is current. Read the results pull request before you judge a release candidate."
        for word, rc in (("pass", 0), ("new_failures", 1), ("not_measured", 1)):
            for value, want in (("current", None), ("owed", owes), ("old_pins", older), ("unknown", unknown), ("", unknown), ("none", unknown), ("$(exit 0)", unknown)):
                got = subprocess.run(["bash", "-e", "-c", script], env={"PATH": os.environ.get("PATH", ""), "VERDICT": word, "BASELINE": value}, capture_output=True, text=True, timeout=30)
                self.assertEqual(got.returncode, rc, (word, value, got.stdout))
                self.assertEqual([ln for ln in got.stdout.split("\n") if ln.startswith("::warning::")], [want] if want else [], (word, value))
        got = subprocess.run(["bash", "-e", "-c", script], env={"PATH": os.environ.get("PATH", ""), "VERDICT": "none", "BASELINE": "none"}, capture_output=True, text=True, timeout=30)
        self.assertNotIn("::warning::", got.stdout)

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
            # two jobs can have the same environment, so the text starts at the heading of this job
            block = re.search(r"\n  %s:\n(?:    .*\n)*?%s" % (re.escape(job), re.escape(original)), text()).group(0)
            cases.extend([
                (block, block.replace(original, heading), code),
                (block, block.replace(original, original.replace("conformance-round", "other")), code),
                (block, block.replace(original, original.replace("false", "true")), code),
            ])
        cases.append(("\njobs:\n", "\njobs:\n  gate:\n" + JOB_CONCURRENCY
                      + "    runs-on: ubuntu-latest\n", "CONCURRENCY: gate has no secrets"))
        cases.extend([
            ("needs.results-pr.result == 'success'", "needs.results-pr.result != 'skipped'", "DELIVERED"),
            ("    needs: [collect, results-pr]\n", "    needs: [collect]\n", "DELIVERED"),
            ("      actions: write\n", "      actions: write\n      id-token: write\n", "PERMISSIONS: again"),
            ("      actions: write\n", "      actions: write\n      contents: read\n", "PERMISSIONS: again"),
            ("  again:\n", "  again:\n    environment: conformance\n", "ISOLATION"),
            ("  again:\n", "  again:\n    env:\n      EXTRA: ${{ secrets.OTHER }}\n", "ISOLATION"),
            ("  again:\n", "  again:\n" + JOB_CONCURRENCY, "CONCURRENCY: again"),
            (indent(NEWEST_RUN_CHECK + "\n\n", "          "), "", "NEWEST"),
            (indent(DISPATCH_RETRY, "          "), "          dispatch", "RETRY"),
            ("conformance-collect.yml/dispatches", "conformance-collect.yml/dispatches${{ github.repository }}", "INJECTION"),
            ("conformance-collect.yml/dispatches", "conformance-start.yml/dispatches", "DISPATCH"),
            ("-f ref=main", "-f ref=other", "DISPATCH"),
            ("needs.collect.outputs.again == 'yes'", "always()", "AGAIN"),
            ("    if: ${{ always() && needs.collect.outputs.again == 'yes' }}\n",
             "    if: needs.collect.outputs.again == 'yes'\n", "AGAIN"),
            ("      again: ${{ steps.flag.outputs.again }}\n", "", "OUTPUT"),
            ("sleep 780", "sleep 0", "WAIT"),
            ("    permissions: {}\n    steps:", "    permissions:\n      contents: read\n    steps:", "VERDICT"),
            ("  verdict:\n", "  verdict:\n    environment: conformance\n", "VERDICT"),
            ("new_failures) echo \"verdict: new failures\"; exit 1", "new_failures) echo \"verdict: new failures\"", "VERDICT"),
            ("      verdict: ${{ steps.flag.outputs.verdict }}\n", "", "OUTPUT"),
            ("      baseline: ${{ steps.flag.outputs.baseline }}\n", "", "OUTPUT"),
            ("owed) echo \"::warning::", "owed) : \"::warning::", "VERDICT"),
        ])
        for a, b, code in cases:
            got = self.mutate(a, b)
            self.assertTrue(any(x.startswith(code) for x in got), (code, a[:40], got))

    def test_a_cloud_job_that_gets_the_app_key_or_a_pr_job_that_gets_a_cloud_secret_is_red(self):
        t = text().replace("          GH_APP_PRIVATE_KEY: ${{ secrets.GH_APP_PRIVATE_KEY }}\n", "")
        self.assertTrue(any(x.startswith("SECRETS") for x in check(t)))

    def test_no_job_logs_or_writes_the_environment(self):
        got = self.mutate('collect_main.py cloud --out "$RUNNER_TEMP/collect-out"', 'collect_main.py cloud --out "$RUNNER_TEMP/collect-out" && set -x')
        self.assertTrue(any(x.startswith("LOG") for x in got))

    def test_again_output(self):
        for status, closed, codes, work, again in (
            ("open", False, [], "no", "yes"),
            ("open", False, ["RERUN"], "no", "yes"),
            ("open", False, ["OPS_ERROR"], "no", "yes"),  # a transient pass error: the next pass retries it
            ("open", False, ["LEFTOVERS"], "no", "yes"),
            ("open", False, ["LEFTOVERS", "LEFTOVERS_PAST_DEADLINE"], "yes", "yes"),
            ("open", False, ["RERUN"], "yes", "yes"),     # a per-box issue does not end the round
            ("no_round", False, [], "no", "no"),
            ("closed", False, [], "no", "no"),  # Already closed when read.
            ("closed", True, [], "no", "no"),
            ("pin_refused", False, ["PIN_MISMATCH"], "yes", "no"),
            ("record_bad", False, ["COLLECT_ERROR"], "yes", "no"),
            ("stopped", False, ["CSTATE_BOX_END_LINE"], "yes", "yes"),   # a stopped pass must not end the chain (#3259)
            (None, False, [], "no", "no"),  # No artifact from a failed pass.
        ):
            with self.subTest(status=status, closed=closed, codes=codes), TemporaryDirectory() as d:
                if status is not None:
                    issues = [{"title": "COLLECT stopped", "code": codes[0], "body": "Stopped."}] if work == "yes" else []
                    Path(d, "out.json").write_text(json.dumps(dict(status=status, closed=closed, codes=codes,
                                                                   tag="?", rows=[], issues=issues)))
                output = StringIO()
                with redirect_stdout(output):
                    self.assertEqual(M.flag(d), 0)
                word = "unreadable" if status is None or closed else "none"   # a closed artifact with no verdict is refused as data (#4658 M1)
                listed = "unknown" if word == "unreadable" else "none"
                self.assertEqual(output.getvalue(), "work=%s\nagain=%s\nverdict=%s\nbaseline=%s\n" % (work, again, word, listed))


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=1).result
    n = r.testsRun
    print("WORKFLOW COLLECT TESTS: ran %d" % n)
    sys.exit(0 if r.wasSuccessful() and not r.skipped and n >= 6 else 1)

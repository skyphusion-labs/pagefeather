#!/usr/bin/env python3
"""#4553: the pull-request job (oneclick_pins_pr.py, against a fake GitHub) and the rules of oneclick-pins.yml.
check(text) returns the problems of the workflow; each rule goes red on a changed file.
Run: python3 -I deploy/release/tests/oneclick_pins_test.py"""
import base64
import importlib.util
import json
import os
import re
import sys
import unittest
from contextlib import redirect_stdout
from io import StringIO

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, os.path.join(ROOT, "tests", "conformance", "round"))
sys.path.insert(0, os.path.join(ROOT, "tests", "ci"))


def _load(path):
    spec = importlib.util.spec_from_file_location("oneclick_pins_pr", os.path.join(ROOT, path))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


P = _load("deploy/release/oneclick_pins_pr.py")
import app_auth  # noqa: E402
import rehearsal_gate  # noqa: E402

SHA, A_SHA = "a" * 64, "b" * 64
EMPTY = 'x = "1"\nBUNDLE_VERSION = ""\nBUNDLE_MANIFEST_SHA256 = ""\nA_BUNDLE_MANIFEST_SHA256 = ""\ny = "2"\n'
AT_080 = P.set_pins(EMPTY, "v0.8.0", SHA, A_SHA)


class Hub:
    """Just enough of the GitHub API. `fail` names one (method, path part) that answers 500 once."""

    def __init__(self, main=EMPTY):
        self.files = {"main": main}
        self.prs, self.calls, self.other, self.fail = [], [], [], None

    def api(self, method, path, body=None):
        self.calls.append((method, path, body))
        p = path.replace("/repos/%s" % P.REPO, "")
        if self.fail and self.fail[0] == method and self.fail[1] in p:
            self.fail = None
            return 500, {}
        if p.startswith("/pulls?"):
            return 200, [x for x in self.prs if "head=skyphusion-labs:%s&" % x["head"] in p]
        if method == "GET" and p.startswith("/git/ref/heads/"):
            name = p[len("/git/ref/heads/"):]
            return (200, {"object": {"sha": "main" if name == "main" else name}}) if name in self.files else (404, {})
        if method == "GET" and p.startswith("/contents/"):
            text = self.files[p.split("?ref=")[1]]
            return 200, {"content": base64.b64encode(text.encode()).decode(), "sha": "blob"}
        if p == "/git/refs":
            self.files[body["ref"][len("refs/heads/"):]] = self.files["main"]
            return 201, {}
        if p.startswith("/compare/"):
            name = p.split("...")[1]
            return 200, {"files": [{"filename": f} for f in ([P.FILE] if self.files[name] != self.files["main"] else []) + self.other]}
        if method == "PUT":
            self.files[body["branch"]] = base64.b64decode(body["content"]).decode()
            return 200, {}
        if p == "/pulls":
            self.prs.append(dict(body, number=len(self.prs) + 1, state="open"))
            return 201, {"number": len(self.prs)}
        return 599, {}

    def writes(self):
        return [(m, p) for m, p, _ in self.calls if m != "GET"]


class PullRequest(unittest.TestCase):
    def test_only_the_three_lines_change_and_one_pull_request_opens(self):
        hub = Hub()
        self.assertEqual(P.open_pins_pr(hub.api, "v0.8.0", SHA, A_SHA), "opened #1")
        self.assertEqual(hub.files["release-pins/v0.8.0"], 'x = "1"\nBUNDLE_VERSION = "v0.8.0"\nBUNDLE_MANIFEST_SHA256 = "%s"\nA_BUNDLE_MANIFEST_SHA256 = "%s"\ny = "2"\n' % (SHA, A_SHA))
        self.assertEqual(hub.files["main"], EMPTY)
        self.assertEqual([p.split("pagefeather")[1] for _, p in hub.writes()], ["/git/refs", "/contents/" + P.FILE, "/pulls"])
        self.assertEqual(hub.prs[0]["base"], "main")

    def test_a_second_run_opens_no_second_pull_request(self):
        for state in ("open", "closed"):
            hub = Hub()
            P.open_pins_pr(hub.api, "v0.8.0", SHA, A_SHA)
            hub.prs[0]["state"] = state
            before = len(hub.writes())
            self.assertIn("exists already", P.open_pins_pr(hub.api, "v0.8.0", SHA, A_SHA))
            self.assertEqual((len(hub.prs), len(hub.writes())), (1, before))

    def test_a_closed_pull_request_with_its_branch_deleted_can_run_again(self):
        hub = Hub()
        P.open_pins_pr(hub.api, "v0.8.0", SHA, A_SHA)
        hub.prs[0]["state"] = "closed"
        del hub.files["release-pins/v0.8.0"]
        self.assertEqual(P.open_pins_pr(hub.api, "v0.8.0", SHA, A_SHA), "opened #2")

    def test_a_closed_pull_request_of_an_older_tag_does_not_stop_a_later_one(self):
        hub = Hub()
        P.open_pins_pr(hub.api, "v0.7.2", SHA, A_SHA)
        hub.prs[0]["state"] = "closed"   # closed unmerged: main stays empty, the branch stays
        self.assertEqual(P.open_pins_pr(hub.api, "v0.8.0", SHA, A_SHA), "opened #2")
        self.assertIn('BUNDLE_VERSION = "v0.8.0"', hub.files["release-pins/v0.8.0"])

    def test_a_run_that_stopped_part_way_can_run_again(self):
        for fail in (("POST", "/git/refs"), ("PUT", "/contents/"), ("POST", "/pulls")):
            hub = Hub()
            hub.fail = fail
            with self.assertRaises(P.Stop):
                P.open_pins_pr(hub.api, "v0.8.0", SHA, A_SHA)
            self.assertEqual(P.open_pins_pr(hub.api, "v0.8.0", SHA, A_SHA), "opened #1", fail)
            self.assertIn('BUNDLE_VERSION = "v0.8.0"', hub.files["release-pins/v0.8.0"])

    def test_a_branch_with_other_changes_is_refused(self):
        hub = Hub()
        hub.files["release-pins/v0.8.0"] = EMPTY
        hub.other = ["deploy/oneclick/worker.mjs"]
        with self.assertRaisesRegex(P.Stop, "BRANCH_HAS_OTHER_CHANGES"):
            P.open_pins_pr(hub.api, "v0.8.0", SHA, A_SHA)
        self.assertEqual(hub.writes(), [])

    def test_the_same_or_an_older_release_writes_nothing(self):
        for tag in ("v0.8.0", "v0.7.9"):
            hub = Hub(AT_080)
            self.assertIn("not newer", P.open_pins_pr(hub.api, tag, SHA, A_SHA))
            self.assertEqual(hub.writes(), [])

    def test_a_bad_value_is_refused_before_any_call(self):
        for args in (("v0.8", SHA, A_SHA), ('v0.8.0"\nx = "', SHA, A_SHA), ("v0.8.0", SHA[:-1], A_SHA), ("v0.8.0", SHA, A_SHA.upper()), ("v0.8.0\n", SHA, A_SHA)):
            hub = Hub()
            with self.assertRaisesRegex(P.Stop, "INPUT_BAD"):
                P.open_pins_pr(hub.api, *args)
            self.assertEqual(hub.calls, [], args)
            with redirect_stdout(StringIO()):
                self.assertEqual(P.main(dict(zip(("TAG", "PIN_MANIFEST", "PIN_A_MANIFEST"), args)), hub.api), 1)

    def test_the_body_passes_the_rehearsal_gate(self):
        self.assertEqual(rehearsal_gate.judge(P.body("v0.8.0")), [])
        self.assertNotEqual(rehearsal_gate.judge("no section"), [])

    def test_the_app_token_is_asked_for_contents_and_pull_requests_only(self):
        asked = []

        class Answer:
            def __init__(self, status, data):
                self.status, self.data = status, data

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return json.dumps(self.data).encode()

        def opener(req, timeout=None):
            if req.get_method() == "GET":
                return Answer(200, {"id": 1})
            asked.append(json.loads(req.data)["permissions"])
            return Answer(201, {"token": "t"})

        for perms in (P.PERMS, None):
            with redirect_stdout(StringIO()):
                app_auth.installation_api(1, "pem", P.REPO, opener=opener, sign=lambda pem, msg: b"s", perms=perms)
        self.assertEqual(asked, [{"contents": "write", "pull_requests": "write"}, app_auth.PERMS])
        with self.assertRaisesRegex(ValueError, "APP_PERMS_EMPTY"):
            app_auth.installation_api(1, "pem", P.REPO, opener=opener, sign=lambda pem, msg: b"s", perms={})
        self.assertEqual(len(asked), 2)


WF = os.path.join(ROOT, ".github", "workflows", "oneclick-pins.yml")
SHA_USE = re.compile(r"^\s*(?:-\s*)?uses:\s*[\w.-]+/[\w./-]+@[0-9a-f]{40}(\s+#.*)?\s*$")


def check(text):
    out = []
    on = text.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
    if re.findall(r"^  (\S+):", on, re.M) != ["workflow_dispatch"]:
        out.append("trigger")
    if "\npermissions: {}\n" not in text:
        out.append("top permissions")
    jobs = dict(zip(*[iter(re.split(r"^  ([A-Za-z0-9_-]+):\n", text.split("\njobs:\n", 1)[1], flags=re.M)[1:])] * 2))
    if sorted(jobs) != ["check", "pull-request"]:
        return out + ["jobs"]
    want = {"check": {"contents: read", "attestations: read"}, "pull-request": {"contents: read"}}
    for name, block in jobs.items():
        perms = re.search(r"^    permissions:\n((?:      .*\n)+)", block, re.M)
        if not perms or {x.strip() for x in perms.group(1).splitlines()} != want[name]:
            out.append("permissions " + name)
        if not re.search(r"^    timeout-minutes: \d+$", block, re.M):
            out.append("timeout " + name)
    if "secrets." in jobs["check"] or "environment:" in jobs["check"]:
        out.append("the check job holds a secret")
    if "    environment: conformance-pr\n" not in jobs["pull-request"] or re.findall(r"secrets\.(\w+)", text) != ["GH_APP_PRIVATE_KEY"]:
        out.append("environment or secret")
    if "vars." in text:
        out.append("vars")
    lines = text.split("\n")
    for i, ln in enumerate(lines):
        if re.match(r"^\s*(-\s*)?uses:", ln) and not SHA_USE.match(ln):
            out.append("unpinned action")
        if "actions/checkout@" in ln and "persist-credentials: false" not in "\n".join(lines[i:i + 3]):
            out.append("persisted credentials")
        m = re.match(r"^(\s*)(?:-\s*)?run:\s*(.*)$", ln)
        if m:
            run = [m.group(2)]
            for nxt in lines[i + 1:]:
                if nxt.strip() and len(nxt) - len(nxt.lstrip()) <= len(m.group(1)):
                    break
                run.append(nxt)
            run = "\n".join(run)
            if "${{" in run:
                out.append("expression in a run block")
            if re.search(r"gh pr (merge|review)|--auto\b|git push", run):
                out.append("merge, review or push")
    return out


class Workflow(unittest.TestCase):
    def setUp(self):
        with open(WF) as f:
            self.text = f.read()

    def test_the_workflow_is_clean(self):
        self.assertEqual(check(self.text), [])

    def test_each_rule_goes_red(self):
        for old, new, want in (
            ("  workflow_dispatch:\n", "  push:\n  workflow_dispatch:\n", "trigger"),
            ("\npermissions: {}\n", "\npermissions: write-all\n", "top permissions"),
            ("      attestations: read\n", "      contents: write\n", "permissions check"),
            ("    timeout-minutes: 10\n    environment", "    environment", "timeout pull-request"),
            ("    outputs:\n", "    environment: conformance-pr\n    outputs:\n", "the check job holds a secret"),
            ("    environment: conformance-pr\n", "    environment: conformance\n", "environment or secret"),
            ("@11d5960a326750d5838078e36cf38b85af677262", "@v4", "unpinned action"),
            ("          persist-credentials: false\n", "          persist-credentials: true\n", "persisted credentials"),
            ('plan "$RUNNER_TEMP/pins" "$TAG"', 'plan "$RUNNER_TEMP/pins" "${{ inputs.tag }}"', "expression in a run block"),
            ("run: python3 -I deploy/release/oneclick_pins_pr.py", "run: gh pr merge --auto 1", "merge, review or push"),
        ):
            self.assertIn(old, self.text)
            self.assertIn(want, check(self.text.replace(old, new, 1)), want)

    def test_the_release_workflow_dispatches_it_on_main_with_the_job_token_only(self):
        with open(os.path.join(ROOT, ".github", "workflows", "release-bundle.yml")) as f:
            job = f.read().split("\n  pins:\n", 1)[1]
        self.assertIn("    needs: publish\n", job)
        self.assertIn("    permissions:\n      actions: write\n    steps:\n", job)
        self.assertIn('workflows/oneclick-pins.yml/dispatches" -f ref=main -f "inputs[tag]=$TAG"', job)
        self.assertNotIn("secrets.", job)
        self.assertNotIn("${{", job.split("run: |", 1)[1])


if __name__ == "__main__":
    unittest.main(verbosity=1)

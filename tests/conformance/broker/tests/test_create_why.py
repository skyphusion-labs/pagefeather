"""Offline checks for the public create refusal codes."""
import ast
import contextlib
import hashlib
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from _h import b
sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "tools" / "box"))
import box


BOX_SOURCE = Path(__file__).resolve().parents[4] / "tools" / "box" / "box.py"
BOX_TREE = ast.parse(BOX_SOURCE.read_text())
BOX_STRINGS = {node.value for node in ast.walk(BOX_TREE)
               if isinstance(node, ast.Constant) and isinstance(node.value, str)}
INSTANCE_HTTP = "instance create: HTTP %s, reason other, outcome clean: no instance has the label and the firewall is deleted"
FAKE_TOKEN = "fixture_" + "Zx" * 20
FAKE_HOST = "fixture." + "invalid"
TRACEBACK = "Traceback (most recent call last):\n"


class CreateWhy(unittest.TestCase):
    def test_box_messages(self):
        ipv6 = "the box %s an IPv6 address (%s); it is destroyed (ok=%s) and the run stops"
        cases = (
            (1, "plan-not-offered", "plan %s is not offered in %s now (GET /plans: %s); read /regions/%s/availability before concluding why", ("fixture-plan", "region", 200, "region")),
            (1, "firewall-http-503", "firewall create: HTTP %s", (503,)),
            (1, "sentinel-readback", "the sentinel rule did not read back; the firewall is deleted and no box was made", ()),
            (1, "ipv6-present", ipv6, ("has", "v6_main_ip set", True)),
            (1, "ipv6-no-readback", ipv6, ("did not report", "no read-back", False)),
            (2, "prebox", 'pre-box check refused the create: %s. Nothing was created. (A bypass is --no-prebox "<reason>": logged, never silent.)', ("fixture reason",)),
            (3, "r2-key-not-active", "the R2 key is not active: HEAD %s/keyprobe still reads %s after the wait (it must read 404): nothing was created, the run name is unused", ("box/fixture", 403)),
            (3, "run-name-used", "run name %s was used before (markers present or unreadable: %s): pick a new name, nothing was created", ("fixture", "started")),
            (2, "ids-exists", "run %s already has an ids.json in %s: refused (a second create would lose the first box's ids and reuse its urls)", ("fixture", "/fixture")),
            (3, "r2-results-write", "R2 results key could not pass the write check (%s). No Vultr resources were created.", (FAKE_HOST,)),
            (1, "startup-unreadable", "startup marker unreadable after %d seconds: destroying %s", (600, "fixture")),
            (1, "startup-unreadable", "teardown was not confirmed. Run box.py destroy %s and check both IDs.", ("fixture",)),
            (2, "bad-input", "run must be letters, digits and dashes", ()),
            (2, "bad-input", "run name %s does not contain %s (BOX_RUN_MUST_CONTAIN): refused", ("fixture", "tag")),
            (2, "bad-input", '--no-prebox needs a reason: --no-prebox "<why>": refused, nothing created', ()),
            (2, "bad-input", "BOX_R2_KEY_WAIT_S must be from 0 to 600 seconds: refused, nothing created", ()),
            (2, "bad-input", "--creds-late needs --untrusted <file>", ()),
            (2, "bad-input", "--creds2 needs --creds-late (the second release comes after build-done and creds-read)", ()),
            (2, "bad-input", "BOX_STARTED_WAIT_S must be from 0 to 3600 seconds: refused, nothing created", ()),
            (2, "bad-input", "BOX_BUILD_TIMEOUT_S must be from 60 to 21600 seconds: refused, nothing created", ()),
            (2, "bad-input", "BOX_JOB_TIMEOUT_S is not a whole number of seconds, 60 or more: refused, nothing created", ()),
            (2, "bad-input", "the creds2 url life is %d s, past the 12 h cap (%d s): lower BOX_BUILD_TIMEOUT_S or BOX_JOB_TIMEOUT_S; refused, nothing created", (50000, 43200)),
            (2, "bad-input", "BOX_OUTPUTS token %r is not a plain file name ([A-Za-z0-9._-]+, no .., at most one trailing ?): refused, nothing created", ("out.tgz??",)),
            (2, "bad-input", "the job script names out.tgz, so BOX_OUTPUTS must list out.tgz as a REQUIRED output (no trailing ?): refused, nothing created", ()),
            (2, "bad-input", "out.tgz is the required output of the conformance job and cannot be optional (out.tgz?): refused, nothing created", ()),
        )
        for i, (rc, code, fmt, args) in enumerate(cases):
            with self.subTest(case=i, code=code):
                self.assertTrue(fmt in BOX_STRINGS, "box.py message changed")
                self.assertTrue(b.create_why(rc, fmt % args) == code, "wrong create code")

    def test_refused_create_lines(self):
        """The real lines of box.refused_create, one per outcome, and the real retry line."""
        self.assertEqual(sorted(b.REFUSAL_WORD.strip("()").split("|")), sorted(box.REFUSAL_WORDS))
        mine = [{"id": "i1", "label": "pfbox-t", "firewall_group_id": "fw9"}]
        other = [{"id": "i7", "label": "pfbox-t", "firewall_group_id": "fw-other"}]
        cases = (
            ("", None, [], 204), ("-list-unreadable", None, None, 204), ("-firewall-kept", None, [], 500),
            ("-instance-destroyed", mine, [], 204), ("-instance-kept", other, [], 204),
        )
        for word in box.REFUSAL_WORDS:
            for tail, found, after, fw_delete in cases:
                if found is None:
                    found = after
                api = Mock()
                api.call.side_effect = lambda method, path, body=None: (200, {"instances": after or []}) if method == "GET" else (fw_delete, {})
                line = box.refused_create(api, "pfbox-t", "fw9", 400, word, found, 0)
                self.assertEqual(b.create_why(1, "a line before\n" + line), "instance-http-400-" + word + tail, line)

    def test_unknown_outcome_line(self):
        """A status that is not a definite refusal and an empty list: the word the broker shows is `unknown`."""
        line = box.refused_create(Mock(), "pfbox-t", "fw9", 503, "other", [], 0)
        self.assertEqual(b.create_why(1, line), "instance-http-503-other-unknown", line)

    def test_the_sweep_finds_the_firewall_group_of_a_create(self):
        """A group that box.py keeps wears the description that the Vultr sweep of this lane reads (box.create posts it; the fake keeps it)."""
        posted = {}

        class Api:
            def call(self, method, path, body=None):
                if method == "POST" and path == "/firewalls":
                    posted["description"] = body["description"]
                    return 201, {"firewall_group": {"id": "fw9"}}
                if path.startswith("/plans"):
                    return 200, {"plans": [{"id": "p", "locations": ["lax"]}]}
                if path.endswith("/rules"):
                    return 200, {"firewall_rules": [{}]}
                if method == "POST":
                    return 503, {}
                return 200, {"instances": []}

        with self.assertRaises(SystemExit) as stop, contextlib.redirect_stderr(io.StringIO()):
            box.create(Api(), "pfbox-cq7k2mp-b02", "", "lax", "p", retry_pause_s=0, reread_pause_s=0)
        self.assertIn("outcome unknown", str(stop.exception))
        rows = {"/instances": [], "/firewalls": [{"id": "fw9", "description": posted["description"]}]}
        with patch.object(b, "PREFIX", "cq7k2m"), patch.object(b, "vultr_list", side_effect=lambda path, key: rows[path]):
            seen = b.vultr_sweep("cq7k2mp-b02", delete=False)
        self.assertEqual(seen["left"], ["firewall pfbox-cq7k2mp-b02 sentinel"])

    def test_create_box_logs_the_first_refusal_of_a_retried_create(self):
        stem, body = "cq7k2mp-b02", b"echo fixture\n"
        out = "instance create refused: HTTP 400, reason invalid-plan; no instance has the label, one retry\ncreated fixture"
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "jobs").mkdir()
            with patch.object(b, "S", root), patch.object(b, "_stem_of_lane"), patch.object(b, "refuse_if_halted"), \
                 patch.object(b, "verify_job", return_value=body), patch.object(b, "box", return_value=(0, out)), patch.object(b, "log") as log:
                result = b.create_box(stem, body)
        self.assertEqual((result["why"], result.get("retried")), (None, "instance-http-400-invalid-plan"))
        self.assertEqual(log.call_args_list[-1], ((stem, "create refused once and retried:", "instance-http-400-invalid-plan"), {}))

    def test_usage(self):
        self.assertEqual(b.create_why(2, ast.get_docstring(BOX_TREE, clean=False)), "bad-input")

    def test_timeout_crash_and_unlisted(self):
        message = "a creds value is in the user-data (refused; the creds go only by the presigned GET)"
        self.assertIn(message, BOX_STRINGS)
        self.assertEqual(b.create_why(124, "timeout"), "timeout")
        self.assertEqual(b.create_why(1, TRACEBACK + "SecretInUserData: " + message), "secret-in-user-data")
        self.assertTrue(b.create_why(1, TRACEBACK + "RuntimeError: " + FAKE_TOKEN) == "crash")
        for status in ("42", "4290", "429-" + FAKE_TOKEN, "４２９"):
            self.assertTrue(b.create_why(1, INSTANCE_HTTP % status) == "unlisted")
            self.assertTrue(b.create_why(1, "firewall create: HTTP %s" % status) == "unlisted")
        self.assertTrue(b.create_why(2, FAKE_TOKEN + " " + FAKE_HOST) == "unlisted")
        self.assertEqual(b.create_why(1, "prefix " + INSTANCE_HTTP % 429), "unlisted")

    def test_create_box_returns_code_and_logs_only_rc(self):
        stem, body = "cq7k2mp-b02", b"echo fixture\n"
        out = "note: " + FAKE_TOKEN + " " + FAKE_HOST + "\n" + INSTANCE_HTTP % 429
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "jobs").mkdir()
            with patch.object(b, "S", root), patch.object(b, "_stem_of_lane"), patch.object(b, "refuse_if_halted"), \
                 patch.object(b, "verify_job", return_value=body), patch.object(b, "box", return_value=(1, out)), patch.object(b, "log") as log:
                result = b.create_box(stem, body)
        self.assertTrue(result == {"rc": 1, "job_sha256": hashlib.sha256(body).hexdigest(), "why": "instance-http-429-other"})
        self.assertTrue(log.call_args_list == [((stem, "create rc", 1), {})])


if __name__ == "__main__":
    unittest.main()

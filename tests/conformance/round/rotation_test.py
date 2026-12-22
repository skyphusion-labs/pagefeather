#!/usr/bin/env python3
"""pagefeather#3604: the signed rotation input (round/rotation.py), its wiring into COLLECT (collect_main._plan_inputs) and the rotation guard (round/rotation_guard.py).
Every signature here is made by a throwaway key made in the test with ssh-keygen; the pinned lead key is checked only as a well-formed allowed_signers line.
Run: python3 -I tests/conformance/round/rotation_test.py"""
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import warnings
from contextlib import redirect_stdout
from io import StringIO

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
import rotation as R  # noqa: E402
import rotation_guard as G  # noqa: E402
from kinds import Refused  # noqa: E402

RUN = "run8121d6c69711"
OLD, NEW = "9bbb0f62" + "0" * 24, "e540743e" + "1" * 24
HASH = "ab" * 32
GOOD = {"v": 1, "run_id": RUN, "kind": "tokens", "old_id": OLD, "new_id": NEW, "new_policies_sha256": HASH}
warnings.simplefilter("ignore", ResourceWarning)
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))


def keygen(d, name):
    p = os.path.join(d, name)
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", p], check=True, capture_output=True)
    return p, open(p + ".pub").read().split()[1]


def sign(path, key, ns=R.NAMESPACE):
    try:
        os.unlink(path + ".sig")
    except FileNotFoundError:
        pass
    subprocess.run(["ssh-keygen", "-Y", "sign", "-q", "-f", key, "-n", ns, path], stdin=subprocess.DEVNULL, check=True, capture_output=True)
    return open(path + ".sig", "rb").read()


class Signed(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="pf-rot-test-")
        d = cls.tmp.name
        cls.key, pub = keygen(d, "lead")
        cls.other, _ = keygen(d, "other")
        cls.signers = os.path.join(d, "signers")
        with open(cls.signers, "w") as f:
            f.write('%s namespaces="%s" ssh-ed25519 %s\n' % (R.IDENTITY, R.NAMESPACE, pub))

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def payload(self, obj=GOOD, key=None, ns=R.NAMESPACE, name="r.json"):
        p = os.path.join(self.tmp.name, name)
        data = json.dumps(obj).encode()
        with open(p, "wb") as f:
            f.write(data)
        return data, sign(p, key or self.key, ns)

    def code(self, data, sig, run=RUN):
        try:
            R.open_rotation(run, data, sig, self.signers)
        except Refused as e:
            return e.code
        return None

    def test_a_signed_input_is_read_and_made_canonical(self):
        data, sig = self.payload()
        out = R.open_rotation(RUN, data, sig, self.signers)
        self.assertEqual(json.loads(out), GOOD)
        self.assertEqual(out, json.dumps(GOOD, sort_keys=True, separators=(",", ":")).encode())

    def test_sign_again_uses_the_new_bytes(self):
        data, first = self.payload(name="again.json")
        changed, second = self.payload(dict(GOOD, new_policies_sha256="cd" * 32), name="again.json")
        self.assertNotEqual(data, changed)
        self.assertEqual(self.code(changed, first), "ROTATION_UNSIGNED")
        self.assertIsNone(self.code(changed, second))

    def test_unsigned_is_refused(self):
        data, sig = self.payload()
        for s in (b"", None, b"garbage", sig[:-20]):
            with self.subTest(sig=s):
                self.assertEqual(self.code(data, s), "ROTATION_UNSIGNED")

    def test_a_signature_of_other_bytes_is_refused(self):
        data, sig = self.payload()
        self.assertEqual(self.code(data.replace(b"9bbb", b"9bbc"), sig), "ROTATION_UNSIGNED")

    def test_a_key_outside_the_signers_file_is_refused(self):
        data, sig = self.payload(key=self.other, name="o.json")
        self.assertEqual(self.code(data, sig), "ROTATION_UNSIGNED")

    def test_a_signature_for_another_namespace_is_refused(self):
        data, sig = self.payload(ns="git", name="g.json")
        self.assertEqual(self.code(data, sig), "ROTATION_UNSIGNED")

    def test_an_unsigned_file_is_never_parsed_even_when_malformed(self):
        self.assertEqual(self.code(b"{not json", b""), "ROTATION_UNSIGNED")

    def test_a_missing_signers_file_refuses(self):
        data, sig = self.payload()
        with self.assertRaises(Refused) as c:
            R.open_rotation(RUN, data, sig, os.path.join(self.tmp.name, "nope"))
        self.assertEqual(c.exception.code, "ROTATION_UNSIGNED")

    def test_a_signed_but_malformed_input_is_refused_bad(self):
        for i, obj in enumerate((dict(GOOD, kind="kv"), dict(GOOD, extra=1), dict(GOOD, old_id=NEW), dict(GOOD, old_id="XYZ"), dict(GOOD, new_id=NEW.upper()), dict(GOOD, v=2), dict(GOOD, v=True), dict(GOOD, new_policies_sha256="x"), dict(GOOD, new_policies_sha256=HASH.upper()), dict(GOOD, new_policies_sha256=5),
                                 {"v": 1}, [GOOD], "x", 7)):
            with self.subTest(obj=obj):
                data, sig = self.payload(obj, name="m%d.json" % i)
                self.assertEqual(self.code(data, sig), "ROTATION_BAD")

    def test_a_float_version_and_a_repeated_key_are_refused(self):
        raw = json.dumps(GOOD)
        for i, text in enumerate((raw.replace('"v": 1', '"v": 1.0'), raw.replace('"kind": "tokens"', '"kind": "scripts", "kind": "tokens"'), raw.replace('"v": 1', '"v": 1, "v": 1'))):
            with self.subTest(text=text):
                p = os.path.join(self.tmp.name, "d%d.json" % i)
                open(p, "w").write(text)
                self.assertEqual(self.code(text.encode(), sign(p, self.key)), "ROTATION_BAD")

    def test_the_hash_helper_prints_the_policy_hash_the_broker_compares(self):
        pol = [{"effect": "allow", "resources": {"x": "*"}, "permission_groups": [{"id": "g"}]}]
        listing = {"result": [{"id": NEW, "name": "n", "policies": pol}, {"id": OLD, "name": "o", "policies": "bad"}]}
        import broker
        self.assertEqual(R.policy_hash_of(listing, NEW), broker.pol_hash(pol))
        self.assertIsNone(R.policy_hash_of(listing, OLD)); self.assertIsNone(R.policy_hash_of(listing, "f" * 32)); self.assertIsNone(R.policy_hash_of({}, NEW))
        r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "rotation.py"), "hash", NEW], input=json.dumps(listing), capture_output=True, text=True)
        self.assertEqual((r.returncode, r.stdout.strip()), (0, broker.pol_hash(pol)))
        r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "rotation.py"), "hash", "f" * 32], input=json.dumps(listing), capture_output=True, text=True)
        self.assertEqual((r.returncode, r.stdout.strip()), (1, "ROTATION_HASH_NOT_FOUND"))

    def test_a_signed_input_for_another_run_is_refused(self):
        data, sig = self.payload(dict(GOOD, run_id="run000000000000"), name="x.json")
        self.assertEqual(self.code(data, sig), "ROTATION_RUN")
        data, sig = self.payload()
        self.assertEqual(self.code(data, sig, run="run000000000000"), "ROTATION_RUN")

    def test_an_oversized_input_is_refused_before_the_signature_is_checked(self):
        self.assertEqual(self.code(b" " * 2000, b"x"), "ROTATION_BAD")

    def test_read_for_run_reads_the_pair_from_the_directory(self):
        d = os.path.join(self.tmp.name, "dir"); os.makedirs(d, exist_ok=True)
        self.assertEqual(R.read_for_run(RUN, d, self.signers), (None, None))   # no file: no input, no refusal
        data, sig = self.payload()
        open(os.path.join(d, RUN + ".json"), "wb").write(data)
        self.assertEqual(R.read_for_run(RUN, d, self.signers), (None, "ROTATION_UNSIGNED"))   # a file with no signature
        open(os.path.join(d, RUN + ".json.sig"), "wb").write(sig)
        out, why = R.read_for_run(RUN, d, self.signers)
        self.assertEqual((json.loads(out), why), (GOOD, None))
        self.assertEqual(R.read_for_run("../x", d, self.signers), (None, None))

    def test_the_pinned_signers_file_is_one_well_formed_lead_line(self):
        lines = [x for x in open(R.SIGNERS).read().splitlines() if x.strip()]
        self.assertEqual(len(lines), 1)
        self.assertRegex(lines[0], r'^mackaye@skyphusion\.org namespaces="pf-conformance-rotation" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]+$')
        self.assertEqual(R.IDENTITY, "mackaye@skyphusion.org")

    def test_the_committed_rotations_directory_holds_only_signed_pairs_and_the_readme(self):
        names = os.listdir(R.DIR)
        for n in names:
            self.assertTrue(n == "README.md" or re.fullmatch(r"run[0-9a-f]{12}\.json(\.sig)?", n), n)


class PlanInputs(Signed):
    """collect_main._plan_inputs hands the broker rotation.json only for a verified pair, and a refusal is a fixed-word line, never a stop."""

    class Store:
        key = b"k"

        class r2:
            @staticmethod
            def get(k):
                return 200, b"sealed"

    def setUp(self):
        import collect_main as M
        import rundoc
        self.M, self.rundoc = M, rundoc
        self._saved = (R.DIR, R.SIGNERS, rundoc.open_baseline)
        rundoc.open_baseline = lambda run_id, raw, key: {"tokens": {"ids": []}}
        self.d = os.path.join(self.tmp.name, "plan"); os.makedirs(self.d, exist_ok=True)
        R.DIR, R.SIGNERS = self.d, self.signers

    def tearDown(self):
        R.DIR, R.SIGNERS, self.rundoc.open_baseline = self._saved
        for n in os.listdir(self.d):
            os.remove(os.path.join(self.d, n))

    def plan(self):
        buf = StringIO()
        with redirect_stdout(buf):
            out = self.M._plan_inputs(self.Store, {"run_id": RUN})
        return out, buf.getvalue()

    def test_no_file_is_no_input_and_no_line(self):
        out, log = self.plan()
        self.assertNotIn("rotation.json", out); self.assertEqual(log, "")

    def test_a_signed_pair_becomes_the_plan_input(self):
        data, sig = self.payload()
        open(os.path.join(self.d, RUN + ".json"), "wb").write(data); open(os.path.join(self.d, RUN + ".json.sig"), "wb").write(sig)
        out, log = self.plan()
        self.assertEqual(json.loads(out["rotation.json"]), GOOD)
        self.assertEqual(log.strip(), "COLLECT rotation input signed and read for this run")

    def test_an_unsigned_or_tampered_file_is_ignored_with_a_fixed_code_never_a_stop(self):
        data, sig = self.payload()
        open(os.path.join(self.d, RUN + ".json"), "wb").write(data)
        out, log = self.plan()   # no signature
        self.assertNotIn("rotation.json", out); self.assertEqual(log.strip(), "COLLECT rotation input refused ROTATION_UNSIGNED")
        open(os.path.join(self.d, RUN + ".json.sig"), "wb").write(sig)
        open(os.path.join(self.d, RUN + ".json"), "wb").write(data.replace(b"e540743e", b"e540743f"))
        out, log = self.plan()
        self.assertNotIn("rotation.json", out); self.assertEqual(log.strip(), "COLLECT rotation input refused ROTATION_UNSIGNED")
        self.assertNotIn(NEW, log)


class Guard(unittest.TestCase):
    def v(self, code, body):
        def http(url, token):
            self.assertIn("prefix=run%2FLOCK", url); self.assertEqual(token, "t")
            return code, (body if isinstance(body, bytes) else json.dumps(body).encode())
        return G.verdict("acct", "bkt", "t", http)

    def test_free_only_for_a_whole_200_without_the_exact_lock_key(self):
        self.assertEqual(self.v(200, {"success": True, "result": []}), "FREE")
        for code in (206, 403, 500, 0):   # a non-200 is never read, whatever the body says
            self.assertEqual(self.v(code, {"success": True, "result": []}), "UNREADABLE", code)
        self.assertEqual(self.v(200, {"success": True, "result": [{"key": "run/LOCKED"}, {"key": "run/LOCK/x"}], "result_info": {"is_truncated": False}}), "FREE")

    def test_a_lock_key_holds(self):
        self.assertEqual(self.v(200, {"success": True, "result": [{"key": "run/LOCK"}]}), "LOCK_HELD")

    def test_every_unreadable_answer_is_unreadable_never_free(self):
        for code, body in ((403, {}), (500, {}), (0, {}), (200, b"not json"), (200, {"success": False, "result": []}), (200, {"success": True}), (200, {"success": True, "result": "x"}),
                           (200, {"success": True, "result": [{"nokey": 1}]}), (200, {"success": True, "result": [], "result_info": {"is_truncated": True, "cursor": "c"}}), (200, [])):
            with self.subTest(code=code, body=body):
                self.assertEqual(self.v(code, body), "UNREADABLE")
        self.assertEqual(G.verdict("acct", "bkt", "", lambda u, t: (200, b"{}")), "UNREADABLE")

    def run_main(self, verdict_code, body, env):
        out = []
        rc = G.main(environ=env, http=lambda u, t: (verdict_code, json.dumps(body).encode()), out=out.append)
        return rc, out

    def test_exit_codes_and_the_output_holds_no_secret(self):
        env = {"ROUND_READ_TOKEN": "SECRETVALUE"}
        rc, out = self.run_main(200, {"success": True, "result": []}, env); self.assertEqual(rc, 0)
        rc, out = self.run_main(200, {"success": True, "result": [{"key": "run/LOCK"}]}, env)
        self.assertEqual((rc, out), (3, ["ROTATION_REFUSED_LOCK_HELD"]))
        rc, out = self.run_main(403, {}, env); self.assertEqual((rc, out), (4, ["ROTATION_REFUSED_UNREADABLE"]))
        rc, out = self.run_main(200, {"success": True, "result": []}, {}); self.assertEqual((rc, out), (4, ["ROTATION_REFUSED_UNREADABLE"]))   # no token is unreadable, not free
        self.assertNotIn("SECRETVALUE", json.dumps(out))

    def test_the_real_cli_refuses_with_no_token_and_no_network(self):
        r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "rotation_guard.py")], capture_output=True, text=True, env={"PATH": os.environ.get("PATH", "")})
        self.assertEqual((r.returncode, r.stdout.strip()), (4, "ROTATION_REFUSED_UNREADABLE"))

    def test_the_account_and_bucket_are_the_repo_constants(self):
        import config
        self.assertIn("results_account", config.CONSTANTS); self.assertIn("results_bucket", config.CONSTANTS)


class Runbook(unittest.TestCase):
    """The guard lives in the rotation runbook; a runbook that stops naming it fails this test."""

    def test_the_runbook_names_the_guard_and_the_release_input(self):
        t = open(os.path.join(ROOT, "docs", "runbooks", "conformance.md")).read()
        for needle in ("Rotating a resident conformance token", "tests/conformance/round/rotation_guard.py", "ROTATION_REFUSED_LOCK_HELD", "rotations/<run_id>.json",
                       "pf-conformance-rotation"):
            self.assertIn(needle, t)
        self.assertRegex(t, r"rotation_guard\.py\s*&&")


if __name__ == "__main__":
    unittest.main()

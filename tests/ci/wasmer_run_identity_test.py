"""Offline Wasmer run identity controls. No provider or CLI process is started."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("wasmer_matrix", Path(__file__).resolve().parents[1] / "live/cli_matrix.py")
cm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cm)


class WasmerIdentity(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.site = "ls1220-wa"
        self.a = str(self.root / "a" / self.site)
        self.b = str(self.root / "b" / self.site)
        self.run = cm.Run("unused", cm.Scrubber(), set(), "test", {}, {"scratch_root": str(self.root)})
        self.case = {"id": "a", "site": self.site}

    def parsed(self, verb, path):
        return cm.classify(["wasmer", verb, path])

    def test_second_add_cannot_replace_identity(self):
        self.run.note_add(self.case, self.parsed("add", self.a))
        with self.assertRaises(cm.CaseRefused):
            self.run.check_wasmer_identity(self.case, self.parsed("add", self.b))
        self.run.check_wasmer_identity(self.case, self.parsed("rollback", self.a))
        with self.assertRaises(cm.CaseRefused):
            self.run.check_wasmer_identity(self.case, self.parsed("check", self.b))

    def test_prepared_candidate_does_not_replace_deployed_identity(self):
        self.run.note_add(self.case, self.parsed("add", self.a))
        candidate = self.parsed("add", self.b)
        # The separate prepare-only change enables this flag in the grammar.
        candidate.flags["--prepare-only"] = [True]
        self.run.check_wasmer_identity(self.case, candidate)
        self.assertEqual(self.run.rundirs[self.site], self.a)

    def test_site_form_requires_explicit_state(self):
        p = cm.classify(["site", "add", self.site, "--edge", "wasmer"])
        with self.assertRaises(cm.CaseRefused):
            self.run.check_wasmer_identity(self.case, p)

    def test_conflicting_record_is_a_usage_refusal(self):
        record = self.root / "record.jsonl"
        record.write_text("".join(json.dumps({"site": self.site, "kind": "add", "status": "pass",
                                               "wasmer_run_dir": rd}) + "\n" for rd in (self.a, self.b)))
        with (patch.object(cm, "load_cases", return_value=({}, [], {})), patch.object(cm, "check_accounts"),
              patch.object(cm, "validate_header", return_value={}), patch.object(cm, "validate_cases"),
              patch.object(cm, "pack_sha", side_effect=AssertionError("must refuse before npm")),
              patch.object(cm, "eprint") as error):
            self.assertEqual(cm.main(["run", "--cases", "unused", "--vantage", "offline", "--record",
                                      str(record), "--out", str(self.root / "out")]), 2)
            self.assertIn("record", error.call_args.args[0])

    def test_candidate_and_refused_probe_do_not_replace_identity(self):
        record = self.root / "record.jsonl"
        base = {"kind": "add", "site": self.site, "wasmer_run_dir": self.b}
        rows = [dict(base, prepared_only=True, status=status) for status in ("started", "pass")]
        rows.extend([dict(base, expect_exit=2, status="started"), dict(base, expect_exit=2, status="pass", exit=2)])
        record.write_text("".join(json.dumps(row) + "\n" for row in rows))
        self.assertEqual(cm.record_wasmer_dirs(record), {})
        with record.open("a") as f:
            f.write(json.dumps(dict(base, status="pass", wasmer_run_dir=self.a)) + "\n")
        self.assertEqual(cm.record_wasmer_dirs(record), {self.site: self.a})

    def test_probe_identity_waits_for_actual_exit(self):
        self.run.header["wasmer_owner"] = "own"
        argv = ["pagefeather", "wasmer", "add", self.a, "--owner", "own", "--name", self.site,
                "--admin-email", "a@example.invalid", "--managed-mysql"]
        case = dict(self.case, argv=argv, _p=cm.classify(argv[1:]), json=False, expect_exit=2, refusal_probe=True)
        for rc in (2, 0):
            emitted = []
            with patch.object(self.run, "execute", return_value=(rc, "", "", 0, None)), patch.object(cm, "write_log"):
                row = cm.run_case(case, self.run, None, "test", str(self.root), emitted.append)
            self.assertNotIn("wasmer_run_dir", emitted[0])
            self.assertEqual(row.get("wasmer_run_dir"), self.a if rc == 0 else None)

    def test_record_restores_identity_and_refuses_missing(self):
        record = self.root / "record.jsonl"
        record.write_text(json.dumps({"kind": "add", "status": "started", "site": self.site,
                                      "wasmer_run_dir": self.a}) + "\n")
        self.assertEqual(cm.record_wasmer_dirs(str(record)), {self.site: self.a})
        record.write_text(json.dumps({"kind": "add", "status": "started", "site": self.site}) + "\n")
        self.assertEqual(cm.record_wasmer_dirs(str(record)), {})


def run_tests():
    return unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(WasmerIdentity)).wasSuccessful()


if __name__ == "__main__":
    raise SystemExit(0 if run_tests() else 1)

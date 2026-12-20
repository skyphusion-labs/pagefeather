"""Offline Wasmer run identity controls. No provider or CLI process is started."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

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

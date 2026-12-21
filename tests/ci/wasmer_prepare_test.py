"""Offline prepare-only controls for the Wasmer matrix."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("wasmer_prepare_matrix", Path(__file__).resolve().parents[1] / "live/cli_matrix.py")
cm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cm)


class WasmerPrepare(unittest.TestCase):
    def test_flag_scope(self):
        p = cm.classify(["site", "add", "ls1220-wa", "--edge", "wasmer", "--prepare-only"])
        self.assertEqual(p.kind, cm.ADD)
        for verb in ("rollback", "check"):
            with self.assertRaises(cm.ParseError):
                cm.classify(["site", verb, "ls1220-wa", "--edge", "wasmer", "--prepare-only"])
        with self.assertRaises(cm.ParseError):
            cm.classify(["site", "add", "ls1220-wa", "--edge", "cloudflare", "--prepare-only"])

    def test_candidate_requires_named_directory(self):
        site = "ls1220-wa"
        header = {"wasmer_owner": "own"}
        p = cm.classify(["site", "add", site, "--edge", "wasmer", "--owner", "own", "--name", site,
                         "--prepare-only"])
        with self.assertRaises(cm.CaseRefused):
            cm.check_write({"id": "prep", "site": site}, p, [], header)

    def test_prepare_does_not_authorize_remove(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            site = "ls1220-wa"
            argv = ["pagefeather", "wasmer", "add", str(root / site), "--owner", "own", "--name", site,
                    "--admin-email", "a@example.invalid", "--managed-mysql", "--prepare-only"]
            case = {"id": "prep", "site": site, "argv": argv, "_p": cm.classify(argv[1:]), "json": False}
            run = cm.Run("unused", cm.Scrubber(), set(), "test", {}, {"scratch_root": str(root), "wasmer_owner": "own"})
            emitted = []
            with patch.object(run, "execute", return_value=(0, "", "", 0, None)), patch.object(cm, "write_log"):
                row = cm.run_case(case, run, None, "test", str(root), emitted.append)
            self.assertEqual(row["status"], "pass")
            self.assertNotIn(site, run.added)
            self.assertFalse(run.databases)
            record = root / "record.jsonl"
            record.write_text(json.dumps(emitted[0]) + "\n")
            self.assertEqual(cm.load_record(str(record)), set())


def run_tests():
    return unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(WasmerPrepare)).wasSuccessful()


if __name__ == "__main__":
    raise SystemExit(0 if run_tests() else 1)

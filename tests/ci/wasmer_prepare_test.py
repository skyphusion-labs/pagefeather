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


class WasmerStage(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.site = "ls1220-w2"
        self.path = self.root / self.site
        self.header = {"scratch_root": str(self.root), "wasmer_owner": "own"}
        self.run_state = cm.Run("unused", cm.Scrubber(), set(), "test", {}, self.header)
        self.rows = []
        self.argv = {
            "prepare": ["site", "add", self.site, "--edge", "wasmer", "--state", str(self.path),
                        "--owner", "own", "--name", self.site, "--admin-email", "a@example.invalid",
                        "--db", "mysql", "--create", "wasmer", "--prepare-only"],
            "stage": ["wasmer", "resume", str(self.path), "--stage-only"],
            "restore": ["site", "restore", self.site, "--edge", "wasmer", "--state", str(self.path),
                        "--from", str(self.root / "backup.tar.gz"), "--from-origin", "https://example.invalid"],
            "resume": ["wasmer", "resume", str(self.path)],
            "remove": ["wasmer", "remove", str(self.path), "--keep-data", "--confirm", "own/" + self.site],
            "check": ["site", "check", self.site, "--edge", "wasmer", "--state", str(self.path)],
            "rollback": ["wasmer", "rollback", str(self.path)],
        }

    def step(self, action, *, refused=False, code=0, **options):
        added_before = self.run_state.added.copy()
        args = self.argv[action]
        case = dict(id=f"{action}-{len(self.rows)}", site=self.site, argv=["pagefeather"] + args,
                    _p=cm.classify(args), json=False, **options)

        def child(*unused):
            if action == "prepare":
                self.path.mkdir(exist_ok=True)
            return code, "", "", 0, None

        with patch.object(cm, "run_child", side_effect=child) as stub:
            row = cm.run_case(case, self.run_state, None, "test", str(self.root), self.rows.append)
        self.rows.append(row)
        if refused:
            stub.assert_not_called()
            self.assertEqual(row["error_kind"], "refused")
        else:
            self.assertEqual(stub.call_count, 1, row.get("error_message"))
            if "readback" in options:
                self.assertEqual(row["status"], "fail")
                self.assertEqual(row["readback"], "fail")
                self.assertIn("no Wasmer add records", row["readback_error"])
            else:
                self.assertEqual(row["status"], "pass")
        self.assertEqual(self.run_state.added, added_before)
        self.assertNotIn(self.site, self.run_state.rundirs)
        self.assertFalse(self.run_state.databases)

    def test_fresh_restore_in_order_only(self):
        self.step("prepare")
        self.step("restore", refused=True)
        self.step("resume", refused=True)
        self.step("remove", refused=True)
        self.step("stage")
        self.step("stage", refused=True)
        self.step("rollback", refused=True)
        self.step("remove", refused=True)
        self.step("resume", refused=True)
        self.step("restore")
        self.step("restore", refused=True)
        self.step("resume")
        self.step("check")
        self.step("resume", refused=True)
        self.step("remove", refused=True)
        record = self.root / "record.jsonl"
        record.write_text("".join(json.dumps(row) + "\n" for row in self.rows))
        self.assertEqual(cm.load_record(str(record)), set())
        self.assertEqual(cm.record_wasmer_dirs(str(record)), {})
        self.assertEqual(cm.record_databases(str(record)), set())

    def test_probe_preparation_cannot_stage_even_on_success(self):
        self.step("prepare", refusal_probe=True)
        self.step("stage", refused=True)

    def test_probe_cannot_spend_stage_permission(self):
        self.step("prepare")
        self.step("stage", refusal_probe=True, expect_exit=2, refused=True)
        self.step("stage")

    def test_recorded_site_cannot_gain_staging_permission(self):
        # A record can list a site without a Wasmer run directory.
        self.run_state.added.add(self.site)
        self.step("prepare")
        self.step("stage", refused=True)

    def test_second_prepare_revokes_first_even_if_it_fails(self):
        self.step("prepare")
        self.step("prepare", code=1, expect_exit=1)
        self.step("stage", refused=True)

    def test_attached_check_stops_stage_after_dispatch(self):
        self.step("prepare")
        self.step("stage", readback=["pagefeather"] + self.argv["check"])
        self.step("restore", refused=True)

    def test_failed_preparation(self):
        self.step("prepare", code=1, expect_exit=1)
        self.step("stage", refused=True)

    def test_failed_stage(self):
        self.step("prepare")
        self.step("stage", code=1, expect_exit=1)
        self.step("restore", refused=True)
        self.step("stage", refused=True)

    def test_failed_restore(self):
        self.step("prepare")
        self.step("stage")
        self.step("restore", code=1, expect_exit=1)
        self.step("resume", refused=True)

    def test_changed_directory(self):
        self.step("prepare")
        self.argv["stage"][2] = str(self.root / "other" / self.site)
        self.step("stage", refused=True)
        self.argv["stage"][2] = str(self.path)
        self.path.rename(self.root / "old")
        self.path.mkdir()
        self.step("stage", refused=True)

    def test_existing_directory(self):
        self.path.mkdir()
        self.step("prepare")
        self.step("stage", refused=True)


def run_tests():
    suite = unittest.TestSuite(unittest.defaultTestLoader.loadTestsFromTestCase(cls) for cls in (WasmerPrepare, WasmerStage))
    return unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful()


if __name__ == "__main__":
    raise SystemExit(0 if run_tests() else 1)

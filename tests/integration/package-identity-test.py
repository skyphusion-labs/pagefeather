#!/usr/bin/env python3
"""Verify manifest identity after a saved-input round trip. No artifact is built."""
import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("planner", ROOT / "deploy/wfp/package_manifest.py")
planner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(planner)
fixture = json.loads((Path(__file__).parent / "fixtures/package-preview-v1.json").read_text())


class IdentityTest(unittest.TestCase):
    def test_replay_and_changed_candidate(self):
        records = fixture["recovery_records"]
        base = planner.enroll("example", records["build"], records["settings"], "db-1",
                              "release-1", "7.2", fixture["manifest"]["packages"])
        record = planner.attach(base["build_inputs"], base)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "record.json"
            path.write_text(json.dumps(record))
            loaded = json.loads(path.read_text())
        restored = planner.restore(loaded, base["settings"], "example", "db-1")
        for site, database in [("other", "db-1"), ("example", "other"), (None, "db-1")]:
            with self.subTest(site=site, database=database):
                with self.assertRaises(ValueError):
                    planner.restore(loaded, base["settings"], site, database)
        revision = loaded["package_manifest"]["revision"]
        first = planner.plan(restored, revision, fixture["changes"])
        replay = planner.plan(base, planner.digest(base), fixture["changes"])
        self.assertEqual(first, replay)
        self.assertEqual(first["changes"], fixture["expected_changes"])
        self.assertEqual(first["base_revision"], revision)
        self.assertNotEqual(first["revision"], revision)
        changed = copy.deepcopy(fixture["changes"])
        changed[0]["sha256"] = "d" * 64
        second = planner.plan(restored, revision, changed)
        self.assertNotEqual(first["revision"], second["revision"])
        self.assertEqual(second["changes"], first["changes"])
        self.assertEqual(second["manifest"]["packages"][0]["sha256"], changed[0]["sha256"])
        stale = copy.deepcopy(restored)
        stale["settings"]["settings"]["PHP_INI"] = "changed"
        with self.assertRaisesRegex(ValueError, "stale manifest revision"):
            planner.plan(stale, revision, fixture["changes"])


if __name__ == "__main__":
    unittest.main()

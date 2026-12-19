#!/usr/bin/env python3
"""Run the shared fixture against the package planner when it is available."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
path = Path(os.environ.get("PF_PACKAGE_PLANNER", ROOT / "deploy/wfp/package_manifest.py"))
fixture = json.loads((Path(__file__).parent / "fixtures/package-preview-v1.json").read_text())


class FixtureTest(unittest.TestCase):
    def test_versioned_inputs(self):
        self.assertEqual(fixture["fixture_version"], 1)
        self.assertEqual(fixture["manifest"]["version"], 1)
        changes = fixture["changes"]
        self.assertEqual([(c["kind"], c["slug"]) for c in changes],
                         [("plugin", "alpha"), ("theme", "parent")])
        for package in fixture["manifest"]["packages"] + changes:
            self.assertRegex(package["sha256"], r"^[0-9a-f]{64}$")
        self.assertEqual([c["action"] for c in fixture["expected_changes"]], ["add", "update"])
        self.assertGreater(fixture["workflow_cases"]["history_count"], 50)


class PreviewTest(unittest.TestCase):
    def test_two_changes_and_stale_base(self):
        spec = importlib.util.spec_from_file_location("package_manifest", path)
        planner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(planner)
        self.assertEqual(fixture["fixture_version"], 1)
        base = copy.deepcopy(fixture["manifest"])
        revision = planner.digest(base)
        result = planner.plan(base, revision, fixture["changes"])
        self.assertEqual(base, fixture["manifest"])
        self.assertEqual(result["base_revision"], revision)
        self.assertNotEqual(result["revision"], revision)
        self.assertEqual(result["changes"], fixture["expected_changes"])
        self.assertEqual(result["manifest"]["packages"], fixture["changes"])
        self.assertEqual(result["revision"], planner.digest(result["manifest"]))
        changed = copy.deepcopy(base)
        changed["settings"]["PHP_INI"] = "changed"
        with self.assertRaisesRegex(ValueError, "stale manifest revision"):
            planner.plan(changed, revision, fixture["changes"])


if __name__ == "__main__":
    unittest.main()

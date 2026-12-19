#!/usr/bin/env python3
import copy
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from package_manifest import digest, plan, validate


def package(kind, slug, **extra):
    return dict(kind=kind, slug=slug, version="1", source="private:" + slug,
                sha256="a" * 64, **extra)


def fixture():
    return dict(version=1, site="example", base_release="release-1", engine="engine-1",
                wordpress="7.2", build_inputs={"WOO_ACTIVE": "1"},
                settings={"PHP_INI": "memory"}, database={"ref": "db-1"},
                packages=[package("plugin", "alpha"), package("theme", "parent"),
                          package("theme", "child", parent="parent")])


class ManifestTest(unittest.TestCase):
    def test_update_preserves_base_and_settings(self):
        base = fixture()
        original = copy.deepcopy(base)
        update = package("plugin", "alpha")
        update["version"] = "2"
        result = plan(base, digest(base), [update])
        self.assertEqual(base, original)
        for key in ("settings", "database", "build_inputs", "engine", "base_release"):
            self.assertEqual(result["manifest"][key], base[key])
        self.assertEqual(result["changes"], [dict(kind="plugin", slug="alpha", action="update")])
        self.assertEqual(len(result["manifest"]["packages"]), 3)
        self.assertEqual(result["revision"], digest(result["manifest"]))

    def test_noop_keeps_revision(self):
        base = fixture()
        result = plan(base, digest(base), [])
        self.assertEqual(result["revision"], digest(base))
        self.assertEqual(result["changes"], [])

    def test_stale_and_duplicate(self):
        base = fixture()
        with self.assertRaisesRegex(ValueError, "stale"):
            plan(base, "wrong", [])
        with self.assertRaisesRegex(ValueError, "repeated"):
            plan(base, digest(base), [base["packages"][0]] * 2)
        base["packages"].append(base["packages"][0])
        with self.assertRaisesRegex(ValueError, "duplicate"):
            validate(base)

    def test_incomplete_and_parent(self):
        base = fixture()
        del base["database"]
        with self.assertRaisesRegex(ValueError, "database"):
            validate(base)
        base = fixture()
        with self.assertRaisesRegex(ValueError, "parent"):
            plan(base, digest(base), [dict(kind="theme", slug="parent", remove=True)])
        base["packages"][0]["sha256"] = "bad"
        with self.assertRaisesRegex(ValueError, "sha256"):
            validate(base)


if __name__ == "__main__":
    unittest.main()

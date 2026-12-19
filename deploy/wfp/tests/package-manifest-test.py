#!/usr/bin/env python3
import copy
import hashlib
import json
import zipfile
import subprocess
import tempfile
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from package_manifest import attach, carry_forward, digest, enroll, plan, restore, validate, verify_release, enroll_verified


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

    def test_plugin_add_and_theme_update_share_one_candidate(self):
        base = fixture()
        original = copy.deepcopy(base)
        added = dict(package("plugin", "beta"), sha256="b" * 64)
        updated = dict(package("theme", "child", parent="parent"),
                       version="2", sha256="c" * 64)
        result = plan(base, digest(base), [updated, added])
        self.assertEqual(base, original)
        self.assertEqual(result["base_revision"], digest(base))
        self.assertEqual(result["revision"], digest(result["manifest"]))
        self.assertNotEqual(result["revision"], result["base_revision"])
        self.assertNotIn(result["revision"], (added["sha256"], updated["sha256"]))
        self.assertEqual(result["changes"], [
            dict(kind="plugin", slug="beta", action="add"),
            dict(kind="theme", slug="child", action="update")])
        stored = {(p["kind"], p["slug"]): p for p in result["manifest"]["packages"]}
        self.assertEqual(stored["plugin", "beta"], added)
        self.assertEqual(stored["theme", "child"], updated)
        self.assertEqual(stored["plugin", "alpha"], base["packages"][0])
        self.assertEqual(stored["theme", "parent"], base["packages"][1])
        for key in ("settings", "database", "build_inputs", "engine", "base_release"):
            self.assertEqual(result["manifest"][key], base[key])
        self.assertEqual(set(result), {"base_revision", "revision", "manifest", "changes"})
        with self.assertRaisesRegex(ValueError, "stale"):
            plan(result["manifest"], result["base_revision"], [added])

    def test_record_roundtrip(self):
        inputs = dict(PLUGINS="alpha", THEMES="child parent", IMPORT_PLUGINS="",
                      IMPORT_THEMES="", IMPORT_MU_PLUGINS="", WOO_ACTIVE="1",
                      SUITE="", THEME_SUITE="")
        build = dict(v=1, inputs=inputs, engine="engine-1", tree="", content_id="", build="release-1")
        settings = dict(v=1, settings={"PHP_INI": "memory"}, secrets=["TURNSTILE_SECRET"])
        manifest = enroll("example", build, settings, "db-1", "release-1", "7.2", fixture()["packages"])
        stored = attach(build, manifest)
        self.assertEqual(restore(stored, settings), manifest)
        self.assertNotIn("package_manifest", build)
        stored["inputs"]["WOO_ACTIVE"] = "0"
        with self.assertRaisesRegex(ValueError, "changed"):
            restore(stored, settings)

    def test_release_inventory_includes_builtin_and_mu(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            specs = [("plugin", "woocommerce", "plugins"),
                     ("theme", "parent", "themes"),
                     ("mu-plugin", "site.php", "mu-plugins")]
            packages, archives, files = [], {}, {}
            for kind, slug, folder in specs:
                archive = root / (slug + ".zip")
                name = slug if kind == "mu-plugin" else slug + "/main.php"
                with zipfile.ZipFile(archive, "w") as z:
                    z.writestr(name, "original " + slug)
                packages.append(dict(kind=kind, slug=slug, version="1", source="local:" + slug,
                                     sha256=hashlib.sha256(archive.read_bytes()).hexdigest()))
                archives[kind, slug] = archive
                files["wordpress/wp-content/" + folder + "/" + name] = "original " + slug
            files["wordpress/wp-content/plugins/index.php"] = "<?php // directory guard"
            files["wordpress/wp-content/themes/index.php"] = "<?php // directory guard"
            site = root / "site.zip"
            def write_site():
                with zipfile.ZipFile(site, "w") as z:
                    for name, data in files.items():
                        z.writestr(name, data)
            write_site()
            self.assertTrue(verify_release(site, packages, archives))
            inputs = dict(PLUGINS="woocommerce", THEMES="parent", IMPORT_PLUGINS="",
                          IMPORT_THEMES="", IMPORT_MU_PLUGINS="site.php", WOO_ACTIVE="1",
                          SUITE="", THEME_SUITE="")
            manifest = enroll_verified("example", dict(v=1, inputs=inputs),
                                       dict(v=1, settings={}), "db", "r1", "wp",
                                       packages, site, archives)
            self.assertEqual(len(manifest["packages"]), 3)
            with self.assertRaisesRegex(ValueError, "inventory differs"):
                verify_release(site, packages[:-1], archives)
            files["wordpress/wp-content/mu-plugins/site.php"] = "changed"
            write_site()
            with self.assertRaisesRegex(ValueError, "content differs"):
                verify_release(site, packages, archives)
            packages[0]["sha256"] = "0" * 64
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                verify_release(site, packages, archives)

    def test_carry_forward_only_unchanged_inputs(self):
        inputs = dict(PLUGINS="alpha", THEMES="", IMPORT_PLUGINS="",
                      IMPORT_THEMES="", IMPORT_MU_PLUGINS="", WOO_ACTIVE="",
                      SUITE="", THEME_SUITE="")
        build = dict(v=1, inputs=inputs, engine="engine-1", build="r1",
                     content_id="", tree="", written="old")
        settings = dict(v=1, settings={}, secrets=[])
        manifest = enroll("example", build, settings, "db", "r1", "wp",
                          [package("plugin", "alpha")])
        previous = attach(build, manifest)
        current = dict(build, build="r2", written="new")
        carried = carry_forward(previous, dict(current, package_manifest=previous["package_manifest"]), settings)
        self.assertEqual(restore(carried, settings)["base_release"], "r2")
        self.assertEqual(restore(previous, settings)["base_release"], "r1")
        with self.assertRaisesRegex(ValueError, "new inventory"):
            carry_forward(previous, dict(current, engine="engine-2"), settings)
        with self.assertRaisesRegex(ValueError, "changed"):
            carry_forward(previous, current, dict(settings, settings={"x": "y"}))

    def test_build_inputs_cli_roundtrip(self):
        script = pathlib.Path(__file__).resolve().parents[1] / "build_inputs.py"
        inputs = dict(PLUGINS="alpha", THEMES="", IMPORT_PLUGINS="",
                      IMPORT_THEMES="", IMPORT_MU_PLUGINS="", WOO_ACTIVE="",
                      SUITE="", THEME_SUITE="")
        build = dict(v=1, inputs=inputs, engine="engine-1")
        settings = dict(v=1, settings={}, secrets=[])
        manifest = enroll("example", build, settings, "db", "release", "wp",
                          [package("plugin", "alpha")])
        with tempfile.TemporaryDirectory() as tmp:
            def save(name, data):
                path = pathlib.Path(tmp) / name
                path.write_text(json.dumps(data))
                return str(path)

            def run(command, first, second):
                return subprocess.run(["python3", "-I", str(script), command, first, second],
                                      text=True, capture_output=True)

            b = save("build.json", build)
            m = save("manifest.json", manifest)
            a = run("manifest-attach", b, m)
            self.assertEqual(a.returncode, 0, a.stderr)
            attached = save("attached.json", json.loads(a.stdout))
            current = save("current.json", dict(build, build="next"))
            retained = run("manifest-retain", attached, current)
            self.assertEqual(retained.returncode, 0, retained.stderr)
            retained_path = save("retained.json", json.loads(retained.stdout))
            stale_retained = run("manifest-read", retained_path, save("settings.json", settings))
            self.assertEqual(stale_retained.returncode, 2)
            self.assertIn("changed", stale_retained.stderr)
            carried = subprocess.run(["python3", "-I", str(script), "manifest-carry", attached,
                                      retained_path, save("settings.json", settings)],
                                     text=True, capture_output=True)
            self.assertEqual(carried.returncode, 0, carried.stderr)
            self.assertEqual(json.loads(carried.stdout)["package_manifest"]["manifest"]["base_release"], "next")
            restored = run("manifest-read", attached, save("settings.json", settings))
            self.assertEqual(restored.returncode, 0, restored.stderr)
            self.assertEqual(json.loads(restored.stdout), manifest)
            stale = run("manifest-read", attached, save("changed.json", dict(v=1, settings={"x": "y"})))
            self.assertEqual(stale.returncode, 2)
            self.assertIn("changed", stale.stderr)

    def test_enrollment_requires_originals(self):
        with self.assertRaisesRegex(ValueError, "build record"):
            enroll("example", None, {}, "db", "r", "wp", [])
        with self.assertRaisesRegex(ValueError, "enrollment"):
            restore({"v": 1}, {})
        inputs = dict(PLUGINS="missing", THEMES="", IMPORT_PLUGINS="",
                      IMPORT_THEMES="", IMPORT_MU_PLUGINS="", WOO_ACTIVE="",
                      SUITE="", THEME_SUITE="")
        with self.assertRaisesRegex(ValueError, "metadata required"):
            enroll("example", dict(v=1, inputs=inputs), dict(v=1, settings={}),
                   "db", "r", "wp", [])

    def test_change_does_not_store_command_fields(self):
        base = fixture()
        update = dict(package("plugin", "alpha"), version="2", remove=False, note="request only")
        result = plan(base, digest(base), [update])
        stored = next(p for p in result["manifest"]["packages"] if p["slug"] == "alpha")
        self.assertEqual(stored, package("plugin", "alpha") | {"version": "2"})
        self.assertNotIn("remove", stored)
        self.assertNotIn("note", stored)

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

#!/usr/bin/env python3
"""stock-arm.py, offline (#5068): the pins and the input are refused, the env file is edited, and verify goes red."""
import contextlib, hashlib, importlib.util, io, json, os, tempfile, unittest, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("stock_arm", os.path.join(HERE, "stock-arm.py"))
arm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(arm)


def zipped(slug):
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as z:
        z.writestr(slug + "/" + slug + ".php", "<?php\n")
    return b.getvalue()


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.suite, self.work, self.run = (os.path.join(tmp.name, n) for n in ("suite", "work", "run"))
        os.makedirs(os.path.join(self.suite, "tests/legacy/unit-tests/importer"))
        os.makedirs(self.run)
        self.put(os.path.join(self.suite, "tests/legacy/unit-tests/importer/sample.csv"), "a\n")
        self.put(os.path.join(self.suite, "woocommerce.php"), "<?php\n/**\n * Version: 11.2.1\n */\n")
        self.cfg = os.path.join(self.suite, ".wp-env.e2e.json")
        self.put(self.cfg, json.dumps({"plugins": [".", "./helper"], "config": {}, "mappings": {"wp-content/plugins/woocommerce/i18n/languages": "./i18n/languages"}}))
        self.data = {arm.URL % ("woocommerce", "11.4.2"): zipped("woocommerce"), arm.URL % ("redis-cache", arm.REDIS_CACHE[0]): zipped("redis-cache")}
        old = (arm.fetch, dict(arm.WOO_SHA256), arm.REDIS_CACHE)
        arm.fetch = self.data.__getitem__
        arm.WOO_SHA256["11.4.2"] = hashlib.sha256(zipped("woocommerce")).hexdigest()
        arm.REDIS_CACHE = (old[2][0], hashlib.sha256(zipped("redis-cache")).hexdigest())

        def restore():
            arm.fetch, arm.REDIS_CACHE = old[0], old[2]
            arm.WOO_SHA256.clear()
            arm.WOO_SHA256.update(old[1])
        self.addCleanup(restore)

    def put(self, path, text):
        with open(path, "w") as f:
            f.write(text)

    def read(self):
        with open(self.cfg) as f:
            return json.load(f)

    def main(self, *args):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            rc = arm.main(list(args))
        return rc, err.getvalue()

    def prepare(self, woo="", cache="none"):
        return self.main("prepare", "--suite-dir", self.suite, "--work", self.work, "--woo-version", woo, "--object-cache", cache)


class Prepare(Base):
    def test_the_real_pins(self):
        spec.loader.exec_module(fresh := importlib.util.module_from_spec(spec))
        self.assertEqual(fresh.WOO_SHA256["11.4.2"], "33b13884501c8365cbb413b7071604e2f0fa7e0bf9de7054b567f4e440498a79")
        self.assertRegex(fresh.REDIS_CACHE[1], r"^[0-9a-f]{64}$")

    def test_source_arm_keeps_the_source_plugin(self):
        self.assertEqual(self.prepare()[0], 0)
        cfg = self.read()
        self.assertEqual(cfg["plugins"], [".", "./helper"])
        self.assertEqual(sorted(cfg["mappings"]), ["pf-arm.php", "wp-content/plugins/woocommerce/i18n/languages"])
        self.assertNotIn("WP_REDIS_HOST", cfg["config"])

    def test_release_arm_mounts_the_package_and_the_importer_file(self):
        self.assertEqual(self.prepare("11.4.2", "persistent")[0], 0)
        cfg = self.read()
        m = cfg["mappings"]
        self.assertEqual(cfg["plugins"], ["./helper"])
        self.assertTrue(os.path.isfile(os.path.join(m["wp-content/plugins/woocommerce"], "woocommerce.php")))
        self.assertNotIn("wp-content/plugins/woocommerce/i18n/languages", m)
        self.assertIn("wp-content/plugins/woocommerce/tests/legacy/unit-tests/importer", m)
        self.assertIn("wp-content/plugins/redis-cache", m)
        self.assertEqual(cfg["config"]["WP_REDIS_HOST"], "pf-redis")

    def test_a_bad_or_unpinned_version_is_refused(self):
        for bad in ("11.4", "11.4.2\n", "11.4.2;id", "latest", "9.9.9"):
            rc, err = self.prepare(bad)
            self.assertEqual(rc, 3, bad)
            self.assertIn("woo version", err)

    def test_a_wrong_hash_is_refused_before_unzip(self):
        arm.WOO_SHA256["11.4.2"] = "0" * 64
        rc, err = self.prepare("11.4.2")
        self.assertEqual(rc, 3)
        self.assertIn("is not the pin", err)
        self.assertFalse(os.path.exists(os.path.join(self.work, "release")))
        self.assertEqual(self.read()["plugins"], [".", "./helper"])


class Verify(Base):
    def facts(self, woo="11.4.2", cache=True, grown=1, **over):
        one = {"wp": "7.2", "woo": woo, "woo_loaded": woo, "ext_cache": cache, "redis": cache, "seen": 4}
        one.update(over)
        return {"first": one, "second": dict(one, seen=4 + grown)}

    def verify(self, before, after):
        for name, rec in (("before", before), ("after", after)):
            if rec is not None:
                self.put(os.path.join(self.run, "arm-%s.json" % name), json.dumps(rec))
        return self.main("verify", "--work", self.work, "--run-dir", self.run)

    def test_the_persistent_arm(self):
        self.prepare("11.4.2", "persistent")
        good = self.facts()
        self.assertEqual(self.verify(good, good)[0], 0)
        for bad in (self.facts(woo="11.2.1"), self.facts(cache=False), self.facts(grown=0), self.facts(redis=False), self.facts(ext_cache=False)):
            self.assertEqual(self.verify(good, bad)[0], 3, bad)
            self.assertEqual(self.verify(bad, good)[0], 3, bad)

    def test_the_arm_without_a_cache(self):
        self.prepare()
        good = self.facts(woo="11.2.1", cache=False, grown=0)
        self.assertEqual(self.verify(good, good)[0], 0)
        self.assertEqual(self.verify(good, self.facts(woo="11.2.1"))[0], 3)

    def test_a_missing_record_is_red(self):
        self.prepare()
        rc, err = self.verify(self.facts(woo="11.2.1", cache=False, grown=0), None)
        self.assertEqual(rc, 3)
        self.assertIn("arm-after.json", err)


if __name__ == "__main__":
    unittest.main()

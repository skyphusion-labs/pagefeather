#!/usr/bin/env python3
"""tests/ci/upstream_versions.py on fixtures, with no network and no gh (#5047)."""
import json
import os
import re
import sys
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import upstream_versions as U  # noqa: E402

BUILD = "WP_VERSION=7.2\nWP_SHA1=x\nWOO_VERSION=11.2.3\n"


def core(*versions):
    return json.dumps({"offers": [{"version": v} for v in versions]}).encode()


def woo(stable, *listed):
    return json.dumps({"version": stable, "versions": {v: "u" for v in listed + ("trunk",)}}).encode()


CORE_SAME = core("7.2", "7.1.5")
WOO_SAME = woo("11.2.3", "11.2.3", "11.2.2")


class Gh:
    def __init__(self, there=(), lookup_rc=0, create_rc=0, lookup_out=None):
        self.there, self.lookup_rc, self.create_rc, self.lookup_out = list(there), lookup_rc, create_rc, lookup_out
        self.created, self.calls = [], []

    def __call__(self, args, stdin=None):
        self.calls.append(args)
        if args[1] == "list":
            out = self.lookup_out if self.lookup_out is not None else json.dumps([{"title": t} for t in self.there])
            return types.SimpleNamespace(returncode=self.lookup_rc, stdout=out)
        if self.create_rc == 0:
            self.created.append((args[args.index("--title") + 1], stdin))
        return types.SimpleNamespace(returncode=self.create_rc, stdout="")


def run(core_body=CORE_SAME, woo_body=WOO_SAME, gh=None, dry_run=False, build=BUILD):
    gh = gh or Gh()
    lines = []

    def get(url):
        body = core_body if url == U.CORE_URL else woo_body
        if isinstance(body, Exception):
            raise body
        return body

    rc = U.watch("o/r", dry_run, build, get=get, run=gh, out=lines.append)
    return rc, gh, "\n".join(lines)


PATCH = "upstream: WooCommerce 11.2.4 is a new patch release on the pinned branch 11.2"
STABLE = "upstream: WooCommerce 11.4.2 is a new stable release"


class Watch(unittest.TestCase):
    def opened(self, **kw):
        rc, gh, log = run(**kw)
        self.assertEqual(rc, 0, log)
        return [t for t, _ in gh.created]

    def red(self, code, **kw):
        rc, gh, log = run(**kw)
        self.assertEqual(rc, 1, log)
        self.assertIn(code, log)
        for product in re.findall(r"upstream_versions (\w+):", log):
            self.assertNotIn(product + ": pin", log)  # never "nothing newer" for the product that failed
        self.assertEqual(gh.created, [])
        return log

    def test_patch_on_the_branch(self):
        self.assertEqual(self.opened(woo_body=woo("11.2.4", "11.2.3", "11.2.4")), [PATCH])

    def test_newer_stable_only(self):
        self.assertEqual(self.opened(woo_body=woo("11.4.2", "11.2.3", "11.4.2")), [STABLE])

    def test_both_patch_first(self):
        self.assertEqual(self.opened(woo_body=woo("11.4.2", "11.2.3", "11.2.4", "11.4.2")), [PATCH, STABLE])

    def test_nothing_newer(self):
        self.assertEqual(self.opened(), [])

    def test_wordpress_two_part_pin(self):
        self.assertEqual(self.opened(core_body=core("7.3", "7.2.1")),
                         ["upstream: WordPress 7.2.1 is a new patch release on the pinned branch 7.2", "upstream: WordPress 7.3 is a new stable release"])

    def test_pre_releases_are_left_out(self):
        self.assertEqual(self.opened(woo_body=woo("11.2.3", "11.2.3", "11.2.4-rc.1", "12.0.0-beta.2"), core_body=core("7.2", "7.3-RC1")), [])

    def test_answer_that_does_not_parse(self):
        for bad in (b"<html>", b"[]", b"{}", b'{"version":"11.2.3","versions":[]}'):
            self.red("UPSTREAM_PARSE", woo_body=bad)
        self.red("UPSTREAM_PARSE", core_body=b'{"offers":["7.2"]}')

    def test_empty_answer(self):
        self.red("UPSTREAM_PARSE", woo_body=b"")
        self.red("UPSTREAM_PARSE", core_body=core())

    def test_shell_text_and_markup(self):
        for bad in ("11.2.4$(id)", "11.2.4\n::set-output name=a::b", "<script>x</script>", "11.2.4 `id`", "11.2.4\n", None, 11.2):
            for body in (woo(bad, "11.2.3"), woo("11.2.3", "11.2.3", str(bad)) if bad is not None and bad != 11.2 else woo(bad, "11.2.3")):
                log = self.red("UPSTREAM_PARSE", woo_body=body)
                self.assertNotIn("script", log)
                self.assertNotIn("set-output", log)
            self.red("UPSTREAM_PARSE", core_body=core("7.2", bad))

    def test_lower_version(self):
        self.red("UPSTREAM_LOWER", woo_body=woo("11.2.2", "11.2.2"))
        self.red("UPSTREAM_LOWER", woo_body=woo("11.1.0", "11.2.3"))

    def test_no_version_on_the_branch(self):
        self.red("UPSTREAM_NO_BRANCH", woo_body=woo("11.4.2", "11.4.2"))

    def test_pin_that_cannot_be_read(self):
        for build in ("", "WOO_VERSION=$V\n", "WOO_VERSION=11.2.3\nWOO_VERSION=11.2.3\n"):
            self.red("UPSTREAM_PIN", build=build)

    def test_failed_read(self):
        self.red("UPSTREAM_FETCH", woo_body=U.Red("UPSTREAM_FETCH"))

    def test_one_failed_product_does_not_stop_the_other(self):
        rc, gh, _ = run(core_body=b"", woo_body=woo("11.2.4", "11.2.4"))
        self.assertEqual((rc, [t for t, _ in gh.created]), (1, [PATCH]))

    def test_issue_already_there_open_or_closed(self):
        for there in (PATCH, "upstream: WooCommerce 11.2.4 is a new stable release"):
            gh = Gh(there=[there])
            self.assertEqual(self.opened(woo_body=woo("11.2.4", "11.2.4"), gh=gh), [])
            self.assertIn("all", gh.calls[0][gh.calls[0].index("--state") + 1])

    def test_a_near_title_is_not_the_title(self):
        gh = Gh(there=[PATCH + " (copy)"])
        self.assertEqual(self.opened(woo_body=woo("11.2.4", "11.2.4"), gh=gh), [PATCH])

    def test_lookup_and_create_failures(self):
        body = woo("11.2.4", "11.2.4")
        self.red("UPSTREAM_LOOKUP", woo_body=body, gh=Gh(lookup_rc=1))
        self.red("UPSTREAM_LOOKUP", woo_body=body, gh=Gh(lookup_out="nope"))
        self.red("UPSTREAM_CREATE", woo_body=body, gh=Gh(create_rc=1))

    def test_dry_run_creates_nothing(self):
        rc, gh, log = run(woo_body=woo("11.4.2", "11.2.3", "11.4.2"), dry_run=True)
        self.assertEqual((rc, gh.created), (0, []))
        self.assertIn("would open: " + STABLE, log)

    def test_body_names_no_hash_and_asks_for_two_downloads(self):
        _, gh, _ = run(core_body=core("7.2.1"))
        body = gh.created[0][1]
        self.assertIn("two downloads", body)
        self.assertIn("reviewed pull request", body)
        self.assertIsNone(re.search(r"[0-9a-f]{40}", body))

    def test_the_real_pins_are_readable(self):
        with open(U.BUILD, encoding="utf-8") as f:
            text = f.read()
        for name in ("WP_VERSION", "WOO_VERSION"):
            U.read_pin(text, name)


class Workflow(unittest.TestCase):
    def test_permissions_and_no_expression_in_run(self):
        with open(os.path.join(U.ROOT, ".github", "workflows", "upstream-versions.yml"), encoding="utf-8") as f:
            text = f.read()
        self.assertIn("\npermissions: {}\n", text)
        self.assertIn("\n    permissions:\n      contents: read\n      issues: write\n    steps:\n", text)
        self.assertIn("if: github.repository == 'skyphusion-labs/pagefeather'", text)
        self.assertNotIn("secrets.", text)
        for line in text.split("\n"):
            if line.strip().startswith("run:"):
                self.assertNotIn("${{", line)


if __name__ == "__main__":
    unittest.main()

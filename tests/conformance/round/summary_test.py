#!/usr/bin/env python3
"""Offline tests of the failure summary (#4176): extractor, masks, the collect filter, the signed object. No network, no credential."""
import base64
import hashlib
import hmac
import json
import os
import re
import sys
import time
import unittest
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import summary as S  # noqa: E402
import failure_rows as FR  # noqa: E402
import failure_summary_rows as SR  # noqa: E402
import failure_text as FT  # noqa: E402
import redact as RD  # noqa: E402
from kinds import Refused  # noqa: E402

ZW, RLO, ESC = "\u200b", "\u202e", "\x1b"
# Every planted value is put together here, so no line of this file has the shape the secret scan looks for.
PLANTED = {
    "github": "ghp_" + "Ab1" * 12,
    "github-pat": "github_pat_" + "Cd2" * 10,
    "aws": "AKIA" + "Q7" * 8,
    "cloudflare": "cfut_" + "e5F" * 10,
    "slack": "xoxb-" + "1234567890-abcdef",
    "planetscale": "pscale_pw_" + "Gh4" * 9,
    "bearer": "sk9" + "Zz" * 12,
    "basic": base64.b64encode(b"admin:hunter2-correct-horse").decode(),
    "cookie": "admin%7C1798000000%7C" + "t0K3n" * 6,
    "nonce": "a1b2c3d4e5",
    "reset-key": "Rk9mQ2xW" + "7pLs8vNd4tHy",
    "woo-key": "ck_" + "9f8e7d6c" * 5,
    "jwt": "eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxIn0" + "." + "c2lnbmF0dXJl",
    "password": "s3cretPassw0rd",
    "host": "my-shop.acct-name.workers.dev",
    "db-host": "pf-db-7.mysql.database.azure.com",
    "ipv4": "203.0.113.57",
    "ipv6": "2001:db8:85a3:0:0:8a2e:370:7334",
    "mail": "site.owner@example.org",
    "stem": "cqab12p-b01",
    "site": "wp-cqab12pa",
}
P = PLANTED
RUN, OTHER_RUN = "run" + "0123456789ab", "run" + "fedcba987654"   # made-up run ids
HOSTILE = "\n".join([
    "%s[31mError%s[39m: bad [a](https://%s/x?q=1) <img src=x onerror=y> @someone fixes #1 `tick` ::error::boom ::set-output name=a::b" % (ESC, ESC, P["host"]),
    "Expected: %s and %s www.%s %s%s%s" % (P["host"], P["db-host"], P["host"], P["github"][:10], ZW, P["github"][10:]),
    "Received: %s %s %s %s %s %s [%s] %s %s %s" % (P["github-pat"], P["aws"], P["cloudflare"], P["slack"], P["planetscale"], P["ipv4"], P["ipv6"], P["mail"], P["stem"], P["site"]),
    "Authorization: Bearer %s" % P["bearer"],
    "Authorization: Basic %s" % P["basic"],
    "Cookie: wordpress_logged_in_%s=%s" % ("0123456789abcdef" * 2, P["cookie"]),
    "/wp-admin/post.php?_wpnonce=%s /wp-login.php/rp/%s %s %s password=%s" % (P["nonce"], P["reset-key"], P["woo-key"], P["jwt"], P["password"]),
    "bidi %sevil%s" % (RLO, ZW),
])


def forbidden(value):
    """Every form of a planted value that must not be published: raw, URL encoded, base64."""
    return [value, urllib.parse.quote(value, safe=""), base64.b64encode(value.encode()).decode().rstrip("=")]


def assert_clean(case, out):
    for name, value in PLANTED.items():
        for form in forbidden(value):
            if name == "nonce" and len(form) < 8:
                continue
            case.assertNotIn(form.lower(), out.lower(), name)
    for bad in ("@", "#1", "<", "::", "[a]", "http", ESC, ZW, RLO, "workers.dev", "azure.com"):
        case.assertNotIn(bad, out, repr(bad))


def report(tests, file="media/upload.spec.ts"):
    specs = [dict({"title": title, "file": file, "tests": [{"status": "unexpected", "results": [res]}]}) for title, res in tests]
    return json.dumps({"stats": {}, "suites": [{"title": file, "specs": specs, "suites": []}]}).encode()


def result(message, status="failed", duration=1200, **extra):
    return dict({"status": status, "duration": duration, "error": {"message": message}}, **extra)


def failure(**kw):
    return dict({"name": "a.spec.ts > t", "class": "other", "line": 1, "column": 1, "ms": 1, "run": 0, "text": "x", "other": 0, "requests": []}, **kw)


def box(failures, **kw):
    return json.dumps(dict({"v": 1, "failures": failures, "over": 0, "masked": 0}, **kw)).encode()


def one(data, **kw):
    return S.read_box({"summary-wp.json": data}, ["wp"], **kw)["wp"]


class Masks(unittest.TestCase):
    def test_nothing_planted_survives_each_line_and_the_whole(self):
        for line in HOSTILE.split("\n"):
            for message in (line, "Error: x\nExpected: " + line, urllib.parse.quote(line)):
                text, _ = FT.clean_text(message)
                assert_clean(self, text)
                self.assertRegex(text, r"\A[A-Za-z0-9 ._,:()=/-]{0,140}\Z")
                self.assertEqual(FT.clean_text(text), (text, 0))

    def test_a_count_of_what_was_masked(self):
        self.assertEqual(FT.clean_text("Error: nothing to mask"), ("Error: nothing to mask", 0))
        text, n = FT.clean_text("Error: at %s from %s" % (P["host"], P["ipv4"]))
        self.assertEqual((text, n), ("Error: at (host) from (ip)", 2))

    def test_playwright_words_stay_readable(self):
        for line in ("TimeoutError: page.goto: Timeout 10000 ms exceeded.", "Error: expect(locator).toBeVisible() failed", "Error: locator.waitFor: media-upload.test.js", "Error: browser.newContext: apiRequestContext.post: page.waitForResponse:"):
            self.assertEqual(FT.clean_text(line)[0], re.sub(r"\s+", " ", line))

    def test_a_very_long_line_is_quick(self):
        start = time.monotonic()
        for message in ("a." * 200000, "A1" * 200000, "x " * 200000, "?" * 100000 + "=", ":" * 100000, "a@" * 100000, HOSTILE * 2000):
            text, _ = FT.clean_text(message)
            self.assertLessEqual(len(text), 140)
        self.assertLess(time.monotonic() - start, 20)

    def test_a_time_limit_is_not_a_wrong_value(self):
        self.assertEqual(FT.classify("failed", "TimeoutError: locator.click: Timeout 10000ms exceeded."), "timeout")
        self.assertEqual(FT.classify("failed", '\x1b[31m"beforeAll" hook timeout of 120000ms exceeded.\x1b[39m'), "timeout")
        self.assertEqual(FT.classify("timedOut", "Error: anything"), "timeout")
        wrong = "Error: \x1b[2mexpect(\x1b[22mlocator\x1b[2m).\x1b[22mtoHaveText(expected) failed\n\nExpected: \"a\"\nReceived: \"b\"\nTimeout: 10000ms\n\nCall log:\n  - with timeout 10000ms"
        self.assertEqual(FT.classify("failed", wrong), "other")
        self.assertIn('Expected: a / Received: b', FT.clean_text(wrong)[0])

    def test_values_the_job_holds_are_masked_in_every_encoding(self):
        value = "OnlyLettersSecret"
        forms = RD.all_forms([value])
        for message in (value, urllib.parse.quote(value), base64.b64encode(value.encode()).decode()):
            self.assertNotIn(value[:8], FT.clean_text("Error: %s" % message, forms)[0])

    def test_path(self):
        self.assertEqual(FT.clean_path("/wp-admin/post.php?_wpnonce=%s#x" % P["nonce"]), ("/wp-admin/post.php", 0))
        self.assertEqual(FT.clean_path("/rp/%s/%s/%s/%s/admin-ajax.php" % (P["reset-key"], P["ipv4"], P["host"], P["stem"])), ("/rp/(x)/(x)/(x)/(x)/admin-ajax.php", 4))
        self.assertEqual(FT.clean_path("/a/" * 40)[0], "/a" * 12)
        self.assertLessEqual(len(FT.clean_path("/abcdefgh-abcdefgh" * 12)[0]), 160)
        for raw in ("/", "/a/", "/(x)/b", "/" + "seg/" * 30, "//%s/x" % P["host"]):
            path, _ = FT.clean_path(raw)
            self.assertEqual(FT.clean_path(path), (path, 0), raw)
            assert_clean(self, path)


class Extract(unittest.TestCase):
    def test_fields(self):
        data = report([("uploads", result("TimeoutError: page.goto: Timeout 10000ms exceeded.\nCall log:", errorLocation={"file": "/w/tests/media/upload.spec.ts", "line": 91, "column": 7}))])
        got = S.extract(data)
        self.assertEqual(got["failures"], [failure(name="media/upload.spec.ts > uploads", line=91, column=7, ms=1200,
                                                   text="TimeoutError: page.goto: Timeout 10000 ms exceeded.", **{"class": "timeout"})])
        self.assertEqual((got["over"], got["masked"]), (0, 0))

    def test_the_line_of_another_file_is_not_written(self):
        stack = "Error: x\n    at h (/w/utils/helper.ts:5:1)\n    at /w/tests/media/upload.spec.ts:150:25"
        res = {"status": "failed", "duration": 5, "error": {"message": "Error: x", "stack": stack}, "errorLocation": {"file": "/w/utils/helper.ts", "line": 5, "column": 1}}
        f = S.extract(report([("t", res)]))["failures"][0]
        self.assertEqual((f["line"], f["column"]), (150, 25))
        f = S.extract(report([("t", result("Error: x"))]))["failures"][0]
        self.assertEqual((f["line"], f["column"]), (None, None))

    def test_hostile_title_and_error(self):
        title = "[a](https://evil.example) @someone <b> ::error:: `x` #1 %s%s \u2066" % (ZW, "y" * 100)
        data = report([(title, result(HOSTILE)), ("z" * 900, result("Error: long name")), (HOSTILE[:100], result("Error: x"))])
        got = S.extract(data)
        self.assertEqual(got["over"], 1)   # the name over the cap is counted, never written
        for f in got["failures"]:
            self.assertTrue(FR.valid_name(f["name"]))
            assert_clean(self, f["text"])
        sec = one(box(got["failures"]))
        self.assertEqual(sec["state"], "READ")

    def test_caps_and_not_a_report(self):
        got = S.extract(report([("t%03d" % i, result("Error: x")) for i in range(75)]))
        self.assertEqual((len(got["failures"]), got["over"]), (60, 15))
        for data in (b"", b"{}", b"[1]", b"not json", json.dumps({"stats": {}, "suites": [1]}).encode()):
            self.assertIsNone(S.extract(data))
        self.assertIsNone(S.extract(report([]), run=6))

    def test_a_passed_test_is_not_listed(self):
        data = json.loads(report([("t", result("Error: x"))]))
        data["suites"][0]["specs"][0]["tests"][0]["status"] = "flaky"
        self.assertEqual(S.extract(json.dumps(data).encode())["failures"], [])

    def test_requests(self):
        host = P["host"]
        raw = [("GET", "https://%s/wp-admin/x.php?_wpnonce=%s#f" % (host, P["nonce"]), 200, 35),
               ("POST", "https://elsewhere.example/c?t=1", 200, 1), ("GET", "http://[bad", 200, 1),
               ("TRACE", "https://%s/a" % host, 200, 1), ("GET", "https://%s/a" % host, 700, 1), ("GET", "https://%s/a" % host, 200, 600001),
               ("GET", "https://u:pw@%s:8443/rp/%s" % (host, P["reset-key"]), 0, 0)]
        rows, other, masked = S.request_rows(raw, host.upper())
        self.assertEqual(rows, [{"method": "GET", "path": "/wp-admin/x.php", "status": 200, "ms": 35}, {"method": "GET", "path": "/rp/(x)", "status": 0, "ms": 0}])
        self.assertEqual((other, masked), (2, 1))
        many = [("GET", "https://%s/p%d" % (host, i), 200, 1) for i in range(60)]
        rows = S.request_rows(many, host)[0]
        self.assertEqual((len(rows), rows[0]["path"], rows[-1]["path"]), (50, "/p10", "/p59"))


class Collect(unittest.TestCase):
    def test_a_box_with_every_mask_off_is_clean_after_collect(self):
        sec = one(box([failure(text=HOSTILE, requests=[{"method": "GET", "path": "/rp/%s/%s" % (P["reset-key"], P["host"]), "status": 200, "ms": 1}])]))
        self.assertEqual(sec["state"], "READ")
        self.assertGreater(sec["masked"], 0)
        assert_clean(self, json.dumps(sec, ensure_ascii=False))
        sealed = S.seal_summary(RUN, "cqab12p-b01", {"wp": sec}, b"k" * 32)
        assert_clean(self, json.dumps(json.loads(sealed)["state"]["arms"]))   # the object names its own stem, by design

    def test_refused(self):
        req = {"method": "GET", "path": "/a", "status": 200, "ms": 1}
        bad = {
            "unknown key at the top": box([failure()], extra=1),
            "unknown key in a failure": box([failure(cookie="x")]),
            "unknown key in a request": box([failure(requests=[dict(req, headers="x")])]),
            "a query in a path": box([failure(requests=[dict(req, path="/a?b=1")])]),
            "a colon in a path": box([failure(requests=[dict(req, path="/a:1")])]),
            "a class of its own": box([failure(**{"class": "evil"})]),
            "a raw name": box([failure(name="@someone")]),
            "line 0": box([failure(line=0)]),
            "a float": box([failure(ms=1.5)]),
            "run 6": box([failure(run=6)]),
            "status 99": box([failure(requests=[dict(req, status=99)])]),
            "a bool status": box([failure(requests=[dict(req, status=False)])]),
            "61 failures": box([failure(name="n%02d" % i) for i in range(61)]),
            "51 requests": box([failure(requests=[req] * 51)]),
            "a name twice": box([failure(), failure()]),
            "a repeated key": b'{"v":1,"v":1,"failures":[],"over":0,"masked":0}',
            "not json": b"\xff",
            "deep": b"[" * 100000,
            "names that do not sort": box([failure(name=1), failure(name="a")]),
        }
        for why, data in bad.items():
            self.assertEqual(one(data), SR.no_read("REFUSED"), why)
        self.assertEqual(one(box([failure(requests=[req])]))["state"], "READ")

    def test_states_and_precedence(self):
        good = box([failure()])
        self.assertEqual(one(None)["state"], "NO_SUMMARY")
        self.assertEqual(one(good + b" " * S.MAX_BYTES)["state"], "OVER_CAP")
        self.assertEqual(one(good, deadline=True)["state"], "DEADLINE")
        self.assertEqual(one(good, scan="hold")["state"], "SCAN_HOLD")
        self.assertEqual(S.read_box({"summary-wp.json": good, "summary-wp.json.bad": b"1"}, ["wp"])["wp"]["state"], "REFUSED")
        self.assertEqual(S.read_box(None, ["wc", "wp", "nope"]), {"wp": SR.no_read("NO_SUMMARY"), "wc": SR.no_read("NO_SUMMARY")})

    def test_signed_object(self):
        key, arms = b"k" * 32, {"wp": one(box([failure()]))}
        data = S.seal_summary(RUN, "cqab12p-b01", arms, key)
        self.assertEqual(S.open_summary(data, key, RUN, "cqab12p-b01"), arms)
        self.assertEqual(S.summary_key(RUN, "cqab12p-b01"), "run/run0123456789ab/summary-cqab12p-b01.json")
        other_domain = json.loads(data)
        other_domain["mac"] = hmac.new(key, b"pf-conformance-failures-v1\x00" + S._canon(other_domain["state"]), hashlib.sha256).hexdigest()
        for why, args in (("flipped", (data.replace(b'"x"', b'"y"'), key, RUN, "cqab12p-b01")), ("another stem", (data, key, RUN, "cqab12p-b02")),
                          ("another run", (data, key, OTHER_RUN, "cqab12p-b01")), ("another key", (data, b"j" * 32, RUN, "cqab12p-b01")),
                          ("another domain", (json.dumps(other_domain).encode(), key, RUN, "cqab12p-b01")),
                          ("over the cap", (data + b" " * (S.MAX_BYTES + 1 - len(data)), key, RUN, "cqab12p-b01"))):
            with self.assertRaises(Refused, msg=why):
                S.open_summary(*args)
        with self.assertRaises(Refused):
            S.seal_summary(RUN, "cqab12p-b01", {"wp": dict(arms["wp"], extra=1)}, key)

    def test_the_signed_object_keeps_its_cap(self):
        req = {"method": "GET", "path": "/abcd" * 12, "status": 200, "ms": 1}
        big = one(box([failure(name="n%02d" % i, requests=[req] * 50) for i in range(40)]))
        self.assertEqual(big["state"], "READ")
        arms = {a: big for a in ("wp", "wc", "wc-api")}
        data = S.seal_summary(RUN, "cqab12p-b01", arms, b"k" * 32)
        self.assertLessEqual(len(data), S.MAX_BYTES)
        states = [s["state"] for s in S.open_summary(data, b"k" * 32, RUN, "cqab12p-b01").values()]
        self.assertIn("OVER_CAP", states)
        self.assertIn("READ", states)

    def test_summary_file(self):
        row = dict(one(box([failure()])), tier="w-kind-a", arm="wp")
        path, text = S.summary_file("cqab12", "2026-12-26", "a" * 40, "round", [row])
        self.assertEqual(path, "/".join([SR.SUMMARY_DIR, "cqab12" + ".md"]))
        self.assertEqual(SR.parse_text(text.encode())["sections"][("w-kind-a", "wp")]["failures"], [failure()])
        for rows in ([row, row], [dict(row, extra=1)], [dict(row, failures=[failure(text=P["host"])])], [{}], []):
            with self.assertRaisesRegex(ValueError, "OUT_SUMMARY"):
                S.summary_file("cqab12", "2026-12-26", "a" * 40, "round", rows)


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Offline tests of the failure summary (#4176): extractor, masks, the collect filter, the signed object. No network, no credential."""
import base64
import hashlib
import hmac
import json
import os
import random
import re
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(1, os.path.dirname(HERE))
import summary as S  # noqa: E402
import summary_box as BOX  # noqa: E402
import failure_rows as FR  # noqa: E402
import failure_summary_rows as SR  # noqa: E402
import failure_text as FT  # noqa: E402
import redact as RD  # noqa: E402
import runner as RN  # noqa: E402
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
    return dict({"name": "a.spec.ts > t", "class": "other", "line": 1, "column": 1, "ms": 1, "run": 0, "text": "x", "other": 0, "requests": [], "repeats": []}, **kw)


def again(**kw):
    return dict({"run": 1, "class": "other", "line": 1, "text": "x"}, **kw)


def box(failures, **kw):
    return json.dumps(dict({"v": 1, "failures": failures, "over": 0, "masked": 0}, **kw)).encode()


def listed(data):
    """The names verdict (failures.py form) that goes with a box form: what the box wrote is what the first report named."""
    try:
        obj = json.loads(data)
        names = sorted(set(f["name"] for f in obj["failures"] if isinstance(f["name"], str)))
        return {"state": "READ", "names": names, "unreadable": obj["over"]}
    except Exception:   # noqa: BLE001 - a broken box form is refused before the names are read
        return {"state": "READ", "names": [], "unreadable": 0}


def one(data, names=None, **kw):
    return S.read_box({"summary-wp.json": data}, ["wp"], {"wp": listed(data) if names is None else names}, **kw)["wp"]


def names_file(names=("a.spec.ts > t",), unreadable=0, tier="w-kind-a", date="2026-12-26"):
    return FR.render_file({"tag": "cqab12", "date": date, "sha": "a" * 40, "mode": "round",
                           "sections": {(tier, "wp"): {"state": "READ", "names": list(names), "unreadable": unreadable, "recording": "off"}}})


# Shapes around a host or an address that a mask with a lookbehind or a file-suffix exemption let through (#4176 review).
AROUND = (".%s", "*.%s", "...%s", "x.%s", "%s_backup", "%s.html", "%s.json", "%s.png", ".%s.js", "host=%s", "_.%s:443", "%s..")
TARGETS = (P["host"], P["db-host"], P["ipv4"], "a.b.c.d.e.f.g.h.i.j.k.l.m.n.acct-name.workers.dev")
# A real Playwright 1.6x failure of an expect(): no `Received:` line, and the reason is on a later `Error:` line.
VISIBLE = ("Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('menuitem', { name: 'Physical product' })\nExpected: visible\n"
           "Timeout: 10000ms\nError: element(s) not found\n\nCall log:\n  - Expect \"toBeVisible\" with timeout 10000ms\n")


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
        for line in ("TimeoutError: page.goto: Timeout 10000 ms exceeded.", "Error: expect(locator).toBeVisible() failed", "Error: locator.waitFor: media-upload.test.js", "Error: expect(locator).not.toBeVisible() failed", "Error: expect(received).resolves.not.toBe(expected) upload.spec.ts jquery.min.js", "Error: browser.newContext: apiRequestContext.post: page.waitForResponse:"):
            self.assertEqual(FT.clean_text(line)[0], re.sub(r"\s+", " ", line))

    def test_a_very_long_line_is_quick(self):
        runs = [u * (8000 // len(u)) for u in ("a", "xxxx-", "a.", "pwd", "token", "apassworda", "secret.", "%", "a+", "_nonce", "cookie=")]
        lines = [r + "\nExpected: " + r + "\nReceived: " + r + "\nError: " + r for r in (("pwd" * 21 + " ") * 40, "cookie: " + "%" * 7000, "curl " + "-u a" * 2000)]
        for message in runs + lines + ["a." * 200000, "A1" * 200000, "x " * 200000, "?" * 100000 + "=", ":" * 100000, "a@" * 100000, HOSTILE * 2000]:
            start = time.process_time()
            text, _ = FT.clean_text(message)
            FT.classify("failed", message)
            self.assertLess(time.process_time() - start, 0.5, "%r (%d characters)" % (message[:30], len(message)))
            self.assertLessEqual(len(text), 140)

    def test_a_long_key_still_masks_its_value(self):
        for key in ("password", "api_token", "x_nonce", "cookie: a", "authorization: Bearer "):
            text, n = FT.clean_text("Error: " + "z" * 90 + key + "=OnlyLetters")
            self.assertNotIn("OnlyLetters", text, key)
            self.assertGreater(n, 0)

    def test_every_key_of_the_masks_keeps_its_value_masked_after_a_long_run(self):
        keys = set(RD.SECRET_KEYS.split("|") + RD.NONCE_KEYS.split("|") + RN._ERR_SECRET_KEYS.split("|"))
        cases = [(k.replace("[_-]?", "_"), before, after) for k in keys for before, after in (("=", ""), (": ", ""), ("='", "'"), ('":"', '"'))]
        cases += [(w, " ", "") for w in RN._ERR_AUTH_WORDS.split("|")]
        cases += [("password_basic", "=", ""), ("password_bearer", "  =  ", ""), ("password.basic", " ", ""), ("SESSION_HASH", "=", "")]
        for run in ("z" * 70, "z" * 30 + ".z" * 30 + ".", "Z_" * 40):
            for key, before, after in cases:
                message = "Error: env " + run + key + before + "OnlyLetters" + after
                text, n = FT.clean_text(message)
                self.assertNotIn("OnlyLetters", text, message)
                self.assertGreater(n, 0, message)

    def test_a_php_array_form_keeps_its_value(self):
        forms = ("'%s' => '%s'", "%s => %s", "%s=>%s", "array ( '%s' => '%s', )", "Array ( [%s] => %s )", "[%s:protected] => %s", "[%s:Some_Class:private] => %s", '["%s"] => "%s"')
        for key in ("password", "db_passwd", "pwd", "pass", "api_token", "client_secret", "auth_key", "session", "cookie"):
            for form in forms:
                for run in ("", "z" * 70 + "_"):
                    message = "Error: got " + form % (run + key, "OnlyLetters")
                    for text in (FT.clean_text(message)[0], RN.top_error_reason({"message": message})):
                        self.assertNotIn("OnlyLetters", text, message)
                        self.assertIn("(secret)", text, message)

    def test_an_arrow_never_uncovers_what_was_masked(self):
        for message in ("Error: password => token: OnlyLetters", "Error: password => secret=OnlyLetters", "Error: password=>OnlyLetters"):
            self.assertNotIn("OnlyLetters", RN.top_error_reason({"message": message}), message)

    def assert_no_value(self, message, value="OnlyLetters"):
        for text in (FT.clean_text(message)[0], RN.top_error_reason({"message": message})):
            self.assertNotIn(value, text, message)

    def test_a_key_after_an_empty_value_is_still_a_key(self):
        for tail in ("Array ( [password] => [token] => OnlyLetters )", "[consumer_secret] => [consumer_key] => OnlyLetters", "[password] => [_wpnonce] => OnlyLetters",
                     "password => token => OnlyLetters", "password => nonce: OnlyLetters", "pw          : auth = OnlyLetters",
                     '["password"]=> string(11) "OnlyLetters"'):
            self.assert_no_value("Error: got " + tail)
            self.assert_no_value("Error: x\nExpected: a\nReceived: " + tail)

        # `security` is a nonce key of redact.py only, so this one is the summary alone.
        self.assertNotIn("OnlyLetters", FT.clean_text("Error: got secret => security: OnlyLetters")[0])

    def test_a_private_property_of_a_long_class_name(self):
        real = "Automattic\\WooCommerce\\Internal\\Admin\\Settings\\PaymentProviders\\WooPayments\\WooPaymentsRestController"
        for name in (real, "A" * 70, "A" * 120, "Ns\\" + "B" * 90):
            self.assert_no_value("Error: MyObj Object ( [api_key:%s:private] => OnlyLetters [id] => 3 )" % name)

    def test_a_dotted_key_is_masked_before_the_host_mask_takes_it(self):
        # ernst: the host mask turned `config.auth` into `(host)`, so the key and auth masks of runner.py found nothing.
        forms = [(k.replace("[_-]?", "_"), sep) for k in RN._ERR_SECRET_KEYS.split("|") for sep in ("=", ": ", " => ", " = ")] + [(w, " ") for w in RN._ERR_AUTH_WORDS.split("|")]
        for prefix in ("a.", "cfg.", "x.y.", "req.headers.", "a.b_", "auth.example."):
            for key, sep in forms:
                if prefix.endswith("_") and sep == " ":
                    continue   # `b_bearer` is no auth word: runner.py needs a word boundary, before this change too
                for value in ("OnlyLetters", "'OnlyLetters'"):
                    message = "Error: opts " + prefix + key + sep + value
                    self.assertNotIn("OnlyLetters", RN.top_error_reason({"message": message}), message)
                    text, n = FT.clean_text(message)
                    self.assertNotIn("OnlyLetters", text, message)
                    self.assertGreater(n, 0, message)
                    self.assertEqual(FT.clean_text(text), (text, 0), message)
        self.assertEqual(FT.clean_text("Error: at auth.example.com now")[0], "Error: at (host) now")

    def test_a_key_mask_takes_the_whole_dotted_name(self):
        # The name of runner.py is bounded. A mask that starts in the middle of a long host would leave its front, which is no host any more.
        # Both are under 64 characters, so no shortening takes them, and hold more than 40 characters before the key word.
        for host in ("tenantlabel." + "a" * 34 + "-auth.example.com", "tenantlabel-" + "b" * 34 + ".sess.io"):
            self.assertNotIn("tenant", FT.clean_text("Error: connect " + host + ": refused")[0], host)

    def test_many_spaces_before_a_value(self):
        for gap in (" " * 9, " " * 40, " " * 500, "\t" * 12):
            for word in ("bearer", "Basic", "password:", "password =", "'password' =>"):
                for run in ("", "z" * 70, "z" * 30 + ".z" * 30 + "."):
                    message = "Error: env " + run + word + gap + "OnlyLetters"
                    # `bearer` in the middle of a word is no auth word to runner.py alone; clean_text shortens the long run to it.
                    glued = run.endswith("z") and word in ("bearer", "Basic")
                    for text in (FT.clean_text(message)[0],) + (() if glued else (RN.top_error_reason({"message": message}),)):
                        self.assertNotIn("OnlyLetters", text, message)

    def test_the_value_of_one_mask_never_hides_a_key_of_the_other(self):
        # redact.py masked `auth` in `password => auth = v` before runner.py read the line, so runner.py saw no key and the value stayed.
        keys = sorted({k.replace("[_-]?", "_") for k in (RD.SECRET_KEYS + "|" + RD.NONCE_KEYS + "|" + RN._ERR_SECRET_KEYS).split("|")})
        words = RN._ERR_AUTH_WORDS.split("|")
        first = [(k, sep) for k in ("password", "PassWord", "api-key", "token", "nonce", "security", "pw", "cookie", "authorization: Bearer", "bearer")
                 for sep in ("=", ": ", " => ", "=> string(8) ", "]=> string(8) ", " ")]
        second = [(k, sep) for k in keys for sep in ("=", ": ", " = ", " => ")] + [(w, " ") for w in words]
        for key, sep in first:
            for key2, sep2 in second:
                message = "Error: " + key + sep + key2 + sep2 + "OnlyLetters"
                text, n = FT.clean_text(message)
                self.assertNotIn("OnlyLetters", text, message)
                self.assertGreater(n, 0, message)
                self.assertEqual(FT.clean_text(text), (text, 0), message)

    def test_a_masked_value_is_not_masked_again(self):
        # `security` is a key of redact.py only: it took its own `(secret)` for a value, the text grew each pass and all of it was lost as `(x)`.
        self.assertEqual(FT.clean_text("Error: security: OnlyLetters"), ("Error: security: (secret)", 1))
        self.assertEqual(FT.clean_text("Error: security: (secret)"), ("Error: security: (secret)", 0))
        self.assertNotIn("OnlyLetters", FT.clean_text("Error: security: (secretOnlyLetters")[0])

    def test_each_part_of_a_key_list_compiles_alone(self):
        # failure_text.py splits these lists at `|`. A group such as `pass(?:word|wd)` would break that split.
        for name, keys in (("SECRET_KEYS", RD.SECRET_KEYS), ("NONCE_KEYS", RD.NONCE_KEYS), ("_ERR_SECRET_KEYS", RN._ERR_SECRET_KEYS), ("_ERR_AUTH_WORDS", RN._ERR_AUTH_WORDS)):
            for part in keys.split("|"):
                with self.subTest(name=name, part=part):
                    self.assertTrue(part)
                    re.compile(part)

    def test_a_host_or_an_address_in_any_position_is_masked(self):
        for target in TARGETS:
            for around in AROUND:
                value = around % target
                for message in ("Error: got %s now" % value, "Error: x\nExpected: %s" % value, "Error: " + value):
                    text, n = FT.clean_text(message)
                    self.assertNotRegex(text, r"acct-name|azure|203\.0\.113", message)
                    self.assertGreater(n, 0, message)
                path, n = FT.clean_path("/%s/x" % value)
                self.assertNotRegex(path, r"acct-name|azure|203\.0\.113", value)
        for message in ("Error: x.localhost", "Error: localhost_a", "Error: ip:2001:db8:85a3:0:0:8a2e:370:7334", "Error: at 2001:db8:85a3:0:0:8a2e:370:7334: refused", "Error: ip:2001:db8::8a2e:370:7334"):
            self.assertNotRegex(FT.clean_text(message)[0], r"localhost|8a2e", message)

    def test_the_stem_mask_knows_the_name_of_a_box_and_of_its_site(self):
        for name in ("cqab12p-b01", "cqab12pb01a", "wp-cqab12pb01a", "wp-wfp-cqab12wb02a-media", "wp-cqab12pa"):
            self.assertIsNotNone(FT._STEM.search(name), name)
        self.assertIsNone(FT._STEM.search("cqabcdpending"))

    def test_the_proof_of_a_fixed_point_counts_nothing(self):
        bits = ["curl -u admin:hunter2", "wget --user u:pw", "-uname:value", "Error:", "Expected:", "password=", "token: 'abc def'", "Authorization: Basic", "Cookie: a=b", "nonce=abc123", "(secret)", "(x)",
                "***", "1234.5.6.7", "1.2.3.4567", ".workers.dev", "u:pw@host.tld", "https://a.b/c?d=1#e", "\n", " ", "=", ":", "/", ".", "a.b.co", "10.0.0.1", "2001:db8::1", "x" * 30, "A1" * 8, "@", "%40", "\"", "'"]
        rng = random.Random(4176)
        for _ in range(4000):
            message = rng.choice(["", " "]).join(rng.choice(bits) for _ in range(rng.randint(1, 8)))
            text, _n = FT.clean_text(message)
            self.assertEqual(FT.clean_text(text), (text, 0), repr(message))
            self.assertFalse(FT.residue(text), repr(message))   # what the filter gives, the parser takes: no box text turns its arm into REFUSED

    def test_a_real_expect_failure_keeps_its_reason(self):
        text, masked = FT.clean_text(VISIBLE)
        self.assertEqual((text, masked), ("Error: expect(locator).toBeVisible() failed / Expected: visible / Error: element(s) not found", 0))
        self.assertEqual(FT.classify("failed", VISIBLE), "other")
        thrown = "{\n  code: 'write_loss',\n  message: 'The request did not complete.',\n  data: { status: 503 }\n}"
        self.assertEqual(FT.clean_text(thrown)[0], "message: The request did not complete. ,")

    def test_a_time_limit_is_not_a_wrong_value(self):
        self.assertEqual(FT.classify("failed", "TimeoutError: locator.click: Timeout 10000ms exceeded."), "timeout")
        self.assertEqual(FT.classify("failed", '\x1b[31m"beforeAll" hook timeout of 120000ms exceeded.\x1b[39m'), "timeout")
        self.assertEqual(FT.classify("timedOut", "Error: anything"), "timeout")
        wrong = "Error: \x1b[2mexpect(\x1b[22mlocator\x1b[2m).\x1b[22mtoHaveText(expected) failed\n\nExpected: \"a\"\nReceived: \"b\"\nTimeout: 10000ms\n\nCall log:\n  - with timeout 10000ms"
        self.assertEqual(FT.classify("failed", wrong), "other")
        self.assertIn('Expected: a / Received: b', FT.clean_text(wrong)[0])
        self.assertEqual(FT.classify("failed", "Error: Timed out 5000ms waiting for expect(locator).toHaveText(expected)"), "other")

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
        self.assertEqual(got["failures"][0].pop("full")["elements"], [])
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


class BoxRepeats(unittest.TestCase):
    """#4807: the lines of the failed repeats on the box. Two failed tests, "a" and "b"; each repeat of each one failed with `message`."""

    VALUE = "Dummy" + "KnownValue2026"   # a made value the box holds

    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d, True)
        os.mkdir(os.path.join(self.d, "counted"))

    def put(self, name, data):
        with open(os.path.join(self.d, name), "wb") as f:
            f.write(data)
        return os.path.join(self.d, name)

    def built(self, message="Error: x", tries=5, recording="off"):
        """The box form of the report, and the counted reports each load of the repeat step read. `tries`: of "a"; "b" has 5."""
        report_path = self.put("report.json", report([("a", result("Error: x")), ("b", result("Error: x"))]))
        names = [f["name"] for f in S.extract(report([("a", result("Error: x")), ("b", result("Error: x"))]))["failures"]]
        self.put("plan.json", json.dumps({"names": [{"name": n, "reason": ""} for n in names], "unreadable": 0}).encode())
        for i, title in enumerate(("a", "b"), 1):
            doc = json.loads(report([(title, result(message))] * (tries if i == 1 else 5)))
            if recording is not None:
                doc["config"] = {"metadata": {"pfRecording": recording}}
            self.put("counted/name-%d.json" % i, json.dumps(doc).encode())
        loaded, real = [], BOX.RP._load
        with mock.patch.object(BOX.RP, "_load", lambda path, limit: loaded.append(os.path.basename(path)) or real(path, limit)):
            out = json.loads(BOX.build(report_path, RD.all_forms([self.VALUE]), self.d))
        return out, [n for n in loaded if n.startswith("name-")]

    def lines(self, out):
        return [len(f["repeats"]) for f in out["failures"]]

    def test_each_failed_repeat_has_a_line(self):
        out, loaded = self.built()
        self.assertEqual((self.lines(out), out["masked"], loaded), ([5, 5], 0, ["name-1.json", "name-2.json"]))

    def test_the_masked_figure_counts_the_masks_of_the_repeat_lines(self):
        out, _ = self.built("Error: token %s leaked at %s" % (self.VALUE, P["ipv4"]))
        self.assertEqual(out["failures"][0]["repeats"][0]["text"], "Error: token (secret) leaked at (ip)")
        self.assertEqual(out["masked"], 20)   # 2 masks, 5 lines, 2 names; the lines of the first run have none

    def test_a_file_that_is_refused_with_the_lines_is_made_without_them(self):
        bad = [(9, result("Error: at %s" % self.VALUE))]   # run 9 is out of the closed schema
        with mock.patch.object(BOX.RP, "failed_tries", lambda *a, **k: [(n, "media/upload.spec.ts", bad) for n in ("media/upload.spec.ts > a", "media/upload.spec.ts > b")]):
            out, _ = self.built()
        self.assertEqual((self.lines(out), out["masked"], len(out["failures"])), ([0, 0], 0, 2))

    def test_after_the_budget_no_report_is_read(self):
        with mock.patch.object(BOX.time, "monotonic", side_effect=[0.0] + [BOX.REPEAT_BUDGET_S + 1.0] * 50):
            out, loaded = self.built()
        self.assertEqual((self.lines(out), loaded), ([0, 0], []))

    def test_the_budget_keeps_the_lines_made_before_it_ran_out(self):
        clock = iter([0.0] + [1.0] * 6)   # the start, then one look before the first report and one before each of its 5 lines
        with mock.patch.object(BOX.time, "monotonic", side_effect=lambda: next(clock, BOX.REPEAT_BUDGET_S + 1.0)):
            out, loaded = self.built()
        self.assertEqual((self.lines(out), loaded), ([5, 0], ["name-1.json"]))

    def test_each_line_has_the_record_of_its_own_message(self):
        out, _ = self.built(strict(*BROKEN))
        for r in out["failures"][0]["repeats"]:
            self.assertEqual((r["full"]["sha"], len(r["full"]["elements"])), (hashlib.sha256(strict(*BROKEN).encode()).hexdigest(), 2))
        self.assertEqual(out["failures"][0]["full"]["sha"], hashlib.sha256(b"Error: x").hexdigest())

    def test_the_repeats_and_the_first_run_share_one_time_budget(self):
        clock, real = [0.0], FT.fingerprint

        def slow(message, forms=()):
            clock[0] += 1.0
            return real(message, forms)

        with mock.patch.object(FT, "fingerprint", slow), mock.patch.object(S.time, "perf_counter", lambda: clock[0]):
            out, _ = self.built()
        rows = [r for f in out["failures"] for r in [f] + f["repeats"]]
        self.assertEqual((self.lines(out), len(rows), sum(r["full"]["sha"] != "unread" for r in rows)), ([5, 5], 12, 5))

    def test_a_box_file_over_its_cap_drops_the_record_before_a_line(self):
        with mock.patch.object(S, "MAX_BYTES", 2200):
            out, _ = self.built()
        self.assertEqual((self.lines(out), "full" in out["failures"][0], "full" in out["failures"][0]["repeats"][0]), ([5, 5], False, False))

    def test_a_counted_report_without_recording_off_gives_no_line(self):
        for recording in ("on", None):
            self.assertEqual(self.lines(self.built(recording=recording)[0]), [0, 0], recording)

    def test_a_counted_report_with_more_than_5_tries_costs_the_lines_of_its_name_only(self):
        self.assertEqual(self.lines(self.built(tries=6)[0]), [0, 5])


def strict(*elements):
    """A strict mode violation as Playwright writes it, with one element line for each of `elements`."""
    return ("Error: locator.waitFor: Error: strict mode violation: getByRole('alert') resolved to %d elements:\n" % len(elements)
            + "".join("    %d) %s\n" % (i, e) for i, e in enumerate(elements, 1)) + "\nCall log:\n  - waiting for getByRole('alert')\n    1) <p>not an element line</p>\n")


COUNT_ALERT = ('<div role="alert">Added to cart</div>', '<p role="alert" class="woocommerce-result-count">Showing all 12 results</p>')
BROKEN = ('<div role="alert">There was an error adding to the cart</div>', '<div role="alert">Database error</div>')


class FullMessage(unittest.TestCase):
    """#4808: the record of the whole message. It judges nothing."""

    def full(self, message, forms=()):
        return S.extract(report([("t", result(message))]), 0, forms)["failures"][0]["full"]

    def test_two_messages_with_one_text_have_two_fingerprints(self):
        a, b = strict(*COUNT_ALERT), strict(*BROKEN)
        self.assertEqual(FT.clean_text(a)[0], FT.clean_text(b)[0])
        one_, two = self.full(a), self.full(b)
        self.assertEqual((one_["sha"], one_["length"]), (hashlib.sha256(a.encode()).hexdigest(), len(a)))
        self.assertNotEqual(one_["sha"], two["sha"])
        self.assertTrue(SR.same_print(one_, self.full(a)))
        self.assertFalse(SR.same_print(one_, two))

    def test_the_end_of_a_long_message_is_hashed(self):
        head = "Error: x\n" + "word " * 1500
        self.assertNotEqual(self.full(head + "one")["sha"], self.full(head + "two")["sha"])

    def test_the_element_lines_of_a_strict_mode_error(self):
        got = self.full(strict(*COUNT_ALERT))["elements"]
        self.assertEqual(len(got), 2)
        self.assertIn("Added to cart", got[0])
        self.assertIn("Showing all 12 results", got[1])
        self.assertEqual(len(self.full(strict(*["<b>x</b>"] * 9))["elements"]), 4)
        self.assertEqual(self.full("Error: x\n    1) <p>y</p>")["elements"], [])
        for e in self.full(strict("<a href=\"https://%s/x\">%s</a>" % (P["host"], P["mail"])))["elements"]:
            assert_clean(self, e)

    def test_a_message_with_a_secret_has_no_fingerprint(self):
        value = BoxRepeats.VALUE
        cases = {"a known value": "Error: saw " + value, "encoded": "Error: saw " + "".join("%%%02x" % ord(c) for c in value), "a password": "Error: x\n" + "y " * 3000 + "password=" + P["password"],
                 "a nonce": "Error: /a?_wpnonce=" + P["nonce"], "a bearer": "Error: Authorization: Bearer " + P["bearer"], "split by a colour code": "Error: saw " + value[:4] + ESC + "[31m" + value[4:]}
        for why, message in cases.items():
            self.assertEqual({k: v for k, v in self.full(message, RD.all_forms([value])).items() if k != "elements"}, {"sha": "secret", "length": None}, why)

    def test_a_message_that_cannot_be_read_has_no_fingerprint(self):
        for res in ({"status": "failed", "duration": 1}, result("  "), result("x " * 50001)):
            got = S.extract(report([("t", res)]))["failures"][0]["full"]
            self.assertEqual((got["sha"], got["length"]), ("unread", None))

    def test_a_message_over_the_length_the_masks_read_has_no_fingerprint(self):
        at = ("Error: x\n" + "y " * 4000)[:8000]
        self.assertEqual((self.full(at)["length"], FT.FULL_MAX), (8000, 8000))
        self.assertEqual(self.full(at + "z"), {"sha": "unread", "length": None, "elements": []})
        self.assertEqual(self.full(strict(*BROKEN) + "y " * 4000)["elements"], [])

    def test_an_element_line_has_no_value_attribute_and_no_application_password(self):
        cases = {'<input value="hunter">': "hunter", '<input value="correct horse battery" type="text">': "horse", "<input value='correct horse'>": "horse",
                 '<input value = "say "mellon" friend">': "friend", '<input value="an open end': "open", "<input value=hunter>": "hunter",
                 "<code>abcd EFGH ijkl MNOP qrst UVWX</code>": "EFGH"}
        for element, hidden in cases.items():
            got = S.extract(report([("t", result(strict(element)))]))
            line = got["failures"][0]["full"]["elements"][0]
            self.assertNotIn(hidden, line, element)
            self.assertIn("(secret)", line, element)
            self.assertEqual(FT.clean_text(line), (line, 0), element)
            self.assertGreater(got["masked"], 0, element)
        kept = self.full(strict("<input value=\"hunter\"/> aka getByLabel('Name')"))["elements"][0]
        self.assertIn("aka getByLabel( Name )", kept)

    def test_the_records_of_a_box_file_stop_at_the_time_budget_and_the_summary_goes_on(self):
        at = ("Error: x\n" + "y " * 4000)[:8000]
        tests = [("a%d" % i, result(at + "z")) for i in range(3)] + [("t%02d" % i, result(at)) for i in range(60)]
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        path = os.path.join(d, "report.json")
        with open(path, "wb") as f:
            f.write(report(tests))
        clock, real = [0.0], FT.fingerprint

        def slow(message, forms=()):
            clock[0] += 1.0
            return real(message, forms)

        with mock.patch.object(FT, "fingerprint", slow), mock.patch.object(S.time, "perf_counter", lambda: clock[0]):
            raw = BOX.build(path, ())
        sec = one(raw)
        self.assertEqual((sec["state"], len(sec["failures"]), sec["over"]), ("READ", 60, 3))
        self.assertTrue(all(f["text"] for f in sec["failures"]))
        shas = [f["full"]["sha"] for f in sec["failures"]]
        self.assertEqual(shas, ["unread"] * 3 + [hashlib.sha256(at.encode()).hexdigest()] * 2 + ["unread"] * 55)

    def test_collect_holds_the_fingerprint_to_the_values_of_the_job(self):
        value = "ab12" * 16
        full = {"sha": value, "length": 3, "elements": []}
        data = box([failure(full=full, repeats=[again(full=full)])])
        sec = S.read_box({"summary-wp.json": data}, ["wp"], {"wp": listed(data)}, forms=(value,))["wp"]
        self.assertEqual((sec["state"], sec["masked"]), ("READ", 2))
        for row in (sec["failures"][0], sec["failures"][0]["repeats"][0]):
            self.assertEqual(row["full"], {"sha": "secret", "length": None, "elements": []})

    def test_a_missing_value_is_never_equal(self):
        have = {"sha": "a" * 64, "length": 3, "elements": []}
        for x in (None, {"sha": "secret", "length": None, "elements": []}, {"sha": "unread", "length": None, "elements": []}):
            self.assertFalse(SR.same_print(x, x), x)
            self.assertFalse(SR.same_print(have, x), x)
        self.assertFalse(SR.same_print(have, dict(have, length=4)))

    def test_collect_holds_the_record_to_a_closed_form(self):
        good = {"sha": "a" * 64, "length": 3, "elements": ["x"]}
        sec = one(box([failure(full=dict(good, elements=["at " + P["ipv4"]]), repeats=[again(full=good)])]))["failures"][0]
        self.assertEqual((sec["full"]["elements"], sec["repeats"][0]["full"]), (["at (ip)"], good))
        old = one(box([failure(repeats=[again()])]))
        self.assertEqual((old["state"], "full" in old["failures"][0], "full" in old["failures"][0]["repeats"][0]), ("READ", False, False))
        bad = {"a short sha": dict(good, sha="a" * 63), "another word": dict(good, sha="maybe"), "no length": dict(good, length=None), "a length of 0": dict(good, length=0),
               "a length over the cap": dict(good, length=8001), "a length beside a word": dict(good, sha="secret"), "five elements": dict(good, elements=["x"] * 5),
               "an element of no type": dict(good, elements=[1]), "a key": dict(good, extra=1), "not a dict": []}
        for why, full in bad.items():
            self.assertEqual(one(box([failure(full=full)]))["state"], "REFUSED", why)
            self.assertEqual(one(box([failure(repeats=[again(full=full)])]))["state"], "REFUSED", why)

    def test_the_record_is_dropped_before_a_repeat_line(self):
        full = {"sha": "a" * 64, "length": 3, "elements": [("y " * 60).strip()] * 4}
        sec = {"state": "READ", "over": 0, "masked": 0, "failures": [failure(name="n%02d" % i, full=full, repeats=[again(run=n, full=full) for n in range(1, 6)]) for i in range(20)]}
        with mock.patch.object(S, "MAX_BYTES", 30000):
            got = S.open_summary(S.seal_summary(RUN, "cqab12p-b01", {"wp": sec}, b"k" * 32), b"k" * 32, RUN, "cqab12p-b01")
        rows = got["wp"]["failures"]
        self.assertEqual((len(rows), len(rows[0]["repeats"]), "full" in rows[0], "full" in rows[0]["repeats"][0]), (20, 5, False, False))


class Collect(unittest.TestCase):
    def test_the_repeat_lines_are_a_closed_form_and_are_masked_again(self):
        sec = one(box([failure(repeats=[again(text="Error: at " + P["ipv4"]), again(run=2)])]))["failures"][0]
        self.assertEqual([r["text"] for r in sec["repeats"]], ["Error: at (ip)", "x"])
        old = failure()
        del old["repeats"]   # a box of an older commit
        self.assertEqual(one(box([old]))["failures"][0]["repeats"], [])
        bad = {"a sixth": [again(run=n) for n in (1, 2, 3, 4, 5, 5)], "run 0": [again(run=0)], "run 6": [again(run=6)], "twice": [again(), again()],
               "order": [again(run=2), again()], "class": [again(**{"class": "evil"})], "line": [again(line=0)], "a key": [again(extra=1)],
               "no key": [{"run": 1, "class": "other", "line": 1}], "text type": [again(text=1)], "not a list": {}}
        for why, repeats in bad.items():
            self.assertEqual(one(box([failure(repeats=repeats)]))["state"], "REFUSED", why)

    def test_the_signed_object_drops_the_repeat_lines_before_a_section(self):
        many = [again(run=n, text=("y " * 60).strip()) for n in range(1, 6)]
        sec = {"state": "READ", "over": 0, "masked": 0, "failures": [failure(name="n%02d" % i, repeats=many) for i in range(60)]}
        with mock.patch.object(S, "MAX_BYTES", 30000):
            got = S.open_summary(S.seal_summary(RUN, "cqab12p-b01", {"wp": sec}, b"k" * 32), b"k" * 32, RUN, "cqab12p-b01")
        self.assertEqual((got["wp"]["state"], len(got["wp"]["failures"]), got["wp"]["failures"][0]["repeats"]), ("READ", 60, []))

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

    def test_a_name_or_a_count_that_the_names_do_not_hold_is_refused(self):
        held = {"state": "READ", "names": ["a.spec.ts > t"], "unreadable": 2}
        self.assertEqual(one(box([failure()], over=2), names=held)["state"], "READ")
        cases = {"a name that did not fail": (box([failure(name="zz.spec.ts > never failed")], over=2), held),
                 "no failure beside three named": (box([]), held),
                 "one more than named": (box([failure()], over=3), held),
                 "names not read": (box([failure()]), {"state": "PARSE", "names": [], "unreadable": 0}),
                 "no names for the arm": (box([failure()]), {})}
        for why, (data, names) in cases.items():
            self.assertEqual(one(data, names=names), SR.no_read("REFUSED"), why)
        self.assertEqual(S.read_box({"summary-wp.json": box([failure()])}, ["wp"], None)["wp"], SR.no_read("REFUSED"))

    def test_a_box_form_has_a_time_budget(self):
        clock = [0.0]

        def tick():
            clock[0] += S.ARM_BUDGET_S / 2.5
            return clock[0]
        real, S.time.monotonic = S.time.monotonic, tick
        try:
            sec = one(box([failure(name="n%d" % i) for i in range(5)]))
        finally:
            S.time.monotonic = real
        self.assertEqual(sec, SR.no_read("REFUSED"))

    def test_the_version_is_the_integer_1(self):
        for v in (b"1.0", b"true", b"2"):
            self.assertEqual(one(b'{"v":%s,"failures":[],"over":0,"masked":0}' % v), SR.no_read("REFUSED"), v)
        env = json.loads(S.seal_summary(RUN, "cqab12p-b01", {"wp": one(box([]))}, b"k" * 32))
        for v in (1.0, True):
            body = dict(env["state"], v=v)
            with self.assertRaises(Refused):
                S.open_summary(S._canon({"state": body, "mac": S._mac(b"k" * 32, body)}), b"k" * 32, RUN, "cqab12p-b01")

    def test_states_and_precedence(self):
        good = box([failure()])
        self.assertEqual(one(None)["state"], "NO_SUMMARY")
        self.assertEqual(one(good + b" " * S.MAX_BYTES)["state"], "OVER_CAP")
        self.assertEqual(one(good, deadline=True)["state"], "DEADLINE")
        self.assertEqual(one(good, scan="hold")["state"], "SCAN_HOLD")
        self.assertEqual(S.read_box({"summary-wp.json": good, "summary-wp.json.bad": b"1"}, ["wp"], {"wp": listed(good)})["wp"]["state"], "REFUSED")
        self.assertEqual(S.read_box(None, ["wc", "wp", "nope"], {}), {"wp": SR.no_read("NO_SUMMARY"), "wc": SR.no_read("NO_SUMMARY")})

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
        path, text = S.summary_file("cqab12", "2026-12-26", "a" * 40, "round", [row], names_file())
        self.assertEqual(path, "/".join([SR.SUMMARY_DIR, "cqab12" + ".md"]))
        self.assertEqual(SR.parse_text(text.encode())["sections"][("w-kind-a", "wp")]["failures"], [failure()])
        for rows in ([row, row], [dict(row, extra=1)], [dict(row, failures=[failure(text=P["host"])])], [{}], []):
            with self.assertRaisesRegex(ValueError, "OUT_SUMMARY"):
                S.summary_file("cqab12", "2026-12-26", "a" * 40, "round", rows, names_file())
        for bad in (b"", names_file(date="2026-12-25")):
            with self.assertRaisesRegex(ValueError, "OUT_SUMMARY"):
                S.summary_file("cqab12", "2026-12-26", "a" * 40, "round", [row], bad)

    def test_the_results_pr_never_writes_what_ci_refuses(self):
        row = dict(one(box([failure()])), tier="w-kind-a", arm="wp")
        for names in (names_file(names=("another",)), names_file(unreadable=4), names_file(tier="w-b-dosql")):
            _, text = S.summary_file("cqab12", "2026-12-26", "a" * 40, "round", [row], names)
            run = SR.parse_text(text.encode())
            self.assertEqual(run["sections"][("w-kind-a", "wp")], SR.no_read("REFUSED"))
            SR.check_names(run, FR.parse_text(names))

    def test_the_extractor_counts_as_the_names_reader_does(self):
        data = report([("t%03d" % i, result("Error: x")) for i in range(75)] + [("z" * 900, result("Error: x")), ("t000", result("Error: x"))])
        sec = one(json.dumps(S.extract(data)).encode(), names=S.FL.read_report(data))
        self.assertEqual((sec["state"], len(sec["failures"]), sec["over"]), ("READ", 60, 17))


if __name__ == "__main__":
    unittest.main()

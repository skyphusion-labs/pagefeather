import base64, json, os, re, unittest, urllib.parse
import sys
from unittest.mock import patch
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _h import b, par, mk, B4Case, FakeCF, ok, H, PAID, FREE, OUT

TOK = "cf-box-token-AbCdEf0123456789-ZyXwVu9876543210"
AZPW = "AzAdminPw0123456789abcdefghijklmnopQRSTUVWxyz0123"   # 49 letters and digits (R2 ernst 2: nothing else is allowed)
LIVE = "pf-mysql-test.mysql.database.azure.com"
GROUPS = {"g1": {"name": "Workers Scripts Write", "scopes": [b.ACCT_SCOPE]}, "g2": {"name": "Workers R2 Storage Write", "scopes": [b.ACCT_SCOPE]},
          "gz": {"name": "Zone Read", "scopes": [b.ZONE_SCOPE]}, "gps": {"name": "Hyperdrive PlanetScale Setup", "scopes": [b.ACCT_SCOPE]},
          "gt": {"name": "API Tokens Write", "scopes": [b.ACCT_SCOPE]}}
ALLOW = {"Workers Scripts Write", "Workers R2 Storage Write", "Zone Read", "Hyperdrive PlanetScale Setup", "API Tokens Write"}


def pol(*gids, res=None):
    return {"policies": [{"effect": "allow", "resources": {res or b.ACCT_KEY: "*"}, "permission_groups": [{"id": g} for g in gids]}]}


class Names(B4Case):
    def test_no_old_sprint_text_in_the_shipped_files(self):
        for fn in ("broker.py", "parallel.py", "make_lead_baselines.py"):
            self.assertNotIn("pi" + "1211", open(os.path.join(OUT, fn)).read().lower(), fn)

    def test_no_laptop_path_account_id_or_zone_in_the_shipped_files(self):
        """MUST 1: a public repo holds no laptop path, no account id and no host. The real ids are lead data (lanes.json), never code."""
        bad = ("/Users/", "32ce15b8", "b7fc7545", "428815a4", "pftest-75dlo", "pfhost-wk9jk")
        for fn in ("broker.py", "parallel.py", "make_lead_baselines.py", "run_tests.py", "README.md"):
            if not os.path.exists(os.path.join(OUT, fn)):
                continue
            text = open(os.path.join(OUT, fn)).read()
            for needle in bad + (("fabcb25d",) if fn not in ("parallel.py", "README.md") else ()):
                self.assertNotIn(needle, text, "%s holds %s" % (fn, needle))

    def test_sprint_names(self):
        self.assertEqual(b.SPRINT, "mr1214"); self.assertEqual(b.UA, "conformance-broker/6")
        self.assertTrue(par.STEM_RE.fullmatch("mr1214p-b07")); self.assertFalse(par.STEM_RE.fullmatch("rc1212-b07")); self.assertFalse(par.STEM_RE.fullmatch("mr1214-b07"))
        self.assertTrue(b.LOG.endswith("/log")); self.assertEqual(b.PREFIX, "mr1214p-"); self.assertEqual(b.RESULTS_BUCKET, "mr1214p-results")
        body = {"name": "mr1214p-b01-cf", "expires_on": b.iso(1.8e9 + 3600)}
        b.check_token_body(body, 1.8e9)
        # Box names use the two ASCII digits emitted by the launcher.
        for digits in ("０１", "١٢", "0１"):
            stem = "mr1214p-b" + digits
            self.assertIsNone(par.STEM_RE.fullmatch(stem))
            self.assertIsNone(b.RUN_TOKEN_NAME.fullmatch(stem + "-cf"))
            with self.assertRaises(b.Refused):
                b._stem_of_lane(stem)
            with self.assertRaises(b.Refused):
                b.check_token_body(dict(body, name=stem + "-cf"), 1.8e9)
        for bad in ("pi" + "1211-b01-cf", "rc1212-b01-cf", "mr1214w-b01-cf", "mr1214p-b01", "mr1214p-b01-cf-x", "mr1214p-cf"):
            with self.assertRaises(b.Refused, msg=bad): b.check_token_body(dict(body, name=bad), 1.8e9)

    def test_configure_lane_reads_everything_from_lanes_json(self):
        self.assertEqual((b.JOB, b.JOB_ACCT, b.RESULTS_ACCT), ("p", PAID, FREE)); self.assertEqual(b.ZONE_ID, self.lanes.accounts[PAID]["zone_id"])
        self.lane("w"); self.assertEqual((b.JOB, b.PREFIX, b.RESULTS_BUCKET, b.ZONE_ID), ("w", "mr1214w-", "mr1214w-results", None))
        with self.assertRaises(b.Refused): b.configure_lane(self.lanes, "x")   # a lane that is not in the file


class ResultsAccount(B4Case):
    def test_results_account_is_in_no_lane(self):
        self.assertEqual((b.JOB_ACCT, b.RESULTS_ACCT), (PAID, FREE)); self.assertNotIn(b.RESULTS_ACCT, self.lanes.lane_accounts())
        self.lane("w"); self.assertEqual((b.JOB_ACCT, b.RESULTS_ACCT), (PAID, FREE))
        for name in ("p", "w"):   # one bucket per lane, each on the results account
            self.assertEqual(self.lanes.lane(name).results_bucket, "mr1214%s-results" % name)

    def test_assert_split_goes_red(self):
        b.RESULTS_ACCT = b.JOB_ACCT
        with self.assertRaises(b.Refused): b.assert_split()
        self.lane("p"); b.RESULTS_BUCKET = "mr1214w-results"   # another lane's bucket
        with self.assertRaises(b.Refused): b.assert_split()
        self.lane("p"); b.RESULTS_BUCKET = "rc1212-box-results"
        with self.assertRaises(b.Refused): b.assert_split()
        self.lane("p"); b.JOB_ACCT = FREE   # a job account that is not the lane's
        with self.assertRaises(b.Refused): b.assert_split()
        self.lane("p"); b.LANES = None
        with self.assertRaises(b.Refused): b.assert_split()

    def test_lanes_json_refuses_a_results_account_that_is_a_lane_account(self):
        obj = b.synthetic_lanes_obj(os.path.join(self.tmp, "run"))
        obj["results"]["account"] = PAID
        with self.assertRaises(b.Refused): par.parse_lanes(obj)
        obj = b.synthetic_lanes_obj(os.path.join(self.tmp, "run"))
        obj["declared"]["l"]["account"] = FREE
        with self.assertRaises(b.Refused): par.parse_lanes(obj)
        obj = b.synthetic_lanes_obj(os.path.join(self.tmp, "run"))
        obj["results"]["buckets"]["p"] = "Bad_Bucket"   # the bucket name is a plain bucket name
        with self.assertRaises(b.Refused): par.parse_lanes(obj)
        obj = b.synthetic_lanes_obj(os.path.join(self.tmp, "run"))
        obj["results"]["buckets"].pop("w")   # one bucket per lane
        with self.assertRaises(b.Refused): par.parse_lanes(obj)

    def test_every_presign_asserts_the_split_and_the_lane_prefix(self):
        ep = "https://%s.r2.cloudflarestorage.com" % b.RESULTS_ACCT
        key = "/" + b.RESULTS_BUCKET + "/box/mr1214p-b01/k"
        self.assertIn("X-Amz-Signature", b._sign("GET", key, {}, ep, "kid", "secret", stem="mr1214p-b01"))
        self.assertIn("X-Amz-Signature", b._sign("GET", "/" + b.RESULTS_BUCKET, {"prefix": "box/mr1214p-b01/"}, ep, "kid", "secret", stem="mr1214p-b01"))
        b.RESULTS_ACCT = b.JOB_ACCT
        with self.assertRaises(b.Refused): b._sign("GET", key, {}, ep, "kid", "secret", stem="mr1214p-b01")
        self.lane("p")
        for path, q in (("/another-bucket/k", {}), ("/" + b.RESULTS_BUCKET + "-2/k", {}), ("/" + b.RESULTS_BUCKET + "/k", {}), ("/" + b.RESULTS_BUCKET + "/box/mr1214w-b01/k", {}),
                        ("/" + b.RESULTS_BUCKET, {}), ("/" + b.RESULTS_BUCKET, {"prefix": "box/mr1214w-"}), ("/" + b.RESULTS_BUCKET, {"prefix": "box/"})):
            with self.assertRaises(b.Refused, msg=(path, q)): b._sign("GET", path, q, ep, "kid", "secret", stem="mr1214p-b01")

    def test_presign_refuses_a_sibling_even_in_the_same_lane(self):
        ep = "https://%s.r2.cloudflarestorage.com" % b.RESULTS_ACCT
        root = "/" + b.RESULTS_BUCKET
        stem = "mr1214p-b01"
        for path, query in ((root, {"prefix": "box/mr1214p-b02/"}),
                            (root + "/box/mr1214p-b02/x", {}),
                            (root + "/box/mr1214p-b010/x", {}),
                            (root + "/box/mr1214p-b01/../mr1214p-b02/x", {})):
            with self.subTest(path=path), self.assertRaises(b.Refused):
                b._sign("GET", path, query, ep, "kid", "secret", stem=stem)

    def test_results_target_checks_follow_the_lane(self):
        for name in ("p", "w"):
            self.lane(name)
            self.assertTrue(b.check_results_target("https://%s.r2.cloudflarestorage.com" % b.RESULTS_ACCT, b.RESULTS_BUCKET))
            with self.assertRaises(b.Refused): b.check_results_target("https://%s.r2.cloudflarestorage.com" % b.JOB_ACCT, b.RESULTS_BUCKET)
            with self.assertRaises(b.Refused): b.check_results_target("https://%s.r2.cloudflarestorage.com" % b.RESULTS_ACCT, "other")
            with self.assertRaises(b.Refused): b.check_results_target("https://%s.r2.cloudflarestorage.com" % b.RESULTS_ACCT, "mr1214%s-results" % ("w" if name == "p" else "p"))
            with self.assertRaises(b.Refused): b.check_results_target("http://%s.r2.cloudflarestorage.com" % b.RESULTS_ACCT, b.RESULTS_BUCKET)

    def test_no_minted_policy_names_the_results_account(self):
        self.assertGreater(b.check_scopes(pol("g1"), GROUPS, ALLOW), 0)
        with self.assertRaises(b.Refused): b.check_scopes(pol("g1", res="com.cloudflare.api.account.%s" % b.RESULTS_ACCT), GROUPS, ALLOW)
        two = pol("g1"); two["policies"].append(pol("g2", res="com.cloudflare.api.account.%s" % b.RESULTS_ACCT)["policies"][0])
        with self.assertRaises(b.Refused): b.check_scopes(two, GROUPS, ALLOW)
        now = 1.8e9; req = pol("g1")["policies"]
        good = {"expires_on": b.iso(now + 3600), "policies": req}
        self.assertIsNone(b.check_minted(good, GROUPS, now, req))
        bad = {"expires_on": b.iso(now + 3600), "policies": req + pol("g2", res="com.cloudflare.api.account.%s" % b.RESULTS_ACCT)["policies"]}
        with self.assertRaises(b.Refused): b.check_minted(bad, GROUPS, now, bad["policies"])

    def test_results_bucket_is_the_lanes_own(self):
        self.assertEqual(b.load_results_bucket(), {"bucket": "mr1214p-results", "account": FREE})
        self.lane("w"); self.assertEqual(b.load_results_bucket(), {"bucket": "mr1214w-results", "account": FREE})
        b.RESULTS_BUCKET = "rc1212-box-results"
        with self.assertRaises(b.Refused): b.load_results_bucket()

    def test_a_lane_without_a_zone_refuses_every_zone_resource(self):
        zone = pol("gz", res=b.zone_key())
        self.assertGreater(b.check_scopes(zone, GROUPS, ALLOW), 0)   # lane p has the test zone
        with self.assertRaises(b.Refused): b.check_scopes(pol("gz"), GROUPS, ALLOW)   # a zone group on the account resource
        self.lane("w")
        with self.assertRaises(b.Refused): b.check_scopes(pol("gz", res="com.cloudflare.api.account.zone.%s" % self.lanes.accounts[PAID]["zone_id"]), GROUPS, ALLOW)
        with self.assertRaises(b.Refused): b.check_scopes(pol("gz"), GROUPS, ALLOW)
        with self.assertRaises(b.Refused): b.validate_creds({"CLOUDFLARE_API_TOKEN": TOK, "CLOUDFLARE_ACCOUNT_ID": PAID, "WFP_SAAS_ZONE_ID": self.lanes.accounts[PAID]["zone_id"]}, ())
        kz = {"z": {"cf": dict(zone, life_s=3600), "doc": "d"}}
        with self.assertRaises(b.Refused): b.validate_kinds_static(kz)
        self.lane("p"); b.validate_kinds_static({"z": {"cf": dict(pol("gz", res=b.zone_key()), life_s=3600), "doc": "d"}})


class AccountMint(B4Case):
    """Every lane mints ACCOUNT tokens (no box token is a user token, MUST 8): mint at /accounts/<id>/tokens, read back, confirm 401."""

    def test_account_token_mint_readback_and_401_confirm(self):
        self.lead("mint.tok", "mint-cred-value-0123456789abcdef\n")
        b.ALLOW = ALLOW
        cfg = pol("g1", "g2")
        tid = H("9")
        made = {}
        base = "/accounts/%s/tokens" % PAID

        def cf(tok, method, path, body=None):
            calls.append((tok[:8], method, path))
            if (method, path) == ("GET", base + "/permission_groups"):
                return ok([{"id": k, "name": v["name"], "scopes": v["scopes"]} for k, v in GROUPS.items()])
            if (method, path) == ("POST", base):
                made.update(body)
                return 200, {"success": True, "result": {"id": tid, "value": "box-token-value-xyz", "name": body["name"]}}
            if (method, path) == ("GET", base + "/verify"):
                return ok({"status": "active"})   # R2 ernst 7: the new token must verify 200 while it lives
            if (method, path) == ("GET", base + "/" + tid):
                return ok({"id": tid, "expires_on": body_exp(), "policies": [dict(p, permission_groups=[{"id": g["id"], "name": GROUPS[g["id"]]["name"]} for g in p["permission_groups"]]) for p in made["policies"]]})
            return 404, {}
        calls = []
        body_exp = lambda: made["expires_on"]
        b.cf = cf
        b.LIVE["tokens"] = None; b.new_live_tokens("mr1214p-b01")
        cid, val, exp = b.mint_cf("mr1214p-b01", cfg)
        self.assertEqual((cid, val), (tid, "box-token-value-xyz"))
        self.assertIn(("mint-cre", "POST", base), calls); self.assertIn(("mint-cre", "GET", base + "/" + tid), calls)
        self.assertIn(("box-toke", "GET", base + "/verify"), calls)   # the new value itself read 200 right after the mint
        self.assertEqual(made["name"], "mr1214p-b01-cf"); self.assertNotIn(b.RESULTS_ACCT, json.dumps(made))
        self.assertTrue(all("/user/" not in c[2] for c in calls))
        # delete, then the token's own verify must read 401
        b.BASE_TOKEN_IDS, b.OWN_IDS = {H("1")}, {H("2")}
        deleted = []

        def cf2(tok, method, path, body=None):
            if method == "DELETE": deleted.append(path); return 200, {}
            if path == base + "/verify": return (401, {}) if deleted else (200, {})
            return 404, {}
        b.cf = cf2
        gone, c, v, codes = b.cf_token_confirm_gone("mint", tid, "box-token-value-xyz")
        self.assertEqual((gone, c, v), (True, 200, 401)); self.assertEqual(deleted, [base + "/" + tid])
        self.assertEqual(codes, {"delete": 200, "verify": 401, "get": 404})   # MUST 15: the three statuses for the box record
        # a token that still verifies 200 is NOT confirmed gone (the check can go red)
        b.cf = lambda tok, method, path, body=None: (200, {})
        self.assertFalse(b.cf_token_confirm_gone("mint", tid, "box-token-value-xyz")[0])

    def test_the_life_is_3_hours_unless_the_kind_says_why(self):
        for life, reason, okay in ((3600, None, True), (10800, None, True), (10801, None, False), (86400, None, False), (86400, "", False), (86400, "c1 holds a day", True), (86401, "x", False), (0, None, False), (True, None, False)):
            cfg = dict(pol("g1"), life_s=life)
            if reason is not None:
                cfg["life_reason"] = reason
            if okay:
                self.assertEqual(b.check_scopes(cfg, GROUPS, ALLOW), life)
            else:
                with self.assertRaises(b.Refused, msg=(life, reason)): b.check_scopes(cfg, GROUPS, ALLOW)
        self.assertEqual(b.check_scopes(pol("g1"), GROUPS, ALLOW), 10800)   # no life_s: the 3 h cap, not 24 h

    def test_a_minted_token_that_lives_longer_than_asked_is_refused(self):
        req = pol("g1")["policies"]; now = 1.8e9
        self.assertIsNone(b.check_minted({"expires_on": b.iso(now + 3600), "policies": req}, GROUPS, now, req, 3600))
        with self.assertRaises(b.Refused): b.check_minted({"expires_on": b.iso(now + 3600 * 5), "policies": req}, GROUPS, now, req, 3600)

    def test_account_paths(self):
        self.assertEqual(b.token_path(b.JOB_TOKEN_SHAPE, "mint", b.JOB_ACCT), "/accounts/%s/tokens" % PAID)
        self.assertEqual(b.token_path(b.JOB_TOKEN_SHAPE, "verify", b.JOB_ACCT), "/accounts/%s/tokens/verify" % PAID)
        self.assertEqual(b.token_path(b.JOB_TOKEN_SHAPE, "item", b.JOB_ACCT, "x y"), "/accounts/%s/tokens/x%%20y" % PAID)



class CredsRefusals(B4Case):
    def good(self):
        return {"CLOUDFLARE_API_TOKEN": TOK, "CLOUDFLARE_ACCOUNT_ID": PAID, "AZ_MYSQL_HOST": "rc1212-mysql.mysql.database.azure.com", "AZ_MYSQL_ADMIN_USER": "rc1212admin",
                "AZ_MYSQL_ADMIN_PASSWORD": AZPW}

    def test_good_sets_pass(self):
        self.assertTrue(b.validate_creds(self.good(), (), True))
        kv = {"CLOUDFLARE_API_TOKEN": TOK, "CLOUDFLARE_ACCOUNT_ID": PAID, "WFP_SAAS_ZONE_ID": b.ZONE_ID}
        self.assertTrue(b.validate_creds(kv, (), False))
        kv.update(par.box_env("mr1214p-b01"))
        self.assertTrue(b.validate_creds(kv, (), False, stem="mr1214p-b01"))   # the names are the broker's, exactly

    def test_the_box_names_are_the_brokers_exactly(self):
        kv = {"CLOUDFLARE_API_TOKEN": TOK, "CLOUDFLARE_ACCOUNT_ID": PAID}
        kv.update(par.box_env("mr1214p-b01"))
        for k in b.BOX_NAME_KEYS:   # one name changed, one name missing, or the names of another box
            with self.assertRaises(b.Refused, msg=k): b.validate_creds(dict(kv, **{k: "wp-dispatch"}), (), False, stem="mr1214p-b01")
            with self.assertRaises(b.Refused, msg=k): b.validate_creds({x: y for x, y in kv.items() if x != k}, (), False, stem="mr1214p-b01")
        with self.assertRaises(b.Refused): b.validate_creds(kv, (), False, stem="mr1214p-b02")
        with self.assertRaises(b.Refused): b.validate_creds(kv, (), False)   # names with no box

    def refuse(self, extra, azure=True, known=()):
        kv = self.good(); kv.update(extra)
        with self.assertRaises(b.Refused, msg=list(extra)): b.validate_creds(kv, known, azure)

    def test_live_server_in_any_encoding_is_refused_key_or_value(self):
        enc = {
            "raw": LIVE, "upper": LIVE.upper(), "mixed": "Pf-MySQL-Test.x", "resource group": "rg-pf-mysql-test", "url": urllib.parse.quote(LIVE, safe="").replace("-", "%2D"),
            "url plus": "pf%2Dmysql%2Dtest", "double url": "pf%252Dmysql%252Dtest", "b64": base64.b64encode(LIVE.encode()).decode(),
            "b64 nopad": base64.b64encode(b"rg-pf-mysql-test").decode().rstrip("="), "b64 urlsafe": base64.urlsafe_b64encode(b"xx?>>pf-mysql-test").decode(),
            "b64 of url": base64.b64encode(b"pf%2Dmysql%2Dtest").decode(), "hex": LIVE.encode().hex(), "inside a url": "mysql://u:p@" + LIVE + ":3306/db",
            "after other text": "prefix " + base64.b64encode(LIVE.encode()).decode() + " suffix",
        }
        for label, v in enc.items():
            self.refuse({"AZ_MYSQL_HOST": v})
            self.refuse({"PSCALE_ORG": v})   # any key, not only the Azure ones
            with self.assertRaises(b.Refused, msg="key " + label): b.validate_creds(dict(self.good(), **{v: "x"}), (), True)
        self.assertTrue(b.live_server_ref(LIVE)); self.assertFalse(b.live_server_ref("rc1212-mysql.mysql.database.azure.com")); self.assertFalse(b.live_server_ref(AZPW))

    def test_azure_management_material_is_refused(self):
        for k in ("ARM_CLIENT_SECRET", "ARM_SUBSCRIPTION_ID", "AZURE_TENANT_ID", "AZURE_CONFIG_DIR", "arm_client_id", "azure_client_secret"):
            self.refuse({k: "x"})
        for v in ("https://login.microsoftonline.com/x", "https://management.azure.com/subscriptions", '{"clientSecret": "x"}', "az login --service-principal", "servicePrincipal", "msal_token_cache.json"):
            self.refuse({"PSCALE_ORG": v})

    def test_admin_password_must_be_40_characters(self):
        self.refuse({"AZ_MYSQL_ADMIN_PASSWORD": AZPW[:39]}); self.refuse({"AZ_MYSQL_ADMIN_PASSWORD": ""})
        kv = self.good(); kv["AZ_MYSQL_ADMIN_PASSWORD"] = "P" * 40
        self.assertTrue(b.validate_creds(kv, (), True))

    def test_admin_password_must_be_letters_and_digits_only(self):
        # R2 ernst MUST 2: a quote or any other character makes the box see a string the scan needle is not
        for label, pw in (("double quotes", '"' + AZPW + '"'), ("single quotes", "'" + AZPW + "'"), ("a hyphen", AZPW[:20] + "-" + AZPW[20:]), ("an underscore", AZPW + "_x"),
                          ("a dollar sign", AZPW + "$x"), ("a percent sign", AZPW + "%41"), ("a space", AZPW + " x"), ("a trailing newline", AZPW + "\n"), ("a plus", AZPW + "+/="),
                          ("a non-ASCII letter", AZPW + "\u00e9"), ("39 characters", AZPW[:39])):
            self.refuse({"AZ_MYSQL_ADMIN_PASSWORD": pw}); self.assertFalse(b.AZ_PW_RE.fullmatch(pw), label)
        for pw in ("P" * 40, AZPW, "a1" * 30):
            kv = self.good(); kv["AZ_MYSQL_ADMIN_PASSWORD"] = pw
            self.assertTrue(b.validate_creds(kv, (), True), pw)
        # the lead file: a quoted value loads as a refusal, not as a needle that is not the value
        for pw in ('"' + AZPW + '"', "'" + AZPW + "'"):
            self.lead(AZF, "AZ_MYSQL_HOST=rc1212-mysql.mysql.database.azure.com\nAZ_MYSQL_ADMIN_USER=rc1212admin\nAZ_MYSQL_ADMIN_PASSWORD=%s\n" % pw)
            with self.assertRaises(b.Refused, msg=pw): b.load_azure_admin(RCH)
        self.lead(AZF, "AZ_MYSQL_HOST=rc1212-mysql.mysql.database.azure.com\nAZ_MYSQL_ADMIN_USER=rc1212admin\nAZ_MYSQL_ADMIN_PASSWORD=%s\n" % AZPW)
        self.assertEqual(b.load_azure_admin(RCH)["AZ_MYSQL_ADMIN_PASSWORD"], AZPW)

    def test_host_must_be_the_exact_sprint_host(self):
        kv = self.good(); kv["AZ_MYSQL_HOST"] = "rc1212-mysql.mysql.database.azure.com"; self.assertTrue(b.validate_creds(kv, (), True))
        for h in ("rc1212.mysql.database.azure.com", "rc1212a-b1.mysql.database.azure.com", "rc1212-mysqlx.mysql.database.azure.com", "xrc1212-mysql.mysql.database.azure.com",
                  "other.mysql.database.azure.com", "rc1212-mysql.mysql.database.azure.com.evil.example", "RC1212-MYSQL.mysql.database.azure.com", "rc1212-mysql.mysql.database.azure.com:3306",
                  "rc1212-mysql.mysql.database.azure.com\n", "", "rc1212-mysql.mysql.database.windows.net", "rc1212_x.mysql.database.azure.com"):
            self.refuse({"AZ_MYSQL_HOST": h})
        self.assertTrue(par.host_ok("rc1212-mysql.mysql.database.azure.com")); self.assertFalse(par.host_ok("rc1212-mysql.mysql.database.azure.com "))
        for h in sorted(par.SPRINT_AZURE_HOSTS):
            kv = self.good(); kv["AZ_MYSQL_HOST"] = h; self.assertTrue(b.validate_creds(kv, (), True), h)


    def test_azure_keys_only_for_an_azure_kind(self):
        with self.assertRaises(b.Refused): b.validate_creds(self.good(), (), False)
        kv = self.good()
        for k in b.AZ_KEYS:
            one = {x: y for x, y in kv.items() if x != k}
            with self.assertRaises(b.Refused, msg=k): b.validate_creds(one, (), True)   # all three, or none

    def test_other_rules_still_hold(self):
        self.refuse({"MYSQL_PASSWORD": "x"}); self.refuse({"CLOUDFLARE_ACCOUNT_ID": FREE}); self.refuse({"PSCALE_ORG": b.PS_ORG})   # no PlanetScale this sprint
        self.refuse({"PLANETSCALE_SERVICE_TOKEN": "x" * 20})   # no PlanetScale token (and the pair rule)
        self.refuse({}, known=(TOK,))   # a value equal to a broker-held secret

    def test_hyperdrive_planetscale_setup_refused_for_an_azure_kind_only(self):
        self.assertGreater(b.check_scopes(pol("gps"), GROUPS, ALLOW, False), 0)
        with self.assertRaises(b.Refused): b.check_scopes(pol("gps"), GROUPS, ALLOW, True)
        self.assertGreater(b.check_scopes(pol("g1", "g2"), GROUPS, ALLOW, True), 0)
        with self.assertRaises(b.Refused): b.check_scopes(pol("gt"), GROUPS, ALLOW, False)   # API Tokens stays refused for every kind

    def test_kinds_static(self):
        base = {"cf": dict(pol("g1"), life_s=3600), "doc": "kind-doc:1"}
        b.validate_kinds_static({"a": dict(base, azure=True), "b": dict(base, azure=False), "c": base, "d": dict(base, exclusive=True), "e": {"cf": dict(base["cf"], life_s=86400, life_reason="c1: one box holds a day"), "doc": "d"}})
        for label, k in (("azure not a bool", dict(base, azure="yes")), ("azure with ps", dict(base, azure=True, ps={"access": ["create_databases"]})), ("ps at all", dict(base, ps={"access": ["create_databases"]})),
                         ("a life over 3 h with no reason", {"cf": dict(base["cf"], life_s=86400), "doc": "d"}), ("exclusive not a bool", dict(base, exclusive="yes")),
                         ("an azure key in public", dict(base, public={"AZ_MYSQL_HOST": "rc1212x.mysql.database.azure.com"})), ("the live server in the doc", dict(base, doc="pf-mysql-test")),
                         ("a job key", dict(base, job="paid")), ("no doc", {"cf": base["cf"]})):
            with self.assertRaises(b.Refused, msg=label): b.validate_kinds_static({"k": k})


AZF, RCH = "azure-admin-rc1212-mysql.env", "rc1212-mysql.mysql.database.azure.com"


class AzureMint(B4Case):
    def setUp(self):
        super().setUp()
        self._inner = b.RECEIPT["inner"]
        b.RECEIPT["inner"] = {"boxes": {"a1": "mr1214p-b01", "a2": "mr1214p-b03"}, "hosts": {"a1": RCH}}   # the plan bound a host to box b01 only: b03 has none
        self.addCleanup(lambda: b.RECEIPT.__setitem__("inner", self._inner))
    def setup_azure(self, **over):
        kv = {"AZ_MYSQL_HOST": "rc1212-mysql.mysql.database.azure.com", "AZ_MYSQL_ADMIN_USER": "rc1212admin", "AZ_MYSQL_ADMIN_PASSWORD": AZPW}
        kv.update(over)
        self.lead(AZF, "".join("%s=%s\n" % kv_ for kv_ in kv.items()))

    def test_azure_admin_file_is_checked_before_any_mint(self):
        minted = []
        saved = b.mint_cf
        b.mint_cf = lambda *a, **k: minted.append(1) or ("id", "val", "exp")
        try:
            for over in ({"AZ_MYSQL_HOST": LIVE}, {"AZ_MYSQL_ADMIN_PASSWORD": "short"}, {"AZ_MYSQL_HOST": "other.mysql.database.azure.com"}, {"AZ_MYSQL_ADMIN_USER": "rg-pf-mysql-test"},
                         {"AZ_MYSQL_HOST": "mr1214p-mysql-1.mysql.database.azure.com"}):   # the last: a sprint host, but not the host the plan bound to this box
                self.setup_azure(**over)
                b.new_live_tokens("mr1214p-b01")
                with self.assertRaises(b.Refused, msg=over): b.mint_set("mr1214p-b01", {"cf": pol("g1"), "azure": True})
            self.assertEqual(minted, [])   # no token is made for an azure kind with a bad azure-admin.env
            self.setup_azure(ARM_CLIENT_SECRET="x")
            with self.assertRaises(b.Refused): b.load_azure_admin(RCH)
            b.INPUTS.pop(AZF, None)
            with self.assertRaises(b.Refused): b.load_azure_admin(RCH)
            self.setup_azure()
            b.new_live_tokens("mr1214p-b03")
            with self.assertRaises(b.Refused): b.mint_set("mr1214p-b03", {"cf": pol("g1"), "azure": True})   # a box with no host in the receipt gets no Azure key and no token
            self.assertEqual(minted, [])
        finally:
            b.mint_cf = saved

    def test_azure_kind_creds_file_and_non_azure_kind_without_it(self):
        self.setup_azure()
        saved = b.mint_cf
        b.mint_cf = lambda run, cfg, now=None, azure=False: (H("9"), TOK, "2026-12-14T00:00:00Z")
        try:
            path, meta = b.mint_set("mr1214p-b01", {"cf": pol("g1"), "azure": True}, known_secrets=("some-other-broker-secret-0123456789", AZPW))
            kv = b.envtext(open(path).read())
            self.assertEqual(set(kv), {"CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"} | set(b.AZ_KEYS) | set(b.BOX_NAME_KEYS)); self.assertEqual(kv["AZ_MYSQL_ADMIN_PASSWORD"], AZPW)
            self.assertEqual({k: kv[k] for k in b.BOX_NAME_KEYS}, par.box_env("mr1214p-b01"))   # MUST 4: the names are the broker's
            self.assertEqual(oct(os.stat(path).st_mode & 0o777), "0o600")
            path2, _ = b.mint_set("mr1214p-b02", {"cf": pol("g1")}, known_secrets=("some-other-broker-secret-0123456789", AZPW))
            self.assertEqual(set(b.envtext(open(path2).read())), {"CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"} | set(b.BOX_NAME_KEYS))   # a kind that is not azure never gets the Azure keys
            with self.assertRaises(b.Refused): b.mint_set("mr1214p-b03", {"cf": pol("g1"), "azure": True, "ps": {"access": ["create_databases"]}})
        finally:
            b.mint_cf = saved

    def test_collect_scans_azure_outputs_without_a_start_receipt(self):
        with patch.object(sys, "path", [os.path.join(os.path.dirname(OUT), "round")] + sys.path):
            from collect_io import BrokerOps

        stem = "mr1214p-b01"
        self.setup_azure()
        self.lead("vultr.key", "vultr-key-0123456789abcdef-xxxxxxxx\n")
        b.RECEIPT["inner"] = None
        ops = BrokerOps(b, self.TAG, {}, self.tmp, arm=None)
        ops.cur = "p"   # B4Case already configured this lane with the fake inputs
        ops.mark_revoked(stem)

        def fetch(stem, cmd, name, dest):
            with open(os.path.join(dest, "box.log"), "wb") as f:
                f.write(b"fine\n")
            return 0, ""

        with patch.object(b, "box", fetch):
            result = ops.fetch_scan(stem, "approach-a-az", RCH)
        self.assertEqual((result["decision"], result["hits"]), ("release", 0))
        with self.assertRaisesRegex(b.Refused, "needs a host or a verified receipt"):
            b.scan_outputs(self.tmp, stem, True)

    def test_scan_holds_a_sibling_value_without_logging_it(self):
        self.setup_azure()
        self.lead("vultr.key", "vultr-key-0123456789abcdef-xxxxxxxx\n")
        value = "sibling-" + "Y" * 32
        b.LIVE.state("mr1214p-b02")["tokvals"] = [value]
        with open(os.path.join(self.tmp, "box.log"), "w") as f:
            f.write(value)
        with patch.object(b, "log") as log, patch.object(b, "halt_all"), patch.object(b, "end_box_tokens"):
            result = b.scan_outputs(self.tmp, "mr1214p-b01")
        self.assertTrue(result["control_ok"])
        self.assertGreater(result["hits"], 0)
        self.assertEqual(result["decision"], "hold")
        self.assertNotIn(value, str(log.call_args_list))

    def test_azure_password_is_a_scan_value_in_every_form(self):
        self.setup_azure()
        b.INPUTS["vultr.key"] = ("vultr-key-0123456789abcdef-xxxxxxxx\n")
        b.INPUTS["box.env"] = ("BOX_R2_SECRET=r2secret-0123456789abcdef\n")   # gitleaks:allow (a fake test value)
        self.lead("mint.tok", "m-0123456789abcdef-tok\n"); self.lead("sweep.tok", "s-0123456789abcdef-tok\n")
        vals, ids = b.static_secret_values()
        self.assertIn(AZPW, vals)
        sec, sids = b.prepare(vals, ids)
        nd = b.needles(sec, sids)
        self.assertTrue(b.control_ok(sec, nd, sids, required=[AZPW]))
        for form in b.value_forms(AZPW):
            self.assertGreater(b.scan(b"x " + form + b" y", nd), 0, form[:12])
        self.assertGreater(b.scan(hashlib_hex(AZPW).encode(), nd), 0)   # an R2 secret is the sha256 of a token: the same holds for this value
        b.INPUTS.pop(AZF, None)
        vals2, _ = b.static_secret_values()
        self.assertNotIn(AZPW, vals2)


def hashlib_hex(v):
    import hashlib
    return hashlib.sha256(v.encode()).hexdigest()


if __name__ == "__main__":
    unittest.main()

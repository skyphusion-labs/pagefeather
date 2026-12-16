"""R2 ernst (2026-12-13) controls carried into mr1214: one test class per MUST and SHOULD of ernst's review of the rc1212 broker (#2232 comment 7667374387). Offline; nothing touches the network."""
import contextlib, gzip, io, json, os, subprocess, sys, tarfile, unittest
from _h import b, par, B4Case, FakeCF, ok, H, OUT, PAID, JOB_BODY
from test_scan import make_set, needle_set, TOK, AZPW, PID


def run_cli_py(code, *args):
    return subprocess.run([sys.executable, "-I", "-c", code] + list(args), capture_output=True, text=True, timeout=120)


class ScanSources(B4Case):
    """MUST 3: --scan names each value source it loaded and exits 2 when an expected one is missing."""

    def setUp(self):
        super().setUp()
        self._ssv = b.static_secret_values
        b.static_secret_values = lambda: ([TOK, AZPW], [PID])
        self.tree = os.path.join(self.tmp, "tree"); os.makedirs(self.tree)
        open(os.path.join(self.tree, "a.txt"), "w").write("counts only\n")

    def tearDown(self):
        b.static_secret_values = self._ssv
        super().tearDown()

    def sources(self, azure=False):
        for k in ("vultr.key", "box.env", "mint.tok", "sweep.tok"):
            b.INPUTS[k] = "v\n"
        AZ = ".mysql.database.azure.com"
        self.arm_kinds({"k": {"cf": {}, "azure": azure}}, jobs={"a1": ("mr1214p-b01", JOB_BODY), "a2": ("mr1214p-b02", JOB_BODY)},
                       hosts={"a1": "mr1214p-mysql-1" + AZ, "a2": "mr1214p-mysql-2" + AZ} if azure else None)   # two servers bound to boxes of lane p
        if azure:
            for n in ("mr1214p-mysql-1", "mr1214p-mysql-2"):
                b.INPUTS["azure-admin-%s.env" % n] = "x=y\n"

    def scan(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = b.scan_main(self.tree)
        return rc, buf.getvalue()

    def test_all_sources_present_each_one_is_printed_and_the_tree_is_clean(self):
        self.sources(azure=True)
        rc, out = self.scan()
        self.assertEqual(rc, 0, out)
        for name in ("vultr api key", "box.env", "mint.tok", "sweep.tok", "azure-admin-mr1214p-mysql-1.env", "azure-admin-mr1214p-mysql-2.env"):
            self.assertIn("secret source loaded: " + name, out)
        self.assertNotIn("MISSING", out)

    def test_each_missing_source_exits_2_and_is_named(self):
        for name, key in (("vultr api key", "vultr.key"), ("box.env", "box.env"), ("mint.tok", "mint.tok"), ("sweep.tok", "sweep.tok"),
                          ("azure-admin-mr1214p-mysql-1.env", "azure-admin-mr1214p-mysql-1.env"), ("azure-admin-mr1214p-mysql-2.env", "azure-admin-mr1214p-mysql-2.env")):
            self.sources(azure=True)
            b.INPUTS.pop(key, None)
            rc, out = self.scan()
            self.assertEqual(rc, 2, name + out); self.assertIn("secret source MISSING: " + name, out)   # a server file that is gone is named exactly
            self.sources(azure=True)
            b.INPUTS[key] = ""   # an empty input is no source either
            rc, out = self.scan()
            self.assertEqual(rc, 2, name + " (empty)"); self.assertIn("secret source MISSING: " + name, out)

    def test_azure_admin_env_is_expected_only_when_a_kind_is_azure(self):
        self.sources(azure=False)
        rc, out = self.scan()
        self.assertEqual(rc, 0, out); self.assertNotIn("azure-admin", out)   # the control: no azure kind, no file, clean
        self.sources(azure=True); b.INPUTS.pop("azure-admin-mr1214p-mysql-1.env", None)
        self.assertEqual(self.scan()[0], 2)
        b.INPUTS.pop("kinds.json", None)
        rc, out = self.scan()
        self.assertEqual(rc, 2); self.assertIn("kinds.json", out)   # kinds.json says whether it is expected: unreadable is missing

    def test_a_removed_server_file_of_a_bound_host_is_missing_not_forgotten(self):
        """ernst #2665 MUST 1: the expected files come from the receipt (the hosts bound to boxes of this lane), not from the files that exist. Red when one bound server file is removed."""
        self.sources(azure=True)
        rc, out = self.scan(); self.assertEqual(rc, 0, out)   # the control: both bound servers have a file, clean
        b.INPUTS.pop("azure-admin-mr1214p-mysql-2.env", None)
        rc, out = self.scan()
        self.assertEqual(rc, 2, out); self.assertIn("secret source MISSING: azure-admin-mr1214p-mysql-2.env", out)
        self.assertIn("secret source loaded: azure-admin-mr1214p-mysql-1.env", out)
        self.sources(azure=True); b.RECEIPT["inner"] = None   # no receipt: the scan cannot know the servers, so it does not answer
        rc, out = self.scan(); self.assertEqual(rc, 2, out); self.assertIn("preflight receipt", out)

    def test_a_server_file_the_receipt_does_not_bind_to_this_lane_is_not_expected(self):
        self.sources(azure=True)
        b.INPUTS["azure-admin-mr1214p-mysql-2.env"] = "x=y\n"
        b.RECEIPT["inner"]["hosts"].pop("a2")   # box b02 has no host in this receipt: its server is not this lane's to expect
        rc, out = self.scan(); self.assertEqual(rc, 0, out); self.assertNotIn("mysql-2", out)

    def test_every_server_file_of_the_lane_is_a_needle(self):
        """ernst #2665 MUST 2 (mutant M5, read only the first file): two server files with two passwords; the scan values hold both and a tree with only the second one is a hit."""
        self.sources(azure=True)
        b.static_secret_values = self._ssv   # the real one
        pw1, pw2 = "Aa1" * 14 + "xx", "Zz9" * 14 + "yy"
        for n, pw in (("mr1214p-mysql-1", pw1), ("mr1214p-mysql-2", pw2)):
            b.INPUTS["azure-admin-%s.env" % n] = "AZ_MYSQL_HOST=%s.mysql.database.azure.com\nAZ_MYSQL_ADMIN_USER=u\n%s=%s\n" % (n, b.AZ_SECRET_KEY, pw)
        vals = b.static_secret_values()[0]
        self.assertIn(pw1, vals); self.assertIn(pw2, vals)
        self.assertEqual(self.scan()[0], 0)   # the control: a clean tree
        open(os.path.join(self.tree, "b.txt"), "w").write("x %s y\n" % pw2)
        self.assertEqual(self.scan()[0], 1)   # the SECOND server's password alone is a hit
        os.unlink(os.path.join(self.tree, "b.txt")); open(os.path.join(self.tree, "c.txt"), "w").write("x %s y\n" % pw1)
        self.assertEqual(self.scan()[0], 1)

    def test_the_scan_command_needs_the_lane_and_the_receipt(self):
        """The scan names the servers from the receipt, so the command line carries --lanes, --lane and --receipt; without them, or with a lanes file that is not there, exit 2 and nothing is scanned."""
        buf = io.StringIO()
        for argv in (["--scan", self.tree], ["--scan", self.tree, "--lane", "p"], ["--scan", self.tree, "--lanes", "x", "--lane", "p", "--receipt", "x", "--lane", "w"],
                     ["--scan", self.tree, "--lanes", os.path.join(self.tmp, "none.json"), "--lane", "p", "--receipt", os.path.join(self.tmp, "none-r.json")]):
            with contextlib.redirect_stdout(buf):
                self.assertEqual(b.scan_cli(argv), 2, argv)

    def test_a_hit_still_exits_1_with_every_source_present(self):
        self.sources(azure=True)
        open(os.path.join(self.tree, "b.txt"), "w").write("x %s y\n" % AZPW)
        self.assertEqual(self.scan()[0], 1)


class Unscannable(B4Case):
    """MUST 4: a file or member the --scan walk cannot read into is a hit, never clean."""

    def planted(self, name, data):
        d = os.path.join(self.tmp, "t_" + name); os.makedirs(d)
        open(os.path.join(d, "f.bin"), "wb").write(data)
        return d

    def test_each_kind_is_a_hit_unscannable(self):
        _, _, nd = needle_set()
        pw = ("x " + AZPW).encode()
        big = io.BytesIO()
        with tarfile.open(fileobj=big, mode="w") as tw:   # the value is in member 2003, past the cap of 2000
            for i in range(2004):
                dd = pw + b"\n" if i == 2003 else b"clean\n"
                ti = tarfile.TarInfo("m%d.txt" % i); ti.size = len(dd); tw.addfile(ti, io.BytesIO(dd))
        inner = io.BytesIO()
        with tarfile.open(fileobj=inner, mode="w:gz") as tw:   # a tgz that holds a gzip member
            z = gzip.compress(pw); ti = tarfile.TarInfo("inner.gz"); ti.size = len(z); tw.addfile(ti, io.BytesIO(z))
        inner2 = io.BytesIO()
        with tarfile.open(fileobj=inner2, mode="w") as tw:   # a tar that holds a zip member
            z = b"PK\x03\x04" + pw; ti = tarfile.TarInfo("inner.zip"); ti.size = len(z); tw.addfile(ti, io.BytesIO(z))
        cases = {"gz": gzip.compress(pw), "zip": b"PK\x03\x04" + pw, "xz": b"\xfd7zXZ\x00" + pw, "zstd": b"\x28\xb5\x2f\xfd" + pw, "bz2": b"BZh9" + pw,
                 "utf16 with a BOM": pw.decode().encode("utf-16"), "utf16 le no BOM": pw.decode().encode("utf-16-le"), "utf32": pw.decode().encode("utf-32"),
                 "nul heavy text": b"a\x00b\x00c\x00 " + pw, "one NUL": b"clean text\x00\n", "tgz with a gzip member": inner.getvalue(), "tar with a zip member": inner2.getvalue(),
                 "tar with a member past the cap": big.getvalue()}
        for label, data in cases.items():
            h, p, n = b.scan_tree(self.planted(label.replace(" ", "_"), data), nd)
            self.assertGreater(p.get("unscannable", 0), 0, label)
        # the controls: plain text, a plain tgz of text, a plain tar of text are clean (the check can go green)
        bio = io.BytesIO()
        with tarfile.open(fileobj=bio, mode="w:gz") as tw:
            ti = tarfile.TarInfo("a.txt"); ti.size = 6; tw.addfile(ti, io.BytesIO(b"clean\n"))
        plain = io.BytesIO()
        with tarfile.open(fileobj=plain, mode="w") as tw:
            ti = tarfile.TarInfo("a.txt"); ti.size = 6; tw.addfile(ti, io.BytesIO(b"clean\n"))
        for label, data in (("text", b"clean\n"), ("a plain tgz", bio.getvalue()), ("a plain tar", plain.getvalue()), ("utf-8 with a BOM", b"\xef\xbb\xbfclean\n")):
            h, p, n = b.scan_tree(self.planted("ok_" + label.replace(" ", "_"), data), nd)
            self.assertEqual((h, p), (0, {}), label)

    def test_scan_main_exits_1_for_an_unscannable_file(self):
        ssv = b.static_secret_values
        try:
            b.static_secret_values = lambda: ([TOK, AZPW], [PID])
            for k in ("vultr.key", "box.env", "mint.tok", "sweep.tok"):
                b.INPUTS[k] = "v\n"
            self.lead("kinds.json", {"k": {"cf": {}}})
            d = self.planted("gz_main", gzip.compress(("x " + AZPW).encode()))
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(b.scan_main(d), 1)
        finally:
            b.static_secret_values = ssv

    def test_the_release_path_still_holds_back_a_binary_member_and_a_member_past_the_cap(self):
        _, _, nd = needle_set()
        make_set(os.path.join(self.tmp, "r"), None, {"bin.dat": b"a\x00b", "gz.dat": b"\x1f\x8b\x08x", "bom.txt": b"\xff\xfeA\x00", "ok.txt": b"clean\n"})
        rec = {}
        files, hits, pat = b.collect_and_scan(os.path.join(self.tmp, "r"), rec, nd)
        self.assertEqual([f[0] for f in files], ["results/ok.txt"]); self.assertEqual(sorted(rec["held_back_binary"]), ["bin.dat", "bom.txt", "gz.dat"])


class Decision(B4Case):
    """MUST 5: ONE pure function decides hold or release; run_job calls it; the required list is one function too."""

    def test_every_kind_of_hit_holds_and_a_clean_set_releases(self):
        f = [("box.log", b"x")]
        self.assertEqual(b.release_decision(f, 0, {}), ("release", f))
        self.assertEqual(b.release_decision(f, 1, {})[0], "hold")
        for fam in ("json-password-key", "password-assign", "forbidden-member", "unsafe-member-name", "unreadable-archive", "unscannable", "symlink", "phpass", "sqlite-header"):
            self.assertEqual(b.release_decision(f, 0, {fam: 1})[0], "hold", fam)
        self.assertEqual(b.release_decision(f, 2, {"phpass": 1})[0], "hold")
        for files, hits, pat in ((f, "0", {}), (f, True, {}), (f, -1, {}), (f, 0, None), (f, 0, []), (None, 0, {}), ((f[0],), 0, {})):
            self.assertEqual(b.release_decision(files, hits, pat)[0], "hold", repr((files, hits, pat)))   # a malformed result is never a release

    def test_required_secrets(self):
        self.assertEqual(b.required_secrets(["t1"], ["i1"], "pw"), ["t1", "i1", "pw"])
        self.assertEqual(b.required_secrets(["t1"], ["i1"]), ["t1", "i1"]); self.assertEqual(b.required_secrets([], [], ""), [])

    def run_job_with(self, scan_result, azure=False):
        """run_job with every outside call replaced; returns what it releases ([(attempt, files)]: files empty on a hold) and the box calls. scan_result is what collect_and_scan answers."""
        os.makedirs(os.path.join(b.S, "results"), exist_ok=True)
        os.makedirs(os.path.join(b.S, "state"), exist_ok=True)
        calls, handed = [], []
        patched = {}
        def p(name, fn):
            patched[name] = getattr(b, name); setattr(b, name, fn)
        def fake_box(run, *a, timeout=900):
            calls.append(a[0])
            return (0, "done True" if a[0] == "status" else "ok")
        import shutil; shutil.rmtree(os.path.join(b.S, "jobs"), ignore_errors=True)   # one job file per stem and job name (O_EXCL): a repeat run starts clean
        os.makedirs(os.path.join(b.S, "jobs"), exist_ok=True)
        p("verify_job", lambda name, body: bytes(body))
        p("mint_box_token", lambda stem, kind: {"token_id": "x" * 32, "token_id8": "x" * 8, "expires_on": "e", "creds_path": "p"})
        p("revoke_box_token", lambda stem, token_id=None: (b.REVOKED.add(stem), {"gone": True})[1])
        p("fetch_outputs", lambda stem, dest: (os.makedirs(dest, exist_ok=True), {"rc": 0})[1])
        p("s3", lambda *a, **k: (404, b""))
        p("destroy_box", lambda stem, instance_id=None: {"rc": 0, "vultr_leftovers": {"instances": [], "firewall_groups": []}, "r2_purge": {"ok": True}, "gone": True})
        p("static_secret_values", lambda: ([TOK, AZPW], [PID]))
        p("mint_set", lambda run, cfg, known=(): ("p", {"cf_token_id8": "x"}))
        p("load_kinds_checked", lambda: {"k": {"cf": {}, "azure": azure}})   # the receipt check of kinds.json is tested in test_ernst_2559.F7ReceiptBindsTheFiles
        p("halt_all", lambda why, account=True: b.HALT.__setitem__("why", why))
        p("box", fake_box)
        p("end_box_tokens", lambda why: True)
        p("vultr_leftovers", lambda stem=None: {"instances": [], "firewall_groups": []})
        p("purge_prefix", lambda prefix: {"ok": True})
        p("diff_and_sweep", lambda *a, **k: {"clean": True, "hyperdrive_guard": {"before": {"bad": []}, "after": {"bad": []}}})
        p("collect_and_scan", lambda fd, rec, nd: scan_result)
        if azure:
            p("load_azure_admin", lambda host: {b.AZ_SECRET_KEY: AZPW})
            saved_inner = b.RECEIPT["inner"]
            b.RECEIPT["inner"] = {"boxes": {"a1": "mr1214p-b01"}, "hosts": {"a1": "rc1212-mysql.mysql.database.azure.com"}}
        try:
            res = b.run_job("a1", "mr1214p-b01", "k", {"k": {"cf": {}, "azure": azure}}, b"echo hi\n")
            handed.append(("a1", list(res["files"]) if res["verdict"] == "release" else []))
        finally:
            for k, v in patched.items():
                setattr(b, k, v)
            if azure:
                b.RECEIPT["inner"] = saved_inner
        return handed, calls

    def test_run_job_releases_a_clean_set_and_holds_every_kind_of_hit(self):
        files = [("box.log", b"ok"), ("results/a.txt", b"ok")]
        b.HALT["why"] = None
        handed, _ = self.run_job_with((files, 0, {}))
        self.assertEqual(handed, [("a1", files)]); self.assertIsNone(b.HALT["why"])   # the control: clean releases
        for label, res in (("a value hit", (files, 1, {})), ("a pattern family", (files, 0, {"password-assign": 1})), ("a forbidden member", (files, 0, {"forbidden-member": 1})),
                           ("an unsafe member", (files, 0, {"unsafe-member-name": 1})), ("an unreadable archive", (files, 0, {"unreadable-archive": 1})), ("unscannable", (files, 0, {"unscannable": 1}))):
            os.rmdir(os.path.join(b.S, "results", "mr1214p-b01")) if os.path.isdir(os.path.join(b.S, "results", "mr1214p-b01")) else None
            b.HALT["why"] = None
            handed, _ = self.run_job_with(res)
            self.assertEqual(handed, [("a1", [])], label)   # nothing handed over, box.log included
            self.assertIn("scan hit", b.HALT["why"], label)
            for fn in os.listdir(os.path.join(b.S, "results")):
                p = os.path.join(b.S, "results", fn)
                os.rmdir(p) if os.path.isdir(p) else os.unlink(p)
            import shutil; shutil.rmtree(os.path.join(b.S, "state"), ignore_errors=True)


class TokenGone(B4Case):
    """SHOULD 7: a token is gone only when DELETE 2xx or 404, its own verify reads 401 and the item reads 404; and a new token must verify 200."""

    def setUp(self):
        super().setUp()
        b.BASE_TOKEN_IDS, b.OWN_IDS = {H("1")}, {H("2")}
        self.tid = H("9")
        self.base = "/accounts/%s/tokens" % PAID

    def codes(self, delete, verify, item, value="box-token-value-xyz"):
        def cf(tok, method, path, body=None):
            if method == "DELETE": return delete, {}
            if path == self.base + "/verify": return verify, {}
            if path == self.base + "/" + self.tid: return item, {}
            return 404, {}
        b.cf = cf
        return b.cf_token_confirm_gone("mint", self.tid, value)

    def test_gone_needs_delete_2xx_or_404_and_401_and_item_404(self):
        for d in (200, 204, 404):
            self.assertEqual(self.codes(d, 401, 404)[:1], (True,), d)
        for d in (0, 403, 500, 401, 429):
            self.assertFalse(self.codes(d, 401, 404)[0], "DELETE %s" % d)
        for v in (0, 403, 500, 200, 404):
            self.assertFalse(self.codes(200, v, 404)[0], "verify %s" % v)
        for i in (0, 403, 500, 200):
            self.assertFalse(self.codes(200, 401, i)[0], "item %s" % i)

    def test_without_a_value_the_item_404_and_a_delete_2xx_are_enough_and_every_other_code_is_not(self):
        self.assertTrue(self.codes(200, 0, 404, value=None)[0])
        for i in (0, 403, 500, 200):
            self.assertFalse(self.codes(200, 0, i, value=None)[0], i)
        self.assertFalse(self.codes(500, 0, 404, value=None)[0])

    def test_a_token_of_the_baseline_or_the_broker_is_never_deleted(self):
        b.cf = lambda *a, **k: (200, {})
        for tid in (H("1"), H("2")):
            with self.assertRaises(b.Refused): b.cf_token_confirm_gone("mint", tid, None)

    def test_the_new_token_must_verify_200_right_after_the_mint(self):
        self.lead("mint.tok", "mint-cred-value-0123456789abcdef\n")
        b.ALLOW = {"Workers Scripts Write"}
        groups = {"g1": {"name": "Workers Scripts Write", "scopes": [b.ACCT_SCOPE]}}
        cfg = {"policies": [{"effect": "allow", "resources": {b.ACCT_KEY: "*"}, "permission_groups": [{"id": "g1"}]}]}
        for verify in (0, 401, 403, 500):
            made = {}
            def cf(tok, method, path, body=None, verify=verify):
                if path == self.base + "/permission_groups": return ok([{"id": "g1", "name": "Workers Scripts Write", "scopes": [b.ACCT_SCOPE]}])
                if (method, path) == ("POST", self.base):
                    made.update(body); return 200, {"success": True, "result": {"id": self.tid, "value": "box-token-value-xyz", "name": body["name"]}}
                if path == self.base + "/verify": return verify, {}
                return 404, {}
            b.cf = cf
            b.new_live_tokens("mr1214p-b01")
            with self.assertRaises(b.Refused, msg=verify) as cm: b.mint_cf("mr1214p-b01", cfg)
            self.assertIn("does not verify", str(cm.exception))
            self.assertEqual(b.LIVE["tokens"]["cf"]["id"], self.tid)   # recorded, so the caller's end_box_tokens deletes it
            self.assertIn("box-token-value-xyz", b.LIVE["tokvals"])


class Families(B4Case):
    """SHOULD 8: the site database password forms."""

    def hits(self, d):
        return b.scan_patterns(d)

    def test_the_forms_ernst_measured_as_misses(self):
        for d in (b"MYSQL_PASSWORD=Xk3", b"MYSQL_PWD=Xk3", b"AZ_PW=Xk3", b"DB_PASSWORD='Xk3'", b"--password=Xk3", b"mysql -h h -u u -pXk3", b"{ password: 'Xk3' }", b"{'password': 'Xk3'}",
                  b'\\"password\\": \\"Xk3\\"', b'"password": 123', b"mysql+pymysql://u:p@h", b"SITE_PW=Xk3", b"ADMIN_PASSWORD: Xk3", b"AZ_MYSQL_PASSWORD=Xk3", b"db_passwd=Xk3",
                  b'"MYSQL_PASSWORD": "Xk3"', b"set MYSQL_PWD=Xk3", b"mysqldump -u root -pXk3 db", b"mariadb+mariadbconnector://u:p@h"):
            self.assertTrue(self.hits(d), d)
        for d in (b"passwordless: x", b"password_hint=x", b"PASSWORD=", b'{"password": ""}', b"password is required", b"MYSQL_PASSWORD is unset", b"OLDPWD=/x", b"PWD=/home/x", b"mysql -h h -u u",
                  b"mysql -P3306", b"mysql://host/db", b"row 1 status 200 wall_s 12", b"the password field is empty"):
            self.assertFalse(self.hits(d), d)

    def test_each_new_family_has_planted_controls_that_hit_its_own_regex(self):
        names = {f[0]: f for f in b.FAMILIES}
        for n in ("password-assign", "mysql-cli-password"):
            self.assertIn(n, names); self.assertGreaterEqual(len(names[n][3]), 3)
        self.assertTrue(b.pattern_controls_ok()[0])
        self.assertIn(b"mysql+pymysql://u:p@h", names["mysql-url-login"][3])


class JobText(B4Case):
    """SHOULD 13: a job body that names the live server never gets a box."""

    def test_refusal_and_the_sprint_server_passes(self):
        for body in (b"mysql -h pf-mysql-test.mysql.database.azure.com", b"az mysql flexible-server show -g rg-pf-mysql-test -n x", b"HOST=PF-MYSQL-TEST", b"HOST=pf%2Dmysql%2Dtest",
                     b"X=" + b"cGYtbXlzcWwtdGVzdA==", b"# comment\necho pf-mysql-test\n"):
            self.assertIsNotNone(b.job_body_refusal(body), body)
        for body in (b"mysql -h rc1212x.mysql.database.azure.com -u rc1212admin", b"echo hi\n", b""):
            self.assertIsNone(b.job_body_refusal(body), body)

    def test_run_job_refuses_before_a_token_is_minted(self):
        os.makedirs(os.path.join(b.S, "state"), exist_ok=True)
        saved = (b.mint_box_token, par.verify_job, b.RECEIPT["inner"])
        try:
            b.RECEIPT["inner"] = {"jobs": {}}
            par.verify_job = lambda *a: True   # the receipt hash is tested elsewhere: this test is about the live server text
            b.mint_box_token = lambda *a, **k: self.fail("a token was minted for a job that names the live server")
            res = b.run_job("a1", "mr1214p-b01", "k", {"k": {"cf": {}}}, b"mysql -h pf-mysql-test.mysql.database.azure.com\n")
        finally:
            b.mint_box_token, par.verify_job, b.RECEIPT["inner"] = saved
        self.assertEqual(res["verdict"], "refused"); self.assertIn("live database server", res["rec"]["why"]); self.assertIsNone(b.LIVE["run"])


class R3(B4Case):
    """R3 ernst (2026-12-13), re-check of 3b1ba5f1: SHOULD 14 and the gaps."""

    def test_a_2mb_line_of_repeated_mysql_scans_fast(self):   # SHOULD 14: the gap was quadratic (64 kB took 8.3 s)
        # The limit is on the CPU time of this process (time.process_time), not on wall time: a loaded runner stretches wall time (it failed in all 9 of ernst's #2559 runs at
        # load above 100) but not the work the scan does. The quadratic defect costs CPU, so it still goes red here (64 kB took 8.3 s of CPU).
        import time
        clock = time.process_time
        t0 = clock(); b.scan_patterns(b"mysql " * (64 * 1024 // 6)); small = clock() - t0
        self.assertLess(small, 2.0, "64 kB took %.2f s of CPU: quadratic (fails fast, before the 2 MB case)" % small)
        for unit in (b"mysql ", b"x mysql ", b"mysqld ", b"mysql a "):
            d = unit * (2 * 1024 * 1024 // len(unit))
            t0 = clock(); got = b.scan_patterns(d); dt = clock() - t0
            self.assertEqual(got, {}, unit); self.assertLess(dt, 2.0, "%r took %.2f s of CPU" % (unit, dt))
        t0 = clock(); got = b.scan_patterns(b"mysql " * 100000 + b"-h h -pS3cret"); self.assertLess(clock() - t0, 2.0)
        self.assertIn("mysql-cli-password", got)   # the control: the same instrument still sees a real hit at the end of that line

    def test_the_gap_is_bounded_and_the_space_form_is_a_hit(self):
        for d in (b"mysql -h h -u u -pS3cret", b"mysql --password abc", b"mysqldump -u u --password  abc db", b"mysql " + b"a " * 38 + b"-pX"):
            self.assertIn("mysql-cli-password", b.scan_patterns(d), d)
        for d in (b"mysql " + b"a " * 45 + b"-pX", b"mysql --password", b"mysql --password\nz", b"mysql --port 3306", b"mysql -u u -p"):
            self.assertNotIn("mysql-cli-password", b.scan_patterns(d), d)

    def test_php_define_password(self):
        for d in (b"define('DB_PASSWORD', 'x');", b'define("DB_PASSWORD","x");', b"define( 'WP_PASSWORD' , \"x\" );", b"define('PASSWORD','x')", b"DEFINE ('db_password',\n 'x');",
                  b"define('AUTH_PASSWORD', 'p a s s')"):
            self.assertIn("php-define-password", b.scan_patterns(d), d)
        for d in (b"define('DB_NAME', 'x');", b"define('DB_PASSWORD', '');", b"define('DB_PASSWORD', $pw);", b"define('PASSWORD_HINT', 'x');", b"redefine DB_PASSWORD"):
            self.assertNotIn("php-define-password", b.scan_patterns(d), d)

    def tgz_with_member(self, name, size):
        p = os.path.join(self.tmp, "big.tgz")
        with tarfile.open(p, "w:gz") as tw:
            ti = tarfile.TarInfo(name); ti.size = size
            class Zeros(io.RawIOBase):
                def __init__(s): s.left = size
                def readable(s): return True
                def readinto(s, buf):
                    n = min(len(buf), s.left); buf[:n] = b"0" * n; s.left -= n; return n
            tw.addfile(ti, io.BufferedReader(Zeros()))
        return p

    def test_a_member_over_50mb_is_a_hold_on_the_release_path(self):
        _, _, nd = needle_set()
        fd = os.path.join(self.tmp, "set"); os.makedirs(fd)
        os.replace(self.tgz_with_member("huge.txt", 51 * 1024 * 1024), os.path.join(fd, b.RESULTS_TGZ))
        rec = {}
        files, hits, pat = b.collect_and_scan(fd, rec, nd)
        self.assertEqual(rec["held_back_cap"], ["huge.txt"]); self.assertEqual(pat, {"unscannable": 1})   # never a quiet omission
        self.assertEqual(b.release_decision(files, hits, pat)[0], "hold")
        self.assertNotIn("results/huge.txt", [f[0] for f in files])
        # the control: a member under the cap is released
        os.makedirs(os.path.join(self.tmp, "set2")); os.replace(self.tgz_with_member("small.txt", 1024), os.path.join(self.tmp, "set2", b.RESULTS_TGZ))
        files, hits, pat = b.collect_and_scan(os.path.join(self.tmp, "set2"), {}, nd)
        self.assertEqual((pat, [f[0] for f in files]), ({}, ["results/small.txt"]))

    def test_run_job_passes_the_azure_password_into_the_required_list(self):
        seen = []
        saved = b.control_ok
        b.control_ok = lambda sec, nd, ids, required=None: (seen.append(list(required or [])), True)[1]
        try:
            Decision.run_job_with(self, ([("box.log", b"ok")], 0, {}), azure=True)
            self.assertTrue(seen and AZPW in seen[-1], "the azure password is required for an azure kind")
            seen.clear()
            import shutil
            for sub in ("results", "state"):
                shutil.rmtree(os.path.join(b.S, sub), ignore_errors=True)
            Decision.run_job_with(self, ([("box.log", b"ok")], 0, {}), azure=False)
            self.assertTrue(seen and AZPW not in seen[-1])
        finally:
            b.control_ok = saved

    def test_each_new_compression_marker_is_unscannable_and_clean_text_is_not(self):
        _, _, nd = needle_set()
        pw = ("x " + AZPW).encode()
        import base64
        gz = gzip.compress(pw)
        cases = {"lz4 frame": b"\x04\x22\x4d\x18" + b"0" * 30, "7z": b"7z\xbc\xaf\x27\x1c" + b"0" * 30,
                 "base64 of gzip": base64.b64encode(gz), "base64 of gzip, url-safe": base64.urlsafe_b64encode(gz * 3), "base64 of zip": base64.b64encode(b"PK\x03\x04" + b"0" * 40),
                 "base64 of xz": base64.b64encode(b"\xfd7zXZ\x00" + b"0" * 40), "base64 of zstd": base64.b64encode(b"\x28\xb5\x2f\xfd" + b"0" * 40),
                 "base64 of bzip2": base64.b64encode(b"BZh91AY&SY" + b"0" * 40), "base64 of lz4": base64.b64encode(b"\x04\x22\x4d\x18" + b"0" * 40),
                 "base64 of 7z": base64.b64encode(b"7z\xbc\xaf\x27\x1c" + b"0" * 40), "base64 of gzip in the middle of a file": b"head\nline two\n" + base64.b64encode(gz) + b"\ntail\n",
                 "base64 of gzip glued to a prefix": b"HOST_" + base64.b64encode(gz), "base64 of gzip in quotes": b'{"blob": "' + base64.b64encode(gz) + b'"}', "wrapped base64 of gzip": base64.encodebytes(gz * 3)}
        for label, data in cases.items():
            d = os.path.join(self.tmp, "r3_" + label.replace(" ", "_").replace(",", "")); os.makedirs(d)
            open(os.path.join(d, "f.txt"), "wb").write(data)
            h, p, n = b.scan_tree(d, nd)
            self.assertGreater(p.get("unscannable", 0), 0, label); self.assertTrue(b.unscannable_reason(data), label)
        for label, data in {"hash lines": b"\n".join(("%064x" % i).encode() for i in range(2000)), "base64 of text": base64.b64encode(b"just some clean text with no stream in it, 0123456789"),
                            "words": b"the quick brown fox jumps over the lazy dog\n" * 50, "H4sI as a short token": b"see H4sI for details\n"}.items():
            self.assertIsNone(b.unscannable_reason(data), label)

if __name__ == "__main__":
    unittest.main()

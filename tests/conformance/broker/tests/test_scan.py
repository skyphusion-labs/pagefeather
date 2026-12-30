import importlib.util
import json
import shutil, io, os, re, subprocess, sys, tarfile, tempfile, unittest
from _h import b, B4Case, OUT

TOK = "cf-box-token-AbCdEf0123456789-ZyXwVu9876543210"
AZPW = "Az-Admin-Pw-0123456789abcdef-ghijklmnop-QRSTUVW-xyz"
PID = "psid0123456789"


def needle_set():
    sec, ids = b.prepare([TOK, AZPW], [PID])
    return sec, ids, b.needles(sec, ids)


def make_set(root, boxlog=None, members=None):
    os.makedirs(root, exist_ok=True)
    if boxlog is not None:
        open(os.path.join(root, "box.log"), "wb").write(boxlog)
    if members is not None:
        with tarfile.open(os.path.join(root, "out_out.tgz"), "w:gz") as tw:
            for name, data in members.items():
                ti = tarfile.TarInfo(name)
                if data is None:
                    ti.type = tarfile.DIRTYPE; tw.addfile(ti)
                else:
                    ti.size = len(data); tw.addfile(ti, io.BytesIO(data))


class Families(B4Case):
    def test_every_family_control_hits_its_own_regex_and_the_new_ones_exist(self):
        ok, bad = b.pattern_controls_ok()
        self.assertTrue(ok, bad)
        names = [f[0] for f in b.FAMILIES]
        for n in ("mysql-url-login", "az-admin-password-assign", "json-password-key", "phpass", "pscale-secret", "sqlite-header"):
            self.assertIn(n, names)
        self.assertEqual(len(names), len(set(names)))

    def test_a_family_whose_control_does_not_hit_is_reported(self):
        fams = list(b.FAMILIES); fams[0] = (fams[0][0], rb"never-matches-xyz", 0, fams[0][3])
        ok, bad = b.pattern_controls_ok(fams)
        self.assertFalse(ok); self.assertEqual(bad, [fams[0][0]])

    def hits(self, data):
        return b.scan_patterns(data)

    def test_real_redaction_clears_password_pattern_hits(self):
        spec = importlib.util.spec_from_file_location("conformance_redact", os.path.join(OUT, "..", "redact.py"))
        redact = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(redact)
        value = "fixture123"
        cases = (
            ("password: {}", "password-assign", False),
            ("{{ password: '{}' }}", "password-assign", False),
            ('DB_PASSWORD="{}";', "password-assign", False),
            ("DB_PASSWORD='{}'", "password-assign", False),
            ("--password={}", "password-assign", False),
            ('{{"password": "{}"}}', "json-password-key", False),
            (r'\"password\": \"{}\"', "password-assign", False),
            (r"\'passwd\': \'{}\'", "password-assign", False),
            ("?password={}&mode=test", "password-assign", False),
            ('"AZ_MYSQL_ADMIN_PASSWORD": "{}"', "az-admin-password-assign", False),
            ("AZ_MYSQL_ADMIN_PASSWORD={}", "az-admin-password-assign", False),
            ("AZ_PW={}", "password-assign", True),
            ("DB_PWD={}", "password-assign", False),
            ("define('DB_PASSWORD', '{}');", "php-define-password", True),
            ('define("DB_PASSWORD", "{}");', "php-define-password", True),
        )
        for template, family, use_known_value in cases:
            with self.subTest(template=template):
                raw = template.format(value)
                self.assertIn(family, self.hits(raw.encode()))
                if use_known_value:
                    raw, count = redact.mask_values(raw, redact.all_forms([value]))
                    self.assertEqual(count, 1)
                redacted, count = redact.redact_text(raw)
                self.assertEqual(count, int(not use_known_value))
                self.assertEqual(redacted, template.format("***"))
                self.assertEqual(self.hits(redacted.encode()), {})

    def _redactor(self):
        spec = importlib.util.spec_from_file_location("conformance_redact", os.path.join(OUT, "..", "redact.py"))
        redact = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(redact)
        return redact

    def test_redacted_value_with_separator_still_hits(self):
        # redact.py stops a value at , ; & ) } and leaves the tail, so the marker is followed by a
        # leftover secret. The scan must still hit it (ernst B1, fake values only).
        redact = self._redactor()
        cases = (
            ("MYSQL_PWD=68X,g3h2794c", "password-assign"),
            ("DB_PASSWORD: 4dXde;eb5YYZg", "password-assign"),
            ("db_passwd=g7aa5a1&d666Zcdh0Z", "password-assign"),
            ("password=abc)hunter2secret", "password-assign"),
            ("password=abcd}efghijkl", "password-assign"),
            ("AZ_MYSQL_ADMIN_PASSWORD=68X,g3h2794c", "az-admin-password-assign"),
            ("AZ_MYSQL_ADMIN_PASSWORD: 4dXde;eb5YYZg", "az-admin-password-assign"),
            ("password='abc'defghijk'", "password-assign"),
        )
        for raw, family in cases:
            with self.subTest(raw=raw):
                redacted, count = redact.redact_text(raw)
                self.assertGreaterEqual(count, 1)
                self.assertIn("***", redacted)
                self.assertIn(family, self.hits(redacted.encode()), redacted)

    def test_marker_exemption_is_exactly_three_asterisks_with_a_closed_tail(self):
        # ernst B2 and B3: a quoted marker with a tail, and any run of asterisks other than the
        # exact marker, must hit; the exact marker with a clean tail must not.
        for d in (b"password='***'tail", b"DB_PASSWORD='***'\"hunter2\"", b"password='***'defghijk'",
                  b"password='****'", b"password='*****'", b"password='**'", b'"password": "****"',
                  b"password=****", b"password=**", b"password=***x", b"password=***,x"):
            self.assertIn("password-assign", self.hits(d), d)
        for d in (b'{"password":"****"}', b'{"password":"**"}'):
            self.assertIn("json-password-key", self.hits(d), d)
        self.assertIn("php-define-password", self.hits(b"define('DB_PASSWORD', '****');"))
        self.assertIn("az-admin-password-assign", self.hits(b"AZ_MYSQL_ADMIN_PASSWORD='****'"))
        for d in (b"password=***", b"password='***'", b"password=***,\nnext", b"password='***' next", b"?password=***&mode=test"):
            self.assertNotIn("password-assign", self.hits(d), d)

    def test_compact_json_after_quoted_marker_does_not_hit(self):
        # ernst review 6409452643 on #2955 (Part of #2972): redactor output for compact JSON and
        # object dumps must not hold a box. Real redact_text first, then the scan.
        redact = self._redactor()
        raws = ('{"password":"hunter2hunter2","user":"x"}',
                'data: \'{"username":"admin","password":"hunter2hunter2"}\',',
                '{"body":"{\\"password\\":\\"hunter2hunter2\\"}"}',
                '[{"password":"hunter2hunter2"},{"password":"hunter2hunter2"}]')
        for raw in raws:
            with self.subTest(raw=raw):
                redacted, count = redact.redact_text(raw)
                self.assertGreaterEqual(count, 1)
                self.assertNotIn("hunter2", redacted)
                self.assertEqual(self.hits(redacted.encode()), {}, redacted)
        for d in (b'{"password":"***","user":"x"}', b'data: \'{"username":"admin","password":"***"}\',',
                  rb'{"body":"{\"password\":\"***\"}"}', b'[{"password":"***"},{"password":"***"}]'):
            self.assertNotIn("password-assign", self.hits(d), d)

    def test_marker_before_the_bytes_the_redactor_stops_at_does_not_hit(self):
        # pagefeather#2972 (ernst SHOULD-FIX 5 on #2955). Real redact.py output first, then the scan. SECRET_KV ends a value at " ' whitespace , ; & } ] ) and a backslash;
        # mask_values replaces a known value wherever it stands, so a full stop or a tag can follow. One row per form: (raw, known value to mask first or None).
        redact = self._redactor()
        v = "hunter2hunter2"
        rows = (
            ('{"cmd":"mysql --password=%s"}' % v, None),                       # next=quote: a command line inside a JSON string
            ('["mysql","--password=%s"]' % v, None),                           # quote then bracket
            ('{"args":["x password=%s]"]}' % v, None),                          # next=bracket then quote
            ('{"cmd":"mysql --password=%s\\" -u x"}' % v, None),               # next=backslash: the quote escaped inside escaped JSON
            ('wrong password=%s.\n' % v, v),                                    # next=dot: a known value masked, a sentence ends the line
            ('wrong password=%s.' % v, v),
            ('<code>password=%s</code>\n' % v, v),                              # next=lt: a known value masked in HTML
            ('<p>--password=%s</p>' % v, v),
        )
        for raw, known in rows:
            with self.subTest(raw=raw):
                if known:
                    raw, n = redact.mask_values(raw, redact.all_forms([known]))
                    self.assertEqual(n, 1)
                redacted, _ = redact.redact_text(raw)
                self.assertIn("***", redacted)
                self.assertNotIn(v, redacted)
                self.assertEqual(self.hits(redacted.encode()), {}, redacted)
        for d in (b'{"cmd":"mysql --password=***"}', b'["mysql","--password=***"]', b'{"args":["x password=***]"]}', rb'{"cmd":"mysql --password=***\" -u x"}',
                  b"wrong password=***.\n", b"wrong password=***.", b"<code>password=***</code>\n", b'x password=***", y'):
            self.assertNotIn("password-assign", self.hits(d), d)

    def test_marker_before_those_bytes_with_a_value_after_it_still_hits(self):
        # the exemption is the marker as the whole value: a real value after the same byte, or a real value before it, is a hit
        for d in (b'password=***"hunter2', b'password=***"hunter2"', b'password=***]"x', b'password=***\\x', b'password=***\\"x', b'password=***.hunter2', b'password=***. x',
                  b'password=***<b>hunter2', b'password=***</b>x', b"password=***'", b"password=***' x", b'password=***"x" y',
                  b'password=abc"', b'password=abc]"', b'password=abc\\"', b'password=abc.', b'password=abc<', b'password=****"', b'password=**"', b'password=***x"'):
            self.assertIn("password-assign", self.hits(d), d)

    def test_pattern_hit_names_the_class_of_the_next_byte_only(self):
        # the diagnostic: a fixed word per hit, never a byte or a value
        cases = ((b"password=***'x", "squote"), (b"password=***\"x", "quote"), (b"password=***]x", "bracket"), (b"password=***\\x", "backslash"),
                 (b"password=***.x", "dot"), (b"password=***<x", "lt"), (b"password=***,x", "comma"), (b"password=***;x", "semi"), (b"password=***&x", "amp"),
                 (b"password='*** x", "space"), (b"password='***", "eol"), (b"password=***x", "other"), (b"password=hunter2", "value"),
                 (b"password=******'", "squote"))
        for d, want in cases:
            with self.subTest(d=d):
                nxt = {}
                b.scan_patterns(d, None, nxt)
                got = nxt.get("password-assign", {})
                self.assertIn(want, got, (d, got))
                for k in got:
                    self.assertIn(k, b.NEXT_CLASSES)
        rec, pat = {}, {}
        b.add_patterns(b"password=hunter2secretvalue and password=***'x", b.fam_regexes(), pat, rec)
        self.assertEqual(rec["pattern_next"]["pa"], {"value": 1, "squote": 1})
        self.assertNotIn(b"hunter2", json.dumps(rec).encode())

    def test_pattern_next_codes_are_unique_and_safe_to_scan(self):
        # Every new family must survive a second scan of the serialized record.
        codes = list(b.NEXT_FAMILIES.values())
        self.assertEqual(len(codes), len(set(codes)))
        self.assertTrue(set(codes).isdisjoint(b.NEXT_FAMILIES))
        for code in codes:
            for category in b.NEXT_CLASSES:
                with self.subTest(code=code, category=category):
                    record = {"pattern_next": {code: {category: 1}}}
                    self.assertEqual(b.scan_patterns(json.dumps(record).encode()), {})

    def test_record_of_a_php_define_hit_adds_no_password_assign_hit(self):
        # pagefeather#3035: collect_and_scan scans json.dumps(rec); a key named like a family must not be a hit of another family
        for d in (b"define('DB_PASSWORD', 'hunter2secret');", b"password=hunter2secret", b"AZ_MYSQL_ADMIN_PASSWORD=hunter2secret"):
            rec, pat = {}, {}
            b.add_patterns(d, b.fam_regexes(), pat, rec)
            self.assertTrue(rec["pattern_next"], d)
            self.assertEqual(b.scan_patterns(json.dumps(rec).encode()), {}, (d, rec))

    def test_tag_after_the_marker_is_one_tag_of_a_fixed_list(self):
        # pagefeather#3034
        for d in (b"password=***<hunter2hunter2hunter2>", b"password=***<a1B2c3D4e5F6g7H8><i9J0k1L2m3N4o5P6>", b"password=***,<hunter2secret>,\"x\"", b"password=***<a><hunter2secret>",
                  b"password=***<b><i> x", b"password=***<b hunter2> x"):
            self.assertIn("password-assign", self.hits(d), d)
        for d in (b"<code>password=***</code>\n", b"<p>password=***</p> x", b"password=***<br>\n", b"password=***</TD>\n"):
            self.assertNotIn("password-assign", self.hits(d), d)

    def test_marker_tail_widenings_still_hit(self):
        # ernst SHOULD-FIX on #2955 (Closes #2981): each of these must hit.
        for d in (b"password=***' x", b"password=***. x", b"password=***&a,b=c", b"password=***&a/b=c",
                  b"password='***'tail", b"DB_PASSWORD='***'\"hunter2\"", b"password='***'defghijk'",
                  b"password=***,\"x", b"password=***}'x", b"password='***'x,\"y"):
            self.assertIn("password-assign", self.hits(d), d)

    def test_mysql_url_login(self):
        for d in (b"mysql://admin:Secret12345@h.mysql.database.azure.com:3306/db", b"mysqli://u:p@host", b"mariadb://root:s3cr3t@127.0.0.1/x", b"MySQL://U:P@h", b"url='mysql://a:b@c'", b"mysql://a:p%40ss@h"):
            self.assertIn("mysql-url-login", self.hits(d), d)
        for d in (b"mysql://host.example/db", b"mysql://user@host/db", b"mysql://user:@host", b"mysql://host:3306/db", b"postgres://a:b@c", b"see mysql:// and a@b"):
            self.assertNotIn("mysql-url-login", self.hits(d), d)

    def test_az_admin_password_assign(self):
        for d in (b"AZ_MYSQL_ADMIN_PASSWORD=abc", b"AZ_MYSQL_ADMIN_PASSWORD: abc", b"AZ_MYSQL_ADMIN_PASSWORD = 'abc'", b'AZ_MYSQL_ADMIN_PASSWORD="abc"', b'"AZ_MYSQL_ADMIN_PASSWORD": "abc"',
                  b"export AZ_MYSQL_ADMIN_PASSWORD=$X", b"az_mysql_admin_password=abc", b"AZ_MYSQL_ADMIN_PASSWORD=\tabc"):
            self.assertIn("az-admin-password-assign", self.hits(d), d)
        for d in (b"AZ_MYSQL_ADMIN_PASSWORD=", b"AZ_MYSQL_ADMIN_PASSWORD=\nAZ_MYSQL_HOST=h", b'AZ_MYSQL_ADMIN_PASSWORD=""', b"AZ_MYSQL_ADMIN_PASSWORD is required", b"AZ_MYSQL_ADMIN_USER=admin"):
            self.assertNotIn("az-admin-password-assign", self.hits(d), d)

    def test_json_password_key(self):
        for d in (b'{"password": "x"}', b'{"Password":"x"}', b'{ "PASSWORD" :   "x y" }', b'{"password":\n "x"}', b'{"a": 1, "password": "a\\"b"}',
                  b'{"db_password": "x"}', b'{"admin_password":"x"}', b'{"AZ_MYSQL_ADMIN_PASSWORD": "x"}', b'{"Db_PassWord" : "x y"}', b'{"a": {"user_password": "x"}}'):   # R1 lead 4: any key that ends in password
            self.assertIn("json-password-key", self.hits(d), d)
        for d in (b'{"password": ""}', b'{"password": null}', b'{"passwordless": "x"}', b'{"password_hint": "x"}', b'{"db_password": ""}', b'{"db_password": 5}', b'password: x', b'{"pass": "x"}'):
            self.assertNotIn("json-password-key", self.hits(d), d)


class ForbiddenNames(B4Case):
    def test_forbidden_names_table(self):
        yes = ["a-db.json", "x/y/site-db.json", "u.admin.json", "t.token", "dir/site.token", "onboard.env", "./onboard.env", "A/ONBOARD.ENV", "backend.hcl", "terraform.tfstate", "terraform.tfstate.backup",
               "x.tfstate", "x.tfstate.1", ".terraform/p", "a/.terraform/b/c", "deep/.TERRAFORM", "source.sql", "site.sqlite", "site.jsonl", "mysql.jsonl", "load.sql", "home.html", "content/x",
               "a/content/b.php", "any.sqlite", "dump.sql", "dump.sql.gz", "rows.jsonl", "src.tar", "src.tar.gz", "w.tar.xz", "a.sqlite3",
               "../onboard.env", "./x/../onboard.env", "x/onboard.env/y.txt", "a/../b/backend.hcl", "..\\onboard.env", "ONBOARD.ENV/x", "d/x.tfstate/y.txt", "q.sql/rows.txt",
               # R2 ernst 9: backups, env files, keys, WordPress config; a control character or a trailing space in any component
               "onboard.env.bak", "onboard.env~", "onboard.env ", ".env", "creds.env", "azure-admin.env", "a/.env.example", "x.env.bak", "a.tfvars", "k.pem", "id.key", "wp-config.php", "wp-config-sample.php",
               "x-db.json.bak", "x.admin.json.bak", "t.token.old", "backend.hcl.bak", "onboard.envx.txt", "a\x01b.txt", "d\tx/ok.txt", "ok.txt ", "dir /ok.txt", "x/y\x7f"]   # R1 lead 4: every component, raw and normalised
        no = [".hidden", "./.hidden", "rows.txt", "summary.json", "results/ok.log", "token", "environment.txt", "keyboard.txt", "a.pem.txt", "my-config.php", "wp-content-types.txt", "content-types.txt", "a/contents/b", "db.json", "admin.json", "x.hcl", "tfstate", "terraform.tf", "report.html", ""]
        for n in yes:
            self.assertTrue(b.forbidden_member(n), n)
        for n in no:
            self.assertFalse(b.forbidden_member(n), n)

    def test_a_forbidden_member_holds_the_outputs_like_a_scan_hit(self):
        _, _, nd = needle_set()
        make_set(os.path.join(self.tmp, "s1"), b"fine\n", {"rows.txt": b"ok\n", "sub/onboard.env": b"nothing secret\n"})
        rec = {}
        files, hits, pat = b.collect_and_scan(os.path.join(self.tmp, "s1"), rec, nd)
        self.assertEqual(pat, {"forbidden-member": 1}); self.assertEqual(hits, 0); self.assertEqual(rec["forbidden_members"], ["sub/onboard.env"])
        self.assertNotIn("sub/onboard.env", [f[0] for f in files]); self.assertNotIn("results/sub/onboard.env", [f[0] for f in files])   # its bytes are never read into the release set

    def test_unsafe_member_names_are_held_never_skipped(self):
        _, _, nd = needle_set()
        for i, name in enumerate(("../ok.txt", "./x/../ok.txt", "/abs/ok.txt", "a/../../ok.txt", "x/../y.txt", "C:/ok.txt", "../onboard.env", "./x/../onboard.env")):
            make_set(os.path.join(self.tmp, "u%d" % i), b"fine\n", {name: b"clean\n", "sib.txt": b"clean\n"})
            rec = {}
            files, hits, pat = b.collect_and_scan(os.path.join(self.tmp, "u%d" % i), rec, nd)
            self.assertGreater(pat.get("unsafe-member-name", 0), 0, name)   # held, not skipped
            self.assertEqual(sorted(f[0] for f in files), ["box.log", "results/sib.txt"], name)   # its bytes are never read into the release set
        make_set(os.path.join(self.tmp, "uf"), None, {"../onboard.env": b"clean\n", "./x/../onboard.env": b"clean\n"})
        _, _, pat = b.collect_and_scan(os.path.join(self.tmp, "uf"), {}, nd)
        self.assertEqual(pat, {"forbidden-member": 2, "unsafe-member-name": 2})

    def test_names_are_normalised_and_a_leading_dot_is_kept(self):
        _, _, nd = needle_set()
        make_set(os.path.join(self.tmp, "n1"), None, {".hidden": b"clean\n", "./dot.txt": b"clean\n", "a//b/./c.txt": b"clean\n", "d/.e": b"clean\n"})
        files, hits, pat = b.collect_and_scan(os.path.join(self.tmp, "n1"), {}, nd)
        self.assertEqual((hits, pat), (0, {}))
        self.assertEqual(sorted(f[0] for f in files), ["results/.hidden", "results/a/b/c.txt", "results/d/.e", "results/dot.txt"])   # lstrip("./") used to turn .hidden into hidden

    def test_a_results_tgz_that_does_not_parse_is_a_hit_that_holds_everything(self):
        _, _, nd = needle_set()
        bio = io.BytesIO()
        with tarfile.open(fileobj=bio, mode="w:gz") as tw:
            ti = tarfile.TarInfo("a.txt"); ti.size = 4000; tw.addfile(ti, io.BytesIO(b"z" * 4000))
        good = bio.getvalue()
        for i, (label, raw) in enumerate((("not a tar", b"nope, not an archive"), ("empty", b""), ("truncated in the body", good[:len(good) // 2]), ("truncated in the trailer", good[:-6]),
                                          ("bad gzip", b"\x1f\x8b" + b"\0" * 30))):
            d = os.path.join(self.tmp, "c%d" % i); os.makedirs(d)
            open(os.path.join(d, "box.log"), "wb").write(b"all ok\n")
            open(os.path.join(d, "out_out.tgz"), "wb").write(raw)
            rec = {}
            files, hits, pat = b.collect_and_scan(d, rec, nd)
            self.assertEqual(pat.get("unreadable-archive"), 1, label)   # the hit: the caller refuses to release on `hits or pat`, so box.log is held too
            self.assertIn("results_tgz_error", rec, label)
            self.assertNotIn("results/a.txt", [f[0] for f in files], label)
        d = os.path.join(self.tmp, "cgood"); os.makedirs(d)
        open(os.path.join(d, "out_out.tgz"), "wb").write(good)
        self.assertEqual(b.collect_and_scan(d, {}, nd)[1:], (0, {}))   # the control: the intact archive is clean

    def test_work_files_and_terraform_dirs(self):
        _, _, nd = needle_set()
        for i, name in enumerate(("source.sql", "x/site.sqlite", "load.sql", "home.html", "content", ".terraform", "a/terraform.tfstate.backup")):
            make_set(os.path.join(self.tmp, "w%d" % i), None, {name: None if name in ("content", ".terraform") else b"x\n"})
            _, _, pat = b.collect_and_scan(os.path.join(self.tmp, "w%d" % i), {}, nd)
            self.assertEqual(pat.get("forbidden-member"), 1, name)


class LogAndBoxEnv(B4Case):
    def test_a_log_write_failure_sets_the_flag_the_end_report_prints(self):
        b.LOG_FAIL["n"] = 0
        self.assertIsNone(b.log_fail_note())
        b.LOG = os.path.join(self.tmp, "no-such-dir", "log")
        b.log("a line that cannot be written")
        self.assertEqual(b.LOG_FAIL["n"], 1)
        self.assertIn("LOG WRITE FAILURES: 1", b.log_fail_note())
        b.LOG_FAIL["n"] = 0

    def test_boxenv_waits_ten_minutes_for_the_box_to_start(self):
        b.INPUTS["box.env"] = ("BOX_R2_ENDPOINT=https://%s.r2.cloudflarestorage.com\nBOX_R2_BUCKET=%s\n" % (b.RESULTS_ACCT, b.RESULTS_BUCKET))
        b.INPUTS["vultr.key"] = ("vultr-key-0123456789abcdef\n")
        e = b.boxenv("rc1212-b01")
        self.assertEqual(e["BOX_STARTED_WAIT_S"], "600")


class ValueScan(B4Case):
    def test_each_value_form_in_every_place_and_clean_green(self):
        sec, ids, nd = needle_set()
        self.assertTrue(b.control_ok(sec, nd, ids, required=[TOK, AZPW, PID]))
        n = 0
        for v, floor in ((TOK, 16), (AZPW, 16), (PID, b.ID_B64_FLOOR)):
            for form in b.value_forms(v, floor):
                n += 1
                make_set(os.path.join(self.tmp, "b%d" % n), b"a " + form + b" b\n", {"r.txt": b"clean\n"})
                self.assertGreater(b.collect_and_scan(os.path.join(self.tmp, "b%d" % n), {}, nd)[1], 0)
                make_set(os.path.join(self.tmp, "m%d" % n), None, {"r.txt": b"a " + form + b" b\n"})
                self.assertGreater(b.collect_and_scan(os.path.join(self.tmp, "m%d" % n), {}, nd)[1], 0)
        make_set(os.path.join(self.tmp, "clean"), b"all ok\n", {"r.txt": b"status 200 wall 12\n"})
        files, hits, pat = b.collect_and_scan(os.path.join(self.tmp, "clean"), {}, nd)
        self.assertEqual((hits, pat), (0, {})); self.assertEqual(sorted(f[0] for f in files), ["box.log", "results/r.txt"])

    def test_a_value_too_short_to_scan_fails_the_control(self):
        sec, ids = b.prepare([TOK], [PID])
        nd = b.needles(sec, ids)
        self.assertFalse(b.control_ok(sec, nd, ids, required=[TOK, "short-secret"]))   # not a needle: refused, never skipped


class ScanCli(B4Case):
    def patch_secrets(self):
        b.static_secret_values = lambda: ([TOK, AZPW], [PID])
        self.make_sources()

    def make_sources(self, azure=False):
        """Every value source the scan expects, as files (the VALUES come from the patched static_secret_values)."""
        for k, v in (("vultr.key", "v\n"), ("box.env", "BOX_R2_SECRET=x\n"), ("mint.tok", "m\n"), ("sweep.tok", "s\n"), ("pscale-admin.tok", "p\n")):
            b.INPUTS[k] = v
        self.lead("kinds.json", {"k": {"cf": {}, "azure": azure}})
        if azure:
            b.INPUTS["azure-admin-rc1212-mysql.env"] = "AZ_MYSQL_ADMIN_PASSWORD=x\n"

    def setUp(self):
        super().setUp()
        self._ssv = b.static_secret_values

    def tearDown(self):
        b.static_secret_values = self._ssv
        super().tearDown()

    def test_directory_scan_exit_codes(self):
        self.patch_secrets()
        d = os.path.join(self.tmp, "tree")
        os.makedirs(os.path.join(d, "sub"))
        open(os.path.join(d, "sub", "a.txt"), "w").write("counts only\n")
        self.assertEqual(b.scan_main(d), 0)
        open(os.path.join(d, "sub", "b.txt"), "w").write("x %s y\n" % AZPW)
        self.assertEqual(b.scan_main(d), 1)
        os.unlink(os.path.join(d, "sub", "b.txt"))
        open(os.path.join(d, "backend.hcl"), "w").write("ok\n")
        self.assertEqual(b.scan_main(d), 1)   # a forbidden name
        os.unlink(os.path.join(d, "backend.hcl"))
        open(os.path.join(d, "c.md"), "w").write('{"password": "hunter2"}\n')
        self.assertEqual(b.scan_main(d), 1)   # a pattern family
        os.unlink(os.path.join(d, "c.md"))
        os.symlink("/etc/hosts", os.path.join(d, "link"))
        self.assertEqual(b.scan_main(d), 1)   # a link is never followed and is a hit
        os.unlink(os.path.join(d, "link"))
        make_set(os.path.join(d, "arch"), None, {"x/.terraform/y": b"z\n"})
        self.assertEqual(b.scan_main(d), 1)   # a tgz inside is scanned member by member
        self.assertEqual(b.scan_main(os.path.join(d, "sub", "a.txt")), 0)   # a single file still works
        self.assertEqual(b.scan_main(os.path.join(self.tmp, "nope")), 2)

    def test_empty_directory_and_failed_controls_exit_2(self):
        self.patch_secrets()
        e = os.path.join(self.tmp, "empty"); os.makedirs(e)
        self.assertEqual(b.scan_main(e), 2)   # nothing scanned proves nothing
        d = os.path.join(self.tmp, "t"); os.makedirs(d); open(os.path.join(d, "a"), "w").write("x\n")
        saved = b.control_ok
        b.control_ok = lambda *a, **k: False
        try:
            self.assertEqual(b.scan_main(d), 2)
        finally:
            b.control_ok = saved
        saved = b.selftest
        b.selftest = lambda quiet=False: (False, ["x"])
        try:
            self.assertEqual(b.scan_main(d), 2)
        finally:
            b.selftest = saved


class BoxContract(B4Case):
    """#2548 RC1: the broker's outputs are what box-job.sh ships and what tools/box/box.py accepts (the first real create refused results.tgz?)."""
    def _box(self):
        import importlib.util
        here = os.path.dirname(os.path.abspath(b.__file__))
        spec = importlib.util.spec_from_file_location("box_for_contract", os.path.normpath(os.path.join(here, "..", "..", "..", "tools", "box", "box.py")))
        m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m, here

    def test_box_py_accepts_the_broker_outputs_for_the_real_job(self):
        box, here = self._box()
        job = open(os.path.join(here, "..", "box-job.sh")).read()
        self.assertIn("out.tgz", job)
        self.assertIsNone(box.outputs_error(b.BOX_OUTPUTS, job))
        self.assertIsNotNone(box.outputs_error("results.tgz?", job))   # the control: the old value is refused by the same check
        self.assertIn("out.tgz", box.split_outputs(b.BOX_OUTPUTS)[0])   # required, not optional
        self.assertEqual(b.RESULTS_TGZ, "out_out.tgz")                   # box.py fetch saves out/out.tgz as out_out.tgz

    def test_stop_txt_is_scanned_and_released(self):
        _, _, nd = needle_set()
        d = os.path.join(self.tmp, "stop"); make_set(d, b"ok\n", {"a.txt": b"clean\n"})
        open(os.path.join(d, b.STOP_FILE), "wb").write(b"stopped: cell a-c70 failed\n")
        files, hits, pat = b.collect_and_scan(d, {}, nd)
        self.assertEqual((hits, pat), (0, {}))
        self.assertIn("STOP.txt", [f[0] for f in files])
        d2 = os.path.join(self.tmp, "stop2"); make_set(d2, b"ok\n", {"a.txt": b"clean\n"})
        open(os.path.join(d2, b.STOP_FILE), "wb").write(("token " + TOK + "\n").encode())
        self.assertGreater(b.collect_and_scan(d2, {}, nd)[1], 0)   # a secret in STOP.txt is a hit


class SideFilesF1(B4Case):
    """#2688 ernst F1, N2: STOP.txt and box.log get the member checks (unscannable_reason) and the member size cap."""
    def _set(self, tag, src, data):
        d = os.path.join(self.tmp, tag); make_set(d, None, {"a.txt": b"clean\n"})
        open(os.path.join(d, src), "wb").write(data)
        rec = {}
        files, hits, pat = b.collect_and_scan(d, rec, needle_set()[2])
        return [f[0] for f in files], hits, pat, rec

    def test_encoded_token_is_held_back(self):
        import gzip, base64
        gz = gzip.compress(TOK.encode())
        for src, name in (("box.log", "box.log"), (b.STOP_FILE, "STOP.txt")):
            for i, (label, data) in enumerate((("gzip", gz), ("b64 gzip", base64.b64encode(gz)), ("prefix b64 gzip", b"STOPPED: " + base64.b64encode(gz) + b"\n"),
                                               ("utf-16", ("STOPPED: " + TOK + "\n").encode("utf-16")))):
                names, hits, pat, rec = self._set("%s%d" % (name, i), src, data)
                self.assertNotIn(name, names, (name, label))
                self.assertIn(name, rec.get("held_back_binary", []), (name, label))
                self.assertGreater(pat.get("unscannable", 0), 0, (name, label))   # a hold: the caller refuses the release on pat

    def test_clean_text_is_released(self):
        for src, name in (("box.log", "box.log"), (b.STOP_FILE, "STOP.txt")):
            names, hits, pat, _ = self._set("c" + name, src, b"STOPPED: the tier preflight refused the run\n")
            self.assertIn(name, names)
            self.assertEqual((hits, pat), (0, {}))

    def test_over_the_cap_is_held_and_not_read_whole(self):
        saved = b.SIDE_FILE_CAP
        b.SIDE_FILE_CAP = 64
        try:
            for src, name in (("box.log", "box.log"), (b.STOP_FILE, "STOP.txt")):
                names, hits, pat, rec = self._set("big" + name, src, b"x" * 65)
                self.assertNotIn(name, names)
                self.assertIn(name, rec.get("held_back_cap", []))
                self.assertGreater(pat.get("unscannable", 0), 0)
                names, hits, pat, rec = self._set("cap" + name, src, b"x" * 63 + b"\n")   # at the cap: released
                self.assertIn(name, names)
        finally:
            b.SIDE_FILE_CAP = saved


class SelfTest(B4Case):
    def test_selftest_passes_and_restores_state(self):
        before = (b.JOB, b.JOB_ACCT, b.RESULTS_ACCT, b.SPRINT, b.RUN_ROOT)
        ok, bad = b.selftest(quiet=True)
        self.assertTrue(ok, bad); self.assertEqual(bad, [])
        self.assertEqual((b.JOB, b.JOB_ACCT, b.RESULTS_ACCT, b.SPRINT, b.RUN_ROOT), before)

    def run_cli(self, path, *args):
        return subprocess.run([sys.executable, "-I", path] + list(args), capture_output=True, text=True, cwd=self.tmp, timeout=300)

    def test_cli_exit_code_and_summary_line(self):
        r = self.run_cli(os.path.join(OUT, "broker.py"), "--selftest")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertRegex(r.stdout.strip().splitlines()[-1], r"^SELFTEST OK: \d+ controls, 0 did not go red$")

    def mutant(self, old, new, which="broker.py"):
        """One mutant of broker.py or parallel.py in its own dir (the other file is copied beside it); the selftest of that copy must go red."""
        d = os.path.join(self.tmp, "mut"); os.makedirs(d, exist_ok=True)
        for fn in ("broker.py", "parallel.py", "config.py", "pins.py"):
            shutil.copy(os.path.join(OUT, fn), os.path.join(d, fn))
        src = open(os.path.join(OUT, which)).read()
        self.assertEqual(src.count(old), 1, "the mutation target must occur exactly once: " + old[:60])
        p = os.path.join(d, which)
        open(p, "w").write(src.replace(old, new))
        self.assertNotEqual(open(p).read(), src)   # the edit LOADED
        return self.run_cli(os.path.join(d, "broker.py"), "--selftest")

    def test_selftest_goes_red_on_each_class_of_defect(self):
        muts = [
            ("a family regex that cannot match", 'rb"\\b(?:mysql|mysqli|mariadb)[a-z0-9+.-]*://', 'rb"\\bNEVER(?:mysql|mysqli|mariadb)[a-z0-9+.-]*://'),
            ("the marker tail accepts any byte", '_MARKER_BOUND = rb"[,;})\\]]*(?:\\s|\\Z)"', '_MARKER_BOUND = rb".*"'),
            ("a quoted marker widened to any asterisk run", '(?P<quote>\\\\?[\'\\"])\\*\\*\\*(?P=quote)', '(?P<quote>\\\\?[\'\\"])\\*+(?P=quote)'),
            ("the quoted marker json tail removed", '_MARKER_TAIL + rb"|" + _QUOTED_MARKER_JSON_TAIL + rb")', '_MARKER_TAIL + rb"|NEVER" + _QUOTED_MARKER_JSON_TAIL + rb")'),
            ("quotes in the marker tail class", '_MARKER_BOUND = rb"[,;})\\]]*', '_MARKER_BOUND = rb"[,;})\\\'\\"\\]]*'),
            ("dot and angle bracket in the marker tail class", '_MARKER_BOUND = rb"[,;})\\]]*', '_MARKER_BOUND = rb"[,;})\\].<]*'),
            ("the marker close needs no boundary after it", r'_MARKER_CLOSE + rb"(?:" + _MARKER_BOUND', r'_MARKER_CLOSE + rb"(?:.*|" + _MARKER_BOUND'),
            ("a full stop after the marker anywhere", r'\.(?=\r?\n|\Z)|', r'\.|'),
            ("a single quote closes the marker", r'_MARKER_CLOSE = rb"(?:\\?\"|', r'_MARKER_CLOSE = rb"(?:\\?[\'\"]|'),
            ("an opening tag of any text after the marker", r'</?(?i:code|pre|p|br|td|tr|li|span|div|b|i|em|strong|samp|kbd)>)"', r'<[^\n]*)"'),
            ("a tag of any name, no fixed list", r'</?(?i:code|pre|p|br|td|tr|li|span|div|b|i|em|strong|samp|kbd)>)"', r'</?[A-Za-z0-9]*>)"'),
            ("a tag may repeat", r'|</?(?i:code|pre|p|br|td|tr|li|span|div|b|i|em|strong|samp|kbd)>)"', r'|(?:</?(?i:code|pre|p|br|td|tr|li|span|div|b|i|em|strong|samp|kbd)>)+)"'),
            ("the marker close may repeat", r'[,;})\]]*" + _MARKER_CLOSE + rb"(?:"', r'[,;})\]]*" + _MARKER_CLOSE + rb"+(?:"'),
            ("a run of backslashes before the quote", r'_MARKER_CLOSE = rb"(?:\\?\"|', r'_MARKER_CLOSE = rb"(?:\\*\"|'),
            ("the json tail after a closer needs no separator", r'_QUOTED_MARKER_JSON_TAIL = rb"[,}\]]+(?:', r'_QUOTED_MARKER_JSON_TAIL = rb"[,}\]]*(?:'),
            ("any text after the marker name equals", '|&[\\w.%\\[\\]-]+=|', '|&\\S+=|'),
            ("slash and colon in the marker name", '|&[\\w.%\\[\\]-]+=|', '|&[\\w.%/:\\[\\]-]+=|'),
            ("assignment markers counted as values", '_ASSIGN_NOT_MARKER = rb"(?!(?:(?P<quote>', '_ASSIGN_NOT_MARKER = rb"(?!(?:NEVER(?P<quote>'),
            ("the mysql url scheme widening removed", 'rb"\\b(?:mysql|mysqli|mariadb)[a-z0-9+.-]*://', 'rb"\\b(?:mysql|mysqli|mariadb)://'),
            ("a forbidden name dropped", '"onboard.env*", "backend.hcl*", ', '"onboard.env*", '),
            ("a json password key widened back to password only", 'rb"\\"[^\\"\\\\]*password\\"\\s*:', 'rb"\\"password\\"\\s*:'),
            ("a corrupt tgz no longer a hit", '            rec["results_tgz_error"] = repr(ex)\n            pat["unreadable-archive"] = pat.get("unreadable-archive", 0) + 1', '            rec["results_tgz_error"] = repr(ex)'),
            ("unsafe member names skipped again", "            unsafe, forbidden = unsafe_member(m.name), forbidden_member(m.name)", "            unsafe, forbidden = None, forbidden_member(m.name)"),
            ("the gzip trailer never read", "    _drain_gzip(tg)   #", "    pass   #"),
            ("forbidden names matched on the raw basename only", "    for p in comps(n) + comps(posixpath.normpath(n)):", "    for p in comps(n)[-1:]:"),
            ("the control character rule removed", '    if re.search(r"[\\x00-\\x1f\\x7f]", raw):', "    if False:"),
            ("the trailing space rule removed", '    if any(p != p.rstrip(" \\t") for p in raw.split("/")):', "    if False:"),
            ("the kept name stripped with lstrip again", 'keep.append(("results/" + posixpath.normpath(m.name.replace("\\\\", "/")), d))', 'keep.append(("results/" + m.name.lstrip("./"), d))'),
            ("a family renamed away", '("json-password-key", rb', '("json-pw", rb'),
            ("the site password family narrowed", '(?:password|passwd|_pw|_pwd)', '(?:password)'),
            ("the mysql command line family dropped", '("mysql-cli-password", rb', '("mysql-cli-pw", rb'),
            ("a forbidden directory dropped", 'FORBIDDEN_DIRS = (".terraform", "content")', 'FORBIDDEN_DIRS = ("content",)'),
            ("a base64 alignment not scanned", "    for pad in range(3):", "    for pad in range(1):"),
            ("url-safe base64 not scanned", "        for enc in (base64.b64encode, base64.urlsafe_b64encode):", "        for enc in (base64.b64encode,):"),
            ("url decoding removed from the live server check", "        cands = [urllib.parse.unquote(x), urllib.parse.unquote_plus(x)]", "        cands = []", "parallel.py"),
            ("hex decoding removed from the live server check", '            cands.append(bytes.fromhex(compact).decode("utf-8", "ignore"))', "            pass", "parallel.py"),
            ("the live server check removed", "    return isinstance(s, str) and any(LIVE_SERVER in v.lower() for v in _variants(s))", "    return False", "parallel.py"),
            ("the live server check of azure-admin.env removed", '        if live_server_ref(k) or live_server_ref(v):\n            raise Refused("%s holds', '        if False:\n            raise Refused("%s holds'),
            ("the letters-and-digits rule weakened to a length check", "    if not AZ_PW_RE.fullmatch(kv[AZ_SECRET_KEY]):", "    if len(kv[AZ_SECRET_KEY]) < AZ_PW_MIN:"),
            ("the azure management value refusal removed", "    return any(m in lv for m in AZ_MGMT_VALUE)", "    return False"),
            ("a binary member released", "            if unscannable_reason(d):", "            if False:"),
            ("a plain file that is unscannable passes the directory walk", "        elif unscannable_reason(d):   #", "        elif False:   #"),
            ("a member past the cap passes the directory walk", '            for k_ in ("held_back_cap", "held_back_binary"):', '            for k_ in ():'),
            ("the decision ignores pattern hits (if hits:)", '    if pat:\n        return ("hold", "pattern families %s" % sorted(pat))', '    if False:\n        return ("hold", "pattern families %s" % sorted(pat))'),
            ("the decision ignores value hits", '    if hits > 0:', '    if False:'),
            ("the azure password dropped from the required list", "([az_password] if az_password else [])", "[]"),
            ("the job text check removed", "    if live_server_ref(text):", "    if False:"),
            ("a read-back naming the results account allowed", "    if RESULTS_ACCT and RESULTS_ACCT in json.dumps(pols, sort_keys=True):", "    if False:"),
            ("the hyperdrive guard blind", "        if not isinstance(h, str) or not h or live_server_ref(h):", "        if False:"),
            ("the php define password family dropped", '("php-define-password", rb', '("php-define-pw", rb'),
            ("the space form of the mysql password flag dropped", '(?:-p\\S|--password[ \\t]+\\S)', '(?:-p\\S)'),
            ("lz4 and 7z not unscannable", 'b"\\x04\\x22\\x4d\\x18", b"7z\\xbc\\xaf\\x27\\x1c", b"\\xff\\xfe"', 'b"\\xff\\xfe"'),
            ("base64 text of a compressed stream not seen", "    if _B64_STREAM.search(d):", "    if False:"),
            ("a name of another box owned", "    return any(_starts(name, p) for p in _form_prefixes(stem))", "    return any(name.startswith(p) for p in _form_prefixes(stem))", "parallel.py"),
            ("the delete gate ignores ownership", '    if classify(scope, baseline, kind, name, oid) != "owned":', "    if False:", "parallel.py"),
            ("the delete gate ignores the read by id", "        if read_name(kind, oid) != name:", "        if False:", "parallel.py"),
            ("the delete gate allows a results bucket", "    if name in results_buckets:", "    if False:", "parallel.py"),
            ("the delete gate allows the broker's own token", "        if not own_ids or oid in own_ids:", "        if False:", "parallel.py"),
            ("the host is a pattern, not exact", "    return isinstance(host, str) and not host_denied(host) and host in SPRINT_AZURE_HOSTS", "    return isinstance(host, str) and host.endswith('.mysql.database.azure.com')", "parallel.py"),
            ("the results split never asserted", "    if RESULTS_ACCT is None or RESULTS_ACCT == JOB_ACCT:", "    return True\n    if RESULTS_ACCT is None or RESULTS_ACCT == JOB_ACCT:"),
            ("a lane account allowed as the results account", "    if RESULTS_ACCT in LANES.lane_accounts():", "    if False:"),
            ("the lane's own results bucket not asserted", '    if RESULTS_BUCKET != LANE.results_bucket or RESULTS_BUCKET != LANES.results["buckets"].get(JOB):', "    if False:"),
            ("a read-back naming the results account allowed", "    if RESULTS_ACCT and RESULTS_ACCT in json.dumps(pols, sort_keys=True):", "    if False:"),
            ("r2 floor: a fall is judged with <=", "    if got < cnt:\n        return \"modified\"", "    if got <= cnt:\n        return \"modified\""),
            ("r2 floor: any change is judged with != (the exact count back)", "    if got < cnt:\n        return \"modified\"", "    if got != cnt:\n        return \"modified\""),
            ("r2 floor: only an emptied bucket is judged (== 0)", "    if got < cnt:\n        return \"modified\"", "    if got == 0:\n        return \"modified\""),
            ("r2 floor: the r2count block of compare removed", "        v, line = r2_floor(b, cnt, (inv.get(\"r2count\") or {}).get(b))", "        v, line = None, None"),
            ("r2 floor: a rise is not reported", "    if got > cnt:\n        return \"accepted\"", "    if got > cnt + 10**12:\n        return \"accepted\""),
        ]
        if "--mutants" not in sys.argv[1:]:   # #5050: the mutants run only with --mutants, which CI passes
            print("mutants: left out %d (run with --mutants)" % len(muts), flush=True)
            return
        for label, old, new, *which in muts:
            r = self.mutant(old, new, *which)
            self.assertNotEqual(r.returncode, 0, "STAYED GREEN: " + label + "\n" + r.stdout[-400:])
            self.assertIn("SELFTEST FAILED", r.stdout, label)
        print("mutants: ran %d of %d in the list" % (len(muts), len(muts)), flush=True)


if __name__ == "__main__":
    unittest.main()

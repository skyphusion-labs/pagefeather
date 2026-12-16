"""preflight(): everything is read before the first box. Offline; the Cloudflare, Vultr and receipt inputs are mocked."""
import json, os, unittest
from _h import b, par, B4Case, FakeCF, ok, state, routes_for, make_receipt_for, H, PAID, FREE, JOB_BODY
AZPW = "Aa1" * 14 + "xx"   # a valid Azure admin password: 40 or more letters and digits


class Preflight(B4Case):
    def arm(self):
        """A complete mocked world for preflight(): lead files, box.env, Vultr, Cloudflare answers and a good receipt."""
        api, lb = self.lead_set()
        self.api = api
        b.VULTR_KEY_FILE = os.path.join(self.tmp, "vultr"); open(b.VULTR_KEY_FILE, "w").write("vultr-key-0123456789abcdef\n")
        open(os.path.join(self.tmp, "box.env"), "w").write("BOX_R2_ENDPOINT=https://%s.r2.cloudflarestorage.com\nBOX_R2_BUCKET=%s\nBOX_R2_KEY_ID=kid0123456789abcdef\nBOX_R2_SECRET=sec-0123456789abcdef-0123\n" % (b.RESULTS_ACCT, b.RESULTS_BUCKET))   # gitleaks:allow (a fake test value)
        self.lead("perm_allow.json", {"names": ["Workers Scripts Write"]})
        self.kinds = {"k1": {"cf": {"policies": [{"effect": "allow", "resources": {b.ACCT_KEY: "*"}, "permission_groups": [{"id": "g1"}]}], "life_s": 3600}, "doc": "kind-doc:1"}}
        self.routes = routes_for(api, b.JOB_ACCT, None)
        self.routes[("GET", b.token_path("account", "verify", b.JOB_ACCT))] = ok({"id": H("7"), "status": "active"})
        self.routes[("GET", b.token_path(b.JOB_TOKEN_SHAPE, "groups", b.JOB_ACCT))] = ok([{"id": "g1", "name": "Workers Scripts Write", "scopes": [b.ACCT_SCOPE]}])
        b.vultr_leftovers = lambda stem=None: {"instances": [], "firewall_groups": []}
        self.arm_kinds(self.kinds)   # kinds.json and a receipt that hashes its bytes (receipt_format 2)
        b.RECEIPT["lanes_bytes"] = json.dumps(self.lanes_obj).encode()
        # a lane-run root that is not halted
        os.makedirs(b.RUN_ROOT, exist_ok=True)

    def setUp(self):
        super().setUp()
        self._vl = b.vultr_leftovers

    def tearDown(self):
        b.vultr_leftovers = self._vl
        super().tearDown()

    def run_pf(self):
        b.cf = FakeCF(self.routes)
        return b.preflight()

    def refuses(self, why):
        with self.assertRaises(b.Refused, msg=why) as cm: self.run_pf()
        return str(cm.exception)

    def test_each_lane_passes_and_deletes_nothing(self):
        for lane in ("p", "w"):
            self.lane(lane)
            self.arm()
            self.arm_kinds(self.kinds, {"a1": ("mr1214%s-b01" % lane, JOB_BODY)})
            kinds = self.run_pf()
            self.assertEqual(sorted(kinds), ["k1"]); self.assertEqual(b.JOB, lane)
            self.assertEqual(b.JOB_ACCT, PAID); self.assertNotEqual(b.RESULTS_ACCT, b.JOB_ACCT)
            self.assertFalse([c for c in b.cf.calls if c[1] != "GET"])   # a preflight deletes nothing
            self.assertIsNotNone(b.RECEIPT["inner"])

    AZ = ".mysql.database.azure.com"

    def arm_azure(self, jobs, hosts, files=("mr1214p-mysql-1",), job_kinds=None, assign=None, site_kinds=None):
        """An armed world whose kinds.json has an azure kind k1 and a plain kind k2, a receipt that binds hosts to jobs, and a valid server file for each name in files."""
        self.arm()
        self.kinds["k1"]["azure"] = True
        self.kinds["k2"] = {"cf": self.kinds["k1"]["cf"], "doc": "kind-doc:2"}
        jk = job_kinds or {j: "k1" for j in jobs}
        # assign: the lead's kind name per job (assign.json); site_kinds: the receipt's SITE_KIND per job, which is NOT a kinds.json key (several kinds share one SITE_KIND)
        self.arm_kinds(self.kinds, jobs=jobs, hosts=hosts, job_kinds=site_kinds or jk, assign=jk if assign is None else assign)
        for n in ("mr1214p-mysql-1", "mr1214p-mysql-2"):   # a re-arm starts from no server file
            if os.path.exists(b.lead("azure-admin-%s.env" % n)):
                os.unlink(b.lead("azure-admin-%s.env" % n))
        for n in files:
            open(b.lead("azure-admin-%s.env" % n), "w").write("AZ_MYSQL_HOST=%s%s\nAZ_MYSQL_ADMIN_USER=u%s\nAZ_MYSQL_ADMIN_PASSWORD=%s\n" % (n, self.AZ, n.replace("-", ""), AZPW))

    def test_an_azure_job_with_a_host_and_its_file_starts(self):
        """The control of the four tests below: the good world passes, so a refusal there is the defect under test and nothing else."""
        self.arm_azure({"a1": ("mr1214p-b01", JOB_BODY)}, {"a1": "mr1214p-mysql-1" + self.AZ})
        self.assertEqual(sorted(self.run_pf()), ["k1", "k2"])

    def test_a_host_bound_in_the_receipt_with_no_server_file_refuses_the_start(self):
        """ernst #2665 SHOULD 3 (mutant M9, the loop that loads the server files replaced by pass): every host of the lane needs its own file, the second one too."""
        jobs = {"a1": ("mr1214p-b01", JOB_BODY), "a2": ("mr1214p-b02", JOB_BODY)}
        hosts = {"a1": "mr1214p-mysql-1" + self.AZ, "a2": "mr1214p-mysql-2" + self.AZ}
        self.arm_azure(jobs, hosts, files=("mr1214p-mysql-1",))
        self.assertIn("azure-admin-mr1214p-mysql-2.env", self.refuses("the second server has no file"))
        self.arm_azure(jobs, hosts, files=("mr1214p-mysql-2",))
        self.assertIn("azure-admin-mr1214p-mysql-1.env", self.refuses("the first server has no file"))
        self.arm_azure(jobs, hosts, files=("mr1214p-mysql-1", "mr1214p-mysql-2"))
        self.assertEqual(sorted(self.run_pf()), ["k1", "k2"])   # the control: both files, green

    def test_an_azure_job_with_no_host_refuses_at_the_start_not_at_the_mint(self):
        """ernst #2665 SHOULD 4: a mint refusal halts every lane on the account, so the start refuses. A host on a job whose kind is not azure refuses too."""
        jobs = {"a1": ("mr1214p-b01", JOB_BODY), "a2": ("mr1214p-b02", JOB_BODY)}
        self.arm_azure(jobs, {"a1": "mr1214p-mysql-1" + self.AZ})   # a2 is azure (k1) and has no host
        self.assertIn("mr1214p-b02", self.refuses("an azure job with no host"))
        self.arm_azure(jobs, {"a1": "mr1214p-mysql-1" + self.AZ, "a2": "mr1214p-mysql-2" + self.AZ}, files=("mr1214p-mysql-1", "mr1214p-mysql-2"), job_kinds={"a1": "k1", "a2": "k2"})
        self.assertIn("not azure", self.refuses("a host on a job of a plain kind"))
        self.arm_azure(jobs, {"a1": "mr1214p-mysql-1" + self.AZ}, job_kinds={"a1": "k1", "a2": "k2"})
        self.assertEqual(sorted(self.run_pf()), ["k1", "k2"])   # the control: one azure job with its host, one plain job without

    def test_the_start_reads_a_jobs_kind_from_assign_json_not_from_the_receipt_site_kind(self):
        """mr1214 live (both lane brokers refused at start: job p-approach-a, kind 'approach-a' is not azure): the receipt holds the SITE_KIND per job, kinds.json is keyed by the lead's kind names, and several kinds share one SITE_KIND. The job's kind is assign.json's."""
        jobs = {"a1": ("mr1214p-b01", JOB_BODY), "a2": ("mr1214p-b02", JOB_BODY)}
        self.arm_azure(jobs, {"a1": "mr1214p-mysql-1" + self.AZ}, assign={"a1": "k1", "a2": "k2"}, site_kinds={"a1": "approach-a", "a2": "approach-a"})
        self.assertEqual(sorted(self.run_pf()), ["k1", "k2"])   # one SITE_KIND, an azure kind with its host and a plain kind without: green
        self.arm_azure(jobs, {"a1": "mr1214p-mysql-1" + self.AZ, "a2": "mr1214p-mysql-2" + self.AZ}, files=("mr1214p-mysql-1", "mr1214p-mysql-2"), assign={"a1": "k1", "a2": "k2"}, site_kinds={"a1": "approach-a", "a2": "approach-a"})
        self.assertIn("not azure", self.refuses("a host on a job whose ASSIGNED kind is plain"))
        self.arm_azure(jobs, {"a1": "mr1214p-mysql-1" + self.AZ}, assign={"a1": "k1", "a2": "k1"}, site_kinds={"a1": "approach-a", "a2": "approach-a"})
        self.assertIn("mr1214p-b02", self.refuses("an ASSIGNED azure kind with no host"))

    def test_a_job_of_this_lane_with_no_usable_assign_entry_refuses_the_start(self):
        """Fail closed: no assign entry, or an assigned kind that kinds.json does not define, is refused at the start (never a skipped check)."""
        jobs = {"a1": ("mr1214p-b01", JOB_BODY)}
        self.arm_azure(jobs, {"a1": "mr1214p-mysql-1" + self.AZ}, assign={})
        self.assertIn("assign.json", self.refuses("no assign entry"))
        self.arm_azure(jobs, {"a1": "mr1214p-mysql-1" + self.AZ}, assign={"a1": "nokind"})
        self.assertIn("nokind", self.refuses("an assigned kind kinds.json does not define"))
        self.arm_azure(jobs, {"a1": "mr1214p-mysql-1" + self.AZ}, assign={"a1": "k1"})
        self.assertEqual(sorted(self.run_pf()), ["k1", "k2"])   # the control

    def test_an_azure_job_of_another_lane_does_not_need_a_host_in_this_lane(self):
        self.arm_azure({"a1": ("mr1214p-b01", JOB_BODY), "a2": ("mr1214w-b01", JOB_BODY)}, {"a1": "mr1214p-mysql-1" + self.AZ})   # a2 is lane w's: its host is lane w's check
        self.assertEqual(sorted(self.run_pf()), ["k1", "k2"])

    def test_an_old_azure_admin_env_in_the_lane_dir_refuses_the_start(self):
        """ernst #2665 SHOULD 6: the rc1212 single file is no longer read, so a copy left behind is refused loudly, with or without an azure kind."""
        self.arm_azure({"a1": ("mr1214p-b01", JOB_BODY)}, {"a1": "mr1214p-mysql-1" + self.AZ})
        open(b.lead("azure-admin.env"), "w").write("AZ_MYSQL_ADMIN_PASSWORD=%s\n" % AZPW)
        self.assertIn("azure-admin.env", self.refuses("an old single file"))
        self.arm()
        open(b.lead("azure-admin.env"), "w").write("x=y\n")
        self.assertIn("azure-admin.env", self.refuses("an old single file, no azure kind"))

    def test_no_receipt_no_start(self):
        """MUST 21: a missing receipt refuses the start; so does one that is not a pass, or changed."""
        self.arm(); b.RECEIPT["data"] = None
        self.assertIn("receipt", self.refuses("no receipt"))
        self.arm(); w = make_receipt_for(self.lanes); w["result"] = "fail"; b.RECEIPT["data"] = w
        self.refuses("not a pass")
        self.arm(); w = make_receipt_for(self.lanes); w["receipt"]["jobs"]["a1"] = "0" * 64; b.RECEIPT["data"] = w
        self.assertIn("digest", self.refuses("edited after the digest"))

    def test_each_precondition_refuses(self):
        self.arm(); os.unlink(os.path.join(b.LEAD_DIR, "baseline_%s.json" % PAID[:8])); self.refuses("no baseline")
        self.arm(); self.lead("baseline_%s.json" % PAID[:8], dict(state()[1], account=FREE)); self.refuses("baseline of another account")
        self.arm(); self.kinds["k1"]["azure"] = True; self.arm_kinds(self.kinds); self.refuses("azure kind with no azure-admin.env")   # re-armed: the receipt matches, so the azure rule is the refusal
        self.arm(); self.arm_kinds({"k1": dict(self.kinds["k1"], doc="uses pf-mysql-test")}); self.refuses("live server named in kinds.json")
        self.arm(); open(os.path.join(self.tmp, "box.env"), "w").write("BOX_R2_ENDPOINT=https://%s.r2.cloudflarestorage.com\nBOX_R2_BUCKET=%s\nBOX_R2_KEY_ID=k\nBOX_R2_SECRET=s\n" % (b.JOB_ACCT, b.RESULTS_BUCKET))
        self.refuses("the results endpoint is the job account")
        self.arm(); par.write_halt(b.RUN_ROOT, b.JOB_ACCT, "a halt"); self.assertIn("halt", self.refuses("the account is halted").lower())

    def test_account_not_at_baseline_refuses(self):
        self.arm(); self.api["tokens"].append({"id": H("5"), "name": "rogue", "policies": []})
        self.routes = routes_for(self.api, b.JOB_ACCT, None); self.routes[("GET", b.token_path("account", "verify", b.JOB_ACCT))] = ok({"id": H("7")})
        self.routes[("GET", b.token_path("account", "groups", b.JOB_ACCT))] = ok([{"id": "g1", "name": "Workers Scripts Write", "scopes": [b.ACCT_SCOPE]}])
        msg = self.refuses("a token that is not in the baseline")
        self.assertIn("not at baseline", msg); self.assertIn("rogue", msg)

    def test_resident_hyperdrive_configs_shrink_the_room_at_the_start(self):
        """ernst #2559 finding 10 (MUST 9): the caps (p 3 + w 3 + l 1 = 7) must fit in 25 minus the configs the baseline holds: 18 resident fit, 19 refuse the start."""
        for n, fits in ((18, True), (19, False)):
            self.arm()
            api, lb = state()
            cfgs = [{"id": "%032x" % (0xd00 + i), "name": "resident-hd-%02d" % i, "origin": {"host": "resident-%02d.example.com" % i}} for i in range(n)]
            api["hyperdrive"] = cfgs
            lb["hyperdrive"] = {c["id"]: {"name": c["name"], "host": c["origin"]["host"]} for c in cfgs}
            self.lead("baseline_%s.json" % PAID[:8], lb)
            self.routes = routes_for(api, b.JOB_ACCT, None)
            self.routes[("GET", b.token_path("account", "verify", b.JOB_ACCT))] = ok({"id": H("7"), "status": "active"})
            self.routes[("GET", b.token_path(b.JOB_TOKEN_SHAPE, "groups", b.JOB_ACCT))] = ok([{"id": "g1", "name": "Workers Scripts Write", "scopes": [b.ACCT_SCOPE]}])
            if fits:
                self.run_pf()
            else:
                self.assertIn("free Hyperdrive", self.refuses("19 resident configs leave 6 free for 7 boxes"))

    def test_hyperdrive_config_on_the_live_server_refuses_the_start(self):
        self.arm()
        self.api["hyperdrive"].append({"id": H("1"), "name": "old-az1212", "origin": {"host": "pf-mysql-test.mysql.database.azure.com"}})
        self.routes[("GET", b.list_path("hyperdrive"))] = ok(self.api["hyperdrive"])
        msg = self.refuses("a config on the live server")
        self.assertIn("hyperdrive_guard", msg); self.assertIn(H("1")[:8], msg)

    def test_a_leftover_box_of_the_lane_refuses_the_start(self):
        self.arm(); b.vultr_leftovers = lambda stem=None: {"instances": ["mr1214p-b09"], "firewall_groups": []}
        self.assertIn("leftovers", self.refuses("a Vultr leftover"))

    def test_accepted_ca_certificate_does_not_stop_the_start_and_is_logged_loudly(self):
        self.arm()
        self.api["ca_certs"].append({"id": "ca-9", "name": b.ACCEPTED_CA_NAME, "issuer": "CN=DigiCert Global Root G2,O=DigiCert Inc", "serial_number": "03:3A:F1:E6:A7:11:A9:A0:BB:28:64:B1:1D:09:FA:E5"})
        self.routes[("GET", b.list_path("ca_certs"))] = ok(self.api["ca_certs"])
        self.run_pf()
        self.assertIn("ACCEPTED (not swept, not a halt)", open(b.LOG).read())
        self.arm()   # the same certificate with a different serial is an unexpected addition
        self.api["ca_certs"].append({"id": "ca-9", "name": b.ACCEPTED_CA_NAME, "issuer": "CN=DigiCert Global Root G2,O=DigiCert Inc", "serial_number": "01:02"})
        self.routes[("GET", b.list_path("ca_certs"))] = ok(self.api["ca_certs"])
        self.refuses("an unexpected CA")


if __name__ == "__main__":
    unittest.main()

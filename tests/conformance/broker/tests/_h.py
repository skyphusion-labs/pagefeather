"""Shared helpers for the broker's offline tests: every HTTP call is mocked, nothing touches the network, a lead file or a credential. Every account id here is fake."""
import json, os, shutil, sys, tempfile, unittest, warnings

warnings.simplefilter("ignore", ResourceWarning)   # v3 style json.load(open(...)): short-lived, not a defect under test

sys.dont_write_bytecode = True
OUT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, OUT)
import broker as b   # noqa: E402
import parallel as par   # noqa: E402
import make_lead_baselines as mk   # noqa: E402

PAID, FREE = b.SYN_LEAD["p"], b.SYN_LEAD["res"]   # the lane account, and the results account (no lane sits on it)
H = lambda c: c * 32   # a 32-hex id


class FakeCF:
    """Routes {(method, path): response or [responses]}; a list is consumed in order and its last item repeats. Unknown routes answer 404. Every call is recorded."""

    def __init__(self, routes):
        self.routes, self.calls = routes, []

    def __call__(self, tok, method, path, body=None):
        self.calls.append((tok, method, path, body))
        r = self.routes.get((method, path))
        if r is None:
            return 404, {}
        if isinstance(r, list):
            return r[0] if len(r) == 1 else r.pop(0)
        return r


def ok(result, **extra):
    d = {"success": True, "result": result}
    d.update(extra)
    return 200, d


def state(job="p"):
    """A consistent synthetic account: (api lists by kind, the baseline the lead file would hold)."""
    pol = [{"effect": "allow", "resources": {"com.cloudflare.api.account.x": "*"}, "permission_groups": [{"id": "g"}]}]
    toks = [{"id": H("a"), "name": "api-token", "policies": pol, "expires_on": None}, {"id": H("b"), "name": "lead-token", "policies": pol, "expires_on": "2026-12-14T00:00:00Z"}]
    api = {"scripts": [{"id": "resident", "modified_on": "2026-01-01T00:00:00Z", "etag": "e1"}], "kv": [{"id": H("c"), "title": "kvres"}],
           "hyperdrive": [{"id": H("d"), "name": "hdres", "origin": {"host": "ok.example.com"}}], "r2": {"buckets": [{"name": "resbucket"}]},
           "d1": [{"uuid": "d1-uuid-0001", "name": "resdb"}], "dispatch": [], "tokens": toks, "do": [], "subdomain": {"subdomain": "sub"},
           "zones": [{"id": H("e"), "name": "z.site"}], "vectorize": [{"name": "vec"}], "queues": [],
           "ca_certs": [{"id": "ca-1", "name": "resca", "issuer": "CN=DigiCert Global Root G2,O=DigiCert Inc"}],
           "subscriptions": [{"id": H("f"), "rate_plan": "r2_paid", "state": "Paid", "price": 0, "frequency": "monthly"}]}
    lb = {"account": PAID, "token_list": "account",
          "tokens": {"ids": [H("a"), H("b")], "policies_sha256": {H("a"): mk.pol_hash(pol), H("b"): mk.pol_hash(pol)}, "expires_on": {H("a"): None, H("b"): "2026-12-14T00:00:00Z"}},
          "scripts": {"resident": {"modified_on": "2026-01-01T00:00:00Z", "etag": "e1"}}, "kv": {H("c"): "kvres"}, "hyperdrive": {H("d"): {"name": "hdres", "host": "ok.example.com"}},
          "ca_certs": {"ca-1": "resca"}, "d1": {"d1-uuid-0001": {"name": "resdb", "tables": 4}}, "r2": {"resbucket": 3}, "vectorize": ["vec"], "queues": [], "dispatch": [],
          "zones": {H("e"): "z.site"}, "subdomain": ["sub"], "subscriptions": {H("f"): "r2_paid"}}
    return api, lb


def routes_for(api, acct, shape=None):
    r = {}
    for kind, res in api.items():
        r[("GET", b.list_path(kind))] = ok(res)
    r[("GET", b.R2_USAGE_PATH % (acct, "resbucket"))] = ok({"objectCount": 3})
    r[("GET", b.D1_INFO_PATH % (acct, "d1-uuid-0001"))] = ok({"num_tables": 4})
    return r


def make_inv(api, job="p", lb=None):
    """The inventory as the real code builds it, from API-shaped answers."""
    saved = b.cf
    b.cf = FakeCF(routes_for(api, PAID, None))
    try:
        return b.inventory("sweep", "mint", lb or state(job)[1])
    finally:
        b.cf = saved


RECEIPT_FILES = {"rules_sha256": b"rules-file", "preflight_sha256": b"preflight-file", "box_job_sha256": b"box-job-file",   # the bytes the tests stand in for the files the receipt hashes
                 "broker_files": {"broker.py": b"broker-file", "parallel.py": b"parallel-file"}, "lanes_file": b"lanes-file", "kinds_file": b"kinds-file"}   # receipt_format 3
JOB_BODY = b"echo hi\n"


def make_receipt_for(lanes, jobs=None, retries=0, mutate=None, files=None, hosts=None, shared=(), job_kinds=None):
    """A preflight receipt (the wrapper) in rollins's format for these lanes: jobs = {attempt: (box stem, body bytes)}. mutate(receipt_dict) may break it BEFORE the digest is made."""
    jobs = jobs or {"a1": ("mr1214p-b01", JOB_BODY)}
    sha = par._sha
    rl = {n: {"account": l.account, "prefix": l.prefix, "retries": retries} for n, l in lanes._lanes.items()}
    caps = {"max_boxes": 12, "lanes": {n: {"max_boxes": l.max_boxes, "parallel": l.parallel} for n, l in lanes._lanes.items()}}
    f = files or RECEIPT_FILES
    r = {"receipt_format": par.RECEIPT_FORMAT, "hosts": dict(hosts or {}), "shared_hosts": list(shared), "round": "t", "jobs": {k: sha(v[1]) for k, v in jobs.items()}, "boxes": {k: v[0] for k, v in jobs.items()}, "kinds": dict(job_kinds) if job_kinds else {k: "b-dosql" for k in jobs},
         "lanes": rl, "caps": caps, "broker_path": "x", "lanes_sha256": sha(par.canonical(rl).encode()), "caps_sha256": sha(par.canonical(caps).encode()), "fixtures_sha256": sha(b"fx"),
         "rules": "x", "rules_sha256": sha(f["rules_sha256"]), "preflight_sha256": sha(f["preflight_sha256"]), "box_job_sha256": sha(f["box_job_sha256"]),
         "broker_sha256": {n: sha(v) for n, v in f["broker_files"].items()}, "lanes_file_sha256": sha(f["lanes_file"]), "kinds_sha256": {n: sha(f["kinds_file"]) for n in lanes._lanes}}
    if mutate:
        ol, oc = r["lanes_sha256"], r["caps_sha256"]
        mutate(r)
        if r.get("lanes_sha256") == ol:   # a mutation of the lanes or caps is made as the preflight would have hashed it, unless the test sets the hash itself
            r["lanes_sha256"] = sha(par.canonical(r["lanes"]).encode())
        if r.get("caps_sha256") == oc:
            r["caps_sha256"] = sha(par.canonical(r["caps"]).encode())
    return par.make_receipt(r)


class B4Case(unittest.TestCase):
    KEYS = ("S", "LOG", "LEAD_DIR", "JOB", "JOB_ACCT", "RESULTS_ACCT", "JOB_TOKEN_SHAPE", "ACCT_KEY", "OWN_IDS", "BASE_TOKEN_IDS", "BASE_PS_IDS", "SLEEP", "cf", "ps", "VULTR_KEY_FILE",
            "GROUPS", "ALLOW", "RESULTS_BUCKET", "LANES", "LANE", "PREFIX", "ZONE_ID", "RUN_ROOT", "SEAT", "SEAT_DIR", "MAX_BOXES", "PARALLEL")

    def setUp(self):
        warnings.simplefilter("ignore", ResourceWarning)   # the runner resets filters per test; v3 style json.load(open(...)) is not a defect under test
        self.tmp = tempfile.mkdtemp(prefix="mr1214-test-")
        self._saved = {k: getattr(b, k) for k in self.KEYS}
        self._lock_fd = b.LOCK["fd"]
        self.lanes_obj = b.synthetic_lanes_obj(os.path.join(self.tmp, "run"), os.path.join(self.tmp, "lead"), os.path.join(self.tmp, "seat"))
        self.lanes = par.parse_lanes(self.lanes_obj)
        b.configure_lane(self.lanes, "p")
        b.S, b.LOG, b.LEAD_DIR = self.tmp, os.path.join(self.tmp, "log"), os.path.join(self.tmp, "lead")
        os.makedirs(os.path.join(b.LEAD_DIR, "lane-p"))
        b.SLEEP = lambda s: None
        b.HALT.mine = None
        b.LIVE._main.update(run=None, tokens=None, tokvals=[], tokids=[], creds=None)
        b.LIVE._by.clear()
        b.LEAD_BASE["cache"] = None
        self._rcpt = (dict(b.RECEIPT), b.receipt_files)
        b.RECEIPT.update(data=None, inner=None, lanes_bytes=b"")
        b.receipt_files = lambda: dict(RECEIPT_FILES)

    def arm_kinds(self, kinds, jobs=None, hosts=None, job_kinds=None, assign=None):
        """Write this lane's kinds.json and a verified receipt whose kinds_sha256 is the hash of those bytes (MUST 21: the broker reads kinds.json only as the bytes the preflight hashed).
        assign.json (the lead's kind name per job, the file gate() reads) defaults to job_kinds, else the first kind for every job; pass assign={} for none. job_kinds is the receipt's SITE_KIND per job and need not name a kind."""
        p = self.lead("kinds.json", kinds)
        if assign is None:
            assign = dict(job_kinds) if job_kinds else {j: next(iter(kinds)) for j in (jobs or {"a1": 0})}
        self.lead("assign.json", assign)
        files = dict(RECEIPT_FILES, kinds_file=open(p, "rb").read())
        b.receipt_files = lambda: dict(files)
        b.RECEIPT["data"] = make_receipt_for(self.lanes, jobs=jobs, files=files, hosts=hosts, job_kinds=job_kinds)
        b.RECEIPT["inner"] = b.RECEIPT["data"]["receipt"]
        return files

    def tearDown(self):
        for k, v in self._saved.items():
            setattr(b, k, v)
        b.HALT.mine = None
        b.LIVE._by.clear()
        b.RECEIPT.clear(); b.RECEIPT.update(self._rcpt[0]); b.receipt_files = self._rcpt[1]
        b.LOCK["fd"] = self._lock_fd
        shutil.rmtree(self.tmp, ignore_errors=True)

    def lane(self, name):
        """Switch to another lane of the synthetic lanes.json (keeps the test's own S, LOG and LEAD_DIR)."""
        keep = (b.S, b.LOG, b.LEAD_DIR)
        b.configure_lane(self.lanes, name)
        b.S, b.LOG, b.LEAD_DIR = keep
        os.makedirs(os.path.join(b.LEAD_DIR, "lane-" + name), exist_ok=True)

    def lead(self, name, data):
        """A lead file: the account's baseline sits in LEAD_DIR, every other file in the lane's own dir."""
        d = b.LEAD_DIR if name.startswith("baseline_") else os.path.join(b.LEAD_DIR, "lane-" + b.JOB)
        p = os.path.join(d, name)
        with open(p, "w") as f:
            f.write(data if isinstance(data, str) else json.dumps(data))
        return p

    def loaded(self, lb, job="p"):
        """lb (the raw lead file) as the broker loads it."""
        self.lead("baseline_%s.json" % b.JOB_ACCT[:8], lb)
        return b.load_lead_baselines()

    def lead_set(self, job="p"):
        """A complete, valid lead dir for the lane."""
        api, lb = state(job)
        self.lead("baseline_%s.json" % b.JOB_ACCT[:8], lb)
        for t in ("mint.tok", "sweep.tok"):
            self.lead(t, t + "-value-0123456789abcdef\n")
        return api, lb

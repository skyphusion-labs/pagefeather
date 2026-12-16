#!/usr/bin/env python3
"""mr1214 parallel box broker (lead-run, bounded), pagefeather #2545, epic #2548. Base: the rc1212 broker v4 as ernst passed it in R6 (broker4.py, sha256 f20e3a2e...);
README.md lists the diff from that base. Controls follow ernst's TM-MR1214 (#2548 comment 7716275667) on top of the rc1212 controls (TM-RC1212-N, TM-v3-N below).

ONE broker process serves ONE lane: a lane is (account id, lane prefix), read from the lead's lanes.json (--lanes PATH, outside the repo; parallel.py holds the schema and every refusal).
The pure control library is parallel.py; the offline preflight (#2546) calls it and this file's checks, and its receipt is required to start (MUST 21).
Boxes of a lane may run at the same time up to the lane's parallel cap. Each box has a stem (lane prefix + run id, mr1214p-b07), made by an exclusive create; every name a box makes starts
with its stem in one of six shapes (parallel.owned), and the sweep after a box judges and deletes only those names.
The results bucket of a lane sits on the results account, which is no lane account (MUST 8).

Queue contract (seat side, SEAT_DIR):
  queue/<attempt>.sh     the job (regular file, owned by the seat, <= MAX_JOB_BYTES (256 KiB), name [a-z0-9][a-z0-9-]{0,19}), run as root on stock Ubuntu 24.04
                         after /root/creds.env arrives. The job file chooses NOTHING about its tokens, kind or names.
  queue/<attempt>.ready  empty file, written last
  queue/STOP             the broker exits after the current jobs
  results/<attempt>/     written AS the seat by the broker: BROKER.txt, box.log, STOP.txt, results/ (members of /root/out/out.tgz)
Lead side, LEAD_DIR/lane-<letter>/ (lead-only; the baselines are per account: LEAD_DIR/baseline_<account8>.json):
  assign.json  kinds.json  perm_allow.json  mint.tok  sweep.tok  azure-admin-<server>.env (azure kinds; one per sprint server, a box reads the one of its planned host)  mode.json  HANDOVER  as in rc1212; no instance.json, no PlanetScale (a kind with ps is refused).
  kinds.json per kind: {"cf": {"policies": [...], "life_s": N<=10800, "life_reason": "..."(needed above 3 h)}, "public": {"WFP_SAAS_ZONE_ID": ...}, "azure": bool, "doc": "path:line", "exclusive": bool (the c1 row)}
Fixed here, never by a job: the box stem, plan vhf-3c-8gb, region lax, outputs "out.tgz STOP.txt?" (BOX_OUTPUTS), --creds, the names of box_env().
Usage: python3 -I broker.py --lanes PATH --lane P --receipt PATH     run
       python3 -I broker.py --scan P --lanes PATH --lane LETTER --receipt PATH   scan a file or a directory (recursive): exit 0 clean, 1 hit, 2 control failed (or nothing to scan)
       python3 -I broker.py --selftest planted controls go red, a clean set goes green; no network, no lead files
"""
import base64, datetime, fcntl, fnmatch, hashlib, hmac, io, json, os, posixpath, re, shutil, signal, subprocess, sys, tarfile, tempfile, threading, time, urllib.parse, urllib.request, urllib.error
HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.append(HERE)   # python3 -I keeps the script directory out of sys.path; parallel.py sits beside this file (appended, so it can never shadow the standard library)
import parallel as par   # noqa: E402
from parallel import Refused   # noqa: E402,F401

# ---------- nothing about a lane, an account or a path is a constant here (MUST 1): configure_lane() sets these from lanes.json ----------
BOX = os.path.normpath(os.path.join(HERE, "..", "..", "..", "tools", "box", "box.py"))   # the product's own box driver, unchanged from main
SPRINT = par.SPRINT                                # mr1214
LANES = None                                       # the parsed lanes.json
LEAD_DIR = SEAT = SEAT_DIR = VULTR_KEY_FILE = RUN_ROOT = S = LANE = PREFIX = None
JOB = JOB_ACCT = RESULTS_ACCT = ACCT_KEY = ZONE_ID = RESULTS_BUCKET = LOG = None   # JOB is the lane letter
JOB_TOKEN_SHAPE = "account"                        # every lane account mints account tokens; no mr1214 box token is a user token or lives on the results account (MUST 8)
MAX_BOXES = PARALLEL = 0
UA = "mr1214-broker/5"
PS_ORG = "skyphusion-testing"
ACCEPTED_CA_NAME = "pagefeather-azure-digicert-g2"  # TM-RC1212-7: the one accepted, permanent addition to the CA list of the Paid account
LIVE_SERVER = par.LIVE_SERVER                      # TM-RC1212-3, MUST 3: no creds key or value may hold it (rg-pf-mysql-test contains it)
PS_TTL_FIELD = "ttl"                               # PlanetScale is unused this sprint (a kind with ps is refused); the helpers stay as passed in R6
PS_TTL_VALUE = 86400
ID_MIN_LEN = 10                                    # ids shorter than this cannot be scanned in all three base64 alignments: the control fails for them
ID_B64_FLOOR = 8                                   # base64 core floor for ids (values keep 16)
AZ_PW_MIN = 40                                     # TM-RC1212-5: the Azure admin password is at least 40 characters
START = time.time()
DEADLINE = START + 8 * 3600
JOB_CAP_S = 3 * 3600
BOX_PLAN = "vhf-3c-8gb"                             # Vultr high frequency, 3 vCPU, 8 GB (about $0.066/h): vc2-2c-2gb could not start the local dev server in 180 s (canary c11, 2026-12-16; #2548); the region stays lax
BOX_LABEL_PREFIX = "pfbox-"                          # tools/box/box.py create(api, "pfbox-" + run, ...): the Vultr label of a box and of its firewall (`<label> sentinel`)
BOX_OUTPUTS = "out.tgz STOP.txt?"                  # box-job.sh ships /root/out/out.tgz (required) and STOP.txt when it stops; box.py create refuses an optional or absent out.tgz (#2548 RC1)
RESULTS_TGZ = "out_out.tgz"                         # box.py fetch saves out/<name> as out_<name>
STOP_FILE = "out_STOP.txt"
SIDE_FILE_CAP = 50 * 1024 * 1024                    # box.log and STOP.txt: the same 50 MB as one tgz member (scan_tar); over it is a hold (#2688 ernst N2)
MAX_JOB_BYTES = 262144                             # 256 KiB. box-job.sh is ~96 KB (69 KB when this broker merged), so the old 65536 refused every real job (#2548). Vultr took 140,000 bytes of user-data on 2026-12-16 (base64 of a 96 KB job is ~128 KB)
TOKEN_MAX_LIFE_S = par.LIFE_HARD_CAP_S             # the hard ceiling of a token end date; check_scopes holds a normal box to 3 h (MUST 14)
NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,19}$")
KIND_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,19}$")
CF_API = "https://api.cloudflare.com/client/v4"
PS_API = "https://api.planetscale.com/v1"
SERIAL_KINDS = ("wfp", "npx")                      # kind-name prefixes that need the lead's handover in serial mode (see is_serial_kind: a zone resource or a WfP/dispatch group also does)
AZ_PUBLIC_KEYS = ("AZ_MYSQL_HOST", "AZ_MYSQL_ADMIN_USER")
AZ_SECRET_KEY = "AZ_MYSQL_ADMIN_PASSWORD"
AZ_KEYS = AZ_PUBLIC_KEYS + (AZ_SECRET_KEY,)
BOX_NAME_KEYS = ("NAMESPACE", "WFP_OUTBOUND", "WFP_SITEMAP_TITLE", "WFP_PROBE", "WFP_STATE_BUCKET")   # the broker writes these (MUST 4); a kind or a job cannot
PUBLIC_KEYS = ("CLOUDFLARE_ACCOUNT_ID", "WFP_SAAS_ZONE_ID", "PSCALE_ORG") + AZ_PUBLIC_KEYS + BOX_NAME_KEYS   # TM-v3-12, TM-RC1212-5, TM-MR1214-4
SECRET_KEYS = ("CLOUDFLARE_API_TOKEN", "PLANETSCALE_SERVICE_TOKEN_ID", "PLANETSCALE_SERVICE_TOKEN", AZ_SECRET_KEY)
KIND_PUBLIC_KEYS = ("WFP_SAAS_ZONE_ID",)           # what kinds.json "public" may name; the Azure keys come only from azure-admin-<server>.env, the names from box_env
PS_ALLOWED_ACCESS = ("create_databases",)          # never delete_databases (TM-v3-5)
SLEEP = time.sleep
RUN_RE = par.STEM_RE                                                # the PlanetScale helpers (unused this sprint) read these two names
RUN_TOKEN_NAME = re.compile(r"mr1214[a-z]-b\d\d-(?:cf|ps)")


class _PerBox:
    """The live state of a box (run, tokens, creds): one dict per box, found by the box's thread (a worker thread calls bind(stem)); the main thread, and recovery, have their own.
    Every existing LIVE[...] access therefore reads and writes the state of the box that is running it. all() lists them for the exit paths (MUST 7)."""

    def __init__(self):
        self._t, self._by, self._lock = threading.local(), {}, threading.Lock()
        self._main = {"run": None, "tokens": None, "tokvals": [], "tokids": [], "creds": None, "lock": threading.RLock()}

    def _cur(self):
        return getattr(self._t, "d", None) or self._main

    def bind(self, stem):
        d = {"run": stem, "tokens": None, "tokvals": [], "tokids": [], "creds": None, "lock": threading.RLock()}
        with self._lock:
            self._by[stem] = d
        self._t.d = d
        return d

    def unbind(self):
        d = getattr(self._t, "d", None)
        if d is not None:
            with self._lock:
                self._by.pop(d["run"] if d["run"] in self._by else next((k for k, v in self._by.items() if v is d), None), None)
        self._t.d = None

    def __getitem__(self, k):
        return self._cur()[k]

    def __setitem__(self, k, v):
        self._cur()[k] = v

    def get(self, k, default=None):
        return self._cur().get(k, default)

    def using(self, d):
        """Run a block as the box whose state dict is d (the exit path of one box, from the main thread)."""
        outer = self

        class _Ctx:
            def __enter__(s):
                s.prev = getattr(outer._t, "d", None)
                outer._t.d = d
                return d

            def __exit__(s, *a):
                outer._t.d = s.prev
        return _Ctx()

    def lock(self):
        """The token lock of the current box (MUST 7, 15; ernst #2559 finding 1). mint_cf holds it from the last halt read through the POST to the record of the new id, and
        end_box_tokens holds it while it deletes. So a halt from another thread (or the main thread) waits for a mint in flight to be RECORDED and then deletes it: a minted id is
        never without a record, and the record is never dropped before its delete is confirmed. Never call halt_all while holding it (halt_all takes every box's lock)."""
        d = self._cur()
        with self._lock:
            lk = d.get("lock")
            if lk is None:
                lk = d["lock"] = threading.RLock()
        return lk

    def all(self):
        with self._lock:
            return list(self._by.values()) + [self._main]

    def stems_live(self):
        with self._lock:
            return sorted(self._by)


LIVE = _PerBox()
OWN_IDS = set()   # ids of mint.tok and sweep.tok (preflight); delete_obj never deletes them
BASE_TOKEN_IDS = set()   # the lead's Cloudflare baseline token ids (preflight); cf_token_confirm_gone never deletes them (r2 SHOULD 6)
BASE_PS_IDS = set()      # the lead's PlanetScale baseline token ids (preflight); ps_token_delete_confirm never deletes them
GROUPS = None     # {permission group id: {"name", "scopes"}}, read in preflight
ALLOW = None      # the lead's permission-name allow list, read in preflight


class _Halt:
    """A halt is per ACCOUNT (MUST 7): setting a reason writes the account's halt file, and every lane on the account reads it before every mint. The reason of THIS process is kept too,
    so a broker that cannot write the file still stops itself."""

    def __init__(self):
        self.mine = None

    def __getitem__(self, k):
        if k != "why":
            raise KeyError(k)
        if self.mine:
            return self.mine
        if RUN_ROOT and JOB_ACCT:
            return par.read_halt(RUN_ROOT, JOB_ACCT)
        return None

    def __setitem__(self, k, v):
        if k != "why":
            raise KeyError(k)
        if v is None:
            self.mine = None
            return
        self.mine = self.mine or v
        if RUN_ROOT and JOB_ACCT:
            try:
                par.write_halt(RUN_ROOT, JOB_ACCT, v, PREFIX or "")
            except (OSError, par.Refused):
                pass


HALT = _Halt()
LOG_FAIL = {"n": 0}   # log writes that failed; the end report prints it
LOCK = {"fd": None}                                # the open lane lock file; never closed while the process lives
AZ_PW_RE = re.compile(r"[A-Za-z0-9]{40,}")         # R2 ernst MUST 2: letters and digits only, 40 or more: no quote, no shell or URL character, so the scan needle IS the value the box sees
CA_G2_SERIAL_HEX = "33af1e6a711a9a0bb2864b11d09fae5"   # R2 ernst 10: serial number of DigiCert Global Root G2 (03:3A:F1:E6:A7:11:A9:A0:BB:28:64:B1:1D:09:FA:E5), leading zero dropped

# Every baseline is a LEAD file read fresh by id (load_lead_baselines); nothing about the accounts is hard-coded here.
# "vectorize", "queues", "dispatch", "scripts", "r2" and "subdomain" are compared by NAME (the API gives no id or the id is the name); "tokens", "kv", "hyperdrive",
# "ca_certs", "d1" and "zones" are compared BY ID; Durable Object namespaces are judged by the script that owns them.
NAME_KINDS = ("scripts", "r2", "vectorize", "queues", "dispatch", "subdomain")
ID_KINDS = ("kv", "hyperdrive", "ca_certs", "d1", "zones", "subscriptions")   # subscriptions: by id with the rate plan name; any change is a non-clean diff, never swept
SWEEPABLE = ("scripts", "kv", "hyperdrive", "r2", "d1", "dispatch", "tokens", "vectorize", "queues")  # new rc1212* items of these kinds are deleted; zones and CA certificates never
# Token API shapes. The two accounts differ (lead, 2026-12-11), and both are constants the lead sets; no job ever names a path.
#   a lane account: ACCOUNT token  (mint POST /accounts/{id}/tokens, delete /accounts/{id}/tokens/{tid}, verify /accounts/{id}/tokens/verify)
#   the user shape (unused: no mr1214 box token is a user token or lives on the results account, MUST 8): USER token (mint POST /user/tokens with resource com.cloudflare.api.account.<id>, delete /user/tokens/{tid}, verify /user/tokens/verify)
TOKEN_SHAPES = {
    "account": {"mint": "/accounts/%(acct)s/tokens", "item": "/accounts/%(acct)s/tokens/%(tid)s", "verify": "/accounts/%(acct)s/tokens/verify", "groups": "/accounts/%(acct)s/tokens/permission_groups"},
    "user": {"mint": "/user/tokens", "item": "/user/tokens/%(tid)s", "verify": "/user/tokens/verify", "groups": "/user/tokens/permission_groups"},
}


def token_path(shape, what, acct, tid=""):
    return TOKEN_SHAPES[shape][what] % {"acct": acct, "tid": urllib.parse.quote(tid, safe="")}


LIST_PATHS = {
    "scripts": "/accounts/%s/workers/scripts", "kv": "/accounts/%s/storage/kv/namespaces", "hyperdrive": "/accounts/%s/hyperdrive/configs",
    "r2": "/accounts/%s/r2/buckets", "d1": "/accounts/%s/d1/database", "dispatch": "/accounts/%s/workers/dispatch/namespaces",
    "tokens": None, "acct_tokens": None, "subscriptions": "/accounts/%s/subscriptions", "do": "/accounts/%s/workers/durable_objects/namespaces", "subdomain": "/accounts/%s/workers/subdomain", "zones": "/zones?account.id=%s&per_page=50",
    "vectorize": "/accounts/%s/vectorize/v2/indexes", "queues": "/accounts/%s/queues", "ca_certs": "/accounts/%s/mtls_certificates",
}


def list_path(kind):
    """The list URL of one kind on the JOB account. The token list is the one the mint credential can read: the account list (Paid) or the user list (Free)."""
    if kind == "tokens":
        return "/accounts/%s/tokens" % JOB_ACCT if JOB_TOKEN_SHAPE == "account" else "/user/tokens"
    if kind == "acct_tokens":   # unused: no lane is on a user-token account (MUST 8)
        return "/accounts/%s/tokens" % JOB_ACCT
    return LIST_PATHS[kind] % JOB_ACCT


LIST_KEYS = {  # (name key, id key)
    "scripts": ("id", "id"), "kv": ("title", "id"), "hyperdrive": ("name", "id"), "r2": ("name", "name"), "d1": ("name", "uuid"),
    "dispatch": ("namespace_name", "namespace_id"), "tokens": ("name", "id"), "zones": ("name", "id"),
    "do": ("id", "id"), "subdomain": ("subdomain", "subdomain"), "vectorize": ("name", "name"), "queues": ("queue_name", "queue_id"),
    "ca_certs": ("name", "id"), "acct_tokens": ("name", "id"), "subscriptions": ("rate_plan", "id"),
}
DEL_PATHS = {  # kind -> (delete path, read-back path, key used in the path); tokens use token_path (delete_obj)
    "scripts": ("/accounts/%s/workers/scripts/%s?force=true", "/accounts/%s/workers/scripts/%s/settings", "name"),
    "kv": ("/accounts/%s/storage/kv/namespaces/%s", "/accounts/%s/storage/kv/namespaces/%s", "id"),
    "hyperdrive": ("/accounts/%s/hyperdrive/configs/%s", "/accounts/%s/hyperdrive/configs/%s", "id"),
    "r2": ("/accounts/%s/r2/buckets/%s", "/accounts/%s/r2/buckets/%s", "name"),
    "d1": ("/accounts/%s/d1/database/%s", "/accounts/%s/d1/database/%s", "id"),
    "dispatch": ("/accounts/%s/workers/dispatch/namespaces/%s", "/accounts/%s/workers/dispatch/namespaces/%s", "name"),
    "vectorize": ("/accounts/%s/vectorize/v2/indexes/%s", "/accounts/%s/vectorize/v2/indexes/%s", "name"),
    "queues": ("/accounts/%s/queues/%s", "/accounts/%s/queues/%s", "id"),
}
# UNVERIFIED shapes (written from the public client, not measured; fail closed when the answer does not parse; DELTA.md "Not measured"):
R2_USAGE_PATH = "/accounts/%s/r2/buckets/%s/usage"      # result.objectCount (int or digit string)
D1_INFO_PATH = "/accounts/%s/d1/database/%s"            # result.num_tables
# PlanetScale service-token calls. Create (ttl), get, list, delete are documented (planetscale.com/docs/api/reference/*); the GRANT path below is NOT documented: --ps-probe measures it,
# and the read-back falls back to service_token_accesses[] of the item GET when GET .../access does not answer 2xx (DELTA.md R2).
PS_TOKENS_PATH = "/organizations/%s/service-tokens"
PS_ACCESS_PATH = "/organizations/%s/service-tokens/%s/access"
PS_END_KEY = "expires_at"                                # key of the end time in the service-token read-back
PS_PROBE_DB = "mr1214-probe"                              # unused this sprint


def log(*a):
    line = time.strftime("%Y-%m-%dT%H:%M:%SZ ", time.gmtime()) + " ".join(str(x) for x in a)
    print(line, flush=True)
    try:
        with open(LOG, "a") as f:
            f.write(line + "\n")
    except OSError:
        LOG_FAIL["n"] += 1
        print("(log file unwritable: %s)" % LOG, flush=True)


class _R:
    def __init__(self, rc, out=b"", err=b""):
        self.returncode, self.stdout, self.stderr = rc, out, err


def seat(script, *args, stdin=None, timeout=60):
    """Run a FIXED script as the seat user; every queue-derived value is a positional arg ($1..), never inside the script text (TM-13).
    A timeout is a refusal (rc 124), never a hang."""
    try:
        return subprocess.run(["sudo", "-n", "-H", "-u", SEAT, "bash", "-c", script, "seat"] + list(args), input=stdin, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return _R(124)


def envfile(p):
    out = {}
    for ln in open(p):
        ln = ln.strip()
        if ln and not ln.startswith("#") and "=" in ln:
            k, v = ln.split("=", 1)
            out[k] = v
    return out


def lead(name):
    """A lead file of THIS lane: LEAD_DIR/lane-<letter>/<name>."""
    if not LEAD_DIR or not JOB:
        raise Refused("the lane is not configured")
    return os.path.join(LEAD_DIR, "lane-" + JOB, name)


OLD_AZURE_FILE = "azure-admin.env"   # the rc1212 single-server file: no longer read, so one left in a lane dir is refused at the start and read as a needle


def lane_azure_hosts():
    """The sprint hosts the receipt binds to a box of THIS lane (sorted); [] without a receipt. The one place that answers "which servers did this lane use"."""
    r = RECEIPT["inner"]
    if not isinstance(r, dict):
        return []
    boxes = r.get("boxes") or {}
    return sorted({h for j, h in (r.get("hosts") or {}).items() if str(boxes.get(j, "")).startswith(PREFIX)})


def azure_admin_files():
    """The azure-admin-<server>.env files of this lane that exist: exactly the six names of the host set, never a glob of the directory."""
    return [p for p in (lead("azure-admin-%s.env" % h[:-len(par.AZURE_DOMAIN)]) for h in sorted(par.SPRINT_AZURE_HOSTS)) if os.path.exists(p)]


def lead_acct(name):
    """A lead file of the ACCOUNT, shared by every lane on it (the baseline): LEAD_DIR/<name>."""
    if not LEAD_DIR:
        raise Refused("the lane is not configured")
    return os.path.join(LEAD_DIR, name)


def readtok(path):
    v = open(path).read().strip()
    if not v:
        raise Refused("empty credential file %s" % os.path.basename(path))
    return v


# ---------- HTTP ----------
# ---------- the lane, its account, the results account (MUST 1, 2, 8) ----------
def assert_split():
    """MUST 8: the results account is in no lane (no lane, no declared user) and is not the job account; the results bucket is this lane's own. Asserted at preflight, in
    check_results_target, in _sign (before every presign), in check_scopes and in mint_cf."""
    if LANES is None or LANE is None or JOB_ACCT is None or JOB_ACCT != LANE.account:
        raise Refused("the lane is not configured (lanes.json)")
    if RESULTS_ACCT is None or RESULTS_ACCT == JOB_ACCT:
        raise Refused("the results account is the job account: a box token could reach the results bucket")
    if RESULTS_ACCT in LANES.lane_accounts():
        raise Refused("the results account is a lane account: no mr1214 box token may sit on the account that holds results (MUST 8)")
    if RESULTS_BUCKET != LANE.results_bucket or RESULTS_BUCKET != "mr1214%s-results" % JOB:
        raise Refused("the results bucket is not this lane's own (mr1214%s-results)" % JOB)
    return True


def configure_lane(lanes, name):
    """Set this process's lane from the parsed lanes.json: account, prefix, caps, paths, the run dir S. No lane is read from anywhere else (MUST 2)."""
    global LANES, LANE, JOB, JOB_ACCT, RESULTS_ACCT, RESULTS_BUCKET, ACCT_KEY, ZONE_ID, PREFIX, MAX_BOXES, PARALLEL
    global LEAD_DIR, SEAT, SEAT_DIR, VULTR_KEY_FILE, RUN_ROOT, S, LOG
    ln = lanes.lane(name)
    LANES, LANE, JOB, PREFIX = lanes, ln, ln.name, ln.prefix
    JOB_ACCT, RESULTS_ACCT, RESULTS_BUCKET = ln.account, lanes.results["account"], ln.results_bucket
    ACCT_KEY = "com.cloudflare.api.account.%s" % JOB_ACCT
    ZONE_ID = lanes.accounts[JOB_ACCT]["zone_id"] if ln.zone else None
    MAX_BOXES, PARALLEL = ln.max_boxes, ln.parallel
    LEAD_DIR, SEAT, SEAT_DIR, VULTR_KEY_FILE = lanes.paths["lead_dir"], lanes.seat, lanes.paths["seat_dir"], lanes.paths["vultr_key_file"]
    RUN_ROOT = lanes.run_root
    S = os.path.join(RUN_ROOT, "lane-" + ln.name)
    LOG = os.path.join(S, "broker", "%s-broker.log" % ln.prefix.rstrip("-"))
    return assert_split()


def acquire_lock():
    """MUST 2: the lane's one lock, under the pinned run root. Refuses a second process on the lane. Called before anything is read or minted."""
    if LOCK["fd"] is not None:
        return
    if LANE is None:
        raise Refused("the lane is not configured")
    LOCK["fd"] = par.lane_lock(RUN_ROOT, JOB_ACCT, PREFIX)


def load_results_bucket():
    """The lane's results bucket, from lanes.json: {"bucket", "account"}. It is on the results account, in no lane; the baseline compare and the sweep never delete or flag it."""
    assert_split()
    return {"bucket": RESULTS_BUCKET, "account": RESULTS_ACCT}


def scope_for(stem=None):
    """What a sweep may judge: this box (stem), or the whole lane (stem None; only when no box of the lane is live). Declared: every other prefix on the account."""
    if LANE is None:
        raise Refused("the lane is not configured")
    return par.Scope(PREFIX, stem, LANES.others(PREFIX))


def box_names(stem):
    """The names the broker writes into the box environment (MUST 4)."""
    return par.box_env(stem)



# ---------- the live server and Azure management material (MUST 3, TM-RC1212-4) ----------
live_server_ref = par.live_server_ref   # one copy, in parallel.py: the preflight calls the same function (MUST 21)



AZ_MGMT_KEY = re.compile(r"^(?:ARM_|AZURE_)", re.I)
AZ_MGMT_VALUE = ("login.microsoftonline.com", "management.azure.com", "management.core.windows.net", "azureprofile", "msal_token_cache", "accesstokens.json",
                 "az login", "az account", "clientsecret", "serviceprincipal", "arm_client_secret", "azure_client_secret")


def azure_mgmt_material(k, v):
    """TM-RC1212-4: no Azure management credential on a box. A key that starts ARM_ or AZURE_, or a value that carries az login or service principal material."""
    if AZ_MGMT_KEY.match(k or ""):
        return True
    lv = str(v).lower()
    return any(m in lv for m in AZ_MGMT_VALUE)


def check_azure_keys(kv, host=None):
    """The three Azure keys, all present, the host one of the exact sprint servers (parallel.SPRINT_AZURE_HOSTS; the deny of pf-mysql* wins), and, when host is given, exactly the host the
    plan bound to this box; the admin login a plain name, the password 40 or more letters and digits and nothing else
    (R2 ernst MUST 2: a quote or any other character would make the box see a different string than the scan needle)."""
    if set(kv) & set(AZ_KEYS) != set(AZ_KEYS):
        raise Refused("an azure kind needs %s" % ", ".join(AZ_KEYS))
    if not par.host_ok(kv["AZ_MYSQL_HOST"]):
        raise Refused("AZ_MYSQL_HOST is not one of the exact sprint hosts (MUST 17)")
    if host is not None and kv["AZ_MYSQL_HOST"] != host:
        raise Refused("AZ_MYSQL_HOST is not the host the plan bound to this box (MUST 17)")
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{1,31}", kv["AZ_MYSQL_ADMIN_USER"]):
        raise Refused("AZ_MYSQL_ADMIN_USER is not a plain login name")
    if not AZ_PW_RE.fullmatch(kv[AZ_SECRET_KEY]):
        raise Refused("AZ_MYSQL_ADMIN_PASSWORD must be %d or more letters and digits and nothing else (no quote, no other character)" % AZ_PW_MIN)


def azure_admin_name(host):
    """The lead file of one sprint server: azure-admin-<server>.env (each server has its own admin password). The name comes from the exact host set, never from a job."""
    return "azure-admin-%s.env" % par.host_server(host)


def load_azure_admin(host):
    """azure-admin-<server>.env of this box's host: exactly the three Azure keys, checked as the creds are, and its AZ_MYSQL_HOST is the host asked for. Read only for a kind that sets azure true."""
    name = azure_admin_name(host)   # Refused for a host outside the exact set, before any file is read
    try:
        kv = envfile(lead(name))
    except OSError:
        raise Refused("%s is missing or unreadable" % name)
    if set(kv) != set(AZ_KEYS):
        raise Refused("%s must hold exactly %s" % (name, ", ".join(AZ_KEYS)))
    for k, v in kv.items():
        if live_server_ref(k) or live_server_ref(v):
            raise Refused("%s holds the live server name (MUST 3)" % name)
    check_azure_keys(kv, host)
    return kv


def http(method, url, headers, body=None, timeout=60):
    data = json.dumps(body).encode() if body is not None else None
    h = dict(headers)
    h["User-Agent"] = UA
    if data is not None:
        h["Content-Type"] = "application/json"
    r = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as x:
            return x.status, json.loads(x.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:
            return e.code, {}
    except Exception:
        return 0, {}


def cf(tok, method, path, body=None):
    return http(method, CF_API + path, {"Authorization": "Bearer " + tok}, body)


def ps(cred, method, path, body=None):
    """PlanetScale API call; cred is "<id>:<token>". UNVERIFIED against the live API (DELTA.md)."""
    return http(method, PS_API + path, {"Authorization": cred}, body)


def q(s):
    return urllib.parse.quote(s, safe="")


# ---------- inventory, baseline compare, sweep (TM-v3-1, v2 TM-17/19) ----------
def pol_hash(policies):
    """sha256 of the canonical JSON of a token's policies (the lead computes the same for baseline_tokens.json)."""
    return hashlib.sha256(json.dumps(policies, sort_keys=True, separators=(",", ":")).encode()).hexdigest()



def parse_list(kind, code, d):
    """One list response -> {"code", "items" {name: id} or None, "mod", "etag", "pol", "exp", "owner", "host", "issuer", "truncated"}. Fail closed: anything odd is items=None."""
    out = {"code": code, "items": None, "mod": {}, "etag": {}, "pol": {}, "exp": {}, "owner": {}, "host": {}, "issuer": {}, "serial": {}, "truncated": False}
    if code != 200 or not isinstance(d, dict) or d.get("success") is False:
        return out
    r = d.get("result")
    if kind == "r2" and isinstance(r, dict):
        r = r.get("buckets")
    if kind == "subdomain" and isinstance(r, dict):
        r = [r] if r.get("subdomain") else None
    if not isinstance(r, list):
        return out
    nk, ik = LIST_KEYS[kind]
    items = {}
    for x in r:
        if kind == "subscriptions" and isinstance(x, dict) and isinstance(x.get("rate_plan"), dict):   # R6 (lead 5): the live API gives rate_plan as an object; its id is the plan name
            x = dict(x, rate_plan=x["rate_plan"].get("id"))
        if not isinstance(x, dict) or not x.get(nk) or not isinstance(x[nk], str):   # R6: a name that is not a string fails closed (before: TypeError on a dict)
            return out
        name, key, i = x[nk], x[nk], 2
        while key in items:  # a duplicate name is a second object: it must not hide behind the first
            key = "%s#dup%d" % (name, i); i += 1
        items[key] = x.get(ik) or name
        if kind == "scripts":
            out["mod"][key] = x.get("modified_on")
            out["etag"][key] = x.get("etag")
        if kind in ("tokens", "acct_tokens"):
            pl = x.get("policies")
            out["pol"][key] = pol_hash(pl) if isinstance(pl, list) else None
            out["exp"][key] = x.get("expires_on")
        if kind == "do":
            out["owner"][key] = x.get("script") or ""
        if kind == "hyperdrive":
            o = x.get("origin")
            out["host"][key] = o.get("host") if isinstance(o, dict) else None
        if kind == "ca_certs":
            out["issuer"][key] = x.get("issuer")
            out["serial"][key] = x.get("serial_number")
    ri = d.get("result_info") or {}
    if not isinstance(ri, dict):
        return out
    if ri.get("cursor") or (isinstance(ri.get("total_count"), int) and ri["total_count"] > len(r)):
        out["truncated"] = True  # a capped page proves nothing about absence
    out["items"] = items
    return out


def _count(v):
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    if isinstance(v, str) and v.isdigit():
        return int(v)
    return None


def inventory(tok, mint=None, lb=None):
    """Every list with the sweep token, EXCEPT the token list (read with the mint token: a token made through the API cannot manage tokens, so the sweep token
    may not be able to read it). With the lead baselines it also reads the object count of each resident bucket and the table count of each resident D1 (by uuid)."""
    inv = {}
    for kind in LIST_PATHS:
        if kind == "acct_tokens":
            continue  # no lane is on a user-token account (MUST 8): there is no second token list
        c, d = cf(mint if (kind in ("tokens", "acct_tokens") and mint) else tok, "GET", list_path(kind))
        inv[kind] = parse_list(kind, c, d)
    inv["r2count"], inv["d1info"] = {}, {}
    for b in sorted((lb or {}).get("r2", {})):
        c, d = cf(tok, "GET", R2_USAGE_PATH % (JOB_ACCT, q(b)))
        r = d.get("result") if c == 200 and isinstance(d, dict) else None
        inv["r2count"][b] = _count(r.get("objectCount")) if isinstance(r, dict) else None
    for u in sorted((lb or {}).get("d1", {})):
        c, d = cf(tok, "GET", D1_INFO_PATH % (JOB_ACCT, q(str(u))))
        r = d.get("result") if c == 200 and isinstance(d, dict) else None
        inv["d1info"][u] = _count(r.get("num_tables")) if isinstance(r, dict) else None
    return inv


def _readable(inv, kind):
    v = inv.get(kind)
    return v if v and v["code"] == 200 and v["items"] is not None and not v["truncated"] else None


def _serial_is_g2(s):
    """True when s is the serial number of DigiCert Global Root G2, as hex (colons and a leading zero allowed) or as the decimal integer the API may print."""
    t = str(s or "").replace(":", "").replace(" ", "").lower()
    if not t:
        return False
    if t.lstrip("0") == CA_G2_SERIAL_HEX:
        return True
    return t.isdigit() and int(t) == int(CA_G2_SERIAL_HEX, 16)


def _ca_accepted(v, key, lb):
    """TM-RC1212-7, R2 ernst 10: the one accepted, permanent addition. Only on the Paid account, only the exact name, only when NO baseline certificate already has that name,
    and only when the certificate's serial number is the serial of DigiCert Global Root G2 (a pin, not issuer text). A serial the list does not show is not accepted."""
    if key != ACCEPTED_CA_NAME:
        return False
    if ACCEPTED_CA_NAME in set((lb.get("ca_certs") or {}).values()):
        return False
    return _serial_is_g2((v.get("serial") or {}).get(key))


def _is_single(kind, name):
    return name in par.SINGLETONS.get(kind, ())


def _new(rep, scope, kind, name, key):
    """MUST 6: one NEW item (not in the baseline) goes into exactly one class. a: owned by this scope and of a sweepable kind -> to_delete. b: a declared prefix of another box, lane or
    user -> declared (not judged, never deleted). singleton (MUST 12) -> accepted, never judged. d: anything else -> left (halts)."""
    if _is_single(kind, name):
        rep["accepted"].append("%s %s (singleton)" % (kind, name)); return
    if kind in SWEEPABLE and scope.owns(name):
        rep["to_delete"].setdefault(kind, []).append(key)
    elif scope.is_declared_other(name):
        rep["declared"].setdefault(kind, []).append(key)
    else:
        rep["left"].setdefault(kind, []).append(key)


def compare(inv, lb, results_bucket=None, now=None, scope=None):
    """Pure. Against the lead's baselines of the job account, BY ID where the API gives one (tokens, KV, Hyperdrive, CA certificates, D1, zones) and by name for the rest
    (scripts, R2, Vectorize, queues, dispatch namespaces, the workers.dev subdomain). A new rc1212* item of a SWEEPABLE kind -> to_delete; any other new item -> left;
    a baseline item gone -> missing; a resident script whose modified_on or etag changed, a bucket whose object count changed, the D1 tables changed, a baseline token whose
    policies changed, an item renamed under its id -> modified; an unreadable, capped or absent list -> unreadable. The lead's results bucket is never to_delete, left or
    missing. The one accepted CA certificate is reported as accepted, not as a difference. A baseline token that has an end date in the past may be gone (expired)."""
    if not isinstance(lb, dict):
        raise Refused("lead baselines not loaded")
    now = time.time() if now is None else now
    scope = scope or scope_for(None)   # no scope given: the lane-wide scope (valid only when no box of the lane is live)
    rep = {"unreadable": [], "to_delete": {}, "left": {}, "missing": {}, "modified": [], "dependent": {}, "accepted": [], "expired": [], "declared": {}}
    for kind in NAME_KINDS:
        v = _readable(inv, kind)
        if not v:
            rep["unreadable"].append(kind); continue
        bl, names = set(lb[kind]), set(v["items"])
        for n in sorted(names - bl):
            _new(rep, scope, kind, n.split("#dup")[0] if "#dup" in n else n, n)
        miss = sorted(x for x in bl - names if not _is_single(kind, x))
        if miss:
            rep["missing"][kind] = miss
    for kind in ID_KINDS:
        v = _readable(inv, kind)
        if not v:
            rep["unreadable"].append(kind); continue
        byid = {i_: k_ for k_, i_ in v["items"].items()}
        bl = lb[kind]
        for i_ in sorted(set(byid) - set(bl)):
            key = byid[i_]; nm = key.split("#dup")[0]
            if kind == "ca_certs" and _ca_accepted(v, key, lb):
                rep["accepted"].append(nm); continue
            _new(rep, scope, kind, nm, key)
        miss = sorted(i_[:8] for i_ in set(bl) - set(byid))
        if miss:
            rep["missing"][kind] = miss
        for i_ in sorted(set(bl) & set(byid)):
            want = bl[i_]["name"] if kind in ("d1", "hyperdrive") else bl[i_]
            if byid[i_].split("#dup")[0] != want:
                rep["modified"].append("%s %s renamed" % (kind, i_[:8]))
            if kind == "hyperdrive" and v["host"].get(byid[i_]) != bl[i_]["host"]:   # R2 ernst 11: the origin host of a resident config is pinned too
                rep["modified"].append("hyperdrive %s origin host changed" % i_[:8])
    v = _readable(inv, "do")
    if not v:
        rep["unreadable"].append("do")
    else:
        for n in sorted(v["items"]):
            owner = v["owner"].get(n, "")
            if owner in lb["scripts"]:
                continue  # a namespace of a resident script: the script's etag guards it
            if scope.owns(owner):
                rep["dependent"].setdefault("do", []).append(n)  # a DO namespace of this box's script dies with that script; it must be gone on the re-read
            elif scope.is_declared_other(owner):
                rep["declared"].setdefault("do", []).append(n)   # a sibling box's: not judged
            else:
                rep["left"].setdefault("do", []).append(n)
    v = _readable(inv, "tokens")
    if not v:
        rep["unreadable"].append("tokens")
    else:
        byid = {i_: k_ for k_, i_ in v["items"].items()}
        want = set(lb["tokens"]["ids"])
        for i_ in sorted(set(byid) - want):
            nm = byid[i_]
            nm0 = nm.split("#dup")[0]
            if scope.token_owned(nm):
                rep["to_delete"].setdefault("tokens", []).append(nm)
            elif scope.is_declared_other(nm0):
                rep["declared"].setdefault("tokens", []).append(nm)
            else:
                rep["left"].setdefault("tokens", []).append(nm)
        miss = []
        for i_ in sorted(want - set(byid)):
            e = (lb["tokens"].get("expires_on") or {}).get(i_)
            try:
                gone_ok = bool(e) and parse_iso(e) < now
            except ValueError:
                gone_ok = False
            (rep["expired"] if gone_ok else miss).append(i_[:8])
        if miss:
            rep["missing"]["tokens"] = miss
        for i_, h in sorted(lb["tokens"]["pol"].items()):
            if i_ in byid and v["pol"].get(byid[i_]) != h:
                rep["modified"].append("token %s policies" % i_[:8])

    sc = _readable(inv, "scripts")
    if sc:
        for n, m in sorted(lb["scripts"].items()):
            if _is_single("scripts", n):
                continue   # MUST 12: pf-purge-budget is accepted present or absent, redeployed or not
            if sc["mod"].get(n) != m["modified_on"] or sc["etag"].get(n) != m["etag"]:
                rep["modified"].append(n)
    for b, cnt in sorted(lb["r2"].items()):
        got = (inv.get("r2count") or {}).get(b)
        if got is None:
            rep["unreadable"].append("r2count " + b)
        elif got != cnt:
            rep["modified"].append("r2 %s objects %d (baseline %d)" % (b, got, cnt))
    for u, spec in sorted(lb["d1"].items()):
        t = (inv.get("d1info") or {}).get(u)
        if t is None:
            rep["unreadable"].append("d1info " + spec["name"])
        elif t != spec["tables"]:
            rep["modified"].append("d1 %s tables %d (baseline %d)" % (spec["name"], t, spec["tables"]))
    rep["unreadable"] = sorted(set(rep["unreadable"]))
    return rep


def hyperdrive_guard(inv):
    """TM-RC1212-6, MUST 6: the Hyperdrive configs of the job account with their origin hosts. {"bad": [id8...], "unreadable": bool}. A host that holds pf-mysql-test (also after
    URL, base64 or hex decoding), or a config whose host cannot be read, is bad: the broker halts. An unreadable or capped list is unreadable (never clean)."""
    v = _readable(inv, "hyperdrive")
    if not v:
        return {"bad": [], "unreadable": True}
    bad = []
    for key, i_ in v["items"].items():
        h = v["host"].get(key)
        if not isinstance(h, str) or not h or live_server_ref(h):
            bad.append(str(i_)[:8])
    return {"bad": sorted(bad), "unreadable": False}


def _read_name(tok, kind, oid):
    """The name of an object read BY ID right now (MUST 5): the GET before the DELETE of a kind deleted by id. None when it cannot be read."""
    dp, rp, key = DEL_PATHS[kind]
    c, d = cf(tok, "GET", rp % (JOB_ACCT, q(str(oid))))
    r = d.get("result") if c == 200 and isinstance(d, dict) else None
    nk = LIST_KEYS[kind][0]
    v = r.get(nk) if isinstance(r, dict) else None
    return v if isinstance(v, str) else None


def delete_obj(tok, kind, name, oid, scope, baseline):
    """Delete one NEW object by exact name and read it back 404, after parallel.check_delete: the kind is sweepable; the name is owned by this scope (the box, or the lane when none is
    live); the name and id are not in the baseline; not a singleton or the results bucket; a token is a per-box token and not the broker's own; a kind deleted by id is read by id again
    and must still carry the name. The caller builds the delete list only from compare()'s to_delete, which is built only through scope.owns.
    MUST 5 (ernst #2559 finding 4): there is NO default. No scope, no baseline (or an empty one), or a lane-wide scope while a box of the lane is live: refused, fail closed."""
    if kind not in DEL_PATHS and kind != "tokens":
        raise Refused("refused to delete %s %r" % (kind, name))
    if not isinstance(scope, par.Scope):
        raise Refused("refused to delete %s %r: no scope (the box, or the lane when no box is live)" % (kind, name))
    if scope.stem is None and LIVE.stems_live():
        raise Refused("refused to delete %s %r: a lane-wide scope while a box of the lane is live (%s)" % (kind, name, ", ".join(LIVE.stems_live())))
    if baseline is None:
        raise Refused("refused to delete %s %r: no baseline" % (kind, name))
    par.check_delete(scope, baseline, kind, name, oid, read_name=lambda k, i: _read_name(tok, k, i), own_ids=OWN_IDS, results_buckets=(RESULTS_BUCKET,))
    if kind == "tokens":
        p = token_path(JOB_TOKEN_SHAPE, "item", JOB_ACCT, str(oid))
        dc, _ = cf(tok, "DELETE", p)
        rc, _ = cf(tok, "GET", p)
        return {"delete": dc, "read_back": rc, "gone": rc == 404}
    dp, rp, key = DEL_PATHS[kind]
    k = q(name if key == "name" else str(oid))
    dc, _ = cf(tok, "DELETE", dp % (JOB_ACCT, k))
    rc, _ = cf(tok, "GET", rp % (JOB_ACCT, k))
    return {"delete": dc, "read_back": rc, "gone": rc == 404}


LEAD_BASE = {"cache": None}   # the baseline as parallel.classify reads it ({"names": {kind: set}, "ids": {kind: set}}), set by diff_and_sweep from the lead's file


def baseline_view(lb):
    """The lead's baselines as parallel.classify wants them: names by kind and ids by kind."""
    names = {"scripts": set(lb["scripts"]), "r2": set(lb["r2"]), "vectorize": set(lb["vectorize"]), "queues": set(lb["queues"]), "dispatch": set(lb["dispatch"]),
             "kv": set(lb["kv"].values()), "hyperdrive": {v["name"] for v in lb["hyperdrive"].values()}, "d1": {v["name"] for v in lb["d1"].values()}, "tokens": set()}
    ids = {"kv": set(lb["kv"]), "hyperdrive": set(lb["hyperdrive"]), "d1": set(lb["d1"]), "tokens": set(lb["tokens"]["ids"])}
    return {"names": names, "ids": ids}



def ps_compare(code, names, truncated, baseline=()):
    """Pure. PlanetScale databases of the org: new rc1212* -> to_delete; any other name not in the baseline -> left; unreadable -> flagged."""
    rep = {"unreadable": False, "to_delete": [], "left": []}
    if code != 200 or names is None or truncated:
        rep["unreadable"] = True; return rep
    for n in sorted(set(names) - set(baseline)):
        (rep["to_delete"] if n.startswith(SPRINT) else rep["left"]).append(n)
    return rep


def ps_list(cred):
    c, d = ps(cred, "GET", "/organizations/%s/databases?per_page=100" % q(PS_ORG))
    if c != 200 or not isinstance(d, dict) or not isinstance(d.get("data"), list):
        return c, None, False
    names = [x.get("name") if isinstance(x, dict) else None for x in d["data"]]
    if any(not isinstance(n, str) or not n for n in names):
        return c, None, False
    return c, names, bool(d.get("next_page"))


def ps_token_rows(cred):
    """The organization's service tokens as the admin cred sees them: (code, {id: name} or None, truncated). A missing name reads as an empty string."""
    c, d = ps(cred, "GET", (PS_TOKENS_PATH % q(PS_ORG)) + "?per_page=100")
    if c != 200 or not isinstance(d, dict) or not isinstance(d.get("data"), list):
        return c, None, False
    rows = {}
    for x in d["data"]:
        i = x.get("id") if isinstance(x, dict) else None
        if not isinstance(i, str) or not i:
            return c, None, False
        rows[i] = x.get("name") if isinstance(x.get("name"), str) else ""
    return c, rows, bool(d.get("next_page"))


def ps_token_list(cred):
    """The organization's service-token ids: (code, ids or None, truncated)."""
    c, rows, t = ps_token_rows(cred)
    return c, (list(rows) if rows is not None else None), t


def own_ps_ids():
    """PlanetScale token ids the broker itself made: this process (LIVE) and every state/<run>/tokens.json on disk (r2 SHOULD 1)."""
    own = set(LIVE.get("tokids") or [])
    t = LIVE.get("tokens")
    if t and t.get("ps") and t["ps"].get("id"):
        own.add(t["ps"]["id"])
    sd = os.path.join(S, "state")
    if os.path.isdir(sd):
        for name in os.listdir(sd):
            p = os.path.join(sd, name, "tokens.json")
            if not RUN_RE.fullmatch(name) or not os.path.exists(p):
                continue
            try:
                rec = json.load(open(p))
            except (OSError, ValueError):
                continue
            if isinstance(rec, dict) and isinstance(rec.get("ps"), str) and rec["ps"]:
                own.add(rec["ps"])
    return own


def ps_tokens_compare(code, ids, truncated, base_ids, admin_id, own=(), names=None):
    """Pure. A service-token id that is not in the lead's baseline is to_delete ONLY when the broker made it (own: LIVE or tokens.json) or its name starts rc1212;
    any other new id is 'left' and halts, as is the admin cred's own id (r2 SHOULD 1: the Cloudflare side's rule)."""
    rep = {"unreadable": False, "to_delete": [], "left": [], "missing": []}
    if code != 200 or ids is None or truncated:
        rep["unreadable"] = True; return rep
    for i in sorted(set(ids) - set(base_ids)):
        if i == admin_id:
            rep["left"].append(i)
        elif i in own or RUN_TOKEN_NAME.fullmatch(str((names or {}).get(i) or "")):
            rep["to_delete"].append(i)
        else:
            rep["left"].append(i)
    rep["missing"] = sorted(set(base_ids) - set(ids))
    return rep


def ps_admin_id(cred):
    if ":" not in cred or not cred.split(":", 1)[0]:
        raise Refused("pscale-admin.tok is not <id>:<token>")
    return cred.split(":", 1)[0]


def ps_token_delete_confirm(cred, tid, why):
    """Delete one PlanetScale service token and confirm it from the ADMIN side (MUST 1): the DELETE answered 2xx or 404, GET of the token answers 404, and the id
    is not in the admin's service-token list (which must read whole). The token's own use is never the judge: a live token with little access reads 403 too."""
    if tid == ps_admin_id(cred):
        raise Refused("refused to delete the admin service token")
    if not BASE_PS_IDS or tid in BASE_PS_IDS:
        raise Refused("refused to delete a PlanetScale token that is, or may be, in the lead's baseline")
    item = (PS_TOKENS_PATH % q(PS_ORG)) + "/" + q(tid)
    c = g = 0; absent = False; done = False
    for _t in range(3):
        c, _x = ps(cred, "DELETE", item)
        for _u in range(6):
            g, _x = ps(cred, "GET", item)
            _lc, ids, lt = ps_token_list(cred)
            absent = ids is not None and not lt and tid not in ids
            if (200 <= c < 300 or c == 404) and g == 404 and absent:
                done = True; break
            SLEEP(5)
        if done:
            break
    log("pscale token %s delete (%s): DELETE %d, GET %d, absent from the admin list %s" % (tid[:8], why, c, g, absent))
    if not done:
        log("TOKEN NOT CONFIRMED DELETED: pscale token id %s; the lead deletes it by hand" % tid)
    return done


def ps_positive_control(cred):
    """A list that was never seen to return a row is 'could not measure', not 'clean' (MUST 4). The lead makes a database named rc1212-probe with the admin
    cred; the broker must list it, delete it, and read 404. Returns (ok, why)."""
    c, names, trunc = ps_list(cred)
    if names is None or trunc:
        return False, "database list unreadable (code %s)" % c
    if PS_PROBE_DB not in names:
        return False, "the database list did not show %s: could not measure (the lead creates it with the admin cred before the start)" % PS_PROBE_DB
    dp = "/organizations/%s/databases/%s" % (q(PS_ORG), q(PS_PROBE_DB))
    dc, _ = ps(cred, "DELETE", dp)
    gc, _ = ps(cred, "GET", dp)
    c2, names2, trunc2 = ps_list(cred)
    if gc != 404 or names2 is None or trunc2 or PS_PROBE_DB in names2:
        return False, "the probe database was not confirmed deleted (DELETE %s, GET %s)" % (dc, gc)
    return True, "ok"


def ps_diff_and_sweep(sweep=True, lb=None):
    """The job's PlanetScale database is deleted after each box and read back gone (rc1212* only); the org's service-token list is diffed against the lead's
    baseline ids: an id the broker made, or named rc1212*, is deleted and confirmed from the admin side; any other new id is left and the diff is not clean (r2 SHOULD 1)."""
    cred = readtok(lead("pscale-admin.tok")); admin = ps_admin_id(cred)
    lb = lb or load_lead_baselines()
    c, names, trunc = ps_list(cred)
    rep = ps_compare(c, names, trunc, lb["ps_databases"])
    rep["deleted"] = {}
    tc, rows, ttr = ps_token_rows(cred)
    own = own_ps_ids()
    trep = ps_tokens_compare(tc, list(rows) if rows is not None else None, ttr, lb["ps_tokens"], admin, own, rows)
    for i in trep["left"]:
        log("PLANETSCALE TOKEN LEFT (not made by the broker, not named %s*): id %s name %r; NOT deleted; the lead reads it by hand" % (SPRINT, i, (rows or {}).get(i)))
    rep["tokens"] = trep; rep["tokens_deleted"] = {}
    if not sweep:
        rep["clean"] = not (rep["unreadable"] or rep["left"] or rep["to_delete"] or trep["unreadable"] or trep["left"] or trep["to_delete"] or trep["missing"])
        return rep
    for n in list(rep["to_delete"]):
        dc, _ = ps(cred, "DELETE", "/organizations/%s/databases/%s" % (q(PS_ORG), q(n)))
        gc, _ = ps(cred, "GET", "/organizations/%s/databases/%s" % (q(PS_ORG), q(n)))
        rep["deleted"][n] = {"delete": dc, "read_back": gc, "gone": gc == 404}
    for i in list(trep["to_delete"]):
        rep["tokens_deleted"][i] = ps_token_delete_confirm(cred, i, "diff sweep")
    c2, names2, trunc2 = ps_list(cred)
    after = ps_compare(c2, names2, trunc2, lb["ps_databases"])
    tc2, rows2, ttr2 = ps_token_rows(cred)
    after_t = ps_tokens_compare(tc2, list(rows2) if rows2 is not None else None, ttr2, lb["ps_tokens"], admin, own_ps_ids(), rows2)
    rep["after"], rep["after_tokens"] = after, after_t
    rep["clean"] = not rep["unreadable"] and not rep["left"] and not trep["unreadable"] and not trep["left"] and not trep["missing"] \
        and not after["unreadable"] and not after["to_delete"] and not after["left"] \
        and not after_t["unreadable"] and not after_t["to_delete"] and not after_t["left"] and not after_t["missing"] \
        and all(v["gone"] for v in rep["deleted"].values()) and all(rep["tokens_deleted"].values())
    return rep


def _jload(name):
    try:
        return json.load(open(lead_acct(name)))
    except Exception:
        raise Refused("lead baseline %s is missing or unreadable" % name)


def _strmap(v, what, valid=lambda x: isinstance(x, str) and x):
    if not isinstance(v, dict) or any(not isinstance(k, str) or not k or not valid(x) for k, x in v.items()):
        raise Refused("baseline %s is malformed" % what)
    return dict(v)


def _strlist(v, what):
    if not isinstance(v, list) or any(not isinstance(x, str) or not x for x in v):
        raise Refused("baseline %s must be a list of names" % what)
    return list(v)


def _tokspec(t, what):
    """One token block of a baseline: ids (distinct 32-hex), a policies hash pinned for EVERY id, expires_on. Returns {"ids","pol","expires_on"}."""
    ids = t.get("ids") if isinstance(t, dict) else None
    if not isinstance(ids, list) or not ids or any(not isinstance(i, str) or not re.fullmatch(r"[0-9a-f]{32}", i) for i in ids) or len(set(ids)) != len(ids):
        raise Refused("baseline %s: ids must be a non-empty list of distinct full 32-hex token ids" % what)
    pol = t.get("policies_sha256")
    if not isinstance(pol, dict) or set(pol) != set(ids) or any(not isinstance(v, str) or not re.fullmatch(r"[0-9a-f]{64}", v) for v in pol.values()):
        raise Refused("baseline %s: policies_sha256 must pin EVERY listed id with a sha256 hex" % what)
    exp = t.get("expires_on", {})
    if not isinstance(exp, dict) or any(k not in ids or (v is not None and not isinstance(v, str)) for k, v in exp.items()):
        raise Refused("baseline %s: expires_on must map listed ids to an end time or null" % what)
    for k, v in exp.items():
        if v is not None:
            try:
                parse_iso(v)
            except ValueError:
                raise Refused("baseline %s: end time of %s does not parse" % (what, k[:8]))
    return {"ids": ids, "pol": pol, "expires_on": exp}


def _hdmap(v):
    """baseline hyperdrive: {config id: {"name", "host"}}, both non-empty strings (R2 ernst 11)."""
    if not isinstance(v, dict) or any(not isinstance(k, str) or not k or not isinstance(x, dict) or set(x) != {"name", "host"}
                                      or not all(isinstance(x[f], str) and x[f] for f in ("name", "host")) for k, x in v.items()):
        raise Refused("baseline hyperdrive must map each config id to {name, host}")
    return {k: {"name": x["name"], "host": x["host"]} for k, x in v.items()}


def load_lead_baselines():
    """Everything the lead READ on the job account, one JSON (baseline_<job>.json) plus baseline_ps.json, all required (MUST 6, 7). Missing, unreadable or the wrong shape
    refuses; nothing is defaulted and nothing about an account is hard-coded in the broker. Tokens: ids with a policies hash PINNED FOR EACH; D1 by uuid with its table count;
    buckets by name with their object count; scripts by name with modified_on and etag."""
    fn = "baseline_%s.json" % JOB_ACCT[:8]   # the baseline is the ACCOUNT's, shared by every lane on it
    b = _jload(fn)
    need = ("account", "token_list", "tokens", "scripts", "kv", "hyperdrive", "ca_certs", "d1", "r2", "vectorize", "queues", "dispatch", "zones", "subdomain", "subscriptions")
    extra = ("dispatch_scripts", "do_namespaces", "audit_newest", "script_detail", "zone_detail")   # MUST 22 reads the lead keeps beside the diff; the broker does not judge them
    if not isinstance(b, dict) or not set(need) <= set(b) or not set(b) <= set(need) | set(extra):
        raise Refused("%s must hold exactly %s (and may hold %s)" % (fn, ", ".join(need), ", ".join(extra)))
    if b["account"] != JOB_ACCT or b["token_list"] != JOB_TOKEN_SHAPE:
        raise Refused("%s is not for the job account (account or token list shape differs)" % fn)
    par.check_baseline_clean(_baseline_names(b), LANES.all_prefixes())
    t = b["tokens"]
    ids = t.get("ids") if isinstance(t, dict) else None
    if not isinstance(ids, list) or not ids or any(not isinstance(i, str) or not re.fullmatch(r"[0-9a-f]{32}", i) for i in ids) or len(set(ids)) != len(ids):
        raise Refused("baseline tokens: ids must be a non-empty list of distinct full 32-hex token ids")
    pol = t.get("policies_sha256")
    if not isinstance(pol, dict) or set(pol) != set(ids) or any(not isinstance(v, str) or not re.fullmatch(r"[0-9a-f]{64}", v) for v in pol.values()):
        raise Refused("baseline tokens: policies_sha256 must pin EVERY listed id with a sha256 hex")
    exp = t.get("expires_on", {})
    if not isinstance(exp, dict) or any(k not in ids or (v is not None and not isinstance(v, str)) for k, v in exp.items()):
        raise Refused("baseline tokens: expires_on must map listed ids to an end time or null")
    for k, v in exp.items():
        if v is not None:
            try:
                parse_iso(v)
            except ValueError:
                raise Refused("baseline tokens: end time of %s does not parse" % k[:8])
    scripts = b["scripts"]
    if not isinstance(scripts, dict) or any(not isinstance(k, str) or not k or not isinstance(m, dict) or not all(isinstance(m.get(f), str) and m[f] for f in ("modified_on", "etag")) for k, m in scripts.items()):
        raise Refused("baseline scripts: each needs modified_on and etag")
    r2 = b["r2"]
    if not isinstance(r2, dict) or any(not isinstance(k, str) or not k or _count(v) is None for k, v in r2.items()):
        raise Refused("baseline r2: each bucket needs an object count")
    d1 = b["d1"]
    if not isinstance(d1, dict) or any(not isinstance(k, str) or not k or not isinstance(v, dict) or not isinstance(v.get("name"), str) or not v["name"] or _count(v.get("tables")) is None for k, v in d1.items()):
        raise Refused("baseline d1: each uuid needs a name and a table count")
    out = {"tokens": {"ids": ids, "pol": pol, "expires_on": exp}, "scripts": scripts, "r2": {k: _count(v) for k, v in r2.items()},
           "d1": {k: {"name": v["name"], "tables": _count(v["tables"])} for k, v in d1.items()},
           "subscriptions": _strmap(b["subscriptions"], "subscriptions"), "kv": _strmap(b["kv"], "kv"), "hyperdrive": _hdmap(b["hyperdrive"]), "ca_certs": _strmap(b["ca_certs"], "ca_certs"), "zones": _strmap(b["zones"], "zones")}
    if RESULTS_BUCKET in out["r2"]:
        raise Refused("the baseline of the job account lists the results bucket %s: it must sit on the results account only (MUST 8)" % RESULTS_BUCKET)
    for fam in ("vectorize", "queues", "dispatch", "subdomain"):
        out[fam] = _strlist(b[fam], fam)
    out["ps_tokens"], out["ps_databases"] = [], []   # no PlanetScale this sprint (a kind with ps is refused)
    LEAD_BASE["cache"] = baseline_view(out)
    return out


def _baseline_names(b):
    """Every resource name the baseline file holds, for the MUST 5 clean check (a baseline name of an mr1214 shape refuses the start)."""
    names = []
    for k in ("scripts", "r2", "d1", "kv", "hyperdrive", "ca_certs", "zones"):
        v = b.get(k)
        if isinstance(v, dict):
            for key, val in v.items():
                names.append(key)
                if isinstance(val, str):
                    names.append(val)
                elif isinstance(val, dict) and isinstance(val.get("name"), str):
                    names.append(val["name"])
    for k in ("vectorize", "queues", "dispatch", "subdomain"):
        if isinstance(b.get(k), list):
            names += [x for x in b[k] if isinstance(x, str)]
    return names


def load_allow():
    """The union of the permission names on the doc pages (SHOULD 11): the lead's file. A name that is not in it is a refusal."""
    try:
        v = json.load(open(lead("perm_allow.json")))
    except Exception:
        raise Refused("perm_allow.json is missing or unreadable")
    nm = v.get("names") if isinstance(v, dict) else None
    if not isinstance(nm, list) or not nm or any(not isinstance(x, str) or not x for x in nm):
        raise Refused("perm_allow.json must be {\"names\": [non-empty list]}")
    return set(nm)


def own_token_ids(mint, sweep):
    """The ids of the lead's mint and sweep tokens, read from verify: delete_obj never deletes them."""
    ids = set()
    for tk in (mint, sweep):
        found = None
        for shape in ("account",):
            c, d = cf(tk, "GET", token_path(shape, "verify", JOB_ACCT))
            r = d.get("result") if c == 200 and isinstance(d, dict) else None
            if isinstance(r, dict) and isinstance(r.get("id"), str) and r["id"]:
                found = r["id"]; break
        if not found:
            raise Refused("cannot read the id of a lead token (verify)")
        ids.add(found)
    return ids


def diff_and_sweep(need_ps=False, sweep=True, stem=None):
    """After a box: diff the JOB account against the baseline with the lead's sweep token (tokens with the mint token), delete the NEW names this box owns (parallel.owned; MUST 3), read
    each back 404, then re-diff. stem None is the lane-wide sweep and is refused while any box of this lane is live (MUST 3): then another box's names would read as this sweep's.
    A sibling box's or another lane's names are class (b): reported as `declared`, never judged, never deleted. Anything else that changed, any unreadable list, or a Hyperdrive config
    that points at pf-mysql-test (before or after the sweep) is not clean (and halts the caller). sweep=False is the preflight read: nothing deleted; clean only when there is nothing to delete either."""
    if need_ps:
        raise Refused("PlanetScale is not used this sprint")
    load_results_bucket()
    assert_split()
    if stem is None and sweep and LIVE.stems_live():
        raise Refused("a lane-wide sweep runs only when no box of the lane is live (live: %s)" % ", ".join(LIVE.stems_live()))
    scope = scope_for(stem)
    tok, mint, lb = readtok(lead("sweep.tok")), readtok(lead("mint.tok")), load_lead_baselines()
    inv = inventory(tok, mint, lb)
    rep = compare(inv, lb, scope=scope)
    g0 = hyperdrive_guard(inv)
    rep["deleted"] = {}
    keys = ("unreadable", "to_delete", "left", "missing", "modified", "dependent")
    if rep["accepted"]:
        log("ACCEPTED (not swept, not a halt): %s" % json.dumps(rep["accepted"]))
    if sweep:
        for kind, names in rep["to_delete"].items():
            for n in names:
                rep["deleted"]["%s %s" % (kind, n)] = delete_obj(mint if kind == "tokens" else tok, kind, n.split("#dup")[0] if kind == "tokens" else n, inv[kind]["items"][n], scope=scope, baseline=LEAD_BASE["cache"])
        inv2 = inventory(tok, mint, lb)
        after = compare(inv2, lb, scope=scope)
        g1 = hyperdrive_guard(inv2)
    else:
        after, g1 = {k: rep[k] for k in keys}, g0
    rep["after"] = {k: after[k] for k in keys}
    rep["hyperdrive_guard"] = {"before": g0, "after": g1}
    rep["clean"] = not any(after[k] for k in keys) and all(v["gone"] for v in rep["deleted"].values())
    rep["clean"] = rep["clean"] and not rep["left"] and not rep["missing"] and not rep["modified"] and not rep["unreadable"]
    rep["clean"] = rep["clean"] and not g0["bad"] and not g1["bad"] and not g0["unreadable"] and not g1["unreadable"]
    if not sweep:
        rep["clean"] = rep["clean"] and not rep["to_delete"] and not rep["dependent"]
    return rep



# ---------- tokens: minted per box, deleted when the box ends (TM-v3-1, 5, 12) ----------
def forbidden_perm(name):
    """A permission the broker never puts on a box token: any API Tokens or Memberships, anything with Billing in the name, and Account Settings at Write/Edit."""
    n = (name or "").lower()
    if "api tokens" in n or "memberships" in n or "billing" in n:
        return True
    return "account settings" in n and ("write" in n or "edit" in n)


ACCT_SCOPE = "com.cloudflare.api.account"
ZONE_SCOPE = "com.cloudflare.api.account.zone"


def check_scopes(cfg, groups, allow, azure=False):
    """Refuse a scope file the broker will not mint. groups: {id: {"name", "scopes"}} from the account's permission-group list; allow: the lead's name list.
    A policy has ONE resource: the job account (only account-scoped groups) or, on the Paid account only, the one named zone (only zone-scoped groups). Unknown scopes refuse.
    No policy names the results account (MUST 10). An azure kind never gets a PlanetScale permission (TM-RC1212-9)."""
    if not isinstance(allow, (set, frozenset, list, tuple)) or not allow:
        raise Refused("no permission allow list")
    assert_split()
    zone_key = "com.cloudflare.api.account.zone.%s" % ZONE_ID if ZONE_ID else None
    pol = cfg.get("policies") if isinstance(cfg, dict) else None
    if not isinstance(pol, list) or not pol:
        raise Refused("no policies")
    for p in pol:
        if not isinstance(p, dict) or p.get("effect") != "allow":
            raise Refused("policy is not an allow policy")
        if RESULTS_ACCT in json.dumps(p, sort_keys=True):
            raise Refused("a policy names the results account (MUST 10: the box token never reaches the results bucket)")
        res = p.get("resources")
        if not isinstance(res, dict) or len(res) != 1:
            raise Refused("a policy names exactly one resource")
        (k, v), = res.items()
        if not (k == ACCT_KEY or (zone_key is not None and k == zone_key)) or v != "*":
            raise Refused("resource %s not allowed (only the job account, or the zone of a zone lane; no wildcard zones; a lane without a zone refuses every zone resource)" % k)
        pg = p.get("permission_groups")
        if not isinstance(pg, list) or not pg:
            raise Refused("policy has no permission groups")
        for g in pg:
            gid = g.get("id") if isinstance(g, dict) else None
            info = groups.get(gid)
            if not isinstance(info, dict) or not info.get("name"):
                raise Refused("permission group id %r unknown to the account" % gid)
            name, scopes = info["name"], info.get("scopes")
            if forbidden_perm(name):
                raise Refused("permission %r is refused by the broker" % name)
            if azure and "planetscale" in name.lower():
                raise Refused("permission %r is refused for an azure kind (no PlanetScale on an Azure row)" % name)
            if name not in allow:
                raise Refused("permission %r is not in the lead's allow list" % name)
            if not isinstance(scopes, list) or not scopes:
                raise Refused("permission %r has no readable scopes" % name)
            if zone_key is not None and k == zone_key and ZONE_SCOPE not in scopes:
                raise Refused("permission %r is not zone-scoped but sits on the zone" % name)
            if k == ACCT_KEY and (ACCT_SCOPE not in scopes or ZONE_SCOPE in scopes):
                raise Refused("permission %r is zone-scoped: on the account resource it reaches every zone" % name)
    return par.check_life(cfg.get("life_s", par.BOX_LIFE_CAP_S), cfg.get("life_reason"))   # MUST 14: 3 h, or up to 24 h for a row that states why


def check_ps_scopes(cfg):
    acc = cfg.get("access") if isinstance(cfg, dict) else None
    if not isinstance(acc, list) or not acc or any(a not in PS_ALLOWED_ACCESS for a in acc):
        raise Refused("PlanetScale access %r is not within %s" % (acc, list(PS_ALLOWED_ACCESS)))


def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


_ISO_RE = re.compile(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)")


def parse_iso(s):
    """UTC seconds of an ISO time. 'Z' or a numeric offset is REQUIRED and APPLIED (r2 SHOULD 3): a time with no zone, or one the pattern does not match, is a ValueError."""
    m = _ISO_RE.fullmatch(s) if isinstance(s, str) else None
    if not m:
        raise ValueError("end time %r has no Z or numeric offset" % (s,))
    t = datetime.datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=datetime.timezone.utc).timestamp()
    z = m.group(2)
    if z != "Z":
        if int(z[1:3]) > 23 or int(z[4:6]) > 59:
            raise ValueError("end time offset %r is not valid" % z)
        t -= (1 if z[0] == "+" else -1) * (int(z[1:3]) * 3600 + int(z[4:6]) * 60)
    return t


def check_token_body(body, now):
    """The body the broker is about to POST: named for the sprint, ends in 24 h or less, in the future."""
    nm = str(body.get("name", ""))
    m = re.fullmatch(r"(mr1214[a-z]-b\d\d)-cf", nm)
    if not m or not PREFIX or not m.group(1).startswith(PREFIX):
        raise Refused("token name %r is not <stem>-cf of a box of this lane" % nm)
    exp = body.get("expires_on")
    if not exp:
        raise Refused("token has no end date")
    try:
        t = parse_iso(exp)
    except ValueError:
        raise Refused("token end date %r does not parse" % (exp,))
    if t <= now or t > now + TOKEN_MAX_LIFE_S + 120:
        raise Refused("token end date %s is not within the life cap" % exp)


def _norm_pols(pols):
    out = []
    for p in pols:
        if not isinstance(p, dict):
            raise Refused("minted token policy is not an object")
        res = p.get("resources")
        gids = [g.get("id") if isinstance(g, dict) else None for g in p.get("permission_groups") or []]
        if not isinstance(res, dict) or None in gids:
            raise Refused("minted token policy is malformed")
        out.append((p.get("effect"), tuple(sorted((str(a), str(b)) for a, b in res.items())), tuple(sorted(gids))))
    return sorted(out)


def check_minted(result, groups, now, requested, life=None):
    """Read back what Cloudflare actually made: an end date within 24 h, policies EQUAL to the request (same effect, resources and group ids; an empty list is a
    refusal), and no forbidden permission."""
    if not isinstance(result, dict) or not result.get("expires_on"):
        raise Refused("minted token reads back with no end date")
    try:
        t = parse_iso(result["expires_on"])
    except ValueError:
        raise Refused("minted token end date does not parse")
    if t > now + (life if life else TOKEN_MAX_LIFE_S) + 120:
        raise Refused("minted token end date %s is past the life asked for (MUST 14)" % result["expires_on"])
    pols = result.get("policies")
    if not isinstance(pols, list) or not pols:
        raise Refused("minted token reads back with no policies")
    if RESULTS_ACCT and RESULTS_ACCT in json.dumps(pols, sort_keys=True):
        raise Refused("minted token reads back with a policy that names the results account")
    if _norm_pols(pols) != _norm_pols(requested):
        raise Refused("minted token policies differ from the request")
    for p in pols:
        for g in p.get("permission_groups") or []:
            name = g.get("name") or (groups.get(g.get("id")) or {}).get("name")
            if name is None or forbidden_perm(name):
                raise Refused("minted token carries permission %r" % (name or g.get("id")))


def cf_groups(mint):
    c, d = cf(mint, "GET", token_path(JOB_TOKEN_SHAPE, "groups", JOB_ACCT))
    r = d.get("result") if c == 200 and isinstance(d, dict) else None
    if not isinstance(r, list) or not r:
        raise Refused("permission group list unreadable (code %s)" % c)
    return {g["id"]: {"name": g["name"], "scopes": g.get("scopes")} for g in r if isinstance(g, dict) and g.get("id") and g.get("name")}


def new_live_tokens(run):
    LIVE["tokens"] = {"run": run, "cf": None, "ps": None}
    LIVE["token_status"] = []   # MUST 15: this box's DELETE, verify and GET statuses (end_box_tokens appends)
    LIVE["tokvals"] = []
    LIVE["tokids"] = []


def persist_tokens():
    """MUST 3: the ids (never the values) of the live box tokens go to state/<run>/tokens.json the moment they exist, and to the log. A token that outlives
    the broker (SIGKILL, OOM) is then found, deleted by id and confirmed at the next start."""
    t = LIVE.get("tokens")
    if not t:
        return
    d = os.path.join(S, "state", t["run"])
    os.makedirs(d, mode=0o700, exist_ok=True)
    rec = {"run": t["run"], "cf": (t.get("cf") or {}).get("id"), "ps": (t.get("ps") or {}).get("id"), "deleted": False}
    p = os.path.join(d, "tokens.json")
    with open(p + ".tmp", "w") as f:
        json.dump(rec, f)
    os.replace(p + ".tmp", p)
    log("live box tokens of %s (ids only): cf %s ps %s" % (t["run"], rec["cf"], rec["ps"]))


def mark_tokens_deleted(run, status=None):
    p = os.path.join(S, "state", run, "tokens.json")
    try:
        rec = json.load(open(p))
        rec["deleted"] = True
        if status:
            rec["status"] = status   # MUST 15: DELETE, the 401 of verify and the 404 of the GET by id
        with open(p + ".tmp", "w") as f:
            json.dump(rec, f)
        os.replace(p + ".tmp", p)
    except (OSError, ValueError):
        pass


def refuse_if_halted(what):
    """MUST 7: this process's own halt reason (the signal path, another box's halt, a halt file it could not write) OR the account's halt file stops the next step. Raises Refused."""
    why = HALT["why"]
    if why:
        raise Refused("halted, no %s: %s" % (what, why))


def mint_cf(run, cfg, now=None, azure=False):
    now = now or time.time()
    assert_split()
    refuse_if_halted("mint")                                  # MUST 7: this process's own reason (account=False halts) or the account file
    par.check_not_halted(RUN_ROOT, JOB_ACCT)                  # MUST 7: every lane on the account reads the halt file before EVERY mint
    par.check_no_exclusive(RUN_ROOT, JOB_ACCT, PREFIX)         # MUST 9: another lane's c1 row holds the account alone
    mint = readtok(lead("mint.tok"))
    groups = cf_groups(mint)
    life = check_scopes(cfg, groups, ALLOW, azure)
    body = {"name": run + "-cf", "policies": cfg["policies"], "expires_on": iso(now + life)}
    check_token_body(body, now)
    with LIVE.lock():   # ernst #2559 finding 1: no halt can end this box's tokens between the last halt read and the record of the new id
        refuse_if_halted("mint")                              # read again: cf_groups is a network call, a halt may have come in meanwhile
        par.check_not_halted(RUN_ROOT, JOB_ACCT)
        c, d = cf(mint, "POST", token_path(JOB_TOKEN_SHAPE, "mint", JOB_ACCT), body)
        r = d.get("result") if isinstance(d, dict) else None
        if not isinstance(r, dict) or not r.get("id"):
            raise Refused("cloudflare mint failed (code %s)" % c)
        if LIVE["tokens"] is None:   # never drop a minted id: a record that an exit path ended is made again before the id goes in
            LIVE["tokens"] = {"run": run, "cf": None, "ps": None}
        LIVE["tokens"]["cf"] = {"id": r["id"], "value": r.get("value")}  # recorded the moment it exists
        LIVE["tokids"].append(r["id"])
        if r.get("value"):
            LIVE["tokvals"].append(r["value"])
        persist_tokens()
    why = HALT["why"]
    if why:   # a halt came in while the POST was in flight: the new token is deleted at once (DELETE, 401, 404) and the job refused
        end_box_tokens("halt during the mint: " + why)
        raise Refused("halted while the mint was in flight (%s): the new token is deleted" % why)
    if c != 200 or not r.get("value"):
        raise Refused("cloudflare mint returned no usable token (code %s)" % c)
    cv, _vx = cf(r["value"], "GET", token_path(JOB_TOKEN_SHAPE, "verify", JOB_ACCT))   # R2 ernst 7: the verify call must read 200 while the token lives, or a later 401 proves nothing
    if cv != 200:
        raise Refused("the new token does not verify (200) right after the mint (code %s): it is deleted and the job refused" % cv)
    c2, d2 = cf(mint, "GET", token_path(JOB_TOKEN_SHAPE, "item", JOB_ACCT, r["id"]))
    check_minted(d2.get("result") if c2 == 200 and isinstance(d2, dict) else None, groups, now, cfg["policies"], life)
    return r["id"], r["value"], body["expires_on"]


def ps_ttl_int_ok():
    return isinstance(PS_TTL_VALUE, int) and not isinstance(PS_TTL_VALUE, bool) and 0 < PS_TTL_VALUE <= TOKEN_MAX_LIFE_S


def check_ps_minted(item, access, want, now):
    """Read back what PlanetScale made, with the admin cred: an end time within 24 h, and access EXACTLY the organization-level list asked for, no database-level
    access; bulk_database_accesses must be empty when present; service_token_grants (r4) must be the grouped view of the same organization grant. Shapes: the item GET keys are measured (lead, 2026-12-11); an answer that does not parse is a refusal."""
    if not isinstance(item, dict) or not isinstance(item.get(PS_END_KEY), str):
        raise Refused("minted PlanetScale token reads back with no end time")
    try:
        t = parse_iso(item[PS_END_KEY])
    except ValueError:
        raise Refused("minted PlanetScale token end time does not parse")
    if t <= now or t > now + TOKEN_MAX_LIFE_S + 120:
        raise Refused("minted PlanetScale token end time is not within 24 h")
    if "bulk_database_accesses" in item and item["bulk_database_accesses"] != []:   # r3 SHOULD 2: JSON null refuses too; an absent key passes
        raise Refused("minted PlanetScale token carries bulk_database_accesses that were not requested (or in a shape the broker does not know)")
    rows = access.get("data") if isinstance(access, dict) else None
    if not isinstance(rows, list) or not rows:
        raise Refused("minted PlanetScale token reads back with no access")
    got = []
    for r in rows:
        if not isinstance(r, dict) or not isinstance(r.get("access"), str):
            raise Refused("PlanetScale access row is malformed")
        if str(r.get("resource_type", "")).lower() != "organization":
            raise Refused("PlanetScale access %r is not organization level" % r.get("access"))
        got.append(r["access"])
    if sorted(got) != sorted(want):
        raise Refused("PlanetScale access %s is not exactly %s" % (sorted(got), sorted(want)))
    if "service_token_grants" in item:   # r4: the grouped view of the same grant (measured 2026-12-11); a third cross-check, an absent key passes
        check_ps_grants(item["service_token_grants"], want)


PS_GRANTS_MSG = "minted PlanetScale token carries service_token_grants that were not requested (or in a shape the broker does not know)"


def check_ps_grants(grants, want):
    """r4: service_token_grants is the item GET's grouped view: one entry per resource, resource_type Organization, resource_name PS_ORG, accesses[].access. The
    union of every entry's accesses must be exactly the wanted list; any other shape, resource or extra access refuses."""
    if not isinstance(grants, list):   # an empty list is an empty union and refuses at the end
        raise Refused(PS_GRANTS_MSG)
    seen = set()
    for g in grants:
        if not isinstance(g, dict):
            raise Refused(PS_GRANTS_MSG)
        rt = g.get("resource_type")
        if not isinstance(rt, str) or rt.lower() != "organization":
            raise Refused(PS_GRANTS_MSG)
        if g.get("resource_name") != PS_ORG:
            raise Refused(PS_GRANTS_MSG)
        acc = g.get("accesses")
        if not isinstance(acc, list):
            raise Refused(PS_GRANTS_MSG)
        for a in acc:
            if not isinstance(a, dict) or not isinstance(a.get("access"), str):
                raise Refused(PS_GRANTS_MSG)
            seen.add(a["access"])
    if seen != set(want):
        raise Refused(PS_GRANTS_MSG)


def mint_ps(run, cfg, now=None):
    """UNVERIFIED API shape (DELTA.md). Needs a lead ruling on the TTL field (PS_TTL_FIELD): without one nothing is created. The id is recorded the moment the
    answer has one; the token is then read back with the admin cred and refused unless it ends within 24 h with organization-level create_databases only."""
    now = now or time.time()
    if PS_TTL_FIELD is None:
        raise Refused("PS TTL: lead ruling needed")
    check_ps_scopes(cfg)
    if not ps_ttl_int_ok():
        raise Refused("PS TTL value must be an integer number of seconds, 1 to 86400")
    cred = readtok(lead("pscale-admin.tok"))
    c, d = ps(cred, "POST", PS_TOKENS_PATH % q(PS_ORG), {"name": run + "-ps", PS_TTL_FIELD: PS_TTL_VALUE})
    tid = d.get("id") if isinstance(d, dict) else None
    val = d.get("token") if isinstance(d, dict) else None
    if isinstance(tid, str) and tid:
        LIVE["tokens"]["ps"] = {"id": tid, "value": val if isinstance(val, str) and val else None}
        LIVE["tokids"].append(tid)
        if LIVE["tokens"]["ps"]["value"]:
            LIVE["tokvals"].append(val)
        persist_tokens()
    if c not in (200, 201) or not isinstance(tid, str) or not tid:
        raise Refused("planetscale token create failed (code %s)" % c)
    if not LIVE["tokens"]["ps"]["value"]:
        raise Refused("planetscale token create answered no token value")
    c2, _ = ps(cred, "POST", PS_ACCESS_PATH % (q(PS_ORG), q(tid)), {"access": list(cfg["access"])})
    if not 200 <= c2 < 300:
        raise Refused("planetscale access grant failed (code %s)" % c2)   # no second grant path: the grant path is undocumented, --ps-probe measures it
    c3, d3 = ps(cred, "GET", (PS_TOKENS_PATH % q(PS_ORG)) + "/" + q(tid))
    item = d3 if 200 <= c3 < 300 else None
    c4, d4 = ps(cred, "GET", PS_ACCESS_PATH % (q(PS_ORG), q(tid)))
    item_rows = item.get("service_token_accesses") if isinstance(item, dict) else None   # r2: the documented GET answer carries the grants as service_token_accesses[]
    srcs = (["access"] if 200 <= c4 < 300 else []) + (["item"] if isinstance(item_rows, list) else [])
    log("ps mint read-back %s: item GET %s, /access GET %s, access rows checked from: %s" % (tid[:8], c3, c4, "+".join(srcs) or "none"))
    want = list(cfg["access"])
    if isinstance(item, dict) and "service_token_accesses" in item and not isinstance(item_rows, list):
        raise Refused("minted PlanetScale token carries service_token_accesses in a shape the broker does not know (not a list)")   # r4 N1
    if not srcs:
        check_ps_minted(item, None, want, now)   # r3: refuses (no access rows from either source)
    if "access" in srcs:
        check_ps_minted(item, d4, want, now)
    if "item" in srcs:
        check_ps_minted(item, {"data": item_rows}, want, now)   # r3 SHOULD 1: the documented source is checked too, whenever it holds a list; both must pass
    return tid, val


def validate_creds(kv, known_secrets=(), azure=False, stem=None):
    """The creds file holds exactly: the job-account id and the per-box token(s), plus the named public keys; the Azure keys only for a kind the lead marks azure. Never a broker key
    (TM-v3-12). Refused: any ARM_*, AZURE_* or az login material (TM-RC1212-4); any key or value that holds pf-mysql-test or rg-pf-mysql-test, in any case, also after
    URL-decoding and base64-decoding (MUST 3); an Azure host that is not one of the exact sprint hosts (parallel.SPRINT_AZURE_HOSTS); an Azure admin password under 40 characters."""
    for k, v in kv.items():
        if azure_mgmt_material(k, v):
            raise Refused("creds key %s is Azure management material (TM-RC1212-4)" % k)
        if live_server_ref(k) or live_server_ref(v):
            raise Refused("creds key %s names the live server (MUST 3)" % k)
    allowed = set(PUBLIC_KEYS) | set(SECRET_KEYS)
    for k in kv:
        if k not in allowed:
            raise Refused("creds key %s is not allowed" % k)
        if k in AZ_KEYS and not azure:
            raise Refused("creds key %s is only for a kind the lead marks azure" % k)
    for k in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"):
        if not kv.get(k):
            raise Refused("creds key %s missing" % k)
    if kv["CLOUDFLARE_ACCOUNT_ID"] != JOB_ACCT:
        raise Refused("CLOUDFLARE_ACCOUNT_ID is not the job account")
    if "PSCALE_ORG" in kv or "PLANETSCALE_SERVICE_TOKEN" in kv:
        raise Refused("no PlanetScale this sprint")
    if "WFP_SAAS_ZONE_ID" in kv and (not ZONE_ID or kv["WFP_SAAS_ZONE_ID"] != ZONE_ID):
        raise Refused("WFP_SAAS_ZONE_ID is not the zone of this lane's account (or the lane has no zone)")
    names = {k: kv[k] for k in BOX_NAME_KEYS if k in kv}
    if names or stem:
        if not stem or names != par.box_env(stem):   # MUST 4: the names are the broker's, exactly, and every one is present
            raise Refused("the box name variables are not exactly the broker's for this box (MUST 4)")
    if ("PLANETSCALE_SERVICE_TOKEN" in kv) != ("PLANETSCALE_SERVICE_TOKEN_ID" in kv):
        raise Refused("PlanetScale token and id come as a pair")
    if azure:
        check_azure_keys(kv, par.host_for_box(RECEIPT["inner"], stem) if stem else None)   # the host is the plan's for this box (MUST 17)
        if "PLANETSCALE_SERVICE_TOKEN" in kv:
            raise Refused("an azure kind gets no PlanetScale token")
    for k, v in kv.items():
        if any(v == s for s in known_secrets):
            raise Refused("creds value of %s equals a broker-held secret" % k)
    return True


def write_creds(run, kv):
    d = os.path.join(S, "creds")
    os.makedirs(d, mode=0o700, exist_ok=True)
    p = os.path.join(d, run + ".env")
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as f:
        for k in sorted(kv):
            f.write("%s=%s\n" % (k, kv[k]))
    LIVE["creds"] = p
    return p


def check_exclusive_idle(cfg, now):
    cf_cfg = cfg["cf"]
    life = par.check_life(cf_cfg.get("life_s", par.BOX_LIFE_CAP_S), cf_cfg.get("life_reason"))
    par.check_declared_idle(load_json("c1-idle.json"), LANES, JOB_ACCT, now, life)


def mint_set(run, cfg, known_secrets=()):  # run is the box stem
    """Mint this box's token set (scopes from the lead's kinds.json, never the job file) and write its creds file. An azure kind also gets the three Azure keys of
    azure-admin-<server>.env, the server the receipt binds to this box (checked before any mint)."""
    new_live_tokens(run)
    az = cfg.get("azure") is True
    if cfg.get("ps"):
        raise Refused("no PlanetScale token this sprint: a kind with ps is refused")
    azkv = load_azure_admin(par.host_for_box(RECEIPT["inner"], run)) if az else {}   # a box with no host in the receipt gets no Azure key, and no token is minted
    if cfg.get("ps") and PS_TTL_FIELD is None:
        raise Refused("PS TTL: lead ruling needed")   # before ANY mint: no Cloudflare token is made for a kind that cannot run
    if cfg.get("ps") and not ps_ttl_int_ok():
        raise Refused("PS TTL value must be an integer number of seconds, 1 to 86400")
    now = None
    if cfg.get("exclusive") is True:
        now = time.time()
        check_exclusive_idle(cfg, now)
    cid, cval, exp = mint_cf(run, cfg["cf"], now=now, azure=az)
    kv = {"CLOUDFLARE_API_TOKEN": cval, "CLOUDFLARE_ACCOUNT_ID": JOB_ACCT}
    meta = {"cf_token_id8": cid[:8], "cf_expires_on": exp}
    if cfg.get("ps"):
        pid, pval = mint_ps(run, cfg["ps"])
        kv["PLANETSCALE_SERVICE_TOKEN_ID"], kv["PLANETSCALE_SERVICE_TOKEN"] = pid, pval
        meta["ps_token_id8"] = pid[:8]
    kv.update(cfg.get("public") or {})
    kv.update(par.box_env(run))   # MUST 4: the names a box makes are the broker's, written into its environment
    kv.update(azkv)
    validate_creds(kv, [s for s in known_secrets if s != azkv.get(AZ_SECRET_KEY)], az, stem=run)   # the Azure password is the lead's by design: it is known to the scan, not a leak
    return write_creds(run, kv), meta


def cf_token_confirm_gone(mint, tid, value):
    """Delete a Cloudflare box token and confirm. GONE needs ALL of: the DELETE answered 2xx or 404; the token's own verify reads 401 (when its value is known: a live token
    reads 200, so this can go red); and the item GET with the mint cred reads 404. A code of 0 (network), 403 or 500 anywhere is NOT gone (R2 ernst 7). Returns (gone,
    DELETE code, last check code: the verify code, or the item code when there is no value, and the three statuses {"delete", "verify", "get"} for the box record: MUST 15; verify is
    None when the value is not known)."""
    if not BASE_TOKEN_IDS or not OWN_IDS or tid in BASE_TOKEN_IDS or tid in OWN_IDS:
        raise Refused("refused to delete a Cloudflare token that is, or may be, in the lead's baseline or a lead token")
    c = v = i = 0
    for _t in range(3):
        c, _x = cf(mint, "DELETE", token_path(JOB_TOKEN_SHAPE, "item", JOB_ACCT, tid))
        for _u in range(6):
            if value:
                v, _x = cf(value, "GET", token_path(JOB_TOKEN_SHAPE, "verify", JOB_ACCT))
            i, _x = cf(mint, "GET", token_path(JOB_TOKEN_SHAPE, "item", JOB_ACCT, tid))
            if (200 <= c < 300 or c == 404) and (not value or v == 401) and i == 404:
                return True, c, (v if value else i), {"delete": c, "verify": v if value else None, "get": i}
            SLEEP(5)
    return False, c, (v if value else i), {"delete": c, "verify": v if value else None, "get": i}


def end_box_tokens(why):
    """End of a box (or any exit path): delete the box's tokens, confirm, remove the creds file, mark tokens.json deleted. Idempotent. Cloudflare: the mint cred
    deletes and the token's own use reads 401 (or the mint cred reads 404 with no value). PlanetScale: the ADMIN cred confirms (MUST 1). Not confirmed: HALT."""
    with LIVE.lock():   # a mint in flight on this box records its id first (mint_cf holds the same lock), then this deletes it
        return _end_box_tokens(why)


def _end_box_tokens(why):
    t = LIVE.get("tokens")
    if not t:
        return True
    ok = True
    if t.get("cf"):
        try:
            mint = readtok(lead("mint.tok"))
        except Exception as ex:
            log("TOKEN DELETE: mint cred unreadable (%s): the lead deletes cf token %s by hand" % (type(ex).__name__, t["cf"]["id"])); mint = None; ok = False
        if mint:
            try:
                gone, c, v, codes = cf_token_confirm_gone(mint, t["cf"]["id"], t["cf"].get("value"))
            except Refused as ex:
                log("TOKEN DELETE REFUSED:", str(ex)); gone, c, v, codes = False, 0, 0, {"delete": 0, "verify": None, "get": 0}
            st = dict(codes, token_id8=t["cf"]["id"][:8], gone=gone, why=str(why)[:120])   # MUST 15 (ernst #2559 finding 12): the three statuses go in the box record
            LIVE["token_status"] = (LIVE.get("token_status") or []) + [st]
            log("cf token %s delete (%s): DELETE %d, verify %s, GET by id %s, gone %s" % (t["cf"]["id"][:8], why, codes["delete"], codes["verify"], codes["get"], gone))
            if not gone:
                ok = False
                log("TOKEN NOT CONFIRMED DELETED: cf token id %s; the lead deletes it by hand" % t["cf"]["id"])
    if t.get("ps"):
        try:
            cred = readtok(lead("pscale-admin.tok"))
        except Exception as ex:
            log("TOKEN DELETE: pscale admin cred unreadable (%s): the lead deletes pscale token %s by hand" % (type(ex).__name__, t["ps"]["id"])); cred = None; ok = False
        if cred:
            try:
                gone = ps_token_delete_confirm(cred, t["ps"]["id"], why)
            except Refused as ex:
                log("TOKEN DELETE REFUSED:", str(ex)); gone = False
            if not gone:
                ok = False
    if ok:
        mark_tokens_deleted(t["run"], LIVE.get("token_status"))
        if LIVE.get("creds"):
            try:
                os.unlink(LIVE["creds"])
            except OSError:
                pass
            LIVE["creds"] = None
        LIVE["tokens"] = None
    else:
        HALT["why"] = HALT["why"] or "box tokens not confirmed deleted (%s)" % why
    return ok


def recover_tokens():
    """MUST 3: a state/<run>/tokens.json with no deleted mark is a broker that died between a mint and its delete. Delete those ids, confirm, or return False
    (the caller refuses to start)."""
    sd = os.path.join(S, "state")
    if not os.path.isdir(sd):
        return True
    ok = True
    for name in sorted(os.listdir(sd)):
        p = os.path.join(sd, name, "tokens.json")
        if not par.STEM_RE.fullmatch(name) or not name.startswith(PREFIX) or not os.path.exists(p):
            continue
        try:
            rec = json.load(open(p))
        except (OSError, ValueError):
            log("TOKENS.JSON UNREADABLE for", name, ": the lead reads the account's tokens by hand"); ok = False; continue
        if not isinstance(rec, dict):
            log("TOKENS.JSON NOT AN OBJECT for", name, ": the lead reads the account's tokens by hand"); ok = False; continue
        if rec.get("deleted") is True:
            continue
        ci, pi = rec.get("cf"), rec.get("ps")
        if not (isinstance(ci, str) and ci) and not (isinstance(pi, str) and pi):
            continue
        LIVE["tokens"] = {"run": name, "cf": {"id": ci, "value": None} if isinstance(ci, str) and ci else None,
                          "ps": {"id": pi, "value": None} if isinstance(pi, str) and pi else None}
        log("recovering tokens of an earlier run", name, ": cf", ci, "ps", pi)
        if not end_box_tokens("recovery of " + name):
            ok = False
    return ok


# ---------- secrets and the scan (v2 TM-8..11, TM-v3-10, 12) ----------

def static_secret_values():
    vals, ids = [open(VULTR_KEY_FILE).read().strip()], []
    be = envfile(os.path.join(S, "box.env"))
    vals += [be[k] for k in ("BOX_R2_SECRET", "BOX_R2_KEY_ID") if be.get(k)]
    for p in (lead("mint.tok"), lead("sweep.tok"), os.path.join(S, "r2.tok")):
        if os.path.exists(p):
            vals.append(open(p).read().strip())
    for az in azure_admin_files() + [p for p in (lead(OLD_AZURE_FILE),) if os.path.exists(p)]:   # TM-RC1212-12: every Azure admin password (one file per server) is a value the scan looks for in every form
        try:
            pw = envfile(az).get(AZ_SECRET_KEY)
        except OSError:
            pw = None
        if pw:
            vals.append(pw)
            vals.append(pw.strip().strip("\"'"))   # R2 ernst 2: also the value without quotes (the box shell strips them); the loader now refuses a quoted password
    return vals, ids


def prepare(vals, ids=()):
    """(values, ids). Values of 16+ chars that are not URLs, plus the sha256 of each (an R2 secret is the sha256 of a token). Ids of ID_MIN_LEN+ chars, kept
    apart because they get their own, lower, base64 floor (a 12-character PlanetScale id is a needle in all three base64 alignments)."""
    vals = [v for v in vals if len(v) >= 16 and not v.startswith("https://")]
    vals += [hashlib.sha256(v.encode()).hexdigest() for v in list(vals)]
    return sorted(set(vals)), sorted(set(i for i in ids if len(i) >= ID_MIN_LEN))


def secrets(extra=(), ids=()):
    vals, sids = static_secret_values()
    return prepare(list(vals) + list(extra), list(sids) + list(ids))


def b64_cores(b, floor=16):
    """base64 (std and url-safe) of b at each of the 3 alignments, trimmed to the chars that depend only on b."""
    out = set()
    for pad in range(3):
        for enc in (base64.b64encode, base64.urlsafe_b64encode):
            e = enc(b"\0" * pad + b).rstrip(b"=")
            lead_ = (pad * 4 + 2) // 3 + (1 if pad else 0)
            core = e[lead_:len(e) - 3]
            if len(core) >= floor:
                out.add(core)
    return out


def needles(sec, ids=()):
    n = set()
    for v, floor in [(v, 16) for v in sec] + [(i, ID_B64_FLOOR) for i in ids]:
        b = v.encode()
        n.add(b)
        n.add(urllib.parse.quote(v, safe="").encode())
        n |= b64_cores(b, floor)
    n.add(b"X-Amz-Signature")
    n.add(b"x-amz-signature")
    return n


def scan(data, nd):
    return sum(data.count(x) for x in nd)


_B53 = ("Ab./" * 14)[:53]
_HEX40 = "0123456789abcdef" * 3
_HEX40 = _HEX40[:40]
# (family, regex, flags, planted controls). EVERY control of a family must hit that family's own regex before anything is released.
FAMILIES = [
    ("phpass", rb"\$[PH]\$[./0-9A-Za-z]{8,}", 0, [b"$P$B" + b"abcdefgh" + b"ABCDEFGHIJKLMNOPQRSTUV", b"$H$B" + b"abcdefgh" + b"ABCDEFGHIJKLMNOPQRSTUV"]),
    ("bcrypt", rb"\$(?:wp\$)?2[abxy]\$\d{2}\$[./A-Za-z0-9]{20,}", 0, [("$2y$10$" + _B53).encode(), ("$wp$2y$10$" + _B53).encode()]),
    ("wpconfig-key-salt", rb"(?:AUTH|SECURE_AUTH|LOGGED_IN|NONCE)_(?:KEY|SALT)['\"]?\s*[:=,]\s*['\"]?[^\s'\"]{24,}", 0,
     [("define( '%s_%s', 'abcdEFGH1234!@#$%%^&*()_+abcdEFGH1234' );" % (a, b)).encode() for a in ("AUTH", "SECURE_AUTH", "LOGGED_IN", "NONCE") for b in ("KEY", "SALT")]),
    ("wp-app-password", rb"\$generic\$[A-Za-z0-9+/=_-]{16,}|_application_passwords", 0,
     [b"$generic$QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=", b"meta_key _application_passwords"]),
    ("wp-option-salt-name", rb"\b(?:auth_salt|secure_auth_salt|logged_in_salt|nonce_salt|secret_key)\b", re.I,
     [b"option_name auth_salt", b"option_name logged_in_salt", b"option_name nonce_salt", b"secret_key = x"]),
    ("sql-insert", rb"INSERT\s+INTO", re.I, [b"INSERT INTO `wp_users` VALUES (1)"]),
    ("session-tokens", rb"session_tokens", re.I, [b"meta_key session_tokens"]),
    ("woocommerce-key", rb"\bc[ks]_[0-9a-f]{40}\b", 0, [b"ck_" + _HEX40.encode(), b"cs_" + _HEX40.encode()]),
    ("pscale-secret", rb"pscale_(?:pw|tkn)_[A-Za-z0-9_-]{8,}", 0, [b"pscale_pw_abcdefgh12345678", b"pscale_tkn_abcdefgh12345678"]),
    ("private-key", rb"PRIVATE KEY", 0, [b"-----BEGIN " b"PRIVATE KEY-----"]),
    ("sqlite-header", rb"SQLite format 3", 0, [b"SQLite format 3\x00\x10\x00"]),
    # TM-RC1212-12 (MUST 11): the Azure sprint. A database URL with a login, the admin password assigned in any common form, and a JSON "password" key with a value.
    ("mysql-url-login", rb"\b(?:mysql|mysqli|mariadb)[a-z0-9+.-]*://[^\s:/@'\"]+:[^\s@'\"]+@", re.I,
     [b"mysql://admin:Passw0rd12345@h.mysql.database.azure.com:3306/db", b"mysqli://u:p@host", b"mariadb://root:secret@127.0.0.1/db", b"MYSQL://User:Pw@h", b"mysql+pymysql://u:p@h", b"mysql+mysqlconnector://u:p@h"]),
    ("az-admin-password-assign", rb"AZ_MYSQL_ADMIN_PASSWORD['\"]?[ \t]*[:=][ \t]*['\"]?[^\s'\"]", re.I,
     [b"AZ_MYSQL_ADMIN_PASSWORD=abc123", b"AZ_MYSQL_ADMIN_PASSWORD: abc123", b"AZ_MYSQL_ADMIN_PASSWORD = 'abc123'", b"\"AZ_MYSQL_ADMIN_PASSWORD\": \"abc123\"", b"export AZ_MYSQL_ADMIN_PASSWORD=\"abc123\"",
      b"az_mysql_admin_password=abc123"]),
    # R1 lead 4: ANY JSON key that ends in "password" (case-insensitive) with a non-empty string value; a false halt is cheaper than a leak. "passwordless" does not end in it.
    ("json-password-key", rb"\"[^\"\\]*password\"\s*:\s*\"(?:[^\"\\]|\\.)+\"", re.I,
     [b"{\"password\": \"hunter2hunter2\"}", b"{\"Password\":\"x\"}", b"{ \"PASSWORD\" :   \"p w\" }", b"{\"password\": \"a\\\"b\"}",
      b"{\"db_password\": \"x\"}", b"{\"admin_password\":\"x\"}", b"{\"AZ_MYSQL_ADMIN_PASSWORD\": \"x\"}", b"{\"Db_PassWord\" : \"x y\"}"]),
    # R2 ernst 8: the site database passwords are made on the box, so only a pattern finds them: any name that ENDS in PASSWORD, PASSWD, _PW or _PWD (any case, quoted or not, also
    # escaped JSON, a Node object print and a --password= flag) followed by = or : and a non-empty value; and a mysql command line with -p<value> glued on.
    ("password-assign", rb"(?:password|passwd|_pw|_pwd)(?:\\?['\"])?[ \t]*[:=][ \t]*(?:\\?['\"])?[^\s'\"\\]", re.I,
     [b"MYSQL_PASSWORD=abc", b"MYSQL_PWD=abc", b"AZ_PW=abc", b"SITE_PW: abc", b"DB_PASSWORD='abc'", b"--password=abc", b"{ password: 'abc' }", b"{'password': 'abc'}",
      b"\\\"password\\\": \\\"abc\\\"", b"\"password\": 123", b"db_passwd=abc", b"export ADMIN_PASSWORD=\"abc\"", b"AZ_MYSQL_PASSWORD = abc"]),
    # R3 (SHOULD 14): the gap is BOUNDED ({0,40}) and may not run through another mysql word, so each start costs O(1) tokens: a 2 MB line of repeated "mysql " scans in well under a second
    # (the unbounded gap was quadratic: 64 kB took 8.3 s). A start at an earlier mysql adds nothing a later start does not find. The space form --password <value> is a hit too.
    ("mysql-cli-password", rb"\bmysql\w*(?=[ \t])(?:[ \t]+(?!mysql\w*(?:[ \t]|$))\S+){0,40}?[ \t]+(?:-p\S|--password[ \t]+\S)", 0,
     [b"mysql -h h -u u -pS3cret", b"mysqldump -u root -psecret db", b"mysql -pabc", b"mysql --password abc", b"mysqldump -u u --password  abc db"]),
    # R3 ernst 3: a WordPress or PHP define of any constant that ends in PASSWORD (or is PASSWORD), any quote, with a non-empty quoted value.
    ("php-define-password", rb"define[ \t]*\([ \t\r\n]{0,20}['\"][A-Za-z0-9_]{0,60}PASSWORD['\"][ \t\r\n]{0,20},[ \t\r\n]{0,20}['\"][^'\"]", re.I,
     [b"define('DB_PASSWORD', 'abc');", b"define(\"DB_PASSWORD\",\"abc\");", b"define( 'SITE_PASSWORD' , \"abc\" );", b"define('PASSWORD','abc')", b"DEFINE ('db_password',\n 'abc');"]),
]
# never out of the box (TM-RC1212-12, TM-v3-10): a member with one of these names is refused like a scan hit (outputs held, the broker halts). The first group are the names
# of TM-RC1212-12; the second are the WORK files of deploy/import.sh (source.sql, site.sqlite, site.jsonl, mysql.jsonl, load.sql, content/, home.html, any .sqlite, .sql, .jsonl, .tar*).
FORBIDDEN_NAME_GLOBS = ("*-db.json*", "*.admin.json*", "*.token*", "onboard.env*", "backend.hcl*", "*.tfstate", "*.tfstate.backup", "*.tfstate.*",
                        "*.env", "*.env.*", "*.tfvars", "*.pem", "*.key", "wp-config*.php",   # R2 ernst 9: backups, env files, keys, WordPress config
                        "source.sql", "site.sqlite", "site.jsonl", "mysql.jsonl", "load.sql", "home.html", "*.sqlite*", "*.sql*", "*.jsonl*", "*.tar*")
FORBIDDEN_DIRS = (".terraform", "content")


def forbidden_member(name):
    """The reason a member name may never leave the box, or None. Case-insensitive. Every path component is matched (the basename AND each directory), on the name as given
    AND on its posixpath.normpath form, so ../onboard.env and ./x/../onboard.env are both caught. A member that IS a forbidden directory counts. A control character in the
    name, or a component with trailing white space (onboard.env followed by a space), is held too (R2 ernst 9)."""
    raw = str(name).replace("\\", "/")
    if re.search(r"[\x00-\x1f\x7f]", raw):
        return "control character in the name"
    if any(p != p.rstrip(" \t") for p in raw.split("/")):
        return "trailing space in a name component"
    n = raw.lower()
    comps = lambda s: [p for p in s.split("/") if p not in ("", ".")]
    for p in comps(n) + comps(posixpath.normpath(n)):
        if p in FORBIDDEN_DIRS:
            return "directory " + p
        for g in FORBIDDEN_NAME_GLOBS:
            if fnmatch.fnmatchcase(p, g):
                return "name " + g
    return None


def unsafe_member(name):
    """R1 lead v3-flaw 4: an absolute path, a Windows drive, a NUL, or any .. component in the name as given or after posixpath.normpath. The reason, or None. A hit, never a skip."""
    n = str(name).replace("\\", "/")
    if "\0" in n:
        return "NUL in the name"
    if n.startswith("/") or re.match(r"[A-Za-z]:", n):
        return "absolute path"
    if ".." in n.split("/") or ".." in posixpath.normpath(n).split("/"):
        return "parent directory component"
    return None


def fam_regexes():
    return [(n, re.compile(rx, fl)) for n, rx, fl, _ in FAMILIES]


def scan_patterns(data, fams=None):
    out = {}
    for n, rx in (fams or fam_regexes()):
        c = len(rx.findall(data))
        if c:
            out[n] = c
    return out


def pattern_controls_ok(families=None):
    """Each family's own planted controls, each hit by that family's own regex. Returns (ok, [failed family names])."""
    bad = []
    for n, rx, fl, controls in (families or FAMILIES):
        r = re.compile(rx, fl)
        if not controls or not all(r.search(b"control <" + c + b"> end\n") for c in controls):
            bad.append(n)
    return not bad, bad


def value_forms(v, floor=16):
    """The forms of a secret the scan must find: raw, URL-encoded, and (when the value is long enough) the three base64 alignments."""
    b = v.encode()
    forms = [b, urllib.parse.quote(v, safe="").encode()]
    if b64_cores(b, floor):
        forms += [base64.b64encode(b), base64.b64encode(b"x" + b), base64.urlsafe_b64encode(b"yz" + b)]
    return forms


def control_ok(sec, nd, ids=(), required=()):
    """The scan must find a planted copy of every secret and id, in every form, AND every pattern family's own planted control, before anything is released.
    `required` is every per-box token value and id the broker was given: each must be a needle itself, or the control fails (a value too short to be scanned is
    a refusal, never a silent skip)."""
    for v, floor in [(v, 16) for v in sec] + [(i, ID_B64_FLOOR) for i in ids]:
        for form in value_forms(v, floor):
            if scan(b"control <" + form + b"> end\n", nd) < 1:
                return False
    for r in required:
        if r.encode() not in nd:
            log("SCAN CONTROL: a per-box token or id is not in the needle set (too short to scan)")
            return False
    if scan(b"https://x/y?X-Amz-Signature=00", nd) < 1:
        return False
    ok, bad = pattern_controls_ok()
    if not ok:
        log("PATTERN CONTROL FAILED for family:", ", ".join(bad))
    return ok


def _drain_gzip(path):
    """Read a gzip file to its trailer (CRC and length). tarfile stops at the end-of-archive blocks and never looks at the trailer; a cut or damaged one raises here."""
    with open(path, "rb") as f:
        if f.read(2) != b"\x1f\x8b":
            return
    import gzip
    with gzip.open(path, "rb") as g:
        while g.read(1 << 20):
            pass


_MAGICS = (b"\x1f\x8b", b"PK\x03\x04", b"\xfd7zXZ", b"\x28\xb5\x2f\xfd", b"BZh", b"\x04\x22\x4d\x18", b"7z\xbc\xaf\x27\x1c", b"\xff\xfe", b"\xfe\xff")   # gzip, zip, xz, zstd, bzip2, lz4 frame, 7z, UTF-16 and UTF-32 byte order marks
# R3 ernst 4: base64 TEXT that decodes to a compressed stream is as unscannable as the stream. base64 starts at the first byte of the data, so the stream starts with the encoding of its
# first 3 bytes (4 characters): gzip H4sI, zip UEsD, xz /Td6, zstd KLUv, bzip2 QlpO, lz4 BCJN, 7z N3q8 (std and url-safe). A head counts when no base64 letter precedes it (a prefix such as
# HOST_ or a quote is fine) and 20 more base64 characters follow. LIMIT: a stream that starts in the middle of a long run is not seen; a guard against a mistake, not against an adversary.
_B64_HEADS = sorted({h for mg in (b"\x1f\x8b\x08", b"PK\x03\x04", b"\xfd7zXZ\x00", b"\x28\xb5\x2f\xfd", b"BZh", b"\x04\x22\x4d\x18", b"7z\xbc\xaf\x27\x1c")
                     for h in (base64.b64encode(mg[:3]), base64.urlsafe_b64encode(mg[:3]))})
_B64_STREAM = re.compile(rb"(?<![A-Za-z0-9+/])(?:" + rb"|".join(re.escape(h) for h in _B64_HEADS) + rb")(?=[A-Za-z0-9+/_-]{20})")


def unscannable_reason(d):
    """R2 ernst MUST 4 and R3 ernst 4: None, or why these bytes cannot be scanned as handed: a NUL byte (UTF-16 or UTF-32 text, binary), a compression magic, a UTF-16/32 byte
    order mark, or base64 text that decodes to a compression magic."""
    if b"\0" in d:
        return "NUL byte"
    if any(d.startswith(mg) for mg in _MAGICS):
        return "compressed or wide-character data"
    if _B64_STREAM.search(d):
        return "base64 text of compressed data"
    return None


def scan_tar(tg, nd, fams, rec, pat, keep=None):
    """Scan every member of one tar (or tgz) in memory. The member NAME goes to the value scan, the pattern scan and the forbidden-name check first; a forbidden member
    is a hit (pattern family forbidden-member) and its bytes are not read. keep, when given, receives (name, bytes) of every member that may be released.
    Returns the value hits."""
    hits, total = 0, 0

    def add_pat(d):
        for k, c in scan_patterns(d, fams).items():
            pat[k] = pat.get(k, 0) + c

    with tarfile.open(tg) as tr:
        for i, m in enumerate(tr.getmembers()):
            nb = m.name.encode("utf-8", "replace")   # SHOULD 15: the member NAME reaches the seat too
            hits += scan(nb, nd); add_pat(nb)
            unsafe, forbidden = unsafe_member(m.name), forbidden_member(m.name)
            if unsafe:   # refuse = hold: the same hit as a forbidden name (it used to be a silent skip)
                pat["unsafe-member-name"] = pat.get("unsafe-member-name", 0) + 1
                rec.setdefault("unsafe_members", []).append(m.name[:200])
            if forbidden:
                pat["forbidden-member"] = pat.get("forbidden-member", 0) + 1
                rec.setdefault("forbidden_members", []).append(m.name[:200])
            if unsafe or forbidden:
                continue   # its bytes are never read
            if not m.isfile():
                continue
            if m.size > 50 * 1024 * 1024 or i >= 2000 or total + m.size > 200 * 1024 * 1024:
                rec.setdefault("held_back_cap", []).append(m.name); continue   # never a silent skip: --scan counts it as a hit
            d = tr.extractfile(m).read(); total += len(d); hits += scan(d, nd); add_pat(d)
            if unscannable_reason(d):
                rec.setdefault("held_back_binary", []).append(m.name); continue  # unscannable as handed
            if keep is not None:
                keep.append(("results/" + posixpath.normpath(m.name.replace("\\", "/")), d))
    _drain_gzip(tg)   # the gzip trailer too: an archive cut short there is a parse error like any other
    return hits


def collect_and_scan(fd, rec, nd):
    """Scan box.log and every member of out_out.tgz (RESULTS_TGZ) and STOP.txt in memory. Returns (files to release, value hits, {family: count}). The release is refused when either is non-zero."""
    fams = fam_regexes()
    files, hits, pat = [], 0, {}

    def add_pat(d):
        for k, c in scan_patterns(d, fams).items():
            pat[k] = pat.get(k, 0) + c

    for src, name in (("box.log", "box.log"), (STOP_FILE, "STOP.txt")):   # the box log and the job's stop reason: free text the box wrote, so the same checks as a member (#2688 ernst F1)
        p = os.path.join(fd, src)
        if not os.path.exists(p):
            continue
        with open(p, "rb") as f:
            d = f.read(SIDE_FILE_CAP + 1)   # N2: read at most the cap (+1 to see that it is over)
        if len(d) > SIDE_FILE_CAP:   # never scanned whole, so never released: a hold, like a member past the cap
            rec.setdefault("held_back_cap", []).append(name); continue
        hits += scan(d, nd); add_pat(d)
        if unscannable_reason(d):   # gzip, base64 of gzip, UTF-16/32, any NUL: not scannable as handed, so never released (as held_back_binary for a member)
            rec.setdefault("held_back_binary", []).append(name)
            pat["unscannable"] = pat.get("unscannable", 0) + 1
            continue
        files.append((name, d))
    tg = os.path.join(fd, RESULTS_TGZ)
    if os.path.exists(tg):
        try:
            hits += scan_tar(tg, nd, fams, rec, pat, files)
        except Exception as ex:   # R1 lead v3-flaw 1: a parse error at ANY stage is a hit. The caller holds every output (box.log too) and halts.
            rec["results_tgz_error"] = repr(ex)
            pat["unreadable-archive"] = pat.get("unreadable-archive", 0) + 1
            files[:] = [f for f in files if f[0] in ("box.log", "STOP.txt")]   # nothing from the half-read tgz stays in the release list
    if rec.get("held_back_cap"):   # R3 ernst 2: a member past the size or count cap was never scanned, so it is a hold on the release path too, never a quiet omission
        pat["unscannable"] = pat.get("unscannable", 0) + len(rec["held_back_cap"])
    rj = json.dumps(rec).encode()
    hits += scan(rj, nd); add_pat(rj)  # BROKER.txt carries box.py output tails
    return files, hits, pat


def scan_tree(root, nd):
    """--scan on a file or a DIRECTORY, recursive, links never followed (a link is a hit). Every path under root is checked as a member name, every file is scanned for the
    values and every family, and a tar or tgz inside is scanned member by member. Returns (value hits, {family: count}, files scanned)."""
    fams = fam_regexes()
    st = {"hits": 0, "n": 0}
    pat = {}

    def add_pat(d):
        for k, c in scan_patterns(d, fams).items():
            pat[k] = pat.get(k, 0) + c

    def name_check(rel):
        rb = rel.encode("utf-8", "replace")
        st["hits"] += scan(rb, nd); add_pat(rb)
        if forbidden_member(rel):
            pat["forbidden-member"] = pat.get("forbidden-member", 0) + 1

    def one(path, rel):
        name_check(rel)
        if os.path.islink(path):
            pat["symlink"] = pat.get("symlink", 0) + 1; return
        d = open(path, "rb").read(); st["n"] += 1
        st["hits"] += scan(d, nd); add_pat(d)
        if tarfile.is_tarfile(path):
            arec = {}
            try:
                st["hits"] += scan_tar(path, nd, fams, arec, pat, None)
            except Exception:
                pat["unreadable-archive"] = pat.get("unreadable-archive", 0) + 1
            for k_ in ("held_back_cap", "held_back_binary"):   # R2 ernst MUST 4: a member past the cap, or one that is compressed or binary, was NOT scanned: a hit, never clean
                if arec.get(k_):
                    pat["unscannable"] = pat.get("unscannable", 0) + len(arec[k_])
        elif unscannable_reason(d):   # a .gz, a zip, UTF-16 or UTF-32 text, any NUL: not scannable as handed
            pat["unscannable"] = pat.get("unscannable", 0) + 1

    if os.path.isdir(root) and not os.path.islink(root):
        for dp, dns, fns in os.walk(root, followlinks=False):
            for dn in dns:
                rel = os.path.relpath(os.path.join(dp, dn), root)
                name_check(rel)
                if os.path.islink(os.path.join(dp, dn)):
                    pat["symlink"] = pat.get("symlink", 0) + 1
            for fn in fns:
                one(os.path.join(dp, fn), os.path.relpath(os.path.join(dp, fn), root))
    else:
        one(root, os.path.basename(root))
    return st["hits"], pat, st["n"]


# ---------- R2 objects of a run (v2 TM-7) ----------
def check_results_target(ep, bucket):
    """The results bucket lives on the account the box token cannot reach, the OTHER test account (TM-RC1212-13, MUST 10). https only, the exact bucket name."""
    assert_split()
    sp = urllib.parse.urlsplit(ep)
    if sp.scheme != "https":
        raise Refused("results endpoint is not https")
    if not re.fullmatch(r"%s(\.[a-z]+)?\.r2\.cloudflarestorage\.com" % RESULTS_ACCT, sp.netloc):
        raise Refused("results endpoint is not the results account's R2 endpoint")
    if JOB_ACCT in ep:
        raise Refused("results endpoint names the job account")
    if bucket != RESULTS_BUCKET:
        raise Refused("results bucket is not %s" % RESULTS_BUCKET)
    return True


def _s3():
    e = envfile(os.path.join(S, "box.env"))
    check_results_target(e["BOX_R2_ENDPOINT"], e["BOX_R2_BUCKET"])
    return e["BOX_R2_ENDPOINT"].rstrip("/"), e["BOX_R2_BUCKET"], e["BOX_R2_KEY_ID"], e["BOX_R2_SECRET"]


def _sign(method, path, query, ep, kid, sec):
    assert_split()   # before EVERY presign: the results account is not the job account
    if path != "/" + RESULTS_BUCKET and not path.startswith("/" + RESULTS_BUCKET + "/"):
        raise Refused("refused to presign a path outside the results bucket")
    keypfx = "box/" + (PREFIX or "?")
    if path == "/" + RESULTS_BUCKET:
        if not str(query.get("prefix", "")).startswith(keypfx):
            raise Refused("refused to presign a bucket list outside box/%s* (MUST 8)" % PREFIX)
    elif not path.startswith("/" + RESULTS_BUCKET + "/" + keypfx):
        raise Refused("refused to presign a key outside box/%s* (MUST 8)" % PREFIX)
    t = datetime.datetime.now(datetime.timezone.utc)
    amz, day = t.strftime("%Y%m%dT%H%M%SZ"), t.strftime("%Y%m%d")
    host = urllib.parse.urlsplit(ep).netloc
    scope = "%s/auto/s3/aws4_request" % day
    qq = dict(query, **{"X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": "%s/%s" % (kid, scope), "X-Amz-Date": amz, "X-Amz-Expires": "300", "X-Amz-SignedHeaders": "host"})
    cq = "&".join("%s=%s" % (urllib.parse.quote(k, safe="-_.~"), urllib.parse.quote(v, safe="-_.~")) for k, v in sorted(qq.items()))
    cpath = urllib.parse.quote(path, safe="/-_.~")
    creq = "\n".join([method, cpath, cq, "host:%s\n" % host, "host", "UNSIGNED-PAYLOAD"])
    sts = "\n".join(["AWS4-HMAC-SHA256", amz, scope, hashlib.sha256(creq.encode()).hexdigest()])
    k = ("AWS4" + sec).encode()
    for part in (day, "auto", "s3", "aws4_request"):
        k = hmac.new(k, part.encode(), hashlib.sha256).digest()
    sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
    return "%s%s?%s&X-Amz-Signature=%s" % (ep, cpath, cq, sig)


def s3(method, key=None, query=None):
    ep, bucket, kid, sec = _s3()
    path = "/" + bucket + ("/" + key if key else "")
    r = urllib.request.Request(_sign(method, path, query or {}, ep, kid, sec), method=method, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(r, timeout=60) as x:
            return x.status, x.read()
    except urllib.error.HTTPError as e:
        return e.code, b""
    except Exception:
        return 0, b""


def s3_list(prefix):
    c, body = s3("GET", None, {"list-type": "2", "prefix": prefix})
    if c != 200:
        return None
    return re.findall(r"<Key>([^<]+)</Key>", body.decode("utf-8", "replace"))


def purge_prefix(prefix):
    keys = s3_list(prefix)
    if keys is None:
        return {"ok": False, "why": "list unreadable"}
    dels = {k: s3("DELETE", k)[0] for k in keys}
    left = s3_list(prefix)
    return {"ok": left == [], "deleted": len(dels), "left": left}


# ---------- the box ----------
def boxenv(run):
    e = dict(os.environ)
    e.update(envfile(os.path.join(S, "box.env")))
    check_results_target(e.get("BOX_R2_ENDPOINT", ""), e.get("BOX_R2_BUCKET", ""))   # box.py reads the same file
    e["VULTR_API_KEY"] = open(VULTR_KEY_FILE).read().strip()
    e.update(BOX_PLAN=BOX_PLAN, BOX_REGION="lax", BOX_RUN_MUST_CONTAIN=SPRINT, BOX_OUTPUTS=BOX_OUTPUTS, BOX_STARTED_WAIT_S="600",
             BOX_CREDS_FILE=os.path.join(S, "creds", run + ".env"), BOX_PUBLIC_KEYS=" ".join(PUBLIC_KEYS),
             BOX_STATE_DIR=os.path.join(S, "state", run))
    return e


SIGS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)


def box(run, *args, timeout=900):
    try:
        # own session, so a Ctrl-C to the broker's group never reaches box.py mid-call
        r = subprocess.run([sys.executable, "-I", BOX] + list(args), env=boxenv(run), capture_output=True, text=True, timeout=timeout, start_new_session=True)
        return r.returncode, (r.stdout + r.stderr).strip()
    except subprocess.TimeoutExpired:
        return 124, "timeout"


def destroy_live(why):
    """One box's exit path (the caller is that box, or runs as it via LIVE.using): destroy the box, then end its tokens."""
    run = LIVE["run"]
    try:
        if run:
            sd = os.path.join(S, "state", run)
            if os.path.exists(os.path.join(sd, "ids.json")):  # no `destroyed` test (box.py writes it before the delete)
                rc, out = box(run, "destroy", run)
                log(run, "destroy on exit path (%s) rc" % why, rc, out[-300:])
                if rc != 0:
                    log("DESTROY FAILED on exit path for", run, ": check Vultr by hand")
    finally:
        LIVE["run"] = None
        end_box_tokens("exit path: " + why)  # every exit path ends the tokens too


def halt_all(why, account=True):
    """MUST 7: a halt writes the account's halt file FIRST (so every lane stops minting), then deletes the box tokens of EVERY live box of this lane (the 401 read back is in
    end_box_tokens), THEN destroys the boxes. The signal path and the end of a lane that read another lane's halt call it with account=False: they end this lane's boxes the same way
    but do not write the account file. Idempotent."""
    if account:
        HALT["why"] = why
    else:
        HALT.mine = HALT.mine or why
    lives = [d for d in LIVE.all() if d.get("run") or d.get("tokens")]
    for d in lives:
        with LIVE.using(d):
            try:
                end_box_tokens("halt: " + why)
            except Exception as ex:
                log("HALT: ending the tokens of", d.get("run"), "failed:", type(ex).__name__)
    for d in lives:
        with LIVE.using(d):
            try:
                destroy_live("halt: " + why)
            except Exception as ex:
                log("HALT: destroying", d.get("run"), "failed:", type(ex).__name__)


def vultr_leftovers(stem=None):
    """The instances and firewall groups of this box, or, with no stem, of the whole lane. MUST 3. box.py names the instance `pfbox-<run>` and its firewall
    `pfbox-<run> sentinel` (BOX_LABEL_PREFIX); the bare stem is matched too, so a leftover is never missed (over-reporting is the safe side). #2548 lead 17:
    matching only the bare stem read every real box as gone, so this check could not go red."""
    key = open(VULTR_KEY_FILE).read().strip()
    def strip(s):
        return s[len(BOX_LABEL_PREFIX):] if s.startswith(BOX_LABEL_PREFIX) else s
    mine = (lambda s: strip(s) == stem or strip(s).startswith(stem + " ")) if stem else (lambda s: strip(s).startswith(PREFIX))
    out = {}
    for k, p in (("instances", "/instances?per_page=500"), ("firewall_groups", "/firewalls?per_page=500")):
        r = urllib.request.Request("https://api.vultr.com/v2" + p, headers={"Authorization": "Bearer " + key, "User-Agent": UA})
        try:
            with urllib.request.urlopen(r, timeout=60) as x:
                d = json.loads(x.read())
            out[k] = [i.get("label") or i.get("description") for i in d.get(k) or [] if mine(i.get("label") or i.get("description") or "")]
        except Exception as ex:
            out[k] = "unreadable %r" % type(ex).__name__
    return out


def take_job(attempt, stem):
    """A regular file, not a link, owned by the seat, <= MAX_JOB_BYTES; read as the seat (so no lead-only file is reachable),
    copied once into a new lead-only file."""
    r = seat('f="$2/queue/$1.sh"; [ -f "$f" ] && [ ! -L "$f" ] && [ "$(stat -f %Su "$f")" = "$3" ] && [ "$(stat -f %z "$f")" -le "$4" ] && head -c "$(($4+1))" -- "$f"',
             attempt, SEAT_DIR, SEAT, str(MAX_JOB_BYTES))
    if r.returncode != 0 or not r.stdout or len(r.stdout) > MAX_JOB_BYTES:  # rc 124 = seat timeout = refusal
        return None
    if RECEIPT["inner"] is None:
        raise Refused("no verified preflight receipt: no job is taken (MUST 21)")
    par.verify_job(RECEIPT["inner"], attempt, r.stdout)   # MUST 21: a job that is not in the preflight receipt, or changed after it, is refused (Refused to the caller)
    job = os.path.join(S, "jobs", "%s-%s.sh" % (stem, attempt))
    fd = os.open(job, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(r.stdout)
    return job, r.stdout


RECEIPT = {"data": None, "inner": None, "lanes_bytes": b""}   # the preflight receipt as loaded, its verified inner receipt (set by check_receipt), the lanes.json bytes


def hand_over(attempt, files, rec):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tw:
        def add(name, data):
            ti = tarfile.TarInfo(attempt + "/" + name); ti.size = len(data); ti.mode = 0o644; tw.addfile(ti, io.BytesIO(data))
        for name, data in files:
            add(name, data)
        add("BROKER.txt", (json.dumps(rec, indent=1) + "\n").encode())
    # extracted AS THE SEAT into the seat's dir: the lead's user never writes through a seat path
    r1 = seat('mkdir -p "$1/results" && tar -x --no-same-owner -C "$1/results"', SEAT_DIR, stdin=buf.getvalue(), timeout=300)
    if r1.returncode != 0:
        log("hand_over tar rc", r1.returncode, "for", attempt)
        seat('mkdir -p "$1/results/$2" && echo "broker: results could not be handed over; ask the lead" > "$1/results/$2/BROKER.txt"', SEAT_DIR, attempt)
    r2 = seat('rm -f "$1/queue/$2.ready" && mv -f "$1/queue/$2.sh" "$1/results/$2/job.sh"', SEAT_DIR, attempt)
    if r2.returncode != 0:
        log("hand_over queue cleanup rc", r2.returncode, "for", attempt)


def seat_note(attempt, text):
    seat('rm -f "$1/queue/$2.ready"; mkdir -p "$1/results/$2" && printf "%s\\n" "$3" > "$1/results/$2/BROKER.txt"', SEAT_DIR, attempt, text)


# ---------- the lead's files and the gate ----------
def load_json(name, default=None):
    try:
        return json.load(open(lead(name)))
    except Exception:
        return default


def mode_serial(mode):
    """Fail closed: only an explicit {"serial": false} turns serial mode off."""
    return not (isinstance(mode, dict) and mode.get("serial") is False)


def is_serial_kind(kind, cfg, groups=None):
    """MUST 9: a kind with a zone resource stays serial (one at a time, on the one test zone, a zone lane only). Namespace and dispatch rows are NOT serial any more: their namespace, site
    map, outbound Worker and probe are named per box (MUST 4). A malformed policy list reads serial (fail closed)."""
    cf_ = cfg.get("cf") if isinstance(cfg, dict) else None
    pols = cf_.get("policies") if isinstance(cf_, dict) else None
    if not isinstance(pols, list):
        return True
    for pol in pols:
        res = pol.get("resources") if isinstance(pol, dict) else None
        if not isinstance(res, dict):
            return True
        if any(".zone" in str(k) for k in res):
            return True
    return False



def gate(attempt, assign, kinds, mode, handover, groups=None):
    """("run", kind) | ("defer", why) | ("refuse", why). The job file is never consulted."""
    kind = assign.get(attempt) if isinstance(assign, dict) else None
    if kind is None:
        return ("defer", "no kind assigned by the lead")
    if not isinstance(kind, str) or not KIND_RE.fullmatch(kind) or not isinstance(kinds, dict) or kind not in kinds:
        return ("refuse", "kind %r is not defined by the lead" % (kind,))
    cfg = kinds[kind]
    if isinstance(cfg, dict) and cfg.get("ps"):
        return ("refuse", "no PlanetScale this sprint")
    if is_serial_kind(kind, cfg, GROUPS if groups is None else groups) and mode_serial(mode) and not handover:
        return ("defer", "serial mode: %s waits for the lead's handover" % kind)
    return ("run", kind)


def zone_key():
    return "com.cloudflare.api.account.zone.%s" % ZONE_ID if ZONE_ID else None


def validate_kinds_static(kinds):
    if not isinstance(kinds, dict) or not kinds:
        raise Refused("kinds.json empty or unreadable")
    if live_server_ref(json.dumps(kinds)):
        raise Refused("kinds.json holds the live server name (MUST 3)")
    for k, c in kinds.items():
        if not KIND_RE.fullmatch(k) or not isinstance(c, dict) or not isinstance(c.get("cf"), dict):
            raise Refused("kind %r malformed" % k)
        if "job" in c:
            raise Refused("kind %r: the job key is gone; the lane is the account (lanes.json)" % k)
        if c.get("ps"):
            raise Refused("kind %r: no PlanetScale token this sprint (MUST 14)" % k)
        if "azure" in c and not isinstance(c["azure"], bool):
            raise Refused("kind %r azure must be true or false" % k)
        if "exclusive" in c and not isinstance(c["exclusive"], bool):
            raise Refused("kind %r exclusive must be true or false" % k)
        if not isinstance(c.get("doc"), str) or not c["doc"].strip():
            raise Refused("kind %r carries no doc path and line" % k)
        try:
            par.check_life(c["cf"].get("life_s", par.BOX_LIFE_CAP_S), c["cf"].get("life_reason"))
        except Refused as ex:
            raise Refused("kind %r: %s" % (k, ex))
        pub = c.get("public") or {}
        if any(x not in KIND_PUBLIC_KEYS for x in pub):
            raise Refused("kind %r public keys must be within %s (the account id and the box names are the broker's, the Azure keys come from azure-admin-<server>.env)" % (k, list(KIND_PUBLIC_KEYS)))
        if "WFP_SAAS_ZONE_ID" in pub and (not ZONE_ID or pub["WFP_SAAS_ZONE_ID"] != ZONE_ID):
            raise Refused("kind %r WFP_SAAS_ZONE_ID is not the zone of this lane's account (or the lane has no zone)" % k)
        for pol in c["cf"].get("policies") or []:  # structure only; permission names are checked against the account at mint time
            res = pol.get("resources") if isinstance(pol, dict) else None
            if not isinstance(res, dict) or len(res) != 1:
                raise Refused("kind %r: a policy names exactly one resource" % k)
            for rk, rv in res.items():
                if rv != "*" or rk not in (ACCT_KEY, zone_key()):
                    raise Refused("kind %r resource %s not allowed" % (k, rk))



LEAD_FILES = ("mint.tok", "sweep.tok", "kinds.json", "perm_allow.json")   # per lane; plus the account's baseline_<account8>.json and, for an azure kind, azure-admin-<server>.env


RECEIPT_FILE_PATHS = (("rules_sha256", os.path.join("preflight", "broker_adapter.py")), ("preflight_sha256", "preflight.py"), ("box_job_sha256", "box-job.sh"))   # relative to the broker dir's parent


def _rb(p):
    try:
        with open(p, "rb") as f:
            return f.read()
    except OSError:
        return None


def broker_source_files():
    """{file name: bytes} of EVERY *.py file of this broker directory (receipt_format 3, broker_sha256): the code that runs is the code the preflight hashed."""
    return {fn: _rb(os.path.join(HERE, fn)) for fn in sorted(os.listdir(HERE)) if fn.endswith(".py") and os.path.isfile(os.path.join(HERE, fn))}


def receipt_files():
    """The bytes the receipt hashes, read now: the three files of this tree (broker dir /..: preflight/broker_adapter.py, preflight.py, box-job.sh), every broker source file, the lanes.json
    bytes this broker parsed, and this lane's kinds.json. A file that is not there is None, and the check then refuses: the broker does not start on a receipt it cannot check."""
    up = os.path.dirname(HERE)
    out = {key: _rb(os.path.join(up, rel)) for key, rel in RECEIPT_FILE_PATHS}
    out["broker_files"] = broker_source_files()
    out["lanes_file"] = RECEIPT["lanes_bytes"] or None
    out["kinds_file"] = _rb(lead("kinds.json")) if LEAD_DIR else None
    return out


def load_kinds_checked():
    """MUST 21: this lane's kinds.json, read now, as the bytes the preflight hashed (receipt kinds_sha256). Called at the start, on every loop turn and before every mint. Raises Refused."""
    if RECEIPT["inner"] is None:
        raise Refused("no verified preflight receipt: kinds.json cannot be checked (MUST 21)")
    data = _rb(lead("kinds.json"))
    par.check_kinds_bytes(RECEIPT["inner"], JOB, data)
    try:
        return json.loads(data.decode("utf-8"))
    except ValueError:
        raise Refused("kinds.json is not JSON")


def check_receipt(rc=None, files=None):
    """MUST 21: the broker does not start a window without a preflight receipt (#2552's format) that it can check: parallel.verify_receipt (digest, lanes against lanes.json, caps against
    lanes.json and parallel.check_caps, the three file hashes). Sets RECEIPT["inner"], which take_job checks each job against."""
    rc = rc if rc is not None else RECEIPT["data"]
    RECEIPT["inner"] = par.verify_receipt(rc, LANES, JOB, files if files is not None else receipt_files())
    return RECEIPT["inner"]


def load_receipt(path):
    """The receipt file the preflight wrote: an absolute path to a regular file (strict JSON)."""
    if not isinstance(path, str) or not os.path.isabs(path) or not os.path.isfile(path) or os.path.islink(path):
        raise Refused("the preflight receipt is not a regular file at an absolute path")
    try:
        return json.load(open(path))
    except (OSError, ValueError):
        raise Refused("the preflight receipt is unreadable")


def preflight():
    """Everything is read BEFORE the first box (MUST 4): the lane, the receipt, the files, the kinds, the Vultr leftovers of this lane, the tokens of an earlier run, the whole job account
    against the baseline (the broker's own diff, no sweep, with the Hyperdrive guard)."""
    global OWN_IDS, GROUPS, ALLOW, BASE_TOKEN_IDS
    assert_split()
    par.check_not_halted(RUN_ROOT, JOB_ACCT)
    for p in [VULTR_KEY_FILE, os.path.join(S, "box.env")] + [lead(f) for f in LEAD_FILES] + [lead_acct("baseline_%s.json" % JOB_ACCT[:8])]:
        if not os.path.exists(p) or os.path.getsize(p) == 0:
            raise Refused("missing or empty: %s" % os.path.basename(p))
    check_receipt(RECEIPT["data"])
    kinds = load_kinds_checked()   # the bytes the preflight hashed (MUST 21)
    validate_kinds_static(kinds)
    if os.path.exists(lead(OLD_AZURE_FILE)):
        raise Refused("%s is in the lane dir: it is no longer read (one file per server now). Remove it, or rename it to its server's azure-admin-<server>.env" % OLD_AZURE_FILE)
    rin = RECEIPT["inner"]
    assign_ = load_json("assign.json", {})
    for j_, stem_ in sorted(rin["boxes"].items()):   # ernst #2665 SHOULD 4: a job's host is checked here, not at the mint (a mint refusal halts every lane on the account)
        if not str(stem_).startswith(PREFIX):
            continue
        kind_ = assign_.get(j_) if isinstance(assign_, dict) else None   # the lead's kind name of the job (assign.json, as gate() reads it): rin["kinds"] holds the receipt's SITE_KIND, several kinds share one, so it never keys kinds.json
        if not isinstance(kind_, str) or kind_ not in kinds:
            raise Refused("job %s (box %s) has no kind in assign.json that kinds.json defines (assigned %r): refused at the start, before any mint" % (j_, stem_, kind_))
        cfg_ = kinds[kind_]
        if isinstance(cfg_, dict) and cfg_.get("azure") is True:
            par.host_for_box(rin, stem_)   # Refused: an azure job with no sprint host
        elif j_ in (rin.get("hosts") or {}):
            raise Refused("job %s (box %s) has a database host and its kind %r is not azure" % (j_, stem_, kind_))
    if any(c.get("azure") for c in kinds.values()):
        mine = lane_azure_hosts()
        if not mine:
            raise Refused("an azure kind and no job of this lane has a sprint database host in the receipt (MUST 17)")
        for h_ in mine:
            load_azure_admin(h_)
    load_results_bucket()
    ALLOW = load_allow()
    lb = load_lead_baselines()
    par.check_hyperdrive_room(LANES, JOB, len(lb["hyperdrive"]))   # MUST 9 (ernst #2559 finding 10): the caps fit in the FREE configs, 25 minus the resident ones
    _s3()
    for d in ("state", "jobs", "results", "creds", "broker"):
        os.makedirs(os.path.join(S, d), mode=0o700, exist_ok=True)
    mint, sweep = readtok(lead("mint.tok")), readtok(lead("sweep.tok"))
    OWN_IDS = own_token_ids(mint, sweep)
    BASE_TOKEN_IDS = set(lb["tokens"]["ids"])
    # r2: recovery first (SHOULD 2): a killed broker's tokens are ended before the Vultr leftover read can refuse the start
    if not recover_tokens():
        raise Refused("a token of an earlier run is not confirmed deleted")
    lv = vultr_leftovers()
    if any(lv[k] for k in lv):
        raise Refused("Vultr shows %s* leftovers or is unreadable: %s" % (PREFIX, json.dumps(lv)))
    GROUPS = cf_groups(mint)
    rep = diff_and_sweep(sweep=False)
    if not rep["clean"]:
        why = {k: rep[k] for k in ("unreadable", "to_delete", "left", "missing", "modified", "dependent", "hyperdrive_guard")}
        raise Refused("the account is not at baseline before the first box: %s" % json.dumps(why))
    return kinds



def redact_ps_ids(rep):
    """The diff that goes to the seat (rec): the report as is (no PlanetScale this sprint)."""
    return json.loads(json.dumps(rep))



def release_decision(files, hits, pat):
    """R2 ernst MUST 5. Pure. The ONE place that decides hold or release, from every kind of hit. ('hold', why) on a value hit, on ANY pattern family or member-name hit
    (forbidden-member, unsafe-member-name, unreadable-archive, unscannable and the families), or on a malformed result; else ('release', files)."""
    if isinstance(hits, bool) or not isinstance(hits, int) or hits < 0 or not isinstance(pat, dict) or not isinstance(files, list):
        return ("hold", "malformed scan result")
    if hits > 0:
        return ("hold", "value hits %d" % hits)
    if pat:
        return ("hold", "pattern families %s" % sorted(pat))
    return ("release", files)


def required_secrets(tokvals, tokids, az_password=None):
    """R2 ernst MUST 5: every value the scan control must prove it can find in the outputs: the per-box token values and ids, and the Azure admin password of an azure kind."""
    return list(tokvals) + list(tokids) + ([az_password] if az_password else [])


def job_body_refusal(body):
    """R2 ernst 13: a job text that names the live server (so rg-pf-mysql-test too, also encoded as live_server_ref decodes it) is refused before a box exists: the Azure docs
    name the live server, and a copied doc example would point the box at it. Returns the reason or None."""
    text = body.decode("utf-8", "replace") if isinstance(body, (bytes, bytearray)) else str(body)
    if live_server_ref(text):
        return "the job text names the live database server (%s)" % LIVE_SERVER
    return None


def run_job(attempt, stem, kind, kinds):
    """One box. The stem was made by par.claim_run (an exclusive create) and is single-use; every name the box makes is owned by it (MUST 3, 4). The caller bound LIVE to this thread."""
    run = stem
    cfg = kinds[kind]
    rec = {"attempt": attempt, "run": run, "kind": kind, "plan": BOX_PLAN, "region": "lax", "image": "Ubuntu 24.04 (os 2284)", "lane": JOB, "job_account": JOB_ACCT[:8], "names": par.box_env(stem)}
    if not par.STEM_RE.fullmatch(stem) or not stem.startswith(PREFIX):
        raise Refused("run_job: %r is not a box stem of lane %s" % (stem, PREFIX))
    if os.path.exists(os.path.join(S, "state", run)):
        log(run, "run name used already")
        seat_note(attempt, "broker: run name clash; job not run; ask the lead")
        return
    try:
        got = take_job(attempt, stem)
    except Refused as ex:
        log(run, "refused job", attempt, ":", ex)
        seat_note(attempt, "broker: job refused: %s" % ex)
        return
    if not got:
        log("refused job", attempt, "(not a regular seat-owned file under the size limit)")
        seat_note(attempt, "broker: job refused (not a regular file you own, or over %d bytes)" % MAX_JOB_BYTES)
        return
    job, body = got
    why_ = job_body_refusal(body)
    if why_:
        log("refused job", attempt, ":", why_)
        seat_note(attempt, "broker: job refused: it names the live database server; use the sprint server name and resubmit")
        return
    rec["job_sha256"] = hashlib.sha256(body).hexdigest()
    t0 = time.time()
    LIVE["run"] = run
    try:
        # Signals: Python runs a signal handler in the MAIN thread only, so a mask here (a box thread) would do nothing. The handler (_sig) sets this process's halt reason; the
        # record of a new token is made under the box's token lock (mint_cf), which a halt waits for, and this thread reads the halt before every step (ernst #2559 finding 1).
        try:
            if load_kinds_checked().get(kind) != cfg:   # MUST 21: before every mint, kinds.json is still the file the preflight hashed, and this kind is the one the box was given
                raise Refused("kind %s is not the kind of the verified kinds.json" % kind)
            known, _ = static_secret_values()
            _, meta = mint_set(run, cfg, known)
            rec["tokens"] = meta
        except Refused as ex:
            log(run, "TOKEN MINT REFUSED:", str(ex))
            end_box_tokens("mint refused")
            halt_all("token mint refused for %s: %s" % (run, ex))
            seat_note(attempt, "broker: the lead's token scope was refused, or the account is halted; job not run; ask the lead")
            LIVE["run"] = None
            return
        if HALT["why"]:   # MUST 7: no box is created on a halted account (the tokens are ended below, before anything else)
            rc, out = 1, "not created: halted (%s)" % HALT["why"]
            rec["final"] = "halted"
        else:
            rc, out = box(run, "create", run, job, "--creds")
        rec["create"] = "rc %d: %s" % (rc, out[-600:])
        log(run, attempt, "create rc", rc)
        fd = os.path.join(S, "results", run)
        if rc == 0:
            rec["created_at"] = time.strftime("%H:%M:%SZ", time.gmtime())
            if HALT["why"]:   # MUST 7: the release hands the creds to the box; never after a halt
                rc2, out2 = 1, "not released: halted (%s)" % HALT["why"]
            else:
                rc2, out2 = box(run, "release", run, os.path.join(S, "creds", run + ".env"), timeout=4000)
            rec["release"] = "rc %d: %s" % (rc2, out2[-400:])
            log(run, "release rc", rc2)
            final = "halted" if HALT["why"] else "timeout"
            if rc2 == 0:
                rec["creds_read_at"] = time.strftime("%H:%M:%SZ", time.gmtime())
                end = time.time() + JOB_CAP_S
                while time.time() < end:
                    if HALT["why"]:   # MUST 7: the account is halted; the tokens are already deleted
                        final = "halted"; break
                    _, st = box(run, "status", run)
                    if re.search(r"(^|\n)done True", st): final = "done"; break
                    if re.search(r"(^|\n)FAILED True", st): final = "FAILED"; break
                    SLEEP(30)
            elif final != "halted":
                final = "release failed"
            rec["final"] = final
            rec["ended_at"] = time.strftime("%H:%M:%SZ", time.gmtime())
            end_box_tokens("box ended: " + final)  # tokens die the moment the job ends, before fetch and destroy
            os.makedirs(fd)  # new, lead-only; fails if it exists
            rc3, out3 = box(run, "fetch", run, fd)
            rec["fetch"] = out3
        end_box_tokens("before destroy")
        rec["token_status"] = LIVE.get("token_status")   # MUST 15 (ernst #2559 finding 12): DELETE, verify 401 and GET by id 404 of each box token
        rc4, out4 = box(run, "destroy", run) if rc == 0 or os.path.exists(os.path.join(S, "state", run, "ids.json")) else (0, "nothing created")
        LIVE["run"] = None
        rec["destroy"] = "rc %d (0 = instance and firewall read back gone, creds object 404): %s" % (rc4, out4[-400:])
        rec["vultr_leftovers"] = lv = vultr_leftovers(stem)   # this box's own label only: a sibling box is live
        if rc4 != 0 or any(lv[k] for k in lv):
            halt_all("destroy not proven for %s: rc %d, vultr %s leftovers %s" % (run, rc4, run, json.dumps(lv)))
            log("DESTROY NOT PROVEN:", HALT["why"])
        rec["r2_purge"] = purge_prefix("box/%s/" % run)
        if not rec["r2_purge"].get("ok"):
            HALT["why"] = HALT["why"] or "r2 purge not ok for %s" % run
        log(run, "final", rec.get("final"), "destroy rc", rc4, "r2 purge", rec["r2_purge"])
        rec["wall_s_box"] = int(time.time() - t0)
        full_diff = diff_and_sweep(stem=stem)   # MUST 3: only this box's names are judged and swept
        log(run, "account diff (full ids: the lead's log only)", json.dumps(full_diff))
        rec["account_diff"] = redact_ps_ids(full_diff)
        guard_halt(full_diff, run)
        if not full_diff["clean"]:
            HALT["why"] = HALT["why"] or "account (or PlanetScale org) not back to baseline after %s" % run
        # scan every file in memory; on a hit nothing is released. Per-box token values are scanned too (they are still in memory).
        sec, ids = secrets(LIVE["tokvals"], LIVE["tokids"]); nd = needles(sec, ids)
        req = required_secrets(LIVE["tokvals"], LIVE["tokids"], load_azure_admin(par.host_for_box(RECEIPT["inner"], run))[AZ_SECRET_KEY] if cfg.get("azure") is True else None)
        if not control_ok(sec, nd, ids, required=req):
            halt_all("scan control failed"); rec["scan"] = "control failed: nothing released"
            log(run, "SCAN CONTROL FAILED"); hand_over(attempt, [], {"attempt": attempt, "run": run, "scan": "broker scan control failed: nothing released; ask the lead"})
            json.dump(rec, open(os.path.join(S, "results", run + ".json"), "w"), indent=1)   # the lead's box record is kept on this path too (it held the token statuses only in the log)
            return
        files, hits, pat = collect_and_scan(fd, rec, nd)
        rec["secret_hits"] = hits
        rec["pattern_hits"] = pat  # family names and counts only, never the matched bytes
        log(run, "secret hits", hits, "pattern hits", json.dumps(pat))
        verdict = release_decision(files, hits, pat)   # R2 ernst MUST 5: the one decision, driven by the selftest with every kind of hit
        if verdict[0] == "hold":
            ok = end_box_tokens("scan hit in " + run)
            halt_all("scan hit in %s (value hits %d, pattern families %s); tokens deleted: %s" % (run, hits, sorted(pat), ok))
            hand_over(attempt, [], {"attempt": attempt, "run": run, "scan": "a secret or import data was found in the outputs of this run: they are held back. Ask the lead."})
            json.dump(rec, open(os.path.join(S, "results", run + ".json"), "w"), indent=1)
            return
        hand_over(attempt, verdict[1], rec)
        json.dump(rec, open(os.path.join(S, "results", run + ".json"), "w"), indent=1)
    finally:
        end_box_tokens("run_job exit")  # idempotent; an exception here still ends the tokens (destroy_live handles the box)


SIGNAL = {"n": None}            # the first signal the main thread received (SIGINT, SIGTERM, SIGHUP)
WAKE = threading.Event()        # set by the handler: the main loop's wait ends at once


def WAIT(s):
    """The main loop's pause: ends early on a signal (the handler sets WAKE). Tests replace it."""
    WAKE.wait(s)


def _sig(signum, frame):
    """The signal path (MUST 7; ernst #2559 finding 1). Python runs this in the MAIN thread only. It raises nothing (an exception here could land anywhere in the main loop): it sets
    this process's halt reason, which every box thread reads before its next mint, create, release and status read, and wakes the main loop, which then ends every live box
    (tokens first) with halt_all(account=False)."""
    SIGNAL["n"] = SIGNAL["n"] or signum
    HALT.mine = HALT.mine or "interrupted: signal %d" % signum
    WAKE.set()


def log_fail_note():
    """R1 lead 7: the line the end report prints when a log write failed (the log file is then incomplete), or None."""
    if LOG_FAIL["n"]:
        return "LOG WRITE FAILURES: %d (the broker log file is incomplete; this stdout is the record)" % LOG_FAIL["n"]
    return None


def guard_halt(full_diff, run):
    """MUST 6: a Hyperdrive config of the job account that points at pf-mysql-test (seen before or after the sweep) halts the broker; the box token is deleted FIRST."""
    g = full_diff.get("hyperdrive_guard") or {}
    if any((g.get(s_) or {}).get("bad") for s_ in ("before", "after")):
        halt_all("HYPERDRIVE GUARD: a Hyperdrive config on the job account points at %s (after %s)" % (LIVE_SERVER, run))   # the box tokens go first, then the boxes (MUST 7)
        log(HALT["why"])
        return True
    return False


def scan_sources():
    """R2 ernst MUST 3: (loaded, missing): the names of the value sources --scan reads. Expected: the Vultr key, box.env, mint.tok, sweep.tok, pscale-admin.tok, and
    the azure-admin-<server>.env of EVERY host the receipt binds to a box of this lane, when kinds.json has an azure kind (kinds.json itself must read). A file of a server that was
    destroyed and removed is therefore missing, not forgotten. An expected source that is absent or empty is `missing`; optional ones (r2.tok, the Free mint env) are listed when
    present. A source that is not there makes a clean answer meaningless, so --scan exits 2."""
    def have(p):
        try:
            return os.path.getsize(p) > 0
        except OSError:
            return False
    expected = [("vultr api key", VULTR_KEY_FILE), ("box.env", os.path.join(S, "box.env")), ("mint.tok", lead("mint.tok")), ("sweep.tok", lead("sweep.tok"))]
    optional = [("r2.tok", os.path.join(S, "r2.tok"))]
    loaded, missing = [], []
    kinds = load_json("kinds.json")
    if isinstance(kinds, dict) and kinds:
        if any(isinstance(c, dict) and c.get("azure") is True for c in kinds.values()):
            hosts = lane_azure_hosts()
            if RECEIPT["inner"] is None:
                missing.append("the preflight receipt (--receipt R: it names the servers this lane used)")
            elif not hosts:
                missing.append("a sprint database host in the receipt for this lane (kinds.json has an azure kind)")
            for h_ in hosts:
                expected.append((azure_admin_name(h_), lead(azure_admin_name(h_))))
            if os.path.exists(lead(OLD_AZURE_FILE)):
                loaded.append(OLD_AZURE_FILE + " (an old file: read as a needle; remove it)")
    else:
        missing.append("kinds.json (it says whether azure-admin-<server>.env is expected)")
    for name, p in expected:
        (loaded if have(p) else missing).append(name)
    for name, p in optional:
        if have(p):
            loaded.append(name)
    return loaded, missing


def scan_main(path):
    """--scan P: exit 0 clean, 1 hit, 2 control failed, a value source missing (printed), or nothing was scanned: an empty tree proves nothing. P is a file or a directory (recursive).
    Every value source it loaded is printed first. Run it BEFORE azure-admin-<server>.env is removed at teardown: a file that is gone for a server the receipt names is MISSING (exit 2).
    The lane and the receipt come from the command line (scan_cli)."""
    if not os.path.exists(path) and not os.path.islink(path):
        print("scan target does not exist: could not measure"); return 2
    loaded, missing = scan_sources()
    for n_ in loaded:
        print("secret source loaded:", n_)
    if missing:
        for n_ in missing:
            print("secret source MISSING:", n_)
        print("a value source is absent: the scan cannot show those values are not in the outputs: could not measure"); return 2
    sec, ids = secrets(); nd = needles(sec, ids)
    if not control_ok(sec, nd, ids):
        print("control failed"); return 2
    ok_, bad_ = selftest(quiet=True)
    if not ok_:
        print("selftest failed: a planted control did not go red:", json.dumps(bad_)); return 2
    h, pat, n = scan_tree(path, nd)
    print("files scanned", n, "value hits", h, "pattern families", sorted(pat))
    if n == 0 and not h and not pat:
        print("nothing was scanned: could not measure"); return 2
    return 1 if (h or pat) else 0


SYN_LEAD = {"p": "1" * 32, "res": "2" * 32, "zone": "3" * 32}


def synthetic_lanes_obj(root="/tmp/mr1214-synthetic", lead_dir=None, seat_dir=None):
    """A lanes.json document with fake ids: lanes p and w and the declared user l on ONE account, a results account that is no lane, a zone on lane p only (the shape of the real file;
    no real id, path or name). The selftest and the unit tests parse it with par.parse_lanes."""
    a, r, z = SYN_LEAD["p"], SYN_LEAD["res"], SYN_LEAD["zone"]
    return {"schema": 1, "run_root": root, "seat": "seatuser",
            "paths": {"lead_dir": lead_dir or root + "/lead", "seat_dir": seat_dir or root + "/seat", "vultr_key_file": root + "/vultr.key"},
            "accounts": {a: {"token_shape": "account", "zone_id": z}},
            "results": {"account": r, "buckets": {"p": "mr1214p-results", "w": "mr1214w-results"}},
            "lanes": {"p": {"account": a, "prefix": "mr1214p-", "max_boxes": 12, "parallel": 3, "zone": True},
                      "w": {"account": a, "prefix": "mr1214w-", "max_boxes": 12, "parallel": 3, "zone": False}},
            "declared": {"l": {"account": a, "prefix": "mr1214l-", "parallel": 1, "owner": "#2549"}}}


_LANE_GLOBALS = ("LANES", "LANE", "JOB", "JOB_ACCT", "RESULTS_ACCT", "RESULTS_BUCKET", "ACCT_KEY", "ZONE_ID", "PREFIX", "MAX_BOXES", "PARALLEL", "LEAD_DIR", "SEAT", "SEAT_DIR",
                 "VULTR_KEY_FILE", "RUN_ROOT", "S", "LOG", "cf", "ps")


def selftest(quiet=False):
    """--selftest (item 8, MUST 11): for EVERY family (old and new), EVERY value form and EVERY forbidden member name, plant it in a synthetic out_out.tgz (RESULTS_TGZ) and in box.log and prove
    the release path (collect_and_scan) refuses it (red); then prove a clean synthetic set releases (green). Also: the creds refusals (MUST 3, TM-RC1212-4, -5) and the results-bucket
    asserts (MUST 10) go red, and a good creds set passes. No network, no lead file, no real secret. Returns (ok, [labels that did not go red]); the process exits non-zero when not ok."""
    global cf, ps, LEAD_DIR, LOG
    saved = {k: globals()[k] for k in _LANE_GLOBALS}
    fails, n = [], [0]

    def say(*a):
        if not quiet:
            print(*a, flush=True)

    def red(label, cond):
        n[0] += 1
        if not cond:
            fails.append(label); say("NOT RED (control failed):", label)

    def raises(label, fn, exc=Refused):
        try:
            fn()
        except exc:
            n[0] += 1; return
        n[0] += 1; fails.append(label); say("NOT RED (no refusal):", label)

    tmp = tempfile.mkdtemp(prefix="mr1214-selftest-")
    _lanes = par.parse_lanes(synthetic_lanes_obj(os.path.join(tmp, "run")))
    configure_lane(_lanes, "p")
    netcalls = []

    def _nonet(*a, **k):   # R2 ernst 12: the selftest never reaches the network, not even on the path where a refusal under test fails
        netcalls.append(a[1:3]); return 0, {}
    cf = ps = _nonet
    LOG = os.path.join(tmp, "selftest.log")   # the selftest's own log lines (a failing control logs) never touch the broker's log
    try:
        tok = "st-cf-token-AbCdEf0123456789-ZyXwVu9876543210"
        azpw = "StAzureAdminPw0123456789abcdefghijklmnopQQ"   # letters and digits only, 40 or more (the loader's rule)
        tok2 = "q~?>q~?>q~?>q~?>q~?>q~?>q~?>XYZ0123"           # its base64 differs between the std and the url-safe alphabet at every alignment (checked below)
        pid = "stid0123456789"
        sec, ids = prepare([tok, azpw, tok2], [pid])
        nd = needles(sec, ids)
        red("the url-safe sample differs from its std base64 at every alignment", all(base64.b64encode(p_ + tok2.encode()) != base64.urlsafe_b64encode(p_ + tok2.encode()) for p_ in (b"", b"x", b"xy")))
        red("control_ok on synthetic values", control_ok(sec, nd, ids, required=[tok, azpw, pid, tok2]))
        red("every family's planted controls hit its own regex", pattern_controls_ok()[0])
        cnt = [0]

        def forms_of(v):   # independent of value_forms and b64_cores: raw, URL-encoded, and base64 (std and url-safe) at all three alignments
            bb = v.encode()
            return [bb, urllib.parse.quote(v, safe="").encode()] + [e(pre + bb) for pre in (b"", b"x", b"xy") for e in (base64.b64encode, base64.urlsafe_b64encode)]

        def release(boxlog, members):
            cnt[0] += 1
            fd = os.path.join(tmp, "set%d" % cnt[0]); os.makedirs(fd)
            if boxlog is not None:
                open(os.path.join(fd, "box.log"), "wb").write(boxlog)
            with tarfile.open(os.path.join(fd, RESULTS_TGZ), "w:gz") as tw:
                for name, data in members.items():
                    ti = tarfile.TarInfo(name)
                    if data is None:
                        ti.type = tarfile.DIRTYPE
                        tw.addfile(ti)
                    else:
                        ti.size = len(data); tw.addfile(ti, io.BytesIO(data))
            rec = {"attempt": "selftest"}
            files, hits, pat = collect_and_scan(fd, rec, nd)
            return files, hits, pat

        # 1. every value, every form, in a member body, in box.log, and in a member name
        for label, v, floor in (("cf token", tok, 16), ("url-safe base64 sample", tok2, 16), ("azure admin password", azpw, 16), ("id", pid, ID_B64_FLOOR), ("sha256 of the azure password", hashlib.sha256(azpw.encode()).hexdigest(), 16)):
            for i, form in enumerate(forms_of(v)):
                tag = "%s form %d" % (label, i)
                _, h, p = release(None, {"results/a.txt": b"line " + form + b" end\n"})
                red(tag + " in a member body", h > 0)
                _, h, p = release(b"log " + form + b" end\n", {"results/a.txt": b"clean\n"})
                red(tag + " in box.log", h > 0)
                _, h, p = release(None, {"results/" + form.decode("ascii", "replace"): b"clean\n"})
                red(tag + " in a member name", h > 0)
        # 2. every pattern family, every planted control, in a member body and in box.log
        for fam, rx, fl, controls in FAMILIES:
            for c in controls:
                _, h, p = release(None, {"results/a.txt": b"x " + c + b" y\n"})
                red("family %s control in a member body" % fam, fam in p)
                _, h, p = release(b"x " + c + b" y\n", {"results/a.txt": b"clean\n"})
                red("family %s control in box.log" % fam, fam in p)
        # 3. every forbidden member name (and the same name nested), a file and, for directories, the directory itself
        # the literal list below does NOT come from the constants: a name dropped from FORBIDDEN_NAME_GLOBS or FORBIDDEN_DIRS must make this go red (a control cannot validate itself)
        samples = [g.replace("*", "x") for g in FORBIDDEN_NAME_GLOBS] + [d + "/f.txt" for d in FORBIDDEN_DIRS] + \
                  ["a/b/onboard.env", "./onboard.env", "A/ONBOARD.ENV", "deep/.terraform/terraform.tfstate", "foo-db.json", "x.admin.json", "t.token", "backend.hcl",
                   "terraform.tfstate.backup", "site.jsonl", "mysql.jsonl", "source.sql", "load.sql", "home.html", "results/src.tar.gz",
                   "a-db.json", "b.admin.json", "c.token", "onboard.env", "backend.hcl", "terraform.tfstate", "x/y.tfstate", "y.tfstate.backup", ".terraform/providers/x/y", "w/.terraform/z",
                   "content/index.html", "d/content/e.php", "site.sqlite", "q.sqlite", "q.sql", "q.jsonl", "q.tar", "q.tar.gz", "q.tar.xz",
                   "onboard.env.bak", "onboard.env~", "onboard.env ", ".env", "creds.env", "azure-admin.env", "a.tfvars", "k.pem", "id.key", "wp-config.php", "x-db.json.bak", "a\x01b.txt", "dir /ok.txt"]
        for s_ in samples:
            for name in (s_, "results/sub/" + s_):
                files, h, p = release(None, {name: b"clean\n", "results/ok.txt": b"clean\n"})
                red("forbidden member name %s" % name, p.get("forbidden-member", 0) > 0 and all(not f[0].endswith(name.lstrip("./")) for f in files))
        for d in (".terraform", "content", "a/.terraform", "a/content"):
            _, h, p = release(None, {d: None})
            red("forbidden directory member %s" % d, p.get("forbidden-member", 0) > 0)
        # 3b. R1 lead (v3 flaw 4): names are normalised with posixpath.normpath; absolute and .. names are HELD (never skipped); a forbidden name is matched on every component;
        # a leading dot belongs to the name (.hidden is released as results/.hidden). The names are literal, not taken from the constants.
        for name in ("../onboard.env", "./x/../onboard.env", "/abs/ok.txt", "a/../../x.txt", "x/../y.txt", "C:/x.txt", "../ok.txt", "a/onboard.env/b.txt", "a/../b.txt", "./../c.txt"):
            files, h, p = release(None, {name: b"clean\n", "sib.txt": b"clean\n"})
            red("member name %s is held" % name, (p.get("forbidden-member", 0) + p.get("unsafe-member-name", 0)) > 0 and {f[0] for f in files} <= {"results/sib.txt"})
        files, h, p = release(None, {".hidden": b"clean\n", "./dot.txt": b"clean\n"})
        red(".hidden and ./dot.txt release as themselves", h == 0 and not p and {f[0] for f in files} == {"results/.hidden", "results/dot.txt"})
        # 3c. R1 lead (v3 flaw 1): a results tgz that does not parse, at any stage, is a hit (the caller then holds every output, box.log included, and halts)
        def release_raw(boxlog, raw):
            cnt[0] += 1
            fd = os.path.join(tmp, "set%d" % cnt[0]); os.makedirs(fd)
            if boxlog is not None:
                open(os.path.join(fd, "box.log"), "wb").write(boxlog)
            open(os.path.join(fd, RESULTS_TGZ), "wb").write(raw)
            return collect_and_scan(fd, {"attempt": "selftest"}, nd)
        bio = io.BytesIO()
        with tarfile.open(fileobj=bio, mode="w:gz") as tw:
            ti = tarfile.TarInfo("a.txt"); ti.size = 4000; tw.addfile(ti, io.BytesIO(b"z" * 4000))
        good_tgz = bio.getvalue()
        for label, raw in (("not a tar", b"this is not an archive at all"), ("empty file", b""), ("truncated", good_tgz[:len(good_tgz) // 2]), ("truncated in the gzip trailer", good_tgz[:-6]), ("bad gzip", b"\x1f\x8b" + b"\x00" * 30)):
            files, h, p = release_raw(b"log is clean\n", raw)
            red("corrupt results tgz (%s) is a hit, so every output is held" % label, bool(h or p) and p.get("unreadable-archive", 0) > 0)
        files, h, p = release_raw(b"log is clean\n", good_tgz)
        red("an intact results tgz is not a hit (the control for the corrupt ones)", h == 0 and not p)
        # 3c2. #2688 ernst F1: STOP.txt and box.log are free text the box wrote, so they get the member checks: the token as gzip, base64 of gzip (alone and after a
        # text prefix on the same line) and UTF-16 is NOT released; the plain clean text (the control) IS. The encodings are built here, not taken from _MAGICS
        def release_side(src, data):
            cnt[0] += 1
            fd = os.path.join(tmp, "set%d" % cnt[0]); os.makedirs(fd)
            with tarfile.open(os.path.join(fd, RESULTS_TGZ), "w:gz") as tw:
                ti = tarfile.TarInfo("a.txt"); ti.size = 6; tw.addfile(ti, io.BytesIO(b"clean\n"))
            open(os.path.join(fd, src), "wb").write(data)
            return collect_and_scan(fd, {"attempt": "selftest"}, nd)
        import gzip
        gz = gzip.compress(tok.encode())
        for src, name in (("box.log", "box.log"), (STOP_FILE, "STOP.txt")):
            for label, data in (("gzip", gz), ("base64 of gzip", base64.b64encode(gz)), ("base64 of gzip after a prefix", b"STOPPED: " + base64.b64encode(gz) + b"\n"),
                                ("UTF-16", ("STOPPED: " + tok + "\n").encode("utf-16"))):
                files, h, p = release_side(src, data)
                red("%s with the token as %s is not released and holds" % (name, label), name not in [f[0] for f in files] and bool(h or p))
            files, h, p = release_side(src, b"STOPPED: the tier preflight refused the run\n")
            red("%s with clean text is released (the control)" % name, name in [f[0] for f in files] and h == 0 and not p)
        # 3d. R1 lead 4: a JSON key that ends in password, any case, with a non-empty string value (literal samples)
        for lit in (b'{"password": "abcd1234"}', b'{"db_password": "x"}', b'{"admin_password":"x"}', b'{"AZ_MYSQL_ADMIN_PASSWORD": "x"}', b'{"Db_PassWord" : "x y"}'):
            _, h, p = release(None, {"a.txt": b"x " + lit + b" y\n"})
            red("json password key %s" % lit.decode(), p.get("json-password-key", 0) > 0)
        for lit in (b'{"passwordless": "x"}', b'{"password": ""}', b'{"password_hint": "x"}', b'{"password": 5}'):
            _, h, p = release(None, {"a.txt": b"x " + lit + b" y\n"})
            red("json near miss %s is not a hit" % lit.decode(), p.get("json-password-key", 0) == 0)
        # every family the sprint needs is DEFINED (a family dropped from FAMILIES cannot be planted)
        have = {f[0] for f in FAMILIES}
        for fam in ("phpass", "bcrypt", "wpconfig-key-salt", "wp-app-password", "wp-option-salt-name", "sql-insert", "session-tokens", "woocommerce-key", "pscale-secret", "private-key",
                    "sqlite-header", "mysql-url-login", "az-admin-password-assign", "json-password-key", "password-assign", "mysql-cli-password", "php-define-password"):
            red("family %s is defined" % fam, fam in have)
        # 4. green: a clean synthetic set releases, with its near-misses
        clean = {"rows.txt": b"row 1 status 200 wall_s 12\n", "summary.json": b'{"password": "", "rows": 3}\n',
                 "hosts.txt": b"mysql://host.example/db\nAZ_MYSQL_ADMIN_PASSWORD=\nAZ_MYSQL_HOST=rc1212x.mysql.database.azure.com\n"}
        files, h, p = release(b"all steps ok\n", clean)
        red("a clean set releases (green)", h == 0 and not p and {f[0] for f in files} >= {"box.log", "results/rows.txt", "results/summary.json", "results/hosts.txt"})
        # 5. the directory scan: clean green, planted red, forbidden name red, nothing scanned is not clean
        d_ok, d_bad, d_name, d_empty = (os.path.join(tmp, x) for x in ("d_ok", "d_bad", "d_name", "d_empty"))
        for d in (d_ok, d_bad, d_name, d_empty):
            os.makedirs(os.path.join(d, "sub") if d != d_empty else d)
        open(os.path.join(d_ok, "sub", "a.txt"), "wb").write(b"clean\n")
        open(os.path.join(d_bad, "sub", "a.txt"), "wb").write(b"x " + azpw.encode() + b"\n")
        open(os.path.join(d_name, "sub", "onboard.env"), "wb").write(b"clean\n")
        h, p, nf = scan_tree(d_ok, nd); red("scan of a clean directory is green", h == 0 and not p and nf == 1)
        h, p, nf = scan_tree(d_bad, nd); red("scan of a directory with the azure password is red", h > 0)
        h, p, nf = scan_tree(d_name, nd); red("scan of a directory with onboard.env is red", p.get("forbidden-member", 0) > 0)
        h, p, nf = scan_tree(d_empty, nd); red("an empty directory scans zero files (the caller exits 2)", nf == 0)
        # 6. creds refusals (MUST 3, TM-RC1212-4, -5) and the results-bucket asserts (MUST 10); a good set passes
        configure_lane(_lanes, "p")
        good = {"CLOUDFLARE_API_TOKEN": tok, "CLOUDFLARE_ACCOUNT_ID": JOB_ACCT, "AZ_MYSQL_HOST": "rc1212-mysql.mysql.database.azure.com", "AZ_MYSQL_ADMIN_USER": "rc1212admin", AZ_SECRET_KEY: azpw}
        for _h in sorted(par.SPRINT_AZURE_HOSTS):
            red("a good azure creds set passes on %s" % _h, validate_creds(dict(good, AZ_MYSQL_HOST=_h), (), True) is True)
        red("a good azure creds set passes", validate_creds(good, (), True) is True)
        live = "pf-mysql-test.mysql.database.azure.com"
        bads = {
            "live host": {"AZ_MYSQL_HOST": live},
            "live host upper case": {"AZ_MYSQL_HOST": live.upper()},
            "live host url-encoded": {"AZ_MYSQL_HOST": urllib.parse.quote(live, safe="").replace("-", "%2D")},
            "live host double url-encoded": {"AZ_MYSQL_HOST": "pf%252Dmysql%252Dtest.mysql.database.azure.com"},
            "live host base64": {"AZ_MYSQL_HOST": base64.b64encode(live.encode()).decode()},
            "live host urlsafe base64 no padding": {"AZ_MYSQL_HOST": base64.urlsafe_b64encode(live.encode()).decode().rstrip("=")},
            "live host hex": {"AZ_MYSQL_HOST": live.encode().hex()},
            "resource group in the user": {"AZ_MYSQL_ADMIN_USER": "rg-pf-mysql-test"},
            "resource group base64 in the password": {AZ_SECRET_KEY: azpw + base64.b64encode(b"rg-pf-mysql-test").decode()},
            "live name in the password": {AZ_SECRET_KEY: azpw + "pf-mysql-test"},
            "short password": {AZ_SECRET_KEY: azpw[:39]},
            "quoted password": {AZ_SECRET_KEY: '"' + azpw + '"'},
            "password with a hyphen": {AZ_SECRET_KEY: azpw[:20] + "-" + azpw[20:]},
            "password with a newline": {AZ_SECRET_KEY: azpw + "\n"},
            "host not a sprint host": {"AZ_MYSQL_HOST": "other-mysql.mysql.database.azure.com"},
            "a pf-mysql-* host that is not the live one": {"AZ_MYSQL_HOST": "pf-mysql-2.mysql.database.azure.com"},
            "a sprint host in upper case": {"AZ_MYSQL_HOST": "MR1214P-MYSQL-1.MYSQL.DATABASE.AZURE.COM"},
            "a sprint host with a trailing dot": {"AZ_MYSQL_HOST": "mr1214p-mysql-1.mysql.database.azure.com."},
            "a sprint host with a suffix": {"AZ_MYSQL_HOST": "mr1214p-mysql-1.mysql.database.azure.com.evil.com"},
            "host with a suffix": {"AZ_MYSQL_HOST": "rc1212x.mysql.database.azure.com.evil.example"},
            "host with one more character": {"AZ_MYSQL_HOST": "rc1212-mysqlx.mysql.database.azure.com"},
            "the old pattern host": {"AZ_MYSQL_HOST": "rc1212x.mysql.database.azure.com"},
            "ARM_CLIENT_SECRET": {"ARM_CLIENT_SECRET": "x"},
            "AZURE_TENANT_ID": {"AZURE_TENANT_ID": "x"},
            "arm key lower case": {"arm_subscription_id": "x"},
            "az login material in a value": {"PSCALE_ORG": "login.microsoftonline.com/common"},
            "service principal json": {"PSCALE_ORG": '{"clientSecret": "x"}'},
            "az login material under an allowed key": {"CLOUDFLARE_API_TOKEN": tok + " management.azure.com"},
            "service principal json under an allowed key": {"AZ_MYSQL_ADMIN_USER": "rc1212admin", "CLOUDFLARE_API_TOKEN": '{"clientSecret": "x"}'},
            "a key outside the allow list": {"MYSQL_PASSWORD": "x"},
        }
        for label, extra in bads.items():
            kv = dict(good); kv.update(extra)
            raises("creds: " + label, lambda kv=kv: validate_creds(kv, (), True))
        raises("creds: azure keys on a kind that is not azure", lambda: validate_creds(good, (), False))
        raises("creds: the azure admin password equals a broker-held secret", lambda: validate_creds(good, (azpw,), True))
        gg = {"g1": {"name": "Hyperdrive PlanetScale Setup", "scopes": [ACCT_SCOPE]}, "g2": {"name": "Workers Scripts Write", "scopes": [ACCT_SCOPE]}}
        al = {"Hyperdrive PlanetScale Setup", "Workers Scripts Write"}
        cfgs = lambda gid: {"policies": [{"effect": "allow", "resources": {ACCT_KEY: "*"}, "permission_groups": [{"id": gid}]}]}
        red("planetscale setup passes for a non-azure kind (the control for the next line)", check_scopes(cfgs("g1"), gg, al, False) > 0)
        raises("scopes: hyperdrive planetscale setup on an azure kind", lambda: check_scopes(cfgs("g1"), gg, al, True))
        red("a plain scope passes on an azure kind", check_scopes(cfgs("g2"), gg, al, True) > 0)
        # results-bucket asserts (MUST 8): the results account is in no lane
        raises("results: the results account equals the job account", lambda: (globals().__setitem__("RESULTS_ACCT", JOB_ACCT), assert_split())[1])
        configure_lane(_lanes, "p")
        _o2 = synthetic_lanes_obj(os.path.join(tmp, "run2"))   # a second lane account: the results account may not be ANY lane's account, not only this lane's
        _o2["accounts"]["4" * 32] = {"token_shape": "account", "zone_id": None}
        _o2["lanes"]["x"] = {"account": "4" * 32, "prefix": "mr1214x-", "max_boxes": 4, "parallel": 1, "zone": False}
        _o2["results"]["buckets"]["x"] = "mr1214x-results"
        _l2 = par.parse_lanes(_o2)
        try:
            globals()["LANES"] = _l2; globals()["RESULTS_ACCT"] = "4" * 32
            raises("results: the results account is the account of ANOTHER lane", assert_split)
        finally:
            configure_lane(_lanes, "p")
        for _bad in ("mr1214w-results", "mr1214p-results2", "rc1212-box-results"):
            try:
                globals()["RESULTS_BUCKET"] = _bad
                raises("results: the bucket %s is not this lane's own" % _bad, assert_split)
            finally:
                configure_lane(_lanes, "p")
        red("results: the lane's own bucket passes (the control for the three above)", assert_split() is True)
        raises("results: _sign with the accounts equal", lambda: (globals().__setitem__("RESULTS_ACCT", JOB_ACCT), _sign("GET", "/" + RESULTS_BUCKET, {"prefix": "box/mr1214p-b01/"}, "https://x.r2.cloudflarestorage.com", "k", "s"))[1])
        configure_lane(_lanes, "p")
        raises("results: a declared user on the results account is refused at parse", lambda: par.parse_lanes(dict(synthetic_lanes_obj(os.path.join(tmp, "run")), declared={"l": {"account": SYN_LEAD["res"], "prefix": "mr1214l-", "parallel": 1, "owner": "#2549"}})))
        configure_lane(_lanes, "p")
        ep = "https://%s.r2.cloudflarestorage.com" % RESULTS_ACCT
        red("results: the right endpoint and bucket pass", check_results_target(ep, RESULTS_BUCKET) is True)
        raises("results: the endpoint is the job account", lambda: check_results_target("https://%s.r2.cloudflarestorage.com" % JOB_ACCT, RESULTS_BUCKET))
        raises("results: the wrong bucket", lambda: check_results_target(ep, "mr1214w-results"))
        raises("results: the old bucket name", lambda: check_results_target(ep, "rc1212-box-results"))
        raises("results: http", lambda: check_results_target(ep.replace("https", "http"), RESULTS_BUCKET))
        raises("results: _sign outside the bucket", lambda: _sign("GET", "/other-bucket/x", {}, ep, "k", "s"))
        raises("results: _sign of a list outside box/<lane prefix>", lambda: _sign("GET", "/" + RESULTS_BUCKET, {"prefix": "box/mr1214w-"}, ep, "k", "s"))
        raises("results: _sign of a key outside box/<lane prefix>", lambda: _sign("GET", "/" + RESULTS_BUCKET + "/box/mr1214w-b01/x", {}, ep, "k", "s"))
        red("results: _sign of this lane's own key passes", _sign("GET", "/" + RESULTS_BUCKET + "/box/mr1214p-b01/x", {}, ep, "k", "s").startswith(ep))
        pol_r = {"policies": [{"effect": "allow", "resources": {"com.cloudflare.api.account.%s" % RESULTS_ACCT: "*"}, "permission_groups": [{"id": "g2"}]}]}
        raises("results: a policy names the results account", lambda: check_scopes(pol_r, gg, al, False))
        now = 1.8e9
        mr = {"expires_on": iso(now + 3600), "policies": pol_r["policies"]}
        raises("results: a minted token reads back naming the results account", lambda: check_minted(mr, gg, now, pol_r["policies"]))
        mg = {"expires_on": iso(now + 3600), "policies": cfgs("g2")["policies"]}
        red("results: the same read-back on the job account passes", check_minted(mg, gg, now, cfgs("g2")["policies"]) is None)
        _bv = {"names": {"scripts": {"resident"}}, "ids": {}}
        _sc1 = par.Scope(PREFIX, "mr1214p-b01", ())
        raises("results: delete_obj never deletes the results bucket", lambda: delete_obj("t", "r2", RESULTS_BUCKET, RESULTS_BUCKET, _sc1, _bv))
        raises("delete: delete_obj with no scope", lambda: delete_obj("t", "scripts", "mr1214p-b01-x", None, None, _bv))
        raises("delete: delete_obj with no baseline", lambda: delete_obj("t", "scripts", "mr1214p-b01-x", None, _sc1, None))
        raises("delete: delete_obj with an empty baseline", lambda: delete_obj("t", "scripts", "mr1214p-b01-x", None, _sc1, {"names": {}, "ids": {}}))
        raises("delete: an owned name that is in the baseline", lambda: par.check_delete(_sc1, {"names": {"scripts": {"mr1214p-b01-x"}}, "ids": {}}, "scripts", "mr1214p-b01-x"))
        lead_tmp = os.path.join(tmp, "lead"); os.makedirs(os.path.join(lead_tmp, "lane-p"))
        LEAD_DIR = lead_tmp
        # the zone: lane p has one, lane w has none (MUST 9)
        zone_pol = {"policies": [{"effect": "allow", "resources": {"com.cloudflare.api.account.zone.%s" % ZONE_ID: "*"}, "permission_groups": [{"id": "g3"}]}]}
        gz = {"g3": {"name": "Zone Read", "scopes": [ZONE_SCOPE]}}
        red("lane p: a zone group on its zone passes", check_scopes(zone_pol, gz, {"Zone Read"}, False) > 0)
        configure_lane(_lanes, "w")
        raises("lane w: a zone group", lambda: check_scopes({"policies": [{"effect": "allow", "resources": {"com.cloudflare.api.account.zone.%s" % SYN_LEAD["zone"]: "*"}, "permission_groups": [{"id": "g3"}]}]}, gz, {"Zone Read"}, False))
        raises("lane w: WFP_SAAS_ZONE_ID in the creds", lambda: validate_creds({"CLOUDFLARE_API_TOKEN": tok, "CLOUDFLARE_ACCOUNT_ID": JOB_ACCT, "WFP_SAAS_ZONE_ID": SYN_LEAD["zone"]}, (), False))
        configure_lane(_lanes, "p")
        LEAD_DIR = lead_tmp
        # 7. the Hyperdrive guard (MUST 6) goes red on the live server's host and on an unreadable host or list
        def hd(host):
            o = {"id": "a" * 32, "name": "x"}
            if host is not None:
                o["origin"] = {"host": host}
            return {"hyperdrive": parse_list("hyperdrive", 200, {"success": True, "result": [o], "result_info": {}})}
        red("hyperdrive guard: the live server host", hyperdrive_guard(hd(live))["bad"] == ["a" * 8])
        red("hyperdrive guard: the live server host, encoded", hyperdrive_guard(hd(base64.b64encode(live.encode()).decode()))["bad"] == ["a" * 8])
        red("hyperdrive guard: no host reads bad", hyperdrive_guard(hd(None))["bad"] == ["a" * 8])
        red("hyperdrive guard: a sprint host is clean", hyperdrive_guard(hd("rc1212-mysql.mysql.database.azure.com")) == {"bad": [], "unreadable": False})
        red("hyperdrive guard: an unreadable list is unreadable", hyperdrive_guard({"hyperdrive": parse_list("hyperdrive", 500, {})})["unreadable"] is True)
        # 8. R2 ernst (2026-12-13). Literal samples; none is taken from the constant it tests.
        # MUST 5: the ONE hold-or-release decision, driven by every kind of hit, and by a clean set (green); and the required list of the scan control
        def decide(boxlog, members):
            f_, h_, p_ = release(boxlog, members)
            return release_decision(f_, h_, p_)
        for label, boxlog, members in (("a value in a member", None, {"a.txt": b"x " + tok.encode() + b" y\n"}),
                                       ("a value in box.log", b"x " + azpw.encode() + b"\n", {"a.txt": b"clean\n"}),
                                       ("a pattern family", None, {"a.txt": b'{"db_password": "x"}\n'}),
                                       ("a site password in env style", None, {"a.txt": b"MYSQL_PWD=abc\n"}),
                                       ("a forbidden member name", None, {"x/onboard.env": b"clean\n"}),
                                       ("an unsafe member name", None, {"../ok.txt": b"clean\n"})):
            red("decision holds: " + label, decide(boxlog, members)[0] == "hold")
        red("decision holds: an unreadable archive", release_decision(*release_raw(b"log is clean\n", b"not an archive"))[0] == "hold")
        v_ = decide(b"all ok\n", {"rows.txt": b"row 1 status 200\n"})
        red("decision releases a clean set (green)", v_[0] == "release" and {f[0] for f in v_[1]} == {"box.log", "results/rows.txt"})
        red("decision holds a malformed result", release_decision([], "x", {})[0] == "hold" and release_decision([], 0, None)[0] == "hold" and release_decision(None, 0, {})[0] == "hold")
        req = required_secrets([tok], [pid], azpw)
        red("the azure password is a required value", azpw in req and tok in req and pid in req)
        red("with no azure kind the password is not required", azpw not in required_secrets([tok], [pid], None))
        so_ = sys.stdout; sys.stdout = io.StringIO()
        try:
            red("control_ok passes with the full required list", control_ok(sec, nd, ids, required=req))
            red("control_ok fails on a required value that is not a needle", not control_ok(sec, nd, ids, required=req + ["Zz-not-a-needle-0123456789abcdef"]))
        finally:
            sys.stdout = so_
        # MUST 4: a file the --scan directory walk cannot read into is a hit (unscannable), one control per kind, and a plain tgz of text is clean
        import gzip as _gz
        bio2 = io.BytesIO()
        with tarfile.open(fileobj=bio2, mode="w:gz") as tw:   # a tgz that holds a gzip member
            inner = _gz.compress(b"x " + azpw.encode()); ti = tarfile.TarInfo("inner.gz"); ti.size = len(inner); tw.addfile(ti, io.BytesIO(inner))
        bio3 = io.BytesIO()
        with tarfile.open(fileobj=bio3, mode="w") as tw:   # the value is in member 2003, past the cap of 2000
            for i_ in range(2004):
                dd_ = (b"x " + azpw.encode() + b"\n") if i_ == 2003 else b"clean\n"
                ti = tarfile.TarInfo("m%d.txt" % i_); ti.size = len(dd_); tw.addfile(ti, io.BytesIO(dd_))
        bio4 = io.BytesIO()
        with tarfile.open(fileobj=bio4, mode="w:gz") as tw:
            ti = tarfile.TarInfo("a.txt"); ti.size = 6; tw.addfile(ti, io.BytesIO(b"clean\n"))
        cases_ = {"gz": _gz.compress(b"x " + azpw.encode()), "zip": b"PK\x03\x04" + b"0" * 30, "utf16": (b"x " + azpw.encode()).decode().encode("utf-16"),
                  "utf32": b"x ok".decode().encode("utf-32"), "nul text": b"abc\x00def clean\n", "xz": b"\xfd7zXZ\x00" + b"0" * 20, "tgz with a gzip member": bio2.getvalue(),
                  "tar with a member past the cap": bio3.getvalue()}
        for label, data_ in cases_.items():
            dd_ = os.path.join(tmp, "unsc_" + label.replace(" ", "_")); os.makedirs(dd_)
            open(os.path.join(dd_, "f.bin"), "wb").write(data_)
            h_, p_, n_ = scan_tree(dd_, nd)
            red("scan_tree: %s is unscannable, a hit" % label, p_.get("unscannable", 0) > 0)
        dd_ = os.path.join(tmp, "unsc_clean"); os.makedirs(dd_)
        open(os.path.join(dd_, "f.tgz"), "wb").write(bio4.getvalue()); open(os.path.join(dd_, "t.txt"), "wb").write(b"clean text\n")
        h_, p_, n_ = scan_tree(dd_, nd)
        red("scan_tree: a plain tgz of text and a text file are clean (green)", h_ == 0 and not p_ and n_ == 2)
        # R3 ernst 4: lz4 and 7z magic, and base64 text of a compressed stream, are unscannable (literal samples, not derived from the magic table); hash and plain base64 text are clean
        import base64 as _b64
        for label, data_ in (("lz4 frame", b"\x04\x22\x4d\x18" + b"0" * 30), ("7z", b"7z\xbc\xaf\x27\x1c" + b"0" * 30), ("base64 of gzip", _b64.b64encode(_gz.compress(b"x " + azpw.encode()))),
                             ("base64 of gzip, url-safe", _b64.urlsafe_b64encode(_gz.compress(b"x " + azpw.encode() * 3))), ("base64 of zip", _b64.b64encode(b"PK\x03\x04" + b"0" * 40) + b"\n"),
                             ("base64 of lz4", b"head\n" + _b64.b64encode(b"\x04\x22\x4d\x18" + b"0" * 40)), ("base64 of 7z", _b64.b64encode(b"7z\xbc\xaf\x27\x1c" + b"0" * 40)),
                             ("base64 of gzip glued to a prefix", b"HOST_" + _b64.b64encode(_gz.compress(b"x " + azpw.encode()))), ("base64 of gzip after text lines", b"a\nb\n" + _b64.b64encode(_gz.compress(b"x " + azpw.encode())))):
            dd_ = os.path.join(tmp, "unsc3_" + label.replace(" ", "_").replace(",", "")); os.makedirs(dd_)
            open(os.path.join(dd_, "f.txt"), "wb").write(data_)
            h_, p_, n_ = scan_tree(dd_, nd)
            red("scan_tree: %s is unscannable, a hit" % label, p_.get("unscannable", 0) > 0)
        dd_ = os.path.join(tmp, "unsc3_clean"); os.makedirs(dd_)
        open(os.path.join(dd_, "f.txt"), "wb").write(b"sha256 " + b"ab12cd34" * 8 + b"\n" + _b64.b64encode(b"just some clean text, no stream at all, 0123456789") + b"\n")
        h_, p_, n_ = scan_tree(dd_, nd)
        red("scan_tree: a hash line and plain base64 text are clean (green)", h_ == 0 and not p_)

        # R3 ernst 3: the new families, literal forms
        for lit in (b"define('DB_PASSWORD', 'x');", b'define("WP_PASSWORD","x")', b"mysql --password x", b"mysqldump -u u --password x db"):
            _, h_, p_ = release(None, {"a.txt": b"x " + lit + b" y\n"})
            red("password form %s" % lit.decode(), bool(p_) and h_ == 0)
        for lit in (b"define('DB_NAME', 'x');", b"define('DB_PASSWORD', '');", b"mysql --password\nz", b"mysql --port 3306 -h x"):
            _, h_, p_ = release(None, {"a.txt": b"x " + lit + b" y\n"})
            red("near miss %s is clean" % lit.decode(), not p_ and h_ == 0)
        # MUST 2: one lock per lane, under the pinned run root; another lane's lock is its own
        rr_ = os.path.join(tmp, "run")
        fd1 = par.lane_lock(rr_, JOB_ACCT, "mr1214p-")
        raises("lock: a second holder of the same lane", lambda: par.lane_lock(rr_, JOB_ACCT, "mr1214p-"))
        fd1b = par.lane_lock(rr_, JOB_ACCT, "mr1214w-")
        red("lock: another lane is not blocked", fd1b is not None)
        red("lock: the other lane's lock is seen as held", par.other_locks_held(rr_, JOB_ACCT, "mr1214p-") == ["%s-mr1214w-lock" % JOB_ACCT[:8]])
        raises("lock: there is no path parameter (one lock file per lane)", lambda: par.lane_lock(rr_, JOB_ACCT, "mr1214p-", path=os.path.join(tmp, "elsewhere", "x")), exc=TypeError)
        rl_ = os.path.join(tmp, "run-linked"); os.makedirs(rl_); os.makedirs(os.path.join(tmp, "elsewhere-locks")); os.symlink(os.path.join(tmp, "elsewhere-locks"), os.path.join(rl_, "locks"))
        raises("lock: a locks dir that is a link out of the run root", lambda: par.lane_lock(rl_, JOB_ACCT, "mr1214p-"))
        os.close(fd1); os.close(fd1b)
        fd2 = par.lane_lock(rr_, JOB_ACCT, "mr1214p-"); os.close(fd2)
        red("lock: freed with the fd", True)
        # MUST 3, 5, 6: the names, and what a delete may reach
        red("owned: the stem's six shapes", all(par.owned("mr1214p-b07", n) for n in ("mr1214p-b07", "mr1214p-b07-x", "site-mr1214p-b07-a", "wp-mr1214p-b07", "wp-wfp-mr1214p-b07", "wp-wfp-probe-mr1214p-b07", "pf-sa-mr1214p-b07-m")))
        red("owned: a sibling box, another lane, a longer run id and a resident are not", not any(par.owned("mr1214p-b07", n) for n in ("mr1214p-b08", "mr1214w-b07", "mr1214p-b070", "postern", "wp-dispatch", "pf-purge-budget")))
        base_ = {"names": {"scripts": {"resident"}}, "ids": {"kv": {"a" * 32}}}
        sc_ = scope_for("mr1214p-b07")
        raises("delete: a resident Worker", lambda: par.check_delete(sc_, base_, "scripts", "resident"))
        raises("delete: a sibling box", lambda: par.check_delete(sc_, base_, "scripts", "mr1214p-b08"))
        raises("delete: pf-purge-budget", lambda: par.check_delete(sc_, base_, "scripts", "pf-purge-budget"))
        raises("delete: a zone", lambda: par.check_delete(sc_, base_, "zones", "mr1214p-b07"))
        red("delete: an owned Worker passes", par.check_delete(sc_, base_, "scripts", "mr1214p-b07-w") is None)
        red("owned: the hyphenless shapes the job gives, and not a longer run id", par.owned("mr1214p-b07", "mr1214pb07a") and par.owned("mr1214p-b07", "wp-mr1214pb07a-x") and not par.owned("mr1214p-b07", "mr1214pb070") and not par.owned("mr1214p-b07", "wp-mr1214pb070"))
        hd_id = "h" * 32
        raises("delete: an id whose name read by id now is another name", lambda: par.check_delete(sc_, base_, "hyperdrive", "wp-wfp-mr1214p-b07-hd", hd_id, read_name=lambda k, i: "other"))
        red("delete: an id whose name read by id is the name passes", par.check_delete(sc_, base_, "hyperdrive", "wp-wfp-mr1214p-b07-hd", hd_id, read_name=lambda k, i: "wp-wfp-mr1214p-b07-hd") is None)
        raises("delete: a results bucket", lambda: par.check_delete(sc_, base_, "r2", "mr1214p-b07-results", results_buckets=("mr1214p-b07-results",)))
        raises("delete: the broker's own token", lambda: par.check_delete(sc_, base_, "tokens", "mr1214p-b07-cf", "t" * 32, own_ids={"t" * 32}))   # gitleaks:allow (a fake test value)
        raises("delete: a token when the broker's own ids are not known", lambda: par.check_delete(sc_, base_, "tokens", "mr1214p-b07-cf", "t" * 32, own_ids=()))   # gitleaks:allow (a fake test value)
        # MUST 7: the halt file stops every lane of the account
        par.write_halt(rr_, JOB_ACCT, "selftest halt")
        raises("halt: a mint after the account's halt file", lambda: par.check_not_halted(rr_, JOB_ACCT))
        os.unlink(par.halt_path(rr_, JOB_ACCT))
        red("halt: no file, no halt", par.read_halt(rr_, JOB_ACCT) is None)
        # SHOULD 8: the wider password families
        for lit in (b"MYSQL_PASSWORD=x", b"MYSQL_PWD=x", b"AZ_PW=x", b"DB_PASSWORD='x'", b"--password=x", b"{ password: 'x' }", b"{'password': 'x'}", b'\\"password\\": \\"x\\"',
                    b'"password": 123', b"mysql+pymysql://u:p@h", b"mysql -h h -pS3cret"):
            _, h_, p_ = release(None, {"a.txt": b"x " + lit + b" y\n"})
            red("password form %s" % lit.decode(), bool(p_) and h_ == 0)
        # SHOULD 12: live_server_ref, one decoder at a time (direct calls on literal encodings); azure-admin.env; a binary member
        for label, enc in (("plain", "rg-pf-mysql-test"), ("percent-encoded", "%70f-mysql-test"), ("percent-encoded dashes", "pf%2Dmysql%2Dtest"), ("hex", "70662d6d7973716c2d74657374"),
                           ("base64", "cGYtbXlzcWwtdGVzdA=="), ("base64 url-safe, no padding", "cGYtbXlzcWwtdGVzdA")):
            red("live_server_ref sees the %s name" % label, live_server_ref(enc))
        red("live_server_ref leaves a sprint name alone", not live_server_ref("rc1212-mysql.mysql.database.azure.com"))
        az_ok = "AZ_MYSQL_HOST=rc1212-mysql.mysql.database.azure.com\nAZ_MYSQL_ADMIN_USER=rc1212admin\n%s=%s\n" % (AZ_SECRET_KEY, azpw)
        _h12, _azf = "rc1212-mysql.mysql.database.azure.com", os.path.join(lead_tmp, "lane-p", "azure-admin-rc1212-mysql.env")
        open(_azf, "w").write(az_ok)
        red("azure-admin-<server>.env: a good file loads", load_azure_admin(_h12)[AZ_SECRET_KEY] == azpw)
        raises("azure-admin-<server>.env: a host that is not in the set has no file name", lambda: load_azure_admin("pf-mysql-test.mysql.database.azure.com"))
        open(_azf, "w").write(az_ok.replace("rc1212-mysql", "rc1212-pf-mysql-test"))
        raises("azure-admin-<server>.env: the live server name inside an otherwise valid host", lambda: load_azure_admin(_h12))
        _cak = check_azure_keys   # isolate the live-name check: the key rules below it would refuse this file too, which hides a removed check
        try:
            globals()["check_azure_keys"] = lambda kv, host=None: None
            raises("azure-admin-<server>.env: the live server name is refused by its own check", lambda: load_azure_admin(_h12))
        finally:
            globals()["check_azure_keys"] = _cak
        open(_azf, "w").write(az_ok.replace(azpw, '"' + azpw + '"'))
        raises("azure-admin-<server>.env: a quoted password", lambda: load_azure_admin(_h12))
        files, h_, p_ = release(None, {"bin.dat": b"ab\x00cd", "gz.dat": b"\x1f\x8b\x08data", "ok.txt": b"clean\n"})
        red("a binary or compressed member is held back, not released", {f[0] for f in files} == {"results/ok.txt"} and h_ == 0)
        # SHOULD 13: a job text that names the live server
        red("job text naming the live server is refused", job_body_refusal(b"mysql -h pf-mysql-test.mysql.database.azure.com -u x") is not None)
        red("job text naming it encoded is refused", job_body_refusal(b"HOST=pf%2Dmysql%2Dtest") is not None)
        red("job text for the sprint server is not refused", job_body_refusal(b"mysql -h rc1212-mysql.mysql.database.azure.com -u x") is None)
        red("the selftest made no network call", not netcalls)
    finally:
        globals().update(saved)
        shutil.rmtree(tmp, ignore_errors=True)
    say("SELFTEST %s: %d controls, %d did not go red" % ("OK" if not fails else "FAILED", n[0], len(fails)))
    return (not fails), fails


def _box_thread(attempt, stem, kind, kinds, exclusive):
    """The thread of one box: its LIVE state is its own; an error here halts the account (MUST 7), not just this box."""
    LIVE.bind(stem)
    try:
        run_job(attempt, stem, kind, kinds)
    except Exception as ex:
        log(stem, "job error", attempt, type(ex).__name__)
        halt_all("job error %s in %s" % (type(ex).__name__, stem))
        seat_note(attempt, "broker error; ask the lead")
    finally:
        try:
            if exclusive:
                par.exclusive_end(RUN_ROOT, JOB_ACCT, PREFIX)
        finally:
            LIVE.unbind()


def main(argv=None):
    a = list(sys.argv[1:] if argv is None else argv)
    opts = {}
    while a:
        k = a.pop(0)
        if k not in ("--lanes", "--lane", "--receipt") or not a:
            print("usage: broker.py --lanes PATH --lane LETTER --receipt PATH | --scan P | --selftest"); return 2
        opts[k] = a.pop(0)
    if set(opts) != {"--lanes", "--lane", "--receipt"}:
        print("usage: broker.py --lanes PATH --lane LETTER --receipt PATH | --scan P | --selftest"); return 2
    for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(s, _sig)
    ok_, bad_ = selftest(quiet=True)   # MUST 11: every planted control goes red (and a clean set green) before the first real box
    if not ok_:
        print("SELFTEST FAILED: a planted control did not go red:", json.dumps(bad_)); return 2
    try:
        lanes, RECEIPT["lanes_bytes"] = par.read_lanes(opts["--lanes"])   # one read: the receipt hashes the bytes that were parsed (MUST 21)
        configure_lane(lanes, opts["--lane"])
        os.makedirs(os.path.join(S, "broker"), mode=0o700, exist_ok=True)
        log("broker v5 start, lane", JOB, PREFIX, "account", JOB_ACCT[:8], "deadline", time.strftime("%H:%M:%SZ", time.gmtime(DEADLINE)), "max boxes", MAX_BOXES, "parallel", PARALLEL)
        log("selftest ok: every planted control went red, the clean set went green")
        acquire_lock()   # MUST 2: one process per lane; nothing is read or minted before this
        RECEIPT["data"] = load_receipt(opts["--receipt"])   # MUST 21: no receipt, no start
    except Refused as ex:
        log("start refused:", ex); return 2
    try:
        kinds = preflight()
    except Refused as ex:
        log("preflight refused:", ex); return 2
    log("job account", JOB_ACCT[:8], "results account", RESULTS_ACCT[:8], "results bucket", RESULTS_BUCKET)
    sec, ids = secrets()
    if not control_ok(sec, needles(sec, ids), ids):
        log("scan control failed at start: refusing to run"); return 2
    done, deferred, n = set(), set(), len(os.listdir(os.path.join(S, "state", "runs"))) if os.path.isdir(os.path.join(S, "state", "runs")) else 0   # boxes used survive a restart
    log("boxes used so far", n)
    running = {}   # stem -> (thread, kind, serial, exclusive)
    why = "deadline"
    try:
        while time.time() < DEADLINE:
            for st_ in [s_ for s_, v_ in running.items() if not v_[0].is_alive()]:
                running.pop(st_)
            if SIGNAL["n"]:
                why = "interrupted: signal %d" % SIGNAL["n"]; break
            if HALT["why"]:
                why = "HALT: " + HALT["why"]; break
            r = seat('ls -1 "$1/queue" 2>/dev/null', SEAT_DIR)
            if r.returncode != 0:
                log("queue ls rc", r.returncode)
            names = r.stdout.decode(errors="replace").split()
            if "STOP" in names:
                why = "STOP"; break
            ready = sorted(x[:-6] for x in names if x.endswith(".ready"))
            if n >= MAX_BOXES and not running:
                why = "box limit"; break
            for a_ in ready:
                if SIGNAL["n"] or HALT["why"]:   # no box starts after a signal or a halt; the next turn of the loop ends the broker
                    break
                if a_ in done or n >= MAX_BOXES or len(running) >= PARALLEL:
                    continue
                if not NAME.fullmatch(a_) or a_ + ".sh" not in names:
                    done.add(a_); log("skip bad name or no .sh"); continue
                try:
                    kinds = load_kinds_checked()   # MUST 21: a kinds.json changed after the preflight halts the lane
                    validate_kinds_static(kinds)
                except Refused as ex:
                    log("kinds.json refused:", ex); halt_all("kinds.json invalid or changed after the preflight: %s" % ex); break
                verdict = gate(a_, load_json("assign.json", {}), kinds, load_json("mode.json"), os.path.exists(lead("HANDOVER")))
                if verdict[0] == "defer":
                    if a_ not in deferred:
                        deferred.add(a_); log("deferred", a_, ":", verdict[1])
                    continue
                if verdict[0] == "refuse":
                    done.add(a_); log("refused", a_, ":", verdict[1]); seat_note(a_, "broker: job not run (kind not defined by the lead); ask the lead"); continue
                cfg = kinds[verdict[1]]
                serial, excl = is_serial_kind(verdict[1], cfg), cfg.get("exclusive") is True
                if (serial and any(v_[2] for v_ in running.values())) or (excl and running) or any(v_[3] for v_ in running.values()):
                    if a_ not in deferred:
                        deferred.add(a_); log("deferred", a_, ": a serial or exclusive row needs the lane to itself")
                    continue
                try:
                    stem = par.stem_for(RECEIPT["inner"], a_, PREFIX)   # the plan's box for this job; read BEFORE the c1 marker, so no refusal here leaves a marker (ernst #2559 finding 9 a)
                except Refused as ex:
                    done.add(a_); log("refused", a_, ":", ex); seat_note(a_, "broker: job not run: %s" % ex); continue
                if stem is None:
                    done.add(a_); log("skip", a_, ": a job of another lane"); continue
                if excl:
                    try:
                        check_exclusive_idle(cfg, time.time())   # MUST 9 (finding 9 c): #2549 holds no lane lock; the lead records it idle
                        par.exclusive_begin(RUN_ROOT, JOB_ACCT, PREFIX)   # MUST 9: refused while any other lane lock or c1 marker is held
                    except Refused as ex:
                        done.add(a_); log("refused", a_, ":", ex); seat_note(a_, "broker: exclusive row not run: %s; ask the lead" % ex); continue
                done.add(a_)
                n += 1
                try:
                    stem = par.claim_stem(os.path.join(S, "state"), PREFIX, stem)   # an exclusive create under the lane lock; single-use (MUST 3)
                except Refused as ex:
                    if excl:
                        par.exclusive_end(RUN_ROOT, JOB_ACCT, PREFIX)   # finding 9 a: a refusal after the marker removes it
                    log("run id refused:", ex); halt_all("run id refused: %s" % ex); break
                th = threading.Thread(target=_box_thread, args=(a_, stem, verdict[1], kinds, excl), name=stem, daemon=False)
                running[stem] = (th, verdict[1], serial, excl)
                th.start()
            WAIT(30)
    except KeyboardInterrupt as ex:
        why = "interrupted: %s" % ex
    finally:
        for s_ in SIGS:  # a second signal can not abort the cleanup
            signal.signal(s_, signal.SIG_IGN)
        if why.startswith("HALT") or why.startswith("interrupted"):
            try:
                halt_all("broker end: " + why, account=False)   # the signal path, or another lane's halt: tokens, then boxes, for ALL live boxes of this lane
            except Exception as ex:
                log("HALT FAILED:", type(ex).__name__)
        for stem_, v_ in list(running.items()):
            v_[0].join(timeout=JOB_CAP_S + 6000)
        try:
            for d in LIVE.all():
                if d.get("run") or d.get("tokens"):
                    with LIVE.using(d):
                        destroy_live(why)
        except Exception as ex:
            log("DESTROY_LIVE FAILED:", type(ex).__name__)
        log("broker end:", why)
        if log_fail_note():   # R1 lead 7: a log write that failed is reported at the end, not lost
            print(log_fail_note(), flush=True)
        try:
            lv = vultr_leftovers()   # no box of the lane is live now: the lane-wide read
            log("vultr %s* leftovers" % PREFIX, json.dumps(lv))
            if any(lv[k] for k in lv):
                log("VULTR %s* LEFTOVERS OR UNREADABLE AT BROKER END: the lead destroys them by hand" % PREFIX)
        except Exception as ex:
            log("VULTR LEFTOVER READ FAILED:", type(ex).__name__)
        try:
            rep = diff_and_sweep()   # lane-wide: allowed only because no box of the lane is live (MUST 3)
            log("account diff at broker end", json.dumps(rep))
            if not rep["clean"]:
                log("ACCOUNT NOT BACK TO BASELINE at broker end: the lead reconciles by hand")
        except Exception as ex:
            log("ACCOUNT DIFF FAILED at broker end:", type(ex).__name__)
    return 0



def scan_cli(argv):
    """--scan P --lanes PATH --lane LETTER --receipt PATH: the lane and the receipt are needed to know which server files the scan must find (ernst #2665 MUST 1). Exit 2 on a refusal."""
    opts, a = {}, list(argv)
    while a:
        k = a.pop(0)
        if k not in ("--scan", "--lanes", "--lane", "--receipt") or not a or k in opts:
            print(SCAN_USAGE); return 2
        opts[k] = a.pop(0)
    if set(opts) != {"--scan", "--lanes", "--lane", "--receipt"}:
        print(SCAN_USAGE); return 2
    try:
        lanes, RECEIPT["lanes_bytes"] = par.read_lanes(opts["--lanes"])
        configure_lane(lanes, opts["--lane"])
        RECEIPT["data"] = load_receipt(opts["--receipt"])
        check_receipt(RECEIPT["data"])
        return scan_main(opts["--scan"])
    except Refused as ex:
        print("scan refused:", ex, ": could not measure"); return 2


SCAN_USAGE = "usage: broker.py --scan P --lanes PATH --lane LETTER --receipt PATH"


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--selftest":
        ok_, bad_ = selftest()
        sys.exit(0 if ok_ else 1)
    if "--scan" in sys.argv[1:]:
        sys.exit(scan_cli(sys.argv[1:]))
    sys.exit(main())

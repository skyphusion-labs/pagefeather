#!/usr/bin/env python3
"""The outside world of COLLECT (#2762): the run store on R2, Azure firewall rules through OIDC, and the raw calls of teardown.Teardown over the broker library.

  RoundStore(r2, key)        load / save / release_lock over `run/` with the record.py rules (HMAC, check_advance, replay)
  ArmClient(token, sub)      get, delete and list firewall rules of the five fixed sprint servers (ARM; the resource group is `rg-<server>`)
  oidc_arm_token(env, tenant, client)   the OIDC exchange with curl-grade urllib, no third-party action in the job that holds cloud secrets (MUST 7)
  BrokerOps(broker, ...)     ops.td for Teardown plus box_status and fetch_scan; the broker module is passed in so a test passes a fake

Policy lives in teardown.py. Nothing here decides what may be deleted, and nothing prints an answer body or a url. Stdlib only.
"""
import json
import os
import re
import shutil
import sys
import tarfile
import tempfile
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import collect as CO  # noqa: E402
import cstate as CS  # noqa: E402
import kinds as K  # noqa: E402
import record as REC  # noqa: E402
from kinds import Refused  # noqa: E402

ARM_API = "2023-12-30"
ARM_HOST = "https://management.azure.com"
MEMBERS = ("conditions.txt", "job.log")        # the only members read from out.tgz, after the scan released the outputs
MEMBER_MAX = 2 * 1024 * 1024
PER_PAGE, MAX_PAGES = 50, 40


class RoundStore:
    def __init__(self, r2, key):
        self.r2, self.key = r2, key

    def _read(self, key):
        c, b = self.r2.get(key)
        return b if c == 200 else None

    def _read_cstate(self, key):
        """Only a 404 means there is no state yet. Any other status (a 500, a 403) is an UNREADABLE state: taken as empty, the next save would write over the real one (ernst #2778 finding 4)."""
        c, b = self.r2.get(key)
        if c == 200:
            return b
        if c == 404:
            return None
        raise CO.RecordBad("CSTATE_UNREADABLE")

    def load(self):
        """Load the verified open round, or the verified closed round that still owns the lock.
        Verify every history chain under run/ before selecting a round."""
        ids = sorted({m.group(1) for k in self.list_keys(REC.RECORD_PREFIX) for m in [re.fullmatch(r"run/(run[0-9a-f]{12})/h/[^/]+", k)] if m})
        opened = []
        closed = {}
        for rid in ids:
            try:
                rec = REC.read_record(self, self.key, rid)
            except Refused as e:
                raise CO.RecordBad(e.code)
            if rec is not None:
                if rec["state"] == "open":
                    opened.append(rec)
                else:
                    closed[rid.encode("ascii")] = rec
        if len(opened) > 1:
            raise CO.RecordBad("MULTI_OPEN")
        if not opened:
            if closed:
                try:
                    status, owner = self.get(REC.LOCK_KEY)
                except Exception:
                    raise CO.RecordBad("LOCK_UNREADABLE") from None
                if status == 200 and owner in closed:
                    return closed[owner], None
                if status not in (200, 404):
                    raise CO.RecordBad("LOCK_UNREADABLE")
            return None
        rec = opened[0]
        raw = self._read_cstate(CS.key_for(rec["run_id"]))
        try:
            cs = CS.open_signed(raw, self.key, rec["run_id"]) if raw else CS.empty(rec["run_id"], "")
        except Refused as e:
            raise CO.RecordBad(e.code)
        return rec, cs

    def save(self, rec, cs):
        """The collect state first (an overwrite, repeatable), then the record: ONE exclusive create of the next history object (record.write_record). A crash between the two leaves
        the state ahead of the record, and the next pass keeps every end the state holds (collect._one reads no box that has one); the other order would lose the ends of boxes already torn down."""
        try:
            prev = REC.read_record(self, self.key, rec["run_id"])
            if prev is None:   # COLLECT never makes the first record: refuse BEFORE the state write (ernst #2778 note 7)
                raise CO.RecordBad("RECORD_MISSING")
            cbody = CS.seal(cs, self.key)
            REC.check_advance(prev, rec)
        except Refused as e:
            raise CO.RecordBad(e.code)
        if self.r2.put(CS.key_for(rec["run_id"]), cbody) not in (200, 201, 204):
            raise CO.RecordBad("WRITE_FAILED")
        try:
            REC.write_record(self, self.key, rec, prev)
        except Refused as e:
            raise CO.RecordBad(e.code)

    def release_lock(self, run_id):
        REC.release_lock(self, run_id)

    # the store interface of record.py
    def list_keys(self, prefix):
        return self.r2.list(prefix)

    def get(self, key):
        return self.r2.get(key)

    def put_if_absent(self, key, data):
        return self.r2.put_if_absent(key, data)

    # the two methods record.release_lock needs
    def delete(self, key):
        if self.r2.delete(key) not in (200, 204, 404):
            raise Refused("STORE_DELETE_FAILED", "a record delete was not accepted")

    def exists(self, key):
        return self.r2.exists(key)


def oidc_arm_token(env, tenant, client, opener=None):
    """GitHub OIDC token (audience api://AzureADTokenExchange), then the client-credentials exchange for an ARM token. The federated credential's subject is the environment, so only a job in
    `conformance` gets one (MUST 12). No value is printed."""
    op = opener or (lambda req: _open(req))
    u = env["ACTIONS_ID_TOKEN_REQUEST_URL"] + "&audience=" + urllib.parse.quote("api://AzureADTokenExchange", safe="")
    c, b = op(urllib.request.Request(u, headers={"Authorization": "Bearer " + env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"], "User-Agent": "conformance-collect/1"}))
    if c != 200:
        raise Refused("OIDC_FAILED", "the OIDC token request failed")
    jwt = json.loads(b)["value"]
    form = urllib.parse.urlencode({"client_id": client, "scope": ARM_HOST + "/.default", "grant_type": "client_credentials",
                                   "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", "client_assertion": jwt}).encode()
    c, b = op(urllib.request.Request("https://login.microsoftonline.com/%s/oauth2/v2.0/token" % urllib.parse.quote(tenant, safe=""), data=form, method="POST"))
    if c != 200:
        raise Refused("ARM_TOKEN_FAILED", "the ARM token exchange failed")
    return json.loads(b)["access_token"]


def _open(req):
    try:
        with urllib.request.urlopen(req, timeout=60) as x:
            return x.status, x.read()
    except urllib.error.HTTPError as e:
        return e.code, b""
    except Exception:
        return 0, b""


class ArmClient:
    def __init__(self, token, subscription, opener=None):
        self.token, self.sub, self.op = token, subscription, opener or _open

    def _url(self, host, rule=None):
        if not K.host_ok(host):
            raise Refused("HOST_NOT_FIXED", "the database host is not one of the five fixed hosts")   # a second look; teardown.py judged first
        server = host[:-len(K.AZURE_DOMAIN)]
        base = "%s/subscriptions/%s/resourceGroups/rg-%s/providers/Microsoft.DBforMySQL/flexibleServers/%s/firewallRules" % (ARM_HOST, self.sub, server, server)
        return base + (("/" + urllib.parse.quote(rule, safe="")) if rule else "") + "?api-version=" + ARM_API

    def _call(self, method, host, rule=None):
        return self.op(urllib.request.Request(self._url(host, rule), method=method, headers={"Authorization": "Bearer " + self.token, "User-Agent": "conformance-collect/1"}))

    def get(self, host, rule):
        c, b = self._call("GET", host, rule)
        try:
            return c, (json.loads(b).get("name") if c == 200 else None)
        except ValueError:
            return c, None

    def delete(self, host, rule):
        return self._call("DELETE", host, rule)[0]

    def list(self, host):
        c, b = self._call("GET", host)
        if c != 200:
            raise Refused("AZURE_LIST_UNREADABLE", "the Azure rule list could not be read")
        return sorted(x["name"] for x in json.loads(b).get("value", []) if isinstance(x.get("name"), str))


class BrokerOps:
    """ops for run_collect. `broker` is the broker module (tests pass a fake with the same names); it has been configure_round'ed for the lane of each stem by `lane()`."""

    def __init__(self, broker, tag, inputs, run_root, arm, start_box=None, consts=None):
        self.b, self.tag, self.inputs, self.run_root, self.arm, self._start, self.consts = broker, tag, inputs, run_root, arm, start_box, consts
        self.cur = None
        self.td = self
        self.protected_tokens = frozenset()

    def prime(self):
        """Configure each lane once before the pass, so the protected token ids (the broker's own and the baseline's) are known to Teardown before it deletes anything."""
        for ln in K.LANES:
            self.lane("%s%s-b01" % (self.tag, ln))
        return self

    def lane(self, stem):
        ln = stem[6]
        if self.cur != ln:
            self.b.configure_round(ln, self.tag, self.inputs, self.run_root, self.consts)
            self.b.load_round_state()
            self.protected_tokens = frozenset(self.protected_tokens) | frozenset(self.b.OWN_IDS) | frozenset(self.b.BASE_TOKEN_IDS)   # the union over the lanes primed so far
            self.cur = ln

    # ---- the raw calls of teardown.Teardown (no policy here) ----
    @staticmethod
    def _vp(what, vid=""):
        return ("/instances/" if what == "instance" else "/firewalls/") + vid, ("instance", "label") if what == "instance" else ("firewall_group", "description")

    def vultr_get(self, what, vid):
        p, (k, lab) = self._vp(what, vid)
        c, d = self.b.vultr_api("GET", p)
        return c, (((d or {}).get(k) or {}).get(lab) if c == 200 else None)

    def vultr_delete(self, what, vid):
        return self.b.vultr_api("DELETE", self._vp(what, vid)[0])[0]

    def vultr_list(self, what):
        path, key, lab = ("/instances", "instances", "label") if what == "instance" else ("/firewalls", "firewall_groups", "description")
        return [(r.get("id"), r.get(lab) or "") for r in self.b.vultr_list(path, key)]

    def azure_get(self, host, rule):
        return self.arm.get(host, rule)

    def azure_delete(self, host, rule):
        return self.arm.delete(host, rule)

    def azure_list(self, host):
        return self.arm.list(host)

    def _tp(self, what, tid=""):
        return self.b.token_path(self.b.JOB_TOKEN_SHAPE, what, self.b.JOB_ACCT, tid)

    def cf_token_get(self, tid):
        c, d = self.b.cf(self.b.readtok("mint.tok"), "GET", self._tp("item", tid))
        return c, ((d.get("result") or {}).get("name") if c == 200 and isinstance(d, dict) else None)

    def cf_token_delete(self, tid):
        return self.b.cf(self.b.readtok("mint.tok"), "DELETE", self._tp("item", tid))[0]

    def cf_token_find(self, name):
        """EVERY id whose token name is `name`, after reading EVERY page. [] only means none after a complete list; a page that is not 200, a list without paging info, or more than
        MAX_PAGES pages RAISES (teardown keeps the item). The caller deletes each id through the owned rule (ernst #2778 finding 3; MUST 18, 19)."""
        ids, page = [], 1
        while True:
            c, d = self.b.cf(self.b.readtok("mint.tok"), "GET", "%s?page=%d&per_page=%d" % (self._tp("mint"), page, PER_PAGE))
            info = d.get("result_info") if isinstance(d, dict) else None
            if c != 200 or not isinstance(d, dict) or not isinstance(d.get("result"), list) or not isinstance(info, dict) or not isinstance(info.get("total_pages"), int):
                raise Refused("TOKEN_LIST_UNREADABLE", "the token list could not be read")
            ids += [x.get("id") for x in d["result"] if isinstance(x, dict) and x.get("name") == name and isinstance(x.get("id"), str)]
            if page >= info["total_pages"]:
                return ids
            page += 1
            if page > MAX_PAGES:
                raise Refused("TOKEN_LIST_UNREADABLE", "the token list is longer than the page cap")

    def cf_sweep(self, stem):
        return {"clean": bool(self.b.diff_and_sweep(sweep=True, stem=stem).get("clean"))}

    def creds_status(self, stem):
        return self.b.s3("GET", "box/%s/creds.env" % stem)[0]

    def r2_purge(self, stem):
        return bool(self.b.purge_prefix("box/%s/" % stem).get("ok"))

    # ---- the box ----
    def box_status(self, stem):
        self.lane(stem)
        return self.b.box_status(stem)

    def mark_revoked(self, stem):
        """The revoke of this process is teardown.Teardown.revoke, which read the token 404: the broker's fetch gate takes that word for the stem (MUST 18)."""
        self.lane(stem)
        self.b.REVOKED.add(stem)

    def fetch_scan(self, stem, kindkey, azure):
        self.lane(stem)
        dest = tempfile.mkdtemp(prefix="pf-collect-", dir=self.run_root)
        out = os.path.join(dest, "out")
        try:
            self.b.fetch_outputs(stem, out)
            r = self.b.scan_outputs(out, stem, bool(azure))
            files = _read_members(out) if r["decision"] == "release" else {}
            return {"decision": r["decision"], "hits": r.get("hits", 0), "patterns": r.get("patterns", {}), "files": files}
        finally:
            shutil.rmtree(dest, ignore_errors=True)   # a held output stays in R2 (the box prefix), never in an artifact (MUST 25d)

    def start_box(self, stem, view):
        if self._start is None:
            raise Refused("RERUN_NOT_WIRED", "the re-run needs the START box helper")
        return self._start(stem, view)


def _read_members(out):
    """conditions.txt and job.log from out.tgz plus STOP.txt, each at most MEMBER_MAX bytes, by exact member name (no path, no link): everything else is ignored."""
    files = {}
    st = os.path.join(out, "STOP.txt")
    if os.path.isfile(st) and not os.path.islink(st):
        files["STOP.txt"] = open(st, "rb").read(MEMBER_MAX)
    tg = os.path.join(out, "out.tgz")
    if os.path.isfile(tg) and not os.path.islink(tg):
        with tarfile.open(tg, "r:gz") as t:
            for m in t.getmembers():
                n = m.name[2:] if m.name.startswith("./") else m.name
                if n in MEMBERS and m.isfile() and m.size <= MEMBER_MAX:
                    files[n] = t.extractfile(m).read(MEMBER_MAX)
    return files

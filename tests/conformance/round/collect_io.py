#!/usr/bin/env python3
"""The outside world of COLLECT (#2762): the run store on R2, Azure firewall rules through OIDC, and the raw calls of teardown.Teardown over the broker library.

  RoundStore(r2, key, markers) load / save / release_lock over `run/` with the record.py rules (HMAC, check_advance, replay); `markers` is the store of the open-round marker (#4764)
  ArmClient(token, sub)      get, delete and list firewall rules of the five fixed sprint servers (ARM; the resource group is `rg-<server>`)
  oidc_arm_token(env, tenant, client)   the OIDC exchange with curl-grade urllib, no third-party action in the job that holds cloud secrets (MUST 7)
  BrokerOps(broker, ...)     ops.td for Teardown plus box_status and fetch_scan(stem, kindkey, azure_host); the broker module is passed in so a test passes a fake

Policy lives in teardown.py. Nothing here decides what may be deleted, and nothing prints an answer body or a url. Stdlib only.
"""
import json
import os
import posixpath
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
import classify as C  # noqa: E402
import boxlog as BL  # noqa: E402
KV_TITLE = "pf-box-log-live"   # the pinned title of BL.C.KV_NAMESPACE_ID (pf#3384)
import collect as CO  # noqa: E402
import cstate as CS  # noqa: E402
import outbox as OB  # noqa: E402
import failures as FL  # noqa: E402
import kinds as K  # noqa: E402
import latency as LAT  # noqa: E402
import plan as P  # noqa: E402
import marker as MARK
import record as REC  # noqa: E402
import redact as RD  # noqa: E402
import repeat_read as RR  # noqa: E402
import summary as S  # noqa: E402
from kinds import Refused  # noqa: E402
import parallel as BP  # noqa: E402

ARM_API = "2023-12-30"
ARM_HOST = "https://management.azure.com"
MEMBERS = ("conditions.txt", "job.log", "latency.txt")   # the only members read from out.tgz, after the scan released the outputs (latency.txt: 4 KiB at most, TM-LT1218 MUST 20)
MEMBER_MAX = 2 * 1024 * 1024
SUMMARIZE_MAX = 16 * 1024   # a log of any size: only its first 16 KiB is read (the scan read the whole member); the head of summarize-<arm>.log: its STOP line is the first line it prints (#3319)
REPORTS = FL.MEMBERS   # report-wp.json, report-wc.json, report-wc-api.json (#3215): read only when released, and a held, repeated or oversize one is PARSE for its arm, never a hold of the row


class RoundStore:
    def __init__(self, r2, key, markers=None):
        self.r2, self.key = r2, key
        self.markers = markers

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
        raise CO.RecordBad("CSTATE_UNREADABLE", c)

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
                raise CO.RecordBad(e.code, getattr(e, "status", None))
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
                    raise CO.RecordBad("LOCK_UNREADABLE", status)
            return None
        rec = opened[0]
        try:
            P.plan_matches_record(rec)
        except Refused as e:
            raise CO.RecordBad(e.code) from None
        raw = self._read_cstate(CS.key_for(rec["run_id"]))
        try:
            cs = CS.open_signed(raw, self.key, rec["run_id"]) if raw else CS.empty(rec["run_id"], "")
        except Refused as e:
            raise CO.RecordBad(e.code)
        return rec, cs

    def put_failures(self, run_id, stem, verdict):
        """The signed failing-test object of one box (cstate.seal_failures). Raises when it is not written: COLLECT stores it BEFORE the box is torn down (ernst F1)."""
        body = CS.seal_failures(run_id, stem, verdict, self.key)
        if self.r2.put(CS.failures_key(run_id, stem), body) not in (200, 201, 204):
            raise Refused("FAILURES_WRITE", "the failing-test object was not written")

    def get_failures(self, run_id, stem):
        """The verified verdict of one box. Raises Refused when it is absent, unreadable or does not verify."""
        c, b = self.r2.get(CS.failures_key(run_id, stem))
        if c != 200:
            raise Refused("FAILURES_READ", "the failing-test object could not be read")
        return CS.open_failures(b, self.key, run_id, stem)

    def put_repeats(self, run_id, stem, verdict):
        """The signed repeats object of one box (repeat_read.seal). Raises when it is not written: COLLECT stores it BEFORE the box is torn down (#4732, TM-RP1226 N11)."""
        body = RR.seal(run_id, stem, verdict, self.key)
        if self.r2.put(RR.object_key(run_id, stem), body) not in (200, 201, 204):
            raise Refused("REPEATS_WRITE", "the repeats object was not written")

    def get_repeats(self, run_id, stem):
        """The verified repeats of one box. Raises Refused when the object is absent, unreadable or does not verify."""
        c, b = self.r2.get(RR.object_key(run_id, stem))
        if c != 200:
            raise Refused("REPEATS_READ", "the repeats object could not be read")
        return RR.open_signed(b, self.key, run_id, stem)

    def put_summary(self, run_id, stem, arms):
        """The signed failure-summary object of one box (summary.seal_summary). Raises when it is not written. COLLECT writes it before teardown; a failed write costs the summary only (N17)."""
        body = S.seal_summary(run_id, stem, arms, self.key)
        if self.r2.put(S.summary_key(run_id, stem), body) not in (200, 201, 204):
            raise Refused("SUMMARY_WRITE", "the failure-summary object was not written")

    def get_summary(self, run_id, stem):
        """The verified sections of one box, or None when it has no object (a 404 and nothing else). Raises Refused when the object cannot be read or does not verify."""
        c, b = self.r2.get(S.summary_key(run_id, stem))
        if c == 404:
            return None
        if c != 200:
            raise Refused("SUMMARY_READ", "the failure-summary object could not be read")
        return S.open_summary(b, self.key, run_id, stem)

    def saved_verdict(self, run_id):
        """The verdict of the SAVED collect state (#4658 S1): read back and parsed by the strict reader of the state (cstate.open_signed), never the value in memory. None when there is no state or no verdict in it; raises when it cannot be read or does not verify."""
        raw = self._read_cstate(CS.key_for(run_id))
        return None if raw is None else CS.open_signed(raw, self.key, run_id).get("verdict")

    def put_outbox(self, run_id, out, tries, close):
        """What a closing pass must still deliver (outbox.py, #4760)."""
        if self.r2.put(OB.key_for(run_id), OB.seal(run_id, out, tries, self.key, close)) not in (200, 201, 204):
            raise Refused("OUTBOX_WRITE", "the undelivered artifact was not written")

    def pending_outboxes(self):
        return [r for r in (OB.run_of(k) for k in self.list_keys(REC.RECORD_PREFIX)) if r is not None]

    def read_outbox(self, run_id):
        """(out, tries, close), or None when the record of this run is not verified as closed or the object is gone. The copy must come from the pass that saved the state, and its word must be the saved word."""
        rec = REC.read_record(self, self.key, run_id)
        if rec is None or rec["state"] != "closed":
            return None
        c, b = self.r2.get(OB.key_for(run_id))
        if c == 404:
            return None
        if c != 200:
            raise Refused("OUTBOX_READ", "the undelivered artifact could not be read")
        out, tries, close = OB.open_signed(b, self.key, run_id)
        raw = self._read_cstate(CS.key_for(run_id))
        state = {} if raw is None else CS.open_signed(raw, self.key, run_id)
        if state.get("close") != close:
            raise Refused("OUTBOX_BODY", "the undelivered artifact is not from the pass that closed the round")
        saved = state.get("verdict")
        if saved is None or saved["word"] != out["verdict"]["verdict"]:
            raise Refused("OUTBOX_WORD", "the undelivered artifact and the saved state differ")
        return out, tries, close

    def newer_tags(self, run_id):
        """The tags of the rounds that were made after this one (#4760), from their verified records: the rows of this one go above theirs."""
        mine = REC.read_record(self, self.key, run_id)["created"]
        ids = {m.group(1) for k in self.list_keys(REC.RECORD_PREFIX) for m in [re.fullmatch(r"run/(run[0-9a-f]{12})/h/[^/]+", k)] if m}
        recs = [REC.read_record(self, self.key, rid) for rid in sorted(ids - {run_id})]
        return sorted({r["stems"][0]["stem"][:6] for r in recs if r is not None and r["created"] > mine})

    def drop_outbox(self, run_id):
        """Delivered: the object goes, so no later pass gives it again."""
        self.delete(OB.key_for(run_id))

    def park_outbox(self, run_id):
        """The give-up issue was posted: the signed bytes move to a name that no pass lists. A person delivers from them."""
        c, b = self.r2.get(OB.key_for(run_id))
        if c == 404:
            return
        if c != 200 or self.r2.put(OB.given_up_key_for(run_id), b) not in (200, 201, 204):
            raise Refused("OUTBOX_PARK", "the undelivered artifact was not moved")
        self.delete(OB.key_for(run_id))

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
            raise CO.RecordBad(e.code, getattr(e, "status", None))
        if self.r2.put(CS.key_for(rec["run_id"]), cbody) not in (200, 201, 204):
            raise CO.RecordBad("WRITE_FAILED")
        try:
            REC.write_record(self, self.key, rec, prev)
        except Refused as e:
            raise CO.RecordBad(e.code)

    def release_lock(self, run_id):
        """The lock, then the marker (marker.release). Returns None or MARKER_DELETE_FAILED. A store with no marker store releases nothing."""
        if self.markers is None:
            raise Refused("MARKER_STORE_ABSENT", "this store has no marker store")
        return MARK.release(self, self.markers, run_id)

    # the store interface of record.py
    def list_keys(self, prefix):
        return self.r2.list(prefix)

    def get(self, key):
        return self.r2.get(key)

    def put_if_absent(self, key, data):
        return self.r2.put_if_absent(key, data)

    # the two methods record.release_lock and marker.py need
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

    # ---- the box log stream (pf#3325 part 2): the two calls _stream_fill needs; no policy here ----
    def boxlog_key_absent(self, stem):
        """True only when the box log key reads 404 NOW, in this process (ernst N10). Any other answer, an error, or no token for it is False: unproven. The token is CF_BOXLOG_KV_TOKEN, wired by #3362; until it is set this is
        always False and the stream is withheld."""
        tok = getattr(self, "kv_token", None)
        if not tok:
            return False
        base = "/accounts/%s/storage/kv/namespaces/%s" % (BL.C.ACCOUNT, BL.C.KV_NAMESPACE_ID)
        try:
            # pf#3384: a 404 from a wrong namespace is no proof. The namespace must answer 200 as the pinned id with the pinned title BEFORE a 404 on the key counts.
            code, ns = self.b.cf(tok, "GET", base)
            if code != 200 or not isinstance(ns, dict) or not isinstance(ns.get("result"), dict) or ns["result"].get("id") != BL.C.KV_NAMESPACE_ID or ns["result"].get("title") != KV_TITLE:
                return False
            code = self.b.cf(tok, "GET", base + "/values/" + BL.C.KV_KEY_PREFIX + stem)[0]
        except Exception:   # noqa: BLE001
            return False
        return code == 404

    def boxlog_scan(self, stem, azure_host, data):
        """-> (control_ok, value_hits, pattern_hits) of `data` (bytes) under the SAME scan the fetched outputs get (broker.scan_outputs): the long-lived values and the per-box values as needles, the
        Azure admin password of the box's host among the required ones, the positive controls first, then every pattern family. No halt, no release: the caller only reads the three numbers
        (ernst #3379 B1). Raises when the scan cannot be set up; the caller treats that as unproven."""
        b = self.b
        self.lane(stem)
        b._stem_of_lane(stem)
        with b.LIVE.using(b.LIVE.state(stem)):
            values, token_ids = b.LIVE.scan_values()
            sec, ids = b.secrets(values, token_ids)
            nd = b.needles(sec, ids)
            az = b.load_azure_admin(azure_host)[b.AZ_SECRET_KEY] if azure_host else None
            req = b.required_secrets(values, token_ids, az)
            if not b.control_ok(sec, nd, ids, required=req):
                return False, 0, 0
            return True, b.scan(data, nd), sum(b.scan_patterns(data).values())

    def mask_forms(self, stem, azure_host):
        """Every form of each value this job holds for the box (redact.all_forms), for the masks of the failure summary (#4176): the values of the scan above, the database password of the box's
        host among them. Raises when they cannot be had; COLLECT then writes no text of the box."""
        b = self.b
        self.lane(stem)
        b._stem_of_lane(stem)
        with b.LIVE.using(b.LIVE.state(stem)):
            values, token_ids = b.LIVE.scan_values()
            sec, ids = b.secrets(values, token_ids)
            az = [b.load_azure_admin(azure_host)[b.AZ_SECRET_KEY]] if azure_host else []
        return RD.all_forms(list(sec) + list(ids) + az)

    def boxlog_read(self, stem, run_id, since, now):
        tok = getattr(self, "obs_token", None)
        if not tok:
            raise BL.ApiError("NO_TOKEN")
        return BL.read(stem, tok, run=run_id, since=since, now=lambda: now)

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

    def cf_token_get(self, stem, tid):
        self.lane(stem)
        c, d = self.b.cf(self.b.readtok("mint.tok"), "GET", self._tp("item", tid))
        return c, ((d.get("result") or {}).get("name") if c == 200 and isinstance(d, dict) else None)

    def cf_token_delete(self, stem, tid):
        self.lane(stem)
        return self.b.cf(self.b.readtok("mint.tok"), "DELETE", self._tp("item", tid))[0]

    def cf_token_find(self, name):
        """Return every match or raise if any page cannot be read."""
        stem, suffix, tail = name.partition("-cf")
        if not suffix or tail or not K.STEM_RE.fullmatch(stem):
            raise Refused("TOKEN_NAME_REFUSED", "the token name is outside the box grammar")
        self.lane(stem)
        mint = self.b.readtok("mint.tok")
        base = self._tp("mint")
        try:
            return BP.token_ids_by_name(lambda page: self.b.cf(mint, "GET", "%s?page=%d&per_page=50" % (base, page)), name)
        except BP.Refused:
            raise Refused("TOKEN_LIST_UNREADABLE", "the token list could not be read") from None

    def cf_sweep(self, stem):
        self.lane(stem)
        rep = self.b.diff_and_sweep(sweep=True, stem=stem)
        if rep.get("clean"):
            return {"clean": True}
        return {"clean": False, "detail": self.b.baseline_refusal_code(rep)}   # fixed words only (MUST 25e); pagefeather#3086

    def creds_status(self, stem):
        self.lane(stem)
        return self.b.s3("GET", "box/%s/creds.env" % stem, stem=stem)[0]

    def boxlog_delete(self, stem):
        """pf#3323: delete the registry key of this box and read it back (the policy is teardown.Teardown._boxlog_gone)."""
        self.lane(stem)
        return self.b.boxlog_unregister(stem)

    def r2_purge(self, stem):
        self.lane(stem)
        return bool(self.b.purge_prefix("box/%s/" % stem).get("ok"))

    # ---- the box ----
    def box_status(self, stem):
        self.lane(stem)
        return self.b.box_status(stem)

    def mark_revoked(self, stem):
        """The revoke of this process is teardown.Teardown.revoke, which proved the token name absent from the list before opening the fetch gate (MUST 18)."""
        self.lane(stem)
        self.b.REVOKED.add(stem)

    def fetch_scan(self, stem, kindkey, azure_host):
        self.lane(stem)
        dest = tempfile.mkdtemp(prefix="pf-collect-", dir=self.run_root)
        out = os.path.join(dest, "out")
        try:
            self.b.fetch_outputs(stem, out)
            rec = {}
            r = self.b.scan_outputs(out, stem, azure=bool(azure_host), azure_host=azure_host or None, rec=rec)
            res = {"decision": r["decision"], "hits": r.get("hits", 0), "patterns": r.get("patterns", {}), "files": {}}
            if r["decision"] != "release":
                return res
            # Only what the broker released is read (pagefeather#2968: a member held back as unscannable must never reach the row). Release names are box.log, STOP.txt, results/<normpath>.
            released = {(f[0] if isinstance(f, (tuple, list)) else f) for f in (r.get("files") or [])}
            held = {_norm(n) for k in ("held_back_binary", "held_back_cap") for n in (rec.get(k) or [])}
            try:
                if _held_reads(held):
                    raise Refused("MEMBER_HELD", "a member this round reads was held back")
                res["files"] = _read_members(out, self.b.RESULTS_TGZ, self.b.STOP_FILE, released, held)
            except Refused:
                # a member this round reads was not scannable, or the archive names one twice: hold the row, never read a byte of it
                res.update(decision="hold", patterns={"unscannable": len(held) or 1}, hits=0, files={})
            return res
        finally:
            shutil.rmtree(dest, ignore_errors=True)   # a held output is never in an artifact (MUST 25d); teardown then purges the box prefix in R2 (pagefeather#3168)

    def start_box(self, stem, view):
        if self._start is None:
            raise Refused("RERUN_NOT_WIRED", "the re-run needs the START box helper")
        self.lane(stem)
        return self._start(stem, view)


def _norm(n):
    return posixpath.normpath(n.replace("\\", "/"))


def _held_reads(held):
    """True when a member this round reads (conditions.txt, job.log, STOP.txt) is among the names the broker held back. `held` is normalised (_norm)."""
    return any(("results/" + n) in held or n in held for n in MEMBERS) or "STOP.txt" in held


def _read_members(out, results_tgz, stop_file, released, held=frozenset()):
    """conditions.txt and job.log from out.tgz plus STOP.txt, each at most MEMBER_MAX bytes, by exact member name (no path, no link): everything else is ignored. `released` is the broker release list: a member is read only when its release name (results/<name>, STOP.txt) is in it.
    Safe on its own (pagefeather#3010): a release list holds NAMES, not members, so a clean alias of a held name would release it. `held` (normalised names the broker held back) is refused here too, and a repeated member name is refused outright (a last-wins read would take the held one)."""
    held = {_norm(n) for n in held}   # once, and every test of `held` below uses this set (#3347)
    if _held_reads(held):
        raise Refused("MEMBER_HELD", "a member this round reads was held back")
    files = {}
    st = os.path.join(out, stop_file)
    if "STOP.txt" in released and os.path.isfile(st) and not os.path.islink(st):
        files["STOP.txt"] = open(st, "rb").read(MEMBER_MAX)
    tg = os.path.join(out, results_tgz)
    if os.path.isfile(tg) and not os.path.islink(tg):
        seen, rseen, sseen, pseen, mseen = set(), set(), set(), set(), set()
        with tarfile.open(tg, "r:gz") as t:
            for m in t.getmembers():
                n = _norm(m.name)
                if n in REPORTS:   # the failing test names (#3215): its own rules, so a bad report costs the names of one arm and never the suite row
                    if n in rseen:
                        files.pop(n, None)
                        files[n + ".bad"] = b"1"
                        continue
                    rseen.add(n)
                    if ("results/" + n) not in released or n in held or ("results/" + n) in held or not m.isfile():
                        continue
                    if m.size > FL.MAX_REPORT:
                        files[n + ".bad"] = b"1"
                    else:
                        files[n] = t.extractfile(m).read(FL.MAX_REPORT)
                    continue
                if n in RR.MEMBERS:   # #4732: its own rules like a report: a bad repeats file costs the counts of one arm, never the suite row
                    if n in pseen:
                        files.pop(n, None)
                        files[n + ".bad"] = b"1"
                        continue
                    pseen.add(n)
                    if not m.isfile():
                        continue
                    if ("results/" + n) not in released or n in held or ("results/" + n) in held:
                        files[n + ".held"] = b"1"   # not read; the arm says scan-hold, not no-file
                    else:
                        files[n] = t.extractfile(m).read(RR.FILE_MAX + 1)   # one byte over the cap reads TOO_LARGE in repeat_read
                    continue
                if n in S.MEMBERS:   # #4176: the failure summary of an arm, under the rules of a repeats file: released once, or the arm says why it has no text
                    if n in mseen:
                        files.pop(n, None)
                        files[n + ".bad"] = b"1"
                        continue
                    mseen.add(n)
                    if not m.isfile():
                        continue
                    if ("results/" + n) not in released or n in held or ("results/" + n) in held:
                        files[n + ".held"] = b"1"
                    else:
                        files[n] = t.extractfile(m).read(S.MAX_BYTES + 1)   # one byte over the cap reads OVER_CAP in summary.read_box
                    continue
                if n in C.SUMMARIZE_LOGS:   # #3319: its own rules like a report: a held, repeated or unreleased log costs the STOP line of one arm, never the row
                    if n in sseen:
                        files.pop(n, None)
                        continue
                    sseen.add(n)
                    if ("results/" + n) in released and n not in held and ("results/" + n) not in held and m.isfile():
                        files[n] = t.extractfile(m).read(SUMMARIZE_MAX)
                    continue
                if n in MEMBERS:
                    if n in seen:
                        raise Refused("MEMBER_DUPLICATE", "the archive names a member twice")
                    seen.add(n)
                if n not in MEMBERS or ("results/" + n) not in released or not m.isfile():
                    continue   # only a released member is read, or even sized (pagefeather#2968)
                if n == "latency.txt" and m.size > LAT.MAX_FILE:
                    files["latency.big"] = b"1"   # over 4 KiB: not read, and the verdict is PARSE
                elif m.size <= MEMBER_MAX:
                    files[n] = t.extractfile(m).read(MEMBER_MAX)
    return files

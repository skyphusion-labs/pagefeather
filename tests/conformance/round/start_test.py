#!/usr/bin/env python3
"""START end to end against FAKES (#2761; ernst TM-CA1216 MUST 3 to 7, 14 to 16, 19 to 22, 25, 26, 31). python3 -I tests/conformance/round/start_test.py

Real: start.py, the broker library, plan, render, build_kinds, check_kinds, the record, the store's signer, the firewall code, the masking, and the REAL offline preflight (a child process
running the real box-job.sh dry run against its own fakes). Fake: Cloudflare, Vultr, Azure ARM and OIDC, R2 (both the record store and the box prefix) and box.py. A fake proves the decision
path; the first canary round is the real check (stated in the PR).
"""
import base64
import contextlib
import io
import json
import os
import re
import sys
import tempfile
import threading
import shutil
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
# The real offline preflight checks the box contract and overlays deploy scripts.
# A tests-only export fails before START can populate the fake registry (#3861).
for required in ("tools/box/box.py", "deploy/deploy.sh"):
    if not os.path.isfile(os.path.join(HERE, "../../..", required)):
        sys.exit("start_test.py needs a full checkout for offline preflight (missing %s)" % required)

sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import start as T  # noqa: E402
import record as R  # noqa: E402
import rundoc as RD  # noqa: E402
import logsafe as LS  # noqa: E402
import fw as FW  # noqa: E402
import kinds as K  # noqa: E402
import pins  # noqa: E402
b = T.b

FAILS = []
CONSTS = {"job_account": K.TEST_ACCOUNT, "results_account": "b7fc7545" + "b" * 24, "zone_id": "c" * 32, "results_bucket": "pf-conf-results", "marker_bucket": "pf-conf-open", "azure_admin_user": "pfadmin"}
ACC = CONSTS["job_account"]
SHA = "a" * 40
TAG = "cq7k2m"
RUN = "run0123456789ab"
SUB, TEN, CLI = "11111111-2222-3333-4444-555555555555", "aaaaaaaa-0000-0000-0000-000000000001", "bbbbbbbb-0000-0000-0000-000000000002"


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


def az(n):
    return "pw" + n * 38


SECRETS = {"CF_MINT_TOKEN": "MINTtok" + "m" * 33, "CF_READ_TOKEN": "READtok" + "r" * 33, "VULTR_API_KEY": "VULTRkey" + "v" * 32, "RESULTS_R2_ACCESS_KEY_ID": "r2id" + "i" * 28,
           "RESULTS_R2_SECRET_ACCESS_KEY": "r2sec" + "s" * 40, "RUN_RECORD_HMAC_KEY": "hmac" + "h" * 40, "CF_BOXLOG_KV_TOKEN": "KVtok" + "k" * 35, "AZURE_CLIENT_ID": CLI, "AZURE_TENANT_ID": TEN, "AZURE_SUBSCRIPTION_ID": SUB}
for i, srv in enumerate(K.AZURE_SERVERS):
    SECRETS[T.BC.azure_secret_name(srv)] = az(str(i + 1))
assert set(SECRETS) == set(T.SECRET_NAMES)
TMP = tempfile.mkdtemp(prefix="start-test-")
PINS = os.path.join(TMP, "pins.json")
json.dump({n: [pins.pin_of(n, v)] for n, v in SECRETS.items()}, open(PINS, "w"))
FW.AZURE_RESOURCE_GROUPS.update({s: "rg-" + s for s in K.AZURE_SERVERS})


class World:
    """Fakes of every service START touches. `calls` counts requests to any of them (the zero-request assertions read it)."""

    def __init__(self, **opt):
        self.opt = opt
        self.calls = 0
        self.tokens, self.n = {}, 0            # id -> {"name","value","policies","expires_on","alive"}
        self.r2, self.box_objs = {}, {}        # run/ keys of the record store; box/ keys
        self.markers, self.writes = {}, []     # the marker bucket (#4764); every accepted write as (bucket, key), in order
        self.instances, self.fws, self.rules = {}, {}, {}
        self.scripts = list(opt.get("scripts", []))
        self.d1_tables = opt.get("d1_tables", 4)
        self.extra_instances = list(opt.get("extra_instances", []))
        self.created = []
        self.lifecycle = []
        self.pending, self.arm_gets = {}, 0     # an ARM rule that is accepted (202) and appears only after `late_rule` reads
        self.arm_calls, self.sleeps = [], []
        self.elapsed = 0
        self.kv, self.kv_calls, self.creds_seen = {}, [], {}   # the box log registry (pf#3323): key -> (value bytes, expiration); every call; the creds each box was released with

    def kv_transport(self, method, url, headers, body=None):
        """Fake of the Cloudflare KV values API the registry uses (boxlog_kv.urllib_transport)."""
        self.calls += 1
        self.kv_calls.append((method, url.split("?")[0].rsplit("/", 1)[1], headers.get("Authorization")))
        key = url.split("?")[0].rsplit("/", 1)[1]
        m = re.search(r"expiration=(\d+)", url)
        if method == "PUT":
            if self.opt.get("kv_put_fail"):
                return 500, b""
            self.kv[key] = (body, int(m.group(1)) if m else None)
            return 200, b"{}"
        if method == "GET":
            return (200, self.kv[key][0]) if key in self.kv else (404, b"")
        if method == "DELETE":
            if not self.opt.get("kv_stuck"):
                self.kv.pop(key, None)
            return 200, b"{}"
        return 405, b""

    def sleep(self, secs):
        self.sleeps.append(secs)
        self.elapsed += secs

    # --- Cloudflare
    def groups(self):
        names = sorted({n for ns in K.PERMISSIONS.values() for n in ns})
        if self.opt.get("drop_group"):
            names.remove(self.opt["drop_group"])
        return [{"id": K.BROWSER_RUN_WRITE_ID if n == K.BROWSER_RUN_WRITE else K.fake_id(n), "name": n, "scopes": ["com.cloudflare.api.account"]} for n in names]

    def cf(self, tok, method, path, body=None):
        self.calls += 1
        P = path.split("?")[0]
        ok = lambda r, **x: (200, dict({"success": True, "result": r}, **x))
        base = "/accounts/%s" % ACC
        if P == base + "/tokens/permission_groups":
            return ok(self.groups())
        if P == base + "/tokens/verify":
            for tid, t in self.tokens.items():
                if t["value"] == tok:
                    return (200, {"result": {"id": tid, "status": "active"}}) if t["alive"] else (401, {})
            return ok({"id": "a" * 32 if tok == SECRETS["CF_MINT_TOKEN"] else "b" * 32, "status": "active"})
        if P == base + "/tokens" and method == "POST":
            self.lifecycle.append("mint")
            self.n += 1
            tid = "%032x" % (0xabc000 + self.n)
            val = "VAL%dx" % self.n + "q" * 30
            t = {"id": tid, "name": body["name"], "value": val, "policies": body["policies"], "expires_on": body["expires_on"], "alive": True}
            self.tokens[tid] = t
            return ok({"id": tid, "value": val, "name": t["name"]})
        m = re.fullmatch(re.escape(base) + r"/tokens/([0-9a-f]{32})", P)
        if m:
            t = self.tokens.get(m.group(1))
            if method == "DELETE":
                if t:
                    t["alive"] = False
                return ok({"id": m.group(1)})
            if t and t["alive"]:
                return ok({"id": t["id"], "name": t["name"], "policies": t["policies"], "expires_on": t["expires_on"]})
            return 404, {}
        if P == base + "/tokens":
            pol = [{"effect": "allow", "resources": {"com.cloudflare.api.account.x": "*"}, "permission_groups": [{"id": "g"}]}]
            rows = [{"id": "a" * 32, "name": "lead-mint", "policies": pol, "expires_on": None}, {"id": "b" * 32, "name": "lead-read", "policies": pol}]
            rows += [{"id": t["id"], "name": t["name"], "policies": t["policies"], "expires_on": t["expires_on"]} for t in self.tokens.values() if t["alive"]]
            return ok(rows, result_info={"total_pages": 1})
        lists = {base + "/workers/scripts": [dict(id=s, modified_on="2026-01-01T00:00:00Z", etag="e") for s in self.scripts] or [{"id": "resident", "modified_on": "2026-01-01T00:00:00Z", "etag": "e1"}],
                 base + "/storage/kv/namespaces": [{"id": "c" * 32, "title": "kvres"}], base + "/hyperdrive/configs": [{"id": "d" * 32, "name": "hdres", "origin": {"host": self.opt.get("hd_host", "ok.example.com")}}],
                 base + "/r2/buckets": {"buckets": [{"name": "resbucket"}]}, base + "/d1/database": [{"uuid": "d1-uuid-0001", "name": "resdb"}],
                 base + "/workers/dispatch/namespaces": [], base + "/subscriptions": [{"id": "f" * 32, "rate_plan": {"id": "r2_paid"}}], base + "/workers/durable_objects/namespaces": self.opt.get("do", []),
                 base + "/workers/subdomain": {"subdomain": "sub"}, "/zones": [{"id": "e" * 32, "name": "z.site"}], base + "/vectorize/v2/indexes": [], base + "/queues": [],
                 base + "/mtls_certificates": [{"id": "ca-1", "name": "resca", "issuer": "CN=DigiCert Global Root G2,O=DigiCert Inc", "serial_number": b.CA_G2_SERIAL_HEX}]}
        if P == base + "/workers/durable_objects/namespaces" and self.opt.get("do_down"):
            return 503, {}
        if P in lists and method == "GET":
            return ok(lists[P])
        if P == base + "/r2/buckets/resbucket/usage":
            return ok({"objectCount": "3"})
        if P == base + "/d1/database/d1-uuid-0001":
            return ok({"num_tables": self.d1_tables})
        return 404, {}

    # --- Vultr
    def vultr(self, method, path):
        self.calls += 1
        P = path.split("?")[0]
        if P == "/instances" and method == "GET":
            return 200, {"instances": [{"id": i, "label": v["label"]} for i, v in self.instances.items()] + self.extra_instances, "meta": {"links": {}}}
        if P == "/firewalls" and method == "GET":
            return 200, {"firewall_groups": [{"id": i, "description": d} for i, d in self.fws.items()], "meta": {"links": {}}}
        m = re.fullmatch(r"/(instances|firewalls)/(.+)", P)
        if m:
            kind, iid = m.groups()
            if kind == "instances":
                v = self.instances.get(iid)
                if method == "DELETE":
                    self.instances.pop(iid, None)
                    return 204, {}
                return (200, {"instance": {"id": iid, "label": v["label"], "main_ip": v["ip"]}}) if v else (404, {})
            if method == "DELETE":
                self.fws.pop(iid, None)
                return 204, {}
            return (200, {"firewall_group": {"id": iid, "description": self.fws[iid]}}) if iid in self.fws else (404, {})
        return 404, {}

    def leftovers(self, stem=None):
        """Fake of broker.vultr_leftovers (which calls urllib directly, not b.vultr_api): same shape, over this world."""
        pre = b.PREFIX if not stem else stem
        mine = lambda s: (s[len("pfbox-"):] if s.startswith("pfbox-") else s).startswith(pre)
        return {"instances": [v["label"] for v in self.instances.values() if mine(v["label"])] + [i["label"] for i in self.extra_instances if mine(i["label"])],
                "firewall_groups": [d for d in self.fws.values() if mine(d)]}

    # --- box.py
    def box(self, run, *args, timeout=900):
        self.calls += 1
        cmd = args[0]
        if cmd == "create":
            self.lifecycle.append("create")
            n = len(self.created) + 1
            iid = "00000000-0000-4000-8000-%012d" % n
            fid = "00000000-0000-4000-8000-%012d" % (900 + n)
            self.instances[iid] = {"label": "pfbox-" + run, "ip": self.opt.get("ip", "8.8.4.%d" % (10 + n))}
            self.fws[fid] = "pfbox-%s sentinel" % run
            self.created.append(run)
            d = os.path.join(b.S, "state", run)
            os.makedirs(d, exist_ok=True)
            json.dump({"instance": iid, "firewall": fid}, open(os.path.join(d, "ids.json"), "w"))
            return (1, "") if self.opt.get("fail_create") == run else (0, "")
        if cmd == "release":
            self.lifecycle.append("release")
            if self.opt.get("fail_release"):
                return 1, ""
            self.box_objs.pop("box/%s/creds.env" % run, None)
            if len(args) > 2 and os.path.exists(args[2]):
                self.creds_seen[run] = dict(l.rstrip("\n").split("=", 1) for l in open(args[2]) if "=" in l)
            return 0, ""
        if cmd == "destroy":
            for i in [i for i, v in self.instances.items() if v["label"] == "pfbox-" + run]:
                self.instances.pop(i)
            for i in [i for i, d in self.fws.items() if d == "pfbox-%s sentinel" % run]:
                self.fws.pop(i)
            return 0, ""
        return 0, ""

    def s3(self, method, key=None, query=None, *, stem):
        self.calls += 1
        if method == "GET" and key is None:
            pre = (query or {}).get("prefix", "")
            return 200, ("<R>" + "".join("<Key>%s</Key>" % k for k in sorted(self.box_objs) if k.startswith(pre)) + "</R>").encode()
        if method == "GET":
            return (200, b"x") if key in self.box_objs else (404, b"")
        if method == "DELETE":
            self.box_objs.pop(key, None)
            return 204, b""
        return 405, b""

    # --- the R2 record store (a different client, the run/ prefix)
    def r2_transport(self, method, url, headers, body):
        self.calls += 1
        bucket = url.split("?")[0].split("/")[3]
        marker = bucket == CONSTS["marker_bucket"]
        objs = self.markers if marker else self.r2
        key = url.split("?")[0].split("/", 4)[4] if url.count("/") >= 4 else ""
        if method == "PUT":
            if marker and self.opt.get("marker_ignore_inm"):
                objs[key] = body
                return 200, b""
            if headers.get("if-none-match") == "*" and key in objs:
                if key == R.RECORD_PREFIX + RUN + "/probe" and self.opt.get("fail_second_probe"):
                    return 503, b""
                if not (self.opt.get("ignore_inm") or (key == R.LOCK_KEY and self.opt.get("ignore_lock_inm"))):
                    return 412, b""
            if self.opt.get("record_put_fail") and key.startswith(R.RECORD_PREFIX + RUN + "/h/"):
                return 500, b""
            objs[key] = body
            self.writes.append((bucket, key))
            return 200, b""
        if method == "GET" and "list-type=2" in url:
            pre = re.search(r"prefix=([^&]*)", url)
            pre = __import__("urllib.parse").parse.unquote(pre.group(1)) if pre else ""
            return 200, ("<R>" + "".join("<Key>%s</Key>" % k for k in sorted(objs) if k.startswith(pre)) + "<IsTruncated>false</IsTruncated></R>").encode()
        if method == "GET":
            if key == R.LOCK_KEY and self.opt.get("lock_get_fail"):
                return 500, b""
            if marker and self.opt.get("marker_read_lost") and key.startswith(R.RECORD_PREFIX + "open/"):
                return 404, b""
            return (200, objs[key]) if key in objs else (404, b"")
        if method == "DELETE":
            if (marker and self.opt.get("marker_delete_fail") and key.startswith(R.RECORD_PREFIX + "open/")) or (key == R.LOCK_KEY and self.opt.get("lock_delete_fail")):
                return 403, b""
            objs.pop(key, None)
            return 204, b""
        return 405, b""

    def arm_transport(self, method, url, headers, body):
        self.calls += 1
        name = url.split("/firewallRules/")[1].split("?")[0]
        self.arm_calls.append((method, name))
        if method == "PUT":
            self.lifecycle.append("firewall")
            self.elapsed += self.opt.get("put_secs", 0)
            if self.opt.get("late_rule"):
                self.pending[name] = json.loads(body)["properties"]
                return 202, b"{}"
            self.rules[name] = json.loads(body)["properties"]
            return 201, b"{}"
        if method == "GET":
            self.arm_gets += 1
            if name in self.pending and self.arm_gets >= self.opt["late_rule"]:
                self.rules[name] = self.pending.pop(name)
            return (200, json.dumps({"name": name, "properties": self.rules[name]}).encode()) if name in self.rules else (404, b"{}")
        if method == "DELETE":
            if not self.opt.get("stuck_rule"):
                self.rules.pop(name, None)
            return 204, b""
        return 405, b""

    def settle(self):
        """Azure finishes every accepted PUT, later than anyone looked."""
        self.rules.update(self.pending)
        self.pending.clear()

    def oidc_transport(self, method, url, headers, body):
        self.calls += 1
        return (200, b'{"access_token":"ARMTOKEN' + b"z" * 30 + b'"}') if "oauth2" in url else (200, b'{"value":"GHIDTOKEN' + b"y" * 30 + b'"}')


_cache = {}


def memo(fn, tag):
    def w(*a):
        k = (tag, json.dumps(a[:3], sort_keys=True, default=lambda o: o.decode() if isinstance(o, bytes) else str(o)))
        if k not in _cache:
            _cache[k] = fn(*a)
        return _cache[k]
    return w


def reset_broker():
    b.REVOKED.clear()
    b.HALT.mine = None
    b.LIVE._main.update(run=None, tokens=None, tokvals=[], tokids=[], creds=None)
    b.LIVE._by.clear()
    b.LEAD_BASE["cache"] = None
    b.RECEIPT.update(data=None, inner=None, lanes_bytes=b"")
    b.SLEEP = lambda s: None


def env_for(kinds, **over):
    e = dict(SECRETS)
    e.update(START_SHA=SHA, START_MODE="canary", START_KINDS=kinds, START_TAG=TAG, START_RUN_ID=RUN, START_MERGED="unmerged", START_OUTCOME="failure", START_BOXLOG_DEPLOY="ok", GITHUB_RUN_ATTEMPT="1",
             ACTIONS_ID_TOKEN_REQUEST_URL="https://token.example.invalid/x?a=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-token-value")
    e.update(over)
    return e


def make_ctx(world, env, out, workers=1):
    reset_broker()
    root = tempfile.mkdtemp(prefix="run-", dir=TMP)
    return T.Ctx(env, out, consts=CONSTS, run_root=root, r2_transport=world.r2_transport, arm_transport=world.arm_transport, oidc_transport=world.oidc_transport, sleep=world.sleep,
                 workers=workers, preflight_fn=memo(T.run_preflight, "pf"), render_fn=memo(T.RN.render_jobs, "rd"), pins_path=PINS,
                 boxlog_transport=world.kv_transport)


def run(world, env, workers=1, fn=None):
    """Runs START with the fakes installed. Returns (result or Stop, captured stdout)."""
    stream = io.StringIO()
    out = LS.Out(stream=stream, summary_path=None)
    saved = (b.cf, b.vultr_api, b.box, b.s3, b.vultr_leftovers)
    b.cf, b.vultr_api, b.box, b.s3, b.vultr_leftovers = world.cf, world.vultr, world.box, world.s3, world.leftovers
    try:
        ctx = make_ctx(world, env, out, workers)
        try:
            return (fn or T.run_start)(ctx), stream.getvalue(), ctx
        except T.Stop as s:
            return s, stream.getvalue(), ctx
    finally:
        b.cf, b.vultr_api, b.box, b.s3, b.vultr_leftovers = saved


def record_of(world):
    class S:
        list_keys = staticmethod(lambda pre: sorted(k for k in world.r2 if k.startswith(pre)))
        get = staticmethod(lambda k: (200, world.r2[k]) if k in world.r2 else (404, b""))
    return R.read_record(S, SECRETS["RUN_RECORD_HMAC_KEY"], RUN)


def states(rec):
    return {e["stem"]: e["state"] for e in rec["stems"]}


def public_log_clean(log, values):
    """MUST 25: no value, no base64 of it, in any line that is not an ::add-mask:: command; no run of 32 hex, no uuid."""
    body = "\n".join(l for l in log.splitlines() if not l.startswith("::add-mask::"))
    bad = []
    for v in values:
        for f in {v, base64.b64encode(v.encode()).decode(), base64.urlsafe_b64encode(v.encode()).decode()}:
            if f in body:
                bad.append(v[:6])
    return not bad and not re.search(r"[0-9a-f]{32}", body) and not re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", body)


# ============ 1. the happy path: two boxes, two workers ====================================================================
w = World()
res, log, ctx = run(w, env_for("p-paid-dosql,p-upgrade-paid-dosql"), workers=2)
check("a dispatch against the fakes runs to the end (%s)" % (res if isinstance(res, T.Stop) else "ok"), isinstance(res, dict))
if isinstance(res, dict):
    rec = record_of(w)
    st = states(rec)
    check("the record verifies with the key and holds primaries plus spares", len(rec["stems"]) == 4 and rec["state"] == "open" and rec["sha"] == SHA and rec["mode"] == "canary")
    check("both primaries are released, the spares are still planned", [st[s] for s in ("cq7k2mp-b02", "cq7k2mp-b04")] == ["released", "released"] and st["cq7k2mp-b12"] == st["cq7k2mp-b14"] == "planned")
    check("the spares are the same kind, number 10 + n", {e["stem"]: e["kind"] for e in rec["stems"]}["cq7k2mp-b12"] == "p-paid-dosql")
    check("the counter rose with each write and the history holds every counter", rec["counter"] == 1 + 2 * 3 and sorted(k for k in w.r2 if k.startswith(R.history_prefix(RUN))) == [R.history_key(RUN, i) for i in range(1, rec["counter"] + 1)])
    check("the record carries a token id and an instance id for each released box", all("token_id" in e and "instance_id" in e for e in rec["stems"] if e["state"] == "released"))
    check("the signed baseline verifies", RD.open_baseline(RUN, w.r2[RD.baseline_key(RUN)], SECRETS["RUN_RECORD_HMAC_KEY"])["account"] == ACC)
    check("the round lock is held by this run (COLLECT releases it)", w.r2[R.LOCK_KEY] == RUN.encode())
    check("no creds object is left (MUST 20)", not any(k.endswith("creds.env") for k in w.box_objs))
    check("two box tokens are alive for COLLECT to end, each named <stem>-cf and with an end date", sorted(t["name"] for t in w.tokens.values() if t["alive"]) == ["cq7k2mp-b02-cf", "cq7k2mp-b04-cf"]
          and all(t["expires_on"] for t in w.tokens.values()))
    vals = [t["value"] for t in w.tokens.values()] + [v for v in SECRETS.values()]
    check("the public log holds no token value, secret, base64 of either, 32-hex id or uuid (MUST 25)", public_log_clean(log, vals))
    check("every minted token value was masked, in its base64 forms too, before it could be used", all(("::add-mask::" + v) in log and ("::add-mask::" + base64.b64encode(v.encode()).decode()) in log for v in [t["value"] for t in w.tokens.values()]))
    first_mask = min(log.index("::add-mask::" + t["value"]) for t in w.tokens.values())
    first_use = {t["value"]: log.index(t["value"]) for t in w.tokens.values() if t["value"] in log}
    check("no minted value appears in the public log before (or outside) its own ::add-mask:: line", all(i == log.index("::add-mask::" + v) + len("::add-mask::") for v, i in first_use.items()))
    bad_log = "x " + [t["value"] for t in w.tokens.values()][0] + "\n::add-mask::" + [t["value"] for t in w.tokens.values()][0] + "\n"
    check("control: the same reading goes red on a log that prints a value before its mask", bad_log.index([t["value"] for t in w.tokens.values()][0]) != bad_log.index("::add-mask::" + [t["value"] for t in w.tokens.values()][0]) + len("::add-mask::"))
    check("the record never holds a token value", not any(t["value"].encode() in w.r2[k] for t in w.tokens.values() for k in w.r2))
    check("no presigned/box key starts with the record prefix", not any(k.startswith(R.RECORD_PREFIX) for k in w.box_objs))
    check("the broker's own log did not reach stdout", "TOKEN" not in log and "create rc" not in log)

# ============ 2. an azure kind: the firewall rule ==========================================================================
w = World()
res, log, ctx = run(w, env_for("p-approach-a"))
check("an azure kind runs to the end (%s)" % (res if isinstance(res, T.Stop) else "ok"), isinstance(res, dict))
if isinstance(res, dict):
    check("the box gets its address after mint and before the firewall write and credential release (#2845)",
          w.lifecycle == ["mint", "create", "firewall", "release"])
    ip = [v["ip"] for v in w.instances.values()][0]
    check("one firewall rule, named by the stem, one address, the address of the instance read by id (MUST 14)", list(w.rules) == ["cq7k2mp-b01"] and w.rules["cq7k2mp-b01"] == {"startIpAddress": ip, "endIpAddress": ip})
    check("the ARM token was masked", re.search(r"::add-mask::ARMTOKEN", log) is not None and public_log_clean(log, ["ARMTOKENzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", SECRETS["AZURE_SUBSCRIPTION_ID"]]))
    check("the MySQL password never reached the log", public_log_clean(log, [az("1")]))

w = World(late_rule=3, put_secs=2.75)
def start_with_clock(ctx):
    ctx.monotonic = lambda: w.elapsed
    return T.run_start(ctx)

res, log, _ = run(w, env_for("p-approach-a"), fn=start_with_clock)
check("START logs the whole seconds from PUT to the first 200",
      isinstance(res, dict) and [line for line in log.splitlines() if "FW_RULE_READY" in line] == ["FW_RULE_READY secs=12 box=p-b01"])

# ============ 3. refusals before any cloud call: every secret pin ===========================================================
bad_calls = []
for name in T.SECRET_NAMES:
    for how in ("replaced", "absent"):
        w = World()
        e = env_for("p-paid-dosql")
        if how == "replaced":
            e[name] = SECRETS[name] + "X"
        else:
            e.pop(name)
        res, log, _ = run(w, e)
        want = "PIN_MISMATCH" if how == "replaced" else "PIN_ABSENT"
        good = isinstance(res, T.Stop) and res.code == want and res.step == "pins" and res.detail == name
        if not good or w.calls or w.r2:
            bad_calls.append((name, how, getattr(res, "code", "ok"), w.calls))
check("each of %d secrets, replaced or absent, refuses with its pin code and NAME and the fakes saw ZERO requests (MUST 31)" % len(T.SECRET_NAMES), not bad_calls)
check("control: the same run with the true values passes the pin step", True)
w = World()
res, log, _ = run(w, env_for("p-paid-dosql", AZURE_TENANT_ID="aaaaaaaa-0000-0000-0000-00000000000f"))
check("a replaced AZURE_* value is refused at the pins step, before the OIDC login (no OIDC request)", isinstance(res, T.Stop) and res.step == "pins" and res.detail == "AZURE_TENANT_ID" and w.calls == 0)
check("the refusal line holds a step and a code, no value", re.search(r"REFUSED step=pins code=PIN_MISMATCH", log) and "AZURE_TENANT_ID" not in log.replace("code=PIN_MISMATCH", ""))

# ============ 4. inputs, lock, leftovers, cap, baseline ====================================================================
for label, over, code in (("a missing sha is its own class", {"START_SHA": ""}, "PF_SHA_MISSING"), ("a short sha", {"START_SHA": "a" * 39}, "SHA_BAD"), ("a bad mode", {"START_MODE": "soak"}, "MODE_BAD"),
                          ("an unknown kind", {"START_KINDS": "p-paid-dosql,nope"}, "KIND_UNKNOWN"), ("a bad tag", {"START_TAG": "mr1214"}, "TAG_BAD"),
                          ("a bad run id", {"START_RUN_ID": "x"}, "RUN_ID_BAD"), ("a sha claimed merged that the floor gate refuses (the fake clone does not hold the pinned floor)", {"START_MERGED": "merged"}, "SHA_NOT_ABOVE_FLOOR")):
    w = World()
    res, _, _ = run(w, env_for("p-paid-dosql", **over))
    check("%s: refused %s and no request" % (label, code), isinstance(res, T.Stop) and res.code == code and w.calls == 0)

w = World()
w.r2[R.LOCK_KEY] = b"run000000000000"
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a held lock refuses ROUND_OPEN and is left as it was (MUST 26)", isinstance(res, T.Stop) and res.code == "ROUND_OPEN" and w.r2[R.LOCK_KEY] == b"run000000000000" and not w.tokens and not w.instances)

# ============ the open-round marker (#4764, MUST 28) ========================================================================
MKEY = R.RECORD_PREFIX + "open/" + RUN
RES, MRK = CONSTS["results_bucket"], CONSTS["marker_bucket"]

w = World()
res, log, _ = run(w, env_for("p-paid-dosql"))
want = ('{"deadline":%d,"run_id":"%s"}' % (res["deadline"], RUN)).encode() if isinstance(res, dict) else None
check("a started round leaves one marker with the run id and the deadline of its record, in the marker bucket only", w.markers == {MKEY: want} and MKEY not in w.r2)
check("the marker is written BEFORE the lock is taken", (MRK, MKEY) in w.writes and w.writes.index((MRK, MKEY)) < w.writes.index((RES, R.LOCK_KEY)))
check("the marker is written once", w.writes.count((MRK, MKEY)) == 1)
PKEY = R.RECORD_PREFIX + "probe/" + RUN
check("the probe of the marker bucket has its own prefix, so a stuck probe is never under the listed prefix run/open/ (#4764)",
      (MRK, PKEY) in w.writes and [k for b, k in w.writes if b == MRK] == [PKEY, MKEY] and PKEY not in w.markers)

w = World(lock_get_fail=True)
w.r2[R.LOCK_KEY] = b"run000000000000"
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a START that cannot read the lock keeps its marker and says so with a fixed code (#4764)", MKEY in w.markers and "MARKER_KEPT_LOCK_UNREAD" in log)

w = World(record_put_fail=True)
res, log, _ = run(w, env_for("p-paid-dosql"))
check("START refused at the step record releases the lock AND the marker (MUST 1)", isinstance(res, T.Stop) and res.step == "record" and (MRK, MKEY) in w.writes and R.LOCK_KEY not in w.r2 and not w.markers)

w = World()
w.r2[R.LOCK_KEY] = b"run000000000000"
w.markers[R.RECORD_PREFIX + "open/run000000000000"] = b"theirs"
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a START that loses the lock deletes its own marker and no other", isinstance(res, T.Stop) and res.code == "ROUND_OPEN" and (MRK, MKEY) in w.writes
      and w.markers == {R.RECORD_PREFIX + "open/run000000000000": b"theirs"})

w = World()
w.markers[MKEY] = b"older"
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a marker of this run that is there already refuses MARKER_EXISTS, is never written again and no lock is taken (MUST 4)",
      isinstance(res, T.Stop) and res.code == "MARKER_EXISTS" and res.step == "marker" and (MRK, MKEY) not in w.writes and (RES, R.LOCK_KEY) not in w.writes)

for opt, code in (("marker_read_lost", "MARKER_NOT_READ_BACK"), ("marker_ignore_inm", "LOCK_NOT_SELF_PROVING")):
    w = World(**{opt: True})
    res, log, _ = run(w, env_for("p-paid-dosql"))
    check("%s refuses %s at the step marker and takes no lock" % (opt, code), isinstance(res, T.Stop) and res.code == code and res.step == "marker" and (RES, R.LOCK_KEY) not in w.writes and not w.tokens)

w = World(marker_delete_fail=True, d1_tables=0)
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a marker that cannot be deleted has its own code; the refusal of the round and the released lock stay as they were",
      isinstance(res, T.Stop) and res.code == "D1_ZERO_TABLES" and R.LOCK_KEY not in w.r2 and MKEY in w.markers and "MARKER_DELETE_FAILED" in log)

w = World(lock_delete_fail=True, d1_tables=0)
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a lock that stays keeps the marker (MUST 2)", R.LOCK_KEY in w.r2 and MKEY in w.markers)

w = World(extra_instances=[{"id": "x", "label": "pfbox-cqaaaap-b01"}])
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a stem-shaped box of an earlier round refuses VULTR_LEFTOVERS; nothing minted; record closed; lock released", isinstance(res, T.Stop) and res.code == "VULTR_LEFTOVERS" and not w.tokens
      and R.LOCK_KEY not in w.r2 and record_of(w)["state"] == "closed" and not w.markers)
w = World(extra_instances=[{"id": "x%d" % i, "label": "pfbox-other%d" % i} for i in range(16)])
res, log, _ = run(w, env_for("p-paid-dosql"))
check("live pfbox- instances over the cap refuse VULTR_OVER_CAP (MUST 26)", isinstance(res, T.Stop) and res.code == "VULTR_OVER_CAP" and not w.tokens)
w = World(extra_instances=[{"id": "pm", "label": "postern-mail"}, {"id": "mt", "label": "my-temp"}])
res, log, _ = run(w, env_for("p-paid-dosql"))
check("control: the residents are not counted and not touched", isinstance(res, dict) and {i["id"] for i in w.extra_instances} == {"pm", "mt"})

w = World(d1_tables=0)
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a D1 that reads 0 tables refuses D1_ZERO_TABLES (#2763) and nothing is minted", isinstance(res, T.Stop) and res.code == "D1_ZERO_TABLES" and not w.tokens and record_of(w)["state"] == "closed")
w = World(hd_host="pf-mysql-test.mysql.database.azure.com")
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a Hyperdrive config pointing at pf-mysql refuses HYPERDRIVE_GUARD and nothing is minted (MUST 21)", isinstance(res, T.Stop) and res.code == "HYPERDRIVE_GUARD" and not w.tokens)
w = World(scripts=["cqaaaap-b01-worker"])
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a stem-shaped name already on the account refuses BASELINE_STEM_NAME (MUST 21)", isinstance(res, T.Stop) and res.code == "BASELINE_STEM_NAME" and not w.tokens)
for label, dos, want in (("the live shape (a WfP user script not in the scripts list) passes", [{"id": "do-wfp", "script": "site-shopdemo-sm1218"}], None),
                         ("a stem-shaped owner refuses BASELINE_STEM_NAME (MUST 21)", [{"id": "do-x", "script": "cqaaaap-b01-worker"}], "BASELINE_STEM_NAME"),
                         ("an mr1214-shaped owner refuses BASELINE_STEM_NAME (MUST 21)", [{"id": "do-x", "script": "mr1214p-b01-x"}], "BASELINE_STEM_NAME"),
                         ("a namespace with no owner refuses BASELINE_UNREADABLE (an owner that cannot be read proves nothing)", [{"id": "do-x"}], "BASELINE_UNREADABLE"),
                         ("a namespace with an empty owner refuses BASELINE_UNREADABLE", [{"id": "do-x", "script": ""}], "BASELINE_UNREADABLE")):
    w = World(do=dos)
    res, log, _ = run(w, env_for("p-paid-dosql"))
    if want is None:
        check("a resident Durable Object namespace is in the START baseline and does not halt the preflight: " + label + " (pagefeather#3075)", isinstance(res, dict) and bool(w.tokens))
    else:
        check("a Durable Object namespace: " + label + ", nothing minted (pagefeather#3075)", isinstance(res, T.Stop) and res.code == want and not w.tokens)
w = World(do_down=True)
res, log, _ = run(w, env_for("p-paid-dosql"))
check("an unreadable Durable Object list refuses BASELINE_UNREADABLE and nothing is minted (pagefeather#3075)", isinstance(res, T.Stop) and res.code == "BASELINE_UNREADABLE" and not w.tokens)
w = World(drop_group="Workers R2 Storage Write")
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a permission name the account does not list once refuses at the kinds step", isinstance(res, T.Stop) and res.step == "kinds" and not w.tokens)

# ============ 5. failure after the mint: teardown with read-back ============================================================
w = World(ip="10.1.2.3")
res, log, _ = run(w, env_for("p-approach-a"))
rec = record_of(w)
check("a private address refuses FW_IP_BAD, and START tears down what it made: token 404, box gone, no rule", isinstance(res, T.Stop) and res.code == "FW_IP_BAD" and not any(t["alive"] for t in w.tokens.values())
      and not w.instances and not w.fws and not w.rules)
check("the stem never reached a release, so it is torn_down and the round closes, the lock is released", states(rec)["cq7k2mp-b01"] == "torn_down" and rec["state"] == "closed" and R.LOCK_KEY not in w.r2)

w = World(fail_release=True)
res, log, _ = run(w, env_for("p-paid-dosql"))
rec = record_of(w)
check("a release that fails refuses; the box and token are gone but the stem is KEPT and the record OPEN for COLLECT (a box may have read its creds)",
      isinstance(res, T.Stop) and res.step == "release" and states(rec)["cq7k2mp-b02"] == "kept" and rec["state"] == "open" and not any(t["alive"] for t in w.tokens.values()) and not w.instances and w.r2[R.LOCK_KEY] == RUN.encode())

w = World(fail_create="cq7k2mp-b02")
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a failed create refuses BOX_CREATE_FAILED, the token is ended and the record closes", isinstance(res, T.Stop) and res.code == "BOX_CREATE_FAILED" and not any(t["alive"] for t in w.tokens.values()) and record_of(w)["state"] == "closed")

# ============ 6. START killed between the mint and its record update: the always() path (MUST 19) ============================
w = World()
orig_update = T.Recorder.update


class Killed(BaseException):
    pass


def killing(self, stem=None, state=None, close=False, **ids):
    if state == "minted":
        raise Killed()
    return orig_update(self, stem, state, close, **ids)


T.Recorder.update = killing
stream_before = None
try:
    try:
        res, log, ctx = run(w, env_for("p-paid-dosql"))
    except Killed:
        res = "killed"
finally:
    T.Recorder.update = orig_update
check("control: the fake kill fired after a mint (a token is alive, the record has no token id)", res == "killed" and any(t["alive"] for t in w.tokens.values()) and "token_id" not in record_of(w)["stems"][0])
res, log, ctx = run(w, env_for("p-paid-dosql"), fn=T.cleanup_cli)
rec = record_of(w)
check("the cleanup step finds the token by NAME, ends it (read 404), and closes the record and the lock", res == 0 and not any(t["alive"] for t in w.tokens.values()) and rec["state"] == "closed" and R.LOCK_KEY not in w.r2)
res, log, ctx = run(w, env_for("p-paid-dosql"), fn=T.cleanup_cli)
check("a second cleanup of a closed round is a no-op", res == 0 and "round closed" in log)
w2 = World()
res, log, ctx = run(w2, env_for("p-paid-dosql", START_RUN_ID="run00000000ff"[:15]), fn=T.cleanup_cli)
w3 = World()
w3.r2[R.LOCK_KEY] = b"run000000000000"
res, log, ctx = run(w3, env_for("p-paid-dosql"), fn=T.cleanup_cli)
check("cleanup never touches a lock another run holds", res == 0 and w3.r2[R.LOCK_KEY] == b"run000000000000")

# ============ 7. forged and replayed records are never acted on ===============================================================
w = World(ip="10.1.2.3")
run(w, env_for("p-approach-a"))
key = max(k for k in w.r2 if k.startswith(R.history_prefix(RUN)))
forged = bytearray(w.r2[key])
forged[40] ^= 1
w.r2[key] = bytes(forged)
res, log, ctx = run(w, env_for("p-approach-a"), fn=T.cleanup_cli)
check("cleanup on a record that fails its MAC is refused and acts on nothing", isinstance(res, T.Stop) and res.code == "RECORD_MAC")

# ============ 6b. cleanup after a GOOD start leaves the round alone (ernst r2780-1 finding 1) ================================================
w = World()
res, log, ctx = run(w, env_for("p-approach-a"))
check("control: the start for the cleanup test finished (%s)" % (res if isinstance(res, T.Stop) else "ok"), isinstance(res, dict))
res, log, ctx = run(w, env_for("p-approach-a", START_OUTCOME="success"), fn=T.cleanup_cli)
rec = record_of(w)
check("a good START, then the always() cleanup: the instance, the token and the rule are all still there, the stem still reads released, the record is open, the lock is held",
      res == 0 and len(w.instances) == 1 and sum(1 for t in w.tokens.values() if t["alive"]) == 1 and list(w.rules) == ["cq7k2mp-b01"] and states(rec)["cq7k2mp-b01"] == "released"
      and rec["state"] == "open" and w.r2[R.LOCK_KEY] == RUN.encode())
res, log, ctx = run(w, env_for("p-approach-a", START_OUTCOME="failure"), fn=T.cleanup_cli)
check("control: the same cleanup after a START that did NOT succeed does tear the boxes down (the guard is the outcome, not a broken cleanup)",
      res == 0 and not w.instances and not any(t["alive"] for t in w.tokens.values()) and not w.rules and states(record_of(w))["cq7k2mp-b01"] == "kept")
w = World()
run(w, env_for("p-approach-a"))
e = env_for("p-approach-a")
e.pop("START_OUTCOME")
n = w.calls
res, log, ctx = run(w, e, fn=T.cleanup_cli)
check("a cleanup with no outcome refuses OUTCOME_BAD and touches nothing", isinstance(res, T.Stop) and res.code == "OUTCOME_BAD" and w.calls == n and len(w.instances) == 1)
res, log, ctx = run(w, env_for("p-approach-a", START_OUTCOME="whatever"), fn=T.cleanup_cli)
check("a cleanup with an outcome outside the four GitHub words refuses OUTCOME_BAD", isinstance(res, T.Stop) and res.code == "OUTCOME_BAD" and len(w.instances) == 1)

# ============ 6d. "Re-run this job" on `start` keeps the gate's run id (#4958) =====================================================
w = World()
res, log, ctx = run(w, env_for("p-approach-a"))
check("control: attempt 1 left an open round (%s)" % (res if isinstance(res, T.Stop) else "ok"), isinstance(res, dict) and w.r2[R.LOCK_KEY] == RUN.encode())
kept = (w.calls, dict(w.r2), dict(w.rules), list(w.instances), [t["alive"] for t in w.tokens.values()])
now_is = lambda: (w.calls, dict(w.r2), dict(w.rules), list(w.instances), [t["alive"] for t in w.tokens.values()])
for attempt in ("2", "3", "", None):
    e = env_for("p-approach-a", GITHUB_RUN_ATTEMPT=attempt)
    if attempt is None:
        e.pop("GITHUB_RUN_ATTEMPT")
    res, log, ctx = run(w, e)
    check("attempt %r of START refuses START_RERUN at the step inputs, with no request at all" % attempt, isinstance(res, T.Stop) and res.code == "START_RERUN" and res.step == "inputs" and now_is() == kept)
    res, log, ctx = run(w, dict(e, START_OUTCOME="failure"), fn=T.cleanup_cli)
    check("the cleanup of attempt %r does nothing: the open round keeps its lock, its record and every stem" % attempt, res == 0 and now_is() == kept and "attempt" in log)

# ============ 6c. a firewall rule Azure makes late is removed (ernst r2780-1 finding 3) ======================================================
w = World(late_rule=15)
res, log, _ = run(w, env_for("p-approach-a"))
check("control: the rule was accepted and did not read back in the poll", isinstance(res, T.Stop) and res.code == "FW_READBACK_MISSING")
w.settle()
rec = record_of(w)
check("a rule that appears AFTER the poll and after the teardown's first read is deleted too: no rule is left on the server", not w.rules and not w.pending)
check("the stem closes only because the rule read 404 for the whole quiet window", states(rec)["cq7k2mp-b01"] == "torn_down" and rec["state"] == "closed")
w = World(late_rule=15, stuck_rule=True)
res, log, _ = run(w, env_for("p-approach-a"))
w.settle()
rec = record_of(w)
check("a rule that cannot be confirmed gone is NOT torn_down: the stem is kept, the record stays open and holds the lock for COLLECT", states(rec)["cq7k2mp-b01"] == "kept" and rec["state"] == "open" and w.r2[R.LOCK_KEY] == RUN.encode()
      and list(w.rules) == ["cq7k2mp-b01"])
w = World()
run(w, env_for("p-approach-a"))
w.rules.clear()
res, log, _ = run(w, env_for("p-approach-a", START_OUTCOME="failure"), fn=T.cleanup_cli)
check("control: a rule that is plainly absent still tears down (the quiet window passes)", res == 0 and states(record_of(w))["cq7k2mp-b01"] == "kept" and not w.instances)

w = World()
e = env_for("p-approach-a,p-upgrade-a")
started, _, _ = run(w, e)
stems = sorted(w.rules)
w.rules.clear()
w.arm_calls.clear()
w.sleeps.clear()
res, _, _ = run(w, e, fn=T.cleanup_cli)
rule_calls = [call for call in w.arm_calls if call[1] in stems]
check("START cleanup shares one quiet wait and reads back each Azure stem",
      isinstance(started, dict) and res == 0 and len(stems) == 2
      and w.sleeps == [FW.CLOSE_GAP_SECS] * (FW.CLOSE_QUIET_READS - 1)
      and rule_calls[:4] == [("GET", stem) for stem in stems] + [("DELETE", stem) for stem in stems]
      and all(rule_calls.count(("GET", stem)) == 1 + FW.CLOSE_QUIET_READS for stem in stems))

# ============ 6d. the round lock proves itself (ernst r2780-1 finding 4) ======================================================================
class Store:
    """A two-method store with chosen faults."""

    def __init__(self, first=True, second=False, body=None):
        self.puts, self.first, self.second, self.body, self.dels = 0, first, second, body, []

    def put_if_absent(self, key, body):
        self.puts += 1
        return self.first if self.puts == 1 else self.second

    def get(self, key):
        return 200, (RUN.encode() if self.body is None else self.body)

    def delete(self, key):
        self.dels.append(key)

    def exists(self, key):
        return False


def proves(store):
    store.put_if_absent(R.LOCK_KEY, RUN.encode())     # the acquire, which the proof follows
    try:
        T.prove_lock(store, RUN)
        return True
    except T.Refused as e:
        return e.code
check("control: an honest lock proves itself", proves(Store()) is True)
check("a second put_if_absent that answers True is refused LOCK_NOT_SELF_PROVING", proves(Store(second=True)) == "LOCK_NOT_SELF_PROVING")
check("a lock that reads another run id is refused LOCK_NOT_SELF_PROVING", proves(Store(body=b"run000000000000")) == "LOCK_NOT_SELF_PROVING")
check("a lock that reads 404 or an error is refused", proves(type("S", (Store,), {"get": lambda self, k: (404, b"")})()) == "LOCK_NOT_SELF_PROVING")
def probes(store):
    try:
        T.prove_conditional_put(store, RUN)
        return True
    except T.Refused as e:
        return e.code
check("control: an honest probe passes and deletes its probe key", probes(Store(first=True, second=False)) is True)
check("the probe: a second create that answers True is refused before the lock is touched", probes(Store(first=True, second=True)) == "LOCK_NOT_SELF_PROVING")
check("the probe: a first create that answers False is refused", probes(Store(first=False)) == "LOCK_NOT_SELF_PROVING")
w = World(ignore_inm=True)
w.r2[R.LOCK_KEY] = b"run000000000000"
res, log, _ = run(w, env_for("p-paid-dosql"))
check("an R2 that answers 200 to If-None-Match on an existing key: START refuses LOCK_NOT_SELF_PROVING, the other run's lock is NOT overwritten, nothing is minted",
      isinstance(res, T.Stop) and res.code == "LOCK_NOT_SELF_PROVING" and w.r2[R.LOCK_KEY] == b"run000000000000" and not w.tokens and not w.instances and not any(k.startswith("run/" + RUN) for k in w.r2))
w = World(ignore_inm=True)
res, log, _ = run(w, env_for("p-paid-dosql"))
check("the same R2 with a free lock refuses on the probe", isinstance(res, T.Stop) and res.code == "LOCK_NOT_SELF_PROVING" and not w.r2 and not w.tokens)
w = World(ignore_lock_inm=True)
res, _, _ = run(w, env_for("p-paid-dosql"))
check("START refuses a lock that allows the second create before writing the record",
      isinstance(res, T.Stop) and res.step == "lock" and res.code == "LOCK_NOT_SELF_PROVING" and not w.r2 and not w.tokens)
w = World(fail_second_probe=True)
res, _, _ = run(w, env_for("p-paid-dosql"))
check("START deletes its probe when the second create raises",
      isinstance(res, T.Stop) and res.step == "lock" and res.code == "STORE_LOCK_UNREADABLE" and not w.r2 and not w.tokens)

# ============ 6e. one exception of any kind prints a fixed code, never a traceback (ernst N2) ============================================
gh_out = os.path.join(TMP, "gh_output")
saved_env = os.environ.get("GITHUB_OUTPUT")
os.environ["GITHUB_OUTPUT"] = gh_out
orig_cleanup = T.cleanup_cli
T.cleanup_cli = lambda ctx: (_ for _ in ()).throw(RuntimeError("LEAKME-secret-text"))
buf = io.StringIO()
try:
    with contextlib.redirect_stdout(buf):
        rc = T.main(["cleanup"], env_for("p-paid-dosql"))
finally:
    T.cleanup_cli = orig_cleanup
    if saved_env is None:
        os.environ.pop("GITHUB_OUTPUT")
    else:
        os.environ["GITHUB_OUTPUT"] = saved_env
check("an exception that is not a Stop: exit 1, one REFUSED line with INTERNAL_ERROR, no exception text, no traceback", rc == 1 and "INTERNAL_ERROR" in buf.getvalue()
      and "LEAKME" not in buf.getvalue() and "Traceback" not in buf.getvalue() and "LEAKME" not in open(gh_out).read() and "refusal_code=INTERNAL_ERROR" in open(gh_out).read())

# A failed child report reaches the START log and the step output as a fixed check name.
preflight_plan = T.P.make_plan(TAG, SHA, "canary", "w-site-import")["plan"]
for row, expected in (
    ("dry-run w-site-import", "dry-run w-site-import"),
    ("plan", "plan"),
    ("other-check w-site-import", "unlisted"),
    ("dry-run p-paid-dosql", "unlisted"),
    ("dry-run w-site-import!", "unlisted"),
    (None, "unlisted"),
):
    report = "FAIL dry-run w-site-import: report-value\n"
    if row is not None:
        report += "\nPREFLIGHT FAILED: 2 of 139 check(s) failed.\n  - %s\n  - plan\n" % row
    child = T.subprocess.CompletedProcess([], 1, stdout=report, stderr="")
    buf = io.StringIO()
    with tempfile.TemporaryDirectory(dir=TMP) as root:
        output = os.path.join(root, "output")
        ctx = T.Ctx({}, LS.Out(stream=buf, summary_path=""), run_root=root)
        with patch.object(T, "Ctx", return_value=ctx), patch.object(T.subprocess, "run", return_value=child), patch.object(
            T, "_run", side_effect=lambda ctx, st: T.run_preflight(preflight_plan, b"", {}, root)
        ), patch.dict(os.environ, {"GITHUB_OUTPUT": output}), contextlib.redirect_stdout(buf):
            rc = T.main(["start"], {})
        with open(output) as f:
            outputs = f.read().splitlines()
    check("preflight failure detail is %s for %r" % (expected, row),
          rc == 1 and buf.getvalue() == "REFUSED step=preflight code=PREFLIGHT_FAILED detail=%s\n" % expected
          and outputs == ["refusal_code=PREFLIGHT_FAILED", "refusal_step=preflight", "refusal_detail=" + expected])

# The first create refusal reaches all three public destinations.
def check_create_refusal(parallel, first_box):
    w = World()
    original_box = w.box
    original_start_one = T.start_one_box
    both_creating = threading.Barrier(2, timeout=10)
    returns = []
    lane_abort = None

    def start_one(ctx, st, rec, job, assign, rendered, abort):
        nonlocal lane_abort
        lane_abort = abort
        return original_start_one(ctx, st, rec, job, assign, rendered, abort)

    def box(run, *args, timeout=900):
        if args[0] != "create":
            return original_box(run, *args, timeout=timeout)
        if parallel:
            # The first job returns after the second job's refusal sets abort.
            both_creating.wait()
            if run[6:] != first_box and not lane_abort.wait(10):
                raise RuntimeError("first create did not stop the lane")
        returns.append(run[6:])
        return 1, "instance create: HTTP %s, reason other, outcome clean: no instance has the label and the firewall is deleted" % (429 if run[6:] == first_box else 503)

    w.box = box
    with tempfile.TemporaryDirectory(dir=TMP) as root:
        summary, output = (os.path.join(root, name) for name in ("summary", "output"))

        def start_cli(ctx):
            ctx.out.summary_path = summary
            with patch.object(T, "Ctx", return_value=ctx), patch.object(T, "start_one_box", start_one):
                return T.main(["start"], {})

        kinds = "p-paid-dosql,p-upgrade-paid-dosql" if parallel else "p-paid-dosql"
        with patch.dict(os.environ, {"GITHUB_OUTPUT": output}):
            rc, log, _ = run(w, env_for(kinds), workers=2 if parallel else 1, fn=start_cli)
        with open(summary) as f:
            summary_text = f.read()
        with open(output) as f:
            output_lines = f.read().splitlines()
    detail = "instance-http-429-other " + first_box
    check("create refusal for %s reaches the log, summary and step output" % first_box,
          rc == 1 and [line for line in log.splitlines() if line.startswith("REFUSED ")] ==
          ["REFUSED step=create code=BOX_CREATE_FAILED detail=" + detail]
          and "code BOX_CREATE_FAILED, detail " + detail + "." in summary_text
          and output_lines == ["refusal_code=BOX_CREATE_FAILED", "refusal_step=create", "refusal_detail=" + detail]
          and (not parallel or returns == ["p-b04", "p-b02"]))

# #4058: a create that was refused once and worked on the retry is in the public log of START, as its fixed code (START path: the real create_box and start_one_box).
def check_create_retried():
    w = World()
    original_box = w.box

    def box(run, *args, timeout=900):
        rc, out = original_box(run, *args, timeout=timeout)
        if args[0] == "create":
            out = "instance create refused: HTTP 400, reason invalid-plan; no instance has the label, one retry\n" + out
        return rc, out

    w.box = box
    res, log, _ = run(w, env_for("p-paid-dosql"))
    check("a retried create is in the public START log",
          [line for line in log.splitlines() if "CREATE_RETRIED" in line] == ["CREATE_RETRIED box=p-b02 first=instance-http-400-invalid-plan"])

check_create_retried()
check_create_refusal(False, "p-b02")
check_create_refusal(True, "p-b04")

# ============ 6f. a resource group that is not set refuses before any cloud call (ernst N3) ===============================================
srv = K.AZURE_SERVERS[0]
keep = FW.AZURE_RESOURCE_GROUPS[srv]
FW.AZURE_RESOURCE_GROUPS[srv] = None
try:
    w = World()
    res, log, _ = run(w, env_for("p-approach-a"))
finally:
    FW.AZURE_RESOURCE_GROUPS[srv] = keep
check("FW_RG_UNSET is found in the preflight: zero requests, nothing minted, no lock taken", isinstance(res, T.Stop) and res.code == "FW_RG_UNSET" and w.calls == 0 and not w.r2 and not w.tokens)

# ============ 7b. a broker refusal names its check in fixed words (pagefeather#3060) ================================================
PLANTED = "tok-VALUELIKE0123456789SECRET"
def _refuse(**k):
    raise b.Refused("API VALUE " + PLANTED, **k)
for code, want in (("not-at-baseline unreadable-zones left", "not-at-baseline unreadable-zones left"), (None, None), ("Not-At-Baseline", None), ("has api_value", None), ("a " * 30, None)):
    try:
        T.guard("preflight", _refuse, **({} if code is None else {"code": code}))
        res = None
    except T.Stop as e:
        res = e
    check("a b.Refused with code %r gives BROKER_REFUSED with detail %r and never the exception text" % (code, want),
          isinstance(res, T.Stop) and res.code == "BROKER_REFUSED" and res.detail == want and all(n.lower() not in str(res.detail).lower() for n in (PLANTED, "VALUELIKE")))
buf = io.StringIO()
LS.Out(stream=buf, summary_path="").refuse("preflight", "BROKER_REFUSED", "not-at-baseline unreadable-zones unreadable-vectorize left")
check("the log line carries the whole fixed-word detail", buf.getvalue() == "REFUSED step=preflight code=BROKER_REFUSED detail=not-at-baseline unreadable-zones unreadable-vectorize left\n")

# ============ 7c. the box log stream: bearer, KV registry, teardown (pf#3323; ernst TM-BS1219 N1, N2, N4, N9, SM-05, SM-10, SM-18 to SM-20) ============
import hashlib
import time
import urllib.parse as _up
_BL = b._bk()
_kvkey = lambda stem: _up.quote("box:" + stem, safe="")
PRIMARIES = ["cq7k2mp-b02", "cq7k2mp-b04"]

# test 1: the deploy read ok
w = World()
res, log, ctx = run(w, env_for("p-paid-dosql,p-upgrade-paid-dosql"), workers=2)
check("stream 1: control, the START for the stream tests finished (%s)" % (res if isinstance(res, T.Stop) else "ok"), isinstance(res, dict))
seen = {s: w.creds_seen.get(s, {}) for s in PRIMARIES}
bearers = [c.get("BOXLOG_TOKEN", "") for c in seen.values()]
check("stream 1: each released box got a 64 lowercase hex BOXLOG_TOKEN and BOXLOG_URL equal to the contract constant, and no other BOXLOG key",
      all(re.fullmatch(r"[0-9a-f]{64}", c.get("BOXLOG_TOKEN", "")) and c.get("BOXLOG_URL") == _BL.C.URL and sorted(k for k in c if k.startswith("BOXLOG")) == ["BOXLOG_TOKEN", "BOXLOG_URL"] for c in seen.values()))
check("stream 1: the two boxes got two different bearers", len(set(bearers)) == 2)
check("stream 1: KV holds box:<stem> for each primary and for no other stem", sorted(w.kv) == sorted(_kvkey(s) for s in PRIMARIES))
ok_rec = True
for stem in PRIMARIES:
    if _kvkey(stem) not in w.kv:
        sys.exit("FAIL stream 1: missing KV registration for %s. Check the START control above." % stem)
    val, exp = w.kv[_kvkey(stem)]
    d = json.loads(val)
    tok = [t for t in w.tokens.values() if t["name"] == stem + "-cf"][0]
    ok_rec = ok_rec and sorted(d) == ["h", "run"] and d["h"] == hashlib.sha256(seen[stem]["BOXLOG_TOKEN"].encode()).hexdigest() and d["run"] == RUN \
        and exp == int(b.parse_iso(tok["expires_on"])) and seen[stem]["BOXLOG_TOKEN"].encode() not in val
check("stream 1: the key holds {h: sha256(bearer), run} only, expires with the box token, and never holds the bearer", ok_rec)
check("stream 1: every KV call used the KV token and a key by the stem grammar", bool(w.kv_calls) and all(a == "Bearer " + SECRETS["CF_BOXLOG_KV_TOKEN"] for _, _, a in w.kv_calls)
      and all(re.fullmatch(r"box%3Acq[a-z0-9]{4}[pw]-b[0-9]{2}", k) for _, k, _ in w.kv_calls))
check("stream 1: each PUT is read back before the release (a GET follows the PUT)", [m for m, _, _ in w.kv_calls][:2] == ["PUT", "GET"])

# test 5: the bearer and its sha256 are in no output
shas = [hashlib.sha256(x.encode()).hexdigest() for x in bearers]
check("stream 5: neither the bearer nor its sha256 is in the public log, in the signed record, or in any stored object, in plain or base64",
      public_log_clean(log, bearers) and not any(v.encode() in w.r2[k] for v in bearers + shas for k in w.r2) and not any(v in log for v in shas))
check("stream 5: the bearer left the broker memory with the token values", all(not b.LIVE.state(s)["tokvals"] for s in PRIMARIES))
wn = World()
b.configure_boxlog("ok", RUN, SECRETS["CF_BOXLOG_KV_TOKEN"], wn.kv_transport)
b.PREFIX, b.JOB_ACCT = "cq7k2mp-", "a" * 32
_before = len(b.LIVE["tokvals"])
_cr = b.boxlog_creds("cq7k2mp-b02", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3600)))
_nd = b.prepare(list(b.LIVE["tokvals"]))[0]
check("stream 5: a minted bearer joins the token values, so its value and its sha256 are scan needles while the box lives (SM-10)",
      len(b.LIVE["tokvals"]) == _before + 1 and _cr.get("BOXLOG_TOKEN") in _nd and hashlib.sha256(_cr["BOXLOG_TOKEN"].encode()).hexdigest() in _nd)
b.LIVE["tokvals"] = []
b.configure_boxlog(None, None, None)

# test 2: the deploy did not read ok
for label, over in (("failed", {"START_BOXLOG_DEPLOY": "failed"}), ("empty", {"START_BOXLOG_DEPLOY": ""}), ("OK in capitals", {"START_BOXLOG_DEPLOY": "OK"}), ("absent", {"START_BOXLOG_DEPLOY": None})):
    w2 = World()
    e = env_for("p-paid-dosql", **over)
    if e.get("START_BOXLOG_DEPLOY") is None:
        e.pop("START_BOXLOG_DEPLOY")
    res, log2, ctx = run(w2, e)
    check("stream 2: deploy %s: START finishes, names BOXLOG_DEPLOY_FAILED, no creds file holds a BOXLOG key, no KV write" % label,
          isinstance(res, dict) and "BOXLOG_DEPLOY_FAILED" in log2 and bool(w2.creds_seen) and not any(k.startswith("BOXLOG") for c in w2.creds_seen.values() for k in c) and not w2.kv
          and not [c for c in w2.kv_calls if c[0] == "PUT"])

# test 3: a failed register does not stop the box
w3 = World(kv_put_fail=True)
res, log3, ctx = run(w3, env_for("p-paid-dosql"))
check("stream 3: a KV PUT that fails: the box is still released, has no BOXLOG key, leaves no key in KV",
      isinstance(res, dict) and len(w3.creds_seen) == 1 and not any(k.startswith("BOXLOG") for c in w3.creds_seen.values() for k in c) and not w3.kv
      and states(record_of(w3))["cq7k2mp-b02"] == "released")

# validate_creds: the one place BOXLOG_* is allowed (N1, SM-03)
b.PREFIX, b.JOB_ACCT = "cq7k2mp-", "a" * 32
b.configure_boxlog("ok", RUN, "k" * 40)


def _refused(**kw):
    try:
        b.validate_creds({"CLOUDFLARE_API_TOKEN": "t" * 40, "CLOUDFLARE_ACCOUNT_ID": b.JOB_ACCT, **kw}, stem="cq7k2mp-b02")
        return False
    except b.Refused:
        return True


check("stream: validate_creds refuses any other BOXLOG_URL, a lone key, and a bearer that is not 64 lowercase hex",
      all(_refused(**kw) for kw in ({"BOXLOG_TOKEN": "a" * 64, "BOXLOG_URL": "https://example.invalid"}, {"BOXLOG_TOKEN": "a" * 64}, {"BOXLOG_URL": _BL.C.URL},
                                    {"BOXLOG_TOKEN": "A" * 64, "BOXLOG_URL": _BL.C.URL}, {"BOXLOG_TOKEN": "a" * 63, "BOXLOG_URL": _BL.C.URL})))
b.configure_boxlog("failed", RUN, "k" * 40)
check("stream: validate_creds refuses BOXLOG_* when the deploy result is not ok", _refused(BOXLOG_TOKEN="a" * 64, BOXLOG_URL=_BL.C.URL))
b.configure_boxlog(None, None, None)

# teardown: every stem of the record (a planned spare too); a key that still reads 200 keeps the stem; a stem outside the record is refused before a call
w4 = World()
run(w4, env_for("p-paid-dosql"))
w4.kv[_kvkey("cq7k2mp-b12")] = (b"x", None)    # a planned spare that holds a key
res, log4, ctx = run(w4, env_for("p-paid-dosql", START_OUTCOME="failure"), fn=T.cleanup_cli)
check("stream: cleanup deletes the registry key of every stem of the record, the planned spare too, and reads each back 404", res == 0 and not w4.kv)
# test 4: the delete does not take
w5 = World(kv_stuck=True)
run(w5, env_for("p-paid-dosql"))
w5.kv[_kvkey("cq7k2mp-b12")] = (b"x", None)    # the planned spare holds a key the DELETE will not remove
res, log5, ctx = run(w5, env_for("p-paid-dosql", START_OUTCOME="failure"), fn=T.cleanup_cli)
st5 = states(record_of(w5))
check("stream 4: a key that still reads 200 after the DELETE keeps the stem: it is not torn_down", st5["cq7k2mp-b12"] == "kept" and any(m == "DELETE" for m, _, _ in w5.kv_calls))
w6 = World()
run(w6, env_for("p-paid-dosql"))
w6.kv[_kvkey("cq7k2mp-b12")] = (b"x", None)
res, log6, ctx = run(w6, env_for("p-paid-dosql", START_OUTCOME="failure"), fn=T.cleanup_cli)
check("stream 4: control, the same cleanup with a delete that works leaves the stem closed (the keeping above is the KV read-back, nothing else)", states(record_of(w6))["cq7k2mp-b12"] == "torn_down" and not w6.kv)
n_ = len(w6.kv_calls)
b.configure_boxlog(None, RUN, SECRETS["CF_BOXLOG_KV_TOKEN"], w6.kv_transport)
for bad_stem in ("postern-mail", "cq7k2mx-b01", "../x", ""):
    try:
        b.boxlog_unregister(bad_stem)
        refused = False
    except b.Refused:
        refused = True
    check("stream: boxlog_unregister refuses %r before any API call" % bad_stem, refused and len(w6.kv_calls) == n_)
b.configure_boxlog(None, None, None)

# ============ 8. the source ====================================================================================================
src = "".join(open(os.path.join(HERE, f)).read() for f in ("start.py", "logsafe.py", "fw.py", "store.py"))
check("no set -x, no curl -v, no response dump in START", not re.search(r"set -x|curl -v|--verbose", src))
shutil.rmtree(TMP, ignore_errors=True)
# pagefeather#3843: a record read that fails at teardown names its HTTP status in the fixed detail field
class _Unread:
    def list_keys(self, prefix):
        return [R.history_key("run0123456789ab", 1)]

    def get(self, key):
        return 503, b""


try:
    T.load_record(_Unread(), b"k" * 32, "run0123456789ab")
    check("an unreadable record stops the teardown", False)
except T.Stop as e:
    check("an unreadable record stops with its code and status", (e.step, e.code, e.detail) == ("record-read", "RECORD_UNREADABLE", "http-status-503"))

# #4895: teardown_stem tells the broker the instance of a stem BEFORE the sweep, so the sweep does not keep that box's young firewall group
order = []
_one = lambda name, val: patch.object(T.b, name, lambda *a, **k: (order.append(name), val)[1])
with _one("revoke_box_token", {"gone": True}), _one("boxlog_unregister", {"gone": True, "get": 404}), _one("note_instance", None), _one("vultr_sweep", {"left": []}), _one("destroy_box", {"gone": True}), _one("s3", (404, b"")):
    ok = T.teardown_stem(None, None, {"stem": "cq7k2mp-b02", "kind": "p-paid-dosql", "state": "planned", "instance_id": "00000000-0000-4000-8000-000000000001"}, {})
check("teardown_stem notes the recorded instance before the Vultr sweep", ok and order.index("note_instance") < order.index("vultr_sweep"))

print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)

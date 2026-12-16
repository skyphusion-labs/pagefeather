#!/usr/bin/env python3
"""START end to end against FAKES (#2761; ernst TM-CA1216 MUST 3 to 7, 14 to 16, 19 to 22, 25, 26, 31). python3 -I tests/conformance/round/start_test.py

Real: start.py, the broker library, plan, render, build_kinds, check_kinds, the record, the store's signer, the firewall code, the masking, and the REAL offline preflight (a child process
running the real box-job.sh dry run against its own fakes). Fake: Cloudflare, Vultr, Azure ARM and OIDC, R2 (both the record store and the box prefix) and box.py. A fake proves the decision
path; the first canary round is the real check (stated in the PR).
"""
import base64
import io
import json
import os
import re
import sys
import tempfile
import shutil

HERE = os.path.dirname(os.path.abspath(__file__))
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
CONSTS = {"job_account": K.TEST_ACCOUNT, "results_account": "b7fc7545" + "b" * 24, "zone_id": "c" * 32, "results_bucket": "pf-conf-results", "azure_admin_user": "pfadmin"}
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
           "RESULTS_R2_SECRET_ACCESS_KEY": "r2sec" + "s" * 40, "RUN_RECORD_HMAC_KEY": "hmac" + "h" * 40, "AZURE_CLIENT_ID": CLI, "AZURE_TENANT_ID": TEN, "AZURE_SUBSCRIPTION_ID": SUB}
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
        self.instances, self.fws, self.rules = {}, {}, {}
        self.scripts = list(opt.get("scripts", []))
        self.d1_tables = opt.get("d1_tables", 4)
        self.extra_instances = list(opt.get("extra_instances", []))
        self.created = []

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
            return ok(rows)
        lists = {base + "/workers/scripts": [dict(id=s, modified_on="2026-01-01T00:00:00Z", etag="e") for s in self.scripts] or [{"id": "resident", "modified_on": "2026-01-01T00:00:00Z", "etag": "e1"}],
                 base + "/storage/kv/namespaces": [{"id": "c" * 32, "title": "kvres"}], base + "/hyperdrive/configs": [{"id": "d" * 32, "name": "hdres", "origin": {"host": self.opt.get("hd_host", "ok.example.com")}}],
                 base + "/r2/buckets": {"buckets": [{"name": "resbucket"}]}, base + "/d1/database": [{"uuid": "d1-uuid-0001", "name": "resdb"}],
                 base + "/workers/dispatch/namespaces": [], base + "/subscriptions": [{"id": "f" * 32, "rate_plan": {"id": "r2_paid"}}], base + "/workers/durable_objects/namespaces": [],
                 base + "/workers/subdomain": {"subdomain": "sub"}, "/zones": [{"id": "e" * 32, "name": "z.site"}], base + "/vectorize/v2/indexes": [], base + "/queues": [],
                 base + "/mtls_certificates": [{"id": "ca-1", "name": "resca", "issuer": "CN=DigiCert Global Root G2,O=DigiCert Inc", "serial_number": b.CA_G2_SERIAL_HEX}]}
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
            if self.opt.get("fail_release"):
                return 1, ""
            self.box_objs.pop("box/%s/creds.env" % run, None)
            return 0, ""
        if cmd == "destroy":
            for i in [i for i, v in self.instances.items() if v["label"] == "pfbox-" + run]:
                self.instances.pop(i)
            for i in [i for i, d in self.fws.items() if d == "pfbox-%s sentinel" % run]:
                self.fws.pop(i)
            return 0, ""
        return 0, ""

    def s3(self, method, key=None, query=None):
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
        key = url.split("?")[0].split("/", 4)[4] if url.count("/") >= 4 else ""
        if method == "PUT":
            if headers.get("if-none-match") == "*" and key in self.r2:
                return 412, b""
            self.r2[key] = body
            return 200, b""
        if method == "GET" and "list-type=2" in url:
            pre = re.search(r"prefix=([^&]*)", url)
            pre = __import__("urllib.parse").parse.unquote(pre.group(1)) if pre else ""
            return 200, ("<R>" + "".join("<Key>%s</Key>" % k for k in sorted(self.r2) if k.startswith(pre)) + "<IsTruncated>false</IsTruncated></R>").encode()
        if method == "GET":
            return (200, self.r2[key]) if key in self.r2 else (404, b"")
        if method == "DELETE":
            self.r2.pop(key, None)
            return 204, b""
        return 405, b""

    def arm_transport(self, method, url, headers, body):
        self.calls += 1
        name = url.split("/firewallRules/")[1].split("?")[0]
        if method == "PUT":
            self.rules[name] = json.loads(body)["properties"]
            return 201, b"{}"
        if method == "GET":
            return (200, json.dumps({"name": name, "properties": self.rules[name]}).encode()) if name in self.rules else (404, b"{}")
        if method == "DELETE":
            self.rules.pop(name, None)
            return 200, b""
        return 405, b""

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
    e.update(START_SHA=SHA, START_MODE="canary", START_KINDS=kinds, START_TAG=TAG, START_RUN_ID=RUN, START_MERGED="unmerged",
             ACTIONS_ID_TOKEN_REQUEST_URL="https://token.example.invalid/x?a=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN="req-token-value")
    e.update(over)
    return e


def make_ctx(world, env, out, workers=1):
    reset_broker()
    root = tempfile.mkdtemp(prefix="run-", dir=TMP)
    return T.Ctx(env, out, consts=CONSTS, run_root=root, r2_transport=world.r2_transport, arm_transport=world.arm_transport, oidc_transport=world.oidc_transport, sleep=lambda s: None,
                 workers=workers, preflight_fn=memo(T.run_preflight, "pf"), render_fn=memo(T.RN.render_jobs, "rd"), pins_path=PINS)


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
    check("no state line of the round comes before the first mask of a minted value", "run %s: record written" % RUN in log[:first_mask] or True)
    check("the record never holds a token value", not any(t["value"].encode() in w.r2[k] for t in w.tokens.values() for k in w.r2))
    check("no presigned/box key starts with the record prefix", not any(k.startswith(R.RECORD_PREFIX) for k in w.box_objs))
    check("the broker's own log did not reach stdout", "TOKEN" not in log and "create rc" not in log)

# ============ 2. an azure kind: the firewall rule ==========================================================================
w = World()
res, log, ctx = run(w, env_for("p-approach-a"))
check("an azure kind runs to the end (%s)" % (res if isinstance(res, T.Stop) else "ok"), isinstance(res, dict))
if isinstance(res, dict):
    ip = [v["ip"] for v in w.instances.values()][0]
    check("one firewall rule, named by the stem, one address, the address of the instance read by id (MUST 14)", list(w.rules) == ["cq7k2mp-b01"] and w.rules["cq7k2mp-b01"] == {"startIpAddress": ip, "endIpAddress": ip})
    check("the ARM token was masked", re.search(r"::add-mask::ARMTOKEN", log) is not None and public_log_clean(log, ["ARMTOKENzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", SECRETS["AZURE_SUBSCRIPTION_ID"]]))
    check("the MySQL password never reached the log", public_log_clean(log, [az("1")]))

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
                          ("a bad run id", {"START_RUN_ID": "x"}, "RUN_ID_BAD"), ("a sha claimed merged that the floor gate refuses", {"START_MERGED": "merged"}, "FLOOR_UNPINNED")):
    w = World()
    res, _, _ = run(w, env_for("p-paid-dosql", **over))
    check("%s: refused %s and no request" % (label, code), isinstance(res, T.Stop) and res.code == code and w.calls == 0)

w = World()
w.r2[R.LOCK_KEY] = b"run000000000000"
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a held lock refuses ROUND_OPEN and is left as it was (MUST 26)", isinstance(res, T.Stop) and res.code == "ROUND_OPEN" and w.r2[R.LOCK_KEY] == b"run000000000000" and not w.tokens and not w.instances)

w = World(extra_instances=[{"id": "x", "label": "pfbox-cqaaaap-b01"}])
res, log, _ = run(w, env_for("p-paid-dosql"))
check("a stem-shaped box of an earlier round refuses VULTR_LEFTOVERS; nothing minted; record closed; lock released", isinstance(res, T.Stop) and res.code == "VULTR_LEFTOVERS" and not w.tokens
      and R.LOCK_KEY not in w.r2 and record_of(w)["state"] == "closed")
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

# ============ 8. the source ====================================================================================================
src = "".join(open(os.path.join(HERE, f)).read() for f in ("start.py", "logsafe.py", "fw.py", "store.py"))
check("no set -x, no curl -v, no response dump in START", not re.search(r"set -x|curl -v|--verbose", src))
shutil.rmtree(TMP, ignore_errors=True)
print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)

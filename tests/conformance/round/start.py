#!/usr/bin/env python3
"""START of the automated conformance round (#2761, epic #2758 item 4; ernst TM-CA1216 MUST 3 to 7, 14 to 16, 19 to 22, 25, 26, 31). Stdlib only; `python3 -I`.

  python3 -I start.py gate       first job, NO secret, NO environment: the sha gate (MUST 3), the plan check, the round tag and run id. Writes outputs.
  python3 -I start.py start      the secret job (environment `conformance`): pins, plan, lock, write-ahead record, baseline, mint, create, firewall, release, one signed record.
  python3 -I start.py cleanup    `if: always()` after start: tears down what THIS run made (by its run id), with read-back. COLLECT is the second path.

Every input arrives through `env:` and is matched here (MUST 5). Every secret is checked against its pin BEFORE the first cloud call (MUST 31). A refusal prints a step and a fixed code,
never an exception string (MUST 25e), and START then tears down what it made: the box token by id (read 404), the Azure rule, the box, its creds objects. A box that already read its creds
may have made Cloudflare objects START has no token to delete (it holds no sweep token, SHOULD 3), so its stem stays `kept` and the record stays open for COLLECT. Nothing a box can send reaches
this process as text: START reads a box's `ids.json` (written by box.py) and the Vultr API answer, both through a fixed grammar.

The broker (tests/conformance/broker) is the engine: START composes its steps and adds only what the broker lacks (the record, the lock, the baseline read, the firewall rule, the pins of
START's own secrets, the masking). Tests run the WHOLE of this file against fakes of Cloudflare, Vultr, Azure, R2 and box.py.
"""
import concurrent.futures
import copy
import json
import os
import re
import secrets as _secrets
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BROKER_DIR = os.path.join(os.path.dirname(HERE), "broker")
sys.path.insert(0, HERE)
sys.path.insert(0, BROKER_DIR)
sys.path.insert(0, os.path.dirname(HERE))
import kinds as K  # noqa: E402
from kinds import Refused  # noqa: E402
import plan as P  # noqa: E402
import sha as S  # noqa: E402
import record as R  # noqa: E402
import marker as MARK  # noqa: E402
import rundoc as RD  # noqa: E402
import store as ST  # noqa: E402
import fw as FW  # noqa: E402
import baseline as BL  # noqa: E402
import logsafe as LS  # noqa: E402
import build_kinds as BK  # noqa: E402
import check_kinds as CK  # noqa: E402
import render as RN  # noqa: E402
import broker as b  # noqa: E402
import config as BC  # noqa: E402
import pins  # noqa: E402
from preflight_checks import CHECK_KINDS  # noqa: E402

SECRET_NAMES = ["CF_MINT_TOKEN", "CF_READ_TOKEN", "VULTR_API_KEY", "RESULTS_R2_ACCESS_KEY_ID", "RESULTS_R2_SECRET_ACCESS_KEY", "RUN_RECORD_HMAC_KEY", "CF_BOXLOG_KV_TOKEN",
                "AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID"] + [BC.azure_secret_name(s) for s in K.AZURE_SERVERS]
GH_APP_ID = 6258046      # the conformance GitHub App (a repo constant, never a variable: MUST 31.5); START holds no App key, COLLECT and the results PR use it
AZURE_NAMES = ("AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID")
INPUT_NAMES = ("START_SHA", "START_MODE", "START_KINDS", "START_TAG", "START_RUN_ID", "START_MERGED")
VULTR_CAP_PREFIX = b.BOX_LABEL_PREFIX
STEM_LABEL = re.compile(r"^pfbox-cq[a-z0-9]{4}[pw]-b[0-9]{2}(?: sentinel)?$")
DEADLINE_SLACK_S = 7200
WAIT_ARM_S = 6


class Stop(Exception):
    """A refusal of START: the step and a fixed code. Never carries text from an API, a box or an exception."""

    def __init__(self, step, code, detail=None):
        self.step, self.code, self.detail = step, code, detail
        Exception.__init__(self, "%s %s" % (step, code))


class Ctx:
    """Everything START touches outside itself, injectable. A test passes fakes; the CLI passes the real ones."""

    def __init__(self, env, out, consts=None, run_root=None, r2_transport=None, arm_transport=None, oidc_transport=None, sleep=time.sleep, now=time.time, workers=None,
                 preflight_fn=None, render_fn=None, pins_path=None, repo=None, boxlog_transport=None):
        self.env, self.out, self.consts, self.sleep, self.now = env, out, consts, sleep, now
        self.monotonic = time.monotonic
        self.run_root = run_root or tempfile.mkdtemp(prefix="pf-round-")
        self.r2_transport = r2_transport or ST.urllib_transport
        self.arm_transport = arm_transport or FW.urllib_transport
        self.oidc_transport = oidc_transport or FW.urllib_transport
        self.workers = workers or BC.PARALLEL_BOX_CAP
        self.preflight_fn = preflight_fn or run_preflight
        self.render_fn = render_fn or RN.render_jobs
        self.pins_path = pins_path
        self.boxlog_transport = boxlog_transport   # the KV registry transport (pf#3323); None is the real one
        self.repo = repo or os.path.dirname(os.path.dirname(os.path.dirname(HERE)))


# ---- the inputs (MUST 5) -----------------------------------------------------------------------------------------------
def first_attempt(env):
    """"Re-run job" on `start` keeps the gate job's run id, so a later attempt has the id of a round that may be open: it must not start and must not clean up (#4958). A new START is a new dispatch.
    GitHub sets GITHUB_RUN_ATTEMPT; anything but the exact word "1" reads as a re-run."""
    return env.get("GITHUB_RUN_ATTEMPT") == "1"


def parse_inputs(env):
    """Every dispatch input, matched in code. Returns {sha, mode, kinds, tag, run_id, merged}."""
    try:
        sha = P.parse_sha(env.get("START_SHA"))
        mode = P.parse_mode(env.get("START_MODE"))
        kinds = P.parse_kinds(env.get("START_KINDS") or None)
        tag = P.parse_tag(env.get("START_TAG"))
    except Refused as e:
        raise Stop("inputs", e.code)
    run_id = env.get("START_RUN_ID")
    if not isinstance(run_id, str) or R.RUN_ID_RE.fullmatch(run_id) is None:
        raise Stop("inputs", "RUN_ID_BAD")
    merged = env.get("START_MERGED")
    if merged not in ("merged", "unmerged"):
        raise Stop("inputs", "MERGED_BAD")
    return {"sha": sha, "mode": mode, "kinds": kinds, "tag": tag, "run_id": run_id, "merged": merged}


# ---- the secrets (MUST 31) -----------------------------------------------------------------------------------------------
_PIN_CODES = (pins.E_ABSENT, pins.E_MISMATCH, pins.E_NOPIN, pins.E_BADFILE)


def load_secrets(ctx):
    """Every START secret through pins.load_secrets, all checked before any cloud call. A failure is a fixed code and the secret NAME."""
    try:
        return pins.load_secrets(SECRET_NAMES, ctx.env, ctx.pins_path)
    except b.Refused as e:
        words = str(e).split()
        code = next((c for c in _PIN_CODES if words and words[0].startswith(c)), "PIN_FILE_BAD")
        name = words[1] if len(words) > 1 and re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", words[1]) else None
        raise Stop("pins", code, name)


def start_inputs(secrets, consts):
    """The `inputs` dict of the broker, from the pinned secrets and the repo constants (the same shape as broker.inputs_from_env, with the READ token as the lane's sweep token: START never sweeps)."""
    c = BC.CONSTANTS if consts is None else consts
    for k in ("results_account", "results_bucket", "azure_admin_user"):
        if not c.get(k):
            raise Stop("config", "CONFIG_UNSET", k.upper())
    out = {"mint.tok": secrets["CF_MINT_TOKEN"], "sweep.tok": secrets["CF_READ_TOKEN"], "vultr.key": secrets["VULTR_API_KEY"]}
    out["box.env"] = "BOX_R2_ENDPOINT=https://%s.r2.cloudflarestorage.com\nBOX_R2_BUCKET=%s\nBOX_R2_KEY_ID=%s\nBOX_R2_SECRET=%s\n" % (
        c["results_account"], c["results_bucket"], secrets["RESULTS_R2_ACCESS_KEY_ID"], secrets["RESULTS_R2_SECRET_ACCESS_KEY"])
    for h in BC.round_hosts():
        srv = b.par.host_server(h)
        out[b.azure_admin_name(h)] = "AZ_MYSQL_HOST=%s\nAZ_MYSQL_ADMIN_USER=%s\nAZ_MYSQL_ADMIN_PASSWORD=%s\n" % (h, c["azure_admin_user"], secrets[BC.azure_secret_name(srv)])
    return out


# ---- the record, written ahead and after each step (MUST 15, 19) ------------------------------------------------------------
class Recorder:
    """The run record in R2. ONE write path (record.write_record: exclusive create of the history object of the new counter, step checked by check_advance) and ONE read path
    (record.read_record). One lock: boxes update from threads."""

    def __init__(self, store, key, rec):
        self.store, self.key, self.rec, self.lock = store, key, rec, threading.Lock()

    def write_first(self):
        R.write_record(self.store, self.key, self.rec)

    def update(self, stem=None, state=None, close=False, **ids):
        with self.lock:
            new = copy.deepcopy(self.rec)
            new["counter"] += 1
            for e in new["stems"]:
                if stem is not None and e["stem"] == stem:
                    if state:
                        e["state"] = state
                    e.update(ids)
            if close:
                new["state"] = "closed"
            R.write_record(self.store, self.key, new, self.rec)
            self.rec = new
            return new

    def entry(self, stem):
        return next(e for e in self.rec["stems"] if e["stem"] == stem)


def load_record(store, key, run_id):
    """Read and VERIFY the record of this run (record.read_record: whole chain, MAC, run binding), then the plan rebuilt from its own inputs (ernst #2766 note 3)."""
    try:
        rec = R.read_record(store, key, run_id)
        if rec is not None:
            P.plan_matches_record(rec)
    except Refused as e:
        status = getattr(e, "status", None)
        raise Stop("record-read", e.code, "http-status-%d" % status if type(status) is int else None)
    return rec


# ---- the offline preflight -------------------------------------------------------------------------------------------------
def preflight_detail(report, plan):
    # Read only the first bullet in the final failure summary.
    _, _, summary = ("\n" + report).rpartition("\nPREFLIGHT FAILED: ")
    _, _, bullets = summary.partition("\n")
    first, _, _ = bullets.partition("\n")
    if first.startswith("  - "):
        name = first[4:]
        kind, space, job = name.partition(" ")
        if (LS.DETAIL_RE.fullmatch(name) and kind in CHECK_KINDS
                and (not space or any(job == entry["name"] for entry in plan["jobs"]))):
            return name
    return "unlisted"


def run_preflight(plan, lanes_bytes, kinds_bytes, run_root):
    """The real preflight (tests/conformance/preflight.py) in a child process with a SCRUBBED environment: no secret reaches it. Returns the receipt dict it wrote. kinds_bytes: {lane: bytes}."""
    d = os.path.join(run_root, "preflight-plan")
    os.makedirs(d, mode=0o700, exist_ok=True)
    with open(os.path.join(d, "lanes.json"), "wb") as f:
        f.write(lanes_bytes)
    for ln, data in kinds_bytes.items():
        os.makedirs(os.path.join(d, "lane-" + ln), mode=0o700, exist_ok=True)
        with open(os.path.join(d, "lane-%s" % ln, "kinds.json"), "wb") as f:
            f.write(data)
    with open(os.path.join(d, "plan.json"), "w") as f:
        json.dump(plan, f)
    rp = os.path.join(d, "receipt.json")
    env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "LC_ALL": "C", "HOME": d}   # PATH is not a secret; the runner image and a dev box differ
    if os.environ.get("TMPDIR"):
        env["TMPDIR"] = os.environ["TMPDIR"]
    try:
        r = subprocess.run([sys.executable, "-I", os.path.join(os.path.dirname(HERE), "preflight.py"), "--plan", os.path.join(d, "plan.json"), "--receipt", rp],
                           env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=3000)
    except (OSError, subprocess.SubprocessError):
        raise Stop("preflight", "PREFLIGHT_NOT_RUN")
    with open(os.path.join(d, "report.txt"), "w") as f:     # kept in the private run root, never echoed
        f.write(r.stdout[-20000:] + r.stderr[-5000:])
    if r.returncode != 0 or not os.path.isfile(rp):
        raise Stop("preflight", "PREFLIGHT_FAILED", detail=preflight_detail(r.stdout, plan))
    try:
        return json.load(open(rp))
    except (OSError, ValueError):
        raise Stop("preflight", "PREFLIGHT_RECEIPT_BAD")


# ---- helpers over the broker ------------------------------------------------------------------------------------------------
def _refusal_words(e):
    """The fixed words a broker refusal carries (its `code`), or None. Only a code that matches the detail grammar leaves here; the exception text never does (MUST 25e)."""
    c = getattr(e, "code", None)
    return c if isinstance(c, str) and LS.DETAIL_RE.fullmatch(c) else None


def guard(step, fn, *a, **k):
    """Run one step. Every refusal becomes a Stop with a fixed code; an exception's text is dropped (MUST 25e)."""
    try:
        return fn(*a, **k)
    except Stop:
        raise
    except Refused as e:
        raise Stop(step, e.code)
    except b.Refused as e:
        raise Stop(step, "BROKER_REFUSED", _refusal_words(e))
    except Exception:
        raise Stop(step, "INTERNAL_ERROR")


def lane_of(stem):
    return stem[len("cq0000"):][0]


def instance_id_of(stem):
    """The instance id box.py wrote for this stem, or None. Read through the uuid grammar: nothing else from the file is used."""
    try:
        d = json.load(open(os.path.join(b.S, "state", stem, "ids.json")))
        iid = d.get("instance")
    except (OSError, ValueError, AttributeError):
        return None
    return iid if isinstance(iid, str) and R.INSTANCE_ID_RE.fullmatch(iid) else None


def box_ip(ctx, stem, iid):
    """MUST 14: the address comes from the Vultr API by instance id, and only for the instance whose label is exactly pfbox-<stem>."""
    for _ in range(6):
        c, d = b.vultr_api("GET", "/instances/" + iid)
        inst = (d or {}).get("instance") if c == 200 else None
        if not isinstance(inst, dict) or inst.get("label") != b.BOX_LABEL_PREFIX + stem:
            raise Stop("firewall", "VULTR_INSTANCE_NOT_OURS")
        ip = inst.get("main_ip")
        if ip != "0.0.0.0":
            return FW.validate_ip(ip)
        ctx.sleep(5)
    raise Stop("firewall", "BOX_NO_ADDRESS")


def vultr_leftovers_and_cap(planned):
    """MUST 21, 26: with the lock held no round is open, so a stem-shaped box or firewall group on Vultr is a leftover of a dead round; and live pfbox- instances plus the planned boxes stay under the cap."""
    insts = b.vultr_list("/instances", "instances")
    groups = b.vultr_list("/firewalls", "firewall_groups")
    if any(STEM_LABEL.fullmatch(str(r.get("label") or "")) for r in insts) or any(STEM_LABEL.fullmatch(str(r.get("description") or "")) for r in groups):
        raise Stop("leftovers", "VULTR_LEFTOVERS")
    live = sum(1 for r in insts if str(r.get("label") or "").startswith(VULTR_CAP_PREFIX))
    if live + planned > K.GLOBAL_BOX_CAP:
        raise Stop("leftovers", "VULTR_OVER_CAP")


# ---- teardown (the same function for START's own failure path and for the always() step) ------------------------------------
def teardown_stem(arm, sub, e, pending_rules):
    """Tear down the token (by id first, then by name, absence confirmed by a fresh list), the Azure rule, the box and the R2 objects. Queue any Azure rule that needs a quiet window."""
    stem = e["stem"]
    ok = bool(b.revoke_box_token(stem, e.get("token_id")).get("gone"))
    bl = b.boxlog_unregister(stem)      # pf#3323 N9, SM-18, SM-19: the registry key of EVERY stem of the record, a planned one too; gone only on a 404 read-back
    ok = ok and bl.get("gone") is True and bl.get("get") == 404
    srv = K.BY_NAME[e["kind"]].server
    host = (srv + K.AZURE_DOMAIN) if srv else None
    if host:
        if arm is None:
            ok = ok and e["state"] in ("planned", "minted")        # no ARM login: a stem that never reached a box has no rule
        else:
            g, d = FW.closure_pair(arm, sub)
            r = b.owned_azure_rule_delete(stem, b.par.host_server(host), stem, g, d)
            ok = bool(r.get("gone")) and ok
            if r.get("delete") is None and e["state"] not in ("planned", "minted"):
                # The broker read 404 and sent no DELETE. For a stem that reached its box that read proves nothing: an accepted PUT may finish later (ernst r2780-1 finding 3).
                pending_rules[stem] = host
    iid = e.get("instance_id") or instance_id_of(stem)
    if iid:
        b.note_instance(stem)    # #4895: its firewall group goes now; a stem with no known instance keeps a young group for COLLECT
    sw = b.vultr_sweep(stem, True)
    ok = ok and not sw["left"]
    dz = b.destroy_box(stem, iid)
    ok = bool(dz.get("gone")) and ok
    c, _ = b.s3("GET", R.assert_box_key("box/%s/creds.env" % stem, stem), stem=stem)
    return ok and c == 404


def _marker_word(ctx, code):
    if code == MARK.LOCK_UNREAD:
        ctx.out.say("marker: %s: the marker of this run stays; read run/LOCK before you delete it by hand (runbook, MUST 28)" % code)
    elif code:
        ctx.out.say("marker: %s: delete the open-round marker of this run by hand (runbook, MUST 28)" % code)


def _release(ctx, store, markers, run_id):
    _marker_word(ctx, guard("teardown", MARK.release, store, markers, run_id))


def teardown_round(ctx, run_id, secrets, store, markers, key, arm, sub, rec=None, recorder=None):
    """Tear down what THIS run made. Reads the verified record (or uses `rec`), the verified baseline, configures each lane that holds a live stem. Returns "closed", "open" or "nothing"."""
    rec = rec or load_record(store, key, run_id)
    lock = store.get(R.LOCK_KEY)
    ours = lock[0] == 200 and lock[1] == run_id.encode()
    if rec is None:
        if ours:
            _release(ctx, store, markers, run_id)
            return "closed"
        _marker_word(ctx, guard("teardown", MARK.discard, store, markers, run_id))   # #4764: a START that does not hold the lock takes its own marker back
        return "nothing"
    if rec["state"] == "closed":
        return "closed"
    rc = recorder or Recorder(store, key, rec)
    b.configure_boxlog(None, run_id, secrets["CF_BOXLOG_KV_TOKEN"], ctx.boxlog_transport)   # teardown only deletes: no stream is turned on here
    live = [e for e in rc.rec["stems"] if e["state"] != "torn_down"]
    P.plan_matches_record(rc.rec)
    tag = rc.rec["stems"][0]["stem"][:6]
    # The baseline is written BEFORE the first mint, so its absence proves nothing was minted. With it present a `planned` stem may still own a token (START died between the mint and its record
    # update, MUST 19), so EVERY stem is swept by NAME, whatever the record says.
    c, data = store.get(RD.baseline_key(run_id))
    if c == 200:
        baseline = guard("teardown", RD.open_baseline, run_id, data, key)
        allow = json.dumps({"names": sorted({n for k in K.PERMISSIONS.values() for n in k})})
        pending_rules, pending_states = {}, {}
        try:
            for lane in sorted({lane_of(e["stem"]) for e in live}):
                inputs = start_inputs(secrets, ctx.consts)
                inputs.update({"baseline.json": json.dumps(baseline), "perm_allow.json": allow})
                guard("teardown", b.configure_round, lane, tag, inputs, ctx.run_root, ctx.consts)
                guard("teardown", b.load_round_state)
                for e in [x for x in live if lane_of(x["stem"]) == lane]:
                    stem = e["stem"]
                    gone = guard("teardown", teardown_stem, arm, sub, e, pending_rules)
                    can_finish = gone and e["state"] not in ("released", "ended")
                    if stem in pending_rules:
                        pending_states[stem] = can_finish
                    else:
                        rc.update(stem, "torn_down" if can_finish else "kept")
        finally:
            if pending_rules:
                closed = guard("teardown", FW.close_rules_confirmed, arm, sub, pending_rules, sleep=ctx.sleep)
        if pending_states:
            for stem, can_finish in pending_states.items():
                rc.update(stem, "torn_down" if can_finish and closed[stem] else "kept")
    elif c != 404:
        raise Stop("teardown", "BASELINE_DOC_UNREADABLE")
    for e in [x for x in rc.rec["stems"] if x["state"] == "planned"]:
        rc.update(e["stem"], "torn_down")      # no baseline: nothing was minted
    if all(e["state"] == "torn_down" for e in rc.rec["stems"]):
        rc.update(close=True)
        _release(ctx, store, markers, run_id)
        return "closed"
    return "open"


# ---- the round lock proves itself (MUST 26; ernst r2780-1 finding 4) ----------------------------------------------------------
def prove_conditional_put(store, run_id, probe=None):
    """Before the lock is touched: a key of this run is created, a second create of it must answer False (the `If-None-Match: *` header is honored with this signer), and the key is deleted.
    An R2 that answers True twice would let this run overwrite another run's lock; here that is found on a key nobody else uses."""
    probe = probe or "%s%s/probe" % (R.RECORD_PREFIX, run_id)
    first = store.put_if_absent(probe, run_id.encode("ascii"))
    second = None
    if first is True:
        try:
            second = store.put_if_absent(probe, run_id.encode("ascii"))
        finally:
            store.delete(probe)
    if first is not True or second is not False:
        raise Refused("LOCK_NOT_SELF_PROVING", "the store did not honor a conditional create on a probe key")


def prove_lock(store, run_id):
    """After acquire_lock: a second create of the lock key must answer False and a GET must read this run id. Anything else is a refusal before the record is written."""
    again = store.put_if_absent(R.LOCK_KEY, run_id.encode("ascii"))
    c, body = store.get(R.LOCK_KEY)
    if again is not False or c != 200 or body != run_id.encode("ascii"):
        raise Refused("LOCK_NOT_SELF_PROVING", "the round lock did not prove itself")


# ---- the gate job ------------------------------------------------------------------------------------------------------------
def gate(env, repo, out, new_tag=None, new_run=None):
    """First job, no secret, no environment (MUST 3, 4, 5). The sha is data: it is judged against the clone and never run. Returns the outputs."""
    try:
        sha = P.parse_sha(env.get("START_SHA"))
        mode = P.parse_mode(env.get("START_MODE"))
        kinds = P.parse_kinds(env.get("START_KINDS") or None)
        merged = S.check_sha(repo, sha)
        tag = new_tag or BC.new_tag()
        P.make_plan(tag, sha, mode, kinds)
    except Refused as e:
        raise Stop("gate", e.code)
    return {"merged": merged, "tag": tag, "run_id": new_run or "run" + _secrets.token_hex(6)}


# ---- START ---------------------------------------------------------------------------------------------------------------------
def run_start(ctx):
    out, st = ctx.out, {"arm": None, "sub": None, "store": None, "key": None, "rec": None, "secrets": None, "run_id": None}
    saved_cf, saved_log = b.cf, b.log
    b.cf = LS.masking_cf(b.cf, out)
    b.log = _quiet_log
    try:
        try:
            return _run(ctx, st)
        except Stop as stop:
            out.refuse(stop.step, stop.code, stop.detail)
            _teardown_after(ctx, st, out)
            raise
        except Exception:
            out.refuse("internal", "INTERNAL_ERROR")      # a fixed code, never the exception (MUST 25e)
            _teardown_after(ctx, st, out)
            raise Stop("internal", "INTERNAL_ERROR")
    finally:
        b.cf, b.log = saved_cf, saved_log


def _quiet_log(*a):
    """The broker's log goes to its file on the runner only; stdout is public (MUST 25)."""
    try:
        with open(b.LOG, "a") as f:
            f.write(LS.clip_ids(" ".join(str(x) for x in a)) + "\n")
    except (OSError, TypeError):
        pass


def _record_store(ctx, c, bucket, secrets):
    """The store of one bucket on the results account (`bucket` names the config constant)."""
    return ST.RecordStore("https://%s.r2.cloudflarestorage.com" % c["results_account"], c[bucket], secrets["RESULTS_R2_ACCESS_KEY_ID"], secrets["RESULTS_R2_SECRET_ACCESS_KEY"], ctx.r2_transport)


def _teardown_after(ctx, st, out):
    """START's own failure path (MUST 19: not the only one). Never raises past the original refusal."""
    if not st.get("store") or not st.get("secrets"):
        return
    try:
        r = teardown_round(ctx, st["run_id"], st["secrets"], st["store"], st["markers"], st["key"], st["arm"], st["sub"], recorder=st.get("recorder"))
        out.say("teardown: round %s" % r)
    except Stop as t:
        out.say("teardown stopped at %s code %s: the record stays open for COLLECT" % (t.step, t.code))
    except Exception:
        out.say("teardown stopped: the record stays open for COLLECT")


def _run(ctx, st):
    out = ctx.out
    if not first_attempt(ctx.env):                    # before any cloud call, and before st holds anything the failure path could tear down
        raise Stop("inputs", "START_RERUN")
    inp = parse_inputs(ctx.env)
    st["run_id"] = inp["run_id"]
    if inp["merged"] == "merged" and guard("inputs", S.check_sha, ctx.repo, inp["sha"]) != "merged":
        raise Stop("inputs", "SHA_NOT_MERGED")
    secrets = load_secrets(ctx)                       # MUST 31: before ANY cloud call
    st["secrets"] = secrets
    st["key"] = secrets["RUN_RECORD_HMAC_KEY"]
    deploy = ctx.env.get("START_BOXLOG_DEPLOY")
    b.configure_boxlog(deploy if deploy == "ok" else None, inp["run_id"], secrets["CF_BOXLOG_KV_TOKEN"], ctx.boxlog_transport)   # N4: only the exact word "ok" turns the stream on
    if deploy != "ok":
        out.say("BOXLOG_DEPLOY_FAILED: no box gets a log stream this round")
    result = guard("plan", P.make_plan, inp["tag"], inp["sha"], inp["mode"], inp["kinds"])
    plan, assign, tag = result["plan"], result["assign"], inp["tag"]
    jobs = {j["box"]: j for j in plan["jobs"]}
    rendered = guard("render", ctx.render_fn, plan)
    for j in plan["jobs"]:       # the resource group of every Azure server, before the OIDC login, the lock or any mint (ernst r2780-1 N3)
        if j.get("mysql_host"):
            guard("firewall", FW.rule_url, secrets["AZURE_SUBSCRIPTION_ID"], j["mysql_host"], j["box"])
    if any(j.get("mysql_host") for j in plan["jobs"]):
        env = dict(ctx.env, **{n: secrets[n] for n in AZURE_NAMES})
        token = guard("oidc", FW.oidc_exchange, env, ctx.oidc_transport)
        out.mask(token)
        st["arm"], st["sub"] = FW.Arm(token, ctx.arm_transport), secrets["AZURE_SUBSCRIPTION_ID"]
    c = ctx.consts if ctx.consts is not None else BC.CONSTANTS
    for k in ("results_account", "results_bucket", "marker_bucket", "azure_admin_user"):
        if not c.get(k):
            raise Stop("config", "CONFIG_UNSET", k.upper())
    store = guard("store", _record_store, ctx, c, "results_bucket", secrets)
    markers = guard("store", _record_store, ctx, c, "marker_bucket", secrets)
    st["store"], st["markers"] = store, markers
    guard("lock", prove_conditional_put, store, inp["run_id"])                    # MUST 26: the header works, proven on a key of this run, BEFORE the lock is touched
    guard("marker", prove_conditional_put, markers, inp["run_id"], R.RECORD_PREFIX + "probe/" + inp["run_id"])                # #4764: the same proof on the marker bucket
    now = int(ctx.now())
    deadline = now + max(j["token_ttl_s"] for j in plan["jobs"]) + DEADLINE_SLACK_S
    guard("marker", MARK.create, markers, inp["run_id"], deadline)                # #4764: BEFORE the lock, so a held lock always has a marker
    guard("lock", R.acquire_lock, store, inp["run_id"])                           # MUST 26
    guard("lock", prove_lock, store, inp["run_id"])                               # and the lock reads back as ours, before any record
    stems = P.all_stems(tag, result["meta"]["kinds"])      # primaries, then the spares COLLECT may use (rollins #2762)
    rec = guard("record", R.new_record, inp["run_id"], inp["sha"], inp["mode"], inp["kinds"], stems, now, deadline)
    rc = Recorder(store, st["key"], rec)
    st["recorder"] = rc
    guard("record", rc.write_first)                                                # MUST 19: every stem, before the first mint
    out.say("Run record written, %d stems" % len(stems))

    inputs = start_inputs(secrets, ctx.consts)
    lanes = sorted({j["lane"] for j in plan["jobs"]})
    guard("config", b.configure_round, lanes[0], tag, inputs, ctx.run_root, ctx.consts)
    guard("leftovers", vultr_leftovers_and_cap, len(plan["jobs"]))
    groups_c, groups_d = b.cf(b.readtok("mint.tok"), "GET", b.token_path(b.JOB_TOKEN_SHAPE, "groups", b.JOB_ACCT))
    if groups_c != 200:
        raise Stop("kinds", "GROUPS_UNREADABLE")
    kinds_by_lane, allow = {}, None
    for ln, tmpl in result["kinds"].items():
        kinds_by_lane[ln], allow = guard("kinds", BK.build, tmpl, K.TEST_ACCOUNT, groups_d)
    bad = CK.check(plan, assign, kinds_by_lane)
    if bad:
        raise Stop("kinds", bad[0][0])
    kinds_bytes = {ln: (json.dumps(k, indent=2, sort_keys=True) + "\n").encode() for ln, k in kinds_by_lane.items()}
    baseline = guard("baseline", BL.read_baseline, b)
    guard("record", store.put, RD.baseline_key(inp["run_id"]), RD.seal_baseline(inp["run_id"], baseline, st["key"]))
    _, lanes_bytes = guard("config", BC.lanes, tag, ctx.consts)
    receipt = guard("preflight", ctx.preflight_fn, plan, lanes_bytes, kinds_bytes, ctx.run_root)
    allow_json = json.dumps(allow)

    for lane in lanes:
        li = dict(inputs)
        li.update({"kinds.json": kinds_bytes[lane], "perm_allow.json": allow_json, "baseline.json": json.dumps(baseline), "assign.json": json.dumps(assign), "receipt": receipt})
        guard("config", b.configure_round, lane, tag, li, ctx.run_root, ctx.consts)
        guard("preflight", b.preflight)
        _run_lane(ctx, st, rc, lane, [j for j in plan["jobs"] if j["lane"] == lane], assign, rendered)
    # MUST 20: every creds key reads 404 before this process ends
    for lane in lanes:
        guard("config", b.configure_round, lane, tag, dict(inputs, **{"baseline.json": json.dumps(baseline), "perm_allow.json": allow_json}), ctx.run_root, ctx.consts)
        for j in [x for x in plan["jobs"] if x["lane"] == lane]:
            code, _ = b.s3("GET", R.assert_box_key("box/%s/creds.env" % j["box"], j["box"]), stem=j["box"])
            if code != 404:
                raise Stop("creds", "CREDS_KEY_LEFT")
    out.say("START done: %d boxes released, deadline %d" % (len(plan["jobs"]), rc.rec["deadline"]))
    return {"run_id": inp["run_id"], "stems": [s for s, _ in stems], "deadline": rc.rec["deadline"]}


def start_one_box(ctx, st, rc, job, assign, rendered, abort=None):
    """Mint, create, open the Azure rule and release ONE box (the lane of its stem must be configured, `st["arm"]` set for an azure kind). Updates the record after each step.
    COLLECT calls this for its one automatic re-run, with the spare stem as job["box"]. Returns {"token_id", "instance_id"}. Raises Stop."""
    stem = job["box"]
    short_box = stem[6:]
    abort = abort or threading.Event()
    m = guard("mint", b.mint_box_token, stem, assign[job["name"]])
    rc.update(stem, "minted", token_id=m["token_id"])
    if abort.is_set():
        return None
    cr = guard("create", b.create_box, stem, rendered[job["name"]][0].encode(), job["name"])
    if cr.get("retried"):   # #4058: b.log is quiet in START, so the public log gets the fixed code here
        ctx.out.say("CREATE_RETRIED box=%s first=%s" % (short_box, cr["retried"]))
    if cr["rc"] != 0:
        detail = "%s %s" % (cr.get("why", "unlisted"), short_box)
        raise Stop("create", "BOX_CREATE_FAILED", detail=detail if LS.DETAIL_RE.fullmatch(detail) else "unlisted")
    iid = instance_id_of(stem)
    if iid is None:
        raise Stop("create", "BOX_NO_INSTANCE_ID")
    rc.update(stem, "created", instance_id=iid)
    if job.get("mysql_host"):
        ip = guard("firewall", box_ip, ctx, stem, iid)
        def log_ready(secs):
            ctx.out.say("FW_RULE_READY secs=%d box=%s" % (secs, short_box))

        guard("firewall", FW.open_rule, st["arm"], st["sub"], job["mysql_host"], stem, ip, sleep=ctx.sleep, clock=ctx.monotonic, on_ready=log_ready)
    if abort.is_set():
        return None
    rc.update(stem, "released")      # written BEFORE the release: from here on the box may read its creds, so a failure leaves the stem kept (COLLECT sweeps), never torn_down unproven
    rel = guard("release", b.release_creds, stem)
    if not rel["released"]:
        raise Stop("release", "CREDS_NOT_RELEASED" if rel["creds_read"] else "BOX_NO_CREDS_READ")
    return {"token_id": m["token_id"], "instance_id": iid}


def _run_lane(ctx, st, rc, lane, jobs, assign, rendered):
    abort = threading.Event()
    failures = []

    def one(job):
        if abort.is_set():
            return
        try:
            start_one_box(ctx, st, rc, job, assign, rendered, abort)
        except Stop as s:
            failures.append(s)
            abort.set()
        except Refused as e:
            failures.append(Stop("box", e.code))
            abort.set()
        except Exception:
            failures.append(Stop("box", "INTERNAL_ERROR"))
            abort.set()

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(ctx.workers, BC.LANE_CAPS[lane][1], len(jobs)))) as ex:
        list(ex.map(one, jobs))
    if failures:
        raise failures[0]


# ---- the CLI -----------------------------------------------------------------------------------------------------------------
def _gh_output(**kv):
    path = os.environ.get("GITHUB_OUTPUT")
    if not path:
        return
    ok = {
        "merged": r"(merged|unmerged)", "tag": K.TAG_RE.pattern, "run_id": R.RUN_ID_RE.pattern,
        "refusal_code": LS.CODE_RE.pattern, "refusal_step": LS.STEP_RE.pattern,
        "refusal_detail": r"(?:[A-Z][A-Z0-9_]{1,63}|" + LS.DETAIL_RE.pattern + ")",
    }
    with open(path, "a") as f:
        for k, v in kv.items():
            if k in ok and isinstance(v, str) and re.fullmatch(ok[k], v):   # only a fixed grammar reaches the output file
                f.write("%s=%s\n" % (k, v))


def main(argv, env):
    mode = argv[0] if argv else ""
    out = LS.Out()
    try:
        if mode == "gate":
            o = gate(env, os.getcwd(), out)
            _gh_output(**o)
            out.say("gate: sha %s" % o["merged"])
            return 0
        ctx = Ctx(env, out)
        if mode == "start":
            run_start(ctx)
            return 0
        if mode == "cleanup":
            return cleanup_cli(ctx)
        print("usage: start.py gate|start|cleanup")
        return 2
    except Stop as s:
        if mode != "start":      # run_start printed its own refusal
            out.refuse(s.step, s.code, s.detail)
        _gh_output(refusal_code=s.code, refusal_step=s.step, refusal_detail=s.detail or "")
        return 1
    except Exception:
        out.refuse("internal", "INTERNAL_ERROR")      # never a traceback in the public log (MUST 25e)
        _gh_output(refusal_code="INTERNAL_ERROR", refusal_step="internal", refusal_detail="")
        return 1


def cleanup_cli(ctx):
    """The always() step: tear down this run's leftovers by run id. A run that START already cleaned reads closed and exits 0. A START that SUCCEEDED left an open round on purpose (its boxes are
    released for the box jobs and COLLECT ends them): this step does nothing then (ernst r2780-1 finding 1). The workflow passes `steps.start.outcome`; anything else refuses."""
    out = ctx.out
    if not ctx.env.get("START_RUN_ID") or R.RUN_ID_RE.fullmatch(ctx.env["START_RUN_ID"]) is None:
        raise Stop("cleanup", "RUN_ID_BAD")
    outcome = ctx.env.get("START_OUTCOME")
    if outcome not in ("success", "failure", "cancelled", "skipped"):
        raise Stop("cleanup", "OUTCOME_BAD")
    if outcome == "success":
        out.say("cleanup: START finished, the round stays open for COLLECT")
        return 0
    if not first_attempt(ctx.env):
        out.say("cleanup: not the first attempt of this run, so it made nothing and touches nothing")
        return 0
    secrets = load_secrets(ctx)
    c = ctx.consts if ctx.consts is not None else BC.CONSTANTS
    if not c.get("results_account") or not c.get("results_bucket") or not c.get("marker_bucket"):
        raise Stop("cleanup", "CONFIG_UNSET")
    store = guard("cleanup", _record_store, ctx, c, "results_bucket", secrets)
    markers = guard("cleanup", _record_store, ctx, c, "marker_bucket", secrets)
    arm = sub = None
    if ctx.env.get("ACTIONS_ID_TOKEN_REQUEST_URL"):
        try:
            arm = FW.Arm(FW.oidc_exchange(dict(ctx.env, **{n: secrets[n] for n in AZURE_NAMES}), ctx.oidc_transport), ctx.arm_transport)
            out.mask(arm._tok)
            sub = secrets["AZURE_SUBSCRIPTION_ID"]
        except Refused:
            arm = None
    saved_cf, saved_log = b.cf, b.log
    b.cf, b.log = LS.masking_cf(b.cf, out), _quiet_log
    try:
        r = teardown_round(ctx, ctx.env["START_RUN_ID"], secrets, store, markers, secrets["RUN_RECORD_HMAC_KEY"], arm, sub)
    finally:
        b.cf, b.log = saved_cf, saved_log
    out.say("cleanup: round %s" % r)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], os.environ))

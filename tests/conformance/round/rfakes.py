#!/usr/bin/env python3
"""Round-level fakes for the COLLECT tests (#2762): a FakeStore that signs and checks like the real one (record.py and cstate.py, check_advance, replay), a FakeRoundOps over fakes.FakeOps, and
build() that makes one signed record with its resources. Offline; every id is made up."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import collect as CO  # noqa: E402
import cstate as CS  # noqa: E402
import outbox as OB  # noqa: E402
import plan as P  # noqa: E402
import record as REC  # noqa: E402
import redact as RD  # noqa: E402
import repeat_read as RR  # noqa: E402
import summary as S  # noqa: E402
import verdict as VD  # noqa: E402
from fakes import FakeOps, UUID, TID  # noqa: E402
from kinds import Refused  # noqa: E402

TAG, SHA, KEY, RUN = "cq7k2m", "a" * 40, b"k" * 32, "run000000000001"
import kinds as K  # noqa: E402
import start as ST  # noqa: E402
CREATED = 1_000_000
# The mutation harnesses run these tests from a copy that is no git checkout, so the commit of the checkout is a fixed one here. verdict_test.py tests the real reader.
REAL_OWN_COMMIT, COMMIT = VD.own_commit, "c" * 40
VD.own_commit = lambda: COMMIT
# A verdict of the closed schema with one proven suite arm, for the artifacts that tests write by hand.
PROVEN_ARM = dict({"tier": "p-approach-a", "arm": "wp", "why": "", "recording": "unknown", "repeats": [], "errors": []}, **{k: [] for k in VD.NAME_LISTS})
PASS_VERDICT = {"verdict": "pass", "commit": COMMIT, "baseline_sha256": "d" * 64, "arms": [PROVEN_ARM], "jobs_not_done": [], "latency_missing": [],
                "mode": "canary", "kinds": ["p-approach-a"]}
# The fixture deadline is START's own rule (start.py: now + the longest job life + DEADLINE_SLACK_S), taken as the widest over every kind and both modes, so it does not
# depend on any one ARM_SECS: a rerun fits while the box died inside the slack, whatever the canary cap is (pagefeather#3320). The tests that need no room pass deadline_off.
DEADLINE_OFF = max(j["token_ttl_s"] for _m in K.MODES for j in P.make_plan("cq7k2m", "a" * 40, _m, list(K.KIND_NAMES))["plan"]["jobs"]) + ST.DEADLINE_SLACK_S
NOW = CREATED + 5000


def conditions(arms, failures="none"):
    out = []
    for a, (e, u, s, f, d, w) in sorted(arms.items()):
        tot = e + u + s + f
        out.append("arm %s tests: %s" % (a, json.dumps({"expected": e, "unexpected": u, "skipped": s, "flaky": f, "duration": d}, separators=(",", ":"))))
        out.append("arm %s total: %d of expected %d for tier approach-a (%s)" % (a, tot, w, "MATCH" if tot == w else "MISMATCH, a README cell reads not measured"))
    out.append("job failures: " + failures)
    return "\n".join(out).encode()


PASSING = {"wp": (118, 0, 0, 0, 640000, 118), "wc": (230, 0, 0, 0, 6000000, 230), "wc-api": (210, 0, 0, 0, 1000000, 210)}
NO_FAILURES = json.dumps({"stats": {"expected": 1, "unexpected": 0, "skipped": 0, "flaky": 0}, "suites": [{"title": "a.spec.js", "file": "a.spec.js", "suites": [], "specs": [
    {"title": "a test that passes", "ok": True, "file": "a.spec.js", "tests": [{"status": "expected", "results": [{"status": "passed", "retry": 0}]}]}]}]}).encode()   # the shape of a Playwright report with no failed test


def good_output():
    return {"decision": "release", "hits": 0, "patterns": {}, "files": {"conditions.txt": conditions(PASSING), "job.log": b"finalize start (job rc 0)\n",
                                                                   **{"report-%s.json" % a: NO_FAILURES for a in PASSING}}}


def stop_output(text, rc=None):
    return {"decision": "release", "hits": 0, "patterns": {}, "files": {"STOP.txt": ("STOPPED: %s; job exit code %s" % (text, rc)).encode(), "job.log": b""}}


class FakeStore:
    def __init__(self, rec_bytes=None, cs_bytes=None, key=KEY):
        self.key, self.rec_bytes, self.cs_bytes, self.saves, self.lock, self.history = key, rec_bytes, cs_bytes, 0, True, []
        self.outbox = {}   # what a closing pass must still deliver (#4760)
        self.objs, self.put_log, self.put_fail, self.order = {}, [], set(), None   # the signed failing-test objects, one per box (#3215)
        self.reps, self.rep_log, self.rep_fail = {}, [], set()   # the signed repeats objects, one per box (#4732)
        self.sums, self.sum_fail = {}, set()   # the signed failure-summary objects, one per box (#4176)

    def put_summary(self, run_id, stem, arms):
        if stem in self.sum_fail:
            raise Refused("SUMMARY_WRITE", "fake")
        self.sums[stem] = S.seal_summary(run_id, stem, arms, self.key)
        if self.order is not None:
            self.order.append(("put_summary", stem))

    def get_summary(self, run_id, stem):
        return S.open_summary(self.sums[stem], self.key, run_id, stem) if stem in self.sums else None

    def put_repeats(self, run_id, stem, verdict):
        if stem in self.rep_fail:
            raise Refused("REPEATS_WRITE", "fake")
        self.reps[stem] = RR.seal(run_id, stem, verdict, self.key)
        self.rep_log.append(stem)
        if self.order is not None:
            self.order.append(("put_repeats", stem))

    def get_repeats(self, run_id, stem):
        if stem not in self.reps:
            raise Refused("REPEATS_READ", "fake")
        return RR.open_signed(self.reps[stem], self.key, run_id, stem)

    def put_failures(self, run_id, stem, verdict):
        if stem in self.put_fail:
            raise Refused("FAILURES_WRITE", "fake")
        self.objs[stem] = CS.seal_failures(run_id, stem, verdict, self.key)   # the real size cap and schema run here
        self.put_log.append(stem)
        if self.order is not None:
            self.order.append(("put_failures", stem))   # shares the log of the fake teardown calls: the test reads the ORDER

    def get_failures(self, run_id, stem):
        if stem not in self.objs:
            raise Refused("FAILURES_READ", "fake")
        return CS.open_failures(self.objs[stem], self.key, run_id, stem)

    def load(self):
        if not self.rec_bytes:
            return None
        try:
            rec = REC.open_signed(self.rec_bytes, self.key, RUN)
            cs = CS.open_signed(self.cs_bytes, self.key, rec["run_id"]) if self.cs_bytes else CS.empty(rec["run_id"], "")
        except Refused as e:
            raise CO.RecordBad(str(e).split(":")[0])
        return rec, cs

    def save(self, rec, cs):
        prev = REC.open_signed(self.rec_bytes, self.key, RUN)
        REC.check_advance(prev, rec)   # the real rule: a step that adds a stem, moves a state back or skips the counter raises here
        self.rec_bytes, self.cs_bytes = REC.seal(rec, self.key), CS.seal(cs, self.key)
        self.history.append(rec["counter"])
        self.saves += 1

    def put_outbox(self, run_id, out, tries, close):
        self.outbox[run_id] = OB.seal(run_id, out, tries, self.key, close)

    def pending_outboxes(self):
        return list(self.outbox)

    def newer_tags(self, run_id):
        return []

    def read_outbox(self, run_id):
        return OB.open_signed(self.outbox[run_id], self.key, run_id) if self.record()["state"] == "closed" else None

    def saved_verdict(self, run_id):
        return CS.open_signed(self.cs_bytes, self.key, run_id).get("verdict") if self.cs_bytes else None

    def release_lock(self, run_id):
        assert run_id == RUN
        self.lock = False

    def record(self):
        return REC.open_signed(self.rec_bytes, self.key, RUN)

    def cstate(self):
        return CS.open_signed(self.cs_bytes, self.key, RUN) if self.cs_bytes else None


class FakeRoundOps:
    def __init__(self):
        self.td = FakeOps()
        self.td.azure = {}
        self.log = self.td.calls
        self.status, self.outputs, self.started = {}, {}, []
        self.protected_tokens = ()
        self.held = []   # the values this job holds, for mask_forms

    def mask_forms(self, stem, azure_host):
        return RD.all_forms(self.held)

    def box_status(self, stem):
        self.log.append(("box_status", stem))
        return self.status.get(stem, "running")

    def fetch_scan(self, stem, kindkey, azure_host):
        self.log.append(("fetch_scan", stem, azure_host))
        return self.outputs[stem]

    def start_box(self, stem, view):
        self.log.append(("start_box", stem))
        n = 50 + len(self.started)
        self.started.append(stem)
        self.td.tokens[TID("%x" % n)[:32]] = stem + "-cf"
        self.td.vultr["instance"][UUID(n)] = "pfbox-" + stem
        return {"token_id": TID("%x" % n)[:32], "instance_id": UUID(n)}

    def order(self, *names):
        idx = [next(i for i, c in enumerate(self.log) if c[0] == n) for n in names]
        return idx == sorted(idx)


def build(kinds=("p-approach-a",), mode="canary", state="released", spares=True, deadline_off=DEADLINE_OFF):
    """(store, ops, rec). One record for `kinds`, every primary stem in `state`, with the matching fake resources (token, instance, firewall, Azure rule)."""
    r = P.make_plan(TAG, SHA, mode, list(kinds))
    stems, ops = [], FakeRoundOps()
    for i, j in enumerate(r["plan"]["jobs"]):
        stems.append((j["box"], j["name"]))
    if spares:
        for s, k in list(stems):
            stems.append((s[:-2] + "1%s" % s[-1], k))   # b01 -> b11: the spare stem of the same kind
    rec = REC.new_record(RUN, SHA, mode, [j["name"] for j in r["plan"]["jobs"]], stems, CREATED, CREATED + deadline_off)
    for i, e in enumerate(rec["stems"]):
        if e["stem"] in [s for s, _ in stems[:len(r["plan"]["jobs"])]]:
            e["state"] = state
            if state in ("minted", "created", "released"):
                e["token_id"] = TID("%x" % (i + 1))
                ops.td.tokens[e["token_id"]] = e["stem"] + "-cf"
            if state in ("created", "released"):
                e["instance_id"] = UUID(i + 1)
                ops.td.vultr["instance"][UUID(i + 1)] = "pfbox-" + e["stem"]
    for j in r["plan"]["jobs"]:
        if j.get("mysql_host"):
            ops.td.azure.setdefault(j["mysql_host"], set()).add(j["box"])
    for h in ("mr1214p-mysql-1", "mr1214p-mysql-2", "mr1214w-mysql-1", "mr1214w-mysql-2", "mr1214w-mysql-3"):
        ops.td.azure.setdefault(h + ".mysql.database.azure.com", set())
    rb = REC.seal(rec, KEY)
    return FakeStore(rb), ops, rec

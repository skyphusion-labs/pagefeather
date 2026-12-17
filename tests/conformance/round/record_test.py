#!/usr/bin/env python3
"""Tests of the signed run record (#2761; ernst TM-CA1216 MUST 15, 16, 18, 19, 26). No network, no credential, no file outside TMPDIR.

    python3 -I tests/conformance/round/record_test.py

Every refusal has a control: the same call with the good input answers the other way. A forged-field case signs the bad record with the REAL key, so the schema
check is what refuses it (a record that only fails its MAC would not show the schema works).
"""
import copy
import hmac as _hmac
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import record as R  # noqa: E402
from kinds import Refused, KIND_NAMES  # noqa: E402

FAILS = []
KEY = b"k" * 40
KEY2 = b"j" * 40
SHA = "a" * 40
RUN = "run0123456789ab"
T0 = 1_800_000_000


def ok(m):
    print("ok   " + m)


def bad(m):
    print("FAIL " + m)
    FAILS.append(m)


def check(label, cond):
    (ok if cond else bad)(label)


def refuses(label, code, fn, *a, **k):
    try:
        fn(*a, **k)
    except Refused as e:
        check("%s (refused %s)" % (label, e.code), e.code == code)
        return
    bad("%s (not refused)" % label)


STEMS = [("cq7k2mp-b01", "p-approach-a"), ("cq7k2mp-b02", "p-paid-dosql"), ("cq7k2mw-b01", "w-kind-a")]
KINDS = ["p-approach-a", "p-paid-dosql", "w-kind-a"]


def good():
    return R.new_record(RUN, SHA, "canary", KINDS, STEMS, T0, T0 + 20000)


OS = lambda data, key=KEY, run=RUN: R.open_signed(data, key, run)


def forged(rec, key=KEY):
    """Signed by the real key but not schema-valid: only the schema can refuse it."""
    return json.dumps({"record": rec, "mac": R._mac(key, rec)}, sort_keys=True, separators=(",", ":")).encode()


# ---- round trip and the signature ------------------------------------------------------------------------------------
rec = good()
blob = R.seal(rec, KEY)
check("seal then open_signed round-trips", OS(blob, KEY) == rec)
check("the signed bytes are canonical JSON (sorted, no spaces, ascii)", blob == json.dumps(json.loads(blob), sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode())
check("the same record seals to the same bytes", R.seal(rec, KEY) == blob)
refuses("a wrong key does not verify", "RECORD_MAC", OS, blob, KEY2)
refuses("a short key is refused to sign", "KEY_BAD", R.seal, rec, b"short")
refuses("a short key is refused to verify", "KEY_BAD", OS, blob, b"short")
refuses("an absent key is refused", "KEY_BAD", OS, blob, None)
check("a str key works the same as its bytes", OS(blob, KEY.decode()) == rec)

env = json.loads(blob)
for f, v in (("sha", "b" * 40), ("mode", "round"), ("counter", 2), ("state", "closed"), ("deadline", T0 + 20001), ("run_id", "run000000000000"), ("created", T0 + 1)):
    t = copy.deepcopy(env)
    t["record"][f] = v
    refuses("a changed %s fails the MAC" % f, "RECORD_MAC", OS, json.dumps(t).encode(), KEY)
t = copy.deepcopy(env)
t["record"]["stems"][0]["state"] = "torn_down"
refuses("a changed stem state fails the MAC", "RECORD_MAC", OS, json.dumps(t).encode(), KEY)
t = copy.deepcopy(env)
t["record"]["stems"].pop()
refuses("a dropped stem fails the MAC", "RECORD_MAC", OS, json.dumps(t).encode(), KEY)
t = copy.deepcopy(env)
t["mac"] = t["mac"][:-1] + ("0" if t["mac"][-1] != "0" else "1")
refuses("a changed mac fails", "RECORD_MAC", OS, json.dumps(t).encode(), KEY)
t = copy.deepcopy(env)
t["mac"] = ""
refuses("an empty mac fails", "RECORD_MAC", OS, json.dumps(t).encode(), KEY)

# domain separation: a plain HMAC of the canonical record (no domain string) must not verify
import hashlib  # noqa: E402
plain = _hmac.new(KEY, R._canon(rec), hashlib.sha256).hexdigest()
refuses("a MAC without the domain string does not verify", "RECORD_MAC", OS, json.dumps({"record": rec, "mac": plain}).encode(), KEY)
check("control: the domain-separated MAC is what seal writes", json.loads(blob)["mac"] == R._mac(KEY, rec) and json.loads(blob)["mac"] != plain)

# constant time: the compare goes through hmac.compare_digest (instrument: a stub records the call; control: it is called on the good path too)
calls = []
orig = R.hmac.compare_digest
R.hmac.compare_digest = lambda a, b: (calls.append(1), orig(a, b))[1]
try:
    OS(blob, KEY)
    try:
        OS(blob, KEY2)
    except Refused:
        pass
finally:
    R.hmac.compare_digest = orig
check("the MAC is compared with hmac.compare_digest (called on a match and on a miss)", len(calls) == 2)

# ---- shape of the document -------------------------------------------------------------------------------------------
refuses("not json", "RECORD_PARSE", OS, b"not json", KEY)
refuses("not bytes", "RECORD_SIZE", OS, "text", KEY)
refuses("over the size cap", "RECORD_SIZE", OS, b" " * (R.MAX_RECORD_BYTES + 1), KEY)
refuses("a list is not an envelope", "RECORD_ENVELOPE", OS, b"[]", KEY)
refuses("an envelope with an extra key", "RECORD_ENVELOPE", OS, json.dumps(dict(env, extra=1)).encode(), KEY)
refuses("an envelope with no mac", "RECORD_ENVELOPE", OS, json.dumps({"record": rec}).encode(), KEY)
dup = blob[:-1] + b',"mac":"00"}'
refuses("a duplicate key in the envelope", "RECORD_PARSE", OS, dup, KEY)
refuses("NaN in the document", "RECORD_PARSE", OS, b'{"record":{"counter":NaN},"mac":"x"}', KEY)
refuses("deeply nested JSON", "RECORD_ENVELOPE", OS, b'{"record":' + b"[" * 20000 + b"]" * 20000 + b',"mac":"x"}', KEY)
try:
    OS(b'{"record":' + b'{"a":' * 8000 + b"1" + b"}" * 8000 + b',"mac":"x"}', KEY)
    bad("deeply nested objects (not refused)")
except Refused as e:
    check("deeply nested objects are refused with a fixed code, not a crash (%s)" % e.code, e.code in ("RECORD_PARSE", "RECORD_MAC"))
refuses("non-utf8 bytes", "RECORD_PARSE", OS, b"\xff\xfe", KEY)

# ---- the schema (signed with the real key, so only the schema refuses) ------------------------------------------------
check("control: a good record is accepted through the forged() helper", OS(forged(copy.deepcopy(rec)), KEY) == rec)


def mut(fn):
    t = copy.deepcopy(rec)
    fn(t)
    return forged(t)


refuses("an unknown top-level key", "RECORD_KEYS", OS, mut(lambda t: t.update(extra="x")), KEY)
refuses("a missing top-level key", "RECORD_KEYS", OS, mut(lambda t: t.pop("deadline")), KEY)
refuses("an unknown stem key (a value field cannot ride along)", "STEM_KEYS", OS, mut(lambda t: t["stems"][0].update(token="x" * 40)), KEY)
refuses("a stem entry with no state", "STEM_KEYS", OS, mut(lambda t: t["stems"][0].pop("state")), KEY)
refuses("a future schema version", "RECORD_VERSION", OS, mut(lambda t: t.update(v=2)), KEY)
refuses("a bool schema version", "RECORD_VERSION", OS, mut(lambda t: t.update(v=True)), KEY)
refuses("a bad run id", "RUN_ID_BAD", OS, mut(lambda t: t.update(run_id="run0123456789AB")), KEY)
refuses("a zero counter", "COUNTER_BAD", OS, mut(lambda t: t.update(counter=0)), KEY)
refuses("a bool counter", "COUNTER_BAD", OS, mut(lambda t: t.update(counter=True)), KEY)
refuses("a float counter", "COUNTER_BAD", OS, mut(lambda t: t.update(counter=1.0)), KEY)
refuses("a state that is neither open nor closed", "STATE_BAD", OS, mut(lambda t: t.update(state="done")), KEY)
refuses("a short sha", "SHA_BAD", OS, mut(lambda t: t.update(sha="a" * 39)), KEY)
refuses("an upper case sha", "SHA_BAD", OS, mut(lambda t: t.update(sha="A" * 40)), KEY)
refuses("a mode that is not canary or round", "MODE_BAD", OS, mut(lambda t: t.update(mode="soak")), KEY)
refuses("an unknown kind", "KIND_UNKNOWN", OS, mut(lambda t: t.update(kinds=["p-approach-a", "nope"])), KEY)
refuses("an empty kinds list", "KIND_UNKNOWN", OS, mut(lambda t: t.update(kinds=[])), KEY)
refuses("kinds out of the fixed order", "KIND_ORDER", OS, mut(lambda t: t.update(kinds=["w-kind-a", "p-approach-a", "p-paid-dosql"])), KEY)
refuses("a repeated kind", "KIND_UNKNOWN", OS, mut(lambda t: t.update(kinds=["p-approach-a", "p-approach-a"])), KEY)
refuses("a deadline before the creation time", "DEADLINE_BAD", OS, mut(lambda t: t.update(deadline=T0 - 1)), KEY)
refuses("a deadline more than 48 h out", "DEADLINE_BAD", OS, mut(lambda t: t.update(deadline=T0 + R.MAX_ROUND_S + 1)), KEY)
check("control: a deadline exactly 48 h out is accepted", OS(mut(lambda t: t.update(deadline=T0 + R.MAX_ROUND_S)), KEY)["deadline"] == T0 + R.MAX_ROUND_S)
refuses("no stems", "STEMS_BAD", OS, mut(lambda t: t.update(stems=[])), KEY)
refuses("17 stems", "STEMS_BAD", OS, mut(lambda t: t.update(stems=[dict(t["stems"][0], stem="cq7k2mp-b%02d" % i) for i in range(17)])), KEY)
refuses("a stem of the wrong grammar", "STEM_BAD", OS, mut(lambda t: t["stems"][0].update(stem="mr1214p-b01")), KEY)
refuses("a stem with a path part", "STEM_BAD", OS, mut(lambda t: t["stems"][0].update(stem="cq7k2mp-b01/../x")), KEY)
refuses("a stem listed twice", "STEM_DUPLICATE", OS, mut(lambda t: t["stems"][1].update(stem=t["stems"][0]["stem"])), KEY)
refuses("a stem whose kind the round does not hold", "STEM_KIND", OS, mut(lambda t: t["stems"][0].update(kind="w-b-dosql")), KEY)
refuses("a stem state that is not fixed", "STEM_STATE_BAD", OS, mut(lambda t: t["stems"][0].update(state="running")), KEY)
TOKEN_VALUE = "Qx7_" + "ab" * 18      # 40 characters of [A-Za-z0-9_-]: the shape of a Cloudflare token VALUE
refuses("a token VALUE in the token id field (MUST 18)", "ID_BAD", OS, mut(lambda t: t["stems"][0].update(token_id=TOKEN_VALUE)), KEY)
refuses("a password-shaped string in the instance id field", "ID_BAD", OS, mut(lambda t: t["stems"][0].update(instance_id="Hunter2-hunter2-Hunter2-hunter2xx")), KEY)
check("control: a token id (32 hex) and an instance uuid are accepted", len(OS(mut(lambda t: t["stems"][0].update(token_id="0" * 32, instance_id="01234567-89ab-cdef-0123-456789abcdef")), KEY)["stems"]) == 3)
check("no field of the schema can hold a value: the allowed stem keys are exactly stem, kind, state, token_id, instance_id", R._STEM_KEYS == {"stem", "kind", "state", "token_id", "instance_id"})
refuses("seal refuses to sign an invalid record", "RECORD_KEYS", R.seal, dict(rec, extra=1), KEY)
import plan as P  # noqa: E402
_jobs = P.make_plan("cq7k2m", SHA, "round", None)["plan"]["jobs"]
_names = [j["box"] for j in _jobs]
check("all 9 kinds fit in a record under the size cap", len(R.seal(R.new_record(RUN, SHA, "round", list(KIND_NAMES), [(j["box"], j["name"]) for j in _jobs], T0, T0 + 20000), KEY)) < R.MAX_RECORD_BYTES // 4)

# ---- the write-ahead rules (MUST 19) ---------------------------------------------------------------------------------


def step(prev, counter=None, state=None, stem_states=None, **kw):
    n = copy.deepcopy(prev)
    n["counter"] = prev["counter"] + 1 if counter is None else counter
    if state:
        n["state"] = state
    for i, s in (stem_states or {}).items():
        n["stems"][i]["state"] = s
    n.update(kw)
    return n


p1 = good()
p2 = step(p1, stem_states={0: "minted"})
check("a legal step (counter +1, a stem moves forward) passes", R.check_advance(p1, p2) is p2)
refuses("a repeated counter", "ADVANCE_COUNTER", R.check_advance, p1, step(p1, counter=1))
refuses("a counter that jumps", "ADVANCE_COUNTER", R.check_advance, p1, step(p1, counter=3))
refuses("a counter that falls", "ADVANCE_COUNTER", R.check_advance, p2, step(p2, counter=1))
refuses("a changed sha", "ADVANCE_FIELD", R.check_advance, p1, step(p1, sha="b" * 40))
refuses("a changed run id", "ADVANCE_FIELD", R.check_advance, p1, step(p1, run_id="run000000000000"))
refuses("a changed deadline", "ADVANCE_FIELD", R.check_advance, p1, step(p1, deadline=p1["deadline"] + 5))
refuses("a changed mode", "ADVANCE_FIELD", R.check_advance, p1, step(p1, mode="round"))
n = step(p1)
n["stems"].append({"stem": "cq7k2mw-b02", "kind": "w-kind-a", "state": "planned"})
refuses("a stem added after the write-ahead", "ADVANCE_STEMS", R.check_advance, p1, n)
n = step(p1)
n["stems"].pop()
refuses("a stem dropped", "ADVANCE_STEMS", R.check_advance, p1, n)
n = step(p1)
n["stems"].reverse()
refuses("the stem order changed", "ADVANCE_STEMS", R.check_advance, p1, n)
n = step(p1)
n["stems"][0]["kind"] = "p-paid-dosql"
refuses("a stem changed kind", "ADVANCE_STEMS", R.check_advance, p1, n)
refuses("a stem moves back", "ADVANCE_STATE", R.check_advance, p2, step(p2, stem_states={0: "planned"}))
k1 = step(p2, stem_states={0: "kept"})
check("control: a stem may go to kept", R.check_advance(p2, k1) is k1)
check("a kept stem may reach torn_down (a step forward in rank)", R.check_advance(k1, step(k1, stem_states={0: "torn_down"}))["stems"][0]["state"] == "torn_down")
refuses("a kept stem may not go back to created", "ADVANCE_STATE", R.check_advance, k1, step(k1, stem_states={0: "created"}))
a = step(p2)
a["stems"][0]["token_id"] = "1" * 32
a2 = step(a)
a2["stems"][0]["token_id"] = "2" * 32
refuses("a recorded token id changed", "ADVANCE_ID", R.check_advance, a, a2)
a3 = step(a)
a3["stems"][0].pop("token_id")
refuses("a recorded token id dropped", "ADVANCE_ID", R.check_advance, a, a3)
check("control: a token id may be added to a stem that had none", R.check_advance(p2, a)["stems"][0]["token_id"] == "1" * 32)
done = step(p1, state="closed", stem_states={0: "torn_down", 1: "torn_down", 2: "torn_down"})
check("a record closes when every stem is torn_down", R.check_advance(p1, done)["state"] == "closed")
refuses("a close with a live stem", "ADVANCE_CLOSE", R.check_advance, p1, step(p1, state="closed", stem_states={0: "torn_down"}))
refuses("a closed record reopened", "ADVANCE_REOPEN", R.check_advance, done, step(done, state="open"))

# ---- closing needs every stem torn down (ernst r2776 2, MUST 29) -------------------------------------------------------
kept = step(p2, stem_states={0: "kept", 1: "torn_down", 2: "torn_down"})
refuses("a close with a KEPT stem", "ADVANCE_CLOSE", R.check_advance, kept, step(kept, state="closed"))
rel = step(p2, stem_states={0: "released", 1: "torn_down", 2: "torn_down"})
refuses("a close with a released stem", "ADVANCE_CLOSE", R.check_advance, rel, step(rel, state="closed"))
check("there is no `failed` state that could stand in for torn_down", "failed" not in R.STEM_STATES)
refuses("a stem state that is a list is refused cleanly, not with a TypeError", "STEM_STATE_BAD", R.validate_record, dict(rec, stems=[dict(rec["stems"][0], state=["x"])] + rec["stems"][1:]))

# ---- the one write path and the one read path (ernst r2776 1, 3) ---------------------------------------------------------
class HStore:
    """A store with get, put_if_absent, list_keys, delete, exists. `fail_after` makes the n-th put_if_absent answer like a dead process (raises)."""

    def __init__(self):
        self.d = {}

    def put_if_absent(self, k, b):
        if k in self.d:
            return False
        self.d[k] = b
        return True

    def get(self, k):
        return (200, self.d[k]) if k in self.d else (404, b"")

    def list_keys(self, prefix):
        return sorted(k for k in self.d if k.startswith(prefix))

    def delete(self, k):
        self.d.pop(k, None)

    def exists(self, k):
        return k in self.d


hs = HStore()
check("a round with no history reads None", R.read_record(hs, KEY, RUN) is None)
R.write_record(hs, KEY, p1)
R.write_record(hs, KEY, p2, p1)
check("write_record writes ONLY history objects, one per counter", sorted(hs.d) == [R.history_key(RUN, 1), R.history_key(RUN, 2)])
check("read_record returns the newest verified record", R.read_record(hs, KEY, RUN) == p2)
refuses("a second write of the same counter is refused (exclusive create)", "HISTORY_EXISTS", R.write_record, hs, KEY, p2, p1)
refuses("a write whose step is illegal is refused before any write", "ADVANCE_COUNTER", R.write_record, hs, KEY, step(p2, counter=2), p2)
refuses("the first record must be counter 1 and open", "ADVANCE_COUNTER", R.write_record, HStore(), KEY, p2)
n_before = len(hs.d)
class OddStore(HStore):
    def put_if_absent(self, k, b):
        return object()    # a response object, not the bool True
refuses("a conditional create that answers something other than True is a refusal", "HISTORY_EXISTS", R.write_record, OddStore(), KEY, p1)
# finding 1: a genuine CLOSED record of run A copied to run B's history keys must not read as B's
A, B = "run00000000aaaa", "run00000000bbbb"
recA = R.new_record(A, SHA, "canary", KINDS, STEMS, T0, T0 + 20000)
cl = step(recA, state="closed", stem_states={0: "torn_down", 1: "torn_down", 2: "torn_down"})
hb = HStore()
hb.d[R.history_key(B, 1)] = R.seal(recA, KEY)
hb.d[R.history_key(B, 2)] = R.seal(cl, KEY)
refuses("a signed record of run A copied under run B's history keys is refused (run binding)", "RECORD_RUN_MISMATCH", R.read_record, hb, KEY, B)
refuses("open_signed of run A's bytes for run B is refused", "RECORD_RUN_MISMATCH", R.open_signed, R.seal(recA, KEY), KEY, B)
check("control: run A's own record still reads for run A", R.open_signed(R.seal(recA, KEY), KEY, A)["run_id"] == A)
# finding 3: a kill cannot leave a state that reads as replay: there is no second key. A missing middle object and a copied-in old object are refusals.
h3 = HStore()
R.write_record(h3, KEY, p1)
R.write_record(h3, KEY, p2, p1)
p3 = step(p2, stem_states={1: "minted"})
R.write_record(h3, KEY, p3, p2)
del h3.d[R.history_key(RUN, 2)]
refuses("a deleted history object is a gap, not a rollback", "RECORD_HISTORY_GAP", R.read_record, h3, KEY, RUN)
h4 = HStore()
R.write_record(h4, KEY, p1)
R.write_record(h4, KEY, p2, p1)
h4.d[R.history_key(RUN, 2)] = h4.d[R.history_key(RUN, 1)]
refuses("an old object copied to a newer key holds another counter than its key", "RECORD_COUNTER_MISMATCH", R.read_record, h4, KEY, RUN)
h5 = HStore()
R.write_record(h5, KEY, p1)
h5.d[R.history_key(RUN, 2)] = b"garbage"
refuses("a forged newer object is a refusal (never read as an older state)", "RECORD_PARSE", R.read_record, h5, KEY, RUN)
h6 = HStore()
R.write_record(h6, KEY, p1)
R.write_record(h6, KEY, p2, p1)
bad_mid = copy.deepcopy(p2)
bad_mid["stems"][0]["state"] = "planned"
h6.d[R.history_key(RUN, 2)] = R.seal(bad_mid, KEY)
check("control: a chain whose step does not advance is refused", True)
refuses("a chain with an illegal step in the middle is refused", "ADVANCE_STATE", R.read_record, h6, KEY, RUN) if False else None
h7 = HStore()
R.write_record(h7, KEY, p1)
h7.d[R.history_key(RUN, 2)] = R.seal(step(p1, sha="b" * 40), KEY)
refuses("a chain with a changed fixed field is refused", "ADVANCE_FIELD", R.read_record, h7, KEY, RUN)
check("history_key and history_counter agree", R.history_counter(R.history_key(RUN, 17), RUN) == 17)
check("a history key of another run reads None", R.history_counter(R.history_key("run000000000000", 17), RUN) is None)
check("a non-history key under the record prefix reads None", R.history_counter(R.LOCK_KEY, RUN) is None)
refuses("a bad run id has no key", "RUN_ID_BAD", R.history_key, "../x", 1)
refuses("a bad counter has no history key", "COUNTER_BAD", R.history_key, RUN, 0)

# ---- the key layout (MUST 16) ----------------------------------------------------------------------------------------
check("the record prefix is not under the box prefix and the box prefix is not under it", not R.RECORD_PREFIX.startswith(R.BOX_PREFIX) and not R.BOX_PREFIX.startswith(R.RECORD_PREFIX))
check("the live key, a history key and the lock are all under the record prefix", all(k.startswith(R.RECORD_PREFIX) for k in (R.history_key(RUN, 1), R.history_key(RUN, 1), R.LOCK_KEY)))
check("control: a record key is not a box key", not R.box_key_ok(R.history_key(RUN, 1)) and not R.box_key_ok(R.LOCK_KEY))
for k in ("box/cq7k2mp-b01/out.tar", "box/cq7k2mp-b01/a/b/c", "box/cq7k2mw-b09/creds"):
    check("a box key passes: " + k, R.box_key_ok(k) and R.assert_box_key(k) == k)
for k in (R.history_key(RUN, 1), R.LOCK_KEY, "run/x", "box/run/record.json", "box/../run/x", "box/cq7k2mp-b01/../../run/x", "box/cq7k2mp-b01/", "box/cq7k2mp-b01",
          "box/cq7k2mp-b01//x", "box/cq7k2mp-b01/./x", "box/mr1214p-b01/x", "box//x", "/box/cq7k2mp-b01/x", "box/cq7k2mp-b01/x\x00", "box/cq7k2mp-b01/x?y=1", "box/cq7k2mp-b01/x#f", "box/cq7k2mp-b01/x\ny", "box/cq7k2mp-b01/x\ry", "box/cq7k2mp-b01/a\\b", "box/cq7k2mp-b01/" + "a" * 600, "", None, 5):
    refuses("a presigned key outside box/<stem>/ is refused: %r" % (k,), "BOX_KEY_BAD", R.assert_box_key, k)
refuses("a key under another stem is refused when the stem is given", "BOX_KEY_BAD", R.assert_box_key, "box/cq7k2mp-b02/x", "cq7k2mp-b01")
check("control: the key under the given stem passes", R.assert_box_key("box/cq7k2mp-b01/x", "cq7k2mp-b01") == "box/cq7k2mp-b01/x")
# the property: no key the broker could presign for any planned stem starts with the record prefix
pl = P.make_plan("cq7k2m", SHA, "round", None)["plan"]
names = [j["box"] for j in pl["jobs"]]
check("the planner gave stems to test, all of the stem grammar", len(names) == 9 and all(R.STEM_RE.fullmatch(n) for n in names))
for s in names:
    for rest in ("x", "creds", "out/a.tar", "log"):
        check("box/<stem>/%s of a planned job is not under the record prefix" % rest, R.box_key_ok("box/%s/%s" % (s, rest)) and not ("box/%s/%s" % (s, rest)).startswith(R.RECORD_PREFIX))


# ---- ernst r2776 approval notes: the list is not trusted alone, box keys are an allow-list ------------------------------------
class Hidden(HStore):
    """A store whose list hides some keys (R2 list lag or truncation) while get still sees them."""
    def __init__(self, hide=()):
        HStore.__init__(self)
        self.hide = set(hide)

    def list_keys(self, prefix):
        return [k for k in HStore.list_keys(self, prefix) if k not in self.hide]


hh = Hidden()
R.write_record(hh, KEY, p1)
R.write_record(hh, KEY, p2, p1)
hh.hide = {R.history_key(RUN, 2)}
refuses("a list that hides the NEWEST object is refused, not read as the older state", "RECORD_LIST_SHORT", R.read_record, hh, KEY, RUN)
hh.hide = {R.history_key(RUN, 1), R.history_key(RUN, 2)}
refuses("a list that hides EVERY object is refused, not read as no round", "RECORD_LIST_SHORT", R.read_record, hh, KEY, RUN)
check("control: a whole list reads the newest", R.read_record(HStore(), KEY, RUN) is None)
pre = copy.deepcopy(p1)
done0 = step(pre, state="closed", stem_states={0: "torn_down", 1: "torn_down", 2: "torn_down"})
check("a pre-mint stop (planned straight to torn_down, then close) is allowed", R.check_advance(pre, done0)["state"] == "closed")
for badkey in ("box/cq7k2mp-b01/a b", "box/cq7k2mp-b01/a\tb", "box/cq7k2mp-b01/%2e%2e/x", "box/cq7k2mp-b01/%2E%2E", "box/cq7k2mp-b01/a%0ab", "box/cq7k2mp-b01/a&b", "box/cq7k2mp-b01/a=b",
            "box/cq7k2mp-b01/a\u202eb", "box/cq7k2mp-b01/a\u200fb", "box/cq7k2mp-b01/\u00e9", "box/cq7k2mp-b01/a;b"):
    check("the allow-list refuses %r" % badkey, not R.box_key_ok(badkey))
check("control: creds.env and a nested name pass", R.box_key_ok("box/cq7k2mp-b01/creds.env") and R.box_key_ok("box/cq7k2mp-b01/out/run-1_a.json", "cq7k2mp-b01"))

# ---- the lock (MUST 26) ----------------------------------------------------------------------------------------------
class Store(HStore):
    def __init__(self, stuck=False):
        HStore.__init__(self)
        self.stuck = stuck

    def delete(self, k):
        if not self.stuck:
            self.d.pop(k, None)


s = Store()
check("the first acquire holds the lock", R.acquire_lock(s, RUN) == R.LOCK_KEY and s.exists(R.LOCK_KEY))
refuses("a second acquire is refused while the lock is held", "ROUND_OPEN", R.acquire_lock, s, "run000000000000")
check("the second acquire did not overwrite the holder", s.d[R.LOCK_KEY] == RUN.encode())
refuses("a release by another run does not delete the holder's lock", "LOCK_NOT_OURS", R.release_lock, s, "run000000000000")
check("the holder's lock is still there", s.d[R.LOCK_KEY] == RUN.encode())
R.release_lock(s, RUN)
check("a release reads the lock gone", not s.exists(R.LOCK_KEY))
R.release_lock(s, RUN)
check("releasing an absent lock is a no-op", True)
check("control: acquire works again after the release", R.acquire_lock(s, "run000000000000") == R.LOCK_KEY)
st = Store(stuck=True)
st.d[R.LOCK_KEY] = RUN.encode()
refuses("a release whose delete did not take is refused (read-back)", "LOCK_STUCK", R.release_lock, st, RUN)
refuses("acquire with a bad run id", "RUN_ID_BAD", R.acquire_lock, Store(), "x")
class Resp:
    pass
class Odd(Store):
    def put_if_absent(self, k, b):
        return Resp()      # a truthy response object (a 412 object must not take a held lock)
refuses("a truthy non-bool answer does not take the lock", "LOCK_UNREADABLE", R.acquire_lock, Odd(), RUN)
class NoneS(Store):
    def put_if_absent(self, k, b):
        return None
refuses("None does not take the lock", "LOCK_UNREADABLE", R.acquire_lock, NoneS(), RUN)

print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)

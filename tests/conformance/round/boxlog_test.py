#!/usr/bin/env python3
"""boxlog.py, the reader of the box log stream (pf#3325; ernst TM-BS1219 N11, N6). A fake transport stands in for the API: this seat holds no Cloudflare credential.

Every guard is shown red by a case that plants what it must refuse: a row with an extra key, a bad seq, a 300 byte line, an escape byte, a foreign stem or run, an error body with a
planted string, a stem that is not a stem, `--public` on an open round. Stdlib only; runs under `python3 -I`.
"""
import io
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import boxlog as B  # noqa: E402
import pins as P  # noqa: E402

FAILS = []


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


STEM = "cq7k2mp-b01"
RUN = "run0123456789ab"
TOKEN = "OBStok" + "x" * 34
PLANT = "PLANTEDBODYSTRING1234"
T0 = 1_800_000_000_000


def row(seq, line, ts=None, stem=STEM, run=RUN, **extra):
    src = {"k": "boxline", "stem": stem, "run": run, "seq": seq, "line": line}
    src.update(extra)
    return {"$metadata": {"id": "ev%s" % (seq,)}, "dataset": "cloudflare-workers", "source": src, "timestamp": (T0 + seq * 1000 if isinstance(seq, int) and not isinstance(seq, bool) and abs(seq) < 10**7 else T0) if ts is None else ts}


def answer(events, success=True):
    return json.dumps({"success": success, "result": {"events": {"count": len(events), "events": events}}}).encode()


class Fake:
    def __init__(self, status=200, body=b""):
        self.status, self.body, self.calls = status, body, []

    def __call__(self, url, body, headers, timeout):
        self.calls.append((url, json.loads(body), dict(headers), timeout))
        return self.status, self.body


def table_for(token):
    d = tempfile.mkdtemp(prefix="boxlog-test.")
    path = os.path.join(d, "pins.json")
    with open(path, "w") as f:
        json.dump({B.TOKEN_NAME: [P.pin_of(B.TOKEN_NAME, token)]}, f)
    return path


PINS = table_for(TOKEN)
ENV = {B.TOKEN_NAME: TOKEN}


def run_main(argv, fake, env=ENV, pins_path=PINS):
    out = io.StringIO()
    rc = B.main(argv, environ=env, opener=fake, out=out, now=lambda: 1_800_000_100, pins_path=pins_path)
    return rc, out.getvalue()


# 1. the query: constants, the stem and run as JSON values, the filters, the bearer
f = Fake(body=answer([row(0, "arm wp run start")]))
rc, text = run_main(["read", "--stem", STEM, "--run", RUN], f)
url, q, hdr, tmo = f.calls[0]
check("one call, to the constant account url", len(f.calls) == 1 and url == B.ENDPOINT and "32ce15b8adb82f5a85b67d6c46b28177" in url and url.startswith("https://api.cloudflare.com/"))
fl = {x["key"]: x["value"] for x in q["parameters"]["filters"]}
check("the query filters on service, kind, stem and run", fl == {"$metadata.service": "pf-box-log", "k": "boxline", "stem": STEM, "run": RUN})
check("view events, a row limit, dry, and a time window of 7 days at most", q["view"] == "events" and q["limit"] == B.MAX_ROWS and q["dry"] is True and q["timeframe"]["to"] - q["timeframe"]["from"] <= (7 * 86400 + 60) * 1000)
check("the bearer is in the header only; a timeout is set", hdr["Authorization"] == "Bearer " + TOKEN and tmo == B.TIMEOUT_S)
check("the token is in no query body and not in the output", TOKEN not in json.dumps(q) and TOKEN not in text)
check("exit 0 and the lines print", rc == 0 and "arm wp run start" in text)

# 2. a stem or run that is not one: refused before any call
for bad in ("cq7k2mp-b01\" or 1", "../x", "", "CQ7K2MP-B01", "cq7k2mp-b1", "cq7k2mp-b01 "):
    f = Fake(body=answer([]))
    rc, text = run_main(["read", "--stem", bad], f)
    check("stem %r is refused with no call" % bad, rc == B.EX_REFUSED and not f.calls and "BAD_STEM" in text)
f = Fake(body=answer([]))
rc, text = run_main(["read", "--stem", STEM, "--run", "x\"}"], f)
check("a run that is not a run id is refused with no call", rc == B.EX_REFUSED and not f.calls)

# 3. the token: absent, empty, wrong pin, never from argv
for label, env in (("absent", {}), ("empty", {B.TOKEN_NAME: ""}), ("not the pinned value", {B.TOKEN_NAME: "OBStok" + "y" * 34})):
    f = Fake(body=answer([row(0, "hello")]))
    rc, text = run_main(["read", "--stem", STEM], f, env=env)
    check("token %s: refused, no call, no value printed" % label, rc == B.EX_REFUSED and not f.calls and TOKEN not in text and "yyyy" not in text and "PIN_" in text)
rc, text = run_main(["read", "--stem", STEM, "--token", TOKEN], Fake(body=answer([])))
check("a token on argv is a usage error", rc == B.EX_USAGE and TOKEN not in text)
rc, text = run_main([], Fake(body=answer([])))
check("no arguments is a usage error", rc == B.EX_USAGE)

# 4. order: the log's own timestamp, then seq; --last takes the tail; a retried batch counts once
evs = [row(5, "five", ts=T0 + 5000), row(0, "zero", ts=T0 + 9000), row(2, "two-b", ts=T0 + 2000), row(1, "two-a", ts=T0 + 2000), row(1, "two-a", ts=T0 + 2000)]
rows, counts = B.read(STEM, TOKEN, RUN, opener=Fake(body=answer(evs)), now=lambda: 1_800_000_100)
check("ordered by timestamp then seq, not seq alone", [r[2] for r in rows] == ["two-a", "two-b", "five", "zero"])
rows, _ = B.read(STEM, TOKEN, RUN, last=2, opener=Fake(body=answer(evs)), now=lambda: 1_800_000_100)
check("--last 2 is the two newest by the log timestamp", [r[2] for r in rows] == ["five", "zero"])
f = Fake(body=answer(evs))
B.read(STEM, TOKEN, RUN, since=1_799_999_000, opener=f, now=lambda: 1_800_000_100)
check("--since sets the start of the window (milliseconds)", f.calls[0][1]["timeframe"]["from"] == 1_799_999_000 * 1000)

# 5. N11 red rows: each is dropped and counted, never printed
bad_rows = [
    ("an extra key", row(1, "extra key line", extra="x")),
    ("a missing key", {"source": {"k": "boxline", "stem": STEM, "run": RUN, "seq": 1}, "timestamp": T0}),
    ("seq as a string", row("7", "string seq")),
    ("seq negative", row(-1, "negative seq")),
    ("seq over 999999", row(1000000, "huge seq")),
    ("seq a bool", row(True, "bool seq")),
    ("seq a float", row(2.0, "float seq")),
    ("a 300 byte line", row(3, "a " * 150)),
    ("an escape byte", row(4, "ansi \x1b[31mred")),
    ("a newline", row(5, "two\nlines")),
    ("an at sign", row(6, "mail me@x.example")),
    ("a hash", row(7, "see #123")),
    ("a backtick", row(8, "run `id`")),
    ("a double colon", row(9, "::set-output name=x")),
    ("a 32 character token", row(10, "secret " + "a" * 32)),
    ("a line that is not a string", row(11, ["list"])),
    ("an empty line", row(12, "")),
    ("a foreign stem", row(13, "other box line", stem="cq9z9zp-b02")),
    ("a foreign run", row(14, "other run line", run="runffffffffffff")),
    ("a run that is not a run id", row(15, "bad run id", run="not-a-run")),
    ("a timestamp that is a string", row(16, "string ts", ts="now")),
    ("a source that is not an object", {"source": "text", "timestamp": T0}),
    ("a row that is not an object", "just text"),
]
good = row(99, "the one good line", ts=T0 + 99000)
rows, counts = B.read(STEM, TOKEN, RUN, opener=Fake(body=answer([r for _, r in bad_rows] + [good])), now=lambda: 1_800_000_100)
check("only the one good row survives", [r[2] for r in rows] == ["the one good line"])
check("every bad row is counted", counts["dropped"] == len(bad_rows))
rc, text = run_main(["read", "--stem", STEM, "--run", RUN], Fake(body=answer([r for _, r in bad_rows] + [good])))
check("none of the planted text prints", rc == 0 and not any(w in text for w in ("extra key line", "bool seq", "ansi", "me@x", "set-output", "other box line", "other run line", "\x1b")))
check("the header says dropped=%d" % len(bad_rows), "dropped=%d" % len(bad_rows) in text)
check("a row without --run for another run is kept when it is a run id (the lead reads a stem, any run)", [r[2] for r in B.read(STEM, TOKEN, None, opener=Fake(body=answer([row(1, "other run ok", run="runffffffffffff")])), now=lambda: 1_800_000_100)[0]] == ["other run ok"])

# 6. a line that passes line_ok but changes under safe_line is cleaned again on read; the format is fixed
rc, text = run_main(["read", "--stem", STEM], Fake(body=answer([row(1, "a  spaced   line", ts=T0)])))
check("safe_line runs again on read (double spaces collapse)", "| a spaced line" in text and "a  spaced" not in text)
out = [x for x in text.splitlines()]
check("a fixed header, a fixed summary, then every line behind the prefix", out[0] == B.HEADER and out[1].startswith("# stem=%s run=any lines=1 " % STEM) and all(x.startswith(B.PREFIX) for x in out[2:]))
check("the line carries seq and the log time", out[2].startswith("box> 000001 20") and out[2].endswith("| a spaced line"))

# 7. the API: an error body never prints; a shape that is wrong is a fixed code
for status in (400, 401, 403, 429, 500, 503):
    rc, text = run_main(["read", "--stem", STEM], Fake(status=status, body=("{\"errors\":[\"%s\"]}" % PLANT).encode()))
    check("HTTP %d: the status and a fixed code, never the body" % status, rc == B.EX_API and PLANT not in text and ("http=%d code=HTTP_STATUS" % status) in text)
rc, text = run_main(["read", "--stem", STEM], Fake(body=("not json " + PLANT).encode()))
check("a 200 that is not JSON: BAD_JSON, the body not printed", rc == B.EX_API and "code=BAD_JSON" in text and PLANT not in text)
for label, body in (("success false", answer([row(1, "x")], success=False)), ("no events", json.dumps({"success": True, "result": {}}).encode()),
                    ("events not a list", json.dumps({"success": True, "result": {"events": {"events": PLANT}}}).encode()), ("a list at the top", b"[1,2]")):
    rc, text = run_main(["read", "--stem", STEM], Fake(body=body))
    check("a 200 with a wrong shape (%s): BAD_SHAPE and nothing printed from it" % label, rc == B.EX_API and "code=BAD_SHAPE" in text and PLANT not in text)
rc, text = run_main(["read", "--stem", STEM], Fake(body=b"x" * (B.MAX_BYTES + 1)))
check("a response over the size cap: TOO_BIG", rc == B.EX_API and "code=TOO_BIG" in text)


def boom(*a):
    raise B.ApiError("TIMEOUT")


rc, text = run_main(["read", "--stem", STEM], boom)
check("a transport timeout is a fixed code with status 0", rc == B.EX_API and "http=0 code=TIMEOUT" in text)

# 8. the row cap: rows past it are counted and never read
many = [row(i, "line %d" % i, ts=T0 + i) for i in range(B.MAX_ROWS + 25)]
rows, counts = B.read(STEM, TOKEN, RUN, opener=Fake(body=answer(many)), now=lambda: 1_800_000_100)
check("at most MAX_ROWS rows are read, the rest counted", len(rows) == B.MAX_ROWS and counts["over_cap"] == 25 and counts["seen"] == B.MAX_ROWS)

# 9. no lines: exit 3, a header only
rc, text = run_main(["read", "--stem", STEM], Fake(body=answer([])))
check("zero lines is exit 3 and a header with lines=0", rc == B.EX_NONE and "lines=0" in text)
rc, text = run_main(["read", "--stem", STEM], Fake(body=answer([bad_rows[0][1]])))
check("only dropped rows is also exit 3", rc == B.EX_NONE and "dropped=1" in text)

# 10. --public: the command line cannot prove a round state, so it is always refused; public_render takes a proof COLLECT built from the record (ernst, #3360)
leak = "login password=hunter22 done"
evs = [row(1, "a clean public line", ts=T0 + 1), row(2, leak, ts=T0 + 2), row(3, "Authorization: Bearer abc.def.ghi1234", ts=T0 + 3)]
f = Fake(body=answer(evs))
rc, text = run_main(["read", "--stem", STEM, "--public"], f)
check("--public from the command line is refused with no call", rc == B.EX_NOT_CLOSED and not f.calls and "PUBLIC_NEEDS_ROUND_PROOF" in text)
rc, text = run_main(["read", "--stem", STEM, "--public", "--closed"], Fake(body=answer(evs)))
check("--closed is no option any more: usage", rc == B.EX_USAGE)
rows10, counts10 = B.read(STEM, TOKEN, RUN, opener=Fake(body=answer(evs)), now=lambda: 1_800_000_100)
good = {"closed": True, "torn_down": [STEM], "sha_on_main": True}
lines10, n10 = B.public_render(STEM, RUN, rows10, counts10, good)
txt10 = "\n".join(lines10)
check("public_render with a round proof prints the clean line only", n10 == 1 and "a clean public line" in txt10 and "hunter22" not in txt10 and "abc.def" not in txt10)
check("public_render counts what it held back", "held_back=2" in txt10)
for label, proof in (("no proof", None), ("an open round", dict(good, closed=False)), ("the sha not on main", dict(good, sha_on_main=False)),
                     ("this stem not torn down", dict(good, torn_down=["cq7k2mp-b02"])), ("a truthy flag, not a proof", True), ("an extra key", dict(good, x=1)),
                     ("closed as a string", dict(good, closed="yes"))):
    try:
        B.public_render(STEM, RUN, rows10, counts10, proof)
        check("public_render refuses %s" % label, False)
    except B.ApiError as e:
        check("public_render refuses %s" % label, e.code == "PUBLIC_NEEDS_ROUND_PROOF")
rc, text = run_main(["read", "--stem", STEM], Fake(body=answer(evs)))
check("without --public the same lines print as they are (the lead's own read)", "hunter22" in text or "password=" in text)

# 10b. pf#3364 item 2: no answer, no timestamp and no exception gives a traceback; one bad row never loses the read
big_ts = 2 ** 53
rc, text = run_main(["read", "--stem", STEM], Fake(body=answer([row(1, "fine", ts=T0 + 1), row(2, "far future", ts=big_ts)])))
check("a timestamp of 2**53 is a dropped row, not a traceback, and the good row prints", rc == 0 and "fine" in text and "dropped=1" in text and "far future" not in text)
rc, text = run_main(["read", "--stem", STEM], Fake(body=answer([row(1, "old", ts=1_000_000)])))
check("a timestamp outside the asked window is dropped and counted", rc == B.EX_NONE and "dropped=1" in text)
rc, text = run_main(["read", "--stem", STEM], Fake(body=b"[" * 200000))
check("a body of 200000 [ is BAD_JSON, not a RecursionError", rc == B.EX_API and "code=BAD_JSON" in text and "Traceback" not in text)
rc, text = run_main(["read", "--stem", STEM], Fake(body=b'{"success":true,"result":' + b"[" * 100000))
check("a deeply nested body inside a valid prefix is BAD_JSON too", rc == B.EX_API and "code=BAD_JSON" in text)


def raises(*a):
    raise KeyError(PLANT)


rc, text = run_main(["read", "--stem", STEM], raises)
check("any other exception is one fixed line, exit 4, and no text of it", rc == B.EX_API and "http=0 code=INTERNAL" in text and PLANT not in text)
try:
    B.read(STEM, TOKEN, RUN, opener=raises, now=lambda: 1_800_000_100)
    check("read() gives ApiError INTERNAL to COLLECT", False)
except B.ApiError as e:
    check("read() gives ApiError INTERNAL to COLLECT", e.code == "INTERNAL" and PLANT not in str(e))
full = [row(i, "line %d" % i, ts=T0 + i) for i in range(B.MAX_ROWS)]
rows, counts = B.read(STEM, TOKEN, RUN, opener=Fake(body=answer(full)), now=lambda: 1_800_000_100)
check("a read that reached the row cap says so (capped=1)", counts["capped"] == 1)
rows, counts = B.read(STEM, TOKEN, RUN, opener=Fake(body=answer(full[:10])), now=lambda: 1_800_000_100)
check("a short read is not capped", counts["capped"] == 0)

# 11. the real opener: one url, no other
try:
    B.real_opener("https://example.com/x", b"{}", {}, 1)
    check("the real opener refuses any other url", False)
except B.ApiError as e:
    check("the real opener refuses any other url", e.code == "BAD_URL")

# 3b. the two reader names are separate (pf#3413): the lead path never needs the CI name, the CI path never takes the lead name
CI_NAME = "CF_OBS_READ_TOKEN"
check("boxlog reads the lead name, not the CI name", B.TOKEN_NAME == "CF_OBS_READ_TOKEN_LEAD" and CI_NAME != B.TOKEN_NAME)
f = Fake(body=answer([row(0, "hello")]))
rc, text = run_main(["read", "--stem", STEM], f, env={CI_NAME: TOKEN})
check("only the CI token in the environment: refused, no call", rc == B.EX_REFUSED and not f.calls and "PIN_ABSENT" in text and TOKEN not in text)
f = Fake(body=answer([row(0, "hello")]))
rc, text = run_main(["read", "--stem", STEM], f, env={B.TOKEN_NAME: TOKEN, CI_NAME: "x"})
check("the lead token alone is enough; the CI name is not needed", rc == 0 and len(f.calls) == 1)
REAL0 = P.read_pins()
check("the real pin file pins the lead name once", len(REAL0[B.TOKEN_NAME]) == 1)
f = Fake(body=answer([row(0, "hello")]))
only_ci = os.path.join(tempfile.mkdtemp(prefix="boxlog-test."), "pins.json")
json.dump({CI_NAME: [P.pin_of(CI_NAME, TOKEN)]}, open(only_ci, "w"))
rc, text = run_main(["read", "--stem", STEM], f, env=ENV, pins_path=only_ci)
check("a pin under the CI name does not admit the lead name", rc == B.EX_REFUSED and not f.calls and "PIN_NOT_DEFINED" in text)
REAL = P.read_pins()
check("the real pin file: the CI name holds one pin (the lead token is never in it)", len(REAL[CI_NAME]) == 1 and REAL[CI_NAME][0] not in REAL.get(B.TOKEN_NAME, []))
import collect_main as CM
check("the CI collect path never names the lead name", B.TOKEN_NAME not in CM.ALL_SECRET_NAMES and CI_NAME in CM.CLOUD_SECRETS)
wf = open(os.path.join(HERE, "..", "..", "..", ".github", "workflows", "conformance-collect.yml")).read()
check("the collect workflow never passes the lead name", B.TOKEN_NAME not in wf and CI_NAME in wf)

# 12. the module returns no verdict and has no handle to a store: its imports, parsed (ernst #3360 item 6)
import ast
tree = ast.parse(open(os.path.join(HERE, "boxlog.py")).read())
imported = set()
for n in ast.walk(tree):
    if isinstance(n, ast.Import):
        imported |= {a.name.split(".")[0] for a in n.names}
    elif isinstance(n, ast.ImportFrom):
        imported.add((n.module or "").split(".")[0])
ALLOWED = {"json", "os", "re", "sys", "urllib", "classify", "contract", "kinds", "record", "redact", "pins", "datetime", "time"}
check("boxlog.py imports only the closed list (no store, collect, teardown, results, r2, start, failures, broker)", imported <= ALLOWED)

print("FAIL %d: %s" % (len(FAILS), FAILS) if FAILS else "boxlog_test: all ok")
sys.exit(1 if FAILS else 0)

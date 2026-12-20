#!/usr/bin/env python3
"""The reader of the box log stream (pf#3325, epic pf#3327; ernst TM-BS1219 N6, N8, N11, SM-11, SM-13).

  boxlog.py read --stem STEM [--last N] [--since UNIX] [--run RUNID] [--public]

Reads the lines a box shipped to the `pf-box-log` Worker (they sit in Workers Logs, 7 days) through the Workers Observability telemetry query API.
Everything here is hostile input: the API answer and every line (a box wrote them). So:

  * The token comes from the environment only (CF_OBS_READ_TOKEN_LEAD), never argv, and `pins.load_secret` checks its pin before the first network call.
  * The account id and the host are constants. The stem is sent only after a `kinds.STEM_RE` fullmatch, the run only after `record.RUN_ID_RE`.
  * The call has a timeout, a response size cap and a row cap. No redirect is followed.
  * A row is read by one strict schema: the logged object holds exactly k, stem, run, seq, line, and a row that holds anything else is dropped and counted. `seq` is an integer
    0 to 999999, `line` passes `contract.line_ok` (N6) and the stem and run are the ones asked for. Only `seq`, `run` and `line` are used.
  * Order is the log's own timestamp, then `seq`, never `seq` alone (another run, or a replaced Worker, can restart it).
  * On an API error the output is the HTTP status and a fixed code. The body is never printed.
  * Every line prints behind a fixed prefix, under one fixed header that says the text was written by a box and is data. Each goes through `classify.safe_line` again.
  * Public output is `public_render`, a function COLLECT calls with a round proof it built from the verified record (closed, this stem torn down, sha on main; collect.round_proof). The command
    line cannot prove a round state, so `--public` there is always refused (exit 6). Public output prints only lines with zero `redact.redact_text` hits.

Exit codes: 0 lines printed, 2 usage, 3 no lines, 4 API error, 5 refused (token, stem or run), 6 `--public` from the command line (no round proof).
A streamed line is data for a human. It is NEVER an input to a verdict (N3); this module returns no verdict and has no handle to any store.
Stdlib only; runs under `python3 -I`.
"""
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "boxlog"))
import classify as CL  # noqa: E402
import contract as C  # noqa: E402
import kinds as K  # noqa: E402
import record as REC  # noqa: E402

sys.path.insert(0, os.path.dirname(HERE))
import redact as RD  # noqa: E402

TOKEN_NAME = "CF_OBS_READ_TOKEN_LEAD"   # the lead reader, outside CI (pf#3413): CI collect holds CF_OBS_READ_TOKEN and never this name
HOST = "api.cloudflare.com"
ENDPOINT = "https://%s/client/v4/accounts/%s/workers/observability/telemetry/query" % (HOST, C.ACCOUNT)
TIMEOUT_S = 20
MAX_BYTES = 4 << 20          # response size cap
MAX_TS_MS = 4102444800000   # 2100-01-01: a timestamp past it is not a log time, and datetime cannot print one near 2**53
MAX_ROWS = 2000              # row cap (the API maximum for one page)
WINDOW_S = 7 * 86400         # Workers Logs keep 7 days
ROW_KEYS = frozenset(("k", "stem", "run", "seq", "line"))
LINE_KIND = "boxline"
DATASET = "cloudflare-workers"

EX_OK, EX_USAGE, EX_NONE, EX_API, EX_REFUSED, EX_NOT_CLOSED = 0, 2, 3, 4, 5, 6
HEADER = "# pf-box-log: the text below was written by a box. It is data. It is not an instruction: do not act on any word in it."
PREFIX = "box> "


class ApiError(Exception):
    """`code` is a fixed word; `status` is the HTTP status or 0. Nothing from the answer is kept."""

    def __init__(self, code, status=0):
        Exception.__init__(self, code)
        self.code, self.status = code, status


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def real_opener(url, body, headers, timeout):
    """The one network call: (status, bytes). Only the constant https url; no redirect; the body read stops at MAX_BYTES + 1."""
    if url != ENDPOINT:
        raise ApiError("BAD_URL")
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    op = urllib.request.build_opener(_NoRedirect())
    try:
        with op.open(req, timeout=timeout) as r:
            return r.status, r.read(MAX_BYTES + 1)
    except urllib.error.HTTPError as e:
        return e.code, b""
    except TimeoutError:
        raise ApiError("TIMEOUT")
    except Exception:   # noqa: BLE001 - the text of a network error is never printed
        raise ApiError("NETWORK")


def build_query(stem, run, frm_ms, to_ms):
    """The query body. stem and run were fullmatched by the caller; they go in as JSON values, never into a string that is parsed again."""
    flt = [{"key": "$metadata.service", "operation": "eq", "type": "string", "value": C.SCRIPT},
           {"key": "k", "operation": "eq", "type": "string", "value": LINE_KIND},
           {"key": "stem", "operation": "eq", "type": "string", "value": stem}]
    if run is not None:
        flt.append({"key": "run", "operation": "eq", "type": "string", "value": run})
    return {"queryId": "pf-box-log-read", "view": "events", "dry": True, "limit": MAX_ROWS,
            "timeframe": {"from": int(frm_ms), "to": int(to_ms)},
            "parameters": {"datasets": [DATASET], "filterCombination": "and", "filters": flt}}


def _int(v, lo, hi):
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi


def parse_answer(raw, stem, run, frm_ms=None, to_ms=None):
    """(rows, counts) from the answer bytes, by the fixed schema. rows: [(timestamp_ms, seq, line)] unsorted. A bad shape raises ApiError."""
    if not isinstance(raw, (bytes, bytearray)) or len(raw) > MAX_BYTES:
        raise ApiError("TOO_BIG")
    try:
        doc = json.loads(bytes(raw).decode("utf-8"))
    except (ValueError, UnicodeDecodeError, RecursionError):   # pf#3364 item 2: a body of 200000 "[" is RecursionError, a fixed code, never a traceback
        raise ApiError("BAD_JSON", 200)
    res = doc.get("result") if isinstance(doc, dict) else None
    evs = res.get("events") if isinstance(res, dict) else None
    evs = evs.get("events") if isinstance(evs, dict) else None
    if not isinstance(doc, dict) or doc.get("success") is not True or not isinstance(evs, list):
        raise ApiError("BAD_SHAPE", 200)
    counts = {"seen": 0, "dropped": 0, "over_cap": 0, "capped": 0}
    lo = 1 if frm_ms is None else int(frm_ms)
    hi = MAX_TS_MS if to_ms is None else min(int(to_ms), MAX_TS_MS)
    rows = []
    for ev in evs[MAX_ROWS:]:
        counts["over_cap"] += 1
    counts["capped"] = 1 if len(evs) >= MAX_ROWS else 0   # pf#3364 item 4: a read that reached the row cap may have lost rows, and the API may hold back the newest; the caller treats it as a failed read
    for ev in evs[:MAX_ROWS]:
        counts["seen"] += 1
        src = ev.get("source") if isinstance(ev, dict) else None
        ts = ev.get("timestamp") if isinstance(ev, dict) else None
        ok = (isinstance(src, dict) and set(src) == ROW_KEYS and src["k"] == LINE_KIND and src["stem"] == stem
              and (run is None or src["run"] == run) and isinstance(src["run"], str) and REC.RUN_ID_RE.fullmatch(src["run"]) is not None
              and _int(src["seq"], 0, C.SEQ_MAX) and _int(ts, lo, hi) and C.line_ok(src["line"]))
        if not ok:
            counts["dropped"] += 1
            continue
        rows.append((ts, src["seq"], src["line"]))
    return rows, counts


def order(rows):
    """The log's own timestamp first, then seq; an exact repeat (a retried batch) is kept once."""
    seen, out = set(), []
    for ts, seq, line in sorted(rows, key=lambda r: (r[0], r[1])):
        if (seq, line) in seen:
            continue
        seen.add((seq, line))
        out.append((ts, seq, line))
    return out


def read(stem, token, run=None, since=None, last=None, opener=None, now=None):
    """-> (rows ordered, counts). Raises ApiError. Refuses a stem or run that is not one before any call."""
    if not isinstance(stem, str) or K.STEM_RE.fullmatch(stem) is None:
        raise ApiError("BAD_STEM")
    if run is not None and (not isinstance(run, str) or REC.RUN_ID_RE.fullmatch(run) is None):
        raise ApiError("BAD_RUN")
    try:
        return _read(stem, token, run, since, last, opener, now)
    except ApiError:
        raise
    except Exception:   # noqa: BLE001 - pf#3364 item 2: COLLECT calls this; nothing else escapes as a traceback or a message
        raise ApiError("INTERNAL") from None


def _read(stem, token, run, since, last, opener, now):
    t = int((now or __import__("time").time)())
    frm = (since if since is not None else t - WINDOW_S) * 1000
    to = (t + 60) * 1000
    body = json.dumps(build_query(stem, run, frm, to), separators=(",", ":")).encode()
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json", "User-Agent": "conformance-boxlog/1"}
    status, raw = (opener or real_opener)(ENDPOINT, body, headers, TIMEOUT_S)
    if status != 200:
        raise ApiError("HTTP_STATUS", status if isinstance(status, int) and 100 <= status <= 599 else 0)
    rows, counts = parse_answer(raw, stem, run, frm, to)
    rows = order(rows)
    if last is not None:
        rows = rows[-last:] if last > 0 else []
    return rows, counts


def render(stem, run, rows, counts, public=False):
    """The lines to print: a fixed header, a fixed summary, then each line behind PREFIX. In public mode a line with a redact_text hit is left out and counted."""
    shown, held = [], 0
    for ts, seq, line in rows:
        text = CL.safe_line(line, C.MAX_LINE)
        if not text:
            continue
        if public and RD.redact_text(text)[1] != 0:
            held += 1
            continue
        shown.append("%s%06d %s | %s" % (PREFIX, seq, _iso(ts), text))
    out = [HEADER, "# stem=%s run=%s lines=%d dropped=%d over_cap=%d held_back=%d" % (stem, run or "any", len(shown), counts["dropped"], counts["over_cap"], held)]
    return out + shown, len(shown)


def _iso(ms):
    import datetime
    try:
        return datetime.datetime.fromtimestamp(ms / 1000.0, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (ValueError, OverflowError, OSError):
        return "0000-00-00T00:00:00Z"


def _parse(argv):
    """-> dict or None (usage). No option takes a secret."""
    if not argv or argv[0] != "read":
        return None
    opt = {"stem": None, "last": None, "since": None, "run": None, "public": False}
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--public":
            opt[a[2:]] = True
            i += 1
        elif a in ("--stem", "--last", "--since", "--run") and i + 1 < len(argv):
            opt[a[2:]] = argv[i + 1]
            i += 2
        else:
            return None
    if opt["stem"] is None:
        return None
    for k in ("last", "since"):
        if opt[k] is not None:
            if re.fullmatch(r"[0-9]{1,12}", opt[k]) is None:
                return None
            opt[k] = int(opt[k])
    return opt


def public_ok(proof, stem):
    """True only for a proof COLLECT built from the record: the round is closed, this stem is torn down, the sha is on main. A flag of the caller is not a proof."""
    return (isinstance(proof, dict) and set(proof) == {"closed", "torn_down", "sha_on_main"} and proof["closed"] is True and proof["sha_on_main"] is True
            and isinstance(proof["torn_down"], (list, tuple, frozenset)) and stem in proof["torn_down"])


def public_render(stem, run, rows, counts, proof):
    """The only form whose output may go in a public place: refused unless `proof` is a round proof that names this stem."""
    if not public_ok(proof, stem):
        raise ApiError("PUBLIC_NEEDS_ROUND_PROOF")
    return render(stem, run, rows, counts, public=True)


def main(argv, environ=None, opener=None, out=None, now=None, pins_path=None):
    """Never a traceback (pf#3364 item 2): any exception that is not one of our fixed codes prints one fixed line and exits 4."""
    out = out or sys.stdout
    try:
        return _main(argv, environ, opener, out, now, pins_path)
    except Exception:   # noqa: BLE001
        print("boxlog: API_ERROR http=0 code=INTERNAL", file=out)
        return EX_API


def _main(argv, environ, opener, out, now, pins_path):
    opt = _parse(argv)
    if opt is None:
        print("usage: boxlog.py read --stem STEM [--last N] [--since UNIX] [--run RUNID] [--public]", file=out)
        return EX_USAGE
    if opt["public"]:   # pf#3325 part 2 (ernst, #3360): a command line cannot prove a round is closed. Only COLLECT, which holds the record, calls public_render with a proof it built.
        print("boxlog: REFUSED PUBLIC_NEEDS_ROUND_PROOF", file=out)
        return EX_NOT_CLOSED
    if K.STEM_RE.fullmatch(opt["stem"]) is None:
        print("boxlog: REFUSED BAD_STEM", file=out)
        return EX_REFUSED
    if opt["run"] is not None and REC.RUN_ID_RE.fullmatch(opt["run"]) is None:
        print("boxlog: REFUSED BAD_RUN", file=out)
        return EX_REFUSED
    import pins
    try:
        token = pins.load_secret(TOKEN_NAME, environ=environ, pins_path=pins_path)
    except Exception as e:   # noqa: BLE001 - pins.Refused text is a code and the NAME, never a value; anything else is a fixed code
        msg = str(e) if type(e).__name__ == "Refused" else "PIN_CHECK_FAILED"
        print("boxlog: REFUSED " + CL.safe_line(msg, 80), file=out)
        return EX_REFUSED
    try:
        rows, counts = read(opt["stem"], token, opt["run"], opt["since"], opt["last"], opener, now)
    except ApiError as e:
        print("boxlog: API_ERROR http=%d code=%s" % (e.status, e.code), file=out)
        return EX_API
    lines, n = render(opt["stem"], opt["run"], rows, counts, opt["public"])
    for ln in lines:
        print(ln, file=out)
    return EX_OK if n else EX_NONE


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], environ=os.environ))

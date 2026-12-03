#!/usr/bin/env python3
"""Sprint pc1202 live event reader (#1649 item 4). READ-ONLY: it only POSTs a query to the Workers observability
telemetry API (the same call deploy/doctor-lib/facts.py makes) with a read-only token, and returns the site's own console
lines for a time window in the shape pc_run.py reads: a dict per line, the line's own fields (the event name is `m`) plus
`ts` in milliseconds.

    PC_ACCOUNT_ID=<account> PC_SERVICE=<user worker name> PC_LOG_TOKEN=<read-only token> (used by pc_run.py --live)

Facts it relies on (measured by earlier sprints, doctor-lib/facts.py, 2026-11-15; NOT re-measured by this change):
  - dataset cloudflare-workers; a console line of ours has $metadata.type cf-worker, its fields in `source`, and a FILTER
    names a field by its bare key ("m", never "source.m");
  - a window is {"from": ms, "to": ms}.
Rules:
  - a read that fails, a reply of an unexpected shape, or a reply that hit the row limit is a ReaderError, never an empty
    list: an absent reading is not a quiet window. pc_run turns a ReaderError into "no lines", so the row is
    `not classified` (the reader-liveness rule), never `works`;
  - the token is read from the environment by the caller and sent in a header by facts.Api; it is never in a URL, a body
    or argv, and never printed;
  - nothing is kept from a line but its fields; the runner publishes counts only (pc_lib.make_row).
Liveness: the reader also says whether the site's own log has ANY row in the window (a console line, or an invocation row
when invocation logs are on). The harness makes requests in every window, so none at all means the reader or the logging
is dead. Whether the plain requests of a window leave such a row on a b-dosql and an `a` site is NOT measured here."""
import os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "deploy", "doctor-lib"))
import facts as F  # noqa: E402  (Api, count and the filter helpers; one copy of the telemetry call)

ROW_LIMIT = 1000


class ReaderError(Exception):
    """The read failed, or its answer cannot be trusted. Carries a class name only, never a body or a token."""


def _filters(service, extra=()):
    return [F._svc(service)] + list(extra)


def read_window(api, service, t0, t1):
    """Our console lines with an `m` field in [t0, t1] (ms), oldest first. Raises ReaderError."""
    body = {"queryId": "pc1202-events", "timeframe": {"from": int(t0), "to": int(t1)}, "view": "events", "limit": ROW_LIMIT,
            "parameters": {"datasets": [F.DATASET],
                           "filters": _filters(service, [F._leaf("$metadata.type", "eq", "cf-worker"), F._leaf("m", "exists", "")])}}
    res = api.query(body)
    if res is None:
        raise ReaderError("query-failed")
    ev = res.get("events")
    rows = ev.get("events") if isinstance(ev, dict) else None
    if not isinstance(rows, list):
        raise ReaderError("unexpected-shape")
    if len(rows) >= ROW_LIMIT:
        raise ReaderError("row-limit")  # a truncated window is not a window
    out = []
    for r in rows:
        src = r.get("source") if isinstance(r, dict) else None
        ts = r.get("timestamp") if isinstance(r, dict) else None
        if not isinstance(src, dict) or isinstance(ts, bool) or not isinstance(ts, (int, float)) or not isinstance(src.get("m"), str):
            continue  # a text line, or a row with no usable time or event name: not ours
        if t0 <= ts <= t1:
            out.append({**src, "ts": ts})
    out.sort(key=lambda e: e["ts"])
    return out


def any_rows(api, service, t0, t1):
    """True when the site's own log has a console line or an invocation row in the window; raises ReaderError when it cannot
    be read. Counts come from the calculations view (complete by construction, facts.py)."""
    window = {"from": int(t0), "to": int(t1)}
    n = F.count(api, window, _filters(service))
    if n is None:
        raise ReaderError("count-failed")
    return n > 0


def live_events_fn(api, service, log=None):
    """events_fn(t0, t1) for pc_run.run_plugin, with an `alive(t0, t1)` attribute it uses for the liveness check. A
    ReaderError is reported by class name on `log` (a callable) and becomes an empty window and alive False."""
    def say(e):
        if log:
            log("event reader: " + str(e))

    def fn(t0, t1):
        try:
            return read_window(api, service, t0, t1)
        except ReaderError as e:
            say(e)
            return []

    def alive(t0, t1):
        try:
            return any_rows(api, service, t0, t1)
        except ReaderError as e:
            say(e)
            return False
    fn.alive = alive
    return fn


def from_env(env=os.environ, log=None):
    """(events_fn) from PC_ACCOUNT_ID, PC_SERVICE and PC_LOG_TOKEN. Raises ValueError when one is missing or malformed."""
    acct, svc, tok = env.get("PC_ACCOUNT_ID", ""), env.get("PC_SERVICE", ""), env.get("PC_LOG_TOKEN", "")
    import re
    if not re.fullmatch(r"[0-9a-f]{32}", acct) or not re.fullmatch(r"[A-Za-z0-9._-]{1,63}", svc) or not tok:
        raise ValueError("PC_ACCOUNT_ID (32 hex), PC_SERVICE and PC_LOG_TOKEN are all needed")
    base = "https://api.cloudflare.com/client/v4"
    if env.get("PC_ALLOW_LOCAL") == "1" and env.get("PC_API_BASE", "").startswith("http://127.0.0.1:"):
        base = env["PC_API_BASE"]  # tests only: the token never goes to a base other than Cloudflare or localhost
    return live_events_fn(F.Api(base.rstrip("/") + "/accounts/" + acct, tok), svc, log)

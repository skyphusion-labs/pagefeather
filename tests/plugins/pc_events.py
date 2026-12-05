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
  - ONE result for a window (RV-1655 B1). Any failure of the events read raises ReaderError, and pc_run turns that into a
    window that is `not classified`, never `works`: a failed call, a reply of another shape (also a reply that is not an
    object), a reply that hit the row limit (a plugin can send many lines, T4), and a short read (the rows returned are
    not the count the calculations view gives for the same window and filters). An absent reading is not a quiet window;
  - the token is read from the environment by the caller and sent in a header by facts.Api; it is never in a URL, a body
    or argv, and never printed;
  - nothing is kept from a line but its fields; the runner publishes counts only (pc_lib.make_row).
Liveness (RV-1655 S1): `seen_since(tm, t1)` says whether the site's own log has ANY row (a console line, or an invocation
row when invocation logs are on) at or after the end marker the harness sent after the window. Not a row somewhere in the
window: the log must have reached the END of it. Whether the plain marker request leaves such a row on a b-dosql and an `a`
site is NOT measured here."""
import os, re, sys, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "deploy", "doctor-lib"))
import facts as F  # noqa: E402  (Api, count and the filter helpers; one copy of the telemetry call)
import pc_lib as P  # noqa: E402

ROW_LIMIT = 1000
ReaderError = P.ReaderError  # one class: pc_run catches it by this name


def _filters(service, extra=()):
    return [F._svc(service)] + list(extra)


def _ours(service):
    return _filters(service, [F._leaf("$metadata.type", "eq", "cf-worker"), F._leaf("m", "exists", "")])


def _count(api, t0, t1, filters):
    try:
        n = F.count(api, {"from": int(t0), "to": int(t1)}, filters)
    except (AttributeError, TypeError, KeyError, ValueError, IndexError):
        raise ReaderError("unexpected-shape")
    if n is None:
        raise ReaderError("count-failed")
    return n


def read_window(api, service, t0, t1):
    """Our console lines with an `m` field in [t0, t1] (ms), oldest first. Raises ReaderError (see the rules above)."""
    body = {"queryId": "pc1202-events", "timeframe": {"from": int(t0), "to": int(t1)}, "view": "events", "limit": ROW_LIMIT,
            "parameters": {"datasets": [F.DATASET], "filters": _ours(service)}}
    res = api.query(body)
    if res is None:
        raise ReaderError("query-failed")
    ev = res.get("events") if isinstance(res, dict) else None
    rows = ev.get("events") if isinstance(ev, dict) else None
    if not isinstance(rows, list):
        raise ReaderError("unexpected-shape")
    if len(rows) >= ROW_LIMIT:
        raise ReaderError("row-limit")  # a truncated window is not a window
    if _count(api, t0, t1, _ours(service)) != len(rows):  # rows read must equal the rows counted (same window, same filters)
        raise ReaderError("short-read")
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


def find_marker(api, service, token, t0, t1):
    """RULING PC-CLOCK: the LOG clock time (ms) of the request whose path holds `token` (a unique marker path), read in [t0, t1] (box clock, widened by the caller), or
    None when no row of the site's own log has it yet. The newest row of that request: its perf and req rows carry the path and are written when the request ends,
    after its frame-open row. Raises ReaderError like read_window."""
    ts = [x["ts"] for x in read_window(api, service, t0, t1) if isinstance(x.get("path"), str) and token in x["path"]]
    return max(ts) if ts else None


def any_rows(api, service, t0, t1):
    """True when the site's own log has a console line or an invocation row in [t0, t1]; raises ReaderError when it cannot
    be read. Counts come from the calculations view (complete by construction, facts.py)."""
    return _count(api, t0, t1, _filters(service)) > 0


def _marker(api, service, token, t0, t1, say):
    try:
        return find_marker(api, service, token, t0, t1)
    except ReaderError as err:
        say(err)
        raise


def live_events_fn(api, service, log=None):
    """events_fn(t0, t1) for pc_run.run_plugin, with a `seen_since(tm, t1)` attribute for the liveness check. Both raise
    ReaderError (reported by class name on `log`, a callable); pc_run makes the window `not classified`."""
    def say(e):
        if log:
            log("event reader: " + str(e))

    def fn(t0, t1):
        try:
            return read_window(api, service, t0, t1)
        except ReaderError as e:
            say(e)
            raise

    def seen_since(tm, t1):
        try:
            return any_rows(api, service, tm, t1)
        except ReaderError as e:
            say(e)
            raise
    def count_before(t0, t1):
        """The count of our console lines (with an m field) in [t0, t1]; the stability poll of pc_run (RULING S2H3). Raises ReaderError."""
        try:
            return _count(api, t0, t1, _ours(service))
        except ReaderError as e:
            say(e)
            raise
    fn.seen_since = seen_since
    fn.count_before = count_before
    fn.find_marker = lambda token, t0, t1: _marker(api, service, token, t0, t1, say)
    return fn


def api_base(env):
    """https://api.cloudflare.com, unless PC_ALLOW_LOCAL=1 (tests only) and PC_API_BASE parses to http on host 127.0.0.1
    (RV-1655 N2: the HOST is compared, not a prefix of the text)."""
    base = "https://api.cloudflare.com/client/v4"
    if env.get("PC_ALLOW_LOCAL") == "1":
        try:
            u = urllib.parse.urlsplit(env.get("PC_API_BASE", ""))
            if u.scheme == "http" and u.hostname == "127.0.0.1" and u.port and not u.username and not u.password:
                return env["PC_API_BASE"].rstrip("/")
        except ValueError:
            pass
    return base


def from_env(env=os.environ, log=None):
    """(events_fn) from PC_ACCOUNT_ID, PC_SERVICE and PC_LOG_TOKEN. Raises ValueError when one is missing or malformed."""
    acct, svc, tok = env.get("PC_ACCOUNT_ID", ""), env.get("PC_SERVICE", ""), env.get("PC_LOG_TOKEN", "")
    if not re.fullmatch(r"[0-9a-f]{32}", acct) or not re.fullmatch(r"[A-Za-z0-9._-]{1,63}", svc) or not tok:
        raise ValueError("PC_ACCOUNT_ID (32 hex), PC_SERVICE and PC_LOG_TOKEN are all needed")
    return live_events_fn(F.Api(api_base(env) + "/accounts/" + acct, tok), svc, log)

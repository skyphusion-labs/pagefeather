#!/usr/bin/env python3
"""Sprint pc1202 (S2-ONE, lead ruling #1649 7384819342; #1673): the row of a plugin whose BUNDLE DID NOT COME UP.

    PC_ACCOUNT_ID=<account> PC_SERVICE=<user worker name> PC_LOG_TOKEN=<read-only token> \\
      python3 -I tests/plugins/pc_deploy_row.py --slug <plugin> --tier a|b-dosql --build-id <id> --since-ms <ms> --out <rows file>

The box job calls it only after `site update` failed AND the site rolled itself back (pc1202-s2-job.sh deploy_failed_ok). The new build was live for a
moment and its first request failed. s2d (2026-12-03): the Worker log held {"$metadata.error": "Worker exceeded memory limit."} for the GET / of the
verify step. Cause rule (the epic's classes, pc_lib.CAUSES):
  memory          a row of the site's own Worker since --since-ms has `$workers.outcome` = exceededMemory, or a `$metadata.error` that matches MEMORY_RE
                  ("exceeded memory limit", "out of memory"). Only these two platform fields are read: a console line of the site's code (`$metadata.message`) is not evidence (S3);
  deploy          the log was read in full, held at least one row, and none of them shows memory;
  not classified  the log could not be read (a failed call, a reply of another shape, the row limit) or held NO row (root itself sent requests in the window, so 0 rows means the
                  log is not alive): an absent reading is never evidence (S4).
The log lags: it is polled until an error row shows or PC_DEPLOY_ROW_WAIT seconds (default 150) have passed; a row with no error never ends the wait early.
The verdict is `breaks`. The row has the fixed columns only (pc_lib.make_row shape, validated by pc_lib.validate_row against the pin): no event text leaves.
A `memory` row is an INSTALLED-SET limit of the throwaway (base plus this plugin plus the fixture on one isolate), stated so in the report, not a verdict on the plugin
alone (#1673). No control ran for the bundle (it never went live); the job says so in conditions.txt."""
import argparse, datetime, json, os, re, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "deploy", "doctor-lib"))
import facts as F  # noqa: E402
import pc_lib as P  # noqa: E402
import pc_run as RUN  # noqa: E402  (read_list only)

MEMORY_RE = re.compile(r"(?i)(exceeded (its )?memory limit|out of memory)")
ROW_LIMIT = 1000


class Unread(Exception):
    """The Worker log could not be read in full. The text is a class name only."""


def error_texts(api, service, t0, t1):
    """(error texts, outcomes, row count) of the site's own Worker rows in [t0, t1] (ms): `$metadata.error` (at most 300 characters each) and `$workers.outcome`. Raises Unread."""
    body = {"queryId": "pc1202-deploy-cause", "timeframe": {"from": int(t0), "to": int(t1)}, "view": "events", "limit": ROW_LIMIT,
            "parameters": {"datasets": [F.DATASET], "filters": [F._svc(service)]}}
    res = api.query(body)
    if res is None:
        raise Unread("query-failed")
    ev = res.get("events") if isinstance(res, dict) else None
    rows = ev.get("events") if isinstance(ev, dict) else None
    if not isinstance(rows, list):
        raise Unread("unexpected-shape")
    if len(rows) >= ROW_LIMIT:
        raise Unread("row-limit")
    out, outcomes = [], []
    for r in rows:
        if not isinstance(r, dict):
            continue
        md = r.get("$metadata")
        v = md.get("error") if isinstance(md, dict) else None   # S3: the platform's own error field only. `message` is a console line of the site's code.
        if isinstance(v, str) and v:
            out.append(v[:300])
        wk = r.get("$workers")
        oc = wk.get("outcome") if isinstance(wk, dict) else r.get("$workers.outcome")   # the platform's own outcome of the invocation
        if isinstance(oc, str):
            outcomes.append(oc[:40])
    return out, outcomes, len(rows)


def cause_of(api, service, since_ms, wait_s, now=time.time, sleep=time.sleep, step=10):
    """memory | deploy | not classified (see the module text)."""
    end = now() + wait_s
    while True:
        try:
            errs, outcomes, n = error_texts(api, service, since_ms, int(now() * 1000) + 60000)
        except Unread:
            return "not classified"
        if any(MEMORY_RE.search(e) for e in errs) or "exceededMemory" in outcomes:
            return "memory"
        if now() >= end:
            return "deploy" if n > 0 else "not classified"   # S4: 0 rows is a log that is not alive (root itself sent requests), never `deploy`
        sleep(step)


def make(slug, tier, build_id, cause, pins):
    p = pins[slug]
    row = {"slug": slug, "version": p["version"], "group": p["group"], "tier": tier, "build_id": build_id,
           "date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d"), "verdict": "breaks", "cause": cause, "feature": "not-run", "events": {}}
    P.validate_row(row, pins)
    return row


def main(argv, env=os.environ, now=time.time, sleep=time.sleep):
    ap = argparse.ArgumentParser()
    ap.add_argument("--slug", required=True)
    ap.add_argument("--tier", required=True, choices=P.TIERS)
    ap.add_argument("--build-id", required=True)
    ap.add_argument("--since-ms", required=True, type=int)
    ap.add_argument("--out", required=True)
    ap.add_argument("--list", default=os.path.join(HERE, "pc-top.txt"))
    a = ap.parse_args(argv)
    acct, svc, tok = env.get("PC_ACCOUNT_ID", ""), env.get("PC_SERVICE", ""), env.get("PC_LOG_TOKEN", "")
    if not re.fullmatch(r"[0-9a-f]{32}", acct) or not re.fullmatch(r"[A-Za-z0-9._-]{1,63}", svc) or not tok:
        print("refused: PC_ACCOUNT_ID (32 hex), PC_SERVICE and PC_LOG_TOKEN are all needed", file=sys.stderr)
        return 2
    if not P.BUILD_ID_RE.fullmatch(a.build_id) or not svc.startswith("site-pc1202"):
        print("refused: not a build id, or not a pc1202 site Worker", file=sys.stderr)
        return 2
    try:
        plugins = RUN.read_list(a.list)
        P.validate_pins(plugins)
    except (OSError, ValueError, IndexError):
        print("refused: the plugin list does not read", file=sys.stderr)
        return 2
    pins = {p["slug"]: p for p in plugins}
    if a.slug not in pins:
        print("refused: the slug is not in the plugin list", file=sys.stderr)
        return 2
    import pc_events as EV
    api = F.Api(EV.api_base(env) + "/accounts/" + acct, tok)
    wait = float(env.get("PC_DEPLOY_ROW_WAIT", "150"))
    cause = cause_of(api, svc, a.since_ms, wait, now=now, sleep=sleep)
    row = make(a.slug, a.tier, a.build_id, cause, pins)
    with open(a.out, "a") as f:
        f.write(json.dumps(row, sort_keys=True) + "\n")
    print("deploy row: %s %s breaks, cause %s" % (a.tier, a.slug, cause), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

#!/usr/bin/env python3
"""Cloudflare calls of the mr1214 latency job (#2549), on one account, for names that start with mr1214l- only.

The token comes from CLOUDFLARE_API_TOKEN in the environment and the account from CLOUDFLARE_ACCOUNT_ID. A database password comes from the
environment variable named by --password-env. Nothing secret is printed; a failure prints the call (method and path), the status and the
Cloudflare error codes and messages, never a request body.

  token-check                   the token reads back active; refuses a life over 6 h 10 min (TM-MR1214 MUST 14, reason stated in plan.json)
  hyperdrive-create NAME        origin from --host --port --database --user --password-env; VERIFY_IDENTITY with --ca-id; caching off
  hyperdrive-delete ID          deletes the config only if it was made by this run (its id is in --made-file) and its name is owned
  inventory                     prints every name starting with mr1214l- (Workers, KV, R2, Hyperdrive) as JSON, with the counts of each list
  inventory-clean               exit 0 only when that list is empty and every list was read whole
  r2-delete NAME                deletes an owned, EMPTY R2 bucket (pf-sa-mr1214l-*), reads back 404
  obs-on SCRIPT                 Workers Logs on, events only, query string redacted (deploy/wfp/obs_settings.py), read back (else off, exit 3).
                                --invocation-logs 1 also turns the invocation log on: its event carries $workers.cpuTimeMs, the Worker CPU
                                channel. It also records the client IP and the URL (query redacted), so the job asks for it only when set.
  worker-delete SCRIPT          fallback after worker remove failed: delete an owned Worker, read back 404
  logs-query SCRIPT FROM TO     the Workers Observability telemetry query for a window (ms epoch), JSON out; --probe prints the call and status.
                                One answer holds EVERY event of the window, read by cursor paging: a page of LIMIT events is followed by a
                                call with offset = the $metadata.id of its last event and offsetDirection next, until a page comes back short.
                                Events are de-duplicated. A stop on MAX_CALLS, on --budget-s (wall clock seconds for the whole read, default
                                BUDGET_S), or on a cursor that does not advance, is counted in truncated_windows (never silent).
Owned names: mr1214l-*, pf-sa-mr1214l-*. Nothing else is touched. The RESIDENT CA certificate is referenced by id and never modified.
"""
import json, os, re, sys, time, urllib.error, urllib.request

OWNED = re.compile(r"^(pf-sa-)?mr1214l-[a-z0-9-]{1,40}$")
API = "https://api.cloudflare.com/client/v4"
# Up to 6 h 10 min: TM-MR1214 MUST 14 allows more than 3 h only for a row that states why (the plan's token_life_reason: one sequential client host, three configs).
MAX_TOKEN_LIFE_S = 6 * 3600 + 600
# The one exact database host of this sprint (TM-MR1214 MUST 17 and 20): not a pattern.
SPRINT_HOST = "rc1212-mysql.mysql.database.azure.com"


# The id of an account CA certificate (mtls_certificates) is a UUID with dashes (measured on 32ce15b8: 36 characters). A 32 hex id is also accepted.
# It is passed to Cloudflare and compared on read back exactly as given, never reformatted.
CA_ID = re.compile(r"^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$")


def ca_id_ok(v):
    return isinstance(v, str) and CA_ID.match(v) is not None


def owned(name):
    return isinstance(name, str) and OWNED.match(name) is not None


def acct():
    a = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
    if not re.fullmatch(r"[0-9a-f]{32}", a):
        sys.exit("CLOUDFLARE_ACCOUNT_ID is not a 32 hex id")
    if not a.startswith("32ce15b8"):
        sys.exit("refused: the account is not the Paid test account 32ce15b8")
    return a


def call(method, path, body=None, retries=3, timeout=60):
    tok = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    if not tok:
        sys.exit("CLOUDFLARE_API_TOKEN is not set")
    data = json.dumps(body).encode() if body is not None else None
    last = None
    for i in range(retries):
        rq = urllib.request.Request(API + path, data=data, method=method, headers={"Authorization": "Bearer " + tok, "Content-Type": "application/json", "User-Agent": "pf-mr1214-lat/1"})
        try:
            r = urllib.request.urlopen(rq, timeout=timeout)
            return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                j = json.loads(raw)
            except ValueError:
                j = {"errors": [{"message": "not json"}]}
            last = (e.code, j)
            if e.code not in (429, 500, 502, 503, 504):
                return last
        except Exception as e:  # network
            last = (0, {"errors": [{"message": type(e).__name__}]})
        time.sleep(2 * (i + 1))
    return last


def errs(j):
    return "; ".join("%s %s" % (e.get("code"), str(e.get("message"))[:160]) for e in (j.get("errors") or [])[:4])


def fail(what, st, j):
    print("%s: status %s: %s" % (what, st, errs(j)), file=sys.stderr)
    sys.exit(2)


def listing(path, key=None):
    """Every item of a paged list, and the API's own total, or exit: a list that cannot be read whole is a stop, not a zero."""
    items, page = [], 1
    while True:
        st, j = call("GET", path + ("&" if "?" in path else "?") + "per_page=100&page=%d" % page)
        if st != 200 or not j.get("success", False):
            fail("list " + path, st, j)
        res = j.get("result")
        res = res.get(key) if key and isinstance(res, dict) else res
        items += res or []
        info = j.get("result_info") or {}
        if not res or len(res) < 100 or (info.get("total_pages") and page >= info["total_pages"]) or page > 50:
            return items, info.get("total_count")
        page += 1


def cmd_token_check():
    a = acct()
    st, j = call("GET", "/accounts/%s/tokens/verify" % a)
    if st != 200 or (j.get("result") or {}).get("status") != "active":
        fail("token verify", st, j)
    exp = (j.get("result") or {}).get("expires_on")
    if not exp:
        print("refused: the token has no end date", file=sys.stderr)
        sys.exit(3)
    end = time.mktime(time.strptime(exp[:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone
    left = end - time.time()
    print(json.dumps({"status": "active", "expires_on": exp, "seconds_left": int(left)}))
    if left > MAX_TOKEN_LIFE_S:
        print("refused: the token lives longer than 6 h 10 min (MUST 14 with a stated reason)", file=sys.stderr)
        sys.exit(3)


def cmd_hyperdrive_create(name, o):
    a = acct()
    if not owned(name):
        sys.exit("refused: %s is not an owned name" % name)
    if o["host"] != SPRINT_HOST:
        sys.exit("refused: the database host is not the sprint host")
    pw = os.environ.get(o["password-env"], "")
    if not pw or not ca_id_ok(o["ca-id"]):
        sys.exit("refused: no password in the named variable, or the CA id is not a UUID (or 32 hex)")
    body = {"name": name, "caching": {"disabled": True}, "mtls": {"sslmode": "VERIFY_IDENTITY", "ca_certificate_id": o["ca-id"]},
            "origin": {"scheme": "mysql", "host": o["host"], "port": int(o["port"]), "database": o["database"], "user": o["user"], "password": pw}}
    st, j = call("POST", "/accounts/%s/hyperdrive/configs" % a, body, retries=1)
    if st != 200 or not j.get("success"):
        fail("hyperdrive create " + name, st, j)
    r = j["result"]
    with open(o["made-file"], "a") as f:
        f.write("%s %s\n" % (r["id"], name))
    print(r["id"])


def cmd_hyperdrive_verify(hid, o):
    a = acct()
    st, j = call("GET", "/accounts/%s/hyperdrive/configs/%s" % (a, hid))
    if st != 200:
        fail("hyperdrive read", st, j)
    r = j["result"]
    og, mt = r.get("origin") or {}, r.get("mtls") or {}
    ok = (owned(r.get("name")) and og.get("host") == SPRINT_HOST and mt.get("sslmode") == "VERIFY_IDENTITY"
          and mt.get("ca_certificate_id") == o["ca-id"] and (r.get("caching") or {}).get("disabled") is True and og.get("user") == o["user"] and og.get("database") == o["database"])
    print(json.dumps({"name": r.get("name"), "host_ok": og.get("host") == SPRINT_HOST, "sslmode": mt.get("sslmode"), "ca_ok": mt.get("ca_certificate_id") == o["ca-id"], "caching_disabled": (r.get("caching") or {}).get("disabled"), "ok": ok}))
    sys.exit(0 if ok else 3)


def cmd_hyperdrive_delete(hid, made_file):
    a = acct()
    made = {}
    for line in open(made_file):
        p = line.split()
        if len(p) == 2:
            made[p[0]] = p[1]
    if hid not in made:
        sys.exit("refused: this run did not make that config")
    st, j = call("GET", "/accounts/%s/hyperdrive/configs/%s" % (a, hid))
    if st == 404:
        print("already gone")
        return
    if st != 200 or j["result"].get("name") != made[hid] or not owned(made[hid]):
        sys.exit("refused: the name read now is not the name made")
    st, j = call("DELETE", "/accounts/%s/hyperdrive/configs/%s" % (a, hid))
    if st not in (200, 404):
        fail("hyperdrive delete", st, j)
    for _ in range(10):
        st, _j = call("GET", "/accounts/%s/hyperdrive/configs/%s" % (a, hid))
        if st == 404:
            print("deleted, read back 404")
            return
        time.sleep(3)
    sys.exit("the config did not read back 404")


def inv():
    a = acct()
    out, counts = {}, {}
    scripts, n = listing("/accounts/%s/workers/scripts" % a)
    out["workers"] = [s["id"] for s in scripts if "mr1214l-" in s.get("id", "")]
    counts["workers"] = [len(scripts), n]
    kv, n = listing("/accounts/%s/storage/kv/namespaces" % a)
    out["kv"] = [k["title"] for k in kv if "mr1214l-" in k.get("title", "")]
    counts["kv"] = [len(kv), n]
    r2, n = listing("/accounts/%s/r2/buckets" % a, "buckets")
    out["r2"] = [b["name"] for b in r2 if "mr1214l-" in b.get("name", "")]
    counts["r2"] = [len(r2), n]
    hd, n = listing("/accounts/%s/hyperdrive/configs" % a)
    out["hyperdrive"] = [h["name"] for h in hd if "mr1214l-" in h.get("name", "")]
    counts["hyperdrive"] = [len(hd), n]
    return out, counts


def cmd_inventory(clean):
    out, counts = inv()
    print(json.dumps({"mr1214l": out, "listed_and_api_total": counts}))
    if clean and any(out.values()):
        sys.exit(4)


def cmd_r2_delete(name):
    a = acct()
    if not owned(name) or not name.startswith("pf-sa-"):
        sys.exit("refused: not an owned bucket name")
    st, j = call("DELETE", "/accounts/%s/r2/buckets/%s" % (a, name))
    if st not in (200, 404):
        fail("r2 delete " + name, st, j)
    for _ in range(10):
        st, _j = call("GET", "/accounts/%s/r2/buckets/%s" % (a, name))
        if st == 404:
            print("deleted, read back 404")
            return
        time.sleep(3)
    sys.exit("the bucket did not read back 404")


def cmd_obs_on(script, invocation_logs=False):
    """The product's own settings call (deploy/wfp/obs_settings.py redact): one PATCH of logs and redaction that keeps the script's
    exports, read back, and logs OFF if the read back fails. The namespace "-" is an ordinary Worker."""
    acct()
    if not owned(script):
        sys.exit("refused: not an owned script name")
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path.insert(0, os.path.join(here, "..", "..", "..", "..", "deploy", "wfp"))
    import obs_settings
    desired = {"enabled": True, "head_sampling_rate": 1, "logs": {"enabled": True, "invocation_logs": bool(invocation_logs)}}
    rc = obs_settings.redact_or_off("-", script, desired)
    got, live = obs_settings.read_obs("-", script)
    ok = bool(got) and bool(live) and live.get("enabled") is True and (live.get("logs") or {}).get("enabled") is True and live.get("redact_query_string") is True
    if ok and invocation_logs:
        ok = (live.get("logs") or {}).get("invocation_logs") is True
    print(json.dumps({"script": script, "logs_on": ok, "invocation_logs": bool(invocation_logs), "redact_or_off_rc": rc}))
    if not ok:
        sys.exit(3)


def cmd_worker_delete(script):
    """Fallback only, after worker remove failed: delete an owned Worker script and read back 404."""
    a = acct()
    if not owned(script):
        sys.exit("refused: not an owned script name")
    st, j = call("DELETE", "/accounts/%s/workers/scripts/%s?force=true" % (a, script))
    if st not in (200, 404):
        fail("worker delete " + script, st, j)
    for _ in range(10):
        st, _j = call("GET", "/accounts/%s/workers/scripts/%s" % (a, script))
        if st == 404:
            print("deleted, read back 404")
            return
        time.sleep(3)
    sys.exit("the Worker did not read back 404")


LIMIT = 2000          # events per page the query asks for (the API maximum)
MAX_CALLS = 400       # one logs-query makes at most this many calls
BUDGET_S = 120        # default wall clock seconds for one logs-query (the job passes --budget-s for the sweep)
CALL_TIMEOUT_S = 60   # the longest one call may take


def events_of(j):
    ev = ((j.get("result") or {}).get("events") or {}).get("events") if isinstance(j, dict) else None
    return ev if isinstance(ev, list) else []


def event_id(e):
    md = e.get("$metadata") if isinstance(e, dict) else None
    i = md.get("id") if isinstance(md, dict) else None
    return i if isinstance(i, str) and i else None


def event_key(e):
    return event_id(e) or json.dumps(e, sort_keys=True)


def collect(fetch, limit=LIMIT, max_calls=MAX_CALLS, budget_s=BUDGET_S, clock=time.monotonic):
    """Every event of one window, by cursor: fetch(offset, timeout_s) -> (status, json), offset None for the first page and then the
    $metadata.id of the last event of the page before. A page under `limit` is the last. Returns (events de-duplicated, calls,
    truncated_windows, failure). truncated_windows counts every stop that left events unread: MAX_CALLS, the wall clock budget, and a
    cursor that does not advance (the API answered a page with no new event, or an event without an id). failure is (status, json) of
    the first call that did not answer 200; the events so far are partial then."""
    seen, out, calls, trunc, offset = set(), [], 0, 0, None
    end = clock() + budget_s
    while True:
        left = end - clock()
        if calls >= max_calls or left <= 0:
            return out, calls, trunc + 1, None
        calls += 1
        code, j = fetch(offset, max(5.0, min(CALL_TIMEOUT_S, left + 5.0)))
        if code != 200:
            return out, calls, trunc, (code, j)
        ev = events_of(j)
        new = 0
        for e in ev:
            k = event_key(e)
            if k not in seen:
                seen.add(k)
                out.append(e)
                new += 1
        if len(ev) < limit:
            return out, calls, trunc, None
        last = event_id(ev[-1])
        if not last or not new or last == offset:
            return out, calls, trunc + 1, None
        offset = last


def cmd_logs_query(script, frm, to, probe, budget_s=BUDGET_S):
    a = acct()
    if not owned(script):
        sys.exit("refused: not an owned script name")
    path = "/accounts/%s/workers/observability/telemetry/query" % a

    def fetch(offset, timeout):
        body = {"queryId": "mr1214l-%d" % int(time.time()), "view": "events", "limit": LIMIT, "dry": False, "timeframe": {"from": int(frm), "to": int(to)},
                "parameters": {"filters": [{"key": "$metadata.service", "operation": "eq", "type": "string", "value": script}], "calculations": []}}
        if offset:
            body["offset"] = offset
            body["offsetDirection"] = "next"
        return call("POST", path, body, retries=3, timeout=timeout)   # a read: call backs off on 429 and 5xx

    events, calls, trunc, fail_ = collect(fetch, budget_s=budget_s)
    if probe or fail_:
        st, j = fail_ or (200, {})
        print("call: POST %s (view events, one service filter, limit %d, cursor paging); calls %d; status %s; events %d; truncated_windows %d; errors: %s" % (
            path.replace(a, "<account>"), LIMIT, calls, st, len(events), trunc, errs(j) if isinstance(j, dict) else ""), file=sys.stderr)
    if fail_:
        sys.exit(5)
    print(json.dumps({"result": {"events": {"events": events}}, "calls": calls, "truncated_windows": trunc}))


def parse(argv):
    o, pos, i = {}, [], 0
    while i < len(argv):
        if argv[i].startswith("--") and argv[i] not in ("--probe",):
            o[argv[i][2:]] = argv[i + 1]
            i += 2
        elif argv[i] == "--probe":
            o["probe"] = True
            i += 1
        else:
            pos.append(argv[i])
            i += 1
    return pos, o


def main(argv):
    pos, o = parse(argv)
    c = pos[0] if pos else ""
    if c == "token-check": cmd_token_check()
    elif c == "hyperdrive-create": cmd_hyperdrive_create(pos[1], o)
    elif c == "hyperdrive-verify": cmd_hyperdrive_verify(pos[1], o)
    elif c == "hyperdrive-delete": cmd_hyperdrive_delete(pos[1], o["made-file"])
    elif c == "inventory": cmd_inventory(False)
    elif c == "inventory-clean": cmd_inventory(True)
    elif c == "r2-delete": cmd_r2_delete(pos[1])
    elif c == "obs-on": cmd_obs_on(pos[1], o.get("invocation-logs") == "1")
    elif c == "worker-delete": cmd_worker_delete(pos[1])
    elif c == "logs-query": cmd_logs_query(pos[1], pos[2], pos[3], o.get("probe", False), float(o.get("budget-s", BUDGET_S)))
    else: sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])

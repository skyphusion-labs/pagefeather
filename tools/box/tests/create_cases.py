#!/usr/bin/env python3
"""What box.py does when Vultr refuses an instance create (#4058). No Vultr, no R2: a fake API object, a fake S3 and one local HTTP server.
  python3 -I tools/box/tests/create_cases.py        (box-test.py runs the same checks, so its mutants are judged by them)
Every error text here that stands for a Vultr answer is one that box.py names with its source; the others are made up and must read `other`."""
import base64, contextlib, http.server, io, json, os, sys, tempfile, threading

# made up at run time, so no line of this file looks like a key
PLANTED_KEY = "K" + "q7Zk" * 8
PLANTED_R2 = "r2fixture" + "Ab9x" * 6
PLANTED_SHORT = "pw-z9!q"
PLANTED_TOKEN = "Tk" + "0123456789abcdef" * 2
PLANTED_IP = "192.0.2.77"
PLANTED_HOST = "fixture.invalid"


def answer(text):
    return {"_error_text": json.dumps({"error": text, "status": 400})}


class Api:
    """`posts` are the answers to POST /instances in order (a status and an error text, "made" or "raise"); `lists` answer the label read in order (the last one repeats):
    None for an HTTP 503, else the instances. "ours" in a list stands for an instance that wears the firewall of this call."""
    def __init__(self, posts, lists=((),), stuck=False, fw_delete=204, more=False):
        self.posts, self.lists, self.stuck, self.fw_delete, self.more, self.calls, self.gone = list(posts), list(lists), stuck, fw_delete, more, [], set()

    def call(self, method, path, body=None):
        self.calls.append((method, path))
        if path.startswith("/plans"):
            return 200, {"plans": [{"id": "vhf-3c-8gb", "locations": ["lax"], "hourly_cost": 0.066}]}
        if method == "POST" and path == "/firewalls":
            return 201, {"firewall_group": {"id": "fw9"}}
        if path.endswith("/rules"):
            return (201, {}) if method == "POST" else (200, {"firewall_rules": [{"id": 1}]})
        if method == "POST" and path == "/instances":
            p = self.posts.pop(0)
            if p == "raise":
                raise OSError("fixture network error")
            if p == "made":
                return 202, {"instance": {"id": "i9"}}
            return p[0], ({} if p[1] is None else answer(p[1]))
        if method == "GET" and path.startswith("/instances?label="):
            items = self.lists.pop(0) if len(self.lists) > 1 else self.lists[0]
            if items is None:
                return 503, {}
            out = [{"id": "i1", "label": "pfbox-t", "firewall_group_id": "fw9"} if x == "ours" else x for x in items]
            return 200, {"instances": [x for x in out if x["id"] not in self.gone], "meta": {"links": {"next": "cursor" if self.more else ""}}}
        if method == "GET" and path == "/instances/i9":
            return 200, {"instance": {"id": "i9", "v6_main_ip": ""}}
        if method == "DELETE" and path.startswith("/instances/"):
            if not self.stuck:
                self.gone.add(path.rsplit("/", 1)[1])
            return 204, {}
        if method == "DELETE" and path == "/firewalls/fw9":
            return self.fw_delete, {}
        raise AssertionError("unexpected call %s %s" % (method, path))

    def count(self, method, path):
        return sum(1 for m, p in self.calls if m == method and p == path)

    def shape(self):
        """(instance POSTs, firewall POSTs, firewall DELETEs, instance DELETE paths)"""
        return (self.count("POST", "/instances"), self.count("POST", "/firewalls"), self.count("DELETE", "/firewalls/fw9"),
                [p for m, p in self.calls if m == "DELETE" and p.startswith("/instances/")])


def drive(box, api, **kw):
    """box.create against `api` -> (result or None, the exit message or "", stderr, the refusals handed to on_refusal)."""
    err, seen = io.StringIO(), []
    kw.setdefault("on_refusal", lambda *a: seen.append(a))
    with contextlib.redirect_stderr(err):
        if hasattr(box, "CREATE_REREAD_PAUSE_S"):
            kw.setdefault("reread_pause_s", 0)
        try:
            return box.create(api, "pfbox-t", "#!/bin/bash\n", "lax", "vhf-3c-8gb", v6_wait_s=1, v6_poll_s=0, retry_pause_s=0, settle_s=0, **kw), "", err.getvalue(), seen
        except SystemExit as e:
            return None, str(e), err.getvalue(), seen


def head(message):
    """`instance create: HTTP 400, reason x, outcome y` without the words after the outcome."""
    return message.split(": ", 2)[0] + ": " + message.split(": ", 2)[1] if message.count(": ") >= 2 else message


def cases(box, check):
    known = "Invalid plan chosen."
    for text, word in ((known, "invalid-plan"), ("Cannot add instance plan is not available in the selected region", "plan-not-in-region"),
                       ("Bad request.", "bad-request"), ("Server add failed: fixture reason", "server-add-failed"), ("fixture words", "other")):
        check("refusal word: %s" % word, box.refusal_word(400, json.dumps({"error": text})), word)
    check("refusal word: a known text inside a longer one is other", box.refusal_word(400, json.dumps({"error": "x " + known})), "other")
    check("refusal word: a cut or non-JSON answer is other", box.refusal_word(400, '{"error":"Invalid pl'), "other")
    check("refusal word: no answer", box.refusal_word(0, ""), "no-answer")

    api = Api([(400, known), "made"])
    r, msg, err, seen = drive(box, api)
    check("400 then 202: the box is made", (r or {}).get("instance"), "i9")
    check("400 then 202: two instance POSTs, one firewall group, not deleted", api.shape(), (2, 1, 0, []))
    check("400 then 202: the first refusal is printed with its word", err.strip(), "instance create refused: HTTP 400, reason invalid-plan; no instance has the label, one retry")
    check("400 then 202: the text of the first refusal is handed over", seen, [(1, 400, "invalid-plan", known)])

    api = Api([(400, "fixture words"), (400, known)])
    r, msg, err, seen = drive(box, api)
    check("400 twice: refused after one retry", head(msg), "instance create: HTTP 400, reason invalid-plan, outcome clean")
    check("400 twice: two instance POSTs, one firewall group, deleted once", api.shape(), (2, 1, 1, []))
    check("400 twice: both texts are handed over", [(s[0], s[2]) for s in seen], [(1, "other"), (2, "invalid-plan")])

    api = Api([(429, None), "made"])
    r, msg, err, _ = drive(box, api)
    check("429 is retried like 400", ((r or {}).get("instance"), api.shape()), ("i9", (2, 1, 0, [])))

    lists = lambda a: sum(1 for m, p in a.calls if p.startswith("/instances?label="))
    api = Api([(403, None), "made"])
    r, msg, err, _ = drive(box, api)
    check("403 is a definite refusal: not retried, one list read, the firewall deleted", (head(msg), api.shape(), lists(api)),
          ("instance create: HTTP 403, reason other, outcome clean", (1, 1, 1, []), 1))
    for label, post, status, word in (("503", (503, None), "503", "other"), ("a network error", "raise", "000", "no-answer"), ("408", (408, None), "408", "other")):
        api = Api([post, "made"])
        r, msg, err, _ = drive(box, api)
        check("%s: the list is read two times; still empty is unknown, not clean, and the firewall is KEPT" % label, (head(msg), api.shape(), lists(api), "pfbox-t" in msg, "firewall fw9 is KEPT" in msg),
              ("instance create: HTTP %s, reason %s, outcome unknown" % (status, word), (1, 1, 0, []), 2, True, True))
    api = Api([(503, None)], lists=[[], ["ours"], []])
    r, msg, err, _ = drive(box, api)
    check("503 and the box shows on the second read: it and the firewall are deleted", (head(msg), api.shape()),
          ("instance create: HTTP 503, reason other, outcome instance-destroyed", (1, 1, 1, ["/instances/i1"])))
    api = Api([(503, None)], lists=[[], None])
    r, msg, err, _ = drive(box, api)
    check("503 and the second read fails: unreadable, the firewall is KEPT", (head(msg), api.shape()), ("instance create: HTTP 503, reason other, outcome list-unreadable", (1, 1, 0, [])))
    api = Api([(503, None)], lists=[None])
    r, msg, err, _ = drive(box, api)
    check("503 and an unreadable list: the firewall is KEPT", (head(msg), api.shape(), "firewall fw9 KEPT" in msg), ("instance create: HTTP 503, reason other, outcome list-unreadable", (1, 1, 0, []), True))
    api = Api(["raise"], lists=[[{"id": "i7", "label": "pfbox-t", "firewall_group_id": "fw-other"}]])
    r, msg, err, _ = drive(box, api)
    check("no answer and only another instance: ours may still come, the firewall is KEPT", (head(msg), api.shape()), ("instance create: HTTP 000, reason no-answer, outcome instance-kept", (1, 1, 0, [])))

    slept, real = [], box.time.sleep
    box.time.sleep = slept.append
    try:
        api = Api(["made"])
        box.create(api, "pfbox-t", "#!/bin/bash\n", "lax", "vhf-3c-8gb", v6_wait_s=1, v6_poll_s=0)
    finally:
        box.time.sleep = real
    check("a normal create reads no list and waits for nothing", (lists(api), [s for s in slept if s]), (0, []))

    api = Api([(400, known), "made"], lists=[None])
    r, msg, err, _ = drive(box, api)
    check("the label read fails: no retry, the firewall is deleted", (head(msg), api.shape()), ("instance create: HTTP 400, reason invalid-plan, outcome list-unreadable", (1, 1, 1, [])))
    check("the label read fails: the label is named", "pfbox-t" in msg, True)
    api = Api([(400, known), "made"], lists=[[{"id": "zz", "label": "pfbox-other"}]], more=True)
    r, msg, err, _ = drive(box, api)
    check("no match on the first of several pages is unreadable: no retry", (api.shape()[0], "outcome list-unreadable" in msg), (1, True))
    api = Api([(400, known), "made"], lists=[[{"id": "zz", "label": "pfbox-t-2"}]])
    r, msg, err, _ = drive(box, api)
    check("another label is not this label: the retry goes", (r or {}).get("instance"), "i9")

    api = Api([(400, known), "made"], lists=[["ours"]])
    r, msg, err, _ = drive(box, api)
    check("the label read finds the box of this call: no retry, it and the firewall are deleted", (head(msg), api.shape()),
          ("instance create: HTTP 400, reason invalid-plan, outcome instance-destroyed", (1, 1, 1, ["/instances/i1"])))
    api = Api(["raise"], lists=[["ours"]], stuck=True)
    r, msg, err, _ = drive(box, api)
    check("the box stays listed: it is named as kept and keeps its firewall", (head(msg), api.shape(), "KEPT instance i1 " in msg),
          ("instance create: HTTP 000, reason no-answer, outcome instance-kept", (1, 1, 0, ["/instances/i1"]), True))
    api = Api(["raise"], lists=[["ours"], None])
    r, msg, err, _ = drive(box, api)
    check("the delete cannot be read back: kept, with its firewall", ("outcome instance-kept" in msg, api.shape()[2]), (True, 0))
    api = Api([(400, known)], lists=[[{"id": "i7", "label": "pfbox-t", "firewall_group_id": "fw-other"}]])
    r, msg, err, _ = drive(box, api)
    check("an instance with another firewall is never deleted; it is named as kept and our firewall goes", (head(msg), api.shape(), "KEPT instance i7 " in msg),
          ("instance create: HTTP 400, reason invalid-plan, outcome instance-kept", (1, 1, 1, []), True))

    api = Api([(400, known), (400, known)], fw_delete=500)
    r, msg, err, _ = drive(box, api)
    check("a firewall delete that fails is named", head(msg), "instance create: HTTP 400, reason invalid-plan, outcome firewall-kept")
    api = Api([(400, known), "made"], lists=[["ours"]], fw_delete=500)
    r, msg, err, _ = drive(box, api)
    check("a destroyed box with a firewall that stays is named", head(msg), "instance create: HTTP 400, reason invalid-plan, outcome firewall-kept")

    def broken(*a):
        raise RuntimeError("fixture")
    api = Api([(400, "fixture words"), (400, "fixture words")])
    r, msg, err, _ = drive(box, api, on_refusal=broken)
    check("a text that cannot be kept does not stop the retry or the cleanup", (api.shape(), "outcome clean" in msg), ((2, 1, 1, []), True))

    planted = "fixture key %s r2 %s pw %s b64 %s at https://%s/x?t=%s mail a@%s ip %s v6 2001:db8::1 token %s" % (
        PLANTED_KEY, PLANTED_R2, PLANTED_SHORT, base64.b64encode(PLANTED_SHORT.encode()).decode(), PLANTED_HOST, PLANTED_TOKEN, PLANTED_HOST, PLANTED_IP, PLANTED_TOKEN)
    clean = box.clean_vultr_text(json.dumps({"error": planted}), (PLANTED_KEY, PLANTED_R2, PLANTED_SHORT))
    leaked = [n for n, v in (("key", PLANTED_KEY), ("r2", PLANTED_R2), ("short", PLANTED_SHORT), ("short64", base64.b64encode(PLANTED_SHORT.encode()).decode()),
                             ("token", PLANTED_TOKEN), ("ip", PLANTED_IP), ("ip6", "2001:db8"), ("host", PLANTED_HOST)) if v in clean]
    check("a planted secret, url, address or token is not in the cleaned text", leaked, [])
    check("the cleaned text keeps its words", clean.startswith("fixture key [redacted] r2 [redacted]"), True)
    check("the cleaned text is bounded and printable", (len(box.clean_vultr_text("é\n" + "word " * 500)), box.clean_vultr_text("a\n::b\x00é")), (200, "a ::b"))
    check("a secret across the cut leaves no half", PLANTED_TOKEN[:8] in box.clean_vultr_text("x " * 95 + PLANTED_TOKEN), False)
    for text in ("at %s." % PLANTED_IP, "at %s.." % PLANTED_IP, "at %s_x" % PLANTED_IP, "ip_%s" % PLANTED_IP, "at.%s" % PLANTED_IP):
        check("an address with punctuation beside it is removed: %r" % text.replace(PLANTED_IP, "<ip>"), PLANTED_IP in box.clean_vultr_text(json.dumps({"error": text})), False)
    check("a longer dotted number is not read as an address", box.clean_vultr_text(json.dumps({"error": "v 1.2.3.4.5"})), "v 1.2.3.4.5")


def http_read(box, check):
    """Vultr.call keeps a bounded copy of an error body."""
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            b = b"y" * 100000
            self.send_response(400); self.send_header("content-length", str(len(b))); self.end_headers()
            try:
                self.wfile.write(b)
            except OSError:
                pass
    srv = http.server.HTTPServer(("127.0.0.1", 0), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
    code, got = box.Vultr("k", base="http://127.0.0.1:%d/v2" % srv.server_port).call("GET", "/x")
    srv.shutdown()
    check("Vultr.call reads at most ERR_READ_BYTES of an error body", (code, len(got.get("_error_text", ""))), (400, 2048))


def command(box, check):
    """`box.py create` as a command: what is printed, and what goes to the results bucket."""
    class S3:
        def __init__(self):
            self.put_keys, self.timeouts = {}, []

        def put(self, key, data, timeout=120):
            self.put_keys[key] = data.decode()
            self.timeouts.append(timeout)
            return 200

    timeouts = []

    def run(posts):
        with tempfile.TemporaryDirectory() as d:
            return run_in(d, posts)

    def run_in(d, posts):
        s3, api = S3(), Api(posts)
        with open(os.path.join(d, "job.sh"), "w") as fh:
            fh.write("#!/bin/bash\n")
        env = {"BOX_STATE_DIR": d, "BOX_R2_SECRET": PLANTED_R2, "VULTR_API_KEY": PLANTED_KEY, "BOX_R2_ENDPOINT": "https://r2.invalid"}
        names = ("BOX_CREDS_FILE", "BOX_CREDS2_FILE", "BOX_OUTPUTS", "BOX_RUN_MUST_CONTAIN", "BOX_STARTED_WAIT_S", "BOX_REGION", "BOX_PLAN", "BOX_R2_KEY_WAIT_S", "BOX_BUILD_TIMEOUT_S")
        old_env = {k: os.environ.get(k) for k in names + tuple(env)}
        stubs = {"_env_s3": lambda: s3, "build_userdata": lambda *a, **k: "#!/bin/bash\n", "results_probe_error": lambda st, key: None,
                 "key_active_error": lambda st, key, wait_s=0: None, "run_markers": lambda st, key: [], "Vultr": lambda key: api}
        old, sleep, gate = {k: getattr(box, k) for k in stubs}, box.time.sleep, box.roundgate.check
        for k in names:
            os.environ.pop(k, None)
        os.environ.update(env)
        for k, v in stubs.items():
            setattr(box, k, v)
        box.time.sleep, box.roundgate.check = (lambda s: None), (lambda *a, **k: None)
        s3.presign = lambda method, key, life: "https://r2.invalid/" + key
        out, err = io.StringIO(), io.StringIO()
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                try:
                    rc, msg = box.main(["box.py", "create", "t4058", os.path.join(d, "job.sh")]), ""
                except SystemExit as e:
                    rc, msg = 1, str(e)
        finally:
            for k, v in old.items():
                setattr(box, k, v)
            box.time.sleep, box.roundgate.check = sleep, gate
            for k, v in old_env.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        timeouts.extend(s3.timeouts)
        return rc, out.getvalue() + err.getvalue() + msg, s3.put_keys

    text = "fixture refusal with %s and %s and %s" % (PLANTED_KEY, PLANTED_R2, PLANTED_IP)
    rc, printed, puts = run([(400, text), (400, text)])
    check("command: the raw text and its secrets are never printed", [v for v in ("fixture refusal", PLANTED_KEY, PLANTED_R2, PLANTED_IP) if v in printed], [])
    line = "HTTP 400, reason other: fixture refusal with [redacted] and [redacted] and [ip]"
    check("command: a cleaned copy of both `other` texts is in the results bucket, outside box/", puts, {"create-refusal/t4058.txt": "attempt 1: %s\nattempt 2: %s\n" % (line, line)})
    check("command: the copy has a short time limit, inside the create limit of the broker", timeouts, [10, 10])
    check("command: the log names the object", "at create-refusal/t4058.txt" in printed, True)
    rc, printed, puts = run([(400, "Invalid plan chosen."), "made"])
    check("command: a known text needs no copy, and the retried box is made", (rc, puts), (0, {}))


def run(box, check):
    cases(box, check)
    http_read(box, check)
    command(box, check)


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
    import box as _box
    total, failed = [], []

    def _check(name, got, want):
        total.append(name)
        if got != want:
            failed.append(name)
        print("%s %s%s" % ("PASS" if got == want else "FAIL", name, "" if got == want else ": got %r, want %r" % (got, want)))
    run(_box, _check)
    print("%d checks, %d failed" % (len(total), len(failed)))
    sys.exit(1 if failed else 0)

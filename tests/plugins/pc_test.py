#!/usr/bin/env python3
"""Offline tests of the pc1202 harness (#1649 item 2). No site, no token, no plugin zip.
    python3 -I tests/plugins/pc_test.py
The runner runs end to end against a fake WordPress on localhost that fatals when pc-known-bad is activated."""
import http.server, io, json, os, re, shutil, subprocess, sys, tempfile, threading, time, contextlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pc_lib as P  # noqa: E402
import pc_run as RUN  # noqa: E402

fails = 0
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))


def check(name, got, want):
    global fails
    if got == want:
        print("  ok   " + name)
    else:
        print("  FAIL %s: got %r, want %r" % (name, got, want))
        fails += 1


def ev(m, **k):
    return {"m": m, **k}


OKS = {k: "ok" for k in ("activate", "dashboard", "settings", "front", "feature", "deactivate", "after")}

# ---- classify ------------------------------------------------------------------------------------------------------
check("works: all ok, no events", P.classify("a", OKS, []), {"verdict": "works", "cause": None})
check("works: a routine self-fetch hit and a cron tick are not evidence",
      P.classify("a", OKS, [ev("self-fetch", outcome="cache-hit"), ev("cron", outcome="ran")])["verdict"], "works")
check("degraded: a failed settings page, no event, is degraded and not classified",
      P.classify("a", {**OKS, "settings": "fail"}, []), {"verdict": "degraded", "cause": "not classified"})
check("a feature that was not run does not degrade", P.classify("a", {**OKS, "feature": "not-run"}, [])["verdict"], "works")
check("breaks: a failed activation with no event is not classified (never a guess)",
      P.classify("a", {**OKS, "activate": "fail"}, []), {"verdict": "breaks", "cause": "not classified"})
check("sql: statement-failure on b-dosql", P.classify("b-dosql", OKS, [ev("statement-failure")])["cause"], "sql")
check("sql: sql-refused on b-dosql", P.classify("b-dosql", OKS, [ev("sql-refused")])["cause"], "sql")
check("a statement-failure on tier a is NOT sql (b-dosql only)", P.classify("a", OKS, [ev("statement-failure")])["cause"], "ours-other")
check("ext: a missing Imagick class", P.classify("a", OKS, [ev("php-fatal", msg='Class "Imagick" not found')])["cause"], "ext")
check("fs: a failed write", P.classify("a", OKS, [ev("php-fatal", msg="file_put_contents(/x): Failed to open stream")])["cause"], "fs")
check("loopback: a refused self-fetch", P.classify("a", OKS, [ev("self-fetch", outcome="refused")])["cause"], "loopback")
check("cron: a failed cron event", P.classify("a", OKS, [ev("cron", error="late")])["cause"], "cron")
check("memory: an isolate reset", P.classify("a", OKS, [ev("isolate-reset")])["cause"], "memory")
check("outbound: a blocked request message", P.classify("a", OKS, [ev("php-fatal", msg="cURL error 6: could not resolve host")])["cause"], "outbound")
check("ours-other: a write-loss and nothing above", P.classify("a", OKS, [ev("write-loss")])["cause"], "ours-other")
check("rule order: sql beats ext beats memory", P.classify("b-dosql", OKS, [ev("isolate-reset"), ev("php-fatal", msg="Call to undefined function mb_strlen()"), ev("statement-failure")])["cause"], "sql")
check("rule order: ext beats memory", P.classify("a", OKS, [ev("isolate-reset"), ev("php-fatal", msg="Call to undefined function imagecreate()")])["cause"], "ext")
check("plugin: only with the stock proof, and only when nothing above matched",
      P.classify("a", {**OKS, "activate": "fail"}, [], stock_fails=True)["cause"], "plugin")
check("  the proof does not beat an event class", P.classify("a", OKS, [ev("isolate-reset")], stock_fails=True)["cause"], "memory")
check("a php-fatal is breaks", P.classify("a", OKS, [ev("php-fatal")])["verdict"], "breaks")
check("the telemetry key is m, @event alone is also read", P.classify("b-dosql", OKS, [{"@event": "sql-refused"}])["cause"], "sql")
check("a line with neither key is not evidence", P.classify("a", OKS, [{"x": 1}]), {"verdict": "works", "cause": None})

# ---- MUST 4: the operator token only on /_ paths -----------------------------------------------------------------
TOK = "tok-1234567890"
for path, want in (("/_install", True), ("/_admin-password?x=1", True), ("/_evict", True), ("/wp-admin/", False), ("/", False),
                   ("/wp-admin/plugins.php?action=activate", False), ("/wp-json/wp/v2/plugins", False), ("//_install", False),
                   ("/x/../_install", False), ("/_x/../wp-admin/", False), ("/?p=/_install", False), ("", False), ("/ _install", False)):
    check("header_for %-40r -> %s" % (path, "token" if want else "none"), bool(P.header_for(path, TOK)), want)
check("no token given, no header, even on /_", P.header_for("/_install", None), {})
src = "".join(open(os.path.join(HERE, f)).read() for f in ("pc_lib.py", "pc_run.py"))
check("the header name appears in code only inside header_for (one call site)", len(re.findall(r"""["']x-spike-token["']""", src)), 1)
check("break_lib (sends the token on every request) is not imported by the runner", "break_lib" in re.sub(r'""".*?"""', "", src, flags=re.S).replace("break_lib sends", ""), False)

# ---- MUST 6: identity ----------------------------------------------------------------------------------------------
p1, e1 = P.admin_identity("pc1202a")
p2, e2 = P.admin_identity("pc1202a")
check("the admin password is random per call", p1 != p2, True)
check("  and long", len(p1) >= 30, True)
check("the admin email is on the reserved .invalid domain", e1.endswith("@pc1202.invalid"), True)
check("the run record names a source, not a value", p1 in P.IDENTITY_SOURCE, False)

# ---- MUST 12: resources --------------------------------------------------------------------------------------------
T = tempfile.mkdtemp(prefix="pc1202-test-")
try:
    r = P.Resources(os.path.join(T, "res.jsonl"))
    r.add("worker", "pc1202a-site")
    r.add("hyperdrive", "pc1202a-hd", id="abc123")
    check("resources are read back from the file as written", [x["kind"] for x in r.read()], ["worker", "hyperdrive"])
    try:
        r.add("token", "x", note="password=hunter2")
        check("a resources line with a credential is refused", "accepted", "refused")
    except ValueError:
        check("a resources line with a credential is refused", "refused", "refused")
    check("  and it was not written", len(r.read()), 2)

    # ---- rows, controls ------------------------------------------------------------------------------------------
    pl = {"slug": "x", "version": "1.0", "group": "top"}
    row = P.make_row(pl, "a", "bid", "2026-12-02", OKS, [ev("php-fatal", msg="SECRET TEXT", file="wp-content/plugins/x/a.php", line=7, call="c-1")])
    check("a row has the fixed columns only", sorted(row), sorted(P.ROW_COLUMNS))
    check("  no event free text is in it", "SECRET TEXT" in json.dumps(row), False)
    check("  call id and our code site are", (row["call_ids"], row["our_code"]), (["c-1"], ["wp-content/plugins/x/a.php:7"]))
    check("  version, tier, build id and date are", (row["version"], row["tier"], row["build_id"], row["date"]), ("1.0", "a", "bid", "2026-12-02"))
    exp = json.load(open(os.path.join(ROOT, "tests/fixtures/pc-known-bad/EXPECTED.json")))
    check("EXPECTED.json has both tiers with a verdict and a cause", all(exp[t].keys() == {"verdict", "cause"} for t in P.TIERS), True)
    good = [{"slug": "classic-editor", "tier": "a", "verdict": "works", "cause": None},
            {"slug": "pc-known-bad", "tier": "a", "verdict": "breaks", "cause": "ours-other"}]
    check("controls pass when both are right", P.controls_ok(good, exp)[0], True)
    check("controls fail when classic-editor is degraded", P.controls_ok([{**good[0], "verdict": "degraded"}, good[1]], exp)[0], False)
    check("controls fail when the fixture has the wrong cause", P.controls_ok([good[0], {**good[1], "cause": "sql"}], exp)[0], False)
    check("controls fail when the fixture row is missing", P.controls_ok([good[0]], exp)[0], False)

    # ---- MUST 11: masking, allowlist, canary scan ----------------------------------------------------------------
    PW, OP = "Pw-" + "a1b2c3d4e5f6g7h8", "op-" + "9z8y7x6w5v4u"
    f = os.path.join(T, "rows.jsonl")
    open(f, "w").write(json.dumps({"slug": "x", "note": "pw is " + PW, "b": __import__("base64").b64encode(OP.encode()).decode()}) + "\n")
    out = P.publish_files([f], os.path.join(T, "out"), [PW, OP])
    body = open(out[0]).read()
    check("a secret is masked by value, in plain form", PW in body, False)
    check("  and in base64 form", __import__("base64").b64encode(OP.encode()).decode() in body, False)
    check("  and the file is still there with the rest", "slug" in body and "***" in body, True)
    png = os.path.join(T, "shot.png")
    open(png, "wb").write(b"\x89PNG\0\0")
    try:
        P.publish_files([png], os.path.join(T, "out2"), [PW]); check("a non-text file is refused", "ok", "refused")
    except ValueError:
        check("a non-text file is refused", "refused", "refused")
    wf = os.path.join(T, "run.html")
    open(wf, "w").write("x")
    try:
        P.publish_files([wf], os.path.join(T, "out3"), [PW]); check("an extension off the allowlist is refused", "ok", "refused")
    except ValueError:
        check("an extension off the allowlist is refused", "refused", "refused")
    try:
        P.publish_files([f], os.path.join(T, "out4"), ["short"]); check("a short secret value is refused", "ok", "refused")
    except ValueError:
        check("a short secret value is refused", "refused", "refused")
    # the scan can go red: a canary planted in a file to leave is found
    can = P.new_canaries()
    leaky = os.path.join(T, "leaky.txt")
    open(leaky, "w").write("fine\n" + can["cf-deploy-token"] + "\n")
    try:
        P.publish_files([leaky], os.path.join(T, "out5"), [PW], can); check("a planted canary in a file to publish stops the publish", "ok", "refused")
    except RuntimeError:
        check("a planted canary in a file to publish stops the publish", "refused", "refused")
    check("  and nothing is left in the out dir", os.listdir(os.path.join(T, "out5")), [])
    forms = P.R.all_forms(list(can.values()))
    check("the scan finds every one of the %d canary classes" % len(can), len(set(P.scan_text("\n".join(can.values()), forms))), len(can))
    check("the scan is silent on clean text", P.scan_text("slug x works", forms), [])

    # ---- the fixture ----------------------------------------------------------------------------------------------
    php = open(os.path.join(ROOT, "tests/fixtures/pc-known-bad/pc-known-bad/pc-known-bad.php")).read()
    check("the fixture header says it is a test fixture that fatals on purpose", "TEST FIXTURE, FATALS ON PURPOSE" in php, True)
    check("  it acts only in the activation hook", php.count("register_activation_hook"), 1)
    check("  it runs a read-only MySQL-only SELECT", "SELECT INET_ATON(" in php, True)
    check("  it writes no option and calls nothing outbound", re.search(r"update_option|add_option|file_put_contents|wp_remote|curl_|INSERT|UPDATE |DELETE |DROP |ALTER ", php) is None, True)
    nobuild = subprocess.run(["grep", "-rIl", "pc-known-bad", "spikes/b2-wordpress/build.sh", "spikes/b2-wordpress/php", "deploy"], cwd=ROOT, capture_output=True, text=True)
    check("no default build path or deploy script names the fixture", nobuild.stdout.strip(), "")
    sh = os.path.join(HERE, "pc-fixture.sh")
    plugdir = os.path.join(T, "plugins"); os.makedirs(plugdir)

    def fx(env, d=plugdir):
        e = {"PATH": os.environ["PATH"], **env}
        return subprocess.run(["bash", sh, d], env=e, capture_output=True, text=True).returncode
    check("pc-fixture: no PC_FIXTURE refuses", fx({"THROWAWAY": "1", "SITE": "pc1202a"}), 1)
    check("pc-fixture: no THROWAWAY refuses", fx({"PC_FIXTURE": "1", "SITE": "pc1202a"}), 1)
    check("pc-fixture: no SITE refuses", fx({"PC_FIXTURE": "1", "THROWAWAY": "1"}), 1)
    check("pc-fixture: a site not named pc1202 refuses", fx({"PC_FIXTURE": "1", "THROWAWAY": "1", "SITE": "wispress"}), 1)
    check("pc-fixture: a path in SITE refuses", fx({"PC_FIXTURE": "1", "THROWAWAY": "1", "SITE": "pc1202/../x"}), 1)
    check("  nothing was copied by a refusal", os.listdir(plugdir), [])
    mark = os.path.join(ROOT, "deploy/wfp/live-sites/pc1202live")
    open(mark, "w").close()
    try:
        check("pc-fixture: a live-site marker refuses", fx({"PC_FIXTURE": "1", "THROWAWAY": "1", "SITE": "pc1202live"}), 1)
    finally:
        os.remove(mark)
    check("pc-fixture: all three set installs it", fx({"PC_FIXTURE": "1", "THROWAWAY": "1", "SITE": "pc1202a"}), 0)
    check("  the plugin is there", os.path.isfile(os.path.join(plugdir, "pc-known-bad", "pc-known-bad.php")), True)

    # ---- the runner end to end against a fake WordPress ---------------------------------------------------------
    class State:
        active = set()
        seen_tokens = 0
        mode = "a"           # what the fatal fixture logs: "b-dosql" adds a statement-failure
        classic_noise = False
        events = None

    def log(m, **k):
        with open(State.events, "a") as fh:
            fh.write(json.dumps({"ts": int(time.time() * 1000), "m": m, **k}) + "\n")

    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass

        def send(self, code, body=b"", loc=None):
            self.send_response(code)
            if loc: self.send_header("Location", loc)
            self.end_headers(); self.wfile.write(body)

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            State.seen_tokens += 1 if self.headers.get("x-spike-token") else 0
            self.send(302, loc="/wp-admin/")

        def do_GET(self):
            State.seen_tokens += 1 if self.headers.get("x-spike-token") else 0
            p = self.path
            if p.startswith("/wp-admin/plugins.php"):
                if "action=activate" in p:
                    slug = re.search(r"plugin=([a-z-]+)", p).group(1)
                    if slug == "pc-known-bad":
                        if State.mode == "b-dosql":
                            log("statement-failure", **{"class": "deterministic"})
                        log("php-fatal", msg="Call to undefined function pc_known_bad_this_function_does_not_exist()", file="wp-content/plugins/pc-known-bad/pc-known-bad.php", line=22, call="call-1")
                        return self.send(500, b"There has been a critical error")
                    State.active.add(slug)
                    if slug == "classic-editor" and State.classic_noise:
                        log("write-loss")
                    return self.send(302, loc="/wp-admin/plugins.php")
                if "action=deactivate" in p:
                    State.active.discard(re.search(r"plugin=([a-z-]+)", p).group(1))
                    return self.send(302, loc="/wp-admin/plugins.php")
                rows = b""
                for s in ("classic-editor", "pc-known-bad"):
                    act = "deactivate" if s in State.active else "activate"
                    rows += ('<tr data-slug="%s"><td><a href="plugins.php?action=%s&amp;plugin=%s&amp;_wpnonce=n">x</a>'
                             '<a href="options-writing.php">Settings</a></td></tr>' % (s, act, s)).encode()
                return self.send(200, b'<div id="wpbody-content">' + rows + b"</div>")
            if p.startswith("/wp-admin/post-new.php"):
                return self.send(200, b'<div id="wpbody-content"><textarea class="wp-editor-area"></textarea></div>')
            if p.startswith("/wp-admin/"):
                return self.send(200, b'<div id="wpbody-content">ok</div>')
            return self.send(200, b"front")

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    port = srv.server_address[1]

    def run_main(tier, noise=False, only="classic-editor,pc-known-bad"):
        State.active = set(); State.seen_tokens = 0; State.mode = tier; State.classic_noise = noise
        State.events = os.path.join(T, "events-%s-%s.jsonl" % (tier, noise)); open(State.events, "w").close()
        work, out = os.path.join(T, "w-%s-%s" % (tier, noise)), os.path.join(T, "o-%s-%s" % (tier, noise))
        # the base host must start with pc1202: 127.0.0.1 does not, so the runner's name rule is tested separately
        env = {"PC_BASE": "http://pc1202.localhost:%d" % port, "PC_ADMIN_PASSWORD": "pw-" + "q" * 20, "PC_BUILD_ID": "test-build", "PC_OP_TOKEN": TOK}
        old = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        err = io.StringIO()
        try:
            with contextlib.redirect_stderr(err):
                rc = RUN.main(["--tier", tier, "--events", State.events, "--work", work, "--out", out, "--only", only, "--settle", "0", "--list", os.path.join(HERE, "suite.txt")])
        finally:
            for k, v in old.items():
                if v is None: os.environ.pop(k, None)
                else: os.environ[k] = v
        return rc, out, err.getvalue()

    rc, out, _ = run_main("b-dosql")
    rows = [json.loads(l) for l in open(os.path.join(out, "rows.jsonl"))]
    by = {r["slug"]: r for r in rows}
    check("runner b-dosql: exit 0", rc, 0)
    check("  classic-editor is works", (by["classic-editor"]["verdict"], by["classic-editor"]["cause"]), ("works", None))
    check("  the fixture is breaks, cause sql (EXPECTED.json)", (by["pc-known-bad"]["verdict"], by["pc-known-bad"]["cause"]), ("breaks", "sql"))
    check("  the row names its php-fatal call id and our code site", (by["pc-known-bad"]["call_ids"], by["pc-known-bad"]["our_code"]), (["call-1"], ["wp-content/plugins/pc-known-bad/pc-known-bad.php:22"]))
    check("  the operator token reached the fake site 0 times in the plugin window", State.seen_tokens, 0)
    check("  classic-editor feature ran and passed", by["classic-editor"]["steps"]["feature"], "ok")
    rc, out, _ = run_main("a")
    rows = [json.loads(l) for l in open(os.path.join(out, "rows.jsonl"))]
    fxrow = [r for r in rows if r["slug"] == "pc-known-bad"][0]
    check("runner tier a: the fixture is breaks, cause ours-other (EXPECTED.json)", (rc, fxrow["verdict"], fxrow["cause"]), (0, "breaks", "ours-other"))
    rc, out, err = run_main("a", noise=True)
    check("a wrong control (classic-editor with a write-loss) stops the run with exit 3", rc, 3)
    check("  and nothing is published", os.path.exists(out), False)
    check("  and the message names the control", "classic-editor is degraded" in err, True)
    os.environ["SPIKE_TOKEN"] = "x"
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            rc = RUN.main(["--tier", "a", "--events", "e", "--work", "w", "--out", "o"])
    finally:
        del os.environ["SPIKE_TOKEN"]
    check("the runner refuses to start with SPIKE_TOKEN in its environment", rc, 2)
    srv.shutdown()
finally:
    shutil.rmtree(T, ignore_errors=True)
    try:
        os.remove(os.path.join(ROOT, "deploy/wfp/live-sites/pc1202live"))
    except OSError:
        pass

print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)

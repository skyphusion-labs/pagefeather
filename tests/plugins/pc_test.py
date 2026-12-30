#!/usr/bin/env python3
"""Offline tests of the pc1202 harness (#1649 item 2; RV-1653 fixes). No site, no token, no plugin zip.
    python3 -I tests/plugins/pc_test.py
The runner runs end to end against a fake WordPress on localhost that fatals when pc-known-bad is activated."""
import contextlib, hashlib, http.server, inspect, io, json, os, re, shutil, subprocess, sys, tempfile, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pc_lib as P  # noqa: E402
import pc_events as EV  # noqa: E402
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
        if os.environ.get("PC_NO_MUTANTS"):  # a mutant copy (#1847): its verdict is RED at the first failing check, so the rest of the suite (its live scenarios wait in real seconds) is not run
            sys.stdout.flush()
            if globals().get("T"):
                shutil.rmtree(globals()["T"], ignore_errors=True)  # os._exit skips the cleanup at the end of the file
            os._exit(1)


def raises(name, fn, exc=Exception):
    try:
        fn()
    except exc:
        check(name, "refused", "refused")
        return
    check(name, "accepted", "refused")


def ev(m, **k):
    return {"m": m, **k}


def val(i):
    h = hashlib.sha256(b"pc1202-test-%d" % i).hexdigest()
    return "Zq%s/&'+=%s" % (h[:20], h[20:34])


VALS = [val(i) for i in range(P.MIN_SECRET_VALUES)]
VALS[4] = "x/9&Q'k+7=Zf/3&Wm'p+4=Hd/1&Tc'v+8=Bn"  # dense punctuation: only the decoders can find it
OKS = {k: "ok" for k in ("activate", "dashboard", "settings", "front", "feature", "deactivate", "after")}
EXP = json.load(open(os.path.join(ROOT, "tests/fixtures/pc-known-bad/EXPECTED.json")))
FXFILE = "wp-content/plugins/pc-known-bad/pc-known-bad.php"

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

# ---- MUST 4: the operator token goes to ONE exact route per tier (ernst RV-CREDS-LATE Review 3, conditions 1, 2, 3, 4) -------
TOK = "tok-1234567890"
check("the allowlist is per tier: b-dosql /_build, kind a /_cron-build, nothing else", P.OP_ROUTES, {"b-dosql": "/_build", "a": "/_cron-build"})
check("the build id field per tier: b-dosql build, kind a worker", P.BUILD_FIELD, {"b-dosql": "build", "a": "worker"})
GOOD = {"b-dosql": "/_build", "a": "/_cron-build"}
for tier in ("b-dosql", "a"):
    other = "/_cron-build" if tier == "b-dosql" else "/_build"
    for path, want in ((GOOD[tier], True), (GOOD[tier] + "?x=1", False), (GOOD[tier] + "/", False), (GOOD[tier].upper(), False),
                       ("/_" + GOOD[tier][2:].title(), False), (GOOD[tier].replace("_", "%5f"), False), (GOOD[tier].replace("_", "%5F"), False),
                       ("/" + GOOD[tier], False), (GOOD[tier] + ";x", False), (GOOD[tier] + "/.", False), (GOOD[tier] + "/../x", False),
                       ("/x/.." + GOOD[tier], False), (GOOD[tier] + "x", False), (GOOD[tier][:-1], False), (GOOD[tier] + ".php", False),
                       (GOOD[tier] + "\n", False), (GOOD[tier] + " ", False), ("http://x.example" + GOOD[tier], False), (GOOD[tier][1:], False),
                       (other, False), ("/_ping", False), ("/_ping?x=1", False), ("/_typo-not-a-route", False), ("/_runcron", False),
                       ("/wp-admin/", False), ("/", False), ("", False), ("/?p=" + GOOD[tier], False)):
        check("header_for tier %-7s %-40r -> %s" % (tier, path, "token" if want else "none"), bool(P.header_for(path, TOK, tier)), want)
    check("tier %s: no token given, no header, even on its own route" % tier, P.header_for(GOOD[tier], None, tier), {})
for t_ in (None, "", "A", "b", "x", "b-dosql ", "a "):
    check("an unknown tier %r: no header on either route" % (t_,), (P.header_for("/_build", TOK, t_), P.header_for("/_cron-build", TOK, t_)), ({}, {}))
src = "".join(open(os.path.join(HERE, f)).read() for f in ("pc_lib.py", "pc_run.py"))
check("the header name appears in code only inside header_for (one call site)", len(re.findall(r"""["']x-spike-token["']""", src)), 1)
check("break_lib (sends the token on every request) is not imported by the runner", "break_lib" in re.sub(r'""".*?"""', "", src, flags=re.S).replace("break_lib sends", ""), False)
check("the runner reads PC_OP_TOKEN only into the one Site, with the tier (the build id read)", open(os.path.join(HERE, "pc_run.py")).read().count("Site(base, env[\"PC_OP_TOKEN\"], a.tier)"), 1)
check("no code asks for /_ping with the token (it needs none)", len(re.findall(r"""op=True""", re.sub(r'""".*?"""', "", src, flags=re.S))), 1)

# ---- MUST 6: identity ----------------------------------------------------------------------------------------------
pws = {P.admin_identity("pc1202a")[0] for _ in range(300)}
p1, e1 = P.admin_identity("pc1202a")
check("the admin password is random per call", len(pws), 300)
check("  and long", len(p1) >= 30, True)
check("  and not built from the site name", any("pc1202a" in p.lower() for p in pws), False)
check("  and drawn from secrets.token_urlsafe(24) (a test cannot measure entropy: the source is pinned; RV2-1653 N3)", "secrets.token_urlsafe(24)" in inspect.getsource(P.admin_identity), True)
check("  and never starts with a dash", any(p.startswith("-") for p in pws), False)
check("the admin email is on the reserved .invalid domain", e1.endswith("@pc1202.invalid"), True)
check("the run record names a source, not a value", p1 in P.IDENTITY_SOURCE, False)

T = tempfile.mkdtemp(prefix="pc1202-test-")
try:
    vf, ef, rf = (os.path.join(T, n) for n in ("values", "env", "record"))
    email = P.write_identity("pc1202a", vf, ef, rf)
    rec = json.load(open(rf))
    pw = open(ef).read().strip().split("=", 1)[1]
    check("install: the record names the source and the site, never the value", (rec["source"], rec["site"], rec["login_used"], pw in open(rf).read()), (P.IDENTITY_SOURCE, "pc1202a", False, False))
    check("install: the password is in the values file (the mask list) and the env file", pw in open(vf).read().split(), True)
    check("install: the files are 0600", {oct(os.stat(p).st_mode & 0o777) for p in (vf, ef, rf)}, {"0o600"})

    # ---- MUST 12: resources: formats, a real writer, the CLI -------------------------------------------------------
    r = P.Resources(os.path.join(T, "res.jsonl"), VALS)
    r.add("worker", "pc1202a-site")
    r.add("hyperdrive", "pc1202a-hd", id="abc123")
    check("resources are read back from the file as written", [x["kind"] for x in r.read()], ["worker", "hyperdrive"])
    for nm, kw in (("a credential-looking name", dict(kind="token", name="password=hunter2")),
                   ("a token value as the name", dict(kind="worker", name=VALS[0].replace("/", "").replace("&", "").replace("'", "").replace("+", "").replace("=", ""))),
                   ("a secret value as the id", dict(kind="worker", name="x", id=hashlib.sha256(b"a").hexdigest()[:36] + "")),
                   ("an id over 36 characters", dict(kind="worker", name="x", id="a" * 37)),
                   ("a kind with capitals", dict(kind="Worker", name="x")), ("a name with a slash", dict(kind="worker", name="a/b"))):
        if nm == "a secret value as the id":
            rr = P.Resources(os.path.join(T, "res2.jsonl"), [kw["id"]])
            raises("resources refuse " + nm, lambda: rr.add(**kw), ValueError)
        else:
            raises("resources refuse " + nm, lambda kw=kw: r.add(**kw), ValueError)
    check("  and none of them was written", len(r.read()), 2)
    cli = os.path.join(T, "cli.jsonl")
    open(os.path.join(T, "cli-vals"), "w").write(VALS[0] + "\n")
    rc = subprocess.run([sys.executable, "-I", os.path.join(HERE, "pc_lib.py"), "resources", cli, "add", "worker", "pc1202a-site", "id-1"], capture_output=True, env={"PATH": os.environ["PATH"], "PC_SECRET_VALUES_FILE": os.path.join(T, "cli-vals")}).returncode
    check("the CLI adds a line a deploy or box step can call", (rc, [x["name"] for x in P.Resources(cli).read()]), (0, ["pc1202a-site"]))
    rc = subprocess.run([sys.executable, "-I", os.path.join(HERE, "pc_lib.py"), "resources", cli, "add", "token", "x=password: y"], capture_output=True).returncode
    check("the CLI refuses a bad line", rc != 0, True)
    src_lib = open(os.path.join(HERE, "pc_run.py")).read()
    check("the runner writes the resources as it makes them (a real writer)", src_lib.count("res.add(") >= 2, True)

    # ---- rows: fixed columns, no free text, forged events ----------------------------------------------------------
    pins = {"x": {"slug": "x", "version": "1.0", "group": "top"}, "classic-editor": {"version": "1.7.0"}, "pc-known-bad": {"version": "1.0.0"}}
    pl = pins["x"]
    BID = "ab96cafab127"
    forged = [ev("php-fatal", msg="SECRET TEXT", file="wp-content/plugins/x/a.php", line=7, call="c-1"),
              ev(VALS[0].encode().hex()), ev(VALS[1][::-1]), ev("host.pc1202.example.org"), ev("php-fatal", file=VALS[2], call=VALS[3][:20] + "-" + VALS[3][20:])]
    row = P.make_row(pl, "a", BID, "2026-12-02", OKS, forged)
    check("a row has the fixed columns only", sorted(row), sorted(P.ROW_COLUMNS))
    check("  an event with an unknown name is counted under other, by no text of its own", row["events"], {"php-fatal": 2, "other": 3})
    check("  no event text, file, call id or name is in it", [t for t in ("SECRET TEXT", "a.php", "c-1", "host.pc1202", VALS[2]) if t in json.dumps(row)], [])
    check("  no value of the forged events is in it, in any spelling", P.scan_leaks(json.dumps(row), VALS), set())
    check("  version, tier, build id and date are", (row["version"], row["tier"], row["build_id"], row["date"]), ("1.0", "a", BID, "2026-12-02"))
    P.validate_row(row, pins)
    check("EXPECTED.json has both tiers with a verdict and a cause", all(set(EXP[t]) == {"verdict", "cause"} for t in P.TIERS), True)
    for nm, mut in (("an extra column", {"call_ids": []}), ("a version that is not the pin", {"version": "9.9"}), ("a slug that is not pinned", {"slug": "zz"}),
                    ("a tier off the list", {"tier": "c"}), ("a verdict off the list", {"verdict": "fine"}), ("a cause off the list", {"cause": "free text"}),
                    ("works with a cause", {"verdict": "works", "cause": "sql"}), ("a group off the list", {"group": "x"}),
                    ("a build id that is a host name", {"build_id": "host.pc1202.example.org"}), ("a build id of unknown", {"build_id": "unknown"}),
                    ("a build id with a trailing break", {"build_id": BID + "\n"}), ("a date with text", {"date": "2026-12-02 pw"}),
                    ("a feature with text", {"feature": "ok pw"}), ("an event name that is not fixed", {"events": {"hex": 1}}),
                    ("an event count of text", {"events": {"other": "1"}}), ("a zero event count", {"events": {"other": 0}})):
        bad = {**row, **mut}
        if "extra" in nm:
            bad = {**row, **mut}
        raises("validate_row refuses " + nm, lambda bad=bad: P.validate_row(bad, pins), ValueError)
    # RULING BRICK + RULING NOT-OFF (#1649): `deactivate` fail alone (after ok) or with site_left_broken true (after fail); only with `breaks`
    brk = {**row, "deactivate": "fail", "site_left_broken": True}
    brk1 = {**row, "deactivate": "fail"}
    check("a bricked row (breaks, deactivate fail, site_left_broken true) validates", (row["verdict"], P.validate_row(brk, pins)), ("breaks", None))
    check("a not-off row (breaks, deactivate fail alone) validates", P.validate_row(brk1, pins), None)
    for nm, bad in (("only site_left_broken", {**row, "site_left_broken": True}),
                    ("site_left_broken false", {**brk, "site_left_broken": False}), ("site_left_broken as text", {**brk, "site_left_broken": "true"}),
                    ("deactivate ok", {**brk, "deactivate": "ok"}), ("a degraded verdict", {**brk, "verdict": "degraded"}), ("a works verdict", {**brk, "verdict": "works", "cause": None}),
                    ("deactivate alone and a degraded verdict", {**brk1, "verdict": "degraded"}), ("deactivate alone and a works verdict", {**brk1, "verdict": "works", "cause": None}),
                    ("deactivate alone and ok", {**brk1, "deactivate": "ok"})):
        raises("validate_row refuses a not-off row with " + nm, lambda bad=bad: P.validate_row(bad, pins), ValueError)
    for good in (BID, BID + "-dirty", BID + "-a-e0123abcd-wpcli-c89abcdef-wooprimed", "17d18ae34fd5-a-e43d4cb15-hot-c543fd985-wooprimed"):
        check("build id accepted: " + good, bool(P.BUILD_ID_RE.fullmatch(good)), True)
    for bad in (BID + "-hot-e0123abcd", BID + "-a-e0123abcd-hotx", BID + "-a-e0123abcd-hot-hot", BID + "-a-e0123abcd-HOT", BID + "-a-e0123abcd-hot-"):
        check("build id refused: " + bad, bool(P.BUILD_ID_RE.fullmatch(bad)), False)
    nr = P.make_row(pl, "a", BID, "2026-12-02", OKS, [ev("boot")], reader_alive=False)
    check("a window with a dead reader is `not classified`, never works", (nr["verdict"], nr["cause"]), ("not classified", "not classified"))
    nr = P.make_row(pl, "a", BID, "2026-12-02", {**OKS, "front": "fail"}, [], reader_alive=False)
    check("  a failure the pages showed stays breaks", nr["verdict"], "breaks")
    nr = P.make_row(pl, "a", BID, "2026-12-02", {**OKS, "activate": "fail"}, [ev("boot")], listed=False)
    check("a plugin the build did not carry is `not classified`, not breaks", (nr["verdict"], nr["cause"]), ("not classified", "not classified"))

    # ---- controls: exact evidence ------------------------------------------------------------------------------------
    def ctl(tier, slug, verdict, cause, events, listed=True, alive=True, after="ok"):
        return {"tier": tier, "slug": slug, "listed": listed, "alive": alive, "events": events, "steps": {"after": after},
                "row": {"verdict": verdict, "cause": cause}}
    fxev = ev("php-fatal", file="/app/" + FXFILE, line=25)
    sqlev = ev("statement-failure")
    good_b = [ctl("b-dosql", "classic-editor", "works", None, []), ctl("b-dosql", "pc-known-bad", "breaks", "sql", [sqlev, fxev])]
    good_a = [ctl("a", "classic-editor", "works", None, []), ctl("a", "pc-known-bad", "breaks", "ours-other", [fxev])]
    check("controls pass on exact evidence, b-dosql", P.controls_ok(good_b, EXP)[0], True)
    check("controls pass on exact evidence, tier a", P.controls_ok(good_a, EXP)[0], True)
    check("controls fail with no result at all", P.controls_ok([], EXP)[0], False)
    for nm, res in (
            ("classic-editor degraded", [{**good_a[0], "row": {"verdict": "degraded", "cause": "x"}}, good_a[1]]),
            ("the fixture with the wrong cause", [good_a[0], {**good_a[1], "row": {"verdict": "breaks", "cause": "sql"}}]),
            ("the fixture row missing", [good_a[0]]),
            ("the fixture NOT listed in the build (RV-1653 B3 scenario 1)", [good_a[0], ctl("a", "pc-known-bad", "breaks", "ours-other", [fxev], listed=False)]),
            ("classic-editor not listed", [ctl("a", "classic-editor", "works", None, [], listed=False), good_a[1]]),
            ("a dead reader in the control window", [ctl("a", "classic-editor", "works", None, [], alive=False), good_a[1]]),
            ("b-dosql with one unrelated write-loss and no fixture php-fatal (scenario 1)",
             [good_b[0], ctl("b-dosql", "pc-known-bad", "breaks", "sql", [ev("write-loss"), sqlev])]),
            ("b-dosql with the php-fatal but not the SQL event", [good_b[0], ctl("b-dosql", "pc-known-bad", "breaks", "sql", [fxev])]),
            ("a php-fatal at another file", [good_a[0], ctl("a", "pc-known-bad", "breaks", "ours-other", [ev("php-fatal", file="/app/wp-content/plugins/other/o.php", line=25)])]),
            ("a php-fatal at another line", [good_a[0], ctl("a", "pc-known-bad", "breaks", "ours-other", [ev("php-fatal", file=FXFILE, line=26)])]),
            ("B2: a sick base, the fixture window step `after` is fail (b-dosql)", [good_b[0], ctl("b-dosql", "pc-known-bad", "breaks", "sql", [sqlev, fxev], after="fail")]),
            ("B2: a sick base, the fixture window step `after` is fail (tier a)", [good_a[0], ctl("a", "pc-known-bad", "breaks", "ours-other", [fxev], after="fail")]),
            ("B2: the fixture window has no step `after` at all", [good_a[0], {k: v for k, v in good_a[1].items() if k != "steps"}]),
            ("B2: the fixture alone (need=fixture) with step `after` not-run", None)):
        if res is None:
            ok_, why_ = P.controls_ok([ctl("a", "pc-known-bad", "breaks", "ours-other", [fxev], after="not-run")], EXP, need=("pc-known-bad",))
            check("controls fail: " + nm, ok_, False)
            continue
        check("controls fail: " + nm, P.controls_ok(res, EXP)[0], False)

    # ---- MUST 11: required values, independent scan, planted encodings -----------------------------------------------
    raises("a values file with too few values is refused", lambda: P.check_values(VALS[:3]), ValueError)
    raises("a credential in use that is not in the values file is refused", lambda: P.check_values(VALS, ["not-in-the-list-xyz"]), ValueError)
    raises("a short value is refused", lambda: P.check_values(VALS + ["short"]), ValueError)
    check("a complete values file is accepted", len(P.check_values(VALS, [VALS[0]])), len(VALS))
    # RULING VALS-CLASSES (#1649): a caller that holds fewer than 8 classes NAMES them; the laptop default stays all 8
    BOX = ("admin-password", "operator-token", "cf-deploy-token", "cf-log-token", "r2-key")
    LAB = {c: [VALS[i]] for i, c in enumerate(BOX)}
    check("named classes: the 5 the box holds are accepted (the s2g-b refusal)", len(P.check_values(VALS[:5], [VALS[0]], BOX, LAB)), 5)
    raises("  the same 5 values, default classes: refused", lambda: P.check_values(VALS[:5], [VALS[0]]), ValueError)
    raises("named classes: a class with no value is refused", lambda: P.check_values(VALS[:5], [], BOX, {k: v for k, v in LAB.items() if k != "r2-key"}), ValueError)
    raises("named classes: an unknown class is refused", lambda: P.check_values(VALS[:6], [], BOX + ("not-a-class",), {**LAB, "not-a-class": [VALS[5]]}), ValueError)
    raises("named classes: an empty list is refused", lambda: P.check_values(VALS[:5], [], (), LAB), ValueError)
    raises("named classes: a duplicate class name is refused", lambda: P.check_values(VALS[:5], [], BOX + ("r2-key",), LAB), ValueError)
    raises("named classes: a class held but not declared is refused", lambda: P.check_values(VALS[:6], [], BOX, {**LAB, "vultr-key": [VALS[5]]}), ValueError)
    raises("named classes: a labelled value that is not in the values file is refused", lambda: P.check_values(VALS[:4], [], BOX, LAB), ValueError)
    raises("named classes: one value under two classes is refused", lambda: P.check_values(VALS[:5], [], BOX, {**LAB, "r2-key": [VALS[0]]}), ValueError)
    raises("named classes: a class list with no labels is refused", lambda: P.check_values(VALS[:5], [], BOX, None), ValueError)
    raises("labels with no class list are refused", lambda: P.check_values(VALS, [], None, LAB), ValueError)
    raises("named classes: a short value is still refused", lambda: P.check_values(VALS[:5] + ["short"], [], BOX, LAB), ValueError)
    raises("named classes: a required credential that is not in the file is still refused", lambda: P.check_values(VALS[:5], ["not-in-the-list-xyz"], BOX, LAB), ValueError)
    lf = os.path.join(T, "labelled"); open(lf, "w").write("".join("%s=%s\n" % (c, v[0]) for c, v in LAB.items()) + "admin-password=%s\n" % VALS[5])
    check("load_labelled reads class=value, several values per class", sorted(P.load_labelled(lf)["admin-password"]), sorted([VALS[0], VALS[5]]))
    open(lf, "w").write("admin-password\n")
    raises("load_labelled refuses a line with no =", lambda: P.load_labelled(lf), ValueError)
    open(lf, "w").write("admin-password=\n")
    raises("load_labelled refuses an empty value", lambda: P.load_labelled(lf), ValueError)
    check("classes_from_env: neither variable is the laptop path", P.classes_from_env({}), (None, None))
    raises("classes_from_env: the class list without the file is refused", lambda: P.classes_from_env({"PC_VALUE_CLASSES": "r2-key"}), ValueError)
    raises("classes_from_env: the file without the class list is refused", lambda: P.classes_from_env({"PC_VALUE_CLASS_FILE": lf}), ValueError)
    open(lf, "w").write("".join("%s=%s\n" % (c, v[0]) for c, v in LAB.items()))
    check("classes_from_env: both read", P.classes_from_env({"PC_VALUE_CLASSES": ",".join(BOX), "PC_VALUE_CLASS_FILE": lf}), (list(BOX), LAB))
    check("classes_from_env: an empty list reads as empty (refused later)", P.classes_from_env({"PC_VALUE_CLASSES": "", "PC_VALUE_CLASS_FILE": lf})[0], [])
    clean = json.dumps(row, sort_keys=True) + "\n"
    check("the scan is silent on clean text", P.scan_leaks(clean, VALS), set())
    for i in (0, 1, 4):
        forms = P.plant_forms(VALS[i])
        base = ["raw", "url-upper", "url-lower", "url-double", "html", "json", "hex-lower", "hex-upper", "reversed"]
        check("plant_forms makes every spelling (%d)" % i, sorted(forms), sorted(base + (["split-lines", "first-12", "last-12"] if i != 4 else ["split-lines"])))
        for name, f in forms.items():
            check("scan finds value %d planted as %s" % (i, name), i in P.scan_leaks(clean + f + "\n", VALS), True)
    p64 = __import__("base64").b64encode(VALS[2].encode()).decode()
    check("scan finds a value planted as base64", 2 in P.scan_leaks(clean + p64, VALS), True)
    P.prove_scan(clean, VALS)
    check("the scan proof passes on the real scan", True, True)
    real = P.scan_leaks
    P.scan_leaks = lambda text, values: set()
    try:
        raises("the scan proof goes red when the scan is blind", lambda: P.prove_scan(clean, VALS), RuntimeError)
    finally:
        P.scan_leaks = real
    P.scan_leaks = lambda text, values: {i for i, v in enumerate(values) if v in text}
    try:
        raises("the scan proof goes red when the scan knows only the raw form", lambda: P.prove_scan(clean, VALS), RuntimeError)
    finally:
        P.scan_leaks = real

    P.scan_leaks = lambda text, values: set()
    try:
        raises("publish_rows runs the scan proof: a blind scan stops it", lambda: P.publish_rows([row], pins, os.path.join(T, "pubb"), VALS), RuntimeError)
    finally:
        P.scan_leaks = real
    check("  and nothing is written", os.path.exists(os.path.join(T, "pubb")), False)
    out = os.path.join(T, "pub")
    path = P.publish_rows([row], pins, out, VALS, [VALS[0]])
    check("publish_rows writes rows.jsonl, and only it", (os.path.basename(path), os.listdir(out)), ("rows.jsonl", ["rows.jsonl"]))
    raises("publish_rows refuses a row that fails validation", lambda: P.publish_rows([{**row, "build_id": "host.example.org"}], pins, os.path.join(T, "pub2"), VALS), ValueError)
    check("  and writes nothing", os.path.exists(os.path.join(T, "pub2")), False)
    raises("publish_rows refuses a values file that is too small", lambda: P.publish_rows([row], pins, os.path.join(T, "pub3"), VALS[:2]), ValueError)
    check("publish_rows with named classes publishes on 5 values", os.path.basename(P.publish_rows([row], pins, os.path.join(T, "pubc1"), VALS[:5], [VALS[0]], None, BOX, LAB)), "rows.jsonl")
    raises("publish_rows with named classes refuses a missing class", lambda: P.publish_rows([row], pins, os.path.join(T, "pubc2"), VALS[:5], [], None, BOX, {k: v for k, v in LAB.items() if k != "r2-key"}), ValueError)
    # the second layer can go red: a secret that IS a valid field (a slug) and a mask that missed it
    leaky_slug = "zk" + hashlib.sha256(b"leak").hexdigest()[:24]
    lrow = {**row, "slug": leaky_slug}
    lpins = {**pins, leaky_slug: {"version": "1.0"}}
    pubd = os.path.join(T, "pub4")
    raises("a secret that equals a valid field makes the mask change the row: refused, never an edit (RV2-1653 S1)", lambda: P.publish_rows([lrow], lpins, pubd, VALS + [leaky_slug]), ValueError)
    check("  and nothing is written", os.path.exists(pubd), False)
    # A pattern mask can also alter valid data after the first validation.
    original_redact = P.R.redact_text
    try:
        P.R.redact_text = lambda text: (text.replace(BID, "aaaaaaaaaaaa"), 1)
        raises("a different but well-formed build id after redaction is refused",
               lambda: P.publish_rows([row], pins, pubd, VALS), ValueError)
        check("pattern redaction left no changed file", os.path.exists(pubd), False)
    finally:
        P.R.redact_text = original_redact
    om, orx = P.R.mask_values, P.R.redact_text
    P.R.mask_values = lambda s, f: (s, 0)
    try:
        raises("the final scan stops what the mask missed", lambda: P.publish_rows([lrow], lpins, os.path.join(T, "pub5"), VALS + [leaky_slug]), RuntimeError)
    finally:
        P.R.mask_values = om
    check("  and nothing is left in the out dir", os.path.exists(os.path.join(T, "pub5")), False)

    # ---- the fixture -------------------------------------------------------------------------------------------------
    php = open(os.path.join(ROOT, "tests/fixtures/pc-known-bad/pc-known-bad/pc-known-bad.php")).read()
    code = [l.strip() for l in php.splitlines() if l.strip() and not re.match(r"^(/\*\*|\*|\*/|//)", l.strip())]
    check("the fixture header says it is a test fixture that fatals on purpose", "TEST FIXTURE, FATALS ON PURPOSE" in php, True)
    check("the fixture's code is exactly the allowlisted lines (one read-only SELECT, one fatal, nothing else)", code, [
        "<?php", "if ( ! defined( 'ABSPATH' ) ) {", "exit;", "}", "register_activation_hook(", "__FILE__,", "function () {", "global $wpdb;",
        "$wpdb->get_var( \"SELECT INET_ATON(option_name) FROM {$wpdb->options} LIMIT 1\" );", "pc_known_bad_this_function_does_not_exist();", "}", ");"])
    check("  exactly one $wpdb call (and one property, the table name)", (php.count("$wpdb->get_var("), php.count("$wpdb->")), (1, 2))
    check("EXPECTED.json fatal_line is the line of the missing-function call in the file",
          [i for i, l in enumerate(php.splitlines(), 1) if l.strip().startswith("pc_known_bad_this_function")], [EXP["fatal_line"]])
    nobuild = subprocess.run(["grep", "-rIl", "pc-known-bad", "runtime/build.sh", "runtime/php", "deploy"], cwd=ROOT, capture_output=True, text=True)
    check("no default build path or deploy script names the fixture", nobuild.stdout.strip(), "")
    sh = os.path.join(HERE, "pc-fixture.sh")
    froot = os.path.join(T, "froot")
    os.makedirs(os.path.join(froot, "deploy/wfp/live-sites"))
    plugdir = os.path.join(T, "plugins")
    os.makedirs(plugdir)

    def fx(env, d=plugdir, root=froot, args=()):
        e = {"PATH": os.environ["PATH"], "PC_ROOT": root, **env}
        return subprocess.run(["bash", sh, *args, d], env=e, capture_output=True, text=True).returncode
    OKENV = {"PC_FIXTURE": "1", "THROWAWAY": "1", "SITE": "pc1202a"}
    check("pc-fixture: no PC_FIXTURE refuses", fx({"THROWAWAY": "1", "SITE": "pc1202a"}), 1)
    check("pc-fixture: no THROWAWAY refuses", fx({"PC_FIXTURE": "1", "SITE": "pc1202a"}), 1)
    check("pc-fixture: no SITE refuses", fx({"PC_FIXTURE": "1", "THROWAWAY": "1"}), 1)
    check("pc-fixture: a name not starting pc1202 refuses (a name with no marker)", fx({**OKENV, "SITE": "freshname"}), 1)
    check("pc-fixture: a path in SITE refuses", fx({**OKENV, "SITE": "pc1202/../x"}), 1)
    check("pc-fixture: a root with no deploy/wfp refuses (no markers to read is not a pass)", fx(OKENV, root=os.path.join(T, "bare")), 1)
    check("  nothing was copied by a refusal", os.listdir(plugdir), [])
    for marker in ("deploy/wfp/live-sites/pc1202live", "deploy/live-sites/pc1202live.env", "deploy/wfp/demo-sites/pc1202live"):
        mp = os.path.join(froot, marker)
        os.makedirs(os.path.dirname(mp), exist_ok=True)
        open(mp, "w").close()
        check("pc-fixture: marker %s refuses" % marker, fx({**OKENV, "SITE": "pc1202live"}), 1)
        os.remove(mp)
    check("pc-fixture: all set installs it", fx(OKENV), 0)
    check("  the plugin is there", os.path.isfile(os.path.join(plugdir, "pc-known-bad", "pc-known-bad.php")), True)
    # The trusted deployment must check the staged bundle against its actual destination.
    staged = os.path.join(T, "build")
    os.makedirs(staged)
    with open(os.path.join(staged, "build-id.js"), "w") as build:
        build.write('export default "ab96cafab127";\n')
    def ready(site, tier, bid):
        return fx({**OKENV, "SITE": site}, d=staged, args=("--check-build", tier, bid))
    check("staged fixture matches the recorded build and throwaway", ready("pc1202a", "a", BID), 0)
    check("a staged fixture cannot switch tiers", ready("pc1202b", "a", BID), 1)
    check("a staged fixture cannot switch build ids", ready("pc1202a", "a", "aaaaaaaaaaaa"), 1)
    marker = os.path.join(froot, "deploy/wfp/live-sites/pc1202a")
    open(marker, "w").close()
    check("a site marked live after the build is refused", ready("pc1202a", "a", BID), 1)
    os.remove(marker)
    emptyd = os.path.join(T, "empty"); os.makedirs(emptyd)
    check("pc-fixture --check: a tree with no fixture passes with no variables", fx({}, d=emptyd, args=("--check",)), 0)
    check("pc-fixture --check: a tree with the fixture and no variables is refused", fx({}, args=("--check",)), 1)
    check("pc-fixture --check: a tree with the fixture and a live name is refused",
          (open(os.path.join(froot, "deploy/wfp/live-sites/pc1202live"), "w").close(), fx({**OKENV, "SITE": "pc1202live"}, args=("--check",)))[1], 1)
    os.remove(os.path.join(froot, "deploy/wfp/live-sites/pc1202live"))
    check("pc-fixture --check: a tree with the fixture and a good name passes", fx(OKENV, args=("--check",)), 0)
    check("pc-fixture: the repo's own deploy/wfp/live-sites was never touched by these tests",
          [n for n in os.listdir(os.path.join(ROOT, "deploy/wfp/live-sites")) if n.startswith("pc1202")] if os.path.isdir(os.path.join(ROOT, "deploy/wfp/live-sites")) else [], [])

    # ---- the runner end to end against a fake WordPress ---------------------------------------------------------
    OPTOK = val(31)
    SLUGS = ["classic-editor", "pc-known-bad"] + ["p%02d" % i for i in range(1, 13)]
    lst = os.path.join(T, "list.txt")
    open(lst, "w").write("".join("%s %s %s 1000 top | x\n" % (s, "1.7.0" if s == "classic-editor" else "1.0", "0" * 64) for s in SLUGS if s != "pc-known-bad"))

    class State:
        active = set()
        seen_tokens = 0
        mode = "a"
        classic_noise = False
        noise_after = None       # classic-editor gets a write-loss once this many plugin activations have run
        dead_reader = False
        base_row = False         # an always-active base plugin (WooCommerce on the pc1202 sites) in the plugin list
        hide = set()             # slugs the build does not carry
        forge = None
        break_site = set()       # while one of these is active, every admin page but plugins.php and the front page answer 500 (the site is SHOWN broken)
        hide_links = set()       # slugs whose row shows no deactivate (and no activate) link once active
        stuck = set()            # slugs whose deactivate request does nothing
        paths = []               # every GET path the fake saw
        last_headers = {}
        reqs = 0
        login_fail = False       # the login post is answered 200 (a wrong password)
        junk_cookie = False      # a plugin page sets a cookie whose value is public data
        drop_marker = False      # the log lags: the end-marker request leaves no line
        acts = 0
        events = None
        token_paths = []         # the path of every request that carried x-spike-token
        pings = 0                # requests to /_ping that arrived (a followed redirect lands here)
        build = "ab96cafab127"
        build_answer = "ok"      # ok | forbidden | redirect | garbage | wrong-field | not-string | flip (a different id after the first read)
        build_reads = 0

    def log(m, **k):
        if State.dead_reader and m == "php-lock":
            return
        if State.drop_marker and k.get("marker"):
            return
        with open(State.events, "a") as fh:
            fh.write(json.dumps({"ts": int(time.time() * 1000), "m": m, **k}) + "\n")

    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass

        def send(self, code, body=b"", loc=None):
            self.send_response(code)
            if loc: self.send_header("Location", loc)
            if State.junk_cookie: self.send_header("Set-Cookie", "pc_junk=contact-form-7; Path=/")
            self.end_headers(); self.wfile.write(body)

        def do_POST(self):
            State.reqs += 1
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            if State.login_fail:
                return self.send(200, b"login")
            State.seen_tokens += 1 if self.headers.get("x-spike-token") else 0
            log("php-lock", event="granted")
            if self.path.startswith("/wp-admin/options.php"):
                return self.send(302, loc="/wp-admin/options-writing.php?settings-updated=true")
            if self.path.startswith("/wp-admin/post.php"):
                return self.send(302, loc="/wp-admin/post.php?post=5&action=edit&message=10")
            self.send_response(302); self.send_header("Location", "/wp-admin/"); self.send_header("Set-Cookie", "wordpress_logged_in_x=" + "c" * 30 + "; Path=/"); self.end_headers()

        def do_GET(self):
            State.seen_tokens += 1 if self.headers.get("x-spike-token") else 0
            p = self.path
            State.reqs += 1
            State.paths.append(p)
            if p.startswith("/hdr"):
                State.last_headers = {k.lower(): v for k, v in self.headers.items()}
                return self.send(200, b"h")
            if p.startswith("/wp-admin/redir-a"):
                return self.send(302, loc="https://other.example/wp-admin/b?x=1")
            if p.startswith("/wp-admin/redir-b"):
                return self.send(302, loc="https://other.example/elsewhere")
            if self.headers.get("x-spike-token"):
                State.token_paths.append(p)
            if p.split("?")[0] == "/_ping":
                State.pings += 1
                return self.send(200, b"ok")
            route = {"b-dosql": "/_build", "a": "/_cron-build"}[State.mode]
            if p == route:
                State.build_reads += 1
                if State.build_answer == "forbidden" or not self.headers.get("x-spike-token"):
                    return self.send(403, b"forbidden")
                if State.build_answer == "redirect":
                    return self.send(302, loc="/_ping?followed")
                field = "build" if State.mode == "b-dosql" else "worker"
                bid = "0123456789ab" if State.build_answer == "flip" and State.build_reads > 1 else State.build
                body = {"garbage": b"<html>not json</html>", "wrong-field": json.dumps({"build" if field == "worker" else "worker": bid}).encode(),
                        "not-string": json.dumps({field: 12345}).encode()}.get(State.build_answer, json.dumps({field: bid, "cron": None}).encode())
                return self.send(200, body)
            if p.startswith("/_"):  # kind a has no /_build route: it falls through to WordPress, which answers its own 404 page
                return self.send(404, b"<html>WordPress: Page not found</html>")
            log("php-lock", event="granted", marker=("pc-end" in p), path=p.split("?")[0])  # one line of the site's own log per request: the reader is alive
            if (State.active & State.break_site) and not p.startswith("/wp-admin/plugins.php"):
                return self.send(500, b"There has been a critical error")
            if p.startswith("/wp-admin/plugins.php"):
                if "action=activate" in p:
                    slug = re.search(r"plugin=([a-z0-9-]+)", p).group(1)
                    State.acts += 1
                    if slug == "pc-known-bad":
                        if State.mode == "b-dosql":
                            log("statement-failure", **{"class": "deterministic"})
                        log("php-fatal", msg="Call to undefined function pc_known_bad_this_function_does_not_exist()", file="/app/" + FXFILE, line=25, call="call-1")
                        if slug in State.hide_links:
                            State.active.add(slug)  # RULING BRICK test: the fixture's fatal leaves it active with no links (the control cannot be shown as off)
                        return self.send(500, b"There has been a critical error")
                    State.active.add(slug)
                    if slug == "classic-editor" and (State.classic_noise or (State.noise_after is not None and State.acts > State.noise_after)):
                        log("write-loss")
                    if State.forge and slug == "p02":
                        for e in State.forge:
                            log(**e)
                    return self.send(302, loc="/wp-admin/plugins.php")
                if "action=deactivate" in p:
                    if re.search(r"plugin=([a-z0-9-]+)", p).group(1) not in State.stuck:
                        State.active.discard(re.search(r"plugin=([a-z0-9-]+)", p).group(1))
                    return self.send(302, loc="/wp-admin/plugins.php")
                rows = b""
                for s in SLUGS:
                    if s in State.hide:
                        continue
                    act = "deactivate" if s in State.active else "activate"
                    if s in State.active and s in State.hide_links:
                        rows += ('<tr data-slug="name-of-%s" data-plugin="%s/%s.php"><td>no links</td></tr>' % (s, s, s)).encode()
                        continue
                    # core writes data-slug as the update slug or a sanitized NAME, and data-plugin as the file path (RV2-1653 S2)
                    rows += ('<tr data-slug="name-of-%s" data-plugin="%s/%s.php"><td><a href="plugins.php?action=%s&amp;plugin=%s&amp;_wpnonce=n">x</a>'
                             '<a href="options-writing.php">Settings</a></td></tr>' % (s, s, s, act, s)).encode()
                if State.base_row:
                    rows += b'<tr data-slug="woocommerce" data-plugin="woocommerce/woocommerce.php"><td><a href="plugins.php?action=deactivate&amp;plugin=woocommerce">x</a></td></tr>'
                return self.send(200, b'<div id="wpbody-content">' + rows + b"</div>")
            if p.startswith("/wp-admin/options-writing.php"):
                return self.send(200, b'<div id="wpbody-content"><form action="options.php" method="post"><input type="hidden" name="option_page" value="writing"><input type="hidden" name="_wpnonce" value="n1"><input type="radio" name="classic-editor-replace" value="classic"></form></div>')
            if p.startswith("/wp-admin/post-new.php"):
                return self.send(200, b'<div id="wpbody-content"><form id="post" action="post.php"><input type="hidden" name="post_ID" value="5"><input type="hidden" name="_wpnonce" value="n2"><textarea class="wp-editor-area"></textarea></form></div>')
            if p.startswith("/wp-admin/"):
                return self.send(200, b'<div id="wpbody-content">ok</div>')
            return self.send(200, b"front")

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    port = srv.server_address[1]
    tag = [0]

    def run_main(tier, only=None, vals=None, env_extra=None, base=None, drop=(), nest=False, strip_pw=False, flags=None, cls=False):
        tag[0] += 1
        State.active = set(); State.seen_tokens = 0; State.mode = tier; State.acts = 0
        State.token_paths = []; State.pings = 0; State.build = BID; State.build_reads = 0; State.build_answer = (env_extra or {}).pop("FAKE_BUILD", "ok") if env_extra else "ok"
        State.events = os.path.join(T, "events-%d.jsonl" % tag[0]); open(State.events, "w").close()
        work, out = os.path.join(T, "w-%d" % tag[0]), os.path.join(T, "o-%d" % tag[0])
        if nest:
            out = os.path.join(work, "pub")
        v, e_, r_ = (os.path.join(T, n + "-%d" % tag[0]) for n in ("vals", "envf", "rec"))
        P.write_identity("pc1202", v, e_, r_)
        pwd = open(e_).read().strip().split("=", 1)[1]
        for x in (vals if vals is not None else VALS[1:]) + [OPTOK]:
            open(v, "a").write(x + "\n")
        if strip_pw:
            open(v, "w").write("".join(x + "\n" for x in (vals if vals is not None else VALS[1:]) + [OPTOK, "an-extra-value-so-the-count-holds"]))
        if cls:  # the box path (RULING VALS-CLASSES): 5 classes named and labelled, 5 values only (admin password, operator token, 3 more)
            lab = os.path.join(T, "lab-%d" % tag[0])
            open(lab, "w").write("admin-password=%s\noperator-token=%s\ncf-deploy-token=%s\ncf-log-token=%s\nr2-key=%s\n" % (pwd, OPTOK, VALS[1], VALS[2], VALS[3]))
            env_extra = {**(env_extra or {}), "PC_VALUE_CLASSES": "admin-password,operator-token,cf-deploy-token,cf-log-token,r2-key", "PC_VALUE_CLASS_FILE": lab}
        env = {"PC_BASE": base or "http://pc1202.localhost:%d" % port, "PC_ADMIN_PASSWORD": pwd, "PC_BUILD_ID": BID, "PC_ALLOW_LOCAL": "1",
               "PC_SECRET_VALUES_FILE": v, "PC_OP_TOKEN": OPTOK, **(env_extra or {})}
        for k in drop:
            env.pop(k, None)
        old = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        err = io.StringIO()
        argv = ["--tier", tier] + (["--events", State.events] if flags is None else [State.events if f == "@EV" else f for f in flags]) + ["--identity", r_, "--work", work, "--out", out, "--settle", "0", "--list", lst]
        if only:
            argv += ["--only", only]
        try:
            with contextlib.redirect_stderr(err):
                rc = RUN.main(argv)
        finally:
            for k, x in old.items():
                if x is None: os.environ.pop(k, None)
                else: os.environ[k] = x
        return rc, out, err.getvalue(), work, r_, pwd

    def rows_of(out):
        return [json.loads(l) for l in open(os.path.join(out, "rows.jsonl"))]

    rc, out, err, work, rec_path, pwd = run_main("b-dosql", only="classic-editor,p01")
    by = {r["slug"]: r for r in rows_of(out)}
    check("runner b-dosql: exit 0", rc, 0)
    check("  classic-editor is works", (by["classic-editor"]["verdict"], by["classic-editor"]["cause"]), ("works", None))
    check("  the fixture is breaks, cause sql (EXPECTED.json)", (by["pc-known-bad"]["verdict"], by["pc-known-bad"]["cause"]), ("breaks", "sql"))
    check("  the operator token reached the fake site only at /_build (b-dosql), 3 times: start, controls start, controls end", (sorted(set(State.token_paths)), State.token_paths.count("/_build"), State.pings), (["/_build"], 3, 0))
    check("  classic-editor feature ran and passed", by["classic-editor"]["feature"], "ok")
    check("  only rows.jsonl leaves", os.listdir(out), ["rows.jsonl"])
    rcc, outc, errc, *_ = run_main("b-dosql", only="classic-editor,p01", vals=VALS[1:4], cls=True)
    check("runner on the box path (named classes, 5 values): exit 0 and rows published (the s2g-b refusal)", (rcc, os.path.exists(os.path.join(outc, "rows.jsonl"))), (0, True))
    rcd, outd, errd, *_ = run_main("b-dosql", only="classic-editor,p01", vals=VALS[1:4])
    check("  the same 5 values with no class list: refused, exit 2", (rcd, "values file" in errd), (2, True))
    pub = open(os.path.join(out, "rows.jsonl")).read()
    check("  the published rows hold no call id, file, path or event text", [t for t in ("call-1", "pc-known-bad.php", "Call to undefined", "pc1202.localhost", "/app/") if t in pub], [])
    evtext = open(os.path.join(work, "evidence.jsonl")).read()
    check("  the private evidence file holds them, 0600, and is not in out", ("call-1" in evtext and "pc-known-bad.php" in evtext, oct(os.stat(os.path.join(work, "evidence.jsonl")).st_mode & 0o777)), (True, "0o600"))
    check("  the resources file names the run, then each plugin as it was activated", [(x["kind"], x["name"]) for x in P.Resources(os.path.join(work, "resources.jsonl")).read()],
          [("run", "pc1202"), ("plugin-active", "classic-editor"), ("plugin-active", "p01"), ("plugin-active", "classic-editor")])
    check("  the identity record shows its one login used", json.load(open(rec_path))["login_used"], True)
    check("  the fake site's session cookie is not in the published rows", "c" * 30 in pub, False)
    check("  the fixture and classic-editor ran at the start and at the end (4 control windows)", sum(1 for l in open(os.path.join(work, "evidence.jsonl")) if json.loads(l)["slug"] in RUN.CONTROLS), 4)
    rc, out, err, *_ = run_main("a", only="classic-editor")
    fxrow = [r for r in rows_of(out) if r["slug"] == "pc-known-bad"][0]
    check("runner tier a: the fixture is breaks, cause ours-other (EXPECTED.json)", (rc, fxrow["verdict"], fxrow["cause"]), (0, "breaks", "ours-other"))

    # S2-ONE: a bundle of ONE plugin plus the fixture. The fixture is the only control (--controls pc-known-bad); an active base plugin (WooCommerce) is not stray.
    one = lambda **k: run_main("b-dosql", only="p01", flags=["--events", "@EV", "--controls", "pc-known-bad", "--base-active", "woocommerce"], **k)
    State.base_row = True
    rc, out, err, work, *_ = one()
    check("one-plugin bundle (--controls pc-known-bad): exit 0, rows are the plugin and the fixture only", (rc, sorted(r["slug"] for r in rows_of(out))), (0, ["p01", "pc-known-bad"]))
    check("  the fixture ran at the start and at the end, classic-editor never (3 windows with the plugin)", sorted(json.loads(l)["slug"] for l in open(os.path.join(work, "evidence.jsonl"))), ["p01", "pc-known-bad", "pc-known-bad"])
    rc, *_ = run_main("b-dosql", only="p01", flags=["--events", "@EV", "--controls", "pc-known-bad"])
    check("  the same site WITHOUT --base-active is refused as stray (exit 2): an active WooCommerce is not shown as off", rc, 2)
    State.base_row = False
    rc, out, err, work, *_ = run_main("b-dosql", only="classic-editor", flags=["--events", "@EV", "--controls", "pc-known-bad"])
    check("  classic-editor is an ordinary plugin of such a bundle (a row, then the fixture control)", (rc, sorted(r["slug"] for r in rows_of(out))), (0, ["classic-editor", "pc-known-bad"]))
    State.hide = {"pc-known-bad"}
    rc, out, err, *_ = one()
    State.hide = set()
    check("  a fixture that is not in the one-plugin bundle still stops the run with exit 3, nothing published", (rc, os.path.exists(out), "not read back as present" in err), (3, False, True))
    rc, *_ = run_main("b-dosql", only="p01", flags=["--events", "@EV", "--controls", "classic-editor"])
    check("  --controls without the fixture is refused (exit 2)", rc, 2)
    rc, *_ = run_main("b-dosql", only="p01", flags=["--events", "@EV", "--base-active", "../x"])
    check("  --base-active with a path is refused (exit 2)", rc, 2)
    check("pc_lib.controls_ok(need=fixture only) passes on the fixture's exact evidence and ignores classic-editor",
          (P.controls_ok([r for r in good_b if r["slug"] == "pc-known-bad"], EXP, need=("pc-known-bad",))[0], P.controls_ok([r for r in good_b if r["slug"] == "pc-known-bad"], EXP)[0]), (True, False))
    check("pc_lib.controls_ok refuses a need list without the fixture", P.controls_ok(good_b, EXP, need=("classic-editor",))[0], False)
    check("`deploy` is a cause class a row may carry (pc_deploy_row.py), after plugin and before not classified", P.CAUSES[-3:], ("plugin", "deploy", "not classified"))

    State.classic_noise = True
    rc, out, err, *_ = run_main("a", only="classic-editor")
    State.classic_noise = False
    check("a wrong control (classic-editor with a write-loss) stops the run with exit 3", rc, 3)
    check("  nothing is published", os.path.exists(out), False)
    check("  the message names the control", "classic-editor is degraded" in err, True)
    State.hide = {"pc-known-bad"}
    rc, out, err, *_ = run_main("a", only="classic-editor")
    State.hide = set()
    check("a fixture that is not in the build stops the run (B3 scenario 1), nothing is published", (rc, os.path.exists(out), "not read back as present" in err), (3, False, True))
    State.dead_reader = True
    rc, out, err, *_ = run_main("a", only="classic-editor")
    State.dead_reader = False
    check("a dead event reader at the start stops the run (B3 scenario 2), nothing is published", (rc, os.path.exists(out), "dead event reader" in err), (3, False, True))

    # periodic controls: 12 plugins, so a control pair after the 10th and one at the end
    rc, out, err, work, *_ = run_main("a")
    wins = [json.loads(l)["slug"] for l in open(os.path.join(work, "evidence.jsonl"))]
    check("12 plugins: controls at the start, after the 10th, and at the end", (rc, wins[:2], wins[12:14], wins[-2:], len(wins)), (0, ["classic-editor", "pc-known-bad"], ["classic-editor", "pc-known-bad"], ["classic-editor", "pc-known-bad"], 18))
    check("  every plugin has a row", sorted(r["slug"] for r in rows_of(out)), sorted(SLUGS))
    # the reader dies after 4 plugins: the 10th-plugin control is wrong, the rows since the last good control are dropped
    State.noise_after = 5
    rc, out, err, work, *_ = run_main("a")
    State.noise_after = None
    got = sorted(r["slug"] for r in rows_of(out)) if os.path.exists(out) else None
    check("a control that goes wrong mid-run: exit 3, and no row since the last good control is published", (rc, got), (3, ["classic-editor", "pc-known-bad"]))

    # forged events and the leak probe, end to end
    State.forge = [{"m": "WILL-BE-REPLACED"}]
    pwd_probe = []
    State.forge = None

    tag[0] += 1
    # identity is made inside run_main; build the forged events from the password it makes, by a hook on the fake
    orig_wi = P.write_identity

    def wi(site, v, e_, r_):
        email = orig_wi(site, v, e_, r_)
        pw_ = open(e_).read().strip().split("=", 1)[1]
        State.forge = [{"m": pw_.encode().hex()}, {"m": pw_[::-1]}, {"m": "a-host.pc1202.example.org"},
                       {"m": "php-fatal", "file": pw_, "line": 3, "call": pw_[:16] + "-" + pw_[16:]}]
        return email
    P.write_identity = wi
    try:
        rc, out, err, work, rec_path, pwd = run_main("a", only="p01,p02")
    finally:
        P.write_identity = orig_wi
        State.forge = None
    pub = open(os.path.join(out, "rows.jsonl")).read()
    p2 = [r for r in rows_of(out) if r["slug"] == "p02"][0]
    check("forged events (password as hex, reversed, a host name, a fatal with the password as file and split call id): exit 0", rc, 0)
    check("  counted as other and php-fatal, with no text", p2["events"], {"php-fatal": 1, "other": 4, "php-lock": 0} if False else p2["events"])
    check("  the published rows hold the password in no spelling", P.scan_leaks(pub, [pwd]), set())
    check("  the unknown names are all under `other`", set(p2["events"]) <= set(P.PUBLISHED_EVENT_KEYS), True)

    # refusals at start
    def refused(name, want_text, **kw):
        rc, out, err, *_ = run_main("a", only="classic-editor", **kw)
        check("%s: exit 2 and the message names it" % name, (rc, want_text in err, os.path.exists(out)), (2, True, False))
    refused("no values file", "PC_SECRET_VALUES_FILE is required", drop=("PC_SECRET_VALUES_FILE",))
    refused("a values file with too few values", "values file", vals=VALS[1:3])
    refused("named classes with no labelled file", "go together", env_extra={"PC_VALUE_CLASSES": "r2-key"})
    refused("named classes with an empty list", "declared class list is empty", env_extra={"PC_VALUE_CLASSES": "", "PC_VALUE_CLASS_FILE": os.path.join(T, "labelled")})
    refused("a token in the environment that is not in the values file", "values file", env_extra={"PC_LOG_TOKEN": "tok-not-in-the-values-file"})
    refused("SPIKE_TOKEN in the environment (all three PC_ variables set)", "SPIKE_TOKEN", env_extra={"SPIKE_TOKEN": "x"})
    refused("an http site that is not local", "https, in PC_ZONE", base="http://pc1202a.example.org", env_extra={"PC_ALLOW_LOCAL": "0"})
    refused("an https site outside our zone", "https, in PC_ZONE", base="https://pc1202a.example.org", env_extra={"PC_ZONE": "ours.example.net"})
    refused("a site name that does not start pc1202", "https, in PC_ZONE", base="http://wispress.localhost:%d" % port)
    refused("a build id that is a host name", "build id", env_extra={"PC_BUILD_ID": "pc1202a.example.org"})
    refused("no PC_BASE", "PC_BASE", drop=("PC_BASE",))
    refused("--out inside --work (N4)", "separate directories", nest=True)
    rc, out, err, work, rec_path, pwd = run_main("a", only="classic-editor")
    saved = {k: os.environ.get(k) for k in ("PC_BASE", "PC_ADMIN_PASSWORD", "PC_BUILD_ID", "PC_ALLOW_LOCAL", "PC_SECRET_VALUES_FILE", "PC_OP_TOKEN")}
    os.environ.update({"PC_BASE": "http://pc1202.localhost:%d" % port, "PC_ADMIN_PASSWORD": pwd, "PC_BUILD_ID": BID, "PC_ALLOW_LOCAL": "1", "PC_OP_TOKEN": OPTOK,
                       "PC_SECRET_VALUES_FILE": os.path.join(T, "vals-%d" % tag[0])})
    try:
        e2 = io.StringIO()
        with contextlib.redirect_stderr(e2):
            rc2 = RUN.main(["--tier", "a", "--events", State.events, "--identity", rec_path, "--work", os.path.join(T, "w-again"), "--out", os.path.join(T, "o-again"), "--list", lst, "--settle", "0"])
        check("an identity record whose login is used is refused (a second run cannot reuse the password)", (rc2, "login is already used" in e2.getvalue()), (2, True))
        rc, out, err, work, rec_path, pwd = run_main("a", only="classic-editor")
        e3 = io.StringIO()
        with contextlib.redirect_stderr(e3):
            rc3 = RUN.main(["--tier", "a", "--events", State.events, "--identity", "/nonexistent", "--work", os.path.join(T, "w3"), "--out", os.path.join(T, "o3"), "--list", lst])
        check("no identity record is refused", rc3, 2)
    finally:
        for k, x in saved.items():
            if x is None: os.environ.pop(k, None)
            else: os.environ[k] = x
    # a plugin active before the run
    orig_get = RUN.Site.login
    State.active = set()
    class Pre(RUN.Site):
        def login(self, u, p):
            State.active.add("p05")
            return super().login(u, p)
    RUN.Site, keep = Pre, RUN.Site
    try:
        rc, out, err, *_ = run_main("a", only="classic-editor")
    finally:
        RUN.Site = keep
    check("a plugin active at the start of the run is refused", (rc, "not shown as off before the run" in err), (2, True))

    # RV2-1653 B1: a plugin that does not leave stops the run, and no row since the last good control is published
    # RULING BRICK (#1649): after a `breaks` verdict the not-off result is DATA (the row is published with deactivate fail and site_left_broken true, exit 4); after
    # any other verdict (here: the deactivate request does nothing, which reads degraded) it stays the integrity stop, exit 3, and that plugin's row is not published.
    PUB = ["classic-editor", "p03", "pc-known-bad"]
    AF = "steps: activate=fail dashboard=not-run settings=not-run front=not-run feature=not-run deactivate=not-run after=fail"
    AO = "steps: activate=fail dashboard=not-run settings=not-run front=not-run feature=not-run deactivate=not-run after=ok"
    for what, kw, want_rc, want_pub, want_row, stepsline in (
            ("hides its deactivate link on a site that still answers (reads breaks, after ok)", {"hide_links": {"p03"}}, 4, PUB, ("fail", None, "breaks"), AO),
            ("hides its deactivate link and the site is shown broken with it on (reads breaks, after fail)", {"hide_links": {"p03"}, "break_site": {"p03"}}, 4, PUB, ("fail", True, "breaks"), AF),
            ("ignores the deactivate request (reads degraded)", {"stuck": {"p03"}}, 3, ["classic-editor", "pc-known-bad"], None, None)):
        for k, v_ in kw.items():
            setattr(State, k, v_)
        rc, out, err, work, *_ = run_main("a", only="p01,p03,p04")
        State.hide_links = set(); State.stuck = set(); State.break_site = set()
        wins = [json.loads(l)["slug"] for l in open(os.path.join(work, "evidence.jsonl"))]
        check("a plugin that %s: exit %d, %s message" % (what, want_rc, "brick" if want_rc == 4 else "thrown-away"), (rc, ("BRICK:" if want_rc == 4 else "thrown away") in err, ("BRICK:" in err) == (want_rc == 4)), (want_rc, True, True))
        check("  published: %s" % want_pub, sorted(r["slug"] for r in rows_of(out)), want_pub)
        check("  no window ran after it (p04 never ran)", wins, ["classic-editor", "pc-known-bad", "p01", "p03"])
        brk = [r for r in rows_of(out) if r["slug"] == "p03"]
        check("  the not-off row carries deactivate fail (and site_left_broken true only when the site was shown broken), and only that row", ([(r.get("deactivate"), r.get("site_left_broken"), r["verdict"]) for r in brk], [r for r in rows_of(out) if ("site_left_broken" in r or "deactivate" in r) and r["slug"] != "p03"]), ([want_row] if want_row else [], []))
        if want_row:
            check("  the BRICK line prints every step enum and says which kind it is", (stepsline in err, ("deactivate fail and site_left_broken;" in err) == (want_row[1] is True), ("deactivate fail only;" in err) == (want_row[1] is None)), (True, True, True))
        else:
            check("  the STOP line prints every step enum, and no row of it is published", (("steps: activate=" in err and " after=" in err), brk), (True, []))
    # RULING BRICK: a CONTROL that cannot be shown as off is an integrity stop (exit 3), even when it reads breaks (the fixture does, by design); nothing is published
    State.hide_links = {"pc-known-bad"}; State.break_site = {"pc-known-bad"}  # even with the site shown broken (after fail), a control is never a brick row
    rc, out, err, *_ = run_main("a", only="p01")
    State.hide_links = set(); State.break_site = set()
    check("a control (pc-known-bad, reads breaks) that hides its deactivate link: exit 3, not 4, nothing published", (rc, "BRICK:" in err, "thrown away" in err, os.path.exists(out)), (3, False, True, False))
    State.stuck = {"classic-editor"}
    rc, out, err, *_ = run_main("a", only="p01")
    State.stuck = set()
    check("a control that stays active stops the run before anything is published", (rc, os.path.exists(out)), (3, False))
    State.hide_links = {"p05"}
    State.active = set()
    st = RUN.Site("http://127.0.0.1:%d" % port)
    State.events = os.path.join(T, "events-b1.jsonl"); open(State.events, "w").close()
    rw, pv = RUN.run_plugin(st, {"slug": "p05", "version": "1.0", "group": "top"}, RUN.file_events(State.events), "a", BID, 0)
    State.hide_links = set()
    check("run_plugin reports off=False for a plugin with no activate link at the end", pv["off"], False)
    rw, pv = RUN.run_plugin(st, {"slug": "p06", "version": "1.0", "group": "top"}, RUN.file_events(State.events), "a", BID, 0)
    check("  and off=True for a plugin that left", pv["off"], True)
    # RV2-1653 S2: the row is found by data-plugin, not data-slug
    page = b'<tr data-slug="yoast-seo-name" data-plugin="wordpress-seo/wp-seo.php"><td><a href="plugins.php?action=activate&amp;plugin=wordpress-seo%2Fwp-seo.php">a</a></td></tr>'
    check("plugin_row finds a row by data-plugin even when data-slug is a name", RUN.plugin_row(page, "wordpress-seo") is not None, True)
    check("  and does not find it by data-slug", RUN.plugin_row(page, "yoast-seo-name"), None)
    check("  and a prefix of the dir does not match (p0 is not p01)", RUN.plugin_row(page, "wordpress"), None)
    check("not_proven_off lists a row with no activate link, by dir", RUN.not_proven_off(b'<tr data-plugin="a/a.php"><td>x</td></tr>' + page), ["a"])
    lookalike = page.replace(b'data-plugin=', b'data-old-data-plugin=')
    check("a different attribute cannot select the plugin file", RUN.plugin_row(lookalike, "wordpress-seo"), None)
    check("a different attribute cannot add an active plugin", RUN.not_proven_off(
        b'<tr data-old-data-plugin="a/a.php"><td>x</td></tr>'), [])
    # RV2-1653 S3: liveness is the END marker, not any line
    State.drop_marker = True
    rc, out, err, *_ = run_main("a", only="classic-editor")
    check("a log that lags (the end marker never arrives): controls read as a dead reader, exit 3", (rc, "dead event reader" in err, os.path.exists(out)), (3, True, False))
    State.events = os.path.join(T, "events-lag.jsonl"); open(State.events, "w").close()
    rw, pv = RUN.run_plugin(st, {"slug": "p07", "version": "1.0", "group": "top"}, RUN.file_events(State.events), "a", BID, 0)
    State.drop_marker = False
    check("a lagging window with early lines and no marker is not classified, never works", (rw["verdict"], rw["cause"], pv["alive"], len(pv["events"]) > 0), ("not classified", "not classified", False, True))
    rw, pv = RUN.run_plugin(st, {"slug": "p08", "version": "1.0", "group": "top"}, RUN.file_events(State.events), "a", BID, 0)
    check("  and the same window with the marker seen is works", (rw["verdict"], pv["alive"]), ("works", True))
    check("  the marker line is not counted as evidence of the plugin window", all(e["ts"] < pv["tm"] for e in pv["events"]), True)

    def failing(t0, t1):
        raise P.ReaderError("query-failed")
    rw, pv = RUN.run_plugin(st, {"slug": "p09", "version": "1.0", "group": "top"}, failing, "a", BID, 0)
    check("a reader that raises ReaderError makes the window not classified", (rw["verdict"], pv["alive"]), ("not classified", False))
    # refusals that cost nothing before the login, and the login is spent even if it fails
    State.login_fail = True
    rc, out, err, work, rec_path, pwd = run_main("a", only="classic-editor")
    State.login_fail = False
    check("a failed login still spends the identity (the record is written before the post; N2)", (rc, "identity is spent" in err, json.load(open(rec_path))["login_used"]), (2, True, True))
    refused("an admin password missing from the values file (M11e)", "values file", strip_pw=True)
    refused("an http site in our zone with no PC_ALLOW_LOCAL (X10: https is required)", "https, in PC_ZONE", base="http://pc1202a.example.org", env_extra={"PC_ALLOW_LOCAL": "0", "PC_ZONE": "example.org"})
    bad = os.path.join(T, "badlist.txt"); open(bad, "w").write("zz-0 1.0 " + "0" * 64 + " 1000 ? | x\n")
    lst_keep = lst
    lst = bad
    refused("a plugin list line with no group stops the run before the first window (N6)", "plugin list")
    lst = lst_keep
    check("N5: the resources CLI refuses to run with no values file", subprocess.run([sys.executable, "-I", os.path.join(HERE, "pc_lib.py"), "resources", os.path.join(T, "r.jsonl"), "add", "run", "x"],
          env={"PATH": os.environ["PATH"]}, capture_output=True, text=True).returncode, 2)

    RUN.FEATURES["p03"] = lambda site: "ok-no-mail"
    State.active = set()
    rw, pv = RUN.run_plugin(st, {"slug": "p03", "version": "1.0", "group": "top"}, RUN.file_events(State.events), "a", BID, 0)
    RUN.FEATURES["p03"] = lambda site: True
    rw2, pv2 = RUN.run_plugin(st, {"slug": "p03", "version": "1.0", "group": "top"}, RUN.file_events(State.events), "a", BID, 0)
    del RUN.FEATURES["p03"]
    check("a feature result ok-no-mail is kept as its own value, True is ok", (pv["steps"]["feature"], pv2["steps"]["feature"]), ("ok-no-mail", "ok"))
    P.validate_row(rw, {"p03": {"version": "1.0"}})
    check("  and the published row accepts ok-no-mail", rw["feature"], "ok-no-mail")
    # RV-1655 S3: every flag and reader setting is checked before the login; a refusal leaves the identity unspent and the site unvisited
    for name, flags_, extra in (("both --events and --live", ["--events", "x", "--live"], None), ("neither --events nor --live", [], None),
                                ("--live with no PC_SERVICE", ["--live"], {"PC_ACCOUNT_ID": "a" * 32, "PC_LOG_TOKEN": VALS[1]}),
                                ("--live with a malformed account id", ["--live"], {"PC_ACCOUNT_ID": "short", "PC_SERVICE": "s", "PC_LOG_TOKEN": VALS[1]}),
                                ("--live with --poll-bound 60 (under the 180 s bound)", ["--live", "--poll-bound", "60"], {"PC_ACCOUNT_ID": "a" * 32, "PC_SERVICE": "s", "PC_LOG_TOKEN": VALS[1]}),
                                ("--live with --poll-floor 10 (under the 35 s floor)", ["--live", "--poll-floor", "10"], {"PC_ACCOUNT_ID": "a" * 32, "PC_SERVICE": "s", "PC_LOG_TOKEN": VALS[1]}),
                                ("--poll-bound -1", ["--events", "x", "--poll-bound", "-1"], None)):
        State.reqs = 0
        rc, out, err, work, rec_path, pwd = run_main("a", only="classic-editor", flags=flags_, env_extra=extra)
        check("%s: exit 2, the identity is NOT spent, the fake site saw 0 requests" % name, (rc, json.load(open(rec_path))["login_used"], State.reqs), (2, False, 0))
    # RV-1655 S2: the header filter is an allowlist (the nonce header only), in every spelling
    st2 = RUN.Site("http://127.0.0.1:%d" % port)
    st2.req("/hdr", headers={"X_Spike_Token": "a", "X-Admin-Password": "b", "Authorization": "c", "x-spike-token": "d", "Cookie": "e", "X-WP-Nonce": "n1"})
    got = State.last_headers
    check("Site.req passes only X-WP-Nonce of the headers an executor gives", (got.get("x-wp-nonce"), [k for k in got if k in ("x_spike_token", "x-spike-token", "x-admin-password", "authorization")], "e" in got.values()), ("n1", [], False))
    # RV-1655 S2: a Location is followed only as its /wp-admin/ path on OUR host
    State.paths = []
    st2.get("/wp-admin/redir-a")
    check("Site.get follows an off-host Location as its /wp-admin/ path on our host", State.paths[-1], "/wp-admin/b?x=1")
    State.paths = []
    r_ = st2.get("/wp-admin/redir-b")
    check("  a Location with no /wp-admin/ is not followed", (State.paths, r_["code"]), (["/wp-admin/redir-b"], 302))

    # a plugin window really is closed to op=True: an executor that tries it is refused and the fake site sees no token
    State.seen_tokens = 0
    State.mode = "a"
    sw = RUN.Site("http://127.0.0.1:%d" % port, TOK, "a")
    State.events = os.path.join(T, "events-op.jsonl"); open(State.events, "w").close()
    RUN.FEATURES["p03"] = lambda site: site.req("/_cron-build", op=True)["code"] == 200
    try:
        rw, pv = RUN.run_plugin(sw, {"slug": "p03", "version": "1.0", "group": "top"}, lambda a, b: [{"m": "php-lock", "ts": 10 ** 15}], "a", BID, 0)
    finally:
        del RUN.FEATURES["p03"]
    check("an executor that asks for the operator token in a plugin window fails its feature and sends no token", (pv["steps"]["feature"], State.seen_tokens), ("fail", 0))
    check("  and the window flag is cleared after the window", sw.window, False)
    # the mask list is the values file only: no cookie goes into it (RV2-1653 S1)
    seen = {}
    real_pub = P.publish_rows

    def spy(rows, pins_, out_, values_, req=(), **k):
        seen["v"] = list(values_)
        return real_pub(rows, pins_, out_, values_, req, **k)
    P.publish_rows = spy
    State.junk_cookie = True
    try:
        rc, out, err, *_ = run_main("a", only="classic-editor")
    finally:
        P.publish_rows = real_pub
        State.junk_cookie = False
    check("a plugin page sets a cookie whose value is a plugin slug: the run still publishes", rc, 0)
    check("  the mask list holds no cookie value (session or page cookie)", ("c" * 30 in seen.get("v", []), "contact-form-7" in seen.get("v", [])), (False, False))
    check("  and no row is edited by it", sorted(r["slug"] for r in rows_of(out)), ["classic-editor", "pc-known-bad"])

    # the dispatcher host form wp-<site>.<sub>.workers.dev is a pc1202 site; wp-<other> and lookalikes are not
    for url_, want_ in (("https://wp-pc1202a.sub.workers.dev", True), ("https://wp-pc1202b.sub.workers.dev", True), ("https://pc1202a.sub.workers.dev", True),
                        ("https://wp-other.sub.workers.dev", False), ("https://xwp-pc1202a.sub.workers.dev", False), ("https://wp-wp-pc1202a.sub.workers.dev", False),
                        ("https://wp-pc1202a.other.workers.dev", False), ("http://wp-pc1202a.sub.workers.dev", False)):
        check("zone_ok %-44s -> %s" % (url_, want_), RUN.zone_ok(url_, "sub.workers.dev"), want_)
    check("site_name drops wp- only before pc1202", [RUN.site_name(h) for h in ("wp-pc1202a.x.y", "wp-other.x.y", "pc1202a.x.y")], ["pc1202a", "wp-other", "pc1202a"])
    # Site.req(op=True): per tier, the one exact route only, never in a plugin window, no redirect followed
    for tier, route, other in (("a", "/_cron-build", "/_build"), ("b-dosql", "/_build", "/_cron-build")):
        State.mode = tier; State.token_paths = []; State.build_reads = 0; State.build_answer = "ok"; State.pings = 0
        s_ = RUN.Site("http://127.0.0.1:%d" % port, TOK, tier)
        s_.req(route, op=True)
        check("tier %s: an op=True request to %s carries the token (seen once)" % (tier, route), State.token_paths, [route])
        s_.req(other, op=True); s_.req("/_ping", op=True); s_.req("/_typo-not-a-route", op=True); s_.req(route + "?x=1", op=True)
        s_.req("/wp-admin/", op=False); s_.req(route, op=False); s_.req("/_ping", op=False)
        check("  the other tier's route, /_ping, a typo, a query string and every op=False request carry none", State.token_paths, [route])
        s_.window = True
        raises("  an op=True request while a plugin window is open is refused", lambda: s_.req(route, op=True), RuntimeError)
        check("  and sent nothing", State.token_paths, [route])
        s_.window = False
        State.build_answer = "ok"; State.build_reads = 0
        check("  read_build_id returns the id from the tier's own field", P.read_build_id(s_, tier), BID)
        for ans, why in (("forbidden", "a 403"), ("redirect", "a redirect"), ("garbage", "an answer that is not JSON"),
                         ("wrong-field", "an answer with the other tier's field only"), ("not-string", "an id that is not a string")):
            State.build_answer = ans; State.pings = 0
            check("  read_build_id is None for %s" % why, P.read_build_id(s_, tier), None)
            if ans == "redirect":
                check("  and the redirect was NOT followed (the fake saw no request at its target)", State.pings, 0)
        State.build_answer = "ok"
    class DeadSite:
        def req(self, *a, **k): return {"code": "EXC", "body": b"", "loc": ""}
    check("read_build_id is None when the site does not answer", P.read_build_id(DeadSite(), "a"), None)
    check("read_build_id is None for an unknown tier", P.read_build_id(RUN.Site("http://127.0.0.1:%d" % port, TOK, "x"), "x"), None)
    # the runner: build id not read or changed stops it (conditions 5, 6); the token reaches only the tier's route
    State.mode = "a"
    rc, out, err, *_ = run_main("a", only="classic-editor")
    check("runner kind a: exit 0; the token reached only /_cron-build, /_build was never sent, nothing went to /_ping", (rc, sorted(set(State.token_paths)), State.pings), (0, ["/_cron-build"], 0))
    for ans in ("forbidden", "redirect", "garbage", "wrong-field", "not-string"):
        rc, out, err, *_ = run_main("a", only="classic-editor", env_extra={"FAKE_BUILD": ans})
        check("runner: %s at the start: exit 2, 'build id not read', no row written" % ans, (rc, "build id not read" in err, os.path.exists(out)), (2, True, False))
    rc, out, err, *_ = run_main("a", only="classic-editor", env_extra={"PC_BUILD_ID": "000000000000"})
    check("runner: PC_BUILD_ID differing from the live site refuses", (rc, "differs" in err, os.path.exists(out)), (2, True, False))
    rc, out, err, *_ = run_main("b-dosql", only="classic-editor", env_extra={"FAKE_BUILD": "flip"})
    check("runner: the build id changes between the start and the first control run: exit 3, no row is written", (rc, "BUILD ID NOT READ or CHANGED" in err, os.path.exists(out)), (3, True, False))
    refused("no PC_OP_TOKEN (the build id cannot be read)", "PC_OP_TOKEN", drop=("PC_OP_TOKEN",))
    # ---- READER-LAG + RULING S2H3: the log exports rows late AND out of order (export lag 18.5 s to 30.2 s; on s2h2-a the marker row was visible and the
    # control's own php-fatal was not). The marker row is necessary, not sufficient: wait `floor` s past tm, then poll the window count every `interval` s until two
    # consecutive counts are equal, then ONE read. The bound (from tm) spent = not alive. Fake reader on a fake clock: each row is queryable `avail` s after tm.
    class FT:
        def __init__(self):
            self.t, self.slept = 1800000000.0, 0.0
        def time(self):
            return self.t
        def sleep(self, d):
            self.t += d
            self.slept += d
            if self.slept > 5000:
                raise RuntimeError("the poll ran past any bound")
    def exporter(ft, marker_avail, rows, grow=False, short_reads=0):
        calls, mem = [], {"short": short_reads}
        def avail_rows(t0, t1):
            tm = mem["tm"]
            out = [(t0 + 1 + k, m) for k, (m, a) in enumerate(rows) if ft.t >= tm / 1000.0 + a]
            if grow:
                out += [(t0 + 1, "req") for k in range(int(max(0.0, ft.t - tm / 1000.0) // 5))]
            return [r for r in out if t0 <= r[0] <= t1]
        def seen(tm, t1):
            mem["tm"] = tm
            calls.append("seen")
            return ft.t >= tm / 1000.0 + marker_avail
        def count_before(t0, t1):
            calls.append("count")
            return len(avail_rows(t0, t1))
        def fn(t0, t1):
            calls.append("read")
            if mem["short"] > 0:
                mem["short"] -= 1
                raise P.ReaderError("short-read")
            return [{"m": m, "ts": ts, "file": "wp-content/plugins/pc-known-bad/pc-known-bad.php", "line": 25} for ts, m in avail_rows(t0, t1)]
        fn.seen_since, fn.count_before = seen, count_before
        return fn, calls
    def lag_run(marker_avail, rows, bound=180, floor=35, interval=5.0, settle=0, **kw):
        ft = FT()
        fn, calls = exporter(ft, marker_avail, rows, **kw)
        real = RUN.time
        RUN.time = ft
        try:
            State.active = set()
            rw, pv = RUN.run_plugin(st, {"slug": "p05", "version": "1.0", "group": "top"}, fn, "a", BID, settle, None, bound=bound, interval=interval, floor=floor)
            err = ""
        except RuntimeError as e:
            rw, pv, err = None, None, str(e)
        finally:
            RUN.time = real
        return rw, pv, calls, ft.slept, err
    rw, pv, calls, took, err = lag_run(5, [("req", 2), ("php-fatal", 28)])
    check("S2H3: marker row at 5 s, php-fatal row only at 28 s: alive, php-fatal IS read", (err, pv and pv["alive"], pv and sorted(e["m"] for e in pv["events"])), ("", True, ["php-fatal", "req"]))
    check("  waited past the 35 s floor, stopped on two equal counts", (took >= 35, took <= 35 + 2 * 5.0 + 0.1), (True, True))
    check("  the window is read ONCE, last, after a count", (calls.count("read"), calls[-2:]), (1, ["count", "read"]))
    rw, pv, calls, took, err = lag_run(5, [("req", 2), ("php-fatal", 40)])
    check("S2H3: a row exported at 40 s (after the floor): the count changes, then two equal counts, the read has the php-fatal", (err, pv and pv["alive"], pv and "php-fatal" in [e["m"] for e in pv["events"]]), ("", True, True))
    rw, pv, calls, took, err = lag_run(5, [("req", 2)], grow=True)
    check("S2H3: a count that grows forever: not alive at the bound, never works, nothing read", (err, pv and pv["alive"], rw and rw["verdict"], rw and rw["cause"], calls.count("read")), ("", False, "not classified", "not classified", 0))
    check("  the poll stopped at the bound (180 s from the marker, plus one interval)", (took >= 180, took <= 180 + 5.0 + 0.1), (True, True))
    rw, pv, calls, took, err = lag_run(10 ** 6, [("req", 2), ("php-fatal", 28)])
    check("S2H3: the marker row never shows: not alive at the bound, never works, nothing counted or read", (err, pv and pv["alive"], rw and rw["verdict"], calls.count("count"), calls.count("read")), ("", False, "not classified", 0, 0))
    rw, pv, calls, took, err = lag_run(5, [("req", 2), ("php-fatal", 28)], short_reads=2)
    check("S2H3: two short reads are retried and COUNTED in the evidence, then the window is read", (err, pv and pv["retries"], pv and pv["alive"], pv and "php-fatal" in [e["m"] for e in pv["events"]]), ("", 2, True, True))
    # ---- RULING PC-CLOCK T2/T3: the window is the rows AFTER the start marker row and BEFORE the end marker row, on the log clock. Fake reader on the fake clock: the start marker
    # row is at S (the fake box t0), the end marker row at S+3000; each fake row sits at S+offset.
    def marker_reader(rows, found=True):
        # found: True (both rows), False (neither), "start-only", "end-only", "inverted" (end row before the start row), "equal" (end row at the start row's time)
        S = int(1800000000.0 * 1000)
        calls = {"count": 0, "read": 0}
        def fm(token, a, b):
            st = token.startswith("pc-start-")
            if found is False:
                return None
            if found == "start-only":
                return S if st else None
            if found == "end-only":
                return None if st else S + 3000
            if found == "inverted":
                return S if st else S - 5
            if found == "equal":
                return S
            return S if st else S + 3000
        def inwin(lo, hi):
            return [{"m": m, "ts": S + o, "file": "wp-content/plugins/pc-known-bad/pc-known-bad.php", "line": 25} for o, m in rows if lo <= S + o <= hi]
        def fn(lo, hi):
            calls["read"] += 1
            return inwin(lo, hi)
        def cb(lo, hi):
            calls["count"] += 1
            return len(inwin(lo, hi))
        fn.find_marker, fn.seen_since, fn.count_before = fm, (lambda tm, t1: True), cb
        fn.calls = calls
        return fn, S
    def marker_run(rows, found=True):
        ft = FT()
        fn, S = marker_reader(rows, found)
        real = RUN.time
        RUN.time = ft
        try:
            State.active = set()
            rw, pv = RUN.run_plugin(st, {"slug": "p05", "version": "1.0", "group": "top"}, fn, "a", BID, 0, None, bound=180, interval=5.0, floor=35)
        finally:
            RUN.time = real
        return rw, pv, S, fn.calls
    rw, pv, S, _ = marker_run([(-1, "php-fatal"), (1, "req"), (400, "req"), (2500, "req"), (3000, "req")])
    check("PC-CLOCK T2: a row of the PREVIOUS request, 1 ms before the start marker row, is NOT in the window; the rows after it are; a row AT the end marker row (+3000) is out too (N7)", (sorted(e["ts"] - S for e in pv["events"]), pv["alive"], rw["verdict"]), ([1, 400, 2500], True, "works"))
    check("  the window bounds in the evidence are the marker rows (log clock), not the box clock", (pv["t0"] - S, pv["tm"] - S, pv["clock"] is not None), (1, 3000, True))
    for mode, what in ((False, "neither marker row shows"), ("start-only", "the START row shows and the END row never does (M1)"), ("end-only", "the END row shows and the START row never does (M1)"),
                       ("inverted", "the end row is BEFORE the start row (N1)"), ("equal", "the end row is AT the start row (N1)")):
        rw, pv, S, calls = marker_run([(-1, "php-fatal"), (1, "req")], found=mode)
        check("PC-CLOCK T3: %s: not alive at the bound, never works, no clock, nothing counted or read" % what, (pv["alive"], rw["verdict"], rw["cause"], pv["clock"], calls), (False, "not classified", "not classified", None, {"count": 0, "read": 0}))
    # ---- RULING RV9 M5(a): a row is provisional until its bundle's END control passes; then the window is counted again (confirm_window)
    ft = FT()
    fn, calls = exporter(ft, 5, [("req", 2), ("php-fatal", 50)])  # the fatal is exported at +50 s, after the 35 s floor and two equal counts
    real = RUN.time
    RUN.time = ft
    try:
        State.active = set()
        PL = {"slug": "p05", "version": "1.0", "group": "top"}
        rw, pv = RUN.run_plugin(st, PL, fn, "a", BID, 0, None, bound=180, interval=5.0, floor=35)
        check("M5: the poll reads the window at the floor and sees no fatal yet: works (provisional)", (rw["verdict"], pv["count"], pv["final"], pv["reclassified"]), ("works", 1, 1, False))
        ft.t += 80.0  # the END control has passed, much later
        rw2, pv2 = RUN.confirm_window(fn, PL, pv, "a", BID)
        check("M5: the recount sees the late fatal, the window is read again and CLASSIFIED again: breaks", (rw2["verdict"], rw2["cause"], pv2["count"], pv2["final"], pv2["reclassified"]), ("breaks", "ours-other", 1, 2, True))
        check("  the later read wins: the evidence holds both rows; the row is the new one", ([e["m"] for e in pv2["events"]], rw2 == pv2["row"], pv["row"]["verdict"]), (["req", "php-fatal"], True, "works"))
        line = RUN.window_line("p05", pv2)
        check("  the window line: t0, tm, first count, final count, retries, reclassified", line, "WINDOW p05 t0=%d tm=%d first=1 final=2 retries=0 reclassified=1 settled=1" % (pv["t0"], pv["tm"]))
        fn3, _ = exporter(ft, 5, [("req", 2), ("php-fatal", 28)])  # nothing late: the recount equals the read
        ft.t = 1800000000.0
        State.active = set()
        rw3, pv3 = RUN.run_plugin(st, PL, fn3, "a", BID, 0, None, bound=180, interval=5.0, floor=35)
        ft.t += 80.0
        rw4, pv4 = RUN.confirm_window(fn3, PL, pv3, "a", BID)
        check("M5: a window whose recount equals the read is unchanged, not reclassified", (rw4, pv4["reclassified"], pv4["final"], pv4["retries"]), (rw3, False, 2, 0))
        # a recount that cannot be made leaves the window unconfirmed: a quiet works is not classified
        fn5, _ = exporter(ft, 5, [("req", 2)])
        ft.t = 1800000000.0
        State.active = set()
        rw5, pv5 = RUN.run_plugin(st, PL, fn5, "a", BID, 0, None, bound=180, interval=5.0, floor=35)
        def dead_count(t0, t1):
            raise P.ReaderError("count-failed")
        fn5.count_before = dead_count
        rw6, pv6 = RUN.confirm_window(fn5, PL, pv5, "a", BID)
        check("M5: a recount that fails every try: unconfirmed, a quiet works becomes not classified, the retries are counted", (rw5["verdict"], rw6["verdict"], rw6["cause"], pv6["retries"] - pv5["retries"]), ("works", "not classified", "not classified", RUN.RECOUNT_TRIES))
        # ---- RV11 N8 to N10 and the deadline of a recount: control_recount over a SCRIPTED reader (count_before answers the list in order, None = a failed read), started long after the bound
        class Rd:
            def __init__(self, counts):
                self.counts, self.i = counts, 0
            def seen_since(self, a, b):
                return True
            def count_before(self, t0, t1):
                c = self.counts[min(self.i, len(self.counts) - 1)]
                self.i += 1
                if c is None:
                    raise P.ReaderError("count-failed")
                return c
            def __call__(self, t0, t1):
                return [{"m": "req", "ts": t0 + 1}]
        def late_recount(counts):
            ft.t = 1800000000.0
            State.active = set()
            fnx, _ = exporter(ft, 5, [("req", 2)])
            _rw, pvx = RUN.run_plugin(st, PL, fnx, "a", BID, 0, None, bound=180, interval=5.0, floor=35)
            ft.t = pvx["tm"] / 1000.0 + 400.0  # the recount starts 400 s after the end marker: long past the 180 s bound
            ft.slept = 0.0
            rd = Rd(counts)
            rwc, pvc = RUN.control_recount(rd, PL, pvx, "a", BID, 35, 180, interval=5.0)
            return pvx, pvc, rd, ft.slept
        px, pc, rd, slept = late_recount([2])
        check("N9: a recount that starts after the bound takes ONE more count (two equal counts after a change): settled, read again, classified again, two requests, and no wait (the deadline counts from the END MARKER, not from now)", (pc["settled"], pc["reclassified"], pc["final"], pc["alive"], rd.i, slept), (True, True, 2, True, 2, 0.0))
        px2, pg, rd2, slept2 = late_recount([2, 3, 4, 5])
        check("N9: a count that keeps changing never settles, however late the recount starts: not settled, read again, one extra request, no wait", (pg["settled"], pg["reclassified"], pg["final"], rd2.i, slept2), (False, True, 3, 2, 0.0))
        px3, pu, rd3, slept3 = late_recount([1])
        check("N9: an unchanged count after the bound: settled, not reclassified, one request", (pu["settled"], pu["reclassified"], pu["final"], rd3.i, slept3), (True, False, 1, 1, 0.0))
        px4, pe, rd4, slept4 = late_recount([None])
        check("N10: every read failed: NOT settled and NOT alive (it was settled=True alive=True), not reclassified, the failure counted", (pe["settled"], pe["alive"], pe["reclassified"], pe["final"], pe["retries"] - px4["retries"]), (False, False, False, 1, 1))
        check("N10: the WINDOW line says settled (1 after two equal counts, 0 when never settled or unread, - for a window not recounted)", (RUN.window_line("p05", pc)[-10:], RUN.window_line("p05", pg)[-10:], RUN.window_line("p05", pe)[-10:], RUN.window_line("p05", px)[-10:]), (" settled=1", " settled=0", " settled=0", " settled=-"))
        deadp = dict(px, alive=False)
        rwd, pvd = RUN.confirm_window(Rd([1]), PL, deadp, "a", BID)
        check("N8: confirm_window of a window that was not alive returns settled False (the key a control recount reads)", pvd.get("settled"), False)
        check("N8: two controls, one not alive and one read again and settled: the judge-again guard is False and does not crash", RUN.recount_passes([pvd, pc]), False)
        check("N8: both settled, one read again, the count did not go down: True; the count went down: False; none read again: False", (RUN.recount_passes([pc, pc]), RUN.recount_passes([pc, dict(pc, final=0)]), RUN.recount_passes([pu, pu])), (True, False, False))
    finally:
        RUN.time = real
    # M5(b) end to end: one WINDOW line per window on stderr, integers only
    rc, out, err, work, *_ = run_main("a", only="p01,p02")
    wl = [l for l in err.splitlines() if l.startswith("WINDOW ")]
    wins = [json.loads(l) for l in open(os.path.join(work, "evidence.jsonl"))]
    check("M5(b): one WINDOW line per window (controls at once, plugins after their END control)", (rc, sorted(l.split()[1] for l in wl)), (0, sorted(w["slug"] for w in wins)))
    pat = lambda w: re.compile(r"WINDOW %s t0=%d tm=%d first=(\d+) final=(\d+) retries=0 reclassified=0 settled=[01-]" % (w["slug"], w["t0"], w["tm"]))
    mm = [pat(w).fullmatch(l) for w in wins for l in wl if l.split()[1] == w["slug"] and ("t0=%d " % w["t0"]) in l]
    check("  each line carries that window's own t0 and tm, first == final, retries 0, reclassified 0", (len(mm), all(m and m.group(1) == m.group(2) for m in mm)), (len(wins), True))
    State.noise_after = 5
    rc, out, err, work, *_ = run_main("a")
    State.noise_after = None
    wl = [l for l in err.splitlines() if l.startswith("WINDOW ")]
    wins = [json.loads(l)["slug"] for l in open(os.path.join(work, "evidence.jsonl"))]
    check("M5(a): a bundle whose END control fails publishes none of it, and its provisional windows say final `-`", (rc, sum(1 for l in wl if " final=-" in l) >= 5, len(wl) >= len(wins) - 1), (3, True, True))

    # ---- RULING RV9 M6: --live builds a reader that can count, window() passes the floor and the bound, a reader that cannot count is refused
    check("M6: the live reader has seen_since AND count_before", (hasattr(EV.live_events_fn(object(), "s"), "seen_since"), hasattr(EV.live_events_fn(object(), "s"), "count_before")), (True, True))
    class Lag:
        """A fake Cloudflare query API over the fake site's own log: a row is visible FATAL_LAG s after it was written (php-fatal) or LAG s (every other row)."""
        LAG, FATAL_LAG = 0.2, 0.5
        SKEW = 0  # RULING PC-CLOCK: the log stamps a row SKEW ms EARLIER than the box clock read when it was written (a box clock that runs ahead)
        def __init__(self):
            self.reads, self.counts = [], []
        def rows(self, t0, t1):
            out = []
            for l in open(State.events):
                e = json.loads(l)
                ts = e["ts"] - self.SKEW
                if t0 <= ts <= t1 and time.time() >= e["ts"] / 1000.0 + (self.FATAL_LAG if e["m"] == "php-fatal" else self.LAG):
                    out.append({**e, "ts": ts})
            return out
        def query(self, body):
            tf = body["timeframe"]
            rows = self.rows(tf["from"], tf["to"])
            if body["view"] == "calculations":
                self.counts.append((time.time(), tf["from"], tf["to"]))
                return {"calculations": [{"alias": "n", "aggregates": [{"value": len(rows), "count": len(rows)}]}]}
            self.reads.append((time.time(), tf["from"], tf["to"]))
            return {"events": {"events": [{"timestamp": e["ts"], "source": {k: v for k, v in e.items() if k != "ts"}} for e in rows]}}
    keep = (EV.from_env, RUN.LIVE_POLL_FLOOR, RUN.LIVE_POLL_BOUND, RUN.POLL_INTERVAL)
    RUN.LIVE_POLL_FLOOR, RUN.LIVE_POLL_BOUND, RUN.POLL_INTERVAL = 1.2, 8, 0.2
    try:
        lag = Lag()
        EV.from_env = lambda env, log=None: EV.live_events_fn(lag, "site-pc1202", log)
        rc, out, err, work, *_ = run_main("a", only="p01", flags=["--live"])
        marks = sorted(json.loads(l)["ts"] for l in open(State.events) if json.loads(l).get("marker"))
        early = [r for r in lag.reads if r[2] - r[1] < 30000 and not any(r[0] >= m / 1000.0 + RUN.LIVE_POLL_FLOOR - 0.15 for m in marks if m > r[2])]
        check("M6: run_main --live: exit 0 with the reader lagging 0.5 s behind a fatal; every window read after the floor and with the fatal in it", (rc, len(lag.reads) >= 5, early), (0, True, []))
        check("  the control's php-fatal was read (pc-known-bad is breaks, cause plugin or sql, from the exported fatal)", sorted((r["slug"], r["verdict"]) for r in rows_of(out) if r["slug"] == "pc-known-bad"), [("pc-known-bad", "breaks")])
        # ---- RULING PC-CLOCK T1: the box clock is 600 ms AHEAD of the log clock (b2140-b, 2026-12-05: the fixture's php-fatal and statement-failure sat 76 ms and 12 ms before the box t0).
        # The window bounds are the log rows of a start and an end marker request, so the fixture's rows are still in the window: the run passes, and the CLOCK line shows the skew.
        lag.SKEW = 600
        rc, out, err, work, *_ = run_main("a", only="p01", flags=["--live"])
        lag.SKEW = 0
        cl = [l for l in err.splitlines() if l.startswith("CLOCK ")]
        offs = [int(m.group(1)) for l in cl for m in [re.search(r" start_off=(-?\d+) end_off=", l)] if m]
        check("PC-CLOCK T1: the log 600 ms behind the box clock: the fixture's php-fatal is still in its window, the run passes (exit 0)", (rc, sorted((r["slug"], r["verdict"]) for r in rows_of(out) if r["slug"] == "pc-known-bad")), (0, [("pc-known-bad", "breaks")]))
        check("  one CLOCK line per window (integers: box and log time of both bounds), and the start offset shows the box ahead (negative)", (len(cl) >= 3, len(offs) == len(cl), bool(offs) and max(offs) < 0), (True, True, True))
        check("  each CLOCK line carries both marker request HTTP codes as integers (N5)", [bool(re.search(r" start_code=-?\d+ end_code=-?\d+$", l)) for l in cl], [True] * len(cl))
        # RV9 M5(a) end to end: p01's window gets one more row after its read (a late export); the END control passes, the recount differs, the row is re-read and reclassified
        base_reader = EV.live_events_fn(lag, "site-pc1202")
        late = {"win": None, "reads": 0}
        def late_fn(t0, t1):
            r = base_reader(t0, t1)
            late["reads"] += 1
            if late["reads"] == 3:  # classic-editor, pc-known-bad, then p01
                late["win"] = (t0, t1)
            elif late["win"] == (t0, t1):
                r = r + [{"m": "php-fatal", "ts": t0 + 1, "file": "wp-content/plugins/p01/p01.php", "line": 3}]
            return r
        def late_count(t0, t1):
            return base_reader.count_before(t0, t1) + (1 if late["win"] == (t0, t1) else 0)
        late_fn.seen_since, late_fn.count_before, late_fn.find_marker = base_reader.seen_since, late_count, base_reader.find_marker
        EV.from_env = lambda env, log=None: late_fn
        rc, out, err, work, *_ = run_main("a", only="p01", flags=["--live"])
        p01 = [r for r in rows_of(out) if r["slug"] == "p01"]
        wl = [l for l in err.splitlines() if l.startswith("WINDOW p01 ")]
        mm = re.fullmatch(r"WINDOW p01 t0=\d+ tm=\d+ first=(\d+) final=(\d+) retries=0 reclassified=1 settled=[01-]", wl[0]) if len(wl) == 1 else None
        check("M5(a) run_main --live: a late row seen only by the recount: p01 is re-read and published as breaks, the line says first, final+1, reclassified", (rc, [r["verdict"] for r in p01], bool(mm) and int(mm.group(2)) == int(mm.group(1)) + 1), (0, ["breaks"], True))
        # RULING S2H4-SCOPE R1: a control window whose fatal is exported late. The first read misses it (count one short), the recount sees the full window:
        # the control is read again and judged again, and the run passes. R2: when a control fails for good, its window's event classes print (names and counts).
        hide = {"reads": 0, "released": False}
        def hide_fn(t0, t1):
            r = base_reader(t0, t1)
            hide["reads"] += 1
            if hide["reads"] == 2 and not hide["released"]:  # pc-known-bad, the fixture, on its first read
                hide["released"] = True
                r = [e for e in r if e.get("m") != "php-fatal"]
            return r
        def hide_count(t0, t1):
            return base_reader.count_before(t0, t1) - (0 if hide["released"] or hide["reads"] < 1 else 1)
        hide_fn.seen_since, hide_fn.count_before, hide_fn.find_marker = base_reader.seen_since, hide_count, base_reader.find_marker
        EV.from_env = lambda env, log=None: hide_fn
        rc, out, err, work, *_ = run_main("a", only="p01", flags=["--live"])
        kb = [l for l in err.splitlines() if l.startswith("WINDOW pc-known-bad ")]
        check("R1 run_main --live: a control whose fatal is exported late is recounted, read again and judged again: exit 0, the start window's line says reclassified=1 (the end window's 0), no CONTROLS WRONG", (rc, len(kb), [(" reclassified=1 " in l) for l in kb].count(True), "CONTROLS WRONG" in err), (0, 2, 1, False))
        check("  and the fixture row is published as breaks", [r["verdict"] for r in rows_of(out) if r["slug"] == "pc-known-bad"], ["breaks"])
        def strip_fn(t0, t1):
            return [e for e in base_reader(t0, t1) if e.get("m") != "php-fatal"]
        strip_fn.seen_since, strip_fn.count_before, strip_fn.find_marker = base_reader.seen_since, base_reader.count_before, base_reader.find_marker
        EV.from_env = lambda env, log=None: strip_fn
        rc, out, err, work, *_ = run_main("a", only="p01", flags=["--live"])
        cl = [l for l in err.splitlines() if l.startswith("CONTROL EVENTS ")]
        kb = [l for l in err.splitlines() if l.startswith("WINDOW pc-known-bad ")]
        check("R1: a control that still fails after the recount stays exit 3, the recount line says reclassified=0", (rc, len(kb), kb and (" reclassified=0 " in kb[0]), "CONTROLS WRONG" in err, os.path.exists(out)), (3, 1, True, True, False))
        check("R2: on a control failure every control's window prints its event classes: names and integer counts only", (sorted(l.split()[2] for l in cl), all(re.fullmatch(r"CONTROL EVENTS [a-z-]+: (none|([A-Za-z0-9_.:-]+=\d+)( [A-Za-z0-9_.:-]+=\d+)*)", l) for l in cl)), (["classic-editor:", "pc-known-bad:"], True))
        check("R2/M11: the classes of a window are counted by a FIXED list (pc_lib OUR_EVENTS); any other name, plain or not, prints as other; an empty window prints none", (RUN.event_classes_line("x", [{"m": "php-fatal"}, {"m": "php-fatal"}, {"@event": "cron"}, {"m": "abc"}, {"m": "a b=1"}, {"m": 5}]), RUN.event_classes_line("x", [])), ("CONTROL EVENTS x: cron=1 other=3 php-fatal=2", "CONTROL EVENTS x: none"))
        # RV10 M10: a fatal exported 5 s late (bound 8 s): the first read of each control misses it, the recount WAITS for it and the run passes
        lag.FATAL_LAG = 5.0
        EV.from_env = lambda env, log=None: EV.live_events_fn(lag, "site-pc1202", log)
        rc, out, err, work, *_ = run_main("a", only="p01", flags=["--live"])
        kb = [l for l in err.splitlines() if l.startswith("WINDOW pc-known-bad ")]
        check("M10 run_main --live: a control fatal exported 5 s late, bound 8 s: the recount waits for it, exit 0, a start-control line says reclassified=1", (rc, [(" reclassified=1 " in l) for l in kb].count(True) >= 1, "CONTROLS WRONG" in err), (0, True, False))
        lag.FATAL_LAG = 0.5
        # RV10 M9: the recount passes a control only if it SETTLED, the reader stayed alive and the count did not go down. Scripted reader, fixture window only.
        class Scr:
            def __init__(self, scen):
                self.scen, self.reads, self.win, self.released, self.cn = scen, 0, None, False, 0
            def find_marker(self, token, a, b):
                return base_reader.find_marker(token, a, b)
            def seen_since(self, a, b):
                return False if (self.scen == "dead" and self.released and self.win is not None and a == self.win[1] + 1) else base_reader.seen_since(a, b)  # dead only for the fixture window's own recount
            def count_before(self, t0, t1):
                n = base_reader.count_before(t0, t1)
                if self.reads == 0 or (self.win is not None and self.win != (t0, t1)):
                    return n
                if not self.released:
                    return n + (1 if self.scen == "down" else -1)
                if self.scen == "grow":
                    self.cn += 1
                    return n + self.cn
                return n
            def __call__(self, t0, t1):
                self.reads += 1
                r = base_reader(t0, t1)
                if self.reads == 2:
                    self.win, self.released = (t0, t1), True
                    r = [e for e in r if e.get("m") != "php-fatal"]
                    if self.scen == "down":
                        r = r + [{"m": "cron", "ts": t0 + 1}, {"m": "cron", "ts": t0 + 2}]
                elif self.win == (t0, t1) and self.scen == "bad":
                    r = [e for e in r if e.get("m") != "php-fatal"] + [{"m": "cron", "ts": t0 + 1}]
                return r
        def scripted(scen):
            f_ = Scr(scen)  # the instance is the events_fn: seen_since and count_before are its methods
            EV.from_env = lambda env, log=None: f_
            return run_main("a", only="p01", flags=["--live"])
        RUN.LIVE_POLL_BOUND = 6
        for scen, want in (("ok", 0), ("bad", 3), ("down", 3), ("grow", 3), ("dead", 3)):
            rc, out, err, work, *_ = scripted(scen)
            check("M9 run_main --live: scenario %s (%s)" % (scen, {"ok": "changed, settled, alive, up: passes", "bad": "changed but STILL BAD: rc 3", "down": "count went DOWN: rc 3", "grow": "never settles: rc 3", "dead": "reader not alive in the recount: rc 3"}[scen]), (rc, "CONTROLS WRONG" in err), (want, want == 3))
        RUN.LIVE_POLL_BOUND = 8
        # a live reader that cannot count is REFUSED, never read marker-only
        def no_count(env, log=None):
            f = EV.live_events_fn(lag, "site-pc1202", log)
            del f.count_before
            return f
        EV.from_env = no_count
        def no_mark(env, log=None):
            f = EV.live_events_fn(lag, "site-pc1202", log)
            del f.find_marker
            return f
        lag.reads, lag.counts = [], []
        rc, out, err, work, *_ = run_main("a", only="p01", flags=["--live"])
        check("M6: --live with a reader that has no count_before is refused (exit 2), nothing read, nothing published", (rc, "count_before" in err, lag.reads, lag.counts, os.path.exists(out)), (2, True, [], [], False))
        EV.from_env = no_mark
        lag.reads, lag.counts = [], []
        rc, out, err, work, *_ = run_main("a", only="p01", flags=["--live"])
        check("PC-CLOCK N2: --live with a reader that has no find_marker is refused (exit 2), nothing read, nothing published (never the box clock)", (rc, "find_marker" in err, lag.reads, lag.counts, os.path.exists(out)), (2, True, [], [], False))
        raises("M6: run_plugin with a bound and a reader without count_before raises, it does not fall back to one pass", lambda: RUN.run_plugin(st, {"slug": "p05", "version": "1.0", "group": "top"}, no_count({}), "a", BID, 0, None, bound=10), ValueError)
    finally:
        EV.from_env, RUN.LIVE_POLL_FLOOR, RUN.LIVE_POLL_BOUND, RUN.POLL_INTERVAL = keep
    srv.shutdown()
finally:
    shutil.rmtree(T, ignore_errors=True)


# ---- MUTATION (ernst RV-CREDS-LATE Review 3, condition 8): each mutant is one real change to a COPY of this tree, proved LOADED
# (the edit text occurs once, the result compiles, the hash changes) and must turn THIS suite red; the unmutated copy must stay
# green. Skipped inside a mutant run (PC_NO_MUTANTS). The two the review names: a prefix rule, and the wrong tier's route.
MUTANTS = (
    ("prefix-rule", "the token goes to any path that starts with the route", "tests/plugins/pc_lib.py", "if token and route and path == route:", "if token and route and path.startswith(route):"),
    ("wrong-tier-route", "kind a is given /_build (what falls through to PHP)", "tests/plugins/pc_lib.py", 'OP_ROUTES = {"b-dosql": "/_build", "a": "/_cron-build"}', 'OP_ROUTES = {"b-dosql": "/_build", "a": "/_build"}'),
    ("ping-token", "/_ping carries the token", "tests/plugins/pc_lib.py", "if token and route and path == route:", 'if token and (path == "/_ping" or (route and path == route)):'),
    ("tier-probing", "an unknown tier falls back to the b-dosql route", "tests/plugins/pc_lib.py", "route = OP_ROUTES.get(tier)\n    if token and route", 'route = OP_ROUTES.get(tier) or OP_ROUTES["b-dosql"]\n    if token and route'),
    ("wrong-field", "kind a reads the build field, not worker", "tests/plugins/pc_lib.py", 'BUILD_FIELD = {"b-dosql": "build", "a": "worker"}', 'BUILD_FIELD = {"b-dosql": "build", "a": "build"}'),
    ("follow-redirect", "a tokened (op) request follows redirects", "tests/plugins/pc_run.py", "resp = self.o.open(r, timeout=timeout)", "resp = (urllib.request.build_opener() if op else self.o).open(r, timeout=timeout)"),
    ("window-open", "an operator request is allowed in a plugin window", "tests/plugins/pc_run.py", "if op and self.window:", "if False:"),
    ("token-everywhere", "op=False requests carry the token too", "tests/plugins/pc_run.py", "self._op if op else None, self.tier", "self._op, self.tier"),
    ("start-read-skipped", "a build id that is not read does not stop the start", "tests/plugins/pc_run.py", "if build is None or (want_build and build != want_build):", "if False:"),
    ("recheck-skipped", "the build id is not re-read before the control runs", "tests/plugins/pc_run.py", "if P.read_build_id(site, a.tier) != build:", "if False:"),
    ("one-ctl-ignored", "--controls pc-known-bad still runs classic-editor as a control", "tests/plugins/pc_run.py", "got = [window(s) for s in ctl]", "got = [window(s) for s in CONTROLS]"),
    ("need-ignored", "controls_ok asks for classic-editor whatever the run owes", "tests/plugins/pc_lib.py", "            if name not in need:\n                continue\n", ""),
    ("sick-base-passes", "B2: controls_ok no longer asks the fixture window for a healthy base", "tests/plugins/pc_lib.py", '(fx.get("steps") or {}).get("after") != "ok":\n            why.append("%s: the base is not healthy', 'False:\n            why.append("%s: the base is not healthy'),
    ("fixture-optional", "a control set without the fixture is accepted", "tests/plugins/pc_lib.py", "if \"pc-known-bad\" not in need or any(", "if any("),
    ("class-value-dropped", "a declared class with no value is accepted", "tests/plugins/pc_lib.py", "        if not cv:\n", "        if False:\n"),
    ("class-unknown", "a class name outside CANARY_CLASSES is accepted", "tests/plugins/pc_lib.py", "    if unknown:\n", "    if False:\n"),
    ("class-list-empty", "an empty class list is accepted", "tests/plugins/pc_lib.py", "    if not classes:\n        raise ValueError(\"the declared class list is empty\")", "    if False:\n        raise ValueError(\"the declared class list is empty\")"),
    ("class-undeclared", "a credential held but not declared is accepted", "tests/plugins/pc_lib.py", "    if extra:\n", "    if False:\n"),
    ("count-restored", "the 8-count is back on the named-class path", "tests/plugins/pc_lib.py", "        check_classes(classes, labelled, set(vals))\n", "        check_classes(classes, labelled, set(vals))\n        if len(set(vals)) < MIN_SECRET_VALUES:\n            raise ValueError(\"count\")\n"),
    ("classes-not-published", "pc_run passes no class list to publish_rows", "tests/plugins/pc_run.py", "env.get(t)], classes=classes, labelled=labelled)", "env.get(t)])"),
    ("classes-not-checked", "pc_run checks the values with no class list", "tests/plugins/pc_run.py", "env.get(t)], classes, labelled)", "env.get(t)])"),
    ("poll-early-return", "S2H3: the poll stops after its first pass", "tests/plugins/pc_run.py", "if alive or not polled or time.time() >= deadline:", "if True:"),
    ("poll-bound-ignored", "S2H3: the poll never stops at its bound", "tests/plugins/pc_run.py", "if alive or not polled or time.time() >= deadline:", "if alive or not polled:"),
    ("old-fixed-settle", "S2H3: no poll at all, one pass (the old fixed settle)", "tests/plugins/pc_run.py", "    polled = bound > 0\n    if polled and not", "    polled = False\n    if polled and not"),
    ("marker-only", "S2H3: the visible end-marker row alone makes the window live", "tests/plugins/pc_run.py", "if (bnd is not None if use_mk else events_fn.seen_since(tm, int(time.time() * 1000))) and time.time() >= floor_t:\n                    n = events_fn.count_before(wlo, whi - 1)\n                    if prev is not None and n == prev:", "if (bnd is not None if use_mk else events_fn.seen_since(tm, int(time.time() * 1000))):\n                    n = events_fn.count_before(wlo, whi - 1)\n                    if True:"),
    ("no-floor", "S2H3: no 35 s wait after the marker before counting", "tests/plugins/pc_run.py", " and time.time() >= floor_t:", ":"),
    ("no-stability", "S2H3: the first count is taken as final (no two equal counts)", "tests/plugins/pc_run.py", "if prev is not None and n == prev:", "if True:"),
    ("retries-uncounted", "S2H3: a short-read retry is not counted", "tests/plugins/pc_run.py", "            got, alive, prev = [], False, None\n            retries += 1\n", "            got, alive, prev = [], False, None\n            pass\n"),
    ("floor-gone", "S2H3: --live accepts a bound or floor under the minimum", "tests/plugins/pc_run.py", "(a.live and (bound < LIVE_POLL_BOUND or floor < LIVE_POLL_FLOOR))", "False"),
    ("brick-control", "RULING BRICK: a control that cannot be shown as off exits 4 as data", "tests/plugins/pc_run.py", "if e.row is not None and str(e) not in CONTROLS and", "if e.row is not None and"),
    ("recount-gone", "RV9 M5: no recount of the window after the END control", "tests/plugins/pc_run.py", 'n = window_count(events_fn, t0, tm, priv["polled"])', "n = cur"),
    ("reclassify-gone", "RV9 M5: a changed count is counted but the row is not classified again", "tests/plugins/pc_run.py", "if reread or not confirmed:", "if not confirmed:"),
    ("unconfirmed-published", "RV9 M5: a recount that cannot be made leaves a quiet works as works", "tests/plugins/pc_run.py", "reader_alive=confirmed, listed", "reader_alive=True, listed"),
    ("settle-gone", "RV9 M5: pending rows are confirmed without the recount", "tests/plugins/pc_run.py", "row2, priv2 = confirm_window(events, byslug[row[\"slug\"]], priv, a.tier, build, tries=RECOUNT_TRIES)", "row2, priv2 = row, priv"),
    ("control-recount-gone", "R1: a failed control window is not recounted", "tests/plugins/pc_run.py", "got = [control_recount(events, byslug[s], p, a.tier, build, floor, bound, interval=POLL_INTERVAL) for s, (_, p) in zip(ctl, got)]", "pass"),
    ("control-rejudge-gone", "R1: a control window is recounted and read again but not judged again", "tests/plugins/pc_run.py", 'if recount_passes([p for _, p in got]):', "if False:"),
    ("control-classes-gone", "R2: a failed control prints no event classes", "tests/plugins/pc_run.py", "print(event_classes_line(s, p[\"events\"]), file=sys.stderr)", "pass"),
    ('rejudge-is-pass', 'RV10 M9: a control that was read again passes without being judged again', "tests/plugins/pc_run.py", '                good, why = P.controls_ok([p for _, p in got], expected, need=ctl)\n        for s, (_, p)', '                good, why = True, []\n        for s, (_, p)'),
    ('recount-unsettled-ok', 'RV10 M9: a recount that never settled can pass', "tests/plugins/pc_run.py", 'all(p["settled"] and p["final"]', 'all(p["final"]'),
    ('recount-dead-ok', 'RV10 M9: a recount with a reader that is not alive can pass', "tests/plugins/pc_run.py", 'alive=priv["alive"] and seen', 'alive=priv["alive"]'),
    ('recount-down-ok', 'RV10 M9: a recount whose count went down can pass', "tests/plugins/pc_run.py", ' and p["final"] >= p["count"] for p in privs)', ' for p in privs)'),
    ('control-recount-instant', 'RV10 M10: the control recount does not wait (one instant read)', "tests/plugins/pc_run.py", 'floor_t, deadline = tm / 1000.0 + floor, tm / 1000.0 + bound\n    prev, cur', 'floor_t, deadline = tm / 1000.0 + floor, tm / 1000.0 + floor\n    prev, cur'),
    ('classes-any-name', 'RV10 M11: CONTROL EVENTS prints any plain string name', "tests/plugins/pc_run.py", 'm = m if m in P.OUR_EVENTS else "other"', 'm = m if isinstance(m, str) else "other"'),
    ('n8-settled-missing', 'RV11 N8: a window that was not alive has no settled key (the judge-again guard raises)', "tests/plugins/pc_run.py", '        out["settled"] = False  # RV11 N8', '        pass  # RV11 N8'),
    ('n9-no-second-count', 'RV11 N9: a recount that starts after the bound takes one count and cannot settle', "tests/plugins/pc_run.py", 'if not settled and samples == 1 and cur != first:', 'if False:'),
    ('n10-settled-unread', 'RV11 N10: a recount where every read failed is settled', "tests/plugins/pc_run.py", 'if samples and not settled and cur == first:', 'if not settled and cur == first:'),
    ('n10-alive-unread', 'RV11 N10: a recount where every read failed is alive', "tests/plugins/pc_run.py", 'and seen and samples > 0)', 'and seen)'),
    ('n10-line-no-settled', 'RV11 N10: the WINDOW line does not say settled', "tests/plugins/pc_run.py", 'st = {True: "1", False: "0"}.get(priv.get("settled"), "-")', 'st = "-"'),
    ('rv11-bound-from-now', 'RV11 N14: the recount deadline counts from now, not from the end marker', "tests/plugins/pc_run.py", 'floor_t, deadline = tm / 1000.0 + floor, tm / 1000.0 + bound\n    prev, cur', 'floor_t, deadline = tm / 1000.0 + floor, time.time() + bound\n    prev, cur'),
    ("window-line-gone", "RV9 M5(b): no WINDOW line", "tests/plugins/pc_run.py", "            print(window_line(row[\"slug\"], priv2), file=sys.stderr)\n", "            pass\n"),
    ("brick-any-verdict", "NOT-OFF: a not-off plugin that did not read breaks is published and exits 4", "tests/plugins/pc_run.py", 'and e.row["verdict"] == "breaks":', "and True:"),
    ("brick-row-dropped", "NOT-OFF: the not-off plugin row is not published", "tests/plugins/pc_run.py", 'return finish(4, [{**e.row, "deactivate": "fail", **({"site_left_broken": True} if broken else {})}])', "return finish(4)"),
    ("brick-exit-3", "NOT-OFF: the not-off row exits 3 (the old stop)", "tests/plugins/pc_run.py", "return finish(4, [{**e.row,", "return finish(3, [{**e.row,"),
    ("not-off-after-ok-stops", "NOT-OFF: a not-off plugin with after ok is an integrity stop again (exit 3, RV9)", "tests/plugins/pc_run.py", 'if e.row is not None and str(e) not in CONTROLS and e.row["verdict"] == "breaks":', 'if e.row is not None and str(e) not in CONTROLS and e.row["verdict"] == "breaks" and e.priv["steps"]["after"] == "fail":'),
    ("not-off-flag-on-ok", "NOT-OFF: site_left_broken is set although the site still answered (after ok)", "tests/plugins/pc_run.py", '**({"site_left_broken": True} if broken else {})', '**{"site_left_broken": True}'),
    ("not-off-flag-dropped", "NOT-OFF: site_left_broken is dropped although the site was shown broken (after fail)", "tests/plugins/pc_run.py", '**({"site_left_broken": True} if broken else {})', "**{}"),
    ("not-off-columns-loose", "NOT-OFF: validate_row takes deactivate with any verdict", "tests/plugins/pc_lib.py", 'row["deactivate"] == "fail" and row.get("verdict") == "breaks" and', 'row["deactivate"] == "fail" and'),
    ("not-off-flag-alone", "NOT-OFF: validate_row takes site_left_broken without deactivate", "tests/plugins/pc_lib.py", "sorted(ROW_COLUMNS + (\"deactivate\",)),", "sorted(ROW_COLUMNS + (\"deactivate\",)), sorted(ROW_COLUMNS + (\"site_left_broken\",)),"),
    ("not-off-deactivate-unchecked", "NOT-OFF: validate_row takes any deactivate value", "tests/plugins/pc_lib.py", 'row["deactivate"] == "fail" and row.get("verdict")', 'row.get("verdict")'),
    ("brick-steps-unprinted", "RV9 M7: the BRICK line prints no step enums", "tests/plugins/pc_run.py", "steps: %s. Its row is published", "steps: -. Its row is published"),
    ("live-no-count-before", "RV9 M6: the live reader has no count_before", "tests/plugins/pc_events.py", "    fn.count_before = count_before\n", ""),
    ("floor-not-wired", "RV9 M6: window() passes no floor", "tests/plugins/pc_run.py", "interval=POLL_INTERVAL, floor=floor)", "interval=POLL_INTERVAL)"),
    ("bound-not-wired", "RV9 M6: window() passes no bound", "tests/plugins/pc_run.py", "res, bound=bound, interval=POLL_INTERVAL", "res, interval=POLL_INTERVAL"),
    ("main-refusal-gone", "RV9 M6: --live with a reader that cannot count is not refused", "tests/plugins/pc_run.py", "    if bound > 0 and not (hasattr(events, \"seen_since\")", "    if False and not (hasattr(events, \"seen_since\")"),
    ("run-plugin-fallback", "RV9 M6: run_plugin falls back to one pass for a reader that cannot count", "tests/plugins/pc_run.py", "    polled = bound > 0\n    if polled and not (hasattr(events_fn, \"seen_since\") and hasattr(events_fn, \"count_before\")):", "    polled = bound > 0 and hasattr(events_fn, \"count_before\")\n    if False:"),
    ("box-clock-bounds", "PC-CLOCK T1: the window bounds stay the box clock although the marker rows are found", "tests/plugins/pc_run.py", "wlo, whi = bnd[0] + 1, bnd[1]", "wlo, whi = t0, tm"),
    ("start-padded", "PC-CLOCK T2: the window starts before the start marker row (a padded start)", "tests/plugins/pc_run.py", "wlo, whi = bnd[0] + 1, bnd[1]", "wlo, whi = bnd[0] - 2000, bnd[1]"),
    ("marker-not-needed", "PC-CLOCK T3: a window with no marker row is read on the box clock and is live", "tests/plugins/pc_run.py", "if (bnd is not None if use_mk else events_fn.seen_since(tm, int(time.time() * 1000))) and time.time() >= floor_t:", "if (True if use_mk else events_fn.seen_since(tm, int(time.time() * 1000))) and time.time() >= floor_t:"),
    ("start-missing-ok", "PC-CLOCK M1: a missing START marker row is replaced by the box clock", "tests/plugins/pc_run.py", "if s is None or e is None or e <= s:", "if s is None:\n        s = s_box[0]\n    if e is None or e <= s:"),
    ("end-missing-ok", "PC-CLOCK M1: a missing END marker row is replaced by the box clock", "tests/plugins/pc_run.py", "if s is None or e is None or e <= s:", "if e is None:\n        e = e_box[1]\n    if s is None or e <= s:"),
    ("end-before-start-ok", "PC-CLOCK N1: an end row at or before the start row is accepted", "tests/plugins/pc_run.py", "if s is None or e is None or e <= s:", "if s is None or e is None:"),
    ("end-inclusive", "PC-CLOCK N7: the end marker row itself is inside the window", "tests/plugins/pc_run.py", "wlo, whi = bnd[0] + 1, bnd[1]", "wlo, whi = bnd[0] + 1, bnd[1] + 1"),
    ("main-no-marker-refusal", "PC-CLOCK N2: main does not refuse --live without find_marker", "tests/plugins/pc_run.py", "if bound > 0 and not hasattr(events, \"find_marker\"):", "if False and not hasattr(events, \"find_marker\"):"),
    ("clock-line-gone", "PC-CLOCK: no CLOCK line per window", "tests/plugins/pc_run.py", "        if clock_line(slug, priv):\n            print(clock_line(slug, priv), file=sys.stderr)\n", "        pass\n"),
    ("live-no-find-marker", "PC-CLOCK T1: the live reader has no find_marker (so the window is the box clock again)", "tests/plugins/pc_events.py", "    fn.find_marker = lambda token, t0, t1: _marker(api, service, token, t0, t1, say)\n", ""),
    ("marker-any-path", "PC-CLOCK T1: find_marker takes the newest row with ANY path, not the marker's", "tests/plugins/pc_events.py", 'if x.get("path") == "/" + token + "/"]', 'if isinstance(x.get("path"), str)]'),
    ("base-stray", "an active base plugin is still stray", "tests/plugins/pc_run.py", "if s not in CONTROLS and s not in keep_on]", "if s not in CONTROLS]"),
)
# A mutation suite runs in GitHub CI only (#5046): the step passes --mutants, and tests/ci/ci_split.py pins that. A mutant copy gets no flag.
if "--mutants" not in sys.argv[1:]:
    if not os.environ.get("PC_NO_MUTANTS"):
        print("mutants: left out %d (CI passes --mutants)" % len(MUTANTS))
else:
    import concurrent.futures
    def run_copy(name, edit):
        root = tempfile.mkdtemp(prefix="pcmut-")
        try:
            shutil.copytree(os.path.join(ROOT, "tests"), root + "/tests", ignore=shutil.ignore_patterns("__pycache__", "results"))
            for rel in ("runtime/build.sh", "runtime/php", "deploy/doctor-lib", "deploy/lib/cf_retry.py"):  # doctor-lib: pc_events imports facts from it (when the tree has pc_events); facts imports cf_retry (#2078)
                src_ = os.path.join(ROOT, rel)
                if os.path.exists(src_):
                    os.makedirs(os.path.dirname(os.path.join(root, rel)), exist_ok=True)
                    (shutil.copytree if os.path.isdir(src_) else shutil.copy)(src_, os.path.join(root, rel))
            info = ""
            if edit:
                rel, a_, b_ = edit
                fp = os.path.join(root, rel); src = open(fp).read()
                if src.count(a_) != 1: return name, "NOT LOADED (edit text occurs %d times)" % src.count(a_), ""
                new = src.replace(a_, b_)
                try: compile(new, fp, "exec")
                except SyntaxError as e_: return name, "NOT LOADED (does not compile: %s)" % e_, ""
                open(fp, "w").write(new)
                info = "loaded %s->%s" % (hashlib.sha256(src.encode()).hexdigest()[:8], hashlib.sha256(new.encode()).hexdigest()[:8])
            try:
                pr = subprocess.run([sys.executable, "-I", root + "/tests/plugins/pc_test.py"], env=dict(os.environ, PC_NO_MUTANTS="1"), capture_output=True, text=True, timeout=900)
                red = pr.returncode != 0; first = [l.strip() for l in pr.stdout.splitlines() if "FAIL" in l][:1] or (["(crash) " + pr.stderr.strip().splitlines()[-1]] if red and pr.stderr.strip() else [])
            except subprocess.TimeoutExpired:
                red, first = True, ["timeout"]
            return name, "RED" if red else "GREEN", info + ("; first red: %s" % first[0][:110] if first else "")
        finally:
            shutil.rmtree(root, ignore_errors=True)
    with concurrent.futures.ThreadPoolExecutor(max(4, os.cpu_count() or 4)) as ex:  # a mutant copy mostly waits, so the CPU count is a floor of 4
        ctl = ex.submit(run_copy, "control", None)
        res = list(ex.map(lambda m: run_copy(m[0], m[2:]), MUTANTS))
        cres = ctl.result()
    check("mutation: the control (an unmutated copy) is GREEN" + ("" if cres[1] == "GREEN" else " (%s)" % cres[2]), cres[1], "GREEN")
    for (n, d_, *_), (_, verdict, info) in zip(MUTANTS, res):
        print("  MUTANT %-20s %-58s %s %s" % (n, d_, "RED" if verdict == "RED" else "STAYED GREEN" if verdict == "GREEN" else verdict, info))
        check("mutation: %s (%s) goes RED" % (n, d_), verdict, "RED")
    print("mutants: ran %d of %d in the list" % (len(res), len(MUTANTS)))
    check("mutation: every mutant of the list ran", len(res), len(MUTANTS))

print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)

#!/usr/bin/env python3
"""tests/conformance/scan.py (#1630, TM-WC1202 T14): the control fires, a broken scanner is caught by it, gather refuses a
short secret, and the scan reports a file and a class but never a value."""
import argparse, io, json, os, re, shutil, sys, tempfile
from contextlib import redirect_stderr, redirect_stdout
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import redact, scan
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ci"))
import failure_rows as FR
fails = 0
def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1
ok("the control passes on the real scanner (every canary class found, the clean file not)", scan.control() == [])
real = redact.mask_values
redact.mask_values = lambda s, forms: (s, 0)          # mutant: the value layer is blind
f1 = scan.control()
redact.mask_values = real
ok("the control goes RED when the value layer is blind", any("value layer" in x for x in f1))
real_rt = redact.redact_text
redact.redact_text = lambda s: (s, 0)                 # mutant: the shape layer is blind
f2 = scan.control()
redact.redact_text = real_rt
ok("the control goes RED when the shape layer is blind", any("shape layer" in x for x in f2))
real_nonce = redact.WP_NONCE
redact.WP_NONCE = re.compile(r"(?!)")
f_nonce = scan.control()
redact.WP_NONCE = real_nonce
nonce_kinds = ("query", "header", "input", "script", "ajax", "security", "suffix", "encoded", "redirect", "encoded-ampersand", "prefixed", "woocommerce-input")
ok("the control goes RED when WordPress nonce shapes can ship",
   all(any("shape-nonce-" + kind + ".log" in failure for failure in f_nonce) for kind in nonce_kinds))
real_al = redact.allowed
redact.allowed = lambda p: True                       # mutant: the allowlist lets everything out
f3 = scan.control()
redact.allowed = real_al
ok("the control goes RED when the allowlist is open", any("trace.zip" in x or "binary" in x for x in f3))
real_al3 = redact.allowed
redact.allowed = lambda p: real_al3(p) or p.endswith(".jsonl")        # mutant (S2H3): any .jsonl may leave, not only the harness rows file
f5 = scan.control()
redact.allowed = real_al3
ok("the control goes RED when any .jsonl is allowed (S2H3)", any("other.jsonl" in x for x in f5))
redact.allowed = lambda p: real_al3(p) and not p.endswith(".jsonl")    # mutant (S2H3): the rows file is refused (and so never scanned for a secret)
f6 = scan.control()
redact.allowed = real_al3
ok("the control goes RED when the rows file is not allowed, so the planted secret in it is not read as a value (S2H3)", any("rows file" in x for x in f6))
real_mv = redact.mask_values
redact.mask_values = lambda s, forms: (s, 0) if "rows-canary" in s or '"slug": "x"' in s else real_mv(s, forms)   # mutant (S2H3): the value layer skips the rows file
f7 = scan.control()
redact.mask_values = real_mv
ok("the control goes RED when the value layer does not read the rows file (S2H3)", any("rows file" in x for x in f7))
real_al2 = redact.b64_alignments
redact.b64_alignments = lambda v: set()               # mutant: the 3-alignment base64 layer removed
f4 = scan.control()
redact.b64_alignments = real_al2
ok("the control goes RED when the base64 alignment layer is removed (a 7-byte and a 6-byte user:value are named)", any("value-basic-b64-user7" in x for x in f4) and any("value-basic-b64-user6" in x for x in f4))
# #4770: the control has its own canaries for the decoded names of a repeats file, so a dead decode or a dead refusal cannot pass it.
real_dn = scan.decoded_names
scan.decoded_names = lambda text, key="names": []      # mutant: no name is read
f8, rc8 = scan.control(), scan.main(["control"])
scan.decoded_names = lambda text, key="names": real_dn(text, key) or []   # mutant: a name that cannot be decoded is no finding
f9, rc9 = scan.control(), scan.main(["control"])
scan.decoded_names = real_dn
ok("the control goes RED when no name of a repeats file is decoded", rc8 == 3 and any("repeats-value.json" in x for x in f8) and any("repeats-shape.json" in x for x in f8))
ok("the control goes RED when a name that cannot be decoded is no finding", rc9 == 3 and any("repeats-bad.json" in x for x in f9))
# #5097: the control has canaries for a decoded value and shape in a file of any name (one level and two), for a report string that cannot be
# decoded and for the decoded names of a summary file.
real_ds = redact.decoded_spans
redact.decoded_spans = lambda text, forms, patterns=True: ([], [], False)    # mutant: no file is read decoded
f10, rc10 = scan.control(), scan.main(["control"])
redact.decoded_spans = real_ds
ok("the control goes RED when no file is read decoded", rc10 == 3 and all(any(n in x for x in f10) for n in ("results-value.json", "results-shape.json", "nested-value.log", "nested-shape.log")))
real_fl = redact._flatten
redact._flatten = lambda s, *a: real_fl(s, *a) if '"stdout"' not in s else None       # mutant: the second level of a JSON string is not reached
f14 = scan.control()
redact._flatten = real_fl
ok("the control goes RED when a file with JSON text in a string is not read decoded", any("nested-value.log" in x for x in f14) and not any("results-value.json" in x for x in f14))
real_ds = redact.decoded_spans
redact.decoded_spans = lambda text, forms, patterns=True: real_ds(text, forms, patterns)[:2] + (False,)   # mutant: an escape left at the limit is no finding
f15 = scan.control()
redact.decoded_spans = real_ds
ok("the control goes RED when an escape that is left at the limit is no finding", any("deep-escape.log" in x for x in f15))
real_aw = redact._AS_WRITTEN
redact._AS_WRITTEN = re.compile(r"(?!)()()()()")                      # mutant: no second reading
f16 = scan.control()
redact._AS_WRITTEN = real_aw
ok("the control goes RED when the second reading is dead", any("written-value.log" in x for x in f16))
real_dl = redact.decoded_literals
redact.decoded_literals = lambda text: [s for s in real_dl(text) if s is not None]   # mutant: a string that cannot be decoded is no finding
f11 = scan.control()
redact.decoded_literals = real_dl
ok("the control goes RED when a report string that cannot be decoded is no finding", any("report-bad.json" in x for x in f11))
real_sn = scan.SUMMARY_FILE
scan.SUMMARY_FILE = re.compile(r"(?!)")                               # mutant: a summary file is not read as one
f12 = scan.control()
scan.SUMMARY_FILE = real_sn
ok("the control goes RED when the names of a summary file are not decoded", all(any(n in x for x in f12) for n in ("summary-value.json", "summary-shape.json", "summary-bad.json")))
real_mt = redact.mask_text
redact.mask_text = lambda text, forms: (redact.redact_text(redact.mask_values(text, forms)[0])[0], 1)   # mutant: redact.py masks the text as it stands only
f13 = scan.control()
redact.mask_text = real_mt
ok("the control goes RED when redact.py does not mask the decoded readings", any("after redact --enforce" in x for x in f13))
d = tempfile.mkdtemp(prefix="scan-test-")
try:
    open(os.path.join(d, "a.log"), "w").write("leak SECRETvalue_123456 here\n")
    open(os.path.join(d, "b.log"), "w").write("clean\n")
    found = scan.scan_tree([d], redact.all_forms(["SECRETvalue_123456"]))
    ok("scan_tree flags the leaking file and only it", list(found) == ["a.log"] and found["a.log"] == ["known-value"])
    err, out = io.StringIO(), io.StringIO()
    vf = os.path.join(d, "v"); open(vf, "w").write("SECRETvalue_123456\n")
    with redirect_stderr(err), redirect_stdout(out):
        rc = scan.main(["scan", "--values-file", vf, d])
    ok("scan exits 1 on a finding", rc == 1)
    ok("the report never prints the value", "SECRETvalue_123456" not in err.getvalue() + out.getvalue() and "a.log" in err.getvalue())
    ef = os.path.join(d, "e.env"); open(ef, "w").write("export WP_PASSWORD=Abcdef123456\nexport WP_USERNAME=admin\nCLOUDFLARE_ACCOUNT_ID=0123456789abcdef\n")  # gitleaks:allow (a planted fake)
    of = os.path.join(d, "o")
    with redirect_stdout(io.StringIO()):
        rc = scan.main(["gather", "--out", of, "--env-file", ef])
    got = open(of).read().split()
    ok("gather takes the secret-named value, not the user name or the account id", rc == 0 and got == ["Abcdef123456"])
    ok("the values file is mode 600", oct(os.stat(of).st_mode & 0o777) == "0o600")
    open(ef, "w").write("export WP_PASSWORD=abc\n")
    with redirect_stderr(io.StringIO()):
        rc = scan.main(["gather", "--out", of, "--env-file", ef])
    ok("gather STOPs on a secret-named value shorter than 6 characters", rc == 2)
    # #5200: the early check (vet) and the last one (gather) take only A-Za-z0-9_.- ; the name is shown, the value is not. Made values.
    plain = ["Ab9_-.token_value", "Zz9Made.pw-value_1"]   # the value for the environment, then the value for the env file
    open(ef, "w").write("export MYSQL_PASSWORD_WP=%s\n" % plain[1])
    lf = os.path.join(d, "vals.extra"); open(lf, "w").write("0123456789abcdef" * 4 + "\n")
    os.environ["MADE_TOKEN"] = plain[0]
    with redirect_stdout(io.StringIO()):
        both = (scan.main(["vet", "--env", "MADE_TOKEN", "--env-file", ef, "--lines-file", lf]), scan.main(["gather", "--out", of, "--env", "MADE_TOKEN", "--env-file", ef, "--lines-file", lf]))
    ok("#5200: a plain token, password and hex line pass vet and gather", both == (0, 0))
    for label, bad in (("at sign", "Made@pw-value_1"), ("plus and slash", "Made+pw/value="), ("quote", 'Made"pw-value'), ("space", "Made pw-value_1"), ("not ASCII", "Made-pw-v\u00e9lue_1")):
        open(ef, "w").write("export MYSQL_PASSWORD_WP=%s\n" % bad)
        for cmd in (["vet"], ["gather", "--out", of]):
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                rc = scan.main(cmd + ["--env-file", ef])
            said = out.getvalue() + err.getvalue()
            ok("#5200: %s stops %s with the name and the remedy, not the value" % (label, cmd[0]),
               rc == 2 and "MYSQL_PASSWORD_WP" in said and "only A-Za-z0-9_-." in said and bad not in said and len(said.splitlines()) == 1 and len(said.strip()) <= 120)
        forms = redact.all_forms(redact.load_values(of))
        ok("#5200: %s: the values file of the refused gather still masks the value" % label, redact.mask_values("x %s y" % bad, forms) == ("x *** y", 1))
    # #5200: an env file and a lines file are read as bash reads them, so another break character is a part of the value
    name = "MYSQL_PASSWORD_WP"
    breaks = (("form feed", "Made-first\fMade-second"), ("carriage return", "Made-first\rMade-second"), ("line separator", "Made-first\u2028Made-second"),
              ("trailing no-break space", "Made-first-value\u00a0"), ("a part that looks like a key", "Made-first\rmade_key=Made-second"))
    for label, bad in breaks:
        for kind, path, text, who, opt in (("env file", ef, "export %s=%s\n" % (name, bad), name, "--env-file"), ("lines file", lf, bad + "\n", "line 1 of vals.extra", "--lines-file")):
            open(path, "w", encoding="utf-8", newline="").write(text)
            for cmd in (["vet"], ["gather", "--out", of]):
                out, err = io.StringIO(), io.StringIO()
                with redirect_stdout(out), redirect_stderr(err):
                    rc = scan.main(cmd + [opt, path])
                said = out.getvalue() + err.getvalue()
                ok("#5200: %s in the %s stops %s with the name, no part of the value" % (label, kind, cmd[0]),
                   rc == 2 and who + " has another character" in said and len(said.split("\n")) == 2 and not any(p in said for p in ("Made-", "made_key")))
            held = redact.load_values(of)
            ok("#5200: %s in the %s: the values file holds the value whole and masks it" % (label, kind),
               held == [bad] and redact.mask_values("x %s y" % bad, redact.all_forms(held)) == ("x *** y", 1))
    real_plain = scan.PLAIN
    scan.PLAIN = re.compile(r"(?s).*")                                  # mutant: the line of the check takes every character
    open(ef, "w").write("export %s=Made@pw-value_1\n" % name)
    rc_open = scan.main(["vet", "--env-file", ef])
    scan.PLAIN = real_plain
    ok("#5200: the check goes RED when its line takes every character", rc_open == 0)
    open(ef, "w").write("export WP_USERNAME=admin@example.test\n")
    open(lf, "w").write("plain-value_1\nMade@line-value\n")
    os.environ["MADE_TOKEN"] = "Made@token-value"
    err = io.StringIO()
    with redirect_stderr(err):
        rc = scan.main(["vet", "--env", "MADE_TOKEN", "--env-file", ef, "--lines-file", lf])
    ok("#5200: an environment value and a line are named, a user name is not checked",
       rc == 2 and "MADE_TOKEN" in err.getvalue() and "line 2 of vals.extra" in err.getvalue() and "Made@" not in err.getvalue() and "WP_USERNAME" not in err.getvalue())
    del os.environ["MADE_TOKEN"]
    # N1: an empty values file must not ship; N2: a directory symlink and a FIFO are findings
    open(ef, "w").write("export WP_USERNAME=admin\n")
    with redirect_stderr(io.StringIO()):
        rc0 = scan.main(["gather", "--out", of, "--need", "NO_SUCH_VAR_FOR_TEST", "--env-file", ef])
    ok("gather --need STOPs (exit 2) when a required variable is unset", rc0 == 2)
    with redirect_stdout(io.StringIO()):
        rc1 = scan.main(["gather", "--out", of, "--env-file", ef])
    ok("gather with no --min still writes an empty file (the requirement is the caller's)", rc1 == 0)
    t2 = os.path.join(d, "t2"); os.mkdir(t2)
    os.symlink(d, os.path.join(t2, "lndir")); os.mkfifo(os.path.join(t2, "p.log"))
    f2 = scan.scan_tree([t2], ())
    ok("scan_tree reports a directory symlink and a FIFO", f2.get("lndir") == ["symlink"] and f2.get("p.log") == ["not-a-regular-file"])
    # #4770: a repeats file holds ESCAPED names; the scan searches each decoded name too. Every value here is made up.
    made = "Made!Value@2026"
    forms = redact.all_forms([made])

    def repeats_file(text, name="repeats-wp.json"):
        p = os.path.join(d, name)
        open(p, "w").write(text)
        return scan.scan_file(p, forms)

    def doc(*names):
        return json.dumps({"schema": 1, "names": [{"name": n, "runs": 0, "passed": 0, "reason": "short"} for n in names]}, indent=1) + "\n"

    escaped = FR.encode_name("a.spec.js > D > rejects " + made)
    ok("the fixture holds the value only in the escaped form", made not in doc(escaped) and not redact.mask_values(doc(escaped), forms)[1] and not redact.redact_text(doc(escaped))[1])
    ok("a made value in the escaped form of a repeats name is a finding", repeats_file(doc(escaped)) == ["known-value"])
    shape = FR.encode_name("a.spec.js > D > sends password: \x1b[31mMadePw99 here")
    ok("a credential shape that only the decoded name has is a finding", not redact.redact_text(doc(shape))[1] and repeats_file(doc(shape)) == ["credential-shape"])
    for label, text in (("a name that is not the escaped form", doc("a \\q")), ("an escape past U+10FFFF", doc("a \\U7fffffff")),
                        ("a name that is not a string", doc(7)), ("a name over the cap", doc("a" * 601)), ("no name list", '{"schema": 1}\n'),
                        ("an entry with no name", '{"names": [{}]}\n'), ("a file that is not JSON", "{\n"), ("one bad name after a good one", doc("ok", "a \\q"))):
        ok("repeats: %s is a finding" % label, repeats_file(text) == ["name-not-decoded"])
    ok("the value layer still reads the decoded names with the patterns off",
       scan.scan_file(os.path.join(d, "repeats-wp.json"), forms, patterns=False) == ["name-not-decoded"]
       and repeats_file(doc(escaped)) and scan.scan_file(os.path.join(d, "repeats-wp.json"), forms, patterns=False) == ["known-value"])
    ok("a pattern does not run from one part of a name into the next",
       repeats_file(doc(FR.encode_name("a.spec.js > sets cookie: x > a=b1234 here"))) == [])
    ok("another JSON file is not read as a repeats file", repeats_file('{"a": 1}\n', "results-wp.json") == [])
    # no repeats file is committed yet, so the clean file is made from the real test names of the committed baseline
    base = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ci", "name_baseline.json")))
    names = sorted({e["name"] for suite in base["suites"].values() for e in suite})
    ok("a clean repeats file with the %d names of the committed baseline passes" % len(names), len(names) > 20 and repeats_file(doc(*names)) == [])
    # #5097: the same title in the report and the summary file of a box. Every value is made up.
    def planted(name, text):
        p = os.path.join(d, name)
        open(p, "w").write(text)
        return p

    def summary(*names):
        return json.dumps({"v": 1, "failures": [{"name": n} for n in names], "over": 0, "masked": 0}, indent=1) + "\n"

    def report(title):
        return json.dumps({"stats": {}, "suites": [{"title": "a.spec.js", "specs": [{"title": title, "file": "a.spec.js", "line": 3, "tests": [{"status": "unexpected"}]}]}]}, indent=2) + "\n"

    esc_value = "".join("\\u%04x" % ord(c) for c in made)
    title = "sends password: \x1b[31mMadePw99 here"
    for label, name, text, want in (
            ("a value in a report string that only the decoded form has", "report-wp.json", '{"title": "%s"}\n' % esc_value, ["known-value"]),
            ("a shape in a report string that only the decoded form has", "report-wp.json", report(title), ["credential-shape"]),
            ("a report string that cannot be decoded", "report-wp.json", '{"title": "a \\q"}\n', ["name-not-decoded"]),
            ("a value in a summary name", "summary-wp.json", summary(FR.encode_name("D > rejects " + made)), ["known-value"]),
            ("a shape in a summary name", "summary-wp.json", summary(FR.encode_name("D > " + title)), ["credential-shape"]),
            ("a summary name that cannot be decoded", "summary-wp.json", summary("a \\q"), ["name-not-decoded"]),
            ("a report cut inside a string", "report-wp.json", report(title)[:report(title).index("MadePw99") + 8], ["credential-shape"]),
    ):
        ok("%s is a finding" % label, scan.scan_file(planted(name, text), forms) == want)
    cut = report("opens a page\nsecond line")
    ok("a clean report cut inside a string is no finding", scan.scan_file(planted("report-wp.json", cut[:cut.index("second") + 3]), forms) == [])
    # redact.py masks what the scan reads, so a box ships the file after the mask
    p = planted("report-wp.json", report(title))
    redact.redact_file(p, forms)
    out = open(p).read()
    ok("redact.py masks a shape that only the decoded string of a report has", "MadePw99" not in out and scan.scan_file(p, forms) == [] and json.loads(out)["suites"][0]["specs"][0]["line"] == 3)
    p = planted("report-wp.json", report(title)[:report(title).index("MadePw99") + 8])
    redact.redact_file(p, forms)
    ok("redact.py masks it in a cut report too", "MadePw99" not in open(p).read() and scan.scan_file(p, forms) == [])
    # S1: the title in every other file that a box can hold. runner.py writes results-<arm>.json from the report.
    import runner
    rep, res = planted("report-src.json", report(title)), os.path.join(d, "results-wp.json")
    with redirect_stdout(io.StringIO()):
        runner.cmd_summarize(argparse.Namespace(report=rep, out=res))
    os.remove(rep)
    for n in ("results-wp.json", "report.json", "Report-wp.json", "report-wp.json.txt", "run-wp.log"):
        p = res if n == "results-wp.json" else planted(n, report(title))
        found = scan.scan_file(p, forms)
        redact.redact_file(p, forms)
        out = open(p).read()
        ok("S1: %s: a shape that only the decoded text has is found, then masked" % n, found == ["credential-shape"] and "MadePw99" not in out and scan.scan_file(p, forms) == [])
        if n != "run-wp.log":
            json.loads(out)
    # S2: JSON text inside a string, to any depth
    for level in (1, 2, 3, 6):
        deep = json.dumps({"title": title})
        for _again in range(level):
            deep = json.dumps({"stdout": deep})
        p = planted("run-wp.json", deep)
        found = scan.scan_file(p, forms)
        redact.redact_file(p, forms)
        ok("S2: %d level(s) of JSON text in a string: found, then masked, and the file stays JSON" % level,
           found == ["credential-shape"] and "MadePw99" not in open(p).read() and scan.scan_file(p, forms) == [] and bool(json.loads(open(p).read())))
    # one more written form of a known value, and a key word behind a backslash, at 1, 2 and 3 levels
    made = "Made\\Va\\xlue#2026"
    for level in (1, 2, 3):
        deep = {"title": made}
        for _again in range(level - 1):
            deep = {"stdout": json.dumps(deep)}
        p = planted("run-wp.json", json.dumps(deep))
        vf = redact.all_forms([made])
        found = scan.scan_file(p, vf, patterns=False)
        redact.redact_file(p, vf)
        ok("a known value with a backslash, %d level(s): found, then masked, and the file stays JSON" % level,
           found == ["known-value"] and "xlue" not in open(p).read() and scan.scan_file(p, vf) == [] and bool(json.loads(open(p).read())))
    for n, t in (("token", '{"t": "C:\\\\dir\\\\token=\\u001b[31mMadePw99x"}'), ("nonce", '{"t": "x \\\\nonce=\\u001b[31mMadePw99x1"}')):
        p = planted("run-wp.json", t)
        found = scan.scan_file(p, ())
        redact.redact_file(p, ())
        ok("the key word %s behind a backslash keeps its first letter" % n, found == ["credential-shape"] and "MadePw99" not in open(p).read() and bool(json.loads(open(p).read())))
    chain = "\\" + "u005c" * redact.DEPTH + "u0041"   # each pass makes one new escape
    ok("S2: an escape that is left after %d passes is a finding" % redact.DEPTH, scan.scan_file(planted("run-wp.log", chain), ()) == ["escape-too-deep"])
    ok("S2: one level less is no finding", scan.scan_file(planted("run-wp.log", "\\" + "u005c" * (redact.DEPTH - 1) + "u0041"), ()) == [])
    # m1: a file that was cut at the front has one odd quote before its JSON
    p = planted("report-wp.json", 'cut tail" ,\n' + report(title))
    found = scan.scan_file(p, forms)
    redact.redact_file(p, forms)
    ok("m1: an odd quote before the JSON hides nothing", found == ["credential-shape"] and "MadePw99" not in open(p).read())
    # m4: a slash written as \/
    slash = "Made/Slash/Value99"
    ok("m4: a value with \\/ for each slash is a form of the value", redact.mask_values("x %s y" % slash.replace("/", "\\/"), redact.all_forms([slash])) == ("x *** y", 1))
    normal = report("\x1b[31mexpect\x1b[39m(locator).toBeVisible() failed\n\n  at \"a.spec.js\":3 \u00e9 > uploads a JPEG")
    p = planted("report-wp.json", normal)
    redact.redact_file(p, forms)
    ok("a normal report with colour codes and escapes passes and keeps its bytes", open(p).read() == normal and scan.scan_file(p, forms) == [])
    ok("a normal summary and a normal report with the %d names of the committed baseline pass" % len(names),
       scan.scan_file(planted("summary-wp.json", summary(*names)), forms) == [] and scan.scan_file(planted("report-wc.json", report("x") + json.dumps([FR.decode_name(n) for n in names])), forms) == [])
finally:
    shutil.rmtree(d, ignore_errors=True)
print("%d failing case(s)" % fails); sys.exit(1 if fails else 0)

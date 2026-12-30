#!/usr/bin/env python3
"""tests/conformance/scan.py (#1630, TM-WC1202 T14): the control fires, a broken scanner is caught by it, gather refuses a
short secret, and the scan reports a file and a class but never a value."""
import io, json, os, re, shutil, sys, tempfile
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
scan.decoded_names = lambda text: []                  # mutant: no name is read
f8, rc8 = scan.control(), scan.main(["control"])
scan.decoded_names = lambda text: real_dn(text) or []   # mutant: a name that cannot be decoded is no finding
f9, rc9 = scan.control(), scan.main(["control"])
scan.decoded_names = real_dn
ok("the control goes RED when no name of a repeats file is decoded", rc8 == 3 and any("repeats-value.json" in x for x in f8) and any("repeats-shape.json" in x for x in f8))
ok("the control goes RED when a name that cannot be decoded is no finding", rc9 == 3 and any("repeats-bad.json" in x for x in f9))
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
    ok("another JSON file is not read as a repeats file", repeats_file('{"a": 1}\n', "summary-wp.json") == [])
    # no repeats file is committed yet, so the clean file is made from the real test names of the committed baseline
    base = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ci", "name_baseline.json")))
    names = sorted({e["name"] for suite in base["suites"].values() for e in suite})
    ok("a clean repeats file with the %d names of the committed baseline passes" % len(names), len(names) > 20 and repeats_file(doc(*names)) == [])
finally:
    shutil.rmtree(d, ignore_errors=True)
print("%d failing case(s)" % fails); sys.exit(1 if fails else 0)

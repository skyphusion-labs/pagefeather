#!/usr/bin/env python3
"""tests/conformance/redact.py (#1291, #1573): URL userinfo, Authorization values and WordPress auth cookies are redacted,
a clean text is unchanged, and the scanner of docs/engineering/conformance.md goes red on a leaked cookie and green on the redacted text."""
import os, re, sys
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import redact
fails = 0
def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1
SCAN = re.compile(r"://[^/ :@]+:[^@ /*]+@|[Aa]uthorization[\"']?[ \t]*[:=][ \t]*[\"']?[ \t]*(Basic|Bearer)[ \t]+[A-Za-z0-9+/=._~-]{4,}|wordpress_[a-z_]*[0-9a-f]{16,}=[^*;\s\"'<>,]|wp-settings(-time)?-[0-9]+=[^*;\s\"'<>,]|(?i:cookie)[\"']?[ \t]*[:=][\"']?[^\"'\r\n]*?[A-Za-z0-9_.%-]+=[^*;\s\"'<>,]")
dirty = ('cookie: wordpress_test_cookie=WP%20Cookie%20check; wordpress_logged_in_27e2304b6d8f4e1f9d0a1b2c3d4e5f60=admin%7C1796041994%7CTOKENxyz%7Chmacabc123; wp-settings-1=libraryContent%3Dbrowse; wp-settings-time-1=1796041994\n'
         '"set-cookie":"wordpress_sec_27e2304b6d8f4e1f9d0a1b2c3d4e5f60=admin%7C1%7Ctok%7Chm; path=/wp-admin"\n'
         'Authorization: Basic dXNlcjpwYXNz  https://admin:hunter2@host/x\n')
out, n = redact.redact_text(dirty)
ok("the scanner is RED on the leaked text (a leaked cookie is found)", bool(SCAN.search(dirty)))
ok("redact reports matches", n >= 5)
ok("the scanner is GREEN on the redacted text", not SCAN.search(out))
ok("no cookie secret survives", not any(x in out for x in ("TOKENxyz", "hmacabc123", "27e2304b6d8f4e1f9d0a1b2c3d4e5f60=admin", "libraryContent", "dXNlcjpwYXNz", "hunter2")))
ok("the cookie NAMES stay (the shape is still readable)", "wordpress_logged_in_27e2304b6d8f4e1f9d0a1b2c3d4e5f60=***" in out)
clean = "GET /wp-json/ 200 in 123 ms; the test title says Cookie check passes; wordpress_logged_in is a name"
ok("a clean text is unchanged", redact.redact_text(clean) == (clean, 0))
cook = "\n".join(l for l in dirty.splitlines() if "ookie" in l)
c1, _ = redact.redact_text(cook); c2, m = redact.redact_text(c1)
ok("redacting a cookie line twice changes nothing more", c2 == c1 and m == 0)
for label, text, expected in (
    ("encoded question mark", "redirect_to=%2Fwp-admin%2F%3F_wpnonce%3Daabbccddee",
     "redirect_to=%2Fwp-admin%2F%3F_wpnonce%3D***"),
    ("encoded ampersand", "r=a%26_wpnonce%3Daabbccddee%26next%3D1",
     "r=a%26_wpnonce%3D***%26next%3D1"),
    ("encoded byte in a query value", "_wpnonce=aabb%63cddee99&next=1",
     "_wpnonce=***&next=1"),
    ("escaped plus and equals in a plugin nonce", "security=aaaa%2Bbbbb%3D%26next%3D1",
     "security=***%26next%3D1"),
):
    ok("nonce: " + label, redact.redact_text(text) == (expected, 1))
    ok("nonce: " + label + " is idempotent", redact.redact_text(expected) == (expected, 0))
for name in ('ajax_nonce', 'wc_ajax_nonce', 'my_plugin_nonce', 'closedpostboxesnonce', '_ajax_nonce-add-meta'):
    value = f'{name}=aabbccddee'
    ok("nonce: masks the named field " + name, redact.redact_text(value) == (f'{name}=***', 1))
for name in ('nonce', 'security', 'woocommerce-cart-nonce'):
    value = f'<input name="{name}" value="aabbccddee">'
    ok("nonce: masks the input " + name, redact.redact_text(value) == (f'<input name="{name}" value="***">', 1))
# ---- #1630 / TM-WC1202 T14: the config-echo shape, mask by value in four encodings, the allowlist ----
import base64, json, tempfile, urllib.parse, shutil
echo = ("{ user: 'admin', password: 'DUMMYsitePW12345', \"password\":\"DUMMYsitePW12345\", admin_password=DUMMYsitePW12345, "
        "spike_token: 'DUMMYtok98765' }\nGET /wc/v3/orders?consumer_key=ck_DUMMYkey123&consumer_secret=cs_DUMMYsec123\n"  # gitleaks:allow (a planted fake)
        "{\"body\":\"{\\\"password\\\":\\\"DUMMYsitePW12345\\\"}\"}\n")
eo, en = redact.redact_text(echo)
ok("the password config-echo shape and its quoted-key, = and query variants are masked", en >= 7 and "DUMMY" not in eo)
ok("the key names stay", "password: '***'" in eo and "consumer_key=***" in eo)
ok("a second pass changes nothing (the shape is idempotent)", redact.redact_text(eo) == (eo, 0))
ok("URL userinfo redaction is idempotent", redact.redact_text("https://admin:***@h/x") == ("https://admin:***@h/x", 0))
ok("a clean line with the word password in a sentence is unchanged", redact.redact_text("the password field is empty") == ("the password field is empty", 0))
V = 'Pw"s/p+q=x9_Z'
forms = redact.all_forms([V])
for label, enc in (("raw", V), ("url-encoded", urllib.parse.quote(V, safe="")), ("url-plus", urllib.parse.quote_plus(V)),
                   ("json-escaped", json.dumps(V)[1:-1]), ("base64", base64.b64encode(V.encode()).decode()),
                   ("base64 admin:value (Basic)", base64.b64encode(("admin:" + V).encode()).decode()),
                   ("base64 unpadded", base64.b64encode(V.encode()).decode().rstrip("="))):
    t, k = redact.mask_values("x %s y" % enc, forms)
    ok("by value: the %s form is masked" % label, k >= 1 and enc not in t)
# RV-1629b B3b: base64 of user:value for ANY user name and ANY following text (every alignment), standard and urlsafe
miss = []
for ulen in range(0, 10):
    for tail in ("", "x", "xy", "xyz", "\n"):
        for enc in (base64.b64encode, base64.urlsafe_b64encode):
            w = enc((("u" * ulen + ":" if ulen else "") + V + tail).encode()).decode()
            t, k = redact.mask_values("tok %s end" % w, forms)
            if not k or any(c in t for c in redact.b64_alignments(V)):
                miss.append((ulen, tail, enc.__name__))
ok("by value: base64 of <user>:value is masked for user lengths 0-9 and every following text (%d misses)" % len(miss), not miss)
# RV-1629c N1: a value whose base64 has "+" and "/" in it, so the standard and the urlsafe text DIFFER (the canaries above have
# none, so a missing urlsafe alphabet stayed green). The text carries ONLY the urlsafe form (or only the standard one).
W = "ab>>?>>?cd>>??>x9Zq"
for ulen in (0, 1, 2):
    std = base64.b64encode((("u" * ulen) + W).encode()).decode()
    usf = base64.urlsafe_b64encode((("u" * ulen) + W).encode()).decode()
    assert ("+" in std or "/" in std) and std != usf, "the test value must have different alphabets"
    wf = redact.all_forms([W])
    for label, w in (("standard", std), ("urlsafe", usf)):
        t, k = redact.mask_values("tok %s end" % w, wf)
        ok("by value: the %s base64 of a value with + and / (prefix %d) is masked" % (label, ulen), k >= 1 and not any(c in t for c in redact.b64_alignments(W)))
ok("by value: base64 of shopmgr:value (a 7-byte user, not 3n with its colon) is masked", redact.mask_values("A " + base64.b64encode(("shopmgr:" + V).encode()).decode(), forms)[1] >= 1)
ok("by value: a text without the value is unchanged", redact.mask_values("nothing here", forms) == ("nothing here", 0))
try:
    redact.load_values("/dev/null"); short_ok = True
except ValueError:
    short_ok = False
ok("an empty values file loads (no values)", short_ok)
d = tempfile.mkdtemp(prefix="redact-test-")
try:
    vf = os.path.join(d, "v"); Path(vf).write_text(V + "\n")
    out = os.path.join(d, "out"); os.mkdir(out)
    Path(os.path.join(out, "a.log")).write_text("seen %s here\n" % base64.b64encode(("admin:" + V).encode()).decode())
    Path(os.path.join(out, "trace.zip")).write_bytes(b"PK\x03\x04")
    Path(os.path.join(out, "state.dat")).write_text("cookie jar\n")
    Path(os.path.join(out, "x.json")).write_bytes(b"\0{}")
    os.symlink("/etc/hosts", os.path.join(out, "ln.log"))
    os.symlink(d, os.path.join(out, "lndir"))          # N2: a symlink to a DIRECTORY
    os.mkfifo(os.path.join(out, "pipe.log"))            # N2: a FIFO with an allowlisted name
    Path(os.path.join(out, "rows-p05.jsonl")).write_text('{"slug": "p05", "k": "%s"}\n' % V)   # S2H3: the harness rows file ships, masked
    Path(os.path.join(out, "rows-site-b.jsonl")).write_text('{"slug": "p06"}\n')
    for bad in ("other.jsonl", "rows.jsonl", "rows-.jsonl", "xrows-p05.jsonl", "rows-p05.jsonl.bak", "rows-p05.JSON1", "events.jsonl"):
        Path(os.path.join(out, bad)).write_text('{"slug": "p05"}\n')
    os.mkdir(os.path.join(out, "sub")); Path(os.path.join(out, "sub", "notes.jsonl")).write_text("{}\n")
    rc = redact.main(["--values-file", vf, "--enforce", out])
    left = sorted(os.listdir(out))
    ok("--enforce keeps the allowlisted text file and exactly the harness rows files, nothing else with .jsonl", rc == 0 and left == ["a.log", "rows-p05.jsonl", "rows-site-b.jsonl", "sub"])
    ok("--enforce deleted the other .jsonl inside a subdirectory", os.listdir(os.path.join(out, "sub")) == [])
    ok("--enforce masked the planted secret inside the rows file", V not in Path(os.path.join(out, "rows-p05.jsonl")).read_text() and "***" in Path(os.path.join(out, "rows-p05.jsonl")).read_text())
    ok("--enforce masked the value inside the kept file", V not in Path(os.path.join(out, "a.log")).read_text() and "***" in Path(os.path.join(out, "a.log")).read_text())
    short = os.path.join(d, "short"); Path(short).write_text("abc\n")
    ok("a secret shorter than 6 characters is refused (exit 2)", redact.main(["--values-file", short, out]) == 2)
    ok("a missing values file is refused (exit 2)", redact.main(["--values-file", os.path.join(d, "none"), out]) == 2)
    # without --enforce the old behaviour holds: a binary stays
    Path(os.path.join(out, "t2.zip")).write_bytes(b"PK")
    redact.main([out])
    ok("without --enforce a binary file stays (the collect step is unchanged)", os.path.exists(os.path.join(out, "t2.zip")))
finally:
    shutil.rmtree(d, ignore_errors=True)
# pf#3361: curl -u and user:pw@host. Strings are built in pieces so the repo secret scan does not read the test as a leak.
PW = "hunter" + "2x9"
for label, line, want in [
    ("curl -u user:pw", "curl -" + "u admin:" + PW + " https://h.example/x", "curl -" + "u admin:*** https://h.example/x"),
    ("curl -fsSu user:pw (a flag cluster)", "curl -fsS" + "u admin:" + PW + " https://h.example/x", "curl -fsS" + "u admin:*** https://h.example/x"),
    ("curl --user=user:pw", "curl --us" + "er=admin:" + PW + " https://h.example/x", "curl --us" + "er=admin:*** https://h.example/x"),
    ("curl --user user:pw", "curl --us" + "er admin:" + PW + " https://h.example/x", "curl --us" + "er admin:*** https://h.example/x"),
    ("curl -u with a quote", 'curl -' + 'u "admin:' + PW + '" https://h.example/x', 'curl -' + 'u "admin:***" https://h.example/x'),
    ("wget --http-user", "wget --http-us" + "er=admin:" + PW + " https://h.example/x", "wget --http-us" + "er=admin:*** https://h.example/x"),
    ("B1 a JSON-escaped quote", 'x {"cmd":"curl -' + 'u \\"admin:' + PW + '\\" https://h.example/x"}', 'x {"cmd":"curl -' + 'u \\"admin:***\\" https://h.example/x"}'),
    ("B2 a quoted password with a space", 'curl -' + 'u "admin:' + PW + ' tail9" https://h.example/x', 'curl -' + 'u "admin:***" https://h.example/x'),
    ("B2 a quoted password with the other quote", 'curl -' + 'u "admin:' + PW + "'tail9" + '" https://h.example/x', 'curl -' + 'u "admin:***" https://h.example/x'),
    ("B2 a single-quoted password with a space", "curl -" + "u 'admin:" + PW + " tail9' https://h.example/x", "curl -" + "u 'admin:***' https://h.example/x"),
    ("B3 bare user:pw@[::1]", "dial admin:" + PW + "@[::1]:3306 now", "dial admin:***@[::1]:3306 now"),
    ("B3 bare user:pw@localhost", "dial admin:" + PW + "@localhost now", "dial admin:***@localhost now"),
    ("B4 an opening quote with no closing quote keeps the JSON valid", 'x {"cmd":"curl -' + 'u \\"admin:' + PW + '","rc":0}', 'x {"cmd":"curl -' + 'u \\"admin:***","rc":0}'),
    ("user:pw@host, no scheme", "mysql at admin:" + PW + "@db.example:3306 ready", "mysql at admin:***@db.example:3306 ready"),
]:
    got, n = redact.redact_text(line)
    ok("pf#3361 refuse: " + label, got == want and n >= 1 and PW not in got)
    ok("pf#3361 idempotent: " + label, redact.redact_text(want) == (want, 0))
for label, line in [
    ("curl with --url and no user", "curl -sS --url https://h.example/x -o out"),
    ("a time and a host", "at 12:30 on host db.example, ping me@db.example"),
    ("a curl line with no password", "curl -fsSL https://h.example/x -o out"),
    ("B3 a hook label p:<hook>@<priority>", "trace p:wp_footer_cb@10 and p:init_x@9999"),
    ("an email address", "mail admin@example.org about it"),
]:
    ok("pf#3361 clean: " + label + " is unchanged", redact.redact_text(line) == (line, 0))
import time
t0 = time.time()
for pat in (redact.CURL_UQ, redact.CURL_U, redact.BARE_USERINFO):   # the three pf#3361 patterns alone; the older patterns have their own bound item in pf#3375
    for blob in ("curl " + "-x " * 60000, "curl " + "a" * 200000, "a:" * 100000, "curl -" + "u " + "a" * 200000):
        pat.subn("x", blob)
ok("pf#3375: the pf#3361 patterns cost bounded time on a long line", time.time() - t0 < 10)
ok("pf#3361: a scheme URL still goes through the old rule once", redact.redact_text("https://admin:" + PW + "@h/x") == ("https://admin:***@h/x", 1))
print("%d failing case(s)" % fails); sys.exit(1 if fails else 0)

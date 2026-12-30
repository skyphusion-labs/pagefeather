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
for literal in ('{"secret_removed": true}', '{"secret_removed": false, "a": 1}', '{\n  "token": null\n}', '[{"has_password":true}]'):
    ok("#5200: a bare JSON word after a key is not a secret: %r" % literal, redact.redact_text(literal) == (literal, 0))
for held in ('{"password": "true"}', "password=trueblood9", '{"token": nullable1}', "secret: false-pretense", "password: TRUE"):
    ok("#5200: a value that only starts as a JSON word is masked: %r" % held, redact.redact_text(held)[1] == 1)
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
# ---- #4176: the PHP array forms (var_export, print_r). `=>` is one separator; a value of letters only is masked. ----
import random
for label, form in (
    ("quoted", "'%s' => '%s'"), ("double-quoted", '"%s" => "%s"'), ("unquoted", "%s => %s"), ("no space", "'%s'=>'%s'"), ("JSON-escaped", '\\"%s\\" => \\"%s\\"'),
    ("var_export", "array (\n  '%s' => '%s',\n)"), ("print_r", "Array\n(\n    [%s] => %s\n)"),
    ("print_r protected", "[%s:protected] => %s"), ("print_r private", "[%s:My\\Plugin_Config:private] => %s"),
):
    for key in ("password", "db_passwd", "pwd", "client_secret", "api_token", "api_key", "consumer_key", "_wpnonce", "security"):
        if key in ("_wpnonce", "security") and label.startswith(("JSON", "print_r")):
            continue   # a nonce is WP_NONCE's shape, checked below for the array forms only
        line = form % (key, "OnlyLetters")
        got, n = redact.redact_text(line)
        ok("php %s: %s is masked" % (label, key), "OnlyLetters" not in got and n >= 1 and key in got)
        ok("php %s: %s a second pass changes nothing" % (label, key), redact.redact_text(got) == (got, 0))
for line in ("password=>OnlyLetters", "password => >OnlyLetters", "password => token: OnlyLetters", "password=>***", "password => '***'"):
    got, n = redact.redact_text(line)
    ok("php edge: %r holds no value and is stable" % line, "OnlyLetters" not in got and redact.redact_text(got) == (got, 0))
ok("php edge: a masked arrow value counts nothing", redact.redact_text("password=>***") == ("password=>***", 0))
ok("php: a clean array is unchanged", redact.redact_text("[user] => admin, 'role' => 'editor'") == ("[user] => admin, 'role' => 'editor'", 0))
# A key after an empty value (print_r prints null, false and '' as nothing) is still a key: no value hides the key after it.
for line in ("Array\n(\n    [password] => \n    [token] => OnlyLetters\n)", "Array ( [password] => [token] => OnlyLetters )", "[consumer_secret] => \n [consumer_key] => OnlyLetters",
             "[password] => \n [_wpnonce] => OnlyLetters", "[_wpnonce] => \n [security] => OnlyLetters", "password => token => OnlyLetters", "password => nonce: OnlyLetters",
             "secret => security: OnlyLetters", "password => password => password => OnlyLetters", "pw          : secret = OnlyLetters"):
    got, n = redact.redact_text(line)
    ok("a key after an empty value: %r is masked" % line, "OnlyLetters" not in got and n >= 1)
    ok("a key after an empty value: %r a second pass changes nothing" % line, redact.redact_text(got) == (got, 0))
# print_r of a private property: a class name of any real length, with its namespace. var_dump: the type word stands before the value.
long_class = "Automattic\\WooCommerce\\Internal\\Admin\\Settings\\PaymentProviders\\WooPayments\\WooPaymentsRestController"
for line in ("[api_key:%s:private] => OnlyLetters" % long_class, "[api_key:%s:private] => OnlyLetters" % ("A" * 120), '["password"]=>\n  string(11) "OnlyLetters"',
             '["api_key":protected]=>\n  string(11) "OnlyLetters"', '["token":"%s":private]=>\n  string(11) "OnlyLetters"' % long_class, '["_wpnonce"]=>\n  string(11) "OnlyLetters"'):
    got, n = redact.redact_text(line)
    ok("print_r or var_dump: %r is masked" % line[:60], "OnlyLetters" not in got and n >= 1)
    ok("print_r or var_dump: %r a second pass changes nothing" % line[:60], redact.redact_text(got) == (got, 0))
# A value that starts with `>***` is a value. Only the whole `>***` of a masked `=>***` is skipped.
for line in ("password=>***OnlyLetters", "password: >***OnlyLetters", "token:>***OnlyLetters"):
    got, n = redact.redact_text(line)
    ok("a value that starts with >***: %r is masked" % line, "OnlyLetters" not in got and n >= 1)
    ok("a value that starts with >***: %r a second pass changes nothing" % line, redact.redact_text(got) == (got, 0))
# No value that the masks before this change took is left unmasked: the WHOLE old redact_text of the stages that changed against the new one.
OLD_KV = re.compile(r"(?i)(" + redact._Q + r"[\w.-]*(?:" + redact.SECRET_KEYS + r")[\w.-]*" + redact._Q
                    + r"\s*[:=]\s*" + redact._Q + r")(?!\*\*\*)([^\"'\s,;&}\])\\]{3,})")
OLD_NONCE = re.compile(
    r"(?i)(?:(?<![\w.-])|(?<=%26)|(?<=%3F))(" + redact._Q + r"(?:_wpnonce(?:_[\w-]+)?|_ajax_nonce(?:-[\w-]+)?|[\w-]*_nonce|ajax_nonce|closedpostboxesnonce|x-wp-nonce|nonce|security)" + redact._Q
    + r"\s*(?:[:=]|%3D)\s*" + redact._Q
    + r"|\bname\s*=\s*[\"'](?:_wpnonce(?:_[\w-]+)?|_ajax_nonce|nonce|security|woocommerce-[\w-]+-nonce)[\"'][^<>]{0,512}?\svalue\s*=\s*[\"'])"
    + r"(?!\*\*\*)((?:[^%\"'\s,;&}\])\\<>]|%(?!26)){3,})")


def old_redact(s):
    """redact_text as it was before #4176 for these stages: each one reads the text the one before it masked."""
    s = OLD_KV.sub(lambda m: m.group(1) + "***", s)
    s = OLD_NONCE.sub(lambda m: m.group(1) + "***", s)
    return redact.COOKIE_HDR.sub(lambda m: m.group(1) + redact.COOKIE_PAIR.sub(lambda q: q.group(1) + "***", m.group(2)), s)


rnd = random.Random(4176)
KEYS = ("password", "PassWord", "passwd", "pwd", "secret", "token", "apikey", "api_key", "api-key", "consumerkey", "consumer_key", "consumer-key")
NONCES = ("nonce", "security", "_wpnonce", "_ajax_nonce", "my_nonce", "x-wp-nonce")
parts_seen, lost, old_hits, cases = set(), [], 0, 20000
for i in range(cases):
    line, planted = rnd.choice(("", "", "", "cookie: a=1; ", "Set-Cookie: ", 'name="security" data-x="%s" value="zz%dv9"' % ("y" * rnd.randint(1, 600), i))), []
    if "value=" in line:
        planted.append("zz%dv9" % i)
    for j in range(rnd.randint(1, 4)):
        key, tok = rnd.choice(KEYS + NONCES), "zq%dv%d" % (i, j)
        planted.append(tok)
        parts_seen.add(key.lower())
        q = rnd.choice(("", "'", '"', '\\"'))
        line += (rnd.choice(("", "admin_", "a.b-", "x" * 70, "my-" + rnd.choice(KEYS) + "_", "%26", "$_")) + q + key + rnd.choice(("", "_x", ".v2", "z" * 90, "_" + rnd.choice(KEYS), "s")) + q
                 + rnd.choice(("=", ": ", " = ", ":", "=>", " => ", "  :  ", "=> ", "] => ", "]=", " =>\n  ", ":protected] => ", " ", "%3D"))
                 + rnd.choice(("", "'", '"', '\\"', ">", "***", ">***", "token: ", "nonce: ", "security=", "password=", "secret => ", "***&", "=> ")) + tok
                 + rnd.choice(("", "'", ",", ";", "&", " ", "}", "]", "=", ":", ".x", "_token", ")", "\\", "\n", "%26", "***"))
                 + rnd.choice(("", " ", ", ", "&", "; ")))
    old = old_redact(line)
    new = redact.redact_text(line)[0]
    gone = [t for t in planted if t not in old]
    old_hits += len(gone)
    lost += [(line, t) for t in gone if t in new]
ok("differential: every key form is in the set", len(parts_seen) == len({k.lower() for k in KEYS + NONCES}))
ok("differential: the old masks take many values of the set (%d)" % old_hits, old_hits > cases)
ok("differential: no value the old masks took stays (%d lost, first %r)" % (len(lost), lost[:1]), not lost)
# A long run of key words ends fast. The bound is far above the cost (milliseconds) and far below the cost of a cubic pattern (minutes).
slow = []
for size in (1200, 8000):
    for unit in ("pwd", "token", "password", "secret.", "api_key-", "a", "_nonce", "wordpress_", "cookie="):
        run = (unit * size)[:size]
        for blob in (run, run + "=", run + " => ", "'" + run + "' => 'x", run + " " * 50 + "x"):
            if slow:
                break
            t0 = time.process_time()
            redact.redact_text(blob)
            if time.process_time() - t0 > 2:
                slow.append((unit, size, len(blob)))
ok("a 1200 character name and an 8000 character line of key words end fast %r" % slow, not slow)
for unit in ("password=", "nonce=", "password => ", "token=a.", "[api_key:a:"):
    t0 = time.process_time()
    redact.redact_text(unit * (400000 // len(unit)))
    took = time.process_time() - t0
    ok("400000 characters of %r end fast (%.1f s): each value is read one time, not one time for each key in it" % (unit, took), took < 5)
# ernst: two open runs of white space around the optional quote of an authorization header cost the square of the run.
for blob in ("authorization:" + " " * 100000, "authorization" + " " * 100000, 'authorization: "' + " " * 100000):
    t0 = time.process_time()
    redact.redact_text(blob)
    ok("a long run of white space after authorization ends fast %r" % blob[:16], time.process_time() - t0 < 3)
for text in ("authorization:  Basic  dXNlcg", "authorization :'Basic dXNlcg", 'authorization": "Bearer dXNlcg', "Authorization = \n \" Basic dXNlcg".replace("\\n", "\n")):
    ok("the authorization shape still masks %r" % text, "dXNlcg" not in redact.redact_text(text)[0])
# #5136: the second reading of JSON text, as a JSON parser reads it. A path before a key hides the key in the reading
# that keeps the letter escapes. Made values only.
import html, json, urllib.parse
V = "MadePw99x"
for text in ("C:\\dir\\token\t=\t" + V, "C:\\dir\\token=\t" + V, "C:\\dir\\token:\t" + V, "App\\nonce\n= " + V,
             'x\\name="nonce" value="' + V + '"', "C:\\dir\\t\\u006fken=\x1b[31m" + V):
    line = json.dumps({"t": text})
    if "\\u006f" in text:
        line = '{"t": "C:\\\\dir\\\\t\\u006fken=\\u001b[31m%s"}' % V
    for levels, blob in enumerate((line, json.dumps({"stdout": line}), json.dumps({"out": json.dumps({"stdout": line})}))):
        ok("#5136 a key after a path is masked at %d more JSON levels: %r" % (levels, text), V not in redact.mask_text(blob, ())[0])
# #5136: the earlier reading is kept. A real backslash before the key, and a \uXXXX escape at the start of the value or close to it.
for text, levels, part in (("C:\\ci\\token=\\u001b[31m" + V, 0, V), ('App\\nonce: "\\u00e9' + V + '"', 0, V),
                           ("C:\\ci\\token=ab\\u0041" + V, 0, V), ('C:\\ci\\token: "pas\\u00e9wordXYZ99"', 2, "wordXYZ99")):
    for _level in range(levels):
        text = json.dumps(text)
    ok("#5136 a value with an escape after a path is masked: %r" % text, part not in redact.mask_text(text, ())[0])
for text in ("password=\\q" + V, "password=C:\\" + V + "\\q", "password=\\" + V, "token: \\\\" + V):
    for blob in (text, json.dumps({"stdout": text})):
        ok("#5136 a value that starts with a backslash is masked: %r" % blob, V not in redact.mask_text(blob, ())[0])
for text in ("C:\\dir\\token\\notes.txt", "C:\\Users\\name\\nonce\\x", "the title says a \\password reset", "D:\\a\\token\tfile"):
    for blob in (text, json.dumps({"t": text})):
        ok("#5136 an ordinary path is unchanged: %r" % blob, redact.mask_text(blob, ()) == (blob, 0))
# #5136 point 4: what the writers of a box make of a value with a quote, a backslash or a markup character.
W = "Mk'd\"e&v<\\x>\u00e9/1"
escaped = html.escape(W)
once = urllib.parse.quote(W, safe="")
for label, form in (("Python repr", repr(W)[1:-1]), ("Python bytes repr", repr(W.encode())[2:-1]),
                    ("PHP var_export", W.replace("\\", "\\\\").replace("'", "\\'")), ("HTML text", html.escape(W, quote=False)),
                    ("HTML attribute", escaped), ("PHP htmlspecialchars", escaped.replace("&#x27;", "&#039;")),
                    ("encodeURIComponent", urllib.parse.quote(W, safe="!'()*")), ("a URL in a URL", urllib.parse.quote(once, safe="")),
                    ("a URL of JSON text", urllib.parse.quote(json.dumps(W)[1:-1], safe=""))):
    out, n = redact.mask_text("noise %s noise" % form, redact.all_forms([W]))
    ok("#5136 a known value is masked as %s" % label, out == "noise *** noise" and n >= 1)
# #5136: the second reading reads a part of the text around a key. An edge of that part must not cut a mask or a word: a second
# run finds nothing, and scan.py finds nothing. Every distance that carries the text across the far edge. Made values only.
def settled(text):
    out = redact.mask_text(text, ())[0]
    return redact.mask_text(out, ()) == (out, 0) and not redact.redact_text(out)[1] and not redact.decoded_spans(out, ())[1]


KEY = "acme\\name::boot()\n"
for label, item in (("a cookie header", "cookie: aaaa=%s; bbbb=%s" % (V, V)), ("a curl pair", "curl -u bob:%s https://h.example/" % V),
                    ("a password", "password=%s end" % V), ("a URL", "https://bob:%s@h.example/x" % V),
                    ("an Authorization line", "Authorization: Basic %s" % V), ("a once line", 'once: "secret": "%s"' % V)):
    for levels in (1, 2):
        def blob(d):
            text = KEY + ("word " * 500)[:d] + "\n" + item
            for _ in range(levels):
                text = json.dumps({"stdout": text})
            return text
        bad = [d for d in range(1900, 2011) if not settled(blob(d))]
        ok("#5136 %s at the far edge of the reading settles: %s" % (label, bad[:5]), not bad)
# The near edge: a word before the key is not read from its middle.
clean = "/npm:lodash@4.17.21"
for between in (" ", ""):
    bad = []
    for d in range(0, 120):
        text = json.dumps({"stdout": (clean + between) * 20 + "z" * d + " " + KEY})
        if redact.mask_text(text, ())[0] != text:
            bad.append(d)
    ok("#5136 the near edge of the reading changes no clean word %r: %s" % (between, bad[:5]), not bad)
# #5136: a long run of backslashes is read in blocks. The text and the places equal those of one pair at a time.
import re
pairs_only = re.compile(redact._PARSED.pattern.replace(r"\\{4096}|\\{64}|\\{4}|", ""))
for text in ("a" + "\\" * 4173 + "u0041b", "\\" * 71 + '"x' + "\\" * 4 + "n", "\\" * 5 + " \\t" + "\\" * 130):
    old, new = redact._flatten(text, pairs_only), redact._flatten(text, redact._PARSED)
    at = range(0, len(old[0]), 7)
    ok("#5136 a run of %d backslashes reads as its pairs" % text.count("\\"), pairs_only.pattern != redact._PARSED.pattern and old[0] == new[0]
       and all(old[1](a, b) == new[1](a, b) for a in at for b in (a + 1, a + 2, len(old[0])) if b <= len(old[0])))
# #5136: a first value that runs into a second key, with no separator. The value of the second key is masked too.
for text, at in (("passwd=Abc123C:\\ci\\pwd=\\u0041%s end" % V, (0, 1)),
                 ("passwd=Abc123App\\closed_nonce\t=\t'%s'" % V, (1,)),
                 ("TOKEN=Abc123vendor\\pkg\\_wpnonce=\r\n%s" % V, (1,)),
                 # longer than the part that is read around the first mask: the part goes on to white space
                 ("passwd=Abc123C:\\ci\\pwd=\\u0041%s%s end" % ("z" * 2500, V), (0, 1))):
    for levels in at:
        blob = json.dumps({"stdout": text}) if levels else text
        out = redact.mask_text(blob, ())[0]
        ok("#5136 the value of a second key that the first mask reaches is masked: %r" % blob, "MadePw" not in out and settled(blob))
print("%d failing case(s)" % fails); sys.exit(1 if fails else 0)

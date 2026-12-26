#!/usr/bin/env python3
"""tests/conformance/redact.py (#3375): every pattern has a bound, all stages of redact_text read the same unmasked text, and a second pass changes nothing.

The differential part compares redact.py with redact_before_3375.py (the masks at d473b741): every character that was masked there is masked here.
Test logins are built in pieces, so the repository secret scan does not read this file as a leak."""
import os
import random
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import redact  # noqa: E402
import redact_before_3375 as old  # noqa: E402

fails = 0


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def nul(n):
    return "\0" * n


def places(module, s):
    return {i for i, c in enumerate(module.redact_text(s, nul)[0]) if c == "\0"}


def stable(label, text):
    once = redact.redact_text(text)[0]
    ok("second pass: %s changes nothing" % label, redact.redact_text(once) == (once, 0))


def masks(label, line, secret):
    got, n = redact.redact_text(line)
    ok("mask: " + label, secret not in got and n >= 1)
    stable(label, line)


P = "Only" + "Letters"
U, C, W = "-" + "u ", "cu" + "rl ", "wg" + "et "
HEX = "27e2304b6d8f4e1f9d0a1b2c3d4e5f60"

# ---- one stage no longer takes the key name of another ----
for label, line in (
    ("a settings cookie whose value is a key name", "wp-settings-1=password: " + P),
    ("a login cookie whose value is a key name", "wordpress_logged_in_" + HEX + "=token: " + P),
    ("a curl password that is a key name", C + U + "admin:password: " + P),
    ("a curl password that is a nonce name", C + U + "admin:nonce= " + P),
    ("a curl password that is the header name", C + U + "admin:authorization: Bearer " + P),
    ("a bearer value that is a key name", "Authorization: Bearer password: " + P),
    ("a basic value that is a key name, in an array", "authorization: Basic secret => " + P),
):
    masks(label, line, P)

# ---- forms that the bounds and the single pass of each flag missed ----
for label, line in (
    ("a long header before the user flag", C + "-H 'X: " + "a" * 2500 + "' " + U + "admin:" + P + " https://h.example/x"),
    ("twenty headers before the user flag", C + "-H 'X: aaaaaaaa' " * 20 + U + "admin:" + P),
    ("a line cut before the user flag", C + "-sS \\\n  " + U + "admin:" + P),
    ("a line cut before the user flag, CRLF", C + "-sS \\\r\n  " + U + "admin:" + P),
    ("the proxy user flag", C + "--proxy-user admin:" + P),
    ("a second flag after one curl word", C + "-x http://proxy " + U + "puser:first1 " + U + "admin:" + P),
    ("a second flag after a quoted one", C + U + "'a:first 1' " + U + "admin:" + P),
    ("a flag cluster with two u", C + "-suSu admin:" + P),
    ("an attached pair", C + "-uadmin:" + P),
    ("a pair attached after two u", C + "-uuadmin:" + P),
    ("an unquoted password with a shell escape", C + U + "admin:a\\$" + P),
    ("an unquoted password with a JSON-escaped backslash", '"' + C + U + "admin:a\\\\$" + P + '"'),
    ("a scheme URL with an at sign in the password", "https://admin:a@" + P + "@db.example/x"),
    ("user and password after two slashes", "see //admin:" + P + "@db.example/x"),
    ("a host with a port and no dot", "root:" + P + "@mysql:3306"),
    ("a tcp host form", "admin:" + P + "@tcp(db:3306)/wp"),
    ("a unix socket host form", "admin:" + P + "@unix(/tmp/s)/wp"),
):
    masks(label, line, P)
for label, line in (
    ("a user flag with no curl word", "docker run " + U + "1000:1000 img"),
    ("a curl word on the line before", C + "https://h.example\nid " + U + "1000:1000"),
    ("a curl word in a log line before a title line", C + 'x\n  "title": "runs ' + U + 'a:b"'),
    ("a hook label", "trace p:wp_footer_cb@10 and p:init_x@9999"),
):
    ok("clean: %s is unchanged" % label, redact.redact_text(line) == (line, 0))
ok("an at sign in a password leaves no tail", redact.redact_text("https://admin:a@b@db.example/x") == ("https://admin:***@db.example/x", 1))

# ---- the report of a test run, and the count file of the repeats made from it ----
report = '{\n  "suites": [\n    {\n      "title": "runs %s",\n      "specs": [\n        {\n          "title": "passes %sadmin:%s here"\n        }\n      ]\n    }\n  ]\n}\n' % (C.strip(), U, P)
masks("a curl word in a suite title and a user flag in the test title", report, P)
E = "\\\\x2a" * 3   # `***` in an escaped name, as the JSON count file holds it
for label, text in (
    ("a suite title and a test title, joined in one name", '  "name": "runs ' + C + '> passes ' + U + 'admin:' + E + ' here",'),
    ("a quoted curl pair in an escaped name", '  "name": "D > runs ' + C + U + "'admin:" + E + "' https://h.example\","),
    ("a double-quoted pair in an escaped name", '  "name": "D > runs ' + C + U + "\\\"admin:" + E + '\\" x",'),
    ("an unquoted pair before an escaped quote", '  "name": "runs ' + C + U + 'admin:' + E + '\\\\x22",'),
):
    ok("escaped mask: %s is unchanged" % label, redact.redact_text(text) == (text, 0))
for label, line in (("quoted", C + U + "'admin:" + "\\x2a" * 3 + P + "'"), ("quoted with an escape behind the stars", C + U + "'admin:" + "\\x2a" * 3 + "\\x21" + P + "'")):
    masks("a %s password that only starts like an escaped mask" % label, line, P)

# ---- the places that a caller joins with its own (tests/ci/failure_text.py) ----
s = "wp-settings-1=password: " + P
ok("secret_spans gives the places of both stages", all(any(a <= i < b for a, b in redact.secret_spans(s)) for i in range(s.index(P), len(s))))

# ---- no value that was masked before is left unmasked ----
KEYS = ("password", "PassWord", "passwd", "pwd", "secret", "token", "api_key", "consumer_key", "nonce", "security", "_wpnonce", "x-wp-nonce")
FORMS = (
    "{k}={v}", "{k}: '{v}'", '"{k}":"{v}"', '\\"{k}\\": \\"{v}\\"', "'{k}' => '{v}'", "[{k}] => {v}", '["{k}"]=>\n  string(9) "{v}"', "a%26_wpnonce%3D{v}%26b", "{k}%3D{v}",
    '<input name="security" data-x="{k}" value="{v}">', "https://admin:{v}@h.example/x", "ftp://u:{v}@10.0.0.1", "1://u:{v}@h", "admin:{v}@db.example:3306", "admin:{v}@localhost",
    "admin:{v}@[::1]", "a~b:{v}@h.example", "x/~b:{v}@h.example", "Authorization: Basic {v}", '"authorization":"Bearer {v}"', "cookie: a=1; b={v}", "Set-Cookie: s={v}; Path=/",
    "cookie=x={v}", "cookie: {k}***={v}", "wordpress_logged_in_" + HEX + "={v}", "wordpress_sec_x_" + HEX + "={v}", "wp-settings-1={v}", "wp-settings-time-2={v}",
    C + U + "admin:{v}", C + U + "'admin:{v} t'", C + U + '"admin:{v}\'t"', C + U + '\\"admin:{v}\\"', C + U + '\\"admin:{v}","rc":0', C + "-fsS" + U[1:] + "a:{v}", C + "--user=a:{v}",
    C + U.strip() + "admin:{v}", C + "-sU a:{v}", C + "-uu a:{v}", C + "-uu=a:{v}", C + "-uu'a:{v}'", C + "-uu1:{v}", W + "--http-user=a:{v}", W + "--ftp-user a:{v}",
    C + "-x y " + U + "a:{v}", C + "--user-agent={v}:1.0", "mailto:{v}@example.org",
)
GLUE = ("", " ", " ", ", ", "&", "; ", "\n", ": ", "=", " => ", "@", "/", '"', "'", "token: ", "password=", "nonce: ", C, C + U + "a:", "wp-settings-1=", "Bearer ", "cookie: ",
        "https://", "a:", "authorization: Basic ", "wordpress_logged_in_" + HEX + "=", "\\", "***", "~", "//")


def line_of(rnd, i, values):
    line = rnd.choice(GLUE)
    for j in range(rnd.randint(1, 4)):
        f = rnd.randrange(len(FORMS))
        v = rnd.choice(values) % (i, j)
        line += FORMS[f].replace("{k}", rnd.choice(("", "a_", "x.y-", "my-token_")) + rnd.choice(KEYS)).replace("{v}", v) + rnd.choice(GLUE)
    return line


VALUES = ("zq%dv%d", "zq%dv%d!x", "zq %d v%d", "zq:%d/%d", "zq@%d@%d", "zq\\$%d%d", "***zq%d%d", ">***zq%d%d", "password%d%d", "zq%d.example:%d")
rnd = random.Random(3375)
lost, hit = [], 0
for i in range(12000):
    line = line_of(rnd, i, VALUES)
    before = places(old, line)
    hit += bool(before)
    if before - places(redact, line):
        lost.append(line)
ok("differential: the old masks take something on most lines (%d)" % hit, hit > 9000)
ok("differential: no place the old masks took stays (%d lines, first %r)" % (len(lost), lost[:1]), not lost)
# each form alone, so that no form of the set is only reached by chance
alone = [f for f in FORMS if places(old, f.replace("{k}", "password").replace("{v}", "zq1v2")) - places(redact, f.replace("{k}", "password").replace("{v}", "zq1v2"))]
ok("differential: each form alone keeps its mask %r" % alone, not alone)
rnd = random.Random(1630)
again = []
for i in range(6000):
    line = line_of(rnd, i, VALUES)
    once = redact.redact_text(line)[0]
    if redact.redact_text(once) != (once, 0):
        again.append(line)
ok("second pass: 6000 generated lines change nothing (%d do, first %r)" % (len(again), again[:1]), not again)


# ---- time. Each limit is many times the cost of a linear mask and far below the cost of a square one. A small size runs first, so a slow pattern ends the check early. ----
def quick(label, make, sizes=((50000, 3), (400000, 20))):
    for size, limit in sizes:
        blob = make(size)
        t0 = time.process_time()
        redact.redact_text(blob)
        took = time.process_time() - t0
        if took > limit:
            ok("time: %s, %d characters took %.1f s (limit %d s)" % (label, len(blob), took, limit), False)
            return
    ok("time: %s ends fast" % label, True)


def rep(unit, head=""):
    return lambda n: head + (unit * (n // len(unit) + 1))[:n]


for label, make in (
    ("curl words", rep(C)), ("user flags after one curl word", rep(" " + U + "x", C)), ("one long flag cluster", rep("u", C + "-")),
    ("flag clusters", rep(" -" + "u" * 60, C)), ("white space after a user flag", rep(" ", C + "-u")),
    ("a scheme-like run", rep("a.")), ("at signs in a URL password", rep("@", "https://a:b")), ("at parts in a URL password", rep("@c", "https://a:b")),
    ("tildes", rep("~")), ("name and colon pairs", rep("a:")), ("a cookie header with no pair", rep("a", "cookie: ")), ("one long cookie name", rep("a", "wordpress_")),
    ("cookie names", rep("-wordpress_aaaaaaaaaaaaaaaa")), ("white space after authorization:", rep(" ", "authorization:")), ("title lines", rep('"title": "curl",\n')),
    ("quoted flags with no end quote", rep(" " + U + '"a:', C)), ("nonce inputs", rep('name="nonce" ')),
):
    quick(label, make)
for size in (500, 750, 1000):
    for unit in ("a", "pwd", "token.", "_nonce", "api_key-", "a."):
        name = (unit * size)[:size]
        quick("names of %d characters of %r" % (size, unit), rep(name + " "), sizes=((50000, 3),))
for unit in ("a", "pwd", "token.", "secret-", "_nonce", "wordpress_", "a."):
    quick("400 kB of 1000-character words of %r" % unit, rep((unit * 1000)[:999] + " "), sizes=((400000, 20),))

print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)

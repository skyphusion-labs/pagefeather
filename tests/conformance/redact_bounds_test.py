#!/usr/bin/env python3
"""tests/conformance/redact.py (#3375): every pattern has a bound, all stages of redact_text read the same unmasked text, and a second pass changes nothing.

The differential part compares redact.py with redact_before_3375.py (the masks at d473b741): every character that was masked there is masked here.
Test logins are built in pieces, so the repository secret scan does not read this file as a leak."""
import json
import os
import random
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import redact  # noqa: E402
import redact_before_3375 as old  # noqa: E402
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ci"))
import failure_rows as FR  # noqa: E402  (the escaped form of a test name)

fails = 0


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


SEEN = {}   # short text of a case of this file -> its one pass with ***, when that pass changed it: for the fixed point check at the end (#4777)
_REAL = redact.redact_text


def _seen(text, *mask):
    got = _REAL(text, *mask)
    if not mask and len(text) <= 20000 and got[1]:
        SEEN[text] = got[0]
    return got


redact.redact_text = _seen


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

# ---- the name of a test in the masked report and in the count file made from it, which redact_text reads again ----
def pretty(tree):
    """A test report as the runner writes it: tree is (suite title, [test titles], [child suites])."""
    def suite(t):
        return {"title": t[0], "specs": [{"title": x} for x in t[1]], "suites": [suite(c) for c in t[2]]}
    return json.dumps({"suites": [suite(t) for t in tree]}, indent=2, ensure_ascii=False)


def both_names(module, describe, title):
    """(name read from the masked report, name read from the count file after its own mask). A report that the mask made unreadable gives two unequal marks."""
    try:
        seen = json.loads(module.redact_text(pretty([(describe, [title], [])]))[0])["suites"][0]
    except ValueError:
        return "unreadable report", ""
    name = " > ".join(FR.encode_name(x) for x in (seen["title"], seen["specs"][0]["title"]))
    line = json.dumps({"name": name}, indent=1)
    return name, json.loads(module.redact_text(line)[0])["name"]


Q, B = '"', "\\"
NAMED = [
    ("D", "runs " + C + U + "admin:" + Q + "$PASS" + Q + " /wp-json"), ("D", "runs " + C + U + "a:" + Q + "x here"),
    ("D", "runs " + C + "-ua:" + Q + "x" + Q + " z"), ("D", "runs " + C + U + "a:\tx here"), ("D", "runs " + C + U + "a:\nx here"),
    ("D", C + "-su admin:" + Q + "a -H 'X: y'"), ("D", "runs " + C + U + "'admin:" + Q + "x]$1" + Q + " end"), ("D", "runs " + C + U + "a:" + B + Q + "x"),
    ("D", "runs " + C + U + "a:" + B + "x2a" + P), ("D", "runs " + C + U + "a:abc" + Q + "def"), ("D", "runs " + C + U + "a:abc!def"),
    ("D", "runs " + C + U + "'admin:pw word99' https://h.example"), ("runs " + C.strip(), "passes " + U + "admin:word99 here"),
]
for describe, title in NAMED:
    seen, counted = both_names(redact, describe, title)
    ok("one name: %r / %r (%r, %r)" % (describe, title, seen, counted), seen == counted)
STARTS = ("", Q, Q + Q, "'", B, B + B, B + Q, "\t", "\n", "\r", " ", "$", "!", "*", "***", B + "x2a", B + "x22", B + "u0041", "#", "@", "{", "}", ",", "]")
BODIES = ("x", "word99", "$PASS", "a b", "p!q", "x]$1", "ab" + Q + "cd", "ab" + B + "cd", "")
FLAGS = (U + "admin:", U + "'admin:", U + '"admin:', U + "a:", "-ua:", "-su admin:", "--user a:", "--user=a:")
rnd = random.Random(4732)
split = []
kept = 0
for i in range(6000):
    title = "runs " + C + rnd.choice(FLAGS) + rnd.choice(STARTS) + rnd.choice(BODIES) + rnd.choice(("", Q, "'", " end", Q + " end", "' -H 'X: y'", " > more"))
    before = both_names(old, "D", title)
    if before[0] == before[1]:
        kept += 1
        now = both_names(redact, "D", title)
        if now[0] != now[1]:
            split.append(title)
ok("one name: the old masks gave one name for most generated titles (%d)" % kept, kept > 3000)
ok("one name: each of those still has one name (%d do not, first %r)" % (len(split), split[:1]), not split)

# ---- a password that is quoted by itself, after the colon ----
for label, line in (
    ("double quotes", C + U + "admin:" + Q + P + Q + " https://h.example"), ("single quotes", C + U + "admin:'" + P + " x' https://h.example"),
    ("JSON-escaped quotes", '{"a": "' + C + U + "admin:" + B + Q + P + B + Q + '"}'), ("a long flag", C + "--user=admin:" + Q + "$" + P + Q),
):
    masks("a password in its own " + label, line, P)
kept_json = redact.redact_text('["' + C + U + 'admin:","x"]')[0]
ok("clean: a cut command at the end of a JSON string keeps the JSON (%r)" % kept_json, json.loads(kept_json) == [C + U + "admin:", "x"])

# ---- a curl word in a title counts for the titles under it, and for no other suite ----
FLAG_TITLE = "calls " + U + "admin:" + P + " now"
under = pretty([("uses " + C.strip(), [], [("inner", [FLAG_TITLE], [])])])
ok("mask: a user flag in a title two levels under a curl title", P not in redact.redact_text(under)[0])
for label, tree in (
    ("a later suite", [("uses " + C.strip(), ["a"], []), ("other", [FLAG_TITLE], [])]),
    ("a later test beside a test with the curl word", [("D", ["uses " + C.strip(), FLAG_TITLE], [])]),
    ("a later suite beside a child suite with the curl word", [("D", [], [("uses " + C.strip(), ["a"], []), ("other", [FLAG_TITLE], [])])]),
):
    ok("clean: %s does not get the curl word of another title" % label, redact.redact_text(pretty(tree)) == (pretty(tree), 0))

# ---- a header value that starts with the scheme word or the header name again ----
for label, line in (
    ("the scheme word two times", "Authorization: Bearer Bearer " + P), ("the scheme word three times", "authorization: Basic basic BASIC " + P),
    ("the header name as the value", "Authorization: Bearer authorization: Bearer " + P), ("the header name as the value, Basic", "authorization: Basic authorization: Basic " + P),
):
    masks(label, line, P)


# ---- more levels than the rounds reach: nothing stays, and a second pass changes nothing ----
def nest(levels):
    inner = 'name="nonce" value="%s0"' % P
    for i in range(1, levels):
        inner = 'name="nonce" ' + "f" * 300 + " " + inner + ' value="%s%d' % (P, i) + "v" * 400 + '"'
    return "<input " + inner + ">"


for levels in (2, 14, 16, 20, 30):
    masks("%d nested nonce inputs" % levels, nest(levels), P)

# ---- the places that a caller joins with its own (tests/ci/failure_text.py) ----
s = "wp-settings-1=password: " + P
ok("secret_spans gives the places of both stages", all(any(a <= i < b for a, b in redact.secret_spans(s)) for i in range(s.index(P), len(s))))

# ---- no value that was masked before is left unmasked ----
def star_places(line):
    """The places of line that the old masks took when each one wrote ***, as production did: a later old pattern read the *** of an earlier one."""
    text, chain = line, []

    def take(found):
        nonlocal text, chain
        found = [(a, b) for a, b in found if text[a:b] != "***"]
        if found:
            chain = redact._join(chain + redact._places_in(chain, found))
            text = redact._cut_out(line, chain, redact._stars)

    def shapes():   # the places of old._mask_shapes, two that touch kept apart, as its own join keeps them
        found = []
        for rx, stop in ((old.SECRET_KV, old._SECRET_END), (old.SECRET_ARROW, old._SECRET_END), (old.WP_NONCE, old._NONCE_END), (old.NONCE_ARROW, old._NONCE_END)):
            found += old._spans(text, rx, stop)
        for h in old.COOKIE_HDR.finditer(text):
            found += [q.span(2) for q in old.COOKIE_PAIR.finditer(text, h.start(2), h.end(2))]
        take(redact._join(found))
        return bool(found)

    for rx in (old.URL, old.CURL_UQ, old.CURL_U, old.BARE_USERINFO, old.AUTH, old.COOKIE_NAMED, old.COOKIE_SETTINGS):
        take([m.span(m.re.groups) for m in rx.finditer(text)])
    if shapes():
        shapes()
    return {i for a, b in chain for i in range(a, b)}, text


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
lost, hit, untrue = [], 0, []
for i in range(12000):
    line = line_of(rnd, i, VALUES)
    starred, replay = star_places(line)
    if replay != old.redact_text(line)[0]:
        untrue.append(line)
    before = places(old, line) | starred
    hit += bool(before)
    if before - places(redact, line):
        lost.append(line)
ok("differential: the followed places are those of the old masks (%d differ, first %r)" % (len(untrue), untrue[:1]), not untrue)
ok("differential: the old masks take something on most lines (%d)" % hit, hit > 9000)
ok("differential: no place the old masks took stays (%d lines, first %r)" % (len(lost), lost[:1]), not lost)
# a URL that the old URL rule did not take (its scheme starts with a digit) must not change what a later narrow mask reads
line = "wp-settings-time-2=x***1://u:zq\\$1@htoken: admin:zq\\$2@db.example:3306"
gone = star_places(line)[0] - places(redact, line)
ok("differential: a scheme with no letter at its start leaves no place of the old masks (%r)" % "".join(line[i] for i in sorted(gone)), not gone)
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
    ("quoted passwords with no end quote", rep(" " + U + 'a:"', C)), ("scheme words after one header", rep("bearer ", "authorization: bearer ")),
    ("headers", rep("authorization: bearer ")), ("nested titles", lambda n: "".join(" " * i + '"title": "curl",\n' for i in range(int((2 * n) ** 0.5)))[:n]),
):
    quick(label, make)
for size in (500, 750, 1000):
    for unit in ("a", "pwd", "token.", "_nonce", "api_key-", "a."):
        name = (unit * size)[:size]
        quick("names of %d characters of %r" % (size, unit), rep(name + " "), sizes=((50000, 3),))
for unit in ("a", "pwd", "token.", "secret-", "_nonce", "wordpress_", "a."):
    quick("400 kB of 1000-character words of %r" % unit, rep((unit * 1000)[:999] + " "), sizes=((400000, 20),))

# ---- one pass is a fixed point (#4777): a secret-named key, a value with / or :, a terminal colour code, name@host ----
TAIL = "name" + "@" + "host.tld"
shaped = []
for key in ("password:", "password: ", "password=", "token:", "secret: ", "api_key=", "admin_password:", '"password":'):
    for value in ("ab/cdef", "ab:cdef", "ab/cd:ef", "abcdef:", "/abcdef"):
        for esc in ("\\u001b[39m", "\\u001b[31m\\u001b[1m", "\\x1b[39m", "\x1b[39m", "\\n", ""):
            for gap in ("", " "):
                shaped.append((key + value + esc + gap + TAIL, value))
redact.redact_text = _REAL
moved = [s for s, _ in shaped if redact.redact_text(redact.redact_text(s)[0]) != (redact.redact_text(s)[0], 0)]
ok("fixed point: the form of #4777, %d combinations %s" % (len(shaped), moved[:1]), not moved)
left = [s for s, value in shaped if value in redact.redact_text(s)[0]]
ok("fixed point: the value of each of these combinations is masked %s" % left[:1], not left)
moved = [s for s, once in SEEN.items() if redact.redact_text(once) != (once, 0)]
ok("fixed point: each of the %d masked fixtures of this file %s" % (len(SEEN), moved[:1]), len(SEEN) > 100 and not moved)

print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)

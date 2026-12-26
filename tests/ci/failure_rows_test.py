#!/usr/bin/env python3
"""tests/ci/failure_rows.py (#3215): the name rule, every refusal shape of the run file, a round trip, the path cases on a real disk, no refusal text that holds a byte of the input,
and the carry-over check (a round of docs/results.md with unexpected tests must have its file, with a section and an exact count for every row; a mutated row goes red)."""
import os
import re
import subprocess
import sys
import shutil
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import failure_rows as fr  # noqa: E402

MOD = os.path.join(HERE, "failure_rows.py")
SHA = "0123456789abcdef0123456789abcdef01234567"
HEAD = "# Failing tests of round cq7k2m: date 2026-12-18, main %s, mode round, form 2" % SHA
fails = 0


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def sec(tier="p-approach-a", arm="wp", state="READ", names=(), un=0, word="off"):
    return ["## %s %s: %s, %d named, %d unreadable, recording %s" % (tier, arm, state, len(names), un, word)] + ["- `%s`" % n for n in names]


def doc(lines=None, head=HEAD):
    lines = lines if lines is not None else sec(names=["a.spec.ts > S > one", "a.spec.ts > S > two"], un=1)
    return ("\n".join([head] + lines) + "\n").encode("ascii")


def refused(data, code):
    try:
        fr.parse_text(data)
    except fr.RowError as e:
        return e.code == code
    return False


def run_cli(*args):
    p = subprocess.run([sys.executable, "-I", MOD] + list(args), capture_output=True, text=True, timeout=60)
    return p.returncode, p.stdout + p.stderr


# ---- the name rule: ESCAPE, never drop
RAW = ["a.spec.ts > S > one", "dir/a-b_c.spec.ts > Suite A > it can (do) 'x', [y]", "a`b", "a``b", "x@user", "#123", "a::b", ":::", "a\nb", "a\r\nb", "a\tb", "a\x00b", "caf\u00e9",
       "\u2014 em", "\u2192 arrow", "a -> b", "zero\u200bwidth", "rtl\u202eover", "emoji \U0001f600", "back\\slash", "\\x40", "pipe|x", "<b>", "$x", "*x*", "%41", "&amp;", "\ud800", "", " "]
for n in RAW:
    e = fr.encode_name(n)
    ok("round trip %r" % n[:12], fr.decode_name(e) == n and fr.encode_name(fr.decode_name(e)) == e)
    ok("escaped form is safe %r" % n[:12], all(c in fr.SAFE or c == "\\" or c in "0123456789abcdefxuU" for c in e) and e.isascii() and "::" not in e)
    if n:
        ok("escaped form is accepted %r" % n[:12], fr.valid_name(e))
for ch, want in (("@", "\\x40"), ("`", "\\x60"), ("#", "\\x23"), ("\n", "\\x0a"), ("\r", "\\x0d"), ("\u2192", "\\u2192"), ("\u2014", "\\u2014"), ("\u200b", "\\u200b"), ("\u202e", "\\u202e"),
                 ("\\", "\\x5c"), ("\U0001f600", "\\U0001f600")):
    ok("%r is written %s" % (ch, want), fr.encode_name("a" + ch + "b") == "a" + want + "b")
ok("a run of colons keeps one raw colon", fr.encode_name("a::b") == "a:\\x3ab" and fr.encode_name(":::") == ":\\x3a\\x3a")
inj = fr.encode_name("@user #123 `x` `` \r\n \u200b \u202e")
ok("injected mention, ref, backticks, CRLF, zero-width and RTL are all escaped", not any(c in inj for c in "@#`\r\n\u200b\u202e") and inj.isascii())
for label, n in (("raw backtick", "a`b"), ("raw at sign", "a@b"), ("raw hash", "a#1"), ("raw newline", "a\nb"), ("raw CR", "a\rb"), ("raw non-ASCII", "a\u00e9b"), ("raw em dash", "a\u2014b"),
                 ("raw RTL", "a\u202eb"), ("raw pipe", "a|b"), ("raw lt", "<b>"), ("raw dollar", "$x"), ("raw star", "*x*"), ("raw backslash", "a\\b"), ("raw double colon", "a::b"), ("raw tab", "a\tb"),
                 ("raw NUL", "a\x00b"), ("empty", ""), ("not a string", None), ("bytes", b"a"),
                 ("escape of a safe char", "\\x41"), ("upper hex", "\\x4A"), ("uppercase escape of a long code", "\\U0001F600"), ("short escape", "\\x4"), ("past U+10FFFF", "\\U00110000"),
                 ("escape that should be a short one", "\\u0040"), ("escaped colon after a letter", "a\\x3a"), ("too long", "x" * (fr.MAX_NAME + 1))):
    ok("name refused: %s" % label, fr.valid_name(n) is False)
ok("a name of exactly the cap is accepted", fr.valid_name("x" * fr.MAX_NAME))

# ---- round trip and shape
good = doc()
run = fr.parse_text(good)
ok("a good file parses", run["tag"] == "cq7k2m" and len(run["sections"][("p-approach-a", "wp")]["names"]) == 2 and run["sections"][("p-approach-a", "wp")]["unreadable"] == 1)
ok("render_file of the parsed run gives the same bytes", fr.render_file(run) == good)
all_states = []
for t in fr.TIERS:
    for a in fr.ARMS:
        all_states += sec(t, a, "NO_REPORT")
ok("every state of every section parses", len(fr.parse_text(doc(all_states))["sections"]) == len(fr.TIERS) * len(fr.ARMS))
ok("an empty READ section parses", fr.parse_text(doc(sec(names=[])))["sections"][("p-approach-a", "wp")]["names"] == [])

CASES = [
    ("EMPTY", b""), ("NOT_BYTES", "text"), ("NO_FINAL_NEWLINE", good[:-1]), ("BLANK_LINE", good + b"\n"), ("NOT_ASCII", good.replace(b"one", "\u00e9".encode())),
    ("CONTROL_CHAR", good.replace(b"one", b"o\tne")), ("TOO_LARGE", b"x" * (fr.MAX_BYTES + 1)),
    ("BAD_HEADER", doc(head=HEAD.replace("round cq7k2m", "round cq7k2"))), ("BAD_HEADER", doc(head=HEAD.replace("mode round", "mode other"))),
    ("BAD_HEADER", doc(head=HEAD.replace(SHA, "g" * 40))), ("BAD_DATE", doc(head=HEAD.replace("2026-12-18", "2026-13-18"))),
    ("NO_SECTIONS", (HEAD + "\n").encode()), ("BAD_SECTION", doc(["## nonsense"])),
    ("BAD_SECTION", doc(sec("p-other", "wp"))), ("BAD_SECTION", doc(sec("p-approach-a", "wx"))),
    ("DUPLICATE_SECTION", doc(sec() + sec())), ("OUT_OF_ORDER", doc(sec("p-approach-a", "wc") + sec("p-approach-a", "wp"))),
    ("BAD_STATE", doc(["## p-approach-a wp: DONE, 0 named, 0 unreadable, recording off"])),
    ("STATE_HAS_NAMES", doc(["## p-approach-a wp: NO_REPORT, 1 named, 0 unreadable, recording off", "- `a.ts > S > b`"])),
    ("STATE_HAS_NAMES", doc(["## p-approach-a wp: PARSE, 0 named, 4 unreadable, recording off"])),
    ("BAD_NAME_LINE", doc(["## p-approach-a wp: READ, 1 named, 0 unreadable, recording off", "- a.ts > S > b"])),
    ("BAD_NAME", doc(sec(names=["a.ts > S > a`b"]))), ("BAD_NAME", doc(sec(names=["a.ts > S > a@b"]))), ("BAD_NAME", doc(sec(names=["a.ts > S > a::b"]))), ("BAD_NAME", doc(sec(names=["a.ts > S > a#1"]))),
    ("NAMES_NOT_SORTED", doc(sec(names=["a.ts > S > b", "a.ts > S > a"]))), ("NAMES_NOT_SORTED", doc(sec(names=["a.ts > S > a", "a.ts > S > a"]))),
    ("NAME_COUNT", doc(["## p-approach-a wp: READ, 2 named, 0 unreadable, recording off", "- `a.ts > S > a`"])),
    ("NAME_COUNT", doc(["## p-approach-a wp: READ, 0 named, 0 unreadable, recording off", "- `a.ts > S > a`"])),
    ("TOO_MANY_NAMES", doc(["## p-approach-a wp: READ, %d named, 0 unreadable, recording off" % (fr.MAX_NAMES + 1)] + ["- `a.ts > S > n%04d`" % i for i in range(fr.MAX_NAMES + 1)])),
]
for code, data in CASES:
    ok("refused %s" % code, refused(data, code))

ok("the file form accepts an escaped name and renders it back", fr.render_file(fr.parse_text(doc(sec(names=["a.ts > S > x\\x40user \\u2192 \\x60"])))) == doc(sec(names=["a.ts > S > x\\x40user \\u2192 \\x60"])))
ok("the file form rejects the same name written raw", refused(doc(sec(names=["a.ts > S > x@user"])), "BAD_NAME"))
# the refusal text never holds a byte of the input
try:
    fr.parse_text(doc(sec(names=["a.ts > S > ::add-mask::SECRET`x"])))
    leak = True
except fr.RowError as e:
    leak = "SECRET" in str(e) or "add-mask" in str(e)
ok("a refusal holds no byte of the input", not leak)

# ---- disk: the dir check
def tree(root, files=None, symlink=None):
    d = os.path.join(root, "docs", "results", "failures")
    os.makedirs(d)
    for n, data in (files or {}).items():
        open(os.path.join(d, n), "wb").write(data)
    return d


with tempfile.TemporaryDirectory() as t:
    ok("an absent dir is fine", run_cli("--check-dir", os.path.join(t, "docs", "results", "failures"))[0] == 0)
with tempfile.TemporaryDirectory() as t:
    d = tree(t, {"cq7k2m.md": good})
    ok("a good file passes the dir check", run_cli("--check-dir", d)[0] == 0)
for label, files in (("a bad name", {"x.md": good}), ("an empty file", {"cq7k2m.md": b""}), ("a mutated row", {"cq7k2m.md": good.replace(b"2 named", b"1 named")}),
                     ("a tag that is not the file name", {"cq0000.md": good}), ("a raw name with a backtick", {"cq7k2m.md": doc(sec(names=["a.ts > S > a`b"]))})):
    with tempfile.TemporaryDirectory() as t:
        d = tree(t, files)
        rc, out = run_cli("--check-dir", d)
        ok("the dir check goes red on %s" % label, rc == 2 and "refused" in out)
with tempfile.TemporaryDirectory() as t:
    d = tree(t, {"cq7k2m.md": good})
    os.symlink(os.path.join(d, "cq7k2m.md"), os.path.join(d, "cq0000.md"))
    ok("a symlink is refused", run_cli("--check-dir", d)[0] == 2)
with tempfile.TemporaryDirectory() as t:
    d = tree(t)
    os.mkdir(os.path.join(d, "sub"))
    ok("a subdirectory is refused", run_cli("--check-dir", d)[0] == 2)

# ---- carry-over: docs/results.md against docs/results/failures
def row(tier_job, arm, unexp, tag="cq7k2m", nr=False):
    stem = {"p-approach-a": ("p", "approach-a"), "p-paid-dosql": ("p", "paid-dosql"), "w-kind-a": ("w", "a"), "w-b-dosql": ("w", "b-dosql")}[tier_job]
    res = "**NOT RUN**" if nr else "**%d expected, %d unexpected of %d**, skipped 0." % (10, unexp, 10 + unexp)
    return "| #2548 X %s | Paid | 2026-12-18 | n/a | Main `abcdef12`, box `%s%s-b01`, mode round, SITE_KIND %s, ARMS wp wc wc-api | %s |" % (arm, tag, stem[0], stem[1], res)


def repo(rows, files=None):
    t = tempfile.mkdtemp(prefix="fr-test-")
    os.makedirs(os.path.join(t, "docs", "results"))
    open(os.path.join(t, "docs", "results.md"), "w").write("# Results\n\n" + "\n".join(rows) + "\n")
    if files is not None:
        d = tree(t, files)
    return t


def carry(rows, files=None):
    t = repo(rows, files)
    try:
        return run_cli("--check-repo", t)
    finally:
        import shutil
        shutil.rmtree(t)


ROWS = [row("p-approach-a", "wp", 3), row("p-approach-a", "wc", 0), row("p-approach-a", "wc-api", 0)]
FILE = doc(sec(names=["a.ts > S > one", "a.ts > S > two"], un=1) + sec("p-approach-a", "wc", "READ") + sec("p-approach-a", "wc-api", "READ"))
rc, out = carry(ROWS, {"cq7k2m.md": FILE})
ok("a round whose file carries every row passes, and the tag is listed as checked", rc == 0 and "cq7k2m" in out)
rc, out = carry(ROWS)
ok("a round with failures and NO file is red", rc == 2 and "FAILURES_MISSING" in out and "cq7k2m" in out)
rc, out = carry(ROWS, {})
ok("a round with failures and an empty failures dir is red", rc == 2 and "FAILURES_MISSING" in out)
rc, out = carry([row("p-approach-a", "wp", 0), row("p-approach-a", "wc", 0), row("p-approach-a", "wc-api", 0)])
ok("a round with no unexpected test needs no file", rc == 0)
rc, out = carry(ROWS, {"cq7k2m.md": doc(sec(names=["a.ts > S > one", "a.ts > S > two"], un=1) + sec("p-approach-a", "wc", "READ"))})
ok("a file that lacks the section of a row is red", rc == 2 and "SECTION_MISSING" in out)
rc, out = carry(ROWS, {"cq7k2m.md": FILE.replace(b"2 named, 1 unreadable", b"2 named, 0 unreadable").replace(b"- `a.ts > S > one`\n- `a.ts > S > two`\n", b"- `a.ts > S > one`\n- `a.ts > S > two`\n")})
ok("a file whose names plus unreadable fall short of the row is red", rc == 2 and "COUNT_MISMATCH" in out)
rc, out = carry(ROWS, {"cq7k2m.md": FILE.replace(b"- `a.ts > S > two`\n", b"").replace(b"2 named, 1 unreadable", b"1 named, 1 unreadable")})
ok("a file with one name row removed is red", rc == 2 and "COUNT_MISMATCH" in out)
rc, out = carry([row("p-approach-a", "wp", 4)] + ROWS[1:], {"cq7k2m.md": FILE})
ok("a row whose count grew past the file is red", rc == 2 and "COUNT_MISMATCH" in out)
rc, out = carry(ROWS, {"cq7k2m.md": FILE.replace(b"## p-approach-a wc: READ", b"## p-approach-a wc: NO_REPORT")})
ok("a NO_REPORT section does not satisfy a row of 0 unexpected unless the counts agree", rc == 0)
rc, out = carry([row("p-approach-a", "wp", 3, nr=True)] + ROWS[1:], {"cq7k2m.md": FILE})
ok("a row that reads NOT RUN is not count-checked", rc == 0)
rc, out = carry([row("p-approach-a", "wp", 3, tag="cq23hy")] + ROWS[1:], {})
ok("a known-gap tag (cq23hy) is listed by name and does not go red", rc == 0 and "known gaps" in out and "cq23hy" in out)
rc, out = carry([row("p-approach-a", "wp", 3, tag="cq0000")], {})
ok("a tag that is not a known gap is red", rc == 2)
ok("KNOWN_GAPS is the one round that ran before this check", fr.KNOWN_GAPS == ("cq23hy",))
mut = open(os.path.join(HERE, "..", "..", "docs", "results.md")).read()
rc, out = run_cli("--check-repo", os.path.join(HERE, "..", ".."))
ok("the repo today passes and lists its known gaps", rc == 0 and "known gaps" in out and "cq23hy" in out)

# A names file with no `form 2` is one of the files committed before #4781 and no other: a new file cannot leave out the recording word by leaving out the mark.
def old_form(tag):
    return ("# Failing tests of round %s: date 2026-12-18, main %s, mode round\n## p-approach-a wp: NO_REPORT, 0 named, 0 unreadable\n" % (tag, SHA)).encode()


def code_of(data):
    try:
        fr.parse_text(data)
    except fr.RowError as e:
        return e.code
    return None


ok("the old form with a tag that is not on the closed list is refused", code_of(old_form("cqzz99")) == "BAD_HEADER")
ok("the old form of a committed file is still read", code_of(old_form("cqjdbq")) is None)
ok("the closed list is the files committed in the old form", sorted(fr.OLD_FORM_TAGS) == "cq0xa2 cq5a23 cq61u7 cq9wye cqaxnr cqdfh0 cqftz7 cqjdbq cqlt7b cqn4zw cqvozi cqy1ys".split())
d = tempfile.mkdtemp()
with open(os.path.join(d, "cqzz99.md"), "wb") as f:
    f.write(old_form("cqzz99"))
rc, out = run_cli("--check-dir", d)
ok("--check-dir refuses a new file in the old form", rc == 2 and "BAD_HEADER" in out)
shutil.rmtree(d)

print("FAILURE ROWS TESTS: %d failing case(s)" % fails)
sys.exit(1 if fails else 0)

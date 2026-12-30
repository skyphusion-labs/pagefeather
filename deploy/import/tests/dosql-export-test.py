#!/usr/bin/env python3
"""Offline checks of deploy/import/dosql-to-mysqldump.py (skyphusion-labs/pagefeather#1750). No network beyond loopback.

  python3 -I deploy/import/tests/dosql-export-test.py

A stub serves /_mysqlexport from a real SQLite database with the same SQL as runtime/mysql-export.mjs.
The converter's dump goes through the REAL mysql-prepare.py; the values it parses (mysql-prepare's own
values()) must equal the source values: a table-driven set of hostile values and a seeded fuzz.
Completeness: a dropped row, a write during the copy, a changed column and a bad token each exit non-zero
naming the table and leave no dump. DOSQL_TOOL points the test at another copy of the tool (mutation runs).
Exit 0 only when all pass.
"""
import base64, importlib.util, json, os, random, re, sqlite3, subprocess, sys, tarfile, tempfile, threading
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlsplit, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
IMP = os.path.abspath(os.path.join(HERE, ".."))
TOOL = os.environ.get("DOSQL_TOOL") or os.path.join(IMP, "dosql-to-mysqldump.py")
PREP = os.path.join(IMP, "mysql-prepare.py")
spec = importlib.util.spec_from_file_location("prep", PREP)
prep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prep)
W = tempfile.mkdtemp()
os.chmod(W, 0o700)
fails = 0
TOKEN = "tok-" + "x" * 20


def ok(label, cond):
    global fails
    print(("PASS " if cond else "FAIL ") + label)
    if not cond:
        fails += 1


DDL = """-- native
CREATE TABLE `wp_posts` (
  `ID` bigint unsigned NOT NULL AUTO_INCREMENT,
  `post_content` longtext NOT NULL,
  `post_title` text,
  `score` double DEFAULT NULL,
  `raw` blob,
  PRIMARY KEY (`ID`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE `wp_options` (
  `option_id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `option_name` varchar(191) NOT NULL DEFAULT '',
  `option_value` longtext NOT NULL,
  PRIMARY KEY (`option_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE `wp_users` (
  `ID` bigint unsigned NOT NULL AUTO_INCREMENT,
  `user_login` varchar(60) NOT NULL DEFAULT '',
  `user_email` varchar(100) NOT NULL DEFAULT '',
  `display_name` varchar(250) NOT NULL DEFAULT '',
  `user_pass` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`ID`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE `wp_comments` (
  `comment_ID` bigint unsigned NOT NULL AUTO_INCREMENT,
  `comment_content` text NOT NULL,
  PRIMARY KEY (`comment_ID`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE `wp_empty` (
  `a` int NOT NULL
) ENGINE=InnoDB;
CREATE TABLE `wp_skyph_cache_versions` (
  `k` int NOT NULL
) ENGINE=InnoDB;
"""
open(os.path.join(W, "native.sql"), "w").write(DDL)


class Src:
    """A SQLite store plus the stub that serves it like mysql-export.mjs."""
    def __init__(self):
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.db.executescript("""
CREATE TABLE wp_posts (ID INTEGER PRIMARY KEY, post_content TEXT, post_title TEXT, score REAL, raw BLOB);
CREATE TABLE wp_options (option_id INTEGER PRIMARY KEY, option_name TEXT, option_value TEXT);
CREATE TABLE wp_empty (a INTEGER);
-- same columns as the native wp_users, in ANOTHER order (ernst M2)
CREATE TABLE wp_users (ID INTEGER PRIMARY KEY, user_pass TEXT, display_name TEXT, user_login TEXT, user_email TEXT);
CREATE TABLE wp_comments (comment_ID INTEGER PRIMARY KEY, comment_content TEXT);
CREATE TABLE wp_skyph_cache_versions (k INTEGER);
CREATE TABLE _wp_sqlite_mysql_information_schema (x TEXT);
CREATE TABLE other_prefix_t (y TEXT);
INSERT INTO _wp_sqlite_mysql_information_schema VALUES ('driver');
INSERT INTO other_prefix_t VALUES ('x');
INSERT INTO wp_skyph_cache_versions VALUES (7);
""")
        self.hostile_tables = False
        self.redirect_to = None
        self.drop_last = False   # serve one row short (an #519 miss)
        self.write_on_stats = 0  # insert a row at the Nth stats call
        self.stats_calls = 0
        self.token = TOKEN
        self.rename_col = False
        self.seen = []
        self.refuse = None
        src = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a): pass

            def do_GET(self):
                u = urlsplit(self.path)
                q = {k: v[0] for k, v in parse_qs(u.query).items()}
                src.seen.append((u.path, q.get("table")))
                if src.redirect_to:
                    self.send_response(302); self.send_header("location", src.redirect_to + "/x"); self.end_headers(); return
                if self.headers.get("x-spike-token") != src.token or u.path != "/_mysqlexport":
                    self.send_response(403); self.end_headers(); return
                db = src.db
                if src.refuse and q.get("table"):
                    b = json.dumps({"ok": False, "error": src.refuse}).encode()
                    self.send_response(400); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
                    return
                names = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
                if q.get("stats") == "1":
                    src.stats_calls += 1
                    if src.write_on_stats and src.stats_calls == src.write_on_stats:
                        db.execute("INSERT INTO wp_options (option_name, option_value) VALUES ('late', 'v')")
                    body = {"tables": {t: {"rows": db.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0], "maxRowid": db.execute(f'SELECT MAX(rowid) FROM "{t}"').fetchone()[0] or 0} for t in names}}
                else:
                    t, after, limit = q["table"], int(q["after"]), int(q["limit"])
                    cur = db.execute(f'SELECT rowid AS "__rowid", * FROM "{t}" WHERE rowid > ? ORDER BY rowid LIMIT ?', (after, limit))
                    cols = [d[0] for d in cur.description][1:]
                    raw = cur.fetchall()
                    if src.drop_last and t == "wp_options" and raw:
                        raw = raw[:-1]
                    rows = [[({"$b": base64.b64encode(v).decode()} if isinstance(v, bytes) else v) for v in r[1:]] for r in raw]
                    if src.rename_col and t == "wp_posts":
                        cols = [c if c != "score" else "score2" for c in cols]
                    body = {"table": t, "columns": cols, "after": after, "last": raw[-1][0] if raw else after, "n": len(rows), "done": len(rows) < limit, "rows": rows}
                b = json.dumps(body).encode()
                self.send_response(200); self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_port}"

    def close(self):
        self.srv.shutdown()


def convert(src, name, extra=(), env_token=None, page=3, tmp=None):
    out = os.path.join(W, name + ".sql")
    tf = os.path.join(W, "token")
    fd = os.open(tf, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, (TOKEN + "\n").encode()); os.close(fd)
    cmd = [sys.executable, "-I", TOOL, "--url", src.url, "--ddl", os.path.join(W, "native.sql"), "--out", out, "--page", str(page)]
    env = dict(os.environ)
    env.pop("SPIKE_TOKEN", None)
    env["DOSQL_TEST_LOOPBACK_HTTP"] = "1"
    env["TMPDIR"] = tmp or os.path.join(W, "tmp")
    os.makedirs(env["TMPDIR"], exist_ok=True)
    assert TOKEN not in " ".join(cmd)  # M6: the token is never in argv
    if env_token is None:
        cmd += ["--token-file", tf]
    else:
        env["SPIKE_TOKEN"] = env_token
    r = subprocess.run(cmd + list(extra), capture_output=True, text=True, env=env)
    return r, out


def prepared(dump, name):
    """Run the REAL mysql-prepare.py; return {table: [row...]} parsed with its own values()."""
    jl = os.path.join(W, name + ".jsonl")
    r = subprocess.run([sys.executable, "-I", PREP, dump, jl, "--prefix", "wp_", "--to-prefix", "wp_", "--flavour", "mysql", "--max-statement", "100000"], capture_output=True, text=True)
    if r.returncode != 0:
        return None, r.stderr
    got = {}
    for line in open(jl):
        st = json.loads(line)["sql"]
        if not st.startswith("INSERT"):
            continue
        head, _, body = st.partition(" VALUES ")
        t = head.rsplit("`", 2)[1]
        got.setdefault(t, []).extend(prep.values(body.encode("utf-8")))
    return got, ""


def as_bytes(v):
    """What a MySQL server holds for a source value, in prepare's ('s'|'n', bytes) form."""
    if v is None:
        return ("n", b"NULL")
    if isinstance(v, bytes):
        return ("n", b"0x" + v.hex().upper().encode()) if v else ("s", b"")
    if isinstance(v, str):
        return ("s", v.encode("utf-8"))
    if isinstance(v, int):
        return ("n", str(v).encode())
    return ("n", repr(v).encode())


HOSTILE_NAMED = {
    "quote": "'", "two quotes": "''", "backslash": "\\", "ends in backslash": "abc\\", "ends in backslash then quote word": "x\\' OR 1=1 -- \\",
    "backslash quote": "\\'", "double quote": "\"", "backtick": "`", "semicolon LF": ";\n", "LF dash comment": "a\n-- x", "LF hash": "a\n# x",
    "LF conditional": "a\n/*! SET @x=1 */;", "LF LOCK TABLES": "a\nLOCK TABLES `wp_posts` WRITE;", "NUL": "a\x00b", "CRLF": "a\r\nb", "ctrl-Z": "a\x1ab",
    "percent underscore": "%_ \\% \\_", "string NULL": "NULL", "string 0x41": "0x41", "string 1e5": "1e5", "string -0": "-0",
    "looks like a blob": '{"$b":"QQ=="}', "emoji": "\U0001F600 \U0001F9D1‍\U0001F4BB", "U+2028": "  ", "empty": "",
    "injection": "'); DROP TABLE wp_users; -- ", "injection ending in backslash": "'); DROP TABLE wp_users; -- \\",
    "serialized php with origin": 'a:2:{s:3:"url";s:23:"https://old.example.org";s:4:"name";s:5:"it\'s\\";}',
    "all of it": "'\\\"`;\n\r\x00\x1a-- #/*!%_NULL0x41\\",
}
HOSTILE = list(HOSTILE_NAMED.values()) + ["plain", "café 中文", "tab\there", "(1,2),(3,4);", "'" * 5, "\\" * 7 + "'"]
BLOBS = [b"", b"\x00", b"\x00\x01\xff'\\\"\n\r\x1a", bytes(range(256))]
NUMS = [0, 1, -1, 2**53 - 1, -(2**53 - 1), 1.5, -0.0, 1e20, 1.5e-07, 0.1, 123456789.123456789, 1.0]
DDLCOLS = {"wp_posts": ["ID", "post_content", "post_title", "score", "raw"], "wp_options": ["option_id", "option_name", "option_value"],
           "wp_users": ["ID", "user_login", "user_email", "display_name", "user_pass"], "wp_comments": ["comment_ID", "comment_content"]}
EMAIL, HASH = "victim@example.org", "$P$B0000000000000000000000000000/"


def fill(src, rows_posts, rows_opts, hostile=()):
    for r in rows_posts:
        src.db.execute("INSERT INTO wp_posts (post_content, post_title, score, raw) VALUES (?,?,?,?)", r)
    for r in rows_opts:
        src.db.execute("INSERT INTO wp_options (option_name, option_value) VALUES (?,?)", r)
    for i, h in enumerate(hostile):  # a hostile value in a comment body and a user display name too
        src.db.execute("INSERT INTO wp_comments (comment_content) VALUES (?)", (h,))
        src.db.execute("INSERT INTO wp_users (user_pass, display_name, user_login, user_email) VALUES (?,?,?,?)", (HASH, h, f"u{i}", EMAIL))
    src.db.commit()


def expect(src, t):
    """Source rows in the NATIVE column order, selected by name."""
    return [[as_bytes(v) for v in r] for r in src.db.execute(f'SELECT {",".join(DDLCOLS[t])} FROM "{t}" ORDER BY rowid')]


def no_work_left():
    d = os.path.join(W, "tmp")
    return not os.path.isdir(d) or not os.listdir(d)


def roundtrip(src, label):
    r, out = convert(src, label)
    ok(f"{label}: converter exits 0", r.returncode == 0)
    if r.returncode != 0:
        print(r.stderr[-400:])
        return
    got, err = prepared(out, label)
    ok(f"{label}: the real mysql-prepare.py accepts the dump", got is not None)
    if got is None:
        print(err[-400:])
        return
    for t in DDLCOLS:
        want = expect(src, t)
        ok(f"{label}: {t} every value round-trips in its own column ({len(want)} rows)", got.get(t, []) == want)
    ok(f"{label}: an empty table stays empty", "wp_empty" not in got)
    raw = open(out, "rb").read()
    ok(f"{label}: no raw NUL, CR or ^Z in the dump (all escaped)", b"\0" not in raw and b"\r" not in raw and b"\x1a" not in raw)
    ok(f"{label}: every INSERT is one line (a raw newline would split it)", all(l.startswith((b"INSERT INTO ", b"DROP TABLE", b"CREATE TABLE", b"-- ", b")", b"  ", b"/*")) or not l for l in raw.split(b"\n")))
    ok(f"{label}: no user e-mail, hash or token in the report or errors (M5, M6)", not any(x in r.stdout + r.stderr for x in (EMAIL, HASH, TOKEN)))
    ok(f"{label}: the report counts rows", json.loads(r.stdout)["per_table"]["wp_posts"] == len(expect(src, "wp_posts")))


# 1. table-driven hostile values, each one in a post title, a comment body and a user display name (M1)
s = Src()
fill(s, [(h, h, None, None) for h in HOSTILE] + [("b", "b", None, b) for b in BLOBS] + [("n", "n", n, None) for n in NUMS],
     [(f"opt{i}", h) for i, h in enumerate(HOSTILE)], HOSTILE)
roundtrip(s, "table")
# The export wrapper feeds the same converter into the transfer archive.
# Run this against the shipped wrapper, even when DOSQL_TOOL is a mutant.
upload = os.path.join(W, "attachment.txt")
with open(upload, "wb") as fh:
    fh.write(b"media fixture")
content = os.path.join(W, "wp-content.tar.gz")
with tarfile.open(content, "w:gz") as tar:
    tar.add(upload, arcname="wp-content/uploads/attachment.txt")
bundle = os.path.join(W, "site-transfer.tar.gz")
env = dict(os.environ, VARIANT="b-dosql", URL=s.url, NATIVE_DDL=os.path.join(W, "native.sql"),
           CONTENT=content, SPIKE_TOKEN=TOKEN, DOSQL_TEST_LOOPBACK_HTTP="1", OUT=bundle,
           WP_TABLE_PREFIX="wp_")
proc = subprocess.run([os.path.join(IMP, "..", "export.sh")], capture_output=True, text=True, env=env)
ok("SQLite export writes a transfer bundle without printing the source token", proc.returncode == 0 and TOKEN not in proc.stdout + proc.stderr)
if proc.returncode == 0:
    unpacked = os.path.join(W, "from-bundle")
    extract = subprocess.run([sys.executable, "-I", os.path.join(IMP, "transfer-bundle.py"),
                              "unpack", bundle, unpacked], capture_output=True, text=True)
    ok("SQLite export bundle passes integrity checks", extract.returncode == 0)
    if extract.returncode == 0:
        got, err = prepared(os.path.join(unpacked, "database.sql"), "export-wrapper")
        ok("SQLite export transfers every application row", got is not None and all(got[t] == expect(s, t) for t in DDLCOLS))
        with tarfile.open(os.path.join(unpacked, "wp-content.tar.gz")) as tar:
            ok("SQLite export keeps the upload bytes", tar.extractfile("wp-content/uploads/attachment.txt").read() == b"media fixture")
else:
    print(proc.stderr[-400:])
for name, h in HOSTILE_NAMED.items():
    row = s.db.execute("SELECT display_name FROM wp_users WHERE display_name = ?", (h,)).fetchone()
    ok(f"named value present in the fixture: {name}", row is not None)
# the named M1 breaking case, on its own: a value ending in a backslash
s1 = Src()
fill(s1, [("tail\\", "tail\\", None, None), ("next", "next", None, None)], [("k", "v\\")], ["x\\", "y"])
r, out = convert(s1, "backslash")
got, err = prepared(out, "backslash")
ok("M1 a value ending in a backslash: the next value and the row count are intact", got is not None and got["wp_posts"] == expect(s1, "wp_posts") and len(got["wp_posts"]) == 2 and got["wp_users"] == expect(s1, "wp_users"))
s1.close()
# a text value is a string whatever it looks like; a number that is not one stops the run
r, out = convert(s, "filter")
dump = open(out).read()
ok("M1 the texts NULL, 0x41, 1e5, -0 and the blob lookalike are quoted strings", "'NULL'" in dump and "'0x41'" in dump and "'1e5'" in dump and "'-0'" in dump and "'{\"$b\":\"QQ==\"}'" in dump)
ok("driver, foreign-prefix and cache-versions tables are not in the dump", "_wp_sqlite_" not in dump and "other_prefix_t" not in dump and "INSERT INTO `wp_skyph_cache_versions`" not in dump and "DROP TABLE IF EXISTS `wp_skyph_cache_versions`" not in dump)
rep = json.loads(r.stdout)["not_moved"]
ok("the report lists what did not move, with the reason", rep.get("other_prefix_t") == "outside the prefix" and rep.get("_wp_sqlite_mysql_information_schema") == "driver table" and rep.get("wp_skyph_cache_versions") == "excluded")
ok("the dump is mode 600", (os.stat(out).st_mode & 0o777) == 0o600)
ok("M5 no work directory left under $TMPDIR", no_work_left())
ok("the token is not in the dump", TOKEN not in dump)
r, out = convert(s, "tables", ["--tables", "wp_options"])
ok("--tables moves only that table", r.returncode == 0 and "DROP TABLE IF EXISTS `wp_posts`" not in open(out).read() and "DROP TABLE IF EXISTS `wp_options`" in open(out).read())
r, out = convert(s, "envtok", env_token=TOKEN)
ok("the token from SPIKE_TOKEN works", r.returncode == 0)
s.close()

# 2. seeded fuzz over the dangerous alphabet
rnd = random.Random(1750)
alpha = ["'", "\\", "\0", "\n", "\r", "\x1a", '"', "`", ";", "-", "/", "*", "%", "_", "(", ")", ",", "a", "b", " ", "é", "中", "\U0001F600", "x27", "0x", "NULL"]
s = Src()
fz = ["".join(rnd.choice(alpha) for _ in range(rnd.randint(0, 40))) for _ in range(300)]
fill(s, [(a, a, None, bytes(rnd.randrange(256) for _ in range(rnd.randint(0, 16)))) for a in fz], [(f"f{i}", a) for i, a in enumerate(fz)], fz)
roundtrip(s, "fuzz")
s.close()

# 3. M3: a source table named with a backtick or "; DROP" is never written, never requested; it is in the report
s = Src()
fill(s, [("a", "a", None, None)], [("o", "v")])
for bad in ("wp_x`y", "wp_x; DROP TABLE wp_users", "wp_x\nz"):
    s.db.execute('CREATE TABLE "%s" (c TEXT)' % bad.replace('"', '""')); s.db.execute('INSERT INTO "%s" VALUES (\'q\')' % bad)
s.db.commit()
r, out = convert(s, "badnames")
rp = json.loads(r.stdout)["not_moved"] if r.returncode == 0 else {}
ok("M3 odd table names: exit 0, not in the dump, listed in the report", r.returncode == 0 and "DROP TABLE wp_users" not in open(out).read() and "wp_x`y" not in open(out).read() and len([k for k, v in rp.items() if v.startswith("name is not")]) == 3)
ok("M3 odd table names are never requested from the source", all(t is None or re.match(r"^[A-Za-z0-9_]+$", t) for _, t in s.seen))
s.close()

# 4. M2 and completeness: each defect exits non-zero, names the table, leaves no dump
def defect(label, setup, table, extra=()):
    s = Src()
    fill(s, [("a", "a", None, None)] * 5, [(f"o{i}", "v") for i in range(7)])
    setup(s)
    r, out = convert(s, label, extra)
    ok(f"{label}: exits non-zero", r.returncode != 0)
    ok(f"{label}: names {table}", table in r.stderr)
    ok(f"{label}: no dump left", not os.path.exists(out) and not os.path.exists(out + ".part"))
    ok(f"{label}: no work directory left", no_work_left())
    s.close()

def lacks_col(s):
    s.db.execute("ALTER TABLE wp_users DROP COLUMN user_email"); s.db.commit()
def lacks_table(s):
    s.db.execute("CREATE TABLE wp_plugin_t (z TEXT)"); s.db.execute("INSERT INTO wp_plugin_t VALUES ('q')"); s.db.commit()
defect("missed-row", lambda s: setattr(s, "drop_last", True), "wp_options")
defect("write-during-copy", lambda s: setattr(s, "write_on_stats", 2), "wp_options")
defect("column-renamed", lambda s: setattr(s, "rename_col", True), "wp_posts")
defect("column-missing", lacks_col, "wp_users")
defect("no-native-ddl", lacks_table, "wp_plugin_t")
def big(s):
    s.db.execute("INSERT INTO wp_empty VALUES (9007199254740993)"); s.db.commit()
defect("M4-integer-beyond-2^53", big, "integer")

# pagefeather#5166: a TEXT value that is not UTF-8 stops with the table and the column.
defect("refused-by-the-export", lambda s: setattr(s, "refuse", "table wp_posts, column post_title, rowid 3: a TEXT value is not valid UTF-8"), "table wp_posts, column post_title, rowid 3")
snap = os.path.join(W, "snapshot.sqlite")
db = sqlite3.connect(snap)
db.executescript("CREATE TABLE wp_options (option_id INTEGER PRIMARY KEY, option_name TEXT, option_value TEXT);"
                 "INSERT INTO wp_options VALUES (1, 'a', 'b'), (2, 'c', CAST(x'78c3' AS TEXT));")
db.commit(); db.close()
out = os.path.join(W, "snapshot.sql")
r = subprocess.run([sys.executable, "-I", TOOL, "--sqlite", snap, "--ddl", os.path.join(W, "native.sql"), "--out", out, "--tables", "wp_options"],
                   capture_output=True, text=True, env=dict(os.environ, TMPDIR=os.path.join(W, "tmp")))
ok("snapshot: a bad TEXT value stops, names the table, column and row, leaves no dump",
   r.returncode != 0 and "table wp_options, column option_value, row 2" in r.stderr and "Traceback" not in r.stderr and not os.path.exists(out))

# 5. M6 and M5: refusals, a redirect, a kill
s = Src()
fill(s, [("a", "a", None, None)], [("o", "v")])
s.token = "other"
r, out = convert(s, "badtoken")
ok("a refused token exits non-zero, no dump, no token in the output", r.returncode != 0 and not os.path.exists(out) and TOKEN not in r.stderr + r.stdout)
s.token = TOKEN
envn = {k: v for k, v in os.environ.items() if k != "SPIKE_TOKEN"}
base = [sys.executable, "-I", TOOL, "--ddl", os.path.join(W, "native.sql"), "--out", os.path.join(W, "x.sql")]
r = subprocess.run(base + ["--url", s.url], capture_output=True, text=True, env=dict(envn, DOSQL_TEST_LOOPBACK_HTTP="1"))
ok("no token given: exits non-zero", r.returncode != 0 and "no spike token" in r.stderr)
for url in ("http://example.com", s.url):  # the second is loopback http WITHOUT the test switch
    r = subprocess.run(base + ["--url", url, "--token-file", os.path.join(W, "token")], capture_output=True, text=True, env=envn)
    ok(f"M6 plain http is refused ({url.split(':')[0]}://...)", r.returncode != 0 and "https" in r.stderr and not os.path.exists(os.path.join(W, "x.sql")))
loose = os.path.join(W, "loose"); open(loose, "w").write(TOKEN)
os.chmod(loose, 0o644)
r = subprocess.run(base + ["--url", s.url, "--token-file", loose], capture_output=True, text=True, env=dict(envn, DOSQL_TEST_LOOPBACK_HTTP="1"))
ok("M6 a token file that is not mode 600 is refused", r.returncode != 0 and "mode 600" in r.stderr and TOKEN not in r.stderr)
# F1: a pre-made 644 .part and a hard-linked .part are never reused: the dump is new, mode 600, one link
fx = os.path.join(W, "f1"); os.makedirs(fx)
pre = os.path.join(fx, "dump.sql.part"); open(pre, "w").write("PRE")
os.chmod(pre, 0o644)
leak = os.path.join(fx, "other-name"); os.link(pre, leak)
tf1 = os.path.join(W, "token")
r = subprocess.run([sys.executable, "-I", TOOL, "--url", s.url, "--ddl", os.path.join(W, "native.sql"), "--out", os.path.join(fx, "dump.sql"), "--token-file", tf1],
                   capture_output=True, text=True, env=dict(envn, DOSQL_TEST_LOOPBACK_HTTP="1", TMPDIR=os.path.join(W, "tmp")))
st = os.stat(os.path.join(fx, "dump.sql")) if os.path.exists(os.path.join(fx, "dump.sql")) else None
ok("F1 a 644 / hard-linked .part: the dump is mode 600 with one link, or the run failed", r.returncode != 0 or (st and st.st_mode & 0o777 == 0o600 and st.st_nlink == 1))
ok("F1 the pre-made file is not written into and holds no rows", open(leak).read() == "PRE")
ok("F1 no .part left but the pre-made one", sorted(os.listdir(fx)) == ["dump.sql", "dump.sql.part", "other-name"])
# F2: with the switch ON only the literal loopback hosts pass; no connect is made for the others
env_on = dict(envn, DOSQL_TEST_LOOPBACK_HTTP="1")
for url in ("http://name.invalid", "http://127.0.0.1@name.invalid", "http://evil.example@127.0.0.1:9", "http://localhost:9", "http://LOCALHOST:9", "http://127.0.0.2:9", "http://[::ffff:127.0.0.1]:9", "http://0.0.0.0:9"):
    r = subprocess.run(base + ["--url", url, "--token-file", tf1], capture_output=True, text=True, env=env_on)
    ok(f"F2 switch ON still refuses {url}", r.returncode != 0 and ("https" in r.stderr or "user name" in r.stderr) and "could not read" not in r.stderr)
r = subprocess.run(base + ["--url", "https://user:pw@name.invalid", "--token-file", tf1], capture_output=True, text=True, env=envn)
ok("F2 userinfo is refused and the password is not printed", r.returncode != 0 and "pw" not in r.stderr + r.stdout and "Traceback" not in r.stderr)
# F2: an http_proxy variable is ignored: a proxy stub receives nothing, the request reaches the source
px = Src()
r, out = convert(s, "proxy")
rp = subprocess.run([sys.executable, "-I", TOOL, "--url", s.url, "--ddl", os.path.join(W, "native.sql"), "--out", os.path.join(W, "px.sql"), "--token-file", tf1],
                    capture_output=True, text=True, env=dict(env_on, http_proxy=px.url, HTTP_PROXY=px.url, TMPDIR=os.path.join(W, "tmp")))
ok("F2 an http_proxy is ignored: the run works and the proxy stub saw nothing", rp.returncode == 0 and px.seen == [])
px.close()
# a 302 to another origin: the second origin receives no request at all
other = Src()
s.redirect_to = other.url
r, out = convert(s, "redirect")
ok("M6 a 302 is an error and the other origin is never contacted", r.returncode != 0 and other.seen == [] and TOKEN not in r.stderr + r.stdout)
s.redirect_to = None
other.close()
# a kill in the middle: no work file stays under $TMPDIR, no dump
import signal, time
slow = Src()
fill(slow, [("a" * 50, "a", None, None)] * 40, [("o", "v")])
orig_get = slow.srv.RequestHandlerClass.do_GET
def slow_get(self):
    if "table=" in self.path:
        time.sleep(1.0)
    orig_get(self)
slow.srv.RequestHandlerClass.do_GET = slow_get
tmpd = os.path.join(W, "killtmp"); os.makedirs(tmpd)
tf = os.path.join(W, "token")
env = dict(envn, DOSQL_TEST_LOOPBACK_HTTP="1", TMPDIR=tmpd)
for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    kout = os.path.join(W, "killed.sql")
    pr = subprocess.Popen([sys.executable, "-I", TOOL, "--url", slow.url, "--ddl", os.path.join(W, "native.sql"), "--out", kout, "--token-file", tf, "--page", "2"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    seen_work = False
    for _ in range(100):
        if os.listdir(tmpd):
            seen_work = True
            break
        time.sleep(0.05)
    time.sleep(0.3)
    pr.send_signal(sig)
    pr.wait(timeout=20)
    ok(f"M5 {sig.name} mid-export: the work directory existed, is gone, no dump", seen_work and os.listdir(tmpd) == [] and not os.path.exists(kout) and not os.path.exists(kout + ".part") and pr.returncode != 0)
slow.close()
s.close()

import shutil
shutil.rmtree(W, ignore_errors=True)
print("FAILURES: %d" % fails if fails else "all passed")
sys.exit(1 if fails else 0)

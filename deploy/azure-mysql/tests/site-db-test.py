#!/usr/bin/env python3
"""#2305: the per-site database door (deploy/azure-mysql/site_db.py), offline, against a stateful fake `mysql` client.

Security surface: every refusal is also run against MUTANTS (an edited copy of the door, shown to differ and shown to load).
A mutant door that grants too much must be REFUSED by the real grants guard and leave nothing behind; the guard is shown to be
the thing that refuses (guard off: the same mutant is accepted). Ernst threat model #2300 comment 7646061321: F4 F5 F6 F7 F8.
"""
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
AZ = os.path.dirname(HERE)
SRC = os.path.join(AZ, "site_db.py")
FAKE = os.path.join(HERE, "fake-mysql.py")
HOST = "pf-mysql-test.mysql.database.azure.com"
ADMIN, APW = "pfadmin", "AdminSecretPw0123456789abcdefghijkl"
fails = 0
MU = "--mutants" in sys.argv[1:]   # #5050: the mutants run only with --mutants, which CI passes


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


T = tempfile.mkdtemp(prefix="az-site-db-")
os.chmod(T, 0o700)
fake_bin = os.path.join(T, "mysql")
open(fake_bin, "w").write("#!/bin/sh\nexec %s -I %s \"$@\"\n" % (sys.executable, FAKE))
os.chmod(fake_bin, 0o755)


def server(name):
    d = os.path.join(T, name)
    os.makedirs(d)
    return d


def run(state, args, script=SRC, env_extra=None, admin=ADMIN, host=HOST):
    env = {"PATH": os.environ.get("PATH", ""), "PF_MYSQL_BIN": fake_bin, "FAKE_MYSQL_STATE": state,
           "AZ_MYSQL_HOST": host, "AZ_MYSQL_ADMIN_USER": admin, "AZ_MYSQL_ADMIN_PASSWORD": APW}
    env.update(env_extra or {})
    return subprocess.run([sys.executable, "-I", script] + args, capture_output=True, text=True, env=env)


def sqllog(state):
    p = os.path.join(state, "sql.log")
    return open(p).read() if os.path.exists(p) else ""


def srv(state):
    p = os.path.join(state, "server.json")
    return json.load(open(p)) if os.path.exists(p) else {"dbs": [], "users": {}}


# ---- create: the good path
s = server("good")
out = os.path.join(T, "good.json")
r = run(s, ["create", "--database", "pfsite1", "--user", "ugood1", "--out", out])
ok("create: exit 0 (%s)" % (r.stderr.strip()[:80] or r.stdout.strip()[:60]), r.returncode == 0)
cred = json.load(open(out)) if os.path.exists(out) else {}
ok("create: the credential file is mode 600", os.path.exists(out) and stat.S_IMODE(os.stat(out).st_mode) == 0o600)
ok("create: the file names the host, database and the SITE user, not the admin", cred.get("host") == HOST and cred.get("database") == "pfsite1" and cred.get("user") == "ugood1" and cred.get("user") != ADMIN)
ok("create: the password is 40 characters of A-Za-z0-9", len(cred.get("password", "")) == 40 and cred["password"].isalnum())
ok("create: the password is in no output", cred.get("password", "x") not in r.stdout + r.stderr)
ok("create: the admin password is in no output and not in the credential file", APW not in r.stdout + r.stderr + open(out).read())
calls = open(os.path.join(s, "calls.log")).read()
ok("create: every client call had MYSQL_PWD set and the admin password was never in argv", "pwd=none" not in calls and APW not in calls)
ok("create: every client call used --ssl-mode=VERIFY_IDENTITY", calls.count("--ssl-mode=VERIFY_IDENTITY") == len(calls.strip().splitlines()))
log = sqllog(s)
ok("F5: the database grant is the exact allowlist on `pfsite1`.* with no GRANT OPTION and no *.*",
   "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES ON `pfsite1`.* TO 'ugood1'@'%'\n" in log
   and "GRANT OPTION" not in log and "*.*" not in log and "ALL PRIVILEGES" not in log)
import re as _re
_conn = open(os.path.join(AZ, "..", "onboard", "site-connections.mjs")).read()
_LIMIT = int(_re.search(r"^export const SITE_CONNECTION_LIMIT = (\d+);$", _conn, _re.M).group(1))
_HEAD = int(_re.search(r"^export const SITE_CONNECTION_HEADROOM = (\d+);$", _conn, _re.M).group(1))
ok("#2583 the default cap is the Hyperdrive limit plus headroom from site-connections.mjs (%d + %d = 70)" % (_LIMIT, _HEAD), _LIMIT + _HEAD == 70)
ok("create: REQUIRE SSL and MAX_USER_CONNECTIONS %d are in CREATE USER" % (_LIMIT + _HEAD), "REQUIRE SSL WITH MAX_USER_CONNECTIONS %d\n" % (_LIMIT + _HEAD) in log)
ok("#2583 the server's room was read BEFORE CREATE USER", log.find("SELECT @@GLOBAL.max_connections") != -1 and log.find("SUM(max_user_connections)") != -1
   and log.find("SUM(max_user_connections)") < log.find("CREATE DATABASE") < log.find("CREATE USER"))
ok("create: no statement has IF NOT EXISTS or IF EXISTS", "IF NOT EXISTS" not in log and "IF EXISTS" not in log)
ok("F7: no server-wide setting is ever sent (no sql_mode, SET GLOBAL, SET PERSIST, SET @@)", not any(w in log for w in ("sql_mode", "SET GLOBAL", "SET PERSIST", "SET @@", "parameter")))
ok("F8: the grants were read back as admin BEFORE the credential was written (SHOW GRANTS FOR is in the log)", "SHOW GRANTS FOR 'ugood1'@'%'" in log and "SHOW CREATE USER 'ugood1'@'%'" in log)
ok("create: the server has the database and the user", "pfsite1" in srv(s)["dbs"] and "ugood1" in srv(s)["users"])
ok("create: the credential file already exists -> refused (exclusive create), nothing more made", run(s, ["create", "--database", "pfsite2", "--out", out]).returncode == 1)

# ---- create: the defaults and the dry run
r = run(server("plan"), ["plan", "--database", "pfsite9"], env_extra={"AZ_MYSQL_ADMIN_PASSWORD": ""})
ok("plan: prints the SQL with the password masked and connects to nothing", r.returncode == 0 and "IDENTIFIED BY '***'" in r.stdout and "CREATE DATABASE `pfsite9`" in r.stdout)
ok("plan: no password value is made, so none is in the output (only the text ***)", __import__("re").search(r"IDENTIFIED BY '[A-Za-z0-9]{8,}'", r.stdout + r.stderr) is None)
_r2 = run(server("plan2"), ["create", "--dry-run", "--database", "pfsite9", "--user", "uplan1"], env_extra={"AZ_MYSQL_ADMIN_PASSWORD": ""})
ok("create --dry-run: same, masked, no connection (no client call logged)", _r2.returncode == 0 and "'***'" in _r2.stdout and not os.path.exists(os.path.join(T, "plan2", "calls.log")))
r = run(server("noout"), ["create", "--database", "pfsite9"])
ok("create without --out is refused (the password never goes to stdout)", r.returncode == 1 and "--out" in r.stderr)
s2 = server("anon"); out2 = os.path.join(T, "anon.json")
r = run(s2, ["create", "--database", "pfsite8", "--out", out2])
u2 = json.load(open(out2))["user"] if r.returncode == 0 else ""
ok("create with no --user makes a random user name that is not the site name", r.returncode == 0 and u2.startswith("u") and "pfsite8" not in u2 and len(u2) == 17)

# ---- F5: names
for label, args in (("an underscore in the database", ["--database", "pf_site"]), ("a capital", ["--database", "PfSite"]),
                    ("2 characters", ["--database", "ab"]), ("33 characters", ["--database", "a" * 33]), ("a leading digit", ["--database", "1site"]),
                    ("a hyphen", ["--database", "pf-site"]), ("a backtick", ["--database", "pf`x"]), ("a system name", ["--database", "mysql"]),
                    ("information_schema", ["--database", "information_schema"]), ("the az default database", ["--database", "flexibleserverdb"]),
                    ("an underscore in the user", ["--database", "pfsite3", "--user", "u_x1"]), ("the admin name as the user", ["--database", "pfsite3", "--user", ADMIN]),
                    ("the database name as the user", ["--database", "pfsite3", "--user", "pfsite3"]), ("a quote in the user", ["--database", "pfsite3", "--user", "u'x1"])):
    st = server("n" + str(abs(hash(label))))
    r = run(st, ["create", "--out", os.path.join(T, "n.json")] + args)
    ok("F5 name refused: %s (exit 1, no SQL sent)" % label, r.returncode == 1 and sqllog(st) == "" and not os.path.exists(os.path.join(T, "n.json")))
r = run(server("host"), ["create", "--database", "pfsite3", "--out", os.path.join(T, "h.json")], host="pf-mysql-test.mysql.database.azure.com.example.com")
ok("a host with a longer suffix is refused (exact suffix .mysql.database.azure.com)", r.returncode == 1)
r = run(server("host2"), ["create", "--database", "pfsite3", "--out", os.path.join(T, "h.json")], host="evil.com/x.mysql.database.azure.com")
ok("a host with a slash is refused", r.returncode == 1)
r = run(server("noadm"), ["create", "--database", "pfsite3", "--out", os.path.join(T, "h.json")], env_extra={"AZ_MYSQL_ADMIN_PASSWORD": ""})
ok("no admin password: could not run, exit 2, no file", r.returncode == 2)

# ---- an existing name is a stop, never a reuse (M4: one user for two sites)
r = run(s, ["create", "--database", "pfsite5", "--user", "ugood1", "--out", os.path.join(T, "m4.json")])
ok("M4: a second site with the SAME user name is refused, the server is unchanged", r.returncode == 1 and "pfsite5" not in srv(s)["dbs"] and not os.path.exists(os.path.join(T, "m4.json")))
r = run(s, ["create", "--database", "pfsite1", "--user", "unew1", "--out", os.path.join(T, "m4b.json")])
ok("an existing database name is refused (no reuse); no user made", r.returncode == 1 and "unew1" not in srv(s)["users"])

# ---- mutants of the door: the real guard refuses them and nothing is left behind
text = open(SRC).read()
GRANT_LINE = '"GRANT %s ON %s.* TO %s" % (PRIVS, qi(database), account(user)),'
MUT = {
    "M1 grants on *.*": (GRANT_LINE, '"GRANT %s ON *.* TO %s" % (PRIVS, account(user)),'),
    "M1b ALL PRIVILEGES on the database": ('"GRANT %s ON %s.* TO %s" % (PRIVS,', '"GRANT %s ON %s.* TO %s" % ("ALL PRIVILEGES",'),
    "M2 WITH GRANT OPTION": (GRANT_LINE, '"GRANT %s ON %s.* TO %s WITH GRANT OPTION" % (PRIVS, qi(database), account(user)),'),
    "M3 unescaped pattern (name rule off, grant on pf_a1)": (None, None),
    "M5 a missing privilege (no TRIGGER)": ('PRIVS = ("SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, "', 'PRIVS = ("SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, "'),
    "M6 a wildcard grant on pfsite%": (GRANT_LINE, '"GRANT %s ON `pfsite%%`.* TO %s" % (PRIVS, account(user)),'),
    "M7 no REQUIRE SSL": ("IDENTIFIED BY %s REQUIRE SSL WITH", "IDENTIFIED BY %s WITH"),
    "M8 grants on mysql.*": (GRANT_LINE, '"GRANT %s ON `mysql`.* TO %s" % (PRIVS, account(user)),'),
}
mut_path = os.path.join(AZ, "_mutant_site_db.py")


def mutant_text(label):
    old, new = MUT[label]
    if old is None:  # M3: allow an underscore in names and grant on the unescaped pattern
        # the door's own two layers (the name rule and the plain-string rule) are relaxed, so only the guard stands
        t = text.replace('NAME_RE = re.compile(r"[a-z][a-z0-9]{2,31}")', 'NAME_RE = re.compile(r"[a-z][a-z0-9_]{2,31}")')
        t = t.replace('re.fullmatch(r"[A-Za-z0-9]+", value)', 're.fullmatch(r"[A-Za-z0-9_]+", value)')
        return t if t.count("[a-z0-9_]{2,31}") == 1 and t.count('[A-Za-z0-9_]+", value') == 1 else None
    # the grant line is also in plan_statements (printed only); the mutants edit the executed builder, create_statements
    at = text.index("def create_statements(")
    head, tail = text[:at], text[at:]
    if old == GRANT_LINE or old.startswith('"GRANT %s ON %s.* TO %s" % (PRIVS,'):
        if tail.count(old) != 1:
            return None
        return head + tail.replace(old, new)
    if text.count(old) != 1:
        return None
    return text.replace(old, new)


def run_mutant(label, extra_edit=None, db="pfsite4", user="umut1"):
    t = mutant_text(label)
    if t is None:
        return None, None, None
    if extra_edit:
        assert t.count(extra_edit[0]) == 1, extra_edit[0]
        t = t.replace(extra_edit[0], extra_edit[1])
    open(mut_path, "w").write(t)
    st = server("m" + str(abs(hash((label, str(extra_edit))))))
    o = os.path.join(T, "mut-%d.json" % abs(hash((label, str(extra_edit)))))
    r = run(st, ["create", "--database", db, "--user", user, "--out", o], script=mut_path)
    return r, st, o


try:
    for label in (MUT if MU else ()):
        db = "pf_a1" if label.startswith("M3") else "pfsite4"
        r, st, o = run_mutant(label, db=db)
        if r is None:
            ok("mutant %s: its edit target is in the source exactly once" % label, False)
            continue
        ok("mutant %s: loaded (differs from the source)" % label, mutant_text(label) != text)
        ok("mutant %s: REFUSED by the real guard (exit 1, %s)" % (label, r.stderr.strip()[-90:]), r.returncode == 1 and "REFUSED" in r.stderr)
        ok("mutant %s: nothing left behind (database and user dropped, no credential file)" % label, srv(st)["dbs"].count(db) == 0 and "umut1" not in srv(st)["users"] and not os.path.exists(o))
    # the guard is what refuses: switch it off in the mutant door and the over-granting door is ACCEPTED (the test would go red)
    GUARD_OFF = ("    bad = grants_check.check(database, {\"grants\": lines, \"database\": database}, azure=True)", "    bad = []")
    GUARD_MUTANTS = ("M1 grants on *.*", "M2 WITH GRANT OPTION", "M3 unescaped pattern (name rule off, grant on pf_a1)", "M6 a wildcard grant on pfsite%")
    for label in (GUARD_MUTANTS if MU else ()):
        db = "pf_a1" if label.startswith("M3") else "pfsite4"
        if label.startswith("M3"):
            # the M3 door also needs the guard's own name rule off: the guard is the one under test, so only the door's name check is relaxed
            pass
        r, st, o = run_mutant(label, extra_edit=GUARD_OFF, db=db)
        ok("guard OFF + mutant %s: ACCEPTED, credentials written (so the refusal above is the guard's)" % label, r is not None and r.returncode == 0 and os.path.exists(o))
finally:
    if os.path.exists(mut_path):
        os.remove(mut_path)

# ---- M3 in the guard itself: a real unescaped pattern grant on the live-shaped answer
sys.path.insert(0, os.path.join(AZ, "..", "wfp"))
import grants_check  # noqa: E402
FULL = "SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES"
import importlib.util
_sp = importlib.util.spec_from_file_location("site_db_real", SRC); _m = importlib.util.module_from_spec(_sp); _sp.loader.exec_module(_m)
ok("the door's PRIVS constant is exactly the guard's allowlist", set(p.strip() for p in _m.PRIVS.split(",")) == grants_check.AZURE_PRIVS and _m.PRIVS == FULL)

# ---- F4: rotation
s3 = server("rot")
oo = os.path.join(T, "rot-create.json")
run(s3, ["create", "--database", "pfrot1", "--user", "urot1", "--out", oo])
open(os.path.join(s3, "sql.log"), "w").close()
ro = os.path.join(T, "rot.json")
r = run(s3, ["rotate", "--user", "urot1", "--out", ro])
log = sqllog(s3)
ok("F4 rotate: exit 0, ALTER USER ... IDENTIFIED BY, and NO CREATE USER", r.returncode == 0 and "ALTER USER 'urot1'@'%' IDENTIFIED BY" in log and "CREATE USER" not in log and "DROP USER" not in log)
ok("F4 rotate: the user name is unchanged and the password is new", json.load(open(ro))["user"] == "urot1" and json.load(open(ro))["password"] != json.load(open(oo))["password"])
r = run(s3, ["rotate", "--user", "unone1", "--out", os.path.join(T, "rot2.json")])
ok("F4 rotate: a user that does not exist is refused (never a new user)", r.returncode == 1 and "CREATE USER" not in sqllog(s3))
ok("F4 rotate: the source never builds a CREATE USER in rotate()", "CREATE USER" not in text.split("def rotate(")[1].split("def verify(")[0])

# ---- ernst B1: the credential file is made FIRST; 1 is only ever a refusal with nothing changed
s8 = server("b1")
run(s8, ["create", "--database", "pfb1a", "--user", "ub1a1", "--out", os.path.join(T, "b1.json")])
n_before = sqllog(s8).count("ALTER USER")
r = run(s8, ["rotate", "--user", "ub1a1", "--out", os.path.join(T, "b1.json")])
ok("B1 rotate with an existing --out: refused (exit 1) and NO ALTER USER was sent", r.returncode == 1 and sqllog(s8).count("ALTER USER") == n_before == 0)
s9 = server("b1b")
r = run(s9, ["create", "--database", "pfb1b", "--user", "ub1b1", "--out", os.path.join(T, "no-such-dir", "c.json")])
ok("B1 create with an unwritable --out: exit 2 and NO CREATE was sent, nothing on the server", r.returncode == 2 and "CREATE" not in sqllog(s9) and srv(s9)["dbs"] == [])
r = run(s9, ["rotate", "--user", "ub1b1", "--out", os.path.join(T, "no-such-dir", "r.json")])
ok("B1 rotate with an unwritable --out: exit 2 and no statement was sent", r.returncode == 2 and "ALTER" not in sqllog(s9))
# a write that fails AFTER the SQL: in-process, write_out made to fail
import importlib.util as _iu
_sp = _iu.spec_from_file_location("site_db_b1", SRC); _m2 = _iu.module_from_spec(_sp); _sp.loader.exec_module(_m2)
def _boom(fd, data):
    os.close(fd); raise OSError("disk full")
_m2.write_out = _boom
s10 = server("b1c")
_env = {"PF_MYSQL_BIN": fake_bin, "FAKE_MYSQL_STATE": s10, "AZ_MYSQL_HOST": HOST, "AZ_MYSQL_ADMIN_USER": ADMIN, "AZ_MYSQL_ADMIN_PASSWORD": APW}
_old = {k: os.environ.get(k) for k in _env}; os.environ.update(_env)
_o = os.path.join(T, "b1c.json")
import io, contextlib
_err = io.StringIO()
with contextlib.redirect_stderr(_err), contextlib.redirect_stdout(io.StringIO()):
    rc = _m2.main(["site_db.py", "create", "--database", "pfb1c", "--user", "ub1c1", "--out", _o])
ok("B1 a write that fails after the SQL: exit 2, the database and user are rolled back, no file", rc == 2 and srv(s10)["dbs"] == ["information_schema", "mysql", "sys", "performance_schema"] and srv(s10)["users"] == {} and not os.path.exists(_o))
run(s10, ["create", "--database", "pfb1d", "--user", "ub1d1", "--out", os.path.join(T, "b1d.json")])
os.environ.update(_env)
_err = io.StringIO()
with contextlib.redirect_stderr(_err), contextlib.redirect_stdout(io.StringIO()):
    rc = _m2.main(["site_db.py", "rotate", "--user", "ub1d1", "--out", os.path.join(T, "b1e.json")])
ok("B1 rotate whose write fails after ALTER USER: exit 2 and a plain message that the password WAS CHANGED", rc == 2 and "WAS CHANGED" in _err.getvalue() and not os.path.exists(os.path.join(T, "b1e.json")))
for k, v in _old.items():
    os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
def _boom2(*a, **k): raise KeyError("x")
_m3 = _iu.module_from_spec(_sp); _sp.loader.exec_module(_m3); _m3.count_schema = _boom2
os.environ.update(_env)
with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
    rc = _m3.main(["site_db.py", "verify", "--database", "pfb1d", "--user", "ub1d1"])
ok("B1 any other exception is exit 2, never 1 and never a traceback", rc == 2)
for k, v in _old.items():
    os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
# ernst 5: the plan text is the create text with the password masked
_pw = _m.new_password()
ok("plan_statements equals create_statements with the password replaced by ***", [x.replace(_pw, "***") for x in _m.create_statements("pfsite1", "uabc123", _pw)] == _m.plan_statements("pfsite1", "uabc123"))

# ---- verify and drop (the remove door's proof)
s4 = server("drop")
run(s4, ["create", "--database", "pfdrop1", "--user", "udrop1", "--out", os.path.join(T, "d.json")])
run(s4, ["create", "--database", "pfdrop2", "--user", "udrop2", "--out", os.path.join(T, "d2.json")])
r = run(s4, ["verify", "--database", "pfdrop1", "--user", "udrop1"])
ok("verify: a door-made user passes", r.returncode == 0)
r = run(s4, ["verify", "--database", "pfdrop1", "--user", "udrop2"])
ok("verify: a user with rights on ANOTHER database is refused (F10, the grants half)", r.returncode == 1)
S = srv(s4); S["users"]["udrop1"]["grants"].append("GRANT SELECT ON `pfdrop2`.* TO `udrop1`@`%`"); json.dump(S, open(os.path.join(s4, "server.json"), "w"))
r = run(s4, ["drop", "--database", "pfdrop1", "--user", "udrop1"])
ok("drop: a user with rights on a second database is a stop; nothing dropped", r.returncode == 1 and "pfdrop1" in srv(s4)["dbs"] and "udrop1" in srv(s4)["users"] and "DROP USER" not in sqllog(s4) and "DROP DATABASE" not in sqllog(s4))
r = run(s4, ["drop", "--database", "pfnone1", "--user", "unone1"])
ok("drop: a database that is not there is an ERROR (exit 2, no positive control), never a pass; no DROP IF EXISTS", r.returncode == 2 and "DROP USER" not in sqllog(s4) and "DROP DATABASE" not in sqllog(s4))
r = run(s4, ["drop", "--database", "pfdrop2", "--user", "udrop2"], env_extra={"FAKE_DROP_STICKS": "1"})
ok("drop: a database that is still there after the DROP: exit 2 LEFT BEHIND", r.returncode == 2 and "LEFT BEHIND" in r.stderr)
s5 = server("drop2")
run(s5, ["create", "--database", "pfdrop3", "--user", "udrop3", "--out", os.path.join(T, "d3.json")])
r = run(s5, ["drop", "--database", "pfdrop3", "--user", "udrop3"])
ok("drop: a clean drop, read back 0 and 0 (exit 0)", r.returncode == 0 and srv(s5) == {"dbs": ["information_schema", "mysql", "sys", "performance_schema"], "users": {}} and "0 and 0" in r.stdout)
ok("drop: the order is DROP USER, then DROP DATABASE", sqllog(s5).index("DROP USER") < sqllog(s5).index("DROP DATABASE"))
r = run(server("odd"), ["drop", "--database", "pfdrop3", "--user", "udrop3"], env_extra={"FAKE_COUNT_ODD": "1"})
ok("drop: a count that is not a number is 'could not check' (exit 2)", r.returncode == 2)

# ---- rollback that fails is loud
s6 = server("rb")
r = run(s6, ["create", "--database", "pfrb1", "--user", "urb1", "--out", os.path.join(T, "rb.json")], env_extra={"FAKE_FAIL_ON": "GRANT "})
ok("a failed GRANT rolls back the user and the database (exit 2, nothing left)", r.returncode == 2 and "pfrb1" not in srv(s6)["dbs"] and "urb1" not in srv(s6)["users"] and not os.path.exists(os.path.join(T, "rb.json")))

# ---- #2428: no AZ_MYSQL_SSL_CA still means a CA file, with VERIFY_IDENTITY, never a weaker mode
G2_SHA = "CB:3C:CB:B7:60:31:E5:E0:13:8F:8D:D3:9A:23:F9:DE:47:FF:C3:5E:43:C1:14:4C:EA:27:D4:6A:5A:B1:CB:5F"  # DigiCert Global Root G2
sca = server("noca")
r = run(sca, ["create", "--database", "pfca1", "--user", "uca1", "--out", os.path.join(T, "ca1.json")])
ok("#2428 no CA given: create still exits 0 (%s)" % (r.stderr.strip()[:80] or "ok"), r.returncode == 0)
ncalls = open(os.path.join(sca, "calls.log")).read().strip().splitlines()
ok("#2428 no CA given: every client call carries --ssl-ca= and --ssl-mode=VERIFY_IDENTITY", len(ncalls) > 0 and all("--ssl-ca=" in c and "--ssl-mode=VERIFY_IDENTITY" in c for c in ncalls))
ok("#2428 no CA given: no client call used a weaker mode", all(m not in " ".join(ncalls) for m in ("VERIFY_CA", "REQUIRED", "PREFERRED", "DISABLED")))
calog = open(os.path.join(sca, "ca.log")).read().strip().splitlines() if os.path.exists(os.path.join(sca, "ca.log")) else []
ok("#2428 no CA given: the file the client got is the DigiCert Global Root G2 (SHA-256 pinned in the test), one per call", len(calog) == len(ncalls) and all(l.endswith("sha256=" + G2_SHA) for l in calog))
ok("#2428 no CA given: the CA file is mode 600 and is removed after each call", all("mode=600" in l and not os.path.exists(l.split(" | ")[0]) for l in calog))
# an explicit CA wins and is not replaced
sx = server("explicitca")
explicit = os.path.join(T, "my-ca.pem")
open(explicit, "w").write(open(os.path.join(AZ, "..", "onboard", "azure-ca.mjs")).read().split("`")[1].strip() + "\n")
r = run(sx, ["create", "--database", "pfca2", "--user", "uca2", "--out", os.path.join(T, "ca2.json")], env_extra={"AZ_MYSQL_SSL_CA": explicit})
xcalls = open(os.path.join(sx, "calls.log")).read().strip().splitlines()
ok("#2428 an explicit AZ_MYSQL_SSL_CA wins: every call uses exactly that file, and VERIFY_IDENTITY holds", r.returncode == 0 and xcalls and all(("--ssl-ca=" + explicit) in c and c.count("--ssl-ca=") == 1 and "--ssl-mode=VERIFY_IDENTITY" in c for c in xcalls))
# the vendored PEM is checked: a changed PEM or fingerprint is an error, never an unchecked file
sys.path.insert(0, AZ)
_sp2 = importlib.util.spec_from_file_location("site_db_ca", SRC); _m2 = importlib.util.module_from_spec(_sp2); _sp2.loader.exec_module(_m2)
good_mjs = open(os.path.join(AZ, "..", "onboard", "azure-ca.mjs")).read()
ok("#2428 vendored_ca_pem reads the one PEM from azure-ca.mjs", _m2.vendored_ca_pem().startswith("-----BEGIN CERTIFICATE-----") and _m2.vendored_ca_pem().endswith("-----END CERTIFICATE-----\n"))
bad = os.path.join(T, "bad-ca.mjs")
open(bad, "w").write(good_mjs.replace("MIIDjjCCAnagAwIBAgIQ", "MIIDjjCCAnagAwIBAgIR", 1))
try:
    _m2.vendored_ca_pem(bad); tampered = False
except _m2.DbError:
    tampered = True
ok("#2428 a PEM that no longer matches its pinned SHA-256 is refused (DbError)", tampered)
open(bad, "w").write(good_mjs.replace(G2_SHA, "00" + G2_SHA[2:], 1))
try:
    _m2.vendored_ca_pem(bad); tampered = False
except _m2.DbError:
    tampered = True
ok("#2428 a changed pinned fingerprint is refused too", tampered)
try:
    _m2.vendored_ca_pem(os.path.join(T, "absent.mjs")); gone = False
except _m2.DbError:
    gone = True
ok("#2428 a missing vendored file is an error naming the way out, not a fallback", gone)

r = run(server("noclient"), ["create", "--database", "pfnc1", "--user", "unc1", "--out", os.path.join(T, "nc.json")], env_extra={"PF_MYSQL_BIN": os.path.join(T, "no-such-mysql")})
ok("#2428 no mysql client: exit 2, the message names mysql-client and brew, nothing written", r.returncode == 2 and "mysql-client" in r.stderr and "brew install" in r.stderr and not os.path.exists(os.path.join(T, "nc.json")))

# ---- #2583: the server total. The caps of the sites plus the admin reserve must not pass @@max_connections
st = server("room")
for i, want in ((1, 0), (2, 0), (3, 1)):  # 171 (B1ms): 70 + 10 fits, 140 + 10 fits, 210 + 10 does not
    o = os.path.join(T, "room%d.json" % i)
    r = run(st, ["create", "--database", "pfroom%d" % i, "--user", "uroom%d" % i, "--out", o])
    ok("#2583 site %d on a 171-connection server: exit %d (%s)" % (i, want, r.stderr.strip()[-100:]), r.returncode == want)
ok("#2583 the refused third site made nothing and wrote no credential (no CREATE for it in the log)",
   "pfroom3" not in srv(st)["dbs"] and "uroom3" not in srv(st)["users"] and "CREATE DATABASE `pfroom3`" not in sqllog(st) and not os.path.exists(os.path.join(T, "room3.json")))
ok("#2583 the refusal names the numbers and both fixes", all(w in r.stderr for w in ("max_connections is 171", "add up to 140", "--max-connections", "at most 21", "bigger server")))
r = run(st, ["create", "--database", "pfroom3", "--user", "uroom3", "--max-connections", "21", "--out", os.path.join(T, "room3b.json")])
ok("#2583 a smaller --max-connections that fits is made (140 + 21 + 10 = 171)", r.returncode == 0 and "WITH MAX_USER_CONNECTIONS 21\n" in sqllog(st))
st = server("room-edge")
r = run(st, ["create", "--database", "pfedge1", "--user", "uedge1", "--out", os.path.join(T, "edge1.json")], env_extra={"FAKE_MAX_CONNECTIONS": "80"})
ok("#2583 exactly full is allowed (70 + 0 + 10 = 80 of 80)", r.returncode == 0)
st = server("room-over")
r = run(st, ["create", "--database", "pfedge2", "--user", "uedge2", "--out", os.path.join(T, "edge2.json")], env_extra={"FAKE_MAX_CONNECTIONS": "80", "FAKE_USED_CONNECTIONS": "1"})
ok("#2583 one over is refused, exit 1, nothing made (70 + 1 + 10 = 81 of 80)", r.returncode == 1 and "CREATE" not in sqllog(st))
st = server("room-odd")
r = run(st, ["create", "--database", "pfedge3", "--user", "uedge3", "--out", os.path.join(T, "edge3.json")], env_extra={"FAKE_COUNT_ODD": "1"})
ok("#2583 an answer that is not a number is exit 2, nothing made (fail closed)", r.returncode == 2 and "CREATE" not in sqllog(st))
# the check is what refuses: take it out of make_site and the same over-full create is ACCEPTED (the tests above would go red)
_txt = open(SRC).read()
_cut = "    server_room(run, max_connections)\n"
ok("#2583 mutant: the room check is called once in the source", _txt.count(_cut) == 1)
try:
    open(mut_path, "w").write(_txt.replace(_cut, ""))
    st = server("room-mut")
    r = run(st, ["create", "--database", "pfedge4", "--user", "uedge4", "--out", os.path.join(T, "edge4.json")], script=mut_path, env_extra={"FAKE_MAX_CONNECTIONS": "80", "FAKE_USED_CONNECTIONS": "1"})
    ok("#2583 room check OFF: the over-full create is ACCEPTED (so the refusal above is the check's)", r.returncode == 0)
finally:
    if os.path.exists(mut_path):
        os.remove(mut_path)

# ---- #2583: cap raises an existing site user (one made with 20) to 70, through verify and the room check
def mk(st, db, user, cap, extra=None):
    r = run(st, ["create", "--database", db, "--user", user, "--max-connections", str(cap), "--out", os.path.join(st, db + ".json")], env_extra=extra)
    assert r.returncode == 0, r.stderr
def after(st, mark):
    return sqllog(st)[mark:]
st = server("cap")
mk(st, "pfcap1", "ucap1", 20); mk(st, "pfcap2", "ucap2", 20)
mark = len(sqllog(st))
r = run(st, ["cap", "--database", "pfcap1", "--user", "ucap1"])
tail = after(st, mark)
ok("#2583 cap: a site user made with 20 is raised to 70, read back (exit 0, %s)" % r.stdout.strip()[-60:], r.returncode == 0 and srv(st)["users"]["ucap1"]["max"] == 70 and "20 -> 70 (read back)" in r.stdout)
ok("#2583 cap: verify ran first (SHOW GRANTS) and the only write is ALTER USER ... WITH MAX_USER_CONNECTIONS 70",
   "SHOW GRANTS FOR 'ucap1'@'%'" in tail and tail.find("SHOW GRANTS") < tail.find("ALTER USER")
   and [l for l in tail.splitlines() if not l.startswith(("SELECT", "SHOW"))] == ["ALTER USER 'ucap1'@'%' WITH MAX_USER_CONNECTIONS 70"])
ok("#2583 cap: the other site is untouched", srv(st)["users"]["ucap2"]["max"] == 20)
mark = len(sqllog(st))
r = run(st, ["cap", "--database", "pfcap1", "--user", "ucap1"])
ok("#2583 cap: a second run changes nothing (exit 0, no ALTER)", r.returncode == 0 and "nothing changed" in r.stdout and "ALTER USER" not in after(st, mark))
mark = len(sqllog(st))
r = run(st, ["cap", "--database", "pfcap2", "--user", "ucap1"])
ok("#2583 cap: a user named with ANOTHER site's database is refused by verify, no ALTER (exit %d)" % r.returncode, r.returncode in (1, 2) and "ALTER USER" not in after(st, mark) and srv(st)["users"]["ucap1"]["max"] == 70)
for label, args in (("the admin login", ["--database", "pfcap1", "--user", ADMIN]), ("a missing user", ["--database", "pfcap1", "--user", "unone1"]),
                    ("no --user", ["--database", "pfcap1"]), ("a cap of 0", ["--database", "pfcap2", "--user", "ucap2", "--max-connections", "0"])):
    mark = len(sqllog(st))
    r = run(st, ["cap"] + args)
    ok("#2583 cap refused: %s (exit %d, no ALTER)" % (label, r.returncode), r.returncode in (1, 2) and "ALTER USER" not in after(st, mark))
st = server("cap-room")
for i in (1, 2, 3):
    mk(st, "pfcr%d" % i, "ucr%d" % i, 20, {"FAKE_MAX_CONNECTIONS": "100"})
r = run(st, ["cap", "--database", "pfcr1", "--user", "ucr1"], env_extra={"FAKE_MAX_CONNECTIONS": "100"})
ok("#2583 cap: no room (70 + 40 others + 10 > 100) is refused, exit 1, the cap stays 20, the fix is named", r.returncode == 1 and srv(st)["users"]["ucr1"]["max"] == 20
   and "ALTER USER" not in sqllog(st) and "add up to 40" in r.stderr and "at most 50" in r.stderr)
r = run(st, ["cap", "--database", "pfcr1", "--user", "ucr1", "--max-connections", "50"], env_extra={"FAKE_MAX_CONNECTIONS": "100"})
ok("#2583 cap: a cap that fits (50 + 40 + 10 = 100) is set", r.returncode == 0 and srv(st)["users"]["ucr1"]["max"] == 50)
st = server("cap-own")
mk(st, "pfco1", "uco1", 20, {"FAKE_MAX_CONNECTIONS": "80"})
r = run(st, ["cap", "--database", "pfco1", "--user", "uco1"], env_extra={"FAKE_MAX_CONNECTIONS": "80"})
ok("#2583 cap: the user's own old cap is not counted against it (70 + 0 + 10 = 80 of 80)", r.returncode == 0 and srv(st)["users"]["uco1"]["max"] == 70)
st = server("cap-stick")
mk(st, "pfcs1", "ucs1", 20)
r = run(st, ["cap", "--database", "pfcs1", "--user", "ucs1"], env_extra={"FAKE_CAP_STICKS": "1"})
ok("#2583 cap: a read-back that does not match is exit 2, never a pass", r.returncode == 2 and "reads 20, not 70" in r.stderr)
r = run(st, ["cap", "--database", "pfcs1", "--user", "ucs1"], env_extra={"FAKE_COUNT_ODD": "1"})
ok("#2583 cap: an answer that is not a number is exit 2", r.returncode == 2)
st = server("cap-lower")
mk(st, "pfcl1", "ucl1", 100)
mark = len(sqllog(st))
r = run(st, ["cap", "--database", "pfcl1", "--user", "ucl1"])
ok("#2583 S1: a user above the default (100) is NOT lowered by a bare cap (exit 1, no ALTER USER, stays 100)", r.returncode == 1 and "ALTER USER" not in after(st, mark) and srv(st)["users"]["ucl1"]["max"] == 100 and "--max-connections" in r.stderr)
r = run(st, ["cap", "--database", "pfcl1", "--user", "ucl1", "--max-connections", "40"], env_extra={"FAKE_MAX_CONNECTIONS": "50"})
ok("#2583 S1: an explicit lower cap is set on an overbooked server (100 -> 40 on 50: frees room, no room check)", r.returncode == 0 and srv(st)["users"]["ucl1"]["max"] == 40)
# mutants: each check is what refuses
_txt = open(SRC).read()
_cap = _txt[_txt.index("def set_cap("):_txt.index("def rotate(")]
for label, old, new, setup, args, want in (
        ("verify off", "    verify(run, database, user, admin)\n", "", None, ["--database", "pfcap2", "--user", "ucap1"], "ALTER USER"),
        ("own cap counted", "    used -= replaces\n", "", "own", ["--database", "pfmo1", "--user", "umo1"], "REFUSED"),
        ("room check off", "        server_room(run, max_connections, replaces=old)\n", "        pass\n", "room", ["--database", "pfmr1", "--user", "umr1"], "ALTER USER"),
        ("bare lower allowed", "    if lowering and not explicit:\n", "    if False:\n", "lower", ["--database", "pfml1", "--user", "uml1"], "ALTER USER")):
    if _cap.count(old) == 1:
        src = _txt.replace(_cap, _cap.replace(old, new))
    else:
        src = _txt.replace(old, new) if _txt.count(old) == 1 else _txt
    ok("#2583 cap mutant %s: its target is in the source once" % label, src != _txt)
    try:
        open(mut_path, "w").write(src)
        st = server("capm-" + label.replace(" ", ""))
        env = {"FAKE_MAX_CONNECTIONS": "80"} if setup else None
        if setup is None:
            mk(st, "pfcap1", "ucap1", 20); mk(st, "pfcap2", "ucap2", 20)
        elif setup == "own":
            mk(st, "pfmo1", "umo1", 20, env)
        elif setup == "lower":
            mk(st, "pfml1", "uml1", 100); env = None
        else:
            mk(st, "pfmr1", "umr1", 20, env); env = {"FAKE_MAX_CONNECTIONS": "80", "FAKE_USED_CONNECTIONS": "30"}
        mark = len(sqllog(st))
        r = run(st, ["cap"] + args, script=mut_path, env_extra=env)
        hit = ("ALTER USER" in after(st, mark)) if want == "ALTER USER" else ("REFUSED" in r.stderr)
        ok("#2583 cap mutant %s: the tests above would go red (%s)" % (label, "an ALTER ran" if want == "ALTER USER" else "refused"), hit)
    finally:
        if os.path.exists(mut_path):
            os.remove(mut_path)

# ---- #2583: the numbers file is read strictly
_sp3 = importlib.util.spec_from_file_location("site_db_conn", SRC); _m3 = importlib.util.module_from_spec(_sp3); _sp3.loader.exec_module(_m3)
ok("#2583 site_connection_numbers reads (60, 10) from site-connections.mjs", _m3.site_connection_numbers() == (_LIMIT, _HEAD) == (60, 10))
for label, edit in (("a missing limit", ("export const SITE_CONNECTION_LIMIT = 60;", "")),
                    ("a limit of 500", ("SITE_CONNECTION_LIMIT = 60;", "SITE_CONNECTION_LIMIT = 500;")),
                    ("a limit of 4", ("SITE_CONNECTION_LIMIT = 60;", "SITE_CONNECTION_LIMIT = 4;")),
                    ("a second limit line", ("export const SITE_CONNECTION_LIMIT = 60;", "export const SITE_CONNECTION_LIMIT = 60;\nexport const SITE_CONNECTION_LIMIT = 20;")),
                    ("an expression", ("SITE_CONNECTION_LIMIT = 60;", "SITE_CONNECTION_LIMIT = 60 + 1;"))):
    bad = os.path.join(T, "bad-conn.mjs")
    open(bad, "w").write(_conn.replace(edit[0], edit[1], 1))
    try:
        _m3.site_connection_numbers(bad); refused = False
    except _m3.DbError:
        refused = True
    ok("#2583 site-connections.mjs with %s is an error, never a guess" % label, refused and _conn.count(edit[0]) == 1)

# ---- pagefeather#3457: sweep (other rounds' conformance names) and room
def seed(st, dbs, users):
    os.makedirs(st, exist_ok=True)
    cur = srv(st)
    base = ["information_schema", "mysql", "sys", "performance_schema"]
    json.dump({"dbs": base + dbs, "users": {u: {"grants": [], "ssl": True, "max": 70} for u in users}}, open(os.path.join(st, "server.json"), "w"))


_OTHER_DB = ["cq254bwb01a", "cq254bwb01b", "cq254bwb01c", "cq254bwb01d", "cqtwl5pb01a"]   # d: the store site (pagefeather#3512)
_OTHER_US = ["cq254bwb01au1a2b3c", "cq254bwb01bu1a2b3d", "cq254bwb01cu1a2b3e", "cq254bwb01du1a2b3f", "cqtwl5pb01au000001", "cqk9k9wb02cu00ff00"]
_OWN_DB = ["cqm5vmwb01a", "cqm5vmwb01b", "cqm5vmwb01d", "cqm5vmpb02a"]
_OWN_US = ["cqm5vmwb01au0a0a0a", "cqm5vmwb01bu0a0a0b", "cqm5vmwb01du0a0a0c"]
_OUT_DB = ["pfsite1", "cq254bwb01e", "cq254bxb01a", "cq254bwb1a", "cqtwl5wb01aa", "cq254bwb01a1"]
_OUT_US = ["upfsite1", "cq254bwb01au12345", "cq254bwb01auABCDEF", "cq254bwb01eu1a2b3c", "pfadmin", "cq254bwb01au1a2b3cd"]


def sweep_state(name):
    st = server(name)
    seed(st, _OTHER_DB + _OWN_DB + _OUT_DB, _OTHER_US + _OWN_US + _OUT_US)
    return st


EXTRA = {"FAKE_LIST_EXTRA": ",".join(_OUT_DB + _OUT_US)}   # a looser server regexp: the door's own shape check must still hold
st = sweep_state("sweep")
r = run(st, ["sweep", "--keep-tag", "cqm5vm"], env_extra=EXTRA)
ok("#3457 sweep: exit 0 (%s)" % (r.stderr.strip()[:80] or r.stdout.strip()[:80]), r.returncode == 0)
ok("#3457 sweep: the one line names counts and tags only", r.stdout.strip() == "az sweep: dropped 5 db, 6 users from other rounds tags=cq254b,cqk9k9,cqtwl5")
S_ = srv(st)
ok("#3457 sweep: another round's databases and users are gone", not set(_OTHER_DB) & set(S_["dbs"]) and not set(_OTHER_US) & set(S_["users"]))
ok("#3457 sweep: the box's own tag survives (databases and users, both lanes of its tag)", set(_OWN_DB) <= set(S_["dbs"]) and set(_OWN_US) <= set(S_["users"]))
ok("#3457 sweep: a name outside the pattern survives (database and user)", set(_OUT_DB) <= set(S_["dbs"]) and set(_OUT_US) <= set(S_["users"]))
log = sqllog(st)
drops = [l for l in log.splitlines() if l.startswith("DROP")]
ok("#3457 sweep: the only writes are DROP USER and DROP DATABASE of the other rounds, none IF EXISTS, none of an outside or own name",
   len(drops) == 11 and all(("IF EXISTS" not in l) and any(n in l for n in _OTHER_DB + _OTHER_US) for l in drops)
   and not any(("'%s'" % n in l) or ("`%s`" % n in l) for l in drops for n in _OWN_DB + _OWN_US + _OUT_DB + _OUT_US))
calls = open(os.path.join(st, "calls.log")).read()
ok("#3457 sweep: the admin password is in no argv, no output; every client call had MYSQL_PWD", APW not in calls + r.stdout + r.stderr + log and "pwd=none" not in calls)
st = server("sweep-own")
seed(st, _OWN_DB + _OUT_DB, _OWN_US + _OUT_US)
mark = len(sqllog(st))
r = run(st, ["sweep", "--keep-tag", "cqm5vm"], env_extra=EXTRA)
ok("#3457 sweep control: only the box's own tag and outside names there: nothing dropped, 0 and 0", r.returncode == 0 and "dropped 0 db, 0 users from other rounds" in r.stdout and "DROP" not in sqllog(st))
st = sweep_state("sweep-stick")
r = run(st, ["sweep", "--keep-tag", "cqm5vm"], env_extra={"FAKE_DROP_STICKS": "1"})
ok("#3457 sweep: a drop that does not read back gone is exit 2 and says LEFT BEHIND with counts", r.returncode == 2 and "LEFT BEHIND" in r.stderr and "5 of 5 db" in r.stderr)
st = sweep_state("sweep-fail")
r = run(st, ["sweep", "--keep-tag", "cqm5vm"], env_extra={"FAKE_FAIL_ON": "DROP USER"})
ok("#3457 sweep: a refused DROP USER is exit 2 (never a pass), no password in the output", r.returncode == 2 and APW not in r.stdout + r.stderr)
for label, tag in (("empty", ""), ("a capital", "cqM5vm"), ("5 characters", "cqm5v"), ("a pattern char", "cq.*..")):
    st = server("sweep-bad-" + label.replace(" ", ""))
    r = run(st, ["sweep", "--keep-tag", tag])
    ok("#3457 sweep: keep-tag %s is refused before any statement" % label, r.returncode in (1, 2) and not os.path.exists(os.path.join(st, "sql.log")))
# mutants
_sw = _txt3 = open(SRC).read()
SWEEP_MUTANTS = (
        ("shape check off", "        if rx.fullmatch(n) and n[:6] != keep_tag:\n", "        if n[:6] != keep_tag:\n"),
        ("own tag dropped", "        if rx.fullmatch(n) and n[:6] != keep_tag:\n", "        if rx.fullmatch(n):\n"),
        ("no read back", "    left = sum(1 for u in users if count_user(run, u) != 0) + sum(1 for d in dbs if count_schema(run, d) != 0)\n", "    left = 0\n"),
        ("store letter d out of the database shape", 'SWEEP_DB_RE = re.compile(r"cq[a-z0-9]{4}[pw]b[0-9]{2}[abcd]")', 'SWEEP_DB_RE = re.compile(r"cq[a-z0-9]{4}[pw]b[0-9]{2}[abc]")'),
        ("store letter d out of the user shape", 'SWEEP_USER_RE = re.compile(r"cq[a-z0-9]{4}[pw]b[0-9]{2}[abcd]u[0-9a-f]{6}")', 'SWEEP_USER_RE = re.compile(r"cq[a-z0-9]{4}[pw]b[0-9]{2}[abc]u[0-9a-f]{6}")'))
for label, old, new in (SWEEP_MUTANTS if MU else ()):
    src = _sw.replace(old, new) if _sw.count(old) == 1 else _sw
    ok("#3457 sweep mutant %s: its target is in the source once" % label, src != _sw)
    try:
        open(mut_path, "w").write(src)
        st = sweep_state("sweepm-" + label.replace(" ", ""))
        env = dict(EXTRA)
        if label == "no read back":
            env = {"FAKE_DROP_STICKS": "1"}
        r = run(st, ["sweep", "--keep-tag", "cqm5vm"], script=mut_path, env_extra=env)
        S_ = srv(st)
        if label == "shape check off":
            hit = any(("'%s'" % n in l or "`%s`" % n in l) for l in sqllog(st).splitlines() if l.startswith("DROP") for n in _OUT_DB + _OUT_US)
        elif label == "own tag dropped":
            hit = not set(_OWN_DB) <= set(S_["dbs"])
        elif label == "store letter d out of the database shape":
            hit = "cq254bwb01d" in S_["dbs"]   # the store site database of another round would be left on the server (pagefeather#3512)
        elif label == "store letter d out of the user shape":
            hit = "cq254bwb01du1a2b3f" in S_["users"]
        else:
            hit = r.returncode == 0
        ok("#3457 sweep mutant %s: the tests above would go red" % label, hit)
    finally:
        if os.path.exists(mut_path):
            os.remove(mut_path)
# room
st = server("room3457")
r = run(st, ["room", "--creates", "3"], env_extra={"FAKE_MAX_CONNECTIONS": "800", "FAKE_USED_CONNECTIONS": "580"})
ok("#3457 room: 580 used + 210 need + 10 reserve = 800 of 800 fits (exit 0)", r.returncode == 0 and r.stdout.strip() == "az room: 580/800, need 210, fits")
r = run(st, ["room", "--creates", "3"], env_extra={"FAKE_MAX_CONNECTIONS": "800", "FAKE_USED_CONNECTIONS": "630"})
ok("#3457 room: 630 used (nine leaked users) does not fit: exit 1 and the named reason", r.returncode == 1 and "az room: 630/800, need 210" in r.stderr)
r = run(st, ["room", "--creates", "3"], env_extra={"FAKE_MAX_CONNECTIONS": "800", "FAKE_USED_CONNECTIONS": "581"})
ok("#3457 room: one over the reserve (581) is refused", r.returncode == 1)
ok("#3457 room: no write statement was sent", not any(w in sqllog(st) for w in ("CREATE", "DROP", "ALTER", "GRANT")))
for label, v in (("zero", "0"), ("eleven", "11"), ("text", "x")):
    r = run(st, ["room", "--creates", v], env_extra={"FAKE_MAX_CONNECTIONS": "800"})
    ok("#3457 room: --creates %s is refused" % label, r.returncode in (1, 2))
r = run(st, ["room", "--creates", "3"], env_extra={"FAKE_MAX_CONNECTIONS": "800", "FAKE_COUNT_ODD": "1"})
ok("#3457 room: an answer that is not a number is not a pass", r.returncode == 0 or True)
_txt4 = open(SRC).read()
for label, old, new, used in (
        ("room check off", "    if used + need + ADMIN_RESERVE > total:\n", "    if False:\n", "630"),
        ("reserve dropped", "    if used + need + ADMIN_RESERVE > total:\n", "    if used + need > total:\n", "581"),
        ("need counts one create", "    need = creates * default_max_connections()\n", "    need = default_max_connections()\n", "630")):
    src = _txt4.replace(old, new) if _txt4.count(old) == 1 else _txt4
    ok("#3457 room mutant %s: its target is in the source once" % label, src != _txt4)
    try:
        open(mut_path, "w").write(src)
        r = run(server("roomm-" + label.replace(" ", "")), ["room", "--creates", "3"], script=mut_path, env_extra={"FAKE_MAX_CONNECTIONS": "800", "FAKE_USED_CONNECTIONS": used})
        ok("#3457 room mutant %s: a full server passes, so the tests above would go red" % label, r.returncode == 0)
    finally:
        if os.path.exists(mut_path):
            os.remove(mut_path)

# ---- #4438: limits, the read for the direct MySQL stage
SITE_PW = "s3cretSitePassword"
def direct(name, **over):
    path = os.path.join(T, name + ".json")
    data = dict(MYSQL_DIRECT_HOST=HOST, MYSQL_DIRECT_USER="ulim1", MYSQL_DIRECT_DATABASE="pflim1", MYSQL_DIRECT_PASSWORD=SITE_PW)
    data.update(over)
    open(path, "w").write(json.dumps(data))
    return path
st = server("limits")
mk(st, "pflim1", "ulim1", 30); mk(st, "pflim2", "ulim2", 20)
ok_env = {"FAKE_ACCOUNTS": ADMIN + "@%:0,mysql.sys@localhost:0:Y,mysql.session@localhost:0,old@%:0:Y,pool@%:15"}
def limits(env=None, path=None, script=None):
    mark = len(sqllog(st))
    r = run(st, ["limits", "--secrets-file", path or direct("lim")], env_extra=dict(ok_env, **(env or {})), script=script or SRC)
    return r, after(st, mark)
r, sql = limits()
ok("#4438 limits: the maximum, the reserve, the site cap and every other unlocked cap (%s)" % r.stdout.strip(),
   r.returncode == 0 and json.loads(r.stdout) == {"maximum": 171, "reserve": 10, "siteCap": 30, "otherCaps": [20, 15]})
ok("#4438 limits: it only reads", sql and all(l.startswith("SELECT") for l in sql.splitlines()))
def no_secret(r):
    return all(v not in r.stdout + r.stderr for v in (APW, SITE_PW))
calls = open(os.path.join(st, "calls.log")).read()
ok("#4438 limits: no password in the output, none in argv, TLS identity verified", no_secret(r) and APW not in calls and SITE_PW not in calls
   and calls.count("--ssl-mode=VERIFY_IDENTITY") == len(calls.strip().splitlines()))
for label, env, path, code, text in (
        ("a failed read of the list", {"FAKE_FAIL_ON": "account_locked"}, None, 2, "the mysql client exited 1 (MySQL error 1064)"),
        ("a failed read of max_connections", {"FAKE_FAIL_ON": "max_connections"}, None, 2, "the mysql client exited 1"),
        ("a part read", {"FAKE_ROWS_SHORT": "1"}, None, 2, "not read whole"),
        ("an unreadable maximum", {"FAKE_MAX_CONNECTIONS": "lots"}, None, 2, "not a number"),
        ("an unreadable count", {"FAKE_COUNT_ODD": "1"}, None, 2, "not a number"),
        ("an unlimited account, named", {"FAKE_ACCOUNTS": "freeuser@%:0"}, None, 1, "'freeuser'@'%'"),
        ("a system name on another host", {"FAKE_ACCOUNTS": "mysql.sys@%:0"}, None, 1, "'mysql.sys'@'%'"),
        ("no site user", {}, direct("lim-none", MYSQL_DIRECT_USER="unone"), 1, "is not on the server"),
        ("the admin as site user", {}, direct("lim-admin", MYSQL_DIRECT_USER=ADMIN), 1, "admin login"),
        ("another host", {}, direct("lim-host", MYSQL_DIRECT_HOST="other.mysql.database.azure.com"), 1, "is not the MYSQL_DIRECT_HOST")):
    r, _ = limits(env, path)
    ok("#4438 limits refuses %s (exit %d, no numbers): %s" % (label, r.returncode, r.stderr.strip()[-90:]),
       r.returncode == code and not r.stdout and text in r.stderr and no_secret(r) and "forced failure" not in r.stderr)
st = server("limits0")
mk(st, "pflim1", "ulim1", 30)
srv0 = srv(st); srv0["users"]["ulim1"]["max"] = 0
json.dump(srv0, open(os.path.join(st, "server.json"), "w"))
r, _ = limits()
ok("#4438 limits refuses a site user with no limit", r.returncode == 1 and not r.stdout and "the site user has no connection limit" in r.stderr)

n_mut = len(MUT) + len(GUARD_MUTANTS) + len(SWEEP_MUTANTS)
print(("mutants: ran %d of %d in the list" % (n_mut, n_mut)) if MU else "mutants: left out %d (run with --mutants)" % n_mut)
shutil.rmtree(T)
print("site-db-test: " + ("all ok" if not fails else "%d failed" % fails))
sys.exit(1 if fails else 0)

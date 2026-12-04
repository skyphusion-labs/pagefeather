#!/usr/bin/env python3
"""#1545: the grants guard (deploy/wfp/grants_check.py). Security surface: every refusal case is also run against
MUTANTS of the guard (an edited copy that is loaded and shown to differ); each mutant must turn a case red."""
import importlib.util, json, os, shutil, subprocess, sys, tempfile
sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(os.path.dirname(HERE), "grants_check.py")
DB = "pfa_bw1129s"


def load(path):
    spec = importlib.util.spec_from_file_location("gc_" + str(abs(hash(path))), path)
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m


def ans(*g, database=DB):
    return {"grants": list(g), "database": database}


VT_APP = "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP ON *.* TO `vt_app`@`localhost`"


def vit(*dbs, databases="list", database=DB):
    a = {"grants": [VT_APP], "database": database, "version": "8.4.13-Vitess"}
    a["databases"] = list(dbs) if databases == "list" else databases
    return a


USAGE = "GRANT USAGE ON *.* TO `pf`@`%` IDENTIFIED BY PASSWORD '*ABC'"
OWN = "GRANT ALL PRIVILEGES ON `pfa_bw1129s`.* TO `pf`@`%`"
CASES = [  # (name, answer, must_pass)
    ("good user: USAGE on *.* and its own database", ans(USAGE, OWN), True),
    ("good user: own database with an escaped underscore", ans(USAGE, "GRANT SELECT ON `pfa\\_bw1129s`.* TO `pf`@`%`"), True),
    ("good user: table-level grant inside its own database", ans(USAGE, "GRANT SELECT ON `pfa_bw1129s`.`wp_options` TO `pf`@`%`"), True),
    ("good user: with grant option on its own database", ans(USAGE, OWN + " WITH GRANT OPTION"), True),
    ("over-granted: SELECT on a second schema", ans(USAGE, OWN, "GRANT SELECT ON `pfa_bw1129x`.* TO `pf`@`%`"), False),
    ("over-granted: privileges on *.*", ans("GRANT SELECT ON *.* TO `pf`@`%`", OWN), False),
    ("over-granted: ALL on *.*", ans("GRANT ALL PRIVILEGES ON *.* TO `pf`@`%`"), False),
    ("a wildcard schema pattern", ans(USAGE, "GRANT SELECT ON `pfa%`.* TO `pf`@`%`"), False),
    ("another schema only", ans(USAGE, "GRANT ALL PRIVILEGES ON `other`.* TO `pf`@`%`"), False),
    ("a role grant", ans(USAGE, OWN, "GRANT `admin`@`%` TO `pf`@`%`"), False),
    ("an unparsable line", ans(USAGE, OWN, "something else"), False),
    ("the connection is on another database", ans(USAGE, OWN, database="other"), False),
    ("no grant lines (fail closed)", ans(), False),
    ("not a dict (fail closed)", None, False),
    ("grants not a list (fail closed)", {"grants": "x", "database": DB}, False),
    # #1710: Vitess (PlanetScale). SHOW GRANTS is Vitess's own app user there, so SHOW DATABASES is judged.
    ("Vitess: own database and the system schemas only (measured shape)", vit(DB, "information_schema", "mysql", "sys", "performance_schema"), True),
    ("Vitess: own database only", vit(DB), True),
    ("Vitess: a second user database is listed", vit(DB, "information_schema", "pfa_bw1129x"), False),
    ("Vitess: own database missing from SHOW DATABASES", vit("information_schema", "other"), False),
    ("Vitess: only system schemas listed (own database missing)", vit("information_schema", "mysql"), False),
    ("Vitess: no databases answer (fail closed)", vit(databases=None), False),
    ("Vitess: databases not a list of names (fail closed)", vit(databases=[1, 2]), False),
    ("Vitess: empty databases (fail closed)", vit(databases=[]), False),
    ("Vitess: connection on another database", vit(DB, database="other"), False),
    ("not Vitess: the same *.* line is still refused", dict(vit(DB), version="8.0.46-azure"), False),
    ("version that only contains Vitess is not Vitess", dict(vit(DB), version="8.0-Vitess-like"), False),
    ("Vitess: a case-different system schema is refused", vit(DB, "INFORMATION_SCHEMA"), False),
]
fails = 0


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def run(mod):
    # An exception is a result that differs from both accept and refuse (None): red for the source, a kill for a mutant.
    out = []
    for n, a, _ in CASES:
        try:
            out.append((n, not mod.check(DB, a)))
        except Exception:
            out.append((n, None))
    return out


good = load(SRC)
for (n, a, want), (_, got) in zip(CASES, run(good)):
    ok(n + (": accepted" if want else ": refused"), got == want)

# The CLI: exit codes and the reason on stderr.
def cli(stdin):
    return subprocess.run([sys.executable, "-I", SRC, DB], input=stdin, capture_output=True, text=True)
r = cli('{"grants": ["GRANT SELECT ON `pfa_bw1129x`.* TO `u`@`%`"], "database": "pfa_bw1129s"}')
ok("cli: over-granted exits 1 and names the schema", r.returncode == 1 and "pfa_bw1129x" in r.stderr)
r = cli("not json")
ok("cli: non-JSON (a timeout page, a 409 body) exits 1", r.returncode == 1)
r = cli('{"grants": ["%s", "%s"], "database": "pfa_bw1129s"}' % (USAGE.replace("'", "'"), OWN))
ok("cli: the good user exits 0", r.returncode == 0)
r = cli(json.dumps(vit(DB, "information_schema", "mysql", "sys", "performance_schema")))
ok("cli: a Vitess login with only its own database exits 0", r.returncode == 0)
r = cli(json.dumps(vit(DB, "information_schema", "pfa_bw1129x")))
ok("cli: a Vitess login that lists a second database exits 1 and names it", r.returncode == 1 and "pfa_bw1129x" in r.stderr)

# Mutants: each edit must LOAD (differ from the source) and turn at least one case red.
text = open(SRC).read()
MUTANTS = {
    "accepts any schema": ('or name != db:', 'or False:'),
    "accepts any privilege on *.*": ('elif privs.strip().upper() != "USAGE":', 'elif False:'),
    "ignores DATABASE()": ('if answer.get("database") != db:', 'if False:'),
    "unparsable lines pass": ('bad.append("a grant line that is not understood: %s" % g[:80])\n            continue', 'continue'),
    "accepts a % pattern": ('"%" in name or re.search(r"\\\\", name) or name != db', 'name != db and "%" not in name'),
    "empty grants pass": ('or not answer["grants"] \\', '\\'),
    "Vitess: accepts any database": ('for other in sorted(seen - VITESS_SYSTEM - {db}):', 'for other in []:'),
    "Vitess: own database need not be listed": ('    if db not in seen:', '    if False:'),
    "Vitess: missing databases pass": ('if not isinstance(databases, list) or not databases or', 'if False and'),
    "Vitess: branch removed (PlanetScale refused again)": ('if isinstance(version, str) and version.endswith("-Vitess"):', 'if False:'),
    "Vitess: contains instead of endswith": ('version.endswith("-Vitess")', '"Vitess" in version'),
    "Vitess: DATABASE() ignored": ('        return bad + vitess_check(', '        return vitess_check('),
}
d = tempfile.mkdtemp(prefix="grants-mutant-")
for label, (old, new) in MUTANTS.items():
    if text.count(old) != 1:
        ok("mutant '%s': its edit target is in the source exactly once" % label, False); continue
    p = os.path.join(d, "m.py"); open(p, "w").write(text.replace(old, new))
    for f in (p + "c",):
        pass
    m = load(p)
    got = run(m)
    ok("mutant '%s' loaded (source differs)" % label, text.replace(old, new) != text)
    ok("mutant '%s' turns a case red" % label, any(g != w for (_, g), (_, _, w) in zip(got, CASES)))
    os.remove(p)
shutil.rmtree(d)
print("grants-check-test: " + ("all ok" if not fails else "%d failed" % fails))
sys.exit(1 if fails else 0)

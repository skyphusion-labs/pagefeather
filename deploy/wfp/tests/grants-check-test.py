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
# az1212 #2305 (ernst threat model F5, F6): AZURE MODE (azure=True), the strict guard of the shared flexible server.
# The generic cases above stay as they are: PlanetScale and an external MySQL are judged as before.
AZ_DB = "pfsite1"
AZ_FULL = "SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES"
AZ_FULL_MYSQL_ORDER = "SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, REFERENCES, INDEX, ALTER, CREATE TEMPORARY TABLES, LOCK TABLES, TRIGGER"
AZU = "GRANT USAGE ON *.* TO `u1`@`%`"
AZ_OWN = "GRANT %s ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL


def az(*g, database=AZ_DB, db=AZ_DB):
    return (ans(*g, database=database), db)


AZ_CASES = [  # (name, (answer, MYSQL_DATABASE), must_pass)
    ("azure good: USAGE on *.* and the exact allowlist on its own database", az(AZU, AZ_OWN), True),
    ("azure good: the same set in the server's own order", az(AZU, "GRANT %s ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL_MYSQL_ORDER), True),
    ("azure F6: WITH GRANT OPTION on the database grant (M2)", az(AZU, AZ_OWN + " WITH GRANT OPTION"), False),
    ("azure F6: WITH GRANT OPTION on the USAGE line", az(AZU + " WITH GRANT OPTION", AZ_OWN), False),
    ("azure F6: ALL PRIVILEGES on its own database", az(AZU, "GRANT ALL PRIVILEGES ON `pfsite1`.* TO `u1`@`%`"), False),
    ("azure F6: ALL PRIVILEGES WITH GRANT OPTION on its own database", az(AZU, "GRANT ALL PRIVILEGES ON `pfsite1`.* TO `u1`@`%` WITH GRANT OPTION"), False),
    ("azure: the allowlist on *.* (M1)", az("GRANT %s ON *.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure: ALL on *.*", az("GRANT ALL PRIVILEGES ON *.* TO `u1`@`%`"), False),
    ("azure: a dynamic privilege on *.*", az("GRANT SET_USER_ID ON *.* TO `u1`@`%`", AZ_OWN), False),
    ("azure: SELECT on *.<table>", az(AZU, AZ_OWN, "GRANT SELECT ON *.`t` TO `u1`@`%`"), False),
    ("azure F5: an unescaped _ in the grant, name with an underscore (M3)", az("GRANT %s ON `pf_site1`.* TO `u1`@`%%`" % AZ_FULL, db="pf_site1", database="pf_site1"), False),
    ("azure F5: an unescaped _ in the grant that matches a sibling database", az(AZU, "GRANT %s ON `pfsit_1`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure F5: an escaped \\_ in the grant", az(AZU, "GRANT %s ON `pfsit\\_1`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure F5: a % in the grant", az(AZU, "GRANT %s ON `pfsite%%`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure F5: a database name with an underscore is refused even when the grant matches it", az(AZU, "GRANT %s ON `pf\\_a1`.* TO `u1`@`%%`" % AZ_FULL, db="pf_a1", database="pf_a1"), False),
    ("azure: a second schema", az(AZU, AZ_OWN, "GRANT SELECT ON `pfsite2`.* TO `u1`@`%`"), False),
    ("azure: another schema only", az(AZU, "GRANT %s ON `pfother`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure: the mysql schema", az(AZU, AZ_OWN, "GRANT SELECT ON `mysql`.* TO `u1`@`%`"), False),
    ("azure: USAGE only (the database grant is missing)", az(AZU), False),
    ("azure: TRIGGER missing (the versions cache would fail)", az(AZU, "GRANT %s ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL.replace(", TRIGGER", "")), False),
    ("azure: one privilege too many (CREATE VIEW)", az(AZU, "GRANT %s, CREATE VIEW ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure: one privilege too many (EXECUTE)", az(AZU, "GRANT %s, EXECUTE ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure: one privilege too many (EVENT)", az(AZU, "GRANT %s, EVENT ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure: one privilege too many (CREATE ROUTINE)", az(AZU, "GRANT %s, CREATE ROUTINE ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure: one privilege too many (ALTER ROUTINE)", az(AZU, "GRANT %s, ALTER ROUTINE ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure: one privilege too many (SHOW VIEW)", az(AZU, "GRANT %s, SHOW VIEW ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure: SUPER on the database", az(AZU, "GRANT %s, SUPER ON `pfsite1`.* TO `u1`@`%%`" % AZ_FULL), False),
    ("azure: a table-level grant", az(AZU, AZ_OWN, "GRANT SELECT ON `pfsite1`.`wp_options` TO `u1`@`%`"), False),
    ("azure: a column privilege", az(AZU, "GRANT SELECT (id), INSERT ON `pfsite1`.* TO `u1`@`%`"), False),
    ("azure: a role grant", az(AZU, AZ_OWN, "GRANT `admin`@`%` TO `u1`@`%`"), False),
    ("azure: an unparsable line", az(AZU, AZ_OWN, "something else"), False),
    ("azure: the connection is on another database", az(AZU, AZ_OWN, database="pfother"), False),
    ("azure: no grant lines (fail closed)", az(), False),
    ("azure: a database name that is not ^[a-z][a-z0-9]{2,31}$ (capital)", az(AZU, "GRANT %s ON `PfSite1`.* TO `u1`@`%%`" % AZ_FULL, db="PfSite1", database="PfSite1"), False),
    ("azure: a Vitess version string does not switch the strict rules off", ({"grants": [AZU, AZ_OWN + " WITH GRANT OPTION"], "database": AZ_DB, "version": "8.4.13-Vitess", "databases": [AZ_DB]}, AZ_DB), False),
]
CASES = [(n, a, w, False, DB) for n, a, w in CASES] + [(n, a[0], w, True, a[1]) for n, a, w in AZ_CASES]
fails = 0


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def run(mod):
    # An exception is a result that differs from both accept and refuse (None): red for the source, a kill for a mutant.
    out = []
    for n, a, _, azure, db in CASES:
        try:
            out.append((n, not (mod.check(db, a, azure=True) if azure else mod.check(db, a))))
        except Exception:
            out.append((n, None))
    return out


good = load(SRC)
for (n, a, want, *_), (_, got) in zip(CASES, run(good)):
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
def cli_az(stdin, db=AZ_DB):
    return subprocess.run([sys.executable, "-I", SRC, db, "--azure"], input=stdin, capture_output=True, text=True)
r = cli_az(json.dumps({"grants": [AZU, AZ_OWN], "database": AZ_DB}))
ok("cli --azure: the door's grant lines exit 0", r.returncode == 0)
r = cli_az(json.dumps({"grants": [AZU, AZ_OWN + " WITH GRANT OPTION"], "database": AZ_DB}))
ok("cli --azure: WITH GRANT OPTION exits 1 and says so", r.returncode == 1 and "GRANT OPTION" in r.stderr)
r = cli_az(json.dumps({"grants": [AZU, "GRANT %s ON *.* TO `u1`@`%%`" % AZ_FULL], "database": AZ_DB}))
ok("cli --azure: a grant on *.* exits 1", r.returncode == 1)
r = subprocess.run([sys.executable, "-I", SRC, AZ_DB, "--azure", "x"], input="{}", capture_output=True, text=True)
ok("cli: an unknown extra argument is a usage error (not a pass)", r.returncode != 0)
r = cli(json.dumps({"grants": [AZU, AZ_OWN + " WITH GRANT OPTION"], "database": AZ_DB}).replace("pfa_bw1129s", "x"))
ok("cli: WITHOUT --azure the generic rules are unchanged (PlanetScale and external MySQL still pass this line)", subprocess.run([sys.executable, "-I", SRC, AZ_DB], input=json.dumps({"grants": [AZU, AZ_OWN + " WITH GRANT OPTION"], "database": AZ_DB}), capture_output=True, text=True).returncode == 0)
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
AZ_AT = text.index("def azure_check(")
AZ_MUTANTS = {  # each (old, new) is applied inside azure_check only
    "azure: accepts WITH GRANT OPTION (F6)": [('if GRANT_OPTION.search(line):', 'if False:')],
    "azure: no allowlist and no exact-set rule (ALL PRIVILEGES, F6)": [('if p not in AZURE_PRIVS:', 'if False:'), ('if not bad and union != AZURE_PRIVS:', 'if False:')],
    "azure: no allowlist alone stays refused by the exact-set rule (defence in depth: this one must STAY green)": [('if p not in AZURE_PRIVS:', 'if False:')],
    "azure: accepts privileges on *.*": [('elif privs.strip().upper() != "USAGE":', 'elif False:')],
    "azure: skips CREATE ROUTINE before the allowlist (ernst G1)": [('if p not in AZURE_PRIVS:', 'if p == "CREATE ROUTINE":\n                continue\n            if p not in AZURE_PRIVS:')],
    "azure: accepts another schema": [('if raw != db:', 'if False:')],
    "azure: no exact-set rule": [('if not bad and union != AZURE_PRIVS:', 'if False:')],
    "azure: accepts a table-level grant": [('if tbl_star != "*":\n            bad.append("a table-level grant', 'if False:\n            bad.append("a table-level grant')],
    "azure: unparsable lines pass": [('bad.append("a grant line that is not understood: %s" % g[:80])\n            continue', 'continue')],
    "azure: name rule and pattern rule both off (M3, F5)": [('if not AZURE_NAME.fullmatch(db):', 'if False:'), ('if re.search(r"[_%\\\\]", raw):', 'if False:')],
}
d = tempfile.mkdtemp(prefix="grants-mutant-")
for label, edits in AZ_MUTANTS.items():
    head, tail = text[:AZ_AT], text[AZ_AT:]
    good_edit = True
    for old, new in edits:
        if tail.count(old) != 1:
            good_edit = False; break
        tail = tail.replace(old, new)
    if not good_edit:
        ok("mutant '%s': its edit target is in azure_check exactly once" % label, False); continue
    p = os.path.join(d, "m.py"); open(p, "w").write(head + tail)
    got = run(load(p))
    ok("mutant '%s' loaded (source differs)" % label, head + tail != text)
    red = any(g != w for (_, g), (_, _, w, *_) in zip(got, CASES))
    ok("mutant '%s' turns a case red" % label, red != ("must STAY green" in label))
    os.remove(p)
MUTANTS["azure mode ignored (check never calls azure_check)"] = ('    if azure:\n        return bad + azure_check(db, answer["grants"])', '    if False:\n        return bad + azure_check(db, answer["grants"])')
AZ_END = text.index("def vitess_check(")
for label, (old, new) in MUTANTS.items():
    outside = text[:AZ_AT] + text[AZ_END:]  # azure_check has the same words; the generic mutants edit the rest only
    if outside.count(old) != 1:
        ok("mutant '%s': its edit target is in the source exactly once" % label, False); continue
    mutated = (text[:AZ_AT].replace(old, new) + text[AZ_AT:AZ_END] + text[AZ_END:].replace(old, new))
    p = os.path.join(d, "m.py"); open(p, "w").write(mutated)
    for f in (p + "c",):
        pass
    m = load(p)
    got = run(m)
    ok("mutant '%s' loaded (source differs)" % label, mutated != text)
    ok("mutant '%s' turns a case red" % label, any(g != w for (_, g), (_, _, w, *_) in zip(got, CASES)))
    os.remove(p)
shutil.rmtree(d)
print("grants-check-test: " + ("all ok" if not fails else "%d failed" % fails))
sys.exit(1 if fails else 0)

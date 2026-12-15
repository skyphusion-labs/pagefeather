#!/usr/bin/env python3
"""#2305: the per-site user against a REAL MySQL 8 server (ernst threat model, #2300 comment 7646061321, section 2).

A stub proves only the parser, so this test runs the door's own code (site_db.py) against a live server and then connects as
site user A to prove what A can and cannot do. It SKIPS (exit 0, says so) unless a server is named:

  PF_TEST_MYSQL_PORT=33399 PF_TEST_MYSQL_ADMIN_USER=... PF_TEST_MYSQL_ADMIN_PASSWORD=... python3 -I live-isolation-test.py

The server must have log_bin_trust_function_creators=ON (the Terraform module sets it on Azure; on a local server run
SET GLOBAL log_bin_trust_function_creators=1) and the admin needs CREATE USER and GRANT OPTION. The host is PF_TEST_MYSQL_HOST (default 127.0.0.1), so the
client uses --ssl-mode=REQUIRED (a local server has a self-signed certificate; Azure uses VERIFY_IDENTITY). Where this
runs, stated: a local mysqld 8.4, not Azure. The lead runs it, or the same checks by hand, on the Azure test server.
"""
import os
import re
import subprocess
import sys
import threading
import time

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
import site_db  # noqa: E402

PORT = os.environ.get("PF_TEST_MYSQL_PORT")
if not PORT:
    print("live-isolation-test: SKIP (PF_TEST_MYSQL_PORT is not set; no server named)")
    sys.exit(0)
ADMIN = os.environ["PF_TEST_MYSQL_ADMIN_USER"]
APW = os.environ["PF_TEST_MYSQL_ADMIN_PASSWORD"]
HOST = os.environ.get("PF_TEST_MYSQL_HOST", "127.0.0.1")
fails = 0


def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1


def cli(user, pw, sql, mode="REQUIRED", db=None, timeout=60):
    argv = ["mysql", "--no-defaults", "--batch", "--raw", "--skip-column-names", "--ssl-mode=" + mode, "-h", HOST, "-P", PORT, "-u", user]
    if db:
        argv.append(db)
    r = subprocess.run(argv, input=sql + "\n", capture_output=True, text=True, env=dict(os.environ, MYSQL_PWD=pw), timeout=timeout)
    return r.returncode, r.stdout, r.stderr


admin = site_db.MysqlCli(HOST, ADMIN, APW, port=int(PORT), ssl_mode="REQUIRED")
tag = site_db.new_user_name()[1:7]
dbA, dbB = "pfta" + tag, "pftb" + tag
quiet = lambda *_: None
A = site_db.make_site(admin, dbA, "ua" + tag, ADMIN, say=quiet)
B = site_db.make_site(admin, dbB, "ub" + tag, ADMIN, say=quiet)
uA, pA, uB, pB = A["user"], A["password"], B["user"], B["password"]
try:
    # the door's own grants pass the guard, read back from the server
    ok("the door's real grant lines pass grants_check.py --azure (SHOW GRANTS read from the live server)", site_db.user_problems(admin, dbA, uA) == [])
    # #2583: the cap the door sets, read back from the server, and the server-total check against the live @@max_connections
    cap = site_db.default_max_connections()
    ok("#2583 the site user has MAX_USER_CONNECTIONS %d (SHOW CREATE USER on the live server)" % cap,
       re.search(r"MAX_USER_CONNECTIONS %d\b" % cap, admin("SHOW CREATE USER %s" % site_db.account(uA))) is not None)
    total, used = site_db.server_room(admin, 1)
    over = total - used - site_db.ADMIN_RESERVE + 1  # one past the room: only the room check can refuse it (ernst N2 on #2597)
    dbC, uC = "pftc" + tag, "uc" + tag
    why = ""
    try:
        site_db.make_site(admin, dbC, uC, ADMIN, max_connections=over, say=quiet); refused = False
    except site_db.Refused as e:
        refused, why = True, str(e)
    ok("#2583 a cap one past the room (%d of %d, %d in use) is REFUSED by the room check on the live server, and nothing was made" % (over, total, used),
       1 <= over <= 500 and refused and "max_connections is %d" % total in why and site_db.count_schema(admin, dbC) == 0 and site_db.count_user(admin, uC) == 0)
    # #2583: cap changes an existing site user's limit on the live server (down to 20, the old default, then back up)
    down = site_db.set_cap(admin, dbA, uA, 20, ADMIN, say=quiet)
    shown20 = re.search(r"MAX_USER_CONNECTIONS 20\b", admin("SHOW CREATE USER %s" % site_db.account(uA))) is not None
    up = site_db.set_cap(admin, dbA, uA, None, ADMIN, say=quiet)
    shown = re.search(r"MAX_USER_CONNECTIONS %d\b" % cap, admin("SHOW CREATE USER %s" % site_db.account(uA))) is not None
    ok("#2583 cap on the live server: %d -> 20 -> %d, each read back in SHOW CREATE USER" % (cap, cap), down == (cap, 20) and shown20 and up == (20, cap) and shown)
    try:
        site_db.set_cap(admin, dbB, uA, None, ADMIN, say=quiet); wrong = False
    except (site_db.Refused, site_db.DbError):
        wrong = True
    ok("#2583 cap with another site's database is refused by verify on the live server", wrong)
    try:
        site_db.verify(admin, dbA, uA, ADMIN); v = True
    except Exception:
        v = False
    ok("verify (the remove door's proof) passes for A", v)
    # positive control FIRST: without it every denial below could be a failed connection
    rc, out, err = cli(uA, pA, "SELECT 1", db=dbA)
    ok("positive control: A connects (TLS)", rc == 0 and out.strip() == "1")
    rc, out, err = cli(uA, pA, "CREATE TABLE t1 (id INT PRIMARY KEY, v INT); CREATE TABLE log1 (n INT); INSERT INTO t1 VALUES (1, 1); "
                       "CREATE TRIGGER trg1 AFTER INSERT ON t1 FOR EACH ROW UPDATE log1 SET n = n + 1; DROP TRIGGER trg1; DROP TABLE log1; DROP TABLE t1", db=dbA)
    ok("positive control: A can CREATE TABLE, INSERT, CREATE TRIGGER, DROP TRIGGER, DROP TABLE in its own database (%s)" % err.strip()[:80], rc == 0)
    # denials on B's database
    for what, sql in (("SELECT on B", "SELECT 1 FROM `%s`.wp_options" % dbB), ("INSERT on B", "INSERT INTO `%s`.wp_options VALUES (1)" % dbB),
                      ("CREATE TABLE on B", "CREATE TABLE `%s`.x (a INT)" % dbB), ("DROP DATABASE B", "DROP DATABASE `%s`" % dbB)):
        rc, out, err = cli(uA, pA, sql)
        ok("denied: " + what, rc != 0 and "denied" in err.lower())
    for what, sql in (("CREATE USER", "CREATE USER zz1 IDENTIFIED BY 'abcdefgh12345'"), ("GRANT to B on A's own database", "GRANT SELECT ON `%s`.* TO `%s`@`%%`" % (dbA, uB)),
                      ("SELECT from mysql.user", "SELECT user FROM mysql.user")):
        rc, out, err = cli(uA, pA, sql)
        ok("denied: " + what, rc != 0 and "denied" in err.lower())
    rc, out, err = cli(uA, pA, "SHOW DATABASES")
    seen = set(out.split())
    ok("SHOW DATABASES gives A's database and information_schema only: %s" % sorted(seen), rc == 0 and dbA in seen and dbB not in seen and seen <= {dbA, "information_schema", "performance_schema"})
    rc, o1, e1 = cli(uA, pA, "USE `%s`" % dbB)
    rc2, o2, e2 = cli(uA, pA, "USE `nosuchdb%s`" % tag)
    norm = lambda e: re.sub(r"`[^`]*`|'[^']*'|\b(pftb|nosuchdb)\w*", "X", e.strip())
    ok("a guess at an existing name and at a missing name give the same refusal (%s)" % norm(e1)[:70], rc != 0 and rc2 != 0 and norm(e1) == norm(e2))
    # B's thread is invisible to A (no PROCESS)
    t = threading.Thread(target=lambda: cli(uB, pB, "SELECT SLEEP(6)", timeout=30)); t.start()
    time.sleep(2)
    rc, out, err = cli(uA, pA, "SELECT COUNT(*) FROM information_schema.processlist WHERE user = '%s'" % uB)
    ok("the process list shows no thread of B", rc == 0 and out.strip() == "0")
    t.join()
    # TLS off is refused
    rc, out, err = cli(uA, pA, "SELECT 1", mode="DISABLED")
    ok("a connection with TLS off is refused (REQUIRE SSL; %s)" % err.strip()[:60], rc != 0)
    # F4: the trigger survives a rotation by ALTER USER, because the definer name is unchanged
    rc, out, err = cli(uA, pA, "CREATE TABLE wp_options (id INT PRIMARY KEY, v INT); CREATE TABLE ver (n INT); INSERT INTO ver VALUES (0); "
                       "CREATE TRIGGER trg_v AFTER UPDATE ON wp_options FOR EACH ROW UPDATE ver SET n = n + 1; INSERT INTO wp_options VALUES (1, 1)", db=dbA)
    ok("A made the versions-cache shape (table, trigger) in its database (%s)" % err.strip()[:60], rc == 0)
    n = site_db.rotate(admin, uA, ADMIN, say=quiet)
    ok("rotate keeps the user name (ALTER USER, F4)", n["user"] == uA and n["password"] != pA)
    rc, out, err = cli(uA, pA, "SELECT 1")
    ok("the OLD password is refused after the rotation", rc != 0)
    rc, out, err = cli(uA, n["password"], "UPDATE wp_options SET v = 2 WHERE id = 1; SELECT n FROM ver", db=dbA)
    ok("after the rotation a write still fires the trigger (definer exists): ver.n = %s" % out.strip(), rc == 0 and out.strip() == "1")
    # A trigger whose definer user is gone: measured, so the runbook rule (never a new name) is not assumed.
    admin("DROP USER `%s`@`%%`" % uA)
    rc, out, err = cli(ADMIN, APW, "UPDATE wp_options SET v = 3 WHERE id = 1", db=dbA)
    ok("MEASURED: with the definer user gone, a write to the table with the trigger fails (%s)" % err.strip()[:90], rc != 0)
    admin("CREATE USER `%s`@`%%` IDENTIFIED BY 'recreatedpw123' REQUIRE SSL" % uA)  # put it back so the drop below can run
    admin("GRANT %s ON `%s`.* TO `%s`@`%%`" % (site_db.PRIVS, dbA, uA))
    # MUTANT users made straight on the real server: the guard reads their REAL SHOW GRANTS and must refuse each (M1, M2, M3).
    mut = {"M1 grant on *.*": "GRANT %s ON *.* TO `%s`@`%%`", "M2 WITH GRANT OPTION": "GRANT %s ON `" + dbA + "`.* TO `%s`@`%%` WITH GRANT OPTION",
           "M3 unescaped pattern that matches both databases": "GRANT %s ON `pft_" + tag[:0] + "%%`.* TO `%s`@`%%`"}
    for i, (label, tmpl) in enumerate(mut.items()):
        mu = "um%d%s" % (i + 1, tag)
        admin("CREATE USER `%s`@`%%` IDENTIFIED BY 'mutantpw12345' REQUIRE SSL" % mu)
        try:
            admin(tmpl % (site_db.PRIVS, mu))
            probs = site_db.user_problems(admin, dbA, mu)
            ok("real-server mutant %s: the guard refuses the REAL SHOW GRANTS (%s)" % (label, (probs or ["NOT REFUSED"])[0][:70]), len(probs) > 0)
        finally:
            admin("DROP USER `%s`@`%%`" % mu)
    # the unescaped pattern really does reach both databases on this server (so M3 is a real hole, not a theory)
    admin("CREATE USER `um9%s`@`%%` IDENTIFIED BY 'mutantpw12345'" % tag)
    try:
        admin("GRANT SELECT ON `pft_%%`.* TO `um9%s`@`%%`" % tag)
        rc1, o1, e1 = cli("um9" + tag, "mutantpw12345", "SELECT 1 FROM `%s`.nosuchtable" % dbA)
        rc2, o2, e2 = cli("um9" + tag, "mutantpw12345", "SELECT 1 FROM `%s`.nosuchtable" % dbB)
        ok("MEASURED: a grant on `pft_%%` reaches BOTH databases pfta... and pftb... (past the privilege check: %s)" % e1.strip()[:50], "denied" not in e1.lower() and "denied" not in e2.lower())
    finally:
        admin("DROP USER `um9%s`@`%%`" % tag)
finally:
    for d, u in ((dbA, uA), (dbB, uB)):
        try:
            site_db.drop(admin, d, u, ADMIN, say=quiet)
        except Exception as e:
            print("  cleanup: could not drop %s/%s: %s" % (d, u, e))
ok("drop read back: both databases and both users are gone", site_db.count_schema(admin, dbA) == 0 and site_db.count_schema(admin, dbB) == 0 and site_db.count_user(admin, uA) == 0 and site_db.count_user(admin, uB) == 0)
print("live-isolation-test: " + ("all ok" if not fails else "%d failed" % fails))
sys.exit(1 if fails else 0)

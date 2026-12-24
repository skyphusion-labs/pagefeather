#!/usr/bin/env python3
"""A stateful stand-in for the `mysql` client, for the offline tests of #2305 (PF_MYSQL_BIN points at it).

It reads SQL on stdin, keeps the server in $FAKE_MYSQL_STATE (a directory), and understands only the statements the door
and the remove door send. Anything else is an error, so a new statement shows up in a test. It is a STUB: it proves the
decision path, never the server's own behaviour; deploy/azure-mysql/tests/live-isolation-test.py does that against a real
MySQL 8. Knobs (environment): FAKE_FAIL_ON=<text> fails any statement containing the text (exit 1); FAKE_DROP_STICKS=1 makes
DROP DATABASE do nothing; FAKE_CAP_STICKS=1 makes ALTER USER ... WITH MAX_USER_CONNECTIONS do nothing; FAKE_COUNT_ODD=1 answers a count that is not a number; FAKE_MAX_CONNECTIONS=<n> is the server's
max_connections (default 171, the Azure B1ms default) and FAKE_USED_CONNECTIONS=<n> adds caps of users made elsewhere.
For the account list of #4438: FAKE_ACCOUNTS=user@host:cap[:Y],... adds accounts (Y is locked) and FAKE_ROWS_SHORT=1 leaves
the last row out. Every statement is appended to sql.log and
every call (argv, whether MYSQL_PWD was set) to calls.log.
"""
import json
import os
import re
import sys

st = os.environ["FAKE_MYSQL_STATE"]
f = os.path.join(st, "server.json")
S = json.load(open(f)) if os.path.exists(f) else {"dbs": ["information_schema", "mysql", "sys", "performance_schema"], "users": {}}
open(os.path.join(st, "calls.log"), "a").write("%s | pwd=%s\n" % (" ".join(sys.argv[1:]), "SET" if os.environ.get("MYSQL_PWD") else "none"))
for _a in sys.argv[1:]:  # what --ssl-ca pointed at when the client ran: its path, mode and SHA-256 of the certificate (pagefeather#2428)
    if _a.startswith("--ssl-ca="):
        import hashlib, ssl, stat
        _p = _a[len("--ssl-ca="):]
        try:
            _fp = hashlib.sha256(ssl.PEM_cert_to_DER_cert(open(_p).read())).hexdigest().upper()
            _fp = ":".join(_fp[i:i + 2] for i in range(0, 64, 2))
            _mode = "%o" % stat.S_IMODE(os.stat(_p).st_mode)
        except Exception as _e:
            _fp, _mode = "unreadable:" + type(_e).__name__, "-"
        open(os.path.join(st, "ca.log"), "a").write("%s | mode=%s | sha256=%s\n" % (_p, _mode, _fp))
sql = sys.stdin.read().strip().rstrip(";")
open(os.path.join(st, "sql.log"), "a").write(sql + "\n")


def err(msg):
    print("ERROR 1064 (42000) at line 1: " + msg, file=sys.stderr)
    sys.exit(1)


def save():
    json.dump(S, open(f, "w"))


if os.environ.get("FAKE_FAIL_ON") and os.environ["FAKE_FAIL_ON"] in sql:
    err("forced failure")
m = re.fullmatch(r"SELECT COUNT\(\*\) FROM information_schema\.schemata WHERE schema_name = '([A-Za-z0-9_]+)'", sql)
if m:
    print("x" if os.environ.get("FAKE_COUNT_ODD") else S["dbs"].count(m.group(1)))
    sys.exit(0)
m = re.fullmatch(r"SELECT COUNT\(\*\) FROM mysql\.user WHERE User = '([A-Za-z0-9]+)' AND Host = '%'", sql)
if m:
    print("x" if os.environ.get("FAKE_COUNT_ODD") else (1 if m.group(1) in S["users"] else 0))
    sys.exit(0)
if sql == "SELECT @@GLOBAL.max_connections":
    print(os.environ.get("FAKE_MAX_CONNECTIONS", "171"))
    sys.exit(0)
if sql == "SELECT COALESCE(SUM(max_user_connections), 0) FROM mysql.user WHERE max_user_connections > 0":
    print(int(os.environ.get("FAKE_USED_CONNECTIONS", "0")) + sum(u.get("max", 0) for u in S["users"].values()))
    sys.exit(0)
def accounts():
    rows = [(n, "%", u.get("max", 0), "N") for n, u in S["users"].items()]
    for item in [x for x in os.environ.get("FAKE_ACCOUNTS", "").split(",") if x]:
        name, rest = item.split("@")
        host, cap, locked = (rest.split(":") + ["N"])[:3]
        rows.append((name, host, int(cap), locked))
    return rows


if sql == "SELECT COUNT(*) FROM mysql.user":
    print("x" if os.environ.get("FAKE_COUNT_ODD") else len(accounts()))
    sys.exit(0)
if sql == "SELECT User, Host, max_user_connections, account_locked FROM mysql.user":
    for row in accounts()[: -1 if os.environ.get("FAKE_ROWS_SHORT") else None]:
        print("%s\t%s\t%d\t%s" % row)
    sys.exit(0)
m = re.fullmatch(r"SELECT schema_name FROM information_schema\.schemata WHERE schema_name REGEXP '(.+)'", sql)   # pagefeather#3457: the sweep's list; FAKE_LIST_EXTRA adds raw names the server lists whatever the pattern (a stub of a looser server regexp)
if m:
    for n in S["dbs"]:
        if re.search(m.group(1), n):
            print(n)
    for n in [x for x in os.environ.get("FAKE_LIST_EXTRA", "").split(",") if x]:
        print(n)
    sys.exit(0)
m = re.fullmatch(r"SELECT User FROM mysql\.user WHERE Host = '%' AND User REGEXP '(.+)'", sql)
if m:
    for n in list(S["users"]):
        if re.search(m.group(1), n):
            print(n)
    for n in [x for x in os.environ.get("FAKE_LIST_EXTRA", "").split(",") if x]:
        print(n)
    sys.exit(0)
m = re.fullmatch(r"CREATE DATABASE `([a-z0-9_]+)` CHARACTER SET utf8mb4", sql)
if m:
    if m.group(1) in S["dbs"]:
        err("database exists")
    S["dbs"].append(m.group(1)); save(); sys.exit(0)
m = re.fullmatch(r"CREATE USER '([A-Za-z0-9]+)'@'%' IDENTIFIED BY '[A-Za-z0-9]+'( REQUIRE SSL)?(?: WITH MAX_USER_CONNECTIONS (\d+))?", sql)
if m:
    if m.group(1) in S["users"]:
        err("user exists")
    S["users"][m.group(1)] = {"grants": [], "ssl": bool(m.group(2)), "max": int(m.group(3) or 0)}; save(); sys.exit(0)
m = re.fullmatch(r"GRANT (.+?) ON (\S+) TO '([A-Za-z0-9]+)'@'%'( WITH GRANT OPTION)?", sql)
if m:
    if m.group(3) not in S["users"]:
        err("no such user")
    S["users"][m.group(3)]["grants"].append("GRANT %s ON %s TO `%s`@`%%`%s" % (m.group(1), m.group(2), m.group(3), m.group(4) or ""))
    save(); sys.exit(0)
m = re.fullmatch(r"SHOW GRANTS FOR '([A-Za-z0-9]+)'@'%'", sql)
if m:
    u = S["users"].get(m.group(1))
    if u is None:
        err("no such user")
    print("GRANT USAGE ON *.* TO `%s`@`%%`" % m.group(1))
    for g in u["grants"]:
        print(g)
    sys.exit(0)
m = re.fullmatch(r"SHOW CREATE USER '([A-Za-z0-9]+)'@'%'", sql)
if m:
    u = S["users"].get(m.group(1))
    if u is None:
        err("no such user")
    print("CREATE USER `%s`@`%%` IDENTIFIED WITH 'caching_sha2_password' AS '$A$005$x' REQUIRE %s PASSWORD EXPIRE DEFAULT" % (m.group(1), "SSL" if u["ssl"] else "NONE"))
    sys.exit(0)
m = re.fullmatch(r"SELECT max_user_connections FROM mysql\.user WHERE User = '([A-Za-z0-9]+)' AND Host = '%'", sql)
if m:
    u = S["users"].get(m.group(1))
    print("x" if os.environ.get("FAKE_COUNT_ODD") else ("" if u is None else u.get("max", 0)))
    sys.exit(0)
m = re.fullmatch(r"ALTER USER '([A-Za-z0-9]+)'@'%' WITH MAX_USER_CONNECTIONS (\d+)", sql)
if m:
    if m.group(1) not in S["users"]:
        err("no such user")
    if not os.environ.get("FAKE_CAP_STICKS"):
        S["users"][m.group(1)]["max"] = int(m.group(2)); save()
    sys.exit(0)
m = re.fullmatch(r"ALTER USER '([A-Za-z0-9]+)'@'%' IDENTIFIED BY '[A-Za-z0-9]+'", sql)
if m:
    if m.group(1) not in S["users"]:
        err("no such user")
    sys.exit(0)
m = re.fullmatch(r"DROP USER '([A-Za-z0-9]+)'@'%'", sql)
if m:
    if m.group(1) not in S["users"]:
        err("no such user")
    del S["users"][m.group(1)]; save(); sys.exit(0)
m = re.fullmatch(r"DROP DATABASE `([a-z0-9_]+)`", sql)
if m:
    if m.group(1) not in S["dbs"]:
        err("no such database")
    if not os.environ.get("FAKE_DROP_STICKS"):
        S["dbs"].remove(m.group(1)); save()
    sys.exit(0)
err("the fake does not understand: " + sql[:80])

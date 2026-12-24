#!/usr/bin/env python3
"""The per-site database and least-privilege user on the shared Azure MySQL flexible server (sprint az1212, #2305).

The Azure twin of the PlanetScale per-site step (#2266). The operator runs it on their own machine, with the ADMIN
login. The admin login is never given to a site, a Worker, a Hyperdrive config or a contract file (ernst threat model,
#2300 comment 7646061321, F8).

  site_db.py create  --database NAME [--user NAME] [--max-connections N] --out FILE [--dry-run]
  site_db.py rotate  --user NAME --out FILE
  site_db.py check   --database NAME --user NAME          read SHOW GRANTS FOR the user, judge it (exit 0 / 1 / 2)
  site_db.py verify  --database NAME --user NAME          the remove door's proof: 1 schema, 1 user, grants on that schema only
  site_db.py drop    --database NAME --user NAME          verify, DROP USER, DROP DATABASE, read back both gone
  site_db.py plan    --database NAME [--user NAME]        print the SQL of create with the password masked; no connection
  site_db.py sweep   --keep-tag TAG                       drop every conformance database and user of OTHER rounds (pagefeather#3457)
  site_db.py room    --creates N                          refuse unless N more default-cap users fit on the server (pagefeather#3457)
  site_db.py cap     --database NAME --user NAME [--max-connections N]
                                                          verify, then set an existing site user's MAX_USER_CONNECTIONS (default 70)
                                                          if the server has room; read back (#2583: raise a site made with 20)
  site_db.py limits  --secrets-file FILE                  read only, for the direct MySQL stage (#4438): one JSON line with
                                                          @@max_connections, the site user's limit and the other limits

Environment (the admin login; read once, then removed from this process):
  AZ_MYSQL_HOST              <server>.mysql.database.azure.com (exact suffix)
  AZ_MYSQL_ADMIN_USER        the admin login
  AZ_MYSQL_ADMIN_PASSWORD    its password (reaches the mysql client through MYSQL_PWD only, never argv)
  PF_MYSQL_BIN               the mysql client (default: mysql). A test seam.
  AZ_MYSQL_SSL_CA            a CA file for the client (optional); the client uses --ssl-mode=VERIFY_IDENTITY. With none, the
                             DigiCert Global Root G2 PEM vendored in deploy/onboard/azure-ca.mjs is written to a private temp
                             file for each client call and removed after it (the MySQL 8 client on Linux needs a CA file for
                             that mode and does not read the system store). The mode is never weakened.

Exit codes: 0 done, 1 REFUSED (a rule said no; create rolled back what it made), 2 could not check or could not finish
(a database error, a missing setting, a leftover). FAIL CLOSED: an answer that is not understood is never a pass.

What create does, in order (every statement is one client call; none is IF NOT EXISTS):
  1. names: ^[a-z][a-z0-9]{2,31}$ for the database and the user (no underscore, F5), not a system name, not the admin;
     the schema count and the user count of the name must be 0 (an existing name is a stop, never a reuse);
  2. the server has room: n plus the caps of the users already there plus ADMIN_RESERVE must not pass @@max_connections
     (pagefeather#2583; n defaults to the Hyperdrive limit plus headroom in deploy/onboard/site-connections.mjs, 70);
     CREATE DATABASE; CREATE USER ... REQUIRE SSL WITH MAX_USER_CONNECTIONS n;
  3. GRANT <the allowlist> ON `db`.* (no WITH GRANT OPTION, no *.*);
  4. SHOW GRANTS FOR the new user, as admin, through grants_check.py --azure (F6, F8), and SHOW CREATE USER must say
     REQUIRE SSL. A refusal DROPs the user and the database it just made, and writes no credential;
  5. only then the credential file (mode 600, exclusive create) holds host, port, database, user and password.
The password is 40 characters of A-Za-z0-9, so it needs no quoting and no escaping in SQL or in a mysql:// URL.

F4: rotation is ALTER USER ... IDENTIFIED BY, never a new user name. A trigger runs as the user that made it (the
definer). A new name leaves every trigger of the versions cache (runtime/cache-versions.mjs) with a definer that does not
exist, and every write to wp_options then fails.
F7: this file never sets a server-wide setting. sql_mode and the other server parameters are set once, in Terraform
(deploy/azure-mysql).
"""
import argparse
import json
import os
import re
import hashlib
import secrets
import ssl
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "wfp"))
import grants_check  # noqa: E402

NAME_RE = re.compile(r"[a-z][a-z0-9]{2,31}")
HOST_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.mysql\.database\.azure\.com")
PW_RE = re.compile(r"[A-Za-z0-9]{32,64}")
RESERVED_EXACT = frozenset(("mysql", "sys", "information_schema", "performance_schema", "root", "azure_superuser",
                            "azure_sys", "flexibleserverdb", "mysql_native_password"))
PRIVS = ("SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, "
         "CREATE TEMPORARY TABLES, LOCK TABLES")
# The connection numbers have ONE copy too, deploy/onboard/site-connections.mjs (pagefeather#2583): the Hyperdrive config's
# origin_connection_limit and the headroom added to it give the default MAX_USER_CONNECTIONS (60 + 10 = 70). Read below.
CONN_MJS = os.path.join(HERE, "..", "onboard", "site-connections.mjs")
# Connections kept free for the admin login and the server's own sessions when the per-site caps are added up (a margin,
# not a measured Azure figure).
ADMIN_RESERVE = 10
# The accounts MySQL itself makes (manual, "Reserved Accounts"), each by exact user and host. Any other account with no
# limit refuses a direct site (#4438). The accounts Azure makes are not measured yet (#4317), so none is listed.
SYSTEM_ACCOUNTS = frozenset((("mysql.infoschema", "localhost"), ("mysql.session", "localhost"), ("mysql.sys", "localhost")))
# The ONE copy of the Azure MySQL chain root (pagefeather#2371) is the string in deploy/onboard/azure-ca.mjs; onboard uploads
# it to Hyperdrive and this file reads it, so the two cannot drift. Python cannot import the .mjs, so it reads the text.
CA_MJS = os.path.join(HERE, "..", "onboard", "azure-ca.mjs")


class Refused(Exception):
    pass


class DbError(Exception):
    pass


def site_connection_numbers(path=None):
    """(limit, headroom) from site-connections.mjs. Anything not in the expected form is an error, never a guess."""
    try:
        with open(path or CONN_MJS, encoding="utf-8") as f:
            src = f.read()
    except OSError:
        raise DbError("the connection numbers file site-connections.mjs could not be read; run from a clone of the repository")
    got = []
    for name in ("SITE_CONNECTION_LIMIT", "SITE_CONNECTION_HEADROOM"):
        m = re.findall(r"^export const %s = (\d{1,3});$" % name, src, re.M)
        if len(m) != 1:
            raise DbError("site-connections.mjs has no single `export const %s = <number>;` line" % name)
        got.append(int(m[0]))
    limit, headroom = got
    if not (5 <= limit <= 100 and 0 <= headroom <= 100):
        raise DbError("site-connections.mjs holds numbers out of range (limit 5 to 100, headroom 0 to 100)")
    return limit, headroom


def default_max_connections():
    limit, headroom = site_connection_numbers()
    return limit + headroom


def check_name(kind, name, admin=""):
    if not isinstance(name, str) or not NAME_RE.fullmatch(name):
        raise Refused("the %s name is not ^[a-z][a-z0-9]{2,31}$ (no underscore, no capital, 3 to 32 characters)" % kind)
    if name in RESERVED_EXACT or name == admin:
        raise Refused("the %s name %s is a system name or the admin login" % (kind, name))


def database_name_for(site):
    """A database name from a site name: lower case letters and digits only, a letter first, 3 to 32 characters."""
    n = re.sub(r"[^a-z0-9]", "", str(site).lower())
    if not n or not n[0].isalpha():
        n = "pf" + n
    return n[:32]


def new_password():
    return "".join(secrets.choice("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789") for _ in range(40))


def new_user_name():
    return "u" + secrets.token_hex(8)  # random, not the site name (ernst: a name is not a guess)


def qi(name):  # a checked name in backticks; check_name already ran
    if not NAME_RE.fullmatch(name):
        raise Refused("a name that is not checked reached the SQL builder")
    return "`" + name + "`"


def qs(value):  # a string that is only letters and digits
    if not re.fullmatch(r"[A-Za-z0-9]+", value):
        raise Refused("a value that is not plain letters and digits reached the SQL builder")
    return "'" + value + "'"


def account(user):
    return qs(user) + "@'%'"


def _check_max(max_connections):
    if max_connections is None:
        max_connections = default_max_connections()
    if not isinstance(max_connections, int) or isinstance(max_connections, bool) or not 1 <= max_connections <= 500:
        raise Refused("MAX_USER_CONNECTIONS must be a whole number from 1 to 500")
    return max_connections


def plan_statements(database, user, max_connections=None):
    """The SQL of create for `plan` and `create --dry-run`. No password value is made or passed here: the text is the fixed '***'."""
    max_connections = _check_max(max_connections)
    return [
        "CREATE DATABASE %s CHARACTER SET utf8mb4" % qi(database),
        "CREATE USER %s IDENTIFIED BY '***' REQUIRE SSL WITH MAX_USER_CONNECTIONS %d" % (account(user), max_connections),
        "GRANT %s ON %s.* TO %s" % (PRIVS, qi(database), account(user)),
    ]


def create_statements(database, user, password, max_connections=None):
    """The SQL of create, in order. F5: the names hold no _ or %, so the grant needs no pattern escape."""
    max_connections = _check_max(max_connections)
    return [
        "CREATE DATABASE %s CHARACTER SET utf8mb4" % qi(database),
        "CREATE USER %s IDENTIFIED BY %s REQUIRE SSL WITH MAX_USER_CONNECTIONS %d" % (account(user), qs(password), max_connections),
        "GRANT %s ON %s.* TO %s" % (PRIVS, qi(database), account(user)),
    ]


def vendored_ca_pem(path=CA_MJS):
    """The vendored DigiCert Global Root G2 PEM, read from azure-ca.mjs and checked against the SHA-256 that file pins.
    Anything that does not match is an error, never a fallback to a weaker mode or an unchecked file."""
    try:
        with open(path, encoding="utf-8") as f:
            src = f.read()
    except OSError:
        raise DbError("the vendored CA file %s could not be read; run from a clone of the repository or set AZ_MYSQL_SSL_CA" % os.path.basename(path))
    m = re.search(r"AZURE_CA_PEM = `\s*(-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----)\s*`", src)
    fp = re.search(r"AZURE_CA_SHA256 = '([0-9A-F]{2}(?::[0-9A-F]{2}){31})'", src)
    if not (m and fp):
        raise DbError("the vendored CA file has no PEM and fingerprint in the expected form; set AZ_MYSQL_SSL_CA")
    pem = m.group(1).strip() + "\n"
    try:
        der = ssl.PEM_cert_to_DER_cert(pem)
    except ValueError:
        raise DbError("the vendored CA PEM is not a certificate; set AZ_MYSQL_SSL_CA")
    got = hashlib.sha256(der).hexdigest().upper()
    if ":".join(got[i:i + 2] for i in range(0, 64, 2)) != fp.group(1):
        raise DbError("the vendored CA PEM does not match its pinned SHA-256; set AZ_MYSQL_SSL_CA")
    return pem


class MysqlCli:
    """The admin session: one mysql client call for each statement. The password goes in MYSQL_PWD, the SQL on stdin."""

    def __init__(self, host, admin, password, binary=None, ssl_ca=None, port=3306, ssl_mode="VERIFY_IDENTITY"):
        self.host, self.admin, self.password = host, admin, password
        self.port, self.ssl_mode = port, ssl_mode
        self.binary = binary or os.environ.get("PF_MYSQL_BIN") or "mysql"
        self.ssl_ca = ssl_ca

    def __call__(self, sql):
        ca, tmp = self.ssl_ca, None
        if not ca:
            # No CA given: pass the vendored root, so VERIFY_IDENTITY still holds on a client that has no CA bundle to use.
            pem = vendored_ca_pem()
            fd, tmp = tempfile.mkstemp(prefix="pf-azure-ca-", suffix=".pem")
            with os.fdopen(fd, "w") as f:
                f.write(pem)
            ca = tmp
        try:
            argv = [self.binary, "--batch", "--raw", "--skip-column-names", "--ssl-mode=" + self.ssl_mode,
                    "--ssl-ca=" + ca, "-h", self.host, "-P", str(self.port), "-u", self.admin]
            env = dict(os.environ, MYSQL_PWD=self.password)
            try:
                r = subprocess.run(argv, input=sql + "\n", capture_output=True, text=True, env=env, timeout=120)
            except FileNotFoundError:
                raise DbError("the mysql client was not found (%s): install it (Ubuntu: sudo apt-get install -y mysql-client; "
                              "macOS: brew install mysql-client, then put it on your PATH) or set PF_MYSQL_BIN" % self.binary)
            except (OSError, subprocess.TimeoutExpired) as e:
                raise DbError("the mysql client did not run: %s" % type(e).__name__)
        finally:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
        if r.returncode != 0:
            err = (r.stderr or "").replace(self.password, "***").strip().splitlines()
            raise DbError("mysql exited %d: %s" % (r.returncode, err[0][:200] if err else "no message"))
        return r.stdout


def scalar(run, sql):
    out = run(sql).strip().splitlines()
    if len(out) != 1 or not re.fullmatch(r"\d+", out[0].strip()):
        raise DbError("an answer that is not one number: %r" % (out[:2],))
    return int(out[0])


def count_schema(run, database):
    return scalar(run, "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = %s" % qs(database))


def count_user(run, user):
    return scalar(run, "SELECT COUNT(*) FROM mysql.user WHERE User = %s AND Host = '%%'" % qs(user))


def user_problems(run, database, user, ssl=True):
    """SHOW GRANTS FOR the user (as admin), through grants_check.py --azure. [] means it passes."""
    lines = [l.strip() for l in run("SHOW GRANTS FOR %s" % account(user)).splitlines() if l.strip()]
    bad = grants_check.check(database, {"grants": lines, "database": database}, azure=True)
    if ssl:
        cu = run("SHOW CREATE USER %s" % account(user))
        if not re.search(r"\bREQUIRE\s+SSL\b", cu, re.I):
            bad.append("the user is not REQUIRE SSL")
    return bad


def server_room(run, max_connections, replaces=0):
    """pagefeather#2583: refuse a cap that would let the per-site caps add up past the server's max_connections.
    Reads, as admin, @@max_connections and the sum of every account's max_user_connections (an account with 0 has no cap
    of its own and is not counted; ADMIN_RESERVE stands in for the admin and the server's own sessions). Nothing is made.
    `replaces` is the current cap of a user whose cap is being changed (`cap`): it is in the sum now and is taken out."""
    total = scalar(run, "SELECT @@GLOBAL.max_connections")
    used = scalar(run, "SELECT COALESCE(SUM(max_user_connections), 0) FROM mysql.user WHERE max_user_connections > 0")
    if not 0 <= replaces <= used:
        raise DbError("the user's own cap (%d) is not in the sum of caps (%d); not understood" % (replaces, used))
    used -= replaces
    if max_connections + used + ADMIN_RESERVE > total:
        raise Refused("the server's max_connections is %d, the other sites on it have caps that add up to %d, and %d are kept "
                      "for the admin; a user with MAX_USER_CONNECTIONS %d would pass the total (%d > %d). Use a smaller "
                      "--max-connections (at most %d here) or a bigger server (more max_connections)" % (
                          total, used, ADMIN_RESERVE, max_connections, max_connections + used + ADMIN_RESERVE, total,
                          max(0, total - used - ADMIN_RESERVE)))
    return total, used


def read_limits(run, site_user, admin):
    """#4438, rule C17: the numbers connectionBudget needs, read as admin. Nothing is changed. A part read, a missing
    row and an unlocked account with no limit are refusals. A locked account cannot connect and is not counted."""
    if site_user == admin:
        raise Refused("the site user of the secrets file is the admin login")
    maximum = scalar(run, "SELECT @@GLOBAL.max_connections")
    count = scalar(run, "SELECT COUNT(*) FROM mysql.user")
    rows = [line.split("\t") for line in run("SELECT User, Host, max_user_connections, account_locked FROM mysql.user").splitlines()]
    if len(rows) != count or any(len(r) != 4 or not re.fullmatch(r"[0-9]+", r[2]) or r[3] not in ("Y", "N") for r in rows):
        raise DbError("the account list was not read whole")
    site, others, unlimited = None, [], []
    for user, host, cap, locked in rows:
        cap = int(cap)
        if locked == "Y":
            continue
        if (user, host) == (site_user, "%"):
            site = cap
        elif cap:
            others.append(cap)
        elif (user, host) != (admin, "%") and (user, host) not in SYSTEM_ACCOUNTS:
            unlimited.append("'%s'@'%s'" % tuple(re.sub(r"[^A-Za-z0-9_.%:-]", "?", v)[:80] for v in (user, host)))
    if site is None:
        raise Refused("the site user of the secrets file is not on the server, unlocked, with host '%'")
    if not site:
        raise Refused("the site user has no connection limit (max_user_connections 0). Set one with site_db.py cap")
    if unlimited:
        raise Refused("no connection limit (max_user_connections 0) on: %s. Set a limit on each, or drop it" % ", ".join(unlimited))
    return {"maximum": maximum, "reserve": ADMIN_RESERVE, "siteCap": site, "otherCaps": others}


def secrets_site(path):
    """(host, user) of the direct secrets file. deploy/lib/mysql-stage.mjs has checked the file before this runs."""
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        host, user = data["MYSQL_DIRECT_HOST"], data["MYSQL_DIRECT_USER"]
    except (OSError, ValueError, KeyError, TypeError):
        raise DbError("the direct secrets file could not be read")
    return host, user


def fixed_error(e):
    """No text from the database client leaves `limits`: only the exit number and the MySQL error number."""
    m = re.match(r"mysql exited (-?[0-9]+): (?:ERROR ([0-9]{3,5}))?", str(e))
    if m:
        return "the mysql client exited %s%s" % (m.group(1), " (MySQL error %s)" % m.group(2) if m.group(2) else "")
    if str(e).startswith("an answer that is not one number"):
        return "the server gave an answer that is not a number"
    return str(e)


def rollback_site(run, database, user, made):
    """Drop what create made (the user, then the database). Returns what could not be dropped."""
    left = []
    if "user" in made:
        try:
            run("DROP USER %s" % account(user))
        except DbError:
            left.append("user " + user)
    if "database" in made:
        try:
            run("DROP DATABASE %s" % qi(database))
        except DbError:
            left.append("database " + database)
    return left


def make_site(run, database, user, admin="", max_connections=None, say=print):
    """Create the database and user and prove the grants. Returns the credential dict. Raises Refused or DbError."""
    check_name("database", database, admin)
    check_name("user", user, admin)
    if database == user:
        raise Refused("the database and the user must not share a name")
    if count_schema(run, database) != 0:
        raise Refused("the database %s already exists; an existing name is a stop, never a reuse" % database)
    if count_user(run, user) != 0:
        raise Refused("the user %s already exists; an existing name is a stop, never a reuse" % user)
    max_connections = _check_max(max_connections)
    server_room(run, max_connections)
    password = new_password()
    made = []
    try:
        stmts = create_statements(database, user, password, max_connections)
        for st, what in zip(stmts, ("database", "user", "grant")):
            run(st)
            made.append(what)
        bad = user_problems(run, database, user, ssl=True)
        if bad:
            raise Refused("the grants guard refused the new user: " + "; ".join(bad))
    except (Refused, DbError) as e:
        left = rollback_site(run, database, user, made)
        if left:
            raise DbError("%s; AND the rollback failed, LEFT BEHIND: %s" % (e, ", ".join(left)))
        raise
    say("created database %s and user %s (grants read back and judged by grants_check.py --azure)" % (database, user))
    return {"database": database, "user": user, "password": password}


def user_cap(run, user):
    return scalar(run, "SELECT max_user_connections FROM mysql.user WHERE User = %s AND Host = '%%'" % qs(user))


def set_cap(run, database, user, max_connections=None, admin="", say=print):
    """pagefeather#2583: change the MAX_USER_CONNECTIONS of an existing per-site user (default: the cap new sites get, 70).
    verify() first, so only a per-site user with grants on its own database is ever changed (never the admin or a system
    account); then the room check without the user's own current cap; then ALTER USER and a read-back. Nothing else
    changes: no grant, no password, no TLS rule. Returns (old, new)."""
    explicit = max_connections is not None
    max_connections = _check_max(max_connections)
    verify(run, database, user, admin)
    old = user_cap(run, user)
    if old == max_connections:
        say("user %s already has MAX_USER_CONNECTIONS %d; nothing changed" % (user, old))
        return old, old
    # ernst S1 on #2609: a lower cap is never a default. A user above the default (a 100 login, docs/guide/limits.md) is
    # lowered only with an explicit --max-connections; a lower cap only frees room, so it skips the room check.
    lowering = old != 0 and max_connections < old
    if lowering and not explicit:
        raise Refused("user %s has MAX_USER_CONNECTIONS %d, above the default %d; nothing changed. To lower it, pass "
                      "--max-connections" % (user, old, max_connections))
    if not lowering:
        server_room(run, max_connections, replaces=old)
    run("ALTER USER %s WITH MAX_USER_CONNECTIONS %d" % (account(user), max_connections))
    got = user_cap(run, user)
    if got != max_connections:
        raise DbError("ALTER USER ran but the cap of %s reads %d, not %d" % (user, got, max_connections))
    say("user %s: MAX_USER_CONNECTIONS %d -> %d (read back)" % (user, old, got))
    return old, got


def rotate(run, user, admin="", say=print):
    """F4: ALTER USER, never a new name. The user must exist."""
    check_name("user", user, admin)
    if count_user(run, user) != 1:
        raise Refused("the user %s does not exist (one is required); rotation never makes a new user" % user)
    password = new_password()
    run("ALTER USER %s IDENTIFIED BY %s" % (account(user), qs(password)))
    say("rotated the password of user %s with ALTER USER (the name is unchanged)" % user)
    return {"user": user, "password": password}


def verify(run, database, user, admin=""):
    """The remove door's proof from the server: names, one schema, one user, grants on that schema and nothing else."""
    check_name("database", database, admin)
    check_name("user", user, admin)
    # No positive control (a count that is not 1) is "could not check", never a refusal and never a pass: exit 2.
    if count_schema(run, database) != 1:
        raise DbError("the database %s is not there exactly once (no positive control)" % database)
    if count_user(run, user) != 1:
        raise DbError("the user %s is not there exactly once (no positive control)" % user)
    bad = user_problems(run, database, user, ssl=False)
    if bad:
        raise Refused("the grants of %s are not those of a per-site user: %s" % (user, "; ".join(bad)))


# pagefeather#3457: the conformance names. A box makes <SITE_TAG><a|b|c|d> databases (SITE_TAG = cq + 4 characters of the round tag + the lane p|w + b + 2 digits) and
# <db>u<6 hex> users. A round holds the lock alone, so a name of this exact shape whose round tag is not the caller's is a leak of an earlier round. Nothing else is ever touched.
SWEEP_TAG_RE = re.compile(r"cq[a-z0-9]{4}")
SWEEP_DB_RE = re.compile(r"cq[a-z0-9]{4}[pw]b[0-9]{2}[abcd]")
SWEEP_USER_RE = re.compile(r"cq[a-z0-9]{4}[pw]b[0-9]{2}[abcd]u[0-9a-f]{6}")
SWEEP_DB_LIST = "SELECT schema_name FROM information_schema.schemata WHERE schema_name REGEXP '^cq[a-z0-9]{4}[pw]b[0-9]{2}[abcd]$'"
SWEEP_USER_LIST = "SELECT User FROM mysql.user WHERE Host = '%%' AND User REGEXP '^cq[a-z0-9]{4}[pw]b[0-9]{2}[abcd]u[0-9a-f]{6}$'" % ()


def _names(run, sql, rx, keep_tag):
    """The listed names that match the exact conformance shape and are not of the kept round. A name the server lists that does not match is ignored, never dropped."""
    got = []
    for line in run(sql).splitlines():
        n = line.strip()
        if rx.fullmatch(n) and n[:6] != keep_tag:
            got.append(n)
    return sorted(set(got))


def sweep(run, keep_tag, say=print):
    """Drop, on this server only, every conformance user and database of a round other than keep_tag; read each back gone.
    Raises DbError (exit 2) if any is still there. Prints the one line the box streams: counts and tags, never a name."""
    if not isinstance(keep_tag, str) or not SWEEP_TAG_RE.fullmatch(keep_tag):
        raise Refused("--keep-tag is not cq + 4 of a-z0-9")
    users = _names(run, SWEEP_USER_LIST, SWEEP_USER_RE, keep_tag)
    dbs = _names(run, SWEEP_DB_LIST, SWEEP_DB_RE, keep_tag)
    for u in users:
        run("DROP USER %s" % account(u))
    for d in dbs:
        run("DROP DATABASE %s" % qi(d))
    left = sum(1 for u in users if count_user(run, u) != 0) + sum(1 for d in dbs if count_schema(run, d) != 0)
    if left:
        raise DbError("az sweep: LEFT BEHIND, %d of %d db and %d users from other rounds read back still there" % (left, len(dbs), len(users)))
    tags = sorted({n[:6] for n in users + dbs})
    say("az sweep: dropped %d db, %d users from other rounds%s" % (len(dbs), len(users), (" tags=" + ",".join(tags[:6]) + ("+%d" % (len(tags) - 6) if len(tags) > 6 else "")) if tags else ""))
    return len(dbs), len(users)


def room(run, creates, say=print):
    """pagefeather#3457: refuse unless `creates` users at the default cap fit with the caps already on the server (the same sum and reserve as server_room)."""
    if not isinstance(creates, int) or isinstance(creates, bool) or not 1 <= creates <= 10:
        raise Refused("--creates must be a whole number from 1 to 10")
    need = creates * default_max_connections()
    total = scalar(run, "SELECT @@GLOBAL.max_connections")
    used = scalar(run, "SELECT COALESCE(SUM(max_user_connections), 0) FROM mysql.user WHERE max_user_connections > 0")
    if used + need + ADMIN_RESERVE > total:
        raise Refused("az room: %d/%d, need %d" % (used, total, need))
    say("az room: %d/%d, need %d, fits" % (used, total, need))


def drop(run, database, user, admin="", say=print):
    """verify, then DROP USER and DROP DATABASE (never IF EXISTS), then read both back as gone."""
    verify(run, database, user, admin)
    run("DROP USER %s" % account(user))
    run("DROP DATABASE %s" % qi(database))
    s, u = count_schema(run, database), count_user(run, user)
    if s != 0 or u != 0:
        raise DbError("LEFT BEHIND: read back %d schema(s) and %d user(s) after the drop" % (s, u))
    say("dropped database %s and user %s (read back: 0 and 0)" % (database, user))


def open_out(path):
    """Make the credential file FIRST (exclusive, mode 600), before any statement that cannot be undone. An existing file is a
    refusal (nothing changed); any other failure to make it is exit 2 (nothing changed either, but not a rule)."""
    try:
        return os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise Refused("--out %s exists; refused (exclusive create)" % path)
    except OSError as e:
        raise DbError("--out %s cannot be made (%s); nothing was changed on the server" % (path, type(e).__name__))


def write_out(fd, data):
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, sort_keys=True)
        f.write("\n")


def drop_out(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def admin_session():
    host = os.environ.pop("AZ_MYSQL_HOST", "")
    admin = os.environ.pop("AZ_MYSQL_ADMIN_USER", "")
    pw = os.environ.pop("AZ_MYSQL_ADMIN_PASSWORD", "")
    ca = os.environ.get("AZ_MYSQL_SSL_CA") or None
    if not (host and admin and pw):
        raise DbError("AZ_MYSQL_HOST, AZ_MYSQL_ADMIN_USER and AZ_MYSQL_ADMIN_PASSWORD must be set")
    if not HOST_RE.fullmatch(host):
        raise Refused("AZ_MYSQL_HOST is not <server>.mysql.database.azure.com (exact suffix)")
    return host, admin, MysqlCli(host, admin, pw, ssl_ca=ca)


def main(argv):
    ap = argparse.ArgumentParser(prog="site_db.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sp = sub.add_parser("sweep")
    sp.add_argument("--keep-tag", required=True)
    lp = sub.add_parser("limits")
    lp.add_argument("--secrets-file", required=True)
    rp = sub.add_parser("room")
    rp.add_argument("--creates", type=int, required=True)
    for name in ("create", "rotate", "check", "verify", "drop", "plan", "cap"):
        p = sub.add_parser(name)
        if name != "rotate":
            p.add_argument("--database", required=True)
        p.add_argument("--user", default=None, required=(name == "rotate"))
        if name in ("create", "cap"):
            p.add_argument("--max-connections", type=int, default=None)
        if name == "create":
            p.add_argument("--out", default=None)
            p.add_argument("--dry-run", action="store_true")
        if name == "rotate":
            p.add_argument("--out", required=True)
    a = ap.parse_args(argv[1:])
    try:
        if a.cmd == "plan" or (a.cmd == "create" and a.dry_run):
            user = a.user or new_user_name()
            check_name("database", a.database)
            check_name("user", user)
            for st in plan_statements(a.database, user, getattr(a, "max_connections", None)):
                print(st + ";")
            return 0
        if a.cmd in ("check", "verify", "drop", "cap") and not a.user:
            raise Refused("--user is required")
        host, admin, run = admin_session()
        if a.cmd == "limits":
            site_host, site_user = secrets_site(a.secrets_file)
            if site_host != host:
                raise Refused("AZ_MYSQL_HOST is not the MYSQL_DIRECT_HOST of the secrets file")
            try:
                print(json.dumps(read_limits(run, site_user, admin), separators=(",", ":")))
            except DbError as e:
                raise DbError(fixed_error(e))
            return 0
        if a.cmd == "sweep":
            sweep(run, a.keep_tag)
            return 0
        if a.cmd == "room":
            room(run, a.creates)
            return 0
        if a.cmd == "create":
            if not a.out:
                raise Refused("--out FILE is required (the credential goes to a mode 600 file, never to stdout)")
            user = a.user or new_user_name()
            fd = open_out(a.out)
            try:
                c = make_site(run, a.database, user, admin, a.max_connections)
            except BaseException:
                os.close(fd)
                drop_out(a.out)
                raise
            try:
                write_out(fd, {"host": host, "port": 3306, "database": c["database"], "user": c["user"], "password": c["password"]})
            except Exception as e:
                drop_out(a.out)
                left = rollback_site(run, c["database"], c["user"], ("database", "user", "grant"))
                raise DbError("the credential could not be written (%s); the database and user were rolled back%s" % (
                    type(e).__name__, "" if not left else ", BUT LEFT BEHIND: " + ", ".join(left)))
            print("credentials written to %s (mode 600)" % a.out)
        elif a.cmd == "rotate":
            fd = open_out(a.out)
            try:
                c = rotate(run, a.user or "", admin)
            except BaseException:
                os.close(fd)
                drop_out(a.out)
                raise
            try:
                write_out(fd, {"host": host, "port": 3306, "user": c["user"], "password": c["password"]})
            except Exception as e:
                drop_out(a.out)
                raise DbError("the password of %s WAS CHANGED but the new password could not be written (%s); rotate again" % (c["user"], type(e).__name__))
            print("new password written to %s (mode 600); update the Hyperdrive config's origin password next" % a.out)
        elif a.cmd == "check":
            check_name("database", a.database, admin)
            check_name("user", a.user, admin)
            bad = user_problems(run, a.database, a.user, ssl=True)
            if bad:
                raise Refused("; ".join(bad))
            print("the grants of %s reach %s only" % (a.user, a.database))
        elif a.cmd == "verify":
            verify(run, a.database, a.user, admin)
            print("verified: 1 schema, 1 user, grants on %s only" % a.database)
        elif a.cmd == "drop":
            drop(run, a.database, a.user, admin)
        elif a.cmd == "cap":
            set_cap(run, a.database, a.user, a.max_connections, admin)
    except Refused as e:
        print("site_db: REFUSED: %s" % e, file=sys.stderr)
        return 1
    except DbError as e:
        print("site_db: could not finish: %s" % e, file=sys.stderr)
        return 2
    except Exception as e:  # 1 is only ever a refusal with nothing changed; anything else is 2
        print("site_db: could not finish: %s" % type(e).__name__, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

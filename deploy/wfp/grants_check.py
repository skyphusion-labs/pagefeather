#!/usr/bin/env python3
"""The grants guard of `site add --kind a` (#1545; ernst threat model bw1129, item 1).

  grants_check.py <MYSQL_DATABASE> [--azure] < answer.json

The answer is what GET /_sqlimport?grants=1 returns through the site's Hyperdrive binding:
{"grants": [SHOW GRANTS FOR CURRENT_USER() lines], "database": DATABASE()}.
Hyperdrive scopes the login, not the schema, so a user with grants on another schema lets a plugin read
`other_db.wp_users`. Exit 0 = the user reaches its own database and nothing else. Exit 1 = refused, one reason
per line on stderr. FAIL CLOSED: anything that is not understood is a refusal.

Allowed, and only these:
- GRANT USAGE ON *.* ...  (no privilege; IDENTIFIED BY / REQUIRE clauses are fine)
- GRANT <privileges> ON `<MYSQL_DATABASE>`.* | `<MYSQL_DATABASE>`.`<table>` ...
Refused: any privilege on *.*, any other schema, a % pattern, a role or proxy grant, an unparsable line,
no grants at all, and a DATABASE() that is not MYSQL_DATABASE (the #1507 class).
Vitess (PlanetScale, ps1204, #1710): SHOW GRANTS there reports the same `... ON *.* TO vt_app@localhost` line for
every role. It describes Vitess's internal app user, not the login. The login's scope is one database, enforced by
Vitess: another database is "unknown database ... in vschema" (VT05003; measured by the lead 2026-12-04). So when
`version` ends in "-Vitess", the guard does not judge the grant lines. It requires `databases` (SHOW DATABASES) to be
exactly MYSQL_DATABASE plus the system schemas information_schema, mysql, sys and performance_schema, and DATABASE()
to be MYSQL_DATABASE. A missing or malformed `databases` is a refusal (fail closed). Limits, stated: the Vitess
branch trusts the server's own version string (an operator could set it on their own server; a plugin cannot), and
it judges vtgate's vschema (SHOW DATABASES is AllKeyspace plus four fixed system names), not grants. Names compare
exactly, so a case-different name is refused.
AZURE MODE (--azure; sprint az1212, #2305; ernst threat model F5, F6). One flexible server holds many sites, so the guard is
stricter, and judges the PRIVILEGE LIST as well as the schema:
- the database name must match ^[a-z][a-z0-9]{2,31}$ (no underscore, so a grant needs no pattern escape);
- a database-level grant may carry only these privileges, and the union must be exactly this set: SELECT, INSERT, UPDATE,
  DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES (no ALL PRIVILEGES);
- WITH GRANT OPTION is refused on every line, USAGE on *.* included;
- a schema name with _, % or a backslash is refused (a pattern reaches a sibling database on a shared server);
- a table-level grant, a column privilege, a role grant, any other schema and any privilege on *.* beyond USAGE are refused.
Without --azure (PlanetScale, external MySQL) the rules below hold unchanged.
Limit, stated: an unescaped _ in a database grant is a one-character wildcard in MySQL; SHOW GRANTS prints it the
way it was granted, so the guard compares the name with _ taken literally and cannot see a sibling schema that
differs in that one character. Grant with \\_ to remove the limit.
"""
import json, re, sys

VITESS_SYSTEM = {"information_schema", "mysql", "sys", "performance_schema"}

AZURE_NAME = re.compile(r"[a-z][a-z0-9]{2,31}")
AZURE_PRIVS = frozenset((
    "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "INDEX", "DROP", "REFERENCES", "TRIGGER",
    "CREATE TEMPORARY TABLES", "LOCK TABLES",
))
GRANT_OPTION = re.compile(r"\bWITH\s+GRANT\s+OPTION\b", re.I)

NAME = r"`((?:[^`]|``)*)`"
LINE = re.compile(r"^GRANT\s+(.+?)\s+ON\s+(?:(?:TABLE|FUNCTION|PROCEDURE)\s+)?(\*|" + NAME + r")\.(\*|" + NAME + r")\s+TO\s+", re.I | re.S)


def unq(n):
    return n.replace("``", "`")


def check(db, answer, azure=False):
    bad = []
    if not isinstance(answer, dict) or not isinstance(answer.get("grants"), list) or not answer["grants"] \
            or not all(isinstance(g, str) for g in answer["grants"]):
        return ["the grants answer is missing or not a list of grant lines (fail closed)"]
    if answer.get("database") != db:
        bad.append("the connection is on database %r, not MYSQL_DATABASE %r" % (answer.get("database"), db))
    if azure:
        return bad + azure_check(db, answer["grants"])
    version = answer.get("version")
    if isinstance(version, str) and version.endswith("-Vitess"):
        return bad + vitess_check(db, answer.get("databases"))
    for g in answer["grants"]:
        m = LINE.match(g.strip())
        if not m:
            bad.append("a grant line that is not understood: %s" % g[:80])
            continue
        privs, star, sch, tbl_star, tbl = m.group(1), m.group(2), m.group(3), m.group(4), m.group(5)
        if star == "*":
            if tbl_star != "*":
                bad.append("a grant on *.<table>: %s" % g[:80])
            elif privs.strip().upper() != "USAGE":
                bad.append("privileges beyond USAGE on *.*: %s" % privs.strip()[:60])
            continue
        name = unq(sch).replace("\\_", "_").replace("\\%", "%")
        if "%" in name or re.search(r"\\", name) or name != db:
            bad.append("a grant on the schema %s, not MYSQL_DATABASE %s" % (unq(sch), db))
    return bad


def azure_check(db, grants):
    bad = []
    if not AZURE_NAME.fullmatch(db):
        bad.append("the database name %r is not ^[a-z][a-z0-9]{2,31}$ (azure names have no underscore)" % db[:40])
    union = set()
    for g in grants:
        line = g.strip()
        if GRANT_OPTION.search(line):
            bad.append("WITH GRANT OPTION: %s" % line[:80])
        m = LINE.match(line)
        if not m:
            bad.append("a grant line that is not understood: %s" % g[:80])
            continue
        privs, star, sch, tbl_star = m.group(1), m.group(2), m.group(3), m.group(4)
        if star == "*":
            if tbl_star != "*":
                bad.append("a grant on *.<table>: %s" % g[:80])
            elif privs.strip().upper() != "USAGE":
                bad.append("privileges beyond USAGE on *.*: %s" % privs.strip()[:60])
            continue
        raw = unq(sch)
        if re.search(r"[_%\\]", raw):
            bad.append("a grant on a schema name with _, %% or a backslash (a pattern can reach a sibling database): %s" % raw[:60])
            continue
        if raw != db:
            bad.append("a grant on the schema %s, not MYSQL_DATABASE %s" % (raw, db))
            continue
        if tbl_star != "*":
            bad.append("a table-level grant (the door makes database-level grants only): %s" % g[:80])
            continue
        for p in re.split(r"\s*,\s*", privs.strip()):
            p = re.sub(r"\s+", " ", p).upper()
            if p not in AZURE_PRIVS:
                bad.append("a privilege outside the allowlist on %s: %s" % (db, p[:40]))
            else:
                union.add(p)
    if not bad and union != AZURE_PRIVS:
        bad.append("the database grant is not the full set; missing: %s" % ", ".join(sorted(AZURE_PRIVS - union)))
    return bad


def vitess_check(db, databases):
    if not isinstance(databases, list) or not databases or not all(isinstance(x, str) for x in databases):
        return ["Vitess: the SHOW DATABASES answer is missing or not a list of names (fail closed)"]
    seen = set(databases)
    bad = []
    if db not in seen:
        bad.append("Vitess: MYSQL_DATABASE %r is not in SHOW DATABASES" % db)
    for other in sorted(seen - VITESS_SYSTEM - {db}):
        bad.append("Vitess: the login reaches the database %s, not MYSQL_DATABASE %s" % (other, db))
    return bad


def main(argv):
    if len(argv) not in (2, 3) or (len(argv) == 3 and argv[2] != "--azure"):
        sys.exit(__doc__)
    try:
        answer = json.load(sys.stdin)
    except ValueError:
        answer = None
    bad = check(argv[1], answer, azure=len(argv) == 3)
    for b in bad:
        print("grants guard: " + b, file=sys.stderr)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

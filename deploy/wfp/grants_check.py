#!/usr/bin/env python3
"""The grants guard of `site add --kind a` (#1545; ernst threat model bw1129, item 1).

  grants_check.py <MYSQL_DATABASE> < answer.json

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
Limit, stated: an unescaped _ in a database grant is a one-character wildcard in MySQL; SHOW GRANTS prints it the
way it was granted, so the guard compares the name with _ taken literally and cannot see a sibling schema that
differs in that one character. Grant with \\_ to remove the limit.
"""
import json, re, sys

NAME = r"`((?:[^`]|``)*)`"
LINE = re.compile(r"^GRANT\s+(.+?)\s+ON\s+(?:(?:TABLE|FUNCTION|PROCEDURE)\s+)?(\*|" + NAME + r")\.(\*|" + NAME + r")\s+TO\s+", re.I | re.S)


def unq(n):
    return n.replace("``", "`")


def check(db, answer):
    bad = []
    if not isinstance(answer, dict) or not isinstance(answer.get("grants"), list) or not answer["grants"] \
            or not all(isinstance(g, str) for g in answer["grants"]):
        return ["the grants answer is missing or not a list of grant lines (fail closed)"]
    if answer.get("database") != db:
        bad.append("the connection is on database %r, not MYSQL_DATABASE %r" % (answer.get("database"), db))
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


def main(argv):
    if len(argv) != 2:
        sys.exit(__doc__)
    try:
        answer = json.load(sys.stdin)
    except ValueError:
        answer = None
    bad = check(argv[1], answer)
    for b in bad:
        print("grants guard: " + b, file=sys.stderr)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

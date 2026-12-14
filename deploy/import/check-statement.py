#!/usr/bin/env python3
"""The per-statement rule of /_sqlimport (checkStatement in runtime/sql-import.js), for the client load path.

mysql-prepare.py calls check_statement() on every statement it is about to write, so nothing that fails the rule
reaches the mysql client of deploy/import/mysql.sh (which sends each entry plus ";"). The rule is the Worker's:

- exactly one statement: a ";" or a comment (/* */ -- #) outside a string is refused;
- only DROP TABLE IF EXISTS, CREATE TABLE and INSERT ... VALUES, on a table that starts with the site's prefix;
- a CREATE TABLE body is one column list, with no SELECT, LOAD_FILE, INTO, OUTFILE, DUMPFILE, SLEEP, BENCHMARK, LIKE
  or AS outside a string, and nothing after the list but table options;
- an INSERT holds literals only (numbers, NULL, 0x hex, strings).

This is a port: the JavaScript stays the source of the rule, and deploy/import/tests/mysql-prepare-statement-test.sh runs
both on the same statements and fails when they disagree. It is stricter in four places: a trailing ";" is refused
(prepare never makes one), the admin-password UPDATE is refused (prepare never makes one), ANY backslash in a CREATE TABLE
is refused (the mysql client reads its own commands, such as \\C charset, after a backslash outside a string; a clean dump has
none, since create_strings removes them from strings), and only the ASCII whitespace characters separate words (the Worker's
\\s also takes a few Unicode ones; the port takes fewer). A REFERENCES must name a table inside the prefix and ENGINE must be
InnoDB, quoted forms included: the Worker holds the same two rules. A backslash outside a string in an INSERT needs no check of
its own: every token outside a string must be a literal, and no literal holds a backslash.
"""
import re

NAME = r"[A-Za-z0-9_]{1,64}"
MODE = r"sql_mode='NO_AUTO_VALUE_ON_ZERO'"
DROP_RE = re.compile(r"DROP TABLE IF EXISTS `(" + NAME + r")`\Z")
CREATE_RE = re.compile(r"CREATE TABLE `(" + NAME + r")` \(")
INSERT_RE = re.compile(
    r"(SET STATEMENT " + MODE + r" FOR )?INSERT (/\*\+ SET_VAR\(" + MODE + r"\) \*/ )?INTO `(" + NAME + r")` (\(`[A-Za-z0-9_]+`(, ?`[A-Za-z0-9_]+`)*\) )?VALUES "
)
TABLE_OPTIONS = {"ENGINE", "DEFAULT", "CHARSET", "CHARACTER", "SET", "COLLATE", "AUTO_INCREMENT", "ROW_FORMAT", "COMMENT", "STATS_PERSISTENT", "PACK_KEYS", "KEY_BLOCK_SIZE", "AVG_ROW_LENGTH"}
BAD_WORD = re.compile(r"\b(SELECT|LOAD_FILE|INTO|OUTFILE|DUMPFILE|SLEEP|BENCHMARK|LIKE|AS)\b", re.I | re.A)
LITERAL = re.compile(r"(NULL|[-+]?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?|0x[0-9A-Fa-f]*)\Z", re.I)


def table_of(sql):
    m = DROP_RE.match(sql) or CREATE_RE.match(sql)
    if m:
        return m.group(1)
    i = INSERT_RE.match(sql)
    return i.group(3) if i else None


def scan(sql, backslash, mark=False):
    """The parts outside string literals, joined by a space, and the strings: the same walk as scan() in sql-import.js."""
    code, strings = [], []
    depth = 0
    buf = ""
    max_groups = 0
    i = 0
    n = len(sql)
    while i < n:
        c = sql[i]
        if c in ("'", '"'):
            if buf:
                code.append(buf)
                buf = ""
            j = i + 1
            s = ""
            while True:
                if j >= n:
                    return {"error": "a string does not end"}
                d = sql[j]
                if d == "\\":
                    if not backslash:
                        return {"error": "a backslash in a string (not allowed in this statement)"}
                    s += sql[j + 1] if j + 1 < n else ""
                    j += 2
                    continue
                if d == c:
                    if j + 1 < n and sql[j + 1] == c:
                        s += c
                        j += 2
                        continue
                    break
                s += d
                j += 1
            strings.append((c, s))
            if mark:
                code.append("\x01%d" % (len(strings) - 1))
            i = j + 1
            continue
        if c == "`":
            j = sql.find("`", i + 1)
            if j < 0:
                return {"error": "a name does not end"}
            buf += sql[i:j + 1]
            i = j + 1
            continue
        if c == "(":
            if depth == 0:
                max_groups += 1
            depth += 1
        elif c == ")":
            depth -= 1
            if depth < 0:
                return {"error": "unbalanced parentheses"}
        buf += c
        i += 1
    if buf:
        code.append(buf)
    if depth != 0:
        return {"error": "unbalanced parentheses"}
    return {"code": " ".join(code), "strings": strings, "groups": max_groups}


def matching_paren(s):
    depth = 0
    q = None
    i = 0
    while i < len(s):
        c = s[i]
        if q:
            if c == q and i + 1 < len(s) and s[i + 1] == q:
                i += 1
            elif c == q:
                q = None
            i += 1
            continue
        if c in ("'", '"', "`"):
            q = c
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def check_statement(sql, prefix="wp_"):
    """None when the statement may go to the client, else the reason it may not."""
    if not isinstance(sql, str) or not sql:
        return "not a statement"
    if "\x00" in sql:
        return "a NUL byte"
    named = table_of(sql)
    if named is not None and not named.startswith(prefix):
        return f"table {named} is outside the prefix {prefix}"
    if DROP_RE.match(sql):
        return None
    create = CREATE_RE.match(sql) is not None
    insert = INSERT_RE.match(sql)
    if not create and not insert:
        return "not DROP TABLE IF EXISTS, CREATE TABLE or INSERT ... VALUES"
    if create and "\\" in sql:
        return "a backslash in CREATE TABLE"
    if create and re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", sql):
        return "a control byte in CREATE TABLE"
    rest = sql[sql.index("("):] if create else sql[insert.end():]
    s = scan(rest, backslash=bool(insert))
    if "error" in s:
        return s["error"]
    if re.search(r";|/\*|\*/|--|#", s["code"]):
        return "a ; or a comment outside a string"
    if create:
        if any(q == '"' for q, _ in s["strings"]):
            return "a double-quoted string in CREATE TABLE"
        if s["groups"] != 1:
            return "CREATE TABLE has more than one parenthesis group"
        bad = BAD_WORD.search(re.sub(r"`[^`]*`", "``", s["code"]))
        if bad:
            return f'"{bad.group(1)}" in CREATE TABLE'
        for m in re.finditer(r"(`[^`]*`)|\bREFERENCES\b(\s*`([^`]*)`(\s*\.)?)?", s["code"], re.I | re.A):
            if m.group(1):
                continue
            if m.group(3) is None or m.group(4) or not m.group(3).startswith(prefix):
                return "a REFERENCES (foreign key) outside the prefix " + prefix
        close = matching_paren(rest)
        tail = scan(rest[close + 1:], backslash=False, mark=True)
        if "error" in tail:
            return tail["error"]
        expect_value = False
        opt = ""
        for w in filter(None, re.split(r"[ \t\n\r\f\v]+", tail["code"].replace("=", " = "))):
            if w == "=":
                continue
            up = w.upper()
            if up in TABLE_OPTIONS:
                expect_value = up not in ("DEFAULT", "CHARACTER")
                opt = up
                continue
            if w.startswith("\x01") and w[1:].isdigit():
                # a quoted value: ENGINE='CSV' is the same as ENGINE=CSV to the server, so the InnoDB rule reads the string too
                if not expect_value:
                    return "a string after the column list of CREATE TABLE where no option value is expected"
                if opt == "ENGINE" and tail["strings"][int(w[1:])][1].upper() != "INNODB":
                    return "ENGINE (quoted) is not InnoDB"
                expect_value = False
                continue
            if expect_value and re.fullmatch(r"[A-Za-z0-9_]+", w):
                if opt == "ENGINE" and up != "INNODB":
                    return f"ENGINE {w[:20]} is not InnoDB"
                expect_value = False
                continue
            return f'"{w[:40]}" after the column list of CREATE TABLE'
        return None
    depth = 0
    token = ""
    tokens = []
    for c in s["code"]:
        if c in "(),":
            if token:
                tokens.append((token, depth))
                token = ""
            if c == "(":
                depth += 1
            if c == ")":
                depth -= 1
            continue
        if c in " \t\n\r\f\v":
            if token:
                tokens.append((token, depth))
                token = ""
            continue
        token += c
    if token:
        tokens.append((token, depth))
    for t, d in tokens:
        if d == 0:
            return f'"{t[:40]}" between the VALUES groups'
        if not LITERAL.match(t):
            return f'"{t[:40]}" in VALUES: only literals are allowed'
    return None

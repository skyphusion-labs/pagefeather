#!/bin/bash
# The client load path runs ONE checked statement per entry. Offline: no database, no mysql server.
#   deploy/import/tests/mysql-prepare-statement-test.sh
# mysql-prepare.py used to check only the head of a CREATE TABLE, and its splitter ends a statement at a line that ends
# with ";", so a dump could carry a second statement, a CREATE TABLE ... AS SELECT from another table, or a comment, and
# mysql.sh sent every entry to the mysql client. Proves: each of those makes prepare exit non-zero with NO output file
# (and no .part); a clean dump still passes; the client input holds exactly one statement per entry; the Python rule
# (check-statement.py) and checkStatement in runtime/sql-import.js agree on a corpus. Needs python3 and node.
set -u
HERE=$(cd "$(dirname "$0")" && pwd); IMP=$(cd "$HERE/.." && pwd); ROOT=$(cd "$IMP/../.." && pwd)
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/mysql-prepare-statement.XXXXXX")
trap 'rm -rf "$T"' EXIT
prep() { python3 -I "$IMP/mysql-prepare.py" --prefix wp_ --to-prefix wp_ --flavour mysql --max-statement 1048576 "$@"; }
# a dump with ONE bad CREATE TABLE after a good one; $1 = the bad tail of the second CREATE TABLE
dump() {  # dump <file> <the second CREATE TABLE, whole>
  printf '%s\n' 'DROP TABLE IF EXISTS `wp_t0`;' 'CREATE TABLE `wp_t0` (' '  `id` int NOT NULL' ') ENGINE=InnoDB;' > "$1"
  printf '%s\n' "$2" >> "$1"
}
refused() {  # refused <name> <dump text of the second statement>
  rm -f "$T/o.jsonl" "$T/o.jsonl.part"; dump "$T/d.sql" "$2"
  prep "$T/d.sql" "$T/o.jsonl" > "$T/o.out" 2> "$T/o.err"; rc=$?
  check "$1: prepare exits non-zero" "$([ "$rc" != 0 ] && echo nonzero || echo "zero")" nonzero
  check "$1: no jsonl and no .part is left" "$(ls "$T"/o.jsonl* 2>/dev/null | wc -l | tr -d ' ')" 0
}
# Three statements the head check alone accepted, then more of the same family.
refused "stacked statement on one line" 'CREATE TABLE `wp_t1` (`id` int); SELECT 1 AS marker_stacked;'
refused "CREATE TABLE ... AS SELECT from another table" 'CREATE TABLE `wp_t2` AS SELECT * FROM `other_users`;'
refused "comment after the body" 'CREATE TABLE `wp_t3` (`id` int) ENGINE=InnoDB /* x */;'
refused "line comment after the body" 'CREATE TABLE `wp_t3` (`id` int) ENGINE=InnoDB -- x'$'\n'';'
refused "DROP stacked behind a CREATE" 'CREATE TABLE `wp_t4` (`id` int); DROP TABLE `other_users`;'
refused "CREATE TABLE ... LIKE" 'CREATE TABLE `wp_t5` LIKE `other_users`;'
refused "SELECT inside the column list" 'CREATE TABLE `wp_t6` (`id` int DEFAULT (SELECT 1));'
refused "second parenthesis group" 'CREATE TABLE `wp_t7` (`id` int) (SELECT 1);'
refused "unknown table option" 'CREATE TABLE `wp_t8` (`id` int) UNION=(`other_users`);'
# F1: a backslash outside a string in CREATE TABLE. The mysql client reads \C (charset) even under --binary-mode, so the
# charset can change under the load and a later string can end early.
refused "backslash command in the column list (code)" 'CREATE TABLE `wp_t9` (`id` int NOT NULL, \C sjis'$'\n''`n` int)'
refused "backslash in a backticked name" 'CREATE TABLE `wp_t9` (`a\` int, `b` int)'
refused "backslash DEFAULT \N" 'CREATE TABLE `wp_t9` (`a` int DEFAULT \N)'
refused "backslash command in the table options" 'CREATE TABLE `wp_t9` (`id` int) ENGINE=InnoDB \C sjis'
refused "backslash bang command" 'CREATE TABLE `wp_t9` (`a` int \! id'$'\n'')'
# The same statements straight through the rule (prepare has its own parser in front of it, so this is the rule alone).
cat > "$T/direct.py" <<'DPY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("cs", sys.argv[1]); cs = importlib.util.module_from_spec(spec); spec.loader.exec_module(cs)
S = [
 "CREATE TABLE `wp_t9` (`id` int NOT NULL, \\C sjis\n`n` int)",
 "CREATE TABLE `wp_t9` (`a\\` int, `b` int)",
 "CREATE TABLE `wp_t9` (`a` int DEFAULT \\N)",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE=InnoDB \\C sjis",
 "CREATE TABLE `wp_t9` (`a` int \\! id\n)",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE\x1cInnoDB",
 "INSERT INTO `wp_t0` VALUES (1\x1c2)",
 "INSERT INTO `wp_t0` VALUES (1,\\N)",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE=\x010 COMMENT='InnoDB'",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE=\x017",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE=InnoDB\x0b",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) \u00e9REFERENCES `other_users` (`ID`)) ENGINE=InnoDB",
]
print(sum(1 for s in S if cs.check_statement(s, "wp_") is not None), len(S))
# review note 2: a REFERENCES must name a table inside the prefix; note 3: ENGINE is InnoDB
R = [
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES `other_users` (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES `other`.`wp_x` (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES other_users (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint REFERENCES `other_users` (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES\n`other_users` (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) references `other_users` (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES `wp_d`.`other_users` (`ID`)) ENGINE=InnoDB",
]
print(sum(1 for s in R if cs.check_statement(s, "wp_") is not None), len(R))
K = [
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES `wp_t0` (`id`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`references` int, `u` bigint) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE = innodb DEFAULT CHARSET=utf8mb4",
 "CREATE TABLE `wp_t9` (`id` int)",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE='InnoDB'", "CREATE TABLE `wp_t9` (`id` int) ENGINE = 'innodb' COMMENT='a table'", "CREATE TABLE `wp_t9` (`id` int) ENGINE=InnoDB COMMENT = 'it''s; fine'",
]
print(sum(1 for s in K if cs.check_statement(s, "wp_") is None), len(K))
E = ["CREATE TABLE `wp_t9` (`id` int) ENGINE=CSV", "CREATE TABLE `wp_t9` (`id` int) ENGINE=BLACKHOLE", "CREATE TABLE `wp_t9` (`id` int) ENGINE=MyISAM", "CREATE TABLE `wp_t9` (`id` int) DEFAULT CHARSET=utf8mb4 ENGINE=MEMORY",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE='CSV'", "CREATE TABLE `wp_t9` (`id` int) ENGINE = 'BLACKHOLE'", "CREATE TABLE `wp_t9` (`id` int) ENGINE 'MEMORY'", "CREATE TABLE `wp_t9` (`id` int) ENGINE=\"CSV\"", "CREATE TABLE `wp_t9` (`id` int) ENGINE=InnoDB 'x'"]
print(sum(1 for s in E if cs.check_statement(s, "wp_") is not None), len(E))
DPY
check "the rule refuses a backslash in each CREATE position, a backslash outside an INSERT string, 0x1C, a control byte (0x01 forged string marks, 0x0b), and a letter before REFERENCES (12 of 12)" "$(python3 -I "$T/direct.py" "$IMP/check-statement.py" | sed -n 1p)" "12 12"
check "the rule refuses a REFERENCES outside the prefix (7 of 7: other table, qualified, a qualifier that starts with the prefix, bare, column-level, newline, lower case)" "$(python3 -I "$T/direct.py" "$IMP/check-statement.py" | sed -n 2p)" "7 7"
check "the rule still accepts a REFERENCES inside the prefix, a column named references, InnoDB in any case or quoted, a COMMENT string, and no ENGINE (8 of 8)" "$(python3 -I "$T/direct.py" "$IMP/check-statement.py" | sed -n 3p)" "8 8"
check "the rule refuses any ENGINE but InnoDB (CSV, BLACKHOLE, MyISAM, MEMORY, and the quoted forms 'CSV', = 'BLACKHOLE', 'MEMORY', double-quoted CSV, and a stray string after InnoDB: 9 of 9)" "$(python3 -I "$T/direct.py" "$IMP/check-statement.py" | sed -n 4p)" "9 9"
# the dump of the review, whole: CREATE with \C sjis, then an INSERT whose string ends early under sjis
rm -f "$T/o.jsonl" "$T/o.jsonl.part"
{ printf '%s\n' 'DROP TABLE IF EXISTS `wp_t0`;' 'CREATE TABLE `wp_t0` (' '  `id` int NOT NULL, \C sjis' '  `n` varchar(200)' ') ENGINE=InnoDB;'
  printf '%s\n' "INSERT INTO \`wp_t0\` VALUES (1,'$(printf '\343\201\201')\\'); DROP TABLE IF EXISTS \`other_users\`; -- ');"; } > "$T/f1.sql"
prep "$T/f1.sql" "$T/o.jsonl" > /dev/null 2>&1; rc=$?
check "F1 dump: prepare exits non-zero" "$([ "$rc" != 0 ] && echo nonzero || echo zero)" nonzero
check "F1 dump: no jsonl and no .part is left" "$(ls "$T"/o.jsonl* 2>/dev/null | wc -l | tr -d ' ')" 0
# Whitespace: only ASCII separates words (the review note 1), so a 0x1C separator is refused, as the Worker refuses it.
refused "0x1C between the table options" "CREATE TABLE \`wp_t9\` (\`id\` int) ENGINE$(printf '\034')InnoDB"
refused "INSERT with 0x1C inside a VALUES group" "INSERT INTO \`wp_t0\` VALUES (1$(printf '\034')2)"
refused "stacked statement on an INSERT (the control, refused before this fix too)" "INSERT INTO \`wp_t0\` VALUES (1); SELECT 1;"
# A clean dump still passes, and every entry is checked.
dump "$T/ok.sql" 'CREATE TABLE `wp_t1` (
  `id` int NOT NULL,
  `n` varchar(20) NOT NULL DEFAULT '"''"' COMMENT '"'a; b -- c'"'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;'
printf '%s\n' "INSERT INTO \`wp_t1\` VALUES (1,'x; DROP TABLE y -- /* z */');" >> "$T/ok.sql"
prep "$T/ok.sql" "$T/ok.jsonl" > "$T/ok.out" 2> "$T/ok.err"; rc=$?
check "a clean dump passes (; and comment marks inside strings are allowed)" "$rc:$(wc -l < "$T/ok.jsonl" | tr -d ' ')" "0:4"
# The fixture of run.sh (a real mysqldump) still passes whole.
prep "$HERE/fixture.sql" "$T/fx.jsonl" > /dev/null 2>&1; rc=$?
check "the mysqldump fixture of run.sh still passes" "$rc" 0

# The client input: exactly one statement per entry. A fake mysql keeps stdin; a quote-aware count of ";" outside strings.
mkdir -p "$T/bin" "$T/work"
cat > "$T/bin/mysql" <<'FAKE'
#!/bin/bash
for a in "$@"; do [ "$a" != "SELECT 1" ] || { echo 1; exit 0; }; done
# The session probe (F2, F2a, F3). The fake answers the way a server does for the QUERY it is sent: with the CONCAT marker query it
# prints mode=<m> cs=<c> (an empty mode gives "mode= cs=..."), with the old plain query it prints the bare mode (an empty line
# for an empty mode). FAKE_SQLMODE and FAKE_CS set the server; FAKE_RAW answers verbatim; FAKE_NOANSWER prints nothing;
# FAKE_PROBE_FAIL exits 1.
for a in "$@"; do case "$a" in *@@SESSION.sql_mode*)
  [ -z "${FAKE_PROBE_FAIL:-}" ] || exit 1
  [ -z "${FAKE_NOANSWER:-}" ] || exit 0
  [ -z "${FAKE_RAW+x}" ] || { echo "$FAKE_RAW"; exit 0; }
  m=${FAKE_SQLMODE-STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION}
  case "$a" in *CONCAT*) o="mode=$m"; case "$a" in *character_set_client*) o="$o cs=${FAKE_CS-utf8mb4}";; esac; echo "$o";; *) echo "$m";; esac
  exit 0;; esac; done
cat > "$FAKE_OUT/stdin"
FAKE
chmod +x "$T/bin/mysql"; export FAKE_OUT=$T
cp "$T/ok.jsonl" "$T/work/mysql.jsonl"
echo ca > "$T/ca.pem"
( set -e; export MYSQL_HOST=db.example.com MYSQL_USER=u MYSQL_PASSWORD=p MYSQL_DATABASE=d MYSQL_SSL_CA="$T/ca.pem"; unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE MYSQL_STAGED_CNF
  WORK=$T/work IMP=$IMP PATH="$T/bin:$PATH"; . "$IMP/mysql.sh"; a_load_client ) > "$T/cl.out" 2>&1; rc=$?
check "the client step runs against the fake mysql" "$rc" 0
cat > "$T/count.py" <<'PY'
import sys
b = open(sys.argv[1], encoding="utf-8").read()
q = None; n = 0; i = 0
while i < len(b):
    c = b[i]
    if q:
        if c == "\\" and q != "`": i += 2; continue
        if c == q:
            if b[i + 1:i + 2] == q: i += 2; continue
            q = None
    elif c in "'\"`": q = c
    elif c == ";": n += 1
    i += 1
print(n)
PY
check "client input: one statement per entry (a ; outside a string for each of the 4 entries, no more)" "$(python3 -I "$T/count.py" "$T/stdin")" 4
# Red control for the counter itself: a stacked entry on the same path makes it count 2 for one entry.
python3 - "$T/work/mysql.jsonl" <<'PY'
import json, sys
open(sys.argv[1], "w").write(json.dumps({"sql": "CREATE TABLE `wp_x` (`id` int); SELECT 1 AS marker_stacked"}) + "\n")
PY
( set -e; export MYSQL_HOST=db.example.com MYSQL_USER=u MYSQL_PASSWORD=p MYSQL_DATABASE=d MYSQL_SSL_CA="$T/ca.pem"; unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE MYSQL_STAGED_CNF
  WORK=$T/work IMP=$IMP PATH="$T/bin:$PATH"; . "$IMP/mysql.sh"; a_load_client ) > "$T/cl2.out" 2>&1
check "the counter sees two statements in one stacked entry (control: it can go red)" "$(python3 -I "$T/count.py" "$T/stdin")" 2

# F2, F2a, F3: the client path reads the session sql_mode and character_set_client first and stops, with nothing changed, on
# NO_BACKSLASH_ESCAPES, on a character set other than utf8mb4, or on no answer. The server is set by FAKE_* variables in front of the call.
cp "$T/ok.jsonl" "$T/work/mysql.jsonl"
modestep() {  # modestep <name> <client|ddl> <want: rc:stdin-written>
  rm -f "$T/stdin"
  ( set -e; export MYSQL_HOST=db.example.com MYSQL_USER=u MYSQL_PASSWORD=p MYSQL_DATABASE=d MYSQL_SSL_CA="$T/ca.pem" TO_PREFIX=wp_; unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE MYSQL_STAGED_CNF
    WORK=$T/work IMP=$IMP PATH="$T/bin:$PATH"; . "$IMP/mysql.sh"; "a_load_$2" ) > "$T/m.out" 2>&1; rc=$?
  check "$1" "$([ "$rc" = 0 ] && echo 0 || echo nonzero):$([ -s "$T/stdin" ] && echo wrote || echo none)" "$3"
}
FAKE_SQLMODE="STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES" modestep "F2 load: NO_BACKSLASH_ESCAPES stops the client before the first statement" client nonzero:none
FAKE_SQLMODE="no_backslash_escapes,ansi_quotes" modestep "F2 load: lower case in a list is the same flag" client nonzero:none
FAKE_SQLMODE="NO_BACKSLASH_ESCAPES" modestep "F2 ddl dry run: NO_BACKSLASH_ESCAPES stops before the DDL" ddl nonzero:none
FAKE_SQLMODE="NO_BACKSLASH_ESCAPES" modestep "F2 load: the flag alone stops it" client nonzero:none
FAKE_NOANSWER=1 modestep "F2 load: no answer at all stops it" client nonzero:none
FAKE_PROBE_FAIL=1 modestep "F2 load: a failed mode read stops it" client nonzero:none
FAKE_RAW="STRICT_TRANS_TABLES" modestep "F2 load: an answer with no mode= marker stops it" client nonzero:none
FAKE_RAW="STRICT_TRANS_TABLES cs=utf8mb4" modestep "F2 load: a good cs= with no mode= marker stops it (only the marker check holds this one)" client nonzero:none
FAKE_RAW="mode=STRICT_TRANS_TABLES" modestep "F3 load: an answer with no cs= part stops it" client nonzero:none
FAKE_SQLMODE="" modestep "F2a load: an EMPTY sql_mode is a valid answer and the load runs" client 0:wrote
FAKE_SQLMODE="" modestep "F2a ddl dry run: an EMPTY sql_mode runs" ddl 0:wrote
FAKE_SQLMODE="NO_BACKSLASH_ESCAPES_X" modestep "F2 control: a mode that only contains the words (NO_BACKSLASH_ESCAPES_X) is not the flag" client 0:wrote
modestep "F2 control: a safe mode lets the load run" client 0:wrote
FAKE_CS=sjis modestep "F3 load: character_set_client sjis stops it" client nonzero:none
FAKE_CS=gbk modestep "F3 ddl dry run: character_set_client gbk stops it" ddl nonzero:none
FAKE_CS=utf8mb3 modestep "F3 load: character_set_client utf8mb3 is not utf8mb4 and stops it" client nonzero:none
FAKE_CS=utf8mb4 modestep "F3 control: character_set_client utf8mb4 runs" client 0:wrote
FAKE_CS=sjis modestep "F3: the refusal names the character set" client nonzero:none
check "F3: the refusal says why" "$(grep -c 'character_set_client is sjis' "$T/m.out" | tr -d ' ')" 1
FAKE_SQLMODE=NO_BACKSLASH_ESCAPES modestep "F2: the flag again for the message" client nonzero:none
check "F2: the refusal names the flag" "$(grep -c 'holds NO_BACKSLASH_ESCAPES' "$T/m.out" | tr -d ' ')" 1

# The stacked dump through the real chain: prepare, then the client step. Either prepare refuses (no file), or the client
# input holds one statement per entry. (Old code: the file is written and the client input holds two for one entry.)
rm -f "$T/st.jsonl" "$T/stdin"; printf '%s\n' 'CREATE TABLE `wp_t1` (' '  `id` int' '); SELECT 1 AS marker_stacked;' > "$T/st.sql"
prep "$T/st.sql" "$T/st.jsonl" > /dev/null 2>&1
if [ -e "$T/st.jsonl" ]; then
  cp "$T/st.jsonl" "$T/work/mysql.jsonl"
  ( set -e; export MYSQL_HOST=db.example.com MYSQL_USER=u MYSQL_PASSWORD=p MYSQL_DATABASE=d MYSQL_SSL_CA="$T/ca.pem"; unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE MYSQL_STAGED_CNF
    WORK=$T/work IMP=$IMP PATH="$T/bin:$PATH"; . "$IMP/mysql.sh"; a_load_client ) > "$T/cl3.out" 2>&1
  got="$(python3 -I "$T/count.py" "$T/stdin") statements for $(wc -l < "$T/st.jsonl" | tr -d ' ') entries"
else got="no file, nothing reaches the client"; fi
check "a stacked dump: nothing reaches the client, or one statement per entry" "$(echo "$got" | sed 's/^\([0-9]*\) statements for \([0-9]*\) entries$/\1=\2/' | awk -F= 'NF==2 { print ($1==$2 ? "one per entry" : "MISMATCH " $1 " for " $2) ; next } { print "nothing reaches the client" }')" "nothing reaches the client"

# The Python rule and the Worker's checkStatement agree on a corpus.
cp "$ROOT/runtime/sql-import.js" "$T/sql-import.mjs"; cp "$ROOT/runtime/token-equal.mjs" "$T/token-equal.mjs" 2>/dev/null
python3 -I - "$T/corpus.json" <<'PY'
import json, sys
H = "/*+ SET_VAR(sql_mode='NO_AUTO_VALUE_ON_ZERO') */"
M = "SET STATEMENT sql_mode='NO_AUTO_VALUE_ON_ZERO' FOR "
c = [
 "DROP TABLE IF EXISTS `wp_options`", "DROP TABLE IF EXISTS `other`", "DROP TABLE `wp_options`",
 "CREATE TABLE `wp_options` (\n  `option_id` bigint unsigned NOT NULL AUTO_INCREMENT,\n  `option_name` varchar(191) NOT NULL DEFAULT '',\n  PRIMARY KEY (`option_id`),\n  KEY `autoload` (`option_name`)\n) ENGINE=InnoDB AUTO_INCREMENT=200 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci",
 "CREATE TABLE `wp_x` (`a` int NOT NULL COMMENT 'it''s fine', `p` decimal(10,2) DEFAULT '0.00') ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 ROW_FORMAT=DYNAMIC COMMENT='a table'",
 "CREATE TABLE `wp_x` (`like` int, `as` int, `select_count` int)",
 "CREATE TABLE `wp_x` (`a` int); SELECT 1", "CREATE TABLE `wp_x` (`a` int) /* c */", "CREATE TABLE `wp_x` (`a` int) -- c", "CREATE TABLE `wp_x` (`a` int) # c",
 "CREATE TABLE `wp_x` AS SELECT * FROM `u`", "CREATE TABLE `wp_x` LIKE `u`", "CREATE TABLE `other` (`a` int)",
 "CREATE TABLE `wp_x` (`a` int) SELECT * FROM `mysql`.`user`", "CREATE TABLE `wp_x` (`a` int DEFAULT (SLEEP(5)))",
 "CREATE TABLE `wp_x` (`a` int) (`b` int)", "CREATE TABLE `wp_x` (`a` varchar(2) DEFAULT \"x\")", "CREATE TABLE `wp_x` (`a` varchar(2) DEFAULT 'a\\b')",
 "CREATE TABLE `wp_x` (`a` int) ENGINE=InnoDB UNION=(`u`)", "CREATE TABLE `wp_x` (`a` int) ENGINE", "CREATE TABLE `wp_x` (`a` int",
 f"INSERT {H} INTO `wp_options` VALUES (1,'siteurl','https://a.example','yes'),(2,'blogname','It\\'s; DROP TABLE x -- INTO OUTFILE','yes')",
 f"{M}INSERT INTO `wp_posts` VALUES (0,-1,1.5e3,NULL,0x00FF,'a ( b ) \\\\ c \"d\"')",
 f"INSERT {H} INTO `wp_t` (`a`, `b`) VALUES (1,'x')", "INSERT INTO `wp_t` VALUES (1,'GRANT ALL ON *.* TO x; SET GLOBAL y=1; LOAD DATA')",
 "INSERT INTO `other` VALUES (1)", "INSERT INTO `wp_x` SELECT * FROM `mysql`.`user`", "INSERT INTO `wp_x` VALUES (LOAD_FILE('/etc/passwd'))",
 "INSERT INTO `wp_x` VALUES (1); DROP TABLE `wp_y`", "INSERT INTO `wp_x` VALUES (1) ON DUPLICATE KEY UPDATE a = 2", "INSERT INTO `wp_x` VALUES (1) /* c */",
 "INSERT INTO `wp_x` VALUES (1) -- c", "INSERT INTO `wp_x` VALUES ('a\\'), (1)", "INSERT INTO `wp_x` VALUES (_binary 'ab')", "INSERT INTO `wp_x` VALUES (1) INTO OUTFILE '/tmp/x'",
 "INSERT INTO `wp_x` VALUES (1),(2) x", "INSERT INTO `wp_x` VALUES ((SELECT 1))",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES `wp_t0` (`id`)) ENGINE=InnoDB", "CREATE TABLE `wp_t9` (`references` int, `u` bigint) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE='InnoDB'", "CREATE TABLE `wp_t9` (`id` int) ENGINE = 'innodb' COMMENT='a table'",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES `other_users` (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES `other`.`wp_x` (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES `wp_d`.`other_users` (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) REFERENCES other_users (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint REFERENCES `other_users` (`ID`)) ENGINE=InnoDB",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE=CSV", "CREATE TABLE `wp_t9` (`id` int) ENGINE=MyISAM", "CREATE TABLE `wp_t9` (`id` int) ENGINE=FEDERATED",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE='CSV'", "CREATE TABLE `wp_t9` (`id` int) ENGINE = 'BLACKHOLE'", "CREATE TABLE `wp_t9` (`id` int) ENGINE 'MEMORY'", "CREATE TABLE `wp_t9` (`id` int) ENGINE=InnoDB 'x'",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE=\x010 COMMENT='InnoDB'",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE=\x017",
 "CREATE TABLE `wp_t9` (`id` int) ENGINE=InnoDB\x0b",
 "CREATE TABLE `wp_t9` (`id` int, `u` bigint, FOREIGN KEY (`u`) \u00e9REFERENCES `other_users` (`ID`)) ENGINE=InnoDB",
 "GRANT ALL ON *.* TO `x`@`%`", "SET GLOBAL general_log = 'ON'", "SELECT * FROM `wp_users`", "LOAD DATA INFILE '/etc/passwd' INTO TABLE `wp_x`", "", "CREATE TABLE `wp_x` (`a` int)\u0000",
]
json.dump(c, open(sys.argv[1], "w"))
PY
cat > "$T/node.mjs" <<'JS'
import fs from 'node:fs';
const { checkStatement } = await import(process.argv[2]);
const c = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
console.log(JSON.stringify(c.map((s) => (checkStatement(s, 'wp_') === null ? 1 : 0))));
JS
cat > "$T/py.py" <<'PY'
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("cs", sys.argv[1]); cs = importlib.util.module_from_spec(spec); spec.loader.exec_module(cs)
print(json.dumps([1 if cs.check_statement(s, "wp_") is None else 0 for s in json.load(open(sys.argv[2]))], separators=(",", ":")))
PY
js=$(node "$T/node.mjs" "$T/sql-import.mjs" "$T/corpus.json"); py=$(python3 -I "$T/py.py" "$IMP/check-statement.py" "$T/corpus.json")
check "the Python rule and checkStatement agree on every statement of the corpus" "$py" "$js"
check "the corpus holds both answers (some accepted, some refused)" "$(python3 -c 'import json,sys; v=json.loads(sys.argv[1]); print(0 < sum(v) < len(v))' "$js")" True

bunny_mode=$(
  unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE
  BUNNY_MYSQL_IMPORT=1 MYSQL_HOST=test.mysql.database.azure.com
  . "$IMP/mysql.sh"
  a_sql_mode >/dev/null || exit 1
  printf '%s' "$A_SQL_MODE"
)
check "Bunny direct import uses the WordPress runtime mode for zero-date DDL" "$bunny_mode" "ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION"

# A Wasmer recovery can rewrite origins only after checking the original WordPress options.
origin_check() {
  local label=$1 values=$2 expected=$3 file="$T/origin.jsonl" actual
  rm -f "$file" "$file.part"
  cat > "$T/origin.sql" <<'SQL'
CREATE TABLE `wp_options` (
  `option_id` int,
  `option_name` varchar(191),
  `option_value` longtext
);
SQL
  printf 'INSERT INTO `wp_options` VALUES %s;\n' "$values" >> "$T/origin.sql"
  if prep "$T/origin.sql" "$file" --old https://old.example --new https://new.example \
      --verify-source-origin > "$T/origin.log" 2>&1; then
    actual=accepted
  else
    actual=refused
  fi
  check "source origin: $label" "$actual" "$expected"
  if [ "$expected" = accepted ] && [ "$actual" = refused ]; then
    cat "$T/origin.log"
  elif [ "$expected" = accepted ]; then
    check "source origin: both stored URLs were rewritten" "$(grep -o 'https://new.example' "$file" | wc -l | tr -d ' ')" 2
  else
    check "source origin: $label leaves no output" "$(test ! -e "$file" && test ! -e "$file.part" && echo yes)" yes
  fi
}
origin_check 'both match' "(1,'home','https://old.example'),(2,'siteurl','https://old.example/')" accepted
origin_check 'one differs' "(1,'home','https://old.example'),(2,'siteurl','https://other.example')" refused
origin_check 'one missing' "(1,'home','https://old.example')" refused
origin_check 'one duplicated' "(1,'home','https://old.example'),(2,'siteurl','https://old.example'),(3,'home','https://old.example')" refused

echo "mysql-prepare-statement-test: $fails failing"
exit $((fails > 0))

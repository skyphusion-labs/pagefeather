# shellcheck shell=bash
# Sourced by deploy/import.sh for VARIANT=a (MySQL or MariaDB through
# Hyperdrive; a2 is variant a on PlanetScale), issue #31. Not run on its own.
#
# After import.sh step 2 (the dump in SQLite gives the prefix and the site
# facts): read the server (version, max_allowed_packet), make the statements
# (mysql-prepare.py), send them to /_sqlimport (sqlimport.py), compare the rows
# of each table, then GET /. replace=1 DROPS EVERY TABLE OF THE SITE'S OWN PREFIX FIRST (#487): a run that
# stops leaves the site empty or partial, and the script says where it stopped.
# Uses: ROOT IMP APP WORK URL DUMP OLD_ORIGIN NEW_ORIGIN from import.sh.

# Query only through the staged login. The password never reaches argv.
a_direct_query() {
  mysql --defaults-file="$MYSQL_STAGED_CNF" --no-login-paths --protocol=TCP \
    --batch --skip-column-names --default-character-set=utf8mb4 -e "$1" "$MYSQL_DATABASE"
}

a_direct_info() {
  local reply version packet sql_mode prefix=${WP_TABLE_PREFIX:-wp_} home
  [[ "$prefix" =~ ^[A-Za-z0-9_]{1,40}$ ]] || { echo "a: invalid WP_TABLE_PREFIX" >&2; return 1; }
  # A target with tables must identify itself by its WordPress home address.
  reply=$(a_direct_query "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()") || return
  if [ "$reply" != 0 ]; then
    home=$(a_direct_query "SELECT option_value FROM \`${prefix}options\` WHERE option_name='home'") || return
    [ "${home%/}" = "$NEW_ORIGIN" ] || { echo "a: the MySQL destination has data and its WordPress home does not match URL" >&2; return 1; }
  fi
  reply=$(a_direct_query 'SELECT VERSION(), @@max_allowed_packet, @@sql_mode') || return
  IFS=$'\t' read -r version packet sql_mode <<< "$reply"
  [[ "$packet" =~ ^[0-9]+$ ]] || { echo "a: cannot read the server packet limit" >&2; return 1; }
  python3 -I -c '
import json, sys
version, packet, mode, prefix = sys.argv[1:]
print(json.dumps(dict(version=version, flavour="mariadb" if "mariadb" in version.lower() else "mysql",
                      max_allowed_packet=int(packet), sql_mode=mode, prefix=prefix)))
' "$version" "$packet" "$sql_mode" "$prefix"
}

a_direct_counts() {
  local sql
  sql=$(python3 -I - "$WORK/mysql.jsonl" <<'PYSQL'
import json, re, sys
for raw in open(sys.argv[1]):
    match = re.match(r"CREATE TABLE `([A-Za-z0-9_]{1,64})`", json.loads(raw)["sql"])
    if match:
        name = match[1]
        print(f"SELECT '{name}', COUNT(*) FROM `{name}`;")
PYSQL
  ) || return
  mysql --defaults-file="$MYSQL_STAGED_CNF" --no-login-paths --protocol=TCP \
    --batch --skip-column-names "$MYSQL_DATABASE" <<< "$sql" > "$WORK/mysql-counts.tsv" || return
  python3 -I - "$WORK/mysql-counts.tsv" <<'PYJSON'
import json, sys
tables = {}
for line in open(sys.argv[1]):
    name, rows = line.rstrip("\n").split("\t")
    tables[name] = {"rows": int(rows)}
print(json.dumps({"tables": tables}))
PYJSON
}

a_prepare() {
if [ "${BUNNY_MYSQL_IMPORT:-0}" = 1 ]; then
  a_direct_info > "$WORK/server.json" || exit 1
else
  python3 "$IMP/sqlimport.py" info "$URL" > "$WORK/server.json" || { cat "$WORK/server.json" >&2; echo "a: /_sqlimport?info=1 failed (is this a variant a site, deployed with this code?)" >&2; exit 1; }
fi
FLAVOUR=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["flavour"])' "$WORK/server.json")
PACKET=$(python3 -c 'import json,sys; v=json.load(open(sys.argv[1])).get("max_allowed_packet"); print(v or "")' "$WORK/server.json")
[ -n "$PACKET" ] || { echo "a: the server did not report max_allowed_packet ($(cat "$WORK/server.json")): not importing with a guessed size" >&2; exit 1; }
# A statement must fit the packet (with room for the protocol) and one part of
# the request (1.5 MB, sqlimport.py; the Worker refuses a body over 2 MB).
MAXST=$(( PACKET - 1024 ))
[ "$MAXST" -le 1400000 ] || MAXST=1400000
echo "a: $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$WORK/server.json") ($FLAVOUR), max_allowed_packet $PACKET, statements up to $MAXST bytes, server sql_mode $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("sql_mode") or "(not readable)")' "$WORK/server.json")"
PREFIX=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["prefix"])' "$WORK/report.json")
# The TARGET site's own table prefix (#487), from the site: a site whose code predates it does not
# report one, and the import stops rather than guess wp_ (on a shared database wp_ reaches other stores).
TO_PREFIX=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("prefix") or "")' "$WORK/server.json")
[ -n "$TO_PREFIX" ] || { echo "a: the site did not report its table prefix (/_sqlimport?info=1): deploy its code from current main first (#487); nothing was imported" >&2; exit 1; }
echo "a: the dump's prefix $PREFIX becomes the site's $TO_PREFIX"
# The source site's pending order emails (issue #364, import.sh step 3b for the other variants):
# the statements mark them canceled; the SQLite copy of step 2 lists them. IMPORT_KEEP_PENDING_EMAILS=1 keeps them.
# shellcheck disable=SC2046 # the opt-out is one flag or none
python3 "$IMP/mysql-prepare.py" "$DUMP" "$WORK/mysql.jsonl" --prefix "$PREFIX" --to-prefix "$TO_PREFIX" --flavour "$FLAVOUR" --max-statement "$MAXST" --old "$OLD_ORIGIN" --new "$NEW_ORIGIN" ${MEDIA_REWRITE[@]+"${MEDIA_REWRITE[@]}"} --emails "$WORK/site.sqlite" $([ "${IMPORT_KEEP_PENDING_EMAILS:-0}" = 1 ] && echo --keep-emails) > "$WORK/mysql.json"
DRY_RUN=${DRY_RUN:-} python3 - "$WORK/mysql.json" <<'PY'
import json, os, sys
r = json.load(open(sys.argv[1]))
e = r["emails"]
if not e["action_scheduler"]:
    print("pending emails: 0 (no Action Scheduler tables)")
elif e["kept"]:
    print(f"pending emails: {e['pending']} kept (IMPORT_KEEP_PENDING_EMAILS=1)")
elif os.environ.get("DRY_RUN"):
    print(f"pending emails: {e['canceled']} would be canceled")
else:
    print(f"pending emails: {e['canceled']} canceled")
print(f"a: {r['statements']} statements, {sum(r['rows'].values())} rows; address changed in {r['changed']['address']} values; keys renamed: {r['changed']['user_roles']} user_roles, {r['changed']['usermeta_keys']} user meta")
if r["skipped_tables"]:
    print("a: NOT IMPORTED, tables without the prefix: " + ", ".join(sorted(r["skipped_tables"])))
if r["not_imported"]:
    print("a: NOT IMPORTED (triggers, routines, events): " + "; ".join(r["not_imported"]))
PY
}

# A_LOAD_VIA=mysql (#1478): the bulk load goes through the `mysql` client against the provider database, with the
# login from the environment only (mysql-login.sh). The same statements (mysql-prepare.py: DROP, CREATE, INSERT) run
# in one stream; the first failing statement stops it, and the database may then be partial: the message says so.
# a_mysql_session probe: a SELECT 1 through the SAME option file, run BEFORE anything is changed, so a TLS, CA or login
# fault stops the run with nothing touched. a_mysql_session load: the statements.
# a_sql_mode (#1795): the sql_mode the DDL and the load run under, in A_SQL_MODE ("" = send no SET). It is the mode the site
# itself runs under: the site's recorded HYPERDRIVE_SQL_MODE if the run has it, else the provider's mode from the ONE provider
# table (provider-caps.mjs, asked through its node CLI), the provider being HYPERDRIVE_PROVIDER or derived from MYSQL_HOST.
# No second list lives here. Every value passes the table's allowlist before it can be written into the client input, so
# nothing but allowed mode names (no quote, no space) reaches the SET line. A refusal returns 1 and says why.
# Why: the CREATE TABLE statements carry no per-statement mode, and a strict server (PlanetScale: NO_ZERO_DATE) refuses a
# DEFAULT of 0000-00-00 00:00:00 with ERROR 1067 (pagefeather#1795). The same SET is valid on MySQL 8 and MariaDB.
a_sql_mode() {
  local ROOT=${ROOT:-$(cd "$IMP/../.." && pwd)} HYPERDRIVE_PROVIDER=${HYPERDRIVE_PROVIDER:-} m=${HYPERDRIVE_SQL_MODE:-} how
  A_SQL_MODE=""
  # shellcheck source=SCRIPTDIR/../lib/provider.sh
  . "$IMP/../lib/provider.sh"
  if [ "${BUNNY_MYSQL_IMPORT:-0}" = 1 ]; then
    # Match research/bunny-edge/mysql.mjs so WooCommerce zero-date defaults
    # import under the same session mode that created them.
    m="ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION"
    how="Bunny WordPress session mode"
  elif [ -n "$m" ]; then
    caps_check_mode "$m" || return 1
    how="the site's HYPERDRIVE_SQL_MODE"
  else
    provider_from_host >/dev/null || return 1
    if [ -n "$HYPERDRIVE_PROVIDER" ]; then
      caps_check_provider "$HYPERDRIVE_PROVIDER" || return 1
      m=$(caps_mode_for "$HYPERDRIVE_PROVIDER") || return 1
      how="provider $HYPERDRIVE_PROVIDER"
    else how="no provider known"; fi
  fi
  if [ -n "$m" ]; then caps_check_mode "$m" || return 1; echo "a: DDL and load run under sql_mode $m ($how)"
  else echo "a: no sql_mode set for the DDL ($how: the server's own mode applies)"; fi
  A_SQL_MODE=$m
}

a_mysql_session() {
  local mode=$1
  # shellcheck source=SCRIPTDIR/mysql-login.sh
  . "$IMP/mysql-login.sh"
  mysql_login_check || exit 1
  if [ "$mode" != probe ]; then a_sql_mode || { echo "a: the sql_mode for the DDL was refused. NOTHING was changed" >&2; exit 1; }; fi
  # Run in a subshell so its traps (EXIT, INT, TERM, HUP) are its own: they remove the option directory this step made,
  # also when deploy/import.sh or `site import` is run directly and a signal arrives during the long load. A signal to
  # the process group ends mysql too; the subshell then exits and the EXIT trap runs. When the caller staged the login
  # already (MYSQL_STAGED_CNF), the caller owns that directory and its own trap; this step makes no second copy.
  local rc=0
  (
    d=""
    trap 'rm -rf "$d"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
    d=$(mktemp -d "$WORK/mysql-load.XXXXXX") && chmod 700 "$d" || exit 1
    if [ -n "${MYSQL_STAGED_CNF:-}" ]; then cnf=$MYSQL_STAGED_CNF
    else mysql_login_file "$d/client.cnf" || exit 1; cnf=$d/client.cnf; fi
    # --defaults-file, first: ONLY our file is read. --defaults-extra-file is read BEFORE ~/.my.cnf, which then wins
    # (a host, a user or ssl-mode=DISABLED from there would override ours).
    if [ "$mode" = probe ]; then
      got=$(mysql --defaults-file="$cnf" --batch --skip-column-names -e 'SELECT 1' "$MYSQL_DATABASE" < /dev/null) || exit 1
      [ "$got" = 1 ] || { echo "a: the connection check (SELECT 1) answered [$got], not 1" >&2; exit 1; }
      exit 0
    fi
    # The statement rule of mysql-prepare.py assumes two things about the session: a backslash in a string is an escape (not so
    # under NO_BACKSLASH_ESCAPES, where \' ENDS a string), and the server reads the client bytes as utf8mb4 (not so after a server
    # init_connect of SET NAMES sjis, where a multibyte lead byte swallows the backslash). Read both on the connection the load
    # will use (the SET line first, if any) and stop, with nothing changed, unless the answer is readable, holds no
    # NO_BACKSLASH_ESCAPES and has character_set_client utf8mb4. The mode is wrapped in CONCAT with a marker: an EMPTY sql_mode is a
    # valid answer and must not look like no answer (--skip-column-names prints an empty line for it).
    if [ "$mode" != probe ]; then
      q="SELECT CONCAT('mode=', @@SESSION.sql_mode, ' cs=', @@SESSION.character_set_client)"
      [ -z "$A_SQL_MODE" ] || q="SET SESSION sql_mode='$A_SQL_MODE'; $q"
      got=$(mysql --defaults-file="$cnf" --batch --skip-column-names --default-character-set=utf8mb4 -e "$q" "$MYSQL_DATABASE" < /dev/null) || got=""
      case "$got" in
        mode=*" cs="*) ;;
        *) echo "a: could not read the session sql_mode and character set (answer [$got]), so the statement rule cannot be trusted" >&2; exit 77 ;;
      esac
      cs=${got##* cs=}; sm=${got#mode=}; sm=${sm% cs=*}
      case ",$(printf '%s' "$sm" | tr a-z A-Z)," in
        *,NO_BACKSLASH_ESCAPES,*) echo "a: the session sql_mode holds NO_BACKSLASH_ESCAPES ($sm): a backslash does not escape a quote there, and the statement rule assumes it does" >&2; exit 77 ;;
      esac
      [ "$cs" = utf8mb4 ] || { echo "a: the session character_set_client is $cs, not utf8mb4 (a server init_connect?): the server would read the statements other than the rule did" >&2; exit 77; }
    fi
    # The client input starts with the site's sql_mode (a_sql_mode; none for a provider with no mode). The mode is allowlisted
    # (no quote, no space) before it is written here.
    : > "$d/load.sql"
    [ -z "$A_SQL_MODE" ] || printf "SET SESSION sql_mode='%s';\n" "$A_SQL_MODE" >> "$d/load.sql"
    if [ "$mode" = ddl ]; then
      # The DDL dry run (the preflight /_sqlimport has): each CREATE TABLE runs under a scratch name and is dropped at once, so a
      # DDL the server refuses stops here, BEFORE the load drops the site's tables. The failing CREATE makes no table.
      python3 -I -c 'import json, re, sys
pre = sys.argv[2]
n = 0
for l in open(sys.argv[1]):
    s = json.loads(l)["sql"]
    m = re.match(r"CREATE TABLE `[^`]+`", s)
    if not m:
        continue
    n += 1
    t = "`%simpchk_%d`" % (pre, n)
    sys.stdout.write("DROP TABLE IF EXISTS %s;\nCREATE TABLE %s%s;\nDROP TABLE %s;\n" % (t, t, s[m.end():], t))' "$WORK/mysql.jsonl" "$TO_PREFIX" >> "$d/load.sql" || exit 1
      echo "a: DDL dry run: $(grep -c '^CREATE TABLE' "$d/load.sql" | tr -d " ") CREATE TABLE statements under scratch names, dropped at once; nothing of the site is touched"
      mysql --defaults-file="$cnf" --default-character-set=utf8mb4 --binary-mode "$MYSQL_DATABASE" < "$d/load.sql"
      exit $?
    fi
    python3 -I -c 'import json, sys
for l in open(sys.argv[1]):
    s = json.loads(l)["sql"]
    sys.stdout.write(s + ";\n")' "$WORK/mysql.jsonl" >> "$d/load.sql" || exit 1
    echo "a: loading $(wc -l < "$WORK/mysql.jsonl" | tr -d " ") statements with the mysql client (login from the environment, option file removed after)"
    mysql --defaults-file="$cnf" --default-character-set=utf8mb4 --binary-mode "$MYSQL_DATABASE" < "$d/load.sql"
  ) || rc=$?
  if [ "$rc" = 77 ]; then
    echo "a: the session sql_mode was not safe or not readable (above). NOTHING was changed; the site is as it was. Fix the server mode (or the login) and run again" >&2; exit 1
  fi
  if [ "$rc" != 0 ] && [ "$mode" = probe ]; then
    echo "a: the connection check failed (exit $rc): the login, the host, the TLS mode or the CA file is wrong. NOTHING was changed; the site is as it was. Fix the cause and run again" >&2; exit 1
  fi
  if [ "$rc" != 0 ] && [ "$mode" = ddl ]; then
    echo "a: the DDL dry run failed (exit $rc): the server refused a CREATE TABLE of the dump. NOTHING was dropped or changed; the site is as it was. Fix the cause and run again" >&2; exit 1
  fi
  [ "$rc" = 0 ] || { echo "a: the mysql client stopped (exit $rc); the load drops the site's tables first, so the database may now be EMPTY or PARTIAL, and its versions schema was removed. Fix the cause and load again (a load installs the versions schema at its end)" >&2; exit 1; }
}
a_load_client() { a_mysql_session load; }
a_load_probe() { a_mysql_session probe; }
a_load_ddl() { a_mysql_session ddl; }

a_load() {
if [ "${A_LOAD_VIA:-}" = mysql ]; then
  # The versions schema goes FIRST (#1659, ernst on #1537): a whole-database load drops <prefix>options and its triggers
  # but not the versions table, which would keep its row with no trigger behind it (the runtime reads only the row). With
  # the table and triggers removed and read back BEFORE the client runs, a stop anywhere after the DROP leaves no row.
  # The connection is proved FIRST (SELECT 1, same option file): a TLS, CA or login fault then changes nothing. Then the DDL dry
  # run (#1795): every CREATE TABLE under a scratch name, under the site's sql_mode, dropped at once; a DDL the server refuses
  # stops here, before the versions removal and before the load drops anything.
  a_load_probe
  a_load_ddl
  # #2594: hold the site's cron (its Action Scheduler wrote rows during a live load, ROWS DIFFER) after the two checks
  # that change nothing and before the first change. It ends only after the row check passes (below); a load that stops
  # keeps it until it ends by itself (sqlimport.py HOLD_MS), so the cron never runs on a partial database.
  # Bunny restore installs before publish. For a manual Bunny load, the
  # operator pauses QStash and writes. The Worker hold belongs to Approach A.
  if [ "${BUNNY_MYSQL_IMPORT:-0}" != 1 ]; then
    python3 "$IMP/sqlimport.py" hold "$URL"
    python3 "$IMP/sqlimport.py" unversion "$URL"
  fi
  a_load_client
else python3 "$IMP/sqlimport.py" load "$URL" "$WORK/mysql.jsonl" --replace; fi
if [ "${BUNNY_MYSQL_IMPORT:-0}" = 1 ]; then
  a_direct_counts > "$WORK/counts.json"
else
  python3 "$IMP/sqlimport.py" counts "$URL" > "$WORK/counts.json"
fi
python3 - "$WORK/mysql.json" "$WORK/counts.json" "$WORK/mysql.jsonl" "$TO_PREFIX" \
  "${SAMPLE_STORE_ALLOW_CRON_ROWS:-}" <<'PY'
import json, re, sys
want = json.load(open(sys.argv[1]))["rows"]
got = json.load(open(sys.argv[2]))["tables"]
made = {re.match(r"CREATE TABLE `([^`]+)`", json.loads(l)["sql"]).group(1) for l in open(sys.argv[3]) if json.loads(l)["sql"].startswith("CREATE TABLE")}
# Only the pinned sample-store loader allows growth in these six cron-written tables (#1829).
prefix, sample_store = sys.argv[4:]
cron_tables = {prefix + suffix for suffix in (
    "actionscheduler_claims", "actionscheduler_logs", "options",
    "wc_order_product_lookup", "wc_customer_lookup", "wc_order_stats",
)} if sample_store == "1" else set()
diff = {}
extra = {}
for table in sorted(made):
    expected = want.get(table, 0)
    actual = got.get(table, {}).get("rows")
    if type(actual) is int and actual == expected:
        continue
    if table in cron_tables and type(actual) is int and actual > expected:
        extra[table] = actual - expected
    else:
        diff[table] = (expected, actual)
if diff:
    sys.exit(f"a: ROWS DIFFER (dump, database): {diff}")
if extra:
    print(f"rows: accepted extra rows in sample-store cron tables: {extra}")
else:
    print(f"rows: every table matches ({sum(want.values())} rows in {len(made)} tables)")
PY
if [ "${BUNNY_MYSQL_IMPORT:-0}" != 1 ]; then
  [ "${A_LOAD_VIA:-}" != mysql ] || python3 "$IMP/sqlimport.py" unhold "$URL"
  # Read back the fresh versions table and triggers (#1659). The new
  # timestamp keeps existing isolates from accepting old cache versions.
  python3 "$IMP/sqlimport.py" versions "$URL"
fi
}

#!/bin/bash
# Kind a bulk load through the mysql client (#1478, psi1205 R2). Offline: a fake `mysql` on PATH and a stand-in site.
#   tests/fixtures/tests/sample-store-mysql-client-test.sh
# Proves: the login is on no argv (the password is in a mode-600 option file in a mode-700 dir that is gone after, on
# success, failure and a refused login); the statements reach mysql on stdin; the load sends /_sqlimport nothing but
# read-only counts and the versions reinstall (no POST of a load, no replace=1); the loader checks the login before
# it imports. Does NOT prove the real mysql client or a real server: the stand-in follows our own assumptions.
set -u
HERE=$(cd "$(dirname "$0")" && pwd); FX=$(cd "$HERE/.." && pwd); ROOT=$(cd "$FX/../.." && pwd)
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/sample-store-mysql-client.XXXXXX")
SRV=""
trap '[ -z "$SRV" ] || { kill "$SRV"; wait "$SRV"; } 2>/dev/null; rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/work"
SECRET='pw-Z9"q\x#secret'
# The fake mysql: record argv, the option file's modes and presence at call time, and stdin.
cat > "$T/bin/mysql" <<'FAKE'
#!/bin/bash
printf '%s\n' "$@" > "$FAKE_OUT/argv"
cfg=""
for a in "$@"; do case "$a" in --defaults-file=*) cfg=${a#--defaults-file=} ;; esac; done
if [ -n "$cfg" ] && [ -f "$cfg" ]; then
  python3 -c 'import os,sys,stat; print(oct(stat.S_IMODE(os.stat(sys.argv[1]).st_mode)), oct(stat.S_IMODE(os.stat(os.path.dirname(sys.argv[1])).st_mode)))' "$cfg" > "$FAKE_OUT/modes"
  cp "$cfg" "$FAKE_OUT/cfg-copy"; echo "$cfg" > "$FAKE_OUT/cfg-path"
fi
# The session read before the load (the statement rule needs a known sql_mode and character_set_client): answer it from
# FAKE_SESSION_MODE (default empty) and FAKE_SESSION_CS (default utf8mb4); FAKE_SESSION_RAW replaces the whole answer.
for a in "$@"; do
  case "$a" in *"@@SESSION.sql_mode"*)
    echo x >> "$FAKE_OUT/session-calls"; printf '%s\n' "$a" > "$FAKE_OUT/session-query"
    if [ -n "${FAKE_SESSION_RAW+x}" ]; then echo "$FAKE_SESSION_RAW"; else echo "mode=${FAKE_SESSION_MODE:-} cs=${FAKE_SESSION_CS:-utf8mb4}"; fi
    exit 0 ;;
  esac
done
probe=""; for a in "$@"; do [ "$a" != "SELECT 1" ] || probe=1; done
if [ -n "$probe" ]; then   # the connection check: no statements, a stdout of 1, or the real client's TLS refusal
  echo x >> "$FAKE_OUT/probe-calls"; cp "$FAKE_OUT/argv" "$FAKE_OUT/probe-argv"
  [ -z "${FAKE_PROBE_RC:-}" ] || { echo "ERROR 2026 (HY000): SSL connection error" >&2; exit "$FAKE_PROBE_RC"; }
  echo "${FAKE_PROBE_OUTPUT:-1}"; exit 0
fi
cat > "$FAKE_OUT/stdin"
if grep -q "impchk_" "$FAKE_OUT/stdin"; then   # the DDL dry run (#1795): kept apart, so the load counts stay as they were
  cp "$FAKE_OUT/stdin" "$FAKE_OUT/ddl-stdin"; echo ddl >> "$FAKE_OUT/ddl-calls"; exit "${FAKE_DDL_RC:-0}"
fi
if [ -n "${FAKE_HANG:-}" ]; then : > "$FAKE_OUT/hanging"; sleep 30; fi
echo called >> "$FAKE_OUT/calls"
exit "${FAKE_RC:-0}"
FAKE
chmod +x "$T/bin/mysql"
export FAKE_OUT=$T
printf '%s\n' '{"sql": "DROP TABLE IF EXISTS `wp_a`"}' '{"sql": "CREATE TABLE `wp_a` (`id` int)"}' '{"sql": "INSERT INTO `wp_a` VALUES (1)"}' > "$T/work/mysql.jsonl"
echo '{"rows": {"wp_a": 1}}' > "$T/work/mysql.json"

IMP=$ROOT/deploy/import
echo ca > "$T/ca.pem"; echo ca > "$T/sys.pem"
login() { export MYSQL_HOST=db.example.com MYSQL_USER=admin-user MYSQL_PASSWORD="$SECRET" MYSQL_DATABASE=pfa_test MYSQL_SSL_CA="$T/ca.pem"; unset MYSQL_STAGED_CNF MYSQL_SSL_MODE FAKE_PROBE_RC FAKE_DDL_RC HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE; }
# --- the client step alone ---
run_client() { ( set -e; WORK=$T/work IMP=$IMP PATH="$T/bin:$PATH"; . "$IMP/mysql.sh"; a_load_client ) >"$T/out" 2>&1; }
login; rm -f "$T/calls"
run_client; rc=$?
check "client load succeeds with a fake mysql" "$rc" 0
check "mysql was called once" "$(wc -l < "$T/calls" | tr -d ' ')" 1
check "the password is on no argv" "$(grep -cF -e 'pw-Z9' -e 'secret' "$T/argv")" 0
check "the user is on no argv" "$(grep -c 'admin-user' "$T/argv")" 0
check "argv names the option file first, with --defaults-file (only our file is read, ~/.my.cnf cannot override)" "$(head -1 "$T/argv" | grep -c '^--defaults-file=')" 1
check "argv has no --defaults-extra-file" "$(grep -c -e 'defaults-extra-file' "$T/argv")" 0
check "the option file says ssl-mode=VERIFY_IDENTITY by default" "$(grep -c '^ssl-mode=VERIFY_IDENTITY$' "$T/cfg-copy")" 1
check "the option file names ssl-ca (the VERIFY modes cannot connect without one, ERROR 2026)" "$(grep -cFx "ssl-ca=\"$T/ca.pem\"" "$T/cfg-copy")" 1
check "the option file was mode 600 in a mode-700 dir while mysql ran" "$(cat "$T/modes")" "0o600 0o700"
check "the option file holds the escaped password" "$(grep -c '^password="pw-Z9\\"q\\\\x#secret"$' "$T/cfg-copy")" 1
check "the option file is gone after the run" "$([ -e "$(cat "$T/cfg-path")" ] && echo present || echo gone)" gone
check "no load dir is left in WORK" "$(ls -d "$T"/work/mysql-load.* 2>/dev/null | wc -l | tr -d ' ')" 0
check "the statements reach mysql on stdin, each ended by a semicolon" "$(grep -c ';$' "$T/stdin")" 3
check "stdin holds the DROP, CREATE and INSERT" "$(grep -c -e '^DROP TABLE' -e '^CREATE TABLE' -e '^INSERT INTO' "$T/stdin")" 3
check "the password is not in the output" "$(grep -c 'pw-Z9' "$T/out")" 0

check "the session sql_mode and character set were read once, on the load login, before the load" "$(wc -l < "$T/session-calls" | tr -d ' ')" 1

# the session read: an unsafe or unreadable session stops the load with nothing sent (the statement rule assumes
# backslash escapes and utf8mb4); a safe mode list that only CONTAINS the letters is allowed
for c in "NO_BACKSLASH_ESCAPES:utf8mb4:NO_BACKSLASH_ESCAPES" "STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES:utf8mb4:NO_BACKSLASH_ESCAPES" "STRICT_TRANS_TABLES:sjis:not utf8mb4"; do
  m=${c%%:*}; r=${c#*:}; cs=${r%%:*}; why=${r#*:}
  login; rm -f "$T/calls"; FAKE_SESSION_MODE=$m FAKE_SESSION_CS=$cs run_client; rc=$?
  check "session mode [$m] cs [$cs]: refused, mysql load not run, says why and that nothing changed" "$rc:$([ -e "$T/calls" ] && echo ran || echo none):$(grep -c -e "$why" "$T/out"):$(grep -c 'NOTHING was changed' "$T/out")" "1:none:1:1"
done
for raw in "" "garbage"; do
  login; rm -f "$T/calls"; FAKE_SESSION_RAW=$raw run_client; rc=$?
  check "session answer [$raw] unreadable: refused, mysql load not run" "$rc:$([ -e "$T/calls" ] && echo ran || echo none):$(grep -c 'could not read the session sql_mode' "$T/out")" "1:none:1"
done
login; rm -f "$T/calls"; FAKE_SESSION_MODE=NO_BACKSLASH_ESCAPESX run_client; rc=$?
check "a mode that only contains the name (NO_BACKSLASH_ESCAPESX) is not the flag: the load runs" "$rc:$(wc -l < "$T/calls" | tr -d ' ')" "0:1"

# a failing client: the load stops, says so, and the dir is gone
login; rm -f "$T/calls"; FAKE_RC=1 run_client; rc=$?
check "a failing mysql fails the load" "$rc" 1
check "the failure says the database is empty or partial" "$(grep -c 'EMPTY or PARTIAL' "$T/out")" 1
check "the option file is gone after a failure" "$([ -e "$(cat "$T/cfg-path")" ] && echo present || echo gone)" gone

# a missing or hostile login: refused before mysql runs
for v in MYSQL_HOST MYSQL_USER MYSQL_PASSWORD MYSQL_DATABASE; do
  login; rm -f "$T/calls"; unset "$v"; run_client; rc=$?
  check "no $v: refused, mysql not run" "$rc:$([ -e "$T/calls" ] && echo ran || echo none)" "1:none"
done
login; MYSQL_PASSWORD=$'a\nb' run_client; rc=$?
check "a password with a line break is refused" "$rc:$([ -e "$T/calls" ] && echo ran || echo none)" "1:none"
login; MYSQL_HOST='h;rm' run_client; rc=$?
check "a host name with a semicolon is refused" "$rc" 1
login; rm -f "$T/calls"; MYSQL_DATABASE=pf-store run_client; rc=$?
check "a database name with a hyphen is accepted (#1773: \$- in an unquoted pattern dropped it)" "$rc:$(mysql_n=$( [ -e "$T/calls" ] && wc -l < "$T/calls" | tr -d ' ' || echo 0); echo $mysql_n)" "0:1"
login; MYSQL_DATABASE='a b' run_client; rc=$?
check "a database name with a space is still refused" "$rc" 1
for bad in -f --skip-ssl --; do
  login; rm -f "$T/calls"; MYSQL_DATABASE=$bad run_client; rc=$?
  check "a database name starting with a hyphen ($bad) is refused before mysql runs (it would be read as an option)" "$rc:$([ -e "$T/calls" ] && echo ran || echo none)" "1:none"
done

# --- a_load with a stand-in site: versions removed BEFORE the client, installed after, nothing else sent ---
start_site() { stop_site; : > "$T/requests"; rm -f "$T/requests.scenario" "$T/requests.state" "$T/port"
  python3 -I "$HERE/fake-site.py" "$T/requests" > "$T/port" & SRV=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$T/port" ] && break; sleep 0.3; done
  PORT=$(cat "$T/port"); }
stop_site() { [ -z "$SRV" ] || { kill "$SRV"; wait "$SRV"; } 2>/dev/null; SRV=""; }
run_load() { ( set -e; WORK=$T/work IMP=$IMP TO_PREFIX=wp_ URL="http://127.0.0.1:$PORT"; export SPIKE_TOKEN=tok A_LOAD_VIA=mysql HOLD_LEG_SETTLE_S=0.05 PATH="$T/bin:$PATH"; . "$IMP/mysql.sh"; a_load ) >"$T/load.out" 2>&1; }
seq_() { cut -d' ' -f1,2 "$T/requests" | tr '\n' ','; }
state_() { python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); print(s["table"], s["triggers"])' "$T/requests.state"; }
pcstate_() { python3 -c 'import json,sys; s=json.load(open(sys.argv[1]))["pc"]; print(s["table"], s["triggers"])' "$T/requests.state"; }
mysql_calls() { if [ -e "$T/calls" ]; then wc -l < "$T/calls" | tr -d ' '; else echo 0; fi; }

start_site; login; rm -f "$T/calls"
run_load; rc=$?
check "a_load via mysql passes against the stand-in site" "$rc" 0
check "order: the cron hold read back twice (#2594), remove and status of both schemas (before the client), counts, the hold ended, install and status of both" "$(seq_)" "POST /_hold?ms=3600000,GET /_hold,GET /_hold,POST /_ocversions?op=remove,GET /_ocversions?op=status,POST /_pcversions?op=remove,GET /_pcversions?op=status,GET /_sqlimport?counts=1,POST /_hold?off=1,GET /_hold,POST /_ocversions?op=install,GET /_ocversions?op=status,POST /_pcversions?op=install,GET /_pcversions?op=status,"
check "no request carried replace=1 or a load part" "$(grep -c -e 'replace=1' -e 'preflight' "$T/requests")" 0
check "every request carried the token" "$(grep -c 'token=yes' "$T/requests")" 14
check "the load output says the versions were removed and reinstalled" "$(grep -c -e 'versions: object-cache table and triggers removed and read back' -e 'versions: page-cache table and triggers removed and read back' -e 'versions: object-cache table and triggers installed and read back' -e 'versions: page-cache table and triggers installed and read back' "$T/load.out")" 4
check "the versions are back in place after a good load (object cache, then page cache)" "$(state_):$(pcstate_)" "True 15:True 21"
check "mysql ran once for the load, and the connection check once before it" "$(mysql_calls):$(wc -l < "$T/probe-calls" | tr -d ' ')" "1:1"
check "the connection check used --defaults-file and SELECT 1" "$(head -1 "$T/probe-argv" | grep -c '^--defaults-file='):$(grep -c '^SELECT 1$' "$T/probe-argv")" "1:1"

# the client stops after its DROP: the versions step never ran, and no versions row is left (remove ran first)
start_site; login; rm -f "$T/calls"; FAKE_RC=1 run_load; rc=$?
check "client stop: the load fails" "$rc" 1
check "client stop: both removes ran, no install ran" "$(grep -c 'op=remove' "$T/requests"):$(grep -c 'op=install' "$T/requests")" "2:0"
check "client stop: no versions table and no trigger is left, for either schema" "$(state_):$(pcstate_)" "False 0:False 0"
# rows differ after the client: same
start_site; echo counts-differ > "$T/requests.scenario"; login; run_load; rc=$?
check "ROWS DIFFER: the load fails, install never ran" "$rc:$(grep -c 'op=install' "$T/requests")" "1:0"
check "ROWS DIFFER: no versions table and no trigger is left, for either schema" "$(state_):$(pcstate_)" "False 0:False 0"
# Only the sample-store path can accept growth in the fixture's cron-written tables.
cp "$T/work/mysql.json" "$T/normal.json"; cp "$T/work/mysql.jsonl" "$T/normal.jsonl"
echo '{"rows":{"wp_a":1,"wp_options":1}}' > "$T/work/mysql.json"
echo '{"sql":"CREATE TABLE `wp_options` (`id` int)"}' >> "$T/work/mysql.jsonl"
start_site; echo fixture-cron-growth > "$T/requests.scenario"; login; run_load; rc=$?
check "ordinary import requires exact counts for options" "$rc" 1
start_site; echo fixture-cron-growth > "$T/requests.scenario"; login; SAMPLE_STORE_ALLOW_CRON_ROWS=1 run_load; rc=$?
check "sample store accepts extra cron rows and reinstalls versions" "$rc:$(grep -c 'op=install' "$T/requests")" "0:2"
for scenario in fixture-short fixture-other-growth fixture-missing; do
  start_site; echo "$scenario" > "$T/requests.scenario"; login; SAMPLE_STORE_ALLOW_CRON_ROWS=1 run_load; rc=$?
  check "sample store rejects $scenario" "$rc:$(grep -c 'op=install' "$T/requests")" "1:0"
done
mv "$T/normal.json" "$T/work/mysql.json"; mv "$T/normal.jsonl" "$T/work/mysql.jsonl"
# the remove is not read back as table false: nothing is dropped, the client never runs
start_site; echo remove-leaves-table > "$T/requests.scenario"; login; rm -f "$T/calls"; run_load; rc=$?
check "remove not read back: the load fails and mysql is NOT run (nothing dropped)" "$rc:$(mysql_calls)" "1:0"
check "remove not read back: says so" "$(grep -c 'VERSIONS REMOVE NOT READ BACK' "$T/load.out")" 1
# install answers versioned false, removed false, and the status reads table true, triggers 0 (ernst's stand-in)
start_site; echo install-unversioned > "$T/requests.scenario"; login; run_load; rc=$?
check "install versioned:false but a table is left: the load fails" "$rc" 1
check "install versioned:false but a table is left: says so" "$(grep -c 'A PART IS LEFT' "$T/load.out")" 1
# skyphusion-labs/pagefeather#5067: a table with no row and no trigger (the status says inert) is what a failed install leaves
start_site; echo install-inert > "$T/requests.scenario"; login; run_load; rc=$?
check "install versioned:false with the table alone (inert): the load passes and says so" "$rc:$(grep -c 'the table alone, no row and no triggers' "$T/load.out")" "0:1"
# install says versioned true but the status is not complete
start_site; echo status-incomplete > "$T/requests.scenario"; login; run_load; rc=$?
check "install versioned:true but status incomplete: the load fails" "$rc:$(grep -c 'READ-BACK INCOMPLETE' "$T/load.out")" "1:1"
# /_pcversions (skyphusion-labs/pagefeather#1736): the same four refusals, aimed at the page schema alone
start_site; echo pc-remove-leaves-table > "$T/requests.scenario"; login; rm -f "$T/calls"; run_load; rc=$?
check "pc remove not read back: the load fails and mysql is NOT run (nothing dropped)" "$rc:$(mysql_calls)" "1:0"
check "pc remove not read back: names /_pcversions" "$(grep -c 'VERSIONS REMOVE NOT READ BACK (/_pcversions' "$T/load.out")" 1
start_site; echo pc-remove-leaves-triggers > "$T/requests.scenario"; login; rm -f "$T/calls"; run_load; rc=$?
check "pc remove leaves triggers (table false): not read back, mysql did not load" "$rc:$(mysql_calls):$(grep -c 'VERSIONS REMOVE NOT READ BACK (/_pcversions' "$T/load.out")" "1:0:1"
start_site; echo pc-install-unversioned > "$T/requests.scenario"; login; run_load; rc=$?
check "pc install versioned:false but a table is left: the load fails and names /_pcversions" "$rc:$(grep -c 'A PART IS LEFT (/_pcversions' "$T/load.out")" "1:1"
start_site; echo pc-status-incomplete > "$T/requests.scenario"; login; run_load; rc=$?
check "pc install versioned:true but status incomplete: the load fails and names /_pcversions" "$rc:$(grep -c 'READ-BACK INCOMPLETE (/_pcversions' "$T/load.out")" "1:1"
stop_site

# --- #1795: the DDL runs under the site's sql_mode (a strict server refuses DEFAULT '0000-00-00 00:00:00', ERROR 1067) ---
# The mode comes from the ONE provider table (provider-caps.mjs); the test asks the same table, so it holds no mode literal.
PSMODE=$(node "$ROOT/deploy/provision/provider-caps-cli.mjs" mode-for planetscale | sed 's/^mode://')
run_ddl() { ( set -e; WORK=$T/work IMP=$IMP TO_PREFIX=wp_ PATH="$T/bin:$PATH"; . "$IMP/mysql.sh"; a_load_ddl ) >"$T/out" 2>&1; }
first() { head -1 "$1"; }
nreq() { wc -l < "$T/requests" | tr -d " "; }
unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE
check "the table gives PlanetScale a non-empty mode" "$([ -n "$PSMODE" ] && echo yes || echo no)" yes
login; export MYSQL_HOST=us-east.connect.psdb.cloud; rm -f "$T/calls" "$T/ddl-calls"; run_client; rc=$?
check "PlanetScale host: the client input STARTS with SET SESSION sql_mode=<the provider mode>" "$rc:$(first "$T/stdin")" "0:SET SESSION sql_mode='$PSMODE';"
check "PlanetScale host: the DROP, CREATE and INSERT follow the SET, unchanged" "$(sed -n 2,4p "$T/stdin" | grep -c -e '^DROP TABLE' -e '^CREATE TABLE' -e '^INSERT INTO')" 3
login; export MYSQL_HOST=us-east.connect.psdb.cloud; rm -f "$T/ddl-calls" "$T/ddl-stdin"; run_ddl; rc=$?
check "DDL dry run: starts with the same SET, then each CREATE under a scratch name, dropped at once" "$rc:$(first "$T/ddl-stdin"):$(grep -c '^CREATE TABLE .wp_impchk_1. ' "$T/ddl-stdin"):$(grep -c '^DROP TABLE .wp_impchk_1.;$' "$T/ddl-stdin")" "0:SET SESSION sql_mode='$PSMODE';:1:1"
check "DDL dry run: never names the site's own table (nothing of the site is touched)" "$(grep -c -e '`wp_a`' "$T/ddl-stdin")" 0
login; export HYPERDRIVE_PROVIDER=planetscale MYSQL_HOST=db.example.com; rm -f "$T/calls"; run_client; rc=$?
check "HYPERDRIVE_PROVIDER=planetscale on a non-PlanetScale host: refused (the table's host check), mysql not run" "$rc:$(mysql_calls)" "1:0"
login; export HYPERDRIVE_SQL_MODE=NO_ENGINE_SUBSTITUTION; rm -f "$T/calls"; run_client; rc=$?
check "the site's recorded HYPERDRIVE_SQL_MODE is the mode, with no provider known" "$rc:$(first "$T/stdin")" "0:SET SESSION sql_mode='NO_ENGINE_SUBSTITUTION';"
login; export HYPERDRIVE_PROVIDER=azure; rm -f "$T/calls"; run_client; rc=$?
check "HYPERDRIVE_PROVIDER=azure on a non-Azure host: refused (the table's host check, #2306), mysql not run" "$rc:$(mysql_calls)" "1:0"
login; export HYPERDRIVE_PROVIDER=azure MYSQL_HOST=pf-test.mysql.database.azure.com; rm -f "$T/calls" "$T/stdin"; run_client; rc=$?
check "a provider with no mode (azure) emits no SET" "$rc:$(grep -c -i '^SET ' "$T/stdin"):$(first "$T/stdin" | cut -c1-10)" "0:0:DROP TABLE"
login; rm -f "$T/calls" "$T/stdin"; run_client; rc=$?
check "no provider and no recorded mode (a MariaDB or MySQL 8 host): no SET, the load is as before" "$rc:$(grep -c -i '^SET ' "$T/stdin")" "0:0"
for bad in "NO_ZERO_DATE'; DROP TABLE x; --" "NOT_A_MODE" "NO_ENGINE_SUBSTITUTION, ERROR_FOR_DIVISION_BY_ZERO" "A,A" $'NO_ENGINE_SUBSTITUTION\nDROP TABLE x'; do
  login; export HYPERDRIVE_SQL_MODE=$bad; rm -f "$T/calls" "$T/ddl-calls"; run_client; rc=$?
  check "a bad mode is refused before the client runs: $(printf '%s' "$bad" | head -1 | cut -c1-30)" "$rc:$(mysql_calls):$(grep -c 'NOTHING was changed' "$T/out")" "1:0:1"
done
unset HYPERDRIVE_SQL_MODE HYPERDRIVE_PROVIDER
# The dry run comes BEFORE the drop: a DDL the server refuses leaves the site as it was (no unversion request, no load).
start_site; login; export MYSQL_HOST=us-east.connect.psdb.cloud; rm -f "$T/calls" "$T/ddl-calls" "$T/probe-calls"; FAKE_DDL_RC=1 run_load; rc=$?
check "DDL refused (stand-in for ERROR 1067): the load fails" "$rc" 1
check "DDL refused: ran once, the load statements never ran" "$(wc -l < "$T/ddl-calls" | tr -d ' '):$(mysql_calls)" "1:0"
check "DDL refused: NO request reached the site (versions not removed, nothing dropped)" "$(nreq)" 0
check "DDL refused: says nothing was dropped" "$(grep -c 'NOTHING was dropped or changed' "$T/load.out")" 1
check "DDL refused: the site is still versioned (table true, 15 triggers)" "$(state_)" "True 15"
# and a passing dry run goes before the unversion request, the load after
start_site; login; export MYSQL_HOST=us-east.connect.psdb.cloud; rm -f "$T/calls" "$T/ddl-calls"; run_load; rc=$?
check "DDL passes: the load runs once and the first load line is the SET" "$rc:$(mysql_calls):$(first "$T/stdin")" "0:1:SET SESSION sql_mode='$PSMODE';"
check "DDL passes: one dry run, before the first request to the site (the cron hold, #2594)" "$(wc -l < "$T/ddl-calls" | tr -d ' '):$(seq_ | cut -d, -f1)" "1:POST /_hold?ms=3600000"
stop_site

# --- R1 (ernst on #1537): the CA, and a connection check BEFORE anything is changed ---
nreq() { wc -l < "$T/requests" | tr -d ' '; }
probes() { if [ -e "$T/probe-calls" ]; then wc -l < "$T/probe-calls" | tr -d ' '; else echo 0; fi; }
# default mode (VERIFY_IDENTITY), no MYSQL_SSL_CA, and no system bundle found: refused, no request to the site, no mysql
start_site; login; unset MYSQL_SSL_CA; export MYSQL_CA_SEARCH="$T/none1:$T/none2"; rm -f "$T/calls" "$T/probe-calls"; run_load; rc=$?
check "VERIFY mode, no CA given or found: the load is refused" "$rc" 1
check "VERIFY mode, no CA: NO request reached the site (nothing unversioned)" "$(nreq)" 0
check "VERIFY mode, no CA: mysql never ran, not even the check" "$(mysql_calls):$(probes)" "0:0"
check "VERIFY mode, no CA: the message says what to set" "$(grep -c 'needs a CA file.*MYSQL_SSL_CA' "$T/load.out")" 1
# a system bundle found in the list is used, written as ssl-ca
start_site; login; unset MYSQL_SSL_CA; export MYSQL_CA_SEARCH="$T/none1:$T/sys.pem:$T/ca.pem"; rm -f "$T/calls" "$T/probe-calls"; run_load; rc=$?
check "VERIFY mode, no MYSQL_SSL_CA: the first system bundle found is used and the load passes" "$rc" 0
check "the default CA is the first FOUND in the list, written as ssl-ca" "$(grep -cFx "ssl-ca=\"$T/sys.pem\"" "$T/cfg-copy")" 1
unset MYSQL_CA_SEARCH
# MYSQL_SSL_CA that is not a readable file, or holds a line break: refused, nothing sent
for bad in "$T/missing.pem" "$T/ca.pem"$'\n'"ssl-mode=DISABLED"; do
  start_site; login; export MYSQL_SSL_CA=$bad; rm -f "$T/calls" "$T/probe-calls"; run_load; rc=$?
  check "a bad MYSQL_SSL_CA is refused before any request" "$rc:$(nreq):$(mysql_calls)" "1:0:0"
done
# REQUIRED needs no CA (it does not check the certificate): no ssl-ca line
login; unset MYSQL_SSL_CA; export MYSQL_CA_SEARCH="$T/none1"; MYSQL_SSL_MODE=REQUIRED run_client; rc=$?
check "REQUIRED with no CA: allowed, and no ssl-ca line is written" "$rc:$(grep -c '^ssl-ca' "$T/cfg-copy")" "0:0"
login; unset MYSQL_SSL_CA; MYSQL_SSL_MODE=VERIFY_CA run_client; rc=$?
check "VERIFY_CA with no CA is refused too" "$rc" 1
unset MYSQL_CA_SEARCH
# the connection check fails (the real client's ERROR 2026 or a wrong login): 0 requests, no load, says NOTHING was changed
start_site; login; rm -f "$T/calls" "$T/probe-calls"; FAKE_PROBE_RC=1 run_load; rc=$?
check "connection check fails: the load fails" "$rc" 1
check "connection check fails: 0 requests reached the site, so /_ocversions is untouched" "$(nreq)" 0
check "connection check fails: the load statements never ran" "$(mysql_calls):$(probes)" "0:1"
check "connection check fails: the site is still versioned (table true, 15 triggers)" "$(state_)" "True 15"
check "connection check fails: the message says nothing was changed, and does not claim a drop" "$(grep -c 'NOTHING was changed' "$T/load.out"):$(grep -c -e 'were dropped' -e 'EMPTY or PARTIAL' "$T/load.out")" "1:0"

# A probe that exits successfully must still return 1.
start_site; login; rm -f "$T/calls" "$T/probe-calls"; FAKE_PROBE_OUTPUT=2 run_load; rc=$?
check "a successful probe with the wrong answer refuses before any request" "$rc:$(nreq):$(mysql_calls):$(probes)" "1:0:0:1"
# the remove answers ok but a trigger is left (table false): not read back, the client never runs
start_site; echo remove-leaves-triggers > "$T/requests.scenario"; login; rm -f "$T/calls" "$T/probe-calls"; run_load; rc=$?
check "remove leaves triggers (table false): not read back, the load fails and mysql did not load" "$rc:$(mysql_calls):$(grep -c 'VERSIONS REMOVE NOT READ BACK' "$T/load.out")" "1:0:1"
stop_site
# MYSQL_STAGED_CNF from the environment is trusted only when this run made it
printf '[client]\n' > "$T/stale.cnf"; mkdir -p "$T/other/mysql-login.AAAAAA"; printf '[client]\n' > "$T/other/mysql-login.AAAAAA/client.cnf"
login; rm -f "$T/calls"; MYSQL_STAGED_CNF=$T/stale.cnf run_client; rc=$?
check "a stale MYSQL_STAGED_CNF (not a mysql-login.* dir): refused, mysql not run" "$rc:$(mysql_calls):$(grep -c 'not a file this run made' "$T/out")" "1:0:1"
login; rm -f "$T/calls"; MYSQL_STAGED_CNF=$T/other/mysql-login.AAAAAA/client.cnf run_client; rc=$?
check "a mysql-login.* file outside this run's WORK: refused, mysql not run" "$rc:$(mysql_calls):$(grep -c 'not under this run' "$T/out")" "1:0:1"

# --- deploy/import.sh run for real: the option dir is gone on EXIT (a failing first step; the EXIT trap, by running it) ---
cat > "$T/bin/fakessh" <<'FAKESSH'
#!/bin/bash
if [ -n "${MYSQL_STAGED_CNF:-}" ] && [ -f "$MYSQL_STAGED_CNF" ]; then echo "$MYSQL_STAGED_CNF" > "$FAKE_OUT/imp-cnf"; fi
env | grep -c '^MYSQL_PASSWORD=' > "$FAKE_OUT/imp-pwenv"
exit 1
FAKESSH
chmod +x "$T/bin/fakessh"; rm -f "$T/imp-cnf" "$T/imp-pwenv"
( login; export SSH=h SSH_WP=/x SSH_CMD="$T/bin/fakessh" SPIKE_TOKEN=t URL=http://127.0.0.1:9 WORK=$T/impwork VARIANT=a A_LOAD_VIA=mysql; "$ROOT/deploy/import.sh" ) >"$T/imp.out" 2>&1; rc=$?
impcnf=$(cat "$T/imp-cnf" 2>/dev/null)
check "import.sh run for real: the staged option file existed while the first step ran" "$([ -n "$impcnf" ] && echo yes || echo no)" yes
check "import.sh run for real: the step ended in failure" "$rc" 1
check "import.sh run for real: no MYSQL_PASSWORD reached the child" "$(cat "$T/imp-pwenv" 2>/dev/null)" 0
check "import.sh run for real: the option file is gone after the script ended (EXIT trap)" "$([ -n "$impcnf" ] && [ ! -e "$impcnf" ] && echo gone || echo "present:$impcnf")" gone
( login; export SSH=h SSH_WP=/x SSH_CMD="$T/bin/fakessh" SPIKE_TOKEN=t URL=http://127.0.0.1:9 WORK=$T/impwork2 VARIANT=a A_LOAD_VIA=mysql MYSQL_STAGED_CNF=$T/stale.cnf; "$ROOT/deploy/import.sh" ) >"$T/imp2.out" 2>&1; rc=$?
check "import.sh run for real: a stale MYSQL_STAGED_CNF stops it before the first step" "$rc:$(grep -c 'not a file this run made' "$T/imp2.out")" "1:1"

# --- a signal to the process group removes the option dir, also when a_load_client is run directly (no loader) ---
SIGPY=$T/sig.py
cat > "$SIGPY" <<'PYEND'
import os, signal, subprocess, sys, time
sig, T, IMP = getattr(signal, "SIG" + sys.argv[1]), sys.argv[2], sys.argv[3]
env = dict(os.environ, FAKE_HANG="1", WORK=T + "/work", IMP=IMP, PATH=T + "/bin:" + os.environ["PATH"])
p = subprocess.Popen(["bash", "-c", '. "$IMP/mysql.sh"; a_load_client'], env=env, start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
for _ in range(100):
    if os.path.exists(T + "/hanging"): break
    time.sleep(0.1)
else:
    print("never hung"); os.killpg(p.pid, signal.SIGKILL); sys.exit(2)
os.killpg(p.pid, sig); p.wait(timeout=10)
print("done")
PYEND
for sg in INT TERM HUP; do
  login; rm -f "$T/hanging" "$T/cfg-path"
  out=$(python3 -I "$SIGPY" "$sg" "$T" "$IMP")
  cfgp=$(cat "$T/cfg-path" 2>/dev/null)
  check "SIG$sg to the process group: the run ended" "$out" done
  check "SIG$sg: the option file is gone" "$([ -n "$cfgp" ] && [ ! -e "$cfgp" ] && echo gone || echo "present:$cfgp")" gone
  check "SIG$sg: no login or load dir is left in WORK" "$(ls -d "$T"/work/mysql-load.* 2>/dev/null | wc -l | tr -d ' ')" 0
done

( . "$IMP/mysql-login.sh"; login; unset MYSQL_SSL_CA
  MYSQL_CA_SEARCH=$T/$'bad\npath'; touch "$MYSQL_CA_SEARCH"
  mysql_login_check ) >"$T/ca-search.out" 2>&1; rc=$?
check "a line break in MYSQL_CA_SEARCH is refused before the option file is written" "$rc:$(grep -c 'MYSQL_CA_SEARCH holds a line break' "$T/ca-search.out")" "1:1"

# --- staging: the password leaves the environment, the staged file is used, PREFERRED is refused ---
( . "$IMP/mysql-login.sh"; login; mysql_login_stage "$T/work" || exit 9
  [ -z "${MYSQL_PASSWORD:-}" ] || exit 1
  [ -f "$MYSQL_STAGED_CNF" ] || exit 2
  [ "$(env | grep -c '^MYSQL_PASSWORD=')" = 0 ] || exit 3
  [ "$(grep -c 'pw-Z9' "$MYSQL_STAGED_CNF")" = 1 ] || exit 4
  rm -rf "$MYSQL_STAGE_DIR" ); rc=$?
check "staging: MYSQL_PASSWORD is unset in the shell and in every child, the file holds it" "$rc" 0
login; rm -f "$T/calls" "$T/cfg-path" "$T/staged-kept"
( . "$IMP/mysql-login.sh"; mysql_login_stage "$T/work" && WORK=$T/work IMP=$IMP PATH="$T/bin:$PATH" && . "$IMP/mysql.sh" && a_load_client; r=$?; [ -f "$MYSQL_STAGED_CNF" ] && echo kept > "$T/staged-kept"; rm -rf "$MYSQL_STAGE_DIR"; exit $r ) >"$T/out" 2>&1; rc=$?
check "a staged login: the client runs with the staged file and the password is not in the output" "$rc:$(mysql_calls):$(grep -c 'pw-Z9' "$T/out")" "0:1:0"
check "a staged login: the caller's file is still there after the client (the caller owns it)" "$(cat "$T/staged-kept" 2>/dev/null)" kept
staged_symlink_check() (
  . "$1"
  login
  WORK="$T/work"
  mysql_login_stage "$WORK" || exit 2
  trap 'rm -rf "$MYSQL_STAGE_DIR"' EXIT
  mv "$MYSQL_STAGED_CNF" "$MYSQL_STAGED_CNF.real"
  ln -s "$MYSQL_STAGED_CNF.real" "$MYSQL_STAGED_CNF"
  mysql_login_check
)
staged_symlink_check "$IMP/mysql-login.sh" > "$T/out" 2>&1; rc=$?
check "a symlink at the staged option file is refused" "$rc:$(grep -c 'gone or not ours' "$T/out")" "1:1"
sed 's/\[ ! -L "\$MYSQL_STAGED_CNF" \]/true/' "$IMP/mysql-login.sh" > "$T/mysql-login-mutant.sh"
staged_symlink_check "$T/mysql-login-mutant.sh" > "$T/out" 2>&1; rc=$?
check "mutant without the symlink check accepts the file" "$rc" 0
(
  . "$IMP/mysql-login.sh"
  login
  MYSQL_STAGED_CNF="$T/untrusted.cnf"
  mysql_login_stage "$T/work" || exit 2
  trap 'rm -rf "$MYSQL_STAGE_DIR"' EXIT
  [ "$MYSQL_STAGED_CNF" != "$T/untrusted.cnf" ] && [ -f "$MYSQL_STAGED_CNF" ]
); rc=$?
check "staging ignores a caller-supplied MYSQL_STAGED_CNF" "$rc" 0
login; MYSQL_SSL_MODE=PREFERRED run_client; rc=$?
check "MYSQL_SSL_MODE=PREFERRED is refused" "$rc:$(grep -c 'PREFERRED' "$T/out")" "1:1"
login; MYSQL_SSL_MODE=REQUIRED run_client; rc=$?
check "MYSQL_SSL_MODE=REQUIRED is still allowed (named by the operator)" "$rc" 0
imp=$(grep -n 'mysql_login_stage' "$ROOT/deploy/import.sh" | head -1 | cut -d: -f1); prep=$(grep -n '^  a_prepare' "$ROOT/deploy/import.sh" | head -1 | cut -d: -f1)
check "import.sh stages the login, with INT, TERM and HUP traps, before a_prepare" "$([ -n "$imp" ] && [ "$imp" -lt "$prep" ] && echo before):$(grep -c "trap 'exit 143' TERM" "$ROOT/deploy/import.sh")" "before:1"

# --- the loader: the login is checked, and A_LOAD_VIA set, before the import is called ---
L=$FX/load-sample-store.sh
chk=$(grep -n '^  mysql_login_stage' "$L" | head -1 | cut -d: -f1); kl=$(grep -n '^ *KIND=' "$L" | head -1 | cut -d: -f1); upw=$(grep -n 'unset MYSQL_PASSWORD' "$L" | head -1 | cut -d: -f1); exp=$(grep -n 'export A_LOAD_VIA=mysql' "$L" | head -1 | cut -d: -f1); imp=$(grep -n 'deploy/wfp/site" import' "$L" | head -1 | cut -d: -f1)
check "loader: the login is staged only AFTER the kind is known (KIND=), and the password left the environment BEFORE it" "$([ -n "$chk" ] && [ -n "$kl" ] && [ -n "$upw" ] && [ "$upw" -lt "$kl" ] && [ "$kl" -lt "$chk" ] && echo ordered || echo not)" ordered
check "loader: login check, then A_LOAD_VIA, then the site import" "$([ -n "$chk" ] && [ -n "$exp" ] && [ -n "$imp" ] && [ "$chk" -lt "$exp" ] && [ "$exp" -lt "$imp" ] && echo ordered || echo not)" ordered
check "loader: the kind a branch is keyed on KIND = a" "$(sed -n "$((chk-6)),${chk}p" "$L" | grep -c 'if \[ "\$KIND" = a \]')" 1
check "loader: no password on a command line (no -p, no --password)" "$(grep -c -e '--password' -e 'mysql -p' "$L")" 0
check "mysql.sh: mysql runs with --defaults-file; --defaults-extra-file is only named in a comment" "$(grep -c -e '^    mysql --defaults-file=' "$IMP/mysql.sh"):$(grep -v '^ *#' "$IMP/mysql.sh" | grep -c 'defaults-extra-file')" "1:0"
check "mysql.sh: no login value on the mysql line" "$(grep -E '^\s*mysql ' "$IMP/mysql.sh" | grep -c -e 'MYSQL_PASSWORD' -e 'MYSQL_USER' -e '--password' -e ' -p')" 0

echo "sample-store-mysql-client-test: $fails failing"
exit $((fails > 0))

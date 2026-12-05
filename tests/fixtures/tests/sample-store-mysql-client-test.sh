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
for a in "$@"; do case "$a" in --defaults-extra-file=*) cfg=${a#--defaults-extra-file=} ;; esac; done
if [ -n "$cfg" ] && [ -f "$cfg" ]; then
  python3 -c 'import os,sys,stat; print(oct(stat.S_IMODE(os.stat(sys.argv[1]).st_mode)), oct(stat.S_IMODE(os.stat(os.path.dirname(sys.argv[1])).st_mode)))' "$cfg" > "$FAKE_OUT/modes"
  cp "$cfg" "$FAKE_OUT/cfg-copy"; echo "$cfg" > "$FAKE_OUT/cfg-path"
fi
cat > "$FAKE_OUT/stdin"
echo called >> "$FAKE_OUT/calls"
exit "${FAKE_RC:-0}"
FAKE
chmod +x "$T/bin/mysql"
export FAKE_OUT=$T
printf '%s\n' '{"sql": "DROP TABLE IF EXISTS `wp_a`"}' '{"sql": "CREATE TABLE `wp_a` (`id` int)"}' '{"sql": "INSERT INTO `wp_a` VALUES (1)"}' > "$T/work/mysql.jsonl"
echo '{"rows": {"wp_a": 1}}' > "$T/work/mysql.json"

IMP=$ROOT/deploy/import
login() { export MYSQL_HOST=db.example.com MYSQL_USER=admin-user MYSQL_PASSWORD="$SECRET" MYSQL_DATABASE=pfa_test; }
# --- the client step alone ---
run_client() { ( set -e; WORK=$T/work IMP=$IMP PATH="$T/bin:$PATH"; . "$IMP/mysql.sh"; a_load_client ) >"$T/out" 2>&1; }
login; rm -f "$T/calls"
run_client; rc=$?
check "client load succeeds with a fake mysql" "$rc" 0
check "mysql was called once" "$(wc -l < "$T/calls" | tr -d ' ')" 1
check "the password is on no argv" "$(grep -cF -e 'pw-Z9' -e 'secret' "$T/argv")" 0
check "the user is on no argv" "$(grep -c 'admin-user' "$T/argv")" 0
check "argv names the option file first" "$(head -1 "$T/argv" | grep -c '^--defaults-extra-file=')" 1
check "the option file was mode 600 in a mode-700 dir while mysql ran" "$(cat "$T/modes")" "0o600 0o700"
check "the option file holds the escaped password" "$(grep -c '^password="pw-Z9\\"q\\\\x#secret"$' "$T/cfg-copy")" 1
check "the option file is gone after the run" "$([ -e "$(cat "$T/cfg-path")" ] && echo present || echo gone)" gone
check "no login dir is left in WORK" "$(ls -d "$T"/work/mysql-login.* 2>/dev/null | wc -l | tr -d ' ')" 0
check "the statements reach mysql on stdin, each ended by a semicolon" "$(grep -c ';$' "$T/stdin")" 3
check "stdin holds the DROP, CREATE and INSERT" "$(grep -c -e '^DROP TABLE' -e '^CREATE TABLE' -e '^INSERT INTO' "$T/stdin")" 3
check "the password is not in the output" "$(grep -c 'pw-Z9' "$T/out")" 0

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

# --- a_load with a stand-in site: the kind a path sends /_sqlimport only read-only steps and the versions reinstall ---
python3 -I "$HERE/fake-site.py" "$T/requests" > "$T/port" & SRV=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$T/port" ] && break; sleep 0.3; done
PORT=$(cat "$T/port")
login; : > "$T/requests"
( set -e; WORK=$T/work IMP=$IMP URL="http://127.0.0.1:$PORT"; export SPIKE_TOKEN=tok A_LOAD_VIA=mysql PATH="$T/bin:$PATH"; . "$IMP/mysql.sh"; a_load ) >"$T/load.out" 2>&1; rc=$?
check "a_load via mysql passes against the stand-in site" "$rc" 0
check "the site saw a counts read, a versions install and a status read" "$(cut -d' ' -f1,2 "$T/requests" | tr '\n' ',')" "GET /_sqlimport?counts=1,POST /_ocversions?op=install,GET /_ocversions?op=status,"
check "no request carried replace=1 or a load part" "$(grep -c -e 'replace=1' -e 'preflight' "$T/requests")" 0
check "every request carried the token" "$(grep -c 'token=yes' "$T/requests")" 3
check "the load output says the versions were reinstalled" "$(grep -c 'versions: table and triggers installed and read back' "$T/load.out")" 1

# --- the loader: the login is checked, and A_LOAD_VIA set, before the import is called ---
L=$FX/load-sample-store.sh
chk=$(grep -n 'mysql_login_check' "$L" | head -1 | cut -d: -f1); exp=$(grep -n 'export A_LOAD_VIA=mysql' "$L" | head -1 | cut -d: -f1); imp=$(grep -n 'deploy/wfp/site" import' "$L" | head -1 | cut -d: -f1)
check "loader: login check, then A_LOAD_VIA, then the site import" "$([ -n "$chk" ] && [ -n "$exp" ] && [ -n "$imp" ] && [ "$chk" -lt "$exp" ] && [ "$exp" -lt "$imp" ] && echo ordered || echo not)" ordered
check "loader: the kind a branch is keyed on KIND = a" "$(sed -n "$((chk-4)),${chk}p" "$L" | grep -c 'if \[ "\$KIND" = a \]')" 1
check "loader: no password on a command line (no -p, no --password)" "$(grep -c -e '--password' -e 'mysql -p' "$L")" 0
check "mysql.sh: mysql runs with the option file and no -p/--password/--user" "$(grep -c -e '--defaults-extra-file=' "$IMP/mysql.sh")" 1
check "mysql.sh: no login value on the mysql line" "$(grep -E '^\s*mysql ' "$IMP/mysql.sh" | grep -c -e 'MYSQL_PASSWORD' -e 'MYSQL_USER' -e '--password' -e ' -p')" 0

echo "sample-store-mysql-client-test: $fails failing"
exit $((fails > 0))

#!/bin/bash
# az1212 #2305: `deploy/wfp/site remove` and the Azure database + user deploy/azure-mysql/site_db.py made (deploy/wfp/az-db.sh).
# Offline: fake-account.py (Hyperdrive configs), a stand-in terraform, a stateful fake `mysql` client (deploy/azure-mysql/tests/fake-mysql.py)
# and a COPY of the deploy tree with stand-ins for site.sh and az_record.py. The real deploy/wfp/site, az-db.sh and site_db.py run.
#   aza  record, config agrees, the server agrees, DELETE_DATABASE=name: dropped, read back 0 and 0, record marked
#   azb  no record, Azure host: kept, the hand command, the remove goes on
#   azc  another config uses the same host and database (azc2: the same user): REFUSED, kept
#   azd  no terminal and no DELETE_DATABASE: kept        aze  DELETE_DATABASE=wrong: kept        azf  the terminal path; stdin never counts
#   azg  F10, M5: the record names another database than the live Hyperdrive config: REFUSED, nothing dropped (also host, user)
#   azh  F10: the config host has a longer suffix, or the record host is not an Azure host: refused
#   azi  F10, the grants half: the server shows a second database (or GRANT OPTION) for the user: kept
#   azk  no admin login: kept         azl  the database is not on the server (no positive control): exit 1, remove stopped
#   azm  the drop does not take: exit 1         azn  a client error: exit 1         azo  WFP_NO_DB_DELETE=1: never drops
#   azp  the record says it was dropped         azr  made_by is not onboard         azs  an invalid record: kept
#   the admin login reaches site_db.py only; terraform and site.sh never see it
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
export HOME="$T/home"; mkdir -p "$HOME" # the site lock is written under HOME (#5089): two test runs must not share it
mkdir -p "$T/root" "$T/ws" "$T/bin" "$T/rec" "$T/srv"
cp -R "$HERE/../.." "$T/root/deploy"
mkdir -p "$T/root/azure-mysql"; cp -R "$HERE/../../azure-mysql/." "$T/root/azure-mysql/"
W=$T/root/deploy/wfp
SITE=$W/site
export T
# the copy sits at <root>/deploy; az-db.sh reaches site_db.py as $WFP/../azure-mysql: put a copy there
mkdir -p "$T/root/deploy/azure-mysql"; cp -R "$HERE/../../azure-mysql/." "$T/root/deploy/azure-mysql/"
cat > "$W/site.sh" <<'SH'
#!/bin/bash
echo "$* stop=${DOWN_STOP_BEFORE_HD:-0} adminenv=$(env | grep -c '^AZ_MYSQL_ADMIN')" >> "$STUB_LOG"
if [ "${DOWN_STOP_BEFORE_HD:-0}" != 1 ]; then
  rm -f "$T/ws/$2"
  python3 -I - "$STATE" "$2" <<'PY'
import json, sys
s = json.load(open(sys.argv[1])); s["sites"][sys.argv[2]] = {}
json.dump(s, open(sys.argv[1], "w"))
PY
fi
exit 0
SH
chmod +x "$W/site.sh"
# the Azure record: files $T/rec/<site>.json (absent = none); the PlanetScale record: never there
cat > "$W/az_record.py" <<'PY'
import os, shutil, sys
b = sys.argv[2]; site = b[len("wp-wfp-"):-len("-media")]; f = os.path.join(os.environ["T"], "rec", site + ".json")
if sys.argv[1] == "get":
    if os.path.exists(f + ".unreadable"): sys.exit(1)
    if not os.path.exists(f): sys.exit(3)
    shutil.copy(f, sys.argv[3]); sys.exit(0)
if sys.argv[1] == "mark-deleted":
    open(os.path.join(os.environ["T"], "marked.log"), "a").write(site + "\n"); sys.exit(0)
sys.exit(2)
PY
cat > "$W/ps_record.py" <<'PY'
import sys
sys.exit(3 if sys.argv[1] == "get" else 2)
PY
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
echo "tf adminenv=$(env | grep -c '^AZ_MYSQL_ADMIN')" >> "$T/tf.log"
case "$*" in
  init*) exit 0 ;;
  "output -raw kv_namespace_id") printf kv1 ;;
  "output -json") echo '{"kv_namespace_id":{"value":"kv1"}}' ;;
  "workspace list") printf '* default\n'; for f in "$T"/ws/*; do [ -e "$f" ] && printf '  %s\n' "$(basename "$f")"; done; exit 0 ;;
  "workspace select default") rm -f "$T/sel"; exit 0 ;;
  "workspace select "*) n=${3}; [ -e "$T/ws/$n" ] || exit 1; echo "$n" > "$T/sel"; exit 0 ;;
  "output -raw hostname") echo 'Error: Output "hostname" not found' >&2; exit 1 ;;
  "output -raw hyperdrive_id") cat "$T/ws/$(cat "$T/sel")" ;;
  "output -raw data_hold") echo 'Error: Output "data_hold" not found' >&2; exit 1 ;;
  "state list") echo 'cloudflare_workers_kv_namespace.oc[0]' ;;
  *) echo "stand-in terraform: $* is not expected" >&2; exit 9 ;;
esac
SH
chmod +x "$T/bin/terraform"
# the fake mysql client, one wrapper; each server is a state directory; AZSRV selects it (a test seam of the fake only)
cat > "$T/bin/mysql" <<SH
#!/bin/sh
FAKE_MYSQL_STATE=\$T/srv exec $(command -v python3) -I $HERE/../../azure-mysql/tests/fake-mysql.py "\$@"
SH
chmod +x "$T/bin/mysql"
export STATE=$T/state.json STUB_LOG=$T/stub.log
HOST=pf-mysql-test.mysql.database.azure.com
FULL='SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES'
mkhd() { printf '%032x' "$1"; }
cat > "$STATE" <<JSON
{"sites": {}, "ns_list_shape": "top"}
JSON
addsite() { # addsite <name> <hd number> <host> <database> <user>
  local n=$1 id; id=$(mkhd "$2"); echo "$id" > "$T/ws/$n"
  python3 -I - "$STATE" "$n" "$id" "$3" "$4" "$5" <<'PY'
import json, sys
st, n, i, host, db, user = sys.argv[1:7]
s = json.load(open(st))
s["sites"][n] = {"hyperdrive": i, "ockv": "oc" + i[-4:], "entry": json.dumps({"script": "site-" + n}), "bucket": [], "hd_origin": {"host": host, "database": db, "user": user}}
json.dump(s, open(st, "w"))
PY
}
addrec() { printf '{"v":1,"host":"%s","database":"%s","user":"%s","made_by":"%s"%s}\n' "$2" "$3" "$4" "${5:-onboard}" "${6:-}" > "$T/rec/$1.json"; }
# addsrv <db> <user> [extra grant line...]: the server has the database and the per-site user with the door's grants
addsrv() {
  python3 -I - "$T/srv/server.json" "$1" "$2" "$FULL" "${@:3}" <<'PY'
import json, os, sys
f, db, user, full, extra = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5:]
S = json.load(open(f)) if os.path.exists(f) else {"dbs": ["information_schema", "mysql", "sys", "performance_schema"], "users": {}}
S["dbs"].append(db)
S["users"][user] = {"grants": ["GRANT %s ON `%s`.* TO `%s`@`%%`" % (full, db, user)] + extra, "ssl": True}
json.dump(S, open(f, "w"))
PY
}
srvhas() { python3 -I -c 'import json,sys; S=json.load(open(sys.argv[1])); print(("db" if sys.argv[2] in S["dbs"] else "nodb") + "/" + ("user" if sys.argv[3] in S["users"] else "nouser"))' "$T/srv/server.json" "$1" "$2"; }
python3 -I "$HERE/fake-account.py" "$T/port" "$STATE" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
export PATH="$T/bin:$PATH" PF_MYSQL_BIN="$T/bin/mysql" WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN=test NAMESPACE=wp-wfp ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export GONE_WAIT_S=1 GONE_POLL_S=1
export AZ_MYSQL_ADMIN_USER=pfadmin AZ_MYSQL_ADMIN_PASSWORD=AdminSecretPw0123456789abcdefghijkl
unset CLOUDFLARE_ACCOUNT_ID WFP_STATE DELETE_DATABASE WFP_NO_DB_DELETE WFP_CONFIRM_TTY
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
# runcase <label> <site> <want rc> <dropped yes|no> <must match> <must NOT match> <env assignments...>
runcase() {
  local label=$1 s=$2 wantrc=$3 wantdel=$4 yes=$5 no=$6 rc out del full; shift 6
  rm -f "$T/srv/sql.log" "$T/srv/calls.log" "$STUB_LOG" "$T/marked.log"
  out=$(env "$@" "$SITE" remove "$s" </dev/null 2>&1); rc=$?
  del=no; grep -q 'DROP DATABASE' "$T/srv/sql.log" 2>/dev/null && del=yes
  full=no; grep -q "^down $s stop=0" "$STUB_LOG" 2>/dev/null && full=yes
  local ok=1
  [ "$rc" = "$wantrc" ] && [ "$del" = "$wantdel" ] || ok=0
  [ -z "$yes" ] || printf '%s' "$out" | grep -q -- "$yes" || ok=0
  [ -z "$no" ] || ! printf '%s' "$out" | grep -q -- "$no" || ok=0
  if [ $ok = 1 ]; then echo "PASS $label: exit $rc, dropped $del, full down $full"; else echo "FAIL $label: exit $rc (want $wantrc), dropped $del (want $wantdel); match [$yes] not [$no]"; fi
  [ $ok = 1 ] || fails=$((fails + 1))
  printf '%s\n' "$out" | sed 's/^/   /'
}
# aza: the happy path, the order, the admin login
addsite aza 1 "$HOST" dba ua1aa; addrec aza "$HOST" dba ua1aa; addsrv dba ua1aa
runcase "aza dropped by DELETE_DATABASE=name" aza 0 yes "were made by deploy/azure-mysql for this site" "" DELETE_DATABASE=dba
check "  the drop is DROP USER then DROP DATABASE, with no IF EXISTS" "$(grep -c '^DROP USER' "$T/srv/sql.log")$(grep -c '^DROP DATABASE `dba`$' "$T/srv/sql.log")$(grep -c 'IF EXISTS' "$T/srv/sql.log")" "110"
check "  the server no longer has the database or the user" "$(srvhas dba ua1aa)" "nodb/nouser"
check "  order: down (stop before the Hyperdrive config), then the drop, then the full down" "$(grep -c '^down aza stop=1' "$STUB_LOG")$(grep -c '^down aza stop=0' "$STUB_LOG")" "11"
check "  the admin login reached the mysql client (MYSQL_PWD) and never argv" "$(grep -c 'pwd=SET' "$T/srv/calls.log")/$(grep -c 'AdminSecret' "$T/srv/calls.log")" "$(wc -l < "$T/srv/calls.log" | tr -d ' ')/0"
check "  site.sh and terraform never saw the admin login" "$(grep -c 'adminenv=0' "$STUB_LOG")/$(grep -c 'adminenv=0' "$T/tf.log")/$(grep -vc 'adminenv=0' "$STUB_LOG")/$(grep -vc 'adminenv=0' "$T/tf.log")" "2/$(wc -l < "$T/tf.log" | tr -d ' ')/0/0"
check "  the record was marked dropped" "$(cat "$T/marked.log")" "aza"
rm -f "$T/srv/server.json"
# azb: no Azure record, an Azure host: no drop, the hand command
addsite azb 2 "$HOST" dbb ub1aa; addsrv dbb ub1aa
runcase "azb no record, Azure host: kept, the hand command, the remove goes on" azb 0 no "has no record here; it was NOT dropped" "" DELETE_DATABASE=dbb
check "  the full down still ran" "$(grep -c '^down azb stop=0' "$STUB_LOG")" 1
rm -f "$T/srv/server.json"
# azc: another config uses the same host and database; azc2 the same user
addsite azc 3 "$HOST" dbc uc1aa; addrec azc "$HOST" dbc uc1aa; addsrv dbc uc1aa
addsite azcx 4 "$HOST" dbc uother
runcase "azc another config uses the same host and database: REFUSED, kept" azc 0 no "is also used by Hyperdrive config" "" DELETE_DATABASE=dbc
rm -f "$T/srv/server.json"
addsite azc2 5 "$HOST" dbc2 uc2aa; addrec azc2 "$HOST" dbc2 uc2aa; addsrv dbc2 uc2aa
addsite azc2x 6 "$HOST" otherdb uc2aa
runcase "azc2 another config uses the same host and user: REFUSED, kept" azc2 0 no "is also used by Hyperdrive config" "" DELETE_DATABASE=dbc2
rm -f "$T/srv/server.json"
# azd, aze, azf: the confirmation
addsite azd 7 "$HOST" dbd ud1aa; addrec azd "$HOST" dbd ud1aa; addsrv dbd ud1aa
runcase "azd no terminal and no DELETE_DATABASE: kept, the exact hand command with the recorded names, and the warning that a second remove cannot drop it (#2367)" azd 0 no "site_db.py drop --database dbd --user ud1aa.*" "" WFP_CONFIRM_TTY=/nonexistent/tty
rm -f "$T/srv/server.json"
addsite aze 8 "$HOST" dbe ue1aa; addrec aze "$HOST" dbe ue1aa; addsrv dbe ue1aa
runcase "aze DELETE_DATABASE=wrong: kept, and the warning that a second remove finds no site (#2367)" aze 0 no "a second site remove finds no site" "" DELETE_DATABASE=wrong
rm -f "$T/srv/server.json"
addsite azf 9 "$HOST" dbf uf1aa; addrec azf "$HOST" dbf uf1aa; addsrv dbf uf1aa
echo dbf > "$T/tty-ok"; echo nope > "$T/tty-bad"
runcase "azf the name typed on the terminal: dropped" azf 0 yes "dropped database dbf and user uf1aa" "" WFP_CONFIRM_TTY="$T/tty-ok"
rm -f "$T/srv/server.json"
addsite azf2 10 "$HOST" dbf2 uf2aa; addrec azf2 "$HOST" dbf2 uf2aa; addsrv dbf2 uf2aa
runcase "azf2 a wrong name on the terminal: kept" azf2 0 no "the name did not match" "" WFP_CONFIRM_TTY="$T/tty-bad"
rm -f "$T/srv/server.json"
addsite azf3 27 "$HOST" dbf3 uf3aa; addrec azf3 "$HOST" dbf3 uf3aa; addsrv dbf3 uf3aa
out=$(printf 'dbf3\nyes\n' | WFP_CONFIRM_TTY=/nonexistent/tty "$SITE" remove azf3 2>&1); rc=$?
check "azf3 the name on stdin never confirms: kept" "$rc:$(srvhas dbf3 uf3aa)" "0:db/user"
rm -f "$T/srv/server.json"
# azg: F10 and M5: the record names ANOTHER database than the live Hyperdrive config (the site wrote the record)
addsite azg 11 "$HOST" dbga ug1aa; addrec azg "$HOST" dbgb ug1aa; addsrv dbga ug1aa; addsrv dbgb ug9aa
runcase "azg (M5) the record names dbgb, the config names dbga: REFUSED, nothing dropped" azg 0 no "uses a different database than the record" "" DELETE_DATABASE=dbgb
check "  both databases and both users are still on the server" "$(srvhas dbga ug1aa)$(srvhas dbgb ug9aa)" "db/userdb/user"
rm -f "$T/srv/server.json"
addsite azg2 12 "$HOST" dbg2 ug21a; addrec azg2 "$HOST" dbg2 ug22a; addsrv dbg2 ug22a
runcase "azg2 the record names another user than the config: REFUSED" azg2 0 no "uses a different user than the record" "" DELETE_DATABASE=dbg2
rm -f "$T/srv/server.json"
addsite azg3 13 "other-server.mysql.database.azure.com" dbg3 ug31a; addrec azg3 "$HOST" dbg3 ug31a; addsrv dbg3 ug31a
runcase "azg3 the record names another host than the config: REFUSED" azg3 0 no "uses a different host than the record" "" DELETE_DATABASE=dbg3
rm -f "$T/srv/server.json"
# azh: the exact suffix
addsite azh 14 "$HOST.example.com" dbh uh1aa; addrec azh "$HOST" dbh uh1aa; addsrv dbh uh1aa
runcase "azh the config host is $HOST.example.com (a longer suffix): REFUSED" azh 0 no "not an Azure MySQL host" "" DELETE_DATABASE=dbh
rm -f "$T/srv/server.json"
addsite azh2 15 "evil.example.com" dbh2 uh2aa; addrec azh2 "evil.example.com" dbh2 uh2aa; addsrv dbh2 uh2aa
runcase "azh2 the record host is not an Azure host: the record is not valid, kept" azh2 0 no "record is not valid" "" DELETE_DATABASE=dbh2
rm -f "$T/srv/server.json"
# azi: F10 the grants half
addsite azi 16 "$HOST" dbi ui1aa; addrec azi "$HOST" dbi ui1aa; addsrv dbi ui1aa "GRANT SELECT ON \`dbiother\`.* TO \`ui1aa\`@\`%\`"
runcase "azi the user also has rights on a second database: kept, nothing dropped" azi 0 no "both are kept" "" DELETE_DATABASE=dbi
rm -f "$T/srv/server.json"
addsite azi3 28 "$HOST" dbi3 ui3aa; addrec azi3 "$HOST" dbi3 ui3aa; addsrv dbi3 ui3aa "GRANT SELECT ON \`dbiother\`.* TO \`ui3aa\`@\`%\`"
check "azi3 the refusal names the second database" "$(env DELETE_DATABASE=dbi3 "$SITE" remove azi3 2>&1 </dev/null | grep -c 'dbiother')" 1
rm -f "$T/srv/server.json"
addsite azi2 17 "$HOST" dbi2 ui2aa; addrec azi2 "$HOST" dbi2 ui2aa; addsrv dbi2 ui2aa "GRANT USAGE ON *.* TO \`ui2aa\`@\`%\` WITH GRANT OPTION"
runcase "azi2 the user has GRANT OPTION: kept" azi2 0 no "both are kept" "" DELETE_DATABASE=dbi2
rm -f "$T/srv/server.json"
# azk: no admin login
addsite azk 18 "$HOST" dbk uk1aa; addrec azk "$HOST" dbk uk1aa; addsrv dbk uk1aa
runcase "azk no admin login: kept, the remove goes on" azk 0 no "AZ_MYSQL_ADMIN_USER and AZ_MYSQL_ADMIN_PASSWORD are not set" "" DELETE_DATABASE=dbk AZ_MYSQL_ADMIN_USER= AZ_MYSQL_ADMIN_PASSWORD=
rm -f "$T/srv/server.json"
# azl: the database is not on the server (no positive control)
addsite azl 19 "$HOST" dbl ul1aa; addrec azl "$HOST" dbl ul1aa
runcase "azl the database is not on the server: could not check, exit 1, remove stopped" azl 1 no "could not check the Azure database before the drop" "" DELETE_DATABASE=dbl
check "  the full down did NOT run (a rerun asks again)" "$(grep -c '^down azl stop=0' "$STUB_LOG")" 0
# azm: the drop does not take
addsite azm 20 "$HOST" dbm um1aa; addrec azm "$HOST" dbm um1aa; addsrv dbm um1aa
runcase "azm the drop does not take (the DROP was sent, the read back says it is still there): exit 1, LEFT BEHIND" azm 1 yes "LEFT BEHIND" "" DELETE_DATABASE=dbm FAKE_DROP_STICKS=1
rm -f "$T/srv/server.json"
# azn: a client error at the proof
addsite azn 21 "$HOST" dbn un1aa; addrec azn "$HOST" dbn un1aa; addsrv dbn un1aa
runcase "azn the client fails at SHOW GRANTS: could not check, exit 1" azn 1 no "could not check the Azure database before the drop" "" DELETE_DATABASE=dbn FAKE_FAIL_ON="SHOW GRANTS"
rm -f "$T/srv/server.json"
# azo: the exit 42 path
addsite azo 22 "$HOST" dbo uo1aa; addrec azo "$HOST" dbo uo1aa; addsrv dbo uo1aa
runcase "azo WFP_NO_DB_DELETE=1 (the add refused the user): never drops" azo 0 no "no database is dropped on this path" "" WFP_NO_DB_DELETE=1 DELETE_DATABASE=dbo
rm -f "$T/srv/server.json"
# azp, azr, azs: the record
addsite azp 23 "$HOST" dbp up1aa; addrec azp "$HOST" dbp up1aa onboard ',"deleted":true'; addsrv dbp up1aa
runcase "azp the record says it was dropped: nothing to do" azp 0 no "dropped by an earlier remove" "" DELETE_DATABASE=dbp
rm -f "$T/srv/server.json"
addsite azr 24 "$HOST" dbr ur1aa; addrec azr "$HOST" dbr ur1aa me; addsrv dbr ur1aa
runcase "azr made_by is not onboard: kept" azr 0 no "does not say onboard made" "" DELETE_DATABASE=dbr
rm -f "$T/srv/server.json"
addsite azs 25 "$HOST" dbs us1aa; printf '{"host":"%s","database":"DB_S;x","user":"us1aa","made_by":"onboard"}\n' "$HOST" > "$T/rec/azs.json"; addsrv dbs us1aa
runcase "azs an invalid record (a database name with a semicolon): kept" azs 0 no "record is not valid" "" DELETE_DATABASE=dbs
rm -f "$T/srv/server.json"
touch "$T/rec/azu.json.unreadable"; addsite azu 26 "$HOST" dbu uu1aa
runcase "azu the record cannot be read: stopped, exit 1" azu 1 no "Azure record cannot be read" "" DELETE_DATABASE=dbu
# wiring
check "site takes the admin login out of the environment at its top" "$(grep -c '^unset AZ_MYSQL_ADMIN_USER AZ_MYSQL_ADMIN_PASSWORD' "$HERE/../site")" 1
check "site.sh, down.sh and isolation.sh never name site_db or the admin login" "$(grep -lE 'site_db|az_remove_database|AZ_MYSQL_ADMIN' "$HERE/../site.sh" "$HERE/../down.sh" "$HERE/../isolation.sh" 2>/dev/null | wc -l | tr -d ' ')" 0
check "the remove asks the Azure door first and falls through to PlanetScale on 7" "$(grep -c 'if \[ "\$rc" = 7 \]; then rc=0; ps_remove_database' "$HERE/../site")" 1
check "az-db.sh never uses IF EXISTS and never reads stdin for the confirmation" "$(grep -v '^ *#' "$HERE/../az-db.sh" | grep -c 'IF EXISTS')/$(grep -c 'read -r ans < "\$tty"' "$HERE/../az-db.sh")" "0/1"
echo "$fails failing case(s)"
exit $fails

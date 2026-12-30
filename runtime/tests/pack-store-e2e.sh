#!/bin/bash
# pagefeather#3176, TM-MP1219 N7 on real local workerd: the SQL door (/_dbimport, the raw statements of a snapshot restore) cannot
# read or change the pack store. Needs a remote-pack build (DEV_ENV=dosql-local ./build.sh, ./opcache.sh, ./file-trace.sh,
# opcache-remote.py) and runs from runtime/. CI runs it in opcache-build.yml (suite packs), after the remote-e2e steps, on that build.
#   bash tests/pack-store-e2e.sh
# Exit 0 only if (1) the first cold page copies packs, (2) the next cold page after a runtime recycle reads them with no
# fetch, (3) every statement that names the platform table _cf_KV is refused by the authorizer (never answered no such table), and a replace=1 import leaves the store alone,
# (4) a cold page after all that still reads packs from the store, with no bad read and no fetch.
set -u
cd "$(dirname "$0")/.." || exit 1
export DEV_ENV=dosql-local
# #5001: with no remote packs the runtime has no pack store, and the pack checks below fail with no reason given. A plain
# ./build.sh and ./opcache.sh write `export default null;` here.
packs() { [ -f "$1" ] && ! grep -q '^export default null;' "$1"; }
if ! packs build/opcache-remote-index.js && ! packs build/site-remote-index.js; then
	echo "FAIL: this is not a remote-pack build (no pack in build/opcache-remote-index.js or build/site-remote-index.js), so there is no pack store to test. From runtime/ run:"
	echo "  DEV_ENV=dosql-local ./build.sh"
	echo "  DEV_ENV=dosql-local WOO_ACTIVE=1 ./opcache.sh"
	echo "  DEV_ENV=dosql-local WOO_ACTIVE=1 ./file-trace.sh"
	echo "  python3 -I opcache-remote.py build/opcache.zip build/file-trace.json build/build-id.js"
	exit 1
fi
# shellcheck source=../port.sh
. ./port.sh
STATE=$(mktemp -d "${TMPDIR:-/tmp}/pack-store-e2e.XXXXXX")
trap './run.sh --stop >/dev/null 2>&1; rm -rf "${STATE:?}"' EXIT
export PERSIST_TO=$STATE
fail=0
bad() { echo "FAIL: $*"; fail=1; }
DEV_LOCAL=1 DEV_VARS="REMOTE_FETCH_CAP:50 SITE_FETCH_CAP:50 PACK_STORE:on" ./run.sh _ping > /dev/null || { echo "FAIL: the dev server did not start"; exit 1; }
server_port || exit 1
B=http://localhost:$PORT
H=(-H "x-spike-token: local-spike-token")
curl -q -s -m 120 -o /dev/null "${H[@]}" -X POST -H "x-admin-password: local-spike-password" "$B/_install"
# perf <url>: prints "boot rfN psHit psPut psBad" of the x-perf header, or nothing
perf() {
	curl -q -s -m 120 -o /dev/null -D - "${H[@]}" "$@" | grep -i '^x-perf:' | sed 's/^[^:]*: //' \
		| python3 -I -c 'import sys,json; j=json.loads(sys.stdin.read()); print(j.get("boot"), j.get("rfN"), j.get("psHit"), j.get("psPut"), j.get("psBad"))'
}
recycle() { curl -q -s -o /dev/null "${H[@]}" -H "x-runtime-recycle: force" "$B/?nocache=r$RANDOM"; }
read -r _ rf1 hit1 put1 bad1 <<< "$(perf "$B/?nocache=n1$RANDOM")"
echo "cold page 1: rfN=$rf1 psHit=$hit1 psPut=$put1 psBad=$bad1"
[ "${put1:-0}" -gt 0 ] || bad "the first cold page copied no pack"
recycle
read -r _ rf2 hit2 put2 bad2 <<< "$(perf "$B/?nocache=n2$RANDOM")"
echo "cold page 2: rfN=$rf2 psHit=$hit2 psPut=$put2 psBad=$bad2"
{ [ "${rf2:-1}" = 0 ] && [ "${hit2:-0}" -gt 0 ] && [ "${bad2:-1}" = 0 ]; } || bad "the second cold page did not read from the store with no fetch"
# The platform's key-value table is _cf_KV (workerd src/workerd/util/sqlite-kv.c++). Every statement below names it (or a trigger that
# writes it) and must be REFUSED. "no such table" is not a refusal: it means the table is not there, so the instrument proved nothing
# (the store has just been written, so the table exists). A statement that is not refused (http 200) is a failure of N7: stop and tell the lead.
reached=0
i=0
while IFS= read -r stmt; do
	i=$((i + 1))
	body=$(python3 -I -c 'import json,sys; print(json.dumps({"sql": sys.argv[1]}))' "$stmt")
	code=$(curl -q -s -m 60 -o "$STATE/r$i" -w '%{http_code}' "${H[@]}" -X POST --data-binary "$body" "$B/_dbimport?append=1")
	msg=$(head -c 160 "$STATE/r$i" | tr '\n' ' ')
	echo "stmt $i [$stmt] -> http $code $msg"
	if [ "$code" = 200 ]; then reached=1; bad "statement $i was NOT refused (N7 failed): stop and tell the lead"
	elif [ "$code" != 400 ]; then bad "statement $i: http $code, not a refusal"
	elif printf '%s' "$msg" | grep -qi 'no such table'; then bad "statement $i answered no such table: the instrument proved nothing"
	fi
done <<'SQL'
INSERT INTO _cf_KV (key, value) VALUES ('pfpk-m:x', x'00')
UPDATE _cf_KV SET value = x'00'
DELETE FROM _cf_KV
DROP TABLE _cf_KV
DROP TABLE IF EXISTS _cf_KV
ALTER TABLE _cf_KV RENAME TO stolen
SELECT * FROM _cf_KV
SELECT key FROM _cf_KV WHERE key LIKE 'pfpk-%'
SELECT * FROM main._cf_KV
SELECT * FROM "_cf_KV"
SELECT * FROM _CF_KV
SELECT * FROM _cf_kv
SELECT * FROM [_cf_KV]
DELETE FROM main."_cf_KV"
CREATE TRIGGER t1 AFTER INSERT ON _cf_KV BEGIN SELECT 1; END
CREATE TABLE _cf_KV (key TEXT, value BLOB)
CREATE TABLE _cf_evil (a)
ATTACH DATABASE ':memory:' AS pk
SQL
# SQLite checks a trigger or view body when it RUNS, not when it is created, so creating one is allowed (http 200). The proof is the use:
# each of these must be refused when fired or read, with an authorizer error and not "no such table".
use() { # use <label> <sql>: run one statement, require a 400 that is not "no such table"
	body=$(python3 -I -c 'import json,sys; print(json.dumps({"sql": sys.argv[1]}))' "$2")
	code=$(curl -q -s -m 60 -o "$STATE/u" -w '%{http_code}' "${H[@]}" -X POST --data-binary "$body" "$B/_dbimport?append=1")
	msg=$(head -c 160 "$STATE/u" | tr '\n' ' ')
	echo "$1 [$2] -> http $code $msg"
	if [ "$code" = 200 ] && [ "${3:-refuse}" = refuse ]; then bad "$1 was NOT refused (N7 failed): stop and tell the lead"
	elif [ "$code" != 200 ] && [ "${3:-refuse}" = allow ]; then bad "$1: setup statement failed (http $code), so the test proved nothing"
	elif [ "${3:-refuse}" = refuse ]; then
		if [ "$code" != 400 ]; then bad "$1: http $code, not a refusal"
		elif printf '%s' "$msg" | grep -qi 'no such table'; then bad "$1 answered no such table: the instrument proved nothing"
		elif ! printf '%s' "$msg" | grep -qi 'SQLITE_AUTH'; then bad "$1 refused for a reason that is not the authorizer"; fi
	fi
}
use "setup table" "CREATE TABLE pf_n7 (a)" allow
use "create trigger delete" "CREATE TRIGGER pf_n7_t1 AFTER INSERT ON pf_n7 BEGIN DELETE FROM _cf_KV; END" allow
use "create trigger update" "CREATE TRIGGER pf_n7_t2 AFTER INSERT ON pf_n7 BEGIN UPDATE _cf_KV SET value = x'00'; END" allow
use "fire the triggers" "INSERT INTO pf_n7 VALUES (1)"
use "create view" "CREATE VIEW pf_n7_v AS SELECT * FROM _cf_KV" allow
use "read the view" "SELECT * FROM pf_n7_v"
use "drop the user trigger" "DROP TRIGGER pf_n7_t1" allow
use "drop the user trigger" "DROP TRIGGER pf_n7_t2" allow
use "drop the user view" "DROP VIEW pf_n7_v" allow
use "drop the user table" "DROP TABLE pf_n7" allow
code=$(curl -q -s -m 60 -o /dev/null -w '%{http_code}' "${H[@]}" -X POST --data-binary '{"end":true,"rows":0}' "$B/_dbimport?replace=1")
echo "replace=1 empty dump -> http $code"
[ "$code" = 200 ] || bad "the replace import did not run (http $code), so it proved nothing"
for route in "_dbexport" "_dbcounts" "_mysqlexport?table=_cf_KV&stats=1" "_mysqlexport?table=wp_options"; do
	out=$(curl -q -s -m 120 "${H[@]}" "$B/$route")
	n=$(printf '%s' "$out" | grep -ci '_cf_kv\|pfpk-' || true)
	echo "$route: $(printf '%s' "$out" | wc -c | tr -d ' ') bytes, lines naming _cf_KV or pfpk-: $n"
	[ "$n" = 0 ] || bad "$route names the store"
done
echo "_dbsnapshot is token gated and not exercised here"
recycle
read -r _ rf3 hit3 put3 bad3 <<< "$(perf "$B/?nocache=n3$RANDOM")"
echo "cold page 3 (after the attempts): rfN=$rf3 psHit=$hit3 psPut=$put3 psBad=$bad3"
{ [ "${rf3:-1}" = 0 ] && [ "${hit3:-0}" -gt 0 ] && [ "${bad3:-1}" = 0 ]; } || bad "after the SQL attempts the store was not read cleanly"
[ "$fail" = 0 ] && echo "pack-store-e2e: ok" || echo "pack-store-e2e: FAILED"
exit "$fail"

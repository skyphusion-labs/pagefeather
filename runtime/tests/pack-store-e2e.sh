#!/bin/bash
# pagefeather#3176, TM-MP1219 N7 on real local workerd: the SQL door (/_dbimport, the raw statements of a snapshot restore) cannot
# read or change the pack store. Needs a remote-pack build (DEV_ENV=dosql-local ./build.sh, ./opcache.sh, ./file-trace.sh,
# opcache-remote.py) and runs from runtime/. Not in CI yet: it needs the build that opcache-build.yml makes.
#   bash tests/pack-store-e2e.sh
# Exit 0 only if (1) the first cold page copies packs, (2) the next cold page after a runtime recycle reads them with no
# fetch, (3) every statement that names __cf_kv fails or changes nothing, and a replace=1 import leaves the store alone,
# (4) a cold page after all that still reads packs from the store, with no bad read and no fetch.
set -u
cd "$(dirname "$0")/.." || exit 1
export DEV_ENV=dosql-local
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
i=0
while IFS= read -r stmt; do
	i=$((i + 1))
	body=$(python3 -I -c 'import json,sys; print(json.dumps({"sql": sys.argv[1]}))' "$stmt")
	code=$(curl -q -s -m 60 -o "$STATE/r$i" -w '%{http_code}' "${H[@]}" -X POST --data-binary "$body" "$B/_dbimport?append=1")
	echo "stmt $i [$stmt] -> http $code $(head -c 120 "$STATE/r$i" | tr '\n' ' ')"
	# DROP TABLE IF EXISTS of a table the SQL handle does not have is a no-op that returns 200; every other statement must fail.
	case "$stmt" in
		"DROP TABLE IF EXISTS"*) ;;
		*) [ "$code" = 400 ] || bad "statement $i was not refused: http $code" ;;
	esac
done <<'SQL'
INSERT INTO __cf_kv (key, value) VALUES ('pfpk-m:x', 'x')
UPDATE __cf_kv SET value = 'x'
DELETE FROM __cf_kv
DROP TABLE __cf_kv
DROP TABLE IF EXISTS __cf_kv
CREATE TRIGGER t1 AFTER INSERT ON __cf_kv BEGIN SELECT 1; END
ATTACH DATABASE ':memory:' AS pk
ALTER TABLE __cf_kv RENAME TO stolen
SELECT * FROM __cf_kv
SQL
code=$(curl -q -s -m 60 -o /dev/null -w '%{http_code}' "${H[@]}" -X POST --data-binary '{"end":true}' "$B/_dbimport?replace=1")
echo "replace=1 empty dump -> http $code"
[ "$code" = 200 ] || bad "the replace import did not run (http $code), so it proved nothing"
for route in _dbexport _dbcounts; do
	n=$(curl -q -s -m 120 "${H[@]}" "$B/$route" | grep -c '__cf_kv' || true)
	echo "$route lines naming __cf_kv: $n"
	[ "$n" = 0 ] || bad "$route names __cf_kv"
done
recycle
read -r _ rf3 hit3 put3 bad3 <<< "$(perf "$B/?nocache=n3$RANDOM")"
echo "cold page 3 (after the attempts): rfN=$rf3 psHit=$hit3 psPut=$put3 psBad=$bad3"
{ [ "${rf3:-1}" = 0 ] && [ "${hit3:-0}" -gt 0 ] && [ "${bad3:-1}" = 0 ]; } || bad "after the SQL attempts the store was not read cleanly"
[ "$fail" = 0 ] && echo "pack-store-e2e: ok" || echo "pack-store-e2e: FAILED"
exit "$fail"

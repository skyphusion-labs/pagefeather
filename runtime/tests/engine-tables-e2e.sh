#!/bin/bash
# #3807: a visitor to a new site can make PHP create the engine's tables before a restore sends its first part.
# End to end on workerd, with the real pinned SQLite driver:
#   1. a site is installed and exported (the dump).
#   2. a second, empty object serves a page: PHP makes its tables there. EVERY one must be in
#      deploy/provision/engine-tables.mjs (red when a new driver pin or undo-log change adds a table).
#   3. the dump goes into that object WITHOUT replace: it drops the engine tables and imports.
#   4. the same running object serves the imported site, and answers it again after a second request.
#   5. the same dump without replace is now refused: real tables exist.
# Needs the primed build of build.sh. Runs from runtime/.
set -u
cd "$(dirname "$0")/.." || exit 1
export PORT=${PORT:-8796} DEV_ENV=${DEV_ENV:-dosql-local}
B=http://localhost:$PORT; PW=${ADMIN_PASSWORD:-local-spike-password}; TOK=${SPIKE_TOKEN:-local-spike-token}
[ -d build ] || { echo "engine-tables: no build/ (run build.sh first)"; exit 1; }
STATE=$(mktemp -d "${TMPDIR:-/tmp}/engine-tables.XXXXXX")
trap './run.sh --stop > /dev/null 2>&1; rm -rf "$STATE"' EXIT
fail() { echo "  FAIL $1"; tail -20 dev.log | cut -c1-300; exit 1; }
ok() { echo "  ok   $1"; }
start() { PERSIST_TO=$STATE/$1 DEV_LOCAL=1 DEV_LOG_LEVEL=log DEV_VARS="PHP_RECYCLE:off REQUEST_FRAMES:on" ./run.sh _ping > /dev/null || fail "wrangler dev did not start ($1)"; }
req() { curl -q -s -m 300 -H "x-spike-token: $TOK" "$@"; }

start source
req -f -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null || fail "/_install"
req -f "$B/_dbexport" -o "$STATE/dump" || fail "/_dbexport"
tail -1 "$STATE/dump" | grep -q '"end"' || fail "1. the export has no end line"
ok "1. a site is installed and exported ($(wc -l < "$STATE/dump" | tr -d ' ') lines)"
./run.sh --stop > /dev/null 2>&1 || fail "stop"
# wrangler dev keeps a table of its own in the object, and its export holds it. A deployed object has no such table.
grep -v '__miniflare_do_name' "$STATE/dump" > "$STATE/dump.site"

start target
code=$(req -o "$STATE/first" -w '%{http_code}' "$B/")
node --input-type=module - "$STATE/target" <<'JS' || fail "2. a table that PHP made on an empty object is not on the list"
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
const { isEngineTable } = await import(pathToFileURL(join(process.cwd(), '../deploy/provision/engine-tables.mjs')));
const made = [];
for (const file of readdirSync(process.argv[2], { recursive: true }).filter((f) => f.endsWith('.sqlite') && f.includes('PhpRuntime'))) {
	const db = new DatabaseSync(join(process.argv[2], file));
	for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
		if (!name.startsWith('sqlite_') && !name.startsWith('_cf_') && name !== '__miniflare_do_name') made.push(name);
	}
	db.close();
}
const unknown = made.filter((name) => !isEngineTable(name));
console.log(`  made on the empty object: ${made.sort().join(' ')}`);
if (unknown.length) console.log(`  not on the list: ${unknown.join(' ')}`);
if (!made.includes('_wp_sqlite_global_variables')) console.log('  the SQLite driver did not run, so this proves nothing');
process.exit(unknown.length || !made.includes('_wp_sqlite_global_variables') ? 1 : 0);
JS
ok "2. PHP served the empty object (HTTP $code), and every table it made is on the list"

seen=$(wc -l < dev.log | tr -d ' ') # the first page of an empty object logs probes of tables that are not there yet
code=$(req -o "$STATE/import" -w '%{http_code}' -X POST --data-binary "@$STATE/dump.site" "$B/_dbimport")
[ "$code" = 200 ] && grep -q '"engineDropped":true' "$STATE/import" || fail "3. the import without replace: HTTP $code $(head -c 300 "$STATE/import")"
ok "3. the dump goes in without replace, and the engine tables are dropped first"

for i in 1 2; do
	code=$(req -o "$STATE/page" -w '%{http_code}' "$B/?engine-tables=$i")
	[ "$code" = 200 ] && grep -q 'wp-block' "$STATE/page" || fail "4. page $i after the import: HTTP $code $(head -c 300 "$STATE/page")"
done
tail -n +"$((seen + 1))" dev.log | grep -E 'no such table|recoverFailed' && fail "4. dev.log names a missing table or a failed recovery"
ok "4. the same running object serves the imported site"

code=$(req -o "$STATE/again" -w '%{http_code}' -X POST --data-binary "@$STATE/dump.site" "$B/_dbimport")
[ "$code" = 400 ] && grep -q 'tables or indexes exist' "$STATE/again" || fail "5. a second import without replace: HTTP $code $(head -c 300 "$STATE/again")"
ok "5. with real tables there, an import without replace is refused"
echo "engine-tables-e2e: passed"

#!/bin/bash
# WfP transfer entry points resolve the site and feed the portable importer.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SITE="$HERE/../site"
T=$(mktemp -d "${TMPDIR:-/tmp}/pf-wfp-transfer-test.XXXXXX")
trap 'rm -rf "${T:?}"' EXIT
export ROOT=$T
SUB=sub KV_ID=map
eval "$(sed -n '/^transfer_mysql_origin() {/,/^# #1547:/p' "$SITE" | sed '$d')"
valid_site() { [ "$1" = fixture ]; }
need_ws() { [ "$1" = fixture ]; }
ws_enter() { [ "$1" = fixture ]; }
site_vars() { REC_KIND=$KIND; REC_HOST=fixture.example.test; }
media_bucket() { echo wp-wfp-fixture-media; }
r2_temp_mint() { : > "$3"; }
r2_temp_refresh_cmd() { echo ""; }
tfr() {
  case "$*" in
    "site output -raw spike_token") echo fixture-operator ;;
    "site output -raw r2_endpoint") echo https://account.r2.cloudflarestorage.com ;;
    "site output -raw hyperdrive_id") echo 11111111111111111111111111111111 ;;
    *) return 1 ;;
  esac
}
api() {
  [ "$*" = "GET /hyperdrive/configs/11111111111111111111111111111111" ] || return 1
  printf '%s\n%s\n' '{"result":{"origin":{"scheme":"mysql","host":"sql.example.test","database":"site_db","port":3306}}}' 200
}
mkdir -p "$T/deploy/import"
cat > "$T/deploy/import.sh" <<'SPY'
#!/bin/bash
printf '%s|%s|%s|%s|%s\n' "$VARIANT" "$URL" "$MEDIA_BUCKET" "$BUNDLE" "$A_LOAD_VIA" > "$ROOT/import"
SPY
cat > "$T/deploy/export.sh" <<'SPY'
#!/bin/bash
printf '%s|%s|%s|%s|%s\n' "$VARIANT" "$URL" "$MEDIA_BUCKET" "$OUT" "$WP_TABLE_PREFIX" > "$ROOT/export"
SPY
cat > "$T/deploy/import/sqlimport.py" <<'SPY'
import os
import sys
assert os.environ["SPIKE_TOKEN"] == "fixture-operator"
assert sys.argv[1:] == ["info", "https://fixture.example.test"]
print('{"prefix":"wp_fixture_"}')
SPY
chmod +x "$T/deploy/import.sh" "$T/deploy/export.sh"
export BUNDLE=$T/from-bunny.tar.gz OUT=$T/to-bunny.tar.gz
export MYSQL_HOST=sql.example.test MYSQL_DATABASE=site_db

KIND=b-dosql import_one fixture >/dev/null
test "$(cat "$T/import")" = "b-dosql|https://fixture.example.test|wp-wfp-fixture-media|$BUNDLE|"
KIND=b-dosql export_one fixture
test "$(cat "$T/export")" = "b-dosql|https://fixture.example.test|wp-wfp-fixture-media|$OUT|wp_"
KIND=a import_one fixture >/dev/null
test "$(cat "$T/import")" = "a|https://fixture.example.test|wp-wfp-fixture-media|$BUNDLE|mysql"
KIND=a export_one fixture
test "$(cat "$T/export")" = "a|https://fixture.example.test|wp-wfp-fixture-media|$OUT|wp_fixture_"
before=$(cat "$T/import")
if MYSQL_DATABASE=another_site KIND=a import_one fixture > "$T/refused" 2>&1; then
  echo "a different MySQL schema must not reach the importer" >&2
  exit 1
fi
grep -q 'must match the site Hyperdrive origin' "$T/refused"
test "$(cat "$T/import")" = "$before"
echo "WfP DO and MySQL use the shared import and export, guarded by site identity."

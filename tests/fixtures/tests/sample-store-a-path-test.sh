#!/bin/bash
# Approach A sample-store load path (prealpha ggc.sh catalog gate): offline checks only.
# Proves the loader and site import keep the existing 2,609-product pin and route kind a
# through VARIANT=a /_sqlimport. No account and no live site.
#   tests/fixtures/tests/sample-store-a-path-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd); FX=$(cd "$HERE/.." && pwd); ROOT=$(cd "$FX/../.." && pwd)
LOADER=$FX/load-sample-store.sh
SITE=$ROOT/deploy/wfp/site
ENVF=$FX/sample-store.env
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }

# shellcheck disable=SC1091
. "$ENVF"
check "pin is at least 2000 published products" "$( [ "$SAMPLE_STORE_PRODUCTS" -ge 2000 ] && echo 1 || echo 0 )" 1
check "pin names the R2 fixture key" "$(grep -c 'sample-store/20261112-e84daed3e686.sql.gz' "$ENVF")" 1
check "loader still refuses a bad pin before import" "$(grep -c 'sha256.*nothing loaded' "$LOADER")" 1
check "loader documents the Store API product gate" "$(grep -c 'published products (Store API x-wp-total)' "$LOADER")" 1
check "loader branches on kind a for /_sqlimport counts" "$(grep -c '_sqlimport?counts=1' "$LOADER" | awk '{print ($1>=1)?1:0}')" 1
check "loader replaces kind a admin password via /_sqlimport UPDATE" "$(grep -c 'admin password replaced (kind a /_sqlimport' "$LOADER")" 1
check "loader fails loud when kind a password update fails" "$(grep -c 'kind a password update failed (admin password remains disabled)' "$LOADER")" 1
check "loader no longer skips kind a password replace" "$(grep -c 'admin password replace SKIPPED' "$LOADER")" 0
check "loader initializes skipped for admin_login_check under set -u" "$(grep -c 'fails=0; skipped=0' "$LOADER")" 1
check "loader closing line admits when login was skipped" "$(grep -c 'every check that ran passed; \$skipped not checked' "$LOADER")" 1
check "site import sets VARIANT=a for kind a" "$(awk '/^import_one\(\)/,/^}/' "$SITE" | grep -c 'IMP_VARIANT=a')" 1
check "site import refuses SQLITE on kind a" "$(awk '/^import_one\(\)/,/^}/' "$SITE" | grep -c 'not SQLITE')" 1
check "kind_a_refuse no longer claims import is refused" "$(grep -c 'site import is allowed for kind a' "$ROOT/deploy/wfp/kind-a.sh")" 1
check "sql-import allows the admin password UPDATE" "$(grep -c 'Sample-store admin password only' "$ROOT/runtime/sql-import.js")" 1
check "site update local -x keeps DEMO_LOCK" "$(sed -n '/^  local -x PHP_INI=/p' "$SITE" | grep -c 'DEMO_LOCK=')" 1

T=$(mktemp -d "${TMPDIR:-/tmp}/sample-store-a-path.XXXXXX")
trap 'rm -rf "$T"' EXIT
cat > "$T/store.sql" <<'SQL'
INSERT INTO `wp_users` VALUES (1,'fixture-admin','fixture-hash','a','a@example.com','','2026-01-01 00:00:00','fixture-reset-key',0,'A'),(2,'guest','guest-hash','g','g@example.com','','2026-01-01 00:00:00','guest-reset-key',0,'G');
SQL
sed "s/'fixture-hash'/'!'/; s/'fixture-reset-key'/''/" "$T/store.sql" > "$T/want.sql"
login=$(python3 -I "$FX/sample-store-admin.py" "$T/store.sql" "$T/import.sql")
check "prepared dump preserves the login name" "$login" fixture-admin
check "prepared dump disables the old admin password and reset key, and preserves other rows" "$(cmp -s "$T/want.sql" "$T/import.sql" && echo yes || echo no)" yes
sed "s/(1,'fixture-admin'/(3,'fixture-admin'/" "$T/store.sql" > "$T/no-admin.sql"
rc=0
python3 -I "$FX/sample-store-admin.py" "$T/no-admin.sql" "$T/no-admin-import.sql" > "$T/no-admin.out" 2>&1 || rc=$?
check "a dump without the expected first admin row cannot be imported" "$rc:$([ -e "$T/no-admin-import.sql" ] && echo written || echo absent)" "1:absent"
printf 'not the fixture' | gzip -c > "$T/bad.sql.gz"
rc=0
SAMPLE_STORE=$T/bad.sql.gz "$LOADER" alpha >"$T/bad.out" 2>&1 || rc=$?
check "a bad pin still exits 1 before any site import" "$rc:$(grep -c 'nothing loaded' "$T/bad.out" || true)" "1:1"

echo "sample-store-a-path-test: $fails failing"
exit $((fails > 0))

#!/bin/bash
# Assemble the WordPress tree for spike B2.
#   build/site.zip  files PHP reads, unzipped into PHP's memory at boot
#   build/public/   static files (no .php) served by Workers static assets
set -euo pipefail
cd "$(dirname "$0")"
WP_VERSION=7.2
# The sha1 wordpress.org publishes for wordpress-$WP_VERSION.zip, pinned here so the check does not trust a
# checksum fetched beside the zip. 7.2 (#2497): equal to the .sha1 file wordpress.org publishes beside the zip,
# and to the sha1 of the zip downloaded on 2026-12-14.
WP_SHA1=9f3496c6e1d8f6a7d7fe14fffaf9d67af2cb8e17
SQLITE_DI_REF=f05c1f9
# WooCommerce. wordpress.org publishes no checksum for plugin zips, so the
# SHA-256 of the 2026-12-30 download is pinned here.
WOO_VERSION=11.4.2
WOO_SHA256=33b13884501c8365cbb413b7071604e2f0fa7e0bf9de7054b567f4e440498a79
# shellcheck source=fetch-retry.sh
. ./fetch-retry.sh # #3072: fetch_retry, a bounded retry that names the URL it could not fetch
cache=build/cache
mkdir -p "$cache"

# The zip and its .sha1 have separate guards: a run that got the zip but ran out of retries on the .sha1 must fetch
# only the .sha1 next time, not skip both and fail on the missing file for good.
[ -f "$cache/wordpress-$WP_VERSION.zip" ] || fetch_retry "https://wordpress.org/wordpress-$WP_VERSION.zip" "$cache/wordpress-$WP_VERSION.zip"
[ -f "$cache/wordpress-$WP_VERSION.zip.sha1" ] || fetch_retry "https://wordpress.org/wordpress-$WP_VERSION.zip.sha1" "$cache/wordpress-$WP_VERSION.zip.sha1"
[ "$(cat "$cache/wordpress-$WP_VERSION.zip.sha1")" = "$WP_SHA1" ] || { echo "build.sh: wordpress.org's sha1 for $WP_VERSION is not WP_SHA1" >&2; exit 1; }
echo "$WP_SHA1  $cache/wordpress-$WP_VERSION.zip" | shasum -a 1 -c - >/dev/null
if [ ! -d "$cache/sqlite-database-integration" ]; then
  # #3084: a dropped connection to github.com is retried, bounded (4 tries); a real failure still stops the build.
  . ./git-clone-retry.sh
  git_clone_retry https://github.com/WordPress/sqlite-database-integration "$cache/sqlite-database-integration"
fi
git -C "$cache/sqlite-database-integration" checkout -q "$SQLITE_DI_REF"
if [ ! -f "$cache/woocommerce-$WOO_VERSION.zip" ]; then
  fetch_retry "https://downloads.wordpress.org/plugin/woocommerce.$WOO_VERSION.zip" "$cache/woocommerce-$WOO_VERSION.zip"
fi
echo "$WOO_SHA256  $cache/woocommerce-$WOO_VERSION.zip" | shasum -a 256 -c - >/dev/null

rm -rf build/wordpress build/public build/site.zip
unzip -q "$cache/wordpress-$WP_VERSION.zip" -d build
wp=build/wordpress
rm -rf "$wp/wp-content/themes/twentytwentythree" "$wp/wp-content/themes/twentytwentyfour" "$wp/wp-content/plugins/akismet" "$wp/wp-config-sample.php"
# ENGINE=a: approach A, MySQL through Hyperdrive (php/hyperdrive-db.php). Default: D1.
[ "${ENGINE:-d1}" = a ] || cp -RL "$cache/sqlite-database-integration/packages/plugin-sqlite-database-integration" "$wp/wp-content/plugins/sqlite-database-integration"
# WOO=0 leaves WooCommerce out (the plugin suite does: the Worker size limit).
[ "${WOO:-1}" = 0 ] || unzip -q "$cache/woocommerce-$WOO_VERSION.zip" -d "$wp/wp-content/plugins"
# #4974: three places of ours match WooCommerce by name or by text; a version that changes one stops the build here.
[ "${WOO:-1}" = 0 ] || python3 -I woo-matches-check.py "$wp/wp-content/plugins/woocommerce"
# PLUGINS="slug ..." adds plugins from tests/plugins/suite.txt (SUITE=<list> for another list),
# checked by SHA-256. A slug that is not in the list stops the build (#457).
[ -z "${PLUGINS:-}" ] || ../tests/plugins/fetch.sh "$wp/wp-content/plugins" $PLUGINS
# THEMES="slug ..." adds wordpress.org themes from tests/plugins/themes.txt (THEME_SUITE=<list>),
# the same way (#457). A child theme needs its parent in THEMES. Activate the theme in wp-admin.
[ -z "${THEMES:-}" ] || ../tests/plugins/fetch.sh --themes "$wp/wp-content/themes" $THEMES
# IMPORT_CONTENT=<wp-content of an existing site> (deploy/import.sh prints the
# line): the themes in IMPORT_THEMES and the plugins in IMPORT_PLUGINS come
# from that site. Rules in deploy/import/content.sh.
[ -z "${IMPORT_CONTENT:-}" ] || ../deploy/import/content.sh "$IMPORT_CONTENT" "$wp/wp-content"
mkdir -p "$wp/wp-content/mu-plugins"
# The mu-plugins every build ships, ONE PER LINE: a PR that adds one adds a line, so two such PRs never conflict
# on a shared line (the one-line list cost every rebase, 2026-11-21). Order is kept as it was.
MU_PLUGINS=(
	php/r2-uploads.php
	php/edge-cache.php
	php/woo-edge.php
	php/woo-cron-schedules.php
	php/woo-extras.php
	php/woo-cart-page.php
	php/woo-hpos-cache.php
	php/rest-route-cache.php
	php/wc-route-defer.php
	php/wc-admin-preload.php
	php/rest-list-memory.php
	php/theme-json-cache.php
	php/http-bridge.php
	php/url-details-self.php
	php/real-transactions.php
	php/ast-cache-stats.php
	php/media-write-trim.php
	php/wp-mail-queue.php
	php/plugin-smtp.php
	php/mail-retry-health.php
	php/ai-alt-text.php
	php/zone-cache-purge.php
	php/pdf-invoice.php
	php/turnstile-forms.php
	php/analytics-pageview.php
	php/action-scheduler-alarm-only.php
	php/http-external-dns.php
	php/php-fatal-line.php
	php/option-prime.php
	php/template-prime.php
	php/reserved-stock-batch.php
	php/code-lock-notice.php
	php/demo-store-notice.php
	php/mem-trace.php
	php/permalinks.php
	php/plain-404.php
	php/plugin-activate-fatal.php
	php/app-password-headroom.php
	php/product-save-headroom.php
	php/comment-rest-headroom.php
	php/navigation-rest-headroom.php
	php/woo-blocks-scope.php
)
cp "${MU_PLUGINS[@]}" "$wp/wp-content/mu-plugins/"
# The block checkout Turnstile script (issue #308). It reaches public/ as a static file and
# turnstile-forms.php prints a script tag for it. A subdirectory, because WordPress loads every
# .php file at the top of mu-plugins.
mkdir -p "$wp/wp-content/mu-plugins/turnstile-forms"
cp php/turnstile-block-checkout.js "$wp/wp-content/mu-plugins/turnstile-forms/block-checkout.js"
# The classic checkout Turnstile script (issue #400), beside it.
cp php/turnstile-classic-checkout.js "$wp/wp-content/mu-plugins/turnstile-forms/classic-checkout.js"
mkdir -p "$wp/wp-content/mu-plugins/r2-uploads"
cp php/cf-images-editor.php php/bunny-images-editor.php php/r2-gd-editor.php "$wp/wp-content/mu-plugins/r2-uploads/"
# IMPORT_MU_PLUGINS: the existing site's own mu-plugins, by name, after the
# build's (so a name the build has is refused, never replaced). content.sh --mu.
[ -z "${IMPORT_CONTENT:-}" ] || [ -z "${IMPORT_MU_PLUGINS:-}" ] || ../deploy/import/content.sh --mu "$IMPORT_CONTENT" "$wp/wp-content"
# #1427: a conformance throwaway's marker can arrive from IMPORT_CONTENT as an
# older copy. CONFORMANCE=on installs the tree's file over that copy.
# shellcheck source=../deploy/conformance.sh
. ../deploy/conformance.sh
conformance_marker_install "$wp/wp-content"
# Object cache across requests (php/object-cache.php + object-cache-js.php). The
# drop-in is engine-agnostic: it stays inert unless index.js defines
# JS_OBJECT_CACHE, which it does for b-dosql (DB_IN_DO=on) and for approach A
# (OBJECT_CACHE=on, issue #218). It must ship for BOTH engines, so it is copied
# here, before the engine split, not only on the D1 path.
cp php/object-cache.php php/object-cache-js.php "$wp/wp-content/"
if [ "${ENGINE:-d1}" = a ]; then
  cp php/hyperdrive-db.php "$wp/wp-content/db.php"
  cp php/hyperdrive-sql-mode.php "$wp/wp-content/hyperdrive-sql-mode.php"
  cp php/hyperdrive-mysqli.php "$wp/wp-content/hyperdrive-mysqli.php"
  cp php/hyperdrive-literals.php "$wp/wp-content/hyperdrive-literals.php"
  cp php/hyperdrive-qtrace.php "$wp/wp-content/hyperdrive-qtrace.php" # #296 step 3
else
cp php/db.php php/d1-pdo.php php/d1-dialect.php php/table-status-size.php "$wp/wp-content/"
# The plugin's installer opens its own connection to DB_PATH. Make it use the
# D1-backed connection that wp-content/db.php already made.
python3 - "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/sqlite/install-functions.php" <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
s, n = re.subn(r"\$translator = new WP_MySQL_On_SQLite\(.*?\);\s*\$translator->setAttribute\([^;]*;[^\n]*", "$translator = $wpdb->dbh;", s, count=1, flags=re.S)
assert n == 1, "install-functions.php patch did not apply"
open(p, "w").write(s)
PY
# AST translation cache (issue #173): patch the fetched engine so repeated
# identical queries within a request skip lex+parse (the ~46%-of-checkout-PHP
# cost). translate and result assembly stay on the normal path; the AST is
# read-only after parse, so it is reused without cloning. x-ast-cache header
# via php/ast-cache-stats.php; off per request with x-ast-cache-off (wp-config).
python3 php/patch-ast-cache.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5202: a new parser for each parse; a query() in a destructor changed the statement being parsed.
python3 php/patch-parser-per-parse.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5165: a temporary table is refused with a clear error before the driver writes anything.
python3 php/patch-temp-table.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5287: CREATE TABLE ... SELECT with a column list is refused.
python3 php/patch-create-select.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#4881: DELETE x FROM t AS x JOIN ... fails in the pinned driver.
python3 php/patch-delete-alias.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# #5066: an upsert that changes nothing answers 0 rows and no insert id, as MySQL does.
python3 php/patch-upsert-noop.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5091: LAST_INSERT_ID() and the upsert and counter forms of LAST_INSERT_ID(expr).
python3 php/patch-last-insert-id.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#4863: a table rebuild goes to the object as one list.
python3 php/patch-rebuild-list.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# #5169: DROP TABLE takes the CHECK rows of the catalog with it, and DROP CHECK stays in its table.
python3 php/patch-check-rows.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5192: ALTER TABLE ... FIRST and AFTER move the column.
python3 php/patch-column-order.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5263: MODIFY and CHANGE keep the Key mark and NOT NULL of a key column.
python3 php/patch-key-marks.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5189: DROP TABLE of a table with a key on itself.
python3 php/patch-drop-self-ref.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5188: ALTER TABLE ... RENAME, RENAME TABLE and RENAME INDEX.
python3 php/patch-rename.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5236: DROP INDEX of a key that a foreign key needs is refused before the first write.
python3 php/patch-fk-index.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5246: ADD FOREIGN KEY over a row with no parent is refused before the first write.
python3 php/patch-orphan-check.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5300: NOT NULL and a new type over rows that are there. After patch-orphan-check.py.
python3 php/patch-not-null.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5243: UNIQUE KEY, KEY and SERIAL in a column definition.
python3 php/patch-column-keys.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5188: the ALTER TABLE actions that answered ok and did nothing. It runs after patch-rename.py, whose
# pf_rename_name it calls.
python3 php/patch-alter-answers.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5188: the character set and collation of tables and columns. It must come after patch-alter-answers.py.
python3 php/patch-charset.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5245: what a failed table change leaves behind without the statement list. After the other patches.
python3 php/patch-leftover-copies.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5253: a change that duplicates a unique key is refused. After patch-column-keys.py.
python3 php/patch-unique-keys.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5282: a generated column is refused. After the other patches.
python3 php/patch-generated.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5302: a key finds its column in any letter case. All its texts are texts of the pinned driver.
python3 php/patch-key-case.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5292: a hex or bit literal as a column DEFAULT. It changes the information schema builder too.
python3 php/patch-hex-default.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5194: SET FOREIGN_KEY_CHECKS = 0.
python3 php/patch-fk-checks.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5311: a column that one ALTER TABLE drops and adds again keeps its keys.
python3 php/patch-drop-add.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
# pagefeather#5264: ALTER TABLE goes to D1 as one list. Last: it wraps what the other patches made.
python3 php/patch-plan.py "$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php"
fi
cp php/wp-config.php "$wp/"

# Static files: everything except PHP. wp-config.php never reaches public/.
mkdir -p build/public
(cd "$wp" && find . -type f ! -name '*.php' -print0 | cpio -0pdm --quiet ../public)

# #605: Workers static assets default to max-age=0, must-revalidate.
# The block editor then revalidates each script. The canvas misses the 10s wait.
# assets/_headers sets a one year browser cache. The version query is the cache key.
# Uploads stay must-revalidate. This copy is after the public tree is cleared and filled.
cp assets/_headers build/public/_headers

# PHP's files: drop what PHP never reads (prune-php-tree.sh holds the rule and its reasons).
./prune-php-tree.sh "$wp"
python3 -I block-css-keep.py --check "$wp" build/public || exit 1 # #1205: every block.json stylesheet PHP needs is in the PHP tree
if [ "${ENGINE:-d1}" = a ]; then
  cp ../deploy/provision/hyperdrive-sql-modes.json "$wp/wp-content/hyperdrive-sql-modes.json"
fi
# #1258: wp-cli.phar only when WP_CLI_ENDPOINT=on, after the static copy and the
# prune, so it is not a public file and prune does not drop it. Unset writes
# nothing: site.zip stays the tree above. The phar is about 7 MB against the
# 64 MiB Worker limit. Test: tests/wp-cli-bundle-test.sh.
./wp-cli-bundle.sh "$wp"
# Deflated: the Worker inflates each file on its first read only. The Worker
# size limit is 64 MiB uncompressed, so both zips are deflated.
(cd build && zip -qr -9 site.zip wordpress)
echo "site.zip $(wc -c < build/site.zip) bytes, $(cd build && unzip -l site.zip | tail -1)"
# Precompiled OPcache files come from ./opcache.sh. Until then, an empty zip:
# the Worker compiles as before. Always a new empty zip: OPcache files from an
# earlier build are compiled from other sources (measured 2026-11-05: an A build
# ran B's compiled wp-content/db.php from the zip a B build had left).
python3 -c "import zipfile; zipfile.ZipFile('build/opcache.zip', 'w').close()"
# #394 L1: not split until opcache-split.py runs (OPCACHE_SPLIT=1 in the deploy): no boot pack, so
# index.js's import of the index resolves on every build. There is no fallback module (#411).
rm -f build/opcache-boot.zip
echo 'export default null;' > build/opcache-boot-index.js
# #563: no remote OPcache packs until opcache-split.py --remote runs (OPCACHE_REMOTE=1 in the deploy).
echo 'export default null;' > build/opcache-remote-index.js
# #569: no remote site packs until site-remote.py runs (SITE_REMOTE=1 in the deploy).
echo 'export default null;' > build/site-remote-index.js
echo "public/ $(find build/public -type f | wc -l | tr -d ' ') files"
# The build id (build-id.sh): the git sha, -dirty, the content id and -wooprimed (#377).
# #771, #827: the id must name the engine vendor/ holds. A tree prepared with one engine (prepare.sh records its tag
# in vendor/engine.mjs) and built with another would carry a false id, so it is refused here, before the id is
# stamped. By TAG, not name: two custom engines, or two lean pins, share a name. build/engine-tag records the tag
# this build was made for, which a deploy that skips the build checks (engine_build_check).
(
  . ./engine.sh
  engine_resolve >/dev/null || exit 2
  engine_vendor_check vendor/engine.mjs || exit 2
  engine_tag > build/engine-tag
) || exit 2
BUILD_ID=$(./build-id.sh "$wp/wp-content")
printf 'export default %s;\n' "\"$BUILD_ID\"" > build/build-id.js
# The input recorder recomputes the content hash from this tree and the exact WOO value.
printf '%s\n' "${WOO-}" > build/build-woo
echo "build-id $BUILD_ID"

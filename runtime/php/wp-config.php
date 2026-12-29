<?php
/**
 * wp-config.php for the B2 spike. The database is D1 (see wp-content/db.php).
 * A deploy sets its keys through the WP_SALT Worker secret (see index.js).
 */
// installer-gate:begin
// The browser installer (wp-admin/install.php) is refused, on a new site and on an installed one. A site is
// installed only by the operator: POST /_install with the spike token (index.js), which calls wp_install() itself
// and never runs that script. Before this, a new site with an empty database served the installer to anyone, and
// the first visitor could make the admin account. The check reads the script PHP runs, not the URL: many spellings
// of the URL reach the same file (an encoded letter, a path after the name, a backslash), and all of them load this
// file first, through wp-load.php. tests/installer-gate-test.php; tests/deploy-flow-e2e.sh on the built site.
$pf_entry_scripts = array( (string) ( get_included_files()[0] ?? '' ), (string) ( $_SERVER['SCRIPT_FILENAME'] ?? '' ) );
foreach ( $pf_entry_scripts as $pf_entry ) {
	$pf_entry = str_replace( '\\', '/', $pf_entry );
	if ( 0 === strcasecmp( basename( $pf_entry ), 'install.php' ) && 0 === strcasecmp( basename( dirname( $pf_entry ) ), 'wp-admin' ) ) {
		if ( ! headers_sent() ) {
			http_response_code( 403 );
			header( 'Content-Type: text/plain; charset=utf-8' );
			header( 'Cache-Control: no-store' );
		}
		echo "This site is not installed from the browser. Its operator installs it.\n";
		exit;
	}
}
unset( $pf_entry_scripts, $pf_entry );
// installer-gate:end
define( 'DB_USER', '' );
define( 'DB_PASSWORD', '' );
define( 'DB_HOST', '' );
define( 'DB_CHARSET', 'utf8mb4' );
define( 'DB_COLLATE', '' );

// AST translation cache (issue #173): on by default. Turn it off per request
// with the x-ast-cache-off header (same-binary A/B, no redeploy), or
// permanently with the BOOTSTRAP_AST_CACHE=off environment variable. Defined
// before wp-settings.php loads wp-content/db.php, so the driver sees it.
if ( ! defined( 'BOOTSTRAP_AST_CACHE' ) ) {
	if ( ! empty( $_SERVER['HTTP_X_AST_CACHE_OFF'] ) || 'off' === getenv( 'BOOTSTRAP_AST_CACHE' ) ) {
		define( 'BOOTSTRAP_AST_CACHE', 'off' );
	}
}

// The Worker writes wp-runtime.php at boot: keys derived from its WP_SALT secret,
// and WP_HOME from the request origin. Without it (local only) fixed keys apply.
if ( file_exists( __DIR__ . '/wp-runtime.php' ) ) {
	require __DIR__ . '/wp-runtime.php';
}
// Hyperdrive's login database can differ from the origin schema. Read the
// selected schema on this request's bridge connection before WordPress boots.
if ( defined( 'PAGEFEATHER_HYPERDRIVE' ) && PAGEFEATHER_HYPERDRIVE ) {
	$pf_schema_reply = json_decode( post_message_to_js( '{"mysql":"SELECT DATABASE()"}' ), true );
	$pf_database = $pf_schema_reply['rows'][0][0] ?? null;
	if ( is_array( $pf_database ) && isset( $pf_database['$b'] ) ) {
		$pf_database = base64_decode( $pf_database['$b'], true );
	}
	if ( empty( $pf_schema_reply['ok'] ) || ! is_string( $pf_database ) || '' === $pf_database ) {
		// #4916: name the database error where errors show (a local run). A deploy sets WP_DEBUG to false.
		$pf_why = '';
		if ( ( ! defined( 'WP_DEBUG' ) || WP_DEBUG ) && ! empty( $pf_schema_reply['error'] ) ) {
			$pf_why = ' Database error ' . (int) ( $pf_schema_reply['errno'] ?? 0 ) . ': ' . $pf_schema_reply['error'];
		}
		throw new RuntimeException( 'Hyperdrive could not read the selected database.' . $pf_why );
	}
	define( 'DB_NAME', $pf_database );
	unset( $pf_schema_reply, $pf_database );
} elseif ( ! defined( 'DB_NAME' ) ) {
	define( 'DB_NAME', 'wordpress' );
}
// In the checkout Container there is no wp-runtime.php. The Worker passes
// WP_SALT and the switches as environment variables; the keys are derived the
// same way as in index.js (SHA-256 of WP_SALT:NAME), so cookies, nonces and
// cart sessions are valid on both sides.
if ( getenv( 'WP_SALT' ) ) {
	foreach ( array( 'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT' ) as $skyphusion_key ) {
		defined( $skyphusion_key ) || define( $skyphusion_key, hash( 'sha256', getenv( 'WP_SALT' ) . ':' . $skyphusion_key ) );
	}
	defined( 'WP_DEBUG' ) || define( 'WP_DEBUG', false );
	getenv( 'R2_UPLOADS' ) && ! defined( 'R2_UPLOADS' ) && define( 'R2_UPLOADS', true );
	getenv( 'CF_IMAGES' ) && ! defined( 'CF_IMAGES' ) && define( 'CF_IMAGES', true );
	if ( ! defined( 'WP_HOME' ) && ! empty( $_SERVER['HTTP_HOST'] ) ) {
		define( 'WP_HOME', 'https://' . $_SERVER['HTTP_HOST'] );
	}
	// Requests come through the Worker over HTTPS.
	$_SERVER['HTTPS'] = 'on';
}
foreach ( array( 'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT' ) as $skyphusion_key ) {
	if ( ! defined( $skyphusion_key ) ) {
		define( $skyphusion_key, 'local-spike-only-' . $skyphusion_key );
	}
}

// Approach A: Free and Paid share one MySQL database with different prefixes.
$table_prefix = getenv( 'WP_TABLE_PREFIX' ) ?: 'wp_';

// WooCommerce writes log files under uploads/wc-logs. Uploads live in R2, so
// every log line was an R2 read and write: about 30 calls and 15 s of each
// checkout (measured 2026-11-04). Logs go to local disk instead.
define( 'WC_LOG_DIR', '/tmp/wc-logs/' );

// No wp-runtime.php, so nothing has named the origin. Use this request's host.
// There is no default port: run.sh sets SITE_ORIGIN, and the Worker writes
// WP_HOME from that. A hard-coded port would be the wrong server (#839).
if ( ! defined( 'WP_HOME' ) && ! empty( $_SERVER['HTTP_HOST'] ) ) {
	define( 'WP_HOME', ( ! empty( $_SERVER['HTTPS'] ) && 'off' !== $_SERVER['HTTPS'] ? 'https' : 'http' ) . '://' . $_SERVER['HTTP_HOST'] );
}
if ( ! defined( 'WP_SITEURL' ) && defined( 'WP_HOME' ) ) {
	define( 'WP_SITEURL', WP_HOME );
}
// wp-runtime.php sets WP_DEBUG to false on a deploy. Locally, errors show.
if ( ! defined( 'WP_DEBUG' ) ) {
	define( 'WP_DEBUG', true );
}
define( 'WP_DEBUG_DISPLAY', WP_DEBUG );
define( 'DISABLE_WP_CRON', true );
define( 'AUTOMATIC_UPDATER_DISABLED', true );
// Issue #578. wp-admin loads each core script as its own static file, not through
// load-scripts.php and load-styles.php. PHP's files hold no core .js (build.sh): the static
// copies are served by Workers static assets. load-scripts.php reads each script from PHP's
// files, so it answered one newline per script, and wp-admin had no jQuery. A static file needs
// no PHP request. Core turns concatenation off on every public page already, and with
// SCRIPT_DEBUG.
define( 'CONCATENATE_SCRIPTS', false );
// #605: assets/_headers gives those static files a one year browser cache.
// max-age=0 made the editor revalidate each script. The version query is the key.
// Outbound HTTP goes through the Worker (wp-content/mu-plugins/http-bridge.php,
// issue #26). With HTTP_BRIDGE=off the Worker defines WP_HTTP_BLOCK_EXTERNAL in
// wp-runtime.php instead, as before: PHP has no sockets, so a request fails fast.

if ( ! defined( 'ABSPATH' ) ) {
	define( 'ABSPATH', __DIR__ . '/' );
}
require_once ABSPATH . 'wp-settings.php';

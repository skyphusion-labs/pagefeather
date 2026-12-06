<?php
/**
 * wp-config.php for spike C1: WordPress + WooCommerce in a Container.
 * The database is a SQLite file on the container disk (/data), replicated to
 * R2 by Litestream. The Worker passes WP_SALT and switches as environment vars.
 */
// installer-gate:begin
// The browser installer (wp-admin/install.php) is refused, on a new site and on an installed one. A site is
// installed only by the operator: POST /_install with the spike token (index.js), or in the container by
// install.php at the site root, run by the entrypoint. Neither runs that script. Before this, a new site with an empty database served the installer to anyone, and
// the first visitor could make the admin account. The check reads the script PHP runs, not the URL: many spellings
// of the URL reach the same file (an encoded letter, a path after the name, a backslash), and all of them load this
// file first, through wp-load.php. The same gate as spikes/b2-wordpress/php/wp-config.php; spikes/b2-wordpress/tests/installer-gate-test.php tests both.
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
define( 'DB_NAME', 'wordpress' );
define( 'DB_USER', '' );
define( 'DB_PASSWORD', '' );
define( 'DB_HOST', '' );
define( 'DB_CHARSET', 'utf8mb4' );
define( 'DB_COLLATE', '' );
define( 'DB_DIR', '/data/' );
define( 'DB_FILE', 'wordpress.sqlite' );

foreach ( array( 'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT' ) as $skyphusion_key ) {
	define( $skyphusion_key, hash( 'sha256', (string) getenv( 'WP_SALT' ) . ':' . $skyphusion_key ) );
}
$table_prefix = 'wp_';
// Object cache keys (object-cache.php, when OBJECT_CACHE=apcu).
define( 'WP_CACHE_KEY_SALT', hash( 'sha256', (string) getenv( 'WP_SALT' ) . ':cache' ) );

// Requests come through the Worker over HTTPS; the host is the public one.
$_SERVER['HTTPS'] = 'on';
$skyphusion_host  = getenv( 'PUBLIC_HOST' ) ?: ( $_SERVER['HTTP_HOST'] ?? 'localhost' );
define( 'WP_HOME', 'https://' . $skyphusion_host );
define( 'WP_SITEURL', WP_HOME );

define( 'R2_UPLOADS', (bool) getenv( 'R2_UPLOADS' ) );
define( 'CF_IMAGES', (bool) getenv( 'CF_IMAGES' ) );
define( 'WP_DEBUG', false );
define( 'DISABLE_WP_CRON', true );
define( 'AUTOMATIC_UPDATER_DISABLED', true );
define( 'WP_MEMORY_LIMIT', '256M' );
// WooCommerce writes log files under uploads/wc-logs. Uploads live in R2, so
// every log line was an R2 read and write: about 30 calls and 15 s of each
// checkout (measured 2026-11-04). Logs go to local disk instead.
define( 'WC_LOG_DIR', '/tmp/wc-logs/' );

if ( ! defined( 'ABSPATH' ) ) {
	define( 'ABSPATH', __DIR__ . '/' );
}
require_once ABSPATH . 'wp-settings.php';

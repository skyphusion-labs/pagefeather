<?php
// Run by driver-temp-table.test.mjs (pagefeather#5165): php driver-temp-table.php <WP_CONTENT_DIR> <class-wpdb.php>
// <SQL as JSON> <SQL for D1_PDO alone, as JSON>. The b-dosql chain: class-wpdb.php, db.php, real-transactions.php,
// the driver, D1_PDO.
error_reporting( E_ALL & ~E_DEPRECATED );
function skyphusion_worker_call( $json ) {
	fwrite( STDOUT, '@call ' . $json . "\n" );
	fflush( STDOUT );
	$line = fgets( STDIN );
	return false === $line ? '' : $line;
}
define( 'WP_CONTENT_DIR', $argv[1] );
define( 'WPINC', 'wp-includes' );
define( 'ABSPATH', $argv[1] . '/' );
define( 'WP_DEBUG', false );
define( 'WP_DEBUG_DISPLAY', false );
// The filters of one hook, as far as the test needs them: real-transactions.php sits on 'query'.
function add_filter( $hook, $callback, ...$a ) {
	$GLOBALS['filters'][ $hook ][] = $callback;
	return true;
}
function apply_filters( $hook, $value, ...$a ) {
	foreach ( $GLOBALS['filters'][ $hook ] ?? array() as $callback ) {
		$value = $callback( $value, ...$a );
	}
	return $value;
}
define( 'JS_REAL_TRANSACTIONS', true );
function post_message_to_js( $json ) {
	return skyphusion_worker_call( $json );
}
function has_filter( ...$a ) { return false; }
function do_action( ...$a ) {}
function wp_load_translations_early() {}
function __( $s ) { return $s; }
function is_multisite() { return false; }
function mbstring_binary_safe_encoding( ...$a ) {}
function reset_mbstring_encoding() {}
require $argv[2];
require dirname( __DIR__ ) . '/php/db.php';
require dirname( __DIR__ ) . '/php/real-transactions.php';

global $wpdb;
$wpdb->suppress_errors( true );

foreach ( json_decode( $argv[3], true ) as $sql ) {
	// pagefeather#5233: a comment of 1 MB, which is too long for an argument of the process.
	$return = $wpdb->query( str_replace( '@MB@', str_repeat( 'a', 1 << 20 ), $sql ) );
	fwrite( STDOUT, '@result ' . json_encode( array( 'return' => $return, 'error' => $wpdb->last_error, 'rows' => $wpdb->last_result ) ) . "\n" );
}
foreach ( json_decode( $argv[4], true ) as $sql ) {
	try {
		( new D1_PDO() )->exec( $sql );
		$error = '';
	} catch ( PDOException $e ) {
		$error = $e->getMessage();
	}
	fwrite( STDOUT, '@result ' . json_encode( array( 'error' => $error ) ) . "\n" );
}

<?php
/**
 * #1825 (ernst's review of #2589): the reserved-stock batch on the REAL wp-includes/class-wpdb.php and the REAL
 * runtime/php/hyperdrive-db.php; only skyphusion_worker_call() (the Worker bridge) is a stub. Findings:
 *   1. a batched answer leaves wpdb state as the per-product statement would (last_result, last_query, get_col);
 *   2. a write at the bridge level, through any door (skyphusion_hd_run is what hyperdrive-mysqli.php calls), drops the memo;
 *   3. there is no public filter: a callback on `skyphusion_hd_reply` answers nothing, and writes are never offered;
 *   4. a failed grouped statement prints no database error.
 *
 * Needs a WordPress build for class-wpdb.php: WPDB=/path/to/wp-includes/class-wpdb.php, else runtime/build/wordpress.
 * Without one it SKIPs (exit 0) unless REQUIRE_REAL_WPDB=1. CI does not build WordPress for this step, so it SKIPs there:
 * the same cases at the stub level are in reserved-stock-batch-test.php.
 * Run: WPDB=.../wp-includes/class-wpdb.php php runtime/tests/reserved-stock-wpdb-test.php
 */
$wpdb_file = getenv( 'WPDB' ) ?: __DIR__ . '/../build/wordpress/wp-includes/class-wpdb.php';
if ( ! is_file( $wpdb_file ) ) {
	echo "SKIP: no class-wpdb.php (set WPDB=...)\n";
	exit( getenv( 'REQUIRE_REAL_WPDB' ) ? 1 : 0 );
}
error_reporting( E_ALL & ~E_DEPRECATED );
define( 'ABSPATH', '/x/' ); define( 'WP_DEBUG', false ); define( 'WP_DEBUG_DISPLAY', false );
define( 'DB_USER', 'u' ); define( 'DB_PASSWORD', 'p' ); define( 'DB_NAME', 'n' ); define( 'DB_HOST', 'h' );
define( 'PAGEFEATHER_HYPERDRIVE', true );
$errlog = tempnam( sys_get_temp_dir(), 'rsw' );
ini_set( 'error_log', $errlog );
ini_set( 'log_errors', '1' );
$GLOBALS['f'] = array(); $GLOBALS['hooks_called'] = array();
function add_filter( $h, $cb, $p = 10, $n = 1 ) { $GLOBALS['f'][ $h ][] = $cb; return true; }
function apply_filters( $h, $v, ...$a ) { $GLOBALS['hooks_called'][ $h ] = true; foreach ( $GLOBALS['f'][ $h ] ?? array() as $cb ) { $v = $cb( $v, ...$a ); } return $v; }
function wp_load_translations_early() {} function __( $s ) { return $s; } function is_multisite() { return false; }
$GLOBALS['sent'] = array(); $GLOBALS['fail_group'] = false;
function skyphusion_worker_call( $json ) {
	$m = json_decode( $json, true );
	if ( ! isset( $m['mysql'] ) ) { return '0'; }
	$GLOBALS['sent'][] = $m['mysql'];
	if ( false !== strpos( $m['mysql'], 'GROUP BY' ) ) {
		if ( $GLOBALS['fail_group'] ) { return json_encode( array( 'ok' => false, 'error' => 'boom', 'errno' => 1 ) ); }
		return json_encode( array( 'ok' => true, 'columns' => array( 'product_id', 's' ), 'rows' => array( array( '3', '3' ), array( '7', '4' ), array( '9', '6' ) ) ) );
	}
	if ( preg_match( '/^\s*(INSERT|UPDATE|DELETE)/i', $m['mysql'] ) ) { return json_encode( array( 'ok' => true, 'affected' => 1, 'insert_id' => 0 ) ); }
	return json_encode( array( 'ok' => true, 'columns' => array( 'c' ), 'rows' => array( array( '99' ) ) ) );
}
require $wpdb_file;
require __DIR__ . '/../php/hyperdrive-db.php';
require __DIR__ . '/../php/reserved-stock-batch.php';
$wpdb->show_errors( true ); // as WP_DEBUG_DISPLAY does: print_error() echoes and logs

function posts_form( $pid, $ex ) {
	return "\n\t\t\tSELECT COALESCE( SUM( stock_table.`stock_quantity` ), 0 ) FROM wp_wc_reserved_stock stock_table\n\t\t\tLEFT JOIN wp_posts posts ON stock_table.`order_id` = posts.ID\n\t\t\tWHERE ( posts.post_status IN ( 'wc-checkout-draft', 'wc-pending' ) OR posts.post_status IN ( 'wc-failed', 'wc-processing', 'wc-on-hold', 'wc-completed' ) )\n\t\t\tAND stock_table.`expires` > NOW()\n\t\t\tAND stock_table.`product_id` = $pid\n\t\t\tAND stock_table.`order_id` != $ex\n\t\t\t";
}
$fail = 0;
function ok( $label, $cond, $got = '' ) { global $fail; echo ( $cond ? 'PASS ' : 'FAIL ' ) . $label . ( $cond ? '' : "   got: $got" ) . "\n"; if ( ! $cond ) { $fail++; } }

// A callback on the old public filter answers nothing and is never offered a write.
if ( ! getenv( 'NO_SPOOF' ) ) add_filter( 'skyphusion_hd_reply', static function () { return array( 'ok' => true, 'columns' => array( 'x' ), 'rows' => array( array( 'spoof' ) ) ); } );

$q = posts_form( 3, 0 );
$v = $wpdb->get_var( $q );
ok( '1 first reserved read: the right figure', '3' === $v, var_export( $v, true ) );
ok( '1 count( last_result ) is 1, not the grouped rows', 1 === count( $wpdb->last_result ), (string) count( $wpdb->last_result ) );
ok( '1 last_query is the caller text', $wpdb->last_query === $q );
$wpdb->query( 'UPDATE t SET a=1' );
$col = $wpdb->get_col( posts_form( 3, 0 ) );
ok( '1 get_col on a fresh memo returns one value', array( '3' ) === $col, json_encode( $col ) );

$wpdb->get_var( posts_form( 9, 0 ) );
$n = count( $GLOBALS['sent'] );
skyphusion_hd_run( 'INSERT INTO wp_wc_reserved_stock VALUES (9,5,902)' ); // what hyperdrive-mysqli.php real_query does
$wpdb->get_var( posts_form( 9, 0 ) );
ok( '2 a write through skyphusion_hd_run drops the memo: write plus a new grouped read = 2 statements', 2 === count( $GLOBALS['sent'] ) - $n, (string) ( count( $GLOBALS['sent'] ) - $n ) );

ok( '3 the old public filter is never called', empty( $GLOBALS['hooks_called']['skyphusion_hd_reply'] ) );
$wpdb->get_var( 'SELECT 1' );
$r = $wpdb->query( 'UPDATE wp_options SET option_value = 1' );
ok( '3 a write is not answered by a callback (it reached the bridge: 1 affected)', 1 === $r, var_export( $r, true ) );

$wpdb->query( 'UPDATE t SET a=1' );
$GLOBALS['fail_group'] = true;
$n = count( $GLOBALS['sent'] );
file_put_contents( $errlog, '' );
ob_start();
$v = $wpdb->get_var( posts_form( 3, 0 ) );
$printed = ob_get_clean();
clearstatcache();
ok( '4 a failed grouped statement: the right answer from the per-product statement', '99' === $v && 2 === count( $GLOBALS['sent'] ) - $n, var_export( $v, true ) );
ok( '4 no database error is printed and last_error is empty', '' === $wpdb->last_error && 0 === filesize( $errlog ) && '' === $printed, 'last_error=' . $wpdb->last_error . ' log=' . file_get_contents( $errlog ) );
unlink( $errlog );

echo $fail ? "\n$fail FAILED\n" : "\nALL PASS\n";
exit( $fail ? 1 : 0 );

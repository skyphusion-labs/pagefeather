<?php
/**
 * Issue #4913. The Worker says busy while an earlier delete of a name has not answered. The open for writing
 * must then fail, because PHP ignores a failed put at close.
 * Run: php runtime/tests/r2-pending-delete-test.php
 */

$fail = 0;
function check( $label, $got, $want ) {
	global $fail;
	if ( $got === $want ) {
		echo "ok   $label\n";
		return;
	}
	$fail++;
	echo "FAIL $label\n  got:  " . var_export( $got, true ) . "\n  want: " . var_export( $want, true ) . "\n";
}

$GLOBALS['busy'] = false;
$GLOBALS['puts'] = 0;
function skyphusion_worker_call( $json ) {
	$op = json_decode( $json, true )['r2'];
	if ( 'wait' === $op['op'] ) {
		return json_encode( $GLOBALS['busy'] ? array( 'ok' => true, 'busy' => true ) : array( 'ok' => true ) );
	}
	if ( 'put' === $op['op'] ) {
		++$GLOBALS['puts'];
		return json_encode( array( 'ok' => true ) );
	}
	return json_encode( array( 'ok' => true, 'found' => false ) );
}

define( 'R2_UPLOADS', true );
define( 'WP_CONTENT_DIR', '/wordpress/wp-content' );
function add_filter( $hook, $cb, $prio = 10, $args = 1 ) {
}
function add_action( $hook, $cb, $prio = 10, $args = 1 ) {
}
function wp_die( $m ) {
	throw new RuntimeException( $m );
}
require __DIR__ . '/../php/r2-uploads.php';

$src = tempnam( sys_get_temp_dir(), 'pf' );
file_put_contents( $src, 'abc' );

check( 'write when free', @file_put_contents( 'r2://uploads/a.css', 'abc' ), 3 );
check( 'the file went to the Worker', $GLOBALS['puts'], 1 );

$GLOBALS['busy'] = true;
$GLOBALS['puts'] = 0;
check( 'file_put_contents fails when busy', @file_put_contents( 'r2://uploads/a.css', 'abc' ), false );
check( 'copy fails when busy', @copy( $src, 'r2://uploads/a.css' ), false );
check( 'fopen for append fails when busy', @fopen( 'r2://uploads/a.css', 'a' ), false );
check( 'nothing was sent', $GLOBALS['puts'], 0 );
unlink( $src );

echo $fail ? "\n$fail CASE(S) FAILED\n" : "\nALL CASES PASS\n";
exit( $fail ? 1 : 0 );

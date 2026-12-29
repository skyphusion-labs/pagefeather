<?php
/**
 * Issue #4925. rename() of an R2 file to its own name keeps the file, as on a file system.
 * Run: php runtime/tests/r2-rename-self-test.php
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

// A bucket behind the bridge. A copy with move puts and then deletes, so one key for both loses the file.
$GLOBALS['files']  = array();
$GLOBALS['writes'] = array();
function skyphusion_worker_call( $json ) {
	$op = json_decode( $json, true )['r2'];
	// The Worker's rule (#4949, r2-owned-prefix.mjs): a key with a '..' part is refused.
	foreach ( array( 'key', 'from', 'to' ) as $k ) {
		if ( isset( $op[ $k ] ) && in_array( '..', explode( '/', $op[ $k ] ), true ) ) {
			return json_encode( array( 'ok' => false, 'error' => 'r2 key has a .. part' ) );
		}
	}
	if ( 'head' === $op['op'] ) {
		$found = isset( $GLOBALS['files'][ $op['key'] ] );
		return json_encode( array( 'ok' => true, 'found' => $found, 'size' => 3, 'mtime' => 1 ) );
	}
	if ( 'put' === $op['op'] ) {
		$GLOBALS['writes'][]             = 'put ' . $op['key'];
		$GLOBALS['files'][ $op['key'] ] = base64_decode( $op['body'] );
		return json_encode( array( 'ok' => true ) );
	}
	if ( 'copy' === $op['op'] ) {
		$GLOBALS['writes'][] = 'copy ' . $op['from'] . ' > ' . $op['to'];
		if ( ! isset( $GLOBALS['files'][ $op['from'] ] ) ) {
			return json_encode( array( 'ok' => true, 'found' => false ) );
		}
		$GLOBALS['files'][ $op['to'] ] = $GLOBALS['files'][ $op['from'] ];
		if ( ! empty( $op['move'] ) ) {
			unset( $GLOBALS['files'][ $op['from'] ] );
		}
		return json_encode( array( 'ok' => true, 'found' => true ) );
	}
	return json_encode( array( 'ok' => true ) );
}

// The fallback reservation row (#946) of a file that stays must stay.
class Fake_Db {
	public $options = 'wp_options';
	public $queries = 0;
	public function prepare( $sql, $v ) {
		return $sql;
	}
	public function query( $sql ) {
		++$this->queries;
	}
}
$wpdb = new Fake_Db();

define( 'R2_UPLOADS', true );
define( 'WP_CONTENT_DIR', '/wordpress/wp-content' );
function add_filter( $hook, $cb, $prio = 10, $args = 1 ) {
}
function add_action( $hook, $cb, $prio = 10, $args = 1 ) {
}
require __DIR__ . '/../php/r2-uploads.php';

$a = 'r2://uploads/2026/a.txt';
foreach ( array(
	'the same name'   => $a,
	'a doubled slash' => 'r2://uploads/2026//a.txt',
	'a dot segment'   => 'r2://uploads/./2026/a.txt',
) as $name => $to ) {
	$GLOBALS['files']  = array( 'uploads/2026/a.txt' => 'abc' );
	$GLOBALS['writes'] = array();
	check( "rename to $name is true", rename( $a, $to ), true );
	check( "rename to $name keeps the file", $GLOBALS['files'], array( 'uploads/2026/a.txt' => 'abc' ) );
	check( "rename to $name sends no write", $GLOBALS['writes'], array() );
	check( "rename to $name leaves it visible", file_exists( $a ), true );
	R2_Uploads_Stream::request_clear();
}
check( 'the name reservation stays', $wpdb->queries, 0 );

$GLOBALS['files'] = array();
check( 'rename of a missing file to its own name fails', @rename( $a, $a ), false );

// The head asks the Worker: a found answer that PHP holds is not enough.
$GLOBALS['files'] = array( 'uploads/2026/a.txt' => 'abc' );
R2_Uploads_Stream::request_clear();
clearstatcache(); // or PHP answers file_exists() itself, and no head is cached
check( 'the file is seen first', file_exists( $a ), true );
$GLOBALS['files'] = array(); // removed behind PHP
check( 'rename of a file that is gone to its own name fails', @rename( $a, $a ), false );

// The dot segment is one key for every operation, not for rename alone.
$GLOBALS['writes'] = array();
file_put_contents( 'r2://uploads/./b.txt', 'xy' );
check( 'a write with a dot segment makes the plain key', $GLOBALS['writes'], array( 'put uploads/b.txt' ) );

// #4949: the put runs at close, and PHP 8.3 drops its result, so the open itself must fail.
$GLOBALS['files']  = array( 'uploads/a.txt' => 'abc' );
$GLOBALS['writes'] = array();
R2_Uploads_Stream::request_clear();
clearstatcache();
$dotdot = 'r2://uploads/x/../a.txt';
check( 'an open for writing with a .. part fails', @fopen( $dotdot, 'w' ), false );
check( 'file_put_contents() with a .. part fails', @file_put_contents( $dotdot, 'xy' ), false );
check( 'rename to a .. part fails', @rename( 'r2://uploads/a.txt', $dotdot ), false );
check( 'rename from a .. part fails', @rename( $dotdot, 'r2://uploads/b.txt' ), false );
check( 'nothing is written or lost', array( $GLOBALS['files'], $GLOBALS['writes'] ), array( array( 'uploads/a.txt' => 'abc' ), array() ) );

echo $fail ? "\n$fail CASE(S) FAILED\n" : "\nALL CASES PASS\n";
exit( $fail ? 1 : 0 );

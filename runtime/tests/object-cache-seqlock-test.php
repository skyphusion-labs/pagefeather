<?php
// php runtime/tests/object-cache-seqlock-test.php [path/to/object-cache-js.php]
// skyphusion-labs/pagefeather#2153: posts and post_meta persist across isolates under the SEQLOCK version (runtime/seqlock.mjs),
// read once per request before any data read, salted "s<v>". A group whose row says hot (a write is in flight) stays per request;
// so does a missing table, no row, an error or a hot value that is not exactly 0. Each "request" is a new JS_Object_Cache.

$GLOBALS['store'] = array();
$GLOBALS['ops']   = array();
function post_message_to_js( $json ) {
	$m  = json_decode( $json, true );
	$op = isset( $m['oc'] ) ? $m['oc'] : array();
	$GLOBALS['ops'][] = $op;
	if ( 'get' === $op['op'] ) {
		$out = array();
		foreach ( $op['k'] as $k ) {
			$out[] = array_key_exists( $k, $GLOBALS['store'] ) ? $GLOBALS['store'][ $k ] : null;
		}
		return json_encode( array( 'v' => $out ) );
	}
	if ( 'set' === $op['op'] ) {
		$GLOBALS['store'][ $op['k'] ] = $op['v'];
	}
	return json_encode( array( 'ok' => true, 'n' => 0 ) );
}
function is_multisite() { return false; }
function get_current_blog_id() { return 1; }
function wp_suspend_cache_addition() { return false; }
if ( ! defined( 'ARRAY_N' ) ) {
	define( 'ARRAY_N', 'ARRAY_N' );
}
class Fake_WPDB {
	public $prefix = 'wp_';
	public $rows   = null;     // array of array( grp, v, hot ), or null for "no table"
	public $reads  = 0;
	public $sqls   = array();
	public function suppress_errors( $on = true ) { return false; }
	public function get_results( $sql, $mode = null ) {
		$this->sqls[] = $sql;
		if ( false !== strpos( $sql, 'skyph_cache_seq' ) ) {
			++$this->reads;
			return $this->rows;
		}
		return array();
	}
}
$GLOBALS['wpdb'] = new Fake_WPDB();
define( 'JS_OBJECT_CACHE_PERSIST_GROUPS', 'theme_json' );
define( 'JS_OBJECT_CACHE_TTL', 10 );
define( 'JS_OBJECT_CACHE_SEQLOCK', 'posts,post_meta' );
$GLOBALS['transient_rows'] = array();
function skyphusion_transient_rows( array $names ) { return array(); }
function skyphusion_transient_put( $n, $v ) { return true; }
function skyphusion_transient_delete( array $names ) { return 0; }
require isset( $argv[1] ) ? $argv[1] : __DIR__ . '/../php/object-cache-js.php';

$fail = 0;
function check( $label, $cond ) {
	global $fail;
	echo ( $cond ? 'ok   ' : 'FAIL ' ) . $label . "\n";
	$fail += $cond ? 0 : 1;
}
function group_ops( $g ) {
	return count( array_filter( $GLOBALS['ops'], function ( $op ) use ( $g ) {
		foreach ( (array) ( isset( $op['k'] ) ? ( is_array( $op['k'] ) ? $op['k'] : array( $op['k'] ) ) : array() ) as $k ) {
			if ( 0 === strpos( (string) $k, $g . "\0" ) ) {
				return true;
			}
		}
		return false;
	} ) );
}
$wpdb = $GLOBALS['wpdb'];
$post = (object) array( 'ID' => 5, 'post_title' => 'A' );

// Version 7, not hot. Request 1 (isolate X): a miss, then the post is cached.
$wpdb->rows = array( array( 'posts', '7', '0' ), array( 'post_meta', '7', '0' ) );
$x = new JS_Object_Cache();
$found = null;
$x->get( 5, 'posts', false, $found );
$x->set( 5, $post, 'posts' );
check( 'request 1: ONE statement reads the signal (both groups)', 1 === $wpdb->reads );
check( 'request 1: the read is the seqlock statement, whole', 'SELECT grp, v, (hot_until > CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED)) AS hot FROM wp_skyph_cache_seq' === $wpdb->sqls[0] );
check( 'request 1: the post reaches the shared store under the salt s7 (not v7)', array_key_exists( "posts\0s7\x005", $GLOBALS['store'] ) && ! array_key_exists( "posts\0v7\x005", $GLOBALS['store'] ) );
$x->get( 5, 'post_meta', false, $found );
check( 'request 1: post_meta in the same request reads nothing more', 1 === $wpdb->reads );

// Request 2, isolate Y, same version: a HIT across isolates.
$GLOBALS['ops'] = array();
$y   = new JS_Object_Cache();
$got = $y->get( 5, 'posts', false, $found );
check( 'request 2: a hit from the shared store, the same post', is_object( $got ) && 'A' === $got->post_title && true === $found );

// A write began: the group is hot at version 8. Request 3 must NOT read the shared store, and must not store.
$wpdb->rows     = array( array( 'posts', '8', '1' ), array( 'post_meta', '7', '0' ) );
$GLOBALS['ops'] = array();
$z   = new JS_Object_Cache();
$got = $z->get( 5, 'posts', false, $found );
$z->set( 5, (object) array( 'ID' => 5, 'post_title' => 'B' ), 'posts' );
check( 'hot: no read of the shared store for posts', false === $got && false === $found );
check( 'hot: nothing stored for posts', 0 === group_ops( 'posts' ) );
$m = $z->get( 5, 'post_meta', false, $found );
check( 'hot posts does not make post_meta hot: it is still read from the store (version 7)', group_ops( 'post_meta' ) >= 1 );

// After the write: version 9, not hot. The old s7 entry is never asked for.
$wpdb->rows     = array( array( 'posts', '9', '0' ), array( 'post_meta', '7', '0' ) );
$GLOBALS['ops'] = array();
$w   = new JS_Object_Cache();
$got = $w->get( 5, 'posts', false, $found );
check( 'after the write: a miss, never the old post (the key moved to s9)', false === $got && false === $found && false === strpos( json_encode( $GLOBALS['ops'] ), json_encode( "posts\0s7\0" ) ) );

// No table, no row, an error, a hot value that is not exactly 0: per request, nothing sent for the group.
foreach ( array( 'no table' => null, 'no row' => array(), 'row without hot' => array( array( 'posts', '9' ) ), 'hot is null' => array( array( 'posts', '9', null ) ), 'hot is 2' => array( array( 'posts', '9', '2' ) ), 'hot is empty' => array( array( 'posts', '9', '' ) ), 'v not a number' => array( array( 'posts', 'x', '0' ) ) ) as $label => $rows ) {
	$wpdb->rows     = $rows;
	$GLOBALS['ops'] = array();
	$n = new JS_Object_Cache();
	$n->get( 5, 'posts', false, $found );
	$n->set( 5, $post, 'posts' );
	check( "$label: posts stay per request (nothing sent to the shared store)", 0 === group_ops( 'posts' ) );
}

// x-oc-off: no read of the signal, no shared store.
$wpdb->rows   = array( array( 'posts', '9', '0' ) );
$wpdb->reads  = 0;
$_SERVER['HTTP_X_OC_OFF'] = '1';
$GLOBALS['ops'] = array();
$o = new JS_Object_Cache();
$o->get( 5, 'posts', false, $found );
unset( $_SERVER['HTTP_X_OC_OFF'] );
check( 'x-oc-off: the signal is not read and the shared store is not asked', 0 === $wpdb->reads && 0 === group_ops( 'posts' ) );

// Other groups never touch the signal: a user, a comment, a Woo group stay per request.
$wpdb->rows = array( array( 'posts', '9', '0' ), array( 'post_meta', '9', '0' ) );
$wpdb->reads = 0;
$GLOBALS['ops'] = array();
$u = new JS_Object_Cache();
foreach ( array( 'users', 'user_meta', 'comment', 'orders', 'wc_session_id', 'terms', 'options' ) as $g ) {
	$u->set( 1, array( 1 ), $g );
	$u->get( 1, $g, false, $found );
}
check( 'users, user_meta, comment, orders, wc_*, terms, options: no signal read, nothing stored', 0 === $wpdb->reads && 0 === count( array_filter( $GLOBALS['ops'], function ( $op ) { return 'set' === $op['op']; } ) ) );

// Off (no JS_OBJECT_CACHE_SEQLOCK) is covered by the other object cache tests: this file defines it for the whole run.
echo $fail ? "$fail failing check(s)\n" : "all checks pass\n";
exit( $fail ? 1 : 0 );

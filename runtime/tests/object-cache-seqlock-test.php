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
define( 'JS_OBJECT_CACHE_SEQLOCK', 'posts,post_meta,options' ); // #2200: what index.js defines from SEQ_GROUPS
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
foreach ( array( 'users', 'user_meta', 'comment', 'orders', 'wc_session_id', 'terms', 'site-options' ) as $g ) {
	$u->set( 1, array( 1 ), $g );
	$u->get( 1, $g, false, $found );
}
check( 'users, user_meta, comment, orders, wc_*, terms, site-options: no signal read, nothing stored (O9)', 0 === $wpdb->reads && 0 === count( array_filter( $GLOBALS['ops'], function ( $op ) { return 'set' === $op['op']; } ) ) );

// ---- #2200: options (alloptions, notoptions, a single option) under the same signal ----------------------------------------------------
function opt_keys() {
	$k = array();
	foreach ( $GLOBALS['store'] as $key => $v ) {
		if ( 0 === strpos( (string) $key, "options\0" ) ) {
			$k[] = $key;
		}
	}
	return $k;
}
function set_ops( $g = null ) {
	return array_values( array_filter( $GLOBALS['ops'], function ( $op ) use ( $g ) { return 'set' === $op['op'] && ( null === $g || 0 === strpos( (string) $op['k'], $g . "\0" ) ); } ) );
}
$GLOBALS['store'] = array();
$wpdb->rows       = array( array( 'posts', '7', '0' ), array( 'post_meta', '7', '0' ), array( 'options', '12', '0' ) );
$wpdb->reads      = 0;
$GLOBALS['ops']   = array();
$alloptions       = array( 'siteurl' => 'https://example.test', 'blogname' => 'B' );
$p1               = new JS_Object_Cache();
$p1->get( 'alloptions', 'options', false, $found );
$p1->set( 'alloptions', $alloptions, 'options' );
$p1->set( 'notoptions', array( 'nope' => true ), 'options' );
$p1->set( 'single_opt', 'v1', 'options' );
check( 'options: ONE statement reads the signal and the first options read comes after it (O2)', 1 === $wpdb->reads && 'options' === ( isset( $GLOBALS['ops'][0]['k'][0] ) ? explode( "\0", $GLOBALS['ops'][0]['k'][0] )[0] : '' ) && false !== strpos( $wpdb->sqls[0], 'skyph_cache_seq' ) );
check( 'options: alloptions, notoptions and a single option reach the shared store under s12 (never v12)', array( "options\0s12\0alloptions", "options\0s12\0notoptions", "options\0s12\0single_opt" ) === opt_keys() );
$GLOBALS['ops'] = array();
$p2             = new JS_Object_Cache();
$got            = $p2->get( 'alloptions', 'options', false, $found );
check( 'options: another isolate, same version: a hit, the same array', true === $found && $got === $alloptions );
$sets = set_ops( 'options' );
check( 'options: a hit sets nothing', 0 === count( $sets ) );
// known miss (#643): a name that is inside alloptions, or inside notoptions, is answered with no bridge call
$GLOBALS['ops'] = array();
$p2->get( 'blogname', 'options', false, $found );
$p2->get( 'siteurl', 'options', false, $found );
check( 'options: a single read of a name that is in alloptions sends no op (known miss under the seqlock salt too)', 0 === count( $GLOBALS['ops'] ) && false === $found );
$p2->set( 'notoptions', array( 'nope' => true ), 'options' );
$GLOBALS['ops'] = array();
$p2->get( 'nope', 'options', false, $found );
check( 'options: a name in notoptions sends no op', 0 === count( $GLOBALS['ops'] ) );
// a name that is in neither goes to the store, once
$GLOBALS['ops'] = array();
$p2->get( 'plugin_x', 'options', false, $found );
check( 'options: a single option that is in neither is asked from the store once', 1 === count( $GLOBALS['ops'] ) );
// a write moved the version to 13: the s12 values are never asked for
$wpdb->rows     = array( array( 'posts', '7', '0' ), array( 'post_meta', '7', '0' ), array( 'options', '13', '0' ) );
$GLOBALS['ops'] = array();
$p3             = new JS_Object_Cache();
$got            = $p3->get( 'alloptions', 'options', false, $found );
check( 'options: after the version moved, alloptions is a miss and the old key is not asked for', false === $got && false === strpos( json_encode( $GLOBALS['ops'] ), 's12' ) && false !== strpos( json_encode( $GLOBALS['ops'] ), 's13' ) );
// hot: per request, nothing sent, nothing asked
$wpdb->rows     = array( array( 'posts', '7', '0' ), array( 'post_meta', '7', '0' ), array( 'options', '14', '1' ) );
$GLOBALS['ops'] = array();
$p4             = new JS_Object_Cache();
$p4->get( 'alloptions', 'options', false, $found );
$p4->set( 'alloptions', $alloptions, 'options' );
$p4->set( 'single_opt', 'v2', 'options' );
check( 'options: while a write is in flight (hot) nothing is asked and nothing is stored for options', 0 === group_ops( 'options' ) );
$p4->get( 'single_opt', 'options', false, $found );
check( 'options: and the request still reads its own set value', true === $found );
// the table has the two old rows only (the options row is not installed yet): options stay per request, posts still persist
$wpdb->rows     = array( array( 'posts', '7', '0' ), array( 'post_meta', '7', '0' ) );
$GLOBALS['ops'] = array();
$p5             = new JS_Object_Cache();
$p5->get( 'alloptions', 'options', false, $found );
$p5->set( 'alloptions', $alloptions, 'options' );
$p5->get( 5, 'posts', false, $found );
check( 'options: no options row: per request (nothing sent), and posts are unaffected', 0 === group_ops( 'options' ) && group_ops( 'posts' ) >= 1 );
// no table, an error, a bad hot value: per request
foreach ( array( 'no table' => null, 'no row' => array(), 'hot is 2' => array( array( 'options', '9', '2' ) ), 'hot is null' => array( array( 'options', '9', null ) ), 'v not a number' => array( array( 'options', 'x', '0' ) ) ) as $label => $rows ) {
	$wpdb->rows     = $rows;
	$GLOBALS['ops'] = array();
	$n              = new JS_Object_Cache();
	$n->get( 'alloptions', 'options', false, $found );
	$n->set( 'alloptions', $alloptions, 'options' );
	check( "options, $label: per request, nothing sent to the shared store", 0 === group_ops( 'options' ) );
}
// x-oc-off: the signal is not read and options are not asked for
$wpdb->rows               = array( array( 'options', '15', '0' ) );
$wpdb->reads              = 0;
$_SERVER['HTTP_X_OC_OFF'] = '1';
$GLOBALS['ops']           = array();
$o2                       = new JS_Object_Cache();
$o2->get( 'alloptions', 'options', false, $found );
unset( $_SERVER['HTTP_X_OC_OFF'] );
check( 'options, x-oc-off: no signal read, no shared store', 0 === $wpdb->reads && 0 === group_ops( 'options' ) );

// O5: a hard time bound on every key under the signal, whatever the caller (or the default) says; a key not under it keeps its own
$wpdb->rows     = array( array( 'posts', '7', '0' ), array( 'post_meta', '7', '0' ), array( 'options', '16', '0' ) );
$GLOBALS['ops'] = array();
$t1             = new JS_Object_Cache();
$t1->get( 'alloptions', 'options', false, $found );
foreach ( array( 3600, 0, 5, 10, 11, -3 ) as $i => $expire ) {
	$t1->set( 'k' . $i, 'v', 'options', $expire );
	$t1->set( $i, array( 1 ), 'posts', $expire );
}
$ttls = array_map( function ( $op ) { return $op['ttl']; }, set_ops() );
check( 'O5: caller expiry 3600, 0, 5, 10, 11, -3 become 10, 10, 5, 10, 10, 10 for options AND posts', array( 10, 10, 10, 10, 5, 5, 10, 10, 10, 10, 10, 10 ) === $ttls );
$GLOBALS['ops'] = array();
$t1->set( 'tj', 'v', 'theme_json', 3600 );
$ttls2 = array_map( function ( $op ) { return $op['ttl']; }, set_ops() );
check( 'O5: a key that is not under the signal keeps its expiry', array() === $ttls2 || array( 3600 ) === $ttls2 ); // theme_json is not in this test's persist list when the group is not allowlisted; either way it is never clamped to 10

// Off (no JS_OBJECT_CACHE_SEQLOCK) is covered by the other object cache tests: this file defines it for the whole run.
echo $fail ? "$fail failing check(s)\n" : "all checks pass\n";
exit( $fail ? 1 : 0 );

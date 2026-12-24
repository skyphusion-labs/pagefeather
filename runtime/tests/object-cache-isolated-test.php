<?php
// php runtime/tests/object-cache-isolated-test.php
//
// The approach-A object cache (issue #218). On A there are many Worker isolates,
// each with its own Map, all writing the shared MySQL, so a write in one isolate
// never purges another's Map. The drop-in therefore persists ONLY an allowlist of
// cross-isolate-safe groups; everything else, above all the WooCommerce correctness
// groups, stays per request. This proves that posture with a stubbed bridge (no DB):
// which groups reach the persistent store, the bounded TTL, the salted-group
// override, and the spike-gated force-off. b-dosql keeps its posture (persist_allow
// stays null) and is covered by its own live tests.

$GLOBALS['oc_ops'] = array();
// Stub the php-wasm bridge: record each object-cache op, answer gets as all-miss.
function post_message_to_js( $json ) {
	$m  = json_decode( $json, true );
	$op = isset( $m['oc'] ) ? $m['oc'] : array();
	$GLOBALS['oc_ops'][] = $op;
	if ( isset( $op['op'] ) && 'get' === $op['op'] ) {
		return json_encode( array( 'v' => array_fill( 0, count( $op['k'] ), null ) ) );
	}
	return json_encode( array( 'ok' => true, 'n' => 0 ) );
}
function is_multisite() { return false; }
function get_current_blog_id() { return 1; }
function wp_suspend_cache_addition() { return false; }

define( 'JS_OBJECT_CACHE_PERSIST_GROUPS', 'options,terms' );
define( 'JS_OBJECT_CACHE_TTL', 7 );

require __DIR__ . '/../php/object-cache-js.php';

$fail = 0;
function check( $label, $cond ) {
	global $fail;
	if ( $cond ) { echo "ok   $label\n"; return; }
	$fail++; echo "FAIL $label\n";
}
function reset_ops() { $GLOBALS['oc_ops'] = array(); }
function ops_of( $type ) {
	return array_values( array_filter( $GLOBALS['oc_ops'], function ( $o ) use ( $type ) {
		return isset( $o['op'] ) && $o['op'] === $type;
	} ) );
}

$oc = new JS_Object_Cache();

// 1. An allowlisted group is persistent, and a zero-expire set takes the bounded TTL.
reset_ops();
$oc->set( 'a', 'v1', 'terms' );
$sets = ops_of( 'set' );
check( 'an allowlisted group (terms) reaches the persistent store', 1 === count( $sets ) );
check( 'a zero-expire persistent set takes the bounded TTL (7)', $sets && 7 === $sets[0]['ttl'] );

// 2. THE CORRECTNESS RULE: a WooCommerce group is NEVER persisted on approach A.
reset_ops();
$oc->set( 'sess', 'v2', 'woocommerce_sessions' );
check( 'a WooCommerce group set never reaches the persistent store', 0 === count( ops_of( 'set' ) ) );
reset_ops();
$oc->get( 'missing', 'woocommerce_sessions' );
check( 'a WooCommerce group get never reaches the persistent store', 0 === count( ops_of( 'get' ) ) );

// 3. An allowlisted group read (not in the per-request array) does reach the store.
reset_ops();
$oc->get( 'b', 'terms' );
check( 'an allowlisted group get reaches the persistent store', 1 === count( ops_of( 'get' ) ) );

// 3b. #491: options NEVER persist on approach A, though the allowlist above names it. A stale
// alloptions across isolates (Map or KV), then a form re-save, is a lost update.
reset_ops();
$oc->set( 'alloptions', array( 'blogdescription' => 'x' ), 'options' );
$oc->get( 'alloptions', 'options' );
$oc->set( 'notoptions', array(), 'options' );
$oc->delete( 'alloptions', 'options' );
check( '#491: no options set, get or delete reaches the cross-request store', 0 === count( $GLOBALS['oc_ops'] ) );
$oc->set( 'k', 'v', 'options' );
check( '#491: an options get in the same request returns the value it set', 'v' === $oc->get( 'k', 'options' ) );
$oc->set_group_salt( 'options', 'cafe' );
reset_ops();
$oc->set( 'k2', 'v', 'options' );
check( '#491: a salt does not make options persistent either', 0 === count( ops_of( 'set' ) ) );

// 4. A salted group persists even when it is not on the allowlist, keyed by the salt.
$oc->set_group_salt( 'woocommerce_cart', 'deadbeef' );
reset_ops();
$oc->set( 'x', 'v3', 'woocommerce_cart' );
$salted = ops_of( 'set' );
check( 'a salted non-allowlisted group becomes persistent', 1 === count( $salted ) );
check( 'the salted key carries the salt', $salted && false !== strpos( $salted[0]['k'], 'deadbeef' ) );

// 5. The spike-gated force-off makes every group per-request on this binary.
$_SERVER['HTTP_X_OC_OFF'] = '1';
$off = new JS_Object_Cache();
reset_ops();
$off->set( 'a', 'v', 'terms' );
check( 'x-oc-off forces an allowlisted group off the persistent store', 0 === count( ops_of( 'set' ) ) );
check( '#4027: a set under x-oc-off drops the stored entry', 1 === count( ops_of( 'del' ) ) && "terms\0a" === ops_of( 'del' )[0]['k'][0] );
reset_ops();
$off->delete( 'a', 'terms' );
check( '#4027: a delete under x-oc-off reaches the store', 1 === count( ops_of( 'del' ) ) && "terms\0a" === ops_of( 'del' )[0]['k'][0] );
reset_ops();
check( '#4027: a replace under x-oc-off of a key not read this request still answers false', false === $off->replace( 'gone', 'v', 'terms' ) );
check( '#4027: and drops the stored entry', 1 === count( ops_of( 'del' ) ) );
reset_ops();
$off->incr( 'n', 1, 'terms' );
check( '#4027: an incr under x-oc-off of a key not read this request drops the stored entry', 1 === count( ops_of( 'del' ) ) );
reset_ops();
$off->add( 'fill', 'v', 'terms' );
check( '#4027: an add under x-oc-off (a fill) makes no call', 0 === count( $GLOBALS['oc_ops'] ) );
reset_ops();
$off->set( 's', 'v', 'woocommerce_sessions' );
$off->delete( 's', 'woocommerce_sessions' );
check( '#4027: a group that is never stored makes no call under x-oc-off', 0 === count( $GLOBALS['oc_ops'] ) );
reset_ops();
$off->get( 'z', 'terms' );
check( '#4027: a get under x-oc-off reads nothing from the store', 0 === count( $GLOBALS['oc_ops'] ) );
unset( $_SERVER['HTTP_X_OC_OFF'] );

echo $fail ? "\n$fail failing check(s)\n" : "\nall checks pass\n";
exit( $fail ? 1 : 0 );

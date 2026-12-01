<?php
/**
 * #1078: php/wc-admin-preload.php, with WordPress stubbed.
 *   1. wc-admin (the setup wizard route) preloads the shared paths and the wizard paths; any other wc-admin route only
 *      the shared paths; the orders screen the shared paths.
 *   2. The product list, product edit and product new screens, and every other screen, preload nothing.
 *   3. A user without manage_woocommerce gets nothing (no REST dispatch at all).
 *   4. The answers go to wp-api-fetch as one inline script, after it, once.
 *   5. A path that throws is skipped, the rest still go; nothing preloaded adds no script.
 *   6. The filter can change the list.
 * Run: php spikes/b2-wordpress/tests/wc-admin-preload-test.php
 */
$GLOBALS['actions'] = array();
$GLOBALS['cap']     = true;
$GLOBALS['screen']  = null;
$GLOBALS['dispatched'] = array();
$GLOBALS['scripts'] = array();
$GLOBALS['throw_on'] = null;
$GLOBALS['filter'] = null;
function add_action( $h, $cb, $prio = 10 ) { $GLOBALS['actions'][ $h ] = array( $cb, $prio ); }
function current_user_can( $c ) { return $GLOBALS['cap'] && 'manage_woocommerce' === $c; }
function get_current_screen() { return $GLOBALS['screen']; }
function sanitize_text_field( $s ) { return $s; }
function wp_unslash( $s ) { return $s; }
function apply_filters( $h, $v ) { return ( 'pf_wc_admin_preload_paths' === $h && $GLOBALS['filter'] ) ? call_user_func( $GLOBALS['filter'], $v ) : $v; }
function rest_preload_api_request( $memo, $path ) {
	$GLOBALS['dispatched'][] = $path;
	if ( $GLOBALS['throw_on'] === $path ) { throw new RuntimeException( 'boom' ); }
	$memo[ $path ] = array( 'body' => array( 'path' => $path ), 'headers' => array() );
	return $memo;
}
function wp_json_encode( $v ) { return json_encode( $v ); }
function wp_add_inline_script( $handle, $js, $where ) { $GLOBALS['scripts'][] = array( $handle, $js, $where ); return true; }
require __DIR__ . '/../php/wc-admin-preload.php';

$fails = 0;
function ok( $label, $cond ) { global $fails; echo ( $cond ? 'PASS ' : 'FAIL ' ) . $label . "\n"; if ( ! $cond ) { $fails++; } }
function run( $screen_id, $page = '', $route = '', $cap = true ) {
	$GLOBALS['screen'] = (object) array( 'id' => $screen_id );
	$GLOBALS['cap'] = $cap; $GLOBALS['dispatched'] = array(); $GLOBALS['scripts'] = array();
	$_GET = array( 'page' => $page, 'path' => $route );
	if ( '' === $page ) { unset( $_GET['page'] ); }
	if ( '' === $route ) { unset( $_GET['path'] ); }
	call_user_func( $GLOBALS['actions']['admin_enqueue_scripts'][0] );
	return $GLOBALS['dispatched'];
}

ok( 'hooks admin_enqueue_scripts', isset( $GLOBALS['actions']['admin_enqueue_scripts'] ) );
ok( 'after the app registers its scripts (priority 20)', 20 === $GLOBALS['actions']['admin_enqueue_scripts'][1] );

$wizard = run( 'woocommerce_page_wc-admin', 'wc-admin', '/setup-wizard' );
ok( 'wizard: 16 paths', 16 === count( $wizard ) );
ok( 'wizard: the wizard paths are there', in_array( '/wc-analytics/data/countries', $wizard, true ) && in_array( '/wc-admin/onboarding/profile', $wizard, true ) );
ok( 'wizard: the shared paths are there', in_array( '/wc-admin/onboarding/tasks', $wizard, true ) );
ok( 'wizard: the answers go to wp-api-fetch, after, once', 1 === count( $GLOBALS['scripts'] ) && 'wp-api-fetch' === $GLOBALS['scripts'][0][0] && 'after' === $GLOBALS['scripts'][0][2] );
ok( 'wizard: the script installs the preloading middleware', false !== strpos( $GLOBALS['scripts'][0][1], 'createPreloadingMiddleware(' ) && false !== strpos( $GLOBALS['scripts'][0][1], 'onboarding\/tasks' ) );

$dash = run( 'woocommerce_page_wc-admin', 'wc-admin', '/' );
ok( 'wc-admin, another route: the shared paths only (6)', 6 === count( $dash ) && ! in_array( '/wc-analytics/data/countries', $dash, true ) );
$dash2 = run( 'woocommerce_page_wc-admin', 'wc-admin' );
ok( 'wc-admin with no route: the shared paths only', 6 === count( $dash2 ) );

$orders = run( 'woocommerce_page_wc-orders', 'wc-orders' );
ok( 'orders: the shared paths (6)', 6 === count( $orders ) );

foreach ( array( array( 'edit-product', '' ), array( 'product', '' ), array( 'edit-shop_order', '' ), array( 'dashboard', '' ), array( 'plugins', '' ), array( 'woocommerce_page_wc-settings', 'wc-settings' ), array( 'woocommerce_page_wc-reports', 'wc-reports' ) ) as $s ) {
	ok( "{$s[0]}: nothing preloaded", array() === run( $s[0], $s[1] ) && array() === $GLOBALS['scripts'] );
}

ok( 'no manage_woocommerce: no dispatch, no script', array() === run( 'woocommerce_page_wc-admin', 'wc-admin', '/setup-wizard', false ) && array() === $GLOBALS['scripts'] );

$GLOBALS['throw_on'] = '/wc-analytics/data/countries';
$r = run( 'woocommerce_page_wc-admin', 'wc-admin', '/setup-wizard' );
ok( 'a path that throws is skipped and the rest still go', 16 === count( $r ) && 1 === count( $GLOBALS['scripts'] ) && false === strpos( $GLOBALS['scripts'][0][1], 'data\/countries' ) && false !== strpos( $GLOBALS['scripts'][0][1], 'onboarding\/tasks' ) );
$GLOBALS['throw_on'] = null;

$GLOBALS['filter'] = function ( $p ) { return array(); };
run( 'woocommerce_page_wc-admin', 'wc-admin', '/setup-wizard' );
ok( 'the filter can empty the list: no script', array() === $GLOBALS['scripts'] );
$GLOBALS['filter'] = function ( $p ) { return array( '/wc-admin/plugins/active' ); };
$r = run( 'woocommerce_page_wc-admin', 'wc-admin', '/setup-wizard' );
ok( 'the filter can change the list', array( '/wc-admin/plugins/active' ) === $r );
$GLOBALS['filter'] = null;

exit( $fails ? 1 : 0 );

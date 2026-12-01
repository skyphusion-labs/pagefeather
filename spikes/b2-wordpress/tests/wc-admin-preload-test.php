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
function wp_timezone() { return new DateTimeZone( $GLOBALS['tz'] ); }
$GLOBALS['tz'] = 'UTC';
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
$wp = run( 'woocommerce_page_wc-admin', 'wc-admin', '/setup-wizard' );
ok( 'wizard: the wizard paths are there', in_array( '/wc-analytics/data/countries', $wizard, true ) && in_array( '/wc-admin/onboarding/profile', $wizard, true ) );
ok( 'wizard: the shared paths are there', in_array( '/wc-admin/onboarding/tasks', $wizard, true ) );
ok( 'wizard: the answers go to wp-api-fetch, after, once', 1 === count( $GLOBALS['scripts'] ) && 'wp-api-fetch' === $GLOBALS['scripts'][0][0] && 'after' === $GLOBALS['scripts'][0][2] );
ok( 'wizard: the script installs the preloading middleware', false !== strpos( $GLOBALS['scripts'][0][1], 'createPreloadingMiddleware(' ) && false !== strpos( $GLOBALS['scripts'][0][1], 'onboarding\/tasks' ) );

$other = run( 'woocommerce_page_wc-admin', 'wc-admin', '/analytics/overview' );
ok( 'wc-admin, another route: the shared paths only (6)', 6 === count( $other ) && ! in_array( '/wc-analytics/data/countries', $other, true ) && ! in_array( '/jetpack/v4/connection', $other, true ) );
$dash = run( 'woocommerce_page_wc-admin', 'wc-admin' );
ok( 'dashboard (no route): the shared paths and the 16 dashboard paths (22)', 22 === count( $dash ) && in_array( '/jetpack/v4/connection', $dash, true ) && in_array( '/wc/v3/orders?_fields[0]=id&page=1&per_page=1', $dash, true ) );
ok( 'dashboard ("/"): the same list', 22 === count( run( 'woocommerce_page_wc-admin', 'wc-admin', '/' ) ) );
ok( 'dashboard: not the wizard-only paths', ! in_array( '/wc-analytics/data/countries', $dash, true ) );
$perf = array_values( array_filter( $dash, function ( $p ) { return 0 === strpos( $p, '/wc-analytics/reports/performance-indicators' ); } ) );
ok( 'dashboard: exactly one performance-indicators path (yesterday, never today)', 1 === count( $perf ) );
$fixed = pf_wc_admin_preload_paths( 'woocommerce_page_wc-admin', 'wc-admin', '', strtotime( '2026-12-01 12:58:43 UTC' ) );
$fp = array_values( array_filter( $fixed, function ( $p ) { return false !== strpos( $p, 'performance-indicators' ); } ) );
ok( 'the window is yesterday, whole day, exact', array( '/wc-analytics/reports/performance-indicators?after=2026-11-30T00:00:00&before=2026-11-30T23:59:59&stats=revenue/total_sales,orders/orders_count' ) === $fp );
ok( 'never a window that contains the current second', false === strpos( $fp[0], '2026-12-01' ) );
$GLOBALS['tz'] = 'America/New_York';
$ny = pf_wc_admin_preload_paths( 'woocommerce_page_wc-admin', 'wc-admin', '', strtotime( '2026-12-01 03:30:00 UTC' ) ); // still Nov 30 in New York
$np = array_values( array_filter( $ny, function ( $p ) { return false !== strpos( $p, 'performance-indicators' ); } ) );
ok( 'the window follows the site time zone (03:30 UTC is Nov 30 evening in New York: yesterday is Nov 29)', false !== strpos( $np[0], 'after=2026-11-29T00:00:00&before=2026-11-29T23:59:59' ) );
$GLOBALS['tz'] = 'UTC';
$notes = array_values( array_filter( $dash, function ( $p ) { return 0 === strpos( $p, '/wc-analytics/admin/notes?page=1&per_page=' ) && false !== strpos( $p, 'type[0]=info' ); } ) );
ok( 'dashboard: the two inbox note calls, per_page 5 and 100 (100 with is_read=false)', 2 === count( $notes ) && false !== strpos( $notes[1], 'per_page=100' ) && '&is_read=false' === substr( $notes[1], -14 ) );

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

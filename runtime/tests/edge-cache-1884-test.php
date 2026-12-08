<?php
// #1884: a guest's first page render makes the wp_navigation post (WordPress writes the fallback menu
// the first time a block theme renders its Navigation block). That write is not an editor's change, and
// it asked a wp-pages purge that deleted the page copy the same request had just filled. Measured on
// if1208-1884b (2026-12-08 UTC): purge-why clean_post_cache:wp_navigation at 08:58:43, purge sent 08:58:44.864,
// and the guest answers for / went MISS, MISS, EXPIRED while `site add`'s check ran. So a wp_navigation write
// by a logged-out visitor asks no purge. An editor's change to a menu (a logged-in user) still purges.
// Run: php runtime/tests/edge-cache-1884-test.php
$GLOBALS['actions'] = array();
$GLOBALS['sent'] = array();
$GLOBALS['filter'] = '';
$GLOBALS['logged_in'] = false;
function add_action( $hook, $fn, $prio = 10, $n = 1 ) { $GLOBALS['actions'][ $hook ][] = array( $fn, $n ); }
function do_action() {}
function current_filter() { return $GLOBALS['filter']; }
function post_message_to_js( $m ) { $GLOBALS['sent'][] = json_decode( $m, true ); return '{}'; }
function is_user_logged_in() { return $GLOBALS['logged_in']; }
function get_post_type( $p ) { return is_object( $p ) ? $p->post_type : false; }
function get_post_status( $p ) { return 'publish'; }
function get_comment( $id ) { return null; }
$bad = 0;
function check( $name, $ok ) { global $bad; echo ( $ok ? 'PASS ' : 'FAIL ' ) . $name . "\n"; if ( ! $ok ) { $bad++; } }
function fire( $hook, ...$args ) {
	$GLOBALS['filter'] = $hook;
	foreach ( $GLOBALS['actions'][ $hook ] ?? array() as $reg ) { list( $fn, $n ) = $reg; $fn( ...array_slice( $args, 0, $n ) ); }
}
function sent_why() { return array_values( array_filter( array_map( function ( $m ) { return $m['why'] ?? null; }, $GLOBALS['sent'] ) ) ); }

require __DIR__ . '/../php/edge-cache.php';

$block = $argv[1] ?? 'main';
function sub( $name ) {
	$out = shell_exec( escapeshellarg( PHP_BINARY ) . ' ' . escapeshellarg( __FILE__ ) . ' ' . $name );
	echo $out;
	return false !== strpos( (string) $out, "$name: done" ) && false === strpos( (string) $out, 'FAIL ' );
}

if ( 'main' === $block ) {
	// 1. A guest's render writes the fallback navigation post: core fires clean_post_cache( $id, $post ).
	fire( 'clean_post_cache', 31, (object) array( 'ID' => 31, 'post_type' => 'wp_navigation' ) );
	check( 'a guest request that writes the fallback wp_navigation post asks no purge', array() === $GLOBALS['sent'] );
	if ( ! sub( 'block2' ) ) { $bad++; }
	if ( ! sub( 'block3' ) ) { $bad++; }
	if ( $bad ) { echo "$bad FAILED\n"; exit( 1 ); }
	echo "edge-cache-1884-test: all pass\n";
	exit( 0 );
}
if ( 'block2' === $block ) {
	// 2. An editor changing a menu is a real content change: it still purges.
	$GLOBALS['logged_in'] = true;
	fire( 'clean_post_cache', 31, (object) array( 'ID' => 31, 'post_type' => 'wp_navigation' ) );
	check( 'a logged-in editor changing a wp_navigation post still purges', in_array( 'clean_post_cache:wp_navigation', sent_why(), true ) );
	echo $bad ? '' : "block2: done\n";
	exit( $bad ? 1 : 0 );
}
if ( 'block3' === $block ) {
	// 3. The skip is narrow: a guest request that changes any other post type still purges.
	fire( 'clean_post_cache', 8, (object) array( 'ID' => 8, 'post_type' => 'page' ) );
	check( 'a guest-request write of a page still purges (only wp_navigation is skipped)', in_array( 'clean_post_cache:page', sent_why(), true ) );
	echo $bad ? '' : "block3: done\n";
	exit( $bad ? 1 : 0 );
}

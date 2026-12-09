<?php
/**
 * #1636 (TM-WC1202-T15): the php-fatal line carries the start of PHP's stack trace, and a trace frame can carry an
 * argument value. The engine sets zend.exception_ignore_args=On (INI_DEFAULTS in index.js), so a trace has frames and
 * no argument values. This test reads that setting from index.js, throws an exception whose call has a marked
 * argument, and sends it through the real php/php-fatal-line.php.
 *   Arm 1, the engine's setting: the line has frames and not the marker.
 *   Arm 2, the setting off: the line HAS the marker. That proves the fault fires, so arm 1 is a real check.
 * Run: php runtime/tests/php-fatal-args-test.php
 */
$fail = 0;
function ok( $name, $cond ) {
	global $fail;
	echo ( $cond ? 'ok   ' : 'FAIL ' ) . $name . "\n";
	if ( ! $cond ) {
		$fail++;
	}
}

$GLOBALS['bridge'] = array();
function post_message_to_js( $j ) {
	$GLOBALS['bridge'][] = json_decode( $j, true );
	return '1';
}
function add_filter( $h, $cb, $p = 10, $n = 1 ) {
	return true;
}
function wp_parse_url( $u, $c = -1 ) {
	return parse_url( $u, $c );
}
$_SERVER['REQUEST_URI']    = '/wp-json/wc/v3/products';
$_SERVER['REQUEST_METHOD'] = 'POST';
require __DIR__ . '/../php/php-fatal-line.php';
require_once __DIR__ . '/engine-src.php';

$src = engine_src( dirname( __DIR__ ) );
ok( 'index.js sets zend.exception_ignore_args in INI_DEFAULTS', 1 === preg_match( "/const INI_DEFAULTS = \{[^}]*'zend\.exception_ignore_args': '(\w+)'/", $src, $mm ) );
$engine = isset( $mm[1] ) ? $mm[1] : '';
ok( 'and it is On', 'On' === $engine );

const MARKER = "MARK1636ARG"; // PHP shortens a string argument to 15 characters in a trace
function skyphusion_callee( $secret ) {
	throw new RuntimeException( 'boom' );
}
function skyphusion_caller( $secret ) {
	skyphusion_callee( $secret );
}
function fatal_line_with( $setting ) {
	// A runner php.ini can also set zend.exception_string_param_max_len=0 (a trace then prints '...'), which hides the value
	// in BOTH arms. Pin the PHP default (15) so the fault arm shows a string argument.
	ini_set( 'zend.exception_string_param_max_len', '15' );
	$set = ini_set( 'zend.exception_ignore_args', $setting );
	$GLOBALS['ini_set_ok'] = false !== $set && ini_get( 'zend.exception_ignore_args' ) === $setting;
	$GLOBALS['bridge'] = array();
	try {
		skyphusion_caller( MARKER );
	} catch ( RuntimeException $e ) {
		$msg = 'Uncaught RuntimeException: boom in /wordpress/x.php:9 Stack trace: ' . $e->getTraceAsString();
		skyphusion_php_fatal_report( array( 'type' => E_ERROR, 'message' => $msg, 'file' => '/wordpress/x.php', 'line' => 9 ) );
	}
	return $GLOBALS['bridge'] ? json_encode( $GLOBALS['bridge'][0]['phpFatal'] ) : '';
}

$off = fatal_line_with( '0' );
ok( 'the fault arm really has the setting off (a runner php.ini may set it On)', $GLOBALS['ini_set_ok'] && ! filter_var( ini_get( 'zend.exception_ignore_args' ), FILTER_VALIDATE_BOOLEAN ) );
ok( 'fault fired: with the setting off the fatal line carries the argument value', '' !== $off && false !== strpos( $off, MARKER ) );
if ( '' === $off || false === strpos( $off, MARKER ) ) {
	echo 'diag: php ' . PHP_VERSION . ' line=' . substr( $off, 0, 300 ) . "\n";
}
$on = fatal_line_with( $engine );
ok( 'the engine arm really has the setting on', $GLOBALS['ini_set_ok'] && filter_var( ini_get( 'zend.exception_ignore_args' ), FILTER_VALIDATE_BOOLEAN ) );
ok( 'engine setting: the fatal line was sent', '' !== $on );
ok( 'engine setting: the line has stack frames', false !== strpos( $on, 'skyphusion_callee' ) );
ok( 'engine setting: the line has no argument value', false === strpos( $on, MARKER ) );

echo $fail ? "\n$fail FAILED\n" : "\nall passed\n";
exit( $fail ? 1 : 0 );

<?php
// php runtime/tests/woo-step-log-test.php [on|off]
// Check that the reader setting suppresses only WooCommerce order-step debug text.
$on = ( $argv[1] ?? '' ) === 'on';
if ( $on ) {
	define( 'SKYPHUSION_DOSQL_WOO_STEPLOG_TEXT_OFF', true );
}
$hooks = array();
function add_filter( $name, $callback, $priority = 10, $args = 1 ) {
	global $hooks;
	$hooks[ $name ][] = $callback;
}
function add_action( $name, $callback, $priority = 10, $args = 1 ) {
	add_filter( $name, $callback, $priority, $args );
}
function __return_false() { return false; }
require __DIR__ . '/../php/woo-edge.php';
$filters = $hooks['woocommerce_logger_log_message'] ?? array();
if ( $on ? ( count( $filters ) !== 1 || null !== $filters[0]( 'debug', 'debug', array( 'source' => 'place-order-debug-1234' ) )
	|| 'keep' !== $filters[0]( 'keep', 'error', array( 'source' => 'woocommerce' ) ) ) : count( $filters ) !== 0 ) {
	fwrite( STDERR, "step log text filter failed\n" );
	exit( 1 );
}
echo $on ? "b-dosql order step log text suppressed\n" : "other engines unchanged\n";

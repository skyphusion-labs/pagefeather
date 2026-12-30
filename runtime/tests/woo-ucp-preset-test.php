<?php
/**
 * #5061: a new store starts with UCP (agent checkout) off. WooCommerce 11.4 turns it on for each new install, in
 * WC_Install::enable_ai_shopping_for_newly_installed (woocommerce_newly_installed, priority 20), only when the option
 * does not exist. php/woo-extras.php writes "no" first. The WooCommerce callback below is a copy of that method's rule.
 *
 * Run: php runtime/tests/woo-ucp-preset-test.php
 */
const UCP = 'woocommerce_feature_ucp_enabled';
$GLOBALS['options'] = array();
$GLOBALS['hooks']   = array();
function add_action( $hook, $cb, $priority = 10 ) { $GLOBALS['hooks'][ $hook ][ $priority ][] = $cb; }
function add_filter( $hook, $cb, $priority = 10 ) { add_action( $hook, $cb, $priority ); }
function do_action( $hook ) { $all = $GLOBALS['hooks'][ $hook ] ?? array(); ksort( $all ); foreach ( $all as $list ) { foreach ( $list as $cb ) { $cb(); } } }
function get_option( $name ) { return $GLOBALS['options'][ $name ] ?? false; }
function add_option( $name, $value ) { if ( ! isset( $GLOBALS['options'][ $name ] ) ) { $GLOBALS['options'][ $name ] = $value; } }

add_action( 'woocommerce_newly_installed', static function () { if ( false === get_option( UCP ) ) { $GLOBALS['options'][ UCP ] = 'yes'; } }, 20 );
require __DIR__ . '/../php/woo-extras.php';

$fail = 0;
function ok( $label, $cond ) { global $fail; echo ( $cond ? 'PASS ' : 'FAIL ' ) . $label . "\n"; if ( ! $cond ) { $fail++; } }

do_action( 'woocommerce_newly_installed' );
ok( 'new store: the option is "no"', 'no' === get_option( UCP ) );

$GLOBALS['options'] = array( UCP => 'yes' );
do_action( 'woocommerce_newly_installed' );
ok( 'the option is already "yes": it stays "yes"', 'yes' === get_option( UCP ) );

// A store that updates loads the plugin and runs other hooks, never woocommerce_newly_installed.
$GLOBALS['options'] = array();
foreach ( array_keys( $GLOBALS['hooks'] ) as $hook ) { if ( 'woocommerce_newly_installed' !== $hook ) { do_action( $hook ); } }
ok( 'an existing store that updates: nothing is written', array() === $GLOBALS['options'] );

echo $fail ? "\n$fail FAILED\n" : "\nALL PASS\n";
exit( $fail ? 1 : 0 );

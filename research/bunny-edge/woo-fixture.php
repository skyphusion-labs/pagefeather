<?php
require '/wordpress/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';

update_option( 'woocommerce_custom_orders_table_enabled', 'no' );
if ( ! is_plugin_active( 'woocommerce/woocommerce.php' ) ) {
	$result = activate_plugin( 'woocommerce/woocommerce.php' );
	if ( is_wp_error( $result ) ) {
		exit( 1 );
	}
}
if ( ! class_exists( 'WC_Install' ) ) {
	exit( 1 );
}
WC_Install::install();
update_option( 'woocommerce_store_address', '100 Example Street' );
update_option( 'woocommerce_store_city', 'Detroit' );
update_option( 'woocommerce_default_country', 'US:MI' );
update_option( 'woocommerce_store_postcode', '48201' );
update_option( 'woocommerce_calc_taxes', 'no' );
update_option( 'woocommerce_enable_guest_checkout', 'yes' );
update_option( 'woocommerce_bacs_settings', array( 'enabled' => 'yes', 'title' => 'Offline test payment' ) );
update_option( 'woocommerce_coming_soon', 'no' );
update_option( 'woocommerce_store_pages_only', 'no' );

$existing = get_page_by_path( 'bunny-woo-probe-product', OBJECT, 'product' );
$product  = $existing ? wc_get_product( $existing->ID ) : new WC_Product_Simple();
$product->set_name( 'Bunny Woo probe product' );
$product->set_slug( 'bunny-woo-probe-product' );
$product->set_status( 'publish' );
$product->set_virtual( true );
$product->set_regular_price( '12.00' );
$product->set_manage_stock( true );
if ( ! $existing ) {
	$product->set_stock_quantity( 10 );
}
$id       = $product->save();
$checkout = wc_get_page_id( 'checkout' );
if ( $checkout < 1 ) {
	exit( 1 );
}
wp_update_post( array( 'ID' => $checkout, 'post_content' => '[woocommerce_checkout]' ) );
echo json_encode( array(
	'id'            => $id,
	'checkout_page' => $checkout,
	'version'       => WC_VERSION,
	'hpos'          => Automattic\WooCommerce\Utilities\OrderUtil::custom_orders_table_usage_is_enabled(),
) );

<?php
// Prepare a fresh staging database with native PHP and the pinned archives.
if ( PHP_SAPI !== 'cli' || $argc !== 4 || ! is_file( $argv[1] . '/wp-load.php' )
	|| ! in_array( $argv[3], array( 'install', 'activate', 'fixture' ), true ) ) {
	exit( 2 );
}
$root = realpath( $argv[1] );
$config = json_decode( file_get_contents( $argv[2] ), true, 16, JSON_THROW_ON_ERROR );
define( 'WP_HOME', $config['url'] );
define( 'WP_SITEURL', WP_HOME );
define( 'WP_INSTALLING', 'install' === $argv[3] );
define( 'WP_DEBUG', false );
define( 'WP_HTTP_BLOCK_EXTERNAL', true );
define( 'SKYPHUSION_HTTP_BRIDGE_OFF', true );
if ( isset( $config['sqlite'] ) ) {
	define( 'FQDB', $config['sqlite'] );
	define( 'SQLITE_JOURNAL_MODE', 'DELETE' );
	if ( ! copy( $root . '/wp-content/plugins/sqlite-database-integration/db.copy', $root . '/wp-content/db.php' ) ) {
		exit( 2 );
	}
} else {
	// Native PHP uses mysqli. The Azion archive keeps the Pagefeather drop-in.
	if ( is_file( $root . '/wp-content/db.php' ) && ! unlink( $root . '/wp-content/db.php' ) ) {
		exit( 2 );
	}
	define( 'MYSQL_CLIENT_FLAGS', MYSQLI_CLIENT_SSL | MYSQLI_CLIENT_SSL_VERIFY_SERVER_CERT );
	foreach ( array( 'DB_HOST' => 'host', 'DB_NAME' => 'database', 'DB_USER' => 'user', 'DB_PASSWORD' => 'password' ) as $constant => $key ) {
		define( $constant, $config['mysql'][ $key ] );
	}
}
if ( 'install' === $argv[3] ) {
	// The archive repairs rewrite rules on wp_loaded. The options table does
	// not exist yet. Its wp_install hook sets the rules after creation.
	$GLOBALS['wp_filter']['muplugins_loaded'][0][] = array(
		'function'      => static function () {
			remove_action( 'wp_loaded', 'skyphusion_permalinks_repair' );
		},
		'accepted_args' => 0,
	);
}
require $root . '/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
add_filter( 'pre_wp_mail', '__return_true' );

if ( 'install' === $argv[3] && ! is_blog_installed() ) {
	$result = wp_install( 'Pagefeather Azion fixture', 'stageadmin', 'staging@example.invalid',
		false, '', $config['password'] );
	if ( empty( $result['user_id'] ) ) {
		exit( 1 );
	}
}
if ( 'Pagefeather Azion fixture' !== get_option( 'blogname' ) || ! get_user_by( 'login', 'stageadmin' ) ) {
	throw new RuntimeException( 'Use a clean dedicated staging database' );
}
wp_installing( false );
$plugin = 'woocommerce/woocommerce.php';
if ( 'activate' === $argv[3] ) {
	if ( ! is_plugin_active( $plugin ) && is_wp_error( activate_plugin( $plugin ) ) ) {
		throw new RuntimeException( 'WooCommerce activation failed' );
	}
	WC_Install::install();
}
if ( 'fixture' === $argv[3] ) {
	if ( ! class_exists( 'WooCommerce' ) || ! did_action( 'woocommerce_init' ) ) {
		throw new RuntimeException( 'WooCommerce did not initialize in a fresh request' );
	}
	update_option( 'woocommerce_custom_orders_table_enabled', 'no' );
	update_option( 'woocommerce_default_country', 'US:MI' );
	update_option( 'woocommerce_store_address', '100 Example Street' );
	update_option( 'woocommerce_store_city', 'Detroit' );
	update_option( 'woocommerce_store_postcode', '48201' );
	update_option( 'woocommerce_calc_taxes', 'no' );
	update_option( 'woocommerce_enable_guest_checkout', 'yes' );
	update_option( 'woocommerce_bacs_settings', array( 'enabled' => 'yes', 'title' => 'Staging bank transfer' ) );
	update_option( 'woocommerce_coming_soon', 'no' );
	$slug = 'bunny-woo-probe-product';
	if ( ! get_page_by_path( $slug, OBJECT, 'product' ) ) {
		$product = new WC_Product_Simple();
		$product->set_name( 'Pagefeather staging product' );
		$product->set_slug( $slug );
		$product->set_status( 'publish' );
		$product->set_virtual( true );
		$product->set_regular_price( '12.00' );
		if ( ! $product->save() ) {
			throw new RuntimeException( 'WooCommerce fixture product was not saved' );
		}
	}
}
echo "Staging database seeded.\n";

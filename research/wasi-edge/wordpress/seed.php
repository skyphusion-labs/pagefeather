<?php
// A build-time fixture only. The generated database contains no usable user password.
require __DIR__ . '/request.php';
define('WP_INSTALLING', true);
require $argv[1] . '/wp-load.php';
add_filter('pre_wp_mail', '__return_true');
require ABSPATH . 'wp-admin/includes/upgrade.php';
wp_install('Pagefeather WASI fixture', 'fixture', 'fixture@example.invalid', false, '', wp_generate_password(32));

$woo_plugin = 'woocommerce/woocommerce.php';
if (is_file(WP_PLUGIN_DIR . '/' . $woo_plugin)) {
    wp_installing(false);
    $activation = activate_plugin($woo_plugin);
    if (is_wp_error($activation)) {
        throw new RuntimeException($activation->get_error_message());
    }
    WC_Install::install();
    if (($argv[3] ?? '') === '--woocommerce-hpos') {
        update_option('woocommerce_custom_orders_table_data_sync_enabled', 'no');
        update_option('woocommerce_custom_orders_table_enabled', 'yes');
        update_option('woocommerce_hpos_datastore_caching_enabled', 'yes');
        if (!\Automattic\WooCommerce\Utilities\OrderUtil::custom_orders_table_usage_is_enabled()) {
            throw new RuntimeException('WooCommerce could not enable the SQLite order tables');
        }
    }
    update_option('woocommerce_bacs_settings', ['enabled' => 'yes', 'title' => 'Bank transfer']);
    update_option('woocommerce_default_country', 'US:CA');
    $product = new WC_Product_Simple();
    $product->set_name('WASI fixture product');
    $product->set_regular_price('12.00');
    $product->set_virtual(true);
    $product->set_status('publish');
    $product->save();
    if (!$product->get_id()) {
        throw new RuntimeException('WooCommerce did not store the fixture product');
    }
}

$pdo = $wpdb->dbh->get_sqlite_pdo();
$pdo->exec("UPDATE wp_users SET user_pass = '!' WHERE user_login = 'fixture'");
if ((int) $pdo->query("SELECT COUNT(*) FROM wp_posts WHERE post_title = 'Hello world!'")->fetchColumn() !== 1) {
    throw new RuntimeException('The WordPress installer did not seed the expected post');
}
$pdo->exec('VACUUM INTO ' . $pdo->quote($argv[2]));

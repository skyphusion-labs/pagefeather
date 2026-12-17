<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
require __DIR__ . '/request.php';
if (defined('PF_WASI_SNAPSHOT')) {
    require __DIR__ . '/snapshot.php';
}
define('WP_USE_THEMES', true);
require __DIR__ . '/wordpress/wp-load.php';
add_filter('pre_wp_mail', '__return_true');
if (isset($pf_wasi_cache_mode)) {
    add_action('send_headers', static function () use ($pf_wasi_cache_mode): void {
        header($pf_wasi_cache_mode === 'private'
            ? 'Cache-Control: private, no-store'
            : 'Cache-Control: public, max-age=10');
        if ($pf_wasi_cache_mode === 'cookie') {
            setcookie('pf_wasi_fixture', '1', ['path' => '/', 'secure' => true, 'httponly' => true, 'samesite' => 'Lax']);
        } elseif ($pf_wasi_cache_mode === 'vary') {
            header('Vary: Accept-Language');
        }
    });
    add_action('wp_footer', static function (): void {
        echo '<!-- pf-wasi-render:' . bin2hex(random_bytes(12)) . ' -->';
    });
}
wp();

if ($pf_wasi_render_page) {
    require ABSPATH . WPINC . '/template-loader.php';
    return;
}

$pf_rest_response = rest_do_request(new WP_REST_Request('GET', '/wp/v2/posts'));
$proof = [
    'wordpress' => get_bloginfo('version'),
    'title' => get_bloginfo('name'),
    'post_count' => count($wp_query->posts),
    'first_post' => $wp_query->posts[0]->post_title ?? null,
    'init_count' => did_action('init'),
    'database' => DB_PATH,
    'rest_status' => $pf_rest_response->get_status(),
    'rest_post_title' => $pf_rest_response->get_data()[0]['title']['rendered'] ?? null,
];
if (defined('WC_VERSION')) {
    require __DIR__ . '/woo-store-api.php';
    $product = wc_get_products(['name' => 'WASI fixture product', 'limit' => 1])[0] ?? null;
    if (!$product instanceof WC_Product) {
        throw new RuntimeException('WooCommerce did not load its seeded product');
    }
    $catalog = rest_do_request(new WP_REST_Request('GET', '/wc/store/v1/products'));
    $cart = pf_wasi_woo_add_request($product->get_id());
    $cart->set_header('Nonce', wp_create_nonce('wc_store_api'));
    $added = rest_do_request($cart);
    $checkout = pf_wasi_woo_checkout_request();
    $checkout->set_header('Nonce', wp_create_nonce('wc_store_api'));
    $checkout_response = rest_do_request($checkout);
    $order = wc_get_order($checkout_response->get_data()['order_id'] ?? 0);
    if (!$order) {
        throw new RuntimeException($checkout_response->get_data()['message'] ?? 'Checkout did not create an order');
    }
    $proof['woocommerce'] = [
        'version' => WC_VERSION,
        'store_status' => $catalog->get_status(),
        'store_product' => $catalog->get_data()[0]['name'] ?? null,
        'cart_status' => $added->get_status(),
        'cart_items' => $added->get_data()['items_count'] ?? null,
        'checkout_status' => $checkout_response->get_status(),
        'order_total' => $order->get_total(),
        'order_status' => $order->get_status(),
        'payment_method' => $order->get_payment_method(),
    ];
}
echo wp_json_encode($proof, JSON_THROW_ON_ERROR);

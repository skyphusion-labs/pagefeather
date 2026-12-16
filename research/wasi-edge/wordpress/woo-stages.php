<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
require __DIR__ . '/request.php';
require __DIR__ . '/snapshot.php';
require __DIR__ . '/woo-store-api.php';

$pf_woo_input = defined('PF_WASI_UPLOAD') ? json_decode(PF_WASI_UPLOAD, true, 8, JSON_THROW_ON_ERROR) : [];
if (!is_array($pf_woo_input)) {
    throw new RuntimeException('Invalid WooCommerce fixture input');
}
$pf_woo_binary_state = defined('PF_WASI_WOO_SNAPSHOT_KEY');
$pf_woo_decode_ms = null;
if (in_array($pf_woo_stage, ['cart', 'checkout', 'order'], true)) {
    $pf_woo_decode_started = hrtime(true);
    $snapshot = $pf_woo_input['snapshot'] ?? '';
    if ($pf_woo_binary_state) {
        $signature = $pf_woo_input['snapshot_signature'] ?? null;
        if (!is_string($snapshot) || !is_string($signature)
            || !hash_equals(hash_hmac('sha256', "pagefeather-sqlite-pages-v1\0" . $snapshot, PF_WASI_WOO_SNAPSHOT_KEY), $signature)) {
            echo json_encode(['status' => 422, 'error' => 'invalid_snapshot_signature'], JSON_THROW_ON_ERROR);
            return;
        }
    }
    $compressed = is_string($snapshot) ? base64_decode($snapshot, true) : false;
    $decoded = $compressed === false ? false : gzdecode($compressed, $pf_woo_binary_state ? 9 * 1024 * 1024 : 512 * 1024);
    if ($decoded === false) {
        throw new RuntimeException('Invalid WooCommerce fixture snapshot');
    }
    define($pf_woo_binary_state ? 'PF_WASI_SQLITE_DELTA' : 'PF_WASI_SNAPSHOT', $decoded);
    $pf_woo_decode_ms = round((hrtime(true) - $pf_woo_decode_started) / 1e6, 2);
}
$pf_woo_route = match ($pf_woo_stage) {
    'catalog' => '/wc/store/v1/products',
    'add' => '/wc/store/v1/cart/add-item',
    'cart' => '/wc/store/v1/cart',
    'checkout' => '/wc/store/v1/checkout',
    'order' => '',
};
if ($pf_woo_route !== '') {
    $_GET['rest_route'] = $pf_woo_route;
    $_SERVER['REQUEST_URI'] = '/?rest_route=' . $pf_woo_route;
    if (in_array($pf_woo_stage, ['add', 'checkout'], true)) {
        $_SERVER['REQUEST_METHOD'] = 'POST';
    }
}
if (in_array($pf_woo_stage, ['cart', 'checkout'], true)) {
    $pf_woo_token = $pf_woo_input['cart_token'] ?? '';
    if (!is_string($pf_woo_token) || !preg_match('/^[A-Za-z0-9_.-]{1,2048}$/D', $pf_woo_token)) {
        throw new RuntimeException('Invalid WooCommerce cart token');
    }
    $_SERVER['HTTP_CART_TOKEN'] = $pf_woo_token;
}

define('PF_WASI_MEASURE_SEED', true);
$pf_woo_boot_started = hrtime(true);
require __DIR__ . '/wordpress/wp-load.php';
$pf_woo_boot = [
    'seed_mode' => function_exists('pf_wasi_load_sqlite_seed') ? 'binary' : 'sql',
    'state_mode' => $pf_woo_binary_state ? 'pages' : 'rows',
    'seed_ms' => round(PF_WASI_SEED_NS / 1e6, 2),
    'database_ms' => round(PF_WASI_DATABASE_NS / 1e6, 2),
    'state_decode_ms' => $pf_woo_decode_ms,
    'boot_ms' => round((hrtime(true) - $pf_woo_boot_started) / 1e6, 2),
    'setup_migrations' => [
        'action_scheduler' => ActionScheduler_DataController::is_migration_complete(),
        'variation_gallery' => (bool) get_option(\Automattic\WooCommerce\Internal\VariationGallery\Migration::COMPLETED_OPTION),
    ],
];
add_filter('pre_wp_mail', '__return_true');
if ($pf_woo_stage === 'checkout' && getenv('PF_WASI_WOO_STEP_LOG') === 'off') {
    add_filter('woocommerce_order_step_logging_enabled', '__return_false');
}
$pf_woo_defer_mail = $pf_woo_binary_state && getenv('PF_WASI_WOO_DEFER_EMAILS') === '1';

if ($pf_woo_stage === 'order') {
    $order = wc_get_order((int) ($pf_woo_input['order_id'] ?? 0));
    $proof = ['status' => $order ? 200 : 404, 'order' => $order ? pf_wasi_woo_order_details($order) : null, ...$pf_woo_boot];
    if ($order && $pf_woo_defer_mail) {
        $pending = as_get_scheduled_actions([
            'hook' => 'woocommerce_send_queued_transactional_email',
            'group' => 'woocommerce-emails',
            'status' => ActionScheduler_Store::STATUS_PENDING,
            'per_page' => 10,
        ], 'ids');
        $proof['queued_mail_jobs'] = count($pending);
        if (($pf_woo_input['drain_queued_email'] ?? false) === true) {
            $captured = 0;
            add_filter('pre_wp_mail', static function () use (&$captured) {
                ++$captured;
                return true;
            }, PHP_INT_MAX);
            foreach ($pending as $action_id) {
                ActionScheduler::runner()->process_action($action_id, 'Pagefeather fixture');
            }
            $proof['completed_mail_jobs'] = count(array_filter($pending, static fn ($id) =>
                ActionScheduler::store()->get_status($id) === ActionScheduler_Store::STATUS_COMPLETE));
            $proof['captured_mail_calls'] = $captured;
        }
    }
    echo wp_json_encode($proof, JSON_THROW_ON_ERROR);
    return;
}

// Internal dispatch skips the WordPress request parser. Set the query
// variable that WooCommerce uses to select the request's REST namespace.
$GLOBALS['wp']->query_vars['rest_route'] = $pf_woo_route;
$request = match ($pf_woo_stage) {
    'add' => pf_wasi_woo_add_request((int) ($pf_woo_input['product_id'] ?? 0)),
    'checkout' => pf_wasi_woo_checkout_request(),
    default => new WP_REST_Request('GET', $pf_woo_route),
};
if ($pf_woo_stage === 'add') {
    $request->set_header('Nonce', wp_create_nonce('wc_store_api'));
} elseif (isset($pf_woo_token)) {
    $request->set_header('Cart-Token', $pf_woo_token);
}

$pf_woo_dispatch_started = hrtime(true);
$response = rest_do_request($request);
$data = $response->get_data();
$proof = [
    'status' => $response->get_status(),
    ...$pf_woo_boot,
    'dispatch_ms' => round((hrtime(true) - $pf_woo_dispatch_started) / 1e6, 2),
];
if ($proof['status'] >= 400) {
    $proof['error'] = $data['code'] ?? 'unknown';
} elseif ($pf_woo_stage === 'catalog') {
    $proof['product'] = $data[0]['name'] ?? null;
    $proof['product_id'] = $data[0]['id'] ?? null;
} elseif ($pf_woo_stage === 'add' || $pf_woo_stage === 'cart') {
    $proof['item_count'] = $data['items_count'] ?? null;
    $proof['product_ids'] = array_column($data['items'] ?? [], 'id');
    if ($pf_woo_stage === 'add') {
        $proof['cart_token'] = $response->get_headers()['Cart-Token'] ?? null;
        WC()->session->save_data();
    }
} elseif ($pf_woo_stage === 'checkout') {
    $order = wc_get_order($data['order_id'] ?? 0);
    $proof['order'] = $order ? pf_wasi_woo_order_details($order) : null;
}
if (in_array($pf_woo_stage, ['add', 'checkout'], true) && $proof['status'] < 400) {
    if ($pf_woo_defer_mail && $pf_woo_stage === 'checkout') {
        // WooCommerce normally schedules these actions at shutdown. Save the
        // queued actions with the order before exporting the fixture state.
        wc_get_container()->get(\Automattic\WooCommerce\Internal\Email\DeferredEmailQueue::class)->dispatch();
    }
    $pf_woo_state_started = hrtime(true);
    $state = $pf_woo_binary_state
        ? pf_wasi_export_sqlite_delta($GLOBALS['@pdo'])
        : pf_wasi_export_snapshot($GLOBALS['@pdo']);
    if ($state === false) {
        throw new RuntimeException('The WooCommerce fixture could not export the SQLite state');
    }
    $proof['snapshot'] = base64_encode(gzencode($state, 1));
    if ($pf_woo_binary_state) {
        $proof['snapshot_signature'] = hash_hmac('sha256', "pagefeather-sqlite-pages-v1\0" . $proof['snapshot'], PF_WASI_WOO_SNAPSHOT_KEY);
    }
    $proof['state_export_ms'] = round((hrtime(true) - $pf_woo_state_started) / 1e6, 2);
}

echo wp_json_encode($proof, JSON_THROW_ON_ERROR);

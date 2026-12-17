<?php
// Early enough for WooCommerce to register its deferred email callbacks.
if (defined('PF_WASI_WOO_SNAPSHOT_KEY') && getenv('PF_WASI_WOO_DEFER_EMAILS') === '1') {
    add_filter('woocommerce_defer_transactional_emails', '__return_true');
}

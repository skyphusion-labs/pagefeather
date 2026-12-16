<?php
if (defined('JS_THEME_JSON_CACHE')) {
    require WP_CONTENT_DIR . '/theme-json-cache.php';
    if (defined('PF_WASI_DYNAMIC_THEME')) {
        add_filter('wp_theme_json_data_theme', static function ($theme) {
            return $theme;
        });
    }
}

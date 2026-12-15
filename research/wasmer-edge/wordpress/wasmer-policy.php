<?php
// Research sites use an explicit mail adapter and a persistent mount for uploads.
add_filter('pre_wp_mail', '__return_false');
add_filter('woocommerce_allow_tracking', '__return_false');

if (getenv('PF_PERSIST_UPLOADS') !== '1') {
    add_filter('upload_dir', static function (array $uploads): array {
        $uploads['error'] = 'Enable a persistent Wasmer upload volume before writing media.';
        return $uploads;
    });
}

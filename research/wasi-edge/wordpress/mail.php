<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
require __DIR__ . '/request.php';
require __DIR__ . '/wordpress/wp-load.php';

add_filter('pre_wp_mail', static function ($result, array $mail) {
    if ($mail['to'] !== 'fixture@example.invalid' || $mail['attachments'] || $mail['headers']) {
        return false;
    }
    return pf_wasi_send_fixture_mail(wp_json_encode([
        'subject' => $mail['subject'],
        'text_body' => $mail['message'],
    ], JSON_THROW_ON_ERROR)) === 202;
}, 10, 2);

echo wp_json_encode([
    'sent' => wp_mail('fixture@example.invalid', 'Pagefeather WASI fixture', 'One authorized disposable fixture message.'),
], JSON_THROW_ON_ERROR);

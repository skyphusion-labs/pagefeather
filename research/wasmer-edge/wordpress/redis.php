<?php
require_once '/pf/theme-redis.php';
define('JS_OBJECT_CACHE', true);
define('JS_OBJECT_CACHE_PERSIST_GROUPS', '');
define('JS_THEME_JSON_CACHE', true);

function pf_redis_send(string $payload): string {
    $url = getenv('UPSTASH_REDIS_REST_URL');
    $token = getenv('UPSTASH_REDIS_REST_TOKEN');
    if (!preg_match('~^https://[a-z0-9][a-z0-9-]{0,62}\.upstash\.io$~D', $url)
        || !preg_match('~^[A-Za-z0-9_+=/.-]{1,512}$~D', $token)) return '';
    $curl = curl_init($url);
    curl_setopt_array($curl, [
        CURLOPT_CAINFO => '/app/wp-includes/certificates/ca-bundle.crt',
        CURLOPT_POSTFIELDS => $payload,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $token, 'Content-Type: application/json'],
        CURLOPT_TIMEOUT_MS => 700,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => false,
    ]);
    $body = curl_exec($curl);
    return curl_getinfo($curl, CURLINFO_HTTP_CODE) === 200 && is_string($body) ? $body : '';
}

function post_message_to_js(string $message): string {
    static $cache;
    $cache ??= new PF_Theme_Redis('wasmer:' . WP_HOME . ':' . trim(file_get_contents('/pf/release')), pf_redis_send(...));
    return $cache->call($message);
}

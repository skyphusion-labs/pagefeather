<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
define('JS_OBJECT_CACHE', true);
define('JS_OBJECT_CACHE_PERSIST_GROUPS', '');
define('JS_THEME_JSON_CACHE', true);
$theme_cache = ['reads' => 0, 'hits' => 0, 'writes' => 0, 'errors' => 0];

function post_message_to_js(string $message): string {
    global $theme_cache;
    $op = json_decode($message, true)['oc']['op'] ?? '';
    if ($theme_cache['errors'] && ($op === 'get' || $op === 'set')) {
        return '';
    }
    static $redis;
    if (getenv('PF_WASI_THEME_CACHE') === 'upstash') {
        if (!preg_match('/^pagefeather-wasi-[a-f0-9]{12}$/D', getenv('PF_REDIS_NAMESPACE'))) return '';
        require_once __DIR__ . '/theme-redis.php';
        $redis ??= new PF_Theme_Redis('fastedge:' . getenv('PF_REDIS_NAMESPACE'), pf_wasi_object_cache_call(...));
        $reply = $redis->call($message);
    } else {
        $reply = pf_wasi_object_cache_call($message);
    }
    $result = json_decode($reply, true);
    if ($op === 'get') {
        ++$theme_cache['reads'];
        foreach ($result['v'] ?? [] as $value) {
            if (is_string($value)) {
                ++$theme_cache['hits'];
            }
        }
    } elseif ($op === 'set' && ($result['ok'] ?? false)) {
        ++$theme_cache['writes'];
    }
    if ($result === null || ($op === 'get' && ($result['v'] ?? []) === [])) {
        ++$theme_cache['errors'];
    }
    return $reply;
}

require __DIR__ . '/request.php';
require __DIR__ . '/wordpress/wp-load.php';
if (!empty($pf_wasi_flush_theme_cache)) {
    $ok = wp_cache_flush_group('theme_json');
    echo wp_json_encode(['flushed' => $ok], JSON_THROW_ON_ERROR);
    return;
}
$css = wp_get_global_stylesheet();
echo wp_json_encode([
    'theme_cache' => Skyphusion_Theme_JSON_Cache::$state,
    'stylesheet_bytes' => strlen($css),
    'stylesheet_sha256' => hash('sha256', $css),
    'cache' => $theme_cache,
], JSON_THROW_ON_ERROR);

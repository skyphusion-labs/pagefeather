<?php
declare(strict_types=1);

function pf_cache_guest_html(): void {
    $paths = explode(',', getenv('PF_CACHE_PATHS') ?: '');
    if (getenv('PF_PUBLIC_SITE') !== '1'
        || ($_SERVER['REQUEST_METHOD'] ?? '') !== 'GET'
        || !in_array($_SERVER['REQUEST_URI'] ?? '', $paths, true)
        || is_user_logged_in() || is_preview() || is_search() || is_404()
        || !(is_front_page() || is_home() || is_singular(['post', 'page', 'product']))
        || (defined('REST_REQUEST') && REST_REQUEST)
        || post_password_required()) {
        return;
    }
    foreach (['HTTP_COOKIE', 'HTTP_AUTHORIZATION', 'REDIRECT_HTTP_AUTHORIZATION',
              'HTTP_X_PAGEFEATHER_PROBE', 'HTTP_CACHE_CONTROL', 'HTTP_PRAGMA', 'HTTP_RANGE'] as $field) {
        if (!empty($_SERVER[$field])) {
            return;
        }
    }
    if ((function_exists('is_cart') && is_cart())
        || (function_exists('is_checkout') && is_checkout())
        || (function_exists('is_account_page') && is_account_page())
        || (function_exists('is_wc_endpoint_url') && is_wc_endpoint_url())) {
        return;
    }

    ob_start(static function (string $html, int $flags): string {
        if (!(($flags & PHP_OUTPUT_HANDLER_FINAL) && !($flags & PHP_OUTPUT_HANDLER_CLEAN))
            || headers_sent() || (http_response_code() ?: 200) !== 200 || $html === '') {
            return $html;
        }
        $html_response = false;
        foreach (headers_list() as $header) {
            if (preg_match('/^(Set-Cookie|Content-Encoding):/i', $header)
                || preg_match('/^Cache-Control:.*\b(private|no-store|no-cache)\b/i', $header)
                || preg_match('/^Vary:\s*\*/i', $header)) {
                return $html;
            }
            $html_response = $html_response || stripos($header, 'Content-Type: text/html') === 0;
        }
        if ($html_response) {
            $GLOBALS['pf_cache_guest_html_shared'] = true;
            header('Cache-Control: public, max-age=0, s-maxage=30, must-revalidate');
            header('Vary: Cookie, Authorization, X-Pagefeather-Probe', false);
            header('Content-Length: ' . strlen($html));
        }
        return $html;
    }, 0, PHP_OUTPUT_HANDLER_CLEANABLE | PHP_OUTPUT_HANDLER_REMOVABLE);
}

if (getenv('PF_CACHE_PATHS')) {
    header_register_callback(static function (): void {
        if (empty($GLOBALS['pf_cache_guest_html_shared'])) {
            header_remove('Expires');
            header('Cache-Control: private, no-store');
        }
    });
    add_action('template_redirect', 'pf_cache_guest_html', 0);
}

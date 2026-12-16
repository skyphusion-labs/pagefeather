<?php
declare(strict_types=1);

$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
$path = is_string($path) ? preg_replace('~/+~', '/', rawurldecode($path)) : '';
if ($path === '' || str_contains($path, "\0") || preg_match('~(?:^|/)\.{1,2}(?:/|$)~', $path)) {
    http_response_code(404);
    return true;
}

$token = getenv('PF_PROBE_TOKEN');
$canonical = parse_url(getenv('PF_ORIGIN') ?: '', PHP_URL_HOST);
$public_host = $canonical && strcasecmp($_SERVER['HTTP_HOST'] ?? '', $canonical) === 0;
$operator = $token && hash_equals($token, $_SERVER['HTTP_X_PAGEFEATHER_PROBE'] ?? '');
$controls = str_starts_with($path, '/_pf/');
$upload_script = preg_match('~^/wp-content/uploads/.*\.(?:php[0-9]*|phtml|phar)(?:/|$)~i', $path);
$installer = preg_match('~^/wp-admin/(?:install|setup-config)\.php(?:/|$)~i', $path);
if (!$token || $installer || $upload_script || (!$operator && ($controls || !$public_host || getenv('PF_PUBLIC_SITE') !== '1'))) {
    http_response_code(404);
    return true;
}
if (!$controls) {
    return false;
}

header('Content-Type: application/json');
header('Cache-Control: no-store');

function pf_result(array $data, int $status = 200): never {
    http_response_code($status);
    echo json_encode($data, JSON_THROW_ON_ERROR);
    exit;
}

function pf_azure_check(): array {
    mysqli_report(MYSQLI_REPORT_ERROR | MYSQLI_REPORT_STRICT);
    $db = mysqli_init();
    $db->options(MYSQLI_OPT_CONNECT_TIMEOUT, 6);
    $db->options(MYSQLI_OPT_SSL_VERIFY_SERVER_CERT, true);
    $db->ssl_set(null, null, '/certs/mysql.pem', null, null);
    $db->real_connect(getenv('PF_AZ_HOST'), getenv('PF_AZ_USER'), getenv('PF_AZ_PASSWORD'),
        getenv('PF_AZ_DATABASE'), (int) getenv('PF_AZ_PORT'), null, MYSQLI_CLIENT_SSL);
    $version = $db->query('SELECT VERSION()')->fetch_row()[0];
    $cipher = $db->query("SHOW SESSION STATUS LIKE 'Ssl_cipher'")->fetch_row()[1];
    $db->close();
    if (!$cipher) {
        throw new RuntimeException('Azure MySQL TLS is required');
    }
    return ['version' => $version, 'cipher' => $cipher];
}

try {
    if ($path === '/_pf/ping') {
        pf_result(['php' => PHP_VERSION, 'public' => getenv('PF_PUBLIC_SITE') === '1',
            'site_origin' => getenv('PF_ORIGIN')]);
    }
    if ($path === '/_pf/egress') {
        $curl = curl_init('https://api.ipify.org');
        curl_setopt_array($curl, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 6,
            CURLOPT_CAINFO => '/app/wp-includes/certificates/ca-bundle.crt',
        ]);
        $ip = filter_var(trim((string) curl_exec($curl)), FILTER_VALIDATE_IP, FILTER_FLAG_IPV4);
        pf_result(['ip' => $ip ?: null, 'code' => curl_errno($curl)], $ip ? 200 : 502);
    }
    if ($path === '/_pf/database') {
        pf_result(['database' => pf_azure_check()]);
    }
    if (!in_array($path, ['/_pf/status', '/_pf/install'], true)) {
        pf_result(['error' => 'not_found'], 404);
    }
    if ($path === '/_pf/install' && $_SERVER['REQUEST_METHOD'] !== 'POST') {
        pf_result(['error' => 'method'], 405);
    }

    // Bypass the stock installer redirect, including on the first health check.
    // Test TLS before loading WordPress so its HTML database error does not hide it.
    $database = pf_azure_check();
    define('WP_INSTALLING', true);
    require '/app/wp-load.php';
    require_once ABSPATH . 'wp-admin/includes/plugin.php';

    if ($path === '/_pf/install') {
        $lock = 'pf-install-' . substr(hash('sha256', DB_NAME . ':' . $table_prefix), 0, 40);
        if ((string) $wpdb->get_var($wpdb->prepare('SELECT GET_LOCK(%s, 10)', $lock)) !== '1') {
            pf_result(['error' => 'install_busy'], 409);
        }
        try {
            if (!is_blog_installed()) {
                require_once ABSPATH . 'wp-admin/includes/upgrade.php';
                wp_install(getenv('PF_SITE_TITLE'), getenv('PF_ADMIN_USER'), getenv('PF_ADMIN_EMAIL'),
                    false, '', getenv('PF_ADMIN_PASSWORD'));
                // WP_HOME filters option reads. Set the stored values for a fresh site's exports.
                foreach (['home', 'siteurl'] as $option) {
                    if ($wpdb->update($wpdb->options, ['option_value' => WP_HOME], ['option_name' => $option]) === false) {
                        throw new RuntimeException('Could not set the site origin');
                    }
                }
            }
            $stored_home = $wpdb->get_var("SELECT option_value FROM $wpdb->options WHERE option_name = 'home'");
            if (!is_string($stored_home) || untrailingslashit($stored_home) !== WP_HOME) {
                throw new DomainException('WordPress data belongs to a different origin', 409);
            }
            if (getenv('PF_WOOCOMMERCE') === '1' && !is_plugin_active('woocommerce/woocommerce.php')) {
                $activation = activate_plugin('woocommerce/woocommerce.php');
                if (is_wp_error($activation)) {
                    throw new RuntimeException('WooCommerce activation failed');
                }
            }
        } finally {
            $wpdb->get_var($wpdb->prepare('SELECT RELEASE_LOCK(%s)', $lock));
        }
    }

    $installed = is_blog_installed();
    $origins = $installed
        ? $wpdb->get_col("SELECT option_value FROM $wpdb->options WHERE option_name IN ('home', 'siteurl') ORDER BY option_name")
        : [];
    $woo_active = is_plugin_active('woocommerce/woocommerce.php');
    $woo_version = $woo_active ? get_plugin_data(WP_PLUGIN_DIR . '/woocommerce/woocommerce.php', false, false)['Version'] : null;
    pf_result([
        'php' => PHP_VERSION,
        'release' => trim(file_get_contents('/pf/release')),
        'wordpress' => get_bloginfo('version'),
        'installed' => (bool) $installed,
        'origin_matches' => array_map('untrailingslashit', $origins) === [WP_HOME, WP_SITEURL],
        'woocommerce' => $woo_version,
        'persistent_uploads' => getenv('PF_PERSIST_UPLOADS') === '1',
        'public' => getenv('PF_PUBLIC_SITE') === '1',
        'database' => $database,
    ]);
} catch (Throwable $error) {
    $message = $error->getMessage();
    $ip = null;
    if ($error instanceof mysqli_sql_exception &&
        preg_match('/IP address [\x27\x22]?([0-9.]+)/i', $message, $match)) {
        $ip = filter_var($match[1], FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) ?: null;
    }
    error_log('Pagefeather Wasmer: ' . $error::class . ' (' . $error->getCode() . ') '
        . basename($error->getFile()) . ':' . $error->getLine());
    if ($error instanceof DomainException && $error->getCode() === 409) {
        pf_result(['error' => 'database_origin_mismatch'], 409);
    }
    pf_result(['error' => $error::class, 'code' => $error->getCode(), 'client_ip' => $ip], 502);
}

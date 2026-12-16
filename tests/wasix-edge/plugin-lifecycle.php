<?php
declare(strict_types=1);

// This router is packaged only by the disposable plugin fixture.
$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
if ($path !== '/_pf/plugin-lifecycle') {
    return require '/pf/router.php';
}
$token = getenv('PF_PROBE_TOKEN');
if (!$token || getenv('PF_PUBLIC_SITE') === '1' ||
    !hash_equals($token, $_SERVER['HTTP_X_PAGEFEATHER_PROBE'] ?? '') ||
    $_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(404);
    return true;
}

header('Content-Type: application/json');
header('Cache-Control: no-store');
function lifecycle_result(array $data, int $status = 200): never {
    http_response_code($status);
    echo json_encode($data, JSON_THROW_ON_ERROR);
    exit;
}

try {
    $request = json_decode(file_get_contents('php://input'), true, 8, JSON_THROW_ON_ERROR);
    $slug = $request['slug'] ?? '';
    $action = $request['action'] ?? '';
    $pins = json_decode(file_get_contents('/pf/lifecycle-pins.json'), true, 8, JSON_THROW_ON_ERROR);
    if (!isset($pins[$slug]) || !in_array($action, ['install', 'activate', 'deactivate'], true)) {
        lifecycle_result(['error' => 'unknown_fixture'], 400);
    }

    $plugins = '/app/wp-content/uploads/drill-plugins';
    if (!is_dir($plugins) && !mkdir($plugins, 0700)) {
        throw new RuntimeException('Plugin fixture volume unavailable');
    }
    define('WP_PLUGIN_DIR', $plugins);
    define('WP_ADMIN', true);
    require '/app/wp-load.php';
    require_once ABSPATH . 'wp-admin/includes/plugin.php';
    $pin = $pins[$slug];

    if ($action === 'install') {
        $archive_path = tempnam(sys_get_temp_dir(), 'pf-plugin-');
        $archive_file = fopen($archive_path, 'wb');
        $url = "https://downloads.wordpress.org/plugin/$slug.{$pin['version']}.zip";
        $handle = curl_init($url);
        curl_setopt_array($handle, [
            CURLOPT_FILE => $archive_file, CURLOPT_FAILONERROR => true, CURLOPT_TIMEOUT => 35,
            CURLOPT_CAINFO => ABSPATH . 'wp-includes/certificates/ca-bundle.crt',
        ]);
        $downloaded = curl_exec($handle);
        fclose($archive_file);
        try {
            if (!$downloaded || !hash_equals($pin['sha256'], hash_file('sha256', $archive_path))) {
                throw new RuntimeException('The plugin archive did not match its pin');
            }
            $archive = new ZipArchive();
            if ($archive->open($archive_path) !== true) {
                throw new RuntimeException('The plugin ZIP could not be opened');
            }
            try {
                for ($index = 0; $index < $archive->numFiles; ++$index) {
                    $entry = $archive->getNameIndex($index);
                    if (!str_starts_with($entry, "$slug/") || str_contains($entry, "\\")
                        || in_array('..', explode('/', $entry), true)) {
                        throw new RuntimeException('Unexpected plugin archive path');
                    }
                }
                if (!$archive->extractTo($plugins)) {
                    throw new RuntimeException('Could not extract the plugin');
                }
            } finally {
                $archive->close();
            }
        } finally {
            unlink($archive_path);
        }
    }

    $installed = get_plugins('/' . $slug);
    if (count($installed) !== 1 || current($installed)['Version'] !== $pin['version']) {
        throw new RuntimeException('WordPress did not find the single pinned plugin entry');
    }
    $plugin = $slug . '/' . array_key_first($installed);
    if ($action === 'activate') {
        if (is_wp_error(activate_plugin($plugin))) {
            throw new RuntimeException('WordPress refused plugin activation');
        }
    } elseif ($action === 'deactivate') {
        deactivate_plugins($plugin);
    }
    $active = is_plugin_active($plugin);
    if ($active !== ($action === 'activate')) {
        throw new RuntimeException('WordPress plugin state did not match the operation');
    }
    lifecycle_result(['action' => $action, 'version' => $pin['version'], 'active' => $active]);
} catch (Throwable $error) {
    lifecycle_result(['error' => $error::class, 'code' => $error->getCode()], 502);
}

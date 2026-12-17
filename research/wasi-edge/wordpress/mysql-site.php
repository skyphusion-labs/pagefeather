<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');

function skyphusion_worker_call(string $message): string
{
    global $pf_mysql_fixture_reads;
    if (is_array($pf_mysql_fixture_reads)) {
        $statement = json_decode($message, true)['mysql'] ?? '';
        if (isset($pf_mysql_fixture_reads[$statement])) {
            return json_encode($pf_mysql_fixture_reads[$statement], JSON_THROW_ON_ERROR);
        }
        if ($statement === 'BEGIN') {
            // The reused wpdb drop-in probes for a transaction around FOUND_ROWS().
            // A fixture batch has already read that pair on a pinned connection.
            return '{"ok":false,"error":"No fixture session"}';
        }
        if (!preg_match('/^\s*SELECT\s/i', $statement)) {
            $pf_mysql_fixture_reads = null;
        }
    }
    return pf_wasi_mysql_call($message);
}

if (!PF_WASI_MYSQL_RENDER) {
    require __DIR__ . '/wordpress/wp-includes/plugin.php';
    $query = 'SELECT DATABASE() AS db, VERSION() AS version, value, CAST(0x00FF80C32800 AS BINARY) AS binary_value'
        . ' FROM pf_wasi_probe WHERE id = 1';
    $reply = json_decode(skyphusion_worker_call(json_encode(['mysql' => $query], JSON_THROW_ON_ERROR)), true);
    if (empty($reply['ok']) || count($reply['rows']) !== 1) {
        http_response_code(502);
        echo '{"code":"mysql_query_failed"}';
        return;
    }
    add_filter('pf_wasi_mysql_control', static fn ($value) => 'WordPress: ' . $value);
    [$database, $version, $value, $binary] = $reply['rows'][0];
    $bytes = is_array($binary) && is_string($binary['$b'] ?? null) ? base64_decode($binary['$b'], true) : false;
    echo json_encode([
        'database' => $database,
        'version' => $version,
        'value' => apply_filters('pf_wasi_mysql_control', $value),
        'binary_hex' => $bytes === false ? null : bin2hex($bytes),
    ], JSON_THROW_ON_ERROR);
    return;
}

$_SERVER['REQUEST_METHOD'] = 'GET';
$_SERVER['REQUEST_URI'] = '/';
$_SERVER['HTTP_HOST'] = parse_url(PF_WASI_ORIGIN, PHP_URL_HOST);
$_SERVER['HTTPS'] = 'on';
define('WP_HOME', PF_WASI_ORIGIN);
define('WP_USE_THEMES', true);
$profile = __DIR__ . '/mysql-home-reads.json';
if (is_file($profile)) {
    $reads = json_decode(file_get_contents($profile), true, flags: JSON_THROW_ON_ERROR);
    $replies = json_decode(pf_wasi_mysql_call(json_encode(['readBatch' => $reads], JSON_THROW_ON_ERROR)), true);
    if (!is_array($replies) || !array_is_list($replies) || count($reads) !== count($replies)) {
        http_response_code(502);
        echo 'Azure startup read failed';
        return;
    }
    $pf_mysql_fixture_reads = array_combine($reads, $replies);
}
require __DIR__ . '/wordpress/wp-load.php';
wp();
require ABSPATH . WPINC . '/template-loader.php';

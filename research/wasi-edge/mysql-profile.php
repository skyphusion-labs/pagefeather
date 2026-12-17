<?php
// Capture read statements from the warmed, disposable WordPress homepage.
if ($argc !== 2 || !is_file($argv[1] . '/wp-load.php')) {
    fwrite(STDERR, "Usage: php mysql-profile.php NATIVE_WORDPRESS_DIRECTORY\n");
    exit(2);
}
define('SAVEQUERIES', true);
define('WP_USE_THEMES', true);
$_SERVER['REQUEST_METHOD'] = 'GET';
$_SERVER['REQUEST_URI'] = '/';
$_SERVER['HTTP_HOST'] = 'example.invalid';
$_SERVER['HTTPS'] = 'on';
ob_start();
require $argv[1] . '/wp-load.php';
wp();
require ABSPATH . WPINC . '/template-loader.php';
$html = ob_get_clean();
if (!str_ends_with(rtrim($html), '</html>')) {
    throw new RuntimeException('The home page did not render');
}
$queries = array_merge(['SELECT VERSION()'], array_column($wpdb->queries, 0));
if (count($queries) > 32 || count(preg_grep('/^\s*SELECT\s+FOUND_ROWS\(/i', $queries)) > 1) {
    throw new RuntimeException('This fixture supports 32 startup reads and one FOUND_ROWS() pair');
}
foreach ($queries as $query) {
    if (!preg_match('/^\s*SELECT\s/i', $query) || strlen($query) > 4096) {
        throw new RuntimeException('Warm the synthetic WordPress home page before collecting its read profile');
    }
}
$profile = json_encode(array_values(array_unique($queries)), JSON_THROW_ON_ERROR);
if (strlen($profile) > 60 * 1024) {
    throw new RuntimeException('The startup read profile exceeds the fixture size limit');
}
echo $profile, PHP_EOL;

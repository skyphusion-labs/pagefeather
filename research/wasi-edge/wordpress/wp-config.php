<?php
if (!defined('WP_HOME')) {
    define('WP_HOME', 'http://localhost');
}
define('WP_SITEURL', WP_HOME);
define('DB_NAME', 'wordpress');
if (defined('PF_WASI_MYSQL_RENDER') && PF_WASI_MYSQL_RENDER) {
    define('DB_USER', 'fastedge');
    define('DB_PASSWORD', '');
    define('DB_HOST', 'https-bridge');
    define('DB_CHARSET', 'utf8mb4');
} else {
    define('DB_ENGINE', 'sqlite');
    if (!defined('DB_PATH')) {
        define('DB_PATH', ':memory:');
    }
}
define('WP_DEFAULT_THEME', 'pagefeather-wasi-fixture');
define('WP_DEBUG', false);
define('DISABLE_WP_CRON', true);
define('WP_HTTP_BLOCK_EXTERNAL', true);
$table_prefix = 'wp_';
require ABSPATH . 'wp-settings.php';

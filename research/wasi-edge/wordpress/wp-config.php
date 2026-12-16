<?php
if (!defined('WP_HOME')) {
    define('WP_HOME', 'http://localhost');
}
define('WP_SITEURL', WP_HOME);
define('DB_NAME', 'wordpress');
define('DB_ENGINE', 'sqlite');
define('DB_PATH', ':memory:');
define('WP_DEFAULT_THEME', 'pagefeather-wasi-fixture');
define('WP_DEBUG', false);
define('DISABLE_WP_CRON', true);
define('WP_HTTP_BLOCK_EXTERNAL', true);
$table_prefix = 'wp_';
require ABSPATH . 'wp-settings.php';

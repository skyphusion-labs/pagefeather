<?php
define('DB_NAME', getenv('PF_AZ_DATABASE'));
define('DB_USER', getenv('PF_AZ_USER'));
define('DB_PASSWORD', getenv('PF_AZ_PASSWORD'));
define('DB_HOST', getenv('PF_AZ_HOST') . ':' . getenv('PF_AZ_PORT'));
define('DB_CHARSET', 'utf8mb4');
define('DB_COLLATE', '');
define('MYSQL_CLIENT_FLAGS', MYSQLI_CLIENT_SSL);
define('WP_HOME', getenv('PF_ORIGIN'));
define('WP_SITEURL', WP_HOME);
define('WP_ENVIRONMENT_TYPE', 'staging');
define('WP_DEBUG', false);
define('DISALLOW_FILE_MODS', true);
define('DISABLE_WP_CRON', true);
if (str_starts_with(WP_HOME, 'https://')) {
    $_SERVER['HTTPS'] = 'on';
}
foreach (['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY',
          'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'] as $key) {
    define($key, hash_hmac('sha256', $key, getenv('PF_WP_SALT')));
}
$table_prefix = 'wp_';
define('ABSPATH', __DIR__ . '/');
require_once ABSPATH . 'wp-settings.php';

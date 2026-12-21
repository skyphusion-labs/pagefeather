<?php
require_once '/pf/mysql.php';
define('DB_NAME', pf_db_value('DATABASE', 'DB_NAME'));
define('DB_USER', pf_db_value('USER', 'DB_USERNAME'));
define('DB_PASSWORD', pf_db_value('PASSWORD', 'DB_PASSWORD'));
define('DB_HOST', pf_db_value('HOST', 'DB_HOST') . ':' . pf_db_value('PORT', 'DB_PORT'));
define('DB_CHARSET', 'utf8mb4');
define('DB_COLLATE', '');
define('MYSQL_CLIENT_FLAGS', getenv('PF_MANAGED_MYSQL') === '1'
    ? MYSQLI_CLIENT_SSL | MYSQLI_CLIENT_SSL_DONT_VERIFY_SERVER_CERT : MYSQLI_CLIENT_SSL);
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
if (is_file('/pf/redis.php')) {
    require_once '/pf/redis.php';
}
$table_prefix = 'wp_';
define('ABSPATH', __DIR__ . '/');
require_once ABSPATH . 'wp-settings.php';

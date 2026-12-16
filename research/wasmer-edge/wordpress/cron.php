<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli' || getenv('PF_ENABLE_CRON') !== '1') {
    exit(1);
}

require '/pf/mysql.php';
$db = pf_mysql();
$key = 'pf-cron-' . substr(hash('sha256', pf_db_value('DATABASE', 'DB_NAME')), 0, 40);
if ((string) $db->query("SELECT GET_LOCK('$key', 0)")->fetch_row()[0] !== '1') {
    exit(0);
}

// The connection stays open through WordPress cron, including its early exit paths.
require '/app/wp-cron.php';

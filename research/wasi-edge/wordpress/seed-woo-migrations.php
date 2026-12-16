<?php
// Finish setup jobs against the freshly installed SQLite image before packing it.

use Action_Scheduler\Migration\Scheduler;
use Automattic\WooCommerce\Internal\VariationGallery\Migration;

require __DIR__ . '/request.php';
$database = realpath($argv[2]);
if ($database === false || !is_file($database)) {
    throw new RuntimeException('The WooCommerce seed database does not exist');
}
define('DB_PATH', $database);
require $argv[1] . '/wp-load.php';
$pdo = $wpdb->dbh->get_sqlite_pdo();
if ($pdo->query('PRAGMA database_list')->fetch(PDO::FETCH_ASSOC)['file'] !== $database) {
    throw new RuntimeException('WordPress did not open the WooCommerce seed database');
}

// Run only the two setup jobs for the pinned WooCommerce version.
$run = static function (string $hook, array $args, string $group, callable $complete): void {
    for ($batch = 0; $batch < 10 && !$complete(); ++$batch) {
        $jobs = as_get_scheduled_actions([
            'hook' => $hook,
            'args' => $args,
            'group' => $group,
            'status' => ActionScheduler_Store::STATUS_PENDING,
            'per_page' => 1,
        ], 'ids');
        if (count($jobs) !== 1) {
            throw new RuntimeException("The seed is missing the WooCommerce setup job for $hook");
        }
        ActionScheduler::runner()->process_action(reset($jobs), 'Pagefeather fixture setup');
    }
    if (!$complete() || as_has_scheduled_action($hook, $args, $group)) {
        throw new RuntimeException("The WooCommerce setup job did not finish for $hook");
    }
};

$run(Scheduler::HOOK, [], Scheduler::GROUP, [ActionScheduler_DataController::class, 'is_migration_complete']);
$run('woocommerce_run_update_callback', ['update_callback' => [Migration::class, 'run']], 'woocommerce-db-updates',
    static fn (): bool => (bool) get_option(Migration::COMPLETED_OPTION));

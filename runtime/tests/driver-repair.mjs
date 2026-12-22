// After build.sh, use its exact driver checkout and record the SQL produced
// by a real upgrade. Keep the JS guard on the same statements PHP emits.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { namesRecoveryTable } from '../index/db-bridge.mjs';

const php = String.raw`
require 'build/cache/sqlite-database-integration/packages/mysql-on-sqlite/src/load.php';
class RecordingConnection extends PDO {
	public array $seen = [];
	public function prepare(string $query, array $options = []): PDOStatement|false {
		$this->seen[] = $query;
		return parent::prepare($query, $options);
	}
}
$db = new RecordingConnection('sqlite::memory:');
$connect = fn() => new WP_MySQL_On_SQLite('mysql-on-sqlite:path=:memory:;dbname=app', null, null, ['sqlite_pdo' => $db]);
$driver = $connect();
foreach (['_wp_frame', '_wp_undo_state', '_wp_undo', '_wp_plugin_hold'] as $name) {
	$db->exec("CREATE TABLE $name(id INTEGER PRIMARY KEY, v TEXT)");
}
$table = WP_MySQL_On_SQLite::GLOBAL_VARIABLES_TABLE_NAME;
$key = WP_MySQL_On_SQLite::DRIVER_VERSION_VARIABLE_NAME;
$db->prepare("UPDATE $table SET value='0.0.1' WHERE name=?")->execute([$key]);
if ($driver->get_saved_driver_version() !== '0.0.1') throw new Exception('version fixture');
$db->seen = [];
$driver = $connect();
if ($driver->get_saved_driver_version() !== SQLITE_DRIVER_VERSION) throw new Exception('upgrade failed');
echo json_encode($db->seen, JSON_THROW_ON_ERROR);
`;
const statements = JSON.parse(execFileSync('php', ['-d','error_reporting=E_ALL&~E_DEPRECATED','-r', php], { encoding: 'utf8' }));
assert.ok(statements.some((sql) => /PRAGMA table_xinfo.*_wp_frame/i.test(sql)));
for (const sql of statements) assert.equal(namesRecoveryTable(sql), false, sql);
console.log('driver-repair: old version repaired with recovery tables, all statements admitted');

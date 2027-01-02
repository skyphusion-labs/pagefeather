// pagefeather#3807: the tables the engine makes itself in a site's SQLite database. PHP makes them
// on an empty database, at the first page a new site serves. So a request from Cloudflare's network
// (AS13335), or any visitor, can make them before a restore sends its first part. A database that
// holds only these tables is empty for that part.
//
// A fixed list of full names. NOT a prefix match: a table such as _wp_sqlite_mine is not on it.
// Read by the runtime (runtime/index/db-bridge.mjs) and by the CLI restore (worker-recovery.mjs).
// runtime/tests/engine-tables-e2e.sh boots PHP on an empty object and fails on a table that is not
// here, so a new pin of the SQLite driver that adds a table turns it red.
export const ENGINE_TABLES = Object.freeze([
	// The SQLite database integration driver (SQLITE_DI_REF in runtime/build.sh).
	'_wp_sqlite_global_variables',
	'_wp_sqlite_mysql_information_schema_check_constraints',
	'_wp_sqlite_mysql_information_schema_columns',
	'_wp_sqlite_mysql_information_schema_key_column_usage',
	'_wp_sqlite_mysql_information_schema_referential_constraints',
	'_wp_sqlite_mysql_information_schema_schemata',
	'_wp_sqlite_mysql_information_schema_statistics',
	'_wp_sqlite_mysql_information_schema_table_constraints',
	'_wp_sqlite_mysql_information_schema_tables',
	// The undo log and the request frame (runtime/undo-log.mjs).
	'_wp_undo',
	'_wp_undo_state',
	'_wp_frame',
	'_wp_frame_r2',
	'_wp_frame_mark',
	'_wp_plugin_hold',
	// Reader invalidation journal (runtime/replica.mjs). It is rebuilt on the target.
	'_wp_replica_dirty',
	// The mark of an open database import (runtime/import-hold.mjs, #4984).
	'_wp_undo_import',
]);

// pagefeather#4863: the driver's catalog tables, the temporary ones (..._tmp_...) included.
export const CATALOG_PREFIX = '_wp_sqlite_mysql_information_schema_';

const NAMES = new Set(ENGINE_TABLES);
export const isEngineTable = (name) => NAMES.has(name);

// pagefeather#4984, #3793: request-frame state and the reader invalidation journal belong to this object, so a dump
// does not carry them and no check compares their rows. An older build wrote some into dumps: import skips those lines.
// deploy/lib/engine_tables.py and deploy/import/sqlite-transfer.py hold the same list; a test compares them.
export const DUMP_SKIPPED_TABLES = Object.freeze(['_wp_frame', '_wp_frame_r2', '_wp_frame_mark', '_wp_plugin_hold', '_wp_replica_dirty']);
const SKIPPED = new Set(DUMP_SKIPPED_TABLES);
// SQLite names ignore case.
export const isDumpSkipped = (name) => SKIPPED.has(String(name).toLowerCase());
export const isReplicaWatch = (name) => /^_wp_replica_watch_/i.test(String(name));

// pagefeather#5152: the table that `wrangler dev` keeps in a local object. It is the platform's: a dump does not
// carry it, the import does not drop it and no count holds it. deploy/lib/engine_tables.py has the same list.
export const PLATFORM_TABLES = Object.freeze(['__miniflare_do_name']);
export const isPlatformTable = (name) => PLATFORM_TABLES.includes(String(name).toLowerCase());

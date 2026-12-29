// The cron holds off while a database import is in progress (measured 2026-11-12).
//
// Every /_dbimport part asks for a page-cache purge, and that arms the object's alarm. The
// alarm runs the cron (Action Scheduler and WP-Cron), which boots PHP and loads WordPress and
// WooCommerce INSIDE the object, between two import parts, on a half-loaded database. On
// fdprobe1112a (the 2609-product sample store) the cron ran at 03:55:52Z, mid-import, got
// "Error establishing a database connection", and the next part (10) failed with "isolate
// exceeded its memory limit". The ggc-test snapshot restore at 03:12:59Z had the same race.
//
// So each /_dbimport part stores "held until now + IMPORT_HOLD_MS", and the alarm skips the
// cron while that time is in the future. The hold ends by itself after the last part.
export const IMPORT_HOLD_KEY = 'import-hold-until';
export const IMPORT_HOLD_MS = 120 * 1000;

/** Is the cron held? `until` is the stored hold end (ms), or undefined. */
export function cronHeld(until, now) {
	return Number(until || 0) > now;
}

// #4984: between two parts the database is half imported, and a visit would start PHP on it. A first part
// with no end line makes this table, in the transaction of its rows. The part with the end line drops it.
// It does not end by time. It is not data: it is not exported and not counted.
// The name is in the undo log's reserved space (_wp_undo*): PHP's SQL cannot create, read, change or drop it, and no
// dump, export or row count carries it.
export const IMPORT_OPEN_TABLE = '_wp_undo_import';

/** Is the mark in this database? A read every time: the cron leg asks it with the PHP lock held. */
export const importMarked = (sql) => [...sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", IMPORT_OPEN_TABLE).raw()].length > 0;

// One read for each object instance: only /_dbimport changes the answer, and it calls forgetImportOpen.
const openByObject = new WeakMap();

/** Is an import open in this object's database? False with no SQLite database (`sql` is null). */
export function importOpen(object, sql) {
	if (!sql) return false;
	let open = openByObject.get(object);
	if (open === undefined) {
		open = importMarked(sql);
		openByObject.set(object, open);
	}
	return open;
}

export function forgetImportOpen(object) {
	openByObject.delete(object);
}

/** The answer to a request that would run PHP while an import is open. */
export function importRefusal() {
	return new Response('a database import is in progress: try again', {
		status: 503,
		headers: { 'retry-after': '5', 'cache-control': 'private, no-store', 'x-pf-importing': '1' },
	});
}

// #4984: `operator` runs `work` with the PHP lock held. Ask there, so an import that opened while the request
// waited for the lock refuses it too.
export const importGate = (object, sql, operator) => (work) =>
	operator((...args) => (importOpen(object, sql) ? importRefusal() : work(...args)));

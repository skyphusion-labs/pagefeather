// #1810: the retry rate of the classifier over a WordPress + WooCommerce query log, before and after.
//   node runtime/tests/fixtures/retry/retry-rate.mjs [path-to-the-old-mysql-fault.mjs]
// The log is wp-woo-queries.sql beside this file (README.md says where it comes from). Each line is one statement as wpdb or
// WooCommerce sends it; this script adds the SET_VAR hint the way php/hyperdrive-sql-mode.php (skyphusion_hd_hint) does, then asks
// the classifier whether the statement would be sent again after a connection fault (the packet written, so rule 2 only).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MODE = 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
// skyphusion_hd_hint: the hint goes right after the first keyword when it is SELECT, INSERT, UPDATE, REPLACE or DELETE.
export function hinted(sql, mode = MODE) {
	return sql.replace(/^(\s*)(select|insert|update|replace|delete)\b/i, (_m, ws, kw) => `${ws}${kw} /*+ SET_VAR(sql_mode='${mode}') */`);
}
export function loadLog(path = new URL('./wp-woo-queries.sql', import.meta.url)) {
	return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim());
}
export function count(retryable, log = loadLog()) {
	const stmts = log.map((s) => hinted(s));
	return { total: stmts.length, retryable: stmts.filter((s) => retryable(s, null)).length, reads: log.filter((s) => /^(SELECT|SHOW)/i.test(s)).length };
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
	const oldPath = process.argv[2];
	const now = await import('../../../mysql-fault.mjs');
	const a = count(now.retryableRead);
	console.log(`statements ${a.total}, reads (SELECT/SHOW) ${a.reads}`);
	if (oldPath) {
		const old = await import(pathToFileURL(oldPath).href);
		console.log(`old classifier retryable: ${count(old.retryableRead).retryable}`);
	}
	console.log(`new classifier retryable: ${a.retryable}`);
	if (process.env.LIST) for (const s of loadLog()) { const v = now.retryVerdict(hinted(s)); if (!v.ok && /^(SELECT|SHOW|WITH|DESC|EXPLAIN)/i.test(s)) console.log('REFUSED', v.reason, '|', s.slice(0, 90)); }
}

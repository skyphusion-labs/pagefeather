// bq1211 (#2202): makes seed.sql, the autoload-sized table for candidate 2: ROWS rows, TOTAL_BYTES of name plus value (the
// measured autoload read of a site is 294 rows, 46 KiB, #2083). Deterministic filler, no real data. The test
// (seed.test.mjs) checks seed.sql equals this output, so the file cannot drift from the generator.
//   node research/bq1211-boot-stmt-probe/make-seed.mjs > research/bq1211-boot-stmt-probe/seed.sql
import { pathToFileURL } from 'node:url';

export const ROWS = 294;
export const TOTAL_BYTES = 46 * 1024;
export const TABLE = 'bq1211_autoload';
const ALPHA = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

const name = (i) => (i === 0 ? 'siteurl' : `bq1211_opt_${String(i).padStart(4, '0')}`);

export function rows() {
	// Value lengths vary like real options; the last value takes the remainder so the total is exact.
	const out = [];
	let seed = 1234567, used = 0;
	for (let i = 0; i < ROWS; i++) {
		const nm = name(i);
		let len;
		if (i === 0) len = 'https://bq1211.invalid'.length;
		else if (i === ROWS - 1) len = TOTAL_BYTES - used - nm.length;
		else len = 25 + (i * 37) % 240;
		let v = i === 0 ? 'https://bq1211.invalid' : '';
		while (v.length < len) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; v += ALPHA[seed % ALPHA.length]; }
		used += nm.length + v.length;
		out.push([nm, v]);
	}
	return out;
}

export function seedSql() {
	const lines = [
		// The header is a /* */ comment on the CREATE line, never a line of its own: the mysql client sends a comment-only line as its own
		// statement and Vitess answers ERROR 1065 (42000) Query was empty (measured 2026-12-11). No semicolon inside it.
		`/* bq1211 (#2202): the autoload-sized table of the boot statement probe. Test database only. Apply with a writer, the probe user is read-only. */ CREATE TABLE ${TABLE} (`,
		'  option_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,',
		'  option_name VARCHAR(191) NOT NULL,',
		'  option_value LONGTEXT NOT NULL,',
		"  autoload VARCHAR(20) NOT NULL DEFAULT 'yes',",
		'  PRIMARY KEY (option_id),',
		'  UNIQUE KEY option_name (option_name)',
		') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
	];
	const r = rows();
	for (let i = 0; i < r.length; i += 50) {
		const part = r.slice(i, i + 50).map(([n, v]) => `('${n}','${v}','yes')`);
		lines.push(`INSERT INTO ${TABLE} (option_name, option_value, autoload) VALUES`, part.join(',\n') + ';');
	}
	return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(seedSql());

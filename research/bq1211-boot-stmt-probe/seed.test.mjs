// bq1211 (#2202): the seed is the autoload-sized table of candidate 2 (294 rows, 46 KiB), and it is the generator's output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rows, seedSql, ROWS, TOTAL_BYTES } from './make-seed.mjs';
import { TABLE, SQL_BIG, SQL_SMALL } from './probe.mjs';

const here = dirname(fileURLToPath(import.meta.url));

test('seed.sql is exactly what make-seed.mjs makes', () => {
	assert.equal(readFileSync(join(here, 'seed.sql'), 'utf8'), seedSql());
});
test('294 rows, 46 KiB of name plus value, one siteurl row, names unique, every name starts bq1211 (but siteurl)', () => {
	const r = rows();
	assert.equal(r.length, ROWS);
	assert.equal(ROWS, 294);
	assert.equal(r.reduce((n, [a, b]) => n + a.length + b.length, 0), TOTAL_BYTES);
	assert.equal(TOTAL_BYTES, 46 * 1024);
	assert.equal(new Set(r.map(([n]) => n)).size, ROWS);
	assert.equal(r.filter(([n]) => n === 'siteurl').length, 1);
	assert.ok(r.every(([n, v]) => (n === 'siteurl' || n.startsWith('bq1211_')) && /^[A-Za-z0-9:/._-]+$/.test(v)));
});
test('the probe statements read the table the seed makes, and the teardown drops exactly it', () => {
	assert.ok(SQL_BIG.includes(TABLE) && SQL_SMALL.includes(TABLE));
	assert.match(readFileSync(join(here, 'seed.sql'), 'utf8'), new RegExp(`CREATE TABLE ${TABLE} `));
	assert.equal(readFileSync(join(here, 'teardown.sql'), 'utf8').split('\n').filter((l) => l && !l.startsWith('--')).join(''), `DROP TABLE ${TABLE};`);
});

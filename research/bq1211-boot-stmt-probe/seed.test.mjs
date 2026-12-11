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
	assert.deepEqual(statements(readFileSync(join(here, 'teardown.sql'), 'utf8')).map(bare), [`DROP TABLE ${TABLE}`]);
});

// The mysql client sends a comment-only line as its own statement; Vitess answers ERROR 1065 (42000) Query was empty (measured
// 2026-12-11, the first real run). So no statement of either file may be only a comment, and no line may start a `--` comment.
// Statements end at a semicolon at the end of a line (no value in the seed holds one; a test below says so).
const statements = (text) => text.split(/;[ \t]*\r?\n/).map((p) => p.trim()).filter((p) => p !== '');
const bare = (stmt) => stmt.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\n)[ \t]*(--|#)[^\n]*/g, '').trim();
test('no statement of seed.sql or teardown.sql is only a comment, and no line is a -- or # comment (mysql < file, Vitess error 1065)', () => {
	for (const f of ['seed.sql', 'teardown.sql']) {
		const text = readFileSync(join(here, f), 'utf8');
		assert.doesNotMatch(text, /(^|\n)[ \t]*(--|#)/, `${f}: a line comment`);
		const st = statements(text);
		assert.ok(st.length >= 1, f);
		for (const s of st) assert.notEqual(bare(s), '', `${f}: a statement that is only a comment: ${s.slice(0, 40)}`);
		assert.doesNotMatch(text, /\/\*[^*]*;[^*]*\*\//, `${f}: a semicolon inside a comment`);
	}
	assert.equal(statements(readFileSync(join(here, 'seed.sql'), 'utf8')).length, 1 + Math.ceil(ROWS / 50));
	assert.ok(rows().every(([n, v]) => !n.includes(';') && !v.includes(';')), 'no value holds a semicolon, so the splitter is exact');
});
test('the checker can go red: a comment-only line and a comment-only statement are both caught', () => {
	assert.equal(bare('-- only a comment'), '');
	assert.equal(bare('/* only a comment */'), '');
	assert.equal(bare('/* c */ DROP TABLE t'), 'DROP TABLE t');
	assert.deepEqual(statements('-- c\nDROP TABLE t;\n'), ['-- c\nDROP TABLE t']);
});

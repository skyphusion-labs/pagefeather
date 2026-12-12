// The statement reader of the boot prefetch (runtime/sql-read.mjs). It was part of the seqlock module; the seqlock was removed
// (skyphusion-labs/pagefeather#2307) and the reader stayed, unchanged, for runtime/boot-prefetch.mjs. Anything that is not plainly a
// read is not one; a statement that cannot be read with certainty is a write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validPrefix, classify, scan } from '../sql-read.mjs';

const kind = (sql) => classify(sql, 'wp_').kind;

test('a plain read, with the hint, with a leading paren, and the other read words, is read', () => {
	for (const sql of [
		'SELECT option_name, option_value FROM wp_options',
		"SELECT /*+ SET_VAR(sql_mode='TRADITIONAL') */ grp, v FROM wp_skyph_cache_versions",
		'(SELECT 1)',
		'SHOW TABLES', 'DESCRIBE wp_posts', 'DESC wp_posts', 'EXPLAIN SELECT 1',
		"SELECT 'a;b' FROM wp_options", // a semicolon in a string is not a second statement
	]) assert.equal(kind(sql), 'read', sql);
});

test('a write is a write: INSERT, UPDATE, DELETE, REPLACE, DDL, CALL, and a read with INTO', () => {
	for (const sql of [
		"UPDATE wp_options SET option_value = 'x'", 'INSERT INTO wp_posts () VALUES ()', 'DELETE FROM wp_posts', 'REPLACE INTO wp_options VALUES (1)',
		'CREATE TABLE t (a int)', 'DROP TABLE wp_posts', 'CALL p()', 'SELECT 1 INTO @a', 'SELECT * FROM wp_options INTO OUTFILE "/x"',
	]) assert.equal(kind(sql), 'write', sql);
});

test('transaction and session words are not a read and not a write: none', () => {
	for (const sql of ['SET @a = 1', 'USE db', 'START TRANSACTION', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT s', 'RELEASE SAVEPOINT s']) assert.equal(kind(sql), 'none', sql);
});

test('a statement that cannot be read with certainty is a write', () => {
	for (const sql of [
		'', '   ', 'SELECT 1; SELECT 2', "SELECT 'unbalanced", 'SELECT /* unbalanced', 'SELECT /*! 1 */', '/*! DROP TABLE x */ SELECT 1', '123',
	]) assert.equal(kind(sql), 'write', JSON.stringify(sql));
	assert.equal(scan('SELECT 1; SELECT 2'), null);
});

test('a comment hides nothing: a write behind a comment is still a write, a read behind one is read', () => {
	assert.equal(kind('/* c */ UPDATE wp_options SET a = 1'), 'write');
	assert.equal(kind('-- c\nSELECT 1'), 'read');
	assert.equal(kind('# c\nSELECT 1'), 'read');
});

test('validPrefix: 1 to 20 of A-Za-z0-9_ only', () => {
	for (const ok of ['wp_', 'x9_', 'a', 'A_b9']) assert.equal(validPrefix(ok), true, ok);
	for (const bad of ['', "wp_'; DROP TABLE x;--", 'a b', 'wp-', null, undefined, 7, 'x'.repeat(21)]) assert.equal(validPrefix(bad), false, String(bad));
});

test('the seqlock is gone: the module exports no seqlock function', async () => {
	const m = await import('../sql-read.mjs');
	assert.deepEqual(Object.keys(m).sort(), ['classify', 'scan', 'validPrefix']);
});

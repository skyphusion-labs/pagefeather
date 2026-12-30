// node --test runtime/tests/dbmove-check.test.mjs (#5148).
// `dbmove.py import` over HTTP to the real importInto. A file that the import would refuse part way must send
// no request: with --replace, part 0 drops the site's tables.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { importInto } from '../index/db-bridge.mjs';

const DBMOVE = fileURLToPath(new URL('../dbmove.py', import.meta.url));
const DBMOVE_FILE = fileURLToPath(new URL('../../deploy/import/dbmove-file.py', import.meta.url));
const PART_BYTES = 1_500_000;
const dir = mkdtempSync(join(tmpdir(), 'dbmove-check-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function site() {
	const d = new DatabaseSync(':memory:');
	const exec = (sql, ...params) => {
		const st = d.prepare(sql);
		const names = st.columns().map((c) => c.name);
		let rows = [];
		if (names.length) { st.setReturnArrays(true); rows = st.all(...params); } else st.run(...params);
		return { raw: () => rows[Symbol.iterator](), toArray: () => rows };
	};
	const storage = {
		sql: { exec, databaseSize: 0 },
		transactionSync(fn) {
			d.exec('BEGIN');
			try { const r = fn(); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; }
		},
	};
	const tables = () => d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
	return { d, db: storage.sql, storage, tables };
}

async function load(s, file, ...flags) {
	let requests = 0;
	const server = createServer((req, res) => {
		requests++;
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			const url = new URL(req.url, 'http://x');
			let status = 200, body;
			try {
				const text = new TextDecoder().decode(Buffer.concat(chunks)); // as Request.text()
				const done = importInto(s.db, s.storage, text, url.searchParams.get('replace') === '1', url.searchParams.get('append') === '1');
				body = { ...done, databaseBytes: 0 };
			} catch (e) {
				status = 400;
				body = { ok: false, error: String(e.message) };
			}
			res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
		});
	});
	await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
	const out = await new Promise((ok) => execFile('python3', ['-I', DBMOVE, 'import', `http://127.0.0.1:${server.address().port}`, file, ...flags],
		(error, stdout, stderr) => ok({ code: error ? error.code : 0, stdout, stderr })));
	server.close();
	return { ...out, requests };
}

const SECRET = 'customer-data-canary';
const big = SECRET + 'x'.repeat(200_000);
const create = JSON.stringify({ sql: 'CREATE TABLE wp_posts (id INTEGER, body TEXT)' });
const insert = (i, body = big) => JSON.stringify({ sql: 'INSERT INTO "wp_posts" ("id","body") VALUES (?,?)', params: [i, body] });
const end = (rows) => JSON.stringify({ end: true, rows });
// 10 rows of 200 kB: more than one part, so a fault after them is found when part 0 is already loaded.
const ROWS = [create, ...Array.from({ length: 10 }, (_, i) => insert(i))];

function file(name, lines, tail = '\n') {
	const path = join(dir, name);
	writeFileSync(path, lines.join('\n') + tail);
	return path;
}

function oldSite() {
	const s = site();
	s.d.exec("CREATE TABLE wp_old (v TEXT); INSERT INTO wp_old VALUES ('kept')");
	return s;
}

const BAD = [
	['an oversized row after part 0', [...ROWS, insert(10, SECRET + 'x'.repeat(PART_BYTES)), end(11)], /line 12 is \d+ bytes, over the 1500000-byte part limit .*table "wp_posts"/],
	['a broken line after part 0', [...ROWS, insert(10).slice(0, 90), end(11)], /line 12 is not a JSON object/],
	['NaN, which JSON.parse refuses', [...ROWS, `{"sql":"INSERT INTO t VALUES (?)","params":[NaN],"x":"${SECRET}"}`, end(11)], /line 12 is not a JSON object/],
	['a line with no SQL', [...ROWS, JSON.stringify({ row: SECRET }), end(10)], /line 12 has no SQL text/],
	['params that are not a list', [...ROWS, JSON.stringify({ sql: 'INSERT INTO t VALUES (?)', params: SECRET }), end(11)], /line 12 has params that are not a list/],
	// Python takes these for white space, JavaScript does not.
	['a line of U+001C only', [...ROWS, '\u001c', end(10)], /line 12 is not a JSON object/],
	['a line of U+0085 only', [...ROWS, '\u0085', end(10)], /line 12 is not a JSON object/],
	...['\u001c', '\u001f', '\u0085'].map((c) => [`U+${c.charCodeAt(0).toString(16).padStart(4, '0')} before INSERT, which is not counted`,
		[...ROWS, JSON.stringify({ sql: `${c}INSERT INTO wp_posts VALUES (1, 'x')` }), end(11)], /line 13 is the end line and says 11 rows, but the file has 10 INSERT lines/]),
	['an I without a dot, which is not counted', [...ROWS, JSON.stringify({ sql: '\u0131NSERT INTO wp_posts VALUES (1, 2)' }), end(11)], /says 11 rows, but the file has 10 INSERT lines/],
	...Object.entries({ '$b that is a number': { $b: 5 }, '$b that is not base64': { $b: '!!' }, '$b with short padding': { $b: 'QQ=' },
		'$b of one character': { $b: 'Q' }, '$b with padding in the middle': { $b: 'QQ==QQ==' }, '$b with U+000B': { $b: 'QUJD\u000b' },
		'an empty object': {}, 'a list': [] }).map(([what, param]) => [`a parameter: ${what}`,
		[...ROWS, JSON.stringify({ sql: 'INSERT INTO "wp_posts" ("id","body") VALUES (?,?)', params: [10, param] }), end(11)],
		/line 12 has a parameter that is a list, or an object with no base64 text in \$b/]),
	['an error line', [...ROWS, JSON.stringify({ error: SECRET }), end(10)], /line 12 is an error line/],
	['no end line', ROWS, /line 11 is the last line and there is no end line/],
	['a wrong row count', [...ROWS, end(11)], /line 12 is the end line and says 11 rows, but the file has 10 INSERT lines/],
	['an end line with no row count', [...ROWS, '{"end":true}'], /line 12 is the end line and has no row count/],
	['a line after the end line', [...ROWS, end(10), insert(10)], /line 13 comes after the end line \(line 12\)/],
	['two end lines', [...ROWS, end(10), end(10)], /line 13 comes after the end line \(line 12\)/],
];

for (const [name, lines, says] of BAD) {
	test(`#5148: ${name}: nothing is sent`, async () => {
		for (const flags of [['--replace'], []]) {
			const s = flags.length ? oldSite() : site();
			const before = s.tables();
			const out = await load(s, file('bad.jsonl', lines), ...flags);
			assert.equal(out.requests, 0, out.stderr);
			assert.equal(out.code, 1, out.stderr);
			assert.match(out.stderr, says);
			assert.match(out.stderr, /: nothing was sent/);
			assert.ok(!(out.stderr + out.stdout).includes(SECRET), 'row content is printed');
			assert.deepEqual(s.tables(), before);
		}
	});
}

test('#5148: a good file of more than one part loads, with and without --replace', async () => {
	// A line of exactly the part limit is sent. Blank lines after the end line stay valid.
	const exact = insert(10, 'x'.repeat(PART_BYTES - Buffer.byteLength(insert(10, '') + '\n')));
	for (const flags of [['--replace'], []]) {
		const s = flags.length ? oldSite() : site();
		const out = await load(s, file('good.jsonl', [...ROWS, exact, end(11)], '\n\n\n'), ...flags);
		assert.equal(out.code, 0, out.stderr);
		assert.ok(out.requests > 1, String(out.requests));
		assert.deepEqual(s.tables(), ['wp_posts']);
		assert.equal(s.d.prepare('SELECT COUNT(*) AS n FROM wp_posts').get().n, 11);
	}
});

test('#5148: white space and blobs that the importer accepts are accepted', async () => {
	const values = [{ $b: 'QUJD' }, { $b: 'QQ==' }, { $b: 'QQ' }, { $b: 'QUI' }, { $b: ' QU\tJD\r\n' }, { $b: '' }, { $b: 'QR==' }, true, null, 1.5];
	const lines = [
		JSON.stringify({ sql: 'CREATE TABLE t (v)' }),
		'\ufeff',
		'\u00a0\u2028\u3000',
		...values.map((v) => JSON.stringify({ sql: 'INSERT INTO t VALUES (?)', params: [v] })),
		JSON.stringify({ sql: '\ufeffINSERT INTO t VALUES (?)', params: ['bom'] }),
		end(values.length + 1),
	];
	const s = site();
	const out = await load(s, file('forms.jsonl', lines), '--replace');
	assert.equal(out.code, 0, out.stderr);
	assert.equal(s.d.prepare('SELECT COUNT(*) AS n FROM t').get().n, values.length + 1);
});

test('#5148: the old forms of a dump still load', async () => {
	// Numbers as parameters, a UNIQUE index after the rows (#5135), CRLF, a byte order mark, no "ints" mark.
	const old = [
		'\ufeff' + JSON.stringify({ sql: 'CREATE TABLE p (id INTEGER PRIMARY KEY, code TEXT)' }),
		JSON.stringify({ sql: 'INSERT INTO "p" ("id","code") VALUES (?,?)', params: [1, 'a'] }),
		'',
		JSON.stringify({ sql: 'CREATE UNIQUE INDEX p__code ON p (code)' }),
		JSON.stringify({ end: true, rows: 1 }),
	];
	const s = site();
	const out = await load(s, file('old.jsonl', old.map((l) => l && l + '\r'), '\n'), '--replace');
	assert.equal(out.code, 0, out.stderr);
	assert.equal(s.d.prepare('SELECT COUNT(*) AS n FROM p').get().n, 1);
});

test('#5148: dbmove-file.py from-sqlite stops at a row that the import cannot send, and leaves no file', async () => {
	const source = join(dir, 'big.sqlite');
	const d = new DatabaseSync(source);
	d.exec('CREATE TABLE wp_options (v TEXT)');
	d.prepare('INSERT INTO wp_options VALUES (?)').run(SECRET + 'x'.repeat(1_600_000));
	d.close();
	const out = join(dir, 'big.jsonl');
	const run = await new Promise((ok) => execFile('python3', ['-I', DBMOVE_FILE, 'from-sqlite', source, out],
		(error, stdout, stderr) => ok({ code: error ? error.code : 0, stderr })));
	assert.equal(run.code, 1, run.stderr);
	assert.match(run.stderr, /table wp_options row 1: the line is \d+ bytes, over the 1500000-byte part limit/);
	assert.ok(!run.stderr.includes(SECRET), 'row content is printed');
	assert.ok(!existsSync(out) && !existsSync(out + '.part'), 'a file is left');
});

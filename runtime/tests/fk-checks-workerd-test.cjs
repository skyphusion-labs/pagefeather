// pagefeather#5194: FOREIGN_KEY_CHECKS = 0 in the object, on workerd: its PRAGMA, its sync(), its commit checks and a
// stop of the object. Run after npm ci --prefix deploy/tools.
const { createRequire } = require('node:module');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const tools = createRequire(join(__dirname, '../../deploy/tools/package.json'));
const { Miniflare } = tools('miniflare');
const { buildSync } = tools('esbuild');

const off = (sql) => ({ sql, keysOff: true });
const PARENT = 'CREATE TABLE par (id INTEGER PRIMARY KEY)';
const CHILD = 'CREATE TABLE chi (id INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id) ON DELETE CASCADE ON UPDATE CASCADE)';
const SETUP = [{ raw: PARENT }, { raw: CHILD }, { raw: 'INSERT INTO par VALUES (1)' }, { raw: 'INSERT INTO chi VALUES (1, 1)' }, { sync: true }];
// An orphan that a request with the checks off left.
const ORPHAN = off('INSERT INTO chi VALUES (2, 9)');
const STATE = { par: [[1]], chi: [[1, 1], [2, 9]] };

async function main() {
	const script = buildSync({
		entryPoints: [join(__dirname, 'fixtures/fk-checks-workerd.mjs')],
		bundle: true, write: false, external: ['cloudflare:*', 'node:*'], platform: 'neutral', format: 'esm',
	}).outputFiles[0].text;
	const dir = mkdtempSync(join(tmpdir(), 'pf-fk-checks-'));
	const mf = new Miniflare({
		cf: false, host: '127.0.0.1', port: 0, compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
		durableObjectsPersist: dir, durableObjects: { DB: { className: 'Trial', useSQLite: true } },
		outboundService: () => new Response(null, { status: 403 }), modules: true, script,
	});
	// A reset ends the request with an error: null.
	const call = async (object, steps) => {
		try {
			const r = await mf.dispatchFetch('https://test.invalid/' + object, steps ? { method: 'POST', body: JSON.stringify(steps) } : {});
			const text = await r.text();
			return r.status === 200 ? JSON.parse(text) : null;
		} catch {
			return null;
		}
	};
	// The state after the resets are over.
	const state = async (object) => {
		for (let i = 0; i < 4; i++) {
			const s = await call(object);
			if (s) return s;
		}
		return null;
	};
	const pick = (s, ...names) => Object.fromEntries(names.map((n) => [n, s[n]]));
	const ok = (s) => {
		for (const r of s.replies) assert.equal(r.ok, true, r.error);
		return s;
	};
	let failed = 0;
	let count = 0;
	const test = async (name, fn) => {
		const object = `o${++count}`;
		try {
			await fn(object);
			console.log('ok', name);
		} catch (e) {
			failed++;
			console.log('FAIL', name, e.message);
		}
	};
	try {
		await test('a child INSERT with its parent there makes no sync', async (o) => {
			const before = ok(await call(o, SETUP)).syncs;
			const s = ok(await call(o, [off('INSERT INTO chi VALUES (3, 1)')]));
			assert.equal(s.syncs, before);
		});
		await test('a child INSERT with no parent row is taken, and the keys are on again', async (o) => {
			await call(o, SETUP);
			const s = ok(await call(o, [ORPHAN]));
			assert.deepEqual(pick(s, 'par', 'chi', 'keys'), { ...STATE, keys: 1 });
			assert.equal(s.replies[0].noted, 0, 'the first try is not a failed statement');
			const again = await call(o, [{ sql: 'INSERT INTO chi VALUES (4, 9)' }]);
			assert.equal(again.replies[0].ok, false, 'without the setting the key is checked');
		});
		await test('a child INSERT before the parent table is there is taken', async (o) => {
			const s = ok(await call(o, [{ raw: CHILD }, { sync: true }, off('INSERT INTO chi VALUES (1, 1)')]));
			assert.deepEqual(s.chi, [[1, 1]]);
		});
		await test('DELETE of a parent runs no action', async (o) => {
			await call(o, SETUP);
			const s = ok(await call(o, [off('DELETE FROM par WHERE id = 1')]));
			assert.deepEqual(pick(s, 'par', 'chi', 'keys'), { par: [], chi: [[1, 1]], keys: 1 });
		});
		await test('UPDATE of a parent key runs no action', async (o) => {
			await call(o, SETUP);
			const s = ok(await call(o, [off('UPDATE par SET id = 5 WHERE id = 1')]));
			assert.deepEqual(pick(s, 'par', 'chi'), { par: [[5]], chi: [[1, 1]] });
		});
		await test('REPLACE of a parent runs no action', async (o) => {
			await call(o, SETUP);
			const s = ok(await call(o, [off('REPLACE INTO par VALUES (1)')]));
			assert.deepEqual(pick(s, 'par', 'chi'), { par: [[1]], chi: [[1, 1]] });
		});
		await test('DROP TABLE of a parent is taken, and the child keeps its rows', async (o) => {
			await call(o, SETUP);
			const s = ok(await call(o, [off('DROP TABLE par')]));
			assert.deepEqual(pick(s, 'par', 'chi', 'keys'), { par: undefined, chi: [[1, 1]], keys: 1 });
		});
		await test('a statement list with the setting drops a parent', async (o) => {
			await call(o, SETUP);
			const s = ok(await call(o, [{ list: [{ sql: 'DROP TABLE par' }], keysOff: true, rebuild: false, table: 'par' }]));
			assert.deepEqual(pick(s, 'par', 'chi', 'keys'), { par: undefined, chi: [[1, 1]], keys: 1 });
		});
		await test('a site trigger that writes a child runs with the keys off', async (o) => {
			await call(o, SETUP);
			const s = ok(await call(o, [{ raw: 'CREATE TABLE lone (id INTEGER PRIMARY KEY)' }, { raw: 'CREATE TRIGGER t AFTER INSERT ON lone BEGIN INSERT INTO chi VALUES (NEW.id, 9); END' }, { sync: true }, off('INSERT INTO lone VALUES (7)')]));
			assert.deepEqual(s.chi, [[1, 1], [7, 9]]);
		});
		await test('a table with no foreign key makes no sync', async (o) => {
			const before = ok(await call(o, [...SETUP, { raw: 'CREATE TABLE lone (id INTEGER PRIMARY KEY)' }, { sync: true }])).syncs;
			const s = ok(await call(o, [off('INSERT INTO lone VALUES (1)'), off('UPDATE lone SET id = 2'), off('DELETE FROM lone')]));
			assert.equal(s.syncs, before);
		});
		await test('a statement that fails for another reason answers its error, with the keys on', async (o) => {
			await call(o, SETUP);
			const s = await call(o, [off('INSERT INTO chi VALUES (1, 1)'), off('UPDATE chi SET nothing = 1')]);
			assert.deepEqual(s.replies.map((r) => [r.ok, r.noted]), [[false, 1], [false, 1]]);
			assert.equal(s.keys, 1);
		});
		// The request that fails: it deletes the orphan of an earlier request, and a parent, with the checks off.
		const WRITES = [off('DELETE FROM chi WHERE id = 2'), off('DELETE FROM par WHERE id = 1'), off('INSERT INTO chi VALUES (3, 8)')];
		for (const how of ['request', 'rollback', 'ended', 'dead']) {
			await test(`writes with the checks off are undone: ${how}`, async (o) => {
				await call(o, [...SETUP, ORPHAN, { sync: true }]);
				const request = [{ arm: 'req-1' }, ...(how === 'rollback' ? [{ txn: { op: 'begin' } }] : []), ...WRITES, { sync: true }];
				const last = how === 'dead' ? [{ abort: true }] : [how === 'rollback' ? { txn: { op: 'rollback' } } : { fail: how }, { end: true }];
				await call(o, [...request, ...last]);
				const s = await state(o);
				assert.deepEqual(pick(s, 'par', 'chi', 'keys', 'stranded'), { ...STATE, keys: 1, stranded: false });
			});
		}
		await test('a stop between OFF and ON: the next object has the keys on', async (o) => {
			await call(o, SETUP);
			assert.equal(await call(o, [{ die: 'foreign_keys = ON' }, ORPHAN]), null);
			const s = await state(o);
			assert.deepEqual([s.keys, s.starts > 1], [1, true]);
		});
		await test('a stop with the keys off in a request: the request is undone', async (o) => {
			await call(o, [...SETUP, ORPHAN, { sync: true }]);
			assert.equal(await call(o, [{ arm: 'req-1' }, off('DELETE FROM chi WHERE id = 2'), { die: 'foreign_keys = ON' }, off('DELETE FROM par')]), null);
			const s = await state(o);
			assert.deepEqual(pick(s, 'par', 'chi', 'keys', 'stranded'), { ...STATE, keys: 1, stranded: false });
		});

		// A key with no action: SQLite refuses a DELETE or UPDATE of the child while it cannot use the parent, also
		// one of the undo. Each site must open again with its data as before.
		const BARE_CHILD = { raw: 'CREATE TABLE chi (id INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id), v TEXT)' };
		const INSERT = off("INSERT INTO chi VALUES (1, 1, 'a')");
		const undone = async (o, chi) => {
			const s = await state(o);
			assert.ok(s, 'the site stays closed');
			assert.deepEqual(pick(s, 'chi', 'keys', 'stranded'), { chi, keys: 1, stranded: false });
			assert.equal((await call(o, [{ raw: 'CREATE TABLE later (id int)' }])).keys, 1);
		};
		const NEXT = [{ raw: 'CREATE TABLE lone (id int)' }, { sync: true }];
		const BEGIN = { txn: { op: 'begin' } };
		// The writes of a request, each reply checked before its undo: a refused write would pass each case below.
		const wrote = async (o, steps, chi) => {
			const s = ok(await call(o, [{ arm: 'req-1' }, ...steps, { sync: true }]));
			assert.deepEqual([s.replies.every((r) => r.ok), s.chi], [true, chi]);
		};
		const ROW = [[1, 1, 'a']];
		for (const [name, how] of [['a failed request', [{ fail: 'request' }]], ['a failed write', [{ fail: 'keep' }]], ['a dead isolate', [{ abort: true }]], ['a run that the lock ended', [{ fail: 'ended' }]]]) {
			await test(`a child row without its parent table is undone: ${name}`, async (o) => {
				await call(o, [BARE_CHILD, { sync: true }]);
				await wrote(o, [INSERT], ROW);
				await call(o, how);
				await undone(o, []);
			});
			await test(`a change of a child whose parent table was dropped is undone: ${name}`, async (o) => {
				ok(await call(o, [{ raw: PARENT }, BARE_CHILD, { raw: 'INSERT INTO par VALUES (1)' }, { raw: "INSERT INTO chi VALUES (1, 1, 'a')" }, { sync: true }]));
				ok(await call(o, [off('DROP TABLE par'), { sync: true }]));
				await wrote(o, [{ sql: "UPDATE chi SET v = 'b'" }], [[1, 1, 'b']]);
				await call(o, how);
				await undone(o, ROW);
			});
			await test(`a child row of a key that SQLite cannot use is undone: ${name}`, async (o) => {
				await call(o, [{ raw: 'CREATE TABLE par (id INTEGER)' }, BARE_CHILD, { sync: true }]);
				await wrote(o, [INSERT], ROW);
				await call(o, how);
				await undone(o, []);
			});
		}
		// The undo paths of a PHP transaction. With a commit point before it the frame is closed at the ROLLBACK.
		const POINT = [off('INSERT INTO lone VALUES (1)'), { point: 'ddl' }];
		const SAVE = { txn: { op: 'savepoint', name: 'a' } };
		for (const [name, before, undo] of [
			['ROLLBACK', [], { txn: { op: 'rollback' } }],
			['ROLLBACK after a commit point', POINT, { txn: { op: 'rollback' } }],
			['ROLLBACK TO', [], { txn: { op: 'rollback_to', name: 'a' } }],
			['the end of the request', [], { end: true }],
			['a failed request', [], { fail: 'request' }],
			['a failed request after a commit point', POINT, { fail: 'request' }],
		]) {
			await test(`a child row without its parent table in a transaction is undone: ${name}`, async (o) => {
				await call(o, [BARE_CHILD, ...NEXT.slice(0, 1), { sync: true }]);
				await wrote(o, [...before, BEGIN, SAVE, INSERT], ROW);
				const s = ok(await call(o, [undo]));
				assert.deepEqual([s.replies.every((r) => r.ok), s.chi, s.keys, s.stranded], [true, [], 1, false]);
				const after = ok(await call(o, [{ txn: { op: 'commit' } }, { end: true }]));
				assert.deepEqual([after.chi, after.keys, after.stranded], [[], 1, false]);
			});
		}
		// No retry where nothing can wait: arm() is refused, and the next request's recovery does the undo.
		for (const [name, before] of [['', []], [' after a commit point', POINT]]) {
			await test(`a transaction that an earlier run left open${name}: arm() is refused, and the next request finds no row`, async (o) => {
				await call(o, [BARE_CHILD, ...NEXT.slice(0, 1), { sync: true }]);
				await wrote(o, [...before, BEGIN, INSERT], ROW);
				const s = await call(o, [{ arm: 'req-2' }]);
				assert.deepEqual([s.replies[0]?.ok, s.stranded], [false, true], 'arm() is refused');
				await undone(o, []);
			});
		}
		// The run ends while the retry waits: the retry must not touch the log, which is the next run's.
		await test('a run that the lock ends while its ROLLBACK waits: the write of the next run stays', async (o) => {
			await call(o, [BARE_CHILD, ...NEXT.slice(0, 1), { sync: true }]);
			await wrote(o, [BEGIN, INSERT], ROW);
			const s = ok(await call(o, [{ endInWait: off('INSERT INTO lone VALUES (7)') }, { txn: { op: 'rollback' } }]));
			assert.deepEqual([s.replies[0].ended, s.chi, s.lone, s.keys, s.stranded], [true, [], [[7]], 1, false]);
		});
		// A child without a rowid gets its rows back from an action only, so the recovery keeps the keys on. Where they
		// refuse the replay, it runs with them off, last: the site opens.
		await test('the recovery of a table whose actions need the keys, and that they refuse: the site opens', async (o) => {
			// The log deletes a row of par (the undo of its INSERT) under a child without a rowid that has a row, and
			// deletes a row of chi, whose parent table is not there.
			await call(o, [{ raw: PARENT }, { raw: 'CREATE TABLE lone (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES par (id) ON DELETE CASCADE) WITHOUT ROWID' }, { raw: 'INSERT INTO par VALUES (1)' }, { raw: 'INSERT INTO lone VALUES (1, 1)' }, { raw: 'CREATE TABLE chi (id INTEGER PRIMARY KEY, par_id INTEGER REFERENCES gone (id), v TEXT)' }, { sync: true }]);
			await wrote(o, [INSERT, off('INSERT INTO par VALUES (2)')], ROW);
			assert.equal(ok(await call(o, [{ unreachable: true }])).replies[0].unreachable, true, 'the case this test is for');
			await call(o, [{ abort: true }]);
			await undone(o, []);
			const last = await state(o);
			assert.deepEqual([last.par, last.lone], [[[1]], [[1, 1]]]);
		});
	} finally {
		await mf.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(failed, 0, `${failed} of ${count} cases failed`);
	console.log(count, 'cases');
}

main().catch((e) => {
	console.error(e.message);
	process.exitCode = 1;
});

// #4887, #4997: a rollback or a recovery must never delete the only copy of a file. A request that deletes, moves away or
// overwrites a file that it did not create gets a mark, and with the mark no file of the request is deleted. The frame is
// named 'rolled-back' only after the file deletes worked. The real undo log, R2 ops and delete on node:sqlite; the bucket
// is in memory. A recovery is made by a NEW undo log on the same database, as after an isolate reset.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createUndoLog } from '../undo-log.mjs';
import { IMPORT_OPEN_TABLE, importMarked } from '../import-hold.mjs';
import { r2op, deleteFrameR2, recordNewFile } from '../index/r2-ops.mjs';
import { readFileSync } from 'node:fs';
import { txnRecover } from '../index/db-bridge.mjs';

const quiet = async (fn) => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };

function site(seed = { a: 'original' }) {
	const d = new DatabaseSync(':memory:');
	const fault = { sql: null, commit: false, bucketDelete: false, head: false };
	const cursor = (rows, cols, changes) => ({
		columnNames: cols, rowsRead: rows.length, rowsWritten: changes,
		raw: () => rows[Symbol.iterator](),
		toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))),
		one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])),
	});
	const db = {
		exec: (sql, ...params) => {
			if (fault.sql && fault.sql.test(sql)) throw new Error('database or disk is full: SQLITE_FULL');
			const st = d.prepare(sql);
			const cols = st.columns().map((c) => c.name);
			if (!cols.length) return cursor([], [], st.run(...params).changes);
			st.setReturnArrays(true);
			return cursor(st.all(...params), cols, 0);
		},
	};
	let depth = 0;
	const storage = {
		transactionSync(fn) {
			const name = 'ts' + depth++;
			d.exec('SAVEPOINT ' + name);
			try {
				const r = fn();
				if (fault.commit && depth === 1) throw new Error('COMMIT failed: database or disk is full');
				d.exec('RELEASE ' + name);
				return r;
			} catch (e) {
				d.exec('ROLLBACK TO ' + name);
				d.exec('RELEASE ' + name);
				throw e;
			} finally {
				depth--;
			}
		},
	};
	db.storage = storage;
	db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
	db.exec("INSERT INTO t (v) VALUES ('old')");

	const files = new Map(Object.entries(seed));
	const MEDIA = {
		head: async (k) => { if (fault.head) { fault.head = false; throw new Error('R2 head failed'); } return files.has(k) ? {} : null; },
		get: async (k) => (files.has(k) ? { body: files.get(k), httpMetadata: {} } : null),
		put: async (k, body) => void files.set(k, typeof body === 'string' ? body : new TextDecoder().decode(body)),
		delete: async (k) => { if (fault.bucketDelete) throw new Error('R2 delete failed'); files.delete(k); },
	};
	const IMAGES = { input: (body) => ({ transform() { return this; }, output: async () => ({ response: () => new Response('size of ' + body) }) }) };

	// One isolate: its own undo log and R2 state.
	function isolate() {
		const stats = { r2: {}, failures: [] };
		const u = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, objectCacheDrop: () => {}, dropOptionsCache: () => {}, log: () => {}, frames: true });
		const state = { dbState: { undoLog: u, sqlDb: db, sqlStorage: storage }, stats, env: { MEDIA, IMAGES }, reserveTableReady: true, uploadRun: null };
		const noted = [];
		const op = (o) => quiet(() => r2op(o, state, (f) => noted.push(f)));
		const write = (v) => {
			const sql = `UPDATE t SET v = '${v}'`;
			u.statement(db, storage, sql, () => { const cur = db.exec(sql); u.afterStatement(db, sql, cur.rowsWritten); return cur; }, []);
		};
		const clean = async (rb, progress) => (rb && rb.r2 && rb.r2.length ? quiet(() => deleteFrameR2(rb.req, rb.r2, state, progress)) : true);
		return {
			u, state, noted, op, write,
			put: (key, body = 'new') => op({ op: 'put', key, body: btoa(body) }),
			del: (key) => op({ op: 'delete', key }),
			move: (from, to) => op({ op: 'copy', from, to, move: true }),
			copy: (from, to) => op({ op: 'copy', from, to }),
			images: (src, dest) => op({ op: 'images', jobs: [{ src, dest, format: 'image/jpeg' }] }),
			rollback: async (progress) => clean(u.rollbackFrame(db, storage), progress),
			recover: async (progress) => clean(u.recover(db, storage), progress),
		};
	}
	const first = isolate();
	first.u.arm(db, 'r1', storage);
	return {
		db, storage, files, fault, isolate, first,
		row: () => db.exec('SELECT v FROM t').one().v,
		label: (req = 'r1') => isolate().u.status(db, req)?.state, // as a probe after a reset reads it
	};
}

// Each case runs twice: a rollback in the isolate of the request, and a recovery by the next isolate.
// left: the bucket after it. row: the value that must be in the database again.
function both(name, seed, run, left, label, row = 'old') {
	for (const how of ['rollback', 'recovery']) {
		test(`#4887 ${name}: ${how}`, async () => {
			const s = site(seed);
			await run(s.first);
			assert.notEqual(s.row(), row, 'there is something to undo');
			await (how === 'rollback' ? s.first.rollback() : s.isolate().recover());
			assert.deepEqual([Object.fromEntries(s.files), s.label(), s.row()], [left, label, row]);
		});
	}
}

const LEFT = 'files-left';
const BACK = 'rolled-back';

// Controls: nothing of another request is touched, so the rollback deletes what the request made and says so.
both('control, a new file', { a: 'original' }, async (r) => { await r.put('n'); r.write('n'); }, { a: 'original' }, BACK);
both('control, a rename of a file the request made', {}, async (r) => { await r.put('tmp'); await r.move('tmp', 'final'); r.write('final'); }, {}, BACK);
both('control, a staged upload moved to a new name', { 'staging/x': 'up' }, async (r) => { await r.move('staging/x', 'n'); r.write('n'); }, {}, BACK);
both('control, a new image size', { src: 'pic' }, async (r) => { await r.images('src', 'n'); r.write('n'); }, { src: 'pic' }, BACK);

both('a rename, then a row', { a: 'original' }, async (r) => { await r.move('a', 'b'); r.write('b'); }, { b: 'original' }, LEFT);
both('a delete and a put of the same name', { a: 'original' }, async (r) => { await r.del('a'); await r.put('a'); r.write('a'); }, { a: 'new' }, LEFT);
both('a row, a delete, a put of the same name, a row', { a: 'original' }, async (r) => { r.write('first'); await r.del('a'); await r.put('a'); r.write('a'); }, { a: 'new' }, LEFT, 'first');
both('a delete and an image job of the same name', { a: 'original', src: 'pic' }, async (r) => { await r.del('a'); await r.images('src', 'a'); r.write('a'); }, { src: 'pic', a: 'size of pic' }, LEFT);
both('a row, a delete, an image job of the same name, a row', { a: 'original', src: 'pic' }, async (r) => { r.write('first'); await r.del('a'); await r.images('src', 'a'); r.write('a'); }, { src: 'pic', a: 'size of pic' }, LEFT, 'first');
both('rename away, a new file, rename back', { a: 'original' }, async (r) => { await r.move('a', 'bak'); await r.put('a'); await r.move('bak', 'a'); r.write('a'); }, { a: 'original' }, LEFT);
both('a placeholder, then a rename over it', { a: 'original' }, async (r) => { await r.put('b'); await r.move('a', 'b'); r.write('b'); }, { b: 'original' }, LEFT);
both('a copy, then a delete of the source', { a: 'original' }, async (r) => { await r.copy('a', 'b'); await r.del('a'); r.write('b'); }, { b: 'original' }, LEFT);
both('a backup copy, then a put over the original', { a: 'original' }, async (r) => { await r.copy('a', 'a.bak'); await r.put('a'); r.write('a'); }, { a: 'new', 'a.bak': 'original' }, LEFT);
both('a put over a file, and a new file', { a: 'original' }, async (r) => { await r.put('n'); await r.put('a'); r.write('a'); }, { a: 'new', n: 'new' }, LEFT);
both('an image job over a file, and a new file', { a: 'original', src: 'pic' }, async (r) => { await r.put('n'); await r.images('src', 'a'); r.write('a'); }, { a: 'size of pic', src: 'pic', n: 'new' }, LEFT);
both('a copy over a file, and a new file', { a: 'original', c: 'c' }, async (r) => { await r.copy('c', 'a'); await r.put('n'); r.write('a'); }, { a: 'c', c: 'c', n: 'new' }, LEFT);
both('a delete before the first write', { a: 'original' }, async (r) => { await r.del('a'); await r.put('a'); r.write('a'); r.write('a2'); }, { a: 'new' }, LEFT);

for (const how of ['rollback', 'recovery']) {
	test(`#4997 an R2 delete that fails leaves the label files-left: ${how}`, async () => {
		const s = site({});
		await s.first.put('n');
		s.first.write('n');
		s.fault.bucketDelete = true;
		const gone = await (how === 'rollback' ? s.first.rollback() : s.isolate().recover());
		assert.deepEqual([gone, [...s.files.keys()], s.label()], [false, ['n'], LEFT]);
	});
}

test('#4997 deletes stopped at the bound of an ended run leave the label files-left', async () => {
	const s = site({});
	await s.first.put('n');
	s.first.write('n');
	await s.first.rollback({ stop: true, deleted: 0 });
	assert.deepEqual([[...s.files.keys()], s.label()], [['n'], LEFT]);
});

test('#4887 the mark stays through a commit point, and a new start of the same request id clears it', async () => {
	const s = site();
	await s.first.del('a');
	s.first.u.commitPoint(s.db, 'http');
	await s.first.put('n');
	s.first.write('n');
	await s.isolate().recover();
	assert.deepEqual([[...s.files.keys()], s.label()], [['n'], LEFT]);

	const again = s.isolate();
	again.u.arm(s.db, 'r1', s.storage);
	await again.put('m');
	again.write('m');
	await again.rollback();
	assert.deepEqual([[...s.files.keys()], s.label()], [['n'], BACK]);
});

test('#4887 a finished request clears its mark', async () => {
	const s = site();
	await s.first.del('a');
	s.first.write('x');
	s.first.u.end(s.db, s.storage);
	assert.equal(s.db.exec('SELECT COUNT(*) AS n FROM _wp_frame_mark').one().n, 0);
});

test('#4887 a later cron job of one run makes a deleted name again: its rollback keeps the file', async () => {
	const s = site();
	const run = s.isolate();
	run.u.arm(s.db, 'cron-1', s.storage);
	run.u.cronLeg(s.storage);
	await run.del('a');
	run.u.cronBoundary();
	await run.put('a');
	run.write('a');
	await run.rollback();
	assert.deepEqual(Object.fromEntries(s.files), { a: 'new' });
});

test('#4887 a delete whose mark cannot be stored is refused, and the file stays', async () => {
	const s = site();
	s.fault.sql = /_wp_frame_mark \(/;
	for (const reply of [await s.first.del('a'), await s.first.move('a', 'b')]) assert.equal(reply.ok, false);
	assert.deepEqual([Object.fromEntries(s.files), s.first.noted.length], [{ a: 'original' }, 2]);
});

test('#4887 a put over a file goes on when its mark cannot be stored, and this isolate keeps the mark', async () => {
	const s = site();
	s.fault.sql = /_wp_frame_mark \(/;
	assert.equal((await s.first.put('a')).ok, true);
	s.fault.sql = null;
	s.first.write('a');
	await s.first.rollback();
	assert.deepEqual([[...s.files.keys()], s.label()], [['a'], LEFT]);
});

test('#4887 a new file that cannot be recorded marks the request for the next isolate too', async () => {
	const s = site({});
	await s.first.put('n');
	s.fault.head = true;
	await s.first.put('lost');
	s.first.write('n');
	await s.isolate().recover();
	assert.deepEqual([[...s.files.keys()].sort(), s.label()], [['lost', 'n'], LEFT]);
});

// The mark of a file with no record is made before the frame, and the close of the request fails at COMMIT: the recovery
// of the same isolate must still have it.
test('#4997 a failed COMMIT at the end of the request keeps the mark of a file with no record', async () => {
	const s = site({});
	s.fault.sql = /_wp_frame_mark \(/;
	s.fault.head = true;
	await s.first.put('lost');
	s.fault.sql = null;
	s.first.write('lost');
	s.fault.commit = true;
	assert.throws(() => s.first.u.end(s.db, s.storage));
	s.fault.commit = false;
	s.first.u.closeFailed(new Error('COMMIT failed'));
	await s.first.recover();
	assert.deepEqual([[...s.files.keys()], s.label()], [['lost'], LEFT]);
});

// #4984, #4887: a recovery can find an import open and a file mark, when the recovery before the first part failed. The
// rows come back, no file is deleted, and the import stays open with its count.
test('#4887 a recovery with an open import and a file mark keeps both the file and the import mark', async () => {
	const s = site();
	s.db.exec(`CREATE TABLE ${IMPORT_OPEN_TABLE} (loaded INTEGER NOT NULL)`);
	s.db.exec(`INSERT INTO ${IMPORT_OPEN_TABLE} VALUES (5)`);
	await s.first.del('a');
	await s.first.put('n');
	s.first.write('n');
	await s.isolate().recover();
	assert.deepEqual([[...s.files.keys()], s.label(), s.row()], [['n'], LEFT, 'old']);
	assert.equal(importMarked(s.db), true);
	assert.equal(s.db.exec(`SELECT loaded FROM ${IMPORT_OPEN_TABLE}`).one().loaded, 5);
	assert.equal(s.db.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?", IMPORT_OPEN_TABLE).one().n, 0, 'the undo log does not record the import mark');
});

// #4997: the PhpRuntime constructor recovers before dbState has a database.
test('#4997 the recovery of the constructor names a request rolled back after its files are deleted', async () => {
	const s = site({});
	await s.first.put('n');
	s.first.write('n');
	const next = s.isolate();
	next.state.dbState.sqlDb = null;
	await quiet(() => txnRecover(s.db, s.storage, () => next.u, (req, keys) => deleteFrameR2(req, keys, next.state)));
	assert.deepEqual([[...s.files.keys()], s.label()], [[], BACK]);
});

test('#4997 a put or an image job whose record cannot be stored is refused when a frame is open', async () => {
	const s = site({ src: 'pic' });
	s.first.write('a');
	s.fault.sql = /_wp_frame_(r2|mark) \(/;
	assert.equal((await s.first.put('n')).ok, false);
	assert.deepEqual((await s.first.images('src', 'm')).failedKeys, ['m']);
	assert.deepEqual([[...s.files.keys()], s.first.noted.length], [['src'], 2]);
});

test('#4997 and it is refused when the request has a file record', async () => {
	const s = site({});
	await s.first.put('n');
	s.fault.sql = /_wp_frame_(r2|mark) \(/;
	assert.equal((await s.first.put('m')).ok, false);
	assert.deepEqual([...s.files.keys()], ['n']);
});

test('#4997 a mark that is only in memory is stored by the next frame open, or the frame does not open', async () => {
	const s = site({});
	s.fault.sql = /_wp_frame_(r2|mark) \(/;
	assert.equal((await s.first.put('n')).ok, true);
	assert.throws(() => s.first.write('n'), /SQLITE_FULL/);
	assert.deepEqual([s.first.u.frameOpen(), s.row()], [false, 'old']);
	s.fault.sql = null;
	s.first.write('n');
	await s.isolate().recover();
	assert.deepEqual([[...s.files.keys()], s.label()], [['n'], LEFT]);
});

test('#4997 no new file of a marked request is recorded', async () => {
	const s = site();
	await s.first.del('a');
	await s.first.put('n');
	assert.deepEqual(s.first.u.r2Keys(s.db, 'r1'), []);
});

test('#4997 a new start of a request id removes the row of the earlier attempt', async () => {
	const s = site({});
	s.first.write('a');
	await s.first.rollback();
	assert.equal(s.label(), BACK);
	s.first.u.arm(s.db, 'r1', s.storage);
	assert.equal(s.label(), undefined);
});

test('#4997 a recovery with no open frame turns a stored mark into files-left and clears the rows of dead requests', async () => {
	const s = site({ a: 'original' });
	await s.first.put('n');
	await s.first.del('a');
	await s.isolate().recover();
	const count = (t) => s.db.exec(`SELECT COUNT(*) AS n FROM ${t}`).one().n;
	assert.deepEqual([s.label(), count('_wp_frame_mark'), count('_wp_frame_r2')], [LEFT, 0, 0]);
});

test('#4997 cron runs that only delete files keep the frame history at its limit', async () => {
	const s = site({});
	for (let i = 0; i < 40; i++) {
		s.first.u.arm(s.db, 'cron-' + i, s.storage);
		s.first.u.cronLeg(s.storage);
		s.first.u.commitPoint(s.db, 'r2-delete');
	}
	assert.ok(s.db.exec('SELECT COUNT(*) AS n FROM _wp_frame').one().n <= 32);
});

// The rows that a commit point kept can name a file made later: a rename of the request's own file, then a row.
test('#4997 a new file after a commit point that kept rows marks the request and is not recorded', async () => {
	const s = site({});
	await s.first.put('tmp');
	s.first.write('row');
	await s.first.move('tmp', 'final');
	await s.first.put('later');
	s.first.write('later');
	assert.deepEqual(s.first.u.r2Keys(s.db, 'r1'), []);
	await s.first.rollback();
	assert.deepEqual([...s.files.keys()].sort(), ['final', 'later']);
});

test('#4997 the mark is stored once, and arm() asks a missing table once', () => {
	const s = site({});
	const seen = [];
	const db = { exec: (sql, ...p) => { seen.push(sql); return s.db.exec(sql, ...p); }, storage: s.storage };
	const u = s.isolate().u;
	u.arm(db, 'r2', s.storage);
	u.r2Mark(db);
	seen.length = 0;
	for (let i = 0; i < 100; i++) u.r2Mark(db);
	assert.deepEqual(seen.filter((q) => /_wp_frame_mark/.test(q)), []);
	const v = s.isolate().u;
	v.arm(db, 'r3', s.storage);
	seen.length = 0;
	v.arm(db, 'r4', s.storage);
	assert.deepEqual(seen.filter((q) => /^DELETE FROM _wp_frame_r2/.test(q)), []);
});

// #4887: the record of an invoice gets no noteFailure. It is refused by a throw, which the op answers as degraded, so no
// failed statement fails the order. The call site is checked in the source: the render needs a Browser Rendering binding.
test('#4997 the invoice PDF is recorded before its put, so a rollback deletes it', async () => {
	const s = site({});
	s.first.write('a');
	await recordNewFile('invoices/1.pdf', s.first.state, () => {});
	s.files.set('invoices/1.pdf', 'pdf');
	await s.first.rollback();
	assert.deepEqual([[...s.files.keys()], s.label()], [[], BACK]);
	const full = site({});
	full.first.write('a');
	full.fault.sql = /_wp_frame_(r2|mark) \(/;
	await assert.rejects(() => quiet(() => recordNewFile('invoices/2.pdf', full.first.state, undefined)), /SQLITE_FULL/);
	assert.deepEqual(full.first.noted, []);
	const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
	assert.match(src('../index/service-ops.mjs'), /await record\(key\);[^\n]*\n\t+await env\.MEDIA\.put\(key/);
	assert.match(src('../index/php-message.mjs'), /browserRenderOp\(m\.browserRender, workerState\.ENV, stats, \(key\) => recordNewFile\(key, r2State, undefined, \(\) => epoch === workerState\.runEpoch\)\)/);
});

// #4887: an old row that arm() cannot delete must not speak for the retry of its request.
for (const [what, faults] of [
	['the DELETE fails and the row is there', /^DELETE FROM _wp_frame WHERE/],
	['the DELETE fails and the row cannot be read', /^(DELETE|SELECT 1) FROM _wp_frame WHERE/],
]) {
	test(`#4887 an old row blocks its id until the next arm(): ${what}`, async () => {
		const s = site({});
		s.first.write('n');
		await s.first.rollback();
		const again = s.isolate();
		s.fault.sql = faults;
		await quiet(() => again.u.arm(s.db, 'r1', s.storage));
		assert.deepEqual([again.u.blocked(), again.u.stranded()], [true, false]);
		assert.throws(() => again.write('x'));
		s.fault.sql = null;
		again.u.arm(s.db, 'r1', s.storage);
		assert.equal(again.u.blocked(), false);
		again.write('x');
		assert.equal(s.label(), 'open');
	});
}

test('#4887 a DELETE that fails with no old row blocks nothing', async () => {
	const s = site({});
	s.first.write('n');
	await s.first.rollback();
	const next = s.isolate();
	s.fault.sql = /^DELETE FROM _wp_frame/;
	await quiet(() => next.u.arm(s.db, 'r2', s.storage));
	assert.equal(next.u.blocked(), false);
});

// #4887: the probe reads the mark, so a request with no frame row, or a row that says rolled back, is not sent again.
test('#4887 the probe answers files-left for a mark with no frame row', async () => {
	const s = site();
	await s.first.del('a');
	assert.equal(s.label(), 'files-left');
	assert.equal(s.label('never-ran'), undefined);
});

test('#4887 the probe answers files-left for a mark beside a rolled-back row, and keeps another label', async () => {
	const s = site({});
	s.first.write('n');
	await s.first.rollback();
	s.db.exec('CREATE TABLE IF NOT EXISTS _wp_frame_mark (req TEXT PRIMARY KEY)');
	s.db.exec("INSERT INTO _wp_frame_mark (req) VALUES ('r1')");
	assert.equal(s.label(), 'files-left');
	s.db.exec("UPDATE _wp_frame SET state = 'ended-at-reset' WHERE req = 'r1'");
	assert.equal(s.label(), 'ended-at-reset');
});

test('#4887 the probe gives no plain null when the mark table cannot be read', async () => {
	const s = site();
	s.fault.sql = /FROM _wp_frame_mark/;
	assert.equal(await quiet(() => s.label()), 'files-left');
});

test('#4887 after a commit point a mark that was not stored is not read as stored', async () => {
	const s = site({});
	s.first.write('a');
	s.first.u.commitPoint(s.db, 'http');
	s.first.write('b');
	s.fault.sql = /_wp_frame_mark \(/;
	assert.deepEqual([(await s.first.put('x')).ok, (await s.first.put('y')).ok], [false, false]);
	s.fault.sql = null;
	assert.equal((await s.first.put('z')).ok, true);
	assert.deepEqual([[...s.files.keys()], s.db.exec('SELECT COUNT(*) AS n FROM _wp_frame_mark').one().n], [['z'], 1]);
});

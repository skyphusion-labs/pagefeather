// #4888: a commit point that fails before an R2 delete or move is a failed request. The whole answer is tested: the shipped
// request handler and message router, the real R2 op and the real undo log on node:sqlite. Only PHP, R2 and the storage
// error are fakes. The error is injected into the close of the frame (frameKeep), as a full disk would raise it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { __private__dont__use } from '@php-wasm/universal';
import { handleInner } from '../index/php-request.mjs';
import { routePhpMessage } from '../index/php-message.mjs';
import { createUndoLog } from '../undo-log.mjs';
import { createLfs } from '../index/lazy-fs.mjs';

const ORIGIN = 'https://shop.example';
const KEY = 'wp-content/uploads/2026/12/customer-name-invoice.pdf';
const FULL = 'database or disk is full: SQLITE_FULL';

// node:sqlite shaped like the Durable Object's ctx.storage.sql (as tests/undo-log.test.mjs), with one fault to arm.
function storage() {
	const d = new DatabaseSync(':memory:');
	const fault = { error: null };
	const cursor = (rows, cols, changes) => ({
		columnNames: cols, rowsRead: rows.length, rowsWritten: changes,
		raw: () => rows[Symbol.iterator](),
		toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))),
		one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])),
	});
	const exec = (sql, ...params) => {
		if (fault.error && sql === 'DELETE FROM _wp_undo') { const e = fault.error; fault.error = null; throw new Error(e); }
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => c.name);
		if (!cols.length) return cursor([], [], st.run(...params).changes);
		st.setReturnArrays(true);
		return cursor(st.all(...params), cols, 0);
	};
	const ctx = {
		transactionSync(fn) {
			d.exec('SAVEPOINT ts');
			try { const r = fn(); d.exec('RELEASE ts'); return r; } catch (e) { d.exec('ROLLBACK TO ts'); d.exec('RELEASE ts'); throw e; }
		},
	};
	return { db: { exec, storage: ctx }, ctx, raw: d, fault };
}

// One POST: PHP deletes the attachment row, then asks for the R2 op, then answers 200.
async function request(t, op, fail) {
	const s = storage();
	t.after(() => s.raw.close());
	const lines = [];
	t.mock.method(console, 'log', (line) => lines.push(String(line)));
	s.db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
	s.db.exec("INSERT INTO t (v) VALUES ('attachment')");
	const stats = { calls: 0, ms: 0, failures: [], log: [], dbTables: {}, ocGroups: {}, inflates: 0, inflateBytes: 0, reinflates: 0, r2: {}, rowsRead: 0, rowsWritten: 0, txnOps: 0, undoRows: 0 };
	const u = createUndoLog({ stats, objectCacheDrop: () => {}, dropOptionsCache: () => {}, log: () => {}, frames: true });
	u.arm(s.db, 'r4888');
	const files = new Map([[KEY, 'bytes']]);
	const MEDIA = {
		head: async (k) => (files.has(k) ? {} : null),
		get: async (k) => (files.has(k) ? { body: files.get(k), httpMetadata: {} } : null),
		put: async (k, body) => void files.set(k, body),
		delete: async (k) => void files.delete(k),
	};
	const dbState = { undoLog: u, sqlDb: s.db, sqlStorage: s.ctx };
	const env = { MEDIA };
	let seq = 0;
	const noted = [];
	const state = {
		dbState, stats, rt: {}, runEpoch: 0, runtimeDrops: 0, ENV: env,
		oc: { objectCache: new Map(), objectCacheBytes: 0 },
		versionsGuard: { absent: () => false }, sqlMeter: { reset() {} }, packs: { storage: null, segFiles: new Map() }, lfs: createLfs(() => env), purge: {},
		mailState: { pendingEmails: [] },
		phpLock: { progress() {}, configure() {} },
		r2State: { dbState, stats, env, reserveTableReady: true, uploadRun: null },
		noteFailure: (f) => { f.seq = ++seq; noted.push({ ...f }); stats.failures.push(f); },
		siteOrigin: () => ORIGIN, trimStats() {}, dropRuntime() {}, dropRuntimeIdle() {},
		reuseActive: () => false, ledgerLog() {}, ledgerSnapshot: () => ({}), opcacheMark() {}, opcacheStats: () => null, heapSnap: () => null,
		memIdOf: async () => ({}), callTag: () => ({}), deleteFrameR2: async () => true,
	};
	let reply;
	const handler = {
		request: async () => {
			const sql = 'DELETE FROM t';
			u.statement(s.db, s.ctx, sql, () => { const cur = s.db.exec(sql); u.afterStatement(s.db, sql, cur.rowsWritten); return cur; }, []);
			stats.log.push('ok ' + sql);
			if (fail) s.fault.error = fail;
			reply = JSON.parse(await routePhpMessage(state, JSON.stringify({ r2: op }), 0));
			return { httpStatusCode: 200, headers: {}, bytes: new TextEncoder().encode('done') };
		},
	};
	state.rt = { bootOrigin: ORIGIN, bootPromise: Promise.resolve({ php: { [__private__dont__use]: { HEAPU8: { length: 0 } } }, handler, bootMs: 0 }) };
	const req = new Request(ORIGIN + '/wp-admin/post.php', { method: 'POST' });
	const res = await handleInner(state, req, env, new URL(req.url), false, 1e6, { inObject: true, waitUntil() {} });
	assert.equal(s.fault.error, null, 'the fault was reached');
	return {
		status: res.status, loss: res.headers.get('x-write-loss'), reply, noted, lines,
		rows: s.db.exec('SELECT COUNT(*) AS n FROM t').one().n, files: [...files.keys()],
	};
}

const OPS = {
	delete: [{ op: 'delete', key: KEY }, 'r2-delete', []],
	move: [{ op: 'copy', from: KEY, to: KEY + '.moved', move: true }, 'r2-copy', [KEY + '.moved']],
};

for (const [name, [op, kind, after]] of Object.entries(OPS)) {
	test(`#4888 control: an R2 ${name} with a good commit point answers 200`, async (t) => {
		const r = await request(t, op, null);
		assert.deepEqual([r.status, r.loss, r.reply.ok, r.files, r.noted], [200, null, true, after, []]);
	});

	test(`#4888 a failed commit point on an R2 ${name}: not 2xx, the file is still there, one failure with a fixed kind`, async (t) => {
		const r = await request(t, op, FULL);
		assert.ok(r.status >= 500, String(r.status));
		assert.deepEqual(r.files, [KEY]);
		assert.equal(r.reply.ok, false);
		assert.deepEqual(r.noted, [{ sql: kind, error: FULL, src: 'storage', seq: 1 }]);
		assert.ok(!JSON.stringify(r.noted).includes('customer-name'), 'no file key in the failure');
	});

	// x-write-loss says what is true: 'none' only when the rows are back.
	test(`#4888 a failed commit point on an R2 ${name}: the answer matches the database`, async (t) => {
		const r = await request(t, op, FULL);
		assert.equal(r.loss, r.rows === 1 ? 'none' : 'unknown', `rows ${r.rows}`);
	});

	// Needs #4862 (PR 4883): a commit point that failed sent nothing outside, so the whole request rolls back.
	test(`#4888 a failed commit point on an R2 ${name}: the request is rolled back and answers 503`, async (t) => {
		const r = await request(t, op, FULL);
		assert.deepEqual([r.status, r.loss, r.rows], [503, 'none', 1]);
	});

	// A storage text that reads like a wrong statement would take wpdb's path and answer 200.
	test(`#4888 a commit point on an R2 ${name} that fails with a statement-like text is still not 2xx`, async (t) => {
		const r = await request(t, op, 'no such table: _wp_undo: SQLITE_ERROR');
		assert.ok(r.status >= 500, String(r.status));
		assert.deepEqual(r.files, [KEY]);
		assert.equal(r.noted[0].error, 'commit point failed');
	});
}

// The operator needs the cause, also when the failure holds the fixed text. No file key and no customer value in it.
for (const [name, [op, kind]] of Object.entries(OPS)) {
	test(`#4888 a failed commit point on an R2 ${name} logs one line with the cause, cut, with no file key and no value`, async (t) => {
		const cause = `no such table: _wp_undo near 'jane@example.com' for ${KEY} ${'x'.repeat(500)}`;
		const r = await request(t, op, cause);
		const lines = r.lines.filter((l) => l.includes('r2-commit-point-failed'));
		assert.equal(lines.length, 1);
		const line = JSON.parse(lines[0]);
		assert.deepEqual([line['@event'], line.op], ['r2-commit-point-failed', kind]);
		assert.ok(line.error.startsWith('no such table: _wp_undo near '), line.error);
		assert.ok(line.error.length <= 200, String(line.error.length));
		assert.ok(!lines[0].includes('customer-name') && !lines[0].includes('jane@'), lines[0]);
	});
}

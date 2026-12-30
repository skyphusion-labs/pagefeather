// #4888: a commit point that fails before an R2 delete or move is a failed request. The whole answer is tested: the shipped
// request handler and message router, the real R2 op and the real undo log on node:sqlite. Only PHP, R2 and the storage
// error are fakes. The error is injected into the close of the frame (frameKeep), as a full disk would raise it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { __private__dont__use } from '@php-wasm/universal';
import { handleInner } from '../index/php-request.mjs';
import { runSiteWpCli } from '../index/runtime-life.mjs';
import { endDbRun, runSettle } from '../db-lifecycle.mjs';
import { engineSrc } from './engine-src.mjs';
import { routePhpMessage } from '../index/php-message.mjs';
import { createUndoLog } from '../undo-log.mjs';
import { createLfs } from '../index/lazy-fs.mjs';
import { deleteFrameR2 } from '../index/r2-ops.mjs';
import { acknowledgedLine } from '../write-loss.mjs';

const ORIGIN = 'https://shop.example';
const KEY = 'wp-content/uploads/2026/12/customer-name-invoice.pdf';
const FULL = 'database or disk is full: SQLITE_FULL';

// node:sqlite shaped like the Durable Object's ctx.storage.sql (as tests/undo-log.test.mjs), with one fault to arm.
function storage() {
	const d = new DatabaseSync(':memory:');
	const fault = { error: null, at: (sql) => sql === 'DELETE FROM _wp_undo' };
	const cursor = (rows, cols, changes) => ({
		columnNames: cols, rowsRead: rows.length, rowsWritten: changes,
		raw: () => rows[Symbol.iterator](),
		toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))),
		one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])),
	});
	const exec = (sql, ...params) => {
		if (fault.error && fault.at(sql)) { const e = fault.error; fault.error = null; throw new Error(e); }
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
async function request(t, msg, fail, at, tweak, noFrame) {
	const s = storage();
	if (at) s.fault.at = at;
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
		delete: async (k) => { if (noFrame && noFrame.stays) throw new Error('R2 delete failed'); files.delete(k); },
	};
	const dbState = { undoLog: u, sqlDb: s.db, sqlStorage: s.ctx };
	const env = { MEDIA, HTTP_ALLOW_HOSTS: 'pay.example' };
	const sent = [];
	t.mock.method(globalThis, 'fetch', async (url) => { sent.push(String(url)); return new Response('ok'); });
	let seq = 0;
	const noted = [];
	const state = {
		dbState, stats, rt: {}, runEpoch: 0, runtimeDrops: 0, ENV: env,
		oc: { objectCache: new Map(), objectCacheBytes: 0 },
		httpContext: { stats, dbState, env, oc: {}, isolateId: 'i', runCallId: 'c', ovHeld: 0 },
		versionsGuard: { absent: () => false }, sqlMeter: { reset() {} }, packs: { storage: null, segFiles: new Map() }, lfs: createLfs(() => env), purge: {},
		mailState: { pendingEmails: [] },
		phpLock: { progress() {}, configure() {} },
		r2State: { dbState, stats, env, reserveTableReady: true, uploadRun: null },
		noteFailure: (f) => { f.seq = ++seq; noted.push({ ...f }); stats.failures.push(f); },
		siteOrigin: () => ORIGIN, trimStats() {}, dropRuntime() {}, dropRuntimeIdle() {},
		reuseActive: () => false, ledgerLog() {}, ledgerSnapshot: () => ({}), opcacheMark() {}, opcacheStats: () => null, heapSnap: () => null,
		memIdOf: async () => ({}), callTag: () => ({}), deleteFrameR2: noFrame ? (req, keys) => deleteFrameR2(req, keys, state.r2State) : async () => true,
	};
	let reply;
	const handler = {
		request: async () => {
			// #4997: PHP writes a file and then the storage fails, with no row written, so no frame is open.
			if (noFrame) {
				reply = JSON.parse(await routePhpMessage(state, JSON.stringify(msg), 0));
				state.noteFailure({ sql: 'INSERT', error: FULL, src: 'storage' });
				return { httpStatusCode: 200, headers: {}, bytes: new TextEncoder().encode('done') };
			}
			const sql = 'DELETE FROM t';
			u.statement(s.db, s.ctx, sql, () => { const cur = s.db.exec(sql); u.afterStatement(s.db, sql, cur.rowsWritten); return cur; }, []);
			stats.log.push(acknowledgedLine(sql));
			if (fail) s.fault.error = fail;
			// PHP gets a thrown bridge call as an error and goes on, as a plugin that ignores WP_Error does.
			try { reply = JSON.parse(await routePhpMessage(state, JSON.stringify(msg), 0)); } catch (e) { reply = { thrown: String(e.message) }; }
			return { httpStatusCode: 200, headers: {}, bytes: new TextEncoder().encode('done') };
		},
	};
	state.rt = { bootOrigin: ORIGIN, bootPromise: Promise.resolve({ php: { [__private__dont__use]: { HEAPU8: { length: 0 } } }, handler, bootMs: 0 }) };
	const route = tweak ? await tweak(state) : null;
	if (route) return handleInner(state, route.req, route.env, new URL(route.req.url), true, 1e6, { inObject: true, waitUntil() {} });
	const req = new Request(ORIGIN + '/wp-admin/post.php', { method: 'POST' });
	const res = await handleInner(state, req, env, new URL(req.url), false, 1e6, { inObject: true, waitUntil() {} });
	assert.equal(s.fault.error, null, 'the fault was reached');
	return {
		status: res.status, loss: res.headers.get('x-write-loss'), reply, noted, lines,
		rows: s.db.exec('SELECT COUNT(*) AS n FROM t').one().n, files: [...files.keys()], sent,
	};
}

// #4997: no frame is open, so the files the request made are deleted before the answer says that nothing was saved.
for (const [name, msg, stays, want] of [
	['a new file is deleted and the answer is none', { r2: { op: 'put', key: 'n', body: 'eA==' } }, false, [503, 'none', [KEY]]],
	['a new file that cannot be deleted gives unknown', { r2: { op: 'put', key: 'n', body: 'eA==' } }, true, [500, 'unknown', [KEY, 'n']]],
	['a changed file gives unknown and is not deleted', { r2: { op: 'put', key: KEY, body: 'eA==' } }, false, [500, 'unknown', [KEY]]],
]) {
	test(`#4997 a platform failure before a frame opens: ${name}`, async (t) => {
		const r = await request(t, msg, null, undefined, undefined, { stays });
		assert.deepEqual([r.status, r.loss, r.files], want);
	});
}

const OPS = {
	delete: [{ op: 'delete', key: KEY }, 'r2-delete', []],
	move: [{ op: 'copy', from: KEY, to: KEY + '.moved', move: true }, 'r2-copy', [KEY + '.moved']],
};

for (const [name, [op, kind, after]] of Object.entries(OPS)) {
	test(`#4888 control: an R2 ${name} with a good commit point answers 200`, async (t) => {
		const r = await request(t, { r2: op }, null);
		assert.deepEqual([r.status, r.loss, r.reply.ok, r.files, r.noted], [200, null, true, after, []]);
	});

	test(`#4888 a failed commit point on an R2 ${name}: not 2xx, the file is still there, one failure with a fixed kind`, async (t) => {
		const r = await request(t, { r2: op }, FULL);
		assert.ok(r.status >= 500, String(r.status));
		assert.deepEqual(r.files, [KEY]);
		assert.equal(r.reply.ok, false);
		assert.deepEqual(r.noted, [{ sql: kind, error: FULL, src: 'storage', seq: 1 }]);
		assert.ok(!JSON.stringify(r.noted).includes('customer-name'), 'no file key in the failure');
	});

	// x-write-loss says what is true: 'none' only when the rows are back.
	test(`#4888 a failed commit point on an R2 ${name}: the answer matches the database`, async (t) => {
		const r = await request(t, { r2: op }, FULL);
		assert.equal(r.loss, r.rows === 1 ? 'none' : 'unknown', `rows ${r.rows}`);
	});

	// Needs #4862 (PR 4883): a commit point that failed sent nothing outside, so the whole request rolls back.
	test(`#4888 a failed commit point on an R2 ${name}: the request is rolled back and answers 503`, async (t) => {
		const r = await request(t, { r2: op }, FULL);
		assert.deepEqual([r.status, r.loss, r.rows], [503, 'none', 1]);
	});

	// A storage text that reads like a wrong statement would take wpdb's path and answer 200.
	test(`#4888 a commit point on an R2 ${name} that fails with a statement-like text is still not 2xx`, async (t) => {
		const r = await request(t, { r2: op }, 'no such table: _wp_undo: SQLITE_ERROR');
		assert.ok(r.status >= 500, String(r.status));
		assert.deepEqual(r.files, [KEY]);
		assert.equal(r.noted[0].error, 'commit point failed');
	});
}

// The operator needs the cause, also when the failure holds the fixed text. No file key and no customer value in it.
for (const [name, [op, kind]] of Object.entries(OPS)) {
	test(`#4888 a failed commit point on an R2 ${name} logs one line with the cause, cut, with no file key and no value`, async (t) => {
		const cause = `no such table: _wp_undo near 'jane@example.com' for ${KEY} ${'x'.repeat(500)}`;
		const r = await request(t, { r2: op }, cause);
		const lines = r.lines.filter((l) => l.includes('r2-commit-point-failed'));
		assert.equal(lines.length, 1);
		const line = JSON.parse(lines[0]);
		assert.deepEqual([line['@event'], line.op], ['r2-commit-point-failed', kind]);
		assert.ok(line.error.startsWith('no such table: _wp_undo near '), line.error);
		assert.ok(line.error.length <= 200, String(line.error.length));
		assert.ok(!lines[0].includes('customer-name') && !lines[0].includes('jane@'), lines[0]);
	});
}

// #4901: the two other storage writes around an effect outside.
const SEND = { http: { url: 'https://pay.example/end?order=jane', method: 'POST', blocking: true } };
for (const [name, cause] of [['full disk', FULL], ['statement-like text', 'no such table: _wp_undo: SQLITE_ERROR']]) {
	test(`#4901 a failed commit point before an HTTP send (${name}): nothing is sent, not 2xx, rolled back`, async (t) => {
		const r = await request(t, SEND, cause);
		assert.deepEqual(r.sent, []);
		assert.deepEqual([r.status, r.loss, r.rows], [503, 'none', 1]);
		assert.equal(r.noted.length, 1);
		const lines = r.lines.filter((l) => l.includes('http-commit-point-failed'));
		assert.equal(lines.length, 1);
		assert.ok(!lines[0].includes('pay.example') && !lines[0].includes('jane'), lines[0]);
	});
}

for (const [name, [op, , after]] of Object.entries(OPS)) {
	for (const [text, cause] of [['full disk', FULL], ['statement-like text', 'no such table: nothing: SQLITE_ERROR ' + KEY]]) {
		test(`#4901 a failed name release on an R2 ${name} (${text}): the file stays, the answer is unknown, not 2xx`, async (t) => {
			const r = await request(t, { r2: op }, cause.replace('no such table: nothing', 'bad statement'), (sql) => /^DELETE\b.*reserv/i.test(sql));
			assert.ok(r.status >= 500, String(r.status));
			assert.equal(r.loss, 'unknown');
			assert.equal(r.rows, 0);
			assert.ok(r.files.includes(KEY));
			assert.equal(r.noted.length, 1);
			const lines = r.lines.filter((l) => l.includes('r2-release-failed'));
			assert.equal(lines.length, 1);
			assert.ok(!lines[0].includes('customer-name'), lines[0]);
		});
	}
}

// #4957: the OPcache counters of a boot request are read by a PHP run of their own. The lock can end the request there.
test('#4957 a run the lock ends while the OPcache counters are read starts no PHP request', async (t) => {
	let started = 0;
	let state;
	await assert.rejects(request(t, {}, null, undefined, async (st) => {
		state = st;
		const booted = await st.rt.bootPromise;
		const php = booted.handler.request;
		booted.handler.request = (...a) => { started++; return php(...a); };
		st.rt.bootPromise = undefined; // a boot request: the counters are read
		st.boot = async () => booted;
		st.opcacheStats = async () => { st.runEpoch++; st.r2State.uploadRun = ['the-next-run']; return null; };
	}), (e) => e.runEnded === true);
	assert.equal(started, 0, 'no PHP request for the ended run');
	assert.deepEqual(state.r2State.uploadRun, ['the-next-run'], "the next run's upload marks stay");
});

// #4960: the operator routes start PHP after an await that can take long (the boot, the object-cache token). The lock can end
// the run there; PHP must not start for that run, beside the next one. Each case ends the run during one await.
const AT_BOOT = [
	['/_peak'], ['/_activate?plugin=a/a.php'], ['/_mem'], ['/_heap', { HEAP_PROBE: 'on' }], ['/_memprobe'],
	['/_install'], ['/_admin-password'], ['/_frame-probe?mode=check', { HEADROOM_PROBE: 'on' }], ['/_frame-probe', { HEADROOM_PROBE: 'on' }],
];
function operator(t, path, extra, endsAt) {
	const runs = [];
	const php = { writeFile() {}, async unlink() {}, run: async () => { runs.push(path); return { text: '{}', errors: '' }; }, [__private__dont__use]: { HEAPU8: { length: 0 } } };
	const answer = request(t, { r2: {} }, null, undefined, (state) => {
		const end = () => { state.runEpoch++; };
		const booted = { php, handler: {}, bootMs: {} };
		state.rt = { bootOrigin: ORIGIN, runtimeSerial: 1, bootPromise: endsAt === 'boot' ? { then(res) { end(); res(booted); } } : Promise.resolve(booted) };
		if (endsAt === 'token') state.oc.token = { change: async () => { end(); return true; } };
		const env = { SPIKE_TOKEN: 's', ...extra };
		return { env, req: new Request(ORIGIN + path, { method: 'POST', headers: { 'x-admin-password': 'p'.repeat(20) } }) };
	});
	return { runs, answer };
}
for (const [path, extra] of AT_BOOT) {
	test(`#4960 ${path}: a run the lock ends during the boot starts no PHP`, async (t) => {
		const r = operator(t, path, extra, 'boot');
		await assert.rejects(r.answer, { runEnded: true });
		assert.deepEqual(r.runs, []);
	});
}
test('#4960 /_install: a run the lock ends while the object-cache token changes does not run the installer', async (t) => {
	const r = operator(t, '/_install', {}, 'token');
	await assert.rejects(r.answer, { runEnded: true });
	assert.deepEqual(r.runs, []);
});

test('#4960 WP-CLI: a run the lock ends during its boot runs no command and drops no runtime', async () => {
	let epoch = 0, drops = 0, commands = 0;
	const deps = {
		oc: { objectCache: new Map(), objectCacheBytes: 0 }, dropRuntime() { drops++; }, dropRuntimeIdle() {}, withPhp: (fn) => fn(), runEpoch: () => epoch,
		boot: async () => { epoch++; return { php: { cli: async () => { commands++; throw new Error('ran'); } } }; },
	};
	await assert.rejects(runSiteWpCli(['option', 'get', 'x'], {}, ORIGIN, deps), { runEnded: true });
	assert.deepEqual([commands, drops], [0, 0]);
	assert.match(engineSrc(), /const wpCliRuntime = \{[^}]*runEpoch: \(\) => runEpoch[^}]*\};/, 'index.js gives WP-CLI the live epoch');
});

// #4966: dropRuntime drops the current runtime, whoever owns it. An operator run the lock ended while its PHP ran must not drop
// the runtime of the next run, and its own error stays in the log.
for (const ended of [true, false]) {
	test(`#4966 /_activate: a failed activation ${ended ? 'of an ended run keeps the runtime of the next run' : 'still drops its runtime'}`, async (t) => {
		const next = Promise.resolve('next run');
		let state_;
		const answer = request(t, { r2: {} }, null, undefined, (state) => {
			state_ = state;
			const php = { run: async () => { if (ended) { state.runEpoch++; state.rt.bootPromise = next; } throw new Error('php died first'); } };
			state.rt = { bootOrigin: ORIGIN, bootPromise: Promise.resolve({ php }) };
			state.dropRuntime = () => { state.rt.bootPromise = null; };
			return { env: {}, req: new Request(ORIGIN + '/_activate?plugin=a/a.php', { method: 'POST' }) };
		});
		if (ended) {
			await assert.rejects(answer, { runEnded: true });
			assert.equal(state_.rt.bootPromise, next);
			assert.ok(console.log.mock.calls.some((c) => String(c.arguments[0]).includes('php died first')), 'the first error is in the log');
		} else {
			assert.equal((await answer).status, 500);
			assert.equal(state_.rt.bootPromise, null);
		}
	});
}

const CLI = {
	'returns after': { cli: async () => { throw new Error('cli failed'); }, writeFile() {} },
	'throws after': { cli: async () => {}, writeFile() { throw new Error('write died first'); } },
};
for (const [name, fake] of Object.entries(CLI)) {
	test(`#4966 WP-CLI: a command that ${name} the lock ended its run keeps the runtime of the next run`, async (t) => {
		t.mock.method(console, 'log', () => {});
		let epoch = 0, runtime = 'page';
		const end = (fn) => (...a) => { epoch = 1; runtime = 'next'; return fn(...a); };
		const php = { mkdir() {}, writeFile: end(fake.writeFile), cli: fake.cli };
		const run = runSiteWpCli(['option', 'get', 'x'], {}, ORIGIN, {
			oc: { objectCache: new Map(), objectCacheBytes: 0 }, withPhp: (fn) => fn(), runEpoch: () => epoch, boot: async () => ({ php }),
			dropRuntimeIdle() {}, dropRuntime() { runtime = null; },
		});
		if (name === 'throws after') await assert.rejects(run, /write died first/);
		else assert.equal((await run).exit, 1);
		assert.equal(runtime, 'next');
		const line = console.log.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes('"wp-cli-ended-run"'));
		assert.ok(line, 'the ended run is logged');
		if (name === 'throws after') assert.match(line, /write died first/);
		else assert.match(line, /"exit":1/);
	});
}

test('#4966 /_runcron: a leg the lock ended ends as RunEnded before it sends the next run its mail', async (t) => {
	const next = [{ subject: 'of the next run' }];
	let state_, sent = 0;
	const answer = request(t, { r2: {} }, null, undefined, (state) => {
		state_ = state;
		const php = { run: async () => { state.runEpoch++; state.mailState.pendingEmails = next; return { text: '{"ran":[]}' }; }, [__private__dont__use]: { HEAPU8: { length: 0 }, FS: { unlink() {} } } };
		state.rt = { bootOrigin: ORIGIN, bootPromise: Promise.resolve({ php }) };
		state.cronCtx = {
			cron: {}, oc: state.oc, stats: state.stats, lfs: state.lfs, packs: state.packs, PRIVATE: __private__dont__use, ENGINE_RECYCLE_MIB: 100,
			getEnv: () => ({}), runEpoch: () => state.runEpoch, failureSeq: () => 0, withPhp: (fn) => fn(), setTickMail() {},
		};
		const env = { SPIKE_TOKEN: 's', EMAIL: { send: async () => { sent++; } } };
		return { env, req: new Request(ORIGIN + '/_runcron', { method: 'POST' }) };
	});
	await assert.rejects(answer, { runEnded: true });
	assert.equal(state_.mailState.pendingEmails, next);
	assert.equal(sent, 0);
});

test('#4960 WP-CLI: a run the lock ends while the object-cache token changes drops and boots nothing', async () => {
	let epoch = 0, idle = 0, boots = 0;
	const deps = {
		oc: { objectCache: new Map(), objectCacheBytes: 0, token: { change: async () => { epoch = 1; return true; } } },
		dropRuntime() {}, dropRuntimeIdle() { idle++; }, withPhp: (fn) => fn(), runEpoch: () => epoch,
		boot: async () => { boots++; return { php: {} }; },
	};
	await assert.rejects(runSiteWpCli(['option', 'get', 'x'], {}, ORIGIN, deps), { runEnded: true });
	assert.deepEqual([idle, boots], [0, 0]);
});

// #4966: the page path waits for the R2 deletes of a rolled-back frame. The lock can end the run in that wait, and the
// current runtime is then the next run's.
test('#4966 a run the lock ends while the files of a lost write are deleted does not drop the next runtime', async (t) => {
	let drops = 0;
	let deletes = 0;
	await request(t, {}, null, undefined, async (st) => {
		const booted = await st.rt.bootPromise;
		const run = booted.handler.request;
		booted.handler.request = async (...a) => { const r = await run(...a); st.stats.failures.push({ sql: 'DELETE FROM t', error: 'Durable Object exceeded its memory limit and was reset.' }); return r; };
		st.deleteFrameR2 = async () => { deletes++; st.runEpoch++; return true; };
		st.dropRuntime = () => { drops++; };
	});
	assert.deepEqual([deletes, drops], [1, 0]);
});

// #5027: PHP ended. The handler tells the database bridge whether it was a fatal error, and a failed last COMMIT is a
// failed request. What the bridge and MySQL do with it is tests/a2/autocommit-end-test.mjs.
async function ended(t, exitCode, settled) {
	const calls = [];
	const r = await request(t, {}, null, undefined, async (state) => {
		state.dbHandler = { end: async () => {}, settle: async (fatal) => { calls.push(fatal); return settled; } };
		const booted = await state.rt.bootPromise;
		const php = booted.handler.request;
		booted.handler.request = async (...a) => ({ ...await php(...a), exitCode });
	});
	return { ...r, calls };
}

test('#5027 a normal end asks the bridge to commit, and answers 200', async (t) => {
	const r = await ended(t, 0, null);
	assert.deepEqual([r.calls, r.status, r.loss], [[false], 200, null]);
});

test('#5027 a fatal error asks the bridge not to commit', async (t) => {
	const r = await ended(t, 255, { rolledBack: true });
	assert.deepEqual(r.calls, [true]);
});

// The write was sent, so the answer does not say that nothing was saved, also when the COMMIT was refused.
for (const unknown of [true, false]) {
	test(`#5027 a failed last COMMIT (result ${unknown ? 'unknown' : 'refused'}) after a write is not a 200`, async (t) => {
		const r = await ended(t, 0, { failed: true, unknown, error: 'injected', errno: 1180 });
		assert.ok(r.status >= 500, String(r.status));
		assert.equal(r.loss, 'unknown');
		assert.ok(r.lines.some((l) => l.includes('"class":"commit"')));
	});
}

// #5027: every caller of the commit handle. `failed` is what the bridge is told: false commits, true rolls back.
const threw = (response) => () => { throw Object.assign(new Error('PHP.run() failed with exit code ' + response.exitCode), { response }); };
const OUTCOMES = {
	'a normal end': [() => ({ exitCode: 0, errors: '' }), false],
	'exit(1) of a plugin': [threw({ exitCode: 1, errors: '' }), false],
	'a fatal error': [threw({ exitCode: 255, errors: 'PHP Fatal error: x' }), true],
	'out of memory': [threw({ exitCode: 1, errors: 'Out of memory\n' }), true],
	'a crash': [() => { throw new Error('the engine stopped'); }, true],
};
const COMMIT_LOST = { failed: true, unknown: true, error: 'injected', errno: 2013 };
// A bridge: each settle call is noted in `calls`.
const bridge = (calls, settled = null) => ({ settle: async (failed) => { calls.push(failed); return settled; }, abandon() {}, end: async () => {} });

const ROUTES = { '/_activate?plugin=a/a.php': {}, '/_install': {}, '/_admin-password': {} };
async function operated(t, path, end, settled) {
	const calls = [];
	let state_;
	const answer = request(t, { r2: {} }, null, undefined, (state) => {
		state_ = state;
		state.dbHandler = bridge(calls, settled);
		const php = { writeFile() {}, async unlink() {}, run: async () => ({ text: '{"ok":true,"user":"admin"}', ...end(state) }), [__private__dont__use]: { HEAPU8: { length: 0 } } };
		state.rt = { bootOrigin: ORIGIN, runtimeSerial: 1, bootPromise: Promise.resolve({ php, handler: {}, bootMs: {} }) };
		state.dropRuntime = () => {};
		const env = { SPIKE_TOKEN: 's' };
		return { env, req: new Request(ORIGIN + path, { method: 'POST', headers: { 'x-admin-password': 'p'.repeat(20) } }) };
	});
	return { answer, calls, state: () => state_ };
}
// The lock ended this run while its PHP ran, and the next run has a transaction open.
const lockEnded = (end) => (state) => { endDbRun(state.dbHandler); state.runEpoch++; return end(state); };

for (const path of Object.keys(ROUTES)) {
	for (const [name, [end, failed]] of Object.entries(OUTCOMES)) {
		test(`#5027 ${path}: ${name} tells the bridge failed=${failed}`, async (t) => {
			const r = await operated(t, path, end);
			await r.answer.catch(() => {}); // /_admin-password and the others answer an error page or a status
			assert.equal(r.calls[0], failed);
		});
	}
	test(`#5027 ${path}: a failed last COMMIT is not a success`, async (t) => {
		const r = await operated(t, path, OUTCOMES['a normal end'][0], COMMIT_LOST);
		const res = await r.answer;
		assert.ok(res.status >= 500, String(res.status));
		if (path === '/_install') assert.equal((await res.json()).out, '', 'the answer does not say installed');
		if (path === '/_admin-password') assert.equal((await res.json()).error, 'commit');
	});
	for (const [name, end] of [['ends', OUTCOMES['a normal end'][0]], ['fails', OUTCOMES['a fatal error'][0]]]) {
		test(`#5027 ${path}: an ended run whose PHP ${name} sends nothing to the next run's transaction`, async (t) => {
			const r = await operated(t, path, lockEnded(end));
			await assert.rejects(r.answer, { runEnded: true });
			assert.deepEqual(r.calls, []);
		});
	}
}

for (const path of ['/_activate?plugin=a/a.php', '/_install']) {
	test(`#5027 ${path} in a new isolate: a rollback drops what the run cached`, async (t) => {
		let state_;
		const r = await operated(t, path, (state) => {
			state_ = state;
			state.oc.objectCache.set('options:alloptions', { v: 'x', n: 1 });
			state.oc.ocReq?.writes.add('options:alloptions'); // what an object cache set does
			return { exitCode: 255 };
		}, { rolledBack: true });
		await r.answer.catch(() => {});
		assert.equal(state_.oc.objectCache.has('options:alloptions'), false);
	});
}

// The lock can end a run while its settle waits: the runtime is then the next run's.
for (const [name, path] of [['/_activate', '/_activate?plugin=a/a.php'], ['a page request', null]]) {
	test(`#5027 ${name}: a run that ends during the settle does not drop the next run's runtime`, async (t) => {
		let drops = 0;
		const fail = (state) => {
			state.dropRuntime = () => { drops++; };
			throw new Error('PHP crashed');
		};
		const answer = request(t, {}, null, undefined, async (state) => {
			state.dbHandler = { ...bridge([]), settle: async () => { state.runEpoch++; return null; } };
			const booted = await state.rt.bootPromise;
			if (!path) {
				booted.handler.request = async () => fail(state);
				return null;
			}
			booted.php.run = async () => fail(state);
			return { env: { SPIKE_TOKEN: 's' }, req: new Request(ORIGIN + path, { method: 'POST' }) };
		});
		await assert.rejects(answer, { runEnded: true });
		assert.equal(drops, 0);
	});
}

// The page path: handler.request resolves also after a fatal error; a throw is a crash.
for (const [name, [end, failed]] of Object.entries(OUTCOMES)) {
	test(`#5027 a page request: ${name} tells the bridge failed=${failed}`, async (t) => {
		const calls = [];
		const answer = request(t, {}, null, undefined, async (state) => {
			state.dbHandler = bridge(calls);
			state.dropRuntime = () => {};
			const booted = await state.rt.bootPromise;
			booted.handler.request = async () => ({ httpStatusCode: 200, headers: {}, bytes: new TextEncoder().encode('done'), ...end(state) });
		});
		await answer.catch(() => {});
		assert.deepEqual(calls, [failed]);
	});
}

test('#5027 a page request: an ended run sends nothing to the next run', async (t) => {
	const calls = [];
	const answer = request(t, {}, null, undefined, async (state) => {
		state.dbHandler = bridge(calls);
		const booted = await state.rt.bootPromise;
		booted.handler.request = async () => { lockEnded(() => null)(state); return { httpStatusCode: 200, headers: {}, bytes: new Uint8Array(), exitCode: 0 }; };
	});
	await assert.rejects(answer, { runEnded: true });
	assert.deepEqual(calls, []);
});

// The upload markers of a request are kept when its rows can be gone: the sweep then decides about the files.
for (const [name, settled, kept] of [['committed', null, false], ['rolled back', { rolledBack: true }, true], ['a failed COMMIT', COMMIT_LOST, true]]) {
	test(`#5027 the upload markers of a request that was ${name} are ${kept ? 'kept' : 'cleared'}`, async (t) => {
		let cleared = 0;
		await request(t, {}, null, undefined, async (state) => {
			state.dbHandler = bridge([], settled);
			state.ENV.MEDIA.delete = async () => { cleared++; };
			const booted = await state.rt.bootPromise;
			const php = booted.handler.request;
			booted.handler.request = async (...a) => {
				const res = await php(...a);
				state.r2State.uploadRun.push('wp-content/uploads/a.jpg'); // what stageUpload does
				return { ...res, exitCode: 0 };
			};
		});
		assert.equal(cleared > 0, !kept);
	});
}

// WP-CLI: the handle is taken inside the run.
const piece = (text) => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });
const command = (exit, stderr = '') => async () => ({ stdout: piece(''), stderr: piece(stderr), exitCode: exit });
async function wpCli(t, cli, { settled = null, during, refused } = {}) {
	t.mock.method(console, 'log', () => {});
	const calls = [];
	const dbHandler = bridge(calls, settled);
	let epoch = 0;
	const run = runSiteWpCli(['option', 'get', 'x'], {}, ORIGIN, {
		oc: { objectCache: new Map(), objectCacheBytes: 0 }, withPhp: (fn) => fn(), runEpoch: () => epoch, dropRuntime() {}, dropRuntimeIdle() {},
		takeSettle: () => runSettle(dbHandler),
		boot: async () => ({ php: { [__private__dont__use]: { pfGrowRefused: refused }, mkdir() {}, writeFile() {}, cli: async (...a) => { if (during) { endDbRun(dbHandler); epoch++; } return cli(...a); } } }),
	});
	return { run, calls };
}
for (const [name, cli, failed] of [
	['a normal end', command(0), false],
	['exit 1', command(1), false],
	['a fatal error', command(255), true],
	['out of memory', command(1, 'Out of memory\n'), true],
	['a command that does not start', async () => { throw new Error('cli failed'); }, true],
	['an engine trap', command(Promise.reject(new Error('unreachable'))), true],
]) {
	test(`#5027 WP-CLI: ${name} tells the bridge failed=${failed}`, async (t) => {
		const r = await wpCli(t, cli);
		assert.equal('crashed' in await r.run, false);
		assert.deepEqual(r.calls, [failed]);
	});
}
test('#5027 WP-CLI: a refused memory growth is out of memory, also with the message past the kept output', async (t) => {
	const r = await wpCli(t, command(1, 'x'.repeat(70 * 1024)), { refused: 1 << 20 });
	await r.run;
	assert.deepEqual(r.calls, [true]);
});
test('#5027 WP-CLI: a failed last COMMIT is exit 1 and says so', async (t) => {
	const out = await (await wpCli(t, command(0), { settled: COMMIT_LOST })).run;
	assert.equal(out.exit, 1);
	assert.match(out.stderr, /last database COMMIT failed/);
});
test('#5027 WP-CLI: an ended run sends nothing to the next run', async (t) => {
	const r = await wpCli(t, command(0), { during: true });
	await assert.rejects(r.run, { runEnded: true });
	assert.deepEqual(r.calls, []);
});

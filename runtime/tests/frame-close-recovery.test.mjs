// node --test runtime/tests/frame-close-recovery.test.mjs (#3990).
// A request whose frame close fails is answered 500. The object can live on. The next request in the SAME object must
// roll the failed request back before it reads or writes, and must never keep it with its own frame.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createUndoLog } from '../undo-log.mjs';
import { txnRecover, txnEndStrict, txnEnd, undoFor, createDbState } from '../index/db-bridge.mjs';
import { ocReqBegin } from '../index/object-cache.mjs';
import { cronFrame } from '../index/cron.mjs';
import { fetchRuntimeObject } from '../index/object-request.mjs';
import { runRuntimeAlarm } from '../index/alarm-driver.mjs';
import { deleteFrameR2 } from '../index/r2-ops.mjs';
import { createPhpLock } from '../php-lock.mjs';
import { frameProvesRollback } from '../write-loss.mjs';
import { engineSrc } from './engine-src.mjs';

function site() {
	const d = new DatabaseSync(':memory:');
	const ctl = { failOn: null }; // a RegExp: the statement that meets the storage failure
	const exec = (sql, ...params) => {
		if (ctl.failOn && ctl.failOn.test(sql)) throw new Error('Internal error in Durable Object storage caused object to be reset');
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => c.name);
		let rows = [];
		let changes = 0;
		if (cols.length) { st.setReturnArrays(true); rows = st.all(...params); } else changes = st.run(...params).changes;
		return { columnNames: cols, rowsWritten: changes, raw: () => rows[Symbol.iterator](), one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])) };
	};
	const storage = {
		transactionSync(fn) {
			d.exec('SAVEPOINT ts');
			try { const r = fn(); d.exec('RELEASE ts'); return r; } catch (e) { d.exec('ROLLBACK TO ts'); d.exec('RELEASE ts'); throw e; }
		},
	};
	const db = { exec };
	exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
	exec("INSERT INTO t (id, v) VALUES (1, 'v7200')");
	let forgets = 0;
	const u = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true, forgetRequestCache: () => { forgets++; } });
	const undo = () => u;
	const write = (sql) => u.statement(db, storage, sql, () => { const c = exec(sql); u.afterStatement(db, sql, c.rowsWritten); return c; });
	const value = () => exec('SELECT v FROM t WHERE id = 1').one().v;
	const quiet = async (fn) => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };
	const recover = () => quiet(() => txnRecover(db, storage, undo, async () => true));
	const start = async (req) => { await recover(); u.arm(db, req); };
	const close = (fault = { endFailOn: false }) => quiet(() => { const err = txnEndStrict(db, storage, undo, fault); txnEnd(db, storage, undo, fault); return err; }); // object-request.mjs: the strict close, then the finally
	return { db, storage, u, ctl, quiet, forgotten: () => forgets, write, value, recover, start, close };
}

// #4951: /_frame and the alarm recovered a frame outside the PHP lock. The recovery deletes files, so another request ran
// between two of its deletes, and the end of an unrelated run stopped it. The real lock, undo log and delete loop.
function recoveryRig() {
	const s = site();
	const lock = createPhpLock({ staleMs: 60000, log: () => {} });
	const files = new Map([['k1', 'A'], ['k2', 'A']]);
	const reached = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const MEDIA = { delete: async (k) => { if (k === 'k1') { reached.resolve(); await gate.promise; } files.delete(k); } };
	const recover = s.u.recover;
	let due = true;
	s.u.recover = (...a) => { if (!due) return recover.apply(s.u, a); due = false; return { req: 'A', r2: ['k1', 'k2'] }; };
	Object.assign(s.storage, { sql: s.db });
	const state = { runEpoch: 1, phpPending: 0, lastSpikeEndAt: 0, SPIKE_CRON_GRACE_MS: 0, mailState: { pendingEmails: [] }, dbState: {}, packs: { storage: null },
		phpLock: lock, undo: () => s.u, withPhp: (fn, o) => lock.run(fn, o), stats: {}, lfs: {}, rt: {}, oc: {}, sqlMeter: { reset() {} } };
	const r2State = { dbState: state.dbState, env: { MEDIA } };
	// index.js deleteFrameR2: the run that calls is the run the loop belongs to.
	state.deleteFrameR2 = (req, keys, progress) => { const epoch = state.runEpoch; return deleteFrameR2(req, keys, r2State, progress, () => epoch === state.runEpoch); };
	return { s, lock, files, reached, gate, state };
}
const recoveryCallers = {
	'the /_frame probe': ({ s, state }) => fetchRuntimeObject.call({ env: { DB_IN_DO: 'on' }, ctx: { storage: s.storage } }, state, new Request('https://do.internal/_frame?id=A')),
	'the alarm': ({ s, state }) => {
		const values = new Map();
		const storage = Object.assign(s.storage, { get: async (k) => values.get(k), put: async (k, v) => values.set(k, v), delete: async (k) => values.delete(k), getAlarm: async () => Date.now() + 30_000 });
		state.cronCtx = { getEnv: () => ({ A_CRON: 'on' }), withPhp: async () => ({ deferred: 'fixture' }) };
		const object = { env: { DB_IN_DO: 'on', SITE_ORIGIN: 'https://site.example', A_CRON: 'on' }, ctx: { storage }, cronIdle: async () => ({ idle: false }), async sendDuePurge() {} };
		return runRuntimeAlarm.call(object, state);
	},
};
const turns = () => new Promise((r) => setTimeout(r, 5));
for (const [name, call] of Object.entries(recoveryCallers)) {
	test(`#4951 ${name}: a request cannot save a file between the deletes of the recovery, which then lose it`, async (t) => {
		t.mock.method(console, 'log', () => {});
		const rig = recoveryRig();
		const recovering = call(rig);
		await rig.reached.promise;
		const next = rig.lock.run(async () => { rig.files.set('k2', 'B'); });
		await turns();
		rig.gate.resolve();
		await Promise.all([recovering, next]);
		assert.deepEqual([...rig.files], [['k2', 'B']]);
	});
	test(`#4951 ${name}: the end of an unrelated run does not stop the recovery`, async (t) => {
		t.mock.method(console, 'log', () => {});
		const rig = recoveryRig();
		const stuck = Promise.withResolvers();
		const unrelated = rig.lock.run(() => stuck.promise);
		await turns();
		const recovering = call(rig);
		await turns();
		rig.state.runEpoch++; // the lock ends the unrelated run (index.js abandonRun) and frees the lock
		rig.lock.forceRelease();
		await turns();
		rig.gate.resolve();
		stuck.resolve();
		await Promise.all([recovering, unrelated]);
		assert.deepEqual([...rig.files], []);
	});
}
test('#4951 a /_frame probe that waits 5 s for the lock answers, gives no proof of rollback and deletes nothing', async (t) => {
	t.mock.method(console, 'log', () => {});
	const rig = recoveryRig();
	const stuck = Promise.withResolvers();
	const holder = rig.lock.run(() => stuck.promise); // another run holds the real lock for longer than the probe waits
	await turns();
	rig.s.u.status = () => ({ state: 'open' });
	const t0 = Date.now();
	const response = await recoveryCallers['the /_frame probe'](rig);
	const waitedMs = Date.now() - t0;
	const { frame } = await response.json();
	stuck.resolve();
	await holder;
	assert.ok(waitedMs >= 4900 && waitedMs < 15_000, `answered after ${waitedMs} ms`);
	assert.deepEqual(frame, { state: 'open' });
	assert.equal(frameProvesRollback(frame), false);
	assert.equal(rig.files.size, 2);
});
const failures = {
	'the seam': { endFailOn: true },
	'the active flag write': /UPDATE _wp_undo_state SET active = 0/,
	'the undo log delete': /DELETE FROM _wp_undo$/,
	'the frame row write': /INSERT INTO _wp_frame /,
};
for (const [name, how] of Object.entries(failures)) {
	const failClose = async (s) => {
		if (how instanceof RegExp) s.ctl.failOn = how;
		const err = await s.close(how instanceof RegExp ? undefined : how);
		s.ctl.failOn = null;
		assert.ok(err, 'the close failed, so the request answers 500');
	};
	test(`#3990 close fails at ${name}: the next request in the same object sees the value before the failed write`, async () => {
		const s = site();
		await s.start('r7201');
		s.write("UPDATE t SET v = 'v7201' WHERE id = 1");
		await failClose(s);
		await s.start('r7202');
		assert.equal(s.value(), 'v7200');
		s.write("UPDATE t SET v = 'v7202' WHERE id = 1");
		assert.equal(await s.close(), null);
		assert.equal(s.value(), 'v7202');
		assert.equal(s.u.status(s.db, 'r7201').state, 'rolled-back');
		assert.equal(s.u.status(s.db, 'r7202').state, 'kept');
	});
	test(`#3990 close fails at ${name}: another row written by the next request does not keep the failed write`, async () => {
		const s = site();
		await s.start('r7201');
		s.write("UPDATE t SET v = 'v7201' WHERE id = 1");
		await failClose(s);
		await s.start('r7202');
		s.write("INSERT INTO t (id, v) VALUES (2, 'other')");
		assert.equal(await s.close(), null);
		assert.equal(s.value(), 'v7200');
		assert.equal(s.db.exec('SELECT COUNT(*) AS n FROM _wp_undo').one().n, 0);
	});
	test(`#3990 close fails at ${name}: the frame probe proves the rollback`, async () => {
		const s = site();
		await s.start('r7201');
		s.write("UPDATE t SET v = 'v7201' WHERE id = 1");
		await failClose(s);
		await s.recover(); // object-request.mjs /_frame
		assert.equal(s.u.status(s.db, 'r7201').state, 'rolled-back');
		assert.equal(s.value(), 'v7200');
	});
}

test('#3990 a failed close publishes no deferred cache write and forgets what the request cached', async () => {
	const s = site();
	const ran = [];
	await s.start('r7201');
	s.write("UPDATE t SET v = 'v7201' WHERE id = 1");
	s.u.defer(() => ran.push('l2'));
	s.ctl.failOn = failures['the frame row write'];
	assert.ok(await s.close());
	s.ctl.failOn = null;
	await s.start('r7202');
	assert.equal(await s.close(), null);
	assert.deepEqual(ran, []);
	assert.equal(s.forgotten(), 1);
});

test('#3990 a good close publishes its deferred cache writes after the commit, and forgets nothing', async () => {
	const s = site();
	const ran = [];
	await s.start('r1');
	s.write("UPDATE t SET v = 'v1' WHERE id = 1");
	s.u.defer(() => ran.push(s.u.status(s.db, 'r1').state));
	assert.equal(await s.close(), null);
	assert.deepEqual(ran, ['kept']);
	assert.equal(s.forgotten(), 0);
});

test('#3990 a close that fails with a PHP transaction open rolls all of the request back', async () => {
	const s = site();
	await s.start('r7201');
	s.write("INSERT INTO t (id, v) VALUES (2, 'before')");
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	s.write("UPDATE t SET v = 'v7201' WHERE id = 1");
	s.ctl.failOn = failures['the frame row write'];
	assert.ok(await s.close());
	s.ctl.failOn = null;
	await s.start('r7202');
	assert.equal(s.value(), 'v7200');
	assert.equal(s.db.exec('SELECT COUNT(*) AS n FROM t').one().n, 1);
});

test('#3990 a new object recovers a close that failed part way', async () => {
	const s = site();
	await s.start('r7201');
	s.write("UPDATE t SET v = 'v7201' WHERE id = 1");
	s.ctl.failOn = failures['the undo log delete'];
	assert.ok(await s.close());
	s.ctl.failOn = null;
	const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, frames: true });
	assert.equal(next.recover(s.db, s.storage).req, 'r7201');
	assert.equal(s.value(), 'v7200');
});

test('#3990 while recovery keeps failing no write lands; the first good recovery opens the gate', async () => {
	const s = site();
	await s.start('r7201');
	s.write("UPDATE t SET v = 'v7201' WHERE id = 1");
	s.ctl.failOn = /_wp_undo/;
	assert.ok(await s.close());
	await s.start('r7202');
	assert.equal(s.u.stranded(), true);
	assert.throws(() => s.write("UPDATE t SET v = 'v7202' WHERE id = 1"), /stranded/);
	s.ctl.failOn = null;
	await s.start('r7203');
	assert.equal(s.u.stranded(), false);
	assert.equal(s.value(), 'v7200');
});

test('#3990 undoFor: a failed close drops the L1 values the request stored, and keeps the others', () => {
	const oc = { objectCache: new Map(), objectCacheBytes: 0, ocReq: null };
	const dbState = createDbState();
	const undo = () => undoFor(dbState, { txnOps: 0, undoRows: 0 }, oc, () => ({ REQUEST_FRAMES: 'on' }));
	oc.objectCache.set('old', { n: 1 }); oc.objectCache.set('new', { n: 1 }); oc.objectCacheBytes = 2;
	ocReqBegin(oc);
	oc.ocReq.writes.add('new');
	const e = console.error; console.error = () => {};
	try { undo().closeFailed(new Error('close')); } finally { console.error = e; }
	assert.deepEqual([...oc.objectCache.keys()], ['old']);
});

// A cron leg recovers in the alarm, then waits for the PHP lock. The request that holds the lock can fail its close meanwhile,
// so the leg must recover again inside the lock (review of #4159).
const cronCtx = (s, over = {}) => ({ runEpoch: () => 1, failureSeq: () => 0, undo: () => s.u, deleteFrameR2: async () => {}, stats: { failures: [] }, oc: {}, getEnv: () => ({}), fault: { endFailOn: false }, dropRuntime() {}, ...over });
const cronLeg = async (s, fn, over) => { const l = console.log; console.log = () => {}; try { return await cronFrame({ realTxn: true, sql: s.db, storage: s.storage, env: {} }, fn, cronCtx(s, over)); } finally { console.log = l; } };
const failedA = async () => {
	const s = site();
	await s.start('A');
	s.write("UPDATE t SET v = 'new' WHERE id = 1");
	assert.ok(await s.close({ endFailOn: true }));
	return s;
};
test('#3990 a cron leg queued behind the failed request reads the old value, and its writes are in its own frame', async () => {
	const s = await failedA();
	let seen;
	const out = await cronLeg(s, async () => {
		seen = s.value();
		assert.equal(await s.recover(), null, 'the /_frame probe finds nothing to roll back in the middle of the leg');
		s.write(`INSERT INTO t (id, v) VALUES (2, 'from-${seen}')`);
		assert.equal(s.u.frameOpen(), true);
		return { cleaned: true };
	});
	assert.equal(seen, 'v7200');
	assert.deepEqual(out, { cleaned: true });
	assert.deepEqual([...s.db.exec('SELECT v FROM t ORDER BY id').raw()].map((r) => r[0]), ['v7200', 'from-v7200']);
	assert.equal(s.u.status(s.db, 'A').state, 'rolled-back');
	await s.recover();
	assert.equal(s.db.exec('SELECT COUNT(*) AS n FROM t').one().n, 2, 'the write of the leg is kept');
});
test('#3990 a cron leg whose recovery fails runs nothing and is deferred; the next one recovers', async () => {
	const s = await failedA();
	s.ctl.failOn = /DELETE FROM _wp_undo$/;
	let ran = 0;
	assert.deepEqual(await quietErr(() => cronLeg(s, async () => { ran++; })), { deferred: 'frame-stranded' });
	assert.equal(ran, 0);
	s.ctl.failOn = null;
	await cronLeg(s, async () => { ran++; });
	assert.equal(ran, 1);
	assert.equal(s.value(), 'v7200');
});
test('#3990 a cron leg whose lock ends during its recovery arms nothing and runs nothing', async () => {
	const s = await failedA();
	let epoch = 1, ran = 0;
	const rec = s.u.recover;
	s.u.recover = (...a) => { epoch = 2; return rec(...a); };
	assert.deepEqual(await cronLeg(s, async () => { ran++; }, { runEpoch: () => epoch }), { ended: true, cleaned: false });
	assert.equal(ran, 0);
	s.write("UPDATE t SET v = 'x' WHERE id = 1");
	assert.equal(s.u.frameOpen(), false, 'no frame of the ended leg is armed');
});
test('#3990 the recovery of a cron leg deletes the files of the rolled-back request', async () => {
	const s = site();
	const calls = [];
	s.u.recover = () => ({ req: 'A', r2: ['k1'] });
	await cronLeg(s, async () => {}, { deleteFrameR2: async (...a) => { calls.push(a); } });
	assert.deepEqual(calls, [['A', ['k1']]]);
	const src = engineSrc();
	assert.match(src.slice(src.indexOf('const cronCtx = {')).split('};')[0], /deleteFrameR2: \(req, keys\) => deleteFrameR2\(req, keys\)/);
});
// #4900: arm() rolls a left transaction back first, and throws when the storage fails there.
test('#4900 a cron leg whose arm cannot roll a left transaction back is deferred; the next one recovers', async () => {
	const s = site();
	await s.start('A');
	s.write("INSERT INTO t (id, v) VALUES (2, 'before')");
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	s.write("UPDATE t SET v = 'new' WHERE id = 1");
	s.ctl.failOn = /DELETE FROM _wp_undo/;
	let ran = 0;
	assert.deepEqual(await quietErr(() => cronLeg(s, async () => { ran++; })), { deferred: 'frame-stranded' });
	assert.equal(ran, 0);
	assert.equal(s.u.stranded(), true);
	s.ctl.failOn = null;
	await cronLeg(s, async () => { ran++; });
	assert.equal(ran, 1);
	assert.equal(s.value(), 'v7200');
});
test('#4900 a request whose arm throws gets the retryable 503, not an error, and runs no PHP', async (t) => {
	let armed = 0;
	const log = { recover: () => null, arm: () => { armed++; throw new Error('storage reset'); }, stranded: () => armed > 0, blocked: () => armed > 0, end: () => {} };
	const effect = () => { throw new Error('unexpected work'); };
	// #4984: one read of sqlite_master (is an import open?) comes before the PHP turn.
	const exec = (q) => (String(q).includes('sqlite_master') ? { raw: () => [] } : effect());
	const storage = { sql: { exec }, getAlarm: async () => Date.now() + 10000, get: async () => null, put: async () => {}, delete: async () => {}, setAlarm: async () => {}, transactionSync: effect };
	const object = { env: { DB_IN_DO: 'on', SITE_ORIGIN: 'https://site.example' }, ctx: { storage, waitUntil: (p) => p.catch(() => {}) } };
	const state = { ORIGIN_HEADER: 'x-wp-public-origin', mailState: {}, dbState: {}, packs: { storage: null }, phpLock: { configure() {} }, undo: () => log,
		siteOrigin: () => 'https://site.example', rt: {}, phpPending: 0, runEpoch: 1, evictDrain: { draining: false }, async withPhp(fn) { return fn(); }, fault: { stallResumes: [] }, turnstileSlot: { set() {}, clear() {} },
		phpShedMs: () => 0, memIdOf: async () => ({}), handle: effect, runEndedResponse: effect, dropRuntime() {}, stats: {}, oc: {} };
	const lines = [];
	t.mock.method(console, 'log', (l) => lines.push(String(l)));
	const response = await fetchRuntimeObject.call(object, state, new Request('https://site.example/', { headers: { 'x-wp-public-origin': 'https://site.example' } }));
	assert.equal(response.status, 503);
	assert.equal(response.headers.get('retry-after'), '5');
	assert.equal(armed, 1);
	assert.equal(state.phpPending, 0);
	assert.ok(lines.some((l) => l.includes('"arm-failed"')));
});
// #4950: the lock can end a request while its own recovery waits on R2. It must not arm a frame or start PHP then: arm()
// rolls a left transaction back, and by now that is the next run's transaction.
test('#4950 a request the lock ends during its own recovery leaves the next run alone and starts no PHP', async (t) => {
	const s = site();
	let release;
	const held = new Promise((r) => { release = r; });
	let deleting;
	const reached = new Promise((r) => { deleting = r; });
	const recover = s.u.recover;
	let once = true;
	s.u.recover = (...a) => { if (!once) return recover.apply(s.u, a); once = false; return { req: 'A', r2: ['k1'] }; };
	let ran = 0;
	Object.assign(s.storage, { sql: s.db, getAlarm: async () => Date.now() + 10000, get: async () => null, put: async () => {}, delete: async () => {}, setAlarm: async () => {} });
	const object = { env: { DB_IN_DO: 'on', SITE_ORIGIN: 'https://site.example' }, ctx: { storage: s.storage, waitUntil: (p) => p.catch(() => {}) } };
	const state = { ORIGIN_HEADER: 'x-wp-public-origin', mailState: {}, dbState: {}, packs: { storage: null }, phpLock: { configure() {} }, undo: () => s.u,
		siteOrigin: () => 'https://site.example', rt: {}, phpPending: 0, runEpoch: 1, evictDrain: { draining: false }, async withPhp(fn) { return fn(); }, fault: { stallResumes: [] }, turnstileSlot: { set() {}, clear() {} },
		phpShedMs: () => 0, memIdOf: async () => ({}), handle: async () => { ran++; return new Response('php'); }, runEndedResponse: () => new Response('ended', { status: 500 }), dropRuntime() {}, stats: {}, oc: {},
		deleteFrameR2: async () => { deleting(); await held; return true; } };
	t.mock.method(console, 'log', () => {});
	const pending = fetchRuntimeObject.call(object, state, new Request('https://site.example/', { headers: { 'x-wp-public-origin': 'https://site.example' } }));
	await reached;
	state.runEpoch++; // the lock ends the run; the next one starts, opens a transaction and writes
	s.u.arm(s.db, 'C', s.storage);
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	s.write("INSERT INTO t (id, v) VALUES (2, 'next')");
	release();
	const response = await pending;
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'commit' }).ok, true);
	assert.deepEqual([...s.db.exec('SELECT v FROM t WHERE id = 2').raw()], [['next']], 'the next run keeps its row');
	assert.equal(ran, 0, 'no PHP for the ended run');
	assert.equal(response.status, 503);
	assert.equal(response.headers.get('x-write-loss'), 'none');
	assert.equal(response.headers.get('retry-after'), '5');
	assert.match(response.headers.get('cache-control'), /no-store/);
	assert.equal(state.phpPending, 0);
});

// #4908: a clear that is owed is not a strand, and no PHP may run while it is owed: PHP could send and then save nothing.
test('#4908 a request whose forgotten log cannot be cleared gets the retryable 503 and runs no PHP', async (t) => {
	const s = site();
	await s.start('sent');
	s.write("INSERT INTO t (id, v) VALUES (2, 'sent')");
	s.u.commitPoint(s.db, 'http');
	assert.equal(await s.close(), null);
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true); // a command: no arm()
	s.write("INSERT INTO t (id, v) VALUES (3, 'kept')");
	s.ctl.failOn = /DELETE FROM _wp_undo$/;
	assert.equal(await s.quiet(() => s.u.txnOp(s.db, s.storage, { op: 'commit' }).ok), false);
	let ran = 0;
	const storage = Object.assign(s.storage, { sql: s.db, getAlarm: async () => Date.now() + 10000, get: async () => null, put: async () => {}, delete: async () => {}, setAlarm: async () => {} });
	const object = { env: { DB_IN_DO: 'on', SITE_ORIGIN: 'https://site.example' }, ctx: { storage, waitUntil: (p) => p.catch(() => {}) } };
	const unexpected = () => { throw new Error('unexpected work'); };
	const state = { ORIGIN_HEADER: 'x-wp-public-origin', mailState: {}, dbState: {}, packs: { storage: null }, phpLock: { configure() {} }, undo: () => s.u,
		siteOrigin: () => 'https://site.example', rt: {}, phpPending: 0, runEpoch: 1, evictDrain: { draining: false }, async withPhp(fn) { return fn(); }, fault: { stallResumes: [] }, turnstileSlot: { set() {}, clear() {} },
		phpShedMs: () => 0, memIdOf: async () => ({}), handle: async () => { ran++; return new Response('ran'); }, runEndedResponse: unexpected, dropRuntime() {}, stats: {}, oc: {} };
	const lines = [];
	t.mock.method(console, 'log', (l) => lines.push(String(l)));
	const request = () => s.quiet(() => fetchRuntimeObject.call(object, state, new Request('https://site.example/', { headers: { 'x-wp-public-origin': 'https://site.example' } })));
	const refused = await request();
	assert.equal(refused.status, 503);
	assert.equal(refused.headers.get('retry-after'), '5');
	assert.equal(ran, 0);
	assert.equal(s.u.stranded(), false, 'a recovery would take the kept rows back');
	assert.ok(lines.some((l) => l.includes('"arm-failed"')));
	s.ctl.failOn = null;
	const next = await request();
	assert.equal(next.status, 200);
	assert.equal(ran, 1);
	assert.equal(s.db.exec("SELECT COUNT(*) AS n FROM t WHERE v = 'kept'").one().n, 1);
});
async function quietErr(fn) { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } }

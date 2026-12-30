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
import { toPhpObject, secondSendAnswer } from '../index/object-transport.mjs';
import { runRuntimeAlarm } from '../index/alarm-driver.mjs';
import { deleteFrameR2 } from '../index/r2-ops.mjs';
import { createPhpLock } from '../php-lock.mjs';
import { frameProvesRollback, lastingRefusal } from '../write-loss.mjs';
import { engineSrc } from './engine-src.mjs';
import { httpOp } from '../index/http-op.mjs';
import { startByResponse } from '../start-by.mjs';
import { phpShedResponse } from '../index/pure.mjs';
import { routePhpMessage } from '../index/php-message.mjs';
import { tickMailFor } from '../index/email.mjs';
import { r2op } from '../index/r2-ops.mjs';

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

// #4568: a cron run that sent something keeps the record of the send. The real cronFrame, undo log, httpOp, message router
// and tick mail; only fetch, the SMTP dial and the storage failure are fakes. These prove the decision path, not a live run.
const sendLeg = async (s, job, { mail = null, epoch = 1 } = {}) => {
	const stats = { failures: [], httpCalls: 0, httpMs: 0 };
	const x = cronCtx(s, { stats, runEpoch: () => epoch });
	const state = { dbState: { undoLog: s.u, sqlDb: s.db, sqlStorage: s.storage }, fault: {}, runEpoch: epoch, phpLock: { progress() {} }, stats, noteFailure() {}, undo: () => s.u, ENV: { SMTP_PLUGIN_RELAY: 'smtp.example:465', SMTP_PLUGIN_USER: 'u' } };
	const h = {
		write: s.write,
		fail: (error = 'database or disk is full: SQLITE_FULL') => stats.failures.push({ seq: 1, sql: 'UPDATE t', error, src: 'storage' }),
		boundary: (from = epoch) => routePhpMessage(state, JSON.stringify({ cronBoundary: 1 }), from),
		txn: (op) => assert.equal(s.u.txnOp(s.db, s.storage, { op }).ok, true),
		post: () => httpOp({ url: 'https://pay.example/charge', method: 'POST' }, { bootOrigin: 'https://shop.example', env: { HTTP_ALLOW_HOSTS: 'pay.example' }, dbState: state.dbState, oc: { ocCtx: null }, ovHeld: 0, stats }),
		smtp: (dial) => {
			state.smtpDial = dial;
			return routePhpMessage(state, JSON.stringify({ pluginSmtp: { hostname: 'smtp.example', port: 465, recipients: ['a@example.org'], mime: 'Subject: x\r\n\r\nx', from: 'shop@example.org', username: 'u', password: 'p' } }), epoch);
		},
	};
	const l = console.log;
	const lines = [];
	console.log = (line) => lines.push(String(line));
	try {
		const out = await cronFrame({ realTxn: true, sql: s.db, storage: s.storage, env: {} }, async () => { await job(h); return { cleaned: true }; }, x, mail);
		return { out, lines };
	} finally { console.log = l; }
};
const stubFetch = (t) => { const calls = []; t.mock.method(globalThis, 'fetch', async (u) => { calls.push(String(u)); return new Response('ok'); }); return calls; };
const pushOrder = async (s, h) => {
	if (s.value() === 'synced') return false;
	await h.post();
	h.write("UPDATE t SET v = 'synced' WHERE id = 1");
	return true;
};
const rows = (s) => [...s.db.exec('SELECT v FROM t ORDER BY id').raw()].map((r) => r[0]);
const frameStates = (s) => [...s.db.exec('SELECT state FROM _wp_frame').raw()].map((r) => r[0]);
const READ_FAIL = 'Internal error in Durable Object storage caused object to be reset';

for (const [kind, error] of [['write', 'database or disk is full: SQLITE_FULL'], ['read', READ_FAIL]]) {
	test(`#4568 (a) a job POSTs and marks, then a failed ${kind}: one call over two legs, and the mark stays`, async (t) => {
		const s = site();
		const calls = stubFetch(t);
		const first = await sendLeg(s, async (h) => { await pushOrder(s, h); h.fail(error); });
		await sendLeg(s, async (h) => { await pushOrder(s, h); });
		assert.equal(calls.length, 1);
		assert.equal(s.value(), 'synced');
		assert.equal(first.out.lostWrites, 1);
		assert.equal(first.out.rolledBack, false);
		assert.ok(!frameStates(s).includes('rolled-back'));
	});
	test(`#4568 (b) the job after a sending job has a failed ${kind}: its writes go, the record of the send stays`, async (t) => {
		const s = site();
		const calls = stubFetch(t);
		const first = await sendLeg(s, async (h) => {
			await h.boundary();
			await pushOrder(s, h);
			await h.boundary();
			h.write("INSERT INTO t (id, v) VALUES (2, 'next job')"); // the unschedule of the next WP-Cron event is such a write
			h.fail(error);
		});
		assert.deepEqual(rows(s), ['synced']);
		assert.equal(calls.length, 1);
		assert.equal(first.out.rolledBack, false, 'the leg kept rows after a send');
		assert.ok(!frameStates(s).includes('rolled-back'));
	});
}

test('#4568 (c) one action: the record after the POST, its completion and the next instance stay', async (t) => {
	const s = site();
	stubFetch(t);
	await sendLeg(s, async (h) => {
		await h.boundary();
		h.write("UPDATE t SET v = 'in-progress' WHERE id = 1");
		await h.post();
		h.write("INSERT INTO t (id, v) VALUES (2, 'record')");
		h.write("UPDATE t SET v = 'complete' WHERE id = 1");
		h.write("INSERT INTO t (id, v) VALUES (3, 'next instance')");
		h.fail();
	});
	assert.deepEqual(rows(s), ['complete', 'record', 'next instance']);
});

test('#4568 a kill after the POST and its mark: recovery keeps the mark and names no rollback', async (t) => {
	const s = site();
	stubFetch(t);
	await s.recover();
	s.u.arm(s.db, 'cron-kill', s.storage);
	s.u.cronLeg(s.storage);
	await httpOp({ url: 'https://pay.example/charge', method: 'POST' }, { bootOrigin: 'https://shop.example', env: { HTTP_ALLOW_HOSTS: 'pay.example' }, dbState: { undoLog: s.u, sqlDb: s.db }, oc: { ocCtx: null }, ovHeld: 0, stats: { httpCalls: 0, httpMs: 0 } });
	s.write("UPDATE t SET v = 'synced' WHERE id = 1");
	s.u.cronBoundary();
	s.write("INSERT INTO t (id, v) VALUES (2, 'next job')");
	const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true });
	next.recover(s.db, s.storage);
	assert.deepEqual(rows(s), ['synced']);
	const fr = next.status(s.db, 'cron-kill');
	assert.notEqual(fr.state, 'rolled-back');
	assert.ok(fr.points > 0);
});

test('#4568 an SMTP send, a write, a failed read: one mail over two legs', async () => {
	const s = site();
	let dials = 0;
	const dial = async () => { dials++; throw new Error('the server is away'); };
	const job = async (h) => {
		if (s.value() === 'mailed') return;
		await h.smtp(dial);
		h.write("UPDATE t SET v = 'mailed' WHERE id = 1");
	};
	await sendLeg(s, async (h) => { await job(h); h.fail(READ_FAIL); });
	await sendLeg(s, job);
	assert.equal(dials, 1);
	assert.equal(s.value(), 'mailed');
});

test('#4568 a mail of the cron run is a send: the writes after it stay when a later write fails', async () => {
	const s = site();
	const sent = [];
	const env = { MAIL_FROM: 'shop@store-under-test.com', EMAIL: { send: async (m) => { sent.push(m.to); return {}; } } };
	const stats = {};
	const job = async (mail) => sendLeg(s, async (h) => {
		if (s.value() === 'mailed') return;
		await mail.op({ to: 'a@buyer-under-test.com', subject: 'x', message: 'x', wp_cron: 1 });
		h.write("UPDATE t SET v = 'mailed' WHERE id = 1");
		h.fail();
	}, { mail });
	const tick = () => tickMailFor(env, null, () => 0, stats, {});
	await job(tick());
	await job(tick());
	assert.equal(sent.length, 1);
	assert.equal(s.value(), 'mailed');
});

test('#4568 control: a failed write with no send still rolls the leg back', async () => {
	const s = site();
	const { out } = await sendLeg(s, async (h) => { await h.boundary(); h.write("UPDATE t SET v = 'half' WHERE id = 1"); h.fail(); });
	assert.equal(s.value(), 'v7200');
	assert.equal(out.rolledBack, true);
});

test('#4568 the leg after a sending leg starts clean: its failed write rolls back', async (t) => {
	const s = site();
	stubFetch(t);
	await sendLeg(s, async (h) => { await h.post(); h.write("UPDATE t SET v = 'synced' WHERE id = 1"); });
	const { out } = await sendLeg(s, async (h) => { h.write("UPDATE t SET v = 'half' WHERE id = 1"); h.fail(); });
	assert.equal(s.value(), 'synced');
	assert.equal(out.rolledBack, true);
});

test('#4568 a boundary of an ended run does not end the hold of this run', async (t) => {
	const s = site();
	stubFetch(t);
	await sendLeg(s, async (h) => {
		await h.post();
		await h.boundary(0);
		h.write("UPDATE t SET v = 'synced' WHERE id = 1");
		h.fail();
	});
	assert.equal(s.value(), 'synced');
});

test('#4568 a boundary in a page request does not close its frame', async () => {
	const s = site();
	await s.start('page');
	s.write("UPDATE t SET v = 'half' WHERE id = 1");
	s.u.cronBoundary();
	assert.equal(s.u.frameOpen(), true);
	assert.ok(s.u.rollbackFrame(s.db, s.storage));
	assert.equal(s.value(), 'v7200');
});

test('#4568 BEGIN after a send opens no frame: what the transaction saved stays when a later write fails', async (t) => {
	const s = site();
	stubFetch(t);
	await sendLeg(s, async (h) => {
		await h.post();
		h.txn('begin');
		h.write("UPDATE t SET v = 'synced' WHERE id = 1");
		h.txn('commit');
		h.fail();
	});
	assert.equal(s.value(), 'synced');
});

test('#4568 a boundary with BEGIN open ends no hold: what COMMIT saved stays when a later write fails', async (t) => {
	const s = site();
	stubFetch(t);
	await sendLeg(s, async (h) => {
		await h.post();
		h.txn('begin');
		h.write("INSERT INTO t (id, v) VALUES (2, 'before the boundary')");
		await h.boundary();
		h.write("INSERT INTO t (id, v) VALUES (3, 'after the boundary')");
		h.txn('commit');
		h.fail();
	});
	assert.deepEqual(rows(s), ['v7200', 'before the boundary', 'after the boundary']);
});

test('#4568 ROLLBACK after a send takes back the writes of the transaction only', async (t) => {
	const s = site();
	stubFetch(t);
	await sendLeg(s, async (h) => {
		h.txn('begin');
		h.write("INSERT INTO t (id, v) VALUES (2, 'before the send')");
		await h.post();
		h.write("INSERT INTO t (id, v) VALUES (3, 'undone')");
		h.txn('rollback');
		h.write("UPDATE t SET v = 'synced' WHERE id = 1");
		h.fail();
	});
	assert.deepEqual(rows(s), ['synced', 'before the send']);
});

test('#4568 a failed close after a send keeps the rows and reports the failure', async (t) => {
	const s = site();
	stubFetch(t);
	const { out, lines } = await sendLeg(s, async (h) => {
		await h.post();
		h.write("UPDATE t SET v = 'synced' WHERE id = 1");
		s.ctl.failOn = /INSERT INTO _wp_frame /;
	});
	s.ctl.failOn = null;
	await s.recover();
	assert.equal(s.value(), 'synced');
	assert.equal(out.rolledBack, false);
	assert.ok(lines.some((l) => l.includes('"phase":"frame-close"')));
	assert.ok(!frameStates(s).includes('rolled-back'));
});

test('#4568 a file made after a send is not recorded, so no later rollback deletes it', async (t) => {
	const s = site();
	stubFetch(t);
	await sendLeg(s, async (h) => {
		await h.post();
		assert.equal(s.u.r2Created(s.db, 'wp-content/uploads/a.pdf'), false);
		assert.equal(s.u.r2Tracking(), true, 'still followed: a delete or an overwrite is marked (#4887)');
	});
});

test('#4568 a commit point that fails before a mail sends nothing and is a failure of the run', async () => {
	const s = site();
	const sent = [];
	const env = { MAIL_FROM: 'shop@store-under-test.com', EMAIL: { send: async (m) => { sent.push(m.to); return {}; } } };
	const mail = tickMailFor(env, null, () => 0, {}, {});
	let reply;
	const { lines } = await sendLeg(s, async () => {
		s.ctl.failOn = /INSERT INTO _wp_frame /;
		reply = await mail.op({ to: 'a@buyer-under-test.com', subject: 'x', message: 'x', wp_cron: 1 });
		s.ctl.failOn = null;
	}, { mail });
	assert.equal(reply.ok, false);
	assert.equal(sent.length, 0);
	assert.ok(lines.some((l) => l.includes('mail-commit-point-failed')));
});

const PLUGINS = "SELECT option_value AS v FROM wp_options WHERE option_name = 'active_plugins'";
const plugins = (s) => s.db.exec(PLUGINS).one().v;
const setPlugins = (h, value) => h.write(`UPDATE wp_options SET option_value = '${value}' WHERE option_name = 'active_plugins'`);
const pluginSite = () => {
	const s = site();
	s.db.exec('CREATE TABLE wp_options (option_name TEXT PRIMARY KEY, option_value TEXT, autoload TEXT)');
	s.db.exec("INSERT INTO wp_options VALUES ('active_plugins', 'before', 'yes')");
	return s;
};
// Job 1 of a run: it sets the plugin list, sends, records, and the run goes on to the next job.
const activate = async (h) => { setPlugins(h, 'job 1'); await h.post(); h.write("UPDATE t SET v = 'synced' WHERE id = 1"); await h.boundary(); };

test('#4568 the plugin status that a job set before its send stays when a later job fails', async (t) => {
	const s = pluginSite();
	stubFetch(t);
	await sendLeg(s, async (h) => {
		await activate(h);
		h.write("INSERT INTO t (id, v) VALUES (2, 'job 2')");
		h.fail();
	});
	assert.equal(plugins(s), 'job 1');
	assert.deepEqual(rows(s), ['synced']);
	assert.equal(s.u.pluginStatusHeld(), false);
});

test('#4568 the plugin status that a job set before its send stays through a restart in a later job', async () => {
	const s = pluginSite();
	await s.start('cron-1');
	s.u.cronLeg(s.storage);
	await activate({ write: s.write, post: () => s.u.commitPoint(s.db, 'http'), boundary: () => s.u.cronBoundary() });
	s.write("INSERT INTO t (id, v) VALUES (2, 'job 2')");
	const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true });
	assert.ok(next.recover(s.db, s.storage));
	assert.equal(plugins(s), 'job 1');
	assert.deepEqual(rows(s), ['synced']);
});

test('#4568 a plugin status set after the send is not restored by a later job', async (t) => {
	const s = pluginSite();
	stubFetch(t);
	await sendLeg(s, async (h) => {
		await h.post();
		setPlugins(h, 'after the send');
		await h.boundary();
		h.write("INSERT INTO t (id, v) VALUES (2, 'job 2')");
		h.fail();
	});
	assert.equal(plugins(s), 'after the send');
});

test('#4568 a held options-cache set runs at the send of a cron run, not before a commit that fails', async () => {
	const s = pluginSite();
	await s.start('cron-1');
	s.u.cronLeg(s.storage);
	setPlugins(s, 'job 1');
	const ran = [];
	assert.equal(s.u.defer(() => ran.push('set'), s.u.pluginStatusHeld(), 'k'), true);
	s.ctl.failOn = /DELETE FROM _wp_plugin_hold/;
	assert.throws(() => s.u.commitPoint(s.db, 'http'));
	s.ctl.failOn = null;
	assert.deepEqual([ran, s.u.pluginStatusHeld()], [[], true]);
	s.u.commitPoint(s.db, 'http');
	assert.deepEqual([ran, s.u.pluginStatusHeld()], [['set'], false]);
});

test('#4568 after the cron run a mail closes no frame of a page request', async () => {
	const s = site();
	const env = { MAIL_FROM: 'shop@store-under-test.com', EMAIL: { send: async () => ({}) } };
	const mail = tickMailFor(env, null, () => 0, {}, {});
	await sendLeg(s, async () => {}, { mail });
	await s.start('page');
	s.write("UPDATE t SET v = 'half' WHERE id = 1");
	await mail.op({ to: 'a@buyer-under-test.com', subject: 'x', message: 'x', wp_cron: 1 });
	assert.equal(s.u.frameOpen(), true);
});

test('#4568 a restart after a DDL in a cron run restores the plugin status, as #938 does', async () => {
	const s = pluginSite();
	await s.start('cron-1');
	s.u.cronLeg(s.storage);
	setPlugins(s, 'activating');
	s.u.commitPoint(s.db, 'ddl');
	s.write("UPDATE t SET v = 'half' WHERE id = 1"); // opens the frame again, so the restart has a log to undo
	const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true });
	next.recover(s.db, s.storage);
	assert.equal(plugins(s), 'before'); // kept by the DDL point, restored by the hold, as after a restart of a request
	assert.equal(s.value(), 'v7200');
	assert.equal(next.pluginStatusHeld(), false);
});

// #4997: the files of a rolled-back cron run go with its rows, and a file that a kept row can name stays.
const quietLeg = async (s, fn, over) => {
	const l = console.log;
	const lines = [];
	console.log = (line) => lines.push(String(line));
	try { return { out: await cronFrame({ realTxn: true, sql: s.db, storage: s.storage, env: {} }, fn, cronCtx(s, over)), lines }; } finally { console.log = l; }
};
const failingRun = (s, x = {}) => {
	const stats = { failures: [] };
	const deleted = [];
	const over = { stats, deleteFrameR2: async (req, keys) => { deleted.push(keys); s.u.r2Deleted(s.db, req); return true; }, ...x };
	const fail = () => stats.failures.push({ seq: 1, sql: 'UPDATE t', error: 'database or disk is full: SQLITE_FULL', src: 'storage' });
	return { over, fail, deleted };
};
const makeFile = (s, key) => { s.u.r2Created(s.db, key); s.write("UPDATE t SET v = 'has a file' WHERE id = 1"); };

test('#4997 a rolled-back cron run deletes the files it made', async () => {
	const s = site();
	const r = failingRun(s);
	const { out } = await quietLeg(s, async () => { makeFile(s, 'uploads/a.jpg'); r.fail(); return {}; }, r.over);
	assert.deepEqual(r.deleted, [['uploads/a.jpg']]);
	assert.equal(out.rolledBack, true);
});

test('#4997 a file that cannot be deleted: the run does not claim that it was rolled back', async () => {
	const s = site();
	const r = failingRun(s, { deleteFrameR2: async () => false });
	const { out, lines } = await quietLeg(s, async () => { makeFile(s, 'uploads/a.jpg'); r.fail(); return {}; }, r.over);
	assert.equal(out.rolledBack, false);
	assert.equal(JSON.parse(lines.find((line) => line.includes('"kind":"cron"'))).rolledBack, false);
});

test('#4997 a file delete that throws: the run does not claim that it was rolled back', async () => {
	const s = site();
	const r = failingRun(s, { deleteFrameR2: async () => { throw new Error('R2 refused'); } });
	const { out, lines } = await quietLeg(s, async () => { makeFile(s, 'uploads/a.jpg'); r.fail(); return {}; }, r.over);
	assert.equal(out.rolledBack, false);
	assert.equal(JSON.parse(lines.find((line) => line.includes('"kind":"cron"'))).rolledBack, false);
});

test('#4997 a run that the lock ended during the delete does not drop the runtime of the next run', async () => {
	const s = site();
	let epoch = 1;
	let drops = 0;
	const r = failingRun(s, { runEpoch: () => epoch, deleteFrameR2: async () => { epoch = 2; return true; }, dropRuntime: () => { drops++; } });
	const { out } = await quietLeg(s, async () => { makeFile(s, 'uploads/a.jpg'); r.fail(); return {}; }, r.over);
	assert.equal(out.ended, true);
	assert.equal(drops, 0);
});

test('#4997 a send whose file records cannot be dropped is not made, so no later job deletes a kept file', async () => {
	const s = site();
	await s.start('cron-1');
	s.u.cronLeg(s.storage);
	makeFile(s, 'uploads/kept.jpg');
	s.ctl.failOn = /DELETE FROM _wp_frame_r2/;
	assert.throws(() => s.u.commitPoint(s.db, 'http'));
	s.ctl.failOn = null;
	assert.equal(s.u.sentOutside(), false);
});

// A run with one send, then a job that changes the plugin list and makes a file, then an isolate restart whose first
// recovery fails at the restore of the plugin list.
const restartTwice = async () => {
	const s = pluginSite();
	await s.start('cron-1');
	s.u.cronLeg(s.storage);
	s.u.commitPoint(s.db, 'http');
	s.u.cronBoundary();
	setPlugins(s, 'job 2');
	makeFile(s, 'uploads/job2.jpg');
	const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true });
	s.ctl.failOn = /SET option_value = \?, autoload = \?/;
	assert.throws(() => next.recover(s.db, s.storage));
	s.ctl.failOn = null;
	return { s, next, second: next.recover(s.db, s.storage) };
};

test('#4997 a recovery that runs again after a failed restore still names the row kept', async () => {
	const { s, next } = await restartTwice();
	assert.equal(plugins(s), 'before');
	assert.equal(s.value(), 'v7200');
	assert.equal(next.status(s.db, 'cron-1').state, 'kept');
});

test('#4997 a recovery that runs again after a failed restore still hands over the files to delete', async () => {
	const { second } = await restartTwice();
	assert.deepEqual(second?.r2, ['uploads/job2.jpg']);
});

// Finding 1 of the #4997 review: a DDL point keeps rows too, so it drops the file records with them, or stops.
for (const [name, cron] of [['a cron run', true], ['a page request', false]]) {
	test(`#4997 a DDL point that cannot drop the file records does not keep a row and hand its file to the delete (${name})`, async () => {
		const s = site();
		await s.start('cron-1');
		if (cron) s.u.cronLeg(s.storage);
		makeFile(s, 'uploads/kept.jpg');
		s.ctl.failOn = /DELETE FROM _wp_frame_r2/;
		assert.throws(() => s.u.commitPoint(s.db, 'ddl'));
		s.ctl.failOn = null;
		s.write("UPDATE t SET v = 'later' WHERE id = 1");
		const rb = s.u.rollbackFrame(s.db, s.storage);
		assert.deepEqual([s.value(), rb.r2], ['v7200', ['uploads/kept.jpg']], 'the row and its file go together');
	});
}

// Finding 2: the delete itself stops in index.js (#4902, php-lock.test.mjs). The cron leg must still count its loss.
test('#4997 a cron run that the lock ends during the delete counts its loss once', async () => {
	const s = site();
	let epoch = 1;
	const r = failingRun(s, { runEpoch: () => epoch, deleteFrameR2: async () => { epoch = 2; return false; } });
	const { out, lines } = await quietLeg(s, async () => { makeFile(s, 'uploads/a.jpg'); r.fail(); return {}; }, r.over);
	assert.equal(out.ended, true);
	const loss = lines.filter((line) => line.includes('"kind":"cron"')).map((line) => JSON.parse(line));
	assert.deepEqual(loss.map((l) => [l.why, l.failed, l.rolledBack]), [['run-ended', 1, false]]);
});

// Finding 3: only a missing frame table is passed over; another failure rolls the whole recovery back.
for (const [name, statement] of [['SELECT', /SELECT req FROM _wp_frame WHERE req = \? AND state = 'open'/], ['UPDATE', /UPDATE _wp_frame SET state = CASE/]]) {
	test(`#4997 a failing ${name} of the frame row in a recovery leaves the recovery to run whole`, async () => {
		const s = site();
		await s.start('r1');
		s.write("UPDATE t SET v = 'new' WHERE id = 1");
		const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true });
		s.ctl.failOn = statement;
		assert.throws(() => next.recover(s.db, s.storage));
		s.ctl.failOn = null;
		assert.equal(s.value(), 'new', 'nothing was undone');
		assert.equal(next.recover(s.db, s.storage).req, 'r1');
		assert.equal(s.value(), 'v7200');
		assert.equal(next.status(s.db, 'r1').state, 'rolled-back');
	});
}

// #5037: a row that an old request left 'open' is not the run that a recovery undoes, so its files are not handed over.
const otherRunRecovers = async (s) => {
	s.db.exec('CREATE TABLE IF NOT EXISTS u (v TEXT)');
	s.u.txnOp(s.db, s.storage, { op: 'begin' }); // a run with no frame of its own: an operator command
	s.write("UPDATE t SET v = 'command' WHERE id = 1");
	const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true });
	return { next, out: next.recover(s.db, s.storage) };
};
// Request A: a write, a commit point, then a new file and no database write after it. The lock ends A.
const endedAfterPoint = async (s, opts) => {
	await s.start('A');
	s.write("UPDATE t SET v = 'a' WHERE id = 1");
	s.u.commitPoint(s.db, 'http');
	s.u.r2Created(s.db, 'uploads/a.jpg');
	assert.equal(s.u.rollbackFrame(s.db, s.storage, opts), null);
};

test('#5037 a run that the lock ends with no open frame closes its row and drops its file records', async () => {
	const s = site();
	await endedAfterPoint(s, { ended: true });
	assert.equal(s.u.status(s.db, 'A').state, 'kept');
	assert.deepEqual(s.u.r2Keys(s.db, 'A'), []);
});

test('#5037 a recovery does not take the row of another request, its files or give it a count', async () => {
	const s = site();
	await endedAfterPoint(s, {}); // A's row stays 'open' with its record, as before this fix
	s.u.end(s.db, null); // memory only: no frame row changes for a later run
	s.db.exec("UPDATE _wp_frame SET state = 'open' WHERE req = 'A'");
	s.db.exec('CREATE TABLE IF NOT EXISTS _wp_frame_r2 (req TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (req, key))'); // #4997: a file made after a point is not recorded
	s.db.exec("INSERT OR IGNORE INTO _wp_frame_r2 (req, key) VALUES ('A', 'uploads/a.jpg')");
	const { next, out } = await otherRunRecovers(s);
	assert.equal(out.req, null);
	assert.deepEqual(out.r2, []);
	assert.equal(s.value(), 'a', 'the rows of the command are rolled back');
	assert.deepEqual([next.status(s.db, 'A').state, next.status(s.db, 'A').undone], ['ended-at-reset', 0]);
});

// #5036: the table that held a plugin list was dropped or renamed before the recovery or the rollback.
const goneForms = {
	'the table is renamed over wp_options': (s) => {
		s.db.exec("CREATE TABLE tmp_options (option_name TEXT PRIMARY KEY, option_value TEXT, autoload TEXT)");
		s.db.exec("INSERT INTO tmp_options VALUES ('active_plugins', 'old', 'yes')");
		return { table: 'tmp_options', drop: () => { s.db.exec('DROP TABLE wp_options'); s.db.exec('ALTER TABLE tmp_options RENAME TO wp_options'); } };
	},
	'the table of another blog is dropped': (s) => {
		s.db.exec("CREATE TABLE wp_2_options (option_name TEXT PRIMARY KEY, option_value TEXT, autoload TEXT)");
		s.db.exec("INSERT INTO wp_2_options VALUES ('active_plugins', 'old', 'yes')");
		return { table: 'wp_2_options', drop: () => s.db.exec('DROP TABLE wp_2_options') };
	},
};
for (const [name, form] of Object.entries(goneForms)) {
	const heldAndGone = async () => {
		const s = pluginSite();
		const f = form(s);
		await s.start('A');
		s.write(`UPDATE ${f.table} SET option_value = 'new' WHERE option_name = 'active_plugins'`);
		s.u.commitPoint(s.db, 'ddl'); // the DDL below, as PHP runs it: a commit point first
		f.drop();
		s.write("UPDATE t SET v = 'after' WHERE id = 1");
		return s;
	};
	test(`#5036 a recovery passes over a held plugin list when ${name}, and the site takes writes`, async () => {
		const s = await heldAndGone();
		const lines = [];
		const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: (l) => lines.push(l.m), frames: true });
		next.recover(s.db, s.storage);
		assert.equal(next.stranded(), false);
		assert.ok(lines.includes('plugin-hold-table-gone'));
		assert.equal(frameProvesRollback(next.status(s.db, 'A')), false, '#5043: the list was not put back');
		assert.equal(next.status(s.db, 'A').state, 'kept');
		assert.equal(s.value(), 'v7200');
		assert.equal(s.db.exec('SELECT COUNT(*) AS n FROM _wp_plugin_hold').one().n, 0);
		next.arm(s.db, 'B', s.storage);
		next.statement(s.db, s.storage, "UPDATE t SET v = 'b' WHERE id = 1", () => s.db.exec("UPDATE t SET v = 'b' WHERE id = 1"));
		assert.equal(s.value(), 'b');
	});
	test(`#5036 a rollback passes over a held plugin list when ${name}`, async () => {
		const s = await heldAndGone();
		s.u.rollbackFrame(s.db, s.storage);
		assert.equal(s.u.stranded(), false);
		assert.equal(s.u.status(s.db, 'A').state, 'kept', '#5043');
		assert.equal(s.value(), 'v7200');
		assert.equal(s.db.exec('SELECT COUNT(*) AS n FROM _wp_plugin_hold').one().n, 0);
	});
}

// #4997: a statement of the plugin hold that fails is not a restore that succeeded.
for (const [name, statement] of [['list of requests', /SELECT DISTINCT req FROM _wp_plugin_hold/], ['held values', /SELECT option_key, tbl, existed/], ['frame state', /SELECT state FROM _wp_frame/], ['delete', /DELETE FROM _wp_plugin_hold/]]) {
	test(`#4997 a failing ${name} of a plugin hold in a recovery leaves the recovery to run whole`, async () => {
		const s = pluginSite();
		await s.start('A');
		setPlugins(s, 'job 1');
		const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true });
		s.ctl.failOn = statement;
		assert.throws(() => next.recover(s.db, s.storage));
		assert.equal(plugins(s), 'job 1', 'nothing of the failed recovery applied');
		s.ctl.failOn = null;
		next.recover(s.db, s.storage);
		assert.equal(plugins(s), 'before');
	});
}

test('#4997 a failing delete of a hold does not fail a request that wrote nothing', async () => {
	const s = site();
	await s.start('A');
	s.ctl.failOn = /DELETE FROM _wp_plugin_hold/;
	assert.doesNotThrow(() => s.u.end(s.db, s.storage));
});

test('#4997 a rollback whose file list cannot be read closes nothing', async () => {
	const s = site();
	await s.start('A');
	makeFile(s, 'uploads/a.jpg');
	s.ctl.failOn = /SELECT key FROM _wp_frame_r2/;
	assert.throws(() => s.u.rollbackFrame(s.db, s.storage, { keepOnFailure: true }));
	s.ctl.failOn = null;
	assert.deepEqual(s.u.rollbackFrame(s.db, s.storage).r2, ['uploads/a.jpg']);
});

const interrupted = async ({ statement = null, log = () => {} }) => {
	const s = site();
	await s.start('A');
	makeFile(s, 'uploads/a.jpg');
	const next = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log, frames: true });
	s.ctl.failOn = statement;
	assert.throws(() => next.recover(s.db, s.storage));
	s.ctl.failOn = null;
	return next.recover(s.db, s.storage);
};

test('#4997 a recovery whose file list cannot be read recovers nothing, and the next one hands the files over', async () => {
	assert.deepEqual((await interrupted({ statement: /SELECT key FROM _wp_frame_r2/ }))?.r2, ['uploads/a.jpg']);
});

test('#4997 a recovery that fails after its commit still hands the files over at the next one', async () => {
	// Nothing after the commit reads the store in a way that can throw here, so the first line logged after it does.
	let fail = true;
	const log = (line) => { if (fail && line.m === 'txn') { fail = false; throw new Error('after the commit'); } };
	assert.deepEqual((await interrupted({ log }))?.r2, ['uploads/a.jpg']);
});

// #4997: the Images binding writes files too, and a file with no record is no rollback.
const r2Site = async ({ head = async () => null } = {}) => {
	const s = site();
	const put = [];
	const MEDIA = { get: async () => ({ body: new Response('x').body }), head, put: async (k) => { put.push(k); } };
	const image = { transform: () => image, output: async () => ({ response: () => new Response('out') }) };
	const state = { env: { MEDIA, IMAGES: { input: () => image } }, dbState: { undoLog: s.u, sqlDb: s.db }, stats: { r2: {} } };
	await s.start('A');
	return { s, put, op: (op) => s.quiet(() => r2op(op, state)) };
};
for (const [name, op] of [['image', { op: 'image', src: 'a.jpg', dest: 'uploads/s.jpg' }], ['images', { op: 'images', jobs: [{ src: 'a.jpg', dest: 'uploads/s.jpg' }] }]]) {
	test(`#4997 the ${name} op records the file it makes, so a rollback names it`, async () => {
		const r = await r2Site();
		await r.op(op);
		r.s.write("UPDATE t SET v = 'has a file' WHERE id = 1");
		assert.deepEqual(r.s.u.rollbackFrame(r.s.db, r.s.storage).r2, ['uploads/s.jpg']);
	});
}

const unrecorded = async () => {
	const r = await r2Site({ head: async () => { throw new Error('R2 refused'); } });
	const l = console.log;
	console.log = () => {};
	try { await r.op({ op: 'put', key: 'uploads/u.jpg', body: btoa('x') }); } finally { console.log = l; }
	assert.deepEqual(r.put, ['uploads/u.jpg'], 'the file is written');
	r.s.write("UPDATE t SET v = 'has a file' WHERE id = 1");
	return r;
};
const proves = (status) => frameProvesRollback(status);

test('#4997 a rollback after a file that could not be recorded is no proof of rollback', async () => {
	const { s } = await unrecorded();
	const rb = s.u.rollbackFrame(s.db, s.storage);
	assert.equal(s.value(), 'v7200');
	assert.equal(proves(s.u.status(s.db, rb.req)), false);
});

test('#4997 a recovery after a file that could not be recorded is no proof of rollback', async () => {
	const { s } = await unrecorded();
	s.u.closeFailed(new Error('the close failed'));
	await s.recover();
	assert.equal(s.value(), 'v7200');
	assert.equal(proves(s.u.status(s.db, 'A')), false);
});

test('#4997 the next request with the same id starts with no unrecorded file', async () => {
	const { s } = await unrecorded();
	s.u.rollbackFrame(s.db, s.storage);
	await s.start('A');
	s.write("UPDATE t SET v = 'again' WHERE id = 1");
	s.u.rollbackFrame(s.db, s.storage);
	assert.equal(proves(s.u.status(s.db, 'A')), true);
});

// #4887: the refused answer of a blocked object. The Worker can send an id again, after an attempt that saved rows.
function blockedRig(t) {
	const s = site();
	t.mock.method(console, 'log', () => {});
	const storage = Object.assign(s.storage, { sql: s.db, getAlarm: async () => Date.now() + 10000, get: async () => null, put: async () => {}, delete: async () => {}, setAlarm: async () => {} });
	const object = { env: { DB_IN_DO: 'on', SITE_ORIGIN: 'https://site.example', REQUEST_FRAMES: 'on' }, ctx: { storage, waitUntil: (p) => p.catch(() => {}) } };
	const rig = { s, ran: 0 };
	const unexpected = () => { throw new Error('unexpected work'); };
	const state = { ORIGIN_HEADER: 'x-wp-public-origin', mailState: {}, dbState: {}, packs: { storage: null }, phpLock: { configure() {} }, undo: () => s.u,
		siteOrigin: () => 'https://site.example', rt: {}, phpPending: 0, runEpoch: 1, evictDrain: { draining: false }, async withPhp(fn) { return fn(); }, fault: { stallResumes: [] }, turnstileSlot: { set() {}, clear() {} },
		phpShedMs: () => 0, memIdOf: async () => ({}), handle: async () => { rig.ran++; return new Response('ran'); }, runEndedResponse: unexpected, dropRuntime() {}, stats: {}, oc: {} };
	rig.fetch = (req) => s.quiet(() => fetchRuntimeObject.call(object, state, req));
	rig.send = (id) => rig.fetch(new Request('https://site.example/', { headers: { 'x-wp-public-origin': 'https://site.example', ...(id ? { 'x-pf-req': id } : {}) } }));
	return rig;
}
const unknownAnswer = (res) => {
	assert.equal(res.status, 500);
	assert.equal(res.headers.get('x-write-loss'), 'unknown');
	assert.equal(res.headers.get('retry-after'), null);
};
const savedRow = (s) => s.db.exec('SELECT COUNT(*) AS n FROM t WHERE id = 2').one().n;

test('#4887 the Worker\'s deadline retry of an id that saved a row is not told that nothing was saved', async (t) => {
	const rig = blockedRig(t);
	const { s } = rig;
	let attempts = 0;
	const stub = {
		async fetch(req) {
			if (new URL(req.url).pathname === '/_frame') return rig.fetch(req);
			attempts++;
			if (attempts === 1) {
				s.u.arm(s.db, req.headers.get('x-pf-req'), s.storage); // the object starts it, and does not answer before the deadline
				return new Promise(() => {});
			}
			s.write("INSERT INTO t (id, v) VALUES (2, 'first attempt')"); // it writes and ends, before the retry gets the lock
			assert.equal(await s.close(), null);
			s.ctl.failOn = /DELETE FROM _wp_frame WHERE/;
			return rig.fetch(req);
		},
	};
	const env = { DB_IN_DO: 'on', REQUEST_FRAMES: 'on', OBJECT_CALL_DEADLINE_S: '0.05', PHP_RUNTIME: { idFromName: (n) => n, get: () => stub } };
	const url = new URL('https://site.example/');
	const res = await toPhpObject({ siteOrigin: () => url.origin, memIdOf: async () => ({}) }, new Request(url), env, url);
	assert.equal(attempts, 2);
	assert.equal(rig.ran, 0, 'no PHP on the refused retry');
	assert.equal(savedRow(s), 1);
	unknownAnswer(res);
});

test('#4887 a stranded frame: the id that saved rows gets unknown, another id gets "none"', async (t) => {
	const rig = blockedRig(t);
	const { s } = rig;
	await s.start('A');
	s.write("INSERT INTO t (id, v) VALUES (2, 'sent')");
	s.u.commitPoint(s.db, 'http');
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	s.write("INSERT INTO t (id, v) VALUES (3, 'kept')");
	s.ctl.failOn = /DELETE FROM _wp_undo$/;
	assert.ok(await s.close()); // the close fails and strands the frame
	assert.equal(s.u.stranded(), true);
	unknownAnswer(await rig.send('A'));
	const other = await rig.send('B');
	assert.equal(other.status, 503);
	assert.equal(other.headers.get('x-write-loss'), 'none');
	assert.equal(other.headers.get('retry-after'), '5');
	assert.equal(rig.ran, 0);
});

test('#4887 an owed clear: the id that saved rows gets unknown, another id gets "none"', async (t) => {
	const rig = blockedRig(t);
	const { s } = rig;
	await s.start('A');
	s.write("INSERT INTO t (id, v) VALUES (2, 'sent')");
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	s.u.commitPoint(s.db, 'http');
	s.ctl.failOn = /DELETE FROM _wp_undo$|UPDATE _wp_undo_state/;
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'commit' }).ok, false); // the log of the sent transaction stays
	assert.ok(await s.close()); // and the end of the request cannot clear it: the clear is owed, nothing is stranded
	assert.equal(s.u.stranded(), false);
	assert.equal(s.u.blocked(), true);
	unknownAnswer(await rig.send('A'));
	const other = await rig.send('B');
	assert.equal(other.status, 503);
	assert.equal(other.headers.get('x-write-loss'), 'none');
	assert.equal(rig.ran, 0, 'no PHP');
});

test('#4887 a file record that cannot be deleted leaves the row of the id, so the answer is not "none"', async (t) => {
	const rig = blockedRig(t);
	const { s } = rig;
	s.db.exec('CREATE TABLE _wp_frame_r2 (req TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (req, key))');
	await s.start('A');
	s.write("INSERT INTO t (id, v) VALUES (2, 'saved')");
	assert.equal(await s.close(), null);
	s.db.exec("INSERT INTO _wp_frame_r2 (req, key) VALUES ('A', 'uploads/a.jpg')");
	s.ctl.failOn = /DELETE FROM _wp_frame_r2/;
	unknownAnswer(await rig.send('A'));
	assert.equal(rig.ran, 0);
});

test('#4887 a blocked object whose row of the id cannot be read answers unknown', async (t) => {
	const rig = blockedRig(t);
	const { s } = rig;
	await s.start('A');
	s.write("INSERT INTO t (id, v) VALUES (2, 'saved')");
	assert.equal(await s.close(), null);
	s.ctl.failOn = /(DELETE|SELECT).*FROM _wp_frame WHERE/;
	unknownAnswer(await rig.send('A'));
});


// #4887: the block of arm() ends with its request. It must not refuse the operator commands after it.
const blockOn = (s) => { s.ctl.failOn = /(DELETE|SELECT 1) FROM _wp_frame WHERE/; }; // arm() only, not the recovery

test('#4887 the block ends with the refused request, which runs no PHP', async (t) => {
	const rig = blockedRig(t);
	const { s } = rig;
	await s.start('A');
	s.write("INSERT INTO t (id, v) VALUES (2, 'saved')");
	assert.equal(await s.close(), null);
	blockOn(s);
	unknownAnswer(await rig.send('A'));
	assert.equal(s.u.blocked(), false);
	assert.equal(rig.ran, 0);
});

for (const [name, finish] of [
	['end()', (s) => s.u.end(s.db, s.storage)],
	['a rollback of a run the lock ended', (s) => s.u.rollbackFrame(s.db, s.storage, { ended: true })],
]) {
	test(`#4887 the block of arm() ends at ${name}`, async () => {
		const s = site();
		await s.start('A');
		s.write("INSERT INTO t (id, v) VALUES (2, 'saved')");
		assert.equal(await s.close(), null);
		blockOn(s);
		s.u.arm(s.db, 'A', s.storage);
		assert.equal(s.u.blocked(), true);
		s.ctl.failOn = null;
		finish(s);
		assert.equal(s.u.blocked(), false);
	});
}

test('#4887 a cron run that arm() blocks starts no PHP, and the block ends with it', async (t) => {
	t.mock.method(console, 'log', () => {});
	const s = site();
	await s.start('A');
	s.write("INSERT INTO t (id, v) VALUES (2, 'saved')");
	assert.equal(await s.close(), null);
	blockOn(s);
	let ran = 0;
	assert.deepEqual(await s.quiet(() => cronLeg(s, async () => { ran++; })), { deferred: 'frame-stranded' });
	assert.equal(ran, 0);
	assert.equal(s.u.stranded(), false, 'arm() blocked it, not a stranded frame');
	assert.equal(s.u.blocked(), false);
});

// #5070: an end() that fails on storage leaves the clear of the log owed. Nothing written later is recorded under the
// ended request: not by an operator command (clearForgotten(), no arm()), and not after the next request's arm().
function owedSite() {
	const s = site();
	s.db.exec('CREATE TABLE wp_options (option_name TEXT PRIMARY KEY, option_value TEXT, autoload TEXT)');
	s.db.exec("INSERT INTO wp_options VALUES ('active_plugins', 'before', 'yes')");
	s.plugins = () => s.db.exec(PLUGINS).one().v;
	// The isolate is reset: a new undo log over the same database recovers.
	s.reset = () => {
		const u = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true });
		return s.quiet(() => txnRecover(s.db, s.storage, () => u, async () => true));
	};
	s.held = () => [...s.db.exec('SELECT req FROM _wp_plugin_hold').raw()].length;
	return s;
}
const LOG_CLEAR = /DELETE FROM _wp_undo$|UPDATE _wp_undo_state/;
// The request A sends inside a transaction, then its COMMIT and its end() fail: the clear of the log is owed.
async function owedRequest(s) {
	await s.start('A');
	setPlugins(s, 'by A');
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	s.u.commitPoint(s.db, 'http');
	s.ctl.failOn = LOG_CLEAR;
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'commit' }).ok, false);
	assert.ok(await s.close());
	assert.equal(s.u.blocked(), true);
	s.ctl.failOn = null;
}
function command(s) {
	s.u.clearForgotten(s.db, s.storage); // the operator gate
	assert.equal(s.u.blocked(), false);
	s.write("UPDATE t SET v = 'command' WHERE id = 1");
	setPlugins(s, 'command');
	return s.u.frameOpen();
}

test('#5070 a command after an owed clear is not undone by a later reset', async () => {
	const s = owedSite();
	await owedRequest(s);
	const underOld = command(s);
	assert.equal(s.u.status(s.db, 'A').state, 'kept', 'the owed clear finishes the end of A');
	assert.equal(s.held(), 0);
	await s.reset();
	assert.equal(s.value(), 'command');
	assert.equal(s.plugins(), 'command');
	assert.equal(underOld, false, 'no frame opens under the ended id, so a second command is not refused');
});

test('#5070 the owed clear drops the stored old plugin list, so a reset much later does not put it back', async () => {
	const s = owedSite();
	await owedRequest(s);
	await s.start('B');
	assert.equal(s.held(), 0);
	assert.equal(s.u.status(s.db, 'A').state, 'kept');
	setPlugins(s, 'by B');
	assert.equal(await s.close(), null);
	await s.reset();
	assert.equal(s.plugins(), 'by B');
});

test('#5070 a command after the lock ended a run before its first write is not lost', async () => {
	const s = owedSite();
	await s.start('A');
	assert.equal(s.u.rollbackFrame(s.db, s.storage, { ended: true }), null);
	const underOld = command(s);
	await s.reset();
	assert.equal(s.value(), 'command');
	assert.equal(underOld, false, 'no frame opens under the ended id, so a second command is not refused');
});

test('#5070 a command after a cron run with an owed clear and a job boundary is not lost', async () => {
	const s = owedSite();
	await s.start('cron-1');
	s.u.cronLeg(s.storage);
	s.write("UPDATE t SET v = 'job' WHERE id = 1");
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	s.u.commitPoint(s.db, 'http');
	s.ctl.failOn = LOG_CLEAR;
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'commit' }).ok, false);
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, false); // the clear is owed from here
	s.u.cronBoundary();
	await s.close();
	s.ctl.failOn = null;
	const underOld = command(s);
	await s.reset();
	assert.equal(s.value(), 'command');
	assert.equal(underOld, false, 'no frame opens under the ended id, so a second command is not refused');
});

test('#5070 an ended run whose close fails strands the log, so no later write goes under its id', async () => {
	const s = owedSite();
	await s.start('A');
	s.write("UPDATE t SET v = 'sent' WHERE id = 1");
	s.u.commitPoint(s.db, 'http'); // no frame is open from here
	s.ctl.failOn = /INSERT INTO _wp_frame \(/;
	assert.throws(() => s.u.rollbackFrame(s.db, s.storage, { ended: true }), /storage/);
	assert.equal(s.u.stranded(), true);
});

// #5070: the lock ends a cron run whose COMMIT failed. The log is forgotten, so it is never replayed: the row written
// after the send (the record of the send) stays.
async function endedAfterSend() {
	const s = owedSite();
	await s.start('cron-1');
	s.u.cronLeg(s.storage);
	s.write("INSERT INTO t (id, v) VALUES (2, 'job')");
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	s.u.commitPoint(s.db, 'mail');
	s.write("INSERT INTO t (id, v) VALUES (3, 'sent')");
	s.rows = () => [...s.db.exec('SELECT v FROM t WHERE id > 1 ORDER BY id').raw()].map((r) => r[0]);
	s.commit = () => assert.equal(s.u.txnOp(s.db, s.storage, { op: 'commit' }).ok, false);
	s.end = () => s.u.rollbackFrame(s.db, s.storage, { ended: true });
	return s;
}
const nextRuns = {
	'a request': (s) => s.start('B'),
	'an operator command': (s) => s.u.clearForgotten(s.db, s.storage),
};
const outages = {
	'two failures': (s) => {
		s.ctl.failOn = LOG_CLEAR;
		s.commit();
		s.ctl.failOn = /INSERT INTO _wp_frame \(|_wp_plugin_hold/;
		assert.throws(s.end, /storage/);
	},
	'one outage': (s) => {
		s.ctl.failOn = /./;
		s.commit();
		assert.throws(s.end, /storage/);
	},
};

test('#5070 an ended run with a forgotten transaction whose close fails keeps the rows of the send', async () => {
	for (const [outage, fail] of Object.entries(outages)) {
		for (const [name, next] of Object.entries(nextRuns)) {
			const s = await endedAfterSend();
			await s.quiet(() => fail(s));
			s.ctl.failOn = null;
			await next(s);
			assert.equal(s.u.blocked(), false, `${outage}, ${name}`);
			await s.reset();
			assert.deepEqual(s.rows(), ['job', 'sent'], `${outage}, ${name}`);
		}
	}
});

test('#5070 an ended run with a forgotten transaction and a good close is not replayed after a reset', async () => {
	const s = await endedAfterSend();
	s.ctl.failOn = LOG_CLEAR;
	await s.quiet(s.commit);
	s.ctl.failOn = null;
	s.end();
	await s.reset();
	assert.deepEqual(s.rows(), ['job', 'sent']);
});

// #5086: a second send follows a send that got no answer. No answer to it says that nothing was saved, or asks for
// another try, unless the record of the id proved that the first send saved nothing.
async function sends(first, second, envExtra = {}) {
	let attempts = 0;
	const stub = {
		async fetch(req) {
			if (new URL(req.url).pathname === '/_frame') return Response.json({ frame: null });
			return ++attempts === 1 ? first() : second();
		},
	};
	const env = { DB_IN_DO: 'on', REQUEST_FRAMES: 'on', PHP_RUNTIME: { idFromName: (n) => n, get: () => stub }, ...envExtra };
	const url = new URL('https://site.example/');
	const res = await toPhpObject({ siteOrigin: () => url.origin, memIdOf: async () => ({}) }, new Request(url), env, url);
	return { res, attempts };
}
const noAnswer = () => new Promise(() => {});
const reset = () => { throw new Error('Durable Object\'s isolate exceeded its memory limit and was reset.'); };
const refusals = {
	'a start-by refusal': () => startByResponse(),
	'a queue shed': () => phpShedResponse(),
	'a rollback of its own frame': () => new Response('x', { status: 500, headers: { 'x-write-loss': 'rolled-back' } }),
	'a refusal before PHP': () => new Response('x', { status: 503, headers: { 'retry-after': '5' } }),
};
const assertUnknown = (res, name) => {
	assert.equal(res.status, 500, name);
	assert.equal(res.headers.get('x-write-loss'), 'unknown', name);
	assert.equal(res.headers.get('retry-after'), null, name);
};

test('#5086 after a missed deadline no answer of the second send says that nothing was saved', async () => {
	for (const [name, answer] of Object.entries(refusals)) {
		const { res, attempts } = await sends(noAnswer, answer, { OBJECT_CALL_DEADLINE_S: '0.05' });
		assert.equal(attempts, 2, name);
		assertUnknown(res, name);
	}
});

test('#5086 after a reset with REQUEST_FRAMES=off there is no proof, so the second send says unknown', async () => {
	for (const [name, answer] of Object.entries(refusals)) assertUnknown((await sends(reset, answer, { REQUEST_FRAMES: 'off' })).res, name);
	assertUnknown((await sends(reset, reset, { REQUEST_FRAMES: 'off' })).res, 'two resets');
});

test('#5086 a proof from before the second send keeps its answer, and a first send is answered as before', async () => {
	const proven = await sends(reset, () => startByResponse()); // no row for the id: the dead first send saved nothing
	assert.equal(proven.res.status, 503);
	assert.equal(proven.res.headers.get('x-write-loss'), 'none');
	const only = await sends(() => startByResponse(), noAnswer);
	assert.equal(only.attempts, 1);
	assert.equal(only.res.status, 503);
	assert.equal(only.res.headers.get('x-write-loss'), 'none');
	assert.ok(only.res.headers.get('retry-after'));
	assert.equal((await sends(reset, () => new Response('ok'), { REQUEST_FRAMES: 'off' })).res.status, 200);
});

test('#5086 a request that ran DDL or made a file, with no row write, leaves a record of its id', async () => {
	const s = site();
	await s.start('ddl');
	s.write('CREATE TABLE plugin_table (id INTEGER PRIMARY KEY)');
	assert.equal(s.u.status(s.db, 'ddl').state, 'kept');
	assert.equal(await s.close(), null);
	assert.equal(s.u.status(s.db, 'ddl').state, 'kept');
	await s.start('file');
	assert.equal(s.u.r2Created(s.db, 'uploads/new.jpg'), true);
	assert.equal(frameProvesRollback(s.u.status(s.db, 'file')), false);
	assert.notEqual(s.u.status(s.db, 'file'), null);
});

test('#5086 a DDL after a commit point writes no kept row, so a plugin hold is still put back', async () => {
	const ends = {
		'a reset': async (s) => createUndoLog({ log: () => {}, recover: txnRecover }).recover(s.db, s.storage),
		'a rollback': async (s) => s.u.rollbackFrame(s.db, s.storage),
	};
	const commits = {
		'a CREATE TABLE': (s) => s.write('CREATE TABLE a (id INTEGER PRIMARY KEY)'),
		'the txn ddl op': (s) => assert.equal(s.u.txnOp(s.db, s.storage, { op: 'ddl' }).ok, true),
	};
	for (const [commit, run] of Object.entries(commits)) {
		for (const [name, end] of Object.entries(ends)) {
			const s = pluginSite();
			await s.start('activate');
			setPlugins(s, 'after');
			run(s);
			s.write('CREATE TABLE b (id INTEGER PRIMARY KEY)');
			await end(s);
			assert.equal(plugins(s), 'before', `${commit}, ${name}`);
		}
	}
});

test('#5086 a request that only made a file keeps a row of its id, after a reset and after its end', async () => {
	const s = site();
	await s.start('file');
	assert.equal(s.u.r2Created(s.db, 'uploads/new.jpg'), true);
	const next = createUndoLog({ log: () => {}, recover: txnRecover });
	await next.recover(s.db, s.storage);
	assert.equal(next.status(s.db, 'file').state, 'files-left');
	const t = site();
	await t.start('file');
	assert.equal(t.u.r2Created(t.db, 'uploads/new.jpg'), true);
	assert.equal(await t.close(), null);
	assert.equal(t.u.status(t.db, 'file').state, 'kept');
});

test('#5086 an early DDL row that cannot be written is written by the next DDL', async () => {
	const s = site();
	await s.start('ddl');
	s.ctl.failOn = /INSERT INTO _wp_frame \(/;
	assert.throws(() => s.write('CREATE TABLE a (id INTEGER PRIMARY KEY)'), /storage/);
	s.ctl.failOn = null;
	s.write('CREATE TABLE b (id INTEGER PRIMARY KEY)');
	assert.equal(s.u.status(s.db, 'ddl').state, 'kept');
});

test('#5086 status() says unknown, and does not throw, when the file record cannot be read', async () => {
	const s = site(); // no frame table yet, so the file record is what status() reads next
	s.ctl.failOn = /FROM _wp_frame_r2 WHERE/;
	assert.equal(s.u.status(s.db, 'other').state, 'unknown');
});

test('#5086 after a proof the second send that misses its deadline still says unknown, and keeps its headers', async () => {
	const { res, attempts } = await sends(reset, noAnswer, { OBJECT_CALL_DEADLINE_S: '0.05' });
	assert.equal(attempts, 2);
	assertUnknown(res, 'proven');
	assert.equal(res.headers.get('x-object-deadline'), 'no-answer');
	const purged = await sends(reset, () => new Response('x', { status: 503, headers: { 'x-cache-purge': 'front' } }), { REQUEST_FRAMES: 'off' });
	assert.equal(purged.res.headers.get('x-cache-purge'), 'front');
	const head = await secondSendAnswer(startByResponse(), { count: 2, provenNothingSaved: false, carry: {} }, new Request('https://site.example/', { method: 'HEAD' }), new URL('https://site.example/'), 'c', async () => ({}), {});
	assert.equal(head.body, null);
});

test('#5086 a routing signal passes unchanged, and the next exit of the same request says unknown', async () => {
	const carry = {};
	const url = new URL('https://site.example/');
	const answer = (r, count) => secondSendAnswer(r, { count, provenNothingSaved: false, carry }, new Request(url), url, 'c', async () => ({}), {});
	for (const header of ['x-php-busy', 'x-pf-self-same-isolate']) {
		const signal = new Response('x', { status: 503, headers: { [header]: '1' } });
		assert.equal(await answer(signal, 2), signal, header);
	}
	assert.equal(carry.unproven, true);
	const src = engineSrc();
	assert.ok(src.includes('busyOk, callId, carry });'), 'the loop hands the state to the next choice');
	assert.ok(src.includes('if (carry.unproven) return tagCallId(await secondSendAnswer('), 'and to the local run');
	assertUnknown(await answer(phpShedResponse(), 0), 'the local run');
});

test('#5086 a client that leaves during the second send gets x-write-loss unknown and no write-loss line', async () => {
	const gone = new AbortController();
	const lines = [];
	const log = console.log;
	console.log = (line) => lines.push(String(line));
	let res;
	try {
		let attempts = 0;
		const stub = { async fetch() { if (++attempts === 1) return reset(); gone.abort(); throw new Error('the request was aborted'); } };
		const env = { DB_IN_DO: 'on', REQUEST_FRAMES: 'off', PHP_RUNTIME: { idFromName: (n) => n, get: () => stub } };
		const url = new URL('https://site.example/');
		res = await toPhpObject({ siteOrigin: () => url.origin, memIdOf: async () => ({}) }, new Request(url, { signal: gone.signal }), env, url);
	} finally {
		console.log = log;
	}
	assert.equal(res.status, 499);
	assert.equal(res.headers.get('x-write-loss'), 'unknown');
	assert.equal(lines.filter((l) => l.includes('write-loss","kind')).length, 0);
});

// #5086: an overwrite leaves a mark and no file key. The row is written before the mark goes.
const overwrites = {
	'r2Mark': (s) => s.u.r2Mark(s.db),
	'r2Unrecorded with a failed store': (s) => {
		s.ctl.failOn = /_wp_frame_mark/;
		s.u.r2Unrecorded(s.db);
		s.ctl.failOn = null;
	},
};
const statusAfterRestart = async (s, id) => {
	const next = createUndoLog({ log: () => {}, recover: txnRecover });
	await next.recover(s.db, s.storage);
	return next.status(s.db, id);
};

test('#5086 a request that only overwrote a file keeps a row of its id after its end', async () => {
	for (const [name, overwrite] of Object.entries(overwrites)) {
		const s = site();
		await s.start('R');
		await s.quiet(() => overwrite(s));
		assert.equal(await s.close(), null);
		assert.equal((await statusAfterRestart(s, 'R'))?.state, 'kept', name);
	}
});

test('#5086 a lock-ended run that only overwrote a file keeps a row, and a row it cannot write does not fail it', async () => {
	const s = site();
	await s.start('R');
	s.u.r2Mark(s.db);
	s.u.rollbackFrame(s.db, s.storage, { ended: true });
	assert.equal((await statusAfterRestart(s, 'R'))?.state, 'kept');
	const t = site();
	await t.start('R');
	t.u.r2Mark(t.db);
	t.ctl.failOn = /INSERT INTO _wp_frame \(/;
	await t.quiet(() => t.u.rollbackFrame(t.db, t.storage, { ended: true }));
	t.ctl.failOn = null;
	assert.equal(t.u.stranded(), false);
	assert.equal((await statusAfterRestart(t, 'R'))?.state, 'files-left');
});

test('#5086 an end that cannot write the row of an overwrite keeps the mark', async () => {
	const s = site();
	await s.start('R');
	s.u.r2Mark(s.db);
	s.ctl.failOn = /INSERT INTO _wp_frame \(/;
	assert.equal(await s.quiet(() => s.close()), null);
	s.ctl.failOn = null;
	assert.equal((await statusAfterRestart(s, 'R'))?.state, 'files-left');
});

test('#5086 the owed clear writes the row of an overwrite before it drops the mark', async () => {
	const s = owedSite();
	await s.start('cron-1');
	s.u.cronLeg(s.storage);
	s.u.r2Mark(s.db);
	assert.equal(s.u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	s.u.commitPoint(s.db, 'mail');
	s.write("INSERT INTO t (id, v) VALUES (3, 'sent')");
	s.ctl.failOn = LOG_CLEAR;
	await s.quiet(() => {
		assert.equal(s.u.txnOp(s.db, s.storage, { op: 'commit' }).ok, false);
		assert.throws(() => s.u.end(s.db, s.storage), /storage/); // the clear is owed
	});
	s.ctl.failOn = null;
	s.u.clearForgotten(s.db, s.storage);
	assert.notEqual((await statusAfterRestart(s, 'cron-1')), null);
});

// #5109: an operator command calls no arm() and no end(). clearForgotten() starts it, as the gate does.
const commandSite = async () => {
	const s = owedSite();
	await s.start('page');
	await s.close();
	s.u.clearForgotten(s.db, s.storage);
	s.begin = () => s.u.txnOp(s.db, s.storage, { op: 'begin' });
	s.rows = () => [...s.db.exec('SELECT v FROM t WHERE id > 1 ORDER BY id').raw()].map((r) => r[0]);
	return s;
};
const insert = (s, id, v) => s.write(`INSERT INTO t (id, v) VALUES (${id}, '${v}')`);

test('#5109 the next command rolls back a transaction that a command left open, also after a failed BEGIN', async () => {
	const left = await commandSite();
	assert.equal(left.begin().ok, true);
	insert(left, 2, 'open');
	left.u.clearForgotten(left.db, left.storage);
	assert.equal(left.u.phpTxnOpen(), false);
	assert.deepEqual(left.rows(), []);
	const failed = await commandSite();
	failed.ctl.failOn = /UPDATE _wp_undo_state SET active/;
	await failed.quiet(() => assert.equal(failed.begin().ok, false));
	failed.ctl.failOn = null;
	failed.u.clearForgotten(failed.db, failed.storage);
	assert.equal(failed.u.phpTxnOpen(), false);
});

test('#5109 after a failed COMMIT a command takes no later write, and a page request does', async () => {
	const s = await commandSite();
	assert.equal(s.begin().ok, true);
	insert(s, 2, 'in the transaction');
	s.ctl.failOn = LOG_CLEAR;
	await s.quiet(() => assert.equal(s.u.txnOp(s.db, s.storage, { op: 'commit' }).ok, false));
	s.ctl.failOn = null;
	assert.equal(s.u.phpTxnOpen(), true);
	assert.throws(() => insert(s, 3, 'late'), /did not close/);
	await s.start('next');
	insert(s, 4, 'page');
	assert.deepEqual(s.rows(), ['page']);
});

// #5043: a held plugin list that cannot be put back. node:sqlite gives a trigger's bare words; workerd adds the code, so
// the same is added here (the texts are measured, on the issue).
function heldSite() {
	const s = pluginSite();
	s.db.exec("INSERT INTO wp_options VALUES ('active_sitewide_plugins', 'site before', 'yes')");
	const bare = s.db.exec;
	s.db.exec = (...a) => {
		try {
			return bare(...a);
		} catch (e) {
			if ((e.errcode & 0xff) === 19) throw new Error(`${e.message}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`);
			if (e.errcode === 1) throw new Error(`${e.message}: SQLITE_ERROR`);
			throw e;
		}
	};
	return s;
}
const option = (s, name) => s.db.exec('SELECT option_value AS v FROM wp_options WHERE option_name = ?', name).one().v;
const holds = (s) => [...s.db.exec('SELECT req, option_key, existed, option_value FROM _wp_plugin_hold ORDER BY option_key').raw()].map(String);
const newLog = (lines = []) => createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: (l) => lines.push(l.m), frames: true });
// Request A sets both plugin lists and a send closes its frame: only the holds can put them back.
async function bothHeld() {
	const s = heldSite();
	await s.start('A');
	setPlugins(s, 'new');
	s.write("UPDATE wp_options SET option_value = 'site new' WHERE option_name = 'active_sitewide_plugins'");
	s.u.commitPoint(s.db, 'http', s.storage);
	return s;
}
const trigger = (s, body) => s.db.exec(`CREATE TRIGGER refuse BEFORE UPDATE ON wp_options WHEN new.option_name = 'active_plugins' BEGIN ${body}; END`);

test('#5043 a restore that failed once does not put an old plugin list over a newer one after a restart', async () => {
	const s = await bothHeld();
	s.ctl.failOn = /^UPDATE \W*wp_options\W* SET option_value/;
	assert.throws(() => s.u.rollbackFrame(s.db, s.storage, { ended: true }));
	s.ctl.failOn = null;
	await s.start('B');
	setPlugins(s, 'B list');
	await s.close();
	newLog().recover(s.db, s.storage);
	assert.equal(plugins(s), 'B list');
});

const lasting = {
	'a trigger aborts it': (s) => trigger(s, "SELECT RAISE(ABORT,'no')"),
	'the trigger words name a platform failure': (s) => trigger(s, "SELECT RAISE(ABORT,'database is locked')"),
	'a trigger writes a table that is gone': (s) => { s.db.exec('CREATE TABLE side (x)'); trigger(s, 'INSERT INTO side VALUES (1)'); s.db.exec('DROP TABLE side'); },
};
for (const [name, breakIt] of Object.entries(lasting)) {
	for (const [path, run] of [['a recovery', (s, lines) => newLog(lines).recover(s.db, s.storage)], ['a rollback', (s) => s.u.rollbackFrame(s.db, s.storage)], ['the end of the run by the lock', (s) => s.u.rollbackFrame(s.db, s.storage, { ended: true })]]) {
		test(`#5043 ${path} drops the one plugin list that SQL refuses when ${name}, and proves no rollback`, async () => {
			const s = await bothHeld();
			breakIt(s);
			const lines = [];
			run(s, lines);
			// A trigger with a gone target refuses every UPDATE of the table; the others refuse the one option only.
			assert.deepEqual([option(s, 'active_plugins'), option(s, 'active_sitewide_plugins'), holds(s)], ['new', name.endsWith('is gone') ? 'site new' : 'site before', []]);
			const row = newLog().status(s.db, 'A');
			assert.equal(row.state, 'kept');
			assert.equal(frameProvesRollback(row), false);
			if (path === 'a recovery') assert.ok(lines.includes('plugin-hold-refused'), 'not logged as a table that is gone');
		});
	}
}
test('#5043 an open frame whose plugin list SQL refuses is rolled back, and its row proves nothing', async () => {
	const s = heldSite();
	await s.start('A');
	setPlugins(s, 'new');
	s.write("UPDATE t SET v = 'after' WHERE id = 1");
	// The undo of the rows puts 'before' back first; the hold then writes the same value, and only that is refused.
	trigger(s, "SELECT RAISE(ABORT,'no') WHERE old.option_value = 'before'");
	const lines = [];
	newLog(lines).recover(s.db, s.storage);
	assert.ok(lines.includes('plugin-hold-refused'));
	assert.equal(s.value(), 'v7200');
	assert.equal(newLog().status(s.db, 'A').state, 'kept');
});

for (const text of ['database or disk is full: SQLITE_FULL', 'Internal error in Durable Object storage caused object to be reset', 'database disk image is malformed: SQLITE_CORRUPT', 'file is not a database: SQLITE_NOTADB', 'something nobody has named']) {
	test(`#5043 a recovery stays closed on "${text}", and puts the list back once it works`, async () => {
		const s = await bothHeld();
		const exec = s.db.exec;
		s.db.exec = (sql, ...a) => { if (/^UPDATE \W*wp_options\W* SET option_value/.test(sql)) throw new Error(text); return exec(sql, ...a); };
		const next = newLog();
		assert.throws(() => next.recover(s.db, s.storage), { message: text });
		assert.equal(next.stranded(), true);
		assert.equal(holds(s).length, 2);
		s.db.exec = exec;
		next.recover(s.db, s.storage);
		assert.deepEqual([plugins(s), option(s, 'active_sitewide_plugins'), next.stranded()], ['before', 'site before', false]);
	});
}

test('#5043 RAISE(ROLLBACK) keeps the site closed with every hold, and a recovery after the trigger goes puts all back', async () => {
	const s = await bothHeld();
	// The second held option, so that one restore is already made when the transaction goes.
	s.db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON wp_options WHEN new.option_name = 'active_sitewide_plugins' BEGIN SELECT RAISE(ROLLBACK,'no'); END");
	const state = () => [holds(s), [...s.db.exec('SELECT * FROM _wp_undo').raw()], [...s.db.exec('SELECT * FROM _wp_frame').raw()].map(String), plugins(s), option(s, 'active_sitewide_plugins')];
	const before = state();
	const next = newLog();
	assert.throws(() => next.recover(s.db, s.storage));
	assert.equal(next.stranded(), true);
	assert.deepEqual(state(), before);
	s.db.exec('DROP TRIGGER refuse');
	newLog().recover(s.db, s.storage);
	assert.deepEqual([plugins(s), option(s, 'active_sitewide_plugins'), holds(s)], ['before', 'site before', []]);
});

test('#5043 a full database: the mark keeps the size of the held row, so a list of the same length goes back', async () => {
	const s = heldSite();
	const names = Array.from({ length: 90 }, (_, i) => `a-plugin-with-a-long-name-${String(i).padStart(3, "0")}/a-plugin-with-a-long-name-main.php`);
	const [before, after] = [names.join(';'), [...names].reverse().join(';')];
	assert.ok(before.length > 4096 && before.length === after.length, 'over one page, same length');
	s.db.exec("UPDATE wp_options SET option_value = ? WHERE option_name = 'active_plugins'", before);
	await s.start('A');
	setPlugins(s, after);
	s.u.commitPoint(s.db, 'http', s.storage);
	s.db.exec('CREATE TABLE filler (v BLOB)');
	s.db.exec(`PRAGMA max_page_count = ${s.db.exec('PRAGMA page_count').one().page_count}`).raw();
	for (const size of [4000, 400, 40, 1]) assert.throws(() => { for (;;) s.db.exec('INSERT INTO filler VALUES (zeroblob(?))', size); }, /full/);
	const next = newLog();
	next.recover(s.db, s.storage);
	assert.equal(next.stranded(), false);
	assert.equal(plugins(s), before);
});

test('#5043 an option that did not exist is removed by the second recovery after a storage failure', async () => {
	const s = pluginSite();
	await s.start('A');
	s.write("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('active_sitewide_plugins', 'site new', 'yes')");
	s.u.commitPoint(s.db, 'http', s.storage);
	s.ctl.failOn = /^DELETE FROM \W*wp_options/;
	const next = newLog();
	assert.throws(() => next.recover(s.db, s.storage), /storage caused object to be reset/);
	assert.deepEqual(holds(s), ['A,active_sitewide_plugins,0,']);
	s.ctl.failOn = null;
	next.recover(s.db, s.storage);
	assert.deepEqual([[...s.db.exec("SELECT 1 FROM wp_options WHERE option_name = 'active_sitewide_plugins'").raw()], holds(s)], [[], []]);
});

test('#5043 no transactionSync: no mark is written in the held rows, since nothing would take it back', async () => {
	const s = await bothHeld();
	const exec = s.db.exec;
	const seen = [];
	s.db.exec = (sql, ...a) => { seen.push(sql); return exec(sql, ...a); };
	newLog().recover(s.db, {});
	assert.deepEqual(seen.filter((q) => /UPDATE _wp_plugin_hold/.test(q)), []);
	assert.deepEqual([plugins(s), option(s, 'active_sitewide_plugins')], ['before', 'site before']);
});

// The words of SQLite for a missing name, when the name holds a word of the platform's list ("timeout", "epipe").
const named = {
	'a table named ..._timeout is gone': 'wp_login_timeout',
	'a table named ...salepipeline is gone': 'wp_salepipeline',
};
for (const [name, table] of Object.entries(named)) {
	test(`#5043 a recovery drops the plugin list when ${name}, and the site opens`, async () => {
		const s = await bothHeld();
		s.db.exec(`CREATE TABLE ${table} (x)`);
		trigger(s, `INSERT INTO ${table} VALUES (1)`);
		s.db.exec(`DROP TABLE ${table}`);
		const lines = [];
		const next = newLog(lines);
		next.recover(s.db, s.storage);
		assert.equal(next.stranded(), false);
		assert.ok(lines.includes('plugin-hold-refused'));
	});
}
for (const [path, leftActive] of [['with no open log', false], ['with an open log', true]]) {
	test(`#5043 a frame label that cannot be written does not close the site, ${path}`, async () => {
		const s = await bothHeld();
		if (leftActive) { await s.start('B'); s.write("UPDATE t SET v = 'b' WHERE id = 1"); }
		s.db.exec("INSERT INTO _wp_frame (req, state, points, kinds, undone, t) VALUES ('dead', 'open', 0, '', 0, 1)");
		s.db.exec("CREATE TRIGGER refuse_label BEFORE UPDATE ON _wp_frame WHEN new.state = 'ended-at-reset' BEGIN SELECT RAISE(ROLLBACK,'no label'); END");
		const lines = [];
		const next = newLog(lines);
		next.recover(s.db, s.storage);
		assert.equal(next.stranded(), false);
		assert.ok(lines.includes('frame-relabel-failed'));
	});
}
test('#5043 a missing name with a line break is still a lasting refusal', () => {
	for (const text of ['no such table: main.wp_a\nlogin timeout: SQLITE_ERROR', 'table wp_a\nb has no column named lock_timeout: SQLITE_ERROR']) {
		assert.equal(lastingRefusal(text), true, text);
	}
});
test('#5043 SQLite\'s own words for a missing name decide before the platform words', () => {
	for (const text of ['no such table: main.wp_login_timeout: SQLITE_ERROR', 'no such table: main.wp_salepipeline: SQLITE_ERROR', 'no such column: wp_login_timeout: SQLITE_ERROR', 'table wp_options has no column named lock_timeout: SQLITE_ERROR']) {
		assert.equal(lastingRefusal(text), true, text);
	}
	for (const text of ['database or disk is full: SQLITE_FULL', 'database is locked: SQLITE_BUSY', 'Network connection lost.', 'no such table: x: SQLITE_ERROR; storage operation timeout']) {
		assert.equal(lastingRefusal(text), false, text);
	}
});

test('#5043 a RAISE(ROLLBACK) on the frame table keeps every hold: the restore does not run after its transaction is gone', async () => {
	const s = await bothHeld();
	// A refused list is dropped, so the frame row is written inside the recovery's transaction, and that write ends it.
	trigger(s, "SELECT RAISE(ABORT,'no')");
	s.db.exec("CREATE TRIGGER refuse_frame BEFORE UPDATE ON _wp_frame BEGIN SELECT RAISE(ROLLBACK,'no'); END");
	const state = () => [holds(s), [...s.db.exec('SELECT * FROM _wp_frame').raw()].map(String), plugins(s), option(s, 'active_sitewide_plugins')];
	const before = state();
	const next = newLog();
	assert.throws(() => next.recover(s.db, s.storage));
	assert.equal(next.stranded(), true);
	assert.deepEqual(state(), before);
});

test('#5043 a request that ends well writes no mark in the held rows', async () => {
	const s = heldSite();
	const exec = s.db.exec;
	const seen = [];
	s.db.exec = (sql, ...a) => { seen.push(sql); return exec(sql, ...a); };
	await s.start('A');
	setPlugins(s, 'new');
	await s.close();
	assert.deepEqual(seen.filter((q) => /UPDATE _wp_plugin_hold/.test(q)), []);
	assert.equal(plugins(s), 'new');
});

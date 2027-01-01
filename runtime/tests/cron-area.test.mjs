// The cron leg, run as code (#1997, #1320). runtime/index.js cannot be imported under node (it loads php-wasm); the code now lives in
// runtime/index/cron.mjs, which node can import. This calls every export with a fake context (the x that index.js builds as cronCtx)
// and a fake php, and pins the CRON_TEST_FATAL hook (ernst's note): the old `typeof ENV !== 'undefined'` guard read the hook as OFF when
// the name was out of scope, silently. In the module the hook reads x.getEnv(); these tests go red if it turns off, or if it cannot read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineSrc } from './engine-src.mjs';
import { createLfs } from '../index/lazy-fs.mjs';
import { createPacks } from '../index/packs.mjs';
import { runRuntimeAlarm } from '../index/alarm-driver.mjs';
import { CRON_RUN_KEY } from '../cron-health.mjs';
import { createCronState, runCron, cronFrame, pruneDedupe, CRON_SKIP_KEY, CRON_CLEAN_KEY, CRON_LAST_KEY, CRON_VERSION_PENDING_KEY, CRON_VERSION_ABORT_KEY, CRON_ALARM_BUILD_KEY, CRON_BACKLOG_KEY, CRON_BACKLOG_STREAK_KEY } from '../index/cron.mjs';

const quiet = async (fn) => { const l = console.log, e = console.error; const lines = []; console.log = console.error = (...a) => lines.push(a.join(' ')); try { return [await fn(), lines]; } finally { console.log = l; console.error = e; } };
const PRIVATE = 'priv';
function fakePhp(captured, text = '{"ran":[]}') {
	return { [PRIVATE]: { HEAPU8: { length: 100 * 1048576 }, FS: { unlink: (p) => { captured.unlinked = p; } } }, run: async ({ code }) => { captured.code = code; captured.during(); return { text }; } };
}
function ctx(over = {}) {
	const calls = [];
	const lfs = createLfs(() => ({})), packs = createPacks();
	lfs.inflated.set(() => calls.push('evictLazy'), 10); lfs.inflatedBytes = 10;
	packs.remotePacks = { endRequest: () => calls.push('remote') }; packs.sitePacks = { endRequest: () => calls.push('site') }; packs.fetchBudget = { reset: () => calls.push('budget') };
	packs.bootPackPaths = ['/boot/a.php'];
	const state = { env: { CRON_TEST_FATAL: undefined }, epoch: 0, seq: 0, tickMail: 'unset' };
	const x = {
		cron: createCronState(), oc: { objectCache: new Map(), objectCacheBytes: 0, objectCacheCap: 1, ocReq: null, ocCtx: null, ocL2W: null, ocvMissLogged: false },
		fault: { endFailOn: false }, stats: { failures: [] }, lfs, packs, OPCACHE_BOOT: null, WRITE_LOSS_EVENT: 'write-loss', ENGINE_RECYCLE_MIB: 100, PRIVATE,
		getEnv: () => state.env, runEpoch: () => state.epoch, failureSeq: () => state.seq,
		withPhp: async (fn, o) => { calls.push(['withPhp', o]); return fn(); }, dropRuntime: () => calls.push('dropRuntime'),
		deleteFrameR2: async () => {},
		undo: () => ({ recover: () => { calls.push('recover'); return null; }, stranded: () => false, arm: (sql, id) => calls.push(['arm', sql, /^cron-\d+-[a-z0-9]+$/.test(id)]), cronLeg: () => {}, end: () => calls.push('end'), rollbackFrame: () => ({ undone: 1, req: 'r' }), status: () => ({ state: 'rolled-back', points: 0 }) }),
		setTickMail: (m) => { state.tickMail = m; calls.push(['tickMail', m === null ? 'null' : 'set']); },
		...over,
	};
	return { x, calls, state };
}

test('the eight keys keep their names, and the state starts with no gate', () => {
	assert.deepEqual([CRON_SKIP_KEY, CRON_CLEAN_KEY, CRON_LAST_KEY, CRON_VERSION_PENDING_KEY, CRON_VERSION_ABORT_KEY, CRON_ALARM_BUILD_KEY, CRON_BACKLOG_KEY, CRON_BACKLOG_STREAK_KEY],
		['cron-skip', 'cron-cleaned-at', 'cron-last-start', 'cron-version-pending', 'cron-version-abort', 'cron-alarm-build', 'cron-backlog', 'cron-backlog-streak']);
	assert.deepEqual(createCronState(), { cronMoreGate: null });
});

test('pruneDedupe: deletes only the expired markers, at most limit; an error is logged and answers 0', async () => {
	const now = 1000000, ttl = 1000; let deleted = null, opts = null;
	const storage = { list: async (o) => { opts = o; return new Map([['dd:a', now - 5000], ['dd:b', now - 10], ['dd:c', 'junk']]); }, delete: async (k) => { deleted = k; } };
	assert.equal(await pruneDedupe(storage, now, ttl, 7), 2);
	assert.deepEqual(deleted, ['dd:a', 'dd:c']);
	assert.equal(opts.limit, 7);
	const [n, lines] = await quiet(() => pruneDedupe({ list: async () => { throw new Error('boom'); }, delete: async () => {} }, now, ttl));
	assert.equal(n, 0);
	assert.ok(lines[0].includes('"prune":"failed"') && lines[0].includes('boom'));
});

test('cronFrame: no frame, or no real txn, just runs fn', async () => {
	const { x, calls } = ctx();
	assert.equal(await cronFrame(null, async () => 'a', x), 'a');
	assert.equal(await cronFrame({ realTxn: false }, async () => 'b', x), 'b');
	assert.deepEqual(calls, []);
});

test('cronFrame: arms, runs, ends the frame in finally; a lock epoch that moved touches nothing of the next run', async () => {
	const { x, calls, state } = ctx();
	const frame = { realTxn: true, env: {}, sql: 'SQL', storage: 'ST' };
	assert.deepEqual(await cronFrame(frame, async () => ({ ok: 1 }), x), { ok: 1 });
	assert.deepEqual(calls.map((c) => (Array.isArray(c) ? c[0] : c)), ['recover', 'arm', 'end']);
	assert.equal(calls[1][2], true, 'armed with a cron-<ms>-<rand> id');
	calls.length = 0;
	const out = await cronFrame(frame, async () => { state.epoch++; return { ok: 1 }; }, x);
	assert.deepEqual(out, { ended: true, cleaned: false });
	assert.ok(!calls.includes('end'), 'the next run frame is not ended');
});

test('cronFrame: a platform failure inside the leg rolls it back, drops the runtime and says so; the epoch accessor is read live', async () => {
	const { x, calls, state } = ctx();
	const frame = { realTxn: true, env: {}, sql: 'SQL', storage: 'ST' };
	const [out, lines] = await quiet(() => cronFrame(frame, async () => { state.seq = 5; x.stats.failures.push({ seq: 5, error: 'ECONNRESET', src: 'mysql' }); return { cleaned: true }; }, x));
	assert.equal(out.cleaned, false);
	assert.equal(out.lostWrites, 1);
	assert.equal(out.rolledBack, true);
	assert.ok(calls.includes('dropRuntime'));
	assert.ok(lines.some((l) => l.includes('"@event":"write-loss"') && l.includes('"kind":"cron"')));
	// a failure from BEFORE the leg (seq <= seq0) is not the leg's
	x.stats.failures = [{ seq: 5, error: 'ECONNRESET', src: 'mysql' }]; state.seq = 5; calls.length = 0;
	const out2 = await cronFrame(frame, async () => ({ cleaned: true }), x);
	assert.equal(out2.cleaned, true);
	assert.ok(!calls.includes('dropRuntime'));
});

test('cronFrame: a leg with a lost write forgets what it cached before the undo starts (#5194)', async () => {
	const { x, state } = ctx();
	const base = x.undo();
	const seen = [];
	x.undo = () => ({ ...base, rollbackFrame: () => { seen.push(x.oc.ocReq.poisoned); return { undone: 1, req: 'r' }; } });
	x.oc.ocReq = { writes: new Set(), poisoned: false };
	const frame = { realTxn: true, env: {}, sql: 'SQL', storage: 'ST' };
	await quiet(() => cronFrame(frame, async () => { state.seq = 5; x.stats.failures.push({ seq: 5, error: 'ECONNRESET', src: 'mysql' }); return { cleaned: true }; }, x));
	assert.deepEqual(seen, [true]);
});

async function leg(over = {}, envOver = {}, phpText) {
	const { x, calls, state } = ctx(over);
	Object.assign(state.env, envOver);
	const cap = { during: () => { cap.tick = state.tickMail; cap.gate = x.cron.cronMoreGate; } };
	const php = fakePhp(cap, phpText);
	const out = await runCron(async () => ({ php }), false, { mail: true }, { held: true }, x);
	return { out, calls, cap, x, state };
}

test('runCron: the tick mail and the gate are live only during the PHP run, and everything is released after', async () => {
	const { out, calls, cap, x } = await leg();
	assert.deepEqual(cap.tick, { mail: true });
	assert.equal(typeof cap.gate, 'function');
	assert.equal(cap.gate(), null, 'the first call is n=1 inside budget');
	assert.equal(x.cron.cronMoreGate, null);
	const names = calls.map((c) => (Array.isArray(c) ? c.join(':') : c));
	for (const n of ['tickMail:null', 'evictLazy', 'remote', 'site', 'budget']) assert.ok(names.includes(n), n);
	assert.equal(cap.unlinked, '/boot/a.php', 'the boot pack files are dropped');
	assert.equal(x.packs.bootPackPaths, null);
	assert.equal(x.lfs.inflatedBytes, 0, 'the lazy copies are evicted');
	assert.deepEqual(calls[0], ['withPhp', { held: true }], 'the lock is taken by x.withPhp with held forwarded');
	assert.equal(out.wasmMib, 100);
	assert.equal(typeof out.legMs, 'number');
	assert.deepEqual(out.ran, []);
});

test('runCron: a PHP run that throws still clears the tick mail and the gate', async () => {
	const { x, calls, state } = ctx();
	const php = { [PRIVATE]: { HEAPU8: { length: 1048576 }, FS: { unlink: () => {} } }, run: async () => { throw new Error('php died'); } };
	await assert.rejects(() => runCron(async () => ({ php }), false, { m: 1 }, {}, x), /php died/);
	assert.equal(state.tickMail, null);
	assert.equal(x.cron.cronMoreGate, null);
	assert.ok(calls.includes('evictLazy'));
});

test('runCron: an unparseable PHP answer is reported, not thrown', async () => {
	const { out } = await leg({}, {}, 'not json at all');
	assert.ok(typeof out.parse === 'string');
});

test('CRON_TEST_FATAL (ernst): ON in the env renders the fatal into the PHP; OFF or unset renders the comment; read live per leg', async () => {
	const on = await leg({}, { CRON_TEST_FATAL: '1' });
	assert.ok(on.cap.code.includes("$skyphusion_cron_mark( 'wp', 'skyphusion_test_fatal' ); skyphusion_undefined_function_471();"), 'the hook is ON');
	const off = await leg();
	assert.ok(!off.cap.code.includes('skyphusion_undefined_function_471();'));
	assert.ok(off.cap.code.includes('// CRON_TEST_FATAL (#471): a local test seam, off'));
	const no1 = await leg({}, { CRON_TEST_FATAL: '0' });
	assert.ok(!no1.cap.code.includes('skyphusion_undefined_function_471();'));
	// live: the same x, the env swapped between two legs
	const { x, state } = ctx(); const caps = [];
	for (const v of ['1', undefined]) { state.env = { CRON_TEST_FATAL: v }; const cap = { during: () => {} }; await runCron(async () => ({ php: fakePhp(cap) }), false, null, {}, x); caps.push(cap.code.includes('skyphusion_undefined_function_471();')); }
	assert.deepEqual(caps, [true, false]);
});

test('CRON_TEST_FATAL: a context with no getEnv throws, it never reads as silently off', async () => {
	const { x } = ctx({ getEnv: undefined });
	await assert.rejects(() => runCron(async () => ({ php: fakePhp({ during: () => {} }) }), false, null, {}, x), TypeError);
});

test('index.js: the call sites pass cronCtx, the gate is cron.cronMoreGate, no bare cronMoreGate or tickMail binding is left', () => {
	const src = engineSrc();
	assert.equal((src.match(/^const cron = createCronState\(\);/gm) || []).length, 1);
	assert.ok(src.includes('cleanDue, mail, { frame: { env: this.env, sql, storage: this.ctx.storage, realTxn, ctx: this.ctx } }, x);'), 'the alarm leg (ctx: the pack store handle, bound inside the lock, pagefeather#3221)');
	assert.ok(src.includes('const x = !takeTurn ? cronCtx : { ...cronCtx, withPhp:'), 'its context is cronCtx, with only the lock replaced for a leg that waits (#5250)');
	assert.ok(src.includes('false, mail, { held: true }, cronCtx);'), '/_runcron');
	assert.ok(src.includes("const why = cron.cronMoreGate ? cron.cronMoreGate() : 'stop'"), 'the PHP cronMore op reads the one gate');
	assert.ok(/getEnv: \(\) => ENV,/.test(src), 'the env accessor reads the live ENV');
	assert.ok(/setTickMail: \(m\) => \{ mailState\.tickMail = m; \}/.test(src), 'the tick mail is the email state field');
	assert.ok(/cron, oc, fault, stats, lfs, packs,/.test(src), 'lfs and packs are the state objects of the earlier moves');
	const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n').replace(/cron\.cronMoreGate/g, '').replace('({ cronMoreGate: null })', '');
	assert.ok(!/(?<![\w$.])cronMoreGate(?![\w$])/.test(code.replace(/\/\/.*$/gm, '')), 'no bare cronMoreGate');
});

test('pagefeather#3221 (REVIEW-3255-ERNST F2): the cron leg binds the alarm object\'s pack storage INSIDE the PHP lock, not before it', async () => {
	const { x } = ctx();
	const storage = { kv: {}, transactionSync: () => {} };
	let atLock = 'unset', atBoot = 'unset';
	x.withPhp = async (fn) => { atLock = x.packs.storage; return fn(); };
	const php = fakePhp({ during: () => {} });
	await runCron(async () => { atBoot = x.packs.storage; return { php }; }, false, null, { frame: { realTxn: false, ctx: { storage, id: { name: 'php-0' } } } }, x);
	assert.equal(atLock, null, 'not set when the lock is taken');
	assert.equal(atBoot, storage, 'set before the leg boots or reuses the runtime');
	assert.equal(x.packs.storageOf, 'php-0');
});

test('runCron: the leg starts its own object-cache request state, not the one the last request left (#4026)', async () => {
	let begun = 0;
	const oc = { ocReq: { writes: new Set(['posts\0old']), poisoned: true }, ocL2W: { beginRequest: () => { begun++; } } };
	await leg({ oc });
	assert.equal(oc.ocReq.poisoned, false, 'a poisoned request would stop every store write of the leg');
	assert.equal(oc.ocReq.writes.size, 0);
	assert.equal(begun, 1, 'the PUT cap starts again');
});

test('cronFrame: a failed close leaves cleanup due and holds queued mail for the retry (#4157)', async () => {
	const pendingEmails = [{ subject: 'previous' }];
	const { x, calls } = ctx({ pendingMail: () => pendingEmails });
	const log = x.undo();
	x.undo = () => ({ ...log, end() { throw new Error('close failed'); }, closeFailed() { calls.push('recover-next'); } });
	const frame = { realTxn: true, env: {}, sql: 'SQL', storage: 'ST' };
	const [out, lines] = await quiet(() => cronFrame(frame, async () => {
		pendingEmails.push({ subject: 'order' });
		return { cleaned: true, ran: ['order_mail'] };
	}, x));
	assert.equal(out.lostWrites, 1);
	assert.equal(out.cleaned, false);
	assert.equal(out.rolledBack, false);
	assert.ok(calls.includes('recover-next') && calls.includes('dropRuntime'));
	assert.deepEqual(pendingEmails, [{ subject: 'previous' }]);
	const events = lines.map(line => JSON.parse(line));
	assert.ok(events.some(e => e['@event'] === 'write-loss' && e.kind === 'cron' && e.phase === 'frame-close'));
	assert.ok(events.some(e => e['@event'] === 'email-held' && e.subject === 'order' && e.why === 'frame-close'));
});

test('cron reports keep the larger frame or mail loss without counting a reset twice (#4265)', async () => {
	const { cronLostWrites } = await import('../index/cron.mjs');
	const mail = n => ({ lostWritesSeen: () => n });
	assert.equal(cronLostWrites({ lostWrites: 1 }, mail(0)), 1);
	assert.equal(cronLostWrites({ lostWrites: 1 }, mail(2)), 2);
	assert.equal(cronLostWrites({}, mail(0)), 0);
});

test('#4960 runCron: a run the lock ends during the boot starts no PHP and answers ended', async () => {
	const { x, state } = ctx();
	let runs = 0;
	const php = fakePhp({ during: () => { runs++; } });
	const end = async () => { state.epoch++; return { php }; };
	const [out] = await quiet(() => runCron(end, false, null, { held: true }, x));
	assert.deepEqual(out, { ended: true, cleaned: false });
	assert.equal(runs, 0);
});

// The lock ends the leg's run at `at`, and the next run owns the runtime, the tick mail, the gate and the pending mail from then on.
const nextMail = { subject: 'of the next run' };
async function endedAlarm(t, { at, frame, importing = false }) {
	const { x, calls, state } = ctx();
	const values = new Map(), logs = [], mailState = { pendingEmails: [] }, rt = {};
	let drops = 0, sent = 0, runs = 0, marked = false;
	const queries = [];
	// A database with no import mark, as importMarked reads it; `importing` makes the next run an import part that sets the mark.
	const sql = { exec: (query) => { queries.push(query); return { raw: () => (marked ? [['_wp_undo_import']] : []) }; } };
	const end = () => {
		state.epoch++;
		marked = importing;
		rt.bootPromise = 'next run';
		state.tickMail = 'next run';
		x.cron.cronMoreGate = 'next run';
		mailState.pendingEmails = [nextMail];
	};
	const php = {
		[PRIVATE]: { HEAPU8: { length: 1048576 }, FS: { unlink() {} } },
		run: async () => {
			runs++;
			// #4997: the run loses a write, and the lock ends it later, while its files are deleted.
			if (at === 'the file delete') { x.stats.failures.push({ seq: 1, sql: 'UPDATE t', error: 'database or disk is full: SQLITE_FULL', src: 'storage' }); return { text: '{"ran":[]}' }; }
			end(); if (at === 'php.run throws') throw new Error('php died late'); return { text: '{"ran":[]}' };
		},
	};
	if (at === 'the file delete') {
		const base = x.undo();
		x.undo = () => ({ ...base, rollbackFrame: () => ({ undone: 1, req: 'r', r2: ['uploads/a.jpg'] }) });
		x.deleteFrameR2 = async () => { end(); return true; };
	}
	const env = { SITE_ORIGIN: 'https://site.example', A_CRON: 'on', DB_IN_DO: frame ? 'on' : 'off', EMAIL: { send: async () => { sent++; } } };
	const storage = {
		sql, get: async (k) => values.get(k), put: async (k, v) => values.set(k, v), delete: async (k) => values.delete(k),
		list: async () => new Map(), getAlarm: async () => Date.now() + 30_000, setAlarm: async () => {},
	};
	const workerState = {
		phpPending: 0, lastSpikeEndAt: 0, SPIKE_CRON_GRACE_MS: 0, dbState: {}, stats: {}, lfs: x.lfs, packs: x.packs, rt, oc: x.oc,
		PURGE_STATE_KEY: 'purges', sqlMeter: { reset() {} }, mailState, cronCtx: x, undo: x.undo, deleteFrameR2: x.deleteFrameR2,
		withPhp: (fn) => fn(), dropRuntime: () => { drops++; rt.bootPromise = null; },
		boot: async () => { await null; if (at === 'boot') end(); return { php }; },
	};
	t.mock.method(console, 'log', (line) => logs.push(String(line)));
	await runRuntimeAlarm.call({ env, ctx: { storage }, cronIdle: async () => ({ idle: false }), async sendDuePurge() {} }, workerState);
	return { values, logs, rt, state, x, calls, mailState, drops, sent, runs, queries };
}
for (const at of ['boot', 'php.run returns', 'php.run throws']) {
	for (const frame of [true, false]) {
		test(`#4966 the alarm: a leg the lock ended (${at}, ${frame ? 'with' : 'without'} a frame) is a deferral that touches nothing of the next run`, async (t) => {
			const r = await endedAlarm(t, { at, frame });
			assert.equal(r.values.get('purges').cron.deferred, 'ended');
			assert.equal(r.values.get('purges').cron.error, undefined);
			const rec = r.values.get(CRON_RUN_KEY);
			assert.deepEqual([rec.done, rec.deferred, rec.deaths], [true, 'ended', 0]);
			assert.equal(r.drops + r.calls.filter((c) => c === 'dropRuntime').length, 0, 'no runtime is dropped');
			assert.equal(r.rt.bootPromise, 'next run');
			assert.deepEqual([r.state.tickMail, r.x.cron.cronMoreGate], ['next run', 'next run']);
			assert.deepEqual([r.mailState.pendingEmails, r.sent], [[nextMail], 0], 'the next run drains its own mail');
			assert.equal(r.logs.filter((l) => l.includes('php died late')).length, at === 'php.run throws' ? 1 : 0);
		});
	}
}

test('#4984 #4966 the alarm: a leg the lock ended while the next run opened an import runs no PHP and touches nothing of that run', async (t) => {
	const r = await endedAlarm(t, { at: 'boot', frame: true, importing: true });
	assert.equal(r.runs, 0, 'no PHP run on the half-imported database');
	assert.equal(r.values.get('purges').cron.deferred, 'ended');
	assert.equal(r.values.get('purges').cron.error, undefined);
	assert.equal(r.drops + r.calls.filter((c) => c === 'dropRuntime').length, 0, 'no runtime is dropped');
	assert.equal(r.rt.bootPromise, 'next run');
	assert.deepEqual([r.state.tickMail, r.x.cron.cronMoreGate], ['next run', 'next run']);
	assert.deepEqual([r.mailState.pendingEmails, r.sent], [[nextMail], 0]);
	assert.ok(r.queries.every((q) => /^SELECT /.test(q)), 'the import mark is read, never written');
});

// #5027: the leg commits its own transaction, and a failed COMMIT is a lost write.
async function settledLeg(run, settled = null) {
	const calls = [];
	const { x } = ctx({ takeSettle: () => async (failed) => { calls.push(failed); return settled; } });
	const php = { [PRIVATE]: { HEAPU8: { length: 1048576 }, FS: { unlink: () => {} } }, run };
	const [out, lines] = await quiet(() => runCron(async () => ({ php }), false, null, {}, x).catch((e) => ({ threw: e })));
	return { out, lines, calls };
}
test('#5027 runCron: a normal leg commits; a fatal error, a crash and out of memory roll back; exit(1) commits', async () => {
	const threw = (response) => async () => { throw Object.assign(new Error('php'), { response }); };
	for (const [run, failed] of [
		[async () => ({ text: '{"ran":[]}', exitCode: 0 }), false],
		[threw({ exitCode: 1, errors: '' }), false],
		[threw({ exitCode: 255 }), true],
		[threw({ exitCode: 1, errors: 'Out of memory\n' }), true],
		[async () => { throw new Error('unreachable'); }, true],
	]) assert.deepEqual((await settledLeg(run)).calls, [failed]);
});
test('#5027 runCron: a failed last COMMIT is reported as a lost write, not as a clean leg', async () => {
	const r = await settledLeg(async () => ({ text: '{"ran":[],"cleaned":true}', exitCode: 0 }), { failed: true, unknown: true, error: 'injected', errno: 2013 });
	assert.deepEqual([r.out.cleaned, r.out.lostWrites], [false, 1]);
	assert.ok(r.lines.some((l) => l.includes('write-loss') && l.includes('commit')));
});

test('#4997 the alarm: a leg that lost a write and is ended during the file delete is left unfinished', async (t) => {
	const r = await endedAlarm(t, { at: 'the file delete', frame: true });
	assert.deepEqual([r.values.get('purges').cron.deferred, r.values.get('purges').cron.lostWrites], ['ended', 1]);
	assert.equal(r.values.get(CRON_RUN_KEY).done, false, 'the next run counts it as a death');
	assert.equal(r.drops + r.calls.filter((c) => c === 'dropRuntime').length, 0, 'no runtime is dropped');
	assert.equal(r.rt.bootPromise, 'next run');
	assert.deepEqual([r.mailState.pendingEmails, r.sent], [[nextMail], 0]);
});

test('#4568 #4960 cronFrame: a mail that leaves after the lock ended the leg makes no commit point on the next run', async () => {
	const { x, state } = ctx();
	const commits = [];
	const base = x.undo();
	x.undo = () => ({ ...base, cronLeg() {}, commitPoint: (sql, kind) => commits.push(kind) });
	const mail = {};
	await cronFrame({ realTxn: true, env: {}, sql: 'SQL', storage: 'ST' }, async () => { mail.sending(); state.epoch++; mail.sending(); return {}; }, x, mail);
	assert.deepEqual(commits, ['mail'], 'the send of the live leg only');
});

// No test builds the Worker's own cronCtx, and a merge can lose a key of it: cron.mjs calls each one only when something went wrong.
test('#4568 #5027 index.js gives the cron context noteFailure and takeSettle', () => {
	const literals = [...engineSrc().matchAll(/\nconst cronCtx = \{\n([\s\S]*?)\n\};\n/g)];
	assert.equal(literals.length, 1, 'one cronCtx literal in the engine source');
	const literal = literals[0][1];
	const code = literal.replace(/\/\/[^\n]*/g, '');
	assert.match(code, /\bnoteFailure:\s*\(f\) => noteFailure\(f\)/);
	assert.match(code, /(^|[\s{,])takeSettle\s*,/);
});

test('#4887 cronFrame: a blocked log runs no PHP', async () => {
	const { x } = ctx();
	const base = x.undo();
	x.undo = () => ({ ...base, blocked: () => true });
	let ran = false;
	const [out] = await quiet(() => cronFrame({ realTxn: true, env: {}, sql: 'SQL', storage: 'ST' }, async () => { ran = true; }, x));
	assert.deepEqual([out, ran], [{ deferred: 'frame-stranded' }, false]);
});

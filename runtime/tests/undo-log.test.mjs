// node --test runtime/tests/undo-log.test.mjs (#352, #577, and #60's first CI coverage).
// undo-log.mjs on node:sqlite through an adapter shaped like the Durable Object's ctx.storage.sql
// (exec(sql, ...params) -> a cursor with raw(), one(), toArray(), columnNames, rowsWritten) and
// ctx.storage.transactionSync. A "new isolate" is a NEW createUndoLog on the SAME database: what the
// module keeps in memory is gone, as after an isolate reset; what SQLite stored stays.
import { undoOnceMore } from '../index/db-bridge.mjs';
import { RunEnded } from '../index/pure.mjs';
import { httpOp } from '../index/http-op.mjs';
import { toPhpObject } from '../index/object-transport.mjs';
import { acknowledgedLine, wroteAcknowledged, ROLLED_BACK_MESSAGE, WRITE_LOSS_MESSAGE, frameProvesRollback, statementFailureResponse, wantsJson, writeOutcomeUnknown, writeRefusal, refusedReadResponse, readRefusal } from '../write-loss.mjs';
import { pluginSmtp } from '../plugin-smtp.mjs';
import { progressWhileInFlight } from '../php-lock.mjs';
import { readFailed } from '../index/pure.mjs';
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createUndoLog, mayWrite, isDdl, pluginStatusWrite, displacesRows, actionTables } from '../undo-log.mjs';
import { dumpTo, importInto, resetIfForeignKeysOff, txnRecover, sqlList, sqlStatement } from '../index/db-bridge.mjs';

function objectSql(onExec) {
	const d = new DatabaseSync(':memory:');
	const cursor = (rows, cols, changes) => ({
		columnNames: cols,
		rowsRead: rows.length,
		rowsWritten: changes,
		raw: () => rows[Symbol.iterator](),
		toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))),
		one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])),
	});
	// sqlite_sequence is not in total_changes(). The Durable Object bills that update as a row
	// written, one per insert into an AUTOINCREMENT table (#577). onExec sees both.
	const seqOf = () => {
		try {
			const r = d.prepare("SELECT seq FROM sqlite_sequence WHERE name = '_wp_undo'").get();
			return r ? r.seq : null;
		} catch {
			return null;
		}
	};
	const exec = (sql, ...params) => {
		const seqBefore = onExec ? seqOf() : null;
		const changesBefore = onExec ? d.prepare('SELECT total_changes() AS c').get().c : 0;
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => c.name);
		let cur;
		if (cols.length) {
			st.setReturnArrays(true);
			cur = cursor(st.all(...params), cols, 0);
		} else {
			cur = cursor([], [], st.run(...params).changes);
		}
		if (onExec) {
			const logical = d.prepare('SELECT total_changes() AS c').get().c - changesBefore;
			onExec({ logical, seq: seqOf() === seqBefore ? 0 : 1 });
		}
		return cur;
	};
	const storage = {
		transactionSync(fn) {
			d.exec('SAVEPOINT ts');
			try { const r = fn(); d.exec('RELEASE ts'); return r; } catch (e) { d.exec('ROLLBACK TO ts'); d.exec('RELEASE ts'); throw e; }
		},
	};
	return { db: { exec, storage }, storage, raw: d };
}
function isolate(frames = true) {
	const dropped = [];
	const logs = [];
	const optionsDrops = [];
	const stats = { txnOps: 0, undoRows: 0 };
	const u = createUndoLog({ stats, objectCacheDrop: (k) => dropped.push(k), dropOptionsCache: () => { optionsDrops.push('options'); }, log: (o) => logs.push(o), frames });
	return { u, stats, dropped, logs, optionsDrops };
}
// What PHP's statements do through index.js sqlStatement: the statement runs inside u.statement(), which
// opens the frame just before it when it may write, and takes the open back if it changed nothing.
// The reply is shaped like sqlStatement's: changes from total_changes(), last_row_id after an insert.
function reply(db, sql, cur) {
	return { changes: cur.changes, last_row_id: cur.changes > 0 && /^\s*(INSERT|REPLACE)\b/i.test(sql) ? db.exec('SELECT last_insert_rowid() AS r').one().r : 0 };
}
function run(u, db, sql, ...p) {
	const storage = db.storage;
	return u.statement(db, storage, sql, () => {
		const before = db.exec('SELECT total_changes() AS c').one().c;
		const cur = db.exec(sql, ...p);
		const after = db.exec('SELECT total_changes() AS c').one().c;
		cur.changes = after === before ? 0 : db.exec('SELECT changes() AS c').one().c;
		u.afterStatement(db, sql, cur.rowsWritten);
		return cur;
	}, p);
}
const ids = (db) => [...db.exec('SELECT v FROM t ORDER BY id').raw()].map((r) => r[0]);
function site() {
	const s = objectSql();
	s.db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
	s.db.exec("INSERT INTO t (v) VALUES ('seed')");
	return s;
}

test('mayWrite: reads and statements that change no covered row never open a frame; everything else does (conservative)', () => {
	// A PRAGMA (a setter too), VACUUM, ANALYZE and REINDEX change no row of a table the undo triggers cover
	// (CI at 105776b: a PRAGMA opened the frame of 10 of 10 public GETs). They must also never run inside the
	// opening transaction: SQLite ignores PRAGMA foreign_keys there, and VACUUM refuses to run in one.
	for (const q of ['SELECT 1', ' select * from t', 'EXPLAIN SELECT 1', 'PRAGMA table_info(t)', 'PRAGMA foreign_keys', 'PRAGMA foreign_keys = ON', ' pragma journal_mode=WAL;', 'VACUUM', 'ANALYZE', 'REINDEX t']) assert.equal(mayWrite(q), false, q);
	for (const q of ['INSERT INTO t VALUES (1)', 'UPDATE t SET v = 1', 'DELETE FROM t', 'REPLACE INTO t VALUES (1)', 'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x', 'SELECT 1 RETURNING 1', 'CREATE TABLE z (a)']) assert.equal(mayWrite(q), true, q);
	assert.equal(isDdl('CREATE TABLE z (a)'), true);
	assert.equal(isDdl('INSERT INTO t VALUES (1)'), false);
});

test('LAZY: a request that only reads never opens a frame (it pays nothing)', () => {
	const { db } = site();
	const { u } = isolate();
	u.arm(db, 'r1');
	run(u, db, 'SELECT * FROM t');
	assert.equal(u.frameOpen(), false);
	u.end(db);
	assert.equal(u.status(db, 'r1'), null, 'no frame row at all');
});

test('the FIRST write opens the frame; a reset (a new isolate) rolls the whole request back', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r2');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	assert.equal(a.u.frameOpen(), true);
	run(a.u, db, "UPDATE t SET v = 'seed2' WHERE v = 'seed'");
	run(a.u, db, "INSERT INTO t (v) VALUES ('B')");
	// The isolate dies here: no end(). The next one recovers first.
	const b = isolate();
	b.u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed'], 'A, B and the update are all undone');
	assert.deepEqual({ ...b.u.status(db, 'r2'), t: 0 }, { req: 'r2', state: 'rolled-back', points: 0, kinds: '', undone: 3, t: 0 });
});

test('a request that FINISHES keeps its writes, and a later recovery undoes nothing', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r3');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	a.u.end(db);
	assert.equal(a.u.frameOpen(), false);
	const b = isolate();
	b.u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed', 'A']);
	assert.equal(b.u.status(db, 'r3').state, 'kept');
});

test('PHP transactions inside a frame are savepoints: a PHP ROLLBACK undoes only its part, the frame stays', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r4');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	a.u.txnOp(db, storage, { op: 'begin' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('P')");
	a.u.txnOp(db, storage, { op: 'rollback' });
	assert.deepEqual(ids(db), ['seed', 'A'], 'only the PHP transaction was undone');
	assert.equal(a.u.frameOpen(), true, 'the frame is still open');
	a.u.txnOp(db, storage, { op: 'begin' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('Q')");
	a.u.txnOp(db, storage, { op: 'commit' });
	assert.equal(a.u.frameOpen(), true, 'a PHP COMMIT does not commit the frame');
	const b = isolate();
	b.u.recover(db, storage); // the isolate died before end(): the whole request goes
	assert.deepEqual(ids(db), ['seed']);
});

test('a PHP transaction still open at the end is rolled back (MySQL on close); the frame is then kept', () => {
	const { db } = site();
	const a = isolate();
	a.u.arm(db, 'r5');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	a.u.txnOp(db, objectSql().storage, { op: 'begin' }); // a storage object is only used by undo
	run(a.u, db, "INSERT INTO t (v) VALUES ('P')");
	a.u.end(db, { transactionSync: (fn) => fn() });
	assert.deepEqual(ids(db), ['seed', 'A']);
	assert.equal(a.u.status(db, 'r5').state, 'kept');
});

// #4900, #4475: the run that began the transaction never calls end().
for (const frames of [true, false]) {
	for (const [name, leave] of [
		['ended by the PHP lock after a send', (a, db, storage) => { a.u.commitPoint(db, 'http'); a.u.rollbackFrame(db, storage); assert.equal(a.u.phpTxnOpen(), false); }],
		['left open by a command', () => {}],
	]) {
		for (const send of [false, true]) {
			test(`#4900 frames ${frames}: a transaction ${name} never takes the next request's writes (send between them: ${send})`, (t) => {
				const { db, storage, raw } = site();
				t.after(() => raw.close());
				const a = isolate(frames);
				a.u.arm(db, 'first', storage);
				run(a.u, db, "INSERT INTO t (v) VALUES ('before')");
				a.u.txnOp(db, storage, { op: 'begin' });
				run(a.u, db, "INSERT INTO t (v) VALUES ('in txn')");
				leave(a, db, storage);
				a.u.arm(db, 'second', storage);
				run(a.u, db, "INSERT INTO t (v) VALUES ('next')");
				if (send) a.u.commitPoint(db, 'http');
				run(a.u, db, "INSERT INTO t (v) VALUES ('last')");
				a.u.end(db, storage);
				const got = ids(db);
				assert.deepEqual(got.slice(-2), ['next', 'last']);
				assert.equal(got.includes('before'), true);
				assert.equal(a.u.phpTxnOpen(), false);
			});
		}
	}
}

for (const method of ['GET', 'POST']) {
	test(`#3852 checkout reset after outbound ${method}: compare the client answer, order and remote effect`, async (t) => {
		const { db, storage, raw } = site();
		t.after(() => raw.close());
		const url = new URL('https://site.example/wp-json/wc/store/v1/checkout');
		const remote = 'https://fulfilment.example/reserve?order=42';
		const effects = [];
		t.mock.method(globalThis, 'fetch', async (input, init) => {
			const hop = new URL(input);
			if (hop.hostname === 'cloudflare-dns.com') return Response.json({ Status: 0, Answer: [] });
			effects.push([hop.href, init.method]);
			return new Response('reserved');
		});

		let requestId;
		let attempts = 0;
		let frame;
		const stub = {
			async fetch(req) {
				const path = new URL(req.url);
				if (path.pathname === '/_frame') {
					assert.equal(path.searchParams.get('id'), requestId);
					const next = isolate();
					next.u.recover(db, storage);
					frame = next.u.status(db, requestId);
					return Response.json({ frame });
				}
				assert.equal(req.method, 'POST');
				attempts++;
				requestId = req.headers.get('x-pf-req');
				const { u } = isolate();
				u.arm(db, requestId);
				run(u, db, "INSERT INTO t (v) VALUES ('order 42')");
				const result = await httpOp({ url: remote, method }, {
					bootOrigin: url.origin, env: { HTTP_ALLOW_HOSTS: 'fulfilment.example' },
					dbState: { undoLog: u, sqlDb: db }, oc: { ocCtx: null }, ovHeld: 0,
					stats: { httpCalls: 0, httpMs: 0 },
				});
				assert.equal(result.status, 200);
				run(u, db, "INSERT INTO t (v) VALUES ('confirmed')");
				throw new Error("Durable Object's isolate exceeded its memory limit and was reset.");
			},
		};
		const env = {
			DB_IN_DO: 'on', REQUEST_FRAMES: 'on', OBJECT_CALL_DEADLINE_S: 'off',
			PHP_RUNTIME: { idFromName: (name) => name, get: () => stub },
		};
		const transport = { siteOrigin: () => url.origin, memIdOf: async () => ({}) };
		const response = await toPhpObject(transport, new Request(url, { method: 'POST' }), env, url);
		assert.equal(attempts, 1);
		assert.deepEqual(effects, [[remote, method]]);
		assert.equal(frame.state, 'rolled-back');
		const get = method === 'GET';
		assert.equal(frame.points, get ? 0 : 1);
		assert.deepEqual(ids(db), get ? ['seed'] : ['seed', 'order 42']);
		assert.equal(response.status, 500);
		assert.equal(response.headers.get('x-write-loss'), get ? 'rolled-back' : 'unknown');
		const answer = await response.json();
		assert.equal(answer.message, get ? ROLLED_BACK_MESSAGE : WRITE_LOSS_MESSAGE);
		assert.equal(answer.data.rolledBack, get ? true : undefined);
		if (get) {
			assert.match(answer.message, /in the site database/);
			assert.match(answer.message, /Check external services before you try again/);
		}
	});
}

// #4549: the commit point belongs to the SEND. One write, then the shipped httpOp, then the frame is read.
async function afterOneWrite(t, op, extra = {}) {
	const { db, raw } = site();
	t.after(() => raw.close());
	const { u } = isolate();
	u.arm(db, 'r4549');
	run(u, db, "INSERT INTO t (v) VALUES ('before')");
	const sent = [];
	t.mock.method(globalThis, 'fetch', async (input, init) => {
		const hop = new URL(input);
		if (hop.hostname === 'cloudflare-dns.com') return Response.json({ Status: 0, Answer: [{ type: 1, data: '10.0.0.1' }] });
		sent.push({ path: hop.pathname, method: init.method, points: u.counts().points });
		if (hop.pathname === '/moved302') return new Response(null, { status: 302, headers: { location: '/end' } });
		if (hop.pathname === '/moved307') return new Response(null, { status: 307, headers: { location: '/end' } });
		return new Response('ok');
	});
	const ctx = {
		bootOrigin: 'https://shop.example', env: { HTTP_ALLOW_HOSTS: 'pay.example,private.example' },
		dbState: { undoLog: u, sqlDb: db }, oc: { ocCtx: { inObject: true } }, ovHeld: 0, stats: { httpCalls: 0, httpMs: 0 }, ...extra,
	};
	const result = await httpOp(op, ctx);
	return { result, sent, points: u.counts().points, u, db, ctx };
}

for (const [what, op] of [
	['a host that is not allowed', { url: 'https://refused.example/x', method: 'POST' }],
	['the site itself, from the object', { url: 'https://shop.example/x', method: 'POST' }],
	['an address that does not parse', { url: 'http://', method: 'POST' }],
	['a scheme that is not http', { url: 'ftp://pay.example/x', method: 'POST' }],
	['a host that does not resolve to a public address', { url: 'https://private.example/x', method: 'POST', safe: true }],
	['a refused non-blocking request', { url: 'https://refused.example/x', method: 'POST', blocking: false }],
]) {
	test(`#4549 no commit point when nothing is sent: ${what}`, async (t) => {
		const r = await afterOneWrite(t, op);
		assert.ok(r.result.error, 'refused');
		assert.deepEqual(r.sent, []);
		assert.equal(r.points, 0);
		r.u.rollbackFrame(r.db, r.db.storage);
		assert.deepEqual(ids(r.db), ['seed'], 'the whole request still rolls back');
	});
}

for (const [what, op, hops] of [
	['a POST', { url: 'https://pay.example/end', method: 'POST' }, ['POST /end']],
	['a POST that a 302 turns into a GET', { url: 'https://pay.example/moved302', method: 'POST', redirection: 5 }, ['POST /moved302', 'GET /end']],
	['a POST that a 307 sends again', { url: 'https://pay.example/moved307', method: 'POST', redirection: 5 }, ['POST /moved307', 'POST /end']],
	['a non-blocking POST in the object', { url: 'https://pay.example/end', method: 'POST', blocking: false }, ['POST /end']],
]) {
	test(`#4549 one commit point, made before the send: ${what}`, async (t) => {
		const r = await afterOneWrite(t, op);
		assert.deepEqual(r.sent.map((s) => `${s.method} ${s.path}`), hops);
		assert.deepEqual(r.sent.map((s) => s.points), hops.map(() => 1), 'made before the first send, and only one');
		assert.equal(r.points, 1);
	});
}

test('#4549 a GET that is sent makes no commit point', async (t) => {
	const r = await afterOneWrite(t, { url: 'https://pay.example/moved302', redirection: 5 });
	assert.equal(r.sent.length, 2);
	assert.equal(r.points, 0);
});

test('#4549 a queued non-blocking POST outside the object makes its point before the send', async (t) => {
	const waits = [];
	const r = await afterOneWrite(t, { url: 'https://pay.example/end', method: 'POST', blocking: false }, { oc: { ocCtx: { waitUntil: (p) => waits.push(p) } } });
	assert.deepEqual(r.result, { queued: true });
	await Promise.all(waits);
	assert.deepEqual(r.sent.map((s) => s.points), [1]);
});

test('#4549 a POST to the site on a pool object: the point is made before the hop; a refused one makes none', async (t) => {
	const atHop = [];
	const pool = (path) => afterOneWrite(t, { url: 'https://shop.example' + path, method: 'POST' }, {
		env: { PHP_OVERFLOW: 'on', PHP_RUNTIME: {} }, oc: { ocCtx: null },
		async toPhpObject() { atHop.push(this.dbState.undoLog.counts().points); return new Response('ok'); },
	});
	const sent = await pool('/a-page');
	assert.equal(sent.result.status, 200);
	assert.deepEqual(atHop, [1]);
	assert.equal(sent.points, 1);
	t.mock.restoreAll();
	const refused = await pool('/_frame');
	assert.equal(refused.result.status, 403);
	assert.equal(refused.points, 0);
});

test('#4549 a POST to the site with no pool takes the cache route: nothing is sent, so no commit point', async (t) => {
	const r = await afterOneWrite(t, { url: 'https://shop.example/a-page', method: 'POST' }, { oc: { ocCtx: { exports: { Pages: { fetch: () => assert.fail('a POST is never a cached answer') } } } } });
	assert.ok(r.result.error);
	assert.equal(r.points, 0);
});

test('#4549 a commit point that fails: nothing is sent, and the error is not an HTTP answer', async (t) => {
	await assert.rejects(afterOneWrite(t, { url: 'https://pay.example/end', method: 'POST' }, {
		dbState: { sqlDb: {}, undoLog: { commitPoint() { throw new Error('database or disk is full'); } } },
	}), /disk is full/);
	assert.equal(globalThis.fetch.mock.callCount(), 0);
});

// #4543: the SHIPPED platform branch of php-request.mjs, cut from its source and run on the real undo log. PHP runs first
// (its statements, one of them failing), then the branch decides what is kept and what the client is told.
const shippedBranch = (first, last, extra = []) => {
	const src = engineSrc();
	const at = src.indexOf(first);
	const body = src.slice(at, src.indexOf(last, at) + last.length);
	assert.ok(at > 0 && body.length > last.length, 'the branch is found');
	const names = ['platform', 'd', 'oc', 'ocReqForget', 'workerState', 'readFailed', 'dbState', 'deleteFrameR2', 'frameProvesRollback', 'writeOutcomeUnknown', 'wroteAcknowledged',
		'statementFailureResponse', 'wantsJson', 'url', 'req', 'r', 'memIdOf', 'env', 'callTag', 'ctx', 'purgeRetry', 'shapes', 'errShape', 'console', ...extra];
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
	// #4997: the branch calls the module's own unframedFilesGone, so it is cut from the same source.
	let helper = src.slice(src.indexOf('async function unframedFilesGone('), src.indexOf('export async function handleInner('));
	// #5194: and the two names of handleInner that the branch reads, the frame rollback from its own line.
	const undoFrame = /^\tconst undoFrame = .*$/m.exec(src)?.[0];
	assert.ok(undoFrame, 'the frame rollback of handleInner is found');
	helper += 'const runEpochAtStart = workerState.runEpoch;\n' + undoFrame + '\n';
	names.push('undoOnceMore', 'RunEnded');
	return (scope) => new AsyncFunction(...names, helper + body)(...names.map((n) => ({ undoOnceMore, RunEnded, ...scope })[n]));
};
const platformBranch = shippedBranch('\t\t\t\tif (platform) {\n', 'return new Response(sf.body, { status: sf.status, headers: sf.headers });\n\t\t\t\t}');
const refusedWriteBranch = shippedBranch('\t\t\t\tconst wrefusal = writeRefusal(d.failures);\n', 'return new Response(sr.body, { status: sr.status, headers: sr.headers });\n\t\t\t\t}', ['writeRefusal', 'refusedReadResponse']);

async function phpRequest(t, php, storageFor = (db) => db.storage, branch = platformBranch, deleted = []) {
	const { db, raw } = site();
	t.after(() => raw.close());
	const { u } = isolate();
	u.arm(db, 'r4543');
	const d = { failures: [], log: [] };
	const api = {
		u, db,
		write(v) { run(u, db, 'INSERT INTO t (v) VALUES (?)', v); d.log.push(acknowledgedLine('INSERT INTO t')); },
		fail(sql, error = 'database or disk is full: SQLITE_FULL') {
			assert.throws(() => u.statement(db, db.storage, sql, () => { throw new Error(error); }, []));
			d.failures.push({ sql, error, src: 'storage' });
		},
		async post() {
			t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
			const r = await httpOp({ url: 'https://pay.example/charge', method: 'POST' }, {
				bootOrigin: 'https://shop.example', env: { HTTP_ALLOW_HOSTS: 'pay.example' }, dbState: { undoLog: u, sqlDb: db },
				oc: { ocCtx: null }, ovHeld: 0, stats: { httpCalls: 0, httpMs: 0 },
			});
			assert.equal(r.status, 200);
		},
	};
	await php(api);
	const lines = [];
	const response = await branch({
		writeRefusal, readRefusal, refusedReadResponse,
		platform: true, d, oc: {}, ocReqForget: () => ({ n: 0 }), workerState: {}, readFailed,
		dbState: { undoLog: u, sqlDb: db, sqlStorage: storageFor(db) }, deleteFrameR2: async (req, keys) => { deleted.push(...keys); return true; }, frameProvesRollback, writeOutcomeUnknown, wroteAcknowledged,
		statementFailureResponse, wantsJson, url: new URL('https://shop.example/checkout'), req: new Request('https://shop.example/checkout', { method: 'POST' }),
		r: { httpStatusCode: 200 }, memIdOf: async () => ({}), env: {}, callTag: () => ({}), ctx: null, purgeRetry: null, shapes: [], errShape: '',
		console: { log: (l) => lines.push(JSON.parse(l)) },
	});
	return {
		kept: ids(db), status: response.status, loss: response.headers.get('x-write-loss'),
		rolledBack: lines.find((l) => l.m === 'statement-failure' || l.m === 'sql-refused').rolledBack,
	};
}

const refusedReadBranch = shippedBranch('\t\t\t\tconst refusal = readRefusal(d.failures);\n', 'return new Response(sr.body, { status: sr.status, headers: sr.headers });\n\t\t\t\t}', ['readRefusal', 'refusedReadResponse']);

test('#4997 a refused read after a delete does not say that nothing was changed', async (t) => {
	const r = await phpRequest(t, (p) => {
		p.u.commitPoint(p.db, 'r2-delete');
		p.u.r2Mark(p.db);
		p.fail("SELECT v FROM t WHERE v LIKE 'x'", 'LIKE or GLOB pattern too complex: SQLITE_ERROR');
	}, (db) => db.storage, refusedReadBranch);
	assert.equal(r.loss, 'unknown');
});

// #4887: a rollback that did not finish proves nothing, whatever failed before it.
const noRollback = () => ({ transactionSync: () => { throw new Error('database or disk is full: SQLITE_FULL'); } });
const read = "SELECT v FROM t WHERE v LIKE 'x'";
const deleteOfAFile = (p) => { p.u.commitPoint(p.db, 'r2-delete'); p.u.r2Mark(p.db); };

test('#4887 a failed read whose rollback throws does not say that nothing was saved', async (t) => {
	const r = await phpRequest(t, (p) => {
		deleteOfAFile(p);
		assert.deepEqual(p.u.txnOp(p.db, p.db.storage, { op: 'begin' }), { ok: true });
		p.fail(read);
	}, noRollback);
	assert.equal(r.loss, 'unknown');
});

test('#4887 a refused write whose rollback throws does not say that nothing was saved', async (t) => {
	const r = await phpRequest(t, (p) => {
		p.u.r2Mark(p.db);
		run(p.u, p.db, 'WITH one AS (SELECT 1) UPDATE t SET v = v');
		p.fail("UPDATE t SET v = 'x'", 'string or blob too big: SQLITE_TOOBIG');
	}, noRollback, refusedWriteBranch);
	assert.equal(r.loss, 'unknown');
});

for (const [what, branch] of [['a platform failure', platformBranch], ['a refused read', refusedReadBranch]]) {
	test(`#4887 with a stranded log ${what} does not say that nothing was saved`, async (t) => {
		const r = await phpRequest(t, (p) => {
			p.u.r2Mark(p.db);
			p.u.closeFailed(new Error('close failed'));
			p.fail(read, branch === platformBranch ? undefined : 'LIKE or GLOB pattern too complex: SQLITE_ERROR');
		}, (db) => db.storage, branch);
		assert.equal(r.loss, 'unknown');
	});
}

// With no frame and no file, a rollback can throw and leave the log not stranded.
for (const [what, branch, sql, error] of [
	['a failed read', platformBranch, read, undefined],
	['a refused write', refusedWriteBranch, "UPDATE t SET v = 'x'", 'string or blob too big: SQLITE_TOOBIG'],
]) {
	test(`#4887 ${what} whose rollback throws with no frame open does not say that nothing was saved`, async (t) => {
		let log;
		const r = await phpRequest(t, (p) => { log = p.u; p.fail(sql, error); }, noRollback, branch);
		assert.deepEqual([r.loss, log.stranded()], ['unknown', false]);
	});
}

test('#4887 control: a failed read with no write and no file says that nothing was saved', async (t) => {
	const r = await phpRequest(t, (p) => p.fail(read));
	assert.deepEqual([r.status, r.loss], [503, 'none']);
});

// A failed close of a PHP transaction holds or forgets it. It does not strand the log.
for (const op of ['commit', 'rollback']) {
	test(`#4862 a ${op} whose close fails does not strand the log`, async (t) => {
		const { db, raw } = site();
		t.after(() => raw.close());
		const { u } = isolate();
		u.arm(db, 'r1');
		run(u, db, 'INSERT INTO t (v) VALUES (?)', 'a');
		u.txnOp(db, db.storage, { op: 'begin' });
		u.commitPoint(db, 'http');
		assert.equal(u.txnOp(db, noRollback(), { op }).ok, false);
		assert.equal(u.stranded(), false);
	});
}

for (const [what, sql, error] of [
	['disk full on an UPDATE', "UPDATE t SET v = 'x'", 'database or disk is full: SQLITE_FULL'],
	['busy on an INSERT', "INSERT INTO t (v) VALUES ('x')", 'database is locked: SQLITE_BUSY'],
	['an I/O error on a DELETE', 'DELETE FROM t', 'disk I/O error: SQLITE_IOERR'],
]) {
	test(`#4543 a platform failure on one write rolls the whole request back: ${what}`, async (t) => {
		const r = await phpRequest(t, (p) => { p.write('order'); p.fail(sql, error); p.write('email job'); });
		assert.deepEqual(r, { kept: ['seed'], status: 503, loss: 'none', rolledBack: true });
	});
}

test('#4543 the same inside and after PHP transactions: a committed one is undone with the request', async (t) => {
	const r = await phpRequest(t, (p) => {
		p.u.txnOp(p.db, p.db.storage, { op: 'begin' }); p.write('committed'); p.u.txnOp(p.db, p.db.storage, { op: 'commit' });
		p.u.txnOp(p.db, p.db.storage, { op: 'begin' }); p.write('open'); p.fail("UPDATE t SET v = 'x'");
	});
	assert.deepEqual(r, { kept: ['seed'], status: 503, loss: 'none', rolledBack: true });
});

for (const [what, php, kept] of [
	['after a sent POST', async (p) => { p.write('order'); await p.post(); p.write('paid'); p.fail("UPDATE t SET v = 'x'"); }, ['seed', 'order', 'paid']],
	['a POST sent before the first write', async (p) => { await p.post(); p.write('paid'); p.fail("UPDATE t SET v = 'x'"); }, ['seed', 'paid']],
	['a POST sent after the failed write', async (p) => { p.write('order'); p.fail("UPDATE t SET v = 'x'"); await p.post(); p.write('paid'); }, ['seed', 'order', 'paid']],
	['after an R2 delete before the first write', async (p) => { p.u.commitPoint(p.db, 'r2-delete'); p.write('row gone'); p.fail("UPDATE t SET v = 'x'"); }, ['seed', 'row gone']],
]) {
	test(`#4543 a failed write keeps the writes when something left the request: ${what}`, async (t) => {
		assert.deepEqual(await phpRequest(t, php), { kept, status: 500, loss: 'unknown', rolledBack: false });
	});
}

// #4997: the driver sends some updates as `WITH ... UPDATE`, which the SQL text does not show as a write. The undo log
// says that the POST kept the row, so no file made after it is deleted.
test('#4997 a new file after a commit point that kept a row is not deleted as a file of a request that saved nothing', async (t) => {
	const deleted = [];
	const r = await phpRequest(t, async (p) => {
		run(p.u, p.db, "WITH x AS (SELECT 1) UPDATE t SET v = 'changed'");
		await p.post();
		p.u.r2Created(p.db, 'n');
		p.fail('SELECT v FROM t', 'disk I/O error: SQLITE_IOERR');
	}, (db) => db.storage, platformBranch, deleted);
	assert.deepEqual([deleted, r.loss], [[], 'unknown']);
});

test('#4997 a failed first write after a file delete does not answer that nothing was saved', async (t) => {
	const r = await phpRequest(t, (p) => {
		p.u.commitPoint(p.db, 'r2-delete');
		p.u.r2Mark(p.db);
		p.fail("UPDATE t SET v = 'x'");
	});
	assert.equal(r.loss, 'unknown');
});

test('#4543 an R2 copy or delete is noted with no frame open: r2-ops.mjs does not test for a frame first', () => {
	const src = engineSrc();
	for (const kind of ['r2-copy', 'r2-delete']) assert.ok(src.includes(`if (dbState.undoLog && dbState.sqlDb) dbState.undoLog.commitPoint(dbState.sqlDb, '${kind}');`), kind);
});

test('#4543 a DDL point sends nothing outside: what came after it is undone, and the answer does not say rolled back', async (t) => {
	const r = await phpRequest(t, (p) => { p.write('before'); run(p.u, p.db, 'CREATE TABLE n (a)'); p.write('after'); p.fail("UPDATE t SET v = 'x'"); });
	assert.deepEqual(r, { kept: ['seed', 'before'], status: 500, loss: 'unknown', rolledBack: false });
});

for (const [what, fail, branch] of [
	['a failed write', "UPDATE t SET v = 'x'", platformBranch],
	['a failed read', 'SELECT v FROM t', platformBranch],
	['a refused write', ["UPDATE t SET v = 'x'", 'string or blob too big: SQLITE_TOOBIG'], refusedWriteBranch],
]) {
	test(`#4569 a DDL before the first write stays, so the answer never says none: ${what}`, async (t) => {
		for (const wrote of [true, false]) {
			const r = await phpRequest(t, (p) => { run(p.u, p.db, 'CREATE TABLE n (a)'); if (wrote) p.write('order'); p.fail(...[fail].flat()); }, undefined, branch);
			assert.deepEqual([r.kept, r.status, r.rolledBack], [['seed'], 500, false], `wrote ${wrote}`);
			assert.notEqual(r.loss, 'none');
		}
	});
}

// #4543: the SHIPPED SMTP bridge branch of php-message.mjs, with the real pluginSmtp.
const smtpBranch = async (u, request) => {
	const src = engineSrc();
	const at = src.indexOf('\tif (m.pluginSmtp) {\n');
	const body = src.slice(at, src.indexOf('\n\t}\n', at) + 3);
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
	const workerState = { runEpoch: 1, ENV: { SMTP_PLUGIN_RELAY: 'smtp.example.com:465' }, smtpDial: () => { throw new Error('no network in a test'); } };
	return JSON.parse(await new AsyncFunction('m', 'epoch', 'workerState', 'RUN_ENDED_REPLY', 'progressWhileInFlight', 'phpLock', 'pluginSmtp', 'dbState', body)(
		{ pluginSmtp: request }, 1, workerState, '', progressWhileInFlight, { progress() {} }, pluginSmtp, { undoLog: u }));
};
const mail = { hostname: 'smtp.example.com', port: 465, username: 'u', password: 'p', from: 'a@example.com', recipients: ['b@example.com'], mime: 'x' };

test('#4543 mail sent through the SMTP bridge: a failed write after it keeps the writes; a refused one does not', async (t) => {
	const sent = await phpRequest(t, async (p) => { p.write('order'); await smtpBranch(p.u, mail); p.fail("UPDATE t SET v = 'x'"); });
	assert.deepEqual(sent, { kept: ['seed', 'order'], status: 500, loss: 'unknown', rolledBack: false });
	const refused = await phpRequest(t, async (p) => { p.write('order'); await smtpBranch(p.u, { ...mail, port: 25 }); p.fail("UPDATE t SET v = 'x'"); });
	assert.deepEqual(refused, { kept: ['seed'], status: 503, loss: 'none', rolledBack: true });
});

// #4543: a REAL full database (max_page_count), not a storage that only throws.
for (const [what, big] of [
	['8 rows of 60 KB made small', "UPDATE t SET v = 'small' WHERE id > 1"],
	['8 rows of 60 KB deleted', 'DELETE FROM t WHERE id > 1'],
	['1 row of 60 KB deleted', 'DELETE FROM t WHERE id = 2'],
]) {
	test(`#4543 a full database: the rollback fails, the writes are kept and the site goes on: ${what}`, async (t) => {
		const { db, raw } = site();
		t.after(() => raw.close());
		for (let i = 0; i < 8; i++) db.exec('INSERT INTO t (v) VALUES (?)', 'b'.repeat(60000));
		const { u } = isolate();
		u.arm(db, 'full');
		run(u, db, big);
		const kept = ids(db);
		raw.exec(`PRAGMA max_page_count = ${raw.prepare('PRAGMA page_count').get().page_count}`);
		const sql = 'INSERT INTO t (v) VALUES (?)';
		let error;
		assert.throws(() => u.statement(db, db.storage, sql, () => db.exec(sql, 'c'.repeat(600000)), []), (e) => { error = e.message; return /full/.test(e.message); });
		const lines = [];
		const response = await platformBranch({
			platform: true, d: { failures: [{ sql, error, src: 'storage' }], log: [acknowledgedLine('UPDATE t')] }, oc: {}, ocReqForget: () => ({ n: 0 }), workerState: {}, readFailed,
			dbState: { undoLog: u, sqlDb: db, sqlStorage: db.storage }, deleteFrameR2: async () => true, frameProvesRollback, writeOutcomeUnknown, wroteAcknowledged,
			statementFailureResponse, wantsJson, url: new URL('https://shop.example/'), req: new Request('https://shop.example/', { method: 'POST' }),
			r: { httpStatusCode: 200 }, memIdOf: async () => ({}), env: {}, callTag: () => ({}), ctx: null, purgeRetry: null, shapes: [], errShape: '',
			console: { log: (l) => lines.push(JSON.parse(l)) },
		});
		assert.equal(response.status, 500);
		assert.equal(response.headers.get('x-write-loss'), 'unknown');
		assert.ok(lines.some((l) => l.m === 'frame-rollback-failed' && /full/.test(l.error)), 'the rollback really failed');
		assert.equal(u.stranded(), false);
		u.end(db, db.storage);
		assert.deepEqual(ids(db), kept, 'kept, as at a normal end');
		// The NEXT request: it runs, and a small write works, with the database still capped.
		u.recover(db, db.storage);
		u.arm(db, 'next');
		run(u, db, 'INSERT INTO t (v) VALUES (?)', 'ok');
		u.end(db, db.storage);
		assert.equal(u.stranded(), false);
		assert.equal(db.exec('SELECT COUNT(*) AS n FROM t WHERE v = ?', 'ok').one().n, 1);
	});
}

test('#4543 the flag does not reach the next request', async (t) => {
	const r = await phpRequest(t, async (p) => { await p.post(); p.u.end(p.db, p.db.storage); p.u.arm(p.db, 'next'); p.write('order'); p.fail("UPDATE t SET v = 'x'"); });
	assert.deepEqual(r, { kept: ['seed'], status: 503, loss: 'none', rolledBack: true });
});

test('#4543 a rollback that fails too is never called rolled back', async (t) => {
	const r = await phpRequest(t, (p) => { p.write('order'); p.fail("UPDATE t SET v = 'x'"); },
		() => ({ transactionSync() { throw new Error('database or disk is full: SQLITE_FULL'); } }));
	assert.deepEqual(r, { kept: ['seed', 'order'], status: 500, loss: 'unknown', rolledBack: false });
});

test('a COMMIT POINT keeps what came before it: a reset after it rolls back only what came after', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r6');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	a.u.commitPoint(db, 'http');
	assert.equal(a.u.frameOpen(), false, 'closed as kept; the next write opens a new frame');
	run(a.u, db, "INSERT INTO t (v) VALUES ('B')");
	const b = isolate();
	b.u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed', 'A']);
	const st = b.u.status(db, 'r6');
	assert.equal(st.state, 'rolled-back');
	assert.equal(st.points, 1);
	assert.equal(st.kinds, 'http');
});

test('DDL inside a frame is a commit point (MySQL implicit commit); the new table is covered next frame', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r7');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	run(a.u, db, 'CREATE TABLE n (id INTEGER PRIMARY KEY, w TEXT)');
	assert.equal(a.u.status(db, 'r7').points, 1);
	run(a.u, db, "INSERT INTO n (w) VALUES ('N')");
	const b = isolate();
	b.u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed', 'A'], 'before the DDL: kept');
	assert.equal(db.exec('SELECT COUNT(*) AS c FROM n').one().c, 0, 'the new table has triggers: its insert was undone');
});

test('the MISS guard: a write while armed with no frame open is counted and logged, never silent', () => {
	const { db } = site();
	const a = isolate();
	a.u.arm(db, 'r8');
	const cur = db.exec("INSERT INTO t (v) VALUES ('X')"); // bypasses beforeStatement on purpose
	a.u.afterStatement(db, 'INSERT INTO t', cur.rowsWritten);
	assert.equal(a.u.counts().miss, 1);
	assert.ok(a.logs.some((l) => l.m === 'frame-miss'));
});

test('deferred work (the KV L2 sets) runs only when the frame is KEPT, never after a reset', () => {
	const { db, storage } = site();
	const ran = [];
	const a = isolate();
	a.u.arm(db, 'r9');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	assert.equal(a.u.defer(() => ran.push('l2-a')), true, 'deferred: a frame is open');
	a.u.end(db);
	assert.deepEqual(ran, ['l2-a']);
	const b = isolate();
	b.u.arm(db, 'r10');
	run(b.u, db, "INSERT INTO t (v) VALUES ('B')");
	b.u.defer(() => ran.push('l2-b'));
	const c = isolate();
	c.u.recover(db, storage); // b died: its deferred work never ran
	assert.deepEqual(ran, ['l2-a']);
	assert.equal(isolate().u.defer(() => ran.push('now')), false, 'no frame: the caller runs it at once');
});

test('#2263: cancel matching deferred work and keep work queued after cancellation', () => {
	const { db } = site();
	const { u } = isolate();
	const ran = [];
	u.arm(db, 'cancel-deferred');
	run(u, db, "INSERT INTO t (v) VALUES ('A')");
	u.defer(() => ran.push('old'), false, 'options:one');
	u.defer(() => ran.push('also old'), true, 'options:one');
	u.defer(() => ran.push('other'), false, 'posts:one');
	u.defer(() => ran.push('unkeyed'));
	u.cancelDeferred((key) => key.startsWith('options:'));
	u.defer(() => ran.push('new'), true, 'options:one');
	u.commitPoint(db, 'http');
	assert.deepEqual(ran, ['other', 'unkeyed']);
	u.end(db);
	assert.deepEqual(ran, ['other', 'unkeyed', 'new']);
});

test('ROW-ID REUSE: a rolled-back insert id is reused; after a commit point it is not', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r11');
	const id1 = Number(run(a.u, db, "INSERT INTO t (v) VALUES ('A') RETURNING id").raw().next().value[0]);
	isolate().u.recover(db, storage);
	const b = isolate();
	b.u.arm(db, 'r12');
	const id2 = Number(run(b.u, db, "INSERT INTO t (v) VALUES ('A2') RETURNING id").raw().next().value[0]);
	assert.equal(id2, id1, 'REUSED: INTEGER PRIMARY KEY without AUTOINCREMENT takes max(rowid) + 1');
	// The commit-point rule: an id an outside party may hold is KEPT, so it is never handed out again.
	b.u.commitPoint(db, 'http');
	isolate().u.recover(db, storage);
	const c = isolate();
	c.u.arm(db, 'r13');
	const id3 = Number(run(c.u, db, "INSERT INTO t (v) VALUES ('A3') RETURNING id").raw().next().value[0]);
	assert.equal(id3, id2 + 1, 'kept before the commit point: not reused');
});

test('FRAMES OFF: #60 semantics exactly (begin, commit, rollback, savepoints, open-at-end, recover)', () => {
	const { db, storage } = site();
	const a = isolate(false);
	a.u.arm(db, 'x'); // a no-op with frames off
	run(a.u, db, "INSERT INTO t (v) VALUES ('auto')");
	assert.equal(a.u.frameOpen(), false);
	a.u.txnOp(db, storage, { op: 'begin' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('r')");
	a.u.txnOp(db, storage, { op: 'rollback' });
	a.u.txnOp(db, storage, { op: 'begin' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('c')");
	a.u.txnOp(db, storage, { op: 'commit' });
	a.u.txnOp(db, storage, { op: 'begin' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('s1')");
	a.u.txnOp(db, storage, { op: 'savepoint', name: 'p' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('s2')");
	a.u.txnOp(db, storage, { op: 'rollback_to', name: 'p' });
	a.u.txnOp(db, storage, { op: 'commit' });
	assert.deepEqual(ids(db), ['seed', 'auto', 'c', 's1']);
	assert.deepEqual(a.u.txnOp(db, storage, { op: 'rollback_to', name: 'nope' }), { ok: true }, 'outside a transaction: a no-op, as MySQL autocommit');
	a.u.txnOp(db, storage, { op: 'begin' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('open')");
	const b = isolate(false);
	b.u.recover(db, storage); // the isolate died with a PHP transaction open
	assert.deepEqual(ids(db), ['seed', 'auto', 'c', 's1']);
});

test('status keeps a short history: the probe for a request still answers after a few more requests', () => {
	const { db } = site();
	const a = isolate();
	for (let i = 0; i < 5; i++) { a.u.arm(db, 'h' + i); run(a.u, db, "INSERT INTO t (v) VALUES ('h')"); a.u.end(db); }
	assert.equal(a.u.status(db, 'h0').state, 'kept');
	assert.equal(a.u.status(db, 'nope'), null);
});

// Found by a mutant that survived (the frame's durable active flag left at 0 after a PHP ROLLBACK):
// a PLAIN write after a PHP rollback inside a frame must still be logged, and undone by a reset.
test('after a PHP ROLLBACK inside a frame, a plain write is still logged and a reset undoes it', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r14');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	a.u.txnOp(db, storage, { op: 'begin' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('P')");
	a.u.txnOp(db, storage, { op: 'rollback' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('AFTER')");
	assert.equal(db.exec('SELECT active FROM _wp_undo_state WHERE id = 1').one().active, 1, 'the durable flag is still 1');
	isolate().u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed'], 'A and AFTER are undone: the frame logged both');
});

test('shapeOf names the verb and table of the statement that opened a frame, never its values', async () => {
	const { shapeOf } = await import('../undo-log.mjs');
	assert.equal(shapeOf("INSERT OR IGNORE INTO wp_options (a) VALUES ('secret')"), 'INSERT OR IGNORE wp_options');
	assert.equal(shapeOf("UPDATE wp_options SET option_value = 'x' WHERE option_name = 'y'"), 'UPDATE wp_options');
	assert.equal(shapeOf('DELETE FROM wp_woocommerce_sessions WHERE session_expiry < 5'), 'DELETE wp_woocommerce_sessions');
	assert.equal(shapeOf("INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO NOTHING"), 'INSERT t ON CONFLICT');
	assert.equal(shapeOf('PRAGMA foreign_keys = ON'), 'PRAGMA foreign_keys');
	const { db } = site();
	const a = isolate();
	a.u.arm(db, 'by1');
	run(a.u, db, "UPDATE t SET v = 'x' WHERE v = 'seed'");
	assert.equal(a.u.openedBy(), 'UPDATE t');
});

// #352 laziness (CI red at 8d557c7: 10 of 10 public GETs opened a frame with 0 rows written). The open,
// the statement and its first undo row run in ONE storage transaction; a statement that changed no row
// takes the open back, so it commits nothing durable.
// No undo tables at all (the open was taken back before anything else created them) is active 0 too.
const activeFlag = (db) => { try { return db.exec('SELECT active FROM _wp_undo_state WHERE id = 1').one().active; } catch { return 0; } };
const frameRows = (db) => { try { return db.exec('SELECT COUNT(*) AS n FROM _wp_frame').one().n; } catch { return 0; } };
const NOOPS = ["UPDATE t SET v = 'x' WHERE v = 'none'", "DELETE FROM t WHERE v = 'none'", "INSERT OR IGNORE INTO t (id, v) VALUES (1, 'dup')"];

test('NO-OP WRITE: a write statement that changes no row leaves no frame (no _wp_frame row, active 0)', () => {
	for (const sql of NOOPS) {
		const { db } = site();
		const { u } = isolate();
		u.arm(db, 'n1');
		run(u, db, sql);
		assert.equal(u.frameOpen(), false, sql);
		u.end(db);
		assert.equal(u.status(db, 'n1'), null, 'no frame row: ' + sql);
		assert.equal(frameRows(db), 0, sql);
		assert.equal(activeFlag(db), 0, sql);
		assert.equal(u.counts().opened, 0, sql);
		assert.equal(u.counts().noop, 1, sql);
	}
});

test('NO-OP WRITE: what PHP sees is identical to frames off (changes 0, last insert id, no error)', () => {
	for (const sql of NOOPS) {
		const on = site();
		const off = site();
		const a = isolate(true);
		const b = isolate(false);
		a.u.arm(on.db, 'n2');
		b.u.arm(off.db, 'n2');
		// A real insert first on both, outside any frame, so last_insert_rowid has a value to keep.
		on.db.exec("INSERT INTO t (v) VALUES ('pre')");
		off.db.exec("INSERT INTO t (v) VALUES ('pre')");
		const rOn = run(a.u, on.db, sql);
		const rOff = run(b.u, off.db, sql);
		assert.deepEqual(reply(on.db, sql, rOn), reply(off.db, sql, rOff), sql);
		assert.equal(rOn.changes, 0, sql);
		assert.equal(on.db.exec('SELECT changes() AS c').one().c, off.db.exec('SELECT changes() AS c').one().c, 'changes(): ' + sql);
		assert.deepEqual(ids(on.db), ids(off.db), sql);
	}
});

test('NO-OP then a REAL write: the real write opens the frame and a reset rolls it back', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'n3');
	run(a.u, db, NOOPS[0]);
	assert.equal(a.u.frameOpen(), false);
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	assert.equal(a.u.frameOpen(), true);
	assert.equal(a.u.openedBy(), 'INSERT t');
	isolate().u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed']);
});

test('an UNDO ROW decides, not the reported row count: a write reported as 0 rows keeps its frame', () => {
	// The adapter reports rowsWritten 0 for a statement that returns rows (RETURNING), as a counter could
	// under-report: the trigger still logged the before-image, so the frame must stay and cover it.
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'n4');
	const cur = run(a.u, db, "UPDATE t SET v = 'changed' WHERE v = 'seed' RETURNING id");
	assert.equal(cur.rowsWritten, 0, 'the instrument under-reports here, by construction');
	assert.equal(a.u.frameOpen(), true, 'the undo row keeps the frame');
	isolate().u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed'], 'the RETURNING update is undone');
});

test('a statement that THROWS inside the opening transaction takes the open back and rethrows the same error', () => {
	const { db } = site();
	const { u } = isolate();
	u.arm(db, 'n5');
	assert.throws(() => run(u, db, 'UPDATE no_such_table SET v = 1'), /no_such_table/);
	assert.equal(u.frameOpen(), false);
	assert.equal(frameRows(db), 0);
	assert.equal(activeFlag(db), 0);
});

test('a PRAGMA setter while armed opens no frame and still TAKES EFFECT (it never runs inside a transaction)', () => {
	const { db } = site();
	const { u } = isolate();
	u.arm(db, 'n6');
	// node:sqlite starts with foreign keys ON, so the setter that can be seen to change something is OFF.
	assert.equal(db.exec('PRAGMA foreign_keys').one().foreign_keys, 1, 'the instrument: it starts ON');
	run(u, db, 'PRAGMA foreign_keys = OFF');
	assert.equal(u.frameOpen(), false);
	assert.equal(db.exec('PRAGMA foreign_keys').one().foreign_keys, 0, 'the setting held');
	u.end(db);
	assert.equal(frameRows(db), 0);
	assert.equal(u.counts().opened, 0);
});

// pf352f, 2026-11-14: the deployed object never armed a frame. index.js created the one undo log per
// isolate at its FIRST use, and in a deployed object that is the PhpRuntime constructor's recovery, before
// any fetch has set ENV: frames was decided false for the whole isolate. Local workerd hid it (the Worker's
// fetch shares the isolate and sets ENV first). frames may be a function, asked when it matters.
test('frames as a FUNCTION is asked at arm time, not at creation (the undo log may be made before env is known)', () => {
	const { db, storage } = site();
	let on = false;
	const stats = { txnOps: 0, undoRows: 0 };
	const u = createUndoLog({ stats, frames: () => on });
	assert.equal(u.recover(db, storage), null, 'recovery first, as in the constructor, with frames still unknown');
	u.arm(db, 'f0');
	run(u, db, "INSERT INTO t (v) VALUES ('OFF')");
	assert.equal(u.frameOpen(), false, 'the function says off: no frame (a function is not truthy-on)');
	u.end(db);
	db.exec("DELETE FROM t WHERE v = 'OFF'");
	on = true;
	u.arm(db, 'f1');
	run(u, db, "INSERT INTO t (v) VALUES ('A')");
	assert.equal(u.frameOpen(), true, 'the frame opens: frames was read when the request armed');
	const b = createUndoLog({ stats, frames: () => true });
	b.recover(db, storage);
	assert.deepEqual(ids(db), ['seed']);
	assert.equal(b.status(db, 'f1').state, 'rolled-back');
});

test('recovery ALWAYS logs one line, also when nothing was open (a blind spot otherwise)', () => {
	const { db, storage } = site();
	const logs = [];
	const u = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: (o) => logs.push(o), frames: true });
	u.recover(db, storage);
	assert.equal(logs.filter((l) => l.m === 'frame-recover').length, 1, JSON.stringify(logs));
	assert.equal(logs[0].active, 0);
	assert.equal(logs[0].frames, true);
});

test('a frame open logs one line once it is COMMITTED (never for a no-op that took the open back)', () => {
	const { db } = site();
	const logs = [];
	const u = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: (o) => logs.push(o), frames: true });
	u.arm(db, 'f3');
	run(u, db, "UPDATE t SET v = 'x' WHERE v = 'none'");
	assert.equal(logs.filter((l) => l.m === 'frame-open').length, 0);
	run(u, db, "INSERT INTO t (v) VALUES ('A')");
	assert.deepEqual(logs.filter((l) => l.m === 'frame-open').map((l) => [l.req, l.by]), [['f3', 'INSERT t']]);
});

// The lead asked for the frame's OWN rows: x-db-rows counts PHP's statements (their undo-trigger rows
// included), never the frame's own (the open, the close, the history, the log cleared at close).
test('counts.own: the rows the frame itself writes, exactly; a no-op that took its open back adds none', () => {
	const { db } = site();
	const { u } = isolate();
	u.arm(db, 'o1');
	run(u, db, NOOPS[0]);
	assert.equal(u.counts().own, 0, 'the taken-back open is not counted');
	run(u, db, "INSERT INTO t (v) VALUES ('A')");
	run(u, db, "INSERT INTO t (v) VALUES ('B')");
	const atOpen = u.counts().own;
	// open: active 0 -> 1 (1) + the _wp_frame row (1) (+ the undo-state seed row the first time: 1)
	assert.ok(atOpen >= 2 && atOpen <= 3, 'open: ' + atOpen);
	u.end(db);
	// close: active 1 -> 0 (1) + the 2 undo rows cleared (2) + the _wp_frame row updated (1)
	assert.equal(u.counts().own - atOpen, 4, 'close');
});

// The lead's ruling (pf352f point case, 2026-11-14): a request killed after a commit point, with no write
// after it, left its frame row 'open' (frameKeep writes 'open' at a point; nothing was active, so recovery
// had nothing to undo or relabel). Relabel at RECOVERY: a row still 'open' when an isolate starts belongs
// to a request of a dead isolate. That costs a write only after a reset, never on the normal path.
test('RECOVERY relabels a frame left open by a dead isolate (point case): ended-at-reset, never open', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'e1');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	a.u.commitPoint(db, 'ddl');
	assert.equal(a.u.status(db, 'e1').state, 'open', 'the instrument: open while the request runs');
	// The isolate dies here, after the point and before any further write: nothing is active.
	const logs = [];
	const b = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: (o) => logs.push(o), frames: true });
	b.recover(db, storage);
	assert.deepEqual(ids(db), ['seed', 'A'], 'A, before the point, is kept');
	const s = b.status(db, 'e1');
	assert.equal(s.state, 'ended-at-reset');
	assert.equal(s.points, 1);
	assert.equal(s.undone, 0);
	assert.equal(logs.find((l) => l.m === 'frame-recover').relabeled, 1);
});

test('RECOVERY with an active frame: the rolled-back one is labeled rolled-back, an older open one ended-at-reset', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'e2');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	a.u.commitPoint(db, 'ddl'); // e2 left 'open' (its isolate will die below without recovery seeing it)
	// a second isolate never ran recovery for e2 (as if frames were off then): simulate with a later request
	const c = isolate();
	c.u.arm(db, 'e3');
	run(c.u, db, "INSERT INTO t (v) VALUES ('B')");
	isolate().u.recover(db, storage);
	assert.equal(isolate().u.status(db, 'e3').state, 'rolled-back');
	assert.equal(isolate().u.status(db, 'e2').state, 'ended-at-reset');
});

test('a clean request never pays the relabel: recovery with nothing open writes no frame row', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'e4');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	a.u.end(db);
	const b = isolate();
	b.u.recover(db, storage);
	assert.equal(b.u.counts().own, 0, 'no row written by a recovery that found nothing');
	assert.equal(b.u.status(db, 'e4').state, 'kept');
});

// A mutation gap (ROLLBACK TO dropping its own savepoint survived the suite), and the case a seq REUSE
// would break: after ROLLBACK TO p clears the log above p, new rows may take the cleared seqs (they always
// do without AUTOINCREMENT). Savepoints that are still live hold seqs at or below the log's top, so new rows
// are always above every one of them.
test('ROLLBACK TO the same savepoint twice, with writes and an inner savepoint between (seq reuse is safe)', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 's1');
	run(a.u, db, "INSERT INTO t (v) VALUES ('pre')");
	a.u.txnOp(db, storage, { op: 'begin' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('in')");
	a.u.txnOp(db, storage, { op: 'savepoint', name: 'p' });
	run(a.u, db, "INSERT INTO t (v) VALUES ('X')");
	assert.deepEqual(a.u.txnOp(db, storage, { op: 'rollback_to', name: 'p' }), { ok: true, undone: 1 });
	run(a.u, db, "INSERT INTO t (v) VALUES ('Y')"); // may reuse X's seq
	a.u.txnOp(db, storage, { op: 'savepoint', name: 'q' });
	run(a.u, db, "UPDATE t SET v = 'Y2' WHERE v = 'Y'");
	run(a.u, db, "INSERT INTO t (v) VALUES ('Z')");
	assert.deepEqual(a.u.txnOp(db, storage, { op: 'rollback_to', name: 'q' }), { ok: true, undone: 2 });
	assert.deepEqual(ids(db), ['seed', 'pre', 'in', 'Y'], 'q undid Z and the update, Y stays');
	assert.deepEqual(a.u.txnOp(db, storage, { op: 'rollback_to', name: 'p' }), { ok: true, undone: 1 }, 'p is still live after its first ROLLBACK TO');
	assert.deepEqual(ids(db), ['seed', 'pre', 'in']);
	a.u.txnOp(db, storage, { op: 'commit' });
	// The frame still covers all of it: a reset now rolls back to before 'pre'.
	isolate().u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed']);
});

// #577. A framed save's billed rows are total_changes() plus one sqlite_sequence update per undo
// insert. The Durable Object's rowsWritten counts that sequence row; node:sqlite's changes() does not.
// Three covered writes on a warm database: 6 logical rows through the statement (the user row and its
// undo row, each) plus 7 of the frame's own (active on, the frame row, active off, the 3 undo rows
// cleared, the frame row updated) = 13. AUTOINCREMENT adds 3, billed 16. The plain rowid bills 13.
function meteredSite() {
	const tally = { logical: 0, seqWrites: 0 };
	const s = objectSql((delta) => {
		tally.logical += delta.logical;
		tally.seqWrites += delta.seq;
	});
	s.db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
	s.db.exec("INSERT INTO t (v) VALUES ('seed')");
	s.tally = tally;
	return s;
}
test('a framed save bills the logical rows only: no sqlite_sequence write (#577)', () => {
	const { db, tally } = meteredSite();
	const a = isolate();
	a.u.arm(db, 'warm');
	run(a.u, db, "INSERT INTO t (v) VALUES ('w')");
	a.u.end(db);
	const base = { logical: tally.logical, seqWrites: tally.seqWrites, own: a.u.counts().own };
	a.u.arm(db, 'save');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	run(a.u, db, "UPDATE t SET v = 'seed2' WHERE v = 'seed'");
	run(a.u, db, "DELETE FROM t WHERE v = 'A'");
	a.u.end(db);
	const logical = tally.logical - base.logical;
	const seqWrites = tally.seqWrites - base.seqWrites;
	const own = a.u.counts().own - base.own;
	assert.deepEqual(ids(db), ['seed2', 'w'], 'the save kept its writes');
	// billed is what x-db-rows plus the frame's own rows cost. seqWrites is the AUTOINCREMENT tax.
	assert.deepEqual(
		{ billed: logical + seqWrites, logical, seqWrites, own },
		{ billed: 13, logical: 13, seqWrites: 0, own: 7 },
	);
});

// Within one frame that only appends, seq order is insertion order, so newest-first does not need
// AUTOINCREMENT's never-reuse rule. Two updates of one row prove the replay order: oldest-first would
// leave the intermediate value.
test('undo restores the exact pre-request state, newest first (#577)', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'ord');
	run(a.u, db, "UPDATE t SET v = 'X' WHERE v = 'seed'");
	run(a.u, db, "UPDATE t SET v = 'Y' WHERE v = 'X'");
	const logged = [...db.exec('SELECT v1 FROM _wp_undo ORDER BY seq DESC').raw()].map((r) => r[0]);
	assert.deepEqual(logged, ['X', 'seed'], 'restore the intermediate value before the original');
	isolate().u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed']);
});

// After ROLLBACK TO deletes the tail, a plain rowid reuses the cleared seq. The new row is the one
// a later undo applies. AUTOINCREMENT would hand out a fresh seq; the replay does not need that.
test('a cleared undo seq is reused, and the new row is what a later undo applies (#577)', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'reuse');
	run(a.u, db, "INSERT INTO t (v) VALUES ('pre')");
	run(a.u, db, "INSERT INTO t (v) VALUES ('in')");
	a.u.txnOp(db, storage, { op: 'begin' });
	a.u.txnOp(db, storage, { op: 'savepoint', name: 'p' });
	run(a.u, db, "DELETE FROM t WHERE v = 'in'");
	const cleared = db.exec('SELECT MAX(seq) AS s FROM _wp_undo').one().s;
	assert.equal(db.exec('SELECT v1 FROM _wp_undo WHERE seq = ?', cleared).one().v1, 'in');
	assert.deepEqual(a.u.txnOp(db, storage, { op: 'rollback_to', name: 'p' }), { ok: true, undone: 1 });
	run(a.u, db, "DELETE FROM t WHERE v = 'pre'");
	const again = db.exec('SELECT MAX(seq) AS s FROM _wp_undo').one().s;
	const againValue = db.exec('SELECT v1 FROM _wp_undo WHERE seq = ?', again).one().v1;
	assert.equal(again, cleared, 'plain rowid reuses the cleared seq');
	assert.equal(againValue, 'pre');
	assert.deepEqual(a.u.txnOp(db, storage, { op: 'rollback_to', name: 'p' }), { ok: true, undone: 1 });
	assert.deepEqual(ids(db), ['seed', 'pre', 'in'], 'the reused seq undid the new delete, not the old one');
	isolate().u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed'], 'the whole frame still rolls back to the pre-request row');
});

function oldUndo(raw) {
	raw.exec('CREATE TABLE _wp_undo (seq INTEGER PRIMARY KEY AUTOINCREMENT, sql TEXT NOT NULL)');
	raw.exec('CREATE TABLE _wp_undo_state (id INTEGER PRIMARY KEY CHECK (id = 1), active INTEGER NOT NULL)');
	raw.exec('INSERT INTO _wp_undo_state (id, active) VALUES (1, 0)');
}
function undoDdl(raw) {
	return raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '_wp_undo'").get().sql;
}
function sequenceNames(raw) {
	try {
		return raw.prepare('SELECT name FROM sqlite_sequence').all().map((r) => r.name);
	} catch {
		return [];
	}
}
function triggerCount(raw) {
	return raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_wp\\_undo\\_%' ESCAPE '\\'").get().n;
}
function triggerSql(raw) {
	return raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_wp\\_undo\\_%' ESCAPE '\\' ORDER BY name").all().map((r) => r.sql);
}

test('an open frame on the old AUTOINCREMENT table is undone, then the table is rebuilt (#577)', () => {
	const { db, storage, raw } = site();
	oldUndo(raw);
	raw.exec("INSERT INTO t (v) VALUES ('A')");
	const id = raw.prepare("SELECT id FROM t WHERE v = 'A'").get().id;
	raw.prepare('INSERT INTO _wp_undo (sql) VALUES (?)').run(`DELETE FROM "t" WHERE rowid = ${id}`);
	raw.exec('UPDATE _wp_undo_state SET active = 1 WHERE id = 1');
	const rec = isolate().u.recover(db, storage);
	assert.equal(rec.undone, 1);
	assert.deepEqual(ids(db), ['seed'], 'the open frame was undone before the rebuild');
	assert.doesNotMatch(undoDdl(raw), /AUTOINCREMENT/i);
	assert.ok(!sequenceNames(raw).includes('_wp_undo') && !sequenceNames(raw).includes('_wp_undo_old'), 'sqlite_sequence no longer tracks the undo log');
	const b = isolate();
	b.u.arm(db, 'after');
	run(b.u, db, "UPDATE t SET v = 'Z' WHERE v = 'seed'");
	isolate().u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed'], 'triggers on the rebuilt table still undo newest first');
});

test('a non-empty old log is left alone; the rebuild runs once it is empty, and the triggers stay (#577)', () => {
	const { db, storage, raw } = site();
	oldUndo(raw);
	raw.prepare('INSERT INTO _wp_undo (sql) VALUES (?)').run('UPDATE "t" SET "v" = "v" WHERE 0');
	const a = isolate();
	a.u.recover(db, storage);
	assert.match(undoDdl(raw), /AUTOINCREMENT/i, 'a non-empty log is not rebuilt');
	assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM _wp_undo').get().n, 1);
	a.u.arm(db, 'keep');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	assert.equal(triggerCount(raw), 3, 'triggers were installed against the old table');
	a.u.end(db);
	assert.deepEqual(ids(db), ['seed', 'A']);
	assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM _wp_undo').get().n, 0, 'a kept frame clears the log');
	const bodies = triggerSql(raw);
	assert.equal(bodies.length, 3);
	const b = isolate();
	b.u.recover(db, storage);
	assert.doesNotMatch(undoDdl(raw), /AUTOINCREMENT/i);
	assert.deepEqual(triggerSql(raw), bodies, 'the rebuilt table keeps the same trigger bodies; they name _wp_undo');
	assert.ok(!sequenceNames(raw).includes('_wp_undo') && !sequenceNames(raw).includes('_wp_undo_old'));
	b.u.arm(db, 'later');
	run(b.u, db, "UPDATE t SET v = 'Z' WHERE v = 'seed'");
	run(b.u, db, "UPDATE t SET v = 'Y' WHERE v = 'Z'");
	isolate().u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed', 'A']);
});

// The swap is several statements. A throw anywhere between the trigger drop and the recreate must
// leave the OLD table and its triggers, and the next isolate's recover() must migrate cleanly.
// The stub throws on the rename, which is the first statement after the drops.
test('a throw during the undo swap leaves the old table and its triggers; the next recover migrates (#577)', () => {
	const { db, storage, raw } = site();
	oldUndo(raw);
	raw.prepare('INSERT INTO _wp_undo (sql) VALUES (?)').run('UPDATE "t" SET "v" = \'seed\' WHERE 0');
	const a = isolate();
	a.u.recover(db, storage);
	a.u.arm(db, 'prime');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	assert.equal(triggerCount(raw), 3, 'triggers installed against the old table');
	a.u.end(db);
	assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM _wp_undo').get().n, 0);
	assert.match(undoDdl(raw), /AUTOINCREMENT/i);
	const beforeDdl = undoDdl(raw);
	const beforeTriggers = triggerSql(raw);
	const beforeSeq = sequenceNames(raw);
	const realExec = db.exec;
	let dropped = false;
	db.exec = (sql, ...params) => {
		const s = String(sql);
		if (/^\s*DROP TRIGGER\b/i.test(s)) dropped = true;
		if (dropped && /^\s*ALTER TABLE _wp_undo RENAME\b/i.test(s)) throw new Error('swap-cut');
		return realExec(sql, ...params);
	};
	assert.throws(() => isolate().u.recover(db, storage), /swap-cut/);
	db.exec = realExec;
	assert.equal(undoDdl(raw), beforeDdl, 'the old table is still _wp_undo');
	assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '_wp_undo_old'").get().n, 0, 'the rename did not stay');
	assert.deepEqual(triggerSql(raw), beforeTriggers, 'the old triggers are intact');
	assert.deepEqual(sequenceNames(raw), beforeSeq, 'sqlite_sequence was not rewritten');
	const b = isolate();
	b.u.recover(db, storage);
	assert.doesNotMatch(undoDdl(raw), /AUTOINCREMENT/i, 'the next recover migrates');
	assert.deepEqual(triggerSql(raw), beforeTriggers, 'the same trigger bodies come back');
	assert.ok(!sequenceNames(raw).includes('_wp_undo') && !sequenceNames(raw).includes('_wp_undo_old'));
	b.u.arm(db, 'after');
	run(b.u, db, "UPDATE t SET v = 'Z' WHERE v = 'seed'");
	isolate().u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed', 'A'], 'a frame on the migrated table still rolls back');
});

// #684 (P0, measure only): a 201 create was absent after a CONCURRENT request's recovery. Recovery now
// names what it undid: per undone row the table, the op it replays, the rowid, and the request id the row
// was WRITTEN under. Shapes and ids only, never row data. cross counts rows of another request than the
// rolled-back frame's: a cross-request undo shows as cross > 0.
const rowsLine = (logs) => logs.find((o) => o.m === 'frame-recover-rows');
test('#684: recovery logs the table, op, rowid and writer request of each undone row, never values', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'rA');
	run(a.u, db, "INSERT INTO t (v) VALUES ('secretA')");
	run(a.u, db, "UPDATE t SET v = 'secretS' WHERE v = 'seed'");
	// A second request arms while the frame is still open (the interleave #684 suspects).
	a.u.arm(db, 'rB');
	run(a.u, db, "INSERT INTO t (v) VALUES ('secretB')");
	run(a.u, db, "DELETE FROM t WHERE v = 'secretA'");
	const b = isolate();
	b.u.recover(db, storage);
	const l = rowsLine(b.logs);
	assert.ok(l, 'a frame-recover-rows line');
	assert.deepEqual(l.rows, [
		{ t: 't', op: 'insert', rowid: 2, req: 'rB' },
		{ t: 't', op: 'delete', rowid: 3, req: 'rB' },
		{ t: 't', op: 'update', rowid: 1, req: 'rA' },
		{ t: 't', op: 'delete', rowid: 2, req: 'rA' },
	], 'newest first, as replayed');
	assert.equal(l.undone, 4);
	assert.equal(l.frameReq, 'rB', 'the request that the log names: the last writer (#5037)');
	assert.deepEqual(l.byReq, { rA: 2, rB: 2 });
	assert.equal(l.cross, 2, 'rows written under another request than that one');
	assert.equal(b.u.status(db, 'rA').state, 'ended-at-reset', '#5037: a row that the log does not name is not called rolled back');
	assert.ok(!/secret|seed/.test(JSON.stringify(b.logs)), 'no row value in any log line');
});
test('#684: a recovery of one request reports cross 0; a recovery with nothing active logs no rows line', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r1');
	run(a.u, db, "INSERT INTO t (v) VALUES ('x')");
	const b = isolate();
	b.u.recover(db, storage);
	const l = rowsLine(b.logs);
	assert.deepEqual(l.rows, [{ t: 't', op: 'delete', rowid: 2, req: 'r1' }]);
	assert.equal(l.cross, 0);
	const c = isolate();
	c.u.recover(db, storage);
	assert.equal(rowsLine(c.logs), undefined);
});
test('#684: an undo log from a build before the req column is recovered, its rows reported with req null', () => {
	const { db, storage, raw } = site();
	raw.exec('CREATE TABLE _wp_undo (seq INTEGER PRIMARY KEY, sql TEXT NOT NULL)');
	raw.exec('CREATE TABLE _wp_undo_state (id INTEGER PRIMARY KEY CHECK (id = 1), active INTEGER NOT NULL)');
	raw.exec('INSERT INTO _wp_undo_state (id, active) VALUES (1, 1)');
	raw.exec("INSERT INTO t (v) VALUES ('old')");
	raw.exec(`INSERT INTO _wp_undo (sql) VALUES ('DELETE FROM "t" WHERE rowid = 2')`);
	const b = isolate();
	b.u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed']);
	assert.deepEqual(rowsLine(b.logs).rows, [{ t: 't', op: 'delete', rowid: 2, req: null }]);
	// The next frame on this database writes the req column (added on first use).
	b.u.arm(db, 'r9');
	run(b.u, db, "INSERT INTO t (v) VALUES ('n')");
	const c = isolate();
	c.u.recover(db, storage);
	assert.deepEqual(rowsLine(c.logs).rows, [{ t: 't', op: 'delete', rowid: 2, req: 'r9' }]);
});
test('#684: the writer tag costs a state write only when the writing request changes', () => {
	const { db } = site();
	const a = isolate();
	a.u.arm(db, 'rA');
	run(a.u, db, "INSERT INTO t (v) VALUES ('1')");
	const own1 = a.u.counts().own;
	run(a.u, db, "INSERT INTO t (v) VALUES ('2')");
	assert.equal(a.u.counts().own, own1, 'same request: no extra write');
	a.u.arm(db, 'rB');
	run(a.u, db, "INSERT INTO t (v) VALUES ('3')");
	assert.equal(a.u.counts().own, own1 + 1, 'a new writer: one state update');
});

test('#794 rollbackFrame: a reset-class failure in a SURVIVING isolate rolls the frame back now, as recover() would', () => {
	const { db, storage } = site();
	const ran = [];
	const a = isolate();
	a.u.arm(db, 'r794');
	run(a.u, db, "UPDATE t SET v = 'the-default' WHERE v = 'seed'");
	run(a.u, db, "INSERT INTO t (v) VALUES ('B')");
	a.u.defer(() => ran.push('l2'));
	const rb = a.u.rollbackFrame(db, storage);
	assert.deepEqual({ undone: rb.undone, points: rb.points, req: rb.req }, { undone: 2, points: 0, req: 'r794' });
	assert.deepEqual(ids(db), ['seed'], 'the overwrite and the insert are both undone, in the same isolate');
	assert.equal(a.u.frameOpen(), false);
	a.u.end(db); // the request ends as usual
	assert.deepEqual({ ...a.u.status(db, 'r794'), t: 0 }, { req: 'r794', state: 'rolled-back', points: 0, kinds: '', undone: 2, t: 0 }, 'end() does not mark it kept again; /_frame proves it');
	assert.deepEqual(ran, [], 'its deferred work (L2 sets) never runs');
	const b = isolate();
	b.u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed'], 'a later recovery has nothing left to undo');
	assert.equal(a.u.rollbackFrame(db, storage), null, 'no frame open: nothing to roll back');
});

test('#794 a rollbackFrame that THROWS (its undo meets the same ceiling) is never kept: the frame stays for recover()', () => {
	const { db, storage } = site();
	const ran = [];
	const a = isolate();
	a.u.arm(db, 'r794x');
	run(a.u, db, "UPDATE t SET v = 'the-default' WHERE v = 'seed'");
	a.u.defer(() => ran.push('l2'));
	// The undo runs, then the storage fails inside the same transaction: SQLite takes the whole of it back.
	const ceiling = { transactionSync: (fn) => storage.transactionSync(() => { fn(); throw new Error("Durable Object's isolate exceeded its memory limit and was reset."); }) };
	assert.throws(() => a.u.rollbackFrame(db, ceiling), /memory limit/);
	assert.deepEqual(ids(db), ['the-default'], 'the failed undo changed nothing');
	a.u.end(db, storage); // the request ends as usual (txnEnd)
	assert.equal(a.u.status(db, 'r794x').state, 'open', 'end() did NOT mark it kept');
	assert.equal(db.exec('SELECT active FROM _wp_undo_state WHERE id = 1').one().active, 1, 'stored active stays 1, so a recovery sees it');
	assert.ok(db.exec('SELECT COUNT(*) AS c FROM _wp_undo').one().c > 0, 'its undo rows are still there');
	assert.deepEqual(ran, [], 'its deferred work (L2 sets) never runs');
	// The next request in THIS isolate recovers first (txnRecover runs on every request): it is rolled back now.
	const r = a.u.recover(db, storage);
	assert.equal(r && r.req, 'r794x');
	assert.deepEqual(ids(db), ['seed'], 'the derived write is gone');
	assert.equal(a.u.status(db, 'r794x').state, 'rolled-back');
	assert.equal(a.u.recover(db, storage), null, 'and recover() is once per isolate again');
});

test('#794 a recover() whose undo throws is tried again by the next request, never marked done', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r794y');
	run(a.u, db, "UPDATE t SET v = 'the-default' WHERE v = 'seed'"); // the isolate dies here: the frame stays open
	const b = isolate();
	const ceiling = { transactionSync: (fn) => storage.transactionSync(() => { fn(); throw new Error('SQLITE_FULL: database or disk is full'); }) };
	assert.throws(() => b.u.recover(db, ceiling), /SQLITE_FULL/);
	assert.equal(db.exec('SELECT active FROM _wp_undo_state WHERE id = 1').one().active, 1, 'still visible to a recovery');
	assert.equal(b.u.recover(db, storage).req, 'r794y', 'the next request retries it');
	assert.deepEqual(ids(db), ['seed']);
});

// #809: a stranded frame (a failed rollback, then a failed recovery) must not have later writes land under it.
const ceiling809 = (storage) => ({ transactionSync: (fn) => storage.transactionSync(() => { fn(); throw new Error("Durable Object's isolate exceeded its memory limit and was reset."); }) });
function strand809() {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r-bad');
	run(a.u, db, "UPDATE t SET v = 'derived' WHERE v = 'seed'");
	assert.throws(() => a.u.rollbackFrame(db, ceiling809(storage)));
	a.u.end(db, storage);
	assert.throws(() => a.u.recover(db, ceiling809(storage))); // the next request: the recovery fails as well
	const undoRows = db.exec('SELECT COUNT(*) AS c FROM _wp_undo').one().c;
	return { db, storage, a, undoRows };
}
const intact809 = (db, undoRows) => {
	assert.deepEqual(db.exec('SELECT active, req FROM _wp_undo_state WHERE id = 1').one(), { active: 1, req: 'r-bad' }, 'the stranded frame is still stored open');
	assert.equal(db.exec('SELECT COUNT(*) AS c FROM _wp_undo').one().c, undoRows, 'its undo rows untouched');
};
const recovered809 = (a, db, storage) => {
	assert.equal(a.u.recover(db, storage).req, 'r-bad', 'a recovery that succeeds rolls the stranded frame back');
	assert.deepEqual(ids(db), ['seed'], 'the derived write is gone');
	assert.equal(a.u.stranded(), false, 'and writes may proceed');
};

test('#809 P2: an UNARMED writer (the cron alarm) under a stranded frame is refused, never logged under it', () => {
	const { db, storage, a, undoRows } = strand809();
	assert.throws(() => run(a.u, db, "INSERT INTO t (v) VALUES ('cron-write')"), /stranded/);
	assert.equal(a.u.stranded(), true, 'the gate index.js reads (the 503, the cron deferral)');
	assert.deepEqual(ids(db), ['derived'], 'the write did not land');
	intact809(db, undoRows);
	recovered809(a, db, storage);
	run(a.u, db, "INSERT INTO t (v) VALUES ('cron-write')");
	assert.equal(a.u.recover(db, storage), null);
	assert.deepEqual(ids(db), ['seed', 'cron-write'], 'after the recovery the write lands, and no later recovery erases it');
});

test('#809 P1: a FRAMED request under a stranded frame is refused, so its end() cannot wipe the stranded undo', () => {
	const { db, storage, a, undoRows } = strand809();
	a.u.arm(db, 'r-shopper');
	assert.throws(() => run(a.u, db, "INSERT INTO t (v) VALUES ('order')"), /stranded/);
	a.u.end(db, storage);
	assert.deepEqual(ids(db), ['derived']);
	intact809(db, undoRows);
	assert.notEqual(a.u.status(db, 'r-shopper') && a.u.status(db, 'r-shopper').state, 'kept', 'no frame of it was kept');
	recovered809(a, db, storage);
});

test('#809 P3: a commit point or a PHP transaction under a stranded frame cannot wipe the stranded undo', () => {
	const { db, storage, a, undoRows } = strand809();
	a.u.arm(db, 'r-shopper');
	a.u.commitPoint(db, 'http');
	assert.equal(a.u.txnOp(db, storage, { op: 'begin' }).ok, false, 'BEGIN is refused');
	assert.equal(a.u.txnOp(db, storage, { op: 'commit' }).ok, true, 'a COMMIT with nothing open does nothing');
	assert.throws(() => run(a.u, db, 'CREATE TABLE n809 (id INTEGER PRIMARY KEY)'), /stranded/, 'DDL (an implicit commit point) is refused');
	a.u.end(db, storage);
	intact809(db, undoRows);
	recovered809(a, db, storage);
});

test('#809 a stranded frame refuses writes only: reads still run (the Worker gate answers the request first)', () => {
	const { db, a } = strand809();
	assert.deepEqual(run(a.u, db, 'SELECT v FROM t').toArray(), [{ v: 'derived' }]);
});

test('#809 the undo-failure seam strands a frame through rollbackFrame and recover() only, never a PHP ROLLBACK', () => {
	const { db, storage } = site();
	let on = true;
	const logs = [];
	const u = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: (o) => logs.push(o), frames: true, undoFault: () => (on ? 'injected reset' : null) });
	u.arm(db, 'r-seam');
	assert.equal(u.txnOp(db, storage, { op: 'begin' }).ok, true);
	run(u, db, "INSERT INTO t (v) VALUES ('in-txn')");
	assert.equal(u.txnOp(db, storage, { op: 'rollback' }).ok, true, 'a PHP ROLLBACK is never faulted');
	assert.deepEqual(ids(db), ['seed']);
	run(u, db, "UPDATE t SET v = 'derived' WHERE v = 'seed'");
	assert.throws(() => u.rollbackFrame(db, storage), /injected reset/);
	assert.deepEqual(ids(db), ['derived'], 'the faulted undo applied nothing');
	u.end(db, storage);
	assert.throws(() => u.recover(db, storage), /injected reset/);
	assert.equal(u.stranded(), true);
	on = false;
	assert.equal(u.recover(db, storage).req, 'r-seam');
	assert.deepEqual(ids(db), ['seed']);
	assert.equal(u.stranded(), false);
});

test('#794 rollbackFrame stops at a commit point: what was kept at the point stays kept, and it is not proof of "nothing saved"', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'r794p');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	run(a.u, db, 'CREATE TABLE n2 (id INTEGER PRIMARY KEY, w TEXT)');
	run(a.u, db, "INSERT INTO n2 (w) VALUES ('N')");
	const rb = a.u.rollbackFrame(db, storage);
	assert.equal(rb.points, 1);
	assert.deepEqual(ids(db), ['seed', 'A'], 'before the DDL: kept');
	assert.equal(db.exec('SELECT COUNT(*) AS c FROM n2').one().c, 0, 'after it: undone');
	assert.equal(a.u.status(db, 'r794p').state, 'rolled-back');
	assert.equal(a.u.status(db, 'r794p').points, 1, 'a point passed, so frameProvesRollback is false and the answer stays "may have been saved"');
});

const ACT = 'UPDATE `wp_options` SET `option_value` = ? WHERE `option_name` = ?';
const PLUGIN = 'active:gutenberg-test-plugins/default-post-content.php';

function optionsDb() {
	const s = site();
	s.db.exec('CREATE TABLE wp_options (option_id INTEGER PRIMARY KEY, option_name TEXT UNIQUE, option_value TEXT, autoload TEXT)');
	s.db.exec("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('active_plugins', 'inactive', 'yes')");
	s.db.exec("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('blogname', 'Demo', 'yes')");
	return s;
}
function opt(db, name) {
	const rows = [...db.exec('SELECT option_value FROM wp_options WHERE option_name = ?', name).raw()];
	return rows.length ? rows[0][0] : null;
}

test('#938 pluginStatusWrite reads option_name, not a value that equals the same string', () => {
	const upd = 'UPDATE `wp_options` SET `option_value` = ? WHERE `option_name` = ?';
	assert.deepEqual(pluginStatusWrite(upd, [PLUGIN, 'active_plugins']), { table: 'wp_options', key: 'active_plugins' });
	assert.equal(pluginStatusWrite(upd, ['active_plugins', 'blogname']), null, 'the value is not the option name');
	assert.deepEqual(
		pluginStatusWrite('UPDATE `wp_options` SET `option_value` = ?, `autoload` = ? WHERE `option_name` = ?', [PLUGIN, 'yes', 'active_sitewide_plugins']),
		{ table: 'wp_options', key: 'active_sitewide_plugins' },
	);
	assert.deepEqual(
		pluginStatusWrite("UPDATE wp_options SET option_value = 'x' WHERE option_name = 'active_plugins'", []),
		{ table: 'wp_options', key: 'active_plugins' },
	);
	assert.deepEqual(
		pluginStatusWrite('INSERT INTO `wp_options` (`option_name`, `option_value`, `autoload`) VALUES (?, ?, ?)', ['active_plugins', PLUGIN, 'yes']),
		{ table: 'wp_options', key: 'active_plugins' },
	);
	assert.equal(pluginStatusWrite('UPDATE wp_posts SET post_title = ? WHERE ID = ?', [PLUGIN, '1']), null);
	assert.equal(pluginStatusWrite('SELECT option_value FROM wp_options WHERE option_name = ?', ['active_plugins']), null);
});

test('#938 activate then write-loss: the plugin is inactive, and a commit point still keeps every other row', () => {
	const { db, storage } = optionsDb();
	const a = isolate();
	a.u.arm(db, 'r938');
	run(a.u, db, ACT, PLUGIN, 'active_plugins');
	run(a.u, db, ACT, 'Dirty', 'blogname');
	run(a.u, db, ACT, 'active_plugins', 'blogname'); // a value equal to the key must not be treated as plugin status
	a.u.commitPoint(db, 'http');
	run(a.u, db, "INSERT INTO t (v) VALUES ('after')");
	const rb = a.u.rollbackFrame(db, storage);
	assert.equal(rb.points, 1, 'the commit point still counts');
	assert.equal(opt(db, 'active_plugins'), 'inactive', 'the activate did not stick');
	assert.equal(opt(db, 'blogname'), 'active_plugins', 'the other option stayed kept');
	assert.deepEqual(ids(db), ['seed'], 'the write after the commit point is undone');
	assert.equal(a.u.status(db, 'r938').state, 'rolled-back');
	assert.equal(a.u.status(db, 'r938').points, 1, 'not proof that nothing was saved');
	a.u.end(db, storage);
	assert.equal(opt(db, 'active_plugins'), 'inactive', 'end() does not put the plugin back');
});

test('#938 a killed activate is inactive after recover, including after a commit point', () => {
	const { db, storage } = optionsDb();
	const a = isolate();
	a.u.arm(db, 'r938k');
	run(a.u, db, ACT, PLUGIN, 'active_plugins');
	run(a.u, db, ACT, 'Dirty', 'blogname');
	a.u.commitPoint(db, 'http');
	// The isolate dies. end() never runs. The next isolate recovers first.
	const b = isolate();
	b.u.recover(db, storage);
	assert.equal(opt(db, 'active_plugins'), 'inactive');
	assert.equal(opt(db, 'blogname'), 'Dirty');
});

test('#938 a finished activate stays active, and a later recovery does not undo it', () => {
	const { db, storage } = optionsDb();
	const a = isolate();
	a.u.arm(db, 'r938ok');
	run(a.u, db, ACT, PLUGIN, 'active_plugins');
	a.u.commitPoint(db, 'http');
	a.u.end(db, storage);
	assert.equal(opt(db, 'active_plugins'), PLUGIN);
	assert.equal(a.u.status(db, 'r938ok').state, 'kept');
	const b = isolate();
	b.u.recover(db, storage);
	assert.equal(opt(db, 'active_plugins'), PLUGIN, 'recovery must not deactivate a finished request');
});

test('#938 an inserted active_plugins row does not survive write-loss', () => {
	const { db, storage } = site();
	db.exec('CREATE TABLE wp_options (option_id INTEGER PRIMARY KEY, option_name TEXT UNIQUE, option_value TEXT, autoload TEXT)');
	const a = isolate();
	a.u.arm(db, 'r938i');
	run(a.u, db, 'INSERT INTO `wp_options` (`option_name`, `option_value`, `autoload`) VALUES (?, ?, ?)', 'active_plugins', PLUGIN, 'yes');
	a.u.commitPoint(db, 'http');
	a.u.rollbackFrame(db, storage);
	assert.equal(opt(db, 'active_plugins'), null, 'the insert is removed');
});

test('#938 index.js passes statement params so a plugin status write can be held', () => {
	const src = engineSrc();
	assert.match(src, /dbState\.undoLog\.statement\(db, dbState\.sqlStorage, m\.sql, run, params\)/);
});

test('#954 a commit point must not publish an options-cache set taken during a plugin hold', async () => {
	const { db, storage } = optionsDb();
	const a = isolate();
	const ran = [];
	a.u.arm(db, 'r954');
	run(a.u, db, ACT, PLUGIN, 'active_plugins');
	assert.equal(a.u.defer(() => ran.push('plain')), true);
	assert.equal(a.u.defer(() => ran.push('options'), true), true, 'the options set is held');
	a.u.commitPoint(db, 'http');
	assert.deepEqual(ran, ['plain'], 'a commit point publishes an ordinary cache set only');
	assert.equal(opt(db, 'active_plugins'), PLUGIN, 'the row stays new until restore');
	const rb = a.u.rollbackFrame(db, storage);
	assert.equal(rb, null, 'the commit point already closed the segment');
	assert.equal(opt(db, 'active_plugins'), 'inactive', 'write-loss puts the old plugin status back');
	assert.deepEqual(ran, ['plain'], 'write-loss does not publish the held set');
	assert.equal(a.optionsDrops.length, 1, 'restore drops the options cache');
	a.u.end(db, storage);
	assert.deepEqual(ran, ['plain'], 'end() after restore does not publish the held set');
	assert.equal(opt(db, 'active_plugins'), 'inactive');
});

test('#954 a finished activate publishes the held options cache and keeps the plugin', () => {
	const { db, storage } = optionsDb();
	const a = isolate();
	const ran = [];
	a.u.arm(db, 'r954ok');
	run(a.u, db, ACT, PLUGIN, 'active_plugins');
	a.u.defer(() => ran.push('options'), true);
	a.u.commitPoint(db, 'http');
	assert.deepEqual(ran, []);
	a.u.end(db, storage);
	assert.deepEqual(ran, ['options'], 'the request end publishes the held set');
	assert.equal(opt(db, 'active_plugins'), PLUGIN);
	assert.equal(a.optionsDrops.length, 0, 'a finish does not drop the cache');
});

test('#954 recovery after a commit point restores the plugin and drops the options cache', () => {
	const { db, storage } = optionsDb();
	const a = isolate();
	a.u.arm(db, 'r954k');
	run(a.u, db, ACT, PLUGIN, 'active_plugins');
	a.u.defer(() => {}, true);
	a.u.commitPoint(db, 'http');
	const b = isolate();
	b.u.recover(db, storage);
	assert.equal(opt(db, 'active_plugins'), 'inactive');
	assert.equal(b.optionsDrops.length, 1, 'the next isolate drops the options cache');
});

test('#954 index.js holds options cache sets and rolls a thrown activate back', () => {
	const src = engineSrc();
	assert.match(src, /pluginStatusHeld\(\)/);
	assert.match(src, /defer\(doSet, hold, key\)/);
	assert.match(src, /function dropOptionsGroup\(/);
	assert.match(src, /await txnRecover\(/);
	const c = src.indexOf('if (e && e.bootRefused) throw e;');
	const ret = src.indexOf("return new Response('internal error'", c);
	assert.ok(c > 0 && ret > c, 'the thrown-request catch is present');
	assert.match(src.slice(c, ret), /undoFrame\(\)/, 'a thrown activate rolls the hold back before end() keeps the frame');
	assert.match(src, /const undoFrame = .*rollbackFrame\(/);
});

// #1039: a media upload rolled back by its frame kept its R2 files (the file outlived its attachment row, and held its
// name: the next upload became name-1). The undo log now records the R2 keys an armed request CREATES (index.js asks
// r2Created only for a key that did not exist), so a proven rollback can delete them; a kept request forgets them.
test('#1039 rollbackFrame returns the R2 keys its request created; r2Forget clears them', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'u1');
	assert.equal(a.u.r2Created(db, 'uploads/2026/11/x.png'), true);
	run(a.u, db, "INSERT INTO t (v) VALUES ('attachment')");
	assert.equal(a.u.r2Created(db, 'uploads/2026/11/x-150x150.png'), true);
	const rb = a.u.rollbackFrame(db, storage);
	assert.deepEqual(ids(db), ['seed'], 'the row is undone');
	assert.deepEqual([...rb.r2].sort(), ['uploads/2026/11/x-150x150.png', 'uploads/2026/11/x.png'], 'and the files it made are named for deletion');
	a.u.r2Deleted(db, 'u1');
	assert.deepEqual(a.u.r2Keys(db, 'u1'), []);
});

test('#1039 a key recorded before the first write still belongs to the frame (the file is put before its row)', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'u2');
	a.u.r2Created(db, 'uploads/f.png'); // no frame open yet
	assert.equal(a.u.frameOpen(), false);
	run(a.u, db, "INSERT INTO t (v) VALUES ('attachment')");
	const b = isolate();
	const r = b.u.recover(db, storage); // the isolate died: the next one recovers
	assert.deepEqual(ids(db), ['seed']);
	assert.deepEqual(r.r2, ['uploads/f.png'], 'recover names the dead request files too');
});

test('#1039 a request that FINISHES keeps its files: end() forgets the keys, and a later recovery names none', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'u3');
	a.u.r2Created(db, 'uploads/kept.png');
	run(a.u, db, "INSERT INTO t (v) VALUES ('attachment')");
	a.u.end(db);
	assert.deepEqual(a.u.r2Keys(db, 'u3'), []);
	const b = isolate();
	assert.equal(b.u.recover(db, storage), null, 'nothing to recover');
	assert.deepEqual(ids(db), ['seed', 'attachment']);
});

test('#1039 a commit point forgets the keys before it (a kept row may point at them; a row without its file is worse)', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'u4');
	a.u.r2Created(db, 'uploads/before.png');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	a.u.commitPoint(db, 'r2-copy');
	a.u.r2Created(db, 'uploads/after.png');
	run(a.u, db, "INSERT INTO t (v) VALUES ('B')");
	const rb = a.u.rollbackFrame(db, storage);
	assert.deepEqual(ids(db), ['seed', 'A'], 'only the segment after the point is undone');
	assert.deepEqual(rb.r2, [], 'a file made after the point is not named either: a kept row can come to name it (#4997)');
	assert.equal(a.u.status(db, 'u4').state, 'files-left');
});

test('#1039 nothing is recorded unarmed or with frames off; the record table has no undo trigger', () => {
	const { db } = site();
	const off = isolate(false);
	off.u.arm(db, 'u5');
	assert.equal(off.u.r2Created(db, 'uploads/off.png'), false, 'frames off');
	const a = isolate();
	assert.equal(a.u.r2Created(db, 'uploads/unarmed.png'), false, 'not armed');
	a.u.arm(db, 'u6');
	a.u.r2Created(db, 'uploads/t.png');
	run(a.u, db, "INSERT INTO t (v) VALUES ('A')");
	const trig = [...db.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = '_wp_frame_r2'").raw()];
	assert.deepEqual(trig, [], 'a rollback never erases its own record');
});

test('a reset reading the frame marker must block writes until the same isolate retries recovery', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'interrupted');
	run(a.u, db, "UPDATE t SET v = 'partial'");
	const b = isolate();
	const broken = { ...db, exec(sql, ...args) {
		if (sql.startsWith('SELECT active FROM _wp_undo_state')) throw new Error('storage reset');
		return db.exec(sql, ...args);
	} };
	assert.throws(() => b.u.recover(broken, storage), /storage reset/);
	assert.equal(b.u.stranded(), true);
	assert.throws(() => run(b.u, db, "INSERT INTO t (v) VALUES ('late')"), /stranded/);
	assert.equal(b.u.recover(db, storage).undone, 1);
	assert.equal(b.u.stranded(), false);
	assert.deepEqual(ids(db), ['seed']);
	assert.equal(b.u.status(db, 'interrupted').state, 'rolled-back');
	assert.equal(b.u.recover(db, storage), null);
});

test('a fresh site can recover and a failed schema check remains retryable', () => {
	const { db, storage } = site();
	const { u } = isolate();
	const unavailable = { exec() { throw new Error('storage offline'); } };
	assert.throws(() => u.recover(unavailable, storage), /storage offline/);
	assert.equal(u.stranded(), true);
	assert.equal(u.recover(db, storage), null);
	assert.equal(u.stranded(), false);
	u.arm(db, 'first-write');
	run(u, db, "UPDATE t SET v = 'new'");
	assert.equal(u.frameOpen(), true);
});

test('an existing undo table with a missing state row cannot masquerade as first boot', () => {
	const { db, storage } = site();
	const a = isolate();
	a.u.arm(db, 'missing-marker');
	run(a.u, db, "UPDATE t SET v = 'partial'");
	db.exec('DELETE FROM _wp_undo_state');
	const b = isolate();
	assert.throws(() => b.u.recover(db, storage));
	assert.equal(b.u.stranded(), true);
	assert.equal(db.exec('SELECT COUNT(*) AS n FROM _wp_undo').one().n, 1);
});

for (const replace of [false, true]) {
	test('#3826: restore and restart before the first write, replace=' + replace, async () => {
		const source = site();
		const { u } = isolate();
		u.arm(source.db, 'finished');
		run(u, source.db, "UPDATE t SET v = 'saved'");
		u.end(source.db, source.storage);
		const chunks = [];
		await dumpTo({ async write(bytes) { chunks.push(bytes); }, async close() {} }, {}, 'object', { sqlDb: source.db });
		const text = Buffer.concat(chunks).toString();
		assert.doesNotMatch(text, /_wp_frame|_wp_undo/); // #4984: the frame tables are not data either
		const target = replace ? source : objectSql();
		assert.ok(importInto(target.db, target.storage, text, replace, false).end.end);
		const next = isolate().u;
		await txnRecover(target.db, target.storage, () => next);
		assert.equal(next.stranded(), false);
		assert.deepEqual(ids(target.db), ['saved']);
		next.arm(target.db, 'after-restore');
		run(next, target.db, "UPDATE t SET v = 'pending'");
		assert.equal(next.frameOpen(), true);
		assert.equal(isolate().u.recover(target.db, target.storage).undone, 1);
		assert.deepEqual(ids(target.db), ['saved']);
	});
}

for (const missing of ['_wp_undo_state', '_wp_undo']) {
	test('#3826: incomplete undo schema refuses recovery with no marker and missing ' + missing, () => {
		const { db, storage } = site();
		const { u } = isolate();
		u.arm(db, 'partial');
		run(u, db, "UPDATE t SET v = 'pending'");
		db.exec('DELETE FROM _wp_undo_state');
		db.exec('DROP TABLE ' + missing);
		const next = isolate().u;
		assert.throws(() => next.recover(db, storage));
		assert.equal(next.stranded(), true);
		assert.throws(() => run(next, db, "UPDATE t SET v = 'late'"), /stranded/);
	});
}

test('#4162 displacesRows: the statements that delete the rows they displace, and no value or function named replace', () => {
	for (const q of ["REPLACE INTO t VALUES (1)", ' replace  into `t` (a) values (1)', 'INSERT OR REPLACE INTO t VALUES (1)', 'UPDATE OR REPLACE t SET a = 1', 'WITH x AS (SELECT 1) REPLACE INTO t SELECT * FROM x', 'REPLACE /* c */ INTO t VALUES (1)', "REPLACE INTO t VALUES ('it''s')"]) assert.equal(displacesRows(q), true, q);
	for (const q of ["UPDATE t SET v = REPLACE(v, 'a', 'b')", "INSERT INTO t VALUES ('replace into t')", "UPDATE t SET v = 'x or replace y'", 'INSERT OR IGNORE INTO t VALUES (1)', 'UPDATE `or replace` SET a = 1', 'INSERT INTO t VALUES (1) ON CONFLICT DO UPDATE SET v = 1', 'SELECT 1', '', null]) assert.equal(displacesRows(q), false, String(q));
});

const REPLACES = {
	'REPLACE INTO, primary key': ['CREATE TABLE r (k TEXT PRIMARY KEY, v TEXT)', "REPLACE INTO r (k, v) VALUES ('a', 'new')"],
	'INSERT OR REPLACE, unique key': ['CREATE TABLE r (id INTEGER PRIMARY KEY, k TEXT UNIQUE, v TEXT)', "INSERT OR REPLACE INTO r (k, v) VALUES ('a', 'new')"],
	'one REPLACE that displaces two rows': ['CREATE TABLE r (id INTEGER PRIMARY KEY, k TEXT UNIQUE, v TEXT)', "REPLACE INTO r (id, k, v) VALUES (2, 'a', 'new')"],
	'REPLACE after an update in the same request': ['CREATE TABLE r (k TEXT PRIMARY KEY, v TEXT)', "UPDATE r SET v = 'mid'", "REPLACE INTO r (k, v) VALUES ('a', 'new')", "REPLACE INTO r (k, v) VALUES ('a', 'newer')"],
};
for (const [name, [ddl, ...writes]] of Object.entries(REPLACES)) {
	const setup = () => { const { db } = site(); db.exec(ddl); db.exec("INSERT INTO r (k, v) VALUES ('a', 'old')"); db.exec("INSERT INTO r (k, v) VALUES ('b', 'other')"); return db; };
	const all = (db) => [...db.exec('SELECT rowid, * FROM r ORDER BY rowid').raw()].map((r) => [...r]);
	for (const how of ['the frame rollback', 'recovery in a new isolate', "PHP's ROLLBACK"]) test(`#4162 ${name}: ${how} restores every row that was there before`, () => {
		const db = setup();
		const before = all(db);
		const { u } = isolate();
		u.recover(db, db.storage);
		u.arm(db, 'r1');
		if (how === "PHP's ROLLBACK") assert.equal(u.txnOp(db, db.storage, { op: 'begin' }).ok, true);
		for (const q of writes) run(u, db, q);
		assert.notDeepEqual(all(db), before);
		if (how === 'the frame rollback') u.rollbackFrame(db, db.storage);
		else if (how === 'recovery in a new isolate') isolate().u.recover(db, db.storage);
		else assert.equal(u.txnOp(db, db.storage, { op: 'rollback' }).ok, true);
		assert.deepEqual(all(db), before);
	});
}

test('#4162 the setting is on for the REPLACE only: off after it, off after one that fails, and the reply is the same', () => {
	const { db } = site();
	db.exec('CREATE TABLE r (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
	db.exec("INSERT INTO r VALUES ('a', 'old')");
	const on = () => db.exec('PRAGMA recursive_triggers').one().recursive_triggers;
	const { u } = isolate();
	u.arm(db, 'r1');
	const q = "REPLACE INTO r VALUES ('a', 'new')";
	assert.equal(reply(db, q, run(u, db, q)).changes, 1);
	assert.equal(on(), 0);
	assert.throws(() => run(u, db, "REPLACE INTO r VALUES ('a', NULL)"), /NOT NULL/);
	assert.equal(on(), 0);
});

test("#4162 a site's own trigger that updates its own table does not call itself, in a request with a REPLACE", () => {
	const { db } = site();
	db.exec('CREATE TABLE r (k TEXT PRIMARY KEY, v TEXT, n INTEGER DEFAULT 0)');
	db.exec('CREATE TRIGGER r_touch AFTER UPDATE ON r BEGIN UPDATE r SET n = n + 1 WHERE k = new.k; END');
	db.exec("INSERT INTO r (k, v) VALUES ('a', 'old')");
	const { u } = isolate();
	u.arm(db, 'r1');
	run(u, db, "REPLACE INTO r (k, v) VALUES ('a', 'new')");
	run(u, db, "UPDATE r SET v = 'replace into' WHERE k = 'a'");
	assert.equal(db.exec("SELECT n FROM r WHERE k = 'a'").one().n, 1);
});

// #4164. In each: the state before is good, the state after the writes is good, and a state between two rows of the replay is not.
const FK_PARENT = ['CREATE TABLE p (id INTEGER PRIMARY KEY, v)', 'CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id))', "INSERT INTO p VALUES (1, 'old')", 'INSERT INTO c VALUES (10, 1)'];
const fkTree = (action = '') => [`CREATE TABLE p (id INTEGER PRIMARY KEY, v INTEGER REFERENCES p(id) ${action})`, 'CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER)'];
const FKS = {
	'REPLACE of a referenced parent': [FK_PARENT, "REPLACE INTO p VALUES (1, 'new')"],
	'REPLACE of a parent, ON DELETE CASCADE': [FK_PARENT.map((q) => q.replace('p(id))', 'p(id) ON DELETE CASCADE)')), "REPLACE INTO p VALUES (1, 'new')"],
	'REPLACE of a parent, ON DELETE SET NULL': [FK_PARENT.map((q) => q.replace('p(id))', 'p(id) ON DELETE SET NULL)')), "REPLACE INTO p VALUES (1, 'new')"],
	'one DELETE of a tree that references itself': [[...fkTree(), 'INSERT INTO p VALUES (1, NULL), (2, 1), (3, 2)'], 'DELETE FROM p'],
	'one INSERT of a tree, child first': [fkTree(), 'INSERT INTO p VALUES (2, 1), (1, NULL)'],
	'one INSERT of a tree, child first, ON DELETE RESTRICT': [fkTree('ON DELETE RESTRICT'), 'INSERT INTO p VALUES (2, 1), (1, NULL)'],
};
const fkRows = (db) => ['p', 'c'].map((t) => [...db.exec(`SELECT * FROM ${t} ORDER BY id`).raw()].map((r) => [...r]));
const deferred = (db) => db.exec('PRAGMA defer_foreign_keys').one().defer_foreign_keys;
function fkSite(ddl) {
	const s = site();
	for (const q of ddl) s.db.exec(q);
	const { u } = isolate();
	u.recover(s.db, s.storage);
	u.arm(s.db, 'r1');
	return { ...s, u };
}
const FK_HOW = {
	'the frame rollback': (u, db) => u.rollbackFrame(db, db.storage),
	'recovery in a new isolate': (u, db) => isolate().u.recover(db, db.storage),
	"PHP's ROLLBACK": (u, db) => assert.deepEqual(u.txnOp(db, db.storage, { op: 'rollback' }).ok, true),
	"PHP's ROLLBACK TO": (u, db) => assert.deepEqual(u.txnOp(db, db.storage, { op: 'rollback_to', name: 'p' }).ok, true),
	'a close with a PHP transaction left open': (u, db) => u.end(db, db.storage),
};
for (const [name, [ddl, write]] of Object.entries(FKS)) for (const [how, back] of Object.entries(FK_HOW)) {
	test(`#4164 ${name}: ${how} restores every row`, () => {
		const { db, u } = fkSite(ddl);
		const before = fkRows(db);
		if (/PHP/.test(how)) assert.equal(u.txnOp(db, db.storage, { op: 'begin' }).ok, true);
		if (/TO$/.test(how)) assert.equal(u.txnOp(db, db.storage, { op: 'savepoint', name: 'p' }).ok, true);
		run(u, db, write);
		assert.notDeepEqual(fkRows(db), before, 'the instrument: the write changed the rows');
		back(u, db);
		assert.deepEqual(fkRows(db), before);
		assert.equal(u.stranded(), false);
		assert.equal(deferred(db), 0);
	});
}

// A Durable Object holds the rollback and the statements after it in ONE outer transaction, where the setting would last.
test('#4164 the checks wait for the replay only: a bad write after it, in the same outer transaction, is refused at once', () => {
	const { db, raw, u } = fkSite(FK_PARENT);
	raw.exec('BEGIN');
	run(u, db, "REPLACE INTO p VALUES (1, 'new')");
	u.rollbackFrame(db, db.storage);
	assert.equal(raw.isTransaction, true, 'the instrument: the outer transaction is still open');
	assert.throws(() => db.exec('INSERT INTO c VALUES (11, 99)'), /FOREIGN KEY/);
	raw.exec('COMMIT');
	assert.deepEqual(fkRows(db), [[[1, 'old']], [[10, 1]]]);
});

test('#4164 a replay that fails turns the setting off too, and a setting that was on before stays on', () => {
	const { db, raw, u } = fkSite(FK_PARENT);
	raw.exec('BEGIN');
	run(u, db, "REPLACE INTO p VALUES (1, 'new')");
	db.exec("UPDATE _wp_undo SET sql = 'INSERT INTO nope VALUES (1)' WHERE seq = (SELECT MIN(seq) FROM _wp_undo)");
	assert.throws(() => u.rollbackFrame(db, db.storage), /nope/);
	assert.equal(raw.isTransaction, true);
	assert.equal(deferred(db), 0);
	raw.exec('ROLLBACK');

	const b = fkSite(FK_PARENT);
	b.raw.exec('BEGIN');
	b.db.exec('PRAGMA defer_foreign_keys = 1');
	b.db.exec('INSERT INTO c VALUES (11, 2)'); // its parent comes later
	run(b.u, b.db, "REPLACE INTO p VALUES (1, 'new')");
	b.u.rollbackFrame(b.db, b.storage);
	assert.equal(deferred(b.db), 1);
	assert.throws(() => b.raw.exec('COMMIT'), /FOREIGN KEY/, 'the earlier bad row is still counted');
	b.raw.exec('ROLLBACK');
});

// #4338. A serialized Action Scheduler simple schedule stores NULs in the
// private field names. Only the claim changes before the request is lost.
const schedule = 'O:30:"ActionScheduler_SimpleSchedule":2:{s:22:"\0*\0scheduled_timestamp";i:1798054892;s:41:"\0ActionScheduler_SimpleSchedule\0timestamp";i:1798054892;}';
for (const write of ['UPDATE actions SET claim = 1 WHERE id = 2', 'DELETE FROM actions WHERE id = 2']) {
	test(`#4338 restart after ${write} restores the complete schedule and original storage classes`, () => {
		const { db, storage } = objectSql();
		db.exec('CREATE TABLE actions (id INTEGER PRIMARY KEY, claim INTEGER, schedule TEXT, args, extra, data, missing, n, price)');
		for (const id of [1, 2]) {
			db.exec('INSERT INTO actions VALUES (?, 0, ?, ?, ?, ?, NULL, -37, 1.25)',
				id, schedule, '["paid"]', "\0中文'\0x\0", new Uint8Array([0, 39, 255, 0]));
		}
		// SQLite length(TEXT) stops at the first NUL, even when the rest is still present.
		const rows = () => db.exec(`SELECT *, length(CAST(schedule AS BLOB)) AS bytes,
			typeof(schedule), typeof(args), typeof(extra), typeof(data), typeof(missing), typeof(n), typeof(price)
			FROM actions ORDER BY id`).toArray();
		const before = rows();
		assert.equal(before[1].bytes, 147);
		assert.equal(before[1].schedule.indexOf('\0'), 47);
		const { u } = isolate();
		u.arm(db, 'checkout');
		run(u, db, write);
		assert.notDeepEqual(rows(), before);
		const next = isolate().u;
		assert.equal(next.recover(db, storage).undone, 1);
		assert.deepEqual(rows(), before);
		assert.equal(next.recover(db, storage), null);
		assert.equal(isolate().u.recover(db, storage), null);
		assert.deepEqual(rows(), before);
	});
}

test('#4338 replace old trigger bodies before the first write, including quoted column names', () => {
	const { db, raw, storage } = objectSql();
	db.exec('CREATE TABLE t ("quoted""value" TEXT)');
	db.exec('INSERT INTO t VALUES (?)', "start\0end'");
	// A pre-upgrade frame with actual old-format UPDATE and DELETE inverses.
	raw.exec(`CREATE TABLE _wp_undo (seq INTEGER PRIMARY KEY, sql TEXT NOT NULL, req TEXT);
		CREATE TABLE _wp_undo_state (id INTEGER PRIMARY KEY, active INTEGER NOT NULL, req TEXT);
		INSERT INTO _wp_undo_state VALUES (1, 0, 'legacy');
		CREATE TRIGGER _wp_undo_12345678_u AFTER UPDATE ON t
			WHEN (SELECT active FROM _wp_undo_state WHERE id = 1) = 1 BEGIN
			INSERT INTO _wp_undo (sql, req) VALUES ('UPDATE "t" SET rowid = ' || old.rowid ||
				', "quoted""value" = ' || quote(old."quoted""value") || ' WHERE rowid = ' || new.rowid, 'legacy');
		END;
		CREATE TRIGGER _wp_undo_12345678_d AFTER DELETE ON t
			WHEN (SELECT active FROM _wp_undo_state WHERE id = 1) = 1 BEGIN
			INSERT INTO _wp_undo (sql, req) VALUES ('INSERT INTO "t" (rowid, "quoted""value") VALUES (' ||
				old.rowid || ', ' || quote(old."quoted""value") || ')', 'legacy');
		END;
		INSERT INTO t VALUES ('old''s value');
		UPDATE _wp_undo_state SET active = 1;
		UPDATE t SET "quoted""value" = 'intermediate' WHERE rowid = 2;
		DELETE FROM t WHERE rowid = 2;`);
	assert.equal(isolate().u.recover(db, storage).undone, 2);
	assert.equal(db.exec('SELECT * FROM t WHERE rowid = 2').one()['quoted"value'], "old's value");
	db.exec('DELETE FROM t WHERE rowid = 2');
	const { u } = isolate();
	u.arm(db, 'upgrade');
	run(u, db, 'UPDATE t SET "quoted""value" = ?', 'other\0text');
	run(u, db, 'DELETE FROM t');
	assert.equal(triggerCount(raw), 3);
	assert.ok(triggerSql(raw).every(s => !s.includes('_wp_undo_12345678_')));
	assert.equal(isolate().u.recover(db, storage).undone, 2);
	assert.equal(db.exec('SELECT * FROM t').one()['quoted"value'], "start\0end'");
});

for (const op of ['rollback', 'rollback_to']) {
	test(`#4338 PHP ${op} restores binary text, invalid UTF-8 and the original rowid`, () => {
		const { db, storage } = objectSql();
		db.exec('CREATE TABLE actions (id INTEGER PRIMARY KEY, schedule TEXT, label TEXT)');
		db.exec("INSERT INTO actions VALUES (1, ?, CAST(X'80FF61' AS TEXT))", schedule);
		const { u } = isolate();
		u.arm(db, 'php');
		u.txnOp(db, storage, { op: 'begin' });
		if (op === 'rollback_to') u.txnOp(db, storage, { op: 'savepoint', name: 's' });
		run(u, db, "UPDATE actions SET id = 4, label = 'changed'");
		run(u, db, 'DELETE FROM actions');
		assert.equal(db.exec('SELECT count(*) AS n FROM actions').one().n, 0);
		assert.equal(u.txnOp(db, storage, { op, name: 's' }).undone, 2);
		const row = db.exec('SELECT id, schedule, hex(label) AS bytes, typeof(label) AS kind FROM actions').one();
		assert.equal(row.id, 1);
		assert.equal(row.schedule, schedule);
		assert.equal(row.bytes, '80FF61');
		assert.equal(row.kind, 'text');
	});
}

test('#4338 untyped undo slots keep leading NUL, bytes, empty values and integer precision', () => {
	const { db, storage } = objectSql();
	db.exec('CREATE TABLE exact (t, b BLOB, n, z, e, x)');
	db.exec("INSERT INTO exact VALUES (CAST(X'00002761' AS TEXT), X'0027FF', 9223372036854775807, X'', '', NULL)");
	const read = () => db.exec(`SELECT hex(t) AS t, typeof(t) AS tt, hex(b) AS b, typeof(b) AS bt,
		CAST(n AS TEXT) AS n, typeof(n) AS nt, typeof(z) AS z, typeof(e) AS e, typeof(x) AS x FROM exact`).one();
	const before = read();
	assert.equal(before.t, '00002761');
	assert.equal(before.n, '9223372036854775807');
	const { u } = isolate();
	u.arm(db, 'exact');
	run(u, db, 'UPDATE exact SET t = 0, b = 0, n = 0, z = NULL, e = NULL, x = 0');
	run(u, db, 'DELETE FROM exact');
	assert.equal(isolate().u.recover(db, storage).undone, 2);
	assert.deepEqual(read(), before);
});

// #4862: the invariant of the proof. Each statement of each txnOp kind (and of a commit point) fails in turn; then
// the request writes again and is rolled back. If /_frame proves the rollback, the rows are the rows it started with.
// The next request is checked in the same way, so that no old undo row survives to be replayed under its frame.
const T = (op, name) => ['t', name ? { op, name } : { op }];
const W = (sql) => ['w', sql];
const POINT = ['c'];
const A = W("INSERT INTO t (v) VALUES ('a')");
const B = W("UPDATE t SET v = 'b' WHERE v = 'seed'");
const C = W("INSERT INTO t (v) VALUES ('c')");
const TXN_SCENARIOS = {
	'begin': [A, T('begin'), B, T('rollback')],
	'begin that opens the frame': [T('begin'), B, T('rollback')],
	'commit': [A, T('begin'), B, T('commit'), C],
	'commit of the first transaction': [T('begin'), B, T('commit'), C],
	'ddl': [A, T('begin'), B, T('ddl'), C],
	'rollback': [A, T('begin'), B, T('rollback')],
	'rollback with no write before': [T('begin'), B, T('rollback')],
	'savepoint and rollback_to': [A, T('begin'), B, T('savepoint', 'p'), C, T('rollback_to', 'p'), T('commit')],
	'release': [A, T('begin'), T('savepoint', 'p'), B, T('release', 'p'), T('rollback')],
	'commit point': [A, POINT, C],
	'commit point in a transaction': [A, T('begin'), B, POINT, C, T('commit')],
	'commit after a commit point': [T('begin'), B, POINT, T('commit'), C],
	'rollback after a commit point': [A, T('begin'), POINT, B, T('rollback')],
};
const rowsOf = (db) => JSON.stringify([...db.exec('SELECT id, v FROM t ORDER BY id').raw()]);
// Runs the steps. The `fail`th statement of step `at` throws; returns how many statements that step ran.
function steps(u, db, list, at = -1, fail = -1) {
	const exec = db.exec;
	let ran = 0;
	list.forEach(([kind, arg], i) => {
		let n = 0;
		db.exec = (...q) => {
			if (i === at && n === fail) { n++; throw new Error('database or disk is full: SQLITE_FULL'); }
			n++;
			return exec(...q);
		};
		try {
			if (kind === 'w') run(u, db, arg);
			else if (kind === 't') u.txnOp(db, db.storage, arg);
			else u.commitPoint(db, 'http');
		} catch (e) {
			if (!/SQLITE_FULL/.test(e.message)) throw e;
		} finally {
			db.exec = exec;
		}
		if (i === at) ran = n;
	});
	return ran;
}
const ENDS = {
	rollbackFrame: (u, db) => { u.rollbackFrame(db, db.storage); return u; },
	'rollbackFrame keepOnFailure': (u, db) => { u.rollbackFrame(db, db.storage, { keepOnFailure: true }); return u; },
	'a new isolate': (u, db) => { const next = isolate().u; next.recover(db, db.storage); return next; },
	'end': (u, db) => { u.end(db, db.storage); return u; },
};

test('#4862 a proven rollback means the start rows, whichever statement of a txnOp or a commit point failed', () => {
	const wrong = [];
	let cases = 0;
	for (const [name, list] of Object.entries(TXN_SCENARIOS)) {
		for (let at = 0; at < list.length; at++) {
			if (list[at][0] === 'w') continue;
			for (const armed of [true, false]) {
				for (const [how, close] of Object.entries(ENDS)) {
					// fail -1 runs the step whole and counts its statements.
					for (let fail = -1, ran = 0; fail < ran; fail++) {
						const { db, raw } = site();
						let u = isolate().u;
						if (armed) u.arm(db, 'r1');
						else u.recover(db, db.storage);
						// An unarmed writer (the cron alarm) has no frame: make the undo tables a framed request left.
						if (!armed) { u.arm(db, 'r0'); run(u, db, "UPDATE t SET v = 'seed' WHERE v = 'none'"); u.txnOp(db, db.storage, { op: 'begin' }); u.end(db, db.storage); }
						const start = rowsOf(db);
						const n = steps(u, db, list, at, fail);
						if (fail === -1) ran = n;
						steps(u, db, [W("INSERT INTO t (v) VALUES ('after')")]);
						u = close(u, db);
						cases++;
						const where = `${name} / step ${at} ${JSON.stringify(list[at][1] || 'commit point')} / statement ${fail} / ${armed ? 'armed' : 'unarmed'} / ${how}`;
						if (frameProvesRollback(u.status(db, 'r1')) && rowsOf(db) !== start) wrong.push(where);
						// The next request: it writes, it is rolled back, and it finds what it started with.
						if (how === 'end') {
							const next = rowsOf(db);
							u.arm(db, 'r2');
							steps(u, db, [W("INSERT INTO t (v) VALUES ('next')")]);
							u.rollbackFrame(db, db.storage);
							if (frameProvesRollback(u.status(db, 'r2')) && rowsOf(db) !== next) wrong.push(where + ' / the next request');
						}
						raw.close();
					}
				}
			}
		}
	}
	assert.ok(cases > 1500, String(cases));
	assert.deepEqual(wrong, [], `${wrong.length} of ${cases}`);
});

// The same sweep with commit points of each kind, inside and outside a PHP transaction, a write after the
// failure, and an oracle on the rows for a KEPT request too. A failed statement is in one step only.
const P = ['p'];
const I = (v) => W(`INSERT INTO t (v) VALUES ('${v}')`);
const POINT_SCENARIOS = {
	'outside a transaction': [I('a'), P, I('c'), I('d')],
	'inside, commit': [I('a'), T('begin'), I('b'), P, I('c'), T('commit'), I('d')],
	'inside, no write after the point, commit': [I('a'), T('begin'), I('b'), P, T('commit'), I('d')],
	'inside, rollback': [I('a'), T('begin'), I('b'), P, T('rollback'), I('d')],
	'inside, a write after the point, rollback': [I('a'), T('begin'), I('b'), P, I('c'), T('rollback'), I('d')],
	'the transaction opens the frame': [T('begin'), I('b'), P, T('commit'), I('d')],
	'inside, begin again': [I('a'), T('begin'), I('b'), P, T('begin'), I('c'), T('rollback'), I('d')],
	'inside, ddl op': [I('a'), T('begin'), I('b'), P, T('ddl'), I('d')],
	'inside, a write after the point, ddl op': [I('a'), T('begin'), I('b'), P, I('c'), T('ddl'), I('d')],
	// The close first, the send after it.
	'a rollback, then the send': [I('a'), T('begin'), I('b'), T('rollback'), P, I('d')],
	'a commit, then the send': [I('a'), T('begin'), I('b'), T('commit'), P, I('d')],
	'a ddl op, then the send': [I('a'), T('begin'), I('b'), T('ddl'), P, I('d')],
	'a second begin, then the send': [I('a'), T('begin'), I('b'), T('begin'), P, I('d')],
	'the send, then a second begin': [I('a'), T('begin'), I('b'), P, T('begin'), I('d')],
	// Nothing written between the ROLLBACK TO and the COMMIT.
	'a rollback to a savepoint after the point, commit': [I('a'), T('begin'), T('savepoint', 's'), P, T('rollback_to', 's'), T('commit'), I('d')],
	// The same with no write after the COMMIT: no later frame puts the stored active flag off.
	'a rollback to a savepoint after the point, commit, the end': [I('a'), T('begin'), T('savepoint', 's'), P, T('rollback_to', 's'), T('commit')],
};
const valuesOf = (db) => [...db.exec('SELECT v FROM t ORDER BY id').raw()].map((r) => r[0]);
// One run. Returns the number of statements the failed step ran, and what the run proves about the rows.
function pointRun(list, kind, at, fail, how, close, frames = true) {
	const { db, raw } = site();
	let u = isolate(frames).u;
	// With frames off no frame sets up the undo tables. Make them first: a failed first setup is #4891.
	if (!frames) { u.txnOp(db, db.storage, { op: 'begin' }); u.txnOp(db, db.storage, { op: 'commit' }); }
	u.arm(db, 'r1');
	const start = rowsOf(db);
	const exec = db.exec;
	const wrong = [];
	const beforeBegin = [];
	let atPoint = null; // the rows when the last commit point that succeeded returned
	let sent = false;
	const outside = []; // written while PHP had no transaction open, or in one PHP has committed
	let inTxn = null; // the rows PHP wrote in its open transaction
	let failedRollback = false; // with frames off the end may then still roll the transaction back, as before
	let begun = false;
	let ran = 0;
	let n = 0;
	const faultAt = (i) => {
		n = 0;
		db.exec = (...q) => {
			if (i === at && n === fail) { n++; throw new Error('database or disk is full: SQLITE_FULL'); }
			n++;
			return exec(...q);
		};
	};
	list.forEach(([step, arg], i) => {
		faultAt(i);
		let ok = true;
		try {
			if (step === 'w') run(u, db, arg);
			else if (step === 't') ok = u.txnOp(db, db.storage, arg).ok;
			else if (kind === 'smtp') u.markSentOutside();
			else u.commitPoint(db, kind);
		} catch (e) {
			if (!/SQLITE_FULL/.test(e.message)) throw e;
			ok = false;
		} finally {
			db.exec = exec;
		}
		if (i === at) ran = n;
		const v = step === 'w' ? arg.match(/'(\w)'/)[1] : null;
		if (v && ok) { if (!begun) beforeBegin.push(v); (inTxn || outside).push(v); }
		if (step === 't' && arg.op === 'begin') { begun = true; outside.push(...(inTxn || [])); inTxn = ok ? [] : null; }
		if (step === 't' && (arg.op === 'commit' || arg.op === 'ddl')) { outside.push(...(inTxn || [])); inTxn = null; }
		if (step === 't' && arg.op === 'rollback') { inTxn = null; failedRollback ||= !ok; }
		if (step === 'p' && ok) { sent = true; if (frames && kind !== 'smtp') atPoint = valuesOf(db); }
		if (step === 't' && arg.op === 'rollback' && ok) {
			const lost = beforeBegin.filter((x) => !valuesOf(db).includes(x));
			if (lost.length) wrong.push(`ROLLBACK erased ${lost}, written before BEGIN`);
		}
	});
	faultAt(list.length); // the close itself fails too
	const ran1 = u;
	let closed = false;
	try {
		u = close(u, db);
		closed = true;
	} catch (e) {
		if (!/SQLITE_FULL/.test(e.message)) throw e;
		if (how === 'end') ran1.closeFailed(e); // what txnEnd does
		if (how === 'a new isolate') u = isolate().u;
	} finally {
		db.exec = exec;
	}
	if (at === list.length) ran = n;
	// The request still ends after a rollback, also a failed one; a new isolate has no such end.
	if (how.startsWith('rollbackFrame')) u.end(db, db.storage);
	const now = valuesOf(db);
	const proven = frameProvesRollback(u.status(db, 'r1'));
	if (proven && rowsOf(db) !== start) wrong.push('proven rolled back, rows changed');
	if (atPoint) {
		const lost = atPoint.filter((x) => !now.includes(x));
		if (lost.length) wrong.push(`${lost} was kept at a commit point and is gone`);
	}
	if (how === 'end' && at < list.length) {
		const lost = beforeBegin.filter((x) => !now.includes(x));
		if (lost.length) wrong.push(`end() erased ${lost}, written before BEGIN`);
		if (frames && sent && outside.includes('d') && !now.includes('d')) wrong.push('end() erased the write made after the send');
		if (!frames && !failedRollback) {
			const gone = outside.filter((x) => !now.includes(x));
			if (gone.length) wrong.push(`with frames off, end() erased ${gone}`);
		}
		let active = 0;
		try { active = db.exec('SELECT active FROM _wp_undo_state WHERE id = 1').one().active; } catch { /* no undo tables */ }
		if (closed && active) wrong.push('the undo log stayed active after the request ended');
	}
	// The next request writes and is rolled back. It finds what it started with. Frames off has no such rollback.
	if (!frames) { raw.close(); return { ran, wrong }; }
	u.recover(db, db.storage);
	const next = rowsOf(db);
	u.arm(db, 'r2');
	run(u, db, "INSERT INTO t (v) VALUES ('n')");
	u.rollbackFrame(db, db.storage);
	if (rowsOf(db) !== next) wrong.push('the next rollback changed rows of the request before it');
	raw.close();
	return { ran, wrong };
}

test('#4862 a failed statement never loses a kept row: commit points in and outside a PHP transaction', () => {
	const wrong = [];
	let cases = 0;
	for (const [name, list] of Object.entries(POINT_SCENARIOS)) {
		for (const [kind, frames] of ['http', 'smtp', 'r2-copy', 'r2-delete', 'ddl'].flatMap((k) => [[k, true], [k, false]])) {
			// With frames off a commit point of any kind does nothing: one kind stands for all of them.
			if (!frames && kind !== 'http') continue;
			for (let at = 0; at <= list.length; at++) {
				for (const [how, close] of Object.entries(ENDS)) {
					for (let fail = -1, ran = 0; fail < ran; fail++) {
						const r = pointRun(list, kind, at, fail, how, close, frames);
						if (fail === -1) ran = r.ran;
						cases++;
						for (const w of r.wrong) wrong.push(`${name} / ${kind}${frames ? '' : ' / frames off'} / step ${at} ${JSON.stringify(at === list.length ? 'the close' : list[at][1] || 'commit point')} / statement ${fail} / ${how}: ${w}`);
					}
				}
			}
		}
	}
	assert.ok(cases > 4000, String(cases));
	const kinds = [...new Set(wrong.map((w) => w.split(': ').pop()))];
	assert.deepEqual(wrong.slice(0, Number(process.env.SWEEP_SHOW || 20)), [], `${wrong.length} of ${cases}: ${kinds.join('; ')}`);
});

test('#4862 a failed ROLLBACK with nothing sent: the end still rolls the whole transaction back', () => {
	for (const sends of [false, true]) {
		const { db } = site();
		const u = isolate().u;
		u.arm(db, 'r1');
		run(u, db, "INSERT INTO t (v) VALUES ('a')");
		u.txnOp(db, db.storage, { op: 'begin' });
		run(u, db, "INSERT INTO t (v) VALUES ('b')");
		const exec = db.exec;
		db.exec = () => { db.exec = exec; throw new Error('database or disk is full: SQLITE_FULL'); };
		assert.equal(u.txnOp(db, db.storage, { op: 'rollback' }).ok, false);
		if (sends) u.markSentOutside();
		run(u, db, "INSERT INTO t (v) VALUES ('d')");
		u.end(db, db.storage);
		assert.deepEqual(valuesOf(db), sends ? ['seed', 'a', 'b', 'd'] : ['seed', 'a']);
	}
});

test('#4862 the statement count of a request is as before: the active flag is set inside the undo', () => {
	const counted = {};
	for (const [name, list] of Object.entries(TXN_SCENARIOS)) {
		const { db } = site();
		const u = isolate().u;
		u.arm(db, 'r1');
		const exec = db.exec;
		let n = 0;
		db.exec = (...q) => { n++; return exec(...q); };
		for (const [kind, arg] of list) {
			if (kind === 'w') run(u, db, arg);
			else if (kind === 't') assert.equal(u.txnOp(db, db.storage, arg).ok, true);
			else u.commitPoint(db, 'http');
		}
		u.end(db, db.storage);
		counted[name] = n;
	}
	// Measured on main before the fix (89e0ed91): the same numbers. 'ddl' is one more: its mark reads the undo sequence (#4863). A replay is one
	// more: it reads which tables have a foreign key action (#5194). Each number is one more: the triggers ask SQLite which
	// tables have no rowid, once for each schema of an isolate (#5194).
	assert.deepEqual(counted, {
		'begin': 52, 'begin that opens the frame': 46, 'commit': 47, 'commit of the first transaction': 41, 'ddl': 60,
		'rollback': 52, 'rollback with no write before': 46, 'savepoint and rollback_to': 57, 'release': 53,
		'commit point': 50, 'commit point in a transaction': 57, 'commit after a commit point': 53,
		'rollback after a commit point': 62,
	});
});

// #4891: the first setup of the undo tables, on the BEGIN path, is whole or not at all. Half of it left recover()
// throwing in every later isolate. Each statement of the first BEGIN fails in turn, then the isolate is lost.
test('#4891 a failed first BEGIN on a new database never blocks the recovery of a later isolate', () => {
	const wrong = [];
	let cases = 0;
	for (const frames of [true, false]) {
		for (const armed of [true, false]) {
			// fail -1 runs the BEGIN whole and counts its statements.
			for (let fail = -1, ran = 0; fail < ran; fail++) {
				const { db, raw } = site();
				const u = isolate(frames).u;
				if (armed) u.arm(db, 'r1');
				const exec = db.exec;
				let n = 0;
				db.exec = (...q) => {
					if (n++ === fail) throw new Error('database or disk is full: SQLITE_FULL');
					return exec(...q);
				};
				u.txnOp(db, db.storage, { op: 'begin' });
				db.exec = exec;
				if (fail === -1) ran = n;
				cases++;
				const where = `frames ${frames} / ${armed ? 'armed' : 'unarmed'} / statement ${fail}`;
				try {
					const next = isolate(frames).u;
					next.recover(db, db.storage);
					next.arm(db, 'r2');
					assert.equal(next.txnOp(db, db.storage, { op: 'begin' }).ok, true);
					run(next, db, "INSERT INTO t (v) VALUES ('a')");
					assert.equal(next.txnOp(db, db.storage, { op: 'commit' }).ok, true);
					next.end(db, db.storage);
					assert.deepEqual(valuesOf(db), ['seed', 'a']);
				} catch (e) {
					wrong.push(`${where}: ${e.message.split('\n')[0]}`);
				}
				raw.close();
			}
		}
	}
	assert.ok(cases > 60, String(cases));
	assert.deepEqual(wrong, [], `${wrong.length} of ${cases}`);
});

test('#4913: arm() forgets the R2 record that an earlier run of the same request id left', () => {
	const { db } = site();
	const a = isolate();
	a.u.arm(db, 'get-1');
	run(a.u, db, "INSERT INTO t (v) VALUES ('a')");
	assert.equal(a.u.r2Created(db, 'uploads/b.css'), true);
	a.u.rollbackFrame(db, db.storage); // the ended run: its delete did not finish, so the record stayed
	assert.deepEqual(a.u.r2Keys(db, 'get-1'), ['uploads/b.css']);
	a.u.arm(db, 'get-1'); // the retry keeps its id; another request wrote b.css since
	run(a.u, db, "INSERT INTO t (v) VALUES ('b')");
	assert.deepEqual(a.u.rollbackFrame(db, db.storage).r2, []);
});

// #4908: a storage failure while a transaction or a frame closes. `failAt` throws at one statement, once.
function failAt(db, match) {
	const exec = db.exec;
	db.exec = (sql, ...p) => {
		if (!match(sql)) return exec(sql, ...p);
		db.exec = exec;
		throw new Error('database or disk is full: SQLITE_FULL');
	};
	return () => { db.exec = exec; };
}

test('#4908 a rollback whose close fails at any statement applies nothing, and no later write is lost to the log', () => {
	let failed = 0;
	for (let fail = -1, ran = 0; fail < ran; fail++) {
		const { db, storage, raw } = site();
		const a = isolate();
		a.u.arm(db, 'r1', storage);
		run(a.u, db, "INSERT INTO t (v) VALUES ('a')");
		let n = 0;
		const restore = failAt(db, () => n++ === fail);
		let threw = false;
		try { a.u.rollbackFrame(db, storage); } catch { threw = true; }
		restore();
		if (fail === -1) ran = n;
		if (threw) {
			failed++;
			assert.equal(a.u.stranded(), true, `statement ${fail}: stranded`);
			a.u.recover(db, storage);
		}
		assert.deepEqual(ids(db), ['seed'], `statement ${fail}`);
		a.u.arm(db, 'r2', storage);
		run(a.u, db, "INSERT INTO t (v) VALUES ('b')");
		a.u.rollbackFrame(db, storage);
		assert.deepEqual(ids(db), ['seed'], `statement ${fail}: the next request is logged and rolled back`);
		raw.close();
	}
	assert.ok(failed > 3, String(failed));
});

// A COMMIT that fails with frames off, or after a request with a commit point (its count stays), forgets the
// transaction: the stored log stays active with its rows. `point`: the request before had a commit point.
function forgottenCommit(frames, point) {
	const { db, storage, raw } = site();
	const a = isolate(frames);
	if (point) {
		a.u.arm(db, 'sent', storage);
		run(a.u, db, "INSERT INTO t (v) VALUES ('sent')");
		a.u.commitPoint(db, 'http');
		a.u.end(db, storage);
	}
	a.u.txnOp(db, storage, { op: 'begin' }); // a command: no arm()
	run(a.u, db, "INSERT INTO t (v) VALUES ('kept')");
	const restore = failAt(db, (sql) => sql === 'DELETE FROM _wp_undo');
	assert.equal(a.u.txnOp(db, storage, { op: 'commit' }).ok, false);
	restore();
	return { db, storage, raw, a };
}
const NEXT_RUN = {
	'the next arm()': (a, db, storage) => a.u.arm(db, 'cmd2', storage),
	'an operator command': (a, db, storage) => a.u.clearForgotten(db, storage),
};
for (const [frames, point] of [[false, false], [true, true]]) {
	for (const [name, start] of Object.entries(NEXT_RUN)) {
		test(`#4908 frames ${frames}: after a failed COMMIT, ${name} does not write into the old log`, (t) => {
			const { db, storage, raw, a } = forgottenCommit(frames, point);
			t.after(() => raw.close());
			start(a, db, storage);
			run(a.u, db, "INSERT INTO t (v) VALUES ('second command')");
			isolate(frames).u.recover(db, storage); // the isolate restarts before a request ends
			assert.equal(ids(db).includes('kept'), true, 'the first command keeps its row');
			// With frames on, a request that did not end is rightly rolled back: its frame holds its own rows only.
			assert.equal(ids(db).includes('second command'), !(frames && name === 'the next arm()'));
		});
	}
}
test('#4908 control: with no failure the second command and the first both stay', (t) => {
	const { db, storage, raw } = site();
	t.after(() => raw.close());
	const a = isolate(false);
	for (const v of ['first', 'second']) {
		a.u.arm(db, v, storage);
		a.u.txnOp(db, storage, { op: 'begin' });
		run(a.u, db, `INSERT INTO t (v) VALUES ('${v}')`);
		assert.equal(a.u.txnOp(db, storage, { op: 'commit' }).ok, true);
	}
	isolate(false).u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed', 'first', 'second']);
});

test('#4908 the log cannot be cleared: writes are refused until it is, and none is lost', (t) => {
	const { db, storage, raw, a } = forgottenCommit(false, false);
	t.after(() => raw.close());
	failAt(db, (sql) => sql === 'DELETE FROM _wp_undo');
	assert.throws(() => a.u.arm(db, 'cmd2', storage), /SQLITE_FULL/);
	assert.throws(() => run(a.u, db, "INSERT INTO t (v) VALUES ('refused')"), /stranded/);
	assert.deepEqual(ids(db), ['seed', 'kept']);
	a.u.arm(db, 'cmd3', storage);
	run(a.u, db, "INSERT INTO t (v) VALUES ('third')");
	isolate(false).u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed', 'kept', 'third']);
});

// #4935: the clear in end() is the first one to fail. A strand replays the log and removes the rows that are kept.
for (const [frames, point] of [[false, false], [true, true]]) {
	test(`#4935 frames ${frames}: a failed clear of a forgotten log at end() keeps its rows`, (t) => {
		const { db, storage, raw, a } = forgottenCommit(frames, point);
		t.after(() => raw.close());
		const kept = ids(db);
		failAt(db, (sql) => sql === 'DELETE FROM _wp_undo');
		assert.throws(() => a.u.end(db, storage), (e) => {
			a.u.closeFailed(e); // as txnEnd does
			return /SQLITE_FULL/.test(e.message);
		});
		if (!a.u.stranded()) {
			assert.equal(a.u.blocked(), true);
			assert.throws(() => run(a.u, db, "INSERT INTO t (v) VALUES ('refused')"), /stranded/);
			a.u.end(db, storage); // the request's second close does nothing
		}
		if (a.u.stranded()) a.u.recover(db, storage); // the next request: only a strand makes this object recover again
		a.u.arm(db, 'next', storage);
		assert.equal(a.u.blocked(), false);
		isolate(frames).u.recover(db, storage);
		assert.deepEqual(ids(db), kept);
	});
}

test('#4935 a transaction begun after the forget: a failed end() does not take the forgotten rows back', (t) => {
	const { db, storage, raw, a } = forgottenCommit(false, false);
	t.after(() => raw.close());
	assert.equal(a.u.txnOp(db, storage, { op: 'begin' }).ok, true);
	run(a.u, db, "INSERT INTO t (v) VALUES ('open')");
	failAt(db, (sql) => sql === 'DELETE FROM _wp_undo');
	assert.throws(() => a.u.end(db, storage), (e) => {
		a.u.closeFailed(e);
		return /SQLITE_FULL/.test(e.message);
	});
	if (a.u.stranded()) a.u.recover(db, storage);
	assert.deepEqual(ids(db), ['seed', 'kept']);
});

test('#4935 the clear at BEGIN fails: the transaction does not start and writes are refused', (t) => {
	const { db, storage, raw, a } = forgottenCommit(false, false);
	t.after(() => raw.close());
	failAt(db, (sql) => sql === 'DELETE FROM _wp_undo');
	assert.equal(a.u.txnOp(db, storage, { op: 'begin' }).ok, false);
	assert.equal(a.u.phpTxnOpen(), false);
	assert.equal(a.u.blocked(), true);
	assert.throws(() => run(a.u, db, "INSERT INTO t (v) VALUES ('refused')"), /stranded/);
	assert.deepEqual(ids(db), ['seed', 'kept']);
});

test('#4908 an operator command clears a forgotten log before it runs', () => {
	const src = readFileSync(new URL('../index/object-request.mjs', import.meta.url), 'utf8');
	assert.match(src, /const operator = [\s\S]*?log\.clearForgotten\(sql, storage\)[\s\S]*?return work\(/);
});

// #4997: a commit point kept rows of this request. A write that the SQL text does not show leaves no other sign of it.
test('#4997 a failed read after a kept commit point does not say that nothing was saved', async (t) => {
	const r = await phpRequest(t, async (p) => {
		run(p.u, p.db, 'WITH one AS (SELECT 1) UPDATE t SET v = v');
		await p.post();
		p.fail("SELECT v FROM t WHERE v LIKE 'x'");
	});
	assert.equal(r.loss, 'unknown');
});

// #4887: null from status() lets the Worker run the request again, so only a read that worked may give it.
test('#4887 a frame table that cannot be read gives a state that proves nothing, not null', (t) => {
	const { db, raw } = site();
	t.after(() => raw.close());
	const { u } = isolate();
	assert.equal(u.status(db, 'never'), null, 'no table: never wrote');
	u.arm(db, 'r1');
	run(u, db, "INSERT INTO t (v) VALUES ('one')");
	assert.equal(u.status(db, 'never'), null, 'no row: never wrote');
	const unread = (table) => ({ exec: (sql, ...p) => { if (sql.startsWith('SELECT') && sql.includes(`FROM ${table} `)) throw new Error('storage read failed'); return db.exec(sql, ...p); } });
	const got = u.status(unread('_wp_frame'), 'r1');
	assert.equal(got?.state, 'unknown');
	assert.equal(frameProvesRollback(got), false);
	raw.exec('CREATE TABLE IF NOT EXISTS _wp_frame_mark (req TEXT PRIMARY KEY)');
	raw.exec("INSERT OR IGNORE INTO _wp_frame_mark (req) VALUES ('r1')");
	assert.equal(u.status(unread('_wp_frame'), 'r1')?.state, 'files-left', 'a known mark');
});

// pagefeather#5194: a rollback must not delete or change a row that the request did not touch. With foreign keys on, a
// replayed statement also runs their actions; the replay puts back what they did.
function orphanSite(schema, orphans = []) {
	const s = objectSql();
	for (const q of schema) s.db.exec(q);
	s.db.exec('PRAGMA foreign_keys = OFF'); // an orphan of an earlier request, as FOREIGN_KEY_CHECKS = 0 or an import leaves it
	for (const q of orphans) s.db.exec(q);
	s.db.exec('PRAGMA foreign_keys = ON');
	s.storage.sync = async () => {};
	return s;
}
const table = (db, name) => [...db.exec(`SELECT * FROM ${name} ORDER BY 1`).raw()].map((r) => [...r]);
const dump = (db, names) => Object.fromEntries(names.map((n) => [n, table(db, n)]));
const fkCount = (db, q) => db.exec(q).one().n;
const logRows = (db) => fkCount(db, 'SELECT COUNT(*) AS n FROM _wp_undo');
const keys = (db) => db.exec('PRAGMA foreign_keys').one().foreign_keys;
const nextIsolate = async (s) => {
	const n = isolate();
	await txnRecover(s.db, s.storage, () => n.u, async () => true);
	return n;
};
const notRepaired = (logs) => logs.filter((l) => l.m === 'replay-actions-not-repaired');

const orphanSchema = (action) => [
	'CREATE TABLE par (id INTEGER PRIMARY KEY)',
	`CREATE TABLE chi (id INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id) ${action}, v TEXT)`,
	'CREATE TABLE gra (id INTEGER PRIMARY KEY, chi_id INTEGER REFERENCES chi (id) ON DELETE CASCADE)',
	'INSERT INTO par VALUES (1)',
	"INSERT INTO chi VALUES (1, 1, 'kept')",
];
const ORPHANS = ["INSERT INTO chi (id, par_id, v) VALUES (2, 9, 'orphan')", "INSERT INTO chi (id, par_id, v) VALUES (4, 8, 'orphan')", 'INSERT INTO gra VALUES (1, 2)'];
const FK_TABLES = ['par', 'chi', 'gra'];
const FK_CASES = [
	['ON DELETE CASCADE', 'INSERT INTO par VALUES (9)'],
	['ON DELETE SET NULL', 'INSERT INTO par VALUES (9)'],
	['ON UPDATE CASCADE', 'UPDATE par SET id = 9 WHERE id = 1'],
];
const FK_PATHS = {
	'failed request': (s, u, write) => {
		u.arm(s.db, 'r1');
		run(u, s.db, write);
		u.rollbackFrame(s.db, s.storage);
	},
	'PHP ROLLBACK': (s, u, write) => {
		u.arm(s.db, 'r1');
		assert.equal(u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
		run(u, s.db, write);
		assert.equal(u.txnOp(s.db, s.storage, { op: 'rollback' }).ok, true);
		u.end(s.db, s.storage);
	},
	'cron run': (s, u, write) => {
		u.arm(s.db, 'cron-1');
		u.cronLeg(s.storage);
		run(u, s.db, write);
		u.rollbackFrame(s.db, s.storage);
	},
	'ended run': (s, u, write) => {
		u.arm(s.db, 'r1');
		run(u, s.db, write);
		u.rollbackFrame(s.db, s.storage, { ended: true });
	},
	'dead isolate, foreign keys off': async (s, u, write) => {
		u.arm(s.db, 'r1');
		run(u, s.db, write);
		const n = await nextIsolate(s);
		assert.deepEqual(notRepaired(n.logs), []);
	},
	'dead isolate, foreign keys on': (s, u, write) => {
		u.arm(s.db, 'r1');
		run(u, s.db, write);
		const n = isolate();
		n.u.recover(s.db, s.storage);
		assert.deepEqual(notRepaired(n.logs), []);
	},
};

test('#3793 reader invalidation survives a foreign-key action rollback without dropping its watcher', () => {
	const s = orphanSite(orphanSchema('ON DELETE CASCADE'), ORPHANS);
	s.db.exec('CREATE TABLE _wp_replica_dirty(slot INTEGER PRIMARY KEY, dirty INTEGER NOT NULL, rid INTEGER)');
	s.db.exec('INSERT INTO _wp_replica_dirty VALUES (0, 0, NULL)');
	s.db.exec('CREATE TRIGGER _wp_replica_watch_0_INSERT AFTER INSERT ON par BEGIN UPDATE _wp_replica_dirty SET dirty = 1 WHERE slot = 0; END');
	const { u } = isolate();
	u.arm(s.db, 'r-reader');
	run(u, s.db, 'INSERT INTO par VALUES (9)');
	assert.deepEqual([...s.db.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = '_wp_replica_dirty'").raw()], [],
		'the undo log does not install triggers on its reader journal');
	const watched = { ...s.db, exec(sql, ...params) {
		assert.doesNotMatch(sql, /^DROP TRIGGER .*_wp_replica_watch_/i, 'action replay must leave the reader watcher installed');
		return s.db.exec(sql, ...params);
	} };
	u.rollbackFrame(watched, s.storage);
	assert.deepEqual([...s.db.exec('SELECT dirty FROM _wp_replica_dirty WHERE slot = 0').raw()], [[1]],
		'a rollback still invalidates any reader that may have seen the intermediate write');
	assert.equal(s.db.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = '_wp_replica_watch_0_INSERT'").one().n, 1);
});

for (const [action, write] of FK_CASES) {
	test(`#5194 ${action}: no path of a rollback changes a row that the request did not touch`, async () => {
		for (const [path, act] of Object.entries(FK_PATHS)) {
			const s = orphanSite(orphanSchema(action), ORPHANS);
			const before = dump(s.db, FK_TABLES);
			await act(s, isolate().u, write);
			assert.deepEqual(dump(s.db, FK_TABLES), before, path);
			assert.equal(logRows(s.db), 0, path);
			assert.equal(keys(s.db), 1, path);
		}
	});
}

test('#5194 a row that points to itself, in a table that points to itself', () => {
	const schema = [
		'CREATE TABLE s (id INTEGER PRIMARY KEY, p INTEGER REFERENCES s (id) ON DELETE CASCADE ON UPDATE CASCADE)',
		'INSERT INTO s VALUES (1, 1)',
	];
	for (const write of ['DELETE FROM s WHERE id = 1', 'UPDATE s SET id = 5 WHERE id = 1', 'UPDATE s SET id = 9 WHERE id = 1', 'INSERT INTO s VALUES (9, NULL)', 'INSERT INTO s VALUES (9, 9)']) {
		const s = orphanSite(schema, ['INSERT INTO s VALUES (2, 9)', 'INSERT INTO s VALUES (3, 2)']);
		const before = table(s.db, 's');
		const { u, logs } = isolate();
		u.arm(s.db, 'r1');
		run(u, s.db, write);
		u.rollbackFrame(s.db, s.storage);
		assert.deepEqual(table(s.db, 's'), before, write);
		assert.equal(logRows(s.db), 0, write);
		assert.deepEqual(notRepaired(logs), [], write);
	}
});

test('#5194 a row that the request changed itself and that an action of the replay changes again', () => {
	const change = "UPDATE chi SET v = 'mine' WHERE id = 2";
	const parent = 'INSERT INTO par VALUES (9)';
	for (const action of ['ON DELETE CASCADE', 'ON DELETE SET NULL']) {
		for (const writes of [[change, parent], [parent, change]]) {
			const s = orphanSite(orphanSchema(action), ORPHANS);
			const before = dump(s.db, FK_TABLES);
			const { u } = isolate();
			u.arm(s.db, 'r1');
			for (const w of writes) run(u, s.db, w);
			u.rollbackFrame(s.db, s.storage);
			assert.deepEqual(dump(s.db, FK_TABLES), before, `${action}: ${writes[0]}`);
		}
	}
});

test('#5194 ROLLBACK TO takes back only what came after the savepoint, and the log rows before it stay', () => {
	const s = orphanSite(orphanSchema('ON DELETE CASCADE'), ORPHANS);
	const before = dump(s.db, FK_TABLES);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	assert.equal(u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	run(u, s.db, 'INSERT INTO par VALUES (8)');
	const atSavepoint = dump(s.db, FK_TABLES);
	const logged = logRows(s.db);
	assert.equal(u.txnOp(s.db, s.storage, { op: 'savepoint', name: 'p' }).ok, true);
	run(u, s.db, 'INSERT INTO par VALUES (9)');
	assert.equal(u.txnOp(s.db, s.storage, { op: 'rollback_to', name: 'p' }).ok, true);
	assert.deepEqual(dump(s.db, FK_TABLES), atSavepoint);
	assert.equal(logRows(s.db), logged);
	assert.equal(u.txnOp(s.db, s.storage, { op: 'rollback' }).ok, true);
	assert.deepEqual(dump(s.db, FK_TABLES), before);
});

test('#5194 a cascade of three levels', () => {
	const schema = ['CREATE TABLE a (id INTEGER PRIMARY KEY)'];
	for (const [name, on] of [['b', 'a'], ['c', 'b'], ['d', 'c']]) schema.push(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, up INTEGER REFERENCES ${on} (id) ON DELETE CASCADE)`);
	const s = orphanSite(schema, ['INSERT INTO b VALUES (1, 9)', 'INSERT INTO c VALUES (1, 1)', 'INSERT INTO d VALUES (1, 1)']);
	const before = dump(s.db, ['a', 'b', 'c', 'd']);
	const { u, logs } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, 'INSERT INTO a VALUES (9)');
	u.rollbackFrame(s.db, s.storage);
	assert.deepEqual(dump(s.db, ['a', 'b', 'c', 'd']), before);
	assert.deepEqual(notRepaired(logs), []);
});

// t0 <- t1 <- ... : the key of each table is a foreign key to the one before, so one UPDATE runs every level.
function chain(levels) {
	const names = Array.from({ length: levels + 1 }, (_, i) => 't' + i);
	const schema = ['CREATE TABLE t0 (id INTEGER PRIMARY KEY)', 'INSERT INTO t0 VALUES (1)'];
	for (let i = 1; i <= levels; i++) schema.push(`CREATE TABLE t${i} (id INTEGER PRIMARY KEY REFERENCES t${i - 1} (id) ON UPDATE CASCADE)`, `INSERT INTO t${i} VALUES (1)`);
	return { names, s: orphanSite(schema) };
}

test('#5194 actions too deep to be put back: the answer is not "rolled back", and the next recovery does it', async () => {
	for (const [levels, fits] of [[8, true], [19, false]]) {
		const { names, s } = chain(levels);
		const before = dump(s.db, names);
		const { u } = isolate();
		u.arm(s.db, 'r1');
		run(u, s.db, 'UPDATE t0 SET id = 2');
		const written = dump(s.db, names);
		if (fits) {
			u.rollbackFrame(s.db, s.storage);
			assert.deepEqual(dump(s.db, names), before);
			continue;
		}
		assert.throws(() => u.rollbackFrame(s.db, s.storage), /too deep/);
		assert.deepEqual(dump(s.db, names), written, 'nothing of the failed rollback applied');
		assert.equal(u.stranded(), true);
		assert.equal(u.status(s.db, 'r1').state, 'open');
		await txnRecover(s.db, s.storage, () => u, async () => true);
		assert.equal(u.stranded(), false);
		assert.deepEqual(dump(s.db, names), before);
		assert.equal(u.status(s.db, 'r1').state, 'rolled-back');
		assert.equal(keys(s.db), 1);
	}
});

test('#5194 a PHP ROLLBACK that cannot be repaired answers an error', () => {
	const { names, s } = chain(19);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	assert.equal(u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	run(u, s.db, 'UPDATE t0 SET id = 2');
	const written = dump(s.db, names);
	const reply = u.txnOp(s.db, s.storage, { op: 'rollback' });
	assert.equal(reply.ok, false);
	assert.match(reply.error, /too deep/);
	assert.deepEqual(dump(s.db, names), written);
});

test('#5194 a recovery that keeps the keys on and cannot repair replays as before and names the tables', () => {
	const { s } = chain(19);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, 'UPDATE t0 SET id = 2');
	const n = isolate();
	n.u.recover(s.db, s.storage);
	assert.equal(n.u.stranded(), false);
	assert.equal(logRows(s.db), 0);
	assert.equal(n.u.status(s.db, 'r1').state, 'rolled-back');
	assert.equal(notRepaired(n.logs).length, 1);
	assert.ok(notRepaired(n.logs)[0].tables.includes('t1'));
});

test('#5194 a child without a rowid: a live rollback refuses, the recovery does not', () => {
	const schema = [
		'CREATE TABLE par (id INTEGER PRIMARY KEY)',
		'CREATE TABLE bare (k INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id) ON DELETE CASCADE) WITHOUT ROWID',
		'CREATE TABLE other (id INTEGER PRIMARY KEY)',
	];
	const s = orphanSite(schema, ['INSERT INTO bare VALUES (1, 9)']);
	const a = isolate();
	a.u.arm(s.db, 'r1');
	run(a.u, s.db, 'INSERT INTO other VALUES (1)');
	a.u.rollbackFrame(s.db, s.storage); // the log cannot reach the child
	assert.deepEqual(table(s.db, 'other'), []);
	a.u.arm(s.db, 'r2');
	run(a.u, s.db, 'INSERT INTO par VALUES (9)');
	assert.throws(() => a.u.rollbackFrame(s.db, s.storage), /bare.*no rowid/);
	assert.deepEqual(table(s.db, 'bare'), [[1, 9]]);
	const n = isolate();
	n.u.recover(s.db, s.storage);
	assert.equal(n.u.stranded(), false);
	assert.deepEqual(table(s.db, 'par'), []);
	assert.ok(notRepaired(n.logs)[0].tables.includes('bare'));
});

test('#5194 a trigger of the site does not run over the values that the replay puts back, and it stays', () => {
	const schema = [
		...orphanSchema('ON DELETE CASCADE'),
		'ALTER TABLE chi ADD COLUMN t TEXT',
		"CREATE TRIGGER touched AFTER UPDATE ON chi BEGIN UPDATE chi SET t = 'now' WHERE rowid = NEW.rowid; END",
	];
	const s = orphanSite(schema, ORPHANS);
	const before = dump(s.db, FK_TABLES);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, "UPDATE chi SET v = 'mine' WHERE id = 2");
	run(u, s.db, 'INSERT INTO par VALUES (9)');
	u.rollbackFrame(s.db, s.storage);
	assert.deepEqual(dump(s.db, FK_TABLES), before);
	assert.equal(fkCount(s.db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'touched'"), 1);
});

test('#5194 the triggers keep their order, so the next rollback gives back every value too', () => {
	const s = orphanSite([
		...orphanSchema('ON DELETE CASCADE'),
		'ALTER TABLE chi ADD COLUMN t TEXT',
		"CREATE TRIGGER touched AFTER UPDATE ON chi BEGIN UPDATE chi SET t = 'now' WHERE rowid = NEW.rowid; END",
	], ORPHANS);
	const before = dump(s.db, FK_TABLES);
	const order = () => {
		const byTable = {};
		for (const [name, t] of s.db.exec("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' ORDER BY rowid").raw()) (byTable[t] ||= []).push(name);
		return byTable;
	};
	const { u, logs } = isolate();
	for (const req of ['r1', 'r2']) {
		u.arm(s.db, req);
		run(u, s.db, "UPDATE chi SET v = 'mine' WHERE id = 1");
		const made = order();
		assert.equal(made.chi[0], 'touched', 'the undo triggers are newer than the trigger of the site');
		u.rollbackFrame(s.db, s.storage);
		assert.deepEqual(order(), made, req);
		assert.deepEqual(dump(s.db, FK_TABLES), before, req);
	}
	assert.deepEqual(notRepaired(logs), []);
});

test('#5194 a nearly full database: the rollback or the next recovery puts the request back', async () => {
	const s = orphanSite(orphanSchema('ON DELETE CASCADE'), ["INSERT INTO chi VALUES (2, 9, printf('%.*c', 200000, 'x'))"]);
	const before = dump(s.db, FK_TABLES);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, 'INSERT INTO par VALUES (9)');
	s.raw.exec(`PRAGMA max_page_count = ${s.raw.prepare('PRAGMA page_count').get().page_count}`);
	try {
		u.rollbackFrame(s.db, s.storage);
	} catch {
		await txnRecover(s.db, s.storage, () => u, async () => true);
	}
	assert.deepEqual(dump(s.db, FK_TABLES), before);
	assert.equal(logRows(s.db), 0);
	assert.equal(u.stranded(), false);
});

test('#5194 a stop at any statement of the replay, then a second recovery', async () => {
	let stops = 0;
	for (let fail = 0; ; fail++) {
		const s = orphanSite(orphanSchema('ON DELETE CASCADE'), ORPHANS);
		const before = dump(s.db, FK_TABLES);
		const { u } = isolate();
		u.arm(s.db, 'r1');
		run(u, s.db, 'INSERT INTO par VALUES (9)');
		const exec = s.db.exec;
		let n = 0;
		let stopped = false;
		s.db.exec = (...q) => {
			if (n++ === fail) {
				stopped = true;
				throw new Error('database or disk is full: SQLITE_FULL');
			}
			return exec(...q);
		};
		try {
			u.rollbackFrame(s.db, s.storage);
		} catch (e) {
			assert.match(e.message, /SQLITE_FULL/);
		}
		s.db.exec = exec;
		await nextIsolate(s);
		assert.deepEqual(dump(s.db, FK_TABLES), before, `stopped at statement ${fail}`);
		assert.equal(logRows(s.db), 0, `stopped at statement ${fail}`);
		if (!stopped) break;
		stops++;
	}
	assert.ok(stops > 20, `${stops} statements`);
});

test('#5194 nothing to replay: the replay does not read the actions', () => {
	const s = orphanSite(orphanSchema('ON DELETE CASCADE'));
	const { u } = isolate();
	u.arm(s.db, 'r1');
	assert.equal(u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	const exec = s.db.exec;
	const seen = [];
	s.db.exec = (q, ...p) => {
		seen.push(q);
		return exec(q, ...p);
	};
	assert.equal(u.txnOp(s.db, s.storage, { op: 'rollback' }).ok, true);
	assert.deepEqual(seen.filter((q) => q.includes("LIKE '%REFERENCES%'")), []);
});

test('#5194 no action in the schema: the replay makes one read more, and nothing else', () => {
	const s = orphanSite(['CREATE TABLE par (id INTEGER PRIMARY KEY)', 'CREATE TABLE chi (id INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id))']);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, 'INSERT INTO par VALUES (9)');
	const exec = s.db.exec;
	const seen = [];
	s.db.exec = (q, ...p) => {
		seen.push(q);
		return exec(q, ...p);
	};
	u.rollbackFrame(s.db, s.storage);
	assert.equal(seen.filter((q) => q.includes("LIKE '%REFERENCES%'")).length, 1);
	assert.deepEqual(seen.filter((q) => /^PRAGMA foreign_keys\b|^DROP TRIGGER/.test(q)), []);
});

// #5194: the action of an UPDATE changes the row of that UPDATE again.
const cat = (action) => [
	`CREATE TABLE cat (slug TEXT PRIMARY KEY, parent TEXT REFERENCES cat (slug) ${action}, name TEXT)`,
	"INSERT INTO cat VALUES ('root', 'root', 'Root')",
	"INSERT INTO cat VALUES ('leaf', 'root', 'Leaf')",
];
const wideCat = [
	`CREATE TABLE cat (slug TEXT PRIMARY KEY, parent TEXT REFERENCES cat (slug) ON UPDATE CASCADE, name TEXT, ${Array.from({ length: 97 }, (_, i) => 'c' + i + ' INTEGER DEFAULT ' + i).join(', ')})`,
	"INSERT INTO cat (slug, parent, name) VALUES ('root', 'root', 'Root')",
];
const TWO = [
	'CREATE TABLE a (id INTEGER PRIMARY KEY, k TEXT UNIQUE, r TEXT REFERENCES b (k) ON UPDATE CASCADE, name TEXT)',
	'CREATE TABLE b (id INTEGER PRIMARY KEY, k TEXT UNIQUE REFERENCES a (k) ON UPDATE CASCADE)',
	"INSERT INTO a VALUES (1, 'x', NULL, 'A')",
	"INSERT INTO b VALUES (1, 'x')",
	"UPDATE a SET r = 'x'",
];
const SAME_ROW = [
	['ON UPDATE CASCADE', cat('ON UPDATE CASCADE'), ['cat'], "UPDATE cat SET slug = 'top', name = 'Top' WHERE slug = 'root'"],
	['ON UPDATE SET NULL', cat('ON UPDATE SET NULL'), ['cat'], "UPDATE cat SET slug = 'top', name = 'Top' WHERE slug = 'root'"],
	['a table of 100 columns', wideCat, ['cat'], "UPDATE cat SET slug = 'top', name = 'Top' WHERE slug = 'root'"],
	['a cycle of two tables', TWO, ['a', 'b'], "UPDATE a SET k = 'y', name = 'B'"],
];
for (const [label, schema, names, write] of SAME_ROW) {
	test(`#5194 ${label}: a row that an action of the same statement changed again gets its old values`, async () => {
		for (const [path, act] of Object.entries(FK_PATHS)) {
			const s = orphanSite(schema);
			const before = dump(s.db, names);
			await act(s, isolate().u, write);
			assert.deepEqual(dump(s.db, names), before, path);
			assert.equal(logRows(s.db), 0, path);
			assert.deepEqual([...s.db.exec('PRAGMA foreign_key_check').raw()], [], path);
		}
	});
}

test('#5194 an UPDATE OR IGNORE that changes nothing leaves nothing to put back', () => {
	const s = orphanSite(['CREATE TABLE t (id INTEGER PRIMARY KEY, p INTEGER REFERENCES t (id) ON UPDATE CASCADE, v TEXT)', "INSERT INTO t VALUES (1, 1, 'a')", "INSERT INTO t VALUES (5, 1, 'b')"]);
	const before = table(s.db, 't');
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, "UPDATE t SET v = 'first' WHERE id = 1");
	run(u, s.db, 'UPDATE OR IGNORE t SET id = 5 WHERE id = 1');
	run(u, s.db, "UPDATE t SET v = 'last' WHERE id = 5");
	u.rollbackFrame(s.db, s.storage);
	assert.deepEqual(table(s.db, 't'), before);
	assert.equal(logRows(s.db), 0);
});

test('#5194 a dead isolate: the recovery keeps the keys on when the log cannot reach a child without a rowid', async () => {
	const s = orphanSite([
		'CREATE TABLE par (id INTEGER PRIMARY KEY)',
		'CREATE TABLE bare (k INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id) ON UPDATE CASCADE) WITHOUT ROWID',
		'INSERT INTO par VALUES (1)',
		'INSERT INTO bare VALUES (1, 1)',
	]);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, 'UPDATE par SET id = 9 WHERE id = 1');
	await nextIsolate(s);
	assert.deepEqual(table(s.db, 'par'), [[1]]);
	assert.deepEqual(table(s.db, 'bare'), [[1, 1]]);
	assert.equal(logRows(s.db), 0);
	assert.equal(keys(s.db), 1);
});

test('#5194 a child of a parent with a space in its name, without a rowid: the rollback is refused', () => {
	const s = orphanSite([
		'CREATE TABLE "my par" (id INTEGER PRIMARY KEY)',
		'CREATE TABLE bare (k INTEGER PRIMARY KEY, par_id INTEGER REFERENCES "my par" (id) ON DELETE CASCADE) WITHOUT ROWID',
	], ['INSERT INTO bare VALUES (1, 9)']);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, 'INSERT INTO "my par" VALUES (9)');
	assert.throws(() => u.rollbackFrame(s.db, s.storage), /bare.*no rowid/);
	assert.deepEqual(table(s.db, 'bare'), [[1, 9]]);
});

test('#5194 a run that ends while its recovery waits does not turn the keys off', async () => {
	const s = orphanSite(orphanSchema('ON DELETE CASCADE'), ORPHANS);
	const before = dump(s.db, FK_TABLES);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, 'INSERT INTO par VALUES (9)');
	const written = dump(s.db, FK_TABLES);
	let ended = false;
	s.storage.sync = async () => {
		if (!ended) {
			ended = true;
			resetIfForeignKeysOff(s.storage); // what the end of a run calls
		}
	};
	const off = [];
	const exec = s.db.exec;
	s.db.exec = (...q) => {
		if (/foreign_keys = OFF/.test(q[0])) off.push(q[0]);
		return exec(...q);
	};
	const n = isolate();
	await txnRecover(s.db, s.storage, () => n.u, async () => true);
	assert.deepEqual(off, []);
	assert.deepEqual(dump(s.db, FK_TABLES), written);
	await txnRecover(s.db, s.storage, () => n.u, async () => true); // the next run
	assert.deepEqual(dump(s.db, FK_TABLES), before);
	assert.equal(keys(s.db), 1);
});

// UPDATE OR REPLACE takes its place in the log before SQLite deletes the row that it displaces.
const displacing = (cols = '') => [
	`CREATE TABLE t (id INTEGER PRIMARY KEY, k TEXT UNIQUE, p TEXT REFERENCES t (k) ON UPDATE CASCADE${cols})`,
	"INSERT INTO t (id, k, p) VALUES (1, 'a', NULL)",
	"INSERT INTO t (id, k, p) VALUES (2, 'b', NULL)",
	"INSERT INTO t (id, k, p) VALUES (3, 'c', 'b')",
];
for (const [label, cols] of [['', ''], [' of 100 columns', Array.from({ length: 97 }, (_, i) => `, c${i} INTEGER DEFAULT ${i}`).join('')]]) {
	test(`#5194 UPDATE OR REPLACE that displaces a row of a table that points to itself${label}: every path puts both back`, async () => {
		for (const [path, act] of Object.entries(FK_PATHS)) {
			const s = orphanSite(displacing(cols));
			const before = dump(s.db, ['t']);
			await act(s, isolate().u, "UPDATE OR REPLACE t SET k = 'b' WHERE id = 1");
			assert.deepEqual(dump(s.db, ['t']), before, path);
			assert.equal(logRows(s.db), 0, path);
		}
	});
}

const deadIsolate = async (s, ...writes) => {
	const { u } = isolate();
	u.arm(s.db, 'r1');
	for (const q of writes) run(u, s.db, q);
	return nextIsolate(s);
};

test('#5194 a child without a rowid that only has an ON DELETE action does not keep the keys on', async () => {
	const names = ['par', 'chi', 'bare'];
	const s = orphanSite([
		'CREATE TABLE par (id INTEGER PRIMARY KEY)',
		'CREATE TABLE chi (id INTEGER PRIMARY KEY, p INTEGER REFERENCES par (id) ON DELETE CASCADE)',
		'CREATE TABLE bare (k INTEGER PRIMARY KEY, p INTEGER REFERENCES par (id) ON DELETE CASCADE) WITHOUT ROWID',
	], ['INSERT INTO chi VALUES (2, 9)']);
	const before = dump(s.db, names);
	await deadIsolate(s, 'INSERT INTO par VALUES (9)');
	assert.deepEqual(dump(s.db, names), before);
});

test('#5194 the words WITHOUT ROWID in a comment or a DEFAULT text do not make a table one', async () => {
	const names = ['par', 'chi'];
	const s = orphanSite([
		'CREATE TABLE par (id INTEGER PRIMARY KEY)',
		"CREATE TABLE chi (id INTEGER PRIMARY KEY, p INTEGER REFERENCES par (id) ON UPDATE CASCADE, v TEXT DEFAULT 'WITHOUT ROWID' /* WITHOUT ROWID */)",
		'INSERT INTO par VALUES (1)',
		'INSERT INTO chi (id, p) VALUES (1, 1)',
	], ['INSERT INTO chi (id, p) VALUES (2, 9)']);
	const before = dump(s.db, names);
	const a = isolate();
	a.u.arm(s.db, 'r1');
	run(a.u, s.db, "UPDATE chi SET v = 'new' WHERE id = 1");
	run(a.u, s.db, 'UPDATE par SET id = 9 WHERE id = 1');
	a.u.rollbackFrame(s.db, s.storage);
	assert.deepEqual(dump(s.db, names), before);
});

test('#5194 a cycle that passes through a table without a rowid', async () => {
	const names = ['a', 'w'];
	const s = orphanSite([
		'CREATE TABLE a (id INTEGER PRIMARY KEY, k TEXT UNIQUE, r TEXT REFERENCES w (x) ON UPDATE CASCADE, name TEXT)',
		'CREATE TABLE w (x TEXT PRIMARY KEY REFERENCES a (k) ON UPDATE CASCADE) WITHOUT ROWID',
		"INSERT INTO a VALUES (1, 'x', NULL, 'A')",
		"INSERT INTO w VALUES ('x')",
		"UPDATE a SET r = 'x'",
	]);
	const before = dump(s.db, names);
	await deadIsolate(s, "UPDATE a SET k = 'y', name = 'B'");
	assert.deepEqual(dump(s.db, names), before);
});

test('#5194 an unfilled place in the log alone does not open the frame', () => {
	const s = orphanSite(displacing());
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, 'UPDATE OR IGNORE t SET id = 2 WHERE id = 1');
	assert.equal(u.status(s.db, 'r1'), null);
});

test('#5194 a run that ends with a sync that rejects does not turn the keys off', async () => {
	const s = orphanSite(orphanSchema('ON DELETE CASCADE'), ORPHANS);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, 'INSERT INTO par VALUES (9)');
	const written = dump(s.db, FK_TABLES);
	s.storage.sync = async () => {
		resetIfForeignKeysOff(s.storage); // what the end of a run calls
		throw new Error('the object was reset');
	};
	const n = isolate();
	await txnRecover(s.db, s.storage, () => n.u, async () => true);
	assert.deepEqual(dump(s.db, FK_TABLES), written);
});

// The replay of main: each row of the log, newest first, with the keys on and nothing put back after an action. These
// tables are narrow, so no row of the log has an overflow row or a second statement.
function replayAsMain(db) {
	db.exec('UPDATE _wp_undo_state SET active = 0');
	const rows = [...db.exec('SELECT sql, seq FROM _wp_undo ORDER BY seq DESC').raw()];
	db.storage.transactionSync(() => {
		db.exec('PRAGMA defer_foreign_keys = 1');
		for (const [sql, seq] of rows) db.exec(sql, ...(sql.endsWith(' /*undo-data*/') ? [seq] : []));
		db.exec('PRAGMA defer_foreign_keys = 0');
	});
}

test('#5194 random writes with OR REPLACE and OR IGNORE, and orphans also in a table without a rowid', async () => {
	const names = ['t', 'c', 'par', 'bare'];
	const schema = [
		'CREATE TABLE t (id INTEGER PRIMARY KEY, k TEXT UNIQUE, p TEXT REFERENCES t (k) ON UPDATE CASCADE ON DELETE SET NULL, v INTEGER)',
		'CREATE TABLE c (id INTEGER PRIMARY KEY, k TEXT REFERENCES t (k) ON UPDATE CASCADE ON DELETE CASCADE)',
		'CREATE TABLE par (id INTEGER PRIMARY KEY)',
		'CREATE TABLE bare (k INTEGER PRIMARY KEY, p INTEGER REFERENCES par (id) ON DELETE CASCADE) WITHOUT ROWID',
	];
	let seed = 1;
	const pick = (n) => (seed = (seed * 48271) % 2147483647) % n;
	const id = () => 1 + pick(5);
	const key = () => `'${'abcde'[pick(5)]}'`;
	const or = () => ['', ' OR REPLACE', ' OR IGNORE'][pick(3)];
	const write = () => [
		() => `INSERT OR ${pick(2) ? 'REPLACE' : 'IGNORE'} INTO t VALUES (${id()}, ${key()}, ${pick(2) ? key() : 'NULL'}, ${pick(9)})`,
		() => `UPDATE${or()} t SET k = ${key()} WHERE id = ${id()}`,
		() => `UPDATE${or()} t SET id = ${id()}, v = ${pick(9)} WHERE id = ${id()}`,
		() => `UPDATE${or()} t SET p = ${key()} WHERE id = ${id()}`,
		() => `DELETE FROM t WHERE id = ${id()}`,
		() => `INSERT OR IGNORE INTO c VALUES (${id()}, ${key()})`,
		() => `INSERT OR IGNORE INTO par VALUES (${id()})`,
	][pick(7)]();
	for (let round = 0; round < 600; round++) {
		let orphan;
		const setup = [
			...Array.from({ length: 4 }, () => `INSERT OR IGNORE INTO t VALUES (${id()}, ${key()}, ${key()}, 0)`),
			`INSERT INTO c VALUES (9, ${key()})`,
			`INSERT INTO bare VALUES (1, ${(orphan = id())})`,
		];
		const s = orphanSite(schema, setup);
		const before = dump(s.db, names);
		const { u } = isolate();
		u.arm(s.db, 'r1');
		const writes = [];
		const tried = [];
		for (let i = 0; i < 4; i++) {
			const q = write();
			tried.push(q);
			try {
				run(u, s.db, q);
				writes.push(q);
			} catch (e) {
				assert.match(e.message, /constraint failed/, q);
			}
		}
		// A live rollback refuses while the log can reach the table without a rowid; the recovery does not.
		if (round % 2 && !writes.some((q) => q.includes(' par '))) u.rollbackFrame(s.db, s.storage);
		else await nextIsolate(s);
		const what = `round ${round}: ${writes.join('; ')}`;
		// The request made a parent row, and bare has a row. The recovery then keeps the keys on and replays as the earlier
		// releases did: the action takes a row of bare that the new parent adopted, and it can take orphans of other tables too.
		if (writes.some((q) => q.includes(' par '))) {
			const adopted = writes.includes(`INSERT OR IGNORE INTO par VALUES (${orphan})`);
			assert.deepEqual([table(s.db, 'par'), table(s.db, 'bare')], [[], adopted ? [] : before.bare], what);
			// Every table is as the replay of main leaves it, from the same log on a second site.
			const other = orphanSite(schema, setup);
			const { u: second } = isolate();
			second.arm(other.db, 'r1');
			for (const q of tried) {
				try {
					run(second, other.db, q);
				} catch (e) {
					assert.match(e.message, /constraint failed/, q);
				}
			}
			replayAsMain(other.db);
			assert.deepEqual(dump(s.db, names), dump(other.db, names), what);
			other.raw.close();
		} else assert.deepEqual(dump(s.db, names), before, what);
		// A request that changed nothing has no log table: its open was rolled back.
		if (s.db.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_wp_undo'").one().n) assert.equal(logRows(s.db), 0, what);
		s.raw.close();
	}
});

const places = (db) => db.exec("SELECT COUNT(*) AS n FROM _wp_undo WHERE sql LIKE 'SELECT ''pf-slot %'").one().n;
const SELF = [
	'CREATE TABLE t (id INTEGER PRIMARY KEY, k TEXT UNIQUE, p TEXT REFERENCES t (k) ON UPDATE CASCADE)',
	"INSERT INTO t VALUES (1, 'a', NULL), (2, 'b', NULL), (3, 'c', NULL)",
];

for (const or of ['IGNORE', 'FAIL']) {
	test(`#5194 an UPDATE OR ${or} leaves no place, so a second ROLLBACK TO keeps no write`, () => {
		const s = orphanSite([...SELF, 'CREATE TABLE x (id INTEGER PRIMARY KEY, v INTEGER)', 'INSERT INTO x VALUES (1, 1)']);
		const { u } = isolate();
		const op = (o) => assert.equal(u.txnOp(s.db, s.storage, o).ok, true, o.op);
		u.arm(s.db, 'r1');
		op({ op: 'begin' });
		try {
			run(u, s.db, `UPDATE OR ${or} t SET id = 2 WHERE id = 1`);
		} catch (e) {
			assert.match(e.message, /constraint failed/);
		}
		assert.equal(places(s.db), 0);
		op({ op: 'savepoint', name: 'sp' });
		run(u, s.db, 'DELETE FROM t WHERE id = 3');
		op({ op: 'rollback_to', name: 'sp' });
		run(u, s.db, 'UPDATE x SET v = 9');
		op({ op: 'rollback_to', name: 'sp' });
		assert.deepEqual(table(s.db, 'x'), [[1, 1]]);
		assert.equal(table(s.db, 't').length, 3);
	});
}

for (const [event, write, left] of [
	['INSERT', "INSERT INTO w VALUES (5, 'b')", [[1, 'a'], [5, 'b']]],
	['UPDATE', "UPDATE w SET v = 'b' WHERE k = 1", [[1, 'b']]],
	['DELETE', 'DELETE FROM w WHERE k = 1', []],
]) {
	test(`#5194 a first ${event} on a table without a rowid stays, when its trigger leaves an unfilled place`, () => {
		const s = orphanSite([
			...SELF,
			'CREATE TABLE w (k INTEGER PRIMARY KEY, v TEXT) WITHOUT ROWID',
			"INSERT INTO w VALUES (1, 'a')",
			`CREATE TRIGGER s1 AFTER ${event} ON w BEGIN UPDATE OR IGNORE t SET id = 2 WHERE id = 1; END`,
		]);
		const { u } = isolate();
		u.arm(s.db, 'r1');
		run(u, s.db, write);
		assert.deepEqual(table(s.db, 'w'), left);
		assert.equal(places(s.db), 0);
	});
}

for (const [action, left] of [['CASCADE', []], ['SET NULL', [[1, null]]]]) {
	test(`#5194 a dead isolate leaves no orphan in a child without a rowid with ON DELETE ${action}`, async () => {
		const s = orphanSite([
			'CREATE TABLE par (id INTEGER PRIMARY KEY)',
			`CREATE TABLE bare (k INTEGER PRIMARY KEY, p INTEGER REFERENCES par (id) ON DELETE ${action}) WITHOUT ROWID`,
		]);
		const { u } = isolate();
		u.arm(s.db, 'r1');
		run(u, s.db, 'INSERT INTO par VALUES (9)');
		run(u, s.db, 'INSERT INTO bare VALUES (1, 9)');
		await nextIsolate(s);
		assert.deepEqual(table(s.db, 'par'), []);
		assert.deepEqual(table(s.db, 'bare'), left);
	});
}

test('#5194 a table without a rowid does not take the undo triggers of a name that SQLite keeps apart', () => {
	const s = orphanSite([
		'CREATE TABLE "É" (id INTEGER PRIMARY KEY, v TEXT)',
		'CREATE TABLE "é" (k INTEGER PRIMARY KEY) WITHOUT ROWID',
		`INSERT INTO "É" VALUES (1, 'a')`,
	]);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, `UPDATE "É" SET v = 'b'`);
	u.rollbackFrame(s.db, s.storage);
	assert.deepEqual(table(s.db, 'É'), [[1, 'a']]);
});

// #5194: a list does not go through statement(). sqlList calls listEnd(), so that its statements leave no place.
const NO_FAULT = {};
const listStats = () => ({ calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} });
const sendList = (s, u, statements) => sqlList(s.db, { list: statements.map((sql) => ({ sql, params: [] })), table: 't' }, { sqlStorage: s.storage, undoLog: u }, NO_FAULT, listStats(), () => {}, () => false);
const listSite = () => {
	const s = orphanSite([...SELF, 'CREATE TABLE x (id INTEGER PRIMARY KEY, v INTEGER)', 'INSERT INTO x VALUES (1, 1)']);
	const { u } = isolate();
	const op = (o) => assert.equal(u.txnOp(s.db, s.storage, o).ok, true, o.op);
	u.arm(s.db, 'r1');
	op({ op: 'begin' });
	run(u, s.db, 'UPDATE x SET v = 2'); // the frame is open before the list
	return { s, u, op };
};

test('#5194 a list leaves no unfilled place', async () => {
	const { s, u, op } = listSite();
	const reply = await sendList(s, u, ['UPDATE OR IGNORE t SET id = 2 WHERE id = 1']);
	assert.equal(reply.ok, true, JSON.stringify(reply));
	// A SAVEPOINT clears the places too, so only here does a place that the list left show.
	assert.equal(places(s.db), 0);
	op({ op: 'savepoint', name: 'sp' });
	run(u, s.db, 'DELETE FROM t WHERE id = 3');
	run(u, s.db, 'UPDATE x SET v = 9');
	op({ op: 'rollback_to', name: 'sp' });
	assert.deepEqual(table(s.db, 'x'), [[1, 2]]);
	assert.equal(table(s.db, 't').length, 3);
});

test('#5194 a refused list leaves no place and no row in the log', async () => {
	const { s, u, op } = listSite();
	const rows = logRows(s.db);
	const reply = await sendList(s, u, ['UPDATE OR IGNORE t SET id = 2 WHERE id = 1', "UPDATE t SET k = 'z' WHERE id = 2", 'INSERT INTO x VALUES (1, 5)']);
	assert.equal(reply.ok, false);
	assert.equal(places(s.db), 0);
	assert.equal(logRows(s.db), rows);
	op({ op: 'rollback' });
	assert.deepEqual(table(s.db, 'x'), [[1, 1]]);
});

// #5194: the log is on in a PHP transaction that has no request frame too, and no place may stay there.
const sendOne = (s, u, sql) => sqlStatement(s.db, { sql, params: [] }, { sqlStorage: s.storage, undoLog: u }, NO_FAULT, listStats(), () => {});
const NO_FRAME = {
	'a command': (s) => {
		const { u } = isolate();
		u.clearForgotten(s.db, s.storage);
		return u;
	},
	'a cron run after a send': (s) => {
		const { u } = isolate();
		u.arm(s.db, 'r1', s.storage);
		u.cronLeg(s.storage);
		u.commitPoint(s.db, 'mail');
		return u;
	},
	'request frames off': (s) => {
		const { u } = isolate(false);
		u.arm(s.db, 'r1', s.storage);
		return u;
	},
};
const LEAVES_A_PLACE = {
	'UPDATE OR IGNORE': (s, u) => sendOne(s, u, 'UPDATE OR IGNORE t SET id = 2 WHERE id = 1'),
	'UPDATE OR FAIL': (s, u) => sendOne(s, u, 'UPDATE OR FAIL t SET id = 2 WHERE id = 1'),
	'a list with UPDATE OR IGNORE': (s, u) => sendList(s, u, ['UPDATE OR IGNORE t SET id = 2 WHERE id = 1']),
};
for (const [mode, start] of Object.entries(NO_FRAME)) {
	for (const [form, send] of Object.entries(LEAVES_A_PLACE)) {
		test(`#5194 ${mode}: ${form} leaves no place`, async () => {
			const s = orphanSite([...SELF, 'CREATE TABLE x (id INTEGER PRIMARY KEY, v INTEGER)', 'INSERT INTO x VALUES (1, 1)']);
			const u = start(s);
			const op = (o) => assert.equal(u.txnOp(s.db, s.storage, o).ok, true, o.op);
			op({ op: 'begin' });
			assert.equal(u.frameOpen(), false);
			assert.equal((await send(s, u)).ok, form !== 'UPDATE OR FAIL');
			assert.equal(places(s.db), 0);
			op({ op: 'savepoint', name: 'sp' });
			assert.equal((await sendOne(s, u, 'DELETE FROM t WHERE id = 3')).ok, true);
			op({ op: 'rollback_to', name: 'sp' });
			assert.equal((await sendOne(s, u, 'UPDATE x SET v = 9')).ok, true);
			op({ op: 'rollback_to', name: 'sp' });
			assert.deepEqual(table(s.db, 'x'), [[1, 1]]);
			op({ op: 'commit' });
		});
	}
}

test('#5194 a refused clear of the places keeps the answer of the statement, and no savepoint is taken over the place', () => {
	const s = orphanSite([...SELF, 'CREATE TABLE x (id INTEGER PRIMARY KEY, v INTEGER)', 'INSERT INTO x VALUES (1, 1)']);
	const { u, logs } = isolate();
	const op = (o) => u.txnOp(s.db, s.storage, o).ok;
	u.arm(s.db, 'r1');
	assert.equal(op({ op: 'begin' }), true);
	run(u, s.db, 'UPDATE x SET v = 2');
	const refuseClear = () => failAt(s.db, (sql) => sql.startsWith('DELETE FROM _wp_undo WHERE sql >='));
	refuseClear();
	run(u, s.db, 'UPDATE OR IGNORE t SET id = 2 WHERE id = 1'); // does not throw
	assert.equal(logs.filter((l) => l.m === 'undo-places-kept').length, 1);
	assert.equal(places(s.db), 1);
	refuseClear();
	assert.equal(op({ op: 'savepoint', name: 'sp' }), false);
	assert.equal(op({ op: 'savepoint', name: 'sp' }), true);
	assert.equal(places(s.db), 0);
});

// #5194: SQLite keeps comments in the stored CREATE text, and a clause with one is still an action. A second table has a
// plain action: unseen, the first one leaves the recovery with the keys off and an orphan in it.
const NEW_PARENT = ['INSERT INTO par VALUES (9)', 'INSERT INTO bare VALUES (2, 9)'];
for (const [clause, seed, writes, after] of [
	['ON/**/DELETE CASCADE', [], NEW_PARENT, []],
	['ON DELETE /*x*/ CASCADE', [], NEW_PARENT, []],
	['ON DELETE SET -- x\nNULL', [], NEW_PARENT, [[2, null]]], // as the replay of the earlier releases leaves it
	['ON/**/UPDATE CASCADE', ['INSERT INTO par VALUES (1)', 'INSERT INTO bare VALUES (1, 1)'], ['UPDATE par SET id = 8 WHERE id = 1'], [[1, 1]]],
]) {
	test(`#5194 ${JSON.stringify(clause)} in a child without a rowid: the recovery leaves no orphan`, async () => {
		const s = orphanSite([
			'CREATE TABLE par (id INTEGER PRIMARY KEY)',
			`CREATE TABLE bare (k INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id) ${clause}) WITHOUT ROWID`,
			'CREATE TABLE cat (id INTEGER PRIMARY KEY)',
			'CREATE TABLE sub (id INTEGER PRIMARY KEY, cat_id INTEGER REFERENCES cat (id) ON DELETE CASCADE)',
			...seed,
		]);
		const par = table(s.db, 'par');
		assert.ok(actionTables(s.db).some(([name]) => name === 'bare'));
		await deadIsolate(s, ...writes);
		assert.deepEqual([table(s.db, 'par'), table(s.db, 'bare')], [par, after]);
	});
}

test('#5194 a comment that only names an action makes no action table', () => {
	const s = orphanSite([
		'CREATE TABLE par (id INTEGER PRIMARY KEY)',
		'CREATE TABLE chi (id INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id) /* not ON DELETE CASCADE */)',
	]);
	assert.deepEqual(actionTables(s.db), []);
});

// The same reading decides which tables take a place in the log: a clause with a comment counts there too.
test('#5194 a self reference with a comment in its ON UPDATE clause takes its places: an UPDATE is rolled back', () => {
	const s = orphanSite([
		'CREATE TABLE t (id INTEGER PRIMARY KEY, k TEXT UNIQUE, p TEXT REFERENCES t (k) ON/**/UPDATE CASCADE)',
		"INSERT INTO t VALUES (1, 'a', 'a'), (2, 'b', 'a')",
	]);
	const before = table(s.db, 't');
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, "UPDATE t SET k = 'z' WHERE id = 1");
	u.rollbackFrame(s.db, s.storage);
	assert.deepEqual(table(s.db, 't'), before);
});

// #5194: BEGIN takes a mark too. A place under it that a SAVEPOINT then clears gives its number to the next write.
const leftPlace = () => {
	const s = orphanSite([...SELF, 'CREATE TABLE x (id INTEGER PRIMARY KEY, v INTEGER)', 'INSERT INTO x VALUES (1, 1)']);
	const { u } = isolate();
	const refuseClear = () => failAt(s.db, (sql) => sql.startsWith('DELETE FROM _wp_undo WHERE sql >='));
	u.arm(s.db, 'r1');
	run(u, s.db, 'UPDATE x SET v = 2');
	refuseClear();
	run(u, s.db, 'UPDATE OR IGNORE t SET id = 2 WHERE id = 1');
	assert.equal(places(s.db), 1);
	return { s, u, refuseClear };
};
const afterBegin = ({ s, u }) => {
	assert.equal(u.txnOp(s.db, s.storage, { op: 'savepoint', name: 'sp' }).ok, true);
	run(u, s.db, 'UPDATE x SET v = 9');
	const reply = u.txnOp(s.db, s.storage, { op: 'rollback' });
	assert.equal(reply.ok, true);
	assert.deepEqual(table(s.db, 'x'), [[1, 2]]);
	assert.equal(reply.undone, 1);
};

test('#5194 BEGIN clears a place that a refused clear left, before it takes its mark', () => {
	const left = leftPlace();
	assert.equal(left.u.txnOp(left.s.db, left.s.storage, { op: 'begin' }).ok, true);
	afterBegin(left);
});

test('#5194 a clear that is refused at BEGIN: BEGIN fails and no transaction is open', () => {
	const left = leftPlace();
	const { s, u, refuseClear } = left;
	refuseClear();
	assert.equal(u.txnOp(s.db, s.storage, { op: 'begin' }).ok, false);
	assert.equal(u.phpTxnOpen(), false);
	assert.equal(u.txnOp(s.db, s.storage, { op: 'begin' }).ok, true);
	afterBegin(left);
});

test('#5194 an action named only in a DEFAULT text makes no action table: a live rollback works', () => {
	const s = orphanSite([
		'CREATE TABLE par (id INTEGER PRIMARY KEY, v TEXT)',
		"INSERT INTO par VALUES (1, 'a')",
		"CREATE TABLE bare (k INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id), note TEXT DEFAULT 'ON DELETE CASCADE') WITHOUT ROWID",
	]);
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, "UPDATE par SET v = 'b'");
	u.rollbackFrame(s.db, s.storage);
	assert.deepEqual(table(s.db, 'par'), [[1, 'a']]);
	assert.deepEqual(actionTables(s.db), []);
});

test('#5188 the triggers of a schema whose names are longer than one value can be: no SQLITE_TOOBIG', () => {
	const s = objectSql();
	s.db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
	for (let i = 0; i < 40; i++) s.db.exec(`CREATE INDEX i${i}_${'x'.repeat(60000)} ON t (v)`); // 2.4 MB of names
	const exec = s.db.exec;
	s.db.exec = (...q) => {
		const cur = exec(...q);
		for (const row of cur.raw()) {
			// The object's SQLite refuses a value over 2,000,000 bytes.
			if ([...row].some((v) => typeof v === 'string' && v.length > 2000000)) throw new Error('string or blob too big: SQLITE_TOOBIG');
		}
		return cur;
	};
	const { u } = isolate();
	u.arm(s.db, 'r1');
	run(u, s.db, "INSERT INTO t (v) VALUES ('a')");
	u.rollbackFrame(s.db, s.storage);
	assert.equal(s.db.exec('SELECT COUNT(*) AS n FROM t').one().n, 0);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zipSync } from 'fflate';
import { engineSrc } from './engine-src.mjs';
import { createIsolatePhpGate, ISOLATE_PHP_SHED } from '../isolate-php-gate.mjs';
import { createPhpLock, PHP_SHED } from '../php-lock.mjs';
import { createLedger } from '../mem-ledger.mjs';
import { createSpare } from '../memory-reuse.mjs';
import { boot } from '../index/boot.mjs';
import { BootRefused } from '../boot-gate.mjs';
import { pageCacheRoute } from '../page-copy.mjs';
import { capture, discardReplicaJournalIfPresent, eligible, observe, readerCount, readerIndex,
	refreshImage, UnsupportedReaderSchemaError, ReaderBudgetError, serveReader, previousRetirement } from '../replica.mjs';

const source = engineSrc();
function excerpt(start, end) {
	const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
	assert.ok(a >= 0 && b > a, `joined source contains ${start} through ${end}`);
	return source.slice(a, b);
}

// The same expression used by the Durable Object gateway must be wired to the
// same page-cache decision used by the public entrypoint. Keep the behavior
// cases below as well: a source assertion alone cannot show the route result.
test('cached home stays on the primary; uncached home and product JSON can use a reader', () => {
	assert.match(source, /if \(readers && eligible\(req, pageCacheRoute\(req, url, env\)\)\)/);
	const env = { PAGE_CACHE_TTL: '120' };
	const admitted = (url, settings = env) => {
		const req = new Request(url);
		return eligible(req, pageCacheRoute(req, new URL(url), settings));
	};
	assert.equal(admitted('https://site.example/'), false);
	assert.equal(admitted('https://site.example/', { PAGE_CACHE_TTL: '0' }), true);
	assert.equal(admitted('https://site.example/wp-json/wp/v2/posts/12'), true);
	assert.equal(admitted('https://site.example/wp-json/wc/store/v1/products/7'), true);
});

async function realBootAssets(t) {
	const js = new URL('../vendor/php_8_3.js', import.meta.url);
	const wasm = new URL('../vendor/php_8_3.wasm', import.meta.url);
	if (!existsSync(js) || !existsSync(wasm)) {
		t.skip('the joined runtime build has not produced the pinned PHP engine yet');
		return null;
	}
	const dir = mkdtempSync(join(tmpdir(), 'r202-reader-wiring-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	globalThis.require ??= createRequire(import.meta.url);
	const loaderPath = join(dir, 'loader.mjs');
	writeFileSync(loaderPath, readFileSync(js));
	return {
		loader: await import(pathToFileURL(loaderPath)),
		wasmModule: new WebAssembly.Module(readFileSync(wasm)),
		siteZip: zipSync({ wordpress: {} }), opcacheZip: zipSync({}),
	};
}

function bootActor(identity, spare, memoryPool) {
	return { bootGen: 0, runtimeSerial: 0, memOf: new WeakMap(), spare, memoryPool,
		readerIndex: identity.startsWith('pf-reader-') ? Number(identity.slice('pf-reader-'.length)) : -1,
		objectIdentity: identity, gateDecisions: 0, retireForTransfer: async () => true };
}

function bootContext(rt, assets, ledger, gate, reuseActive) {
	return { rt, assets, ledger, stats: {}, packs: {}, env: { PHP_MEMORY_REUSE: 'on' },
		heapOf: () => 0, reuseActive, remoteOn: () => false,
		isolateGateOn: () => true, isolatePhpGate: gate,
		dropRuntime() { rt.bootGen++; rt.bootPromise = null; },
	};
}

test('real gate, ledger, spare and boot keep primary, reader, primary to one memory', async t => {
	const assets = await realBootAssets(t);
	if (!assets) return;
	const gate = createIsolatePhpGate(), ledger = createLedger(), spare = createSpare();
	const memoryPool = { serial: 0 };
	const primary = bootActor('php-0', spare, memoryPool);
	const firstLease = await gate.enter(primary, primary.retireForTransfer, { identity: 'php-0' });
	const first = await boot('https://site.example', bootContext(primary, assets, ledger, gate, () => true));
	const firstMemory = primary.memOf.get(first.php);
	assert.ok(firstMemory, 'a real PHP boot registered its WebAssembly memory');
	first.php.exit(0);
	firstLease();

	const reader = bootActor('pf-reader-0', spare, memoryPool);
	assert.equal(await gate.enter(reader, reader.retireForTransfer, { identity: 'pf-reader-0', reader: true }), null,
		'a warm primary keeps its idle memory ownership');
	const replacement = bootActor('php-0', spare, memoryPool);
	gate.register(replacement, 'php-0');
	const readerLease = await gate.enter(reader, reader.retireForTransfer, { identity: 'pf-reader-0', reader: true });
	assert.equal(typeof readerLease, 'function');
	await assert.rejects(boot('https://site.example', bootContext(reader, assets, ledger, gate, () => true)), BootRefused,
		'a reader cannot allocate while the old memory is resident and no spare was offered');
	assert.equal(gate.failed, false);
	readerLease();

	assert.equal(spare.offer(firstMemory, { on: true, inFlight: 0, current: false, guarded: true }), 'kept');
	const recovered = bootActor('php-0', spare, memoryPool);
	const recoveredLease = await gate.enter(recovered, recovered.retireForTransfer, { identity: 'php-0' });
	assert.equal(typeof recoveredLease, 'function', 'the primary is still admitted');
	const second = await boot('https://site.example', bootContext(recovered, assets, ledger, gate, () => true));
	assert.equal(recovered.memOf.get(second.php), firstMemory, 'the next primary takes the one spare memory');
	assert.equal(ledger.runtimes(recovered.runtimeSerial, () => 0).memLive, 1, 'the ledger counts reused memory once');
	second.php.exit(0);
	recoveredLease();
});

test('a boot that throws after PHP exists fences the gate lease', async t => {
	const assets = await realBootAssets(t);
	if (!assets) return;
	const gate = createIsolatePhpGate(), ledger = createLedger(), spare = createSpare();
	const rt = bootActor('pf-reader-0', spare, { serial: 0 });
	const lease = await gate.enter(rt, rt.retireForTransfer, { identity: 'pf-reader-0', reader: true });
	assert.equal(typeof lease, 'function');
	const broken = { ...assets, siteZip: Uint8Array.of(1, 2, 3) };
	await assert.rejects(boot('https://site.example', bootContext(rt, broken, ledger, gate, () => true)));
	assert.ok(ledger.runtimes(-1, () => 0).booted >= 1, 'failure happened after PHP was constructed');
	assert.equal(gate.failed, true);
	assert.equal(gate.assertOwner(rt), false);
	lease();
});

function withPhpHarness({ enabled = true, reader = false } = {}) {
	const realGate = createIsolatePhpGate();
	const actor = { isolateGateOn: enabled, readerIndex: reader ? 0 : -1,
		objectIdentity: reader ? 'pf-reader-0' : 'php-0', retireForTransfer: async () => true,
		retirer: { runStart() {}, runEnd() {} } };
	let enters = 0, releases = 0;
	const gate = {
		async enter(...args) {
			enters++;
			const release = await realGate.enter(...args);
			return release && (() => { releases++; release(); });
		},
		readerRefusalReason: owner => realGate.readerRefusalReason(owner),
		get failed() { return realGate.failed; },
	};
	const phpLock = createPhpLock({ staleAction: 'wait' });
	const text = excerpt('function withPhp(', '\nconst shedAsResponse');
	const made = new Function('phpLock', 'isolatePhpGate', 'rt', 'PHP_SHED', 'ISOLATE_PHP_SHED', `
		let runEpoch = 0, gateWaiting = 0, liveRuns = 0, runtimeDrops = 0;
		const replicaSnapshotTag = Object.freeze({ replica: true });
		const ENV = {}, ISOLATE_ID = 'test-isolate', dbHandler = null;
		const console = { log() {} }, phpRunTraceOn = () => false,
			phpRunLine = () => ({}), withDbRun = (_db, fn) => fn(), dropSpent = () => false,
			dropRuntime = () => {}, abandonRun = () => {};
		${text}
		return { withPhp, counts: () => ({ gateWaiting, liveRuns }) };
	`);
	return { ...made(phpLock, gate, actor, PHP_SHED, ISOLATE_PHP_SHED), realGate, actor,
		counts: () => ({ enters, releases }) };
}

test('withPhp releases a real isolate lease once on return, throw and post-grant shed', async () => {
	const h = withPhpHarness();
	assert.equal(await h.withPhp(async () => 'ok'), 'ok');
	assert.deepEqual(h.counts(), { enters: 1, releases: 1 });
	await assert.rejects(h.withPhp(async () => { throw new Error('php failed'); }), /php failed/);
	assert.deepEqual(h.counts(), { enters: 2, releases: 2 });
	assert.equal(await h.withPhp(() => { throw new Error('must not run'); }, { recheck: async () => ({ late: true }) }), PHP_SHED);
	assert.deepEqual(h.counts(), { enters: 3, releases: 3 });
	assert.equal(h.realGate.assertOwner(h.actor), false);
});

test('withPhp gate:false and readers-off acquire no isolate lease', async () => {
	const h = withPhpHarness();
	assert.equal(await h.withPhp(async () => 'recovery', { gate: false }), 'recovery');
	assert.deepEqual(h.counts(), { enters: 0, releases: 0 });
	const off = withPhpHarness({ enabled: false });
	assert.equal(await off.withPhp(async () => 'ordinary'), 'ordinary');
	assert.deepEqual(off.counts(), { enters: 0, releases: 0 });
});

function abandonHarness(keysOff) {
	const gate = createIsolatePhpGate();
	const rt = { bootPromise: null, retireForTransfer: async () => true };
	const phpLock = createPhpLock();
	let dropped = 0;
	const storage = {};
	const text = excerpt('async function abandonRun(info = {}) {', '\nconst replicaSnapshotTag');
	const made = new Function('phpLock', 'isolatePhpGate', 'rt', 'storage', 'keysOff', 'onDrop', `
		let runEpoch = 0, liveRuns = 1, runtimeDrops = 0, runRelease = null;
		const dbHandler = null, dbState = { sqlDb: {}, sqlStorage: storage, undoLog: null };
		const mailState = { pendingEmails: [], tickMail: null }, cron = { cronMoreGate: null };
		const oc = {}, ENV = {}, ISOLATE_ID = 'test-isolate';
		const holdEndedRunMail = () => {}, endDbRun = () => {},
			resetIfForeignKeysOff = () => keysOff,
			ocReqForget = () => {}, dropRuntime = onDrop,
			deleteFrameR2 = async () => {}, ENDED_R2_DELETE_MS = 10,
			console = { log() {} };
		${text}
		return abandonRun;
	`);
	return { gate, rt, phpLock, abandonRun: made(phpLock, gate, rt, storage, keysOff, () => dropped++),
		get dropped() { return dropped; } };
}

for (const keysOff of [false, true]) {
	test(`abandonRun fences its real isolate lease when foreign keys are ${keysOff ? 'off' : 'on'}`, async () => {
		const h = abandonHarness(keysOff);
		const lease = await h.gate.enter(h.rt, h.rt.retireForTransfer, { identity: 'php-0' });
		assert.equal(typeof lease, 'function');
		let settle;
		const head = h.phpLock.run(() => new Promise(resolve => { settle = resolve; }));
		for (let i = 0; i < 5 && !settle; i++) await Promise.resolve();
		assert.equal(typeof settle, 'function');
		await h.abandonRun();
		assert.equal(h.gate.assertOwner(h.rt), false, 'the ended run cannot retain its isolate lease');
		assert.equal(h.gate.failed, true, 'a later reader cannot trust the old PHP memory');
		assert.equal(h.dropped, keysOff ? 0 : 1, 'foreign-keys reset keeps the runtime for object abort');
		settle('late');
		await head;
		lease(); // a stale finally cannot revive a fenced lease
		assert.equal(h.gate.assertOwner(h.rt), false);
	});
}

// Evaluate the actual public class with lightweight Cloudflare bindings. Its
// constructor runs; methods not invoked by a case need no Worker runtime.
function runtimeClass({ createEngine, discard = discardReplicaJournalIfPresent,
		gate = createIsolatePhpGate(), pool = {} } = {}) {
	const cls = excerpt('export class PhpRuntime extends DurableObject {', '\n// The cached entrypoint');
	const factory = new Function('deps', `
		const { createEngine, discardReplicaJournalIfPresent, gate, pool, readerCount, readerIndex,
			previousRetirement, resettable, txnRecover, observe, refreshImage, capture,
			UnsupportedReaderSchemaError, ReaderBudgetError, serveReader } = deps;
		const DurableObject = class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } };
		const worker = createEngine(), memoryPool = pool, ensureIsolatePhpGate = () => gate;
		const requestObjectPurge = () => {}, sendObjectPurge = () => {}, fetchRuntimeObject = () => {};
		const ISOLATE_ID = 'test-isolate', console = { log() {} };
		${cls.replace('export class PhpRuntime', 'class PhpRuntime')}
		return PhpRuntime;
	`);
	return factory({ createEngine, discardReplicaJournalIfPresent: discard, gate, pool, readerCount,
		readerIndex, previousRetirement, resettable: () => {}, txnRecover: async () => {},
		observe, refreshImage, capture, UnsupportedReaderSchemaError, ReaderBudgetError, serveReader });
}

const env = (readers = '0') => ({ DB_IN_DO: 'on', PHP_IN_DO: 'on', REQUEST_FRAMES: 'on',
	REAL_TRANSACTIONS: 'on', DOSQL_READERS: readers,
	PHP_RUNTIME: { idFromName: name => name } });
const id = name => ({ equals: other => name === other, toString: () => name });
const ctx = (name, storage, blocks = []) => ({ id: id(name), storage,
	blockConcurrencyWhile(fn) { const promise = fn(); blocks.push(promise); return promise; } });
const engine = () => ({ rt: {}, attachStorage() {}, retireAfterAbort: async () => true,
	undo: {}, deleteFrameR2: async () => {}, replicaState: {}, runtimeLive: () => true,
	scheduleSnapshot: fn => fn() });

test('readers-off construction discards primary watchers, but never touches another object', async () => {
	for (const [name, expected] of [['php-0', 1], ['pf-reader-0', 0]]) {
		let drops = 0;
		const blocks = [];
		const Runtime = runtimeClass({ createEngine: engine, discard: () => { drops++; } });
		new Runtime(ctx(name, {}, blocks), env());
		await Promise.all(blocks);
		assert.equal(drops, expected, name);
	}
});

test('a readers-off cleanup error cannot trap the constructor or its recovery', async () => {
	const blocks = [];
	const Runtime = runtimeClass({ createEngine: engine, discard: () => { throw new Error('discard failed'); } });
	new Runtime(ctx('php-0', {}, blocks), env());
	await Promise.all(blocks);
	assert.equal(blocks.length, 1);
});

function sqliteStorage() {
	const db = new DatabaseSync(':memory:');
	const storage = {
		sql: { exec(query, ...params) {
			const statement = db.prepare(query);
			statement.setReturnArrays(true);
			const rows = statement.all(...params);
			return { columnNames: statement.columns().map(column => column.name),
				toArray: () => rows, raw: () => rows, one: () => rows[0] };
		} },
		transactionSync(fn) { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; }
			catch (error) { db.exec('ROLLBACK'); throw error; } },
	};
	return { db, storage };
}

test('committedImage drops watchers on unsupported schema and does not rescan during backoff', async () => {
	const { db, storage } = sqliteStorage();
	db.exec('CREATE TABLE wp_posts(id INTEGER PRIMARY KEY, title TEXT)');
	capture(storage.sql); // install the journal as a prior successful reader image would
	assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='_wp_replica_dirty'").get().n, 1);
	db.exec('CREATE TABLE bad(id INTEGER PRIMARY KEY) WITHOUT ROWID');
	let scans = 0;
	const wrapped = { ...storage, sql: { exec(query, ...params) {
		if (query.includes('sqlite_master')) scans++;
		return storage.sql.exec(query, ...params);
	} } };
	const Runtime = runtimeClass({ createEngine: engine });
	const obj = new Runtime(ctx('php-0', wrapped), env('1'));
	assert.deepEqual(await obj.committedImage(null), { fallback: 'unsupported-schema' });
	assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='_wp_replica_dirty'").get().n, 0);
	const first = scans;
	assert.deepEqual(await obj.committedImage(null), { fallback: 'unsupported-schema' });
	assert.equal(scans, first, 'the second call does not scan or reinstall watchers');
	db.close();
});

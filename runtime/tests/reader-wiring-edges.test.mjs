import assert from 'node:assert/strict';
import test from 'node:test';
import { engineSrc, engineModuleSrc } from './engine-src.mjs';
import { boot } from '../index/boot.mjs';
import { retryIsolateBusyCron } from '../index/alarm-driver.mjs';
import { phpShedResponse } from '../index/pure.mjs';
import { createIsolatePhpGate, ISOLATE_PHP_SHED } from '../isolate-php-gate.mjs';
import { createPhpLock, PHP_SHED } from '../php-lock.mjs';
import { START_BY_RETRY_AFTER_S } from '../start-by.mjs';
import { CRON_SKIP_KEY, CRON_BACKLOG_KEY } from '../index/cron.mjs';
import { CRON_RUN_KEY } from '../cron-health.mjs';
import { EMAIL_DUE_KEY } from '../alarm-arm.mjs';

const objectSource = engineModuleSrc('object-request');
const alarmSource = engineModuleSrc('alarm-driver');
const engineSource = engineSrc();

function excerpt(source, start, end) {
	const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
	assert.ok(a >= 0 && b > a, `source contains ${start} through ${end}`);
	return source.slice(a, b);
}

function isolateAnswer() {
	const helper = excerpt(objectSource, 'function isolateShedResponse() {', '\n// #4984');
	return new Function('phpShedResponse', `${helper}\nreturn isolateShedResponse;`)(phpShedResponse);
}

test('operator work turns an isolate lease refusal into a bounded 503', async () => {
	const operator = excerpt(objectSource, '\tconst operator = async (work, { gate = true } = {}) => {', '\n\t// #1258');
	let calls = 0;
	const run = new Function('ISOLATE_PHP_SHED', 'isolateShedResponse', 'withPhp', 'workerState', `
		${operator}
		return operator(() => { throw Error('operator work must not run'); });
	`);
	const response = await run(ISOLATE_PHP_SHED, isolateAnswer(), async () => { calls++; return ISOLATE_PHP_SHED; }, { runEpoch: 0 });
	assert.equal(calls, 1);
	assert.equal(response.status, 503);
	assert.equal(response.headers.get('x-runtime-wait'), 'isolate-busy');
	assert.equal(response.headers.get('retry-after'), START_BY_RETRY_AFTER_S);
});

test('public object turn releases its pending hold and answers an isolate lease refusal', async () => {
	const turn = objectSource.slice(objectSource.indexOf('\tconst objectRun = await withPhp(async () => {'), objectSource.lastIndexOf('\n}'));
	assert.match(turn, /const objectRun = await withPhp\(/);
	let releases = 0, calls = 0;
	const run = new Function('ISOLATE_PHP_SHED', 'PHP_SHED', 'isolateShedResponse', 'withPhp',
		'releasePending', 'templateQueuePriority', 'req', 'url', 'plan', 'callId', 'callerSignal', 'origin', `
		return (async () => { ${turn} })();
	`);
	const req = new Request('https://site.example/wp-json/wp/v2/posts/1');
	const response = await run(ISOLATE_PHP_SHED, PHP_SHED, isolateAnswer(), async () => { calls++; return ISOLATE_PHP_SHED; },
		() => { releases++; }, () => 0, req, new URL(req.url), { shedMs: 0, startBy: 0, byStartBy: false }, null, null, 'https://site.example');
	assert.equal(calls, 1);
	assert.equal(releases, 1, 'a shed turn never runs its own finally');
	assert.equal(response.status, 503);
	assert.equal(response.headers.get('x-runtime-wait'), 'isolate-busy');
});

function storage() {
	const data = new Map();
	let alarm = Date.now() + 60000;
	return { data, get: async key => data.get(key), put: async (key, value) => { data.set(key, value); },
		getAlarm: async () => alarm, setAlarm: async at => { alarm = at; }, get alarm() { return alarm; } };
}

async function cronSkipCase(result) {
	const source = excerpt(alarmSource, '\t\t\t\tif (cr === PHP_SHED || cr === ISOLATE_PHP_SHED || (cr && cr.notRun)) {', '\n\t\t\t\tif (cr && cr.ended)');
	const run = new Function('PHP_SHED', 'ISOLATE_PHP_SHED', 'retryIsolateBusyCron', 'CRON_SKIP_KEY', 'CRON_RUN_KEY',
		'cronRunDeferred', 'workerState', 'storage', 'result', `
		return (async () => {
			const cr = result, queuedAt = Date.now() - 30, begun = true, emailRush = true, emailDueAt = Date.now() - 1;
			const runStart = { rec: { startedAt: Date.now() } };
			const self = { env: { CRON_INTERVAL_MS: '60000' }, ctx: { storage } };
			leg: { ${source.replaceAll('this.ctx.storage', 'self.ctx.storage').replaceAll('this.env', 'self.env')} }
			return storage;
		})();
	`);
	return run(PHP_SHED, ISOLATE_PHP_SHED, retryIsolateBusyCron, CRON_SKIP_KEY, CRON_RUN_KEY,
		(_old, _at, reason) => ({ deferred: reason }), { phpPending: 0 }, storage(), result);
}

test('cron lease refusal records isolate-busy, restores due work and arms a short retry', async () => {
	const store = await cronSkipCase(ISOLATE_PHP_SHED);
	assert.equal(store.data.get(CRON_SKIP_KEY)?.skipped, 'isolate-busy');
	assert.equal(store.data.get(CRON_RUN_KEY)?.deferred, 'isolate-busy');
	assert.ok(Number.isFinite(store.data.get(CRON_BACKLOG_KEY)), 'the consumed cron mark is restored');
	assert.ok(Number.isFinite(store.data.get(EMAIL_DUE_KEY)), 'the due email mark is restored');
	assert.ok(store.alarm <= Date.now() + 5000, 'the retry is sooner than the next normal alarm');
	const ordinary = await cronSkipCase(PHP_SHED);
	assert.equal(ordinary.data.get(CRON_SKIP_KEY)?.skipped, 'no-turn');
	assert.equal(ordinary.data.has(CRON_BACKLOG_KEY), false, 'an ordinary lock shed has its own retry path');
});

test('boot refuses PHP allocation unless the isolate gate still owns the lease', async () => {
	const events = [];
	const gate = createIsolatePhpGate({ log: row => events.push(row) });
	const rt = { bootGen: 0, spare: { mib: 0 }, readerIndex: -1, gateDecisions: 0, objectIdentity: 'php-0',
		retireForTransfer: async () => true };
	const release = await gate.enter(rt, rt.retireForTransfer, { identity: 'php-0' });
	assert.equal(typeof release, 'function');
	let drops = 0;
	const fenced = { leaseToken: owner => gate.leaseToken(owner), assertOwner: () => false,
		fail: (...args) => gate.fail(...args), get failed() { return gate.failed; } };
	await assert.rejects(boot('https://site.example', {
		rt, assets: { loader: null, wasmModule: null, siteZip: null, opcacheZip: null },
		stats: {}, ledger: { runtimes: () => ({ memLive: 0 }) }, env: {},
		reuseActive: () => false, remoteOn: () => false, isolateGateOn: () => true,
		isolatePhpGate: fenced, dropRuntime: () => { drops++; },
	}), /PHP boot without isolate memory grant/);
	assert.equal(drops, 1);
	assert.equal(gate.failed, true);
	assert.ok(events.some(row => row.reason === 'boot-without-lease'), 'the exact fence ran before PHP allocation');
	release();
});

test('a tagged image snapshot takes the PHP lock but no isolate memory lease', async () => {
	const withPhpSource = excerpt(engineSource, 'function withPhp(', '\nconst shedAsResponse');
	let enters = 0, releases = 0;
	const rt = { isolateGateOn: true, readerIndex: -1, objectIdentity: 'php-0',
		retireForTransfer: async () => true, retirer: { runStart() {}, runEnd() {} } };
	const gate = { async enter() { enters++; return () => { releases++; }; } };
	const factory = new Function('phpLock', 'isolatePhpGate', 'rt', 'PHP_SHED', 'ISOLATE_PHP_SHED', `
		let runEpoch = 0, gateWaiting = 0, liveRuns = 0, runtimeDrops = 0;
		const replicaSnapshotTag = Object.freeze({ replica: true });
		const ENV = {}, ISOLATE_ID = 'test-isolate', dbHandler = null;
		const console = { log() {} }, phpRunTraceOn = () => false, phpRunLine = () => ({}),
			withDbRun = (_db, fn) => fn(), dropSpent = () => false, dropRuntime = () => {}, abandonRun = () => {};
		${withPhpSource}
		return { withPhp, replicaSnapshotTag };
	`);
	const { withPhp, replicaSnapshotTag } = factory(createPhpLock(), gate, rt, PHP_SHED, ISOLATE_PHP_SHED);
	assert.equal(await withPhp(() => 'image', { tag: replicaSnapshotTag }), 'image');
	assert.equal(enters, 0, 'an image uses SQLite only and allocates no PHP memory');
	assert.equal(releases, 0);
	assert.equal(await withPhp(() => 'ordinary', { tag: { replica: true } }), 'ordinary');
	assert.equal(enters, 1, 'an ordinary PHP turn still takes the lease');
	assert.equal(releases, 1);
});

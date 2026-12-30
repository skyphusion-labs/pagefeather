// #4320. Import both production entries, bridges and drivers. Each bundle
// gets a separate engine stub because each wraps the default worker in place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { guardMysql } from '../mysql-transport.mjs';

const moduleUrl = source => 'data:text/javascript,' + encodeURIComponent(source);
const engine = moduleUrl(`
	export const calls = [];
	export function setDbHandler() {}
	export default { fetch() { calls.push('worker'); return new Response('served'); } };
	export class Pages {
		constructor(ctx, env) { this.env = env; }
		fetch() { calls.push(this instanceof PhpRuntime ? 'PhpRuntime' : 'Pages'); return new Response('served'); }
	}
	export class PhpRuntime extends Pages {}
`);
const mysql2 = moduleUrl(`
	export let attempts = 0;
	export const sent = [];
	export const hang = { sql: null };
	export async function createConnection() {
		attempts++;
		return {
			query: ({ sql }) => { sent.push(sql); return sql === hang.sql ? new Promise(() => {}) : Promise.resolve([{ affectedRows: 1 }]); },
			async end() {}, destroy() {},
		};
	}
`);
const hook = registerHooks({
	resolve(specifier, context, next) {
		if (specifier === './index.js' && /\/index-a(-lean)?\.js$/.test(context.parentURL)) {
			return { url: engine + '#' + context.parentURL.split('/').at(-1), shortCircuit: true };
		}
		if (specifier === 'mysql2/promise') return { url: mysql2, shortCircuit: true };
		if (specifier === 'cloudflare:sockets') {
			return { url: new URL('./fixtures/lean/fake-cf-sockets.mjs', import.meta.url).href, shortCircuit: true };
		}
		const resolved = next(specifier, context);
		return /\/runtime\/[^/]+\.js$/.test(resolved.url) ? { ...resolved, format: 'module' } : resolved;
	},
});
const [full, lean, fullBridge, leanBridge, driver, { LeanMysql }] = await Promise.all([
	import('../index-a.js'), import('../index-a-lean.js'), import('../mysql-bridge.js'),
	import('../mysql-lean-bridge.js'), import(mysql2), import('../mysql-lean.js'),
]).finally(() => hook.deregister());

const secrets = {
	MYSQL_DIRECT_HOST: 'sample.mysql.database.azure.com',
	MYSQL_DIRECT_USER: 'sample', MYSQL_DIRECT_DATABASE: 'sampledb', MYSQL_DIRECT_PASSWORD: 'synthetic',
};
const direct = { MYSQL_TRANSPORT: 'direct', ...secrets };
const pooled = { HYPERDRIVE: { host: 'pooled' } };
const mixed = { ...pooled, ...direct };

test('#4320 full transport matrix', async () => {
	for (const mode of [undefined, null, '', 'direct', 'hyperdrive', 'Direct']) {
		for (let mask = 0; mask < 32; mask++) {
			const env = mode === undefined ? {} : { MYSQL_TRANSPORT: mode };
			Object.keys(secrets).forEach((key, i) => {
				if (mask & (1 << i)) env[key] = secrets[key];
			});
			if (mask & 16) Object.assign(env, pooled);
			const allowed = (mode === undefined || mode === 'hyperdrive') && mask === 16;
			let calls = 0;
			const response = await guardMysql(env, () => { calls++; return new Response('served'); }, false);
			assert.equal(response.status, allowed ? 200 : 503);
			assert.equal(calls, Number(allowed));
		}
	}
});

test('#4320 full bridge refuses before opening mysql2', async () => {
	try {
		for (const env of [direct, mixed, { ...pooled, MYSQL_DIRECT_USER: 'extra' }]) {
			assert.deepEqual(await fullBridge.mysqlQuery(env, { mysql: 'SELECT 1' }),
				{ ok: false, error: 'MYSQL_TRANSPORT_INVALID' });
			assert.equal(driver.attempts, 0);
		}
		assert.equal((await fullBridge.mysqlQuery(pooled, { mysql: 'SELECT 1' })).ok, true);
		assert.equal(driver.attempts, 1);
	} finally { await fullBridge.mysqlEnd(); }
});

test('#5027 mysql2: a query timeout in our transaction fails the rest of the run', async (t) => {
	t.mock.method(console, 'log', () => {});
	const env = { ...pooled, DB_QUERY_TIMEOUT_MS: '30' };
	const send = (mysql, more) => fullBridge.mysqlQuery(env, { mysql, ...more });
	for (const clear of [fullBridge.mysqlReset, fullBridge.mysqlAbandon, fullBridge.mysqlEnd]) {
		for (const fatal of [false, true]) {
			driver.sent.length = 0;
			assert.equal((await send('START TRANSACTION', { ours: true })).ok, true);
			driver.hang.sql = 'INSERT INTO t VALUES (2)';
			assert.equal((await send(driver.hang.sql)).ok, false);
			driver.hang.sql = null;
			const later = await send('INSERT INTO t VALUES (3)');
			assert.deepEqual([later.ok, later.errno], [false, 2013]);
			const settled = await fullBridge.mysqlSettle(fatal);
			if (fatal) assert.deepEqual(settled, { rolledBack: true });
			else assert.deepEqual([settled.failed, settled.unknown], [true, true]);
			assert.deepEqual(driver.sent, ['START TRANSACTION', 'INSERT INTO t VALUES (2)'], 'nothing more is sent');
			await clear();
			assert.equal((await send('SELECT 1')).ok, true, clear.name);
		}
	}
	// With no transaction of ours, the run goes on, as before.
	await fullBridge.mysqlEnd();
	driver.hang.sql = 'SELECT 2';
	assert.equal((await send('SELECT 2')).ok, false);
	driver.hang.sql = null;
	assert.equal((await send('SELECT 3')).ok, true);
	await fullBridge.mysqlEnd();
});

test('#4320 entry fetch guards', async () => {
	for (const entry of [full, lean]) {
		const { calls } = await import(engine + (entry === full ? '#index-a.js' : '#index-a-lean.js'));
		const targets = entry === full ? ['worker', 'Pages'] : ['worker', 'Pages', 'PhpRuntime'];
		for (const target of targets) {
			for (const env of [mixed, { ...pooled, ...secrets }, direct, pooled]) {
				const req = new Request('https://site.invalid/');
				const allowed = env === pooled || (env === direct && entry === lean);
				calls.length = 0;
				const response = await (target === 'worker' ? entry.default.fetch(req, env, {}) : new entry[target]({}, env).fetch(req));
				assert.equal(response.status, allowed ? 200 : 503, target);
				assert.deepEqual(calls, allowed ? [target] : []);
			}
		}
	}
});

test('#4320 no retry outside a request', async () => {
	let attempts = 0;
	globalThis.__leanSocket = () => { attempts++; throw new Error('offline'); };
	try {
		const result = await leanBridge.mysqlQuery(direct, { mysql: 'SELECT 1' });
		assert.equal(result.error, 'MYSQL_DIRECT_UNAVAILABLE');
		assert.equal(attempts, 1);
	} finally { await leanBridge.mysqlEnd(); delete globalThis.__leanSocket; }
});

function packet(data) {
	return Buffer.concat([Buffer.from([data.length, 0, 0, 0]), Buffer.from(data)]);
}
function socket(replies) {
	const greeting = Buffer.concat([Buffer.from('\x0a8.0.0\0'), Buffer.alloc(4), Buffer.from('abcdefgh\0'),
		Buffer.from([9, 0x8a, 45, 2, 0, 8, 0, 21]), Buffer.alloc(10), Buffer.from('123456789012\0caching_sha2_password\0')]);
	const parts = packets => ({
		readable: new ReadableStream({ start(c) { for (const data of packets) c.enqueue(packet(data)); c.close(); } }),
		writable: new WritableStream(), close() {},
	});
	return { ...parts([greeting]), startTls: () => ({ ...parts(replies), opened: Promise.resolve() }) };
}
const ok = [0, 1, 0, 2, 0, 0, 0];
async function run(replies, expected) {
	globalThis.__leanSocket = () => socket(replies);
	try {
		const response = await guardMysql(direct, async () => {
			const result = await leanBridge.mysqlQuery(direct, { mysql: 'SELECT 1' });
			assert.equal(result.ok, expected === 200);
			if (!result.ok) assert.equal(result.error, 'MYSQL_DIRECT_UNAVAILABLE');
			return new Response('served');
		});
		assert.equal(response.status, expected);
	} finally { await leanBridge.mysqlEnd(); delete globalThis.__leanSocket; }
}

test('#4320 AuthMoreData length even on fast success', async () => {
	await run([[1, 3], ok, ok], 200);
	await run([[1, 3, 0], ok, ok], 503);
});

test('#4320 class 08 without a listed session errno', async () => {
	await run([ok, [255, 1146 & 255, 1146 >> 8, ...Buffer.from('#08S01')]], 503);
});

test('#4320 only the pending quit packet can write during shutdown', async () => {
	const pending = Promise.withResolvers();
	const writes = [];
	// Only the first write waits. A stray second write must fail the test immediately.
	const client = new LeanMysql({
		readable: new ReadableStream(),
		writable: { getWriter: () => ({ write(packet) { if (writes.push(packet[4]) === 1) return pending.promise; } }) },
		close() {},
	});
	client.direct = client.tlsStarted = true;
	const ending = client.end();
	try {
		await assert.rejects(client.writePacket(0, Uint8Array.of(3)), /MYSQL_DIRECT_UNVERIFIED/);
		assert.deepEqual(writes, [1]);
	} finally { pending.resolve(); await ending; }
});

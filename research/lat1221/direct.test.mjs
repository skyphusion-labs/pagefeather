import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { openDirect } from './direct.mjs';
const source = readFileSync(new URL('../../runtime/mysql-lean.js', import.meta.url));
const { LeanMysql } = await import('data:text/javascript;base64,' + source.toString('base64'));
const host = 'lat1221-direct.mysql.database.azure.com';
const env = { LAT_USER: 'sample', LAT_PASSWORD: 'fixture', LAT_DB: 'sample' };

for (const mode of ['ok', 'missing', 'rejected']) {
	test(mode, async () => {
		const plain = [], secure = [];
		const greeting = new Uint8Array(55);
		greeting.set([51, 0, 0, 0, 10, 56, 0]);
		greeting[21] = mode === 'missing' ? 0 : 8;
		function stream(packet, writes) {
			return {
				readable: new ReadableStream({ start(c) { c.enqueue(packet); c.close(); } }),
				writable: new WritableStream({ write(bytes) { writes.push(Buffer.from(bytes)); } }),
				close() {},
			};
		}
		const tcp = stream(greeting, plain);
		tcp.startTls = () => {
			assert.ok(!tcp.readable.locked && !tcp.writable.locked);
			return { ...stream(Uint8Array.of(1, 0, 0, 3, 0), secure),
				opened: mode === 'rejected' ? Promise.reject(new Error('TLS rejected')) : Promise.resolve() };
		};
		const result = openDirect(host, env, LeanMysql, (target, options) => {
			assert.equal(target.hostname, 'lat1221-direct.mysql.database.azure.com');
			assert.equal(target.port, 3306);
			assert.equal(options.secureTransport, 'starttls');
			return tcp;
		});
		if (mode === 'ok') (await result).destroy();
		else await assert.rejects(result, mode === 'missing' ? /did not offer TLS/ : /TLS rejected/);
		assert.equal(Buffer.concat(plain).length, mode === 'missing' ? 0 : 36);
		if (mode === 'ok') assert.ok(Buffer.concat(secure).includes('sample'));
		else assert.equal(secure.length, 0);
	});
}
test('no Hyperdrive fallback', async () => {
	await assert.rejects(openDirect(host, { ...env, HYPERDRIVE: {} }, LeanMysql), /bindings invalid/);
});
test('preflight refuses an empty session cipher', async () => {
	class NoCipher {
		async handshake(u, p, d, upgrade) {
			this.reader = this.writer = { releaseLock() {} };
			await upgrade();
		}
		async query() { return { rows: [] }; }
		destroy() {}
	}
	const tcp = { startTls: () => ({ readable: new ReadableStream(), writable: new WritableStream() }) };
	await assert.rejects(openDirect(host, { ...env, LAT_PREFLIGHT: '1' }, NoCipher, () => tcp), /unconfirmed/);
});

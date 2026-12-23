// observer.mjs on real workerd: overlapping requests keep their own id, and a client that leaves reaches the abort line.
// Needs deploy/tools/node_modules (npm ci --prefix deploy/tools).
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../../../deploy/tools/package.json', import.meta.url));
const { Miniflare } = require('miniflare');
const esbuild = require('esbuild');

const WORKER = `
import { observe } from './observer.mjs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class Client {
	static async connect() { await sleep(20); return new Client(); }
	async query(ms) { await sleep(ms < 0 ? 30000 : ms); }
}
export default observe({ async fetch(req) {
	const n = Number(new URL(req.url).searchParams.get('n'));
	const c = await Client.connect();
	if (n < 0) await c.query(-1);
	for (let i = 0; i < n; i++) await c.query((i * 7) % 13);
	return new Response('ok');
} }, Client);
`;

test('overlapping requests and a disconnect on workerd', async (t) => {
	const built = await esbuild.build({
		stdin: { contents: WORKER, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'js' },
		bundle: true, format: 'esm', write: false, external: ['node:*'],
	});
	let out = '';
	const mf = new Miniflare({
		modules: true, script: built.outputFiles[0].text, port: 0,
		compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat', 'enable_request_signal'],
		handleRuntimeStdio(stdout, stderr) { stdout.on('data', (d) => { out += d; }); stderr.on('data', (d) => { out += d; }); },
	});
	t.after(() => mf.dispose());
	const base = await mf.ready;
	const lines = () => out.split('\n').filter((l) => l.startsWith('{"m":"obs"')).map((l) => JSON.parse(l));
	const until = async (ok) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50)); };

	const ns = Array.from({ length: 16 }, (_, i) => i + 1);
	await Promise.all(ns.map((n) => fetch(new URL('/?n=' + n, base), { headers: { 'x-perf-id': 'r' + n } }).then((r) => r.text())));
	await until(() => lines().filter((l) => l.at === 'settle').length === 16);
	for (const n of ns) {
		const settle = lines().find((l) => l.at === 'settle' && l.id === 'r' + n);
		assert.ok(settle, 'no settle line for r' + n);
		assert.deepEqual([settle.connects, settle.queries, settle.status, settle.phase], [1, n, 200, 'none']);
	}
	assert.equal(Math.max(...lines().map((l) => l.unknownCalls)), 0);

	// A TCP reset: local workerd does not report a half close (FIN) to the worker, only a reset. What the edge
	// reports for a client that closes is proved live by forced.py, not here.
	const req = net.connect(Number(base.port), '127.0.0.1');
	req.on('error', () => {});
	req.write('GET /?n=-1 HTTP/1.1\r\nHost: x\r\nx-perf-id: gone\r\n\r\n');
	await until(() => lines().some((l) => l.id === 'gone'));
	await new Promise((r) => setTimeout(r, 300));
	req.resetAndDestroy();
	await until(() => lines().some((l) => l.id === 'gone' && l.at === 'abort'));
	const abort = lines().find((l) => l.id === 'gone' && l.at === 'abort');
	assert.ok(abort, 'no abort line: the disconnect did not reach request.signal');
	assert.equal(abort.phase, 'query');
	assert.ok(abort.phaseMs >= 200, 'phase age ' + abort.phaseMs);
});

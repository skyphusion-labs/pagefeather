// Controls for observer.mjs in Node: what it returns, what it logs, and what it must never do.
import test from 'node:test';
import assert from 'node:assert/strict';
import { observe } from '../observer.mjs';

function deferred() {
	let resolve, reject;
	const promise = new Promise((a, b) => { resolve = a; reject = b; });
	return { promise, resolve, reject };
}

function setup(handle) {
	const calls = [];
	class Client {
		static connect() { const d = deferred(); calls.push(d); return d.promise; }
		query() { const d = deferred(); calls.push(d); return d.promise; }
	}
	const lines = [];
	let t = 1000;
	const worker = observe({ fetch: (req) => handle(Client, req), queue: 'kept' }, Client, { now: () => t, log: (l) => lines.push(JSON.parse(l)), iso: 'iso1' });
	// Any use of the context or a timer would change the lifetime of a request: the observer must not.
	const ctx = new Proxy({}, { get: (_, k) => { throw new Error('the observer used ctx.' + String(k)); } });
	const call = (id, controller = new AbortController()) => worker.fetch(
		new Request('https://x.invalid/secret-path?token=hunter2', { signal: controller.signal, headers: { ...(id ? { 'x-perf-id': id } : {}), authorization: 'Bearer hunter2' } }), {}, ctx);
	return { worker, calls, lines, call, tick: (ms) => { t += ms; } };
}

const ok = () => new Response('ok', { status: 201 });

test('each wrapped call returns the promise of the original call, and the response promise is the handler one', async () => {
	let original, seen, returned;
	const h = setup((Client) => {
		const c = new Client();
		seen = c.query('SELECT 1');
		original = h.calls.at(-1).promise;
		h.calls.at(-1).resolve('r');
		returned = Promise.resolve(ok());
		return returned;
	});
	const out = h.call('a');
	assert.equal(seen, original);
	assert.equal(out, returned);
	await out;
	assert.equal(h.worker.queue, 'kept');
});

test('a rejected connect gives the same error, is counted, and leaves no unhandled rejection', async () => {
	const unhandled = [];
	const on = (e) => unhandled.push(e);
	process.on('unhandledRejection', on);
	const boom = new Error('connect refused to 10.0.0.9 password hunter2');
	const h = setup(async (Client) => {
		const p = Client.connect();
		h.calls.at(-1).reject(boom);
		await assert.rejects(p, (e) => e === boom);
		return ok();
	});
	await h.call('a');
	await new Promise((r) => setTimeout(r, 20));
	process.off('unhandledRejection', on);
	assert.deepEqual(unhandled, []);
	const settle = h.lines.find((l) => l.at === 'settle');
	assert.equal(settle.failed, 1);
	assert.equal(settle.status, 201);
	assert.equal(settle.phase, 'none');
	assert.doesNotMatch(JSON.stringify(h.lines), /hunter2|10\.0\.0\.9|secret-path|SELECT|refused/);
});

for (const phase of ['connect', 'query']) {
	test('an abort while a ' + phase + ' is open names the phase and its age, for a call that never settles', async () => {
		const h = setup(async (Client) => {
			await (phase === 'connect' ? Client.connect() : new Client().query('SELECT secret'));
			return ok();
		});
		const controller = new AbortController();
		void h.call('a', controller);
		h.tick(700);
		controller.abort();
		assert.deepEqual(h.lines.map((l) => l.at), ['start', 'abort']);
		const abort = h.lines[1];
		assert.equal(abort.phase, phase);
		assert.equal(abort.phaseMs, 700);
		assert.equal(abort.ageMs, 700);
		assert.equal(abort.id, 'a');
	});
}

test('a request without a well formed id logs nothing and its calls count as unknown', async () => {
	const h = setup(async (Client) => {
		const p = new Client().query('SELECT 1');
		h.calls.at(-1).resolve();
		await p;
		return ok();
	});
	await h.call(null);
	await h.call('bad id!');
	await h.call('x'.repeat(81));
	assert.equal(h.lines.length, 0);
	await h.call('a');
	assert.equal(h.lines.at(-1).unknownCalls, 3);
	assert.equal(h.lines.at(-1).queries, 1);
});

test('a call made after the response settled is unknown, never counted to the request', async () => {
	const { AsyncResource } = await import('node:async_hooks');
	let bound;
	const h = setup((Client) => {
		bound = AsyncResource.bind(() => new Client().query('later'));
		return Promise.resolve(ok());
	});
	await h.call('a');
	void bound();
	await h.call('b');
	const last = h.lines.at(-1);
	assert.equal(last.id, 'b');
	assert.equal(last.unknownCalls, 1);
	assert.equal(last.queries, 0);
});

test('a handler that rejects settles with status 0 and the same error', async () => {
	const boom = new Error('x');
	const h = setup(async () => { throw boom; });
	await assert.rejects(h.call('a'), (e) => e === boom);
	assert.equal(h.lines.at(-1).status, 0);
});

test('the settle line carries the time spent in connect and in query', async () => {
	const h = setup(async (Client) => {
		const connecting = Client.connect();
		h.tick(30);
		h.calls.at(-1).resolve();
		await connecting;
		const querying = new Client().query('q');
		h.tick(500);
		h.calls.at(-1).resolve();
		await querying;
		return ok();
	});
	await h.call('a');
	const settle = h.lines.at(-1);
	assert.deepEqual([settle.connectMs, settle.queryMs, settle.ageMs], [30, 500, 530]);
});

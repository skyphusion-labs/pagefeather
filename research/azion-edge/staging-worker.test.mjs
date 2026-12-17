import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === 'cloudflare:workers') {
			return {
				url: 'data:text/javascript,export class DurableObject { constructor(_ctx, env) { this.env = env; } }',
				shortCircuit: true,
			};
		}
		return nextResolve(specifier, context);
	},
});
const { StagingState } = await import('./staging-worker.mjs');

test('media operations require the scoped fields used by that operation', async t => {
	const requests = [];
	const token = 'a'.repeat(64);
	const env = {
		PF_ORIGIN_TOKEN: token,
		MEDIA: {
			async list({ prefix }) {
				requests.push(prefix);
				return { objects: [{ key: 'uploads/photo.jpg' }, { key: 'private/record.sql' }]
					.filter(item => !prefix || item.key.startsWith(prefix)), delimitedPrefixes: [] };
			},
		},
	};
	const socket = new EventTarget();
	socket.accept = () => {};
	socket.readyState = 1;
	socket.close = () => socket.dispatchEvent(new Event('close'));
	const NativeResponse = globalThis.Response;
	crypto.subtle.timingSafeEqual = (left, right) => left.every((value, i) => value === right[i]);
	globalThis.WebSocketPair = class {
		constructor() {
			this.client = {};
			this.server = socket;
		}
	};
	globalThis.Response = class extends NativeResponse {
		constructor(body, options) {
			super(body, options.status === 101 ? { status: 200 } : options);
		}
	};
	t.after(() => {
		delete crypto.subtle.timingSafeEqual;
		delete globalThis.WebSocketPair;
		globalThis.Response = NativeResponse;
	});
	new StagingState({ storage: { sql: { exec() {} } } }, env).session();
	t.after(() => socket.close());
	function message(data) {
		return new Promise(resolve => {
			socket.send = resolve;
			socket.dispatchEvent(new MessageEvent('message', { data }));
		});
	}
	assert.equal(await message(token), 'ready');
	for (const item of [
		{ op: 'list', key: 'uploads/photo.jpg' },
		{ op: 'list', prefix: 'private/' },
		{ op: 'list', prefix: ['uploads/'] },
		{ op: 'list', prefix: 'uploads/../private/' },
		{ op: 'copy', from: 'uploads/photo.jpg' },
		{ op: 'image', key: 'uploads/photo.jpg' },
	]) {
		const result = JSON.parse(await message(JSON.stringify({ kind: 'media', payload: item })));
		assert.equal(result.ok, false, JSON.stringify(item));
	}
	const result = JSON.parse(await message(JSON.stringify({ kind: 'media', payload: { op: 'list', prefix: 'uploads/' } })));
	assert.deepEqual(result.keys, ['uploads/photo.jpg']);
	assert.deepEqual(requests, ['uploads/']);
});

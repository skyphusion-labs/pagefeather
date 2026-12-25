// node --test research/repeat-4380/tests/gate.test.mjs (#4404)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate } from '../gate.mjs';

async function innerSignal(vars) {
	let seen;
	const site = { fetch: async (req) => { seen = req; return new Response('ok'); } };
	const client = new AbortController();
	const req = new Request('https://site.example/wp-json/wc/store/v1/products/7', { headers: { authorization: 'Bearer k', 'x-client': '1' }, signal: client.signal });
	await gate(site).fetch(req, { LOAD_KEY: 'k', ...vars }, {});
	assert.equal(seen.headers.get('x-client'), null);
	client.abort();
	return seen.signal.aborted;
}

test('the default gate hides the client disconnect from the runtime', async () => {
	assert.equal(await innerSignal({}), false);
	assert.equal(await innerSignal({ GATE_CLIENT_SIGNAL: 'off' }), false);
});

test('GATE_CLIENT_SIGNAL=on: the inner request follows the client signal', async () => {
	assert.equal(await innerSignal({ GATE_CLIENT_SIGNAL: 'on' }), true);
});

test('the hold write is admitted only with GATE_HOLD=on, and only with the load key', async () => {
	const site = { fetch: async (req) => new Response(req.headers.get('x-trial-op')) };
	const post = async (vars, auth = 'Bearer k') => {
		const res = await gate(site).fetch(new Request('https://site.example/hold/70001/3', { method: 'POST', headers: { authorization: auth } }), { LOAD_KEY: 'k', ...vars }, {});
		return res.status === 200 ? res.text() : res.status;
	};
	assert.equal(await post({}), 404);
	assert.equal(await post({ GATE_HOLD: 'off' }), 404);
	assert.equal(await post({ GATE_HOLD: 'on' }), 'hold');
	assert.equal(await post({ GATE_HOLD: 'on' }, 'Bearer x'), 404);
});

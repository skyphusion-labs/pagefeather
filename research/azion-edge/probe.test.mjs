import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('only the matching token reaches the Wasm probe', async () => {
	const token = randomBytes(32).toString('hex');
	const digest = createHash('sha256').update(token).digest('hex');
	const template = await readFile(new URL('./probe.mjs', import.meta.url), 'utf8');
	const source = template.replace('PROBE_AUTH_DIGEST', digest);
	const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
	const get = headers => worker.fetch(new Request('https://probe.invalid/', { headers }));
	const response = await get({ 'x-probe-token': token });
	assert.equal(response.status, 200);
	assert.equal((await response.json()).synchronousResult, 42);
	assert.equal((await get({ 'x-probe-token': '0'.repeat(64) })).status, 404);
	assert.equal((await get({})).status, 404);
});

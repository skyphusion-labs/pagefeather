'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { attachApi, install } = require('./conformance-auth.cjs');

const origin = 'https://test.bunny.run';
const token = 'synthetic-probe-token';

function capture(responses) {
	const calls = [];
	const context = {
		async fetch(input, options) {
			calls.push([input, options]);
			const [status, location] = responses.shift();
			return { status: () => status, headers: () => ({ location }), async dispose() {} };
		},
	};
	return { context: attachApi(context, origin, token), calls };
}

test('API adds the probe on a same-origin login redirect and drops the POST body', async () => {
	const { context, calls } = capture([[302, '/wp-admin/'], [200]]);
	const response = await context.fetch('/wp-login.php', { method: 'POST', form: { pwd: 'synthetic' } });
	assert.equal(response.status(), 200);
	assert.deepEqual(calls.map(([url, o]) => [url, o.method, o.headers['x-pagefeather-probe'], o.maxRedirects, o.form]), [
		[origin + '/wp-login.php', 'POST', token, 0, { pwd: 'synthetic' }],
		[origin + '/wp-admin/', 'GET', token, 0, undefined],
	]);
});

test('API rejects foreign origins, downgraded protocols and credentialed URLs before sending', async () => {
	for (const offsite of ['https://other.bunny.run', 'http://test.bunny.run',
		'https://test.bunny.run:8443', 'https://user@test.bunny.run']) {
		const { context, calls } = capture([[302, offsite]]);
		await assert.rejects(context.fetch(offsite), /configured origin/);
		assert.equal(calls.length, 0);
		await assert.rejects(context.fetch('/redirect'), /configured origin/);
		assert.equal(calls.length, 1);
	}
});

test('API preserves 307 bodies and respects callers that request no redirects', async () => {
	const { context, calls } = capture([[307, '/target'], [200], [302, '/login']]);
	await context.fetch('/post', { method: 'POST', data: 'payload', params: { nonce: 'synthetic' } });
	assert.equal(calls[1][1].data, 'payload');
	assert.equal(calls[1][1].params, undefined);
	assert.equal((await context.fetch('/check', { maxRedirects: 0 })).status(), 302);
	assert.equal(calls.length, 3);
});

async function server(t, handle) {
	const instance = createServer(handle);
	await new Promise((resolve) => instance.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise((resolve) => instance.close(resolve)));
	return 'http://127.0.0.1:' + instance.address().port;
}

test('pinned Chromium and Playwright API isolate the probe across real redirects', {
	skip: !process.env.PF_TEST_PLAYWRIGHT_DIR,
}, async (t) => {
	const requireUpstream = createRequire(join(resolve(process.env.PF_TEST_PLAYWRIGHT_DIR), 'package.json'));
	const playwright = requireUpstream('playwright-core');
	const external = [];
	const internal = [];
	const offsite = await server(t, (req, res) => {
		external.push(req.headers[ 'x-pagefeather-probe' ]);
		res.end('foreign');
	});
	const local = await server(t, (req, res) => {
		internal.push([req.url, req.headers[ 'x-pagefeather-probe' ]]);
		if (req.url === '/external') res.writeHead(302, { location: offsite + '/target' });
		else if (req.url === '/internal') res.writeHead(302, { location: '/target', 'set-cookie': 'session=fixture; Path=/' });
		res.end('fixture ' + (req.headers.cookie ?? ''));
	});
	install(playwright, local, token);
	const browser = await playwright.chromium.launch({ headless: true });
	t.after(() => browser.close());
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(local + '/internal');
	assert.match(await page.locator('body').innerText(), /session=fixture/);
	assert.equal(internal.find(([path]) => path === '/target')[1], token);
	await page.goto(local + '/external');
	assert.deepEqual(external, [undefined]);
	const api = await playwright.request.newContext({ baseURL: local });
	try {
		await assert.rejects(api.get('/external'), /configured origin/);
		assert.deepEqual(external, [undefined]);
		await assert.rejects(context.request.get(local + '/external'), /configured origin/);
		assert.deepEqual(external, [undefined]);
		const response = await api.get('/internal');
		assert.match(await response.text(), /session=fixture/);
		assert.equal(internal.at(-1)[1], token);
	} finally {
		await api.dispose();
		await context.close();
	}
});

'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { attachApi, attachBrowserContext } = require('../bunny-edge/conformance-auth.cjs');
const origin = 'https://pf-azion-fixture.example.workers.dev';
const key = 'synthetic-fixture-key';

test('Azion API uses the gateway header and refuses a foreign redirect', async () => {
	const calls = [];
	const client = attachApi({
		async fetch(url, options) {
			calls.push([url, options.headers]);
			return { status: () => 302, headers: () => ({ location: 'https://external.invalid/' }), async dispose() {} };
		},
	}, origin, key, origin, 'x-stage-key');
	await assert.rejects(client.fetch('/'), /configured origin/);
	assert.deepEqual(calls, [[origin + '/', { 'x-stage-key': key }]]);
});

test('Azion browser applies the key to one hop on the exact HTTPS origin', async () => {
	let pause;
	const calls = [];
	await attachBrowserContext({
		request: { async fetch() {} },
		on() {},
		newPage() { return {}; },
		async newCDPSession() {
			return {
				on(event, callback) { pause = callback; },
				async send(name, arg) { if (name === 'Fetch.continueRequest') calls.push(arg.headers); },
			};
		},
	}, origin, key, origin, 'x-stage-key').then((ctx) => ctx.newPage());
	for (const url of [origin, origin + '.invalid', origin + ':8443', origin.replace('https:', 'http:')]) {
		await pause({ requestId: 1, request: { url, headers: {} } });
	}
	assert.deepEqual(calls, [[{ name: 'x-stage-key', value: key }], undefined, undefined, undefined]);
});

test('Chromium and both API contexts keep the staging key on the private gateway', {
	skip: !process.env.PF_TEST_PLAYWRIGHT_DIR,
}, async (t) => {
	const { createServer } = require('node:http');
	const { createRequire } = require('node:module');
	const { resolve } = require('node:path');
	const { install } = require('../bunny-edge/conformance-auth.cjs');
	const upstream = createRequire(resolve(process.env.PF_TEST_PLAYWRIGHT_DIR, 'package.json'));
	const playwright = upstream('playwright-core');
	async function local(handler) {
		const http = createServer(handler);
		await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
		t.after(() => new Promise(resolve => http.close(resolve)));
		return 'http://127.0.0.1:' + http.address().port;
	}
	const external = [];
	const other = await local((req, res) => {
		external.push(req.headers['x-stage-key']);
		res.end('other');
	});
	const gateway = await local((req, res) => {
		if (req.headers['x-stage-key'] !== key || req.headers['x-pagefeather-probe']) res.writeHead(401);
		else if (req.url === '/redirect') res.writeHead(302, { location: other });
		res.end('private');
	});
	install(playwright, gateway, key, 'x-stage-key');
	const browser = await playwright.chromium.launch({ headless: true });
	t.after(() => browser.close());
	const context = await browser.newContext({ baseURL: gateway });
	const page = await context.newPage();
	assert.equal((await page.goto('/')).status(), 200);
	await page.goto('/redirect');
	assert.deepEqual(external, [undefined]);
	const api = await playwright.request.newContext({ baseURL: gateway });
	try {
		for (const client of [api, context.request]) {
			assert.equal((await client.get('/')).status(), 200);
			await assert.rejects(client.get('/redirect'), /configured origin/);
		}
		assert.deepEqual(external, [undefined]);
	} finally {
		await api.dispose();
		await context.close();
	}
});

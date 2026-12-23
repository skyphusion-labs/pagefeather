'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { attachApi, attachBrowserContext } = require('../bunny-edge/conformance-auth.cjs');
const origin = 'https://pf-azion-fixture.example.workers.dev';
const key = 'synthetic-fixture-key';

test('real preload selects one provider and installs its header on both Playwright copies', (t) => {
	const { spawnSync } = require('node:child_process');
	const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
	const { tmpdir } = require('node:os');
	const { join } = require('node:path');
	const suite = mkdtempSync(join(tmpdir(), 'pf-preload-'));
	t.after(() => rmSync(suite, { recursive: true, force: true }));
	const file = join(suite, 'sample');
	writeFileSync(file, 'a'.repeat(64), { mode: 0o600 });
	const utils = join(suite, 'node_modules/@wordpress/e2e-test-utils-playwright');
	for (const root of [suite, utils]) {
		const core = join(root, 'node_modules/playwright-core');
		mkdirSync(core, { recursive: true });
		writeFileSync(join(core, 'index.js'), `
			module.exports = {
				chromium: { launch() {} },
				request: { async newContext() {
					return { async fetch(url, { headers }) {
						console.log(Object.keys(headers).join(','));
						return { status: () => 200, headers: () => ({}) };
					} };
				} },
			};
		`);
	}
	writeFileSync(join(utils, 'index.js'), "module.exports = require('playwright-core');");
	const preload = require.resolve('../bunny-edge/conformance-preload.cjs');
	function run(origins) {
		return spawnSync(process.execPath, ['--require', preload, '-e', `
			(async () => {
				for (const name of ['playwright-core', '@wordpress/e2e-test-utils-playwright']) {
					const api = await require(name).request.newContext();
					await api.fetch('/');
				}
			})();
		`], {
			cwd: suite, encoding: 'utf8',
			env: {
				PF_AZION_CONFORMANCE_SUITE: suite, PF_BUNNY_CONFORMANCE_SUITE: suite,
				PF_AZION_CONFORMANCE_TOKEN_FILE: file, PF_BUNNY_CONFORMANCE_TOKEN_FILE: file,
				...origins,
			},
		});
	}
	const azion = { PF_AZION_CONFORMANCE_ORIGIN: origin };
	const bunny = { PF_BUNNY_CONFORMANCE_ORIGIN: 'https://fixture.bunny.run' };
	for (const [env, header] of [[azion, 'x-stage-key'], [bunny, 'x-pagefeather-probe']]) {
		const result = run(env);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(result.stdout.trim().split(/\r?\n/), [header, header]);
	}
	for (const env of [{ ...azion, ...bunny }, { PF_AZION_CONFORMANCE_ORIGIN: origin + '.invalid' }]) {
		const result = run(env);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /Expected the disposable Azion gateway origin/);
	}
});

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

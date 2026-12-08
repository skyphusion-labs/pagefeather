// node --test runtime/tests/access-gate-handler.test.mjs (#1700; needs `npm ci` in runtime/)
// The gate and the request handler read a path the same way, measured on the real @php-wasm/universal
// PHPRequestHandler (the pinned binary), not on a model of it: for every spelling, if the handler runs an admin script
// (or xmlrpc.php) from the hand-off URL index.js builds, the gate refuses that request.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { php } from './php-wasm-dump.mjs';
import { adminPathRefusal, handoffUrl, isCanonicalAdminPath, xmlrpcOff } from '../access-gate.mjs';
import { REFUSED, NOT_ADMIN_OR_CANONICAL } from './access-gate-paths.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const { PHPRequestHandler } = require('@php-wasm/universal');

php.mkdir('/site');
php.mkdir('/site/wp-admin');
php.mkdir('/site/x');
for (const [f, out] of [['index.php', 'INDEX'], ['wp-login.php', 'LOGIN'], ['wp-admin/options.php', 'OPTIONS'], ['wp-admin/index.php', 'ADMIN-INDEX'], ['xmlrpc.php', 'XMLRPC'], ['x/index.php', 'X-INDEX'], ['wp-cron.php', 'CRON']]) {
	php.writeFile('/site/' + f, '<?php echo ' + JSON.stringify(out) + ';');
}
// As index.js makes it: unknown files go to /index.php.
const handler = new PHPRequestHandler({ php, documentRoot: '/site', absoluteUrl: 'https://shop.example.com', cookieStore: false, getFileNotFoundAction: () => ({ type: 'internal-redirect', uri: '/index.php' }) });
const ORIGIN = 'https://shop.example.com';
const ran = async (url, method = 'POST') => {
	try {
		return (await handler.request({ url, method })).text;
	} catch (e) {
		return 'THREW';
	}
};
// What index.js hands over now, and what it used to (a relative string).
const handed = (spelled) => {
	const u = new URL(ORIGIN + spelled);
	return handoffUrl(ORIGIN, u.pathname, u.search);
};
const relative = (spelled) => {
	const u = new URL(ORIGIN + spelled);
	return u.pathname + u.search;
};
const ADMIN_OUT = new Set(['LOGIN', 'OPTIONS', 'ADMIN-INDEX']);

test('control: the instrument sees the handler run an admin script (the plain spellings)', async () => {
	assert.equal(await ran('/wp-login.php'), 'LOGIN');
	assert.equal(await ran('/wp-admin/options.php'), 'OPTIONS');
	assert.equal(await ran('/wp-admin/'), 'ADMIN-INDEX');
	assert.equal(await ran('/xmlrpc.php'), 'XMLRPC');
});

test('control: the relative string index.js used to hand over ran the admin script past a first segment the gate had read', async () => {
	assert.equal(await ran(relative('//x/wp-login.php')), 'LOGIN');
	assert.equal(await ran(relative('//x/wp-admin/options.php')), 'OPTIONS');
	assert.equal(await ran(relative('//x/xmlrpc.php')), 'XMLRPC');
});

test('every spelling the handler runs as an admin script or xmlrpc.php, from the hand-off URL, is refused by the gate', async () => {
	let ranAdmin = 0;
	for (const spelled of [...REFUSED, ...NOT_ADMIN_OR_CANONICAL, '/%5Cx/xmlrpc.php', '//x/xmlrpc.php', '/xmlrpc.php/x', '/XMLRPC.php', '/%5Cx/wp-cron.php', '//x/wp-cron.php']) {
		const out = await ran(handed(spelled));
		const u = new URL(ORIGIN + spelled);
		const refusal = adminPathRefusal(ORIGIN + spelled);
		if (ADMIN_OUT.has(out)) {
			ranAdmin++;
			assert.ok(refusal || isCanonicalAdminPath(u.pathname), 'the handler ran ' + out + ' for ' + spelled + ' and the gate did not refuse it');
		}
		if (out === 'XMLRPC') assert.equal(xmlrpcOff(ORIGIN + spelled, {}), true, 'the handler ran xmlrpc.php for ' + spelled + ' and XML-RPC off did not refuse it');
	}
	assert.ok(ranAdmin > 5, 'the loop saw the handler run admin scripts (' + ranAdmin + ')');
});

test('a spelling the handler runs as an admin script is exactly one the gate leaves alone only when it is the canonical form', async () => {
	for (const spelled of ['/wp-login.php', '/wp-admin/options.php', '/wp-admin/', '/wp-admin/index.php']) {
		assert.ok(ADMIN_OUT.has(await ran(handed(spelled))), spelled);
		assert.equal(adminPathRefusal(ORIGIN + spelled), null, spelled);
	}
	for (const spelled of ['/%5Cx/wp-login.php', '/%5C%5Cx/wp-admin/options.php', '/%5C/x/wp-login.php']) {
		assert.ok(ADMIN_OUT.has(await ran(handed(spelled))), 'the handler runs it even from the absolute URL: ' + spelled);
		assert.equal(adminPathRefusal(ORIGIN + spelled).status, 400, spelled);
	}
	// the // forms no longer run the admin script at all from the hand-off URL
	for (const spelled of ['//x/wp-login.php', '//x/wp-admin/options.php']) {
		assert.equal(ADMIN_OUT.has(await ran(handed(spelled))), false, spelled);
		assert.equal(adminPathRefusal(ORIGIN + spelled).status, 400, spelled);
	}
});

test('a script that is not an admin script runs as the gate saw its path: index.php under a //x/ form is x/index.php', async () => {
	assert.equal(await ran(handed('//x/index.php')), 'X-INDEX'); // the path the gate read: /x/index.php
	assert.equal(await ran(relative('//x/index.php')), 'INDEX'); // the control: the old string ran another script
	assert.equal(await ran(handed('/x/index.php')), 'X-INDEX');
	assert.equal(await ran(handed('/wp-cron.php')), 'CRON');
	assert.equal(await ran(handed('//x/wp-cron.php')), 'INDEX'); // x/wp-cron.php is not a file: the fallback, as the gate saw it
	assert.equal(await ran(relative('//x/wp-cron.php')), 'CRON'); // the control: the old string ran wp-cron.php
});

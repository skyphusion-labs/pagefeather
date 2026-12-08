// node --test runtime/tests/access-gate-handler.test.mjs (#1700; needs `npm ci` in runtime/)
// The gate and the request handler read a path the same way, measured on the real @php-wasm/universal
// PHPRequestHandler (the pinned binary), not on a model of it: for every spelling, if the handler runs an admin script
// (or xmlrpc.php) from the hand-off URL index.js builds, the gate refuses that request.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { php, bootPhp } from './php-wasm-dump.mjs';
import { adminPathRefusal, handoffUrl, isCanonicalAdminPath, xmlrpcOff } from '../access-gate.mjs';
import { REFUSED, NOT_ADMIN_OR_CANONICAL, UNREADABLE, LINE_CHARS } from './access-gate-paths.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const { PHPRequestHandler } = require('@php-wasm/universal');

const FILES = [['index.php', 'INDEX'], ['wp-login.php', 'LOGIN'], ['wp-admin/options.php', 'OPTIONS'], ['wp-admin/index.php', 'ADMIN-INDEX'], ['xmlrpc.php', 'XMLRPC'], ['x/index.php', 'X-INDEX'], ['wp-cron.php', 'CRON']];
// One php-wasm instance dies near 2,750 requests: restart before RESTART_AT (the first instance is the shared one).
const RESTART_AT = 1500;
let handler;
let served = 0;
let booted = 0;
async function fresh() {
	const p = booted++ === 0 ? php : await bootPhp();
	p.mkdir('/site');
	p.mkdir('/site/wp-admin');
	p.mkdir('/site/x');
	for (const [f, out] of FILES) p.writeFile('/site/' + f, '<?php echo ' + JSON.stringify(out) + ';');
	// As index.js makes it: unknown files go to /index.php.
	handler = new PHPRequestHandler({ php: p, documentRoot: '/site', absoluteUrl: 'https://shop.example.com', cookieStore: false, getFileNotFoundAction: () => ({ type: 'internal-redirect', uri: '/index.php' }) });
	served = 0;
}
await fresh();
const ORIGIN = 'https://shop.example.com';
const ran = async (url, method = 'POST') => {
	if (served++ >= RESTART_AT) await fresh();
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

// ---- a tab, LF or CR, and a reading that stops short ----

test('the handler runs the admin scripts and xmlrpc.php from a name spelled around a tab, LF or CR, and the gate refuses each', async () => {
	const rows = [['//%09wp-login.php', 'LOGIN'], ['///%0awp-login.php', 'LOGIN'], ['///wp-lo%09gin.php', 'LOGIN'], ['///%09wp-admin/options.php', 'OPTIONS'], ['///%0dwp-admin/', 'ADMIN-INDEX'], ['///%09xmlrpc.php', 'XMLRPC']];
	for (const [spelled, want] of rows) {
		assert.equal(await ran(handed(spelled)), want, 'the handler runs it: ' + spelled);
		assert.equal(adminPathRefusal(ORIGIN + spelled).status, 400, spelled);
		assert.equal(xmlrpcOff(ORIGIN + spelled, {}), true, spelled);
	}
	// the controls: the same without the stripped character
	assert.equal(await ran(handed('/%09wp-login.php')), 'LOGIN');
	assert.equal(adminPathRefusal(ORIGIN + '/%09wp-login.php').status, 400);
	assert.equal(await ran(handed('///%20wp-login.php')), 'INDEX'); // not an admin script; the gate still refuses it (its relative reading stops short)
	assert.equal(adminPathRefusal(ORIGIN + '///%20wp-login.php').status, 400);
});

test('a path the gate refuses only because the reading stops short is one the handler cannot run either', async () => {
	for (const spelled of UNREADABLE) {
		assert.equal(await ran(handed(spelled)), 'THREW', spelled);
		assert.equal(adminPathRefusal(ORIGIN + spelled).status, 400, spelled);
	}
	for (const spelled of LINE_CHARS) assert.equal(adminPathRefusal(ORIGIN + spelled).status, 400, spelled);
});

// ---- the differential: the gate against the handler, on generated spellings ----
// Seeded, so a failure names the seed and the spelling and repeats. FUZZ_N raises the count for a longer local run.

function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const GLUE = ['/', '//', '///', '\\', '%5C', '%5c', '%2F', '%2f', '%09', '%0a', '%0d', '%20', '%00', '.', '%2e', '..', '%252F', '%255C', '%2509', '%250a', 'x', '%78', 'wp-', '%2D', '-'];
const NAMES = ['wp-login.php', 'wp-admin/', 'wp-admin/options.php', 'wp-admin/index.php', 'xmlrpc.php', 'index.php', 'wp-cron.php', 'wp-lo%09gin.php', 'wp-lo%0agin.php', 'xmlrpc%0d.php', 'wp-adm%09in/options.php', 'WP-LOGIN.PHP'];
const SEED = 20261208;
const FUZZ_N = Number(process.env.FUZZ_N || 6000);

test('differential: on generated spellings, whenever the handler runs an admin script or xmlrpc.php the gate refused it', async () => {
	const rand = rng(SEED);
	const pick = (a) => a[Math.floor(rand() * a.length)];
	let ranAdmin = 0;
	let ranXmlrpc = 0;
	for (let i = 0; i < FUZZ_N; i++) {
		let spelled = '/';
		const k = 1 + Math.floor(rand() * 5);
		for (let j = 0; j < k; j++) spelled += pick(GLUE);
		spelled += pick(NAMES);
		let u;
		try { u = new URL(ORIGIN + spelled); } catch { continue; }
		const out = await ran(handed(spelled));
		const refused = adminPathRefusal(ORIGIN + spelled) !== null;
		if (ADMIN_OUT.has(out)) {
			ranAdmin++;
			assert.ok(refused || isCanonicalAdminPath(u.pathname), 'seed ' + SEED + ' #' + i + ': the handler ran ' + out + ' for ' + JSON.stringify(spelled) + ' and the gate passed it');
		}
		if (out === 'XMLRPC') {
			ranXmlrpc++;
			assert.ok(refused || xmlrpcOff(ORIGIN + spelled, {}), 'seed ' + SEED + ' #' + i + ': the handler ran xmlrpc.php for ' + JSON.stringify(spelled) + ' and the gate passed it');
		}
	}
	// the instrument can see: the generator reaches the scripts
	assert.ok(ranAdmin > 20 && ranXmlrpc > 5, 'the generator reached admin ' + ranAdmin + ' times and xmlrpc.php ' + ranXmlrpc + ' times');
});

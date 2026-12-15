'use strict';

const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { install } = require('./conformance-auth.cjs');

const origin = process.env.PF_BUNNY_CONFORMANCE_ORIGIN;
if (!/^https:\/\/[a-z0-9-]+\.bunny\.run$/.test(origin ?? '')) {
	throw new Error('Expected the disposable Bunny system origin');
}
const token = readFileSync(process.env.PF_BUNNY_CONFORMANCE_TOKEN_FILE, 'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid Bunny probe token file');

const upstream = createRequire(join(process.env.PF_BUNNY_CONFORMANCE_SUITE, 'package.json'));
const copies = new Set([
	upstream('playwright-core'),
	createRequire(upstream.resolve('@wordpress/e2e-test-utils-playwright'))('playwright-core'),
]);
for (const playwright of copies) install(playwright, origin, token);

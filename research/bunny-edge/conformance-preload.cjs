'use strict';

const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { install } = require('./conformance-auth.cjs');

const azion = process.env.PF_AZION_CONFORMANCE_ORIGIN;
const origin = azion || process.env.PF_BUNNY_CONFORMANCE_ORIGIN;
if (azion) {
	if (process.env.PF_BUNNY_CONFORMANCE_ORIGIN ||
		!/^https:\/\/pf-azion-[a-z0-9-]{3,34}\.[a-z0-9-]+\.workers\.dev$/.test(azion)) {
		throw new Error('Expected the disposable Azion gateway origin');
	}
} else if (!/^https:\/\/[a-z0-9-]+\.bunny\.run$/.test(origin ?? '')) {
	throw new Error('Expected the disposable Bunny system origin');
}
const prefix = azion ? 'PF_AZION_CONFORMANCE_' : 'PF_BUNNY_CONFORMANCE_';
const token = readFileSync(process.env[prefix + 'TOKEN_FILE'], 'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid direct conformance token file');

const upstream = createRequire(join(process.env[prefix + 'SUITE'], 'package.json'));
const copies = new Set([
	upstream('playwright-core'),
	createRequire(upstream.resolve('@wordpress/e2e-test-utils-playwright'))('playwright-core'),
]);
for (const playwright of copies) install(playwright, origin, token, azion ? 'x-stage-key' : undefined);

import test from 'node:test';
import assert from 'node:assert/strict';
import { wpSaltLines } from '../wp-salts.mjs';
import { engineSrc } from './engine-src.mjs';

const KEYS = ['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'];

test('wpSaltLines starts every digest before waiting and preserves the WordPress key order', async () => {
	const pending = [];
	const subtle = {
		digest(algorithm, data) {
			assert.equal(algorithm, 'SHA-256');
			const value = new TextDecoder().decode(data);
			return new Promise((resolve) => pending.push({ value, resolve }));
		},
	};

	const result = wpSaltLines('secret', subtle);
	await Promise.resolve();
	assert.deepEqual(pending.map(({ value }) => value), KEYS.map((key) => `secret:${key}`));

	for (const [i, item] of pending.entries()) item.resolve(Uint8Array.of(i).buffer);
	assert.deepEqual(await result, KEYS.map((key, i) => `define('${key}', '${i.toString(16).padStart(2, '0')}');`));
});

test('PHP boot uses the concurrent salt builder only when WP_SALT is configured', () => {
	assert.match(engineSrc(), /if \(ctx\.env\.WP_SALT\) \{\n\s*lines\.push\(\.\.\.await wpSaltLines\(ctx\.env\.WP_SALT\)\);\n\s*\}/);
});

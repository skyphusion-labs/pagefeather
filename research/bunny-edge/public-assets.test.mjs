import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assetKey, servePublicAsset } from './public-assets.mjs';

test('browser assets are restricted to the public core and theme file paths', () => {
	assert.equal(assetKey('/wp-includes/js/jquery/jquery.min.js'), 'wp-includes/js/jquery/jquery.min.js');
	assert.equal(assetKey('/wp-content/themes/test/some%20style.css'), 'wp-content/themes/test/some%20style.css');
	for (const path of ['/wp-content/uploads/private.png', '/wp-admin/config.php', '/wp-content/.env.json',
		'/wp-content/%2e%2e/wp-includes/test.js', '/wp-content/a%5cb.js', '/private/secret.json', '/wp-includes/%xy.css']) {
		assert.equal(assetKey(path), null);
	}
});

test('the public origin receives an unfurnished request, with no probe or user credentials', async () => {
	const request = new Request('https://test.bunny.run/wp-admin/css/common.css', {
		headers: { 'X-Pagefeather-Probe': 'probe-fixture', Cookie: 'fixture=private', Authorization: 'fixture-secret' },
	});
	const response = await servePublicAsset(request, 'https://assets.b-cdn.net', 'wp-admin/css/common.css',
		async (url, options) => {
			assert.equal(url, 'https://assets.b-cdn.net/public/wp-admin/css/common.css');
			assert.equal(options.redirect, 'error');
			assert.equal(options.headers, undefined);
			return new Response('body{}', { headers: { 'content-type': 'text/css', 'set-cookie': 'fixture=blocked' } });
		});
	assert.equal(await response.text(), 'body{}');
	assert.equal(response.headers.get('content-type'), 'text/css');
	assert.equal(response.headers.get('set-cookie'), null);
	assert.equal(response.headers.get('cache-control'), 'no-store');
});

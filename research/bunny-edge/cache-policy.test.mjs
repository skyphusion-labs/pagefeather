import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyBrowserCachePolicy } from './cache-policy.mjs';

const origin = 'https://site.example.test';

test('guest WordPress pages retain the application browser cache policy', () => {
	const headers = new Headers({ 'cache-control': 'max-age=20' });
	applyBrowserCachePolicy(new Request(origin + '/post/'), 200, headers);
	assert.equal(headers.get('cache-control'), 'max-age=20');
	const unset = new Headers();
	applyBrowserCachePolicy(new Request(origin + '/post/'), 200, unset);
	assert.equal(unset.get('cache-control'), null);
});

test('WordPress and WooCommerce requests with private state override public browser policy', () => {
	const cases = [
		new Request(origin + '/post/', { headers: { cookie: 'wordpress_logged_in_a=logged-in' } }),
		new Request(origin + '/nonstandard-store-page/', { headers: { cookie: 'wp_woocommerce_session_a=cart' } }),
		new Request(origin + '/post/', { headers: { authorization: 'Basic example' } }),
		new Request(origin + '/?wc-ajax=update_order_review'),
		new Request(origin + '/wp-json/wc/store/v1/cart'),
		new Request(origin + '/cart/'),
		new Request(origin + '/checkout/'),
		new Request(origin + '/my-account/'),
		new Request(origin + '/shop/', { method: 'POST' }),
	];
	for (const request of cases) {
		const headers = new Headers({ 'cache-control': 'public, max-age=300' });
		applyBrowserCachePolicy(request, 200, headers);
		assert.equal(headers.get('cache-control'), 'private, no-store, no-cache, max-age=0', request.url);
	}
	const cookie = new Headers({ 'set-cookie': 'woocommerce_items_in_cart=1' });
	applyBrowserCachePolicy(new Request(origin + '/shop/'), 200, cookie);
	assert.match(cookie.get('cache-control'), /no-store/);
	const wpPolicy = 'no-cache, must-revalidate, max-age=0, no-store, private';
	const missing = new Headers({ 'cache-control': wpPolicy });
	applyBrowserCachePolicy(new Request(origin + '/missing/'), 404, missing);
	assert.equal(missing.get('cache-control'), wpPolicy);
});

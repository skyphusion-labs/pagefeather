// #610: the OPcache shared memory of a runtime (opcache-size.mjs). The lead's ruling after the measurement on #610:
// a STORE (the build primes WooCommerce) gets 64 MB, every other site keeps 48, and an explicit PHP_INI still wins.
// The deploy paths render OPCACHE_MC = "64" for a store; the runtime takes exactly "64", and anything else is 48.
//   node --test spikes/b2-wordpress/tests/opcache-size.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { opcacheMemoryMib, isSplitStoreIndex } from '../opcache-size.mjs';

test('a store (OPCACHE_MC = "64") gets 64', () => assert.equal(opcacheMemoryMib({ OPCACHE_MC: '64' }), '64'));
test('no var: 48 (a plain site, and every site before #610)', () => assert.equal(opcacheMemoryMib({}), '48'));
test('any other value: 48, never an unmeasured size', () => {
	for (const v of ['48', '65', '128', '64 ', ' 64', 'on', '', null, 64]) assert.equal(opcacheMemoryMib({ OPCACHE_MC: v }), '48', String(v));
});
test('no env: 48', () => assert.equal(opcacheMemoryMib(undefined), '48'));
test('index.js uses it for opcache.memory_consumption, and PHP_INI is spread after it (an explicit setting wins)', () => {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	assert.match(src, /'opcache\.memory_consumption': opcacheMemoryMib\(ENV, remoteOn\(\) \? OPCACHE_REMOTE : null\)/);
	// the ini entries are spread in this order; PHP_INI (userIni) is LAST, so an explicit setting wins over the size, the deploy ini and
	// the loader's split unit (#582 E2: splitIni sits before userIni)
	assert.match(src, /const userIni = JSON\.parse\(ENV\.PHP_INI \|\| '\{\}'\)/);
	assert.match(src, /\.\.\.opcacheIni, \.\.\.deployIni, \.\.\.splitIni, \.\.\.userIni \}/);
});

const split = (name) => ({ files: { [name]: [0, 70, { h: [0, 70], t: [] }], 'wp-includes/a.php.bin': [0, 10] } });
test('a split pack index with WooCommerce files (a split store) gets 32 by default; an explicit OPCACHE_MC=64 wins (pagefeather#1553)', () => {
	const idx = split('wp-content/plugins/woocommerce/woocommerce.php.bin');
	assert.equal(isSplitStoreIndex(idx), true);
	assert.equal(opcacheMemoryMib({}, idx), '32');
	assert.equal(opcacheMemoryMib({ OPCACHE_MC: '64' }, idx), '64', 'an operator who sets 64 gets 64');
	assert.equal(opcacheMemoryMib({ OPCACHE_MC: '65' }, idx), '32', 'any other value is not an explicit size: the default');
});
test('32 is only for a split STORE: a split plain site, a whole-pack store, no index keep their size', () => {
	assert.equal(opcacheMemoryMib({}, split('wp-includes/b.php.bin')), '48', 'split, no WooCommerce: 48');
	const whole = { files: { 'wp-content/plugins/woocommerce/woocommerce.php.bin': [0, 70] } };
	assert.equal(opcacheMemoryMib({}, whole), '48', 'whole packs: 48');
	assert.equal(opcacheMemoryMib({ OPCACHE_MC: '64' }, whole), '64', 'a whole-pack store keeps its 64');
	assert.equal(opcacheMemoryMib({}, null), '48');
	assert.equal(opcacheMemoryMib({}, undefined), '48');
});

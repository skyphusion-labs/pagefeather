// node --test runtime/tests/static-not-held.test.mjs (#4489). The request handler and the lazy site tree on the real
// engine: a path whose bytes are not here is not a file for the handler, and a failed static read has its own answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLfs } from '../index/lazy-fs.mjs';
import { newStats } from '../index/pure.mjs';
import { mountRemoteSite, createPacks } from '../index/packs.mjs';
import { createRemotePacks } from '../remote-packs.mjs';
import { strictIsFile } from '../php-source-guard.mjs';
import { tagStaticReads, staticReadAnswer } from '../static-read.mjs';
import { engineSrc } from './engine-src.mjs';

const B2 = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(B2, 'package.json'));
globalThis.require ??= require;
const { loadPHPRuntime, PHP, PHPRequestHandler, __private__dont__use } = require('@php-wasm/universal');

const dir = mkdtempSync(join(tmpdir(), 'snh4489-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, 'loader.mjs'), readFileSync(join(B2, 'vendor/php_8_3.js'), 'utf8'));
const wasm = new WebAssembly.Module(readFileSync(join(B2, 'vendor/php_8_3.wasm')));
const loader = await import(join(dir, 'loader.mjs'));

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const NAMES = ['wp-includes/a.css', 'wp-includes/b.CSS', 'wp-includes/broken.css', 'wp-includes/x.php'];

// A site tree mounted as the boot mounts it, and the handler with the same two wraps as boot.mjs.
async function site() {
	const id = await loadPHPRuntime(loader, {
		ENV: {},
		instantiateWasm(imports, done) {
			const inst = new WebAssembly.Instance(wasm, imports);
			done(inst, wasm);
			return inst.exports;
		},
	});
	const php = new PHP(id);
	const FS = php[__private__dont__use].FS;
	const held = new Set();
	const packs = createPacks();
	// "broken.css" says it is here and gives no bytes: the only way left to a failed static read.
	packs.sitePacks = {
		has: (name) => held.has(name) || name.endsWith('/broken.css'),
		data: (name) => (held.has(name) ? enc('S:' + name).slice(0, 10) : null),
	};
	packs.siteHooks = { pinMode: () => 'read', open: () => null, read: () => null };
	const tree = { dirs: ['wordpress', 'wordpress/wp-includes'], files: {} };
	for (const n of NAMES) tree.files['wordpress/' + n] = [0, 10];
	mountRemoteSite(FS, tree, packs, createLfs(() => ({ LAZY_ARENA: 'off' })), { ...newStats() });
	php.isFile = strictIsFile(FS, php.isFile.bind(php));
	php.readFileAsBuffer = tagStaticReads(php.readFileAsBuffer.bind(php), '/wordpress');
	const handler = new PHPRequestHandler({
		php,
		documentRoot: '/wordpress',
		absoluteUrl: 'https://site.example',
		cookieStore: false,
		getFileNotFoundAction: () => ({ type: '404' }),
	});
	const get = (path) => handler.request({ url: path, method: 'GET' });
	const hold = (name) => held.add('wordpress/' + name);
	return { php, FS, get, hold };
}

test('a site file with its bytes not held is not a file for the handler', async () => {
	const s = await site();
	assert.equal(s.php.isFile('/wordpress/wp-includes/a.css'), false);
	for (const p of ['/wp-includes/a.css', '/wp-includes/a.css/', '/wp-includes/a%2Ecss', '/wp-includes/b.CSS', '/wp-includes/a.css/x.php']) {
		assert.equal((await s.get(p)).httpStatusCode, 404, p);
	}
});

test('the same file with its bytes held is served, only under its own name', async () => {
	const s = await site();
	s.hold('wp-includes/a.css');
	s.hold('wp-includes/b.CSS');
	for (const p of ['/wp-includes/a.css', '/wp-includes/a%2Ecss']) {
		const r = await s.get(p);
		assert.equal(r.httpStatusCode, 200, p);
		assert.equal(dec(r.bytes), 'S:wordpres', p);
	}
	assert.equal((await s.get('/wp-includes/b.CSS')).httpStatusCode, 200);
	for (const p of ['/wp-includes/a.css/', '/wp-includes/a.css/x.php', '/wp-includes/A.CSS']) {
		assert.equal((await s.get(p)).httpStatusCode, 404, p);
	}
});

test('a PHP file is a file whether its bytes are held or not', async () => {
	const s = await site();
	assert.equal(s.php.isFile('/wordpress/wp-includes/x.php'), true);
});

test('a file written at run time is served: a new one, and a site file written over', async () => {
	const s = await site();
	s.FS.writeFile('/wordpress/wp-includes/generated.css', 'body{}');
	const made = await s.get('/wp-includes/generated.css');
	assert.equal(made.httpStatusCode, 200);
	assert.equal(dec(made.bytes), 'body{}');
	// A write over a held file: PHP's bytes are served.
	s.hold('wp-includes/a.css');
	s.FS.writeFile('/wordpress/wp-includes/a.css', 'new');
	const over = await s.get('/wp-includes/a.css');
	assert.equal(dec(over.bytes), 'new');
});

test('a site file written empty is still a file, and an empty new file is served', async () => {
	const s = await site();
	s.FS.writeFile('/wordpress/wp-includes/a.css', '');
	assert.equal(s.php.isFile('/wordpress/wp-includes/a.css'), true);
	s.FS.writeFile('/wordpress/wp-includes/empty.css', '');
	const r = await s.get('/wp-includes/empty.css');
	assert.equal(r.httpStatusCode, 200);
	assert.equal(r.bytes.length, 0);
});

test('a failed static read is answered 503 and not stored', async () => {
	const s = await site();
	const r = await s.get('/wp-includes/broken.css').catch(staticReadAnswer);
	assert.equal(r.httpStatusCode, 503);
	assert.deepEqual(r.headers['cache-control'], ['no-store']);
	assert.ok(r.bytes.length > 0);
});

test('every other error keeps its own path', () => {
	const other = new Error('a PHP run failed');
	assert.throws(() => staticReadAnswer(other), (e) => e === other);
	const read = (errno) => tagStaticReads(() => { throw Object.assign(new Error('x'), { errno }); }, '/wordpress');
	const thrown = (f) => { try { f(); } catch (e) { return e; } return null; };
	assert.equal(thrown(() => read(29)('/wordpress/a.css')).pfStaticRead, true);
	assert.equal(thrown(() => read(29)('/internal/shared/a.bin')).pfStaticRead, undefined);
	assert.equal(thrown(() => read(44)('/wordpress/a.css')).pfStaticRead, undefined);
});

test('the engine wraps the read before the handler and answers it at the handler call', () => {
	const src = engineSrc();
	const wrap = src.indexOf('php.readFileAsBuffer = tagStaticReads(php.readFileAsBuffer.bind(php), DOCROOT);');
	assert.ok(wrap > 0 && wrap < src.indexOf('new PHPRequestHandler('));
	assert.match(src, /await handler\.request\(\{[^\n]*\}\)\.catch\(staticReadAnswer\);/);
});

test('has() answers for held bytes only, and fetches nothing', async () => {
	const bytes = new Uint8Array(100).fill(1);
	const index = { id: 't', packs: [{ name: 'oc-0.zip', bytes: 100, sha256: createHash('sha256').update(bytes).digest('hex') }], files: { f0: [0, 4] } };
	let fetched = 0;
	const r = createRemotePacks({ index, stats: {}, parse: () => [{ name: 'f0', data: () => bytes.subarray(0, 4) }], fetchPack: async () => { fetched++; return bytes.slice(); } });
	assert.equal(r.has('f0'), false);
	assert.equal(r.has('none'), false);
	assert.equal(fetched, 0);
	await r.open('f0');
	assert.equal(r.has('f0'), true);
});

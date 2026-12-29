// node --test runtime/tests/pure.test.mjs (#1995)
// runtime/index/pure.mjs holds the helpers that were moved out of index.js unchanged: each takes only its own
// arguments and touches no module state. index.js cannot be imported under node (it loads php-wasm); pure.mjs can.
// Every export is called here on real inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync } from 'fflate';
import * as pure from '../index/pure.mjs';
import {
	tablePrefix, readFailed, OC_SEP, ocGroupOf, dbTableOf, diffCounts, ocL2Key, RunEnded, stopEndedRun, RUN_ENDED_REPLY,
	lockBoundsFromEnv, phpShedResponse, isMediaUpload, newStats, zipEntries, siteRefusal, buildZipIndex,
	lazyEntryData, lazyEntrySize, domainOfAddress, cleanAlt, disposeRpc, b64encode, b64decode, sqlChanges,
	sqlParams, sqlRow, quoteId,
} from '../index/pure.mjs';

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

test('the module exports exactly the moved names', () => {
	assert.deepEqual(Object.keys(pure).sort(), [
		'OC_HOST_RE', 'OC_L2_NEVER_GROUPS', 'OC_L2_TTL_CEILING_S', 'OC_L2_TTL_FLOOR_S', 'OC_NAME_RE', 'OC_SEP', 'RUN_ENDED_REPLY', 'RunEnded', 'b64decode',
		'b64encode', 'buildZipIndex', 'cleanAlt', 'dbTableOf', 'diffCounts', 'disposeRpc', 'domainOfAddress', 'isMediaUpload', 'lazyEntryData',
		'lazyEntrySize', 'lockBoundsFromEnv', 'newStats', 'ocDropInOn', 'ocGroupOf', 'ocL2Allowed', 'ocL2FieldOf', 'ocL2HashOf',
		'ocL2Key', 'ocNamespace', 'ocOwnKey', 'phpShedResponse', 'quoteId', 'readFailed', 'siteRefusal', 'sqlChanges', 'sqlParams', 'sqlRow',
		'stopEndedRun', 'tablePrefix', 'zipEntries',
	]);
});

test('ocDropInOn: the object with the database and the PHP, unless OBJECT_CACHE=off (#4015)', () => {
	const on = { PHP_IN_DO: 'on', DB_IN_DO: 'on' };
	assert.equal(pure.ocDropInOn(on), true);
	for (const off of [{ OBJECT_CACHE: 'off' }, { PHP_IN_DO: 'off' }, { DB_IN_DO: undefined }]) assert.equal(pure.ocDropInOn({ ...on, ...off }), false, JSON.stringify(off));
});

test('tablePrefix: the prefix PHP_ENV names, else wp_', () => {
	assert.equal(tablePrefix({ PHP_ENV: JSON.stringify({ WP_TABLE_PREFIX: 'shop_' }) }), 'shop_');
	assert.equal(tablePrefix({}), 'wp_');
	assert.equal(tablePrefix(undefined), 'wp_');
	assert.equal(tablePrefix({ PHP_ENV: '{not json' }), 'wp_');
	assert.equal(tablePrefix({ PHP_ENV: JSON.stringify({ WP_TABLE_PREFIX: 7 }) }), 'wp_');
	assert.equal(tablePrefix({ PHP_ENV: JSON.stringify({ WP_TABLE_PREFIX: '' }) }), 'wp_');
});

test('readFailed: only a failed SELECT or WITH counts', () => {
	assert.equal(readFailed([{ sql: '  select 1' }]), true);
	assert.equal(readFailed([{ sql: 'INSERT INTO t VALUES (1)' }, { sql: 'WITH x AS (SELECT 1) SELECT * FROM x' }]), true);
	assert.equal(readFailed([{ sql: 'UPDATE t SET a = 1' }]), false);
	assert.equal(readFailed([null, {}]), false);
	assert.equal(readFailed(null), false);
});

test('OC_SEP is NUL; ocGroupOf and ocL2Key read a pkey', () => {
	assert.equal(OC_SEP, '\0');
	assert.equal(ocGroupOf('options' + OC_SEP + 'siteurl'), 'options');
	assert.equal(ocGroupOf('nogroup'), 'nogroup');
	const env = { SITE_NAME: 'shop', SITE_ORIGIN: 'https://shop.example.com' };
	assert.equal(ocL2Key(env, 'options' + OC_SEP + 'a b'), 'oc:shop@shop.example.com:options%00a%20b');
	assert.equal(ocL2Key({}, 'options' + OC_SEP + 'a b'), null, 'no namespace, no key');
});

test('dbTableOf: the table of a statement, lower-cased, else its first word, else ?', () => {
	assert.equal(dbTableOf('SELECT * FROM `wp_Posts` WHERE id = 1'), 'wp_posts');
	assert.equal(dbTableOf('insert into wp_options (a) values (1)'), 'wp_options');
	assert.equal(dbTableOf('UPDATE wp_users SET a = 1'), 'wp_users');
	assert.equal(dbTableOf('SELECT a FROM x JOIN wp_postmeta ON 1'), 'x');
	assert.equal(dbTableOf('SHOW TABLES'), 'show');
	assert.equal(dbTableOf('123'), '?');
});

test('diffCounts: what grew since the snapshot, nothing for an unchanged key', () => {
	assert.deepEqual(diffCounts({ a: 3, b: 1, c: 5 }, { a: 1, b: 1 }), { a: 2, c: 5 });
	assert.deepEqual(diffCounts({}, { a: 1 }), {});
});

test('RunEnded and RUN_ENDED_REPLY', () => {
	const e = new RunEnded();
	assert.ok(e instanceof Error);
	assert.equal(e.runEnded, true);
	assert.match(e.message, /ended by the lock after it made no progress/);
	const r = JSON.parse(RUN_ENDED_REPLY);
	assert.equal(r.ok, false);
	assert.match(r.error, /php-lock stuck, #1571/);
});

test('lockBoundsFromEnv: defaults NaN, 1000 to 600000 only, four to six digits only', () => {
	const none = lockBoundsFromEnv({});
	assert.ok(Number.isNaN(none.staleMs) && Number.isNaN(none.stallMs));
	assert.ok(Number.isNaN(lockBoundsFromEnv(null).staleMs));
	assert.deepEqual(lockBoundsFromEnv({ PHP_LOCK_STALE_MS: '5000', PHP_LOCK_STALL_MS: 20000 }), { staleMs: 5000, stallMs: 20000 });
	const out = lockBoundsFromEnv({ PHP_LOCK_STALE_MS: '999', PHP_LOCK_STALL_MS: '700000' });
	assert.ok(Number.isNaN(out.staleMs) && Number.isNaN(out.stallMs));
	assert.ok(Number.isNaN(lockBoundsFromEnv({ PHP_LOCK_STALE_MS: '5e3' }).staleMs));
});

test('phpShedResponse: a 503 the client may retry, never cached', async () => {
	const r = phpShedResponse();
	assert.equal(r.status, 503);
	assert.equal(r.headers.get('x-php-lock'), 'shed');
	assert.equal(r.headers.get('x-overloaded'), '1');
	assert.ok(r.headers.get('retry-after'));
	assert.match(r.headers.get('cache-control') || '', /no-store/);
	assert.match(await r.text(), /busy/);
});

test('isMediaUpload: POST to the media routes only', () => {
	const u = (p) => new URL('https://x.test' + p);
	assert.equal(isMediaUpload({ method: 'POST' }, u('/wp-admin/async-upload.php')), true);
	assert.equal(isMediaUpload({ method: 'POST' }, u('/wp-admin/media-new.php')), true);
	assert.equal(isMediaUpload({ method: 'POST' }, u('/wp-json/wp/v2/media')), true);
	assert.equal(isMediaUpload({ method: 'POST' }, u('/wp-json/wp/v2/media/')), true);
	assert.equal(isMediaUpload({ method: 'POST' }, u('/?rest_route=/wp/v2/media')), true);
	assert.equal(isMediaUpload({ method: 'POST' }, u('/wp-json/wp/v2/posts')), false);
	assert.equal(isMediaUpload({ method: 'GET' }, u('/wp-admin/async-upload.php')), false);
});

test('newStats: a fresh zeroed object each call', () => {
	const a = newStats(), b = newStats();
	assert.notEqual(a, b);
	assert.notEqual(a.failures, b.failures);
	assert.equal(a.calls, 0);
	assert.deepEqual(a.failures, []);
	assert.deepEqual(a.dbTables, {});
	assert.equal(a.undoRows, 0);
});

// A tiny zip: one stored file, one deflated, one in a folder.
const ZIP = zipSync({
	'a.txt': [enc('stored bytes'), { level: 0 }],
	'dir/b.txt': [enc('deflated '.repeat(50)), { level: 6 }],
	'dir/sub/c.txt': enc('c'),
});

test('zipEntries: names, methods, sizes, data() and raw().data()', () => {
	const es = zipEntries(ZIP);
	assert.deepEqual(es.map((e) => e.name), ['a.txt', 'dir/b.txt', 'dir/sub/c.txt']);
	assert.equal(es[0].method, 0);
	assert.equal(es[1].method, 8);
	assert.equal(es[1].size, 'deflated '.length * 50);
	assert.equal(dec(es[0].data()), 'stored bytes');
	assert.equal(dec(es[1].data()), 'deflated '.repeat(50));
	let asked = 0;
	assert.equal(dec(es[1].data((n) => { asked = n; return new Uint8Array(n); })), 'deflated '.repeat(50));
	assert.equal(asked, es[1].size, 'the out callback is asked for the inflated size');
	const raw = es[1].raw();
	assert.equal(raw.method, 8);
	assert.equal(dec(raw.data()), 'deflated '.repeat(50));
	assert.equal(dec(raw.data()), 'deflated '.repeat(50), 'a raw copy inflates as often as it is asked');
	assert.deepEqual(zipEntries(new Uint8Array(40)), []);
	const broken = ZIP.slice();
	const dv = new DataView(broken.buffer);
	dv.setUint32(dv.getUint32(broken.length - 22 + 16, true), 0, true);
	assert.throws(() => zipEntries(broken), /bad zip central directory/);
});

test('buildZipIndex, lazyEntryData, lazyEntrySize: an index of offsets, the bytes on demand', () => {
	const idx = buildZipIndex(ZIP);
	assert.deepEqual([...idx.root.files.keys()], ['a.txt']);
	assert.deepEqual([...idx.root.dirs.keys()], ['dir']);
	const dir = idx.root.dirs.get('dir');
	assert.deepEqual([...dir.files.keys()], ['b.txt']);
	assert.deepEqual([...dir.dirs.get('sub').files.keys()], ['c.txt']);
	const p = dir.files.get('b.txt');
	assert.equal(typeof p, 'number');
	assert.equal(lazyEntrySize(idx.dv, p), 'deflated '.length * 50);
	assert.equal(dec(lazyEntryData(idx.zip, idx.dv, p)), 'deflated '.repeat(50));
	assert.equal(dec(lazyEntryData(idx.zip, idx.dv, idx.root.files.get('a.txt'))), 'stored bytes');
	assert.throws(() => buildZipIndex(new Uint8Array(40)), /end-of-central-directory not found/);
});

test('siteRefusal: an Error carrying the code', () => {
	const e = siteRefusal('no-assets', 'ASSETS is not bound');
	assert.ok(e instanceof Error);
	assert.equal(e.siteRemoteRefused, 'no-assets');
	assert.equal(e.message, 'site refused (no-assets): ASSETS is not bound');
});

test('domainOfAddress: the domain only, lower-cased, capped, or null', () => {
	assert.equal(domainOfAddress('Jo@Example.COM'), 'example.com');
	assert.equal(domainOfAddress('Jo Smith <jo@mail.example.org>'), 'mail.example.org');
	assert.equal(domainOfAddress('no-at-sign'), null);
	assert.equal(domainOfAddress('@x.test'), null);
	assert.equal(domainOfAddress(null), null);
	assert.equal(domainOfAddress('a@' + 'd'.repeat(300)).length, 100);
});

test('cleanAlt trims edge quotes and keeps quotes inside the text', () => {
	assert.equal(cleanAlt(`“"'cat's collar'”"`, 100), "Cat's collar");
	assert.equal(cleanAlt('"""', 100), '');
});
test('cleanAlt: one line, no wrapping quotes, no opener, capped on a word', () => {
	assert.equal(cleanAlt('  "This image shows   a red\nbarn at dusk."  ', 200), 'A red barn at dusk.');
	assert.equal(cleanAlt('A photo of a dog', 200), 'A dog');
	assert.equal(cleanAlt('In this picture, two cats nap', 200), 'Two cats nap');
	assert.equal(cleanAlt(null, 50), '');
	assert.equal(cleanAlt('', 50), '');
	const long = cleanAlt('The quick brown fox jumps over the lazy dog again and again, ', 30);
	assert.ok(long.length <= 30);
	assert.ok(!/[\s,;:.\-]$/.test(long));
	assert.equal(long, 'The quick brown fox jumps');
});

test('disposeRpc: disposes once, tolerates none and a throwing disposer', () => {
	let n = 0;
	disposeRpc({ [Symbol.dispose]() { n++; } });
	assert.equal(n, 1);
	assert.doesNotThrow(() => disposeRpc({}));
	assert.doesNotThrow(() => disposeRpc(null));
	assert.doesNotThrow(() => disposeRpc({ [Symbol.dispose]() { throw new Error('x'); } }));
});

test('b64encode and b64decode: a round trip, also past the 32 KiB chunk', () => {
	assert.equal(b64encode(enc('hello')), 'aGVsbG8=');
	assert.equal(dec(b64decode('aGVsbG8=')), 'hello');
	const big = new Uint8Array(100000).map((_, i) => (i * 7) & 255);
	const back = b64decode(b64encode(big));
	assert.equal(back.length, big.length);
	assert.ok(back.every((v, i) => v === big[i]));
	assert.equal(b64encode(new Uint8Array(0)), '');
	assert.equal(b64decode('').length, 0);
});

test('sqlChanges: 0 when total_changes did not move, else changes()', () => {
	const mk = (totals, changes) => {
		let t = 0;
		return { exec(q) { return { raw() { return { next() { return { value: [q.includes('total_changes') ? totals[t++] : changes] }; } }; } }; } };
	};
	let ran = 0;
	assert.equal(sqlChanges(mk([5, 5], 9), () => { ran++; }), 0);
	assert.equal(sqlChanges(mk([5, 8], 3), () => { ran++; }), 3);
	assert.equal(ran, 2);
});

test('sqlParams: {"$b"} to bytes, booleans to 1 and 0, the rest as is', () => {
	const out = sqlParams([{ $b: 'aGk=' }, true, false, 'x', 5, null]);
	assert.ok(out[0] instanceof ArrayBuffer);
	assert.equal(dec(new Uint8Array(out[0])), 'hi');
	assert.deepEqual(out.slice(1), [1, 0, 'x', 5, null]);
	assert.deepEqual(sqlParams(undefined), []);
});

test('sqlRow: a blob becomes {"$b": base64} in place; reports whether there was one', () => {
	const row = ['t', new Uint8Array([104, 105]).buffer, 7, new Uint8Array([1, 2, 3, 4]).subarray(1, 3)];
	assert.equal(sqlRow(row), true);
	assert.deepEqual(row, ['t', { $b: 'aGk=' }, 7, { $b: b64encode(new Uint8Array([2, 3])) }]);
	const plain = ['a', 1, null];
	assert.equal(sqlRow(plain), false);
	assert.deepEqual(plain, ['a', 1, null]);
});

test('quoteId: double-quoted, inner quotes doubled', () => {
	assert.equal(quoteId('wp_posts'), '"wp_posts"');
	assert.equal(quoteId('a"b'), '"a""b"');
	assert.equal(quoteId(12), '"12"');
});

test('#4960 stopEndedRun throws RunEnded only when the epoch moved', () => {
	assert.doesNotThrow(() => stopEndedRun(3, 3));
	assert.throws(() => stopEndedRun(3, 4), RunEnded);
});

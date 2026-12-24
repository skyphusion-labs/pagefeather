// Offline test of the WordPress static files of a site (pagefeather#4489): which paths may be public, the strict archive
// reader, the upload manifest and the site check. No network and no account.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { staticContentType } from '../static-paths.mjs';
import { readStaticArchive, staticSet, loadLocalStatic, withStaticFiles, STATIC_LIMITS, SAMPLE_PATHS } from '../static-files.mjs';
import { uploadDispatchAssets, assetsMetadata } from '../ops.mjs';
import { checkStaticFiles } from '../site-check.mjs';
import { packProblems } from '../local-packs.mjs';
import { defaultLoadBundle } from '../standalone.mjs';
import { staticArchive, staticResponse, tarEntry, tarGz, writeStatic, HEADERS, SAMPLE_FILES } from './static-fixture.mjs';

let failed = 0;
const ok = (name, cond) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`); if (!cond) failed++; };
const rej = async (fn) => { try { await fn(); return null; } catch (e) { return e.message; } };

// ===== which paths are public =====
// Nothing that can hold PHP source, a pack, a key, a dump or site data may be a public asset.
const NEVER = [
  '/wp-includes/version.php', '/wp-includes/VERSION.PHP', '/wp-admin/a.Php', '/wp-content/x.phtml', '/wp-content/x.phar', '/wp-content/x.phps',
  '/wp-content/x.php5', '/wp-content/x.php7', '/wp-content/x.phpt', '/wp-content/x.php.txt', '/wp-content/x.php~', '/wp-content/x.php.bak', '/wp-content/a.php/b.css',
  '/_pf/manifest.json', '/_pf/BID/oc-1.zip', '/_pf/BID/site.json', '/_headers', '/_redirects', '/_worker.js',
  '/wp-config.php', '/wp-config.txt', '/index.php', '/.env', '/.dev.vars', '/wp-content/.env', '/wp-content/.git/config', '/wp-content/themes/a/.nvmrc',
  '/wp-content/database/.ht.sqlite', '/wp-content/database/site.json', '/wp-content/DATABASE/a.txt', '/wp-content/uploads/a.png', '/wp-content/Uploads/a.png',
  '/wp-content/dump.sql', '/wp-content/dump.zip', '/wp-content/site.tar', '/wp-content/id.pem', '/wp-content/id.key', '/wp-content/debug.log',
  '/wp-content/a.bak', '/wp-content/noext', '/wp-content/a.phar.zip', '/other/a.css', '/wp-includes', '/wp-includes/', '/wp-includes//a.css',
  '/wp-content/settings.json', '/wp-content/cache/page.html', '/wp-content/backups/dump.sql.txt', '/wp-content/upgrade/x/a.js', '/wp-content/plugins', '/wp-content/Plugins/p/a.css',
  '/wp-content/plugins/p/a.php-old.txt', '/wp-content/plugins/p/a.php_bak.txt', '/wp-content/plugins/p/a.php55.txt', '/wp-content/plugins/p/a.pht.txt', '/wp-content/plugins/p/a.inc.txt',
  '/wp-includes/../wp-config.txt', '/wp-includes/./a.css', '/wp-includes/a b.css', '/wp-includes/a%2e.css', '/wp-includes\\a.css', 'wp-includes/a.css', '', null,
];
for (const p of NEVER) if (staticContentType(p) !== null) ok(`never public: ${JSON.stringify(p)}`, false);
ok(`${NEVER.length} paths that must never be public are refused`, NEVER.every((p) => staticContentType(p) === null));
ok('a stylesheet, a script, an image, a font and the two root files have their types',
  staticContentType('/wp-includes/css/a.min.css').startsWith('text/css') && staticContentType('/wp-admin/js/a.js').startsWith('text/javascript')
  && staticContentType('/wp-content/themes/t/img@2x.PNG') === 'image/png' && staticContentType('/wp-content/plugins/p/f.woff2') === 'font/woff2'
  && staticContentType('/readme.html').startsWith('text/html') && staticContentType('/license.txt').startsWith('text/plain'));

// ===== the reader =====
const set = staticSet(staticArchive([tarEntry('public/wp-content/x.php', '<?php'), tarEntry('public/wp-content/database/a.sqlite', 'x')]));
ok('only the public files come out: no PHP, no pack file, no database, no _headers',
  set.files.map((f) => f.path).sort().join() === [...SAMPLE_PATHS].sort().join() && set.skipped === 4);
ok('_headers is returned as text, not as a file', set.headers === HEADERS);
ok('the three samples carry the SHA-256 of their bytes', set.samples.length === 3 && set.samples.every((s) => s.sha256 === createHash('sha256').update(Buffer.from(SAMPLE_FILES[s.path])).digest('hex')));
{
  const long = `public/wp-includes/${'d'.repeat(120)}/a.css`;
  const got = readStaticArchive(tarGz([tarEntry('././@LongLink', `${long}\0`, { type: 'L' }), tarEntry(long.slice(0, 100), 'x')]));
  ok('a GNU long name is read', got.files[0]?.path === long.slice('public'.length));
  const pre = readStaticArchive(tarGz([tarEntry('a.css', 'x', { prefix: 'public/wp-includes' })]));
  ok('a ustar prefix is read', pre.files[0]?.path === '/wp-includes/a.css');
  const rec = ' path=public/wp-includes/pax.css\n';
  const pax = readStaticArchive(tarGz([tarEntry('pax', `${rec.length + 2}${rec}`, { type: 'x' }), tarEntry('public/wp-includes/short', 'x')]));
  ok('a pax path is read', pax.files[0]?.path === '/wp-includes/pax.css');
}
const refusals = [
  ['a symbolic link', tarGz([tarEntry('public/wp-includes/a.css', '', { type: '2', link: '/etc/passwd' })]), /not a plain file/],
  ['a hard link', tarGz([tarEntry('public/wp-includes/a.css', '', { type: '1', link: 'public/x' })]), /not a plain file/],
  ['a device', tarGz([tarEntry('public/dev', '', { type: '3' })]), /not a plain file/],
  ['a parent step', tarGz([tarEntry('public/wp-includes/../../x.css', 'x')]), /not under public/],
  ['a long name with a parent step', tarGz([tarEntry('l', 'public/../x.css\0', { type: 'L' }), tarEntry('public/a.css', 'x')]), /not under public/],
  ['an absolute path', tarGz([tarEntry('/etc/x.css', 'x')]), /not under public/],
  ['a path outside public/', tarGz([tarEntry('private/x.css', 'x')]), /not under public/],
  ['one file twice', tarGz([tarEntry('public/wp-includes/a.css', 'x'), tarEntry('public/wp-includes/a.css', 'y')]), /twice/],
  ['a pax link record', tarGz([tarEntry('pax', '16 linkpath=/etc\n', { type: 'x' }), tarEntry('public/wp-includes/a.css', 'x')]), /link or a size/],
  ['a wrong checksum', (() => { const t = tarEntry('public/wp-includes/a.css', 'x'); t[0] = 'P'.charCodeAt(0); return tarGz([t]); })(), /checksum/],
  ['a cut archive', gzipSync(tarEntry('public/wp-includes/a.css', 'x')), /cut off/],
  ['not gzip', Buffer.alloc(100, 1), /not a gzip/],
];
for (const [what, gz, re] of refusals) ok(`refused: ${what}`, re.test((await rej(() => readStaticArchive(gz))) || ''));
{
  const two = tarGz([tarEntry('public/wp-includes/a.css', 'xx'), tarEntry('public/wp-includes/b.css', 'yy')]);
  const at = (limits) => rej(() => readStaticArchive(two, { ...STATIC_LIMITS, ...limits }));
  ok('refused: more entries than the cap', /too many entries/.test((await at({ entries: 1 })) || ''));
  ok('refused: more unpacked bytes than the cap', /unpacks to more/.test((await at({ tarBytes: 1024 })) || ''));
  ok('refused: a larger archive than the cap', /larger than allowed/.test((await at({ archiveBytes: 10 })) || ''));
  ok('refused: a file larger than an asset can be', /larger than/.test((await at({ fileBytes: 1 })) || ''));
  ok('refused: an archive without the three WordPress files', /not the static files of a WordPress build/.test((await rej(() => staticSet(two))) || ''));
}

// ===== limits of the config text, the named refusals, the assets config =====
{
  const withHeaders = (body) => tarGz([tarEntry('public/_headers', body)]);
  ok('refused: a _headers file that is too large', /_headers is larger/.test((await rej(() => readStaticArchive(withHeaders('/wp-admin/*\n'.repeat(2000))))) || ''));
  ok('refused: a _headers rule outside the WordPress folders', /outside the WordPress folders/.test((await rej(() => readStaticArchive(withHeaders('/wp-admin/*\n  X-Content-Type-Options: nosniff\n/*\n  Cache-Control: no-store\n')))) || ''));
  ok('refused: a _headers header that is not allowed', /a header that is not allowed/.test((await rej(() => readStaticArchive(withHeaders('/wp-admin/*\n  Set-Cookie: a=1\n')))) || ''));
  const spaced = readStaticArchive(tarGz([tarEntry('public/wp-includes/a b.css', 'x'), tarEntry('public/wp-includes/a.scss', 'x')]));
  ok('a file with a published type and a refused name is named, another type is only counted', spaced.refused.join() === '/wp-includes/a b.css' && spaced.skipped === 2);
  const lines = [];
  staticSet(staticArchive([tarEntry('public/wp-includes/a b.css', 'x')]), undefined, (l) => lines.push(l));
  ok('the refused name is printed', lines.length === 1 && lines[0].includes('/wp-includes/a b.css'));
  for (const given of [[], ['/other'], undefined]) {
    ok(`/_pf/* goes to the Worker first when the caller gives ${JSON.stringify(given)}`, assetsMetadata({ jwt: 'x', runWorkerFirst: given }).config.run_worker_first.includes('/_pf/*'));
  }
}

// ===== a local bundle =====
const root = mkdtempSync(join(tmpdir(), 'static-files-test-'));
const bare = join(root, 'bare'); mkdirSync(bare);
const full = join(root, 'full'); writeStatic(full);
ok('a local release folder with no archive is refused and names A_PACKS_DIR', /no wordpress-static\.tar\.gz.*A_PACKS_DIR/.test((await rej(() => loadLocalStatic(bare, ['a.', '']))) || ''));
ok('the a. archive of a release folder is read', (await loadLocalStatic(full, ['a.', ''])).files.length === 3);
ok('kind wp does not take the a. archive', /no wordpress-static/.test((await rej(() => loadLocalStatic(full, ['']))) || ''));
{
  const modules = join(root, 'b', 'modules'); mkdirSync(modules, { recursive: true });
  writeFileSync(join(modules, 'index.js'), 'export default {}'); writeFileSync(join(modules, 'index-a-lean.js'), 'export default {}');
  const problems = await packProblems({ A_BUNDLE_DIR: modules });
  ok('preflight names the missing archive', problems.length === 1 && /no wordpress-static\.tar\.gz/.test(problems[0]));
  const io = { err: () => {} };
  for (const [kind, key] of [['a', 'A_BUNDLE_DIR'], ['wp', 'BDOSQL_BUNDLE_DIR']]) {
    ok(`standalone kind ${kind}: a local bundle with no archive is refused, nothing was made`, /no wordpress-static\.tar\.gz.*Nothing was made/s.test((await rej(() => defaultLoadBundle(kind, { [key]: modules }, io))) || ''));
  }
}

// ===== the upload =====
const calls = [];
const ctx = { acct: 'ACCT', token: 'T', fetchImpl: async (url, init) => { calls.push({ url, body: init.body }); const r = url.includes('/assets-upload-session') ? { jwt: 'S', buckets: [JSON.parse(init.body).manifest].map((m) => Object.values(m).map((v) => v.hash)) } : { jwt: 'DONE' }; return new Response(JSON.stringify({ success: true, result: r }), { status: 200 }); } };
const pack = { path: '/_pf/BID/oc-1.zip', bytes: Buffer.from('pack') };
const merged = withStaticFiles({ opcacheRemote: true, siteRemote: false, assets: { files: [pack], runWorkerFirst: ['/_pf/*'] } }, set);
const up = await uploadDispatchAssets(ctx, { name: 'w', ...merged.assets });
const manifest = JSON.parse(calls[0].body).manifest;
ok('one manifest holds the pack and the static files', Object.keys(manifest).sort().join() === ['/_pf/BID/oc-1.zip', ...SAMPLE_PATHS].sort().join());
const form = calls[1].body;
const typeOf = (path) => form.get(manifest[path].hash).type;
ok('each file is sent with its own content type, a pack as bytes', typeOf('/_pf/BID/oc-1.zip') === 'application/octet-stream' && typeOf(SAMPLE_PATHS[0]).startsWith('text/css') && typeOf(SAMPLE_PATHS[1]).startsWith('text/javascript') && typeOf(SAMPLE_PATHS[2]) === 'image/png');
const meta = assetsMetadata(up);
ok('only /_pf/ reaches the Worker first, with _headers and no HTML rewriting', JSON.stringify(meta.config.run_worker_first) === '["/_pf/*"]' && meta.config._headers === HEADERS && meta.config.html_handling === 'none' && meta.config.not_found_handling === 'none');
const packsOnly = assetsMetadata({ jwt: 'x', runWorkerFirst: ['/_pf/*'] });
ok('an upload of packs only keeps its old config', Object.keys(packsOnly.config).sort().join() === 'not_found_handling,run_worker_first');
for (const path of ['/wp-includes/version.php', '/wp-config.txt', '/_pf/../wp-config.php', '/_headers']) {
  const before = calls.length;
  ok(`the uploader refuses ${path} before any request`, /bad path/.test((await rej(() => uploadDispatchAssets(ctx, { name: 'w', files: [{ path, bytes: Buffer.from('x') }] }))) || '') && calls.length === before);
}

for (const list of [[], ['/other']]) {
  const before = calls.length;
  ok(`the uploader refuses a pack with the list ${JSON.stringify(list)}, before any request`, /does not hold \/_pf/.test((await rej(() => uploadDispatchAssets(ctx, { name: 'w', files: [pack], runWorkerFirst: list }))) || '') && calls.length === before);
}

// ===== the site check =====
const origin = 'https://site.example';
const asked = [];
const site = (over = () => null) => async (url) => { asked.push(url); return over(url) || staticResponse(url) || new Response('no', { status: 404 }); };
const check = (fetchImpl, extra = {}) => checkStaticFiles({ origin, samples: set.samples, fetchImpl, sleep: async () => {}, ...extra });
ok('a site that serves the three files passes', (await check(site())).ok === true && asked.length === 3 && asked.every((u) => u.includes('?pfcheck=')));
const css = (res) => site((u) => (u.includes('.css') ? res() : null));
for (const [what, res, re] of [
  ['a 500', () => new Response('internal error', { status: 500 }), /HTTP 500/],
  ['a wrong content type', () => new Response(SAMPLE_FILES[SAMPLE_PATHS[0]], { headers: { 'content-type': 'text/html' } }), /content-type/],
  ['other bytes', () => new Response('other', { headers: { 'content-type': 'text/css' } }), /SHA-256 differs/],
]) {
  const r = await check(css(res));
  ok(`the check fails on ${what}`, r.ok === false && r.results.some((x) => x.level === 'FAIL' && re.test(x.text)) && r.results.filter((x) => x.level === 'PASS').length === 2);
}
{
  let cancelled = false;
  const endless = () => new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024)); }, cancel() { cancelled = true; } }), { headers: { 'content-type': 'text/css' } });
  const r = await check(css(endless), { maxBytes: 4096 });
  ok('the check stops reading an answer that does not end', r.ok === false && r.results.some((x) => /larger than/.test(x.text)) && cancelled);
}
{
  let n = 0;
  const r = await check(css(() => (n++ < 2 ? new Response('', { status: 404 }) : staticResponse(`${origin}${SAMPLE_PATHS[0]}`))), { waitMs: 9000, retryMs: 3000 });
  ok('the check asks again until the upload is served', r.ok === true && n === 3);
}

rmSync(root, { recursive: true, force: true });
if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('static files: all checks passed');

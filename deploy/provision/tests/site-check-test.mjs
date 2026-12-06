// Offline test of deploy/provision/site-check.mjs (pagefeather#1723) against a FAKE fetch. The worlds mirror
// deploy/doctor-lib/tests/site-check-test.sh: good, failures2, bypass2, notable, notable_hdr, tableincomplete, nohdr,
// s500, redirect, timeout, badjson. The token rules hold in every world: the token is only ever the x-spike-token header of
// an operator request, never a URL, never a guest request, never the output, and no request follows a redirect.
//   node deploy/provision/tests/site-check-test.mjs [module to test]
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const modPath = process.argv[2] ? resolve(process.argv[2]) : resolve(here, '../site-check.mjs');
const { checkSite, formatCheck } = await import(pathToFileURL(modPath).href);

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const TOK = 'tok1723mjs' + Math.random().toString(36).slice(2);
const LONG = 'customer-secret-' + 'A'.repeat(200);

function world(scn, perma = '', plain = false) {
  const reqs = [];
  const counts = new Map();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const h = init.headers || {};
    const op = Object.keys(h).some((k) => k.toLowerCase() === 'x-spike-token');
    reqs.push({ url: String(url), op, init, headers: h });
    if (scn === 'timeout' && op) throw new Error('timeout');
    const n = (counts.get(`${op}:${path}`) || 0) + 1; counts.set(`${op}:${path}`, n);
    const j = (body, status = 200, hdr = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: hdr });
    // Plain permalinks: /shop/ is a correct 404. Pretty permalinks: the query paths are 404.
    if (plain ? path === '/shop/' : (path === '/?post_type=product' || path.startsWith('/?product='))) return j('<html>nope', 404);
    if (u.pathname === '/wp-json/wc/store/v1/products') return j([{ id: 7, permalink: perma ? 'https://shop.example' + perma : scn === 'opproduct' ? 'https://shop.example/_install' : 'https://evil.example/product/hoodie/' }]);
    if (u.pathname === '/_ocversions') {
      if (scn === 'notable' || scn === 'notable_hdr') return j({ ok: true, table: false, triggers: [], versions: null, complete: false });
      if (scn === 'tableincomplete') return j({ ok: true, table: true, triggers: ['a'], versions: { posts: 1 }, complete: false });
      if (scn === 'badjson') return j('<html>not json');
      return j({ ok: true, table: true, triggers: ['a', 'b', 'c'], versions: { posts: 1 }, complete: true });
    }
    if (op) {
      const hdr = { 'x-d1-failures': '0' };
      if (scn === 'failures2' && u.pathname === '/') { hdr['x-d1-failures'] = '2'; hdr['x-d1-first-failure'] = `Table 'ggc.wp_skyph_cache_versions' doesn't exist (errno 1146)\u001b[31m | SELECT v FROM t WHERE s = '${LONG}'`; }
      if (scn === 'nohdr' && u.pathname === '/') delete hdr['x-d1-failures'];
      if (scn === 'ctl' && u.pathname === '/') hdr['x-d1-failures'] = 'x\u001b[31mRED';
      if (scn === 'ctlredirect' && u.pathname === '/') return j('', 301, { location: 'https://oth\u001b[2Jer.example/shop' });
      if (scn === 's500' && u.pathname === '/') return j('boom', 500, hdr);
      if (scn === 'redirect' && u.pathname === '/') return j('', 301, { location: 'https://other.example/shop' });
      if (scn === 'notable_hdr') hdr['x-oc-versions'] = 'no-table';
      return j('<html>', 200, hdr);
    }
    const st = scn === 'ctl' ? 'BYPASS\u001b[1;31m' : scn === 'bypass2' ? 'BYPASS' : n >= 2 ? 'HIT' : 'MISS';
    return j('<html>', 200, { 'cf-cache-status': st, 'cache-control': scn === 'ctl' ? 'private\u001b[2Jx' : 'private, no-store' });
  };
  return { reqs, fetchImpl };
}
const run = async (scn, { perma, plain, ...extra } = {}) => {
  const w = world(scn, perma, plain);
  const r = await checkSite({ origin: 'https://shop.example', token: TOK, kind: 'a', fetchImpl: w.fetchImpl, settleMs: 0, ...extra });
  const text = formatCheck(r);
  return { r, text, w };
};
const rules = (n, { text, w }) => {
  ok(`${n}: the token is in no URL`, !w.reqs.some((q) => q.url.includes(TOK)));
  ok(`${n}: the token is in the x-spike-token header of operator requests only`, w.reqs.every((q) => (q.op ? q.headers['x-spike-token'] === TOK : !JSON.stringify(q.headers).includes(TOK))));
  ok(`${n}: no request, operator or guest, carries a cookie or an authorization header, or sends credentials`, w.reqs.every((q) => !Object.keys(q.headers).some((k) => /cookie|authorization/i.test(k)) && q.init.credentials === undefined));
  ok(`${n}: guest requests carry no token and no cookie`, w.reqs.filter((q) => !q.op).every((q) => !Object.keys(q.headers).some((k) => /cookie|x-spike-token|authorization/i.test(k))));
  ok(`${n}: no request follows a redirect (redirect: manual)`, w.reqs.every((q) => q.init.redirect === 'manual'));
  ok(`${n}: the token is not in the report`, !text.includes(TOK));
  ok(`${n}: no request went to another host`, w.reqs.every((q) => new URL(q.url).host === 'shop.example'));
};

let x = await run('good'); rules('good', x);
ok('good: ok', x.r.ok === true);
ok('good: the product page is a path on the named origin', x.text.includes('guest GET /product/hoodie/: second answer cf-cache-status HIT'));
ok('good: a guest page is fetched twice', x.w.reqs.filter((q) => !q.op && q.url.endsWith('/shop/')).length === 2);

x = await run('failures2'); rules('failures2', x);
ok('failures2: red, names x-d1-failures 2', !x.r.ok && x.text.includes('x-d1-failures is 2'));
ok('failures2: prints the error number', x.text.includes('errno 1146'));
ok('failures2: no control character in the report (the first failure held an ESC)', !/[^\x20-\x7e\n]/.test(x.text));
ok('failures2: the first failure is cut to 120 characters', !x.text.includes('AAAAAAAAAAAAAAAAAAAA') && x.text.includes('can hold site data'));
x = await run('failures2', { withholdFirstFailure: true }); rules('failures2 CI', x);
ok('failures2 under CI: withheld, no SQL in the report', x.text.includes('withheld') && !x.text.includes('SELECT v'));

x = await run('bypass2'); rules('bypass2', x);
ok('bypass2: red, names the status', !x.r.ok && x.text.includes('cf-cache-status [BYPASS]'));

x = await run('notable'); rules('notable', x);
ok('notable: red (versions on, no table, no fail-safe header)', !x.r.ok);
x = await run('notable', { versionsOn: false });
ok('notable with versionsOn false: ok', x.r.ok);
x = await run('notable_hdr'); rules('notable_hdr', x);
ok('notable_hdr: ok with a WARN (the fail-safe)', x.r.ok && x.text.includes('WARN  /_ocversions'));
x = await run('tableincomplete'); rules('tableincomplete', x);
ok('tableincomplete: red', !x.r.ok && x.text.includes('table true, complete false'));
x = await run('tableincomplete', { versionsOn: false });
ok('tableincomplete with the flag off: still red', !x.r.ok);

for (const scn of ['nohdr', 's500', 'redirect', 'timeout', 'badjson']) {
  x = await run(scn); rules(scn, x);
  ok(`${scn}: red (fail closed)`, !x.r.ok);
}
x = await run('redirect');
ok('redirect: names the Location host', x.text.includes('other.example'));

x = await run('opproduct'); rules('opproduct', x);
ok('opproduct: ok, a WARN, and /_install was never requested', x.r.ok && x.text.includes('not a plain product path') && !x.w.reqs.some((q) => q.url.includes('/_install')));
// the stricter product-path rule: each form is a path on the named origin; the marker zq says which requests are the product's
for (const pp of ['/a/../_zq', '/./_zq', '/%2e%2e/_zq', '//_zq', '/%5Fzq', '/a//zq', '/a/./zq', '/zq/..', '/zq/.', '/a%20zq', '/a\\_zq', '/a\tzq', '/a\u0001zq', '/_zq']) {
  x = await run('opperma', { perma: pp }); rules('opperma', x);
  ok(`product path [${JSON.stringify(pp)}]: ok, a WARN, no request carried it`, x.r.ok && x.text.includes('not a plain product path') && !x.w.reqs.some((q) => q.url.includes('zq')));
}
x = await run('opperma', { perma: '/product/a.b_zq/' }); rules('opperma', x);
ok('product path [/product/a.b_zq/]: a plain path is requested', x.r.ok && x.w.reqs.some((q) => q.op && new URL(q.url).pathname === '/product/a.b_zq/'));
// pagefeather#1799: the permalink mode picks the shop and product paths (same rules as site-check.sh)
x = await run('good', { plain: true, perma: '/?product=edge-mug-1794219179' }); rules('plain', x);
ok('plain mode: ok (a plain store goes green)', x.r.ok);
ok('plain mode: the operator asked for the archive and the product, never /shop/', x.w.reqs.filter((q) => q.op && q.url.endsWith('/?post_type=product')).length === 1 && x.w.reqs.filter((q) => q.op && q.url.endsWith('/?product=edge-mug-1794219179')).length === 1 && !x.w.reqs.some((q) => q.url.includes('/shop/')));
ok('plain mode: guest HIT on the second answer for the archive and the product', x.text.includes('guest GET /?post_type=product: second answer cf-cache-status HIT') && x.text.includes('guest GET /?product=edge-mug-1794219179: second answer cf-cache-status HIT'));
x = await run('good', { perma: '/product/hoodie/' }); rules('pretty', x);
ok('pretty mode: ok, /shop/ and the product path asked, no query path asked', x.r.ok && x.w.reqs.some((q) => q.op && q.url.endsWith('/shop/')) && x.w.reqs.some((q) => q.op && q.url.endsWith('/product/hoodie/')) && !x.w.reqs.some((q) => q.url.includes('/?post_type') || q.url.includes('/?product')));
for (const q of ['/?product=x&rest_route=/x', '/?product=../x', '/?product=x/y', '/?product=x%2fy', '/?product=x#z', '/?product=X', '/?product=-x', '/?product=', '/?product=a=b', '/?page_id=1', '/?p=7', '/?product=x&product=y', '/index.php?product=x', '/a/?product=x', '/?post_type=product', '/?product=x\n', '/?product=x\u0001']) {
  x = await run('good', { plain: true, perma: q }); rules('qloose', x);
  ok(`query permalink [${JSON.stringify(q)}]: ok, a WARN, nothing but / and the archive was requested`, x.r.ok && x.text.includes('WARN  product page') && x.w.reqs.filter((r) => !r.url.includes('/wp-json/') && !r.url.includes('/_ocversions')).every((r) => ['/', '/?post_type=product'].includes(new URL(r.url).pathname + new URL(r.url).search)));
}
const s200 = 'a'.repeat(200);
x = await run('good', { plain: true, perma: `/?product=${s200}` });
ok('slug of 200 characters: requested', x.r.ok && x.w.reqs.some((q) => q.op && q.url.endsWith(`/?product=${s200}`)));
x = await run('good', { plain: true, perma: `/?product=${s200}a` });
ok('slug of 201 characters: refused, not requested', x.r.ok && !x.w.reqs.some((q) => q.url.includes('/?product=')));
x = await run('ctl'); rules('ctl', x);
ok('ctl: red, no control character in the report, the printable part is named', !x.r.ok && !/[^\x20-\x7e\n]/.test(x.text) && x.text.includes('cf-cache-status [BYPASS[1;31m]') && x.text.includes('is [x[31mRED], not a number') && x.text.includes('cache-control [private[2Jx]'));
x = await run('ctlredirect'); rules('ctlredirect', x);
ok('ctlredirect: red, no control character in the report, the host is named without it', !x.r.ok && !/[^\x20-\x7e\n]/.test(x.text) && x.text.includes('host [oth[2Jer.example]'));
x = await run('good', { kind: 'b-dosql' });
ok('b-dosql: no /_ocversions read, ok', x.r.ok && !x.w.reqs.some((q) => q.url.includes('_ocversions')));
x = await run('good', { woo: false });
ok('woo false: only / is checked as the operator', x.r.ok && x.w.reqs.filter((q) => q.op && !q.url.includes('_ocversions')).length === 1);

const throws = async (a) => { try { await checkSite({ fetchImpl: async () => { throw new Error('x'); }, ...a }); return false; } catch { return true; } };
ok('a token with a quote is refused', await throws({ origin: 'https://shop.example', token: 'a"b' }));
ok('no token is refused', await throws({ origin: 'https://shop.example', token: '' }));
ok('an origin with a path is refused', await throws({ origin: 'https://shop.example/x', token: TOK }));
for (const o of ['http://shop.example', 'http://localhost.evil.example', 'http://127.0.0.1.evil.example:8787']) ok(`an http origin [${o}] is refused (the token would be in clear text)`, await throws({ origin: o, token: TOK }));
for (const o of ['http://127.0.0.1:8787', 'http://localhost', 'http://localhost:8787']) {
  let r = null;
  try { r = await checkSite({ origin: o, token: TOK, kind: 'b-dosql', woo: false, settleMs: 0, fetchImpl: async () => new Response('<html>', { status: 200, headers: { 'x-d1-failures': '0', 'cf-cache-status': 'HIT' } }) }); } catch { /* r stays null */ }
  ok(`the loopback origin [${o}] is accepted`, r !== null && r.ok === true);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

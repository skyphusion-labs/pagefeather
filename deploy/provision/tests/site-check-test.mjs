// Offline test of deploy/provision/site-check.mjs (pagefeather#1723) against a FAKE fetch. The worlds mirror
// deploy/doctor-lib/tests/site-check-test.sh: good, failures2, bypass2, notable, notable_hdr, tableincomplete, nohdr,
// s500, redirect, timeout, badjson. The token rules hold in every world: the token is only ever the x-spike-token header of
// an operator request, never a URL, never a guest request, never the output, and no request follows a redirect.
//   node deploy/provision/tests/site-check-test.mjs [module to test]
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const modPath = process.argv[2] ? resolve(process.argv[2]) : resolve(here, '../site-check.mjs');
const { checkSite, formatCheck, checkReply, postInstallCheck, notReadyAnswer } = await import(pathToFileURL(modPath).href);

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
    if (u.pathname === '/_cron-build') {
      if (scn === 'build-missing') return j({ cron: 'abc-wooprimed' });
      return j({ worker: scn === 'unprimed' ? 'abc' : 'abc-wooprimed', cron: 'old-wooprimed' });
    }
    if (u.pathname === '/_build') return j({ build: 'abc-wooprimed', alarmBuild: 'old' });
    if (u.pathname === '/_ocversions') {
      if (scn === 'notable' || scn === 'notable_hdr') return j({ ok: true, table: false, triggers: [], versions: null, complete: false });
      if (scn === 'inert') return j({ ok: true, table: true, inert: true, triggers: [], versions: {}, complete: false });
      if (scn === 'oldset') return j({ ok: true, table: true, triggers: ['ad', 'ai', 'au'].map((k) => `wp_skyph_v_options_${k}`), versions: { options: 7 }, stale: ['wp_skyph_v_options_ai'], complete: false });
      if (scn === 'orphan') return j({ ok: true, table: false, triggers: ['a'], versions: null, complete: false });
      if (scn === 'tableincomplete') return j({ ok: true, table: true, triggers: ['a'], versions: { posts: 1 }, complete: false });
      if (scn === 'badjson') return j('<html>not json');
      return j({ ok: true, table: true, triggers: ['a', 'b', 'c'], versions: { posts: 1 }, complete: true });
    }
    if (op) {
      const hdr = { 'x-d1-failures': '0' };
      if (scn === 'failures2' && u.pathname === '/') { hdr['x-d1-failures'] = '2'; hdr['x-d1-first-failure'] = `Table 'ggc.wp_skyph_cache_versions' doesn't exist (errno 1146)\u001b[31m | SELECT v FROM t WHERE s = '${LONG}'`; }
      if (scn === 'longheaders') hdr['x-d1-failures'] = u.pathname === '/' ? '9'.repeat(512) : 'x'.repeat(512);
      if (scn === 'longredirect' && u.pathname === '/') return j('', 302, { location: 'https://' + 'a'.repeat(512) + '/private' });
      if (scn === 'nohdr' && u.pathname === '/') delete hdr['x-d1-failures'];
      if (scn === 'ctl' && u.pathname === '/') hdr['x-d1-failures'] = 'x\u001b[31mRED';
      if (scn === 'ctlredirect' && u.pathname === '/') return j('', 301, { location: 'https://oth\u001b[2Jer.example/shop' });
      if (scn === 's500' && u.pathname === '/') return j('boom', 500, hdr);
      if (scn === 'redirect' && u.pathname === '/') return j('', 301, { location: 'https://other.example/shop' });
      if (scn === 'notable_hdr') hdr['x-oc-versions'] = 'no-table';
      return j('<html>', 200, hdr);
    }
    // pagefeather#1960 worlds: the answer by read number n of one guest path (the first read is n 1).
    const st = scn === 'longheaders' ? 'B'.repeat(512) : scn === 'ctl' ? 'BYPASS\u001b[1;31m' : scn === 'bypass2' ? 'BYPASS' : scn === 'dynamic' ? 'DYNAMIC'
      : scn === 'miss3' ? (n >= 3 ? 'HIT' : 'MISS') : scn === 'expired3' ? (n >= 3 ? 'HIT' : 'expired') : scn === 'missforever' ? 'MISS'
      : scn === 'missupd' ? (n >= 3 ? 'UPDATING' : 'MISS') : /^(UPDATING|STALE|REVALIDATED)$/i.test(scn) ? scn : n >= 2 ? 'HIT' : 'MISS';
    return j('<html>', 200, { 'cf-cache-status': st, 'cache-control': scn === 'longheaders' ? 'c'.repeat(512) : scn === 'ctl' ? 'private\u001b[2Jx' : 'private, no-store' });
  };
  return { reqs, fetchImpl };
}
const run = async (scn, { perma, plain, ...extra } = {}) => {
  const w = world(scn, perma, plain);
  // Keep cache-wait mutants offline and bounded even for worlds that expect no waits.
  let waits = 0;
  const sleep = async () => { if (++waits > 100) throw new Error('the re-read loop never ended'); };
  const r = await checkSite({ origin: 'https://shop.example', token: TOK, kind: 'a', fetchImpl: w.fetchImpl, settleMs: 0, sleep, ...extra });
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

let build = await run('unprimed');
ok('unprimed approach A fails even when cron is primed', !build.r.ok && build.text.includes('WOO_ACTIVE=1'));
build = await run('build-missing');
ok('missing worker build fails closed', !build.r.ok && build.text.includes('cannot verify the build id'));
build = await run('good', { kind: 'b-dosql' });
ok('b-dosql uses the operator build route', build.r.ok && build.w.reqs.some((q) => q.op && q.url.endsWith('/_build')));
build = await run('unprimed', { woo: false });
ok('no build request with WooCommerce checks disabled', build.r.ok && !build.w.reqs.some((q) => /\/_(?:cron-)?build$/.test(q.url)));

x = await run('failures2'); rules('failures2', x);
ok('failures2: red, names x-d1-failures 2', !x.r.ok && x.text.includes('x-d1-failures is 2'));
ok('failures2: prints the error number', x.text.includes('errno 1146'));
ok('failures2: no control character in the report (the first failure held an ESC)', !/[^\x20-\x7e\n]/.test(x.text));
ok('failures2: the first failure is cut to 120 characters', !x.text.includes('AAAAAAAAAAAAAAAAAAAA') && x.text.includes('can hold site data'));
x = await run('failures2', { withholdFirstFailure: true }); rules('failures2 CI', x);
ok('failures2 under CI: withheld, no SQL in the report', x.text.includes('withheld') && !x.text.includes('SELECT v'));

x = await run('bypass2'); rules('bypass2', x);
ok('bypass2: red, names the status', !x.r.ok && x.text.includes('cf-cache-status [BYPASS]'));

// pagefeather#1960: MISS or EXPIRED on the second read is read again until HIT or the cap; UPDATING, STALE, REVALIDATED pass at once.
const slept = [];
const hit = { sleep: async (ms) => { if (slept.push(ms) > 200) throw new Error("the re-read loop never ended"); }, hitWaitMs: 30000, hitStepMs: 3000 };
const rootReads = (w) => w.reqs.filter((q) => !q.op && q.url === 'https://shop.example/').length;
slept.length = 0; x = await run('miss3', hit); rules('miss3', x);
ok('hitwait MISS, MISS, HIT: ok, three reads of /, the PASS says how long', x.r.ok === true && rootReads(x.w) === 3 && x.text.includes('guest GET /: second answer cf-cache-status HIT after 3 s') && slept.length === 3);
x = await run('expired3', hit);
ok('hitwait EXPIRED (any case) then HIT: ok', x.r.ok === true);
slept.length = 0; x = await run('missforever', { ...hit, hitWaitMs: 9000 }); rules('missforever', x);
ok('hitwait MISS through the cap: red with the old text, five reads of /', !x.r.ok && x.text.includes('second answer is not a HIT (cf-cache-status [MISS]') && rootReads(x.w) === 5);
slept.length = 0; x = await run('bypass2', hit);
ok('hitwait BYPASS: red at once, two reads of /, no wait', !x.r.ok && rootReads(x.w) === 2 && slept.length === 0);
slept.length = 0; x = await run('dynamic', hit);
ok('hitwait DYNAMIC: red at once, two reads of /, no wait', !x.r.ok && rootReads(x.w) === 2 && slept.length === 0);
slept.length = 0; x = await run('missforever', { ...hit, hitWaitMs: 0 });
ok('hitwait 0: the old one-read behaviour, red, two reads of /, no wait', !x.r.ok && rootReads(x.w) === 2 && slept.length === 0);
for (const st of ['UPDATING', 'STALE', 'REVALIDATED', 'updating']) {
  slept.length = 0; x = await run(st, hit);
  ok(`${st} on the second answer: ok, two reads of /, no wait, the PASS names the status`, x.r.ok === true && rootReads(x.w) === 2 && slept.length === 0 && x.text.includes(`cf-cache-status ${st.toUpperCase()} (served from the edge cache)`));
}
slept.length = 0; x = await run('missupd', hit);
ok('hitwait MISS then UPDATING: ok, three reads, the PASS names UPDATING and the wait', x.r.ok === true && rootReads(x.w) === 3 && x.text.includes('cf-cache-status UPDATING (served from the edge cache) after 3 s'));
for (const [name, extra] of [['hitWaitMs NaN', { hitWaitMs: NaN }], ['hitWaitMs negative', { hitWaitMs: -1 }], ['hitStepMs 0', { hitStepMs: 0 }], ['hitStepMs NaN', { hitStepMs: NaN }]]) {
  let m = 'returned'; try { await run('good', extra); } catch (e) { m = /finite number of milliseconds/.test(e.message) ? 'refused' : e.message; }
  ok(`hitwait ${name}: checkSite refuses (throws), the re-read loop never runs`, m === 'refused');
}

x = await run('notable'); rules('notable', x);
ok('notable: red (versions on, no table, no fail-safe header)', !x.r.ok);
x = await run('notable', { versionsOn: false });
ok('notable with versionsOn false: ok', x.r.ok);
// pagefeather#5067: a trigger with no table is red with the flag on or off; a table alone is red only where the flag is on.
for (const versionsOn of [true, false]) {
  x = await run('orphan', { versionsOn });
  ok(`5067 orphan triggers, flag ${versionsOn}: red`, !x.r.ok && x.text.includes('every option write fails'));
}
x = await run('oldset', { versionsOn: false });
ok('5067 old triggers with the flag off: ok, a WARN', x.r.ok && x.text.includes('old triggers, not used while the flag is off'));
x = await run('oldset');
ok('5067 old triggers with the flag on: red', !x.r.ok);
x = await run('inert', { versionsOn: false });
ok('5067 table alone with the flag off: ok', x.r.ok && !x.text.includes('FAIL  /_ocversions'));
x = await run('inert');
ok('5067 table alone with the flag on: it says it has no row and no trigger', x.text.includes('no row and no trigger'));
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
x = await run('good', { perma: '/product/' + 'zq'.repeat(101) });
ok('a product path over 200 characters is never requested', x.r.ok && x.text.includes('WARN  product page') && !x.w.reqs.some((q) => q.url.includes('zq')));
// pagefeather#1799: the permalink mode picks the shop and product paths (same rules as site-check.sh)
x = await run('good', { plain: true, perma: '/?product=edge-mug-1794219179' }); rules('plain', x);
ok('plain mode: ok (a plain store goes green)', x.r.ok);
ok('plain mode: the operator asked for the archive and the product, never /shop/', x.w.reqs.filter((q) => q.op && q.url.endsWith('/?post_type=product')).length === 1 && x.w.reqs.filter((q) => q.op && q.url.endsWith('/?product=edge-mug-1794219179')).length === 1 && !x.w.reqs.some((q) => q.url.includes('/shop/')));
ok('plain mode: guest HIT on the second answer for the archive and the product', x.text.includes('guest GET /?post_type=product: second answer cf-cache-status HIT') && x.text.includes('guest GET /?product=edge-mug-1794219179: second answer cf-cache-status HIT'));
x = await run('good', { perma: '/product/hoodie/' }); rules('pretty', x);
ok('pretty mode: ok, /shop/ and the product path asked, no query path asked', x.r.ok && x.w.reqs.some((q) => q.op && q.url.endsWith('/shop/')) && x.w.reqs.some((q) => q.op && q.url.endsWith('/product/hoodie/')) && !x.w.reqs.some((q) => q.url.includes('/?post_type') || q.url.includes('/?product')));
for (const q of ['/?product=x&rest_route=/x', '/?product=../x', '/?product=x/y', '/?product=x%2fy', '/?product=x#z', '/?product=X', '/?product=-x', '/?product=', '/?product=a=b', '/?page_id=1', '/?p=7', '/?product=x&product=y', '/index.php?product=x', '/a/?product=x', '/?post_type=product', '/?product=x\n', '/?product=x\u0001']) {
  x = await run('good', { plain: true, perma: q }); rules('qloose', x);
  ok(`query permalink [${JSON.stringify(q)}]: ok, a WARN, only the home page and archive were checked as pages`, x.r.ok && x.text.includes('WARN  product page') && x.w.reqs.filter((r) => !r.url.includes('/wp-json/') && !r.url.includes('/_ocversions') && !r.url.includes('/_cron-build')).every((r) => ['/', '/?post_type=product'].includes(new URL(r.url).pathname + new URL(r.url).search)));
}
const s200 = 'a'.repeat(200);
x = await run('good', { plain: true, perma: `/?product=${s200}` });
ok('slug of 200 characters: requested', x.r.ok && x.w.reqs.some((q) => q.op && q.url.endsWith(`/?product=${s200}`)));
x = await run('good', { plain: true, perma: `/?product=${s200}a` });
ok('slug of 201 characters: refused, not requested', x.r.ok && !x.w.reqs.some((q) => q.url.includes('/?product=')));
x = await run('ctl'); rules('ctl', x);
ok('ctl: red, no control character in the report, the printable part is named', !x.r.ok && !/[^\x20-\x7e\n]/.test(x.text) && x.text.includes('cf-cache-status [BYPASS[1;31m]') && x.text.includes('is [x[31mRED], not a number') && x.text.includes('cache-control [private[2Jx]'));
x = await run('longheaders');
ok('long numeric failure count: red, at most 80 characters shown', !x.r.ok && x.text.includes('x-d1-failures is ' + '9'.repeat(80)) && !x.text.includes('9'.repeat(81)));
ok('long invalid failure count: red, at most 80 characters shown', !x.r.ok && x.text.includes('is [' + 'x'.repeat(80) + '], not a number'));
ok('long cache headers: red, at most 80 characters per value', !x.r.ok && x.text.includes('cf-cache-status [' + 'B'.repeat(80) + '], cache-control [' + 'c'.repeat(80) + ']'));
x = await run('longredirect');
ok('long redirect host: red, at most 80 characters shown', !x.r.ok && x.text.includes('host [' + 'a'.repeat(80) + ']'));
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

// ---- pagefeather#1784: a 404 x-wfp-error no-site is waited on (bounded), then it is "not reachable yet", never FAILED ----
// A fake clock: sleep() advances it and Date.now() reads it, so 45 s costs no real time. The stub answers every request 404 with
// the answer the gate function returns for the clock, and a good site once the gate says so.
{
  const realNow = Date.now;
  let t = 0;
  Date.now = () => t;
  const sleep = async (ms) => { t += ms; };
  const waitCfg = { waitMs: 30000, retryMs: 3000, noSiteWaitMs: 75000, sleep };
  // gate(t, op, path) -> null (serve the good world) or { status, headers }
  const gatedRun = async (gate, extra = {}) => {
    t = 0;
    const good = world('good');
    const seen = [];
    const fetchImpl = async (url, init) => {
      const u = new URL(url);
      const op = Object.keys(init.headers || {}).some((k) => k.toLowerCase() === 'x-spike-token');
      const g = gate(t, op, u.pathname);
      seen.push({ t, op, path: u.pathname, status: g ? g.status : 'good' });
      if (g) return new Response(g.body === undefined ? 'No site at this address.' : g.body, { status: g.status, headers: g.headers || {} });
      return good.fetchImpl(url, init);
    };
    const logs = [];
    const r = await checkSite({ origin: 'https://shop.example', token: TOK, kind: 'a', fetchImpl, settleMs: 0, log: (m) => logs.push(m), ...waitCfg, ...extra });
    return { r, text: formatCheck(r), logs, seen, clock: t };
  };
  const down = await gatedRun(() => ({ status: 503 }));
  ok('a site unavailable through the wait produces one failure and only guest root probes',
    !down.r.ok && down.r.results.length === 1 && down.r.results[0].level === 'FAIL'
      && /HTTP 503/.test(down.text) && down.seen.length === 11
      && down.seen.every((q) => !q.op && q.path === '/'));

  const NOSITE = { status: 404, headers: { 'x-wfp-error': 'no-site' } };

  let g = await gatedRun((now) => (now < 45000 ? NOSITE : null));
  ok('1784: no-site for 45 s then 200: the check PASSES', g.r.ok === true && !g.r.pending && g.text.endsWith('site check: passed'));
  ok('1784: it waited the 45 s on the fake clock (not more)', g.clock >= 45000 && g.clock < 45000 + 3000 + 2000);
  ok('1784: every retry is logged with elapsed time, status and reason', g.logs.length === 15 && g.logs.every((l) => /after \d+s: HTTP 404, x-wfp-error no-site/.test(l)) && /after 0s/.test(g.logs[0]) && /after 42s/.test(g.logs[14]));
  ok('1784: the result says the site map was waited on (a NOTE), the check is otherwise whole', g.r.results.some((x) => x.level === 'NOTE' && /no-site for the first 45s/.test(x.text)) && g.r.results.some((x) => x.level === 'PASS'));
  ok('1784: nothing with the operator token went out while the site was no-site', g.seen.filter((q) => q.t < 45000).every((q) => !q.op));

  g = await gatedRun(() => NOSITE);
  ok('1784: still no-site past the bound: pending, NOT ok and NOT a FAIL of the site', g.r.ok === false && g.r.pending === true && !g.r.results.some((x) => x.level === 'FAIL') && g.r.results.some((x) => x.level === 'PENDING'));
  ok('1784: the last line says NOT REACHABLE YET and re-run, never FAILED', /site check: NOT REACHABLE YET \(site map still propagating\); re-run the check$/.test(g.text) && !/FAILED/.test(g.text));
  ok('1784: the bound is 75 s (the bound, plus at most one retry)', g.clock >= 75000 && g.clock <= 75000 + 3000);
  ok('1784: no operator request was made and the token is not in the report', g.seen.every((q) => !q.op) && !g.text.includes(TOK));
  const reply = checkReply(g.r);
  ok('1784: the Worker reply is passed false, pending true, one PENDING item', reply.passed === false && reply.pending === true && reply.items.length === 1 && reply.items[0].status === 'PENDING');
  ok('1784: a plain pass carries no pending key, a plain failure carries none', !('pending' in checkReply({ ok: true, results: [] })) && !('pending' in checkReply({ ok: false, results: [{ level: 'FAIL', text: 'x' }] })));

  // pagefeather#1784: the same-account refusal. A Worker fetching a workers.dev site of its own account gets the platform's 404 with
  // the body "error code: 1042" and no x-wfp-error (measured 2026-12-08 09:07Z). It is never waited on and never judged.
  const REFUSAL = { status: 404, headers: { 'content-type': 'text/plain; charset=UTF-8' }, body: 'error code: 1042' };
  g = await gatedRun(() => REFUSAL, { stopOnSameAccountRefusal: true });
  ok('1784: the 1042 refusal: NOT CHECKED at once (clock 0, one probe), not ok, not FAILED, not pending', g.r.ok === false && g.r.notChecked === true && !g.r.pending && g.clock === 0 && g.seen.length === 1 && /site check: NOT CHECKED \(a Worker cannot reach a same-account workers.dev site\); run deploy\/doctor --check from outside$/.test(g.text) && !/FAILED/.test(g.text));
  ok('1784: the 1042 refusal: no operator request (the token is never sent), no retry log, no FAIL item', g.seen.every((q) => !q.op) && g.logs.length === 0 && !g.r.results.some((x) => x.level === 'FAIL') && g.r.results.length === 1 && g.r.results[0].level === 'NOTCHECKED' && !g.text.includes(TOK));
  ok('1784: the Worker reply is passed false, notChecked true, one NOTCHECKED item', (() => { const rp = checkReply(g.r); return rp.passed === false && rp.notChecked === true && !('pending' in rp) && rp.items.length === 1 && rp.items[0].status === 'NOTCHECKED'; })());
  g = await gatedRun(() => REFUSAL, { waitMs: 0, noSiteWaitMs: 0, stopOnSameAccountRefusal: true });
  ok('1784: the 1042 refusal with no wait configured: the loop does not run, so it is judged as before (FAILED, never a pass)', g.r.ok === false && !g.r.notChecked);
  for (const [name, gate] of [
    ['a 404 from our code with other text', () => ({ status: 404, body: '<html>Not Found' })],
    ['another platform error code (1043)', () => ({ status: 404, body: 'error code: 1043' })],
    ['the 1042 text with x-wfp-error (our code)', () => ({ status: 404, headers: { 'x-wfp-error': 'moving' }, body: 'error code: 1042' })],
    ['the 1042 text on a 500', () => ({ status: 500, body: 'error code: 1042' })],
    ['the 1042 text on a 403', () => ({ status: 403, body: 'error code: 1042' })],
  ]) {
    g = await gatedRun(gate, { stopOnSameAccountRefusal: true });
    ok(`1784: ${name}: FAILED as before, not notChecked, no longer than waitMs`, g.r.ok === false && !g.r.notChecked && !g.r.pending && /site check: FAILED$/.test(g.text) && g.clock <= 30000 + 3000);
  }
  // NIT: the stop is opt-in. Without the option (the CLI, outside) the same body is an ordinary 404: FAILED after waitMs.
  g = await gatedRun(() => REFUSAL);
  ok('1784: the 1042 body WITHOUT the opt-in (the CLI): FAILED, not notChecked, not pending, no longer than waitMs', g.r.ok === false && !g.r.notChecked && !g.r.pending && /site check: FAILED$/.test(g.text) && g.clock <= 30000 + 3000);
  // NIT: exact matches. The body must EQUAL "error code: 1042" (the trailing newline aside); the header must EQUAL no-site.
  for (const [name, body] of [['text before it', 'x error code: 1042'], ['text after it', 'error code: 1042 and more'], ['upper case', 'ERROR CODE: 1042'], ['it twice', 'error code: 1042\nerror code: 1042']]) {
    g = await gatedRun(() => ({ status: 404, body }), { stopOnSameAccountRefusal: true });
    ok(`1784: a 404 body with ${name} is not the refusal: FAILED, not notChecked`, g.r.ok === false && !g.r.notChecked && /site check: FAILED$/.test(g.text));
  }
  g = await gatedRun(() => ({ status: 404, body: '  error code: 1042\n' }), { stopOnSameAccountRefusal: true });
  ok('1784: the refusal with a trailing newline and spaces still counts', g.r.notChecked === true);
  for (const v of ['no-site-x', 'NO-SITE', 'x-no-site', 'no-site, moving']) {
    g = await gatedRun(() => ({ status: 404, headers: { 'x-wfp-error': v } }));
    ok(`1784: x-wfp-error [${v}] is not no-site: FAILED within waitMs, not pending`, g.r.ok === false && !g.r.pending && /site check: FAILED$/.test(g.text) && g.clock <= 30000 + 3000);
  }
  // NIT: the retry log prints a printable, short header value only.
  g = await gatedRun(() => ({ status: 404, headers: { 'x-wfp-error': 'caf\u00e9-' + 'A'.repeat(300) } }));
  ok('1784: the retry log shows printable ASCII only and at most 40 characters of the header', g.logs.length > 0 && g.logs.every((l) => !/[^\x20-\x7e]/.test(l) && /x-wfp-error caf-A{36}[;,]/.test(l)));
  // BLOCKER: a wait that is not a finite number of ms, 0 or more is refused, never looped on (a fake clock; the sleep gives up after 1 h).
  const refuses = async (extra) => {
    t = 0;
    // Count calls, not fake time: a NaN retryMs makes the fake time NaN, which no time bound can catch.
    let sleeps = 0;
    const hourSleep = async (ms) => { t += ms; if (++sleeps > 1000) throw new Error('looped for an hour'); };
    try { await checkSite({ origin: 'https://shop.example', token: TOK, kind: 'a', fetchImpl: async () => new Response('x', { status: 404 }), settleMs: 0, sleep: hourSleep, retryMs: 3000, ...extra }); return 'returned'; }
    catch (e) { return /looped for an hour/.test(e.message) ? 'LOOPED' : /finite number of milliseconds/.test(e.message) ? 'refused' : `other: ${e.message}`; }
  };
  for (const [name, extra] of [['waitMs NaN ("90s" * 1000)', { waitMs: Number('90s') * 1000, noSiteWaitMs: 75000 }], ['noSiteWaitMs NaN', { waitMs: 30000, noSiteWaitMs: NaN }], ['waitMs Infinity', { waitMs: Infinity }], ['waitMs negative', { waitMs: -1 }], ['noSiteWaitMs negative', { noSiteWaitMs: -5 }], ['retryMs NaN', { waitMs: 30000, retryMs: NaN }], ['waitMs a string', { waitMs: '30000' }]]) {
    ok(`1784: ${name}: checkSite refuses (throws), the wait never loops`, (await refuses(extra)) === 'refused');
  }
  // A thrown check is never a pass: postInstallCheck turns the refusal into one FAIL item and passed false.
  for (const [name, extra] of [['waitMs NaN', { waitMs: NaN }], ['noSiteWaitMs negative', { noSiteWaitMs: -1 }]]) {
    const pr2 = await postInstallCheck({ hostname: 'shop.example', token: TOK, kind: 'a', woo: false, fetchImpl: async () => new Response('x', { status: 200 }), settleMs: 0, log: () => {}, ...extra });
    ok(`1784: postInstallCheck with ${name}: passed false, exactly one FAIL item that names the refusal, no pending or notChecked`, pr2.passed === false && pr2.items.length === 1 && pr2.items[0].status === 'FAIL' && /the check did not run: checkSite: .* is a finite number of milliseconds/.test(pr2.items[0].detail) && !('pending' in pr2) && !('notChecked' in pr2));
  }
  ok('1784: waitMs 0 and noSiteWaitMs 0 are valid (no wait)', (await refuses({ waitMs: 0, noSiteWaitMs: 0 })) === 'returned');
  // the refusal after a no-site wait stops at once too
  g = await gatedRun((now) => (now < 9000 ? NOSITE : REFUSAL), { stopOnSameAccountRefusal: true });
  ok('1784: no-site, then the 1042 refusal: NOT CHECKED at that moment (no more waiting)', g.r.notChecked === true && g.clock <= 9000 + 3000);
  // Anything else is FAILED as before, with no wait beyond waitMs (and none at all when waitMs is 0).
  for (const [name, gate] of [
    ['404 without the header', () => ({ status: 404 })],
    ['404 with another x-wfp-error', () => ({ status: 404, headers: { 'x-wfp-error': 'moving' } })],
    ['500', () => ({ status: 500 })],
    ['403 with no-site', () => ({ status: 403, headers: { 'x-wfp-error': 'no-site' } })],
  ]) {
    g = await gatedRun(gate);
    ok(`1784: ${name}: FAILED, not pending, and no longer than waitMs (30 s), not the 75 s`, g.r.ok === false && !g.r.pending && /site check: FAILED$/.test(g.text) && g.clock <= 30000 + 3000);
    g = await gatedRun(gate, { waitMs: 0 });
    ok(`1784: ${name}, waitMs 0: fails at once (clock 0, one probe)`, g.r.ok === false && !g.r.pending && g.clock === 0);
  }
  // no-site that turns into another failure is bounded by waitMs from the start, not by the no-site bound.
  g = await gatedRun((now) => (now < 9000 ? NOSITE : { status: 500 }));
  ok('1784: no-site then a 500: FAILED at waitMs (30 s), not pending, not 75 s', g.r.ok === false && !g.r.pending && g.clock <= 30000 + 3000);
  // A header check failure after the site answers is FAILED at once.
  const w = world('failures2'); t = 0;
  const f = await checkSite({ origin: 'https://shop.example', token: TOK, kind: 'a', fetchImpl: w.fetchImpl, settleMs: 0, log: () => {}, ...waitCfg });
  ok('1784: a header check failure (x-d1-failures 2) is FAILED, not pending, no wait', f.ok === false && !f.pending && t === 0 && f.results.some((x) => x.level === 'FAIL' && /x-d1-failures is 2/.test(x.text)));
  // The Worker door helper takes the same bound.
  t = 0;
  const logs = [];
  // The door's own default sleep is a timer: a timer that costs no real time and moves the fake clock.
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { t += ms; return realTimeout(fn, 0); };
  const pr = await postInstallCheck({ hostname: 'shop.example', token: TOK, kind: 'a', woo: false, fetchImpl: async () => new Response('x', { status: 404, headers: { 'x-wfp-error': 'no-site' } }), settleMs: 0, log: (m) => logs.push(m) });
  globalThis.setTimeout = realTimeout;
  ok('1784: postInstallCheck defaults to a 75 s no-site bound and answers pending', pr.passed === false && pr.pending === true && t >= 75000 && t <= 78000 && logs.length > 20);
  Date.now = realNow;
}
// ---- pagefeather#4501: a new Worker answers unevenly for some seconds. A 404 or 500 without a mark of the site is asked again ----
// The clock is fake: sleep() advances it and Date.now() reads it. gate(n, path, op) gives the answer of read n of one request, or
// null for the good world.
{
  const realNow = Date.now;
  let t = 0;
  Date.now = () => t;
  const sleep = async (ms) => { if (t > 10_000_000) throw new Error('the wait never ended'); t += ms; };
  const ready = async (gate, extra = {}) => {
    t = 0;
    const good = world('good');
    const reads = new Map();
    const seen = [];
    const fetchImpl = async (url, init) => {
      const u = new URL(url);
      const op = Object.keys(init.headers || {}).some((k) => k.toLowerCase() === 'x-spike-token');
      const key = `${op} ${u.pathname}${u.search}`;
      const n = (reads.get(key) || 0) + 1; reads.set(key, n);
      seen.push(key);
      const g = gate(n, u.pathname, op);
      if (g) return new Response(g.body || '', { status: g.status, headers: g.headers || {} });
      return good.fetchImpl(url, init);
    };
    const logs = [];
    const r = await checkSite({ origin: 'https://shop.example', token: TOK, kind: 'a', fetchImpl, settleMs: 0, waitMs: 30000, retryMs: 3000, sleep, log: (m) => logs.push(m), ...extra });
    return { r, text: formatCheck(r), seen, logs, clock: t, reads };
  };
  const EMPTY500 = { status: 500 };
  const EMPTY404 = { status: 404, body: '<html>nothing here yet' };

  let g = await ready(() => null);
  ok('4501: right at once: passed, no pause, nothing asked again', g.r.ok === true && g.clock === 0 && !/asked again/.test(g.text));

  // The measured shape: the front page answers 200, then other requests meet the edge that is not ready.
  const slow = (n, path, op) => (op && path === '/' && n <= 2 ? EMPTY500 : !op && path === '/' && n === 2 ? EMPTY500 : path === '/_ocversions' && n === 1 ? EMPTY404 : null);
  g = await ready(slow);
  ok('4501: slow start then right: passed', g.r.ok === true);
  ok('4501: slow start then right: it paused once per re-ask (4 x 3 s)', g.clock === 12000);
  ok('4501: the output says what was asked again, and how often', /operator GET \/: asked again 2 time\(s\)/.test(g.text) && /guest GET \/: asked again 1 time\(s\)/.test(g.text) && /operator GET \/_ocversions: asked again 1 time\(s\)/.test(g.text) && g.logs.length === 4);

  g = await ready((n, path, op) => (op && path === '/' ? (n <= 2 ? EMPTY500 : { status: 200, headers: { 'x-d1-failures': '2' } }) : null));
  ok('4501: slow start then wrong: FAILED with the wrong value', g.r.ok === false && /operator GET \/: x-d1-failures is 2/.test(g.text));

  g = await ready((n, path, op) => (!op && path === '/' && n === 1 ? null : EMPTY500));
  ok('4501: never ready: FAILED, and it says the last answer and the used limit', g.r.ok === false && /site check: FAILED$/.test(g.text) && /operator GET \/: HTTP 500, not 200/.test(g.text) && /the limit of 30s is used up/.test(g.text));
  ok('4501: never ready: all requests share one limit of 30 s', g.clock === 30000);

  for (const [name, answer] of [
    ['a 500 with a header of our Worker', { status: 500, headers: { 'x-d1-failures': '1' } }],
    ['a 500 with a body', { status: 500, body: 'error' }],
    ['a 404 with the WordPress REST link', { status: 404, body: '<html>', headers: { link: '<https://shop.example/wp-json/>; rel="https://api.w.org/"' } }],
    ['a 503', { status: 503 }],
    ['a 403', { status: 403 }],
  ]) {
    g = await ready((n, path, op) => (op && path === '/' && n === 1 ? answer : null));
    ok(`4501: ${name} is judged at once, and a good next answer does not count`, g.r.ok === false && g.clock === 0 && g.reads.get('true /') === 1);
  }
  // Before the first 200 the check waits on any answer that is not 200, as before #4501: an early 500 of the edge can have a body.
  for (const [name, answer] of [['500 with a body and no mark', { status: 500, body: 'error' }], ['500 with a mark', { status: 500, headers: { 'x-d1-failures': '1' } }]]) {
    g = await ready((n, path, op) => (!op && path === '/' && n === 1 ? answer : null));
    ok(`4501: the readiness request: a ${name}, then 200, passes`, g.r.ok === true && g.clock === 3000 && g.reads.get('false /') > 1);
  }
  g = await ready((n, path, op) => (!op && path === '/' ? { status: 500, body: 'error', headers: { 'x-d1-failures': '1' } } : null));
  ok('4501: the readiness request: a lasting fault fails after waitMs', g.r.ok === false && /site check: FAILED$/.test(g.text) && g.clock === 30000 && g.reads.get('false /') === 11);

  g = await ready((n, path, op) => (op && path === '/' && n === 1 ? EMPTY500 : null), { waitMs: 0 });
  ok('4501: waitMs 0 (a later check): nothing is asked again', g.r.ok === false && g.clock === 0 && g.reads.get('true /') === 1);
  g = await ready((n, path, op) => (op && path === '/' ? EMPTY500 : null), { retryMs: 0 });
  ok('4501: retryMs 0 asks once more, not for ever', g.r.ok === false && g.reads.get('true /') === 2);

  g = await ready((n, path) => (path === '/wp-json/wc/store/v1/products' && n === 1 ? EMPTY404 : null));
  ok('4501: an unmarked 404 on the WooCommerce probe is asked again, so the shop is still checked', g.r.ok === true && g.seen.includes('true /shop/'));

  // A ready site without WooCommerce: the shop request answers the WordPress REST 404. It must not use the limit.
  const NO_ROUTE = '{"code":"rest_no_route","message":"No route was found matching the URL and request method.","data":{"status":404}}';
  for (const [name, headers] of [['the body alone', {}], ['the headers of a local run', { link: '<https://shop.example/wp-json/>; rel="https://api.w.org/"', 'x-pf-wc-routes': 'no-woocommerce' }]]) {
    g = await ready((n, path) => (path === '/wp-json/wc/store/v1/products' ? { status: 404, headers, body: NO_ROUTE } : null));
    ok(`4501: a site without WooCommerce costs no pause (${name})`, g.r.ok === true && g.clock === 0 && g.reads.get('false /wp-json/wc/store/v1/products?per_page=1') === 1);
  }

  const h = (o = {}) => new Headers(o);
  ok('4501: the WordPress REST 404 body marks an answer as the site\'s', notReadyAnswer({ status: 404, h: h(), text: NO_ROUTE }) === false);
  ok('4501: another JSON 404 is no mark', notReadyAnswer({ status: 404, h: h(), text: '{"code":"not_found"}' }) === true);
  for (const name of ['x-pf-rendered', 'x-d1-calls', 'x-php-ms', 'x-entrypoint']) ok(`4501: ${name} marks an answer as the site's`, notReadyAnswer({ status: 404, h: h({ [name]: '1' }), text: '' }) === false);
  ok('4501: a header of the edge is no mark', notReadyAnswer({ status: 500, h: h({ 'x-frame-options': 'SAMEORIGIN', 'cf-ray': 'x' }), text: '' }) === true);
  ok('4501: only 404 and 500 can be not ready', [0, 200, 301, 403, 429, 502, 503].every((status) => notReadyAnswer({ status, h: h(), text: '' }) === false));
  Date.now = realNow;
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

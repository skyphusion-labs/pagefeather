// The post-install check of one site (psi1205, pagefeather#1723), the node twin of deploy/doctor-lib/site-check.sh.
// The same checks, the same rules, each FAIL CLOSED (a missing header, a non-200, a timeout or a body that does
// not parse is red, never green):
//   1. operator GET of /, the shop (WooCommerce on) and one product page: x-d1-failures must be 0. The shop and product paths follow
//      the permalink mode the Store API shows (pagefeather#1799), the same rule as site-check.sh: path form (pretty) is /shop/ and the
//      product path; query form (plain) is /?post_type=product and /?product=<slug>. The only query form requested is exactly
//      /?product=<slug>, slug a-z0-9- (200 characters at most); any other query is a WARN and is never requested.
//   2. guest GET of each, twice: the second must answer cf-cache-status HIT (UPDATING, STALE, REVALIDATED also pass). A MISS or EXPIRED is read again until HIT or hitWaitMs (30 s; 0 = no wait), pagefeather#1960.
//   3. approach A: /_ocversions. OBJECT_CACHE_VERSIONS on and the table not complete is red. No table, with the Worker
//      answering x-oc-versions: no-table (the #1720 fail-safe), is a WARN. Table true with a missing trigger is red always.
//   4. active WooCommerce: the deployed build id must end in -wooprimed (#1830).
// The token lives in memory and goes only in the x-spike-token header of an operator request. It is never in the result,
// in a URL or in a log line. No request that carries it follows a redirect (redirect: 'manual'); a 3xx is red and names
// the Location host. The origin is the caller's, never one read from a reply (the product page is only a PATH).
// x-d1-first-failure holds SQL text, which can hold site data: it is cut to the error number and 120 characters, and it is
// left out when withholdFirstFailure is true (CI). It never goes into docs/results.md.
// A new site can answer 404 with x-wfp-error: no-site while its site map entry is still reaching the edge (KV reads can lag a
// write by about 60 s). That one answer, and only that one, is waited on up to noSiteWaitMs; if it is still there when the bound
// ends, the result is PENDING (ok false, pending true): not a pass, and not a FAIL of the site, "re-run the check" (pagefeather#1784).
// This stop is opt-in (stopOnSameAccountRefusal), set only by postInstallCheck, the in-Worker callers. The CLI runs from outside, where
// that body could only be forged, so there it is an ordinary 404: FAILED.
// A Worker that fetches a workers.dev address in its OWN account gets the platform's 404 with the body "error code: 1042" and no
// x-wfp-error, for ever (runtime/self-fetch.mjs: a same-zone fetch() without a service binding fails with 1042, also for workers.dev;
// measured 2026-12-08 09:07Z from a Worker: a live site that was 200 from outside, a hello Worker, both 1042; example.com 200). That
// answer is not propagation, so it is never waited on: the check stops at once, runs no other probe (so the operator token is never
// sent) and returns NOT CHECKED (ok false, notChecked true): not a pass, not a FAIL of the site, "run deploy/doctor --check from outside".
// pagefeather#4501: in its first seconds a new Worker does not answer evenly: a part of the edge can still answer 404 or 500 for
// it, after another part answered 200. Such an answer carries no mark of the site (notReadyAnswer below). After the first 200, and
// with waitMs above 0, it is asked again, and only then judged. All these re-asks of one run share one limit of waitMs of pauses
// (pauses only: slow answers make the run longer). Every other answer after the first 200 is judged at once: a wrong status with a
// mark, a 500 with a body, a redirect, a wrong header. Before the first 200 any answer that is not 200 is waited on (#1784).
// Runs in node and in a Worker (fetch and AbortSignal only). Callers: cli.mjs add, deploy/wfp/site, deploy/doctor, and (through
// postInstallCheck below) the provisioning Worker Path A and the one-click site manager (pagefeather#1767).
const ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/;
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]+$/;
const PRODUCT_PATH_RE = /^\/[A-Za-z0-9._~%/-]*$/;
// Site data chose a product path, so the operator token goes only to a plain one (a stricter rule): it starts with /, has no empty
// segment (//), no . or .. segment, no % and no backslash or control character (PRODUCT_PATH_RE leaves those out), and its first
// segment does not start with _. One line per rule.
function plainProductPath(p) {
  if (p.length > 200) return false;
  if (!PRODUCT_PATH_RE.test(p)) return false;
  if (p.startsWith('/_')) return false;
  if (p.includes('//')) return false;
  if (p.split('/').includes('.')) return false;
  if (p.split('/').includes('..')) return false;
  if (p.includes('%')) return false;
  return true;
}
// The one query form the token may go to (plain permalinks): /?product=<slug>. Same slug rule as deploy/doctor-lib/site-check.sh.
const QUERY_PRODUCT_RE = /^\/\?product=[a-z0-9][a-z0-9-]{0,199}$/;
const HTTP_OK_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/; // http:// sends the token in clear text: loopback only
const san = (s) => String(s).replace(/[^\x20-\x7e]/g, ''); // a reply value is printed as printable ASCII only
const REPLY_DETAIL_LIMIT = 80;
const shortHeader = (s) => san(s).slice(0, REPLY_DETAIL_LIMIT);

// The marks of the site: a header that only our Worker or its PHP writes, or the REST link that WordPress sends with a page.
const MARK_HEADER_RE = /^x-(d1|pf|php)-|^x-entrypoint$/;
const WP_REST_REL = 'rel="https://api.w.org/"';
// The JSON 404 of the WordPress REST API, what a site without WooCommerce answers to the shop request: also a mark.
function wpNoRoute(text) {
  try { return JSON.parse(text).code === 'rest_no_route'; } catch { return false; }
}
// True when the answer can come from an edge that does not have the new Worker yet: a 404 without a mark, or a 500 without a
// mark and with an empty body (a 500 of our Worker has a body or a mark).
export function notReadyAnswer({ status, h, text }) {
  if (status !== 404 && status !== 500) return false;
  for (const [name] of h) if (MARK_HEADER_RE.test(name)) return false;
  if ((h.get('link') || '').includes(WP_REST_REL)) return false;
  if (status === 404 && wpNoRoute(text)) return false;
  if (status === 500 && text !== '') return false;
  return true;
}

// Asks, and asks again while the answer is a not-ready one and the limit is not used up. ask() gives { status, h, text }.
// budget: { left }, in milliseconds of pauses. The last answer is returned, with again = how often it was asked again.
export async function askUntilReady(ask, { label, budget, retryMs, sleep, log }) {
  let r = await ask();
  let again = 0;
  while (notReadyAnswer(r) && budget.left > 0) {
    const step = Math.min(retryMs || budget.left, budget.left); // retryMs 0: one more ask
    log(`site check: ${label}: HTTP ${r.status} without any mark of the site; asking again in ${Math.round(step / 1000)}s`);
    await sleep(step);
    budget.left -= step;
    again++;
    r = await ask();
  }
  return { ...r, again };
}

export async function checkSite({
  origin, token, kind = 'a', woo, versionsOn = true, versionsRequired = false, fetchImpl = fetch,
  timeoutMs = 60000, settleMs = 2000, hitWaitMs = 30000, hitStepMs = 3000, waitMs = 0, retryMs = 3000, withholdFirstFailure = false,
  noSiteWaitMs = 0, stopOnSameAccountRefusal = false, log = () => {}, staticFiles,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const results = [];
  const add = (level, text) => results.push({ level, text });
  const fail = (t) => add('FAIL', t);
  if (typeof origin !== 'string' || !ORIGIN_RE.test(origin)) throw new Error('checkSite: the origin is a scheme and a host only (https://host[:port])');
  if (origin.startsWith('http://') && !HTTP_OK_RE.test(origin)) throw new Error('checkSite: an http:// origin sends the token in clear text; use https:// (http:// is for localhost and 127.0.0.1 only)');
  if (typeof token !== 'string' || !token || !TOKEN_RE.test(token)) throw new Error('checkSite: no usable operator token (A-Za-z0-9._~+/=-)');
  if (kind !== 'a' && kind !== 'b-dosql') throw new Error('checkSite: kind is a or b-dosql');
  // A wait that is not a finite number of milliseconds, 0 or more, would make the wait loop below never end (NaN never compares
  // as past the bound). Refuse it, with no clamp, so a bad setting is seen at once.
  for (const [n, v] of [['waitMs', waitMs], ['noSiteWaitMs', noSiteWaitMs], ['retryMs', retryMs], ['hitWaitMs', hitWaitMs]]) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`checkSite: ${n} is a finite number of milliseconds, 0 or more`);
  }
  // hitStepMs is the pause between re-reads of a guest page: 1 or more, or the re-read loop would never advance.
  if (typeof hitStepMs !== 'number' || !Number.isFinite(hitStepMs) || hitStepMs < 1) throw new Error('checkSite: hitStepMs is a finite number of milliseconds, 1 or more');

  // One request. Never follows a redirect. A transport failure or a timeout is status 0.
  const get = async (mode, path) => {
    try {
      const res = await fetchImpl(origin + path, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
        headers: mode === 'op' ? { 'x-spike-token': token, 'user-agent': 'pagefeather-site-check/1' } : { 'user-agent': 'pagefeather-site-check/1' },
      });
      const text = await res.text();
      return { status: res.status, h: res.headers, text };
    } catch { return { status: 0, h: new Headers(), text: '' }; }
  };
  // The same request, waited on while the new Worker is not ready (pagefeather#4501).
  const budget = { left: waitMs };
  const judged = async (mode, path) => {
    const label = `${mode === 'op' ? 'operator' : 'guest'} GET ${path}`;
    const r = await askUntilReady(() => get(mode, path), { label, budget, retryMs, sleep, log });
    if (r.again) add('NOTE', `${label}: asked again ${r.again} time(s) after HTTP 404 or 500 without any mark of the site; the last answer was HTTP ${r.status || 'no answer'}${notReadyAnswer(r) ? `, and the limit of ${Math.round(waitMs / 1000)}s is used up` : ''}`);
    return r;
  };
  const notOk = (label, r) => {
    if (r.status >= 300 && r.status < 400) {
      const loc = r.h.get('location') || '';
      const host = san(loc).replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '');
      fail(`${label}: HTTP ${r.status}, a redirect to host [${host.slice(0, REPLY_DETAIL_LIMIT) || 'none'}]; the check never follows one with the token`);
    } else if (r.status === 0) fail(`${label}: no answer within ${Math.round(timeoutMs / 1000)}s (a timeout or a connection failure)`);
    else fail(`${label}: HTTP ${r.status}, not 200`);
  };

  // A new site's hostname can need a moment: wait for / to answer 200 before judging anything. waitMs bounds the wait for any
  // answer, as before. A 404 with x-wfp-error no-site (the site map entry has not reached this edge) is the one answer that is
  // waited on longer, up to noSiteWaitMs (pagefeather#1784); nothing else gets more than waitMs.
  const isNoSite = (r) => r.status === 404 && r.h.get('x-wfp-error') === 'no-site';
  // The signature of the same-account refusal: 404, no x-wfp-error, body exactly "error code: 1042". Keyed on the answer, never on a hostname.
  const isSameAccountRefusal = (r) => r.status === 404 && r.h.get('x-wfp-error') === null && r.text.trim() === 'error code: 1042';
  if (waitMs > 0 || noSiteWaitMs > 0) {
    const t0 = Date.now();
    let waitedNoSite = false;
    for (;;) {
      const r = await get('guest', '/');
      const elapsed = Date.now() - t0;
      if (r.status === 200) {
        if (waitedNoSite) add('NOTE', `GET / answered 404 no-site for the first ${Math.round(elapsed / 1000)}s (the site map entry was reaching the edge); it answers 200 now`);
        break;
      }
      if (stopOnSameAccountRefusal && isSameAccountRefusal(r)) {
        add('NOTCHECKED', 'not checked: a Worker cannot reach a same-account workers.dev site (the platform answers 404 "error code: 1042", never a wait); run deploy/doctor --check from outside');
        return { ok: false, notChecked: true, results };
      }
      const ns = isNoSite(r);
      if (elapsed >= (ns ? Math.max(waitMs, noSiteWaitMs) : waitMs)) {
        if (ns) {
          add('PENDING', `GET / still answers 404 x-wfp-error no-site after ${Math.round(elapsed / 1000)}s: the site map entry has not reached this edge yet (KV reads can lag a write by about 60 s). The site was not judged. Re-run the check in a minute`);
          return { ok: false, pending: true, results };
        }
        notOk('guest GET / (readiness check)', r);
        return { ok: false, results };
      }
      if (ns) waitedNoSite = true;
      log(`site check: GET / after ${Math.round(elapsed / 1000)}s: HTTP ${r.status || 'no answer'}, x-wfp-error ${san(r.h.get('x-wfp-error') || 'none').slice(0, 40)}${ns ? ' (site map still propagating)' : ''}; retrying in ${Math.round(retryMs / 1000)}s`);
      await sleep(retryMs);
    }
  }

  let paths = ['/'];
  let wooOn = woo;
  let product = '';
  if (wooOn !== false) {
    const r = await judged('guest', '/wp-json/wc/store/v1/products?per_page=1');
    if (wooOn === undefined || wooOn === null) {
      if (r.status === 200) wooOn = true;
      else if (r.status === 404) wooOn = false;
      else { fail(`WooCommerce detection: GET /wp-json/wc/store/v1/products answered [${r.status}], neither 200 nor 404; say which with woo`); wooOn = false; }
    }
    if (wooOn) {
      paths = ['/', '/shop/'];
      if (r.status !== 200) fail(`product page: GET /wp-json/wc/store/v1/products answered [${r.status}] (WooCommerce is on); no product page to check`);
      else {
        const [path, field] = kind === 'a' ? ['/_cron-build', 'worker'] : ['/_build', 'build'];
        const reply = await judged('op', path);
        let build;
        if (reply.status === 200) {
          try { build = JSON.parse(reply.text)?.[field]; } catch {}
        }
        if (typeof build !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(build)) {
          fail(`WooCommerce OPcache: cannot verify the build id from ${path} (HTTP ${reply.status}); check the deployed build and the operator token`);
        } else if (build.endsWith('-wooprimed')) {
          add('PASS', 'WooCommerce OPcache: the deployed build is primed');
        } else {
          fail('WooCommerce OPcache: WooCommerce is active on an unprimed build. Rebuild and deploy with WOO_ACTIVE=1');
        }
        let permalink = '';
        try { const d = JSON.parse(r.text); permalink = Array.isArray(d) && d[0] && typeof d[0].permalink === 'string' ? d[0].permalink : ''; }
        catch { fail('product page: the Store API answer did not parse (fail closed)'); permalink = null; }
        if (permalink !== null) {
          // Only the PATH of the permalink: the origin is the one the caller named.
          const h = /^https?:\/\/[^/?#]+([\s\S]*)$/.exec(permalink);
          if (h && h[1].includes('?')) {
            // Query form: plain permalinks. The shop is the product archive (a constant path); only /?product=<slug> is requested.
            paths[1] = '/?post_type=product';
            if (QUERY_PRODUCT_RE.test(h[1])) paths.push(h[1]);
            else add('WARN', 'product page: the permalink is a query that is not exactly ?product=<slug> (a-z, 0-9, -); it was not requested');
          } else {
            const m = /^https?:\/\/[^/]+(\/[^?#]*)?$/.exec(permalink);
            product = m ? (m[1] || '') : '';
            if (!product) add('WARN', 'product page: the store has no product with a usable permalink, so none was checked');
            else if (plainProductPath(product)) paths.push(product);
            else add('WARN', 'product page: the permalink path is not a plain product path; it was not requested');
          }
        }
      }
    }
  }

  let noTable = false;
  for (const p of paths) {
    const r = await judged('op', p);
    if (r.status !== 200) { notOk(`operator GET ${p}`, r); continue; }
    const f = r.h.get('x-d1-failures');
    if (f === null) { fail(`operator GET ${p}: no x-d1-failures header (the answer cannot be judged; fail closed)`); continue; }
    if (!/^[0-9]+$/.test(f)) { fail(`operator GET ${p}: x-d1-failures is [${shortHeader(f)}], not a number`); continue; }
    if (f !== '0') {
      fail(`operator GET ${p}: x-d1-failures is ${shortHeader(f)}`);
      const first = r.h.get('x-d1-first-failure');
      if (first !== null) {
        if (withholdFirstFailure) add('NOTE', 'first failure: withheld (CI is set; it can hold site data)');
        else {
          const clean = san(first);
          const en = /errno[ =:]*([0-9]+)/.exec(clean);
          add('NOTE', `first failure${en ? ` (errno ${en[1]})` : ''}: ${clean.slice(0, 120)}`);
          add('NOTE', '(this can hold site data: do not paste it into docs/results.md or an issue)');
        }
      }
      continue;
    }
    add('PASS', `operator GET ${p}: x-d1-failures 0`);
    if (r.h.get('x-oc-versions') === 'no-table') noTable = true;
  }

  for (const p of paths) {
    const r1 = await judged('guest', p);
    if (r1.status !== 200) { notOk(`guest GET ${p} (first)`, r1); continue; }
    if (settleMs > 0) await sleep(settleMs);
    let r2 = await judged('guest', p);
    if (r2.status !== 200) { notOk(`guest GET ${p} (second)`, r2); continue; }
    // pagefeather#1960: a MISS or EXPIRED second answer is read again until HIT or the cap (hitWaitMs; 0 turns it off), then the
    // last answer is judged. BYPASS, DYNAMIC, an absent header or a non-200 fail at once, with no wait.
    let waitedMs = 0;
    let bad = false;
    for (;;) {
      const s2 = (r2.h.get('cf-cache-status') || '').toUpperCase();
      if ((s2 !== 'MISS' && s2 !== 'EXPIRED') || waitedMs >= hitWaitMs) break;
      const step = Math.min(hitStepMs, hitWaitMs - waitedMs);
      await sleep(step); waitedMs += step;
      r2 = await judged('guest', p);
      if (r2.status !== 200) { notOk(`guest GET ${p} (second, read again after ${Math.round(waitedMs / 1000)} s)`, r2); bad = true; break; }
    }
    if (bad) continue;
    const st = r2.h.get('cf-cache-status');
    const up = (st || '').toUpperCase();
    // HIT, UPDATING, STALE and REVALIDATED are served from the edge cache (a page past its TTL answers UPDATING while it renews).
    if (up === 'HIT' || up === 'UPDATING' || up === 'STALE' || up === 'REVALIDATED') add('PASS', `guest GET ${p}: second answer cf-cache-status ${up}${up === 'HIT' ? '' : ' (served from the edge cache)'}${waitedMs ? ` after ${Math.round(waitedMs / 1000)} s` : ''}`);
    else fail(`guest GET ${p}: second answer is not a HIT (cf-cache-status [${shortHeader(st || 'absent')}], cache-control [${shortHeader(r2.h.get('cache-control') || 'absent')}]); the page is not edge-cached. Read x-d1-failures as the operator for the cause`);
  }

  if (kind === 'a') {
    const r = await judged('op', '/_ocversions');
    if (r.status !== 200) notOk('operator GET /_ocversions', r);
    else {
      let d = null;
      try { d = JSON.parse(r.text); } catch { /* fail closed below */ }
      if (!d || d.ok !== true || typeof d.table !== 'boolean' || typeof d.complete !== 'boolean') fail('/_ocversions: the answer did not parse as {ok:true, table, complete} (fail closed)');
      else if (!d.table && d.triggers?.length) fail('/_ocversions: triggers are there and the versions table is not, so every option write fails (MySQL 1146). Fix now: POST /_ocversions?op=install');
      else if (d.table && d.complete) add('PASS', '/_ocversions: the versions table and its triggers are complete');
      else if (d.table && !versionsOn && d.stale?.length && ['ai', 'au', 'ad'].every((k) => d.triggers?.some((n) => String(n).endsWith(`_v_options_${k}`)))) {
        add('WARN', '/_ocversions: old triggers, not used while the flag is off (POST /_ocversions?op=install makes them again)');
      } else if (d.table && !d.inert) fail('/_ocversions: table true, complete false (a missing or old trigger, or no version row): the object cache can keep stale options or do nothing. Fix: POST /_ocversions?op=install');
      else if (!versionsOn) add('PASS', '/_ocversions: no versions table, OBJECT_CACHE_VERSIONS is off (options stay per request)');
      else if (d.inert && versionsRequired) fail('/_ocversions: OBJECT_CACHE_VERSIONS is on and the versions table has no row and no trigger, so it does nothing; this door installs them itself, so the install failed. Run the update again (after a long transaction on wp_options), or finish with POST /_ocversions?op=install');
      else if (d.inert) add('WARN', '/_ocversions: OBJECT_CACHE_VERSIONS is on and the versions table has no row and no trigger, so options stay per request (safe)');
      else if (noTable && versionsRequired) fail('/_ocversions: OBJECT_CACHE_VERSIONS is on and there is no versions table (the Worker answers x-oc-versions: no-table); this door installs the table itself, so a missing table is a failed install, not a safe state. Finish with POST /_ocversions?op=install');
      else if (noTable) add('WARN', '/_ocversions: OBJECT_CACHE_VERSIONS is on and there is no versions table; the Worker answers x-oc-versions: no-table, so options stay per request (safe)');
      else fail('/_ocversions: OBJECT_CACHE_VERSIONS is on and the table is incomplete (table false); the Worker does not answer x-oc-versions: no-table, so every request reads a missing table and no page is edge-cached');
    }
  } else add('SKIP', `/_ocversions: kind ${kind} has no versions table`);

  if (staticFiles) {
    const s = await checkStaticFiles({ origin, samples: staticFiles, fetchImpl, timeoutMs, waitMs, retryMs, log, sleep });
    results.push(...s.results);
  }

  return { ok: !results.some((x) => x.level === 'FAIL'), results };
}

// The body of res, or null when it is longer than max. It holds no more than max and one chunk.
async function boundedBody(res, max) {
  const chunks = [];
  let length = 0;
  for await (const chunk of res.body || []) {
    length += chunk.length;
    if (length > max) return null; // leaving the loop cancels the stream
    chunks.push(chunk);
  }
  return new Blob(chunks).arrayBuffer();
}

// pagefeather#4489: one stylesheet, one script and one image, asked as a visitor. Each must answer 200 with its own content
// type and the bytes that were uploaded. samples: [{ path, type, sha256 }]. A new upload can take a moment to reach the edge,
// so the set is asked again until it passes or waitMs has passed. It sends no token.
// Every failure is asked again: on site update the old Worker can still answer 200, and nothing in that answer says it is old.
// So a wrong SHA-256 or content type passes only if the site later serves the uploaded bytes within the limit.
export async function checkStaticFiles({ origin, samples, fetchImpl = fetch, timeoutMs = 60000, maxBytes = 25 * 1024 * 1024, waitMs = 0, retryMs = 3000, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (typeof origin !== 'string' || !ORIGIN_RE.test(origin)) throw new Error('checkStaticFiles: the origin is a scheme and a host only (https://host[:port])');
  const mime = (t) => String(t || '').split(';')[0].trim().toLowerCase().replace('application/javascript', 'text/javascript');
  const ask = async ({ path, type, sha256 }) => {
    let res, bytes;
    try {
      res = await fetchImpl(`${origin}${path}?pfcheck=${sha256.slice(0, 8)}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'pagefeather-site-check/1' } }); // GET
      bytes = await boundedBody(res, maxBytes);
    } catch { return { level: 'FAIL', text: `static GET ${path}: no answer` }; }
    if (bytes === null) return { level: 'FAIL', text: `static GET ${path}: the answer is larger than a Worker asset can be` };
    if (res.status !== 200) return { level: 'FAIL', text: `static GET ${path}: HTTP ${res.status}, not 200` };
    const got = res.headers.get('content-type');
    if (mime(got) !== mime(type)) return { level: 'FAIL', text: `static GET ${path}: content-type [${shortHeader(got || 'absent')}], not ${mime(type)}` };
    const hex = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
    if (hex !== sha256) return { level: 'FAIL', text: `static GET ${path}: the bytes are not the uploaded file (SHA-256 differs)` };
    return { level: 'PASS', text: `static GET ${path}: 200, ${mime(type)}, SHA-256 matches` };
  };
  // The time limit is counted in pauses, not on a clock, so a test with no-op pauses ends.
  for (let paused = 0; ; paused += Math.max(retryMs, 1)) {
    const results = [];
    for (const s of samples) results.push(await ask(s));
    const ok = results.every((r) => r.level === 'PASS');
    if (ok || paused >= waitMs || (retryMs === 0 && paused >= 1)) return { ok, results };
    log(`site check: a static file is not served yet; asking again in ${Math.round(retryMs / 1000)}s`);
    await sleep(retryMs);
  }
}

export function formatCheck(r) {
  return r.results.map((x) => (x.level === 'NOTE' ? `      ${x.text}` : `${x.level.padEnd(4)}  ${x.text}`)).join('\n') + `\nsite check: ${r.ok ? 'passed' : r.pending ? 'NOT REACHABLE YET (site map still propagating); re-run the check' : r.notChecked ? 'NOT CHECKED (a Worker cannot reach a same-account workers.dev site); run deploy/doctor --check from outside' : 'FAILED'}`;
}

// The reply shape of the two Worker doors (pagefeather#1767): { passed, items: [{ status, detail }] }. status is PASS, WARN, FAIL,
// SKIP or NOTE. It holds the check's own lines and nothing else: never the token, never the origin's replies beyond what
// checkSite already prints (the first-failure SQL is withheld). It never throws and a red check undoes nothing: a refusal to run
// (a token or origin checkSite will not accept) is one FAIL item with checkSite's own fixed text.
export function checkReply(r) {
  // pending (pagefeather#1784): present and true only for "not reachable yet"; passed is false and the check is NOT a FAIL of the site.
  return { passed: r.ok === true, ...(r.pending === true ? { pending: true } : {}), ...(r.notChecked === true ? { notChecked: true } : {}), items: r.results.map((x) => ({ status: x.level, detail: x.text })) };
}

// Run the check for a Worker door. hostname is the site's host (no scheme); kind is the provisioning kind (a or wp).
export async function postInstallCheck({ hostname, token, kind, woo, versionsOn = true, fetchImpl, timeoutMs = 15000, waitMs = 30000, retryMs = 3000, settleMs = 2000, hitWaitMs = 30000, hitStepMs = 3000, noSiteWaitMs = 75000, log = (m) => console.log(m), sleep }) {
  try {
    const r = await checkSite({
      origin: `https://${hostname}`, token, kind: kind === 'a' ? 'a' : 'b-dosql', woo, versionsOn,
      timeoutMs, waitMs, retryMs, settleMs, hitWaitMs, hitStepMs, noSiteWaitMs, log, stopOnSameAccountRefusal: true, withholdFirstFailure: true, ...(fetchImpl ? { fetchImpl } : {}),
      ...(sleep ? { sleep } : {}),
    });
    return checkReply(r);
  } catch (e) {
    return { passed: false, items: [{ status: 'FAIL', detail: `the check did not run: ${san((e && e.message) || e)}` }] };
  }
}

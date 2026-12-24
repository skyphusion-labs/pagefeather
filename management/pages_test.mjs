// The passkey pages without a browser (#3868): the headers on each host entry
// file, the off state, and what the served scripts may not contain.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bunnyHost } from './hosts/bunny.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { SELF_CHECKED, WRITES_ON, WRITES_VAR } from './hosts/guard.mjs';
import { localHandler, localOrigin } from './hosts/local.mjs';
import { escapeHtml, pageHeaders, passkeyPages } from './pages.mjs';
import { passkeyRoutes } from './passkeys.mjs';

const edge = 'https://manage.example', operation = '01234567-89ab-cdef-0123-456789abcdef';
const pagePaths = ['/passkeys/register/t/s', '/changes/t/s/' + operation];
const assetPaths = ['/assets/pages/style.css', '/assets/pages/ui.js', '/assets/pages/register.js',
  '/assets/pages/confirm.js'];
const apiPaths = passkeyRoutes.map(route => route.path.replace('{tenant}', 't').replace('{site}', 's'));

const calls = [];
const flowFor = origin => ({ origin,
  beginRegistration: async input => (calls.push(input), { kind: 'ok', nonce: 'n', options: {} }),
  finishRegistration: async () => ({ kind: 'refused', reason: 'private' }),
  beginDecision: async () => ({ kind: 'refused', reason: 'private' }),
  finishDecision: async () => ({ kind: 'refused', reason: 'private' }),
});

// Each host entry file, with the switch on and with no value for it. The store is
// empty: the pages do not need it, and each passkey route answers 503.
const hosts = {
  'hosts/local.mjs': writes => {
    const origin = 'http://localhost:8787';
    const handle = localHandler({ origin: localOrigin(origin, 8787), auth: {}, writeStore: writes && {} });
    return { origin, handle: request => (request.headers.set('host', new URL(origin).host), handle(request)) };
  },
  'hosts/cloudflare.mjs': writes => ({ origin: edge, handle: request => cloudflareHost().fetch(request,
    { PF_MANAGEMENT_ORIGIN: edge, [WRITES_VAR]: writes, CONTROLLER: { auth: {}, ready: SELF_CHECKED } }) }),
  'hosts/bunny.mjs': writes => ({ origin: edge, handle: bunnyHost({ origin: edge, environmentNames: [], auth: {}, ready: SELF_CHECKED, writes }) }),
};
const post = (origin, path, change = {}) => new Request(origin + path, { method: 'POST', body: '{"link":"x"}',
  headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...change } });

function secured(response, message) {
  const header = name => response.headers.get(name) ?? '';
  assert.match(header('cache-control'), /no-store/, message);
  assert.equal(header('set-cookie'), '', message);
  assert.deepEqual([...response.headers.keys()].filter(name => name.startsWith('access-control-')), [], message);
  assert.equal(header('x-content-type-options'), 'nosniff', message);
}

for (const [name, make] of Object.entries(hosts)) {
  Deno.test('headers: ' + name + ' serves each page and asset with the security headers', async () => {
    const { origin, handle } = make(WRITES_ON);
    for (const path of [...pagePaths, ...assetPaths]) {
      const response = await handle(new Request(origin + path));
      assert.equal(response.status, 200, path);
      secured(response, path);
      for (const [header, expected] of Object.entries(pageHeaders)) {
        // The host gate makes the cache rule stricter.
        if (header !== 'cache-control') assert.equal(response.headers.get(header), expected, path + ' ' + header);
      }
      const policy = response.headers.get('content-security-policy').split('; ');
      for (const rule of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "frame-ancestors 'none'"]) {
        assert.ok(policy.includes(rule), rule);
      }
      assert.ok(!policy.join().includes('unsafe'));
      assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
      assert.match(response.headers.get('content-type'), /^text\/(html|css|javascript); charset=utf-8$/);
    }
    const reply = await handle(post(origin, apiPaths[0]));
    // The link in this request is not a valid one.
    assert.equal(reply.status, 403);
    secured(reply, 'reply');
    // Confirm routes take a same-origin POST only.
    for (const path of apiPaths) {
      for (const [change, status] of [[{ 'sec-fetch-site': 'same-site' }, 403], [{ origin: 'https://evil.example' }, 403]]) {
        const response = await handle(post(origin, path, change));
        assert.equal(response.status, status, path);
        secured(response, path);
      }
      const options = await handle(new Request(origin + path, { method: 'OPTIONS' }));
      assert.equal(options.status, 405);
      secured(options, 'preflight');
    }
    // A request for another host name gets no page.
    const other = await handle(new Request(origin.replace('//', '//evil.') + pagePaths[0]));
    assert.equal(other.status, 421);
  });

  Deno.test('off: ' + name + ' answers 404 for each page, asset and route with no switch', async () => {
    const { origin, handle } = make(undefined);
    assert.equal((await handle(new Request(origin + '/api/v1/health'))).status, 200);
    for (const path of [...pagePaths, ...assetPaths]) {
      assert.equal((await handle(new Request(origin + path))).status, 404, path);
    }
    for (const path of apiPaths) assert.equal((await handle(post(origin, path))).status, 404, path);
  });
}

Deno.test('off: only the shared handler makes the pages, so no host file can turn them on', () => {
  const directory = new URL('./', import.meta.url);
  const users = readdirSync(directory, { recursive: true }).filter(file => /\.(mjs|js|ts)$/.test(file))
    .filter(file => /^import (?:[^;]*?from )?'[./]*\/pages\.mjs';/m.test(readFileSync(new URL(file, directory), 'utf8')));
  assert.deepEqual(users.sort(), ['http.mjs', 'pages_browser_test.mjs', 'pages_test.mjs']);
});

const pages = passkeyPages({ flow: flowFor(edge) });
const get = async path => {
  const response = await pages(new Request(edge + path));
  return response && await response.text();
};

// The host gate sets some of these headers too, so a test of a host cannot see that a page lost one.
Deno.test('pages: the page function itself sets each security header', async () => {
  for (const path of [...pagePaths, ...assetPaths]) {
    const { headers } = await pages(new Request(edge + path));
    for (const [name, value] of [['x-content-type-options', 'nosniff'], ['referrer-policy', 'no-referrer'],
      ['cache-control', 'no-store'], ['x-frame-options', 'DENY'], ['cross-origin-opener-policy', 'same-origin'],
      ['cross-origin-resource-policy', 'same-origin']]) assert.equal(headers.get(name), value, path + ' ' + name);
    assert.match(headers.get('content-security-policy'), /^default-src 'none'; .*frame-ancestors 'none'/, path);
  }
});

Deno.test('pages: a query is not read, a wrong path is not a page and only GET serves one', async () => {
  for (const path of pagePaths) {
    const plain = await get(path);
    assert.equal((await pages(new Request(edge + path))).headers.get('cache-control'), 'no-store', path);
    assert.equal(await get(path + '?return=https://evil.example&site=s2'), plain, path);
    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) {
      assert.equal(await pages(new Request(edge + path, { method })), null, method + ' ' + path);
    }
  }
  for (const path of ['/', '/passkeys/register/t', '/passkeys/register/t/s/x', '/passkeys/register/t/%22x',
    '/changes/t/s/not-an-operation', '/changes/t/s/' + operation + '/x', '/assets/pages/other.js',
    '/api/v1/tenants/t/sites/s/passkeys/login']) {
    assert.equal(await get(path), null, path);
  }
});

Deno.test('pages: the markup escapes text, has no inline script and names the configured host', async () => {
  assert.equal(escapeHtml('<a href="x">\'&'), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
  const hostile = passkeyPages({ flow: flowFor('https://manage.example') });
  for (const path of pagePaths) {
    const body = await (await hostile(new Request(edge + path))).text();
    // A browser reads a tag in any letter case, and an end tag with white space or attributes.
    const scripts = [...body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)];
    assert.equal(scripts.length, 1, path);
    // A script with no end tag is in this count too.
    assert.equal(body.match(/<script/gi).length, 1, path);
    const [[, attributes, inner]] = scripts;
    assert.match(attributes, /^ type="module" src="\/assets\/pages\/(register|confirm)\.js"$/);
    assert.equal(inner, '');
    assert.doesNotMatch(body, /<(style|form)\b|[\s"'\/](style|on[a-z]+)\s*=/i, path);
  }
  assert.match(await get(pagePaths[0]), /<strong id="host">manage\.example<\/strong>/);
});

Deno.test('N25: the served scripts use no storage, no cookie, no HTML sink and no query', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pf-page-scripts-'));
  try {
    for (const path of assetPaths.filter(path => path.endsWith('.js'))) {
      const source = await get(path);
      assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|document\.cookie|\bcaches\b|serviceWorker/, path);
      assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, path);
      assert.doesNotMatch(source, /location\.search|URLSearchParams/, path);
      // A string that does not parse would reach a browser as a dead page.
      const file = join(directory, path.split('/').pop().replace('.js', '.mjs'));
      writeFileSync(file, source);
      const checked = new Deno.Command('node', { args: ['--check', file] }).outputSync();
      assert.ok(checked.success, new TextDecoder().decode(checked.stderr));
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
});

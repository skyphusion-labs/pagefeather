// The two passkey pages of the management origin (#3868): register a passkey,
// and confirm or refuse one stored change. The shared handler serves them, so
// every host serves the same bytes. The rules are in
// docs/engineering/management-authorization.md, section "Passkey pages".
//
// Off by default. http.mjs calls this only when the switch of the host is on, for
// the pages and the passkey routes together (#3926).
import { confirm, register, style, ui } from './pages-assets.mjs';
import { registerPagePath } from './page-paths.mjs';
import { passkeyRoutes, unavailable } from './passkeys.mjs';

// Sent with each page and asset. No cookie and no CORS header is ever added.
export const pageHeaders = Object.freeze({
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; " +
    "trusted-types 'none'",
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
});

const script = 'text/javascript; charset=utf-8';
const assets = new Map([
  ['/assets/pages/style.css', ['text/css; charset=utf-8', style]],
  ['/assets/pages/ui.js', [script, ui]],
  ['/assets/pages/register.js', [script, register]],
  ['/assets/pages/confirm.js', [script, confirm]],
]);

const escapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = value => String(value).replace(/[&<>"']/g, char => escapes[char]);

// The frame of a management page. main is HTML that the caller has escaped.
export function pageDocument({ title, module, data, main }) {
  const attributes = Object.entries(data).map(([name, value]) => ' data-' + name + '="' + escapeHtml(value) + '"');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/assets/pages/style.css">
<script type="module" src="/assets/pages/${escapeHtml(module)}"></script>
</head>
<body>
<main${attributes.join('')}>
<h1>${escapeHtml(title)}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p id="status" role="status"></p>
${main}
</main>
</body>
</html>
`;
}

const apiPath = (tenant, site) => '/api/v1/tenants/' + tenant + '/sites/' + site + '/passkeys/';
const siteFacts = (tenant, site) => `<dt>Tenant</dt><dd class="stored">${escapeHtml(tenant)}</dd>
<dt>Site</dt><dd class="stored">${escapeHtml(site)}</dd>`;

const registerPage = (flow, tenant, site) => pageDocument({
  title: 'Register a passkey', module: 'register.js', data: { api: apiPath(tenant, site) },
  main: `<p class="note">This passkey is tied to the host
<strong id="host">${escapeHtml(new URL(flow.origin).hostname)}</strong>. It works only on this host name.</p>
<dl id="address" hidden>
<dt>WordPress admin address</dt><dd class="stored site" id="site-address"></dd>
</dl>
<dl>
${siteFacts(tenant, site)}
</dl>
<button type="button" class="primary" id="register" hidden>Register a passkey</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1">The passkey waits for the operator</h2>
<p>Read this code to the operator. The passkey works only after the operator accepts it.</p>
<p class="code" id="code"></p>
<p>Register a second passkey with a new link, so one lost device does not lock you out.</p>
</section>`,
});

// The site and every item stand above the buttons.
const confirmPage = (tenant, site, operationId) => pageDocument({
  title: 'Confirm a change', module: 'confirm.js', data: { api: apiPath(tenant, site), operation: operationId },
  main: `<div id="change" hidden>
<h2>Site</h2>
<dl>
<dt>Site address</dt><dd class="stored site" id="site-address"></dd>
${siteFacts(tenant, site)}
</dl>
<h2>Items</h2>
<p id="items"></p>
<p class="note" id="test-note" hidden>This is a test change. It has no package and starts no work.</p>
<h2>Stored request</h2>
<dl id="request"></dl>
<h2>Record</h2>
<dl id="details"></dl>
<p class="note" id="blocked" hidden></p>
</div>
<button type="button" class="primary" id="confirm" hidden disabled>Confirm with passkey</button>
<button type="button" id="refuse" hidden disabled>Refuse this change</button>
<section id="done" hidden>
<h2 id="done-title" tabindex="-1"></h2>
<p id="done-text"></p>
<p><a id="back" rel="noreferrer" hidden>Return to the site</a></p>
</section>`,
});

const name = '([A-Za-z0-9_-]{1,256})';
const uuid = '([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})';
const confirmPath = new RegExp('^/changes/' + name + '/' + name + '/' + uuid + '$');
const apiRoutes = passkeyRoutes.map(route => ({ route,
  pattern: new RegExp('^' + route.path.replace('{tenant}', name).replace('{site}', name) + '$') }));

const respond = (type, body) => new Response(body, { headers: { ...pageHeaders, 'content-type': type } });
const html = body => respond('text/html; charset=utf-8', body);

// flow is passkeyFlow() for the configured origin of the host. The result takes a
// request and resolves to a response, or to null for a path that is not here.
// ready is the check of the store for each passkey request (http.mjs). A page and an asset read no store.
export function passkeyPages({ flow, ready = async () => {} }) {
  return async request => {
    // A query is never read (N24). The pages take no value from it.
    const path = new URL(request.url).pathname;
    for (const { route, pattern } of apiRoutes) {
      const match = pattern.exec(path);
      if (!match) continue;
      try { await ready(); } catch { return unavailable(); }
      return await route.handle(request, { flow, params: { tenant: match[1], site: match[2] } });
    }
    if (request.method !== 'GET') return null;
    const asset = assets.get(path);
    if (asset) return respond(...asset);
    let match = registerPagePath.exec(path);
    if (match) return html(registerPage(flow, match[1], match[2]));
    match = confirmPath.exec(path);
    return match ? html(confirmPage(match[1], match[2], match[3])) : null;
  };
}

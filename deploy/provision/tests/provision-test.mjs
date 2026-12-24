// Offline test of the orchestration (#154 stage 2, hardened #182). Stubs
// fetchImpl, routes by URL + method, and asserts provisionSite drives the right
// ops in the right order for each kind, with the live-proven guards carried end
// to end (the shop Litestream secret is SHA-256(token value) with no newline,
// the shop image is the pushed digest), PLUS the #182 server-side guards: name
// validation, reserved-name refusal, anti-clobber, and idempotency live in the
// core, not only the CLI.
import { createHash } from 'node:crypto';
import { provisionSite } from '../provision.mjs';
import { aBindings, mediaBucketName, ocKvNamespaceName, bDosqlBindings, bDosqlResourceCreateOps, bDosqlSecrets, emailQueueName, emailDlqName } from '../wp-site-config.mjs';

const ACCT = 'fabcb25d9c7eb087110ec474a03e50d2';
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };

// A stub routed by URL + method.
//  - GET a KV value   = the idempotency read; 404 (not provisioned) unless opts.existing.
//  - GET a script path = the anti-clobber check; 404 (absent) unless opts.scriptExists.
//  - GET /tokens       = the mint reuse list; [] unless opts.existingToken.
//  - POST /tokens      = create, returns {id,value}.
function recorder(opts = {}) {
  const calls = [];
  let ocv = opts.ocvComplete === true; // #734: the versions table's state on the stub site
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    if (/\/_ocversions\?op=status$/.test(url)) { const b = { ok: true, table: ocv, triggers: [], complete: ocv }; return { ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) }; }
    if (init.method === 'POST' && /\/_ocversions\?op=install$/.test(url)) { ocv = !opts.ocvNoTriggers; const b = ocv ? { ok: true, versioned: true, status: { complete: true } } : { ok: true, versioned: false, reason: 'no triggers' }; return { ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) }; }
    if (init.method === 'POST' && url.endsWith('/_install')) return { ok: true, status: 200, json: async () => ({ out: opts.installOut || '{"installed":true,"user_id":1}', ms: 5 }) };
    if (init.method === 'POST' && /\/storage\/kv\/namespaces$/.test(url)) return { ok: true, status: 200, text: async () => '{"success":true,"result":{"id":"OCKVID","title":"oc"}}' };
    if (init.method === 'POST' && /\/queues$/.test(url)) return { ok: true, status: 200, text: async () => '{"success":true,"result":{"queue_id":"EMAILQID","queue_name":"q"}}' };
    if (init.method === 'GET' && /\/storage\/kv\/namespaces\/[^/]+\/values\//.test(url)) {
      if (opts.existing) return { ok: true, status: 200, text: async () => JSON.stringify(opts.existing) };
      return { ok: false, status: 404, text: async () => '{"success":false,"errors":[{"code":10009,"message":"key not found"}]}' };
    }
    if (init.method === 'GET' && /\/scripts\/[^/]+$/.test(url)) {
      if (opts.scriptExists) return { ok: true, status: 200, text: async () => '{"success":true,"result":{"id":"existing"}}' };
      return { ok: false, status: 404, text: async () => '{"success":false,"errors":[{"code":10090}]}' };
    }
    // #650, #296: OBJECT_CACHE_VERSIONS is on by default for approach A, so provisionSite reads the Hyperdrive config.
    // This is the config deploy/onboard makes: caching disabled. hyperdrive-gate-test.mjs covers the caching refusal.
    if (init.method === 'GET' && /\/hyperdrive\/configs\/[^/]+$/.test(url)) return { ok: true, status: 200, text: async () => '{"success":true,"result":{"id":"HDID","caching":{"disabled":true}}}' };
    if (init.method === 'GET' && url.endsWith('/tokens')) {
      const body = opts.existingToken ? '{"success":true,"result":[{"id":"OLDID","name":"c1-store-litestream"}]}' : '{"success":true,"result":[]}';
      return { ok: true, status: 200, text: async () => body };
    }
    let body = '{"success":true,"result":{}}';
    if (init.method === 'POST' && url.endsWith('/tokens')) body = '{"success":true,"result":{"id":"TKID","value":"TKVAL"}}';
    else if (url.endsWith('/tokens/OLDID/value')) body = '{"success":true,"result":{"value":"ROLLED"}}';
    else if (url.endsWith('/deployments')) body = '{"success":true,"result":{"deployments":[{"created_on":"2026-11-20T19:56:59Z","versions":[{"version_id":"VID","percentage":100}]}]}}'; // #1063
    else if (url.endsWith('/versions/VID')) body = '{"success":true,"result":{"id":"VID","resources":{"bindings":[{"type":"durable_object_namespace","class_name":"Store","name":"STORE","namespace_id":"NSID"}]}}}';
    else if (url.endsWith('/containers/applications')) body = '{"success":true,"result":[]}';
    return { ok: true, status: 200, text: async () => body };
  };
  return { fetchImpl, calls };
}
const metaOf = async (call) => JSON.parse(await call.body.get('metadata').text());
// Ops that MUTATE the account are everything but the read pre-checks (all GET).
const mutating = (calls) => calls.filter((c) => c.method !== 'GET');

// wp: bucket, deploy namespace script with secret_text bindings, registry entry.
{
  const rec = recorder();
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'blog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'wp-blog.sub.workers.dev',
    compatibilityDate: '2026-07-01', mainModule: 'index.js',
    modules: [{ name: 'index.js', content: 'export default {}' }],
    resourceBindings: [{ type: 'durable_object_namespace', name: 'PHP', class_name: 'PhpRuntime' }],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 's2' },
    buckets: { media: 'wp-wfp-blog-media' },
  });
  const u = mutating(rec.calls).map((c) => `${c.method} ${c.url.split('/client/v4')[1]}`);
  ok('wp: bucket then namespace script then KV entry, in order',
    u[0].startsWith('POST /accounts/') && u[0].endsWith('/r2/buckets') &&
    /PUT .*\/workers\/dispatch\/namespaces\/wp-wfp\/scripts\/site-blog$/.test(u[1]) &&
    /PUT .*\/storage\/kv\/namespaces\/KV\/values\/wp-blog/.test(u[2]));
  const deploy = rec.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-blog$/.test(c.url));
  const meta = await metaOf(deploy);
  const secretNames = meta.bindings.filter((b) => b.type === 'secret_text').map((b) => b.name).sort();
  ok('wp: secrets are secret_text bindings in the deploy (atomic)', secretNames.join(',') === 'SPIKE_TOKEN,WP_SALT');
  ok('wp: resource binding carried too', meta.bindings.some((b) => b.type === 'durable_object_namespace' && b.name === 'PHP'));
  ok('wp: migration declares the SQLite DO class (fixes live 10061)', meta.migrations && meta.migrations.new_sqlite_classes.includes('PhpRuntime'));
  ok('#1778 wp: the deploy carries the Workers Cache config (cache_options, Pages cached)', meta.cache_options && meta.cache_options.enabled === true && meta.exports && meta.exports.Pages && meta.exports.Pages.cache.enabled === true && meta.exports.default.cache.enabled === false);
  ok('wp: registry entry kind wp', r.entry.kind === 'wp' && r.script === 'site-blog');
  ok('wp: an idempotency read happened before any create', rec.calls[0].method === 'GET' && /\/values\/wp-blog/.test(rec.calls[0].url));
  ok('wp: an anti-clobber script check happened before any create', rec.calls.some((c) => c.method === 'GET' && /\/scripts\/site-blog$/.test(c.url)));
}

// Retry a failed kind wp add over the same SQLite migration tag.
{
  const existing = { script: 'site-blog', kind: 'wp', provisioning: {
    runId: 'failed-run', startedAt: '2026-01-01T00:00:00Z', failedAt: '2026-01-01T00:01:00Z',
  } };
  const rec = recorder({ existing, scriptExists: true });
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'blog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'wp-blog.sub.workers.dev',
    mainModule: 'index.js', modules: [{ name: 'index.js', content: 'export default {}' }],
    sqliteClasses: ['PhpRuntime'], secrets: { SPIKE_TOKEN: 'fixture-new-token' },
    buckets: { media: 'wp-wfp-blog-media' },
  });
  const uploads = rec.calls.filter((c) => c.method === 'PUT' && /\/scripts\/site-blog$/.test(c.url));
  const meta = uploads.length === 1 ? await metaOf(uploads[0]) : {};
  ok('1925: kind wp takeover uploads once with the existing v1 migration tag and class',
    meta.migrations?.new_tag === 'v1' && meta.migrations?.new_sqlite_classes?.join(',') === 'PhpRuntime');
  ok('1925: kind wp takeover completes instead of returning the half-made entry',
    !r.existing && r.entry.provisioning === undefined && r.script === 'site-blog');
}

// wp with a SaaS zone: the core also places the proxied routing record.
{
  const rec = recorder();
  await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'shopfront', namespace: 'wp-wfp', kvId: 'KV',
    hostname: 'shopfront.skyphusionwp.dev', saasZoneId: 'ZONE',
    compatibilityDate: '2026-07-01', mainModule: 'index.js',
    modules: [{ name: 'index.js', content: 'export default {}' }],
    sqliteClasses: ['PhpRuntime'],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 's2' }, buckets: { media: 'wp-wfp-shopfront-media' },
  });
  const u = rec.calls.map((c) => `${c.method} ${c.url.split('/client/v4')[1]}`);
  ok('wp+saas: a proxied routing record is placed on the SaaS zone',
    u.some((c) => /POST \/zones\/ZONE\/dns_records$/.test(c)));
}

// #182: server-side name validation. A bad name is rejected in the CORE.
{
  const bad = { kind: 'wp', name: 'Bad_Name', namespace: 'wp-wfp', kvId: 'KV', hostname: 'x.sub.workers.dev',
    compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }], secrets: { SPIKE_TOKEN: 'spike-token-value' }, buckets: { media: 'm' } };
  let threw = false;
  try { await provisionSite({ acct: ACCT, token: 'T', fetchImpl: recorder().fetchImpl }, bad); } catch (e) { threw = /invalid site name/.test(e.message); }
  ok('wp: provisionSite rejects a bad name server-side (not only the CLI)', threw);
  const recOk = recorder();
  await provisionSite({ acct: ACCT, token: 'T', fetchImpl: recOk.fetchImpl }, { ...bad, name: 'good-name', hostname: 'good.sub.workers.dev' });
  ok('wp: the same path ACCEPTS a valid name (the check can pass, not always-throw)', recOk.calls.some((c) => c.method === 'POST' && c.url.endsWith('/r2/buckets')));
}

// #182 grok residual 2: a RESERVED name is refused server-side.
{
  let threw = false;
  try {
    await provisionSite({ acct: ACCT, token: 'T', fetchImpl: recorder().fetchImpl }, {
      kind: 'wp', name: 'www', namespace: 'wp-wfp', kvId: 'KV', hostname: 'www.skyphusionwp.dev',
      compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }], secrets: {}, buckets: { media: 'm' },
    });
  } catch (e) { threw = /reserved site name/.test(e.message); }
  ok('wp: provisionSite refuses a reserved name (www) server-side', threw);
}

// #182 grok residual 2: anti-clobber. A script that already exists for a hostname
// NOT in the registry is refused (never overwritten).
{
  const rec = recorder({ scriptExists: true });
  let threw = false;
  try {
    await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
      kind: 'wp', name: 'blog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'brand-new.sub.workers.dev',
      compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }], secrets: {}, buckets: { media: 'm' },
    });
  } catch (e) { threw = /refusing to clobber/.test(e.message); }
  ok('wp: refuses to clobber an existing script not in the registry', threw);
  ok('anti-clobber: nothing was created (no bucket/deploy/KV write)', mutating(rec.calls).length === 0);
}

// #182: idempotency. A hostname already in the registry returns the existing
// site with NO second create, deploy or overwrite.
{
  const rec = recorder({ existing: { script: 'site-blog', kind: 'wp', outbound: true } });
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'blog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'wp-blog.sub.workers.dev',
    compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }],
    secrets: { WP_SALT: 's1' }, buckets: { media: 'wp-wfp-blog-media' },
  });
  ok('idempotent: an existing site is returned, flagged existing', r.existing === true && r.script === 'site-blog' && r.entry.kind === 'wp');
  ok('idempotent: NO mutating call happened (no second create/deploy/overwrite)', mutating(rec.calls).length === 0);
}


// #215: provisionWp installs WordPress and surfaces the admin credential ONCE.
{
  const rec = recorder();
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'readyblog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'readyblog.skyphusionwp.dev', saasZoneId: 'ZONE',
    compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk' }, buckets: { media: 'wp-wfp-readyblog-media' },
  });
  ok('install: /_install was POSTed against the site after routing', rec.calls.some((c) => c.method === 'POST' && /\/_install$/.test(c.url)));
  ok('install: provisionWp returns an admin credential (url + user admin + >=12 char password)',
    r.admin && r.admin.url === 'https://readyblog.skyphusionwp.dev/wp-admin/' && r.admin.user === 'admin' && typeof r.admin.password === 'string' && r.admin.password.length >= 12);
  ok('install: the registry entry records installed + adminUrl, NOT the password',
    r.entry.installed === true && r.entry.adminUrl === 'https://readyblog.skyphusionwp.dev/wp-admin/' && r.entry.adminPassword === undefined);
}

// #1566: /_install answers "already" (the site was installed before, e.g. a re-provision with no registry entry):
// this run's password was never set, so it is NOT shown, and the result says so.
{
  const rec = recorder({ installOut: '{"installed":"already"}' });
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'readyblog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'readyblog.skyphusionwp.dev', saasZoneId: 'ZONE',
    compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk' }, buckets: { media: 'wp-wfp-readyblog-media' },
  });
  ok('#1566 already: NO admin password is shown', r.admin && r.admin.password === undefined && r.admin.user === 'admin');
  ok('#1566 already: reported as already installed, password unchanged', r.alreadyInstalled === true && r.installNote === 'already installed, password unchanged');
}

// pagefeather#4031, #4032: a password that may or may not work comes back under its own name, with the words that say so.
{
  const clockOf = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };
  const go = async (answers) => {
    const rec = recorder(); const inner = rec.fetchImpl; let n = 0;
    const fetchImpl = async (url, init) => {
      if (init.method === 'POST' && url.endsWith('/_install')) {
        const a = answers[Math.min(n, answers.length - 1)]; n++;
        if (a === 'lost') throw new Error('lost');
        return { ok: true, status: 200, json: async () => ({ out: a }) };
      }
      return inner(url, init);
    };
    return provisionSite({ acct: ACCT, token: 'T', fetchImpl }, {
      kind: 'wp', name: 'readyblog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'readyblog.skyphusionwp.dev', saasZoneId: 'ZONE',
      compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }], initialPassword: 'fixture-password-1',
      secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk' }, buckets: { media: 'wp-wfp-readyblog-media' },
      installIntervalMs: 1000, installBudgetMs: 3000, installClock: clockOf(),
    });
  };
  const a = await go(['lost', '{"installed":"already"}']);
  ok('4031: uncertain: the password is returned as unconfirmed, never as good', a.admin.password === undefined && a.admin.unconfirmedPassword === 'fixture-password-1');
  ok('4031: uncertain: the note names a step', /Try to sign in/.test(a.installNote) && !/unchanged/.test(a.installNote));
  const b = await go(['lost']);
  ok('4031: every answer lost: not installed, the password is kept as unconfirmed', b.installed === false && b.admin.password === undefined && b.admin.unconfirmedPassword === 'fixture-password-1' && /Try to sign in/.test(b.installNote));
  const c = await go(['{"installed":true,"password_set":false}']);
  // pagefeather#4516: a 200 reply that says installed: false is an answer, so nothing suggests a sign-in. A lost reply does.
  // wp_install may have run, so the password is still returned, with words that say only that.
  const failure = JSON.stringify({ installed: false, new_install: true, error: 'WordPress core tables are incomplete or could not be read.' });
  const repeat = JSON.stringify({ installed: false, new_install: false, error: 'WordPress core tables are incomplete or could not be read. Do not delete a database that has data.' });
  const unread = JSON.stringify({ installed: false, new_install: false, error: 'WordPress core tables are incomplete or could not be read. The table check failed: check the database connection, then deploy again.' });
  const kept = (r) => r.installed === false && r.admin.password === undefined && r.admin.unconfirmedPassword === 'fixture-password-1'
    && r.passwordMayBeStored === true && /may already be set on the site\. Keep it\./.test(r.installNote) && !/sign in|Lost your password/i.test(r.installNote);
  const d = await go([failure, repeat]);
  ok('4516: tables missing after wp_install: the password is kept, and no sign-in is suggested', kept(d) && /core tables are incomplete/.test(d.installNote));
  ok('4516: tables that could not be read: the password is kept', kept(await go([unread])));
  for (const why of ['admin password missing or shorter than 12', 'site title missing']) {
    const r = await go([JSON.stringify({ installed: false, error: why })]);
    ok(`4516: refused before wp_install (${why}): no password of either kind`, r.installed === false && r.admin.password === undefined && r.admin.unconfirmedPassword === undefined
      && r.passwordMayBeStored === undefined && !/password may|Try to sign in/.test(r.installNote));
  }
  const e = await go(['lost', failure]);
  ok('4516: a lost reply before the failure keeps the note', /Try to sign in/.test(e.installNote) && e.admin.unconfirmedPassword === 'fixture-password-1');
  const g = await go(['{"installed":false,"error":"cut off']);
  ok('4516: a cut off reply keeps the note', /Try to sign in/.test(g.installNote) && g.admin.unconfirmedPassword === 'fixture-password-1');
  const h = await go([failure, '{"installed":"already"}']);
  ok('4516: already after a failed answer still keeps the password', h.installed === true && h.admin.unconfirmedPassword === 'fixture-password-1' && !/unchanged/.test(h.installNote));
  ok('4032: password_set false: no password of either kind, password unchanged', c.admin.password === undefined && c.admin.unconfirmedPassword === undefined && c.installNote === 'already installed, password unchanged');
}

// #215: idempotent re-provision of an INSTALLED site returns existing, no re-install.
{
  const rec = recorder({ existing: { script: 'site-readyblog', kind: 'wp', installed: true, adminUrl: 'https://readyblog.skyphusionwp.dev/wp-admin/', adminUser: 'admin' } });
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'readyblog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'readyblog.skyphusionwp.dev',
    compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }], secrets: { SPIKE_TOKEN: 'spk' }, buckets: { media: 'm' },
  });
  ok('install idempotent: an installed site returns existing with NO /_install call',
    r.existing === true && !rec.calls.some((c) => /\/_install$/.test(c.url)));
  ok('install idempotent: the admin url + user are surfaced, never a stored password',
    r.admin && r.admin.url === 'https://readyblog.skyphusionwp.dev/wp-admin/' && r.admin.user === 'admin' && r.admin.password === undefined);
}


// #215: provisionWp installs via the DISPATCH BINDING when ctx.dispatcher is set
// (the worker path), routing to site-<name> with no public HTTP (no 530 race).
{
  const rec = recorder();
  let routed = null;
  const dispatcher = { get: (name) => { routed = name; return { fetch: async () => ({ ok: true, status: 200, json: async () => ({ out: '{"installed":true,"user_id":3}' }) }) }; } };
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl, dispatcher }, {
    kind: 'wp', name: 'dblog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'dblog.skyphusionwp.dev',
    compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }], secrets: { SPIKE_TOKEN: 'spk' }, buckets: { media: 'm' },
  });
  ok('install via dispatch: routed to the namespace script site-dblog', routed === 'site-dblog');
  ok('install via dispatch: NO public /_install HTTP call was made', !rec.calls.some((c) => /\/_install$/.test(c.url)));
  ok('install via dispatch: installed + admin credential returned', r.installed === true && r.admin && typeof r.admin.password === 'string');
}

// #215: install is BEST-EFFORT. If the install fails, the provision still succeeds
// with installed:false + a note (a deployed-but-uninstalled site beats a hard fail).
{
  const rec = recorder();
  const dispatcher = { get: () => ({ fetch: async () => { throw new Error('dispatch 530'); } }) };
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl, dispatcher }, {
    kind: 'wp', name: 'beblog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'beblog.skyphusionwp.dev',
    compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }], secrets: { SPIKE_TOKEN: 'spk' }, buckets: { media: 'm' },
    installRetries: 1,
  });
  ok('install best-effort: a failed install does NOT fail the provision (installed:false)', r.installed === false && r.entry.installed === false);
  ok('install best-effort: a note is surfaced and NO password (install did not run)', typeof r.installNote === 'string' && r.admin && r.admin.password === undefined);
  ok('install best-effort: the site is still deployed + registered', rec.calls.some((c) => c.method === 'PUT' && /\/scripts\/site-beblog$/.test(c.url)) && rec.calls.some((c) => /\/values\/beblog/.test(c.url)));
}

// #241: approach A (kind 'a'). PHP-WASM in the WORKER + external MySQL via a
// Hyperdrive binding. The core drives the SAME idempotent sequence as wp, but it
// CREATES the per-site OC_KV namespace and injects its id, and declares NO SQLite
// migration (approach A has no Durable Object). Uses the REAL aBindings builder,
// so this also guards that the shared source emits the approach-A binding set.
{
  const rec = recorder();
  const name = 'alean';
  const mediaBucket = mediaBucketName(name);
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'a', name, namespace: 'wp-wfp', kvId: 'KV', hostname: 'alean.skyphusionwp.dev', saasZoneId: 'ZONE', placement: { mode: 'targeted', region: 'azure:westus2' },
    compatibilityDate: '2026-07-01', mainModule: 'index-a-lean.js',
    modules: [{ name: 'index-a-lean.js', content: 'export default {}' }],
    resourceBindings: aBindings({ mediaBucket, hyperdriveId: 'HDID', siteOrigin: 'https://alean.skyphusionwp.dev', hyperdriveSqlMode: 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION' }),
    sqliteClasses: [],
    kvNamespaces: [{ title: ocKvNamespaceName(name), binding: 'OC_KV' }],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk' }, buckets: { media: mediaBucket },
  });
  const u = mutating(rec.calls).map((c) => `${c.method} ${c.url.split('/client/v4')[1]}`);
  ok('a: bucket, then OC_KV namespace create, then the namespace script, in order',
    u[0].endsWith('/r2/buckets') &&
    /POST .*\/storage\/kv\/namespaces$/.test(u[1]) &&
    /PUT .*\/workers\/dispatch\/namespaces\/wp-wfp\/scripts\/site-alean$/.test(u[2]));
  const deploy = rec.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-alean$/.test(c.url));
  const meta = await metaOf(deploy);
  const byType = (t) => meta.bindings.filter((b) => b.type === t);
  const varOf = (n) => byType('plain_text').find((b) => b.name === n);
  ok('a: NO SQLite migration (PHP runs in the Worker, not a DO)', !('migrations' in meta));
  ok('#1778 a: the upload carries the Workers Cache config (cache_options, Pages cached, default not)', meta.cache_options && meta.cache_options.enabled === true && meta.exports && meta.exports.Pages && meta.exports.Pages.cache.enabled === true && meta.exports.default.cache.enabled === false);
  ok('#1063 a: the upload carries the placement', JSON.stringify(meta.placement) === JSON.stringify({ mode: 'targeted', region: 'azure:westus2' }));
  ok('a: binds HYPERDRIVE to the given config id', byType('hyperdrive').some((b) => b.name === 'HYPERDRIVE' && b.id === 'HDID'));
  ok('a: binds OC_KV with the CREATED namespace id injected', byType('kv_namespace').some((b) => b.name === 'OC_KV' && b.namespace_id === 'OCKVID'));
  ok('a: binds the site MEDIA bucket + IMAGES + EMAIL',
    byType('r2_bucket').some((b) => b.name === 'MEDIA' && b.bucket_name === mediaBucket) &&
    byType('images').some((b) => b.name === 'IMAGES') && byType('send_email').some((b) => b.name === 'EMAIL'));
  ok('a: NO PHP_RUNTIME durable object (approach A has no DO)', !byType('durable_object_namespace').length);
  ok('a: PHP_ENV carries the WP table prefix', /"WP_TABLE_PREFIX":"wp_"/.test(varOf('PHP_ENV').text) && /"USE_ZEND_ALLOC":"0"/.test(varOf('PHP_ENV').text));
  ok('a: the approach-A object cache + lazy-node vars are set',
    varOf('OBJECT_CACHE').text === 'on' && varOf('OBJECT_CACHE_L2').text === 'off' && varOf('LAZY_NODES').text === 'on'); // #1078: L2 off on A
  ok('a: HYPERDRIVE_SQL_MODE is carried for a strict backend', varOf('HYPERDRIVE_SQL_MODE').text === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION');
  ok('a: SITE_ORIGIN is set (WP_HOME correctness)', varOf('SITE_ORIGIN').text === 'https://alean.skyphusionwp.dev');
  ok('a: secrets are secret_text bindings in the deploy (atomic)',
    meta.bindings.filter((b) => b.type === 'secret_text').map((b) => b.name).sort().join(',') === 'SPIKE_TOKEN,WP_SALT');
  ok('a: registry entry kind a, script site-alean, installed', r.entry.kind === 'a' && r.script === 'site-alean' && r.installed === true);
  ok('#1480 a: the registry entry records placementRegion', r.entry.placementRegion === 'azure:westus2');
  ok('a: a proxied routing record is placed and /_install ran after routing',
    rec.calls.some((c) => c.method === 'POST' && /\/zones\/ZONE\/dns_records$/.test(c.url)) &&
    rec.calls.some((c) => c.method === 'POST' && /\/_install$/.test(c.url)));
}

// #1063 (the lead's guard): an approach A upload with NO placement field is refused before anything is made, so
// a future update path (#782) cannot silently un-place a store. placement: null places none, on purpose.
{
  const base = (over) => ({
    kind: 'a', name: 'aguard', namespace: 'wp-wfp', kvId: 'KV', hostname: 'aguard.skyphusionwp.dev',
    compatibilityDate: '2026-07-01', mainModule: 'index-a-lean.js', modules: [{ name: 'index-a-lean.js', content: 'export default {}' }],
    resourceBindings: aBindings({ mediaBucket: mediaBucketName('aguard'), hyperdriveId: 'HDID', siteOrigin: 'https://aguard.skyphusionwp.dev' }),
    sqliteClasses: [], kvNamespaces: [{ title: ocKvNamespaceName('aguard'), binding: 'OC_KV' }],
    secrets: { WP_SALT: 's', SPIKE_TOKEN: 't' }, buckets: { media: mediaBucketName('aguard') }, ...over,
  });
  const rec = recorder();
  let msg = '';
  try { await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, base({})); } catch (e) { msg = e.message; }
  ok('#1063 a: an upload with no placement field is refused, naming it', /needs placement/.test(msg) && /placement: null/.test(msg));
  ok('#1063 a:   and nothing was made', !mutating(rec.calls).length);
  const rec2 = recorder();
  await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec2.fetchImpl }, base({ placement: null }));
  const up = rec2.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-aguard$/.test(c.url));
  ok('#1063 a: placement: null uploads with no placement (on purpose)', up && (await metaOf(up)).placement === undefined);
}

// #241: approach A OMITS HYPERDRIVE_SQL_MODE for a non-strict backend (the common
// case, e.g. Azure MySQL): the var is absent unless the caller sets it.
{
  const rec = recorder();
  await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'a', name: 'anostrict', placement: null, namespace: 'wp-wfp', kvId: 'KV', hostname: 'anostrict.skyphusionwp.dev',
    compatibilityDate: '2026-07-01', mainModule: 'index-a-lean.js',
    modules: [{ name: 'index-a-lean.js', content: 'export default {}' }],
    resourceBindings: aBindings({ mediaBucket: mediaBucketName('anostrict'), hyperdriveId: 'HDID', siteOrigin: 'https://anostrict.skyphusionwp.dev' }),
    sqliteClasses: [],
    kvNamespaces: [{ title: ocKvNamespaceName('anostrict'), binding: 'OC_KV' }],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk' }, buckets: { media: mediaBucketName('anostrict') },
  });
  const deploy = rec.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-anostrict$/.test(c.url));
  const meta = await metaOf(deploy);
  ok('a: HYPERDRIVE_SQL_MODE is absent when the backend is not strict',
    !meta.bindings.some((b) => b.type === 'plain_text' && b.name === 'HYPERDRIVE_SQL_MODE'));
}

// Descriptor resourceCreateOp loop (#201 Phase 1): a wp site whose cfg carries a
// resourceCreateOps entry runs the op BEFORE deploy and lets it inject a created
// id into its own binding, exactly as the OC_KV namespace injection does. This is
// the seam the L2 KV (#218) and Queue (#190) waves bind through.
{
  const rec = recorder();
  let ran = null;
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'qblog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'qblog.skyphusionwp.dev',
    compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }],
    resourceBindings: [{ type: 'queue', name: 'EMAIL_QUEUE' }],
    resourceCreateOps: [{ name: 'email-queue', op: async (ctx, { cfg, bindings }) => {
      ran = { acct: ctx.acct, name: cfg.name };
      bindings.find((x) => x.name === 'EMAIL_QUEUE').queue_name = 'b2-email';
      return { queue: 'b2-email', created: true };
    } }],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk' }, buckets: { media: 'wp-wfp-qblog-media' },
  });
  ok('resourceCreateOp runs with ctx + cfg before deploy', ran && ran.acct === ACCT && ran.name === 'qblog');
  const deploy = rec.calls.find((c) => c.method === 'PUT' && /\/dispatch\/namespaces\/wp-wfp\/scripts\/site-qblog$/.test(c.url));
  const meta = await metaOf(deploy);
  ok('the op injected the created id into its binding before the deploy',
    meta.bindings.some((bd) => bd.name === 'EMAIL_QUEUE' && bd.queue_name === 'b2-email'));
  ok('the op step is recorded under its descriptor name',
    r.steps.some((st) => st.resource === 'email-queue' && st.queue === 'b2-email' && st.created === true));
}

// #201 Phase 1 wave 2: the REAL object-cache-L2 + async-email-queue
// descriptors, end to end through provisionSite with the actual reducer output. A
// wp site with both now CREATES a per-site OC_KV namespace (id injected into the
// OC_KV binding) and a per-site durable-email queue PLUS its dead-letter queue
// (queue_name injected into the EMAIL_QUEUE producer binding), all BEFORE the
// script deploys. This guards the per-site (not shared) decision end to end.
{
  const rec = recorder();
  const name = 'wave2';
  const mediaBucket = mediaBucketName(name);
  // object-cache-l2 (pagefeather#2648) and async-email-queue are OPT-IN, so enable both to
  // exercise BOTH per-site resource ops (the KV create and the queue + dlq create).
  const opts = { mediaBucket, siteOrigin: `https://${name}.skyphusionwp.dev`, location: 'enam', enable: ['object-cache-l2', 'async-email-queue'] };
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name, namespace: 'wp-wfp', kvId: 'KV', hostname: `${name}.skyphusionwp.dev`,
    compatibilityDate: '2026-07-01', mainModule: 'index.js',
    modules: [{ name: 'index.js', content: 'export default {}' }],
    resourceBindings: bDosqlBindings(opts),
    resourceCreateOps: bDosqlResourceCreateOps(opts),
    sqliteClasses: ['PhpRuntime'],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk', ...bDosqlSecrets(opts) },
    buckets: { media: mediaBucket },
  });
  const deploy = rec.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-wave2$/.test(c.url));
  const meta = await metaOf(deploy);
  const byType = (t) => meta.bindings.filter((bd) => bd.type === t);
  const varOf = (n) => byType('plain_text').find((bd) => bd.name === n);
  ok('wave2: OBJECT_CACHE_L2=on and ASYNC_EMAIL_QUEUE=on are vars in the deploy',
    varOf('OBJECT_CACHE_L2') && varOf('OBJECT_CACHE_L2').text === 'on' &&
    varOf('ASYNC_EMAIL_QUEUE') && varOf('ASYNC_EMAIL_QUEUE').text === 'on');
  ok('wave2: OC_KV binds the CREATED per-site namespace id (injected, not a shared store)',
    byType('kv_namespace').some((bd) => bd.name === 'OC_KV' && bd.namespace_id === 'OCKVID'));
  ok('wave2: EMAIL_QUEUE binds the per-site queue_name (injected)',
    byType('queue').some((bd) => bd.name === 'EMAIL_QUEUE' && bd.queue_name === emailQueueName(name)));
  const u = mutating(rec.calls).map((c) => `${c.method} ${c.url.split('/client/v4')[1]}`);
  ok('wave2: the per-site KV namespace is created before deploy',
    u.some((c) => /POST .*\/storage\/kv\/namespaces$/.test(c)));
  ok('wave2: BOTH the email queue and its dead-letter queue are created',
    rec.calls.filter((c) => c.method === 'POST' && /\/queues$/.test(c.url)).length === 2);
  ok('wave2: the created names carry the reserved wp-wfp- prefix (no tenant collision)',
    emailQueueName(name) === 'wp-wfp-wave2-email' && emailDlqName(name) === 'wp-wfp-wave2-email-dlq');
  ok('wave2: both resource-op steps are recorded under their descriptor names',
    r.steps.some((st) => st.resource === 'object-cache-l2' && st.id === 'OCKVID') &&
    r.steps.some((st) => st.resource === 'async-email-queue' && st.queue === emailQueueName(name)));
}

// A namespace left under this site's title (an earlier attempt, or a removed site of
// the same name) is DELETED and created again EMPTY, never bound as found: a reused
// name must not read the old site's cached values.
{
  const rec = recorder();
  const name = 'aleftover';
  const title = ocKvNamespaceName(name);
  let alive = true, posts = 0;
  const fetchImpl = async (url, init) => {
    if (init.method === 'POST' && /\/storage\/kv\/namespaces$/.test(url)) {
      rec.calls.push({ url, method: init.method, body: init.body });
      posts++;
      if (alive) return { ok: false, status: 400, text: async () => '{"success":false,"errors":[{"code":10014,"message":"exists"}]}' };
      return { ok: true, status: 200, text: async () => '{"success":true,"result":{"id":"NEWKV","title":"oc"}}' };
    }
    if (init.method === 'GET' && /\/storage\/kv\/namespaces\?/.test(url)) {
      rec.calls.push({ url, method: init.method });
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: alive ? [{ id: 'OLDKV', title }] : [] }) };
    }
    if (init.method === 'DELETE' && /\/storage\/kv\/namespaces\/OLDKV$/.test(url)) {
      rec.calls.push({ url, method: init.method });
      alive = false;
      return { ok: true, status: 200, text: async () => '{"success":true,"result":null}' };
    }
    return rec.fetchImpl(url, init);
  };
  const mediaBucket = mediaBucketName(name);
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl }, {
    kind: 'a', name, namespace: 'wp-wfp', kvId: 'KV', hostname: 'aleftover.skyphusionwp.dev', placement: null,
    compatibilityDate: '2026-07-01', mainModule: 'index-a-lean.js',
    modules: [{ name: 'index-a-lean.js', content: 'export default {}' }],
    resourceBindings: aBindings({ mediaBucket, hyperdriveId: 'HDID', siteOrigin: 'https://aleftover.skyphusionwp.dev', hyperdriveSqlMode: '' }),
    sqliteClasses: [], kvNamespaces: [{ title, binding: 'OC_KV' }],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk' }, buckets: { media: mediaBucket },
  });
  ok('leftover KV: the old namespace is DELETED', rec.calls.some((c) => c.method === 'DELETE' && /\/storage\/kv\/namespaces\/OLDKV$/.test(c.url)));
  ok('leftover KV: a new namespace is created after the delete', posts === 2 && !alive);
  const deploy = rec.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-aleftover$/.test(c.url));
  const meta = await metaOf(deploy);
  ok('leftover KV: OC_KV binds the NEW id, never the leftover one',
    meta.bindings.some((b) => b.type === 'kv_namespace' && b.name === 'OC_KV' && b.namespace_id === 'NEWKV') &&
    !meta.bindings.some((b) => b.namespace_id === 'OLDKV'));
  ok('leftover KV: the step records the replacement', r.steps.some((st) => st.kvNamespace === title && st.replaced === true));
}

// #734: a site that renders OBJECT_CACHE_VERSIONS=on gets its versions table at provision time, after the install,
// checked by a status read before and after. A complete table is never re-installed. The flag off makes no call.
async function provisionAOcv(opts, objectCacheVersions) {
  const rec = recorder(opts);
  const name = 'aocv';
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'a', name, namespace: 'wp-wfp', kvId: 'KV', hostname: 'aocv.skyphusionwp.dev', placement: null,
    compatibilityDate: '2026-07-01', mainModule: 'index-a-lean.js', modules: [{ name: 'index-a-lean.js', content: 'export default {}' }],
    resourceBindings: aBindings({ mediaBucket: mediaBucketName(name), hyperdriveId: 'HDID', siteOrigin: 'https://aocv.skyphusionwp.dev', ...(objectCacheVersions === undefined ? {} : { objectCacheVersions }) }),
    sqliteClasses: [], kvNamespaces: [{ title: ocKvNamespaceName(name), binding: 'OC_KV' }],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk' }, buckets: { media: mediaBucketName(name) },
  });
  const seq = rec.calls.filter((c) => /\/_install$|\/_ocversions\?/.test(c.url)).map((c) => c.method + ' ' + c.url.replace(/^https:\/\/[^/]+/, ''));
  return { r, seq };
}
{
  const { r, seq } = await provisionAOcv({}, undefined);
  ok('#734 a (default on): install, then status, install, status, in order', seq.join(' | ') === 'POST /_install | GET /_ocversions?op=status | POST /_ocversions?op=install | GET /_ocversions?op=status');
  ok('#734 a: the step records the read-back', r.steps.some((st) => st.ocVersions && st.ocVersions.complete === true && st.ocVersions.installed === true));
}
{
  const { r, seq } = await provisionAOcv({ ocvComplete: true }, undefined);
  ok('#734 a: an already complete table is read once, never re-installed', seq.join(' | ') === 'POST /_install | GET /_ocversions?op=status' && r.steps.some((st) => st.ocVersions && st.ocVersions.complete === true && st.ocVersions.installed === false));
}
{
  const { r, seq } = await provisionAOcv({}, false);
  ok('#734 a: OBJECT_CACHE_VERSIONS off makes no /_ocversions call', seq.join(' | ') === 'POST /_install' && !r.steps.some((st) => st.ocVersions));
}
{
  const { r } = await provisionAOcv({ ocvNoTriggers: true }, undefined);
  ok('#734 a: a provider without triggers is recorded INERT and surfaced, never hidden', r.steps.some((st) => st.ocVersions && st.ocVersions.complete === false) && /inert/i.test(r.ocVersionsNote || ''));
}

// #1036: pack bytes are loaded after the existing-site return. A re-add must not
// hash them, and a new site must load them before any create.
{
  const rec = recorder();
  let when = '';
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'packblog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'wp-packblog.sub.workers.dev',
    compatibilityDate: '2026-07-01', mainModule: 'index.js',
    modules: [{ name: 'index.js', content: 'x' }],
    secrets: { WP_SALT: 's1', SPIKE_TOKEN: 's2' },
    buckets: { media: 'wp-wfp-packblog-media' },
    attachRemotePacks: async () => { when = mutating(rec.calls).length === 0 ? 'before-write' : 'after-write'; },
  });
  ok('a new site loads packs after the existing-site check and before any create', when === 'before-write' && r.script === 'site-packblog');
}
{
  const rec = recorder({ existing: { script: 'site-packblog', kind: 'wp' } });
  let n = 0;
  const r = await provisionSite({ acct: ACCT, token: 'T', fetchImpl: rec.fetchImpl }, {
    kind: 'wp', name: 'packblog', namespace: 'wp-wfp', kvId: 'KV', hostname: 'wp-packblog.sub.workers.dev',
    compatibilityDate: '2026-07-01', modules: [{ name: 'index.js', content: 'x' }],
    secrets: { WP_SALT: 's1' }, buckets: { media: 'm' },
    attachRemotePacks: async () => { n += 1; },
  });
  ok('an existing site returns before the packs are loaded', r.existing === true && n === 0 && mutating(rec.calls).length === 0);
}

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

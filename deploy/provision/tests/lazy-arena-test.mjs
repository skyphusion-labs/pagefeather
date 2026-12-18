// hb1202 #1607: the arena is ON by default, so every scripted provisioning path must be able to turn it OFF.
// aVars and aBindings render LAZY_ARENA only when asked, "on" or "off"; anything else is refused before any IO.
//   node deploy/provision/tests/lazy-arena-test.mjs
const m = await import('../wp-site-config.mjs');
const vend = await import('../../oneclick/vendor/provision/wp-site-config.mjs');
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const text = (bs, n) => { const b = (bs || []).find((x) => x && x.type === 'plain_text' && x.name === n); return b ? b.text : null; };
const render = (mod, env) => mod.aBindings({ mediaBucket: 'b', hyperdriveId: 'HDID', siteOrigin: 'https://s.example', ...mod.lazyArenaInputs(env) });
const tryRender = (mod, env) => { try { return render(mod, env); } catch (e) { return { error: e.message }; } };
for (const [label, mod] of [['provision', m], ['vendored copy', vend]]) {
  let r = tryRender(mod, {});
  ok(`${label}: unset adds no LAZY_ARENA (the Worker default, on)`, !r.error && text(r, 'LAZY_ARENA') === null);
  r = tryRender(mod, { LAZY_ARENA: '' });
  ok(`${label}: empty adds no LAZY_ARENA`, !r.error && text(r, 'LAZY_ARENA') === null);
  r = tryRender(mod, { LAZY_ARENA: 'off' });
  ok(`${label}: off renders LAZY_ARENA = off`, !r.error && text(r, 'LAZY_ARENA') === 'off');
  r = tryRender(mod, { LAZY_ARENA: 'on' });
  ok(`${label}: on renders LAZY_ARENA = on`, !r.error && text(r, 'LAZY_ARENA') === 'on');
  for (const bad of ['yes', 'ON', '1', 'false', ' off']) {
    r = tryRender(mod, { LAZY_ARENA: bad });
    ok(`${label}: ${JSON.stringify(bad)} is refused and names the setting`, !!r.error && /LAZY_ARENA must be on, off or unset/.test(r.error));
  }
}

// ---- #1611: the b-dosql kind. Each path RUNS, and each is red when its line is removed. ----
const { spawnSync } = await import('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { dirname, join } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const { buildServerCfg } = await import('../server-config.mjs');
const vendSrv = await import('../../oneclick/vendor/provision/server-config.mjs');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const bd = (mod, env) => { try { return mod.bDosqlBindings({ mediaBucket: 'b', siteOrigin: 'https://s.example', ...mod.lazyArenaInputs(env) }); } catch (e) { return { error: e.message }; } };
for (const [label, mod] of [['provision', m], ['vendored copy', vend]]) {
  let r = bd(mod, {});
  ok(`b-dosql ${label}: unset adds no LAZY_ARENA`, !r.error && text(r, 'LAZY_ARENA') === null);
  r = bd(mod, { LAZY_ARENA: 'off' });
  ok(`b-dosql ${label}: off renders LAZY_ARENA = off (gap 1: it was dropped)`, !r.error && text(r, 'LAZY_ARENA') === 'off');
  r = bd(mod, { LAZY_ARENA: 'on' });
  ok(`b-dosql ${label}: on renders LAZY_ARENA = on`, !r.error && text(r, 'LAZY_ARENA') === 'on');
  r = bd(mod, { LAZY_ARENA: 'maybe' });
  ok(`b-dosql ${label}: a bad value is refused and names the setting`, !!r.error && /LAZY_ARENA must be on, off or unset/.test(r.error));
  const vars = mod.bDosqlVars({ siteOrigin: 'https://s.example', lazyArena: 'off' });
  ok(`b-dosql ${label}: bDosqlVars carries it`, text(vars, 'LAZY_ARENA') === 'off');
}
// The hosted provisioning path (buildServerCfg), kind wp, through the real function.
const files = new Map([['bundles/b-dosql/v1/index.js', 'export default {}']]);
const srvEnv = (over) => ({
  WFP_BASES: JSON.stringify({ 'workers.dev': { workersDev: true, subdomain: 'acme' } }), WFP_KV_ID: 'KV', WFP_NAMESPACE: 'pagefeather',
  BUNDLES: {
    list: async ({ prefix }) => ({ objects: [...files.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }),
    get: async (key) => (files.has(key) ? { text: async () => files.get(key), arrayBuffer: async () => new TextEncoder().encode(files.get(key)).buffer } : null),
  },
  WP_BUNDLE_PREFIX: 'bundles/b-dosql/v1/', A_BUNDLE_PREFIX: 'bundles/a/v1/', ...over,
});
for (const [label, fn] of [['server-config', buildServerCfg], ['vendored server-config', vendSrv.buildServerCfg]]) {
  const off = await fn(srvEnv({ LAZY_ARENA: 'off' }), { kind: 'wp', name: 'blog', domain: 'workers.dev' });
  ok(`${label}: kind wp with LAZY_ARENA=off renders it (gap 3, hosted path)`, text(off.resourceBindings, 'LAZY_ARENA') === 'off');
  const none = await fn(srvEnv({}), { kind: 'wp', name: 'blog', domain: 'workers.dev' });
  ok(`${label}: kind wp unset renders nothing`, text(none.resourceBindings, 'LAZY_ARENA') === null);
}
// The CLI (the real process, the golden stand-in API, no network), kind wp.
const cli = (extra) => {
  const dir = mkdtempSync(join(tmpdir(), 'pf1611-'));
  const cap = join(dir, 'cap.json');
  const r = spawnSync(process.execPath, ['--import', join(ROOT, 'deploy/tests/render-golden/cli-preload.mjs'), 'deploy/provision/cli.mjs', 'add', '--kind', 'wp', 'store', '--admin-file', join(dir, 'admin.json'), '--token-file', join(dir, 'site.token')], {
    cwd: ROOT, encoding: 'utf8',
    env: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', CLOUDFLARE_API_TOKEN: 'token-test-not-real', WFP_KV_ID: '0123456789abcdef0123456789abcdef', WFP_SAAS_ZONE_ID: 'fedcba9876543210fedcba9876543210', WFP_SUBDOMAIN: 'sub', WP_HOSTNAME: 'store.example.com', SITE_ORIGIN: 'https://store.example.com', BDOSQL_BUNDLE_DIR: join(ROOT, 'deploy/tests/render-golden/bundle'), GOLDEN_CAPTURE: cap, ...extra },
  });
  let calls = null; try { calls = JSON.parse(readFileSync(cap, 'utf8')); } catch { calls = null; }
  rmSync(dir, { recursive: true, force: true });
  const put = calls && calls.find((c) => c.method === 'PUT' && /\/scripts\/site-store$/.test(c.path));
  return { status: r.status, stderr: r.stderr || '', text: put ? text(put.body.metadata.bindings, 'LAZY_ARENA') : null, put: !!put };
};
const cOff = cli({ LAZY_ARENA: 'off' });
ok('cli: kind wp with LAZY_ARENA=off uploads LAZY_ARENA = off (gap 2: the wiring ran)', cOff.status === 0 && cOff.put && cOff.text === 'off');
const cNone = cli({});
ok('cli: kind wp unset uploads no LAZY_ARENA', cNone.status === 0 && cNone.put && cNone.text === null);
const cBad = cli({ LAZY_ARENA: 'maybe' });
ok('cli: a bad LAZY_ARENA is refused before any upload', cBad.status !== 0 && /LAZY_ARENA must be on, off or unset/.test(cBad.stderr) && !cBad.put);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

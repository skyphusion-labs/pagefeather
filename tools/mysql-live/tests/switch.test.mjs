// pagefeather#4317. A mock of the four Cloudflare reads and two writes the switch uses. It proves the decision paths,
// not the live API: the first real run is the proof of that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const tool = process.env.SWITCH_UNDER_TEST ?? new URL('../switch.mjs', import.meta.url).href;
const { switchToDirect, Refusal } = await import(tool);

const ACCOUNT = 'a'.repeat(32);
// Built from parts so that no scanner reads a mock value as a real one.
const PASSWORD = ['Pw', 'Sentinel'].join('-'), USER = 'uSentinel44aa', HOST = 'pfsentinel.mysql.database.azure.com';
const dir = mkdtempSync(join(tmpdir(), 'pf-switch-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
function secretsFile(data = { host: HOST, port: 3306, user: USER, password: PASSWORD }, mode = 0o600) {
  const path = join(dir, `s${files++}.json`);
  writeFileSync(path, JSON.stringify(data));
  chmodSync(path, mode);
  return path;
}

const BINDINGS = [
  { name: 'HYPERDRIVE', type: 'hyperdrive', id: 'h1' },
  { name: 'OC_KV', type: 'kv_namespace', namespace_id: 'k1' },
  { name: 'MEDIA', type: 'r2_bucket', bucket_name: 'm1' },
  { name: 'WP_SALT', type: 'secret_text' },
  { name: 'SITE_ORIGIN', type: 'plain_text', text: 'https://x.example' },
];
const version = n => `00000000-0000-0000-0000-00000000000${n}`;

// `fault` changes one reply, to drive one refusal.
function cloudflare(fault = {}) {
  const state = { n: 1, bindings: structuredClone(BINDINGS), writes: [], calls: 0,
    script: { tags: ['pagefeather-standalone'], observability: { enabled: false } },
    settings: { compatibility_date: '2026-01-01', placement: { region: 'azure:eastus2' } } };
  async function fetchImpl(url, init) {
    state.calls++;
    assert.ok(url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/site1/`));
    assert.equal(init.redirect, 'error');
    const path = url.slice(url.indexOf('/site1') + 6);
    const ok = result => new Response(JSON.stringify({ success: true, result }));
    if (init.method === 'PATCH') {
      // The write arrives, and then the reply is lost.
      const reply = () => { if (fault.noReply === path) throw new TypeError(`cut ${PASSWORD}`); return ok({}); };
      if (fault.fail === path) return new Response(JSON.stringify({ success: false, errors: [{ code: 10021, message: `bad ${PASSWORD}` }] }), { status: 400 });
      if (path === '/settings') {
        const sent = JSON.parse(await init.body.get('settings').text());
        state.writes.push(sent);
        const old = new Map(state.bindings.map(b => [b.name, b]));
        state.bindings = sent.bindings.map(b => b.type === 'inherit' ? old.get(b.name)
          : b.type === 'secret_text' ? { name: b.name, type: b.type } : b);
        if (fault.afterWrite) fault.afterWrite(state);
        state.n = fault.sameVersion ? 1 : 2;
      } else {
        state.writes.push(JSON.parse(init.body));
        if (!fault.logsOff) state.script.observability = JSON.parse(init.body).observability;
      }
      return reply();
    }
    if (state.writes.length && fault.lostRead === path) throw new TypeError('lost read');
    if (path === '/deployments') return ok({ deployments: [{ created_on: '2026-12-24T00:00:00Z', versions: [{ version_id: version(state.n), percentage: 100 }] }] });
    if (path.startsWith('/versions/')) return ok({ resources: { bindings: state.bindings } });
    if (path === '/settings') return ok({ ...state.settings, bindings: fault.stale ?? state.bindings });
    if (path === '/script-settings') return ok(state.script);
    throw new Error('unexpected ' + path);
  }
  return { state, fetchImpl };
}

async function run(fault, options = {}) {
  const cf = cloudflare(fault);
  const out = [];
  let error = null;
  try {
    await switchToDirect({ name: 'site1', account: ACCOUNT, database: 'site1db', secretsFile: options.secretsFile ?? secretsFile(),
      env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: 'TokSentinel77', ...options.env } },
    { fetchImpl: cf.fetchImpl, say: line => out.push(line), sleep: async () => {} });
  } catch (e) {
    error = e;
  }
  const text = out.join('\n') + (error ? '\n' + error.message : '');
  for (const secret of [PASSWORD, USER, HOST, 'TokSentinel77']) assert.ok(!text.includes(secret), 'a secret reached the output');
  return { ...cf, error, out };
}

test('switches, keeps every other binding, and turns invocation logs on', async () => {
  const { state, error, out } = await run();
  assert.equal(error, null);
  assert.deepEqual(state.bindings.map(b => b.name).sort(), ['MEDIA', 'MYSQL_DIRECT_DATABASE', 'MYSQL_DIRECT_HOST',
    'MYSQL_DIRECT_PASSWORD', 'MYSQL_DIRECT_USER', 'MYSQL_TRANSPORT', 'OC_KV', 'SITE_ORIGIN', 'WP_SALT']);
  assert.equal(state.writes[0].bindings.find(b => b.name === 'MYSQL_DIRECT_PASSWORD').text, PASSWORD);
  assert.deepEqual(state.writes[0].bindings.filter(b => b.type === 'inherit').map(b => b.name), ['OC_KV', 'MEDIA', 'WP_SALT', 'SITE_ORIGIN']);
  assert.equal(state.writes[1].observability.logs.invocation_logs, true);
  assert.match(out.join('\n'), /transport direct/);
});

const refused = (result, pattern, writes) => {
  assert.ok(result.error instanceof Refusal, 'no refusal');
  assert.match(result.error.message, pattern);
  assert.equal(result.state.writes.length, writes);
};

test('refuses another account before any call', async () => {
  const result = await run({}, { env: { CLOUDFLARE_ACCOUNT_ID: 'b'.repeat(32) } });
  refused(result, /not the account given/, 0);
  assert.equal(result.state.calls, 0);
});

test('refuses a secrets file that others can read, a link, and a wrong host', async () => {
  refused(await run({}, { secretsFile: secretsFile(undefined, 0o640) }), /mode 0600/, 0);
  const link = join(dir, 'link.json');
  symlinkSync(secretsFile(), link);
  refused(await run({}, { secretsFile: link }), /cannot be opened/, 0);
  refused(await run({}, { secretsFile: secretsFile({ host: 'db.example.com', port: 3306, user: USER, password: PASSWORD }) }), /not an Azure MySQL host/, 0);
});

test('refuses a Worker that is not on one HYPERDRIVE binding', async () => {
  const two = [...BINDINGS, { name: 'MYSQL_TRANSPORT', type: 'plain_text', text: 'direct' }];
  const cf = cloudflare();
  cf.state.bindings = two;
  await assert.rejects(switchToDirect({ name: 'site1', account: ACCOUNT, database: 'site1db', secretsFile: secretsFile(),
    env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: 't' } }, { fetchImpl: cf.fetchImpl, say: () => {} }), /not on one HYPERDRIVE/);
  assert.equal(cf.state.writes.length, 0);
});

test('refuses when a second Hyperdrive binding would stay', async () => {
  const cf = cloudflare();
  cf.state.bindings.push({ name: 'OTHER_DB', type: 'hyperdrive', id: 'h2' });
  await assert.rejects(switchToDirect({ name: 'site1', account: ACCOUNT, database: 'site1db', secretsFile: secretsFile(),
    env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: 't' } }, { fetchImpl: cf.fetchImpl, say: () => {} }), /would stay/);
  assert.equal(cf.state.writes.length, 0);
});

test('refuses before the write when the settings list other bindings than the serving version', async () => {
  refused(await run({ stale: BINDINGS.slice(0, 3) }), /could be lost/, 0);
});

test('refuses on read back: Hyperdrive stayed', async () => {
  refused(await run({ afterWrite: s => s.bindings.push(BINDINGS[0]) }), /Hyperdrive binding stayed.*WAS changed/s, 1);
});

test('refuses on read back: a binding was lost', async () => {
  refused(await run({ afterWrite: s => { s.bindings = s.bindings.filter(b => b.name !== 'WP_SALT'); } }), /lost or changed: WP_SALT/, 1);
});

test('refuses on read back: a binding was changed', async () => {
  refused(await run({ afterWrite: s => { s.bindings = s.bindings.map(b => b.name === 'MEDIA' ? { ...b, bucket_name: 'other' } : b); } }), /lost or changed: MEDIA/, 1);
});

test('refuses on read back: placement moved, no new version, logs not on', async () => {
  refused(await run({ afterWrite: s => { s.settings = { compatibility_date: '2026-01-01' }; } }), /settings changed: placement/, 2);
  refused(await run({ sameVersion: true }), /no new serving version/, 1);
  refused(await run({ logsOff: true }), /does not read back/, 2);
});

test('an error reply that echoes the password is not printed', async () => {
  refused(await run({ fail: '/settings' }), /PATCH settings: HTTP 400 code 10021/, 0);
});

test('a write with no readable reply says the Worker can be changed and names the version before', async () => {
  refused(await run({ noReply: '/settings' }), new RegExp(`PATCH settings: no readable reply.*can be changed; the version before was ${version(1)}`), 1);
});

test('a lost or refused logs write says the Worker was changed and names the version before', async () => {
  const before = new RegExp(`PATCH script settings: .*WAS changed; the version before was ${version(1)}`);
  refused(await run({ noReply: '/script-settings' }), before, 2);
  refused(await run({ fail: '/script-settings' }), before, 1);
});

test('the command line prints no secret and refuses a wrong account', () => {
  const file = secretsFile();
  const run = spawnSync(process.execPath, [new URL(tool).pathname, '--name', 'site1', '--account', ACCOUNT, '--database', 'd', '--secrets-file', file],
    { env: { CLOUDFLARE_ACCOUNT_ID: 'b'.repeat(32) }, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /switch refused/);
  assert.ok(!(run.stdout + run.stderr).includes(PASSWORD));
});

test('a lost read after switching names the version to restore', async () => {
  for (const lostRead of ['/deployments', '/versions/' + version(2), '/script-settings', '/settings']) {
    refused(await run({ lostRead }), new RegExp('WAS changed; the version before was ' + version(1)),
      ['/settings', '/script-settings'].includes(lostRead) ? 2 : 1);
  }
});

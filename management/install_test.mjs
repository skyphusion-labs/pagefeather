// Install, status, upgrade and remove (#3866) against simulated providers. No real API is called.
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from './bundle/build.mjs';
import { bunnyProvider } from './install/bunny.mjs';
import { manageUsage, parseManage, providerFor, runManage } from './install/command.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { requireAcceptedHost } from './install/record.mjs';
import { freshOf } from './fixtures/fake-providers.mjs';

// Build the pinned bundle from source, so a stale committed dist/ cannot change these tests.
const dist = await mkdtemp(join(tmpdir(), 'pf-dist-'));
await build(dist);
globalThis.addEventListener('unload', () => Deno.removeSync(dist, { recursive: true }));

// One enabled passkey, written past the store: only its count matters here.
const addPasskey = db => db.exec(`INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p');
  INSERT INTO sites (tenant, id) VALUES ('t', 's');
  INSERT INTO passkeys VALUES ('t', 's', 'c', 'p', 'k', 0, 0, 0, 1, 1)`);

const providers = {
  cloudflare: { env: { CLOUDFLARE_API_TOKEN: 'fake-operator-credential', CLOUDFLARE_ACCOUNT_ID: 'fake-account' } },
  bunny: { env: { BUNNYNET_API_KEY: 'fake-operator-credential' } },
};
// The calls that change something at a provider. A read of the store is a query or a short-lived token.
const writes = state => state.calls.filter(call => !call.startsWith('GET ') &&
  !/\/query$|\/v2\/pipeline$|\/auth\/generate$/.test(call));

async function fixture(host, body) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-install-'));
  const cloud = fakeCloud();
  const record = join(directory, 'record.json');
  let text = '';
  let store = cloud.store;
  const hostedWrites = on => { store = cloud.storeWith({ cloudflare: on, bunny: on }); };
  const run = async (verb, ...args) => {
    text = '';
    try {
      const code = await runManage([verb, '--provider', host, '--record', record, ...args], providers[host].env,
        { out: line => { text += line + '\n'; } },
        { store, fetchImpl: cloud.fetchImpl, freshImpl: freshOf(cloud.fetchImpl), sleep: async () => {}, bundleDirectory: dist });
      return { code, text };
    } catch (error) {
      return { code: error.exitCode ?? 1, text: text + error.message };
    }
  };
  const read = async () => JSON.parse(await readFile(record, 'utf8'));
  try { await body({ cloud, state: cloud.state, run, record, read, directory, hostedWrites }); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

const secretsOf = state => [...state.scripts.values()].map(script => JSON.stringify([...(script.secrets ?? [])]));

for (const host of ['cloudflare', 'bunny']) {
  const test = (name, body) => Deno.test(`simulated ${host}: ${name}`, () => fixture(host, body));

  test('install, a second install, status, upgrade and remove', async ({ state, run, record, read }) => {
    const first = await run('install');
    assert.equal(first.code, 0, first.text);
    assert.match(first.text, /record is the only list/);
    assert.match(first.text, /No first registration link/);
    const made = await read();
    assert.equal((await stat(record)).mode & 0o777, 0o600);
    const saved = await readFile(record, 'utf8');
    for (const secret of ['fake-operator-credential', 'tok-']) assert.ok(!saved.includes(secret) && !first.text.includes(secret));
    assert.ok(!first.text.includes('fake-account'));

    // N15: a repeat makes nothing, rotates nothing and keeps the names.
    const before = { secrets: secretsOf(state), databases: [...state.databases.keys()], scripts: [...state.scripts.keys()] };
    state.calls.length = 0;
    assert.equal((await run('install')).code, 0);
    assert.deepEqual({ secrets: secretsOf(state), databases: [...state.databases.keys()], scripts: [...state.scripts.keys()] }, before);
    assert.ok(!state.calls.some(call => call.includes('/auth/revoke')));
    const again = await read();
    assert.deepEqual([again.name, again.origin, again.storeId], [made.name, made.origin, made.storeId]);

    const status = await run('status');
    assert.equal(status.code, 0, status.text);
    assert.match(status.text, /deployed code is the code of this package/);
    assert.equal((await run('upgrade')).code, 0);

    // N16: remove keeps the store unless asked.
    const kept = await run('remove');
    assert.equal(kept.code, 0, kept.text);
    assert.match(kept.text, /kept: the store database/);
    assert.match(kept.text, /taken by another party/);
    assert.match(kept.text, /cannot see resources that are not in the record/);
    assert.equal(state.databases.size, 1);
    assert.equal(state.scripts.size + state.pullzones.size + state.domains.size, 0);
    if (host === 'bunny') {
      assert.match(kept.text, /the database refused it/);
      const [database] = state.databases.values();
      assert.ok([...database.tokens].every(token => database.ending?.tokens.has(token)), 'no token stays valid');
    }
    assert.equal((await run('install')).code, 0);
    assert.equal(state.databases.size, 1);
    const all = await run('remove', '--delete-store');
    assert.equal(all.code, 0, all.text);
    assert.match(all.text, /Everything in the record is gone/);
    assert.equal(state.databases.size, 0);
    assert.doesNotMatch(all.text, /account is (clean|empty)/i);
  });

  test('a changed deployed script is red, and install opens no route', async ({ state, run }) => {
    state.tamper = 'other code';
    const install = await run('install');
    assert.match(install.text, /deployed_digest_mismatch/);
    assert.ok(!state.calls.some(call => /POST .*\/(subdomain|addHostname|setForceSSL)/.test(call)));
    state.tamper = null;
    assert.equal((await run('install')).code, 0);
    assert.equal((await run('status')).code, 0);
    state.tamper = 'other code';
    const status = await run('status');
    assert.equal(status.code, 3);
    assert.match(status.text, /code: RED/);
  });

  test('a changed bundle stops install before each provider call', async ({ cloud, state, record, directory }) => {
    const copy = join(directory, 'dist');
    await cp(dist, copy, { recursive: true });
    await Deno.writeTextFile(join(copy, host, 'service.mjs'), 'changed', { append: true });
    await assert.rejects(runManage(['install', '--provider', host, '--record', record], providers[host].env,
      { out() {} }, { store: cloud.store, fetchImpl: cloud.fetchImpl, freshImpl: freshOf(cloud.fetchImpl), bundleDirectory: copy }), /bundle_digest_mismatch/);
    assert.deepEqual(state.calls, []);
  });

  // B1, B2, A5.
  test('a lost create reply stops, is never sent again, and has two ways out', async ({ state, run, read }) => {
    const create = host === 'bunny' ? 'POST /database/v2/databases' : 'POST /d1/database';
    state.lose.add(create);
    const lost = await run('install');
    assert.notEqual(lost.code, 0);
    assert.match(lost.text, /possible leftover, not confirmed/);
    assert.equal((await read()).steps.database.state, 'sent');
    state.lose.clear();
    state.calls.length = 0;
    for (const verb of ['install', 'upgrade']) assert.equal((await run(verb)).code, 2);
    assert.deepEqual(writes(state), []);
    for (const verb of ['status', 'remove']) {
      const result = await run(verb);
      assert.equal(result.code, 3, result.text);
      assert.match(result.text, /unknown: database pf-mgmt-/);
    }
    const [[id]] = [...state.databases];
    assert.equal((await run('install', '--resolve-step', 'database=nothing')).code, 2);
    const resolved = await run('install', '--resolve-step', 'database=' + id);
    assert.equal(resolved.code, 0, resolved.text);
    assert.equal(state.databases.size, 1);
    assert.ok((await read()).steps.database.resolvedByOperator);
  });

  test('an abandoned step is recorded and never made again', async ({ state, run, read }) => {
    state.lose.add(host === 'bunny' ? 'POST /database/v2/databases' : 'POST /d1/database');
    await run('install');
    state.lose.clear();
    state.calls.length = 0;
    const result = await run('install', '--abandon-step', 'database');
    assert.equal(result.code, 2);
    assert.match(result.text, /not made again/);
    assert.deepEqual(writes(state), []);
    assert.ok((await read()).steps.database.abandonedByOperator);
  });

  test('a refused create leaves no unknown step', async ({ state, run, read }) => {
    state.refuseWrite.add(host === 'bunny' ? 'POST /database/v2/databases' : 'POST /d1/database');
    assert.match((await run('install')).text, /refused to make database/);
    assert.deepEqual((await read()).steps, {});
    state.refuseWrite.clear();
    assert.equal((await run('install')).code, 0);
  });

  // #4092: the reply is simulated. The reply of a real full account is not recorded here.
  if (host === 'cloudflare') test('a refused database create shows the code and message of the provider', async ({ state, run }) => {
    state.refuseWrite.add('POST /d1/database');
    // Each marked part is a part of a reply that is not printed.
    state.refusedBody = { success: false, errors: [{ code: 1,
      message: 'no room for one more database in account fake-account for fake-operator-credential',
      detail: 'marked first entry' }, { code: 2, message: 'marked other error' }],
      messages: ['marked other field'] };
    const result = await run('install');
    assert.match(result.text, /HTTP 403\). Nothing was made. The provider said: code 1: no room for one more database/);
    for (const unprinted of ['success', 'marked']) assert.ok(!result.text.includes(unprinted), result.text);
    for (const hidden of ['fake-account', 'fake-operator-credential']) assert.ok(!result.text.includes(hidden), result.text);

    state.refusedBody = 'a page from a proxy';
    const other = await run('install');
    assert.match(other.text, /The provider said: no error code or message in its reply \(HTTP 403\)/);
    assert.ok(!other.text.includes('proxy'), other.text);
  });

  test('a recorded resource that is gone or renamed is never made again or deleted', async ({ state, run }) => {
    await run('install');
    const [[id, database]] = [...state.databases];
    database.name = 'someone-else';
    const renamed = await run('remove', '--delete-store');
    assert.equal(renamed.code, 3);
    assert.match(renamed.text, /another name at its id. It was not deleted/);
    assert.ok(state.databases.has(id));
    state.databases.delete(id);
    state.calls.length = 0;
    assert.equal((await run('install')).code, 2);
    assert.deepEqual(writes(state), []);
  });

  // N29: a list that shows nothing proves nothing.
  test('an empty list is unproven, never clean', async ({ state, run }) => {
    await run('install');
    const control = await run('status');
    assert.doesNotMatch(control.text, /unproven/);
    for (const kind of ['database', 'script', 'pullzone', 'domain']) state.emptyLists.add(kind);
    const status = await run('status');
    assert.match(status.text, /list of database: unproven/);
    assert.match(status.text, /list of script: unproven/);
    const remove = await run('remove', '--delete-store');
    assert.match(remove.text, /unproven/);
    assert.doesNotMatch(remove.text, /clean|empty/i);
  });

  // B3.
  test('a service at the chosen origin with no record refuses install', async ({ state, run, record }) => {
    state.answering = 'confirm.example.com';
    const refused = await run('install', '--origin', 'https://confirm.example.com');
    assert.equal(refused.code, 2);
    assert.deepEqual(writes(state), []);
    await assert.rejects(stat(record));
    const flagged = await run('install', '--origin', 'https://confirm.example.com', '--ignore-existing-service');
    assert.equal(flagged.code, 0, flagged.text);
  });

  // N15, N17, N18.
  test('one origin, an accepted host name, and a flag to change it while a passkey exists', async ({ state, run, read }) => {
    const first = await run('install', '--origin', 'https://confirm.example.com');
    assert.equal(first.code, 0, first.text);
    assert.throws(() => requireAcceptedHost({ origin: 'https://confirm.example.com', hostAccepted: null }));
    assert.equal((await run('install', '--accept-host-name', 'other.example.com')).code, 2);
    assert.equal((await run('install', '--accept-host-name', 'confirm.example.com')).code, 0);
    requireAcceptedHost(await read());
    if (host === 'cloudflare') {
      const [script] = [...state.scripts.values()];
      assert.deepEqual(script.subdomain, { enabled: false, previews_enabled: false });
    }
    addPasskey([...state.databases.values()][0].db);
    state.calls.length = 0;
    const refused = await run('install', '--origin', 'https://new.example.com');
    assert.equal(refused.code, 2);
    assert.match(refused.text, /ends every one of them/);
    assert.deepEqual(writes(state), []);
    const changed = await run('install', '--origin', 'https://new.example.com', '--change-host-name-ending-passkeys');
    assert.equal(changed.code, 0, changed.text);
    const after = await read();
    assert.deepEqual([after.origin, after.hostAccepted], ['https://new.example.com', null]);
    if (host === 'cloudflare') assert.deepEqual([...state.domains.values()].map(domain => domain.hostname), ['new.example.com']);
  });

  test('with hosted writes off, install is refused, and status, upgrade and remove still work', async ({ state, run, record, hostedWrites }) => {
    hostedWrites(false);
    const refused = await run('install');
    assert.equal(refused.code, 2);
    assert.match(refused.text, /hosted_writes_off/);
    assert.deepEqual(state.calls, []);
    hostedWrites(true);
    assert.equal((await run('install')).code, 0);
    hostedWrites(false);
    const again = await run('install');
    assert.equal(again.code, 2, again.text);
    assert.match(again.text, /hosted_writes_off/);
    for (const verb of ['status', 'upgrade']) {
      const result = await run(verb);
      assert.equal(result.code, 0, verb + result.text);
    }
    const removed = await run('remove');
    assert.equal(removed.code, 0, removed.text);
  });

  test('status prints the audit count and full, and checks a kept pair', async ({ state, run }) => {
    await run('install');
    const first = (await run('status')).text;
    const [, count, full] = /audit: count (\d+), full ([a-f0-9]{64})/.exec(first);
    const kept = await run('status', '--audit-count', count, '--audit-full', full);
    assert.equal(kept.code, 0, kept.text);
    assert.match(kept.text, /are the rows of the kept pair/);
    const wrong = await run('status', '--audit-count', count, '--audit-full', '0'.repeat(64));
    assert.equal(wrong.code, 3);
    assert.match(wrong.text, /audit: RED/);
    assert.equal((await run('status', '--audit-count', count)).code, 2);
    const [{ db }] = [...state.databases.values()];
    db.exec('DROP TRIGGER IF EXISTS audit_no_update');
    for (const trigger of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit'").all()) {
      db.exec(`DROP TRIGGER ${trigger.name}`);
    }
    db.exec("UPDATE audit SET actor = 'operator:someone' WHERE seq = 1");
    const changed = await run('status');
    assert.equal(changed.code, 3);
    assert.match(changed.text, /store: not read|audit: RED/);
  });

  test('a set-up that stopped before the writer row is finished', async ({ state, run, record, read }) => {
    await run('install');
    const [{ db }] = [...state.databases.values()];
    const saved = await read();
    saved.store.setUp = false;
    await Deno.writeTextFile(record, JSON.stringify(saved));
    for (const trigger of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'writer_authority'").all()) {
      db.exec(`DROP TRIGGER ${trigger.name}; DELETE FROM writer_authority; ${trigger.sql}`);
    }
    db.exec('DELETE FROM writer_authority');
    const again = await run('install');
    assert.equal(again.code, 0, again.text);
    assert.equal(db.prepare('SELECT store_id FROM writer_authority').get().store_id, saved.storeId);
  });

  if (host === 'bunny') {
    for (const [fault, label] of [['ignored', 'a token that still works'], ['outage', 'a database that does not answer']]) {
      test(`N16 ${label} is not proof that the service credential is dead`, async ({ state, run, read }) => {
        await run('install');
        state.afterRevoke = fault;
        const removed = await run('remove');
        assert.equal(removed.code, 3, removed.text);
        assert.match(removed.text, /not confirmed: the database did not refuse the service store token/);
        assert.ok(!(await read()).store.revoked, 'the record does not call the token ended');
      });
    }
  }

  test('a newer store schema is never lowered', async ({ state, run }) => {
    await run('install');
    const [{ db }] = [...state.databases.values()];
    db.exec('UPDATE schema_version SET version = 5');
    state.calls.length = 0;
    for (const verb of ['install', 'upgrade']) assert.equal((await run(verb)).code, 2);
    assert.deepEqual(writes(state), []);
    assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 5);
  });
}

Deno.test('simulated bunny: rotation happens only with the named flag', () => fixture('bunny', async ({ state, run }) => {
  await run('install');
  const before = secretsOf(state);
  assert.equal((await run('upgrade')).code, 0);
  assert.deepEqual(secretsOf(state), before);
  assert.equal((await run('upgrade', '--rotate-store-credential')).code, 0);
  assert.notDeepEqual(secretsOf(state), before);
  const [database] = state.databases.values();
  const token = [...state.scripts.values()][0].secrets.get('PF_MANAGEMENT_DB_TOKEN');
  assert.ok(database.tokens.has(token) && !database.ending?.tokens.has(token));
}));

Deno.test('a credential is never an argument, and no message repeats a value', () => {
  for (const argv of [['install', '--provider', 'bunny', 'TYPED-VALUE'], ['install', '--provider', 'bunny', '--key', 'TYPED-VALUE'],
    ['status', '--provider', 'bunny', '--delete-store'], ['remove', '--provider', 'TYPED-VALUE']]) {
    assert.throws(() => parseManage(argv), error => error.exitCode === 2 && !error.message.includes('TYPED-VALUE'));
  }
  assert.throws(() => providerFor({ provider: 'bunny' }, {}), /No credential/);
  assert.throws(() => providerFor({ provider: 'bunny', tokenFile: '/nothing' }, { BUNNYNET_API_KEY: 'x' }), /Use one source/);
  assert.doesNotMatch(manageUsage, /--(key|token|secret|password)\s/);
});

Deno.test('the Bunny database list names a page, which the provider demands (simulated)', async () => {
  const cloud = fakeCloud();
  const provider = bunnyProvider({ key: 'fake-operator-credential', fetchImpl: cloud.fetchImpl, sleep: async () => {} });
  const made = await provider.kinds.database.create('pf-mgmt-00000000');
  assert.deepEqual(await provider.kinds.database.list(), [{ id: made, name: 'pf-mgmt-00000000' }]);
  // Control: the same simulated provider refuses a list with no page.
  const bare = await cloud.fetchImpl('https://api.bunny.net/database/v2/databases',
    { method: 'GET', headers: { AccessKey: 'fake-operator-credential' } });
  assert.equal(bare.status, 400);
});

// A copy of the package with both write constants false. Nothing is injected into the drivers.
async function writesOffCommand() {
  const copy = await Deno.makeTempDir();
  const root = new URL('..', import.meta.url).pathname;
  const parts = ['management', 'deploy', 'package.json'].map(name => root + name);
  assert.ok((await new Deno.Command('cp', { args: ['-R', ...parts, copy] }).output()).success);
  for (const [file, name] of [['d1-driver.mjs', 'D1_WRITES_ENABLED'], ['bunny-driver.mjs', 'BUNNY_WRITES_ENABLED']]) {
    const path = `${copy}/management/${file}`, text = await Deno.readTextFile(path);
    const off = text.replace(new RegExp(`${name} = (true|false);`), `${name} = false;`);
    assert.ok(off.includes(`export const ${name} = false;`), file);
    await Deno.writeTextFile(path, off);
  }
  const { runManage } = await import(`file://${copy}/management/install/command.mjs`);
  return { runManage, remove: () => Deno.remove(copy, { recursive: true }) };
}

const planted = { drivers: 'x', writes: true };
for (const host of ['cloudflare', 'bunny']) {
  Deno.test(`simulated ${host}: a false write constant refuses install before each provider call, and no input changes that`,
    () => fixture(host, async ({ cloud, state, record }) => {
      const { runManage, remove } = await writesOffCommand();
      const env = { ...providers[host].env, D1_WRITES_ENABLED: 'true', BUNNY_WRITES_ENABLED: 'true', PF_MANAGEMENT_WRITES: '1' };
      const install = () => assert.rejects(runManage(['install', '--provider', host, '--record', record], env, { out() {} },
        { fetchImpl: cloud.fetchImpl, freshImpl: freshOf(cloud.fetchImpl), sleep: async () => {}, bundleDirectory: dist }), /hosted_writes_off/);
      await install();
      // A record file that names drivers or writes changes nothing.
      await Deno.writeTextFile(record, JSON.stringify({ record: 1, provider: host, account: 'fake-account',
        name: 'pf-mgmt-aaaaaaaa', origin: null, storeId: 's', generation: 1, steps: {}, store: {}, ...planted }), { mode: 0o600 });
      await install();
      // A value that is not true or false stops the command before the gate.
      const saved = JSON.parse(await Deno.readTextFile(record));
      await Deno.writeTextFile(record, JSON.stringify({ ...saved, writes: { cloudflare: true, bunny: true } }), { mode: 0o600 });
      await assert.rejects(runManage(['install', '--provider', host, '--record', record], env, { out() {} },
        { fetchImpl: cloud.fetchImpl, freshImpl: freshOf(cloud.fetchImpl), sleep: async () => {}, bundleDirectory: dist }), /not true or false/);
      assert.deepEqual(state.calls, []);
      for (const flag of ['--drivers', '--writes', '--enable-writes']) {
        assert.throws(() => parseManage(['install', '--provider', host, flag, 'x']), error => error.exitCode === 2);
      }
      await remove();
    }));
}

Deno.test('no shipped or bundled module imports the simulated providers', async () => {
  const root = new URL('../', import.meta.url);
  const { files } = JSON.parse(await Deno.readTextFile(new URL('package.json', root)));
  const modules = files.filter(path => /\.[cm]?js$/.test(path) && !path.startsWith('!'));
  assert.ok(modules.includes('management/install/store-ops.mjs') && modules.includes('management/bundle/dist/bunny/service.mjs'));
  assert.ok(!files.some(path => path.includes('management/fixtures')));
  for (const path of modules) {
    const text = await Deno.readTextFile(new URL(path, root));
    assert.ok(!/fake-providers|fakeCloud/.test(text), path);
    // Only the store module itself names the drivers argument.
    if (path !== 'management/install/store-ops.mjs') assert.ok(!/hostedStore\([^)]*drivers/.test(text), path);
  }
});

// The write switch of the owner, "manage install --writes on|off" (#3927). The providers are
// simulated. Plain node:test, so the mutation runner can run it too.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fakeCloud, writingBunnyDriver } from './fixtures/fake-providers.mjs';
import { fakePipeline } from './fixtures/hosted-databases.mjs';
import { bunnyEnvironment } from './hosts/bunny-config.mjs';
import { serviceStore } from './hosts/store.mjs';
import { workerBindings } from './hosts/cloudflare-config.mjs';
import { runManage } from './install/command.mjs';
import { startCommand } from './install/local.mjs';
import { QUIET_GAP_MS, QUIET_MS, WAIT_READS } from './install/quiet.mjs';
import { switchText } from './install/record.mjs';
import { managementStore } from './store.mjs';

const environments = {
  cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture-account-key', CLOUDFLARE_ACCOUNT_ID: 'fixture-account' },
  bunny: { BUNNYNET_API_KEY: 'fixture-account-key' },
};
const NAME = 'PF_MANAGEMENT_WRITES';

async function fixture(provider, body) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-switch-'));
  const cloud = fakeCloud();
  const path = join(directory, 'record.json');
  let store = cloud.store;
  // What each command sends to a Bunny script, in order.
  const sends = [];
  // answer: a reply in place of the fake one. after: a change once a call was answered.
  const hooks = {};
  const fetchImpl = async (url, init) => {
    const found = /\/compute\/script\/\d+\/(variables|secrets|code|publish)$/.exec(String(url));
    if (found && init?.method && init.method !== 'GET') {
      const body = found[1] === 'variables' || found[1] === 'secrets' ? JSON.parse(init.body) : null;
      sends.push(body ? body.Name : found[1]);
    }
    const reply = await hooks.answer?.(String(url), init) ?? await cloud.fetchImpl(url, init);
    hooks.after?.(String(url), init);
    return reply;
  };
  const command = async (ports, verb, ...args) => {
    let text = '';
    try {
      const code = await runManage([verb, '--provider', provider, '--record', path, ...args], environments[provider] ?? {},
        { out: line => { text += line + '\n'; } }, { store, fetchImpl, sleep: async () => {}, ...ports });
      return { code, text };
    } catch (error) { return { code: error.exitCode ?? 1, text: text + error.message }; }
  };
  const run = (...args) => command({}, ...args);
  run.at = command;
  const read = async () => JSON.parse(await readFile(path, 'utf8'));
  const hostedWrites = on => { store = cloud.storeWith({ cloudflare: on, bunny: on }); };
  const edit = async change => { const record = await read(); change(record); await writeFile(path, JSON.stringify(record), { mode: 0o600 }); };
  try { await body({ state: cloud.state, run, read, edit, directory, hostedWrites, sends, hooks }); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

for (const host of ['cloudflare', 'bunny']) {
  // What the deployed service holds, and a change of it behind the back of the installer.
  const service = state => {
    const script = () => [...state.scripts.values()][0];
    return {
      on: () => host === 'bunny' ? script().variables.get(NAME) === 'test-change'
        : script().bindings.some(binding => binding.name === NAME && binding.text === 'test-change'),
      set: on => {
        if (host === 'bunny') return script().variables.set(NAME, on ? 'test-change' : 'off');
        script().bindings = script().bindings.filter(binding => binding.name !== NAME);
        if (on) script().bindings.push({ type: 'plain_text', name: NAME, text: 'test-change' });
      },
    };
  };

  test(`${host}: the write switch is off on a first install, a repeat keeps it, and only on or off are taken`, () =>
    fixture(host, async ({ run, read }) => {
      assert.match((await run('install')).text, /^write switch: off$/m);
      const on = await run('install', '--writes', 'on');
      assert.equal(on.code, 0, on.text);
      assert.match(on.text, /^write switch: on$/m);
      assert.match((await run('install')).text, /^write switch: on$/m);
      assert.match((await run('status')).text, /^write switch: on$/m);
      const bad = await run('install', '--writes', 'yes');
      assert.equal(bad.code, 2);
      assert.match(bad.text, /--writes must be on or off/);
      assert.equal((await read()).writes, true);
      assert.match((await run('install', '--writes', 'off')).text, /^write switch: off$/m);
      assert.equal((await read()).writes, false);
    }));

  // Calls that change something at the provider, and calls that reach the store.
  const sent = state => state.calls.filter(call => !call.startsWith('GET ') && !call.startsWith('service '));

  test(`${host}: a repeat and an upgrade stop over a different live switch, in both directions`, () =>
    fixture(host, async ({ state, run, read }) => {
      const deployed = service(state);
      for (const value of ['on', 'off']) {
        assert.equal((await run('install', '--writes', value)).code, 0);
        const record = value === 'on';
        deployed.set(!record);
        const wanted = new RegExp(`the service has the write switch ${record ? 'off' : 'ON'}, the record says ${value}`);
        for (const verb of ['install', 'upgrade']) {
          state.calls.length = 0;
          const stopped = await run(verb);
          assert.equal(stopped.code, 2, stopped.text);
          assert.match(stopped.text, wanted);
          assert.match(stopped.text, /install --writes on" or "install --writes off"/);
          assert.deepEqual(sent(state), []);
          assert.equal(deployed.on(), !record);
        }
        assert.match((await run('status')).text, wanted);
        assert.equal((await read()).writes, record);
        assert.equal((await run('install', '--writes', value)).code, 0, 'the owner gives the word');
        assert.equal(deployed.on(), record);
        const upgraded = await run('upgrade');
        assert.equal(upgraded.code, 0, upgraded.text);
        assert.match(upgraded.text, new RegExp(`^write switch: ${value}$`, 'm'));
      }
    }));

  test(`${host}: --writes off works with hosted writes off, a silent store and a newer schema`, () =>
    fixture(host, async ({ state, run, read, hostedWrites }) => {
      const deployed = service(state);
      const off = async label => {
        state.calls.length = 0;
        const result = await run('install', '--writes', 'off');
        assert.equal(result.code, 0, label + result.text);
        assert.match(result.text, /^write switch: off$/m);
        assert.equal(deployed.on(), false, label);
        assert.equal((await read()).writes, false);
        assert.deepEqual(state.calls.filter(call => /database|d1|auth/.test(call)), [], label);
        // Bunny publishes, so that the running release has the switch.
        if (host === 'bunny') assert.ok(state.calls.some(call => /\/publish$/.test(call)), label);
      };
      const on = async () => assert.equal((await run('install', '--writes', 'on')).code, 0);
      await on();
      const [database] = state.databases.values();
      const before = service(state);
      const script = () => [...state.scripts.values()][0];
      const others = () => host === 'bunny' ? [...script().variables].filter(([name]) => name !== NAME)
        : script().bindings.filter(binding => binding.name !== NAME);
      const kept = structuredClone(others());
      hostedWrites(false);
      const refused = await run('install', '--writes', 'on');
      assert.equal(refused.code, 2);
      assert.match(refused.text, /hosted_writes_off/);
      await off('hosted writes off: ');
      assert.deepEqual(others(), kept);
      assert.equal(before.on(), false);
      hostedWrites(true);
      await on();
      database.down = 503;
      await off('silent store: ');
      delete database.down;
      await on();
      database.db.exec('INSERT INTO schema_version (version) VALUES (99)');
      await off('newer schema: ');
      const more = await run('install', '--writes', 'off', '--accept-host-name', 'other.example.com');
      assert.equal(more.code, 2);
      assert.match(more.text, /changes only the switch/);
    }));

  test(`${host}: a switch off that stops says that the service may still be on, and status is red`, () =>
    fixture(host, async ({ state, run, read }) => {
      assert.equal((await run('install', '--writes', 'on')).code, 0);
      state.refuseWrite.add(host === 'bunny' ? 'PUT /variables' : 'PATCH /settings');
      const stopped = await run('install', '--writes', 'off');
      assert.equal(stopped.code, 1, stopped.text);
      assert.match(stopped.text, /may still have the write switch on/);
      assert.equal((await read()).writes, false);
      const status = await run('status');
      assert.equal(status.code, 3, status.text);
      assert.match(status.text, /the service has the write switch ON, the record says off/);
    }));

  test(`${host}: --writes off over other code turns the switch off, publishes nothing and exits 3`, () =>
    fixture(host, async ({ state, run }) => {
      assert.equal((await run('install', '--writes', 'on')).code, 0);
      state.tamper = 'other code';
      // A changed setting beside the changed code. It is named too.
      const script = [...state.scripts.values()][0];
      if (host === 'cloudflare') script.subdomain = { ...script.subdomain, previews_enabled: true };
      state.calls.length = 0;
      const off = await run('install', '--writes', 'off');
      assert.equal(off.code, 3, off.text);
      assert.match(off.text, /^not confirmed: the published code is not the recorded code/m);
      assert.match(off.text, host === 'cloudflare' ? /^not confirmed: version URLs are on$/m
        : /^not confirmed: the draft of the script is not the recorded code/m);
      assert.equal(service(state).on(), false);
      assert.deepEqual(state.calls.filter(call => /\/publish$/.test(call)), []);
    }));

  test(`${host}: upgrade does not send "on" while hosted writes are off`, () =>
    fixture(host, async ({ state, run, edit, hostedWrites }) => {
      assert.equal((await run('install')).code, 0);
      hostedWrites(false);
      await edit(record => { record.writes = true; });
      state.calls.length = 0;
      const refused = await run('upgrade');
      assert.equal(refused.code, 2, refused.text);
      assert.match(refused.text, /hosted_writes_off.*install --writes off/s);
      assert.deepEqual(state.calls, []);
      assert.equal(service(state).on(), false);
    }));

  test(`${host}: the deployed service gets the write switch of the record, and status is red for another one`, () =>
    fixture(host, async ({ state, run }) => {
      const deployed = service(state);
      for (const value of ['off', 'on']) {
        assert.equal((await run('install', '--writes', value)).code, 0);
        const on = value === 'on';
        assert.equal(deployed.on(), on);
        assert.equal((await run('status')).code, 0, 'control');
        deployed.set(!on);
        const red = await run('status');
        assert.equal(red.code, 3, red.text);
        assert.match(red.text, on ? /service has the write switch off, the record says on/ : /service has the write switch ON, the record says off/);
        deployed.set(on);
      }
    }));
}

test('local: the write switch adds the store variables to the start command, and off removes them', () =>
  fixture('local', async ({ run, read, directory }) => {
    const start = async (...args) => {
      const result = await run('install', ...args);
      assert.equal(result.code, 0, result.text);
      return result.text.split('\n').find(line => line.startsWith('start: '));
    };
    assert.doesNotMatch(await start('--port', '8797', '--store', join(directory, 'm.db')), /PF_MANAGEMENT_WRITES/);
    const on = await start('--writes', 'on');
    const { storeId, generation } = await read();
    assert.ok(on.includes(` PF_MANAGEMENT_WRITES=test-change PF_MANAGEMENT_STORE_ID=${storeId} PF_MANAGEMENT_GENERATION=${generation} `), on);
    assert.equal(await start(), on);
    assert.doesNotMatch(await start('--writes', 'off'), /PF_MANAGEMENT_WRITES/);
  }));

for (const host of ['cloudflare', 'bunny', 'local']) {
  test(`${host}: a write switch in the record that is not true or false stops each command`, () =>
    fixture(host, async ({ state, run, edit, directory }) => {
      const args = host === 'local' ? ['--port', '8797', '--store', join(directory, 'm.db')] : [];
      assert.equal((await run('install', ...args)).code, 0);
      for (const value of ['off', 'false', 'true', 0, 1, null, {}]) {
        await edit(record => { record.writes = value; });
        state.calls.length = 0;
        for (const verb of host === 'local' ? ['install', 'upgrade'] : ['install', 'upgrade', 'status']) {
          const refused = await run(verb);
          assert.equal(refused.code, 2, refused.text);
          assert.match(refused.text, /"writes" value that is not true or false/);
          assert.doesNotMatch(refused.text, /^start: /m);
        }
        assert.deepEqual(state.calls, []);
      }
    }));
}

test('only true turns the switch on in each writer of it', () => {
  const base = { origin: 'http://localhost:8797', storePath: '/nowhere/m.db', storeId: 'a', generation: 1 };
  for (const writes of ['off', 'false', 'true', 1, {}]) {
    assert.equal(switchText({ writes }), 'write switch: off');
    assert.doesNotMatch(startCommand({ ...base, writes }), /PF_MANAGEMENT_WRITES/);
    assert.equal(bunnyEnvironment({ ...base, writes }).at(-1).value, 'off');
    assert.ok(!workerBindings({ ...base, databaseId: 'd', writes }).some(binding => binding.name === NAME));
  }
  assert.equal(switchText({ writes: true }), 'write switch: on');
  assert.match(startCommand({ ...base, writes: true }), /PF_MANAGEMENT_WRITES=test-change/);
  assert.equal(bunnyEnvironment({ ...base, writes: true }).at(-1).value, 'test-change');
});

const ORDER = ['PF_MANAGEMENT_ORIGIN', 'PF_MANAGEMENT_STORE_ID', 'PF_MANAGEMENT_GENERATION'];

test('bunny: off is sent before all other variables, and on after all of them', () => fixture('bunny', async ({ run, sends }) => {
  const variables = () => sends.filter(name => !name.startsWith('PF_MANAGEMENT_DB_'));
  assert.equal((await run('install')).code, 0);
  assert.deepEqual(variables(), [NAME, ...ORDER, 'code', 'publish']);
  sends.length = 0;
  assert.equal((await run('install', '--writes', 'on')).code, 0);
  assert.deepEqual(variables(), [NAME, ...ORDER, 'code', 'publish', NAME, 'publish']);
  sends.length = 0;
  const off = await run('install', '--writes', 'off');
  assert.deepEqual(variables(), [NAME, 'publish']);
  assert.match(off.text, /other places can be later\. "suspend --tenant T --site S" stops new writes/);
}));

// The variables of a Bunny script are live one by one, so a stop leaves old code with a mix of old and
// new values. Two stores and two configurations that differ in each value, stopped after each send.
// The driver has writes on, so that only the writer row can refuse.
test('bunny: each mix of old and new variables writes the matching store or refuses', async () => {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const make = async (host, storeId, generation) => {
    const db = new DatabaseSync(':memory:');
    db.exec(schema);
    const fetcher = fakePipeline(db);
    const driver = writingBunnyDriver({ endpoint: `https://${host}/v2/pipeline`, token: 'token-' + host, fetcher });
    const writers = managementStore(driver, { storeId, generation: 1 }).writers;
    await writers.initialize({ claimId: randomUUID(), actor: 'test' });
    if (generation === 2) await writers.advance({ claimId: randomUUID(), actor: 'test', phase: 'active' });
    return { host, db, fetcher, storeId, generation };
  };
  const names = ['PF_MANAGEMENT_DB_URL', 'PF_MANAGEMENT_DB_TOKEN', ...ORDER.slice(1)];
  // One store of another install, and one of the same install at the next generation.
  for (const [storeId, generation] of [['store-b', 1], ['store-a', 2]]) {
    const stores = [await make('old.lite.bunnydb.net', 'store-a', 1), await make('new.lite.bunnydb.net', storeId, generation)];
    const config = ({ host, storeId, generation }) => ({ PF_MANAGEMENT_DB_URL: `libsql://${host}`,
      PF_MANAGEMENT_DB_TOKEN: 'token-' + host, PF_MANAGEMENT_STORE_ID: storeId, PF_MANAGEMENT_GENERATION: String(generation) });
    const [before, after] = stores.map(config);
    const fetcher = (url, init) => {
      const target = stores.find(item => item.host === new URL(url).hostname);
      if (init.headers.authorization !== 'Bearer token-' + target.host) return Promise.resolve(new Response('no', { status: 401 }));
      return target.fetcher(url, init);
    };
    const written = [];
    for (let stop = 0; stop <= names.length; stop++) {
      const values = { ...before };
      for (const name of names.slice(0, stop)) values[name] = after[name];
      const rows = () => stores.map(item => item.db.prepare('SELECT count(*) AS n FROM tenants').get().n);
      const had = rows();
      const driver = writingBunnyDriver({ endpoint: `${values.PF_MANAGEMENT_DB_URL.replace('libsql:', 'https:')}/v2/pipeline`,
        token: values.PF_MANAGEMENT_DB_TOKEN, fetcher });
      const createStore = serviceStore({ storeId: values.PF_MANAGEMENT_STORE_ID, generation: values.PF_MANAGEMENT_GENERATION });
      try { await createStore(driver).tenants.add({ claimId: randomUUID(), actor: 'test', tenant: 't' + stop }); }
      catch { /* refused */ }
      const changed = rows().map((n, index) => n - had[index]);
      // Only a complete configuration writes, and only the store that it names.
      const wanted = stores.map(item => Number(Object.entries(config(item)).every(([name, value]) => values[name] === value)));
      assert.deepEqual(changed, wanted, `stop after ${stop} sends`);
      written.push(changed.join());
    }
    assert.ok(written.includes('1,0') && written.includes('0,1') && written.includes('0,0'), written.join(' '));
  }
});

test('cloudflare: a binding to another database is red for status and for --writes off', () => fixture('cloudflare', async ({ state, run }) => {
  assert.equal((await run('install', '--writes', 'on')).code, 0);
  const [script] = state.scripts.values();
  script.bindings.find(binding => binding.type === 'd1').id = 'another-database';
  for (const args of [['status'], ['install', '--writes', 'off']]) {
    const result = await run(...args);
    assert.equal(result.code, 3, result.text);
    assert.match(result.text, /or another database/);
  }
}));

test('bunny: "on" is not sent when the code that is read back is not the code that was sent', () => fixture('bunny', async ({ state, run, sends }) => {
  assert.equal((await run('install')).code, 0);
  state.tamper = 'other code';
  sends.length = 0;
  const result = await run('install', '--writes', 'on');
  assert.notEqual(result.code, 0, result.text);
  assert.ok(sends.includes('publish'), sends.join(' '));
  // Only the "off" before the code.
  assert.ok(!sends.slice(sends.indexOf('code')).includes(NAME), sends.join(' '));
  assert.equal([...state.scripts.values()][0].variables.get(NAME), 'off');
}));

// The answer of a running service to a write with no token.
const gate = { 'x-content-type-options': 'nosniff' };
const takes = (headers = gate) => new Response('{"error":{"kind":"unauthorized"}}', { status: 401, headers });
const takesNone = (headers = gate) => new Response('{"error":{"kind":"not_found"}}', { status: 404, headers });
const isProbe = (url, init) => url.endsWith('/operations') && init?.method === 'POST' && !init.headers?.authorization;

for (const host of ['cloudflare', 'bunny']) {
  test(`${host}: a service that goes on taking writes is not said to be off`, () => fixture(host, async ({ run, hooks }) => {
    assert.equal((await run('install', '--writes', 'on')).code, 0);
    let reads = 0;
    hooks.answer = (url, init) => isProbe(url, init) ? (reads++, takes()) : undefined;
    const off = await run('install', '--writes', 'off');
    assert.equal(off.code, 3, off.text);
    assert.equal(reads, WAIT_READS);
    assert.doesNotMatch(off.text, /^write switch: off$/m);
    assert.match(off.text, /^not confirmed: the record says off, and the running service did not show it\. Writes can still be on/m);
    assert.match(off.text, /"suspend --tenant T --site S"/);
    const status = await run('status');
    assert.equal(status.code, 3, status.text);
    assert.match(status.text, /^write switch: RED\. One read, from one place: the running service has it on, the record says off\.$/m);
    hooks.answer = (url, init) => isProbe(url, init) ? new Response('<p>no</p>', { status: 404 }) : undefined;
    const unknown = await run('status');
    assert.equal(unknown.code, 3, unknown.text);
    assert.match(unknown.text, /^write switch: not confirmed\. The running service did not show it in one read, from one place\.$/m);
    hooks.answer = undefined;
    assert.equal((await run('status')).code, 0, 'the control');
  }));

  // An edge of the provider can answer for some seconds in place of the service (#3958).
  test(`${host}: a reply that the service did not send shows no switch state`, () => fixture(host, async ({ run, hooks }) => {
    const unshown = /^write switch: not confirmed\. The running service did not show it in one read, from one place\.$/m;
    for (const [writes, edge] of [['off', takesNone], ['on', takes]]) {
      hooks.answer = undefined;
      assert.equal((await run('install', '--writes', writes)).code, 0);
      hooks.answer = (url, init) => isProbe(url, init) ? edge({}) : undefined;
      const status = await run('status');
      assert.equal(status.code, 3, status.text);
      assert.match(status.text, unshown);
      hooks.answer = (url, init) => isProbe(url, init) ? edge() : undefined;
      assert.equal((await run('status')).code, 0, 'the control: the same reply from the service');
    }
  }));

  // An old copy answered 4.3 seconds after "off" was reported, after five good replies (#4003).
  test(`${host}: an old copy that answers late starts the quiet time again`, () => fixture(host, async ({ run, hooks }) => {
    assert.equal((await run('install', '--writes', 'on')).code, 0);
    let reads = 0, quietTime = 0, connections = new Set();
    hooks.answer = (url, init) => {
      if (!isProbe(url, init)) return undefined;
      connections.add(init.headers?.connection);
      if (++reads !== 6) return takesNone();
      quietTime = 0;
      return takes();
    };
    const off = await run.at({ sleep: async ms => { quietTime += ms; } }, 'install', '--writes', 'off');
    assert.equal(off.code, 0, off.text);
    // With reads that take no time, the gaps alone give the quiet time.
    assert.equal(reads, 6 + QUIET_MS / QUIET_GAP_MS + 1);
    assert.ok(quietTime > 2 * 14_100, String(quietTime));
    assert.deepEqual([...connections], ['close']);
    assert.match(off.text, /An old copy of the service can still answer .*"suspend --tenant T --site S"/);
  }));

  test(`${host}: a service that does not show "on" is not confirmed`, () => fixture(host, async ({ run, hooks }) => {
    assert.equal((await run('install')).code, 0);
    hooks.answer = (url, init) => isProbe(url, init) ? takesNone() : undefined;
    for (const args of [['install', '--writes', 'on'], ['upgrade']]) {
      const result = await run(...args);
      assert.equal(result.code, 3, result.text);
      assert.match(result.text, /^not confirmed: the running service did not show that it takes writes/m);
    }
  }));
}

// A Bunny script has a draft and a published release, and a publish takes the draft.
const bunnyScript = state => [...state.scripts.values()][0];

test('bunny: a changed draft is not published by --writes off, and a repeat of install replaces it', () =>
  fixture('bunny', async ({ state, run, sends }) => {
    assert.equal((await run('install', '--writes', 'on')).code, 0);
    const script = bunnyScript(state), published = script.published;
    script.code = 'another draft';
    sends.length = 0;
    const off = await run('install', '--writes', 'off');
    assert.equal(off.code, 3, off.text);
    assert.match(off.text, /^not confirmed: the draft of the script is not the recorded code.*nothing was published/m);
    assert.match(off.text, /Writes can still be on/);
    assert.match(off.text, /"suspend --tenant T --site S"/);
    assert.doesNotMatch(off.text, /^write switch: off$/m);
    assert.deepEqual(sends, [NAME]);
    assert.deepEqual([script.code, script.published], ['another draft', published]);
    assert.equal(script.liveVariables.get(NAME), 'test-change', 'the running service still has the switch');
    const status = await run('status');
    assert.match(status.text, /^code: RED\. The draft of the script/m);
    const again = await run('install');
    assert.equal(again.code, 0, again.text);
    assert.equal(script.code, published);
    assert.equal(script.liveVariables.get(NAME), 'off');
  }));

test('bunny: a draft that changes between its read and the publish is named and exits 3', () =>
  fixture('bunny', async ({ state, run, hooks }) => {
    assert.equal((await run('install', '--writes', 'on')).code, 0);
    const script = bunnyScript(state);
    hooks.after = url => { if (url.endsWith('/code')) script.code = 'another draft'; };
    const off = await run('install', '--writes', 'off');
    assert.equal(script.published, 'another draft');
    assert.equal(off.code, 3, off.text);
    assert.match(off.text, /^not confirmed: the published code is not the recorded code.*Writes may be on.*not known/m);
    assert.match(off.text, /"suspend --tenant T --site S"/);
    assert.doesNotMatch(off.text, /^write switch: off/m);
    assert.doesNotMatch(off.text, /Only the write switch was sent/);
  }));

test('bunny: --writes off says "only the write switch" only when it sent no publish', () =>
  fixture('bunny', async ({ run }) => {
    assert.equal((await run('install', '--writes', 'on')).code, 0);
    const off = await run('install', '--writes', 'off');
    assert.equal(off.code, 0, off.text);
    assert.match(off.text, /^write switch: off$/m);
    assert.doesNotMatch(off.text, /Only the write switch was sent/);
  }));

test('bunny: a draft that changes while "on" is sent is not published', () =>
  fixture('bunny', async ({ state, run, hooks }) => {
    assert.equal((await run('install')).code, 0);
    const script = bunnyScript(state), published = script.published;
    hooks.after = url => {
      if (url.endsWith('/variables') && script.variables.get(NAME) === 'test-change') script.code = 'another draft';
    };
    const on = await run('install', '--writes', 'on');
    assert.notEqual(on.code, 0, on.text);
    assert.equal(script.published, published);
    assert.equal(script.variables.get(NAME), 'off');
    assert.match(on.text, /^not confirmed: writes may be on\..*"suspend.*"install --writes off"/m);
  }));

test('bunny: a last read of the published code that fails sends "off" again and says what is not known', () =>
  fixture('bunny', async ({ state, run, hooks }) => {
    assert.equal((await run('install')).code, 0);
    const script = bunnyScript(state);
    let lost = false;
    hooks.after = url => { if (url.endsWith('/publish') && script.variables.get(NAME) === 'test-change') lost = true; };
    hooks.answer = url => {
      // Each try of the read, so that a second try does not get it.
      return lost && url.endsWith('/releases/active') ? new Response(null, { status: 500 }) : undefined;
    };
    const on = await run('install', '--writes', 'on');
    assert.notEqual(on.code, 0, on.text);
    assert.equal(script.liveVariables.get(NAME), 'off', 'the running service has the switch off again');
    assert.match(on.text, /^not confirmed: writes may be on\./m);
  }));

test('bunny: "on" is not sent over a draft that changed after the publish', () =>
  fixture('bunny', async ({ state, run, hooks }) => {
    assert.equal((await run('install')).code, 0);
    const script = bunnyScript(state), published = script.published;
    let sentOn = false;
    hooks.after = url => {
      if (url.endsWith('/releases/active')) script.code = 'another draft';
      if (script.variables.get(NAME) === 'test-change') sentOn = true;
    };
    const on = await run('install', '--writes', 'on');
    assert.notEqual(on.code, 0, on.text);
    assert.equal(sentOn, false);
    assert.equal(script.variables.get(NAME), 'off');
    assert.equal(script.published, published);
  }));

test('bunny: a draft that changes before the publish of "on" stops the install', () =>
  fixture('bunny', async ({ state, run, hooks }) => {
    assert.equal((await run('install')).code, 0);
    const script = bunnyScript(state);
    hooks.after = url => { if (url.endsWith('/code') && script.release) script.code = 'another draft'; };
    const on = await run('install', '--writes', 'on');
    assert.notEqual(on.code, 0, on.text);
    assert.match(on.text, /deployed_digest_mismatch/);
  }));

test('bunny: a publish that takes nothing leaves other code live, and "on" is not sent over it', () =>
  fixture('bunny', async ({ state, run, hooks, sends }) => {
    assert.equal((await run('install')).code, 0);
    const script = bunnyScript(state);
    script.published = 'other code';
    hooks.answer = url => url.endsWith('/publish') ? new Response(null, { status: 204 }) : undefined;
    const status = await run('status');
    assert.equal(status.code, 3, status.text);
    assert.match(status.text, /^code: RED\. The deployed code/m);
    sends.length = 0;
    const on = await run('install', '--writes', 'on');
    assert.notEqual(on.code, 0, on.text);
    assert.ok(!sends.slice(sends.indexOf('code')).includes(NAME), sends.join(' '));
    assert.equal(script.variables.get(NAME), 'off');
  }));

// The start check of each hosted service (A5). A read route asks it through auth.lookup.
test('bunny: the wait for the running service ends after 2 minutes', () =>
  fixture('bunny', async ({ run, hooks }) => {
    assert.equal((await run('install', '--writes', 'on')).code, 0);
    // Each read of the running service takes 50 seconds of the clock of the installer.
    let clock = Date.parse('2026-01-01T00:00:00Z'), reads = 0;
    hooks.answer = url => {
      if (!url.includes('/tenants/pf-check/')) return undefined;
      reads++;
      clock += 50_000;
      return takes();
    };
    let sleeps = 0;
    const ports = { clock: () => clock, sleep: async () => { sleeps++; } };
    const off = await run.at(ports, 'install', '--writes', 'off');
    assert.equal(off.code, 3, off.text);
    assert.equal(reads, 3);
    assert.ok(sleeps < 10, `${sleeps} waits after the time was over`);
  }));

// A time sync or a laptop that wakes moves the wall clock. The quiet time is not counted by it.
for (const [way, jump] of [['forward', 60_000], ['back', -60_000]]) {
  test(`bunny: a wall clock that jumps ${way} does not change the quiet time`, () =>
    fixture('bunny', async ({ run, hooks }) => {
      assert.equal((await run('install', '--writes', 'on')).code, 0);
      let wall = Date.parse('2026-01-01T00:00:00Z'), passed = 0, reads = 0;
      hooks.answer = (url, init) => {
        if (!isProbe(url, init)) return undefined;
        if (++reads === 10) wall += jump;
        return takesNone();
      };
      const off = await run.at({ now: () => new Date(wall).toISOString(), clock: () => passed,
        sleep: async ms => { passed += ms; } }, 'install', '--writes', 'off');
      assert.equal(off.code, 0, off.text);
      assert.equal(reads, QUIET_MS / QUIET_GAP_MS + 1);
      assert.ok(passed >= QUIET_MS, String(passed));
    }));
}

test('the service store refuses a read of another store, another generation and a store with no writer', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
  const driver = writingBunnyDriver({ endpoint: 'https://a.lite.bunnydb.net/v2/pipeline', token: 't', fetcher: fakePipeline(db) });
  const lookup = (storeId, generation) => serviceStore({ storeId, generation })(driver).auth.lookup('0'.repeat(64));
  await assert.rejects(lookup('store-a', '1'), /wrong_store/, 'no writer row');
  await managementStore(driver, { storeId: 'store-a', generation: 1 }).writers.initialize({ claimId: randomUUID(), actor: 'test' });
  assert.equal(await lookup('store-a', '1') ?? null, null, 'the control');
  await assert.rejects(lookup('store-b', '1'), /wrong_store/);
  await assert.rejects(lookup('store-a', '2'), /wrong_store/);
  db.close();
});

// The start check is kept once it passed. So the writer row in each write is what stops a running service.
test('bunny: a running service writes nothing after the generation of its store moves', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
  const driver = writingBunnyDriver({ endpoint: 'https://a.lite.bunnydb.net/v2/pipeline', token: 't', fetcher: fakePipeline(db) });
  const writers = managementStore(driver, { storeId: 'store-a', generation: 1 }).writers;
  await writers.initialize({ claimId: randomUUID(), actor: 'test' });
  db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO sites (tenant, id) VALUES ('t', 's')");
  const service = serviceStore({ storeId: 'store-a', generation: '1' })(driver);
  const enroll = () => service.enrollments.set({ claimId: randomUUID(), actor: 'op', tenant: 't', site: 's',
    adminOrigin: 'https://wp.example', state: 'active', expectedRevision: 0 });
  await service.auth.lookup('0'.repeat(64));
  await writers.advance({ claimId: randomUUID(), actor: 'test', phase: 'active' });
  assert.equal((await enroll()).kind, 'refused');
  db.close();
});

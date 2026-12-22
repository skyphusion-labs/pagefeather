// The write switch of the owner, "manage install --writes on|off" (#3927). The providers are
// simulated. Plain node:test, so the mutation runner can run it too.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { runManage } from './install/command.mjs';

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
  const run = async (verb, ...args) => {
    let text = '';
    try {
      const code = await runManage([verb, '--provider', provider, '--record', path, ...args], environments[provider] ?? {},
        { out: line => { text += line + '\n'; } }, { store, fetchImpl: cloud.fetchImpl, sleep: async () => {} });
      return { code, text };
    } catch (error) { return { code: error.exitCode ?? 1, text: text + error.message }; }
  };
  const read = async () => JSON.parse(await readFile(path, 'utf8'));
  const hostedWrites = on => { store = cloud.storeWith({ cloudflare: on, bunny: on }); };
  try { await body({ state: cloud.state, run, read, directory, hostedWrites }); }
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

  test(`${host}: with hosted writes off, install does not change the write switch`, () =>
    fixture(host, async ({ run, read, hostedWrites }) => {
      assert.equal((await run('install', '--writes', 'on')).code, 0);
      hostedWrites(false);
      for (const value of ['on', 'off']) {
        const refused = await run('install', '--writes', value);
        assert.equal(refused.code, 2);
        assert.match(refused.text, /hosted_writes_off/);
      }
      assert.equal((await read()).writes, true);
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
        assert.match(red.text, host === 'bunny' ? /another PF_MANAGEMENT_WRITES/ : /another write switch/);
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

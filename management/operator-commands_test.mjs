// The commands that add a tenant, a principal and a site, local status, and the operator commands on a
// hosted install (#3867). The providers are simulated; each has a real SQLite database behind it.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runManage } from './install/command.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';

const where = ['--tenant', 't', '--site', 's'];
const grant = [...where, '--principal', 'p', '--action', 'packages.write'];

async function world(provider) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-commands-'));
  const record = join(directory, 'record.json');
  const cloud = fakeCloud();
  const env = { cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture', CLOUDFLARE_ACCOUNT_ID: 'account' },
    bunny: { BUNNYNET_API_KEY: 'fixture' }, local: {} }[provider];
  const lines = [];
  // writes: whether the hosted providers take writes. sleep runs during the wait of a read-back.
  const run = async (args, { writes = true, sleep = async () => {} } = {}) => {
    lines.length = 0;
    let code, message = '';
    try {
      code = await runManage([...args, '--provider', provider, '--record', record], env,
        { out: line => lines.push(line) }, { store: cloud.storeWith({ cloudflare: writes, bunny: writes }),
          fetchImpl: cloud.fetchImpl, sleep, terminal: true });
    } catch (error) { code = error.exitCode; message = error.message; }
    return { code, message, text: lines.join('\n') };
  };
  return { cloud, run, done: () => rm(directory, { recursive: true }) };
}

const ok = result => { assert.equal(result.code, 0, result.message || result.text); return result.text; };
const refused = (result, pattern) => { assert.equal(result.code, 2, result.message || result.text); assert.match(result.message, pattern); };

async function withSite(provider, body) {
  const w = await world(provider);
  try {
    ok(await w.run(['install']));
    ok(await w.run(['tenant', 'add', '--tenant', 't']));
    ok(await w.run(['principal', 'add', '--tenant', 't', '--principal', 'p']));
    ok(await w.run(['site', 'add', ...where]));
    await body(w);
  } finally { await w.done(); }
}

test('the add commands add, and a second add is refused', () => withSite('local', async w => {
  assert.match(ok(await w.run(['site', 'list', '--tenant', 't'])), /^site s$/);
  refused(await w.run(['tenant', 'add', '--tenant', 't']), /there already/);
  refused(await w.run(['principal', 'add', '--tenant', 'none', '--principal', 'p']), /tenant does not exist/);
  refused(await w.run(['site', 'add', ...where]), /there already/);
}));

test('list shows the grants of the site', () => withSite('local', async w => {
  ok(await w.run(['grant', 'add', ...grant]));
  assert.match(ok(await w.run(['list', ...where])), /grant p packages\.write: this site/);
}));

const pair = text => text.match(/audit: count (\d+), full ([a-f0-9]{64})/).slice(1);

test('local status is red for a changed pair', () => withSite('local', async w => {
  const [count, full] = pair(ok(await w.run(['status'])));
  assert.match(ok(await w.run(['status', '--audit-count', count, '--audit-full', full])), /rows of the kept pair/);
  const wrong = await w.run(['status', '--audit-count', count, '--audit-full', '0'.repeat(64)]);
  assert.equal(wrong.code, 3, wrong.message || wrong.text);
  assert.match(wrong.text, /audit: RED/);
}));

test('a kept pair needs both values', () => withSite('local', async w => {
  refused(await w.run(['status', '--audit-count', '1']), /are a pair/);
  refused(await w.run(['status', '--audit-full', '0'.repeat(64)]), /are a pair/);
}));

for (const host of ['cloudflare', 'bunny']) {
  test(`writes off refuses a write before any provider call (simulated ${host})`, () => withSite(host, async w => {
    w.cloud.state.calls.length = 0;
    refused(await w.run(['tenant', 'add', '--tenant', 'u'], { writes: false }), /hosted_writes_off/);
    refused(await w.run(['policy', ...where, '--self-confirm', 'yes'], { writes: false }), /hosted_writes_off/);
    assert.deepEqual(w.cloud.state.calls, []);
  }));

  test(`commands that only read work with writes off (simulated ${host})`, () => withSite(host, async w => {
    assert.match(ok(await w.run(['site', 'list', '--tenant', 't'], { writes: false })), /^site s$/);
    assert.match(ok(await w.run(['list', ...where], { writes: false })), /enrollment: none/);
    assert.match(ok(await w.run(['policy', ...where], { writes: false })), /no policy/);
  }));
}

// N9: the reply says done and the grant is there again when the command reads it back.
test('grant remove is not confirmed while the grant is there (simulated bunny)', () => withSite('bunny', async w => {
  ok(await w.run(['grant', 'add', ...grant]));
  const [{ db }] = w.cloud.state.databases.values();
  const lost = await w.run(['grant', 'remove', ...grant], { sleep: async () => {
    db.exec("INSERT INTO grants (tenant, principal, site, action) VALUES ('t', 'p', 's', 'packages.write')");
  } });
  assert.equal(lost.code, 3, lost.message || lost.text);
  assert.match(lost.text, /not confirmed/);
  // The control: the same command with the write kept.
  assert.doesNotMatch(ok(await w.run(['grant', 'remove', ...grant])), /not confirmed/);
}));

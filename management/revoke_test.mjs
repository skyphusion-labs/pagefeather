// The Bunny database limits and the end of service store tokens (#3866, #3870). The provider is
// simulated. Plain node:test, so the mutation runner can run it too.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apiClient } from './install/api.mjs';
import { parseManage, runManage } from './install/command.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { installName } from './install/record.mjs';

const KEY = 'fixture-account-key';

// Output lines and provider calls go into one list, so that their order can be tested.
async function fixture(body) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-revoke-'));
  const cloud = fakeCloud();
  const events = [], bodies = [];
  const fetchImpl = (url, init = {}) => {
    const { pathname } = new URL(url);
    events.push(`call ${init.method ?? 'GET'} ${pathname}`);
    if (init.method === 'POST' && pathname === '/database/v2/databases') bodies.push(JSON.parse(init.body));
    return cloud.fetchImpl(url, init);
  };
  const run = async (verb, ...args) => {
    events.length = 0;
    let text = '';
    const out = line => { text += line + '\n'; events.push(`out ${line}`); };
    try {
      const code = await runManage([verb, '--provider', 'bunny', '--record', join(directory, 'record.json'), ...args],
        { BUNNYNET_API_KEY: KEY }, { out }, { store: cloud.store, fetchImpl, sleep: async () => {} });
      return { code, text };
    } catch (error) { return { code: error.exitCode ?? 1, text: text + error.message }; }
  };
  const sent = part => events.filter(event => event.startsWith('call ') && event.endsWith(part)).length;
  const warnedFirst = () => {
    const warned = events.findIndex(event => event.startsWith('out warning: ') && event.includes('every database in the account'));
    return warned >= 0 && warned < events.findIndex(event => event.endsWith('/auth/revoke'));
  };
  // The service token is the one in the secrets of the script. The provider also holds operator tokens.
  const serviceToken = () => [...cloud.state.scripts.values()][0].secrets.get('PF_MANAGEMENT_DB_TOKEN');
  const valid = token => [...cloud.state.databases.values()][0].tokens.has(token);
  try { await body({ cloud, state: cloud.state, run, sent, warnedFirst, serviceToken, valid, bodies }); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

const create = (cloud, name, extra = {}) => cloud.fetchImpl('https://api.bunny.net/database/v2/databases', { method: 'POST',
  body: JSON.stringify({ name, storage_region: 'us-east-1', primary_regions: ['NY'], replicas_regions: [], ...extra }) });

test('a database name has at most 16 characters', async () => {
  for (let round = 0; round < 20; round++) assert.equal(installName().length, 16);
  const cloud = fakeCloud();
  assert.equal((await create(cloud, 'a'.repeat(17))).status, 400);
  assert.equal((await create(cloud, installName())).status, 201);
});

test('the simulated provider refuses an unknown region', async () => {
  const cloud = fakeCloud();
  for (const wrong of [{ storage_region: 'eu-central-1' }, { primary_regions: ['XX'] }, { replicas_regions: ['XX'] }]) {
    assert.equal((await create(cloud, 'x', wrong)).status, 400, JSON.stringify(wrong));
  }
  assert.equal(cloud.state.databases.size, 0);
  assert.equal((await create(cloud, 'x', { replicas_regions: ['DE'] })).status, 201);
});

test('install makes the database in the default regions, with no replica', () => fixture(async ({ run, bodies }) => {
  assert.equal((await run('install')).code, 0);
  assert.equal(bodies.length, 1);
  assert.deepEqual([bodies[0].storage_region, bodies[0].primary_regions, bodies[0].replicas_regions], ['us-east-1', ['NY'], []]);
}));

test('a wrong region shows the refusal text of the provider', () => fixture(async ({ state, run, bodies }) => {
  const wrong = await run('install', '--storage-region', 'eu-central-1');
  assert.equal(wrong.code, 2, wrong.text);
  assert.match(wrong.text, /HTTP 400\). Nothing was made\. The provider said: .*eu-central-1.*is not supported/);
  assert.equal(state.databases.size, 0);
  // Control: the owner chooses another region that the provider takes.
  const right = await run('install', '--region', 'DE');
  assert.equal(right.code, 0, right.text);
  assert.deepEqual(bodies.at(-1).primary_regions, ['DE']);
}));

test('a refusal text is shown only when asked, and holds no credential', async () => {
  const refusing = () => apiClient({ base: 'https://provider.invalid', headers: { AccessKey: KEY }, sleep: async () => {},
    fetchImpl: async () => new Response(`no\u001b[2J ${KEY} ${'x'.repeat(500)}`, { status: 400 }) });
  const shown = await refusing()('POST', '/things', { reason: true }).catch(error => error.said);
  assert.match(shown, /^no \[2J \[redacted\] x+$/);
  assert.equal(shown.length, 300);
  assert.equal(await refusing()('POST', '/things').catch(error => error.said), '');
});

test('the version 2 API has no auth/invalidate', () => fixture(async ({ cloud, state, run }) => {
  await run('install');
  const [key] = state.databases.keys();
  const old = await cloud.fetchImpl(`https://api.bunny.net/database/v2/databases/${key}/auth/invalidate`, { method: 'POST' });
  assert.equal(old.status, 404);
}));

test('remove without the option sends no revoke and says that the token is valid', () => fixture(async ({ state, run, sent, serviceToken, valid }) => {
  await run('install');
  const token = serviceToken();
  const kept = await run('remove');
  assert.equal(kept.code, 3, kept.text);
  assert.match(kept.text, /not confirmed: the service store token is still valid/);
  assert.match(kept.text, /every database in the account/);
  assert.equal(sent('/auth/revoke'), 0);
  assert.ok(valid(token));
  assert.equal(state.scripts.size, 0);
}));

test('remove with the option warns before it revokes', () => fixture(async ({ run, sent, warnedFirst, serviceToken, valid }) => {
  await run('install');
  const token = serviceToken();
  const removed = await run('remove', '--revoke-store-tokens');
  assert.equal(removed.code, 0, removed.text);
  assert.equal(sent('/auth/revoke'), 1);
  assert.ok(warnedFirst());
  assert.ok(!valid(token));
  // The record knows that the token ended.
  const again = await run('remove');
  assert.equal(again.code, 0, again.text);
  assert.doesNotMatch(again.text, /still valid/);
}));

test('a deleted database needs no revoke', () => fixture(async ({ state, run, sent }) => {
  await run('install');
  const removed = await run('remove', '--delete-store');
  assert.equal(removed.code, 0, removed.text);
  assert.match(removed.text, /needs no revoke/);
  assert.equal(sent('/auth/revoke'), 0);
  assert.equal(state.databases.size, 0);
}));

test('a database that is not deleted leaves a token that is valid', () => fixture(async ({ state, run }) => {
  await run('install');
  state.refuseWrite.add(`DELETE /databases/${[...state.databases.keys()][0]}`);
  const removed = await run('remove', '--delete-store');
  assert.equal(removed.code, 3, removed.text);
  assert.match(removed.text, /still valid, because its database is not deleted/);
}));

test('a rotation revokes only with the option', () => fixture(async ({ run, sent, warnedFirst, serviceToken, valid }) => {
  await run('install');
  const first = serviceToken();
  const plain = await run('upgrade', '--rotate-store-credential');
  assert.equal(plain.code, 3, plain.text);
  assert.match(plain.text, /the old service store token is still valid/);
  assert.equal(sent('/auth/revoke'), 0);
  const second = serviceToken();
  assert.notEqual(second, first);
  assert.ok(valid(first) && valid(second), 'the old token stays valid');
  const ended = await run('upgrade', '--rotate-store-credential', '--revoke-store-tokens');
  assert.equal(ended.code, 0, ended.text);
  assert.ok(warnedFirst());
  assert.ok(!valid(first) && !valid(second) && valid(serviceToken()));
}));

test('the new options are refused where they do not apply', () => {
  for (const argv of [['remove', '--provider', 'cloudflare', '--revoke-store-tokens'],
    ['install', '--provider', 'cloudflare', '--region', 'NY'], ['install', '--provider', 'cloudflare', '--storage-region', 'x'],
    ['upgrade', '--provider', 'bunny', '--revoke-store-tokens'],
    ['remove', '--provider', 'bunny', '--delete-store', '--revoke-store-tokens']]) {
    assert.throws(() => parseManage(argv), error => error.exitCode === 2, argv.join(' '));
  }
});

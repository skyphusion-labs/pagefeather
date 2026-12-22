// The Bunny database limits and the end of service store tokens (#3866, #3870). The provider is
// simulated. Plain node:test, so the mutation runner can run it too.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apiClient } from './install/api.mjs';
import { parseManage, runManage } from './install/command.mjs';
import { REVOKE_DELAY_READS, fakeCloud } from './fixtures/fake-providers.mjs';
import { installName } from './install/record.mjs';
import { freshOf } from './fixtures/fake-providers.mjs';

const KEY = 'fixture-account-key';

// Output lines and provider calls go into one list, so that their order can be tested.
async function fixture(body) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-revoke-'));
  const cloud = fakeCloud();
  const events = [], bodies = [], sleeps = [];
  const atDelete = [];
  const fetchImpl = (url, init = {}) => {
    const { pathname } = new URL(url);
    // What the database still took when its delete was sent.
    if (init.method === 'DELETE' && pathname.startsWith('/database/')) atDelete.push([...[...cloud.state.databases.values()][0].tokens]);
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
        { BUNNYNET_API_KEY: KEY }, { out }, { store: cloud.store, fetchImpl, freshImpl: freshOf(fetchImpl), sleep: async ms => { sleeps.push(ms); } });
      return { code, text };
    } catch (error) { return { code: error.exitCode ?? 1, text: text + error.message }; }
  };
  const sent = part => events.filter(event => event.startsWith('call ') && event.endsWith(part)).length;
  const at = start => events.findIndex(event => event.startsWith(start));
  // The service token is the one in the secrets of the script. The provider also holds operator tokens.
  const serviceToken = () => [...cloud.state.scripts.values()][0].secrets.get('PF_MANAGEMENT_DB_TOKEN');
  const valid = token => {
    const database = [...cloud.state.databases.values()][0];
    return database.tokens.has(token) && !database.ending?.tokens.has(token);
  };
  try { await body({ cloud, state: cloud.state, run, sent, at, serviceToken, valid, bodies, sleeps, events, atDelete }); }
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

test('the simulated provider takes the old token for some reads after a revoke', () => fixture(async ({ cloud, state, run }) => {
  await run('install');
  const [key] = state.databases.keys();
  const api = `https://api.bunny.net/database/v2/databases/${key}`;
  const { token } = await (await cloud.fetchImpl(`${api}/auth/generate`, { method: 'PUT' })).json();
  const read = async () => (await cloud.fetchImpl(`https://${key.replace('_', '-')}-fake.lite.bunnydb.net/v2/pipeline`,
    { headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ requests: [{ batch: { steps: [] } }] }) })).status;
  assert.equal((await cloud.fetchImpl(`${api}/auth/revoke`, { method: 'POST' })).status, 200);
  const statuses = [];
  for (let round = 0; round <= REVOKE_DELAY_READS; round++) statuses.push(await read());
  assert.deepEqual(statuses, [...Array(REVOKE_DELAY_READS).fill(200), 401]);
}));

test('remove revokes and reads the refusal before it deletes the database', () => fixture(async ({ state, run, sent, serviceToken, sleeps, atDelete }) => {
  await run('install');
  const token = serviceToken();
  sleeps.length = 0;
  const removed = await run('remove', '--delete-store');
  assert.equal(removed.code, 0, removed.text);
  assert.equal(sent('/auth/revoke'), 1);
  assert.match(removed.text, /ended, and the database refused it/);
  // The reads of the token are one second apart, as are the two reads that prove each of the three deletes.
  assert.equal(sleeps.filter(ms => ms === 1000).length, REVOKE_DELAY_READS + 3 * 2);
  // The database had refused the token before the delete was sent.
  assert.equal(atDelete.length, 1);
  assert.ok(!atDelete[0].includes(token));
  assert.equal(state.databases.size, 0);
}));

test('remove revokes the tokens of a database that it keeps, and only once', () => fixture(async ({ state, run, sent, serviceToken, valid }) => {
  await run('install');
  const token = serviceToken();
  state.revokeStatus = 204; // The public API description says 204. The live account answered 200.
  const removed = await run('remove');
  assert.equal(removed.code, 0, removed.text);
  assert.equal(sent('/auth/revoke'), 1);
  assert.ok(!valid(token));
  const again = await run('remove');
  assert.equal(again.code, 0, again.text);
  assert.equal(sent('/auth/revoke'), 0);
}));

for (const [effect, what] of [['ignored', 'still takes'], ['gone', 'answers 404 for'], ['outage', 'answers 503 for']]) {
  test(`a database that ${what} the token after a revoke is not confirmed, and is kept`, () => fixture(async ({ state, run, sent, sleeps }) => {
    await run('install');
    state.afterRevoke = effect;
    sleeps.length = 0;
    const removed = await run('remove', '--delete-store');
    assert.equal(removed.code, 3, removed.text);
    assert.match(removed.text, /not confirmed: the database did not refuse the service store token within 60 seconds/);
    // 59 between the reads of the token, and 2 between the reads that prove each of the two deletes before.
    assert.equal(sleeps.filter(ms => ms === 1000).length, 59 + 2 * 2);
    assert.equal(sent('/auth/revoke'), 1);
    assert.equal(state.databases.size, 1);
  }));
}

test('a rotation revokes, makes a new token, publishes and then asks the service', () => fixture(async ({ run, sent, at, events, serviceToken, valid }) => {
  await run('install');
  const first = serviceToken();
  const rotated = await run('upgrade', '--rotate-store-credential');
  assert.equal(rotated.code, 0, rotated.text);
  assert.match(rotated.text, /The service is down from the revoke/);
  assert.equal(sent('/auth/revoke'), 1);
  const second = serviceToken();
  assert.ok(second !== first && !valid(first) && valid(second));
  const revoked = events.findIndex(event => event.endsWith('/auth/revoke'));
  const secret = events.findIndex(event => event.startsWith('call PUT ') && event.endsWith('/secrets'));
  const published = events.findIndex(event => event.startsWith('call POST ') && event.endsWith('/publish'));
  const asked = at('call GET /api/v1/tenants/');
  assert.ok(revoked >= 0 && revoked < secret && secret < published && published < asked, events.join('\n'));
}));

test('a rotation is not confirmed when the service does not read the store', () => fixture(async ({ state, run }) => {
  await run('install');
  state.serviceDown = true;
  const rotated = await run('upgrade', '--rotate-store-credential');
  assert.equal(rotated.code, 3, rotated.text);
  assert.match(rotated.text, /not confirmed: the service did not show that it reads the store/);
}));

test('a rotation is not confirmed by a 401 that the service did not send', () => fixture(async ({ cloud, run }) => {
  await run('install');
  const real = cloud.fetchImpl;
  cloud.fetchImpl = async (url, init) => String(url).includes('/tenants/pf-check/') && !init?.method
    ? new Response('{"error":{"kind":"unauthorized"}}', { status: 401 }) : real(url, init);
  const rotated = await run('upgrade', '--rotate-store-credential');
  assert.equal(rotated.code, 3, rotated.text);
  assert.match(rotated.text, /not confirmed: the service did not show that it reads the store/);
  cloud.fetchImpl = real;
  assert.equal((await run('upgrade', '--rotate-store-credential')).code, 0, 'the control');
}));

test('a rotation that cannot prove the revoke is not confirmed', () => fixture(async ({ state, run, serviceToken }) => {
  await run('install');
  const first = serviceToken();
  state.afterRevoke = 'ignored';
  const rotated = await run('upgrade', '--rotate-store-credential');
  assert.equal(rotated.code, 3, rotated.text);
  assert.match(rotated.text, /not confirmed: the database did not refuse the service store token/);
  assert.notEqual(serviceToken(), first);
}));

test('the region options are refused for Cloudflare, and the old revoke option for all', () => {
  for (const argv of [['install', '--provider', 'cloudflare', '--region', 'NY'],
    ['install', '--provider', 'cloudflare', '--storage-region', 'x'], ['remove', '--provider', 'bunny', '--revoke-store-tokens'],
    ['upgrade', '--provider', 'bunny', '--rotate-store-credential', '--revoke-store-tokens']]) {
    assert.throws(() => parseManage(argv), error => error.exitCode === 2, argv.join(' '));
  }
});

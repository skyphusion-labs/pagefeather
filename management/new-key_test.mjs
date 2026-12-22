// A new Cloudflare API token can get 401 for some seconds. Install waits on its first read only.
// The provider is simulated.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProviderError, apiClient } from './install/api.mjs';
import { runManage } from './install/command.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { freshOf } from './fixtures/fake-providers.mjs';

async function install(refusals) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-new-key-'));
  const cloud = fakeCloud();
  const sent = [], waits = [];
  const fetchImpl = async (url, init = {}) => {
    sent.push(init.method ?? 'GET');
    return refusals-- > 0 ? new Response(null, { status: 401 }) : cloud.fetchImpl(url, init);
  };
  try {
    const code = await runManage(['install', '--provider', 'cloudflare', '--record', join(directory, 'record.json')],
      { CLOUDFLARE_API_TOKEN: 'fixture', CLOUDFLARE_ACCOUNT_ID: 'account' }, { out() {} },
      { store: cloud.store, fetchImpl, freshImpl: freshOf(fetchImpl), sleep: async ms => { waits.push(ms); } });
    return { code, sent, waits };
  } catch (error) { return { error, sent, waits }; }
  finally { await rm(directory, { recursive: true }); }
}

test('install waits for a new API token on its first read', async () => {
  const late = await install(3);
  assert.equal(late.code, 0, late.error?.message);
  assert.deepEqual(late.sent.slice(0, 4), ['GET', 'GET', 'GET', 'GET']);
  const wrong = await install(1000);
  assert.match(wrong.error.message, /HTTP 401/);
  assert.equal(wrong.sent.length, 11, 'the wait has an end');
  assert.ok(wrong.sent.every(method => method === 'GET'), 'nothing was made');
  assert.ok(wrong.waits.reduce((sum, ms) => sum + ms, 0) <= 20000);
});

test('a write that gets 401 is sent once', async () => {
  let sent = 0;
  const call = apiClient({ base: 'https://provider.invalid', headers: {}, sleep: async () => {},
    fetchImpl: async () => { sent++; return new Response(null, { status: 401 }); } });
  await assert.rejects(call('POST', '/things', { json: {}, newKey: true }), ProviderError);
  assert.equal(sent, 1);
  await assert.rejects(call('GET', '/things'), ProviderError);
  assert.equal(sent, 2);
});

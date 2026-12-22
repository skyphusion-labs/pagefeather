// The header rule of the Bunny pull zone (#3994), against a simulated provider. No real API is called.
// Plain node:test, so the mutation runner can run it too.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { runManage } from './install/command.mjs';
import { freshOf } from './fixtures/fake-providers.mjs';

async function fixture(body) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-zone-'));
  const cloud = fakeCloud();
  const run = async (verb, ...args) => {
    let text = '';
    try {
      const code = await runManage([verb, '--provider', 'bunny', '--record', join(directory, 'record.json'), ...args],
        { BUNNYNET_API_KEY: 'fake-operator-credential' }, { out: line => { text += line + '\n'; } },
        { store: cloud.store, fetchImpl: cloud.fetchImpl, freshImpl: freshOf(cloud.fetchImpl), sleep: async () => {} });
      return { code, text };
    } catch (error) {
      return { code: error.exitCode ?? 1, text: text + error.message };
    }
  };
  try { await body({ cloud, state: cloud.state, run }); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

const zoneOf = state => [...state.pullzones.values()][0];
const ruleSends = state => state.calls.filter(call => call.endsWith('/edgerules/addOrUpdate')).length;

test('simulated bunny: install gives the zone one header rule, and a repeat adds none', () => fixture(async ({ state, run }) => {
  assert.equal((await run('install')).code, 0);
  assert.equal(zoneOf(state).EdgeRules.length, 1);
  assert.equal(zoneOf(state).CacheControlMaxAgeOverride, 0);
  assert.equal((await run('install')).code, 0);
  assert.equal((await run('upgrade')).code, 0);
  assert.deepEqual([zoneOf(state).EdgeRules.length, ruleSends(state)], [1, 1]);
}));

test('simulated bunny: install sets both overrides on a zone that had others', () => fixture(async ({ state, run }) => {
  await run('install');
  Object.assign(zoneOf(state), { CacheControlMaxAgeOverride: -1, CacheControlPublicMaxAgeOverride: 60 });
  assert.equal((await run('install')).code, 0);
  assert.deepEqual([zoneOf(state).CacheControlMaxAgeOverride, zoneOf(state).CacheControlPublicMaxAgeOverride], [0, 0]);
}));

test('simulated bunny: a lost reply to the header rule adds no second one', () => fixture(async ({ state, run }) => {
  state.lose.add('POST /edgerules/addOrUpdate');
  assert.notEqual((await run('install')).code, 0);
  assert.equal(zoneOf(state).EdgeRules.length, 1);
  state.lose.clear();
  const again = await run('install');
  assert.equal(again.code, 0, again.text);
  assert.deepEqual([zoneOf(state).EdgeRules.length, ruleSends(state)], [1, 1]);
}));

test('simulated bunny: status names a zone that does not keep replies out of caches', () => fixture(async ({ state, run }) => {
  await run('install');
  const good = structuredClone(zoneOf(state));
  assert.equal((await run('status')).code, 0);
  for (const [change, said] of [
    [zone => { zone.EdgeRules = []; }, /keeps replies out of caches is absent/],
    [zone => { zone.EdgeRules[0].Enabled = false; }, /keeps replies out of caches is disabled/],
    [zone => { zone.EdgeRules[0].ActionParameter2 = 'no-cache'; }, /keeps replies out of caches is different/],
    [zone => { zone.EdgeRules[0].Triggers[0].PatternMatches = ['*/one']; }, /keeps replies out of caches is different/],
    [zone => { zone.CacheControlMaxAgeOverride = -1; }, /the caches are not off/],
  ]) {
    change(zoneOf(state));
    const found = await run('status');
    assert.equal(found.code, 3, found.text);
    assert.match(found.text, said);
    Object.assign(zoneOf(state), structuredClone(good));
  }
}));

test('simulated bunny: install is not done while a visitor gets no no-store', () => fixture(async ({ state, run }) => {
  state.ignoreRules = true;
  const stopped = await run('install');
  assert.equal(stopped.code, 3, stopped.text);
  assert.match(stopped.text, /as a visitor gets it, did not show no-store/);
  state.ignoreRules = false;
  const done = await run('install');
  assert.equal(done.code, 0, done.text);
}));

test('simulated bunny: upgrade adds the header rule to an earlier install and repairs a disabled one', () => fixture(async ({ state, run }) => {
  await run('install');
  for (const change of [zone => { zone.EdgeRules = []; }, zone => { zone.EdgeRules[0].Enabled = false; }]) {
    change(zoneOf(state));
    const upgraded = await run('upgrade');
    assert.equal(upgraded.code, 0, upgraded.text);
    assert.deepEqual(zoneOf(state).EdgeRules.map(rule => rule.Enabled), [true]);
  }
}));

test('simulated bunny: status names each enabled rule that the install did not make', () => fixture(async ({ state, run }) => {
  await run('install');
  const ours = zoneOf(state).EdgeRules[0];
  const narrow = { ...structuredClone(ours), Guid: 'other', ActionParameter2: 'public, max-age=60', Description: 'hand\nmade',
    Triggers: [{ Type: 0, PatternMatches: ['*/api/v1/tenants/*'], PatternMatchingType: 0 }] };
  zoneOf(state).EdgeRules.push(narrow);
  const found = await run('status');
  assert.equal(found.code, 3, found.text);
  assert.match(found.text, /^not confirmed: the pull zone has an enabled rule that the install did not make: hand made$/m);
  narrow.Enabled = false;
  assert.equal((await run('status')).code, 0, 'the control: the rule is off');
}));

test('simulated bunny: a header rule with one more action or condition is not our rule', () => fixture(async ({ state, run }) => {
  await run('install');
  const good = structuredClone(zoneOf(state).EdgeRules);
  for (const change of [rule => { rule.ExtraActions = [{ ActionType: 5, ActionParameter1: 'Cache-Control', ActionParameter2: 'public' }]; },
    rule => { rule.ActionParameter3 = 'more'; }, rule => { rule.Triggers[0].Parameter1 = 'more'; }]) {
    change(zoneOf(state).EdgeRules[0]);
    const found = await run('status');
    assert.equal(found.code, 3, found.text);
    assert.match(found.text, /keeps replies out of caches is different/);
    zoneOf(state).EdgeRules = structuredClone(good);
  }
  Object.assign(zoneOf(state).EdgeRules[0], { ExtraActions: [], ActionParameter3: '' });
  assert.equal((await run('status')).code, 0, 'the control: empty values are no more action');
}));

// What answers the health read of a visitor, in place of the service.
function healthReads(cloud, reply) {
  const real = cloud.fetchImpl;
  const seen = { count: 0, answer: reply };
  cloud.fetchImpl = async (url, init) => {
    if (!String(url).endsWith('.b-cdn.net/api/v1/health') && !String(url).endsWith('.bunny.run/api/v1/health')) return real(url, init);
    seen.count++;
    return seen.answer ? seen.answer() : real(url, init);
  };
  return seen;
}

test('simulated bunny: only the 200 health reply of the service shows no-store', () => fixture(async ({ cloud, state, run }) => {
  await run('install');
  const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
  const reads = healthReads(cloud);
  for (const answer of [() => new Response('', { status: 302, headers }),
    () => new Response('', { status: 200, headers: { 'cache-control': 'private, no-store' } })]) {
    reads.answer = answer;
    const found = await run('status');
    assert.equal(found.code, 3, found.text);
    assert.match(found.text, /as a visitor gets it, did not show no-store/);
  }
  reads.answer = () => new Response('', { status: 200, headers });
  assert.equal((await run('status')).code, 0, 'the control');
}));

test('simulated bunny: a failing status reads the visitor header once, and an install waits', () => fixture(async ({ cloud, state, run }) => {
  await run('install');
  const reads = healthReads(cloud);
  state.ignoreRules = true;
  assert.equal((await run('status')).code, 3);
  assert.equal(reads.count, 1);
  reads.count = 0;
  assert.equal((await run('install')).code, 3);
  assert.equal(reads.count, 30);
}));

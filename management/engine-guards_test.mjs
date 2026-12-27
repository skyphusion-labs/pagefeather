// The security rules of install, upgrade and remove (#3866): what may be deleted, when an old token
// may still be valid, and what stops a command early. The providers are simulated. Plain node:test,
// so the mutation runner can run it too.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { runManage } from './install/command.mjs';
import { freshOf } from './fixtures/fake-providers.mjs';

const environments = {
  cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture-account-key', CLOUDFLARE_ACCOUNT_ID: 'fixture-account' },
  bunny: { BUNNYNET_API_KEY: 'fixture-account-key' },
};

async function fixture(provider, body) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-guards-'));
  const cloud = fakeCloud();
  const path = join(directory, 'record.json');
  const world = { cloud, state: cloud.state, path, store: cloud.store, env: environments[provider], fail: null };
  const fetchImpl = (url, init = {}) => {
    world.fail?.(new URL(url), init.method ?? 'GET', init);
    const answer = world.answer?.(new URL(url), init.method ?? 'GET');
    if (answer) return Promise.resolve(answer);
    return cloud.fetchImpl(url, init);
  };
  world.run = async (verb, ...args) => {
    let text = '';
    try {
      const code = await runManage([verb, '--provider', provider, '--record', path, ...args], world.env,
        { out: line => { text += line + '\n'; } }, { store: world.store, fetchImpl, freshImpl: freshOf(fetchImpl), sleep: async () => {} });
      return { code, text };
    } catch (error) { return { code: error.exitCode ?? 1, text: text + error.message }; }
  };
  world.read = async () => JSON.parse(await readFile(path, 'utf8'));
  world.edit = async change => {
    const record = await world.read();
    change(record);
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
  };
  // A database of someone else in the same account.
  world.victim = async name => {
    const before = new Set(world.state.databases.keys());
    await cloud.fetchImpl(provider === 'bunny' ? 'https://api.bunny.net/database/v2/databases'
      : 'https://api.cloudflare.com/client/v4/accounts/fixture-account/d1/database', { method: 'POST',
      body: JSON.stringify({ name, storage_region: 'us-east-1', primary_regions: ['NY'], replicas_regions: [] }) });
    return [...world.state.databases.keys()].find(id => !before.has(id));
  };
  try { await body(world); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

const STALE = /a service store token of this install may still be valid/;
const installed = async world => {
  const first = await world.run('install');
  assert.equal(first.code, 0, first.text);
};

test('a record with a name that install does not make is refused', () => fixture('bunny', async world => {
  await installed(world);
  for (const name of ['victim', 'pf-mgmt-abc', 'pf-mgmt-ABCDEFGH', 'x pf-mgmt-abcdefgh']) {
    await world.edit(record => { record.name = name; });
    const refused = await world.run('remove', '--delete-store');
    assert.equal(refused.code, 2, name);
    assert.match(refused.text, /has an unknown format/);
  }
  assert.equal(world.state.databases.size, 1);
}));

test('a record that is a link, or that others can read, is not used', () => fixture('bunny', async world => {
  await installed(world);
  await chmod(world.path, 0o644);
  assert.match((await world.run('status')).text, /must be a regular file of this user with mode 600/);
  await chmod(world.path, 0o600);
  await rename(world.path, world.path + '.real');
  await symlink(world.path + '.real', world.path);
  assert.match((await world.run('status')).text, /must be a regular file of this user with mode 600/);
}));

for (const provider of ['cloudflare', 'bunny']) {
  test(`${provider}: a changed record cannot delete or end the tokens of another database`, () => fixture(provider, async world => {
    await installed(world);
    const id = await world.victim('customers');
    await world.edit(record => { record.steps.database = { state: 'created', name: 'customers', id }; });
    assert.equal((await world.run('install')).code, 2);
    assert.equal((await world.run('upgrade')).code, 2);
    assert.match((await world.run('status')).text, /database customers: the id has another name/);
    world.state.calls.length = 0;
    const removed = await world.run('remove', '--delete-store');
    assert.equal(removed.code, 3, removed.text);
    assert.match(removed.text, /database customers has another name at its id\. It was not deleted/);
    assert.ok(world.state.databases.has(id));
    assert.ok(!world.state.calls.some(call => call.includes(id) && !call.startsWith('GET ')), world.state.calls.join('\n'));
  }));
}

test('cloudflare: a custom domain that leads to another Worker is not deleted', () => fixture('cloudflare', async world => {
  assert.equal((await world.run('install', '--origin', 'https://confirm.example.com')).code, 0);
  const [[id, domain]] = [...world.state.domains];
  domain.service = 'other-worker';
  const removed = await world.run('remove');
  assert.equal(removed.code, 3, removed.text);
  assert.match(removed.text, /domain confirm\.example\.com has another name at its id/);
  assert.ok(world.state.domains.has(id));
}));

test('bunny: a pull zone that is not linked to the recorded script is not deleted', () => fixture('bunny', async world => {
  await installed(world);
  const [[zone]] = [...world.state.pullzones];
  [...world.state.scripts.values()][0].linked = [{ Id: 1, PullZoneName: 'another' }];
  const removed = await world.run('remove');
  assert.equal(removed.code, 3, removed.text);
  assert.match(removed.text, /pullzone pf-mgmt-\w{8}-\w+: the script of this install is there and is not linked to this zone/);
  assert.ok(world.state.pullzones.has(zone));
}));

// A zone of someone else whose name fits the rule of this install, but which no script of it has.
const otherZone = world => {
  const [[, mine]] = [...world.state.pullzones];
  world.state.pullzones.set('9001', { ...structuredClone(mine), Name: mine.Name + 'x' });
  return '9001';
};

test('bunny: a changed pull zone id is refused while the script is there', () => fixture('bunny', async world => {
  await installed(world);
  const id = otherZone(world);
  await world.edit(record => { Object.assign(record.steps.pullzone, { id, name: world.state.pullzones.get(id).Name }); });
  const removed = await world.run('remove');
  assert.equal(removed.code, 3, removed.text);
  assert.match(removed.text, /pullzone pf-mgmt-\w{8}-\w+: the script of this install is there and is not linked to this zone/);
  assert.ok(world.state.pullzones.has(id));
  assert.equal(world.state.scripts.size, 0);
}));

test('bunny: after the script is gone, only the link that was kept before its delete counts', () => fixture('bunny', async world => {
  await installed(world);
  world.state.refuseWrite.add('DELETE /pullzone/' + [...world.state.pullzones.keys()][0]);
  assert.equal((await world.run('remove')).code, 3);
  world.state.refuseWrite.clear();
  assert.equal(world.state.scripts.size, 0);
  const kept = await world.read();
  const id = otherZone(world);
  await world.edit(record => { Object.assign(record.steps.pullzone, { id, name: world.state.pullzones.get(id).Name }); });
  const changed = await world.run('remove');
  assert.equal(changed.code, 3, changed.text);
  assert.match(changed.text, /cannot be shown to be of this install/);
  assert.ok(world.state.pullzones.has(id));
  await world.edit(record => { record.steps.pullzone = { ...kept.steps.pullzone, link: undefined }; });
  assert.equal((await world.run('remove')).code, 3, 'no kept link');
  assert.equal(world.state.pullzones.size, 2);
  await world.edit(record => { record.steps.pullzone = kept.steps.pullzone; });
  const done = await world.run('remove');
  assert.equal(done.code, 0, done.text);
  assert.deepEqual([...world.state.pullzones.keys()], [id]);
}));

test('bunny: the script stays while its link to the pull zone cannot be read', () => fixture('bunny', async world => {
  await installed(world);
  world.fail = (url, method) => {
    if (method === 'GET' && /\/compute\/script\/\d+$/.test(url.pathname)) throw new TypeError('connection reset');
  };
  const removed = await world.run('remove');
  assert.equal(removed.code, 3, removed.text);
  assert.ok(!world.state.calls.some(call => call.startsWith('DELETE ')), removed.text);
  world.fail = null;
  assert.equal((await world.run('remove')).code, 0);
}));

test('bunny: a lost create reply takes only the linked pull zone with a name of the rule', () => fixture('bunny', async world => {
  world.state.lose.add('POST /compute/script');
  assert.notEqual((await world.run('install')).code, 0);
  world.state.lose.clear();
  const [[script, made]] = [...world.state.scripts];
  const [[zone, mine]] = [...world.state.pullzones];
  const step = 'pullzone=' + zone;
  const kept = await world.run('remove');
  assert.equal(kept.code, 3, kept.text);
  const other = otherZone(world);
  const unlinked = await world.run('install', '--resolve-step', 'script=' + script, '--resolve-step', 'pullzone=' + other);
  assert.match(unlinked.text, /is not linked to the recorded script/);
  // One wrong id: no step of that command is saved.
  assert.equal((await world.read()).steps.script.state, 'sent');
  assert.equal((await world.run('install', '--resolve-step', 'script=' + script)).code, 2);
  const held = await world.run('remove');
  assert.match(held.text, /kept: script pf-mgmt-\w{8}, so that the unknown pull zone can still be resolved/);
  assert.equal(world.state.scripts.size, 1);
  const name = mine.Name;
  for (const wrong of [made.Name, made.Name + '-', made.Name + '-ABC', made.Name + '-' + 'a'.repeat(17), 'x' + name]) {
    mine.Name = wrong;
    assert.equal((await world.run('install', '--resolve-step', step)).code, 2, wrong);
  }
  mine.Name = name;
  const resolved = await world.run('install', '--resolve-step', step);
  assert.equal(resolved.code, 0, resolved.text);
  assert.equal((await world.read()).steps.pullzone.name, name);
}));

test('bunny: the looser name rule is for the pull zone only', () => fixture('bunny', async world => {
  await installed(world);
  const [[id, database]] = [...world.state.databases];
  database.name += '-c6w52';
  await world.edit(record => { record.steps.database.name = database.name; });
  const removed = await world.run('remove', '--delete-store');
  assert.equal(removed.code, 3, removed.text);
  assert.match(removed.text, /database \S+-c6w52 has another name at its id/);
  assert.ok(world.state.databases.has(id));
}));

// Answer 404 for the reads of the database, as long as count says.
const falseAbsent = (world, count) => {
  let left = count;
  world.answer = (url, method) => method === 'GET' && /\/databases\/db_\d+$/.test(url.pathname) && left-- > 0
    ? new Response(null, { status: 404 }) : null;
};
const lostDelete = async world => {
  await installed(world);
  world.state.lose.add('DELETE /databases/' + [...world.state.databases.keys()][0]);
  assert.equal((await world.run('remove', '--delete-store')).code, 3);
  world.state.lose.clear();
};

test('bunny: two false 404 reads and an empty list do not mark a live database as gone', () => fixture('bunny', async world => {
  await installed(world);
  const [id] = world.state.databases.keys();
  world.state.refuseWrite.add('DELETE /databases/' + id);
  assert.equal((await world.run('remove', '--delete-store')).code, 3);
  assert.equal((await world.read()).steps.database.deleteSent, undefined, 'a refused delete was not sent');
  world.state.refuseWrite.clear();
  await world.edit(record => {
    record.steps.database.deleteSent = createHash('sha256').update('pf-key-mark fixture-account-key').digest('hex').slice(0, 16);
    delete record.store.revoked; // As after a lost reply of a remove that did not revoke.
  });
  world.state.emptyLists.add('database');
  falseAbsent(world, 2);
  world.state.calls.length = 0;
  const removed = await world.run('remove', '--delete-store');
  assert.ok(world.state.calls.some(call => call.endsWith(`/${id}/auth/revoke`)), removed.text);
  assert.ok(removed.text.indexOf('service store credential: ended') < removed.text.indexOf('removed: database'), removed.text);
}));

test('bunny: a resource that a list shows is not gone, whatever its reads say', () => fixture('bunny', async world => {
  await installed(world);
  const [[id, script]] = [...world.state.scripts];
  world.state.lose.add(`DELETE /compute/script/${id}?deleteLinkedPullZones=false`);
  assert.equal((await world.run('remove')).code, 3);
  world.state.lose.clear();
  world.state.scripts.set(id, script);
  world.answer = (url, method) => method === 'GET' && url.pathname === `/compute/script/${id}`
    ? new Response(null, { status: 404 }) : null;
  const removed = await world.run('remove');
  assert.equal(removed.code, 3, removed.text);
  assert.match(removed.text, /script pf-mgmt-\w{8} is still there, or a list shows it/);
  assert.equal((await world.read()).steps.script.state, 'created');
}));

test('bunny: a removed database with an unproven old token says so', () => fixture('bunny', async world => {
  await lostDelete(world);
  await world.edit(record => { record.store.rotation = { started: 'before' }; });
  const removed = await world.run('remove', '--delete-store');
  assert.equal(removed.code, 3, removed.text);
  assert.match(removed.text, /not confirmed: a service store token of this install was not proven to be ended/);
  assert.equal((await world.read()).steps.database.state, 'deleted');
}));

test('bunny: a delete that was sent with another key ends only by the named option', () => fixture('bunny', async world => {
  await installed(world);
  // The script delete was sent with the first key and its reply was lost. The database and the zone are
  // still there.
  world.state.scripts.clear();
  await world.edit(record => {
    record.steps.script.deleteSent = createHash('sha256').update('pf-key-mark fixture-account-key').digest('hex').slice(0, 16);
  });
  world.env = { BUNNYNET_API_KEY: 'another-account-key' };
  const refused = await world.run('remove', '--accept-unproven-delete', 'database');
  assert.equal(refused.code, 2, refused.text);
  // With no word of the operator, this key takes nothing as gone: it did not send the delete.
  const bare = await world.run('remove');
  assert.equal(bare.code, 3, bare.text);
  assert.match(bare.text, /^not confirmed: script \S+ is not found, with another key than the one that sent the delete/m);
  assert.equal((await world.read()).steps.script.state, 'created');
  const accepted = await world.run('remove', '--accept-unproven-delete', 'script');
  assert.equal(accepted.code, 3, accepted.text);
  assert.match(accepted.text, /is recorded as removed because you accepted it/);
  assert.match(accepted.text, /^recorded as removed, not proven: script /m);
  assert.doesNotMatch(accepted.text, /^removed: script/m);
  assert.ok((await world.read()).steps.script.unproven);
  const after = await world.run('remove', '--delete-store');
  assert.equal(after.code, 3, after.text);
  assert.match(after.text, /removed by your choice, not proven: script/);
  assert.doesNotMatch(after.text, /Everything in the record/);
  // The pull zone, which no run can show to be of this install without the script, goes too. Then the
  // accepted delete is the only thing that is not proven, and it alone keeps the run from "gone".
  world.state.pullzones.clear();
  await world.edit(record => { record.steps.pullzone.state = 'deleted'; });
  const last = await world.run('remove', '--delete-store');
  assert.doesNotMatch(last.text, /^not confirmed:/m);
  assert.match(last.text, /removed by your choice, not proven: script/);
  assert.equal(last.code, 3, last.text);
  assert.doesNotMatch(last.text, /Everything in the record/);
}));

test('bunny: the database is not accepted when nothing shows that the key sees the account', () => fixture('bunny', async world => {
  await lostDelete(world);
  world.env = { BUNNYNET_API_KEY: 'another-account-key' };
  const stuck = await world.run('remove', '--delete-store');
  assert.equal(stuck.code, 3, stuck.text);
  assert.match(stuck.text, /--accept-unproven-delete database/);
  const before = await world.read();
  const refused = await world.run('remove', '--delete-store', '--accept-unproven-delete', 'database');
  assert.equal(refused.code, 2, refused.text);
  assert.match(refused.text, /this key cannot be shown to be of the same account/);
  assert.deepEqual(await world.read(), before);
}));

const mark = key => createHash('sha256').update('pf-key-mark ' + key).digest('hex').slice(0, 16);

// The owner deleted the last resource by hand. The key of the install is enough to record that.
for (const provider of ['bunny', 'cloudflare']) {
  test(`${provider}: a database that was deleted by hand is accepted, and the missing revoke is said`, () => fixture(provider, async world => {
    await installed(world);
    world.state.databases.clear();
    const stuck = await world.run('remove', '--delete-store');
    assert.equal(stuck.code, 3, stuck.text);
    assert.match(stuck.text, /--accept-unproven-delete database/);
    const accepted = await world.run('remove', '--delete-store', '--accept-unproven-delete', 'database');
    assert.equal(accepted.code, 3, accepted.text);
    assert.match(accepted.text, /^recorded as removed, not proven: database /m);
    if (provider === 'bunny') assert.match(accepted.text, /no revoke of the service store token was sent/);
    assert.equal((await world.read()).steps.database.state, 'deleted');
  }));
}

test('bunny: nothing is accepted with a key that the provider does not take', () => fixture('bunny', async world => {
  await lostDelete(world);
  const before = await world.read();
  world.env = { BUNNYNET_API_KEY: 'another-account-key' };
  world.answer = () => new Response('', { status: 401 });
  const refused = await world.run('remove', '--delete-store', '--accept-unproven-delete', 'database');
  assert.equal(refused.code, 2, refused.text);
  assert.match(refused.text, /the provider did not take a read with this key/);
  assert.deepEqual(await world.read(), before);
}));

test('bunny: the record holds the digest of the last key that read the install', () => fixture('bunny', async world => {
  await installed(world);
  assert.equal((await world.read()).keyMark, mark('fixture-account-key'));
  world.env = { BUNNYNET_API_KEY: 'a-replaced-key-of-the-account' };
  assert.equal((await world.run('upgrade')).code, 0);
  assert.equal((await world.read()).keyMark, mark('a-replaced-key-of-the-account'));
}));

// A record edited by hand: the script marked as deleted, and a kept link to a zone of someone else.
test('bunny: a hand-written link is not believed while the script is there', () => fixture('bunny', async world => {
  await installed(world);
  const other = await otherZone(world);
  await world.edit(record => {
    record.steps.script.state = 'deleted';
    record.steps.pullzone = { ...record.steps.pullzone, id: other, name: world.state.pullzones.get(other).Name,
      link: `${record.steps.script.id}/${other}` };
  });
  const removed = await world.run('remove');
  assert.equal(removed.code, 3, removed.text);
  assert.ok(world.state.pullzones.has(other), removed.text);
  assert.equal(world.state.scripts.size, 1);
  assert.match(removed.text, /: the script of this install is there and is not linked to this zone/);
  assert.doesNotMatch(removed.text.split('\n').find(line => line.includes('pullzone')), /dashboard|delete the record/);
}));

// The script is removed and proven, the zone stays, and no link was kept.
async function zoneLeft(world) {
  await installed(world);
  const [zone] = world.state.pullzones.keys();
  world.state.refuseWrite.add('DELETE /pullzone/' + zone);
  assert.equal((await world.run('remove')).code, 3);
  world.state.refuseWrite.clear();
  await world.edit(record => { delete record.steps.pullzone.link; });
  return zone;
}
const tokens = world => world.state.generated.length;
// The tokens that the databases still take.
const live = world => [...world.state.databases.values()].reduce((sum, database) => sum + database.tokens.size, 0);

test('bunny: a pull zone that cannot be shown to be ours is named, then accepted when it is gone', () => fixture('bunny', async world => {
  const zone = await zoneLeft(world);
  const { origin, steps } = await world.read();
  const left = await world.run('remove');
  assert.equal(left.code, 3, left.text);
  assert.match(left.text, /because the script is not there\. It was not deleted/);
  assert.ok(left.text.includes(`id ${zone} and name ${steps.pullzone.name} has the host name ${new URL(origin).hostname}`), left.text);
  assert.doesNotMatch(left.text, /delete the record/);
  const early = await world.run('remove', '--accept-unproven-delete', 'pullzone');
  assert.equal(early.code, 2, early.text);
  assert.match(early.text, /it is there, or it was not read/);
  world.state.pullzones.delete(zone);
  const unsaid = await world.run('remove');
  assert.match(unsaid.text, /If you deleted it, run "remove --accept-unproven-delete pullzone"\./);
  const accepted = await world.run('remove', '--accept-unproven-delete', 'pullzone');
  assert.equal(accepted.code, 3, accepted.text);
  assert.match(accepted.text, /^recorded as removed, not proven: pullzone /m);
  assert.match(accepted.text, /This command sent no delete/);
  // The store is kept, and only the record names it.
  assert.match(accepted.text, /Keep the record: it names the store database /);
  assert.doesNotMatch(accepted.text, /you can delete the record file/);
  const all = await world.run('remove', '--delete-store');
  assert.match(all.text, /you can delete the record file/);
  assert.ok((await world.read()).steps.pullzone.unproven);
}));

test('bunny: a pull zone is not accepted when nothing shows that the key sees the account', () => fixture('bunny', async world => {
  const zone = await zoneLeft(world);
  world.state.pullzones.delete(zone);
  const before = await world.read();
  // A key of another account: each read of a recorded resource finds nothing, and each list is empty.
  world.env = { BUNNYNET_API_KEY: 'another-account-key' };
  for (const kind of ['database', 'script', 'pullzone']) world.state.emptyLists.add(kind);
  const refused = await world.run('remove', '--accept-unproven-delete', 'pullzone');
  assert.equal(refused.code, 2, refused.text);
  assert.match(refused.text, /this key cannot be shown to be of the same account/);
  assert.deepEqual(await world.read(), before);
  world.state.emptyLists.delete('database');
  const taken = await world.run('remove', '--accept-unproven-delete', 'pullzone');
  assert.match(taken.text, /^recorded as removed, not proven: pullzone /m);
}));

test('bunny: a pull zone is not accepted while the script of the install is linked to it', () => fixture('bunny', async world => {
  await installed(world);
  const [zone] = world.state.pullzones.keys();
  // The zone reads absent and no list shows it, and the live script still names it.
  world.answer = url => url.pathname === '/pullzone/' + zone ? new Response('', { status: 404 }) : null;
  world.state.emptyLists.add('pullzone');
  const before = await world.read();
  const refused = await world.run('remove', '--accept-unproven-delete', 'pullzone');
  assert.equal(refused.code, 2, refused.text);
  assert.match(refused.text, /is there and is linked to that pull zone/);
  assert.deepEqual(await world.read(), before);
}));

test('bunny: the record is not to be deleted while something else is open', () => fixture('bunny', async world => {
  await zoneLeft(world);
  world.state.refuseWrite.add('POST /auth/revoke');
  await world.edit(record => { delete record.store.revoked; });
  const open = await world.run('remove');
  assert.equal(open.code, 3, open.text);
  assert.match(open.text, /Do not delete the record yet: run "remove" again until this is the only line left/);
  assert.doesNotMatch(open.text, /dashboard|delete the record file/);
}));

test('bunny: after a revoke, status and remove make no new store token', () => fixture('bunny', async world => {
  await installed(world);
  assert.equal((await world.run('remove')).code, 0);
  const before = tokens(world);
  const status = await world.run('status');
  assert.match(status.text, /store: not read\. Its service tokens were ended/);
  assert.equal(tokens(world), before);
  assert.equal((await world.run('remove')).code, 0);
  assert.equal(tokens(world), before);
  assert.ok((await world.read()).store.revoked);
}));

test('bunny: a store used after a revoke is revoked again', () => fixture('bunny', async world => {
  await installed(world);
  // The token is revoked and the script and its zone stay.
  const [script] = world.state.scripts.keys(), [zone] = world.state.pullzones.keys();
  world.state.refuseWrite.add(`DELETE /compute/script/${script}?deleteLinkedPullZones=false`).add(`DELETE /pullzone/${zone}`);
  assert.equal((await world.run('remove')).code, 3);
  world.state.refuseWrite.clear();
  assert.ok((await world.read()).store.revoked);
  // This install reads the store, with a new token, and stops before it makes a service token.
  await world.edit(record => { record.storeId = '00000000-0000-4000-8000-000000000001'; });
  const stopped = await world.run('install');
  assert.notEqual(stopped.code, 0, stopped.text);
  assert.equal((await world.read()).store.revoked, undefined, stopped.text);
  world.state.calls.length = 0;
  await world.run('remove');
  assert.ok(world.state.calls.some(call => call.endsWith('/auth/revoke')), world.state.calls.join('\n'));
}));

test('bunny: the mark of a revoke is off the record before the next revoke makes its test token', () => fixture('bunny', async world => {
  await installed(world);
  // By hand: a record that has the mark of a revoke and of a rotation.
  await world.edit(record => { record.store.revoked = record.store.rotation = { started: 'before' }; });
  const marks = [];
  world.fail = url => {
    if (url.pathname.endsWith('/auth/generate')) marks.push(JSON.parse(readFileSync(world.path, 'utf8')).store.revoked);
  };
  const removed = await world.run('remove');
  assert.deepEqual([removed.code, marks[0]], [0, undefined], removed.text);
}));

// Each operator command with all its arguments. Some are refused by the store: they open it first.
const AT = ['--tenant', 't', '--site', 's'];
const PERSON = [...AT, '--principal', 'p'];
const OPERATOR = [
  ['tenant list'], ['tenant add', '--tenant', 't2'], ['principal add', '--tenant', 't', '--principal', 'p2'],
  ['site add', '--tenant', 't', '--site', 's2'], ['site list', '--tenant', 't'], ['grant add', ...PERSON, '--action', 'sites.read'],
  ['grant remove', ...PERSON, '--action', 'sites.read'], ['enroll', ...AT, '--admin-origin', 'https://wp.example.com'],
  ['suspend', ...AT], ['resume', ...AT], ['policy', ...AT], ['list', ...AT], ['rotate', '--tenant', 't', '--principal', 'p', '--print-secret'],
  ['revoke', '--tenant', 't', '--token-id', 'a'.repeat(64)], ['passkey link', ...PERSON, '--print-secret'], ['passkey pending', ...AT],
  ['passkey accept', ...AT, '--id', '00000000-0000-4000-8000-000000000001', '--code', 'c'],
  ['passkey refuse', ...AT, '--id', '00000000-0000-4000-8000-000000000001'], ['passkey revoke', ...AT, '--credential', 'abc'],
];
const manage = async (world, verb, ...args) => {
  let text = '';
  try {
    const code = await runManage([...verb.split(' '), '--provider', 'bunny', '--record', world.path, ...args], world.env,
      { out: line => { text += line + '\n'; } }, { store: world.store, fetchImpl: world.cloud.fetchImpl, freshImpl: freshOf(world.cloud.fetchImpl), sleep: async () => {} });
    return { code, text };
  } catch (error) { return { code: error.exitCode ?? 1, text: error.message }; }
};

test('bunny: after a revoke, each operator command clears the mark, and remove revokes again', () => fixture('bunny', async world => {
  await installed(world);
  // A name of your own: the default name goes with the pull zone, and "passkey link" then makes no token.
  await world.run('install', '--origin', 'https://manage.example.com', '--accept-host-name', 'manage.example.com');
  assert.equal((await world.run('remove')).code, 0);
  for (const [verb, ...args] of OPERATOR) {
    assert.ok((await world.read()).store.revoked, verb);
    const result = await manage(world, verb, ...args);
    assert.equal((await world.read()).store.revoked, undefined, `${verb}: ${result.text}`);
    assert.ok(live(world) > 0, `${verb}: ${result.text}`);
    world.state.calls.length = 0;
    await world.run('remove');
    assert.ok(world.state.calls.some(call => call.endsWith('/auth/revoke')), verb);
    assert.equal(live(world), 0, verb);
  }
}));

test('bunny: a command with a missing or wrong argument makes no store token', () => fixture('bunny', async world => {
  await installed(world);
  assert.equal((await world.run('remove')).code, 0);
  const before = tokens(world);
  for (const [verb, ...args] of OPERATOR) {
    if (verb === 'tenant list') continue;
    const none = await manage(world, verb);
    assert.match(none.text, /^This command needs --/, verb);
    const wrong = await manage(world, verb, ...args.map(arg => arg === 't' || arg === 't2' ? 'x'.repeat(300) : arg));
    assert.equal(wrong.code, 2, `${verb}: ${wrong.text}`);
  }
  assert.match((await manage(world, 'rotate', '--tenant', 't', '--principal', 'p')).text, /Add --print-secret/);
  assert.match((await manage(world, 'passkey link', ...PERSON, '--print-secret')).text, /The service has no host name now\. Run "install" first/);
  assert.equal(tokens(world), before);
  assert.ok((await world.read()).store.revoked);
}));

test('bunny: an operator command makes no token while another command holds the record', () => fixture('bunny', async world => {
  await installed(world);
  assert.equal((await world.run('remove')).code, 0);
  const before = tokens(world);
  await writeFile(world.path + '.lock', '');
  const result = await manage(world, 'tenant list');
  assert.match(result.text, /Another command uses this record/);
  assert.equal(tokens(world), before);
}));

test('bunny: a script that is there and that the record holds as removed is said', () => fixture('bunny', async world => {
  await installed(world);
  await world.edit(record => { record.steps.script.state = 'deleted'; });
  for (const verb of ['status', 'remove']) {
    const result = await world.run(verb);
    assert.equal(result.code, 3, result.text);
    assert.match(result.text, /script pf-mgmt-[a-z2-7]{8} is recorded as removed and is there at its id/);
    assert.doesNotMatch(result.text, /Everything in the record/);
  }
  assert.equal(world.state.scripts.size, 1);
}));

test('bunny: status says which pull zone is not linked, and which has no script', () => fixture('bunny', async world => {
  await installed(world);
  const [script] = world.state.scripts.values();
  script.linked = [];
  assert.match((await world.run('status')).text, /pullzone pf-mgmt-\w{8}-\w+: the script of this install is there and is not linked to this zone/);
  world.state.scripts.clear();
  assert.match((await world.run('status')).text, /because the script is not there/);
}));

test('the simulated bunny refuses a token from its expires_at', () => fixture('bunny', async world => {
  await installed(world);
  const [database] = world.state.databases.keys();
  const made = await (await world.cloud.fetchImpl(`https://api.bunny.net/database/v2/databases/${database}/auth/generate`,
    { method: 'PUT', body: JSON.stringify({ authorization: 'full-access', expires_at: new Date(Date.now() + 60000).toISOString() }) })).json();
  const read = async () => (await world.cloud.fetchImpl(`https://${database.replace("_", "-")}-fake.lite.bunnydb.net/v2/pipeline`, { method: 'POST',
    headers: { authorization: 'Bearer ' + made.token },
    body: JSON.stringify({ requests: [{ type: 'batch', batch: { steps: [{ stmt: { sql: 'SELECT 1 AS n' } }] } }] }) })).status;
  assert.equal(await read(), 200);
  world.state.now = () => Date.now() + 90000;
  assert.equal(await read(), 200, 'the provider takes a token for some time after its end');
  world.state.now = () => Date.now() + 180000;
  assert.equal(await read(), 401);
}));

test('an unknown step stops install and upgrade, and nothing is sent again', () => fixture('cloudflare', async world => {
  world.state.lose.add('POST /d1/database');
  assert.notEqual((await world.run('install')).code, 0);
  world.state.lose.clear();
  for (const verb of ['install', 'upgrade']) {
    const refused = await world.run(verb);
    assert.equal(refused.code, 2, verb);
    assert.match(refused.text, /unknown: database .* was sent and no id came back/);
  }
  assert.equal(world.state.databases.size, 1);
}));

test('resolve takes only the resource with the name of this install', () => fixture('cloudflare', async world => {
  world.state.lose.add('POST /d1/database');
  await world.run('install');
  world.state.lose.clear();
  const [made] = world.state.databases.keys();
  const id = await world.victim('customers');
  const wrong = await world.run('install', '--resolve-step', 'database=' + id);
  assert.equal(wrong.code, 2, wrong.text);
  assert.match(wrong.text, /is not named pf-mgmt-/);
  // Also when the name in the record was changed to fit the other resource.
  await world.edit(record => { record.steps.database.name = 'customers'; });
  assert.equal((await world.run('install', '--resolve-step', 'database=' + id)).code, 2);
  await world.edit(record => { record.steps.database.name = record.name; });
  const right = await world.run('install', '--resolve-step', 'database=' + made);
  assert.equal(right.code, 0, right.text);
}));

test('with hosted writes off, a record that says set up does not start an install', () => fixture('bunny', async world => {
  await installed(world);
  await world.edit(record => { record.steps = {}; record.store = { setUp: true }; });
  world.store = world.cloud.storeWith({ cloudflare: false, bunny: false });
  world.state.calls.length = 0;
  const refused = await world.run('install');
  assert.equal(refused.code, 2, refused.text);
  assert.match(refused.text, /hosted_writes_off/);
  assert.deepEqual(world.state.calls, []);
}));

test('only 401 or 403 is a refusal of a token', () => fixture('bunny', async world => {
  await installed(world);
  const access = { provider: 'bunny', databaseId: [...world.state.databases.keys()][0], key: 'fixture-account-key' };
  assert.equal(await world.store.refuses(access, 'no-such-token'), true);
  const [database] = world.state.databases.values();
  for (const status of [404, 500, 503]) {
    database.down = status;
    await assert.rejects(world.store.refuses(access, 'no-such-token'), /store_unavailable/, String(status));
  }
}));

test('a rotation that stops after the revoke says that an old token may be valid', () => fixture('bunny', async world => {
  await installed(world);
  world.state.afterRevoke = 'ignored';
  world.state.refuseWrite.add('PUT /secrets');
  const stopped = await world.run('upgrade', '--rotate-store-credential');
  assert.notEqual(stopped.code, 0);
  assert.match(stopped.text, STALE);
  assert.ok((await world.read()).store.rotation.started);
  world.state.refuseWrite.clear();
  for (const verb of ['status', 'install', 'upgrade']) {
    const red = await world.run(verb);
    assert.equal(red.code, 3, verb + red.text);
    assert.match(red.text, STALE, verb);
  }
  // Only a revoke with its refusal clears it.
  world.state.afterRevoke = null;
  const rotated = await world.run('upgrade', '--rotate-store-credential');
  assert.equal(rotated.code, 0, rotated.text);
  assert.doesNotMatch(rotated.text, STALE);
  assert.equal((await world.run('status')).code, 0);
}));

test('a token that was made and not placed stays in the record as possibly valid', () => fixture('bunny', async world => {
  world.state.refuseWrite.add('PUT /secrets');
  assert.notEqual((await world.run('install')).code, 0);
  world.state.refuseWrite.clear();
  const again = await world.run('install');
  assert.equal(again.code, 3, again.text);
  assert.match(again.text, STALE);
  assert.equal((await world.run('upgrade', '--rotate-store-credential')).code, 0);
  assert.equal((await world.read()).store.rotation, undefined);
}));

test('the token that tests a revoke has an end date', () => fixture('bunny', async world => {
  await installed(world);
  const before = world.state.generated.length;
  const started = Date.now();
  assert.equal((await world.run('remove')).code, 0);
  const [probe] = world.state.generated.slice(before).filter(token => token.authorization === 'full-access');
  const left = Date.parse(probe.expires_at) - started;
  assert.ok(left > 20 * 60000 && left < 40 * 60000, probe.expires_at);
}));

test('a revoke that was not sent does not say that the database took the token', () => fixture('bunny', async world => {
  await installed(world);
  // Only the full-access token of the test of the revoke is refused; the reads of the store go on.
  world.fail = (url, method, init) => {
    if (url.pathname.endsWith('/auth/generate') && init.body.includes('full-access')) throw new TypeError('connection reset');
  };
  for (const [verb, ...args] of [['upgrade', '--rotate-store-credential'], ['remove']]) {
    const result = await world.run(verb, ...args);
    assert.equal(result.code, 3, result.text);
    assert.match(result.text, /the revoke was not sent/);
    assert.doesNotMatch(result.text, /did not refuse/);
  }
  assert.ok(!world.state.calls.some(call => call.endsWith('/auth/revoke')));
}));

test('a command that only reads the store gets a read-only token', () => fixture('bunny', async world => {
  await installed(world);
  const before = world.state.generated.length;
  assert.equal((await world.run('status')).code, 0);
  const made = world.state.generated.slice(before);
  assert.ok(made.length && made.every(token => token.authorization === 'read-only'), JSON.stringify(made));
}));

for (const provider of ['cloudflare', 'bunny']) {
  test(`${provider}: a delete whose last read is lost is confirmed by a later remove`, () => fixture(provider, async world => {
    await installed(world);
    let deleted = false;
    world.fail = (url, method) => {
      if (!/databases?\/[^/]+$/.test(url.pathname)) return;
      if (method === 'DELETE') deleted = true;
      else if (deleted) throw new TypeError('connection reset');
    };
    const first = await world.run('remove', '--delete-store');
    assert.equal(first.code, 3, first.text);
    assert.equal(world.state.databases.size, 0);
    world.fail = null;
    const second = await world.run('remove', '--delete-store');
    assert.equal(second.code, 0, second.text);
    assert.equal((await world.read()).steps.database.state, 'deleted');
  }));
}

test('bunny: a lost delete is not confirmed with another key', () => fixture('bunny', async world => {
  await installed(world);
  let deleted = false;
  world.fail = (url, method) => {
    if (!/databases?\/[^/]+$/.test(url.pathname)) return;
    if (method === 'DELETE') deleted = true;
    else if (deleted) throw new TypeError('connection reset');
  };
  await world.run('remove', '--delete-store');
  world.fail = null;
  world.env = { BUNNYNET_API_KEY: 'another-fixture-key' };
  const other = await world.run('remove', '--delete-store');
  assert.equal(other.code, 3, other.text);
  assert.match(other.text, /another key than the one that sent the delete/);
}));

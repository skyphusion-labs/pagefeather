// A create call of the service whose reply was lost, and the word of the owner that it was not made (#4749). An upload
// that lands late must not write to the store, and no state may be without a way out.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CONFIRM, CREATES, HOSTED, environments, fixture, loseCreate, nameOf, nextSecond, olderPackage, openMove, shellWords, takesWrites } from './fixtures/store-install.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore, newClaimId } from './store.mjs';

const older = await olderPackage();

const KINDS = { cloudflare: ['script'], bunny: ['script', 'pullzone'] };
const SEED = `INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p');`;
const seed = at => at.live(db => db.exec(SEED));
const writer = at => at.live(db => db.prepare('SELECT * FROM writer_authority').all().map(row => ({ ...row })));

// An open store move owns the generation of its stores. So a step is not given up then, and the move ends without a service.
for (const host of HOSTED) for (const stop of ['planned', 'paused', 'staged', 'retired', 'pointed', 'cancelling']) {
  test(`${host}: an open move (${stop}) and a create that is not known: the move ends, and nothing is given up before it`, () => fixture(host, 0, async at => {
    await seed(at);
    await openMove(at, stop);
    assert.equal((await at.run('remove')).code, 0);
    await loseCreate(at, host);
    const end = stop === 'pointed' ? ['move-store'] : ['move-store', '--cancel'], named = `Run "${end.join(' ')}"`;
    const before = readFileSync(at.path, 'utf8'), rows = await writer(at), { move } = at.read();
    for (const kind of KINDS[host]) for (const verb of ['install', 'remove', ...end.length === 1 ? ['move-store'] : ['move-store --cancel']]) {
      const said = await at.run(...verb.split(' '), '--abandon-step', kind);
      assert.equal(said.code, 2, said.text);
      assert.ok(said.text.includes(`${kind} was not given up, and nothing was changed.`) && said.text.includes(named), said.text);
      assert.equal(readFileSync(at.path, 'utf8'), before);
      assert.deepEqual(await writer(at), rows);
    }
    for (const verb of ['install', 'status', 'upgrade']) {
      const said = await at.run(verb);
      assert.ok(said.code !== 0 && said.text.includes(named), said.text);
    }
    if (stop !== 'pointed') {
      const no = await at.run('move-store');
      assert.deepEqual([no.code, no.text.includes(named)], [2, true], no.text);
    }
    const calls = at.state.calls.length, done = await at.run(...end);
    assert.equal(done.code, 3, done.text);
    assert.match(done.text, stop === 'pointed' ? /moved: the new store is the store of this install\./ : /cancelled: the old store is the store of this install\./);
    assert.match(done.text, /There is no service that uses this store now\. unknown: script /);
    assert.doesNotMatch(done.text, /the service uses the/);
    assert.ok(at.state.calls.length > calls);
    const after = at.read(), [row] = await writer(at);
    assert.deepEqual([after.move, after.steps.script.state, at.state.scripts.size], [undefined, 'sent', 0]);
    assert.equal(after.storeId, stop === 'pointed' ? move.destination.storeId : move.source.storeId);
    assert.deepEqual([row.store_id, row.generation, row.phase], [after.storeId, after.generation, 'active']);
  }));
}

// The owner gives the step up. The store gets the next writer generation first, so a service that lands late is refused.
const words = host => KINDS[host].flatMap(kind => ['--abandon-step', kind]);
// The service is removed, and the create call of "install" is lost. late(): that call arrives.
async function unknownService(at, host) {
  await seed(at);
  assert.equal((await at.run('remove')).code, 0);
  return loseCreate(at, host);
}
// "install" on Bunny makes its token again, so the time of the revoke goes. It is no part of a step.
const stateOf = async at => ({ record: JSON.stringify(at.read(), (key, value) => key === 'revoked' ? undefined : value), rows: await writer(at), audit: await audits(at) });
const audits = at => at.live(db => db.prepare("SELECT name FROM sqlite_master WHERE name = 'audit'").get()
  ? db.prepare('SELECT event FROM audit ORDER BY seq').all().map(({ event }) => event) : []);
const generations = async at => [at.read().generation, (await writer(at))[0].generation];
const fences = async at => (await audits(at)).filter(event => event === 'writer.active').length;
// What a service with this configuration gets from the store when it issues a token.
const asService = (at, generation, storeId = at.read().storeId) => at.live(async db =>
  (await managementStore(sqliteDriver(db), { storeId, generation }).tokens.issue({ claimId: newClaimId(), actor: 'late', tenant: 't', principal: 'p',
    digest: createHash('sha256').update(newClaimId()).digest('hex'), ttl: 60000 }).catch(error => ({ kind: error.message }))).kind);
const listed = (at, host) => assert.deepEqual(at.read().abandoned.map(({ kind, name }) => [kind, name]), KINDS[host].map(kind => [kind, at.read().name]));
const refusedAs = async (at, host, pattern, verb = 'install') => {
  const before = await stateOf(at), said = await at.run(verb, ...words(host));
  assert.deepEqual([said.code, pattern.test(said.text), /was not given up/.test(said.text)], [2, true, true], said.text);
  assert.deepEqual(await stateOf(at), before);
  return said;
};

for (const host of HOSTED) {
  test(`${host}: a given up service: the store refuses the late one, and "install" makes a new one`, () => fixture(host, 0, async at => {
    const { late } = await unknownService(at, host), { storeId, steps } = at.read();
    assert.equal(await asService(at, 1), 'won');
    const said = await at.run('remove', ...words(host));
    assert.equal(said.code, 0, said.text);
    assert.match(said.text, /The store has writer generation 2 now, so it refuses a service that lands late with generation 1\./);
    assert.match(said.text, /Each token, passkey and approval stays/);
    assert.equal(/A list of Bunny that does not show a name is a hint/.test(said.text), host === 'bunny');
    listed(at, host);
    assert.deepEqual([await generations(at), at.read().steps.script, at.read().steps.database.id, at.read().fence], [[2, 2], undefined, steps.database.id, undefined]);
    assert.deepEqual([await asService(at, 1), await asService(at, 2)], ['refused', 'won']);
    // The late call makes a service with the name of this install. "status" names it, and "remove" deletes it.
    assert.ok((await late()).ok);
    const red = await at.run('status');
    assert.equal(red.code, 3);
    assert.match(red.text, /given up by you, and it is there: script pf-mgmt-\S+, with id '[^']+'\. Run "remove", and then "install"\./);
    const gone = await at.run('remove');
    assert.equal(gone.code, 0, gone.text);
    assert.match(gone.text, /removed: script pf-mgmt-\S+, with id '[^']+', which you had given up/);
    assert.deepEqual([at.state.scripts.size, at.state.pullzones.size], [0, 0]);
    const made = await at.run('install');
    assert.equal(made.code, 0, made.text);
    assert.equal(at.read().storeId, storeId);
    // On Cloudflare the name is one resource, and it is read back. On Bunny a second one can still land.
    assert.equal(at.read().abandoned === undefined, host === 'cloudflare');
    await takesWrites(at);
  }));

  // M2: each stop between the calls. The next run takes its own fence, and raises nothing a second time.
  for (const [stop, sent] of [['before the change of the store', 0], ['after the change of the store', 1], ['with a lost reply', 1]]) {
    test(`${host}: a stop ${stop}: the next run ends the same fence`, () => fixture(host, 0, async at => {
      await unknownService(at, host);
      const dead = () => { throw new Error('connection reset'); };
      if (stop === 'before the change of the store') at.hooks.before = (url, init) => { if (/writer\.active/.test(String(init?.body))) { at.hooks.before = dead; dead(); } };
      else at.hooks.after = (url, init) => {
        if (!/writer\.active/.test(String(init?.body))) return;
        at.hooks.after = null;
        if (stop === 'after the change of the store') at.hooks.before = dead;
        dead();
      };
      const first = await at.run('remove', ...words(host));
      at.hooks.before = at.hooks.after = null;
      if (stop === 'with a lost reply') assert.equal(first.code, 0, first.text);
      else {
        assert.equal(first.code, 3, first.text);
        assert.match(first.text, /not confirmed: .* The step was not given up\. Run: pagefeather manage remove --abandon-step script/);
        assert.deepEqual([await generations(at), await fences(at), at.read().steps.script.state], [[1, 1 + sent], sent, 'sent']);
        assert.equal((await at.run('remove', ...words(host))).code, 0);
      }
      assert.deepEqual([await generations(at), await fences(at), at.read().fence], [[2, 2], 1, undefined]);
      listed(at, host);
    }));
  }

  test(`${host}: a stop after the fence, and then the id of the service: the record gets the generation of the store`, () => fixture(host, 0, async at => {
    const { late } = await unknownService(at, host);
    at.hooks.after = (url, init) => { if (/writer\.active/.test(String(init?.body))) at.hooks.before = () => { throw new Error('connection reset'); }; };
    assert.equal((await at.run('remove', ...words(host))).code, 3);
    at.hooks.before = at.hooks.after = null;
    assert.ok((await late()).ok);
    const ids = { script: [...at.state.scripts.keys()][0], pullzone: [...at.state.pullzones.keys()][0] };
    const said = await at.run('install', ...KINDS[host].flatMap(kind => ['--resolve-step', `${kind}=${ids[kind]}`]));
    assert.equal(said.code, 0, said.text);
    assert.deepEqual([await generations(at), await fences(at), at.read().abandoned], [[2, 2], 1, undefined]);
    await takesWrites(at);
  }));

  test(`${host}: a saved change that was not sent, and a store that another command changed: refused`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    at.hooks.before = (url, init) => { if (/writer\.active/.test(String(init?.body))) { at.hooks.before = () => { throw new Error('connection reset'); }; throw new Error('connection reset'); } };
    assert.equal((await at.run('remove', ...words(host))).code, 3);
    at.hooks.before = null;
    await at.live(db => db.exec('UPDATE writer_authority SET generation = 2'));
    await refusedAs(at, host, /The store has writer generation 2, and the record has 1\./);
  }));
  for (const [how, change, text] of [
    ['paused by another command', "UPDATE writer_authority SET phase = 'paused', generation = 2", /The store has writer generation 2, and the record has 1\./],
    ['moved away', "INSERT INTO audit (claim_id, event, subject, actor, at, digest) VALUES ('c', 'writer.moved', 's', 'a', 1, 'd')", /The store refused the next writer generation\. The store was not changed\./],
  ]) test(`${host}: a store that is ${how} just before the change: nothing is given up`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    at.hooks.before = async (url, init) => {
      if (!/writer\.active/.test(String(init?.body))) return;
      at.hooks.before = null;
      await at.live(db => db.exec(change));
    };
    const said = await at.run('remove', ...words(host));
    assert.deepEqual([said.code, text.test(said.text)], [2, true], said.text);
    assert.deepEqual([at.read().generation, await fences(at), at.read().fence, at.read().steps.script.state, at.read().abandoned], [1, 0, undefined, 'sent', undefined]);
  }));

  test(`${host}: a store one generation ahead by another cause: refused`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    await at.live(db => db.exec('UPDATE writer_authority SET generation = 2'));
    await refusedAs(at, host, /The store has writer generation 2, and the record has 1\. Another command changed it/);
  }));

  // M3: a step of an older package has another form. The store gets the next generation before the first create call.
  test(`${host}: a step that an older package gave up: the fence comes before the create call`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    at.edit(({ steps }) => { for (const kind of KINDS[host]) steps[kind] = { ...steps[kind], state: 'abandoned', abandonedByOperator: new Date().toISOString() }; });
    let seen;
    const [method, path] = CREATES[host];
    at.hooks.before = async (url, init) => { if (init?.method === method && path.test(new URL(url).pathname)) seen ??= await generations(at); };
    const said = await at.run('install');
    assert.deepEqual([said.code, seen, await fences(at)], [0, [2, 2], 1], said.text);
    await takesWrites(at);
  }));

  // M4: the name is read first.
  test(`${host}: a service that is there is not given up: the command with its id is printed`, () => fixture(host, 0, async at => {
    const { late } = await unknownService(at, host);
    assert.ok((await late()).ok);
    const said = await refusedAs(at, host, /script pf-mgmt-\S+ is there, with id/), lines = printed(said.text);
    assert.equal(lines.length, 1, said.text);
    assert.deepEqual(literal(at, lines[0]).slice(0, 1 + 2 * KINDS[host].length), ['install', ...asResolve(idsNow(at, host))]);
    const back = await at.exec(...literal(at, lines[0]));
    assert.equal(back.code, 0, back.text);
    await takesWrites(at);
  }));
  test(`${host}: a name that was not read is not given up`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    const reads = { cloudflare: /\/workers\/scripts\/[^/]+\/settings$/, bunny: /\/compute\/script$/ }[host];
    at.hooks.before = url => { if (reads.test(new URL(url).pathname)) throw new Error('connection reset'); };
    const said = await refusedAs(at, host, /The provider did not say if script pf-mgmt-\S+ is there\./);
    assert.match(said.text, /Run: pagefeather manage install --abandon-step script/);
  }));

  // M7: nothing is given up when the store does not show that it can be fenced.
  const PAUSED = "UPDATE writer_authority SET phase = 'paused'";
  for (const [how, change, text] of [
    ['does not answer', at => { at.hooks.before = (url, init) => { if (/writer_authority/.test(String(init?.body))) throw new Error('connection reset'); }; }, /The store was not read\./],
    ['is paused', at => at.live(db => db.exec(PAUSED)), /The store is paused or retired/],
    ['is of another install', at => at.live(db => db.exec("UPDATE writer_authority SET store_id = '00000000-0000-4000-8000-000000000000'")), /The store belongs to another install\./],
    ['has a newer schema', at => at.live(db => db.exec('UPDATE schema_version SET version = 99')), /The store has a newer schema/],
  ]) test(`${host}: a store that ${how}: nothing is given up`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    await change(at);
    await refusedAs(at, host, text);
    await refusedAs(at, host, text, 'remove');
  }));

  test(`${host}: a store that was deleted by hand needs no fence, and "remove" ends`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    at.state.databases.clear();
    const said = await at.run('remove', ...words(host));
    assert.match(said.text, /No fence was made: the store is proven gone/);
    // A store of the record that is not there is never said to be kept, and the end is not confirmed.
    assert.equal(said.code, 3, said.text);
    assert.doesNotMatch(said.text, /kept: the store database/);
    const end = await at.run('remove', '--delete-store', '--accept-unproven-delete', 'database');
    // 3: the owner says that the database is gone, and no delete shows it.
    assert.equal(end.code, 3, end.text);
    assert.equal(at.read().steps.database.state, 'deleted');
    assert.match(end.text, /given up by you: script pf-mgmt-\S+\. The provider does not show it\./);
    assert.doesNotMatch(end.text, /kept: script/);
    listed(at, host);
  }));
  test(`${host}: after "remove --delete-store" a step is given up with no fence`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    assert.equal((await at.run('remove', '--delete-store')).code, 3);
    const said = await at.run('install', ...words(host));
    assert.equal(said.code, 0, said.text);
    assert.match(said.text, /No fence was made: the store is proven gone/);
    await takesWrites(at);
  }));

  // S4: the fence does not wait for work that runs. The next submit or confirm on the site ends a test change.
  test(`${host}: a test change that runs does not stop the fence, and it ends on its site after it`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    const [run, id] = [newClaimId(), newClaimId()], stateNow = () => at.live(db => db.prepare('SELECT state FROM operations').get().state);
    await at.live(db => {
      db.prepare("INSERT INTO sites (tenant, id) VALUES ('t', 's')").run();
      db.prepare(`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated, request, required_action, run_claim)
        VALUES (?, 't', 'p', 's', 'k', 'd', 'running', 1, 1, '{}', 'packages.test_change', ?)`).run(id, run);
      db.prepare("INSERT INTO audit (claim_id, event, tenant, site, subject, actor, at, digest) VALUES (?, 'operation.confirm', 't', 's', ?, 'p', 1, 'd')").run(run, id);
    });
    const said = await at.run('remove', ...words(host));
    assert.equal(said.code, 0, said.text);
    assert.equal(await stateNow(), 'running');
    assert.equal((await at.run('install')).code, 0);
    const left = generation => at.live(async db => (await managementStore(sqliteDriver(db), { storeId: at.read().storeId, generation })
      .operations.completeLeftTest({ tenant: 't', site: 's' })).kind);
    assert.deepEqual([await left(1), await stateNow(), await left(2), await stateNow()], ['refused', 'running', 'won', 'completed']);
  }));

  // An older store has no claim. The record holds the change before it is sent.
  for (const version of [2, 3]) {
    test(`${host}: a version ${version} store gets a fence too, and the older service is refused`, () => fixture(host, version, async at => {
      const { late } = await givenBack(at, host);
      const said = await at.run('install', ...words(host));
      assert.equal(said.code, 2, said.text);
      assert.match(said.text, /The store has writer generation 2 now/);
      assert.match(said.text, /The store has an older schema, and its service is not complete/);
      assert.deepEqual([await generations(at), at.read().fence, await at.versionNow()], [[2, 2], undefined, String(version)]);
      listed(at, host);
      assert.ok((await late()).ok);
    }));
    test(`${host}: a version ${version} store and a stop after the change: the next run takes it once`, () => fixture(host, version, async at => {
      await givenBack(at, host);
      const raise = /UPDATE writer_authority SET generation/;
      at.hooks.after = (url, init) => { if (raise.test(String(init?.body))) at.hooks.before = () => { throw new Error('connection reset'); }; };
      assert.equal((await at.run('remove', ...words(host))).code, 3);
      at.hooks.before = at.hooks.after = null;
      assert.deepEqual([await generations(at), at.read().fence.from, at.read().fence.to], [[1, 2], 1, 2]);
      assert.equal((await at.run('remove', ...words(host))).code, 0);
      assert.deepEqual([await generations(at), at.read().fence], [[2, 2], undefined]);
    }));
    test(`${host}: a version ${version} store that is ahead with no saved change is refused`, () => fixture(host, version, async at => {
      await givenBack(at, host);
      await at.live(db => db.exec('UPDATE writer_authority SET generation = 2'));
      await refusedAs(at, host, /The store has writer generation 2, and the record has 1/);
    }));
  }
  test(`${host}: a version 1 store has no generation: the step is given up, and the text says the limit`, () => fixture(host, 1, async at => {
    await givenBack(at, host);
    const said = await at.run('remove', ...words(host));
    assert.equal(said.code, 0, said.text);
    assert.match(said.text, /No fence was made: a store of version 1 has no writer generation\. If the lost create lands late, that service can use this store\./);
    listed(at, host);
  }));

  test(`${host}: an empty store and a step that is given up: a restore puts the store back`, () => fixture(host, 3, async at => {
    await nextSecond();
    const up = await at.run('upgrade', ...CONFIRM);
    assert.equal(up.code, 0, up.text);
    await unknownService2(at, host);
    await at.live(db => db.exec('DELETE FROM writer_authority; DELETE FROM schema_version'));
    const said = await at.run('remove', ...words(host));
    assert.equal(said.code, 0, said.text);
    assert.match(said.text, /No fence was made: the store has no writer/);
    const ask = await at.run('restore', ...nameOf(at), '--from', 'file');
    const count = /--confirm-lost-writes (\d+)/.exec(ask.text)?.[1];
    assert.ok(count, ask.text);
    const back = await at.run('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', count);
    assert.equal(back.code, 0, back.text);
    const [seen, row] = await generations(at);
    assert.deepEqual([seen, seen > 1], [row, true]);
  }));

  // M5: the name is read each time, and its resource is deleted only when it is of this install.
  test(`${host}: a given up name that was not read: "status" and "remove" do not end well`, () => fixture(host, 0, async at => {
    await unknownService(at, host);
    assert.equal((await at.run('remove', ...words(host))).code, 0);
    const reads = { cloudflare: /\/workers\/scripts\/[^/]+\/settings$/, bunny: /\/compute\/script$/ }[host];
    at.hooks.before = url => { if (reads.test(new URL(url).pathname)) throw new Error('connection reset'); };
    const [state, end] = [await at.run('status'), await at.run('remove')];
    assert.match(state.text, /given up by you, and not read: script/);
    assert.deepEqual([end.code, /not confirmed: script \S+, which you gave up, was not read/.test(end.text)], [3, true], end.text);
    at.hooks.before = null;
    assert.equal((await at.run('remove')).code, 0);
  }));
  test(`${host}: a delete of a given up service that is not proven keeps "remove" from its end`, () => fixture(host, 0, async at => {
    const { late } = await unknownService(at, host);
    assert.equal((await at.run('remove', ...words(host))).code, 0);
    assert.ok((await late()).ok);
    // On Bunny the script stays too: without it, nothing shows that the pull zone is of this install.
    const lost = { cloudflare: /\/workers\/scripts\//, bunny: /\/pullzone\// }[host];
    at.hooks.answer = (url, init) => init?.method === 'DELETE' && lost.test(new URL(url).pathname) ? new Response('{}', { status: 200 }) : undefined;
    const end = await at.run('remove');
    at.hooks.answer = null;
    assert.deepEqual([end.code, /the delete of \S+ \S+, with id \S+, which you gave up, was not proven/.test(end.text)], [3, true], end.text);
    assert.equal(at.state.scripts.size, 1);
    assert.equal((await at.run('remove')).code, 0);
    assert.equal(at.state.scripts.size, 0);
  }));

  // M6: the list can be changed by hand. Nothing of it is read, printed or called when it is not of this install.
  const at0 = '2026-12-26T00:00:00.000Z', other = 'pf-mgmt-aaaaaaaa';
  for (const [how, list] of [['the name of another install', () => [{ kind: 'script', name: other, at: at0 }]],
    ['control characters', name => [{ kind: 'script', name: name + '\u001b[2J', at: at0 }]],
    ['shell text', () => [{ kind: 'script', name: '$(id)', at: at0 }]],
    ['too many entries', name => Array.from({ length: 10000 }, () => ({ kind: 'script', name, at: at0 }))],
    ['21 domains', () => Array.from({ length: 21 }, (_, i) => ({ kind: 'domain', name: `a${i}.example.com`, at: at0 }))],
    ['a database', name => [{ kind: 'database', name, at: at0 }]], ['no list', () => 'script'],
    ['a kind of the prototype', name => [{ kind: 'constructor', name, at: at0 }]],
    ['a kind of the other provider', name => [{ kind: host === 'bunny' ? 'domain' : 'pullzone', name: host === 'bunny' ? 'a.example.com' : name, at: at0 }]],
    ['a domain with a port', () => [{ kind: 'domain', name: 'a.example.com:8080', at: at0 }]],
    ['one name two times', name => [{ kind: 'script', name, at: at0 }, { kind: 'script', name, at: at0 }]],
    ['no date', name => [{ kind: 'script', name, at: 'soon' }]], ['another field', name => [{ kind: 'script', name, at: at0, id: '1' }]]]) {
    test(`${host}: a changed list of given up names (${how}) is refused before any call`, () => fixture(host, 0, async at => {
      at.edit(record => { record.abandoned = list(record.name); });
      at.state.calls.length = 0;
      for (const verb of ['status', 'remove', 'install']) {
        const said = await at.run(verb);
        assert.deepEqual([said.code, at.state.calls.length], [2, 0], said.text);
        assert.match(said.text, /^The record \S+ has an unknown format\. Nothing was run\.$/);
      }
    }));
  }
  test(`${host}: a changed step of the older form, or a changed intent, is refused before any call`, () => fixture(host, 0, async at => {
    const { storeId, name } = at.read();
    for (const change of [record => { record.steps.script = { state: 'abandoned', name: other }; }, record => { record.fence = { storeId, from: 1, to: 3 }; },
      record => { record.fence = { storeId, from: 1, to: 2, claimId: '$(id)' }; }, record => { record.fence = null; }]) {
      const before = at.read();
      at.edit(change);
      at.state.calls.length = 0;
      const said = await at.run('status');
      assert.deepEqual([said.code, at.state.calls.length, /unknown format/.test(said.text)], [2, 0, true], said.text);
      at.edit(record => { delete record.fence; Object.assign(record, before); });
    }
    assert.equal(at.read().name, name);
  }));
}

// The service of an older store is made by the older package, so its lost create is written into the record here.
async function givenBack(at, host) {
  assert.equal((await at.run('remove')).code, 0);
  at.edit(({ name, steps }) => { for (const kind of KINDS[host]) steps[kind] = { state: 'sent', name }; });
  const name = at.read().name;
  return { late: async () => host === 'bunny' ? at.send('https://api.bunny.net/compute/script', { method: 'POST', headers: { AccessKey: environments.bunny.BUNNYNET_API_KEY }, body: JSON.stringify({ Name: name }) })
    : { ok: true } };
}
async function unknownService2(at, host) {
  assert.equal((await at.run('remove')).code, 0);
  return loseCreate(at, host);
}

test('cloudflare: a late upload over the new service shows in "status", and one "install" repairs it', () => fixture('cloudflare', 0, async at => {
  const { late } = await unknownService(at, 'cloudflare');
  assert.equal((await at.run('install', ...words('cloudflare'))).code, 0);
  assert.ok((await late()).ok);
  const red = await at.run('status');
  assert.equal(red.code, 3);
  assert.match(red.text, /not confirmed: the Worker names another store or another writer generation\. Run "install"/);
  const back = await at.run('install');
  assert.equal(back.code, 0, back.text);
  await takesWrites(at);
}));

test('cloudflare: a custom domain that another Worker has: install does not take it, and the step has a way out', () => fixture('cloudflare', 0, async at => {
  const origin = 'https://manage.example.com', name = 'manage.example.com';
  at.hooks.before = (url, init) => { if (init?.method === 'PUT' && /\/workers\/domains$/.test(new URL(url).pathname)) throw new Error('connection reset'); };
  assert.notEqual((await at.run('install', '--origin', origin)).code, 0);
  at.hooks.before = null;
  at.state.domains.set('dom9', { hostname: name, service: 'another-worker' });
  const rows = await stateOf(at), said = await at.run('install', '--abandon-step', 'domain');
  assert.equal(said.code, 2, said.text);
  assert.match(said.text, /domain manage\.example\.com leads to the Worker 'another-worker'\. That is not of this install.*\nGive "install" another host name with --origin, or give the step up with "remove"\./);
  assert.doesNotMatch(said.text, /delete/i);
  assert.deepEqual(await stateOf(at), rows);
  const same = await at.run('install', '--abandon-step', 'domain', '--origin', origin);
  assert.equal(same.code, 2, same.text);
  assert.deepEqual(await stateOf(at), rows);
  const given = await at.run('install', '--abandon-step', 'domain', '--origin', 'https://b.example.com', '--change-host-name-ending-passkeys');
  assert.equal(given.code, 0, given.text);
  // The entry stays: the lost call can bring this name back after the origin changes.
  assert.deepEqual([at.read().abandoned.map(entry => entry.name), at.read().generation, at.state.domains.size, at.state.domains.get('dom9').service], [[name], 2, 2, 'another-worker']);
}));

test('cloudflare: a given up custom domain that lands late is deleted only when it leads to this service', () => fixture('cloudflare', 0, async at => {
  at.edit(record => { record.abandoned = [{ kind: 'domain', name: 'old.example.com', at: '2026-12-26T00:00:00.000Z' }]; });
  const { name } = at.read();
  // With no service name, nothing shows whose it is.
  at.state.domains.set('dom8', { hostname: 'old.example.com' });
  const no = await at.run('remove');
  assert.deepEqual([no.code, at.state.domains.size], [3, 1], no.text);
  assert.match(no.text, /domain old\.example\.com, with id 'dom8', is there, and you gave it up\. It was not deleted\./);
  at.state.domains.set('dom8', { hostname: 'old.example.com', service: name });
  const yes = await at.run('remove');
  assert.deepEqual([yes.code, at.state.domains.size], [0, 0], yes.text);
}));

// Bunny takes two scripts with one name, and a list can show nothing for a live one.
test('bunny: a script that lands late beside the new one is named with its id and deleted with its pull zone', () => fixture('bunny', 0, async at => {
  const { late } = await unknownService(at, 'bunny');
  assert.equal((await at.run('install', ...words('bunny'))).code, 0);
  const mine = String(at.read().steps.script.id);
  assert.ok((await late()).ok);
  const twin = [...at.state.scripts.keys()].find(id => id !== mine), zone = String(at.state.scripts.get(twin).linked[0].Id);
  const red = await at.run('status');
  assert.equal(red.code, 3);
  for (const [kind, id] of [['script', twin], ['pullzone', zone]]) assert.match(red.text, new RegExp(`it is there: ${kind} \\S+, with id '${id}'`));
  assert.doesNotMatch(red.text, new RegExp(`with id '${mine}'`));
  const end = await at.run('remove');
  assert.equal(end.code, 0, end.text);
  assert.deepEqual([at.state.scripts.size, at.state.pullzones.size], [0, 0]);
}));
test('bunny: a given up service and a later create that is not known either: "remove" does not delete the one that can still be resolved', () => fixture('bunny', 0, async at => {
  await unknownService(at, 'bunny');
  assert.equal((await at.run('remove', ...words('bunny'))).code, 0);
  const { late } = await loseCreate(at, 'bunny');
  assert.ok((await late()).ok);
  const end = await at.run('remove'), id = [...at.state.scripts.keys()][0];
  assert.deepEqual([end.code, at.state.scripts.size, at.state.pullzones.size], [3, 1, 1], end.text);
  assert.ok(end.text.includes(`remove --resolve-step 'script=${id}' --resolve-step 'pullzone=`), end.text);
  const done = await at.run('remove', '--resolve-step', `script=${id}`, '--resolve-step', `pullzone=${[...at.state.pullzones.keys()][0]}`);
  assert.deepEqual([done.code, at.state.scripts.size, at.state.pullzones.size], [0, 0, 0], done.text);
}));

// The older package goes on with a fenced store, and its late upload is refused after the move to this version.
for (const host of HOSTED) test(`${host}: 0.8.0 installs on a fenced version 3 store, and then this package upgrades it`, { skip: !older.run && 'the tag v0.8.0 is not here' }, () => fixture(host, 3, async at => {
  const { storeId } = at.read();
  assert.equal((await at.older.run('remove')).code, 0);
  const { late } = await loseCreate({ ...at, run: at.older.run }, host);
  const given = await at.run('install', ...words(host));
  assert.match(given.text, /The store has writer generation 2 now/);
  assert.equal(given.code, 2, given.text);
  const made = await at.older.run('install');
  assert.equal(made.code, 0, made.text);
  assert.deepEqual([await generations(at), await at.versionNow()], [[2, 2], '3']);
  listed(at, host);
  await nextSecond();
  const up = await at.run('upgrade', ...CONFIRM);
  assert.equal(up.code, 0, up.text);
  assert.deepEqual([await generations(at), at.read().storeId, await at.versionNow()], [[2, 2], storeId, '4']);
  await takesWrites(at);
  assert.ok((await late()).ok);
  // The late code knows version 3 and generation 1. The store has version 4 and generation 2.
  const red = await at.run('status');
  assert.equal(red.code, 3, red.text);
  const back = await at.run(host === 'bunny' ? 'remove' : 'install');
  assert.equal(back.code, 0, back.text);
  if (host === 'bunny') assert.equal((await at.run('install')).code, 0);
  await takesWrites(at, 'again');
}, { older }));

// S6: "--writes off" changes only the switch, so the old generation stays until "install".
test('cloudflare: a service that still has the generation before the fence is red, also after "install --writes off"', () => fixture('cloudflare', 0, async at => {
  const lose = path => { at.hooks.before = (url, init) => { if (init?.method === 'PUT' && path.test(new URL(url).pathname)) throw new Error('connection reset'); }; };
  lose(/\/workers\/domains$/);
  assert.notEqual((await at.run('install', '--origin', 'https://manage.example.com')).code, 0);
  lose(/\/workers\/scripts\//);
  assert.notEqual((await at.run('install', '--abandon-step', 'domain')).code, 0);
  at.hooks.before = null;
  assert.deepEqual(await generations(at), [2, 2]);
  const red = async () => {
    const said = await at.run('status');
    assert.equal(said.code, 3);
    assert.match(said.text, /the Worker names another store or another writer generation\. Run "install"/);
  };
  await red();
  await at.run('install', '--writes', 'off');
  await red();
  const back = await at.run('install');
  assert.equal(back.code, 0, back.text);
  assert.equal((await at.run('status')).code, 0);
}));

test('bunny: a delete that a second script with the same name hides names both ids', () => fixture('bunny', 0, async at => {
  const id = String(at.read().steps.script.id), other = '99999';
  at.state.scripts.set(other, { ...at.state.scripts.get(id), linked: [] });
  const said = await at.run('remove');
  assert.equal(said.code, 3, said.text);
  assert.ok(said.text.includes(`The list shows this name with another id: '${other}'. The record holds id '${id}'.`), said.text);
}));

// The review of #4800. Each command that a text prints is run as it is printed.
const DEAD = () => { throw new Error('connection reset'); };
const isRaise = init => /writer\.active/.test(String(init?.body));
// The change of the generation is cut before or after it reaches the store. The record keeps its intent.
async function cutFence(at, host, sent) {
  if (sent) at.hooks.after = (url, init) => { if (isRaise(init)) at.hooks.before = DEAD; };
  else at.hooks.before = (url, init) => { if (isRaise(init)) { at.hooks.before = DEAD; DEAD(); } };
  assert.equal((await at.run('install', ...words(host))).code, 3);
  at.hooks.before = at.hooks.after = null;
  assert.deepEqual([at.read().fence.from, at.read().fence.to, await generations(at)], [1, 2, [1, sent ? 2 : 1]]);
}
const idsNow = (at, host) => Object.fromEntries(KINDS[host].map(kind => [kind, [...at.state[kind + 's'].keys()][0]]));
const asResolve = ids => Object.entries(ids).flatMap(([kind, id]) => ['--resolve-step', `${kind}=${id}`]);
const literal = (at, line) => shellWords(line, environments[at.read().provider]).slice(2);
const printed = text => [...text.matchAll(/Run(?: this command again)?: (pagefeather manage .*)$/gm)].map(([, line]) => line);
const DOMAIN = 'manage.example.com', ORIGIN = `https://${DOMAIN}`;
const loseDomain = at => { at.hooks.before = (url, init) => { if (init?.method === 'PUT' && /\/workers\/domains$/.test(new URL(url).pathname)) DEAD(); }; };

// The next commands that a text names, in its order. An unknown step has two ways out: this is the owner who gives it up.
function named(at, text) {
  const steps = [];
  for (const line of text.split('\n')) {
    const full = printed(line);
    if (full.length) { steps.push(...full.map(command => literal(at, command))); continue; }
    if (/^kept: /.test(line)) continue;
    for (const [, words] of line.matchAll(/"((?:install|remove|upgrade|restore|move-store)(?: --[^"]*)?)"/g)) steps.push(words.split(' '));
    const [, mark] = /mark it \((?:both parts together: )?((?:--abandon-step [a-z]+ ?)+)\)/.exec(line) ?? [];
    if (mark && !steps.some(step => step.includes('--abandon-step'))) steps.push(['install', ...mark.trim().split(' ')]);
  }
  return steps;
}
// Runs what is named until "status" is 0. The same command on the same state two times is a circle.
async function toItsEnd(at, first = ['status']) {
  const seen = new Set(), log = [];
  let queue = [first];
  for (let n = 0; n < 14; n++) {
    const next = queue.shift(), full = next.includes('--record');
    // After a delete of the store there is nothing to read in it.
    const store = at.state.databases.has(at.read().steps.database?.id) ? await stateOf(at) : JSON.stringify(at.read());
    const key = JSON.stringify([next, store, [...at.state.scripts], [...at.state.pullzones], [...at.state.domains]]);
    if (seen.has(key)) return { why: `a circle at "${next.join(' ')}"`, log };
    seen.add(key);
    const said = full ? await at.exec(...next) : await at.run(...next);
    log.push(`${next.join(' ')} = ${said.code}: ${said.text.trim()}`);
    if (said.code === 0 && next[0] === 'status') return { log };
    const steps = said.code === 0 ? [] : named(at, said.text);
    // A refusal names what comes before. After a command that did its part, the ones that were named go on.
    if (steps.length) queue = steps.filter((step, i) => i === steps.findIndex(other => other.join() === step.join()));
    if (!queue.length) {
      if (next[0] === 'status') return { why: 'no command is named', log };
      queue = [['status']];
    }
  }
  return { why: 'no end', log };
}
const endsWell = async (at, first) => {
  const { why, log } = await toItsEnd(at, first);
  assert.equal(why, undefined, `${why}\n${log.join('\n\n')}`);
  await takesWrites(at);
};

for (const host of HOSTED) {
  // An open change of the generation is ended by "install" only.
  for (const sent of [false, true]) test(`${host}: an open change of the generation (${sent ? 'sent' : 'not sent'}): move-store and upgrade save nothing and name install`, () => fixture(host, 0, async at => {
    const { late } = await unknownService(at, host);
    await cutFence(at, host, sent);
    assert.ok((await late()).ok);
    const before = await stateOf(at);
    for (const verb of [['move-store', ...asResolve(idsNow(at, host))], ['move-store'], ['upgrade', ...CONFIRM]]) {
      const said = await at.run(...verb);
      assert.deepEqual([said.code, /Run "install"/.test(said.text), /[Nn]othing was changed/.test(said.text)], [2, true, true], said.text);
      assert.deepEqual(await stateOf(at), before);
    }
    const back = await at.run('install', ...asResolve(idsNow(at, host)));
    assert.equal(back.code, 0, back.text);
    assert.deepEqual([await generations(at), at.read().fence], [[2, 2], undefined]);
    await takesWrites(at);
  }));
  test(`${host}: an open change of the generation: "status" and "tenant add" name install, and restore changes nothing`, () => fixture(host, 3, async at => {
    await nextSecond();
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    await unknownService2(at, host);
    await cutFence(at, host, true);
    at.edit(record => { for (const kind of KINDS[host]) delete record.steps[kind]; });
    const before = await stateOf(at);
    for (const words of [['restore', ...nameOf(at), '--from', 'file'], ['tenant add', '--tenant', 'x'], ['status']]) {
      const said = await at.run(...words);
      assert.ok(said.code !== 0 && /changes the writer generation of the store stopped\. Run "install"/.test(said.text), said.text);
      assert.deepEqual(await stateOf(at), before);
    }
    await endsWell(at);
  }));
  test(`${host}: "install" with an open move drops the open change of the generation, and "status" does not name it`, () => fixture(host, 0, async at => {
    await seed(at);
    await openMove(at, 'paused');
    at.edit(record => { record.fence = { storeId: record.storeId, from: record.generation, to: record.generation + 1, claimId: newClaimId() }; });
    const red = await at.run('status');
    assert.doesNotMatch(red.text, /changes the writer generation of the store stopped/);
    assert.equal((await at.run('install')).code, 2);
    assert.equal(at.read().fence, undefined);
    await endsWell(at);
  }));

  // One command with each id, for the verb and the options that the owner ran.
  test(`${host}: a service that is there: one command with the verb, the options and each id`, () => fixture(host, 0, async at => {
    const { late } = await unknownService(at, host);
    assert.ok((await late()).ok);
    const said = await at.run('remove', '--delete-store', ...words(host)), lines = printed(said.text);
    assert.deepEqual([said.code, lines.length], [2, 1], said.text);
    const ran = literal(at, lines[0]);
    assert.deepEqual(ran.slice(0, 2 + 2 * KINDS[host].length), ['remove', '--delete-store', ...asResolve(idsNow(at, host))]);
    const done = await at.exec(...ran);
    assert.equal(done.code, 0, done.text);
    assert.deepEqual([at.state.scripts.size, at.state.pullzones.size, at.state.databases.size], [0, 0, 0]);
  }));

  // The found service can be the one that was given up, and the later create can land after it.
  test(`${host}: a found service with a name that was given up gets a new generation, so no lost create is valid`, () => fixture(host, 0, async at => {
    await unknownService(at, host).then(async first => {
      assert.equal((await at.run('remove', ...words(host))).code, 0);
      await loseCreate(at, host, '--writes', 'on');
      assert.ok((await first.late()).ok);
    });
    assert.deepEqual(await generations(at), [2, 2]);
    const said = await at.run('install', ...asResolve(idsNow(at, host)), '--writes', 'on');
    assert.equal(said.code, 0, said.text);
    assert.match(said.text, /can be of the create call that you gave up before\. The store has writer generation 3 now/);
    assert.deepEqual([await generations(at), await asService(at, 1), await asService(at, 2), await asService(at, 3)], [[3, 3], 'refused', 'refused', 'won']);
    await takesWrites(at);
  }));
  test(`${host}: a found service with a name that was given up is not accepted while a move is open`, () => fixture(host, 0, async at => {
    await seed(at);
    await openMove(at, 'paused');
    assert.equal((await at.run('remove')).code, 0);
    const { late } = await loseCreate(at, host);
    at.edit(record => { record.abandoned = KINDS[host].map(kind => ({ kind, name: record.name, at: new Date().toISOString() })); });
    assert.ok((await late()).ok);
    const before = await stateOf(at), said = await at.run('install', ...asResolve(idsNow(at, host)));
    assert.equal(said.code, 2, said.text);
    assert.match(said.text, /was not accepted, and nothing was changed\. .*move-store --cancel/s);
    assert.deepEqual(await stateOf(at), before);
  }));

  // Texts that must be true in their state.
  test(`${host}: the text of a new generation does not say that nothing was changed, and names the older package`, () => fixture(host, 3, async at => {
    await givenBack(at, host);
    const said = await at.run('install', ...words(host));
    assert.match(said.text, /The store has writer generation 2 now/);
    assert.match(said.text, /works again after "install" with the older package, and then "upgrade" with this package/);
    assert.match(said.text, /A passkey works only while the service has the same host name/);
    assert.doesNotMatch(said.text, /store was not changed|[Nn]othing was changed/);
  }));
  test(`${host}: a found id that is saved: the end of the command does not say that nothing was changed`, () => fixture(host, 3, async at => {
    const { late } = await givenBack(at, host);
    await late();
    if (host === 'cloudflare') at.state.scripts.set(at.read().name, { ...at.state.scripts.get(at.read().name) });
    const said = await at.run('install', ...asResolve(idsNow(at, host)));
    assert.equal(at.read().steps.script.state, 'created', said.text);
    assert.notEqual(said.code, 0);
    assert.doesNotMatch(said.text, /store was not changed|[Nn]othing was changed/);
  }));
  test(`${host}: a found id that is saved: "remove" that refuses after it does not say that nothing was changed`, () => fixture(host, 3, async at => {
    const { late } = await givenBack(at, host);
    await late();
    if (host === 'cloudflare') at.state.scripts.set(at.read().name, {});
    const said = await at.run('remove', ...asResolve(idsNow(at, host)), '--accept-unproven-delete', 'database');
    assert.deepEqual([said.code, at.read().steps.script.state], [2, 'created'], said.text);
    assert.match(said.text, /Nothing else was changed/);
    assert.doesNotMatch(said.text, /Nothing was changed/);
  }));
  test(`${host}: no service and no database: "status" names the commands that make a new store`, () => fixture(host, 0, async at => {
    assert.equal((await at.run('remove')).code, 0);
    at.state.databases.clear();
    const said = await at.run('status');
    assert.doesNotMatch(said.text, /To have a service, run "install"/);
    assert.match(said.text, /"remove --delete-store --accept-unproven-delete database", and then "install": it makes a new, empty store/);
    await at.run('remove', '--delete-store', '--accept-unproven-delete', 'database');
    assert.equal((await at.run('install')).code, 0);
    await takesWrites(at);
  }));
  test(`${host}: no service and a database that was given up: "status" does not name install`, () => fixture(host, 0, async at => {
    assert.equal((await at.run('remove')).code, 0);
    at.edit(({ steps, name }) => { steps.database = { state: 'abandoned', name, abandonedByOperator: new Date().toISOString() }; });
    const said = await at.run('status');
    assert.match(said.text, /nothing is deployed\. .*Use a new record/);
    assert.doesNotMatch(said.text, /To have a service, run "install"/);
  }));

  // An older package gave the step up in its form, and the store is old too.
  for (const version of [2, 3]) test(`${host}: an old form of a given up step and a version ${version} store: this package goes first`, () => fixture(host, version, async at => {
    await givenBack(at, host);
    at.edit(({ steps }) => { for (const kind of KINDS[host]) steps[kind] = { ...steps[kind], state: 'abandoned', abandonedByOperator: new Date().toISOString() }; });
    const before = await stateOf(at);
    for (const verb of [['move-store'], ['upgrade', ...CONFIRM]]) {
      const said = await at.run(...verb);
      assert.deepEqual([said.code, /Run "install" with this package first\. Nothing was changed\./.test(said.text)], [2, true], said.text);
      assert.deepEqual(await stateOf(at), before);
    }
    assert.match((await at.run('status')).text, /Run "install" with this package/);
    await at.run('install');
    assert.deepEqual([await generations(at), at.read().steps.script], [[2, 2], undefined]);
  }));

  // S1: 0.8.0 can leave an open restore beside an unknown step.
  test(`${host}: an open restore and an unknown service step: the restore ends from its file, and then the step is given up`, () => fixture(host, 3, async at => {
    await nextSecond();
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    assert.equal((await at.run('remove')).code, 0);
    const ask = await at.run('restore', ...nameOf(at), '--from', 'file'), count = /--confirm-lost-writes (\d+)/.exec(ask.text)[1];
    let cut = false;
    at.hooks.after = () => { if (at.read().restore && !cut) { cut = true; at.hooks.before = DEAD; } };
    assert.notEqual((await at.run('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', count)).code, 0);
    at.hooks.before = at.hooks.after = null;
    assert.ok(at.read().restore);
    at.edit(({ steps, name }) => { for (const kind of KINDS[host]) steps[kind] = { state: 'sent', name }; });
    const no = await at.run('install', ...words(host)), [line] = printed(no.text);
    assert.equal(no.code, 2, no.text);
    assert.match(line, /^pagefeather manage restore .*--from file/);
    let done = await at.exec(...literal(at, line));
    const more = /--confirm-lost-writes \d+/.exec(done.text);
    if (done.code === 2 && more) done = await at.exec(...literal(at, line), ...more[0].split(' '));
    assert.equal(done.code, 0, done.text);
    assert.equal(at.read().restore, undefined);
    assert.match(done.text, /Before that "install", run "install" of this package with one of these:/);
    // The copy has the schema of before the upgrade, so the older package makes the service of it.
    const given = await at.run('install', ...words(host));
    assert.deepEqual([given.code, at.read().steps.script, await at.versionNow()], [2, undefined, '3'], given.text);
    assert.match(given.text, /Run "install" with the older package, and then "upgrade" with this package\.$/);
    listed(at, host);
  }));

  // S2: the set-up is recorded before the first create call of the service.
  test(`${host}: a store without a writer that the record does not call set up is not "no fence needed"`, () => fixture(host, 0, async at => {
    assert.equal((await at.run('remove', '--delete-store')).code, 0);
    let seen;
    const [method, path] = CREATES[host];
    at.hooks.before = (url, init) => { if (init?.method === method && path.test(new URL(url).pathname)) { seen = at.read().store.setUp; DEAD(); } };
    assert.notEqual((await at.run('install')).code, 0);
    at.hooks.before = null;
    assert.equal(seen, true);
    await at.live(db => db.exec('DELETE FROM writer_authority; DELETE FROM schema_version'));
    at.edit(record => { delete record.store.setUp; });
    const said = await refusedAs(at, host, /The record does not say that the store was set up/);
    assert.match(said.text, /Run "remove --delete-store", and then this command again/);
    await at.run('remove', '--delete-store');
    const given = await at.run('install', ...words(host));
    assert.equal(given.code, 0, given.text);
    await takesWrites(at);
  }));

  // M7: why the store does not refuse the late service by its generation.
  test(`${host}: an entry keeps why no fence was made, and "status" shows it`, () => fixture(host, 1, async at => {
    await givenBack(at, host);
    assert.equal((await at.run('remove', ...words(host))).code, 0);
    assert.deepEqual(at.read().abandoned.map(entry => entry.noFence), KINDS[host].map(() => 'version_1'));
    assert.match((await at.run('status')).text, /given up by you: script .* No fence was made then: a store of version 1 has no writer generation\./);
    for (const [noFence, code] of [['other', 2], ['constructor', 2], [null, 2], [['version_1'], 2], ['store_gone', 3], ['no_writer', 3]]) {
      at.edit(record => { record.abandoned[0].noFence = noFence; });
      assert.equal((await at.run('status')).code, code, String(noFence));
    }
    at.edit(record => { for (const entry of record.abandoned) delete entry.noFence; });
    const plain = await at.run('status');
    assert.deepEqual([plain.code, /No fence was made/.test(plain.text)], [3, false], plain.text);
  }));

  // Every unknown and given up state, with and without an open move, to its end.
  const LATE = [false, true];
  for (const stop of [null, 'planned', 'paused', 'staged', 'retired', 'pointed', 'cancelling']) for (const lands of LATE) {
    test(`${host}: the printed commands end: ${stop ? `open move (${stop})` : 'no move'}, a lost create${lands ? ' that lands' : ''}`, () => fixture(host, 0, async at => {
      await seed(at);
      if (stop) await openMove(at, stop);
      assert.equal((await at.run('remove')).code, 0);
      const { late } = await loseCreate(at, host);
      if (lands) assert.ok((await late()).ok);
      await endsWell(at);
    }));
  }
  for (const verb of [['install'], ['remove'], ['remove', '--delete-store'], ['move-store'], ['upgrade', ...CONFIRM]]) for (const lands of LATE) {
    test(`${host}: the printed commands end: "${verb.join(' ')}" first, a lost create${lands ? ' that lands' : ''}`, () => fixture(host, 0, async at => {
      const { late } = await unknownService(at, host);
      if (lands) assert.ok((await late()).ok);
      await endsWell(at, [...verb, ...verb[0] === 'upgrade' ? [] : words(host)]);
    }));
  }
  for (const verb of [['move-store'], ['upgrade', ...CONFIRM], ['remove']]) test(`${host}: the printed commands end: a found service, "install" is cut after the save, then "${verb[0]}"`, () => fixture(host, 0, async at => {
    const { late } = await unknownService(at, host);
    assert.ok((await late()).ok);
    at.hooks.after = () => { if (at.read().steps.script.state === 'created') at.hooks.before = DEAD; };
    assert.notEqual((await at.run('install', ...asResolve(idsNow(at, host)))).code, 0);
    at.hooks.before = at.hooks.after = null;
    if (verb[0] === 'move-store') {
      const said = await at.run(...verb);
      assert.match(said.text, host === 'bunny' ? /The install is not complete\. Run "install"\. Nothing was changed\./
        : /The service is not complete: .*\. Run "install" first\. Nothing was changed\./);
      assert.deepEqual([said.code, at.read().move], [2, undefined]);
    }
    await endsWell(at, verb);
  }));
  for (const after of ['nothing', 'a new service', 'a new service, removed', 'a second lost create']) test(`${host}: the printed commands end: a service that lands after it was given up, then ${after}`, () => fixture(host, 0, async at => {
    const { late } = await unknownService(at, host);
    assert.equal((await at.run('remove', ...words(host))).code, 0);
    if (after.startsWith('a new')) assert.equal((await at.run('install')).code, 0);
    if (after.endsWith('removed')) assert.equal((await at.run('remove')).code, 0);
    if (after.startsWith('a second')) await loseCreate(at, host);
    assert.ok((await late()).ok);
    if (after === 'a new service' && host === 'bunny') return beside(at);
    await endsWell(at);
  }));
}

// Beside a whole service, the late one is deleted by its ids in the dashboard. "remove" ends the host name too.
async function beside(at) {
  const { origin } = at.read(), red = await at.run('status');
  assert.equal(red.code, 3);
  const lines = red.text.split('\n').filter(line => /you, and it is there/.test(line));
  assert.equal(lines.length, 2, red.text);
  for (const line of lines) {
    const [, kind, id] = /there: (script|pullzone) \S+, with id '(\d+)'\. .*Delete only this id in the dashboard/.exec(line) ?? [];
    assert.ok(kind, line);
    assert.doesNotMatch(line, /"remove"/);
    assert.notEqual(String(at.read().steps[kind].id), id);
    at.state[kind + 's'].delete(id) || at.state[kind + 's'].delete(Number(id));
  }
  const green = await at.run('status');
  assert.deepEqual([green.code, at.read().origin], [0, origin], green.text);
}

test('bunny: one of the two parts of a lost create is not given up alone', () => fixture('bunny', 0, async at => {
  await unknownService(at, 'bunny');
  for (const kind of KINDS.bunny) for (const verb of [['install', '--writes', 'on'], ['remove', '--delete-store']]) {
    const before = await stateOf(at), said = await at.run(...verb, '--abandon-step', kind), [line] = printed(said.text);
    assert.equal(said.code, 2, said.text);
    assert.match(said.text, /One create call makes script and pullzone, so give up both or neither\. Nothing was changed\./);
    assert.deepEqual(literal(at, line).slice(0, verb.length + 4), [...verb, ...words('bunny')]);
    assert.deepEqual(await stateOf(at), before);
  }
  await endsWell(at, ['install', '--abandon-step', 'script']);
}));
for (const alone of KINDS.bunny) test(`bunny: a record of an older package with only the ${alone} given up, and both land: the printed commands end`, () => fixture('bunny', 0, async at => {
  const { late } = await unknownService(at, 'bunny');
  at.edit(record => {
    record.steps[alone] = { ...record.steps[alone], state: 'abandoned', abandonedByOperator: new Date().toISOString() };
  });
  assert.ok((await late()).ok);
  await endsWell(at);
  assert.deepEqual([at.state.scripts.size, at.state.pullzones.size], [1, 1]);
}));
test('bunny: only the script is in the list of given up names, and both parts are there', () => fixture('bunny', 0, async at => {
  const { late } = await unknownService(at, 'bunny');
  at.edit(record => {
    delete record.steps.script;
    record.abandoned = [{ kind: 'script', name: record.name, at: new Date().toISOString() }];
  });
  assert.ok((await late()).ok);
  await endsWell(at);
  assert.deepEqual([at.state.scripts.size, at.state.pullzones.size], [1, 1]);
}));
test('bunny: a found script and a pull zone that is given up: the text names remove before install', () => fixture('bunny', 0, async at => {
  const { late } = await unknownService(at, 'bunny');
  assert.ok((await late()).ok);
  at.state.pullzones.clear();
  for (const script of at.state.scripts.values()) script.linked = [];
  assert.equal((await at.run('install', '--resolve-step', `script=${idsNow(at, 'bunny').script}`)).code, 2);
  const said = await at.run('install', '--abandon-step', 'pullzone');
  assert.match(said.text, /works again after "remove", and then "install"\./);
  await endsWell(at);
}));
test('bunny: a pull zone that is left without its script: "status" names remove, and the commands end', () => fixture('bunny', 0, async at => {
  at.hooks.line = line => { if (/^removed: script /.test(line)) throw new Error('stopped'); };
  assert.notEqual((await at.run('remove')).code, 0);
  at.hooks.line = null;
  const said = await at.run('status');
  assert.match(said.text, /nothing is deployed\. A part of the service is left\. Run "remove"/);
  assert.doesNotMatch(said.text, /To have a service, run "install"/);
}));

// A custom domain that lands late has the old host name, also after the origin changed.
test('cloudflare: a given up custom domain stays visible after the origin changed', () => fixture('cloudflare', 0, async at => {
  loseDomain(at);
  assert.notEqual((await at.run('install', '--origin', ORIGIN)).code, 0);
  at.hooks.before = null;
  assert.equal((await at.run('install', '--abandon-step', 'domain')).code, 0);
  const same = await at.run('status');
  assert.equal(same.code, 0, same.text);
  assert.match(same.text, /given up by you: domain manage\.example\.com\. One read does not show another one than the domain of this install\./);
  const moved = await at.run('install', '--origin', 'https://b.example.com', '--change-host-name-ending-passkeys');
  assert.equal(moved.code, 0, moved.text);
  for (const [id, item] of at.state.domains) if (item.hostname === DOMAIN) at.state.domains.delete(id);
  assert.equal((await at.run('status')).code, 0);
  at.state.domains.set('dom9', { hostname: DOMAIN, service: at.read().name });
  const red = await at.run('status');
  assert.equal(red.code, 3, red.text);
  assert.match(red.text, /it is there: domain manage\.example\.com, with id 'dom9'\. .*Delete only this id in the dashboard/);
  const end = await at.run('remove');
  assert.deepEqual([end.code, at.state.domains.size], [0, 0], end.text);
}));

// The owner puts the host name on another Worker. The lost call can only make a domain of the Worker of this record, so
// that one is not the lost domain.
const ANOTHER = ['--origin', 'https://b.example.com', '--change-host-name-ending-passkeys'], OTHER = 'my\u001b[2Jshop';
const foreignDomain = at => at.state.domains.set('dom9', { hostname: DOMAIN, service: OTHER });
for (const [how, ...routes] of [['given up, and then another origin', ['install', '--abandon-step', 'domain'], ['install', ...ANOTHER]],
  ['given up by "remove"', ['remove', '--abandon-step', 'domain']], ['given up with another origin', ['install', '--abandon-step', 'domain', ...ANOTHER]]]) {
  test(`cloudflare: a given up custom domain that another Worker has now (${how}): no command is red, and a late call is`, () => fixture('cloudflare', 0, async at => {
    loseDomain(at);
    assert.notEqual((await at.run('install', '--origin', ORIGIN)).code, 0);
    at.hooks.before = null;
    for (const route of routes) { const said = await at.run(...route); assert.equal(said.code, 0, said.text); }
    const before = await at.run('status');
    const line = /given up by you: domain manage\.example\.com leads to the Worker 'my\?\[2Jshop'\. That is not of this install, and this command does not change it\./;
    foreignDomain(at);
    const status = await at.run('status');
    assert.deepEqual([status.code, how === 'given up by "remove"' ? 3 : 0], [before.code, status.code], status.text);
    assert.match(status.text, line);
    assert.doesNotMatch(status.text.split('\n').find(text => line.test(text)), /dom9|[Dd]elete|not confirmed/);
    for (const words of [['remove'], ['remove', '--delete-store']]) {
      const said = await at.run(...words);
      assert.equal(said.code, 0, said.text);
      assert.match(said.text, line);
      assert.equal(at.state.domains.get('dom9')?.service, OTHER);
    }
    assert.ok(!at.state.calls.some(call => /DELETE .*dom9/.test(call)));
    assert.deepEqual(at.read().abandoned.map(({ kind, name }) => [kind, name]), [['domain', DOMAIN]]);
    // A domain with no service name can be the lost one.
    for (const service of [undefined, '', ' ', 7]) {
      at.state.domains.set('dom9', { hostname: DOMAIN, service });
      const no = await at.run('remove');
      assert.deepEqual([no.code, at.state.domains.size], [3, 1], no.text);
      assert.match(no.text, /with id 'dom9', is there, and you gave it up\. It was not deleted\. It is not shown to be of this install\./);
    }
    // The late call takes the name over.
    at.state.domains.clear();
    at.state.domains.set('dom7', { hostname: DOMAIN, service: at.read().name });
    const red = await at.run('status');
    assert.equal(red.code, 3);
    assert.match(red.text, /given up by you, and it is there: domain manage\.example\.com, with id 'dom7'/);
    const end = await at.run('remove');
    assert.deepEqual([end.code, at.state.domains.size], [0, 0], end.text);
  }));
}
test('cloudflare: a given up custom domain that another Worker has now does not stop a restore from the file', () => fixture('cloudflare', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  at.edit(record => { record.abandoned = [{ kind: 'domain', name: DOMAIN, at: '2026-12-26T00:00:00.000Z' }]; });
  assert.equal((await at.run('remove')).code, 0);
  const restore = () => at.run('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', '0');
  at.state.domains.set('dom9', { hostname: DOMAIN });
  const no = await restore();
  assert.deepEqual([no.code, /Nothing was changed/.test(no.text)], [2, true], no.text);
  foreignDomain(at);
  const done = await restore();
  assert.deepEqual([done.code, at.state.domains.size], [0, 1], done.text);
}));

// An open restore keeps its way when only the custom domain of an earlier origin is recorded as deleted.
test('cloudflare: an open restore from a bookmark, and a deleted custom domain of an earlier origin: the printed command ends it', () => fixture('cloudflare', 0, async at => {
  const { origin } = at.read(), good = async (...words) => { const said = await at.run(...words); assert.equal(said.code, 0, said.text); };
  await good('install', '--origin', ORIGIN);
  await good('remove');
  await good('install', '--origin', origin, '--change-host-name-ending-passkeys');
  await at.put(3);
  await good('upgrade', ...CONFIRM);
  at.hooks.before = url => { if (String(url).includes('/restore')) DEAD(); };
  assert.equal((await at.run('restore', ...nameOf(at), '--from', 'bookmark', '--confirm-lost-writes', '0')).code, 3);
  at.hooks.before = null;
  assert.deepEqual([at.read().steps.domain.state, at.read().steps.script.state, at.read().restore.from], ['deleted', 'created', 'bookmark']);
  const { text } = await at.run('status'), [line] = printed(text);
  assert.match(line, / --from bookmark /);
  const done = await at.exec(...literal(at, line));
  assert.equal(done.code, 0, done.text);
}));

// The service is whole only when it answers at its origin.
test('cloudflare: a custom domain of an earlier origin is no part of the service: move-store changes the Worker', () => fixture('cloudflare', 0, async at => {
  const { origin } = at.read();
  assert.equal((await at.run('install', '--origin', ORIGIN)).code, 0);
  assert.equal((await at.run('remove')).code, 0);
  assert.equal((await at.run('install', '--origin', origin, '--change-host-name-ending-passkeys')).code, 0);
  assert.equal(at.read().steps.domain?.state, 'deleted');
  const moved = await at.run('move-store');
  assert.equal(moved.code, 0, moved.text);
  await takesWrites(at);
}));
test('cloudflare: a cut move of a service with a custom domain of an earlier origin: the printed commands end', () => fixture('cloudflare', 0, async at => {
  const { origin } = at.read();
  assert.equal((await at.run('install', '--origin', ORIGIN)).code, 0);
  assert.equal((await at.run('remove')).code, 0);
  assert.equal((await at.run('install', '--origin', origin, '--change-host-name-ending-passkeys')).code, 0);
  await openMove(at, 'paused');
  await endsWell(at);
}));
test('cloudflare: a custom domain that was not made: status, upgrade and move-store name it', () => fixture('cloudflare', 0, async at => {
  at.hooks.answer = (url, init) => init?.method === 'PUT' && /\/workers\/domains$/.test(new URL(url).pathname)
    ? new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'no' }] }), { status: 400 }) : undefined;
  assert.notEqual((await at.run('install', '--origin', ORIGIN)).code, 0);
  at.hooks.answer = null;
  assert.equal(at.read().steps.domain?.state === 'created', false);
  const red = await at.run('status');
  assert.deepEqual([red.code, /the custom domain manage\.example\.com was not made, so the service does not answer at its origin\. Run "install"/.test(red.text)], [3, true], red.text);
  const up = await at.run('upgrade', ...CONFIRM);
  assert.notEqual(up.code, 0, up.text);
  assert.match(up.text, /the custom domain manage\.example\.com was not made/);
  const moved = await at.run('move-store');
  assert.deepEqual([moved.code, /The install is not complete\. Run "install"\. Nothing was changed\./.test(moved.text)], [2, true], moved.text);
  await endsWell(at);
}));

test('cloudflare: a Worker that lands after "remove" is named with its way out', () => fixture('cloudflare', 0, async at => {
  const { late } = await unknownService(at, 'cloudflare');
  assert.equal((await at.run('install', ...words('cloudflare'))).code, 0);
  assert.equal((await at.run('remove')).code, 0);
  assert.ok((await late()).ok);
  for (const verb of ['remove', 'status']) assert.match((await at.run(verb)).text, /is there at its id\. It was not deleted\. Run "install", and then "remove", or delete it in the dashboard of the provider\./);
  assert.equal((await at.run('install')).code, 0);
  const end = await at.run('remove');
  assert.deepEqual([end.code, at.state.scripts.size], [0, 0], end.text);
}));

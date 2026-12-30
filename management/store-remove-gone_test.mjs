// The states after a "remove" on Bunny, and the states with a part of a service or a store that is gone: the printed
// commands lead out of each (#4692). Local and Cloudflare states after a "remove" are in store-remove-states_test.mjs.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DELETE_READS } from './install/engine.mjs';
import { CONFIRM, CREATES, HOSTED, TOKEN, environments, fixture, nextSecond, openMove, takesWrites } from './fixtures/store-install.mjs';
import { REMOVES, follow, older, olderMoves, reach, seedMove, snapshot, stepsIn, walk, writesAgain } from './fixtures/store-remove.mjs';

for (const host of HOSTED.filter(host => host === 'bunny')) for (const how of REMOVES) {
  if (host !== 'bunny' && how === 'token stays') continue;
  test(`${host}: remove, ${how}: each state has a way out that is printed`, () => walk(host, how));
}

// #4749: the create request of a service does not arrive, and the owner gives that step up. The store and its record
// are whole, so the printed commands must lead back to a service on the same store.
for (const host of HOSTED) for (const then of ['nothing', 'remove', 'remove --delete-store']) {
  test(`${host}: an abandoned service step, then ${then}: the printed commands give a service again`, () => fixture(host, 0, async at => {
    await at.live(db => db.exec(`INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p');
      INSERT INTO sites (tenant, id) VALUES ('t', 's');
      INSERT INTO tokens (digest, tenant, principal, expires_at) VALUES ('${TOKEN}', 't', 'p', 9999999999999)`));
    const rows = () => at.live(db => ['tenants', 'principals', 'sites', 'tokens'].map(table => db.prepare(`SELECT * FROM ${table}`).all()));
    const before = await rows(), { storeId, steps: { database } } = at.read();
    assert.equal((await at.run('remove')).code, 0);
    let lost = 0;
    const [method, path] = CREATES[host];
    at.hooks.before = (url, init) => {
      if (init?.method !== method || !path.test(new URL(url).pathname)) return;
      lost++;
      throw new Error('connection reset');
    };
    const stop = await at.run('install');
    at.hooks.before = null;
    const kinds = [...new Set([...stop.text.matchAll(/--abandon-step ([a-z]+)/g)].map(([, kind]) => kind))];
    assert.deepEqual([lost, stop.code === 0, at.state.scripts.size, kinds[0]], [1, false, 0, 'script'], stop.text);
    await at.run('install', ...kinds.flatMap(kind => ['--abandon-step', kind]));
    if (then !== 'nothing') await at.run(...then.split(' '));
    const { why, log } = await follow(at);
    assert.equal(why, undefined, `${why}\n${log.join('\n')}`);
    assert.equal(at.state.scripts.size, 1);
    assert.equal(at.state.databases.size, 1);
    if (then.endsWith('store')) return;
    assert.deepEqual([at.read().storeId, at.read().steps.database.id], [storeId, database.id]);
    assert.deepEqual(await rows(), before);
  }));
}

// #4791: a part of the service is gone and the record still has it, because "remove" was cut off or because another
// hand deleted the part. The printed commands lead back to a service on the same store.
const PARTS = [['cloudflare', 'script', '/workers/scripts/'], ['cloudflare', 'domain', '/workers/domains/'],
  ['bunny', 'pullzone', '/pullzone/'], ['bunny', 'script', '/compute/script/']];
for (const [host, kind, path] of PARTS) for (const by of ['a cut-off remove', 'another hand']) {
  test(`${host}: the ${kind} is gone after ${by}: the printed commands give a service again`, () => fixture(host, 0, async at => {
    if (kind === 'domain') assert.equal((await at.run('install', '--origin', 'https://manage.example.com')).code, 0);
    await at.live(db => db.exec("INSERT INTO tenants VALUES ('t')"));
    const { storeId, steps } = at.read(), environment = Object.values(environments[host])[0];
    if (by === 'another hand') {
      const url = host === 'bunny' ? `https://api.bunny.net${path}${steps[kind].id}`
        : `https://api.cloudflare.com/client/v4/accounts/fixture-account${path}${steps[kind].id}`;
      const gone = await at.send(url, { method: 'DELETE', headers: host === 'bunny' ? { AccessKey: environment } : { authorization: `Bearer ${environment}` } });
      assert.ok(gone.ok, `${gone.status}`);
    } else {
      // The provider deletes the part. The process stops before the record says so.
      at.hooks.after = (url, init) => {
        if (init?.method === 'DELETE' && url.includes(path)) at.hooks.before = () => { throw new Error('stopped'); };
        if (at.hooks.before) throw new Error('stopped');
      };
      assert.notEqual((await at.run('remove')).code, 0);
      at.hooks.before = at.hooks.after = null;
    }
    assert.deepEqual([at.read().steps[kind].state, Boolean(at.read().steps[kind].deleteSent)], ['created', by !== 'another hand']);
    const state = await at.run('status');
    assert.match(state.text, new RegExp(`${kind} \\S+: not there\\..* Run "remove", and then "install"`), state.text);
    assert.equal(/another hand/.test(state.text), by === 'another hand', state.text);
    // Without its script, a pull zone cannot be shown to be of this install. The text tells the owner to delete it.
    const lines = [];
    at.hooks.line = line => { lines.push(line); if (/If it does, delete it there, then run/.test(line)) at.state.pullzones.clear(); };
    const { why, log } = await follow(at);
    assert.equal(why, undefined, `${why}\n${log.join('\n')}`);
    // The store is kept, and the record is the only list that names it.
    assert.doesNotMatch(lines.join('\n'), /you can delete the record file/);
    if (kind === 'pullzone' && by === 'another hand') assert.match(lines.join('\n'), /Keep the record: it names the store database/);
    if (host === 'bunny' && kind === 'script' && by === 'another hand') assert.match(lines.join('\n'), /Keep the record: that script \S+ is gone is your word/);
    assert.equal(at.read().storeId, storeId);
    await takesWrites(at);
  }));
}

// #4801 and #4750: a store of the record is gone. The commands that a text prints lead to "status" 0, and the word of
// the owner for a store that the service does not use sends no delete.
const WORD = '--accept-unproven-delete';
const byHand = (at, key) => at.state.databases.delete(at.read().steps[key].id);
const deletes = at => at.state.calls.filter(call => call.startsWith('DELETE '));
const isRead = (url, id) => new URL(url).pathname.endsWith(`/${id}`);
const isDelete = (url, init) => init?.method === 'DELETE' && /\/databases?\//.test(new URL(url).pathname);
const tenants = at => at.live(db => db.prepare("SELECT count(*) AS n FROM tenants WHERE id = 't'").get().n);
const done = async (at, code, ...words) => {
  const said = await at.run(...words);
  assert.equal(said.code, code, `${words.join(' ')}: ${said.text}`);
  return said;
};
// The check of the word reads a store DELETE_READS times, and the command then reads it again. act runs before read number n.
function atRead(at, id, n, act) {
  let reads = 0;
  at.hooks.before = url => { if (isRead(url, id) && ++reads >= n) return act(reads); };
}
const cutRead = () => { throw new Error('connection reset'); };
// Another store at the id of the store: it has no tables. Gives the function that puts the store back.
function emptyStore(at, id) {
  const item = at.state.databases.get(id), { db } = item;
  item.db = new DatabaseSync(':memory:');
  return () => { item.db.close(); item.db = db; };
}
// A finished move: "database2" is the old store, which the service does not use.
async function keepOld(at) {
  at.hooks.options = { lossWindow: 0 };
  await seedMove(at);
  await done(at, 0, 'move-store');
  assert.deepEqual([at.read().move, at.read().steps.database2.state], [undefined, 'created']);
}
// A store move that is not finished, with an older store that an earlier move left.
async function secondMove(at, stop) {
  await keepOld(at);
  await openMove(at, stop);
  assert.equal(at.read().move.key, 'database3');
}
// An almost finished move of the older package, or of its stand-in.
async function olderPointed(at) {
  if (!older.run) await seedMove(at);
  await openMove(at, 'pointed', olderMoves(at));
  if (!older.run) at.edit(record => { delete record.move.schema; });
}
async function ends(at, first) {
  const { why, log } = await follow(at, undefined, first);
  assert.equal(why, undefined, `${why}\n${log.join('\n')}`);
  return log;
}

for (const host of HOSTED) for (const first of ['status', 'install', 'upgrade', 'move-store', 'remove']) {
  test(`${host}: a kept store that is gone: the printed commands end it: ${first}`, () => fixture(host, 0, async at => {
    await keepOld(at);
    const { steps, storeId } = at.read();
    byHand(at, 'database2');
    at.state.calls.length = 0;
    const said = await at.run(first);
    assert.equal(said.code, ['status', 'remove'].includes(first) ? 3 : 2, said.text);
    assert.match(said.text, /The service does not use this store\. If it is gone, run "remove --accept-unproven-delete database2"\./);
    if (first === 'remove') assert.doesNotMatch(said.text, new RegExp(`kept: the store database ${steps.database2.name}`));
    await ends(at, first);
    if (first !== 'remove') assert.deepEqual(deletes(at), []);
    const after = at.read();
    assert.deepEqual([after.storeId, after.steps.database.id, after.steps.database2.state, await tenants(at)], [storeId, steps.database.id, 'deleted', 1]);
    await takesWrites(at);
  }));
}

for (const host of HOSTED) {
  test(`${host}: the reply of the database delete is lost: the printed commands give a new store`, () => fixture(host, 0, async at => {
    at.hooks.after = (url, init) => {
      if (isDelete(url, init)) at.hooks.before = () => { throw new Error('connection reset'); };
      if (at.hooks.before) throw new Error('connection reset');
    };
    const lost = await at.run('remove', '--delete-store');
    at.hooks.before = at.hooks.after = null;
    assert.equal(lost.code, 3, lost.text);
    assert.match(lost.text, /remove --delete-store/);
    assert.deepEqual([at.state.databases.size, at.read().steps.database.state], [0, 'created']);
    // This key sent the delete, so no word is needed.
    const state = await done(at, 3, 'status');
    assert.match(state.text, /Run "remove --delete-store", and then "install"/);
    const no = await done(at, 3, 'remove');
    assert.doesNotMatch(no.text, /kept: the store database/);
    await ends(at, 'status');
    await takesWrites(at);
  }));

  test(`${host}: a stop just after the delete of the service: the printed commands give it again`, () => fixture(host, 0, async at => {
    await seedMove(at);
    const { storeId } = at.read();
    at.hooks.after = (url, init) => {
      if (init?.method === 'DELETE' && /script/.test(url)) at.hooks.before = () => { throw new Error('stopped'); };
      if (at.hooks.before) throw new Error('stopped');
    };
    assert.notEqual((await at.run('remove')).code, 0);
    at.hooks.before = at.hooks.after = null;
    assert.deepEqual([at.state.scripts.size, at.read().steps.script.state], [0, 'created']);
    for (const verb of ['install', 'upgrade', 'status']) {
      const { text } = await at.run(verb);
      assert.match(text, /Run "remove", and then "install"/, verb);
      assert.doesNotMatch(text, /code: RED|write switch: (?!off)/, verb);
    }
    await ends(at, 'install');
    assert.deepEqual([at.read().storeId, await tenants(at)], [storeId, 1]);
    await takesWrites(at);
  }));

  for (const more of ['nothing else', 'another generation', 'a kept store', 'a kept store that is gone too']) {
    test(`${host}: the store of the service is gone: the text says that its data went, and names the way: ${more}`, () => fixture(host, 0, async at => {
      const both = more === 'a kept store that is gone too';
      if (/^a kept store/.test(more)) await keepOld(at);
      // A restore gave the store generation 2.
      if (more === 'another generation') {
        await reach(at, host, { version: 3, generation: 2 }, 'no remove');
        await nextSecond();
        await done(at, 0, 'upgrade', ...CONFIRM);
      }
      const { steps, generation } = at.read();
      byHand(at, 'database');
      for (const verb of ['status', 'install']) {
        const { text } = await at.run(verb);
        assert.match(text, /If it is gone, its data is gone too\. Run "remove --delete-store --accept-unproven-delete database", and then "install"/, verb);
        assert.match(text, /That command also deletes these, if they are there: the service/, verb);
        assert.equal(text.includes(`the store database ${steps.database2?.name}`), /^a kept store/.test(more), text);
        assert.equal(/stops one time/.test(text), generation !== 1, text);
      }
      if (both) {
        byHand(at, 'database2');
        const { text } = await done(at, 3, 'status');
        assert.match(text, new RegExp(`database2 ${steps.database2.name}: not there\\..* First do what the line of the store database ${steps.database.name} says\\.`));
        assert.doesNotMatch(text, /database2"/);
      }
      const log = await ends(at, 'status');
      assert.match(log.join('\n'), /remove --delete-store --accept-unproven-delete database = 3/);
      if (both) assert.match(log.join('\n'), /remove --delete-store --accept-unproven-delete database2 = 3/);
      assert.notEqual(at.read().steps.database.id, steps.database.id);
      await takesWrites(at);
    }));
  }

  for (const key of ['database', 'database2']) test(`${host}: remove never says that an absent store is kept: ${key}`, () => fixture(host, 0, async at => {
    await keepOld(at);
    const { steps } = at.read();
    byHand(at, key);
    const said = await done(at, 3, 'remove');
    const other = steps[key === 'database' ? 'database2' : 'database'].name;
    assert.match(said.text, new RegExp(`not there: the store database ${steps[key].name}\\.`));
    assert.doesNotMatch(said.text, new RegExp(`kept: the store database ${steps[key].name}`));
    assert.match(said.text, new RegExp(`kept: the store database ${other}`));
  }));

  test(`${host}: a kept store that is seen again after the check is not deleted by your word`, () => fixture(host, 0, async at => {
    await keepOld(at);
    const { id } = at.read().steps.database2;
    // The check reads "absent" and the list does not show it. After the list, the database is there.
    const item = at.state.databases.get(id);
    let hidden = true, reads = 0;
    at.state.databases.delete(id);
    at.hooks.before = url => {
      if (hidden && isRead(url, id)) reads++;
      if (hidden && reads > DELETE_READS) { hidden = false; at.state.databases.set(id, item); }
    };
    at.state.calls.length = 0;
    const said = await done(at, 3, 'remove', WORD, 'database2');
    at.hooks.before = null;
    assert.equal(hidden, false, 'the store did not come back');
    assert.match(said.text, /is there\. No delete was sent\. Run "status"\./);
    assert.deepEqual([deletes(at), at.state.databases.has(id), at.read().steps.database2.state], [[], true, 'created']);
    await done(at, 0, 'status');
  }));

  test(`${host}: a kept store that this key deleted, with a lost reply: your word ends with 0`, () => fixture(host, 0, async at => {
    await keepOld(at);
    const { steps } = at.read();
    // The delete of the store of the service fails. The reply of the delete of the kept one is lost.
    at.hooks.answer = (url, init) => isDelete(url, init) && url.includes(steps.database.id) ? new Response('{}', { status: 500 }) : null;
    at.hooks.after = (url, init) => { if (isDelete(url, init) && url.includes(steps.database2.id)) throw new Error('connection reset'); };
    await done(at, 3, 'remove', '--delete-store');
    at.hooks.answer = at.hooks.after = null;
    assert.deepEqual([at.state.databases.size, at.read().steps.database2.state], [1, 'created']);
    at.state.calls.length = 0;
    await done(at, 0, 'remove', WORD, 'database2');
    assert.deepEqual([deletes(at), at.read().steps.database2.state], [[], 'deleted']);
    await ends(at, 'install');
    assert.equal(at.read().steps.database.id, steps.database.id);
  }));

  test(`${host}: a key that sees no database proves nothing for a kept store`, () => fixture(host, 0, async at => {
    await keepOld(at);
    const bytes = readFileSync(at.path, 'utf8'), live = [...at.state.databases], { id } = at.read().steps.database;
    at.state.databases.clear();
    at.state.calls.length = 0;
    // Without "--delete-store", the word for the store of the service changes nothing.
    for (const words of [['database2'], ['database', 'database2'], ['database2', 'database']]) {
      const said = await done(at, 2, 'remove', ...words.flatMap(key => [WORD, key]));
      assert.match(said.text, /this key does not see the store database \S+ of the service, so it proves nothing\. Run "status"\. Nothing was changed\./);
      assert.deepEqual([readFileSync(at.path, 'utf8'), deletes(at)], [bytes, []]);
    }
    for (const [key, item] of live) at.state.databases.set(key, item);
    // The store of the service is there, and its read fails.
    byHand(at, 'database2');
    atRead(at, id, 1, cutRead);
    assert.match((await done(at, 2, 'remove', WORD, 'database2')).text, /this key does not see the store database \S+ of the service/);
    at.hooks.before = null;
    assert.deepEqual([readFileSync(at.path, 'utf8'), deletes(at)], [bytes, []]);
  }));

  test(`${host}: a kept store under your word: each text of a fault names the same command, which keeps the service`, () => fixture(host, 0, async at => {
    await keepOld(at);
    const { steps } = at.read(), { id, name } = steps.database2, next = `${at.path}.${process.pid}.tmp`, item = at.state.databases.get(id);
    byHand(at, 'database2');
    const bytes = readFileSync(at.path, 'utf8'), last = 2 * DELETE_READS + 1;
    at.state.calls.length = 0;
    const FAULTS = [
      ['the read fails', DELETE_READS + 1, cutRead, /delete or read failed\./],
      // The next call is the list.
      ['the list fails', last, () => { at.hooks.before = cutRead; }, /delete or read failed\./],
      ['the list shows the name', last, () => { at.state.databases.set('990', { name, db: null }); }, /or a list shows it\. The list shows this name with another id: '?990'?\./],
      ['the save fails', last, () => { mkdirSync(next, { recursive: true }); }, /delete or read failed\./],
    ];
    let printed;
    for (const [fault, n, act, text] of FAULTS) {
      atRead(at, id, n, act);
      const said = await done(at, 3, 'remove', WORD, 'database2');
      at.hooks.before = null;
      at.state.databases.delete('990');
      rmSync(next, { recursive: true, force: true });
      assert.match(said.text, text, fault);
      printed = stepsIn(said.text);
      assert.deepEqual(printed.map(({ words }) => words.join(' ')), ['remove --accept-unproven-delete database2'], `${fault}: ${said.text}`);
      assert.match(said.text, /The service and its store were not touched\./, fault);
      assert.equal(readFileSync(at.path, 'utf8'), bytes, fault);
    }
    await done(at, 3, ...printed[0].words);
    assert.deepEqual([deletes(at), at.state.scripts.size, at.state.pullzones.size, at.read().steps.database2.state], [[], 1, host === 'bunny' ? 1 : 0, 'deleted']);
    await takesWrites(at);
    // With "--delete-store", the text has it too.
    at.edit(record => { record.steps.database2 = steps.database2; });
    atRead(at, id, DELETE_READS + 2, cutRead);
    const said = await done(at, 3, 'remove', '--delete-store', WORD, 'database2');
    at.hooks.before = null;
    assert.match(said.text, /database2 \S+ delete or read failed\. Run "remove --delete-store --accept-unproven-delete database2" again\./);
    // The store is there again and its delete fails. The word is refused for a store that is there, so the text does not name it.
    atRead(at, id, DELETE_READS + 1, () => { at.state.databases.set(id, item); });
    at.hooks.answer = (url, init) => isDelete(url, init) ? new Response('{}', { status: 500 }) : null;
    const back = await done(at, 3, 'remove', '--delete-store', WORD, 'database2');
    at.hooks.before = at.hooks.answer = null;
    assert.match(back.text, /database2 \S+ delete or read failed\. Run: pagefeather manage remove --delete-store /);
    assert.doesNotMatch(back.text, /accept-unproven-delete database2/);
    at.state.databases.delete(id);
    at.edit(record => { delete record.steps.database2.deleteSent; });
    // Without the word, the text gives the complete command.
    assert.match((await done(at, 3, 'remove', '--delete-store')).text, /database2 \S+ was not there.* If you deleted it, run "remove --delete-store --accept-unproven-delete database2"\./);
    await done(at, 3, 'remove', '--delete-store', WORD, 'database2');
    assert.ok(Object.values(at.read().steps).every(({ state }) => state === 'deleted'));
  }));

  test(`${host}: your word for two kept stores in one command, and for the script`, () => fixture(host, 0, async at => {
    await keepOld(at);
    await done(at, 0, 'move-store');
    const { steps, keyMark } = at.read(), states = () => ['script', 'database', 'database2', 'database3'].map(key => at.read().steps[key].state);
    byHand(at, 'database2');
    byHand(at, 'database3');
    const bytes = readFileSync(at.path, 'utf8');
    at.state.calls.length = 0;
    await done(at, 3, 'remove', WORD, 'database2', WORD, 'database3');
    assert.deepEqual([states(), deletes(at)], [['created', 'created', 'deleted', 'deleted'], []]);
    await takesWrites(at);
    // The delete of the last one is proven. A fault at the first one stops the command before the service.
    writeFileSync(at.path, bytes);
    at.edit(record => { record.steps.database3.deleteSent = keyMark; });
    const scripts = [...at.state.scripts];
    at.state.scripts.clear();
    at.state.calls.length = 0;
    atRead(at, steps.database2.id, DELETE_READS + 1, cutRead);
    const said = await done(at, 3, 'remove', WORD, 'script', WORD, 'database2', WORD, 'database3');
    at.hooks.before = null;
    assert.match(said.text, /removed: database3/);
    assert.deepEqual([states(), deletes(at)], [['created', 'created', 'created', 'deleted'], []], said.text);
    for (const [key, item] of scripts) at.state.scripts.set(key, item);
  }));

  test(`${host}: your word is not taken for the new store of a move that can go back`, () => fixture(host, 0, async at => {
    await seedMove(at);
    await openMove(at, 'paused');
    const { steps } = at.read();
    byHand(at, 'database2');
    const bytes = readFileSync(at.path, 'utf8');
    const said = await done(at, 2, 'remove', WORD, 'database2');
    assert.match(said.text, /it is the new store of a move that is not finished\. Run "move-store --cancel"\. Nothing was changed\./);
    assert.equal(readFileSync(at.path, 'utf8'), bytes);
    assert.match((await done(at, 3, 'status')).text, /database2 \S+: not there\..* The old store has the data\. Run "move-store --cancel"\./);
    await done(at, 0, 'move-store', '--cancel');
    assert.deepEqual([at.read().steps.database.id, await tenants(at)], [steps.database.id, 1]);
    await takesWrites(at);
  }));

  test(`${host}: a move that is paused, a removed service and a new store that is gone: the printed commands end it`, () => fixture(host, 0, async at => {
    await seedMove(at);
    await openMove(at, 'paused');
    const { steps } = at.read();
    await done(at, 0, 'remove');
    byHand(at, 'database2');
    // The cancel needs the service, so the line of the new store names "install" before it.
    assert.match((await done(at, 3, 'status')).text, /database2 \S+: not there\..* its service is not complete\. Run "install"\. Then run "move-store" or "move-store --cancel"\./);
    await ends(at, 'status');
    assert.deepEqual([at.read().move, at.read().steps.database.id, await tenants(at)], [undefined, steps.database.id, 1]);
  }));

  test(`${host}: a second move is open and the store of the first one is gone: status names only the way of that store`, () => fixture(host, 0, async at => {
    await secondMove(at, 'staged');
    const { steps } = at.read();
    byHand(at, 'database2');
    const state = await done(at, 3, 'status');
    assert.doesNotMatch(state.text, /move-store/);
    assert.match(state.text, /a snapshot file of a store move is left at \S+\. It holds the store\.$/m);
    assert.match(state.text, /A store move is not finished, and a store database of this record is not there\. First do what the line of that database says\./);
    // A word with "--delete-store" would delete the two stores of the move.
    assert.match(state.text, new RegExp(`database2 ${steps.database2.name}: not there\\..* run "remove --accept-unproven-delete database2"\\.`));
    assert.doesNotMatch(state.text, /--delete-store/);
    at.state.calls.length = 0;
    const said = await done(at, 3, 'remove', WORD, 'database2');
    assert.deepEqual([deletes(at), at.read().move?.key], [[], 'database3']);
    assert.match(said.text, /The service and its store were not touched\.\n.*move-store/);
    await done(at, 0, 'move-store', '--cancel');
    assert.deepEqual([at.read().steps.database.id, await tenants(at)], [steps.database.id, 1]);
    await takesWrites(at);
  }));

  test(`${host}: the old store of an almost finished move is gone: your word, and then the move ends`, () => fixture(host, 0, async at => {
    await seedMove(at);
    await openMove(at, 'pointed');
    const { steps } = at.read();
    byHand(at, 'database2');
    assert.match((await done(at, 3, 'status')).text, /The new store has the data\. If the old one is gone, run "remove --accept-unproven-delete database2", and then "move-store"\./);
    at.state.calls.length = 0;
    await done(at, 3, 'remove', WORD, 'database2');
    assert.deepEqual([deletes(at), at.read().move?.pointed], [[], true]);
    const end = await at.run('move-store');
    assert.doesNotMatch(end.text, /The old database is kept/);
    assert.equal(at.read().move, undefined, end.text);
    if (host === 'bunny') await at.run('upgrade', '--rotate-store-credential');
    assert.deepEqual([at.read().steps.database.id, await tenants(at)], [steps.database.id, 1]);
    await takesWrites(at);
  }));

  for (const stop of ['pointed', 'paused']) {
    test(`${host}: remove --delete-store of a move took the store of the service, and the other one is gone: the same command ends it: ${stop}`, () => fixture(host, 0, async at => {
      await seedMove(at);
      await openMove(at, stop);
      const { id } = at.read().steps.database2;
      at.hooks.answer = (url, init) => isDelete(url, init) && url.includes(id) ? new Response('{}', { status: 500 }) : null;
      await done(at, 3, 'remove', '--delete-store');
      at.hooks.answer = null;
      assert.deepEqual([at.read().steps.database.state, at.read().steps.database2.state], ['deleted', 'created']);
      at.edit(record => { delete record.steps.database2.deleteSent; });
      byHand(at, 'database2');
      const state = await done(at, 3, 'status');
      assert.match(state.text, /If it is gone, run "remove --delete-store --accept-unproven-delete database2"\./);
      assert.doesNotMatch(state.text, /The new store has the data/);
      const bytes = readFileSync(at.path, 'utf8'), { move } = at.read(), had = snapshot(at);
      // A key of another account reads nothing of the record.
      at.edit(record => { record.keyMark = 'another key'; });
      for (const more of [[], ['--delete-store']]) {
        assert.match((await done(at, 2, 'remove', ...more, WORD, 'database2')).text, /this key cannot be shown to be of the same account as the install/);
        assert.equal(at.read().steps.database2.state, 'created');
      }
      writeFileSync(at.path, bytes);
      // Without "--delete-store", the word changes the step and not the move.
      const said = await done(at, 3, 'remove', WORD, 'database2');
      assert.deepEqual([at.read().move, snapshot(at), at.read().steps.database2.state], [move, had, 'deleted']);
      assert.match(said.text, /A store move is not finished, and the delete of its stores did not end\. Run: pagefeather manage remove --delete-store /);
      writeFileSync(at.path, bytes);
      await done(at, 3, 'remove', '--delete-store', WORD, 'database2');
      assert.deepEqual([at.read().move, snapshot(at)], [undefined, false]);
      await writesAgain(at, host);
    }));
  }

  test(`${host}: remove --delete-store takes your word for the new store of a move that can go back`, () => fixture(host, 0, async at => {
    await seedMove(at);
    await openMove(at, 'paused');
    byHand(at, 'database2');
    await done(at, 3, 'remove', '--delete-store', WORD, 'database2');
    assert.ok(Object.values(at.read().steps).every(({ state }) => state === 'deleted'));
    assert.deepEqual([at.read().move, snapshot(at), at.state.databases.size], [undefined, false, 0]);
  }));

  test(`${host}: your word ends a move of the older package only for its old store, and only while the new store holds the data`, () => fixture(host, 0, async at => {
    await secondMove(at, 'pointed');
    at.edit(record => { delete record.move.schema; });
    const { move, steps, storeId } = at.read();
    // The store of an earlier move.
    byHand(at, 'database2');
    assert.match((await done(at, 3, 'remove', WORD, 'database2')).text, /A store move of an older package is not finished/);
    assert.deepEqual([at.read().move, snapshot(at), at.read().steps.database2.state], [move, true, 'deleted']);
    byHand(at, 'database3');
    at.state.calls.length = 0;
    const bytes = readFileSync(at.path, 'utf8'), word = ['remove', WORD, 'database3'];
    const LEFT = /The snapshot file \S+\.move-snapshot is what is left of the old store, and your word would delete it\. Run "status"\. Nothing was changed\./;
    const refused = async (why, bytesNow = bytes) => {
      const said = await done(at, 2, ...word);
      assert.match(said.text, why);
      assert.match(said.text, LEFT);
      assert.deepEqual([readFileSync(at.path, 'utf8'), snapshot(at), deletes(at)], [bytesNow, true, []]);
    };
    const back = emptyStore(at, steps.database.id);
    await refused(/the store database \S+ of the service does not hold the store of this install\./);
    if (host === 'bunny') {
      // The read makes a token after a revoke, so the record does not say any more that all of them are ended.
      at.edit(record => { record.store.revoked = '2026-12-27T00:00:00.000Z'; });
      assert.match((await done(at, 2, ...word)).text, /Run "status"\. Nothing else was changed\./);
      assert.deepEqual([at.read().store.revoked, at.read().move, snapshot(at)], [undefined, move, true]);
      writeFileSync(at.path, bytes);
    }
    back();
    at.edit(record => { record.storeId = '00000000-0000-4000-8000-000000000000'; });
    await refused(/does not hold the store of this install\./, readFileSync(at.path, 'utf8'));
    writeFileSync(at.path, bytes);
    // The store cannot be read.
    at.hooks.before = (url, init) => { if (init?.method !== 'GET' && init?.body && !isDelete(url, init)) throw new Error('connection reset'); };
    await refused(/the store database \S+ of the service was not read\./);
    at.hooks.before = null;
    const said = await done(at, 3, ...word);
    assert.match(said.text, /The store move of the older package ends here, and its snapshot file is deleted\./);
    assert.deepEqual([at.read().move, snapshot(at), at.read().steps.database3.state, at.read().storeId, deletes(at)], [undefined, false, 'deleted', storeId, []]);
    assert.equal(await tenants(at), 1);
  }));

  test(`${host}: remove --delete-store keeps an old store that is there, and never says that an absent new one is kept`, () => fixture(host, 0, async at => {
    await seedMove(at);
    await openMove(at, 'paused');
    const { steps } = at.read();
    byHand(at, 'database2');
    at.hooks.answer = (url, init) => isDelete(url, init) ? new Response('{}', { status: 500 }) : null;
    const said = await done(at, 3, 'remove', '--delete-store');
    at.hooks.answer = null;
    assert.match(said.text, new RegExp(`not there: the store database ${steps.database2.name}\\.`));
    assert.doesNotMatch(said.text, new RegExp(`kept: the store database ${steps.database2.name}`));
    assert.ok(at.state.databases.has(steps.database.id));
  }));

  test(`${host}: the old store of a move of the older package is gone: your word ends the move in one save`, () => fixture(host, older.run ? 3 : 0, async at => {
    await olderPointed(at);
    const { steps } = at.read();
    byHand(at, 'database2');
    assert.match((await done(at, 3, 'status')).text, /run "remove --accept-unproven-delete database2": it says what comes next\./);
    // The process stops directly after the save.
    at.state.calls.length = 0;
    at.hooks.line = line => { if (/recorded as removed, not proven: database2/.test(line)) throw new Error('stopped'); };
    assert.notEqual((await at.run('remove', WORD, 'database2')).code, 0);
    at.hooks.line = null;
    assert.deepEqual([at.read().move, at.read().steps.database2.state, deletes(at)], [undefined, 'deleted', []]);
    // The process stopped before the delete of the file. The cancel deletes it.
    assert.match((await done(at, 2, 'move-store', '--cancel')).text, /There is no move to cancel/);
    assert.equal(snapshot(at), false);
    let last = await at.run('upgrade', ...CONFIRM);
    if (host === 'bunny') {
      await at.run('upgrade', '--rotate-store-credential');
      last = await at.run('upgrade', ...CONFIRM);
    }
    assert.equal(last.code, 0, last.text);
    assert.deepEqual([at.read().steps.database.id, await tenants(at)], [steps.database.id, 1]);
    await takesWrites(at);
  }, { older }));

  test(`${host}: the word for a move of the older package whose save fails keeps the move and its snapshot`, () => fixture(host, older.run ? 3 : 0, async at => {
    await olderPointed(at);
    byHand(at, 'database2');
    const bytes = readFileSync(at.path, 'utf8'), had = snapshot(at);
    // After the last read of the check, the new file of the record cannot be made. The snapshot file can still be deleted.
    const next = `${at.path}.${process.pid}.tmp`;
    let reads = 0;
    at.hooks.before = url => { if (isRead(url, at.read().steps.database2.id) && ++reads === DELETE_READS + 1) mkdirSync(next); };
    const said = await at.run('remove', WORD, 'database2');
    at.hooks.before = null;
    rmSync(next, { recursive: true });
    assert.notEqual(said.code, 0);
    assert.match(said.text, /delete or read failed\. Run "remove --accept-unproven-delete database2" again\./);
    assert.doesNotMatch(said.text, /The store move of the older package ends here/);
    assert.deepEqual([readFileSync(at.path, 'utf8'), snapshot(at)], [bytes, had], said.text);
  }, { older }));

  test(`${host}: one command takes your word for the script and for a kept store`, () => fixture(host, 0, async at => {
    await keepOld(at);
    const { storeId } = at.read();
    byHand(at, 'database2');
    at.state.scripts.clear();
    await done(at, 3, 'remove', WORD, 'script', WORD, 'database2');
    assert.deepEqual([at.read().steps.script.state, at.read().steps.database2.state], ['deleted', 'deleted']);
    if (host === 'bunny') {
      at.state.pullzones.clear();
      await done(at, 3, 'remove', WORD, 'pullzone');
    }
    await done(at, 0, 'install');
    assert.deepEqual([at.read().storeId, await tenants(at)], [storeId, 1]);
    await takesWrites(at);
  }));

  test(`${host}: status names no "install" while something of the record is not there`, () => fixture(host, 0, async at => {
    if (host === 'cloudflare') await done(at, 0, 'install', '--origin', 'https://manage.example.com');
    await keepOld(at);
    byHand(at, 'database2');
    if (host === 'cloudflare') {
      // The custom domain is not there after a "remove" that did not end.
      at.edit(record => { record.steps.domain = { name: record.steps.domain.name, state: 'deleted' }; });
    }
    at.edit(record => { record.fence = { storeId: record.storeId, from: record.generation, to: record.generation + 1 }; });
    // The draft and the settings of the route are not as they must be.
    if (host === 'bunny') for (const zone of at.state.pullzones.values()) zone.CacheControlMaxAgeOverride = 60;
    else for (const script of at.state.scripts.values()) script.subdomain = { enabled: true, previews_enabled: true };
    at.state.tamper = 'other code';
    const { text } = await done(at, 3, 'status');
    assert.match(text, /A command that changes the writer generation of the store stopped\./);
    if (host === 'cloudflare') {
      assert.match(text, /so the service does not answer at its origin/);
      assert.match(text, /not confirmed: version URLs are on\n/);
    }
    assert.doesNotMatch(text, /"install"/, text);
    assert.match(text, /run "remove --accept-unproven-delete database2"/);
  }));

  test(`${host}: the service is removed and a kept store is gone: status names no way to a service`, () => fixture(host, 0, async at => {
    await keepOld(at);
    await done(at, 0, 'remove');
    byHand(at, 'database2');
    const { text } = await done(at, 3, 'status');
    assert.match(text, /^code: nothing is deployed$/m);
    await ends(at, 'status');
    await takesWrites(at);
  }));
}

test('bunny: the pull zone and the store are gone: no text says that the store is kept', () => fixture('bunny', 0, async at => {
  const { name } = at.read().steps.database;
  // The pull zone is deleted in the dashboard, and the script does not name it any more.
  at.state.pullzones.clear();
  for (const script of at.state.scripts.values()) script.linked = [];
  const there = await done(at, 3, 'remove', WORD, 'pullzone');
  assert.match(there.text, new RegExp(`Keep the record: it names the store database ${name}, which is kept\\.`));
  byHand(at, 'database');
  const said = await done(at, 3, 'remove');
  assert.match(said.text, new RegExp(`Keep the record: it names the store database ${name}\\.(\n|$)`));
  assert.doesNotMatch(said.text, /which is kept/);
}));

test('bunny: the script is gone: install says that as its reason, and not that the pull zone has another name', () => fixture('bunny', 0, async at => {
  at.state.scripts.clear();
  await done(at, 3, 'remove', WORD, 'script');
  const said = await done(at, 2, 'install');
  assert.doesNotMatch(said.text, /has another name/);
  assert.match(said.text, /The recorded pullzone \S+.*Run "remove": it says how that part goes\./);
}));

test('bunny: a second script with the same name: the text names the dashboard and the next command', () => fixture('bunny', 0, async at => {
  const { id, name } = at.read().steps.script, [[, item]] = at.state.scripts;
  at.state.scripts.delete(id);
  at.state.scripts.set('990', { ...item, Name: name, linked: [] });
  const said = await done(at, 2, 'remove', WORD, 'script');
  assert.match(said.text, /The list shows this name with another id: '?990'?\..*Look at the other one in the dashboard of the provider\. If you do not need it, delete it there first\. Then give this command again\. Nothing was changed\./);
  at.state.scripts.delete('990');
  await done(at, 3, 'remove', WORD, 'script');
}));

// #4749: a given up service is made again, and what "install" cannot make again is said before it makes, changes or deletes anything.
for (const host of HOSTED) {
  test(`${host}: install makes a given up service again, also with a new store`, () => fixture(host, 0, async at => {
    assert.equal((await at.run('remove')).code, 0);
    const [method, path] = CREATES[host];
    at.hooks.before = (url, init) => {
      if (init?.method === method && path.test(new URL(url).pathname)) throw new Error('connection reset');
    };
    assert.notEqual((await at.run('install')).code, 0);
    at.hooks.before = null;
    await at.run('install', ...(host === 'bunny' ? ['script', 'pullzone'] : ['script']).flatMap(kind => ['--abandon-step', kind]));
    await at.run('remove', '--delete-store');
    assert.equal(at.state.databases.size, 0);
    const said = await at.run('install');
    assert.deepEqual([said.code, at.state.databases.size, at.state.scripts.size], [0, 1, 1], said.text);
    await takesWrites(at);
  }));
}

test('bunny: install refuses a part of a service before it takes a new host name', () => fixture('bunny', 0, async at => {
  at.hooks.line = line => { if (/^removed: script /.test(line)) throw new Error('stopped'); };
  assert.notEqual((await at.run('remove')).code, 0);
  at.hooks.line = null;
  const before = at.read();
  assert.deepEqual([before.steps.pullzone.state, before.steps.script.state], ['created', 'deleted']);
  const said = await at.run('install', '--origin', 'https://manage.example.com');
  assert.equal(said.code, 2, said.text);
  assert.match(said.text, /Only a part of script and pullzone is left\. Run "remove" first\./);
  assert.equal(at.read().origin, before.origin);
}));

test('cloudflare: install makes a given up custom domain again', () => fixture('cloudflare', 0, async at => {
  at.hooks.before = (url, init) => {
    if (init?.method === 'PUT' && /\/workers\/domains$/.test(new URL(url).pathname)) throw new Error('connection reset');
  };
  assert.notEqual((await at.run('install', '--origin', 'https://manage.example.com')).code, 0);
  at.hooks.before = null;
  const said = await at.run('install', '--abandon-step', 'domain');
  assert.deepEqual([said.code, at.state.domains.size, at.read().origin], [0, 1, 'https://manage.example.com'], said.text);
}));

// #4829: the owner sees two databases with one name. Only the owner can say which one goes.
for (const host of HOSTED) for (const first of ['status', 'move-store', 'move-store --cancel', 'install']) {
  test(`${host}: the new store of a move is gone and another database has its name: the printed text ends it: ${first}`, () => fixture(host, 0, async at => {
    await seedMove(at);
    await openMove(at, 'staged');
    const { steps, move } = at.read(), item = at.state.databases.get(steps.database2.id);
    byHand(at, 'database2');
    at.state.databases.set('other-1', { ...item, db: new DatabaseSync(':memory:') });
    let said = await at.run(...first.split(' '));
    if (first === 'install') {
      assert.match(said.text, /"move-store --cancel"/);
      said = await done(at, 2, 'move-store', '--cancel');
    }
    assert.match(said.text, new RegExp(`The list shows this name with another id: '?other-1'?\\. The record holds id '?${steps.database2.id}'?\\. ` +
      'Look at the other one in the dashboard of the provider\\. If you do not need it, delete it there first\\. The old store has the data\\. Run "move-store --cancel"\\.'));
    // No command takes the other one, and no word takes the step while the list shows the name.
    assert.equal((await at.run('remove', WORD, 'database2')).code, 2);
    assert.deepEqual([at.read().steps.database2.state, at.read().move, at.state.databases.has('other-1'), deletes(at)], ['created', move, true, []]);
    at.state.databases.delete('other-1');
    await ends(at, first === 'install' ? 'status' : first);
    assert.deepEqual([at.read().move, at.read().steps.database.id, await tenants(at)], [undefined, steps.database.id, 1]);
    await takesWrites(at);
  }));
}

// The id of the other database is a text of the provider: it makes no line and hides none.
for (const host of HOSTED) {
  test(`${host}: the id of another database with the name of the new store cannot make or hide a line`, () => fixture(host, 0, async at => {
    await seedMove(at);
    await openMove(at, 'staged');
    const { steps } = at.read(), item = at.state.databases.get(steps.database2.id);
    byHand(at, 'database2');
    at.state.databases.set('x\u001b[2K\u200f\nnot there: all of it', { ...item, db: new DatabaseSync(':memory:') });
    for (const words of [['status'], ['move-store'], ['move-store', '--cancel'], ['remove', WORD, 'database2'], ['remove']]) {
      const { text } = await at.run(...words), said = words.join(' ');
      assert.match(text, /with another id: 'x\?\[2K\?\?not there: all of it'\. The record holds id /, said);
      assert.doesNotMatch(text, /\u001b|\u200f|^not there: all of it/m, said);
    }
    at.edit(record => { record.steps.database2.id = 'y\u001b[2K'; });
    assert.match((await at.run('status')).text, /The record holds id 'y\?\[2K'\. /);
  }));
}

// The script and the store database can have one name.
for (const host of HOSTED) {
  test(`${host}: the script is gone: status does not name the store of this install as another database`, () => fixture(host, 0, async at => {
    const { steps } = at.read();
    at.state.scripts.clear();
    const { text } = await done(at, 3, 'status');
    assert.match(text, /not there/);
    assert.doesNotMatch(text, /with another id/);
    assert.equal(at.state.databases.has(steps.database.id), true);
  }));
}

// #4830: a move that the older package began, whose new store and service are gone.
async function olderStopped(at, stop) {
  if (!older.run) await seedMove(at);
  await openMove(at, stop, olderMoves(at));
  if (!older.run) at.edit(record => { delete record.move.schema; });
}
// "install" of 0.8.0 ends with 0 while its move is open. The stand-in is this package, which says it with 3 and one line.
const olderInstalls = at => older.run ? at.older : { async run(...words) {
  const said = await olderMoves(at).run(...words), text = said.text.replace(/^A store move is not finished\..*$/m, '');
  return words[0] === 'install' && said.code === 3 && text !== said.text ? { code: 0, text } : said;
} };
for (const host of HOSTED) for (const stop of ['planned', 'paused', 'staged']) {
  for (const first of stop === 'planned' ? ['status'] : ['status', 'install', 'move-store', 'remove']) {
    test(`${host}: a move of the older package has no service and no new store: the printed commands end it: ${stop}, ${first}`, () => fixture(host, older.run ? 3 : 0, async at => {
      await olderStopped(at, stop);
      const { steps, storeId, move } = at.read();
      assert.equal(snapshot(at), stop === 'staged');
      if (first !== 'remove') await at.run('remove');
      byHand(at, 'database2');
      if (first === 'remove') {
        const said = await done(at, 3, 'remove');
        assert.match(said.text, /kept: the store move that is not finished.*First do what the line of its new store says\./);
        assert.doesNotMatch(said.text, /install --writes off/);
      }
      at.state.calls.length = 0;
      const { why, log } = await follow(at, olderInstalls(at), first);
      assert.equal(why, undefined, `${why}\n${log.join('\n')}`);
      const text = log.join('\n');
      assert.match(text, /remove --accept-unproven-delete database2 = 3[^]*older install --writes off = 0[^]*older move-store --cancel = 0/);
      assert.deepEqual([at.read().move, snapshot(at), at.read().steps.database.id, at.read().storeId, await tenants(at)],
        [undefined, false, steps.database.id, storeId, 1], text);
      assert.equal(move.key, 'database2');
      assert.deepEqual(deletes(at), []);
      await takesWrites(at);
    }, { older }));
  }
}

for (const host of HOSTED) {
  test(`${host}: your word for the new store of a move of the older package keeps the move, and is taken in one state only`, () => fixture(host, older.run ? 3 : 0, async at => {
    await olderStopped(at, 'staged');
    const word = ['remove', WORD, 'database2'], { steps, move } = at.read(), item = at.state.databases.get(steps.database2.id);
    byHand(at, 'database2');
    // The service is there: the cancel of the older package needs no word.
    assert.match((await done(at, 2, ...word)).text, /it is the new store of a move that is not finished\. .*"move-store --cancel"\. Nothing was changed\./);
    at.state.databases.set(steps.database2.id, item);
    await at.run('remove');
    // The new store is there.
    assert.match((await done(at, 2, ...word)).text, /it is there, or it was not read/);
    byHand(at, 'database2');
    const bytes = readFileSync(at.path, 'utf8');
    const refused = async (why, bytesNow = bytes) => {
      const said = await done(at, 2, ...word);
      assert.match(said.text, why);
      assert.doesNotMatch(said.text, /your word would delete it/);
      const now = at.read(), was = JSON.parse(bytesNow);
      assert.deepEqual([now.steps, now.move, snapshot(at)], [was.steps, move, true]);
      // On Bunny, the read of the store made a token after the revoke.
      assert.match(said.text, now.store.revoked === was.store.revoked ? /Nothing was changed\./ : /Nothing else was changed\./);
      writeFileSync(at.path, bytes);
    };
    // Another database has the name.
    at.state.databases.set('other-1', { ...item, db: new DatabaseSync(':memory:') });
    await refused(/another id: '?other-1'?\..*delete it there first\. Then give this command again\./);
    assert.match((await done(at, 3, 'remove')).text, /^not there: the store database .*another id: '?other-1'?\..*delete it there first\. The old store has the data\. Run "move-store --cancel": it reads the old store/m);
    writeFileSync(at.path, bytes);
    at.state.databases.delete('other-1');
    // The old store is not seen, or it is not the one of this install.
    const old = at.state.databases.get(steps.database.id);
    at.state.databases.delete(steps.database.id);
    await refused(/this key does not see the store database/);
    at.state.databases.set(steps.database.id, old);
    const back = emptyStore(at, steps.database.id);
    await refused(/does not hold the store of this install\. Run "status"\./);
    back();
    // A part of the service is there, or its create is not known.
    for (const state of ['created', 'sent', 'abandoned']) {
      at.edit(record => { record.steps.script.state = state; });
      await refused(/it is the new store of a move that is not finished/, readFileSync(at.path, 'utf8'));
    }
    for (const verb of ['install', 'upgrade', 'move-store', 'move-store --cancel', 'restore']) {
      const said = await done(at, 2, ...verb.split(' '));
      // Only a command that read the old store offers the word.
      assert.match(said.text, verb.startsWith('move-store') ? /If the new one is gone, run "remove --accept-unproven-delete database2": it says what comes next\./
        : /The old store has the data\. Run "move-store --cancel": it reads the old store, and says what comes next\./, verb);
      assert.doesNotMatch(said.text, verb.startsWith('move-store') ? /install --writes off/ : /install --writes off|accept-unproven/, verb);
    }
    // This package made the move.
    at.edit(record => { record.move.schema = 4; });
    assert.match((await done(at, 2, ...word)).text, /it is the new store of a move that is not finished/);
    writeFileSync(at.path, bytes);
    const said = await done(at, 3, ...word);
    assert.match(said.text, /run its "install --writes off", and then its "move-store --cancel"\.$/m);
    assert.deepEqual([at.read().move, at.read().steps.database2.state, snapshot(at), deletes(at).filter(call => /database/.test(call))], [move, 'deleted', true, []]);
  }, { older }));
}

// After the retire, only the new store could open the old one again: the older package would refuse its cancel each time.
for (const host of HOSTED) for (const stop of ['retired', 'cancelling']) {
  test(`${host}: a move of the older package whose old store is retired: no text offers your word, and it is refused: ${stop}`, () => fixture(host, older.run ? 3 : 0, async at => {
    await olderStopped(at, stop);
    assert.equal(Boolean(at.read().move.cancelling), stop === 'cancelling');
    await at.run('remove');
    const { steps } = at.read(), item = at.state.databases.get(steps.database2.id);
    byHand(at, 'database2');
    const bytes = readFileSync(at.path, 'utf8'), file = readFileSync(`${at.path}.move-snapshot`, 'utf8');
    const same = said => {
      const now = at.read(), was = JSON.parse(bytes);
      assert.deepEqual([now.steps, now.move, readFileSync(`${at.path}.move-snapshot`, 'utf8') === file, deletes(at)], [was.steps, was.move, true, []], said);
    };
    at.state.calls.length = 0;
    for (const [code, ...words] of [[3, 'status'], [2, 'install'], [2, 'upgrade'], [3, 'remove'], ...stop === 'cancelling' ? [[2, 'move-store']] : []]) {
      const { text } = await done(at, code, ...words);
      assert.match(text, /Run "move-store --cancel": it reads the old store, and says what comes next\./, words[0]);
      assert.doesNotMatch(text, /accept-unproven|install --writes off/, words[0]);
      same(words[0]);
      writeFileSync(at.path, bytes);
    }
    for (const words of [...stop === 'retired' ? [['move-store']] : [], ['move-store', '--cancel'], ['remove', WORD, 'database2']]) {
      const { text } = await done(at, 2, ...words), said = words.join(' ');
      assert.match(text, /the new database is gone, and the old store is retired and closed to writes\. This package has no proven way to end this move yet\. The old database and the snapshot file .* hold the data\. Keep both\./, said);
      // On Bunny, the read of the store made a token after the revoke.
      const revoked = at.read().store.revoked === JSON.parse(bytes).store.revoked;
      assert.equal(/Nothing was changed\./.test(text), revoked, said);
      assert.doesNotMatch(text, /run "?remove --accept|install --writes off|move-store --cancel|delete-store|cannot end/, said);
      same(said);
      writeFileSync(at.path, bytes);
    }
    // Another database has the name: it is not proven that the new store is gone, so no text names a delete of the old one.
    at.state.databases.set('other-1', { ...item, db: new DatabaseSync(':memory:') });
    const { text } = await done(at, 2, 'move-store', '--cancel');
    assert.match(text, /The old store is retired, and it is not proven that the new store is gone\. .*another id: 'other-1'\..*Give this command again\./);
    assert.doesNotMatch(text, /delete-store/);
    writeFileSync(at.path, bytes);
    at.state.databases.delete('other-1');
    // The old store is not read, so its phase is not known.
    const back = emptyStore(at, steps.database.id);
    assert.match((await done(at, 2, 'move-store', '--cancel')).text, /The new store of the move is not there, and the store database .* does not hold the store of this install\. Run "status"\./);
    back();
    assert.equal(await tenants(at), 1);
  }, { older }));
}

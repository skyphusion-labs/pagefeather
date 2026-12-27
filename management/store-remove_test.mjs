// No state that "remove" leaves is a circle (#4692). Each state is reached with real commands and faults of the
// provider. Then "install" runs, and each step that a text names runs as it is printed, at most 6 steps, until "status"
// gives 0. A command that is refused two times is a fail.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DELETE_READS } from './install/engine.mjs';
import { removeLocal } from './install/local.mjs';
import { CONFIRM, CREATES, HOSTED, HOSTS, TOKEN, environments, fixture, isMove, nameOf, nextSecond, olderPackage, openMove, shellWords, takesWrites } from './fixtures/store-install.mjs';

const older = await olderPackage();

const STEPS = 6;
// The steps that a text names, in their order. A right to take away is work of the owner and no step.
function stepsIn(text, last) {
  const again = /[Rr]un the command again with (--[a-z-]+ [^\s.]+)/.exec(text);
  if (again) return [{ older: last.older, words: [...last.words.filter((word, i, all) => word !== again[1].split(' ')[0] && all[i - 1] !== again[1].split(' ')[0]), ...again[1].split(' ')] }];
  const steps = [];
  for (const sentence of text.split(/(?<=[.:])\s+(?=[A-Z])|\n/)) {
    if (!/\brun\b/i.test(sentence) || /^When you are ready/.test(sentence)) continue;
    const other = /with (the older package|that package)/.test(sentence);
    for (const [found, , words] of sentence.matchAll(/pagefeather manage (restore|remove|install|upgrade|move-store) .*?--record '[^']*'(?: --account "\$CLOUDFLARE_ACCOUNT_ID")?|"(?:pagefeather manage )?((?:install|upgrade|remove|restore|move-store)(?: --[^"]*)?)"/g)) {
      const after = sentence.slice(sentence.indexOf(found) + found.length);
      steps.push(words ? { words: words.split(' '), older: /^ with (the older|that) package/.test(after) || other && !/^ with this package/.test(after) } : { command: found });
    }
  }
  return steps;
}

// Only the stand-in for the older package knows the mark of a move that did not end, so it does not see it.
const olderOf = at => older.run ? at.older : { async run(...words) {
  const { schemaMove } = at.read();
  at.edit(record => { delete record.schemaMove; });
  try { return await at.older.run(...words); } finally { if (schemaMove) at.edit(record => { record.schemaMove = schemaMove; }); }
} };

async function follow(at, take = olderOf(at), first = 'install') {
  const tried = [], log = [];
  const status = () => at.run('status');
  let queue = [{ words: [first] }], done;
  for (let n = 0; n <= STEPS; n++) {
    const step = queue.shift();
    if (!step) return { why: 'no step is named', log: [...log, (await status()).text] };
    if (step.command) {
      const words = shellWords(step.command, environments[at.read().provider]).slice(2), own = ['--provider', '--record', '--account'];
      step.words = words.filter((word, i) => !own.includes(word) && !own.includes(words[i - 1]));
    }
    // On local, "install" with no port asks for the port of a new install, and a new port is refused.
    const port = at.local && step.words[0] === 'install' ? ['--port', String(at.port), '--store', join(at.directory, 'm.db')] : [];
    if (at.local && step.words[0] === 'upgrade') await nextSecond();
    done = await (step.older ? take : at).run(...step.words, ...port);
    const name = `${step.older ? 'older ' : ''}${step.words.join(' ')}`;
    log.push(`${name} = ${done.code}: ${done.text.trim().split('\n').slice(done.code ? -3 : -1).join(' | ').slice(0, 600)}`);
    if (done.code === 2 && tried.includes(name)) return { why: `"${name}" is refused two times`, log };
    if (done.code === 2) tried.push(name);
    const named = stepsIn(done.text, step);
    // A refusal names what comes first. After a step that ended, the steps that were named before it go on.
    if (done.code !== 0) queue = !named.length ? queue : /Run "[^"]+" first\.(\s|$)/.test(done.text) ? [...named, step] : named;
    else if (step.words[0] === 'restore' && !step.older) queue = named;
    if (queue.length) continue;
    const end = await status();
    if (end.code === 0) return { log };
    // After the older package has done its part, this package goes on.
    queue = step.older ? [{ words: ['upgrade'] }] : stepsIn(end.text, step);
    if (!queue.length) return { why: '"status" is not 0 and names no step', log: [...log, end.text] };
  }
  return { why: `not at the end after ${STEPS} steps`, log };
}

// What the store and the record are before "remove". open: a restore stops at this place.
const CONTENTS = [];
for (const generation of [1, 2]) {
  for (const version of [3, 4]) CONTENTS.push({ version, generation }, { version, generation, move: true });
  for (const open of ['not closed', 'closed', 'loaded', 'reply lost', 'bookmark not taken', 'bookmark reply lost']) CONTENTS.push({ version: 4, generation, open });
}
const REMOVES = ['no remove', 'script stays', 'a part stays', 'the other part stays', 'database is kept', 'database delete fails', 'database delete does nothing', 'token stays', 'deleted', 'deleted, not proven', 'only the script stays', 'only a part stays'];

async function reach(at, host, { version, generation, open, move }, how) {
  const good = async (...words) => { const done = await at.run(...words); assert.equal(done.code, 0, `${words[0]}: ${done.text}`); return done; };
  const lose = (is, { sent = false } = {}) => {
    const fail = async (url, init) => { if (is(String(url), init)) { at.hooks.before = at.hooks.after = null; throw new Error('connection reset'); } };
    at.hooks[sent ? 'after' : 'before'] = fail;
  };
  // A custom domain is the part of a Cloudflare service that can go alone.
  if (host === 'cloudflare' && how.endsWith('part stays')) await good('install', '--origin', 'https://manage.example.com');
  await at.put(3);
  let taken = false;
  // move: the reply of the move of the store was lost, and version says if the move was done.
  if (move && generation === 1) lose((url, init) => isMove(init), { sent: version === 4 });
  if (move && generation === 1) assert.equal((await at.run('upgrade', ...CONFIRM)).code === 0, false);
  else if (version === 4 || generation === 2) {
    await good('upgrade', ...CONFIRM);
    await good('revoke', '--tenant', 't', '--token-id', TOKEN);
    taken = true;
  }
  if (generation === 2) {
    await good('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', '1');
    if (move) lose((url, init) => isMove(init), { sent: version === 4 });
    if (move) assert.equal((await at.run('upgrade', ...CONFIRM)).code === 0, false);
    else if (version === 4) await good('upgrade', ...CONFIRM);
  }
  if (open) {
    const from = open.startsWith('bookmark') ? 'bookmark' : 'file', ask = await at.run('restore', ...nameOf(at), '--from', from);
    const count = /--confirm-lost-writes (\S+)\.$/.exec(ask.text)[1], text = init => String(init?.body);
    if (open === 'not closed') lose((url, init) => text(init).includes('DELETE FROM'));
    if (open === 'closed') lose((url, init) => text(init).includes('DROP TABLE'));
    if (open === 'loaded') lose((url, init) => text(init).includes('CREATE TRIGGER'));
    if (open === 'reply lost') lose((url, init) => text(init).includes('CREATE TRIGGER'), { sent: true });
    if (open === 'bookmark not taken') lose(url => url.includes('/restore'));
    if (open === 'bookmark reply lost') lose(url => url.includes('/restore'), { sent: true });
    const stop = await at.run('restore', ...nameOf(at), '--from', from, '--confirm-lost-writes', count);
    at.hooks.before = at.hooks.after = null;
    assert.deepEqual([stop.code, Boolean(at.read().restore)], [3, true], stop.text);
  }
  const before = at.read();
  assert.equal(Boolean(before.schemaMove), Boolean(move));
  const refuse = (...paths) => { at.hooks.answer = (url, init) => init?.method === 'DELETE' && paths.some(path => url.includes(path)) ? new Response('{}', { status: 500 }) : null; };
  const script = host === 'bunny' ? '/compute/script/' : '/workers/scripts/', database = host === 'bunny' ? '/database/v2/' : '/d1/database/';
  let words = ['remove', '--delete-store'];
  if (how === 'database is kept') words = ['remove'];
  if (how === 'script stays') { words = ['remove']; refuse(script, '/pullzone/'); }
  if (how === 'a part stays') { words = ['remove']; refuse(script); }
  if (how === 'the other part stays') { words = ['remove']; refuse('/pullzone/', '/workers/domains/'); }
  if (how === 'only the script stays') refuse(script, '/pullzone/');
  if (how === 'only a part stays') refuse(script);
  if (how === 'database delete fails') refuse(database);
  if (how === 'database delete does nothing') at.hooks.answer = (url, init) => init?.method === 'DELETE' && url.includes(database) ? new Response('{}') : null;
  if (how === 'token stays') at.state.afterRevoke = 'ignored';
  if (how === 'deleted, not proven') { at.state.databases.clear(); words.push('--accept-unproven-delete', 'database'); }
  if (how !== 'no remove') await at.run(...words);
  at.hooks.answer = null;
  at.state.afterRevoke = null;
  const now = at.read(), state = key => now.steps[key]?.state;
  assert.equal(state('database'), how.startsWith('deleted') || how.startsWith('only') ? 'deleted' : 'created');
  const parts = host === 'bunny' ? ['script', 'pullzone'] : ['script', ...now.steps.domain ? ['domain'] : []];
  assert.equal(parts.filter(key => state(key) === 'created').length, how.endsWith('part stays') ? 1 : /^no remove$|script stays$/.test(how) ? parts.length : 0, JSON.stringify(now.steps));
  const errors = [], fields = ['copies', 'restore', 'openRights', 'settledRights', 'restored', 'schemaMove', 'droppedGrants'];
  // While the store can be there, the record keeps the way back and the rights.
  for (const key of fields) {
    const value = JSON.stringify(now[key]);
    if (state('database') === 'created' ? value !== JSON.stringify(before[key]) : now[key] !== undefined && value !== '[]') errors.push(`${key} is ${state('database') === 'created' ? 'not kept' : 'kept'}`);
  }
  return { errors, taken };
}

async function walk(host, how) {
  const failed = [];
  for (const content of CONTENTS) {
    if (host !== 'cloudflare' && content.open?.startsWith('bookmark')) continue;
    await fixture(host, 0, async at => {
      let time = Date.now();
      at.hooks.options = { now: () => new Date(time += 1000).toISOString() };
      const { errors, taken } = await reach(at, host, content, how);
      const { why, log } = await follow(at);
      if (why) errors.push(why);
      const live = await at.live(db => db.prepare('SELECT 1 FROM tokens WHERE digest = ? AND revoked_at IS NULL').get(TOKEN)).catch(() => null);
      if (taken && live && !(await at.run('copies')).text.includes(TOKEN)) errors.push('a right that was taken away is live and not in the list');
      if (errors.length) failed.push(`${JSON.stringify(content)}: ${errors.join('; ')}\n    ${log.join('\n    ')}`);
    }, { older });
  }
  assert.equal(failed.length, 0, `${failed.length} states, with ${older.name}:\n${failed.join('\n')}`);
}

// Local has one part, the file, and a plain "remove" deletes nothing. The delete stops at the named file.
const LOCAL = ['no remove', 'plain', 'stops at the store', 'stops at a copy', 'stops at the record', 'deleted'];
async function reachLocal(at, { version, generation, open }, how) {
  const good = async (...words) => { const done = await at.run(...words); assert.equal(done.code, 0, `${words[0]}: ${done.text}`); };
  const revoke = () => good('revoke', '--tenant', 't', '--token-id', TOKEN);
  await at.put(3);
  if (version === 4 || generation === 2) { await good('upgrade', ...CONFIRM); await revoke(); }
  if (generation === 2) {
    await good('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', '1');
    if (version === 4) { await nextSecond(); await good('upgrade', ...CONFIRM); if (open) await revoke(); }
  }
  if (open) {
    const ask = await at.run('restore', ...nameOf(at), '--from', 'file'), half = join(at.directory, 'm.db.restore');
    // The new file cannot be made, after the checks and after the store was closed.
    at.hooks.line = () => { mkdirSync(join(half, 'x'), { recursive: true }); };
    const stop = await at.run('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', /--confirm-lost-writes (\S+)\.$/.exec(ask.text)[1]);
    at.hooks.line = null;
    rmSync(half, { recursive: true });
    assert.deepEqual([stop.code, Boolean(at.read().restore)], [3, true], stop.text);
  }
  const before = at.read(), copies = at.copies(), errors = [];
  const at_ = { 'stops at the store': '/m.db', 'stops at a copy': '/copies/', 'stops at the record': '/record.json' }[how];
  if (how === 'plain') await good('remove');
  if (how === 'deleted') await good('remove', '--delete-store');
  if (at_ && !(how === 'stops at a copy' && !copies.length)) {
    const unlink = file => { if (file.includes(at_)) throw Object.assign(new Error('no'), { code: 'EPERM' }); unlinkSync(file); };
    await assert.rejects(removeLocal({ recordPath: at.path, out() {}, unlink, options: { deleteStore: true, abandon: [], acceptUnproven: [], resolve: {} } }), /was not deleted|EPERM|no/);
  }
  const there = existsSync(join(at.directory, 'm.db'));
  assert.equal(there, !/record|^deleted/.test(how));
  if (there) {
    // The owner asked for the delete, so the copies go first: a store that is there never has lost its record.
    if (how === 'stops at the store') assert.deepEqual([at.copies(), at.read().copies ?? []], [[], []]);
    else assert.deepEqual(at.copies(), copies);
    assert.equal(at.read().store.deleting, undefined);
    for (const key of [...how === 'stops at the store' ? [] : ['copies'], 'restore', 'openRights', 'settledRights', 'restored']) if (JSON.stringify(at.read()[key]) !== JSON.stringify(before[key])) errors.push(`${key} is not kept`);
  }
  return errors;
}
test('local: a delete that is refused at a copy leaves the store, and status is 0', () => fixture('local', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  chmodSync(join(at.directory, 'copies'), 0o755);
  const no = await at.run('remove', '--delete-store');
  assert.equal(no.code, 2, no.text);
  assert.deepEqual([existsSync(join(at.directory, 'm.db')), at.read().store.deleting, at.copies().length], [true, undefined, 1]);
  assert.equal((await at.run('status')).code, 0);
}));
// An older package does not know the copies. Its delete can stop at the record, and then a copy is the only good data.
test('local: a restore after a delete that stopped ends the mark of that delete', () => fixture('local', 3, async at => {
  const store = join(at.directory, 'm.db'), deleting = { storeId: at.read().storeId, files: [null, null, null, null] };
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  unlinkSync(store);
  at.edit(record => { record.store.deleting = deleting; });
  const install = () => at.run('install', '--port', String(at.port), '--store', store);
  const no = await install();
  assert.equal(no.code, 2, no.text);
  assert.match(no.text, /"restore" puts one back/);
  assert.doesNotMatch(no.text, /remove --delete-store/);
  const back = await at.run('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', 'unknown');
  assert.equal(back.code, 0, back.text);
  assert.equal(at.read().store.deleting, undefined);
  // The disk of the store is away.
  renameSync(store, store + '.away');
  assert.doesNotMatch((await install()).text, /remove --delete-store/);
  assert.equal((await at.run('remove', '--delete-store')).code, 2);
  assert.equal(at.copies().length, 1);
}));
test('local: a delete that ends with no store does not say that it removed the store', () => fixture('local', 0, async at => {
  const store = join(at.directory, 'm.db');
  renameSync(store, store + '.away');
  at.edit(record => { record.store.deleting = { storeId: record.storeId, files: [null, null, null, null] }; });
  const done = await at.run('remove', '--delete-store');
  assert.equal(done.code, 0, done.text);
  assert.doesNotMatch(done.text, /removed: the store/);
  assert.match(done.text, /was not there, so this run did not delete it/);
}));
for (const how of LOCAL) test(`local: remove, ${how}: each state has a way out that is printed`, async () => {
  const failed = [];
  for (const generation of [1, 2]) for (const [version, open] of [[3], [4], [4, 'closed']]) await fixture('local', 0, async at => {
    const errors = await reachLocal(at, { version, generation, open }, how);
    const { why, log } = await follow(Object.assign(at, { local: true }));
    if (why) errors.push(why);
    const live = existsSync(join(at.directory, 'm.db')) && await at.live(db => db.prepare('SELECT 1 FROM tokens WHERE digest = ? AND revoked_at IS NULL').get(TOKEN));
    if ((version === 4 || generation === 2) && live && !(await at.run('copies')).text.includes(TOKEN)) errors.push('a right that was taken away is live and not in the list');
    if (errors.length) failed.push(`${JSON.stringify({ version, generation, open })}: ${errors.join('; ')}\n    ${log.join('\n    ')}`);
  }, { older });
  assert.equal(failed.length, 0, `${failed.length} states, with ${older.name}:\n${failed.join('\n')}`);
});

for (const host of HOSTED) for (const how of REMOVES) {
  if (host !== 'bunny' && how === 'token stays') continue;
  test(`${host}: remove, ${how}: each state has a way out that is printed`, () => walk(host, how));
}

// A store that moved, with a token that was revoked, went back, and moved again: the record has a copy and two lists.
const withLists = async at => {
  let time = Date.now();
  at.hooks.options = { now: () => new Date(time += 1000).toISOString() };
  for (const words of [['upgrade', ...CONFIRM], ['revoke', '--tenant', 't', '--token-id', TOKEN]]) assert.equal((await at.run(...words)).code, 0);
  assert.equal((await at.run('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', '1')).code, 0);
  assert.ok(at.read().openRights.length && at.read().restored && at.copies().length);
};
for (const host of HOSTED) {
  test(`${host}: the lists of a restore leave the record in the save that says the database is deleted`, () => fixture(host, 3, async at => {
    await withLists(at);
    // The command stops at the first line after that save, before any copy is deleted.
    at.hooks.line = line => { if (/^removed: database /.test(line)) throw new Error('stopped'); };
    assert.match((await at.run('remove', '--delete-store')).text, /stopped/);
    at.hooks.line = null;
    const { steps, generation, openRights, restored, copies } = at.read();
    assert.deepEqual([steps.database.state, generation, openRights, restored, copies.length], ['deleted', 1, undefined, undefined, 1]);
    assert.equal(at.copies().length, 1);
    assert.equal((await at.run('remove', '--delete-store')).code, 0);
    assert.deepEqual([at.copies(), at.read().copies], [[], []]);
  }));

  test(`${host}: a database that you accept as deleted takes its lists and copies, and the text says so`, () => fixture(host, 3, async at => {
    await withLists(at);
    at.state.databases.clear();
    const done = await at.run('remove', '--delete-store', '--accept-unproven-delete', 'database');
    assert.match(done.text, /With the database, the record drops its private copies and its list of rights that a restore gave back\./);
    assert.deepEqual([at.copies(), at.read().openRights, at.read().restored], [[], undefined, undefined]);
  }));

  test(`${host}: with a deleted service, a restore takes only the file, and only when a read shows that the service is gone`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    const restore = (from, ...more) => at.run('restore', ...nameOf(at), '--from', from, ...more);
    if (host === 'cloudflare') {
      at.hooks.before = url => { if (url.includes('/restore')) throw new Error('connection reset'); };
      assert.equal((await restore('bookmark', '--confirm-lost-writes', '0')).code, 3);
      at.hooks.before = null;
    }
    const kept = [...at.state.scripts], { restore: open } = at.read();
    assert.equal((await at.run('remove')).code, 0);
    if (open) {
      const no = await restore('bookmark', '--confirm-lost-writes', '0');
      assert.equal(no.code, 2, no.text);
      assert.match(no.text, /There is no service, so only the file of the copy is put back\. Use --from file/);
    }
    for (const [id, script] of kept) at.state.scripts.set(id, script);
    const there = await restore('file', '--confirm-lost-writes', '0');
    assert.equal(there.code, 2, there.text);
    assert.match(there.text, /script .* Nothing was changed\./);
    assert.deepEqual(at.read().restore, open);
    at.state.scripts.clear();
    const done = await restore('file', '--confirm-lost-writes', '0');
    assert.equal(done.code, 0, done.text);
    assert.match(done.text, /run "install" with the older package: it makes the service again, with writes off/);
    assert.doesNotMatch(done.text, /run "upgrade" with the older package/);
  }));

  test(`${host}: an older store with no service names the version of the older package only when the record knows it`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('remove')).code, 0);
    const text = async verb => { const done = await at.run(verb); assert.equal(done.code, 2, done.text); return done.text; };
    at.edit(record => { record.release.version = '0.7.2'; });
    for (const verb of ['install', 'upgrade']) assert.match(await text(verb), /Run "install" with the older package \(version 0\.7\.2\), and then "upgrade" with this package\./);
    // After a restore the last deploy can be of a package of the newer schema.
    at.edit(record => { record.restored = { version: 3 }; });
    assert.match(await text('install'), /Run "install" with the older package, and then/);
    // A read that fails says nothing of the store.
    at.hooks.before = url => { if (/\/query$|pipeline$|auth\/generate$/.test(url)) throw new Error('connection reset'); };
    assert.match(await text('upgrade'), /The install is not complete\. Run "install"\./);
  }));
}

// The default host name goes with its pull zone (#4730). The fake refuses it for another zone, as Bunny does.
const zoneName = at => `https://${[...at.state.pullzones.values()][0]?.Name}.b-cdn.net`;
for (const [words, name] of [[['remove', '--delete-store'], 'bunny: after "remove --delete-store", "install" takes the host name of the new pull zone'],
  [['remove'], 'bunny: after "remove", "install" takes the host name of the new pull zone']]) {
  test(name, () => fixture('bunny', 0, async at => {
    const { origin: first } = at.read();
    assert.equal(first, zoneName(at));
    at.edit(record => { record.hostAccepted = new URL(first).hostname; });
    // The command stops at the first line after the save.
    at.hooks.line = line => { if (/^removed: pullzone /.test(line)) throw new Error('stopped'); };
    assert.match((await at.run(...words)).text, /stopped/);
    at.hooks.line = null;
    assert.deepEqual([at.read().steps.pullzone.state, at.read().origin, at.read().hostAccepted], ['deleted', null, null]);
    await at.run(...words);
    const again = await at.run('install');
    assert.equal(again.code, 0, again.text);
    assert.notEqual(at.read().origin, first);
    assert.equal(at.read().origin, zoneName(at));
    assert.equal((await at.run('status')).code, 0);
  }));
}
test('bunny: remove says which host name went with the pull zone', () => fixture('bunny', 0, async at => {
  const { hostname } = new URL(at.read().origin), done = await at.run('remove');
  assert.equal(done.code, 0, done.text);
  assert.ok(done.text.includes(`origin: the host name ${hostname} went with its pull zone.`), done.text);
}));
test('bunny: a host name of your own stays in the record after remove', () => fixture('bunny', 0, async at => {
  const own = 'https://manage.example.com';
  assert.equal((await at.run('install', '--origin', own)).code, 0);
  assert.equal((await at.run('remove')).code, 0);
  assert.equal(at.read().origin, own);
  assert.equal((await at.run('install')).code, 0);
  assert.equal(at.read().origin, own);
}));
test('bunny: a record of an earlier package with the host name of a deleted pull zone', () => fixture('bunny', 0, async at => {
  const { origin: first, name } = at.read();
  const old = () => at.edit(record => { record.origin = first; });
  assert.equal((await at.run('remove')).code, 0);
  old();
  const state = await at.run('status');
  assert.equal(state.code, 3);
  assert.match(state.text, /went with its pull zone\. Run "install"/);
  assert.equal((await at.run('install')).code, 0);
  assert.equal(at.read().origin, zoneName(at));
  // An "install" of 0.8.0 that Bunny refused left the new zone and the old name.
  old();
  assert.match((await at.run('status')).text, /went with its pull zone/);
  assert.equal((await at.run('install')).code, 0);
  assert.equal(at.read().origin, zoneName(at));
  // A name of another install is no name of this record.
  assert.equal((await at.run('remove')).code, 0);
  at.edit(record => { record.origin = `https://x${name}-abcde.b-cdn.net`; });
  await at.run('remove');
  assert.equal(at.read().origin, `https://x${name}-abcde.b-cdn.net`);
}));
test('bunny: an older store with an old host name: this package takes the name out, and the older package installs', () => fixture('bunny', 3, async at => {
  const { origin: first } = at.read();
  assert.equal((await at.run('remove')).code, 0);
  for (const verb of ['install', 'upgrade']) {
    at.edit(record => { record.origin = first; });
    const no = await at.run(verb);
    assert.equal(no.code, 2, no.text);
    assert.match(no.text, /Run "install" with the older package/);
    assert.equal(at.read().origin, null);
  }
  const made = await olderOf(at).run('install');
  assert.equal(made.code, 0, made.text);
  assert.equal(at.read().origin, zoneName(at));
}, { older }));
test('bunny: a restore with a deleted service takes the old host name out for the older package', () => fixture('bunny', 3, async at => {
  const { origin: first } = at.read();
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  assert.equal((await at.run('remove')).code, 0);
  at.edit(record => { record.origin = first; });
  const done = await at.run('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', '0');
  assert.equal(done.code, 0, done.text);
  assert.equal(at.read().origin, null);
  assert.equal((await olderOf(at).run('install')).code, 0);
}, { older }));
test('bunny: a store that the older package removed the service of, and could not install again, has a way out', () => fixture('bunny', 3, async at => {
  const take = olderOf(at), { origin: first } = at.read();
  assert.equal((await take.run('remove')).code, 0);
  const no = await take.run('install');
  // Only the real 0.8.0 keeps the old host name, so only that one is refused by the provider. For the stand-in the
  // record gets what 0.8.0 leaves: the new zone and the old name.
  if (older.run) assert.deepEqual([no.code, /HTTP 400/.test(no.text)], [1, true], no.text);
  else at.edit(record => { record.origin = first; });
  assert.deepEqual([at.read().origin, at.read().steps.pullzone.state], [first, 'created']);
  const { why, log } = await follow(at);
  assert.equal(why, undefined, log.join('\n'));
  assert.equal(at.read().origin, zoneName(at));
}, { older }));

// A store move that stopped, and then a service that is gone. Each command names one way, and that way ends at a store
// that takes a write.
const NO_LIE = /Nothing was changed/, MOVE = [['move-store'], ['move-store', '--cancel']];
for (const host of HOSTED) for (const stop of ['paused', 'retired', 'pointed', 'cancelling']) for (const end of MOVE) {
  if (stop === 'cancelling' && end.length === 1) continue;
  test(`${host}: a move that stopped, then remove and install, takes writes again: ${stop}, ${end.join(' ')}`, () => fixture(host, 0, async at => {
    await at.live(db => db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p')"));
    const { origin: first } = at.read();
    await openMove(at, stop);
    const last = stop === 'pointed' ? '"move-store"' : stop === 'cancelling' ? '"move-store --cancel"' : '"move-store" or "move-store --cancel"', names = (text, way) => assert.ok(text.includes(`${way} ${last}.`), text);
    const { move } = at.read(), removed = await at.run('remove');
    assert.equal(removed.code, 0, removed.text);
    assert.match(removed.text, /kept: the store move that is not finished/);
    names(removed.text, 'Run "install". Then run');
    assert.deepEqual(at.read().move, move);
    for (const words of [['upgrade'], ...MOVE, ['status']]) {
      // A record of an earlier package still has the lost name.
      if (host === 'bunny') at.edit(record => { record.origin = first; });
      const no = await at.run(...words);
      assert.equal(no.code, words[0] === 'status' ? 3 : 2, no.text);
      names(no.text, 'its service is not complete. Run "install". Then run');
      assert.doesNotMatch(no.text, NO_LIE);
    }
    const made = await at.run('install');
    assert.equal(made.code, 3, made.text);
    names(made.text, 'A store move is not finished. Run');
    const again = await at.run('install');
    assert.deepEqual([again.code, NO_LIE.test(again.text)], [2, true], again.text);
    let done = await at.run(...end);
    if (stop === 'pointed' && end.length === 2) {
      assert.equal(done.code, 2, done.text);
      assert.match(done.text, /Run "move-store" to finish it/);
      done = await at.run('move-store');
    }
    assert.equal(done.code, 0, done.text);
    assert.equal(at.read().move, undefined);
    assert.equal(at.read().storeId === move.source.storeId, end.length === 2 && stop !== 'pointed');
    if (host === 'bunny') assert.equal(at.read().origin, zoneName(at));
    await takesWrites(at);
  }));
}
test('bunny: a move that stopped, and a remove that stopped after its pull zone: each text names the way', () => fixture('bunny', 0, async at => {
  await openMove(at, 'paused');
  at.hooks.line = line => { if (/^removed: pullzone /.test(line)) throw new Error('stopped'); };
  at.hooks.answer = (url, init) => init?.method === 'DELETE' && url.includes('/compute/script/') ? new Response('{}', { status: 500 }) : null;
  assert.match((await at.run('remove')).text, /stopped/);
  at.hooks.line = at.hooks.answer = null;
  assert.deepEqual([at.read().origin, at.read().steps.script.state], [null, 'created']);
  for (const words of [['upgrade'], ...MOVE, ['status']]) {
    const no = await at.run(...words);
    assert.match(no.text, /Run "remove", and then "install"\. Then run "move-store"/, words.join(' '));
    assert.doesNotMatch(no.text, NO_LIE);
  }
  for (const [words, code] of [[['remove'], 0], [['install'], 3], [['move-store'], 0]]) assert.equal((await at.run(...words)).code, code, words.join(' '));
  await takesWrites(at);
}));
for (const host of HOSTED) test(`${host}: with no service, a move does not start, and the text names install`, () => fixture(host, 0, async at => {
  at.hooks.options = { lossWindow: 0 };
  assert.equal((await at.run('remove')).code, 0);
  const no = await at.run('move-store'), none = await at.run('move-store', '--cancel');
  assert.deepEqual([no.code, none.code], [2, 2], no.text + none.text);
  assert.match(no.text, /The install is not complete\. Run "install"\./);
  assert.match(none.text, /There is no move to cancel/);
  assert.equal(at.read().move, undefined);
  assert.match((await at.run('status')).text, host === 'bunny' ? /The service has no host name\. Run "install"\./ : /nothing is deployed/);
  assert.equal((await at.run('install')).code, 0);
  for (const words of [['move-store'], ['status']]) assert.equal((await at.run(...words)).code, 0);
}));
test('bunny: a refusal after the old host name was dropped does not say that nothing was changed', () => fixture('bunny', 0, async at => {
  const { origin: first } = at.read();
  assert.equal((await at.run('remove')).code, 0);
  at.edit(record => { record.origin = first; record.restore = { copy: 'x', from: 'file', count: 0 }; });
  const no = await at.run('install');
  assert.equal(no.code, 2, no.text);
  assert.match(no.text, /Nothing else was changed/);
  assert.doesNotMatch(no.text, NO_LIE);
}));
test('bunny: install --writes off with a deleted pull zone says what is known, and names install', () => fixture('bunny', 0, async at => {
  assert.equal((await at.run('install', '--writes', 'on')).code, 0);
  at.hooks.answer = (url, init) => init?.method === 'DELETE' && url.includes('/compute/script/') ? new Response('{}', { status: 500 }) : null;
  await at.run('remove');
  at.hooks.answer = null;
  assert.deepEqual([at.read().steps.script.state, at.read().steps.pullzone.state], ['created', 'deleted']);
  const off = await at.run('install', '--writes', 'off');
  assert.equal(off.code, 3, off.text);
  assert.match(off.text, /the switch was sent\. The pullzone of this install is deleted, so the running service was not read\..* Run "install"/);
  // The script can answer at a name of its own, so nothing says that no service runs.
  assert.doesNotMatch(off.text, /No service runs|--writes off" again/);
  assert.match(off.text, /the settings of the service were not read|not confirmed: (?!the switch)/);
  await at.run('remove');
  assert.equal((await at.run('install')).code, 0);
  assert.equal((await at.run('status')).code, 0);
}));
test('bunny: a lost host name gets no advice to accept it and no registration link', () => fixture('bunny', 0, async at => {
  const { origin: first } = at.read(), { hostname } = new URL(first);
  assert.equal((await at.run('remove')).code, 0);
  at.edit(record => { record.origin = first; delete record.hostAccepted; });
  const state = await at.run('status');
  assert.match(state.text, /this host name went with its pull zone\. Run "install"/);
  assert.doesNotMatch(state.text, /--accept-host-name/);
  at.edit(record => { record.hostAccepted = hostname; });
  const link = ['passkey link', '--tenant', 't', '--site', 's', '--principal', 'p', '--print-secret'];
  for (const origin of [first, null]) {
    at.edit(record => { record.origin = origin; });
    const no = await at.run(...link);
    assert.equal(no.code, 2, no.text);
    assert.match(no.text, /The service has no host name now\. Run "install" first\./);
  }
}));

for (const host of ['local', ...HOSTED]) {
  test(`${host}: a record that is named through a link: a copy and the store can be deleted`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    const link = at.directory + '-link', path = join(link, 'record.json');
    symlinkSync(at.directory, link);
    try {
      const run = (...words) => at.exec(...words, '--provider', host, '--record', path);
      const one = await run('copies', '--delete', at.read().copies[0].path.split('/').at(-1));
      assert.equal(one.code, 0, one.text);
      assert.deepEqual(at.copies(), []);
      await at.put(3);
      await nextSecond();
      assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
      const all = await run('remove', '--delete-store');
      assert.equal(all.code, 0, all.text);
      assert.deepEqual(at.copies(), []);
    } finally { unlinkSync(link); }
  }));
  test(`${host}: no delete starts when one copy cannot be deleted`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    // The second copy is a link, not a file of its own.
    const [first] = at.read().copies, second = first.path.replace(/\.db$/, '-x.db');
    symlinkSync(first.path, second);
    at.edit(record => { record.copies.push({ ...first, path: second }); });
    const no = await at.run('remove', '--delete-store');
    assert.equal(no.code, 2, no.text);
    assert.match(no.text, /is not a regular file/);
    assert.doesNotMatch(no.text, /^removed/m);
    assert.deepEqual([at.read().copies.length, existsSync(first.path)], [2, true]);
    if (host === 'local') assert.ok(existsSync(join(at.directory, 'm.db')));
    else assert.deepEqual([at.read().steps.script.state, at.read().steps.database.state], ['created', 'created']);
  }));
}
test('cloudflare: the bookmark of an upgrade that was refused is not kept, and one that is wrong names --from file', () => fixture('cloudflare', 3, async at => {
  let once = true;
  at.hooks.before = async url => {
    if (!url.endsWith('/time_travel/bookmark') || !once) return;
    once = false;
    await at.live(db => at.store(db).tenants.add({ claimId: crypto.randomUUID(), actor: 'late', tenant: 'late' }));
  };
  const stop = await at.run('upgrade', ...CONFIRM);
  assert.equal(stop.code, 2, stop.text);
  assert.match(stop.text, /late_write/);
  assert.equal(at.read().copies[0].bookmark, undefined);
  await nextSecond();
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  assert.ok(at.read().copies[1].bookmark);
  // A record with a bookmark that is not the state of its copy.
  at.edit(record => { record.copies[0].bookmark = record.copies[1].bookmark; });
  const name = at.read().copies[0].path.split('/').at(-1);
  const go = from => at.run('restore', '--copy', name, '--from', from, '--confirm-lost-writes', 'unknown');
  let no = await go('bookmark');
  const count = /--confirm-lost-writes (\d+)/.exec(no.text)?.[1];
  if (no.code === 2 && count) no = await at.run('restore', '--copy', name, '--from', 'bookmark', '--confirm-lost-writes', count);
  assert.equal(no.code, 3, no.text);
  assert.match(no.text, /does not show the copy.*run the same command with --from file\./);
  const back = await at.run('restore', '--copy', name, '--from', 'file', '--confirm-lost-writes', String(at.read().restore.count));
  assert.equal(back.code, 0, back.text);
}));

// An open move and its snapshot stay until the move ended, or until each of its stores is at its end. Only the commands
// that a text prints are run, and the end is one active store that takes a write.
// The stand-in for the older package is this one: its moves have no "schema", and it does not look for it.
const olderMoves = at => older.run ? at.older : { async run(...words) {
  if (at.read().move) at.edit(record => { record.move.schema = 4; });
  try { return await at.run(...words); } finally { if (at.read().move) at.edit(record => { delete record.move.schema; }); }
} };
function moveSteps(text, prefer) {
  const line = text.split('\n').filter(line => /store move|delete of its stores|is not finished|move-store/.test(line) && /\brun\b/i.test(line)).at(-1) ?? '';
  const printed = /Run: (pagefeather manage .*)$/.exec(line);
  if (printed) return [{ command: printed[1] }];
  const old = /with that package: run its/.test(line);
  return [...line.matchAll(/"((?:install|remove|move-store)(?: --[a-z -]+)?)"(?: or "([^"]+)")?/g)].map(([, one, two]) => ({ old, words: (prefer && two || one).split(' ') }));
}
async function endMove(at, done, prefer, host) {
  const log = [], old = olderMoves(at);
  let queue = moveSteps(done.text, prefer);
  for (let n = 0; at.moving() && n < 8; n++) {
    const step = queue.shift();
    assert.ok(step, `no step is named:\n${log.join('\n')}\n${done.text}`);
    done = step.command ? await at.exec(...shellWords(step.command, environments[host]).slice(2)) : await (step.old ? old : at).run(...step.words);
    log.push(`${step.old ? 'older ' : ''}${step.words?.join(' ') ?? step.command} = ${done.code}: ${done.text}`);
    if (done.code) queue = moveSteps(done.text, prefer);
  }
  assert.ok(!at.moving(), `the move is open:\n${log.join('\n')}`);
  return log;
}
async function writesAgain(at, host) {
  assert.equal(existsSync(`${at.path}.move-snapshot`), false);
  if (!existsSync(at.path) || at.read().steps?.script?.state !== 'created' && host !== 'local') {
    const made = await at.run('install', ...host === 'local' ? ['--port', String(at.port), '--store', join(at.directory, 'm.db')] : []);
    // The store of the older package goes on with that package, and then with this one.
    if (made.code) { assert.match(made.text, /older package/); assert.equal((await at.older.run('install')).code, 0); }
  }
  if (await at.versionNow() !== '4') { const up = await at.run('upgrade', ...CONFIRM); assert.equal(up.code, 0, up.text); }
  await takesWrites(at);
}
const moving = at => Object.assign(at, { moving: () => existsSync(at.path) && Boolean(at.read().move) });
const seedMove = at => at.live(db => db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p')"));
const snapshot = at => existsSync(`${at.path}.move-snapshot`);
const STOPS = ['paused', 'retired', 'pointed', 'cancelling'];

for (const host of HOSTS) for (const stop of STOPS) for (const prefer of [0, 1]) {
  if (prefer && ['pointed', 'cancelling'].includes(stop)) continue;
  test(`${host}: a plain remove keeps a move of the older package, and its texts end it: ${stop}, ${prefer}`, () => fixture(host, older.run ? 3 : 0, async at => {
    moving(at);
    if (!older.run) await seedMove(at);
    await openMove(at, stop, olderMoves(at));
    if (!older.run) at.edit(record => { delete record.move.schema; });
    const { move } = at.read(), had = snapshot(at), removed = await at.run('remove');
    assert.deepEqual([removed.code, at.read().move, snapshot(at)], [0, move, had], removed.text);
    assert.match(removed.text, /kept: the store move that is not finished.*older package is not finished\. Finish or cancel it with that package/);
    // A new pull zone has a new host name, and the snapshot is of the old one.
    if (host === 'bunny' && stop !== 'pointed') assert.match(removed.text, /and then its "move-store --cancel"\./);
    // A local "move-store" reads the version of the stores, and the stores of the stand-in are of this package.
    for (const words of [['install'], ['upgrade'], ...older.run || host !== 'local' ? [['move-store']] : []]) {
      const no = await at.run(...words, ...host === 'local' && words[0] === 'install' ? ['--port', String(at.port)] : []);
      assert.equal(no.code, 2, no.text);
      assert.match(no.text, /older package/, words[0]);
    }
    await endMove(at, removed, prefer, host);
    await writesAgain(at, host);
  }, { older }));
}

for (const host of HOSTED) for (const stop of STOPS) for (const which of ['both', 'the new one', 'the old one']) {
  test(`${host}: remove --delete-store whose database delete fails keeps the move, and names the full command: ${stop}, ${which}`, () => fixture(host, 0, async at => {
    moving(at);
    await seedMove(at);
    await openMove(at, stop);
    const { move, steps } = at.read(), had = snapshot(at), id = steps[which === 'the old one' ? 'database' : move.key].id;
    at.hooks.answer = (url, init) => init?.method === 'DELETE' && /database/.test(url) && (which === 'both' || url.includes(id)) ? new Response('{}', { status: 500 }) : null;
    const no = await at.run('remove', '--delete-store');
    at.hooks.answer = null;
    assert.equal(no.code, 3, no.text);
    assert.deepEqual([at.read().move, snapshot(at), at.state.databases.size], [move, had, which === 'the new one' ? 1 : 2], no.text);
    assert.match(no.text, /The delete of its stores did not end\. Run: pagefeather manage remove --delete-store /);
    assert.doesNotMatch(no.text, /Run "remove" again/);
    if (which !== 'the new one') {
      // Both stores are there, so the move can end too.
      const made = await at.run('install');
      assert.equal(made.code, 3, made.text);
      await endMove(at, made, 1, host);
      await writesAgain(at, host);
      return;
    }
    for (const words of [['install'], ['upgrade'], ...MOVE, ['status']]) {
      const text = await at.run(...words);
      assert.equal(text.code, words[0] === 'status' ? 3 : 2, text.text);
      assert.match(text.text, /the delete of its stores did not end\. Run: pagefeather manage remove --delete-store /, words.join(' '));
    }
    const log = await endMove(at, no, 0, host);
    assert.match(log.at(-1), /leaves the record with its stores/);
    assert.equal(at.state.databases.size, 0);
    await writesAgain(at, host);
  }));
}

const isCreate = (url, init) => init?.method === 'POST' && /\/(d1\/database|database\/v2\/databases)$/.test(new URL(url).pathname);
// The new database is made, and it has no table yet.
async function emptyNew(at, host, lost) {
  at.hooks.options = { lossWindow: 0 };
  if (host === 'local') {
    await openMove(at, 'paused');
    const { path } = at.read().move;
    for (const end of ['-wal', '-shm', '-journal']) rmSync(path + end, { force: true });
    writeFileSync(path, '');
    return at.run('status');
  }
  const cut = async () => { throw new Error('connection reset'); };
  at.hooks.after = async (url, init) => { if (isCreate(url, init)) { if (lost) await cut(); at.hooks.before = cut; } };
  const stop = await at.run('move-store');
  at.hooks.before = at.hooks.after = null;
  assert.notEqual(stop.code, 0);
  assert.equal(at.read().steps.database2.state, lost ? 'sent' : 'created');
  return stop;
}
const idOf = (at, step) => [...at.state.databases].find(([, item]) => (item.name ?? item.Name) === step.name)?.[0];
for (const host of HOSTS) for (const lost of host === 'local' ? [false] : [false, true]) for (const between of [false, true]) for (const prefer of [0, 1]) {
  test(`${host}: a new database with no table: the move ends: ${['reply', 'next call'][lost ? 0 : 1]} lost, remove between ${between}, ${prefer}`, () => fixture(host, 0, async at => {
    moving(at);
    await seedMove(at);
    await emptyNew(at, host, lost);
    const resolve = lost ? ['--resolve-step', `database2=${idOf(at, at.read().steps.database2)}`] : [];
    if (between) {
      const removed = await at.run('remove', ...resolve);
      assert.equal(removed.code, 0, removed.text);
      if (host !== 'local') assert.equal((await at.run('install')).code, 3);
    }
    const last = await at.run('move-store', ...prefer ? ['--cancel'] : [], ...between ? [] : resolve);
    assert.equal(last.code, 0, last.text);
    assert.equal(at.moving(), false);
    await writesAgain(at, host);
  }));
}
for (const host of HOSTS) test(`${host}: a new database that is not read is never taken as empty`, () => fixture(host, 0, async at => {
  moving(at);
  await seedMove(at);
  await openMove(at, 'paused');
  if (host === 'local') writeFileSync(at.read().move.path, 'this is no database');
  else at.hooks.answer = (url, init) => String(init?.body).includes('tbl_name, sql FROM sqlite_master') ? new Response('{}', { status: 500 }) : null;
  const no = await at.run('move-store', '--cancel');
  assert.notEqual(no.code, 0, no.text);
  assert.ok(at.moving());
  if (host !== 'local') assert.match(no.text, /did not record that it is given up/);
}));

for (const host of HOSTED) for (const how of ['cancel', 'remove', 'delete']) test(`${host}: a new database that you gave up: the move ends only with the old store: ${how}`, () => fixture(host, 0, async at => {
  moving(at);
  await seedMove(at);
  await openMove(at, 'paused');
  // No command leaves this state: the create comes before the pause.
  at.state.databases.delete(at.read().steps.database2.id);
  at.edit(record => { const { name } = record.steps.database2; record.steps.database2 = { name, state: 'abandoned' }; });
  if (how === 'delete') {
    const done = await at.run('remove', '--delete-store');
    assert.deepEqual([done.code, at.moving(), snapshot(at)], [0, false, false], done.text);
    assert.match(done.text, /leaves the record with its stores.*That .* is at its end is your word, and is not proven\./);
    return writesAgain(at, host);
  }
  const had = snapshot(at), done = await at.run(how === 'cancel' ? 'status' : 'remove');
  assert.deepEqual([at.moving(), snapshot(at)], [true, had], done.text);
  await endMove(at, done, 1, host);
  await writesAgain(at, host);
}));
for (const host of HOSTED) test(`${host}: a new database that you gave up, and a retired old store: the text says what is left`, () => fixture(host, 0, async at => {
  moving(at);
  await seedMove(at);
  await openMove(at, 'retired');
  at.state.databases.delete(at.read().steps.database2.id);
  at.edit(record => { const { name } = record.steps.database2; record.steps.database2 = { name, state: 'abandoned' }; });
  const no = await at.run('move-store', '--cancel');
  assert.equal(no.code, 3, no.text);
  assert.match(no.text, /is given up by you, and the old store is retired\..*What is left: the old database and the snapshot file .*They hold the data\. To delete them, run: pagefeather manage remove --delete-store/);
  const command = /run: (pagefeather manage remove .*)$/m.exec(no.text)[1];
  const done = await at.exec(...shellWords(command, environments[host]).slice(2));
  assert.deepEqual([done.code, at.moving()], [0, false], done.text);
  await writesAgain(at, host);
}));
for (const host of HOSTED) test(`${host}: a database that you accept as deleted: the move stays while the other one is there`, () => fixture(host, 0, async at => {
  moving(at);
  await seedMove(at);
  await openMove(at, 'paused');
  at.state.databases.delete(at.read().steps.database.id);
  at.hooks.answer = (url, init) => init?.method === 'DELETE' && url.includes(at.read().steps.database2.id) ? new Response('{}', { status: 500 }) : null;
  const had = snapshot(at), first = await at.run('remove', '--delete-store', '--accept-unproven-delete', 'database');
  at.hooks.answer = null;
  assert.deepEqual([first.code, at.moving(), snapshot(at)], [3, true, had], first.text);
  const log = await endMove(at, first, 0, host);
  assert.match(log.at(-1), /is at its end is your word, and is not proven\./);
  assert.equal(at.state.databases.size, 0);
}));

for (const host of HOSTED) test(`${host}: status is never 0 for a store that is paused or of another generation`, () => fixture(host, 0, async at => {
  assert.equal((await at.run('status')).code, 0);
  await at.live(db => db.exec("UPDATE writer_authority SET phase = 'paused'"));
  const shut = await at.run('status');
  assert.equal(shut.code, 3, shut.text);
  assert.match(shut.text, /^store: .*It takes no write: it is paused or retired\.$/m);
  await at.live(db => db.exec("UPDATE writer_authority SET phase = 'active', generation = 5"));
  const other = await at.run('status');
  assert.equal(other.code, 3, other.text);
  assert.match(other.text, /It takes no write: it is of writer generation 5, and the record has 1\./);
}));

const refuseAt = part => file => { if (file.includes(part)) throw Object.assign(new Error('no'), { code: 'EPERM' }); unlinkSync(file); };
const deleteLocal = (at, unlink) => removeLocal({ recordPath: at.path, out() {}, unlink, options: { deleteStore: true, abandon: [], acceptUnproven: [], resolve: {} } })
  .then(code => ({ code, text: '' }), error => ({ code: error.exitCode, text: error.message }));
for (const stop of STOPS) for (const part of ['/copies/', 'the new store', '/m.db']) {
  test(`local: remove --delete-store that stops keeps the move and its snapshot: ${stop}, ${part}`, () => fixture('local', 3, async at => {
    moving(at);
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    await openMove(at, stop);
    const { move } = at.read(), had = snapshot(at), stores = [join(at.directory, 'm.db'), move.path], [copy] = at.read().copies;
    const no = await deleteLocal(at, refuseAt(part === 'the new store' ? move.path : part));
    assert.equal(no.code, 2, no.text);
    assert.deepEqual([at.read().move, snapshot(at), stores.every(path => existsSync(path))], [move, had, part === '/copies/' || part === 'the new store' && stop !== 'pointed' || part === '/m.db' && stop === 'pointed'], no.text);
    // A copy that this run deleted is in the text.
    assert.equal(no.text.includes(`Deleted: ${copy.path}`), part !== '/copies/', no.text);
    if (existsSync(at.read().storePath) && stop === 'paused') {
      const back = await at.run('move-store', '--cancel');
      assert.equal(back.code, 0, back.text);
      return takesWrites(at);
    }
    const done = await deleteLocal(at, unlinkSync);
    assert.equal(done.code, 0, done.text);
    assert.deepEqual([existsSync(at.path), snapshot(at), stores.some(path => existsSync(path))], [false, false, false]);
  }));
}
test('local: a new store of a move that is not this one stops the delete before a copy goes', () => fixture('local', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  await openMove(at, 'retired');
  writeFileSync(at.read().move.path, 'this is no database');
  const no = await at.run('remove', '--delete-store');
  assert.deepEqual([no.code, at.copies().length, Boolean(at.read().move)], [2, 1, true], no.text);
}));
test('local: a lost store file and an open move: no command names a circle', () => fixture('local', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  await openMove(at, 'paused');
  unlinkSync(join(at.directory, 'm.db'));
  for (const deleting of [undefined, { storeId: at.read().storeId, files: [null, null, null, null] }]) {
    at.edit(record => { record.store.deleting = deleting; });
    for (const words of [['install', '--port', String(at.port)], ...MOVE]) {
      const no = await at.run(...words);
      assert.equal(no.code, 2, no.text);
      assert.match(no.text, deleting ? /m\.db is not there\..*A delete did not end\. Run "remove --delete-store" again/ : /m\.db is not there\. It is not made again/);
      assert.doesNotMatch(no.text, /Run "(install|move-store)/);
    }
  }
  const done = await at.run('remove', '--delete-store');
  assert.equal(done.code, 0, done.text);
}));

// The path of a copy is the folder of the record, "copies" and the name.
for (const host of HOSTS) for (const how of ['moved', 'through a link']) for (const last of ['restore', 'copies', 'remove']) {
  test(`${host}: the folder of the record is ${how}: a copy is found by its name: ${last}`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    const other = at.directory + '-other', name = nameOf(at), run = (...words) => at.exec(...words, '--provider', host, '--record', join(other, 'record.json'));
    if (how === 'moved') renameSync(at.directory, other);
    else symlinkSync(at.directory, other);
    try {
      if (how === 'moved' && host === 'local') writeFileSync(join(other, 'record.json'), readFileSync(join(other, 'record.json'), 'utf8').replace(JSON.stringify(join(at.directory, 'm.db')), JSON.stringify(join(other, 'm.db'))));
      const done = await run(...last === 'restore' ? ['restore', ...name, '--from', 'file', '--confirm-lost-writes', '0'] : last === 'copies' ? ['copies', '--delete', name[1]] : ['remove', '--delete-store']);
      assert.equal(done.code, 0, done.text);
      assert.equal(existsSync(join(other, 'copies', name[1])), last === 'restore');
    } finally { if (how === 'moved') renameSync(other, at.directory); else unlinkSync(other); }
  }));
}
for (const host of HOSTS) test(`${host}: a copy that is not there is never "removed", and its entry leaves the record`, () => fixture(host, 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  const [{ path }] = at.read().copies, [, name] = nameOf(at);
  unlinkSync(path);
  const entry = at.read().copies[0];
  for (const recorded of [path, `/another/folder/${name}`]) {
    at.edit(record => { record.copies = [{ ...entry, path: recorded }]; });
    const done = await at.run('copies', '--delete', name);
    assert.equal(done.code, 0, done.text);
    assert.ok(done.text.includes(`The copy ${path} was not there, so this run did not delete it.${recorded === path ? '' : ` The record named it ${recorded}`}`), done.text);
    assert.doesNotMatch(done.text, /removed/);
    assert.deepEqual(at.read().copies, []);
  }
}));
for (const host of HOSTS) test(`${host}: an open restore whose copy file is not there names remove --delete-store`, () => fixture(host, 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  const name = nameOf(at);
  at.edit(record => { record.restore = { copy: name[1], from: 'file', count: 0, phase: 'sent' }; });
  const [{ path }] = at.read().copies;
  unlinkSync(path);
  for (const words of [['install', ...host === 'local' ? ['--port', String(at.port)] : []], ['upgrade'], ['status'], ['restore', ...name, '--from', 'file', '--confirm-lost-writes', '0']]) {
    const no = await at.run(...words);
    assert.notEqual(no.code, 0, no.text);
    assert.match(no.text, /its copy is not there: .*run: pagefeather manage remove --delete-store /, words[0]);
  }
  const done = await at.run('remove', '--delete-store');
  assert.equal(done.code, 0, done.text);
}));
test('local: a file of a restore that cannot be deleted gets the text of the store files', () => fixture('local', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  const [{ path }] = at.read().copies;
  writeFileSync(join(at.directory, 'm.db.restore'), '', { mode: 0o600 });
  const no = await deleteLocal(at, refuseAt('m.db.restore'));
  assert.equal(no.code, 2, no.text);
  assert.ok(no.text.includes(`m.db.restore was not deleted (EPERM). Deleted: ${path}. The record is kept. Run this command again.`), no.text);
  assert.equal((await at.run('status')).code, 0);
}));
for (const verb of ['install', 'upgrade']) test(`local: the right store ends the mark of a delete that stopped: ${verb}`, () => fixture('local', 0, async at => {
  const mark = () => at.edit(record => { record.store.deleting = { storeId: record.storeId, files: [null, null, null, null] }; });
  const run = () => at.run(verb, ...verb === 'install' ? ['--port', String(at.port)] : []);
  mark();
  assert.equal((await run()).code, 0);
  assert.equal(at.read().store.deleting, undefined);
  // Another store does not end it.
  mark();
  await at.live(db => db.exec("UPDATE writer_authority SET store_id = 'another-store'"));
  await run();
  assert.ok(at.read().store.deleting);
}));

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

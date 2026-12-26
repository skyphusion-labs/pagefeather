// No state that "remove" leaves is a circle (#4692). Each state is reached with real commands and faults of the
// provider. Then "install" runs, and each step that a text names runs as it is printed, at most 6 steps, until "status"
// gives 0. A command that is refused two times is a fail.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { removeLocal } from './install/local.mjs';
import { CONFIRM, HOSTED, TOKEN, environments, fixture, isMove, nameOf, nextSecond, shellWords } from './fixtures/store-install.mjs';

const older = await olderPackage();
async function olderPackage() {
  const root = fileURLToPath(new URL('..', import.meta.url)), to = await mkdtemp(join(tmpdir(), 'pf-older-'));
  process.once('exit', () => rmSync(to, { recursive: true, force: true }));
  try {
    execFileSync('git', ['-C', root, 'archive', '-o', join(to, 'older.tar'), 'v0.8.0', 'management', 'deploy', 'package.json'], { stdio: 'ignore' });
    execFileSync('tar', ['-xf', join(to, 'older.tar'), '-C', to]);
    const at = path => import(pathToFileURL(join(to, 'management', path)).href);
    const [{ runManage: run }, { hostedStore }] = await Promise.all(['install/command.mjs', 'install/store-ops.mjs'].map(at));
    return { name: 'the code of v0.8.0', run, store: fetchImpl => hostedStore({ fetchImpl, sleep: async () => {} }) };
  } catch { return { name: 'this package with store version 3 (the tag v0.8.0 is not here)', run: null }; }
}

const STEPS = 6;
// The steps that a text names, in their order. A right to take away is work of the owner and no step.
function stepsIn(text, last) {
  const again = /[Rr]un the command again with (--[a-z-]+ [^\s.]+)/.exec(text);
  if (again) return [{ older: last.older, words: [...last.words.filter((word, i, all) => word !== again[1].split(' ')[0] && all[i - 1] !== again[1].split(' ')[0]), ...again[1].split(' ')] }];
  const steps = [];
  for (const sentence of text.split(/(?<=[.:])\s+(?=[A-Z])|\n/)) {
    if (!/\brun\b/i.test(sentence) || /^When you are ready/.test(sentence)) continue;
    const other = /with (the older package|that package)/.test(sentence);
    for (const [found, , words] of sentence.matchAll(/pagefeather manage (restore|remove|install|upgrade) .*?--record '[^']*'(?: --account "\$CLOUDFLARE_ACCOUNT_ID")?|"(?:pagefeather manage )?((?:install|upgrade|remove|restore)(?: --[^"]*)?)"/g)) {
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

async function follow(at, take = olderOf(at)) {
  const tried = [], log = [];
  const status = () => at.run('status');
  let queue = [{ words: ['install'] }], done;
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
      assert.match(no.text, /The service is deleted, so only the file of the copy is put back\. Use --from file/);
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
    at.edit(record => { record.release.version = '0.8.0'; });
    for (const verb of ['install', 'upgrade']) assert.match(await text(verb), /Run "install" with the older package \(version 0\.8\.0\), and then "upgrade" with this package\./);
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
// stop: the last thing that the move did.
async function openMove(at, stop) {
  // Each call after this one is lost.
  const cut = () => { at.hooks.before = () => { throw new Error('connection reset'); }; };
  at.hooks.options = { lossWindow: 0 };
  if (stop === 'paused') at.hooks.line = line => { if (/^The old store is paused/.test(line)) cut(); };
  const newest = () => at.live(db => db.prepare('SELECT event FROM audit ORDER BY seq DESC LIMIT 1').get().event);
  if (['retired', 'cancelling'].includes(stop)) at.hooks.after = async () => { if (await newest() === 'writer.moved') cut(); };
  if (stop === 'pointed') at.hooks.line = line => { if (/^The new store is active/.test(line)) cut(); };
  assert.notEqual((await at.run('move-store')).code, 0);
  if (stop === 'cancelling') {
    at.hooks.before = null;
    at.hooks.after = async () => { if (at.read().move.cancelling) cut(); };
    assert.notEqual((await at.run('move-store', '--cancel')).code, 0);
    assert.equal(at.read().move.cancelling, true);
  }
  at.hooks.line = at.hooks.before = at.hooks.after = null;
  const { move, storeId } = at.read();
  assert.deepEqual([Boolean(move.pointed), storeId === move.source.storeId], [stop === 'pointed', stop !== 'pointed']);
  if (stop !== 'cancelling') assert.equal(await newest() === 'writer.moved', stop === 'retired', await newest());
}
const takesWrites = async at => {
  const end = await at.run('status');
  assert.equal(end.code, 0, end.text);
  const made = await at.run('tenant add', '--tenant', 'after');
  assert.equal(made.code, 0, made.text);
};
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
    names(removed.text, 'Run "install", and then');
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
test('bunny: install --writes off with a deleted pull zone ends, and names install', () => fixture('bunny', 0, async at => {
  assert.equal((await at.run('install', '--writes', 'on')).code, 0);
  at.hooks.answer = (url, init) => init?.method === 'DELETE' && url.includes('/compute/script/') ? new Response('{}', { status: 500 }) : null;
  await at.run('remove');
  at.hooks.answer = null;
  assert.deepEqual([at.read().steps.script.state, at.read().steps.pullzone.state], ['created', 'deleted']);
  const off = await at.run('install', '--writes', 'off');
  assert.equal(off.code, 0, off.text);
  assert.match(off.text, /No service runs: a part of it is deleted\. The next "install" makes it again\./);
  assert.doesNotMatch(off.text, /not confirmed|--writes off" again/);
  // A delete that was only accepted proves nothing, so writes can be on.
  at.edit(record => { record.steps.pullzone.unproven = '2026-12-26T00:00:00.000Z'; });
  const blind = await at.run('install', '--writes', 'off');
  assert.equal(blind.code, 3, blind.text);
  assert.doesNotMatch(blind.text, /No service runs/);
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

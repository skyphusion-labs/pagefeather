// No state that "remove" leaves is a circle (#4692). Each state is reached with real commands and faults of the
// provider. Then "install" runs, and each step that a text names runs as it is printed, at most 6 steps, until "status"
// gives 0. A command that is refused two times is a fail.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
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
  assert.equal(there, !/copy|record|^deleted/.test(how) || how === 'stops at a copy' && !copies.length);
  if (there) {
    assert.deepEqual(at.copies(), copies, 'a copy went before the store');
    for (const key of ['copies', 'restore', 'openRights', 'settledRights', 'restored']) if (JSON.stringify(at.read()[key]) !== JSON.stringify(before[key])) errors.push(`${key} is not kept`);
  }
  return errors;
}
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

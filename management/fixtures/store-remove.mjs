// The helpers of the store-remove*_test.mjs files. No state that "remove" leaves is a circle (#4692). Each state is
// reached with real commands and faults of the provider. Then "install" runs, and each step that a text names runs as
// it is printed, at most 6 steps, until "status" gives 0. A command that is refused two times is a fail.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIRM, TOKEN, environments, fixture, isMove, nameOf, nextSecond, olderPackage, shellWords, takesWrites } from './store-install.mjs';

export const older = await olderPackage();

const STEPS = 6;
// The steps that a text names, in their order. A right to take away is work of the owner and no step.
export function stepsIn(text, last) {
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
export const olderOf = at => older.run ? at.older : { async run(...words) {
  const { schemaMove } = at.read();
  at.edit(record => { delete record.schemaMove; });
  try { return await at.older.run(...words); } finally { if (schemaMove) at.edit(record => { record.schemaMove = schemaMove; }); }
} };

export async function follow(at, take = olderOf(at), first = 'install') {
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
export const REMOVES = ['no remove', 'script stays', 'a part stays', 'the other part stays', 'database is kept', 'database delete fails', 'database delete does nothing', 'token stays', 'deleted', 'deleted, not proven', 'only the script stays', 'only a part stays'];

export async function reach(at, host, { version, generation, open, move }, how) {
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

export async function walk(host, how) {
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

// An open move and its snapshot stay until the move ended, or until each of its stores is at its end. Only the commands
// that a text prints are run, and the end is one active store that takes a write.
// The stand-in for the older package is this one: its moves have no "schema", and it does not look for it.
export const olderMoves = at => older.run ? at.older : { async run(...words) {
  if (at.read().move) at.edit(record => { record.move.schema = 4; });
  try { return await at.run(...words); } finally { if (at.read().move) at.edit(record => { delete record.move.schema; }); }
} };
export async function writesAgain(at, host) {
  assert.equal(existsSync(`${at.path}.move-snapshot`), false);
  if (!existsSync(at.path) || at.read().steps?.script?.state !== 'created' && host !== 'local') {
    const made = await at.run('install', ...host === 'local' ? ['--port', String(at.port), '--store', join(at.directory, 'm.db')] : []);
    // The store of the older package goes on with that package, and then with this one.
    if (made.code) { assert.match(made.text, /older package/); assert.equal((await at.older.run('install')).code, 0); }
  }
  if (await at.versionNow() !== '4') { const up = await at.run('upgrade', ...CONFIRM); assert.equal(up.code, 0, up.text); }
  await takesWrites(at);
}
export const seedMove = at => at.live(db => db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p')"));
export const snapshot = at => existsSync(`${at.path}.move-snapshot`);

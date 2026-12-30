// Each state after a "remove" that ended or stopped has a way out that is printed: local and Cloudflare (#4692).
// The same states on Bunny are in store-remove-gone_test.mjs.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { removeLocal } from './install/local.mjs';
import { CONFIRM, HOSTED, TOKEN, fixture, nameOf, nextSecond } from './fixtures/store-install.mjs';
import { REMOVES, follow, older, walk } from './fixtures/store-remove.mjs';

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

for (const host of HOSTED.filter(host => host !== 'bunny')) for (const how of REMOVES) {
  if (host !== 'bunny' && how === 'token stays') continue;
  test(`${host}: remove, ${how}: each state has a way out that is printed`, () => walk(host, how));
}

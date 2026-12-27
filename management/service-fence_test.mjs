// A create call of the service whose reply was lost, and the word of the owner that it was not made (#4749). An upload
// that lands late must not write to the store, and no state may be without a way out.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { HOSTED, fixture, loseCreate, openMove } from './fixtures/store-install.mjs';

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

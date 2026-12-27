// "manage move-store" (#3943) on the three pairs. Each provider is simulated; each database is a real
// SQLite database. A pass here says nothing about the real APIs.
// Plain node:test, so the mutation runner can run it too.
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runManage } from './install/command.mjs';
import { localTarget } from './install/local.mjs';
import { moveStore } from './install/move-store.mjs';
import { StoreError } from './store-driver.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { freshOf } from './fixtures/fake-providers.mjs';

const providers = {
  cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture', CLOUDFLARE_ACCOUNT_ID: 'account' },
  bunny: { BUNNYNET_API_KEY: 'fixture' },
  local: {},
};
const where = ['--tenant', 't', '--site', 's'];

async function fixture(host, body) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-move-'));
  const cloud = fakeCloud();
  const record = join(directory, 'record.json');
  const lines = [];
  const out = line => lines.push(line);
  // A fault of a store write: its event, and whether the database stored it before the lost reply.
  let fault = null;
  const faulty = driver => !driver.atomic ? driver : { ...driver, work: driver.work,
    read: statement => driver.read(statement),
    atomic: async statements => {
      if (!fault || !JSON.stringify(statements).includes(`"${fault.event}"`)) return driver.atomic(statements);
      const { stored, after } = fault;
      fault = null;
      if (stored) await driver.atomic(statements);
      after?.();
      throw new StoreError('unknown');
    } };
  const hosted = cloud.storeWith({ cloudflare: true, bunny: true });
  const store = { ...hosted, open: async (...args) => {
    const opened = await hosted.open(...args);
    return { ...opened, driver: faulty(opened.driver) };
  } };
  let fetchImpl = cloud.fetchImpl;
  let lossWindow = 0;
  const run = async (...args) => {
    lines.length = 0;
    let code, message = '';
    try {
      // The local target opens its files itself, so its faults are put around the target.
      if (host === 'local' && args[0] === 'move-store') {
        const target = localTarget({ recordPath: record, out });
        code = await moveStore({ ...target, side: async (...of) => {
          const opened = await target.side(...of);
          return { ...opened, driver: faulty(opened.driver) };
        } }, { recordPath: record, out, actor: 'tester', lossWindow,
          options: { cancel: args.includes('--cancel'), abandon: [], resolve: {} } });
      } else {
        code = await runManage([...args, '--provider', host, '--record', record], providers[host], { out },
          { store, fetchImpl: (...of) => fetchImpl(...of), freshImpl: freshOf((...of) => fetchImpl(...of)), sleep: async () => {},
            terminal: true, lossWindow });
      }
    } catch (error) { code = error.exitCode ?? 1; message = `${error.kind ?? ''} ${error.message}`; }
    return { code, text: [...lines, message].join('\n') };
  };
  const ok = async (...args) => { const result = await run(...args); assert.equal(result.code, 0, result.text); return result.text; };
  const read = async () => JSON.parse(await readFile(record, 'utf8'));
  try {
    await ok('install');
    await ok('tenant', 'add', '--tenant', 't');
    await ok('principal', 'add', '--tenant', 't', '--principal', 'p');
    await ok('site', 'add', ...where);
    // The store of one database of this install, read past the service: by its store ID.
    const stores = async () => {
      if (host !== 'local') return [...cloud.state.databases.values()].map(item => item.db);
      const names = (await readdir(directory)).filter(name => name.endsWith('.db'));
      return names.map(name => new DatabaseSync(join(directory, name)));
    };
    const storeOf = async storeId => (await stores()).find(db =>
      db.prepare('SELECT store_id FROM writer_authority').get()?.store_id === storeId);
    const writer = async storeId => ({ ...(await storeOf(storeId)).prepare('SELECT phase, generation FROM writer_authority').get() });
    await body({ cloud, state: cloud.state, run, ok, read, record, directory, storeOf, writer, stores,
      snapshot: `${record}.move-snapshot`, failAt: (event, stored = false, after) => { fault = { event, stored, after }; },
      waitFor: ms => { lossWindow = ms; },
      // The new database of the move is deleted by hand.
      loseNew: async () => {
        const { move, steps } = JSON.parse(await readFile(record, 'utf8'));
        if (host === 'local') await unlink(move.path);
        else cloud.state.databases.delete(steps[move.key].id);
      },
      pending: () => fault, fetchWith: wrap => { fetchImpl = wrap ? wrap(cloud.fetchImpl) : cloud.fetchImpl; } });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

// The start command names the generation, and a cancel after the pause has a new one.
test('simulated local: a cancel after the pause prints the start command with the new generation', () => fixture('local', async ({ run, ok, read, failAt }) => {
  failAt('store.restore');
  assert.notEqual((await run('move-store')).code, 0);
  const { generation } = await read(), text = await ok('move-store', '--cancel'), now = await read();
  assert.ok(now.generation > generation);
  assert.match(text, new RegExp(`^start: .* PF_MANAGEMENT_GENERATION=${now.generation} `, 'm'));
}));

for (const host of ['cloudflare', 'bunny', 'local']) {
  const pair = (name, body) => test(`simulated ${host}: ${name}`, () => fixture(host, body));

  pair('a move gives the same host name a new store', async ({ ok, run, read, record, storeOf, writer }) => {
    const before = await read();
    const text = await ok('move-store');
    const after = await read();
    assert.match(text, /moved: the service uses the new store/);
    assert.equal(after.origin, before.origin);
    assert.notEqual(after.storeId, before.storeId);
    assert.equal(after.move, undefined);
    await assert.rejects(stat(`${record}.move-snapshot`), { code: 'ENOENT' });
    assert.equal((await run('status')).code, 0, (await run('status')).text);
    assert.match(await ok('site', 'list', '--tenant', 't'), /^site s not confirmed$/m);
    await ok('site', 'add', '--tenant', 't', '--site', 'later');
    const has = async storeId => Boolean((await storeOf(storeId)).prepare("SELECT 1 FROM sites WHERE id = 'later'").get());
    assert.equal(await has(after.storeId), true);
    assert.equal(await has(before.storeId), false);
    assert.equal((await writer(before.storeId)).phase, 'paused');
    assert.equal((await writer(after.storeId)).phase, 'active');
  });

  for (const event of ['writer.paused', 'store.restore', 'writer.moved', 'writer.open']) {
    for (const stored of [false, true]) {
      pair(`a repeat ends a move that stopped at ${event}, ${stored ? 'stored' : 'not stored'}`,
        async ({ run, ok, read, failAt, pending, writer }) => {
          const before = await read();
          failAt(event, stored);
          const first = await run('move-store');
          assert.equal(pending(), null, 'the fault was not reached: ' + first.text);
          if (first.code !== 0) {
            const during = await read();
            assert.equal(during.storeId, before.storeId);
            await ok('move-store');
          }
          const after = await read();
          assert.notEqual(after.storeId, before.storeId);
          assert.equal((await writer(before.storeId)).phase, 'paused');
          assert.equal((await writer(after.storeId)).phase, 'active');
        });
    }
  }

  pair('a cancel after the old store is retired opens it again and closes the new one',
    async ({ run, ok, read, failAt, writer, storeOf, snapshot }) => {
      const before = await read();
      failAt('writer.open');
      assert.notEqual((await run('move-store')).code, 0);
      const destination = (await read()).move.destination.storeId;
      assert.match((await run('status')).text, /a snapshot file of a store move is left/);
      const text = await ok('move-store', '--cancel');
      assert.match(text, /cancelled: the service uses the old store/);
      assert.equal((await read()).storeId, before.storeId);
      assert.equal((await read()).move, undefined);
      assert.equal((await writer(before.storeId)).phase, 'active');
      assert.equal((await writer(destination)).phase, 'paused');
      assert.equal((await storeOf(destination)).prepare('SELECT event FROM audit ORDER BY seq DESC LIMIT 1').get().event,
        'writer.abandoned');
      await assert.rejects(stat(snapshot), { code: 'ENOENT' });
      await ok('site', 'add', '--tenant', 't', '--site', 'back');
      await ok('move-store');
      assert.notEqual((await read()).storeId, destination);
    });

  pair('a cancel before the old store is retired closes the new store too',
    async ({ run, ok, read, failAt, writer, storeOf, snapshot }) => {
      const before = await read();
      failAt('writer.moved');
      assert.notEqual((await run('move-store')).code, 0);
      const destination = (await read()).move.destination.storeId;
      await ok('move-store', '--cancel');
      assert.equal((await writer(before.storeId)).phase, 'active');
      assert.equal((await storeOf(destination)).prepare('SELECT event FROM audit ORDER BY seq DESC LIMIT 1').get().event,
        'writer.abandoned');
      await assert.rejects(stat(snapshot), { code: 'ENOENT' });
    });

  // Stopped before and after the new store has its writer row.
  for (const event of ['store.restore', 'writer.moved']) {
    pair(`remove after a cancel deletes the new store too, stopped at ${event}`, async ({ run, ok, failAt, stores }) => {
      failAt(event);
      assert.notEqual((await run('move-store')).code, 0);
      await ok('move-store', '--cancel');
      assert.equal((await stores()).length, 2);
      await ok('remove', '--delete-store');
      assert.equal((await stores()).length, 0);
    });
  }

  pair('a cancel whose new store does not record it keeps both stores closed',
    async ({ run, ok, read, failAt, writer }) => {
      const before = await read();
      failAt('writer.open');
      await run('move-store');
      failAt('writer.abandoned');
      const result = await run('move-store', '--cancel');
      assert.equal(result.code, 3, result.text);
      assert.match(result.text, /Both stores stay closed to writes/);
      assert.equal((await writer(before.storeId)).phase, 'paused');
      assert.match((await run('move-store')).text, /being cancelled/);
      await ok('move-store', '--cancel');
      assert.equal((await writer(before.storeId)).phase, 'active');
    });

  if (host !== 'local') {
    // The reads of the proof: a token of the new store on a protected route. An old copy does not know it.
    const proof = (url, init) => String(url).endsWith('/sites/pf-check/operations') &&
      init?.method !== 'POST' && init?.headers?.authorization !== `Bearer ${'A'.repeat(43)}`;
    const old = () => new Response(JSON.stringify({ error: { kind: 'unauthorized' } }),
      { status: 401, headers: { 'x-content-type-options': 'nosniff' } });

    pair('a late reply of an old copy starts the proof of the new store again', async ({ ok, fetchWith }) => {
      let reads = 0;
      fetchWith(real => (url, init) => {
        if (!proof(url, init)) return real(url, init);
        return ++reads === 6 ? Promise.resolve(old()) : real(url, init);
      });
      await ok('move-store');
      assert.equal(reads, 6 + 61);
    });

    // Step 8: after a cancel, an old copy of the service can answer too.
    pair('a late reply of an old copy starts the proof after a cancel again',
      async ({ ok, run, failAt, fetchWith }) => {
        failAt('writer.moved');
        await run('move-store');
        let reads = 0;
        fetchWith(real => (url, init) => {
          if (!proof(url, init)) return real(url, init);
          return ++reads === 6 ? Promise.resolve(old()) : real(url, init);
        });
        await ok('move-store', '--cancel');
        assert.equal(reads, 6 + 61);
      });

    pair('a move is not confirmed while an old copy answers', async ({ run, ok, read, fetchWith }) => {
      let reads = 0;
      fetchWith(real => (url, init) => proof(url, init) && ++reads % 30 === 0
        ? Promise.resolve(old()) : real(url, init));
      const result = await run('move-store');
      assert.equal(result.code, 3, result.text);
      assert.match(result.text, /not confirmed: the running service did not take a token of the new store/);
      assert.equal(reads, 240);
      fetchWith();
      assert.equal((await read()).move.pointed, true);
      assert.match((await run('move-store', '--cancel')).text, /so this move cannot be cancelled/);
      await ok('move-store');
    });

    // A run that stopped between a new store token and its publish leaves this mark.
    pair('a move with a store token that may be valid ends with a line for it and exit 3',
      async ({ run, read, record, fetchWith }) => {
        fetchWith(real => (url, init) => proof(url, init) ? Promise.resolve(old()) : real(url, init));
        assert.equal((await run('move-store')).code, 3);
        fetchWith();
        const held = await read();
        held.store.rotation = { started: '2026-01-01T00:00:00.000Z' };
        await writeFile(record, JSON.stringify(held));
        const result = await run('move-store');
        assert.equal(result.code, 3, result.text);
        assert.match(result.text, /moved: the service uses the new store/);
        assert.match(result.text, /a service store token of this install may still be valid/);
        assert.equal((await read()).move, undefined);
      });
  }

  if (host === 'bunny') {
    pair('a move ends the service token of the old database', async ({ ok, state, read }) => {
      const database = state.databases.get((await read()).steps.database.id);
      const [script] = state.scripts.values();
      const token = script.live.get('PF_MANAGEMENT_DB_TOKEN');
      assert.equal(database.tokens.has(token), true);
      await ok('move-store');
      assert.equal(database.tokens.has(token), false);
    });
  }

  pair('a cancel goes on when the new database is gone and the old store is not retired',
    async ({ run, ok, read, failAt, writer, loseNew, snapshot }) => {
      const before = await read();
      failAt('writer.moved');
      assert.notEqual((await run('move-store')).code, 0);
      await loseNew();
      // A local repeat makes the file again, so it has no dead end here.
      if (host !== 'local') assert.match((await run('move-store')).text, /is not there\. It is not made again/);
      await ok('move-store', '--cancel');
      assert.equal((await writer(before.storeId)).phase, 'active');
      assert.equal((await read()).move, undefined);
      await assert.rejects(stat(snapshot), { code: 'ENOENT' });
      await ok('status');
      await ok('site', 'add', '--tenant', 't', '--site', 'back');
      await ok('move-store');
    });

  if (host !== 'local') {
    // Each of the first reads, one at a time: one of them asks if the new database is there.
    for (const nth of [1, 2, 3]) {
      pair(`one read that does not show the new database does not take it as gone, read ${nth}`,
        async ({ run, read, failAt, fetchWith }) => {
          failAt('writer.moved');
          await run('move-store');
          const { move, steps } = await read();
          let reads = 0;
          fetchWith(real => (url, init) => {
            const one = String(url).endsWith(steps[move.key].id) && (init?.method ?? 'GET') === 'GET';
            return one && ++reads === nth ? Promise.resolve(new Response('{}', { status: 404 })) : real(url, init);
          });
          await run('move-store', '--cancel');
          fetchWith();
          assert.ok(reads > nth, `the database was read ${reads} times`);
          assert.equal((await read()).steps[move.key]?.state ?? 'created', 'created');
        });
    }
  }

  pair('a new database that is gone after the retire leaves the old store closed',
    async ({ run, ok, read, failAt, writer, loseNew }) => {
      const before = await read();
      failAt('writer.open');
      await run('move-store');
      await loseNew();
      const result = await run('move-store', '--cancel');
      assert.equal(result.code, 3, result.text);
      assert.match(result.text, /the new database is gone, and the old store is retired/);
      assert.equal((await writer(before.storeId)).phase, 'paused');
      // The cancel could not go on, so it does not close the way forward. Only local has one.
      assert.equal((await read()).move.cancelling, undefined);
      if (host === 'local') {
        assert.match(result.text, /Run "move-store" again: it makes the new file again/);
        await ok('move-store');
      } else assert.match(result.text, /no command opens it again/);
    });

  // A cancel that started stops "move-store". So on local the cancel itself makes the lost file again.
  if (host === 'local') for (const stops of [['writer.abandoned'], ['writer.reclaimed'], ['writer.reclaimed', 'store.restore']]) {
    pair(`a cancel that stopped at ${stops[0]} and then lost the new file ends${stops[1] ? `, stopped again at ${stops[1]}` : ''}`,
      async ({ run, ok, read, failAt, pending, writer, loseNew, snapshot }) => {
        const before = await read();
        failAt('writer.open');
        await run('move-store');
        failAt(stops[0]);
        assert.equal((await run('move-store', '--cancel')).code, 3);
        assert.equal((await read()).move.cancelling, true);
        await loseNew();
        if (stops[1]) {
          failAt(stops[1]);
          assert.equal((await run('move-store', '--cancel')).code, 3);
          assert.equal(pending(), null, 'the fault was reached');
        }
        assert.match(await ok('move-store', '--cancel'), /cancelled: the service uses the old store/);
        assert.equal((await read()).move, undefined);
        assert.equal((await writer(before.storeId)).phase, 'active');
        await assert.rejects(stat(snapshot), { code: 'ENOENT' });
      });
  }

  pair('a lost snapshot file after the retire is named, and so is the dead end',
    async ({ run, failAt, snapshot }) => {
      failAt('writer.open');
      await run('move-store');
      await unlink(snapshot);
      const forward = await run('move-store');
      assert.match(forward.text, /is gone\. The old store is retired.*cannot end and cannot be cancelled/);
      const cancel = await run('move-store', '--cancel');
      assert.equal(cancel.code, 3, cancel.text);
      assert.match(cancel.text, /not confirmed: the old store was not opened again: .*is gone/);
      assert.match(cancel.text, /cannot end and cannot be cancelled/);
      assert.doesNotMatch(cancel.text, /Both stores/);
    });

  pair('the command says what to keep before it retires the old store', async ({ run, failAt, snapshot }) => {
    failAt('writer.moved');
    const stopped = await run('move-store');
    assert.ok(stopped.text.includes(`Keep ${snapshot} and the new database until this move ends.`), stopped.text);
  });

  pair('a lost snapshot file before the retire asks for a cancel', async ({ run, ok, failAt, snapshot }) => {
    failAt('writer.moved');
    await run('move-store');
    await unlink(snapshot);
    assert.match((await run('move-store')).text, /is gone\. Nothing was staged\. Run "move-store --cancel"/);
    await ok('move-store', '--cancel');
  });

  pair('a cancel does not say that a new store that is open is closed',
    async ({ run, read, failAt, writer, directory }) => {
      // The record cannot be written after the new store opens, so the record does not name it.
      failAt('writer.open', true, () => chmodSync(directory, 0o500));
      try { await run('move-store'); } finally { chmodSync(directory, 0o700); }
      // The run could not remove its lock file either.
      await rm(join(directory, 'record.json.lock'), { force: true });
      const { move } = await read();
      assert.equal(move.pointed, undefined);
      assert.equal((await writer(move.destination.storeId)).phase, 'active');
      failAt('writer.abandoned');
      const result = await run('move-store', '--cancel');
      assert.equal(result.code, 3, result.text);
      assert.match(result.text, /The new store is open/);
      assert.match((await run('move-store')).text, /This move is being cancelled/);
      assert.doesNotMatch(result.text, /Both stores/);
    });

  pair('a link at the snapshot name is not written through', async ({ run, failAt, snapshot, directory }) => {
    failAt('writer.paused');
    await run('move-store');
    const other = join(directory, 'other');
    await writeFile(other, 'kept');
    await symlink(other, snapshot);
    assert.match((await run('move-store')).text, /was not made new/);
    assert.equal(await readFile(other, 'utf8'), 'kept');
  });

  pair('a part of a snapshot file from a run that stopped does not block the move',
    async ({ run, ok, failAt, snapshot }) => {
      failAt('writer.paused');
      await run('move-store');
      await writeFile(`${snapshot}.part`, '{"cut', { mode: 0o600 });
      await ok('move-store');
      await assert.rejects(stat(`${snapshot}.part`), { code: 'ENOENT' });
    });

  pair('a cancel waits out the loss window before it reads the old store', async ({ run, ok, failAt, waitFor }) => {
    failAt('writer.paused');
    await run('move-store');
    waitFor(137);
    const real = globalThis.setTimeout;
    let waits = 0;
    globalThis.setTimeout = (done, ms, ...rest) => { if (ms === 137) waits++; return real(done, ms, ...rest); };
    try { await ok('move-store', '--cancel'); }
    finally { globalThis.setTimeout = real; }
    assert.ok(waits > 0, 'the cancel did not wait');
  });

  pair('a snapshot file that is not the one of the move is not staged', async ({ run, ok, read, failAt, snapshot, storeOf }) => {
    failAt('store.restore');
    await run('move-store');
    assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
    assert.match((await read()).move.digest, /^[a-f0-9]{64}$/);
    const real = await readFile(snapshot, 'utf8');
    // A file that others can read, or one of another user, is not used.
    await chmod(snapshot, 0o644);
    assert.match((await run('move-store')).text, /is not the one of this move/);
    await chmod(snapshot, 0o600);
    const uid = process.getuid;
    // Only the check of the snapshot file gets another user.
    process.getuid = () => uid.call(process) + Number(new Error().stack.includes('fileSnapshot'));
    try { assert.match((await run('move-store')).text, /is not the one of this move/); }
    finally { process.getuid = uid; }
    const destination = (await read()).move.destination.storeId;
    // The snapshot of another install: valid in itself, with another digest.
    let other;
    await fixture(host, async w => { w.failAt('store.restore'); await w.run('move-store'); other = await readFile(w.snapshot, 'utf8'); });
    await writeFile(snapshot, other);
    const refused = await run('move-store');
    assert.match(refused.text, /is not the one of this move/);
    assert.equal(await storeOf(destination), undefined);
    // A link to the real content is not used too.
    await writeFile(snapshot + '.real', real, { mode: 0o600 });
    await unlink(snapshot);
    await symlink(snapshot + '.real', snapshot);
    assert.match((await run('move-store')).text, /is not the one of this move/);
    await ok('move-store', '--cancel');
    await assert.rejects(stat(snapshot), { code: 'ENOENT' });
    assert.equal(await readFile(snapshot + '.real', 'utf8'), real);
  });

  pair('a file that is there before the snapshot is written is not used', async ({ run, snapshot }) => {
    await writeFile(snapshot + '.other', 'kept');
    await symlink(snapshot + '.other', snapshot);
    // A file left by no move is removed at the next run, and not the file that a link names.
    const result = await run('move-store');
    assert.equal(result.code, 0, result.text);
    assert.equal(await readFile(snapshot + '.other', 'utf8'), 'kept');
  });

  pair('after a move a passkey is turned on with the time that the command prints', async ({ ok, run, storeOf, read }) => {
    // An id that starts with two dashes (#4088).
    const id = '--' + 'A'.repeat(41);
    const before = (await read()).storeId;
    (await storeOf(before)).prepare(`INSERT INTO passkeys (tenant, site, principal, credential_id, public_key,
      sign_count, backup_eligible, backup_state, enabled, created) VALUES ('t', 's', 'p', ?, 'a2V5', 0, 0, 0, 1, 1000)`)
      .run(id);
    await ok('move-store');
    const one = ['passkey', 'enable', '--tenant', 't', '--site', 's', '--credential', id];
    const asked = await run(...one);
    assert.equal(asked.code, 2, asked.text);
    assert.match(asked.text, /--created 1970-01-01T00:00:01\.000Z/);
    assert.match(await ok(...one, '--created', '1970-01-01T00:00:01.000Z'), new RegExp('^passkey enabled: ' + id + '$', 'm'));
  });

  pair('remove deletes each database of the moves only with --delete-store', async ({ ok, run, stores }) => {
    await ok('move-store');
    await ok('move-store');
    assert.equal((await stores()).length, 3);
    if (host !== 'local') assert.match(await ok('remove'), /kept: the store database pfm2-/);
    if (host !== 'local') await ok('install');
    const gone = await run('remove', '--delete-store');
    assert.equal(gone.code, 0, gone.text);
    assert.equal((await stores()).length, 0);
  });
}

for (const host of ['cloudflare', 'bunny']) {
  const pair = (name, body) => test(`simulated ${host}: ${name}`, () => fixture(host, body));

  pair('a service that still names the old store is found', async ({ run, ok, read, fetchWith }) => {
    const before = await read();
    // The upload or the publish says yes and does nothing.
    const call = host === 'bunny' ? /\/publish(\/|$)/ : /\/workers\/scripts\/[^/]+$/;
    fetchWith(real => (url, init = {}) => ['PUT', 'POST'].includes(init.method) && call.test(new URL(url).pathname)
      ? Promise.resolve(new Response(host === 'bunny' ? null : '{}', { status: host === 'bunny' ? 204 : 200 })) : real(url, init));
    const result = await run('move-store');
    assert.equal(result.code, 3, result.text);
    assert.match(result.text, /not confirmed: /);
    assert.doesNotMatch(result.text, /^moved:/m);
    assert.notEqual((await read()).move, undefined);
    assert.notEqual((await read()).storeId, before.storeId);
    assert.match((await run('move-store', '--cancel')).text, /cannot be cancelled/);
    fetchWith(null);
    await ok('move-store');
  });

  // #4802: "install" sets the route, and that call was lost.
  const isRoute = (url, init) => init?.method === 'POST' && (host === 'bunny' ? /\/setForceSSL$/ : /\/scripts\/[^/]+\/subdomain$/).test(new URL(url).pathname);
  const loseRoute = state => {
    for (const { Hostnames = [] } of state.pullzones.values()) for (const item of Hostnames) item.ForceSSL = false;
    for (const script of state.scripts.values()) script.subdomain = { enabled: false, previews_enabled: false };
  };
  // The upload or the publish says yes and does nothing.
  const noUpload = real => (url, init) => ['PUT', 'POST'].includes(init?.method) && (host === 'bunny' ? /\/publish(\/|$)/ : /\/workers\/scripts\/[^/]+$/).test(new URL(url).pathname)
    ? Promise.resolve(new Response(host === 'bunny' ? null : '{}', { status: host === 'bunny' ? 204 : 200 })) : real(url, init);

  pair('move-store with a wrong route changes nothing and names install, and the printed commands end', async ({ run, ok, read, record, writer, fetchWith }) => {
    await ok('remove');
    fetchWith(real => (url, init) => isRoute(url, init) ? Promise.reject(new Error('connection reset')) : real(url, init));
    assert.notEqual((await run('install')).code, 0);
    fetchWith(null);
    const bytes = await readFile(record, 'utf8'), { storeId } = await read(), before = await writer(storeId);
    const said = await run('move-store');
    assert.equal(said.code, 2, said.text);
    assert.match(said.text, /The service is not complete: (.*the workers\.dev route is wrong|the pull zone rule .*)\. Run "install" first\. Nothing was changed\./);
    assert.deepEqual([await readFile(record, 'utf8'), await writer(storeId)], [bytes, before]);
    await ok('install');
    await ok('move-store');
    await ok('status');
  });

  for (const [stop, verb] of [['store.restore', []], ['writer.open', []], ['pointed', []], ['store.restore', ['--cancel']], ['writer.open', ['--cancel']]]) {
    pair(`an open move sets a wrong route itself: ${['move-store', ...verb].join(' ')}, stopped at ${stop}`, async ({ state, run, ok, read, failAt, fetchWith }) => {
      if (stop === 'pointed') fetchWith(noUpload);
      else failAt(stop);
      assert.notEqual((await run('move-store')).code, 0);
      fetchWith(null);
      assert.equal(Boolean((await read()).move.pointed), stop === 'pointed');
      loseRoute(state);
      // "install" is refused while the move is open, so no line names it.
      const open = await run('status');
      assert.match(open.text, /not confirmed: (the workers\.dev route is wrong|the host name is absent or does not force TLS)$/m);
      assert.doesNotMatch(open.text, /"install"/);
      await ok('move-store', ...verb);
      await ok('status');
    });
  }

  // #4804: a move that stopped before it paused the old store. An older upload then lands and replaces the service.
  const oldUpload = async ({ state, run, ok, read, failAt }) => {
    const older = structuredClone([...state.scripts]);
    failAt('store.restore');
    await run('move-store');
    await ok('move-store', '--cancel');
    failAt('writer.paused');
    await run('move-store');
    const { move, generation } = await read();
    assert.deepEqual([Boolean(move.digest), generation === move.source.generation], [false, true]);
    state.scripts.clear();
    for (const [key, script] of older) state.scripts.set(key, script);
  };

  pair('a cancel before the pause publishes the service again when an older upload replaced it', async w => {
    await oldUpload(w);
    assert.match(await w.ok('move-store', '--cancel'), /^cancelled: the service uses the old store\.$/m);
    await w.ok('status');
  });

  pair('a cancel does not say that the service uses the old store when no read shows it', async w => {
    await oldUpload(w);
    w.fetchWith(noUpload);
    for (let run = 1; run <= 2; run++) {
      const said = await w.run('move-store', '--cancel');
      assert.equal(said.code, 3, said.text);
      assert.doesNotMatch(said.text, /the service uses the old store|"install"/);
      assert.match(said.text, /not confirmed: .*\n(.*\n)*The cancel is not finished\. Run "move-store --cancel" again\./);
    }
    w.fetchWith(null);
    await w.ok('move-store', '--cancel');
    await w.ok('status');
  });

  pair('a cancel before the pause publishes nothing when the service is right', async ({ state, run, ok, failAt }) => {
    failAt('writer.paused');
    await run('move-store');
    const before = structuredClone([...state.scripts]);
    await ok('move-store', '--cancel');
    assert.deepEqual([...state.scripts], before);
  });

  // The generation is equal, so only a read of the service can say that it is not the one of the record.
  // On Bunny, the variables name the store, and the address is a secret that no command sends before the record names the new store.
  const SERVICE_IS = {
    'has the new store': ({ steps, move }) => ({ ...host === 'cloudflare' && { DB: steps.database2.id }, PF_MANAGEMENT_STORE_ID: move.destination.storeId }),
    'takes writes': () => ({ PF_MANAGEMENT_WRITES: 'test-change' }),
    'has another generation': ({ generation }) => ({ PF_MANAGEMENT_GENERATION: String(generation + 1) }),
  };
  const maps = script => [script.variables, script.liveVariables, script.secrets, script.live];
  const valuesOf = state => {
    const [script] = state.scripts.values();
    return host === 'cloudflare' ? Object.fromEntries(script.bindings.map(item => [item.name, item.text ?? item.id])) : Object.fromEntries(maps(script).flatMap(map => [...map]));
  };
  for (const [what, change] of Object.entries(SERVICE_IS)) {
    pair(`a cancel before the pause publishes the service again when it ${what}`, async ({ state, run, ok, read, failAt }) => {
      failAt('writer.paused');
      await run('move-store');
      const record = await read(), right = valuesOf(state), [script] = state.scripts.values();
      assert.equal(record.generation, record.move.source.generation);
      for (const [name, value] of Object.entries(change(record))) {
        assert.notEqual(right[name], value, name);
        if (host === 'cloudflare') {
          const binding = script.bindings.find(item => item.name === name);
          if (binding) binding['id' in binding ? 'id' : 'text'] = value;
          else script.bindings.push({ type: 'plain_text', name, text: value });
        } else for (const map of maps(script)) if (map.has(name)) map.set(name, value);
        assert.equal(valuesOf(state)[name], value, name);
      }
      await ok('move-store', '--cancel');
      const now = valuesOf(state);
      // On Bunny, each publish has a new store token.
      delete now.PF_MANAGEMENT_DB_TOKEN;
      delete right.PF_MANAGEMENT_DB_TOKEN;
      assert.deepEqual([now, (await read()).generation], [right, record.generation]);
      await ok('status');
    });
  }

  // The service answers, and only the settings are wrong.
  pair('a cancel before the pause sets a wrong setting again', async ({ state, run, ok, failAt }) => {
    failAt('writer.paused');
    await run('move-store');
    for (const { Hostnames = [] } of state.pullzones.values()) for (const item of Hostnames) item.ForceSSL = false;
    for (const script of state.scripts.values()) if (host === 'cloudflare') script.subdomain.previews_enabled = true;
    assert.equal((await run('status')).code, 3);
    await ok('move-store', '--cancel');
    await ok('status');
  });

  // A move that stopped before the pause, at the create of the new store (the provider refused it), after the pause, or
  // after the record named the new store.
  const OPEN = {
    planned: async w => { w.failAt('writer.paused'); await w.run('move-store'); },
    'a refused create': async w => {
      w.state.refuseWrite.add(host === 'bunny' ? 'POST /database/v2/databases' : 'POST /d1/database');
      await w.run('move-store');
      w.state.refuseWrite.clear();
    },
    paused: async w => { w.failAt('store.restore'); await w.run('move-store'); },
    pointed: async w => { w.fetchWith(noUpload); await w.run('move-store'); w.fetchWith(null); },
  };
  const opened = async (w, at) => {
    await OPEN[at](w);
    const { move } = await w.read();
    assert.deepEqual([Boolean(move.pointed), Boolean(move.digest)], [at === 'pointed', ['paused', 'pointed'].includes(at)]);
    return at === 'pointed' ? ['move-store'] : ['move-store', '--cancel'];
  };
  // One lost call that changes something at the provider: "before" loses the request, and "after" only the reply. A lost
  // read is sent again, so it is no stop.
  const cutAt = (n, when, seen) => real => {
    let count = 0;
    return async (url, init) => {
      if (!/^api\./.test(new URL(url).hostname) || (init?.method ?? 'GET') === 'GET' || ++count !== n) return real(url, init);
      seen.call = `${init.method} ${new URL(url).pathname}`;
      if (when === 'after') await real(url, init);
      throw new TypeError('connection reset');
    };
  };
  // Only commands that "status" names, until it is 0.
  const walk = async (w, verb) => {
    let text = '';
    for (let step = 1; step <= 6; step++) {
      const said = await w.run('status');
      if (said.code === 0) return text;
      const next = (await w.read()).move ? verb : ['upgrade', '--rotate-store-credential'];
      assert.ok(said.text.includes(next.join(' ')), said.text);
      text += (await w.run(...next)).text;
    }
    return assert.fail((await w.run('status')).text);
  };

  if (host === 'bunny') {
    const scriptOf = state => [...state.scripts.values()][0];
    // The tokens of a store that have no end date and that the provider still takes.
    const lasting = ({ state }, id) => state.generated.filter(item => !item.expires_at && state.databases.get(id).tokens.has(item.token)).map(item => item.token);
    const kill = (w, id) => { for (const token of lasting(w, id)) w.state.databases.get(id).tokens.delete(token); };
    // The service holds the address and a good token of the other store of the move (#4839). An old call that lands late does it.
    const pointAway = async w => {
      const { steps } = await w.read(), other = [...w.state.databases.keys()].find(key => key !== steps.database.id);
      const made = await w.cloud.fetchImpl(`https://api.bunny.net/database/v2/databases/${other}/auth/generate`, { method: 'PUT', body: '{"authorization":"full-access"}' });
      const { token } = await made.json();
      for (const map of [scriptOf(w.state).secrets, scriptOf(w.state).live]) {
        map.set('PF_MANAGEMENT_DB_URL', `libsql://${other.replace('_', '-').toUpperCase()}-Fake.lite.bunnydb.net/`);
        map.set('PF_MANAGEMENT_DB_TOKEN', token);
      }
    };
    const DEAD = [['planned', 'a dead token'], ['a refused create', 'a dead token'], ['paused', 'a dead token'], ['pointed', 'a dead token'],
      ['planned', 'the address of the other store'], ['paused', 'the address of the other store'], ['pointed', 'the address of the other store']];
    const dead = async (w, at, what) => {
      const verb = await opened(w, at);
      if (what === 'a dead token') kill(w, (await w.read()).steps.database.id);
      else await pointAway(w);
      assert.ok((await w.read()).store.credential);
      return verb;
    };
    for (const [at, what] of DEAD) for (const writes of ['off', 'on']) {
      pair(`a move gives a service that cannot read its store a new token: ${at}, ${what}, writes ${writes}`, async w => {
        await w.ok('install', '--writes', writes);
        const verb = await dead(w, at, what), { steps, storeId } = await w.read();
        const text = await w.ok(...verb);
        assert.match(text, /^The service did not read its store with its token\. All service tokens of that store end now, and the service gets a new one\.$/m);
        assert.doesNotMatch(text, /not confirmed/);
        await w.ok('status');
        const now = await w.read(), [token, ...more] = lasting(w, now.steps.database.id);
        assert.deepEqual([now.steps.database.id, now.storeId, now.writes === true, now.store.rotation, more], [steps.database.id, storeId, writes === 'on', undefined, []]);
        assert.equal(scriptOf(w.state).live.get('PF_MANAGEMENT_DB_TOKEN'), token);
      });
    }

    for (const [at, what] of [['planned', 'a dead token'], ['paused', 'the address of the other store'], ['pointed', 'the address of the other store']]) {
      test(`simulated bunny: a new token of a cancel is safe at each stop: ${at}, ${what}`, async () => {
        let stops = 0;
        for (const when of ['before', 'after']) for (let n = 1, on = true; on; n++) await fixture(host, async w => {
          const verb = await dead(w, at, what), seen = {};
          w.fetchWith(cutAt(n, when, seen));
          const said = await w.run(...verb);
          w.fetchWith(null);
          on = Boolean(seen.call);
          if (!on) return;
          stops++;
          // The record knows of each token: one as its credential, and more than that one only with the marker.
          const { steps, store } = await w.read();
          if (lasting(w, steps.database.id).length > (store.credential ? 1 : 0)) assert.ok(store.rotation, `${n} ${seen.call}: ${said.text}`);
          await walk(w, verb);
          const end = await w.read();
          assert.deepEqual([end.steps.database.id, lasting(w, end.steps.database.id).length], [steps.database.id, 1], `${n} ${seen.call}`);
        });
        assert.ok(stops > 30, String(stops));
      });
    }

    pair('a cancel makes no new token while a setting stays wrong', async w => {
      const verb = await dead(w, 'paused', 'a dead token');
      loseRoute(w.state);
      // The route call says yes and does nothing.
      w.fetchWith(real => (url, init) => isRoute(url, init) ? Promise.resolve(new Response(null, { status: 204 })) : real(url, init));
      const said = await w.run(...verb);
      w.fetchWith(null);
      assert.equal(said.code, 3, said.text);
      assert.match(said.text, /not confirmed: the host name is absent or does not force TLS/);
      assert.doesNotMatch(said.text, /gets a new one/);
      await walk(w, verb);
    });

    pair('a cancel sends no revoke and no new token when no test token is made', async w => {
      const verb = await dead(w, 'paused', 'a dead token'), { id } = (await w.read()).steps.database;
      const secrets = new Map(scriptOf(w.state).secrets);
      let published = false;
      w.fetchWith(real => async (url, init) => {
        const path = new URL(url).pathname;
        published ||= path.endsWith('/publish');
        if (published && path.endsWith(`/${id}/auth/generate`)) return new Response('{}', { status: 403 });
        assert.ok(!path.endsWith(`/${id}/auth/revoke`));
        return real(url, init);
      });
      const said = await w.run(...verb);
      w.fetchWith(null);
      assert.equal(said.code, 3, said.text);
      assert.match(said.text, /not confirmed: the revoke was not sent, because no test token was made/);
      assert.match(said.text, /not confirmed: the running service did not take a token of the old store/);
      assert.deepEqual(scriptOf(w.state).secrets, secrets);
      await walk(w, verb);
    });
  }

  // The owner turned the switch off at the provider, and the record says on.
  const ON = 'test-change', SWITCH = 'PF_MANAGEMENT_WRITES';
  const turnOffLive = state => {
    const [script] = state.scripts.values();
    if (host === 'cloudflare') script.bindings = script.bindings.filter(item => item.name !== SWITCH);
    else for (const map of [script.variables, script.liveVariables]) map.set(SWITCH, 'off');
  };
  const SWITCHED = {
    'by the owner': turnOffLive,
    // An older upload has no switch at all. On Cloudflare that is the state above.
    // On Bunny, the running service sees the variable only after a publish.
    ...host === 'bunny' && {
      'by an older upload': state => { for (const map of maps([...state.scripts.values()][0])) map.delete(SWITCH); },
      'with no publish': state => { [...state.scripts.values()][0].variables.set(SWITCH, 'off'); },
    },
  };
  const KEPT_OFF = /^The write switch of the service is off, and the record said on\. It stays off, and the record says off now\. When the move has ended, run "install --writes on" to turn it on\.$/gm;
  const isOn = state => {
    const [script] = state.scripts.values();
    return host === 'cloudflare' ? valuesOf(state)[SWITCH] === ON : [script.variables, script.liveVariables].some(map => map.get(SWITCH) === ON);
  };
  for (const at of Object.keys(OPEN)) for (const [how, turn] of Object.entries(SWITCHED)) {
    pair(`a move does not turn on writes that were turned off ${how}: ${at}`, async w => {
      await w.ok('install', '--writes', 'on');
      const verb = await opened(w, at);
      turn(w.state);
      assert.equal((await w.read()).writes, true);
      const sent = [];
      w.fetchWith(real => async (url, init) => { const reply = await real(url, init); sent.push(isOn(w.state)); return reply; });
      const text = await w.ok(...verb);
      w.fetchWith(null);
      assert.equal(text.match(KEPT_OFF)?.length, 1, text);
      if (how !== 'with no publish') assert.equal(sent.includes(true), false);
      assert.deepEqual([isOn(w.state), (await w.read()).writes], [false, false]);
      assert.match(await w.ok('status'), /running service: write switch off/);
      await w.ok('install', '--writes', 'on');
      assert.match(await w.ok('status'), /running service: write switch on/);
    });
  }

  // The first cancel sent the switch, and its publish was lost. Only the running service shows that.
  if (host === 'bunny') pair('a cancel before the pause publishes a switch that the running service does not have', async w => {
    await w.ok('install', '--writes', 'on');
    const verb = await opened(w, 'planned');
    SWITCHED['with no publish'](w.state);
    w.fetchWith(real => (url, init) => new URL(url).pathname.endsWith('/publish') ? Promise.reject(new TypeError('connection reset')) : real(url, init));
    assert.notEqual((await w.run(...verb)).code, 0);
    w.fetchWith(null);
    const [script] = w.state.scripts.values();
    assert.deepEqual([(await w.read()).writes, script.variables.get(SWITCH), script.liveVariables.get(SWITCH)], [false, 'off', ON]);
    await w.ok(...verb);
    assert.equal(isOn(w.state), false);
    await w.ok('status');
  });

  for (const at of ['planned', 'paused', 'pointed']) for (const live of ['off', 'on']) {
    test(`simulated ${host}: the switch of a move is safe at each stop: ${at}, switch ${live}`, async () => {
      let stops = 0;
      for (const when of ['before', 'after']) for (let n = 1, on = true; on; n++) await fixture(host, async w => {
        await w.ok('install', '--writes', 'on');
        const verb = await opened(w, at), seen = {};
        if (live === 'off') turnOffLive(w.state);
        w.fetchWith(cutAt(n, when, seen));
        const said = await w.run(...verb);
        w.fetchWith(null);
        on = Boolean(seen.call);
        if (!on) return;
        stops++;
        const text = `${said.text}\n${await walk(w, verb)}`, { writes } = await w.read();
        assert.equal(isOn(w.state), writes, `${n} ${seen.call}`);
        // Writes are never off without the line that says so.
        if (live === 'off') assert.equal(writes, false, `${n} ${seen.call}`);
        if (!writes) assert.equal(text.match(KEPT_OFF)?.length, 1, `${n} ${seen.call} ${text}`);
      });
      assert.ok(stops >= (at === 'planned' ? 0 : 4), String(stops));
    });
  }

  // On Bunny, the same read also shows the script to the checks before it. So each read can be the first one that fails.
  for (const [at, lost] of [['planned', 'no reply'], ['paused', 'no reply'], ['pointed', 'no reply'], ...host === 'bunny' ? [['paused', 'no script']] : []]) pair(`a move publishes nothing after a failed read of the switch: ${at}, ${lost}`, async w => {
    await w.ok('install', '--writes', 'on');
    const verb = await opened(w, at), before = structuredClone([...w.state.scripts]);
    turnOffLive(w.state);
    const off = structuredClone([...w.state.scripts]);
    assert.notDeepEqual(off, before);
    let unread = 0;
    for (let first = 1; first <= 40 && !unread; first++) {
      let count = 0;
      w.fetchWith(real => (url, init) => (host === 'bunny' ? /\/compute\/script\/\d+$/ : /\/settings$/).test(new URL(url).pathname) &&
        (init?.method ?? 'GET') === 'GET' && ++count >= first ? lost === 'no reply' ? Promise.reject(new TypeError('connection reset')) : Promise.resolve(new Response('{}', { status: 404 })) : real(url, init));
      const said = await w.run(...verb);
      w.fetchWith(null);
      assert.notEqual(said.code, 0);
      if (!/write switch/.test(said.text)) continue;
      unread++;
      assert.equal(said.code, 3);
      assert.ok(said.text.includes(`not confirmed: the write switch of the service was not read, so nothing was published. Run "${verb.join(' ')}" again.`), said.text);
    }
    assert.equal(unread, 1);
    assert.deepEqual([[...w.state.scripts], (await w.read()).writes], [off, true]);
    assert.equal((await w.ok(...verb)).match(KEPT_OFF)?.length, 1);
    await w.ok('status');
  });

  if (host === 'cloudflare') for (const verb of [[], ['--cancel']]) for (const part of ['another Worker', 'a deleted step']) {
    pair(`an open move does not take a custom domain: ${['move-store', ...verb].join(' ')}, ${part}`, async ({ state, run, ok, read, record, writer, failAt }) => {
      await ok('install', '--origin', 'https://confirm.example.com', '--change-host-name-ending-passkeys');
      failAt('store.restore');
      assert.notEqual((await run('move-store')).code, 0);
      const [[, domain]] = [...state.domains];
      if (part === 'another Worker') domain.service = 'other-worker';
      else {
        state.domains.clear();
        const now = await read();
        now.steps.domain.state = 'deleted';
        await writeFile(record, JSON.stringify(now));
      }
      const all = async () => [await readFile(record, 'utf8'), structuredClone([...state.scripts]), structuredClone([...state.domains]), await writer((await read()).storeId)];
      const before = await all();
      state.calls.length = 0;
      const said = await run('move-store', ...verb);
      assert.equal(said.code, 2, said.text);
      assert.match(said.text, part === 'another Worker' ? /The recorded domain has another name\. Nothing was changed\./ : /its service is not complete/);
      assert.deepEqual(await all(), before);
      assert.deepEqual(state.calls.filter(call => !/^GET |^POST .*\/(query|raw)$|^service /.test(call)), []);
    });
  }
}

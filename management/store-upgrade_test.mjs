// "manage upgrade" of an older store, "manage restore" and "manage copies" (#4692), and an open move of an older
// package (#4696), on each host. The providers are simulated. Plain node:test, so the mutation runner can run it.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fakeCloud, freshOf } from './fixtures/fake-providers.mjs';
import { serviceStore } from './hosts/store.mjs';
import { runManage } from './install/command.mjs';
import { startCommand } from './install/local.mjs';
import { makeCopy, tableDigests } from './install/store-copy.mjs';
import { againCommand, parentsFirst } from './install/store-restore.mjs';
import { OLD_DIGESTS, upgradeStore } from './install/store-upgrade.mjs';
import { SCHEMA_VERSION, schemaDigest, storeHead, storeObjects } from './schema.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore, newClaimId } from './store.mjs';

const oldSchema = version => readFileSync(new URL(`./fixtures/schema-v${version}.sql`, import.meta.url), 'utf8');
const environments = { cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture-account-key', CLOUDFLARE_ACCOUNT_ID: 'fixture-account' },
  bunny: { BUNNYNET_API_KEY: 'fixture-account-key' }, local: {} };
const HOSTS = ['cloudflare', 'bunny', 'local'], HOSTED = ['cloudflare', 'bunny'];
const CONFIRM = ['--confirm-store-version', String(SCHEMA_VERSION)];
const TOKEN = 'a'.repeat(64);

async function freePort() {
  const server = createServer();
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise(done => server.close(done));
  return port;
}
async function whileOpen(port, body) {
  const server = createServer(socket => socket.end());
  await new Promise(done => server.listen(port, '127.0.0.1', done));
  try { await body(); } finally { await new Promise(done => server.close(done)); }
}

// Take the insert trigger out, add the grants, and put it back, as an older package could have stored them.
const grants = (version, ...words) => {
  const trigger = /CREATE TRIGGER IF NOT EXISTS grants_action_insert[^]*?END;/.exec(oldSchema(version))[0];
  return `DROP TRIGGER grants_action_insert; ${words.map(word => `INSERT INTO grants VALUES ('t', 'p', 's', '${word}');`).join('')} ${trigger}`;
};

// The name of a copy has the second in it, and a copy is never replaced.
const nextSecond = () => new Promise(done => setTimeout(done, 1100));

// A complete install of this package, whose store is then replaced by one of an older version.
async function fixture(host, version, body, { seed = '', writer } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pf-way-'))), path = join(directory, 'record.json');
  const cloud = fakeCloud(), hooks = {}, port = await freePort();
  const fetchImpl = async (url, init) => {
    await hooks.before?.(String(url), init);
    const reply = await hooks.answer?.(String(url), init) ?? await cloud.fetchImpl(url, init);
    await hooks.after?.(String(url), init);
    return reply;
  };
  const run = async (verb, ...args) => {
    let text = '';
    try {
      const code = await runManage([...verb.split(' '), '--provider', host, '--record', path, ...args], environments[host],
        { out: line => { text += line + '\n'; } },
        { store: cloud.storeWith({ cloudflare: true, bunny: true }, fetchImpl), fetchImpl, freshImpl: freshOf(fetchImpl),
          sleep: async ms => { await hooks.sleep?.(ms); } });
      return { code, text };
    } catch (error) { return { code: error.exitCode ?? 1, text: text + error.message }; }
  };
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  const edit = change => { const record = read(); change(record); writeFileSync(path, JSON.stringify(record), { mode: 0o600 }); };
  const key = () => read().steps.database.id;
  const bytes = () => host === 'local' ? readFileSync(read().storePath) : cloud.state.databases.get(key()).db.serialize();
  // The live store, open for the time of one call.
  const live = async use => {
    if (host !== 'local') return use(cloud.state.databases.get(key()).db);
    const db = new DatabaseSync(read().storePath);
    try { return await use(db); } finally { db.close(); }
  };
  const put = async (from, text = '', { storeId, generation } = read()) => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(oldSchema(from));
      const store = managementStore(sqliteDriver(db), { storeId, generation });
      if (from > 1) assert.ok(await store.writers.initialize({ claimId: newClaimId(), actor: 'test' }));
      db.exec(`INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p');
        INSERT INTO sites (tenant, id) VALUES ('t', 's');
        INSERT INTO tokens (digest, tenant, principal, expires_at) VALUES ('${TOKEN}', 't', 'p', 9999999999999); ${text}`);
      if (host === 'local') writeFileSync(read().storePath, db.serialize());
      else cloud.state.databases.get(key()).db.deserialize(db.serialize());
    } finally { db.close(); }
  };
  const store = db => managementStore(sqliteDriver(db), read());
  const copies = () => existsSync(join(directory, 'copies')) ? readdirSync(join(directory, 'copies')) : [];
  const versionNow = () => live(db => db.prepare('SELECT version FROM schema_version').all().map(row => row.version).join());
  try {
    assert.equal((await run('install', ...host === 'local' ? ['--port', String(port), '--store', join(directory, 'm.db')] : [])).code, 0);
    if (version) await put(version, seed, writer ?? read());
    cloud.state.calls.length = 0;
    await body({ state: cloud.state, run, read, edit, live, put, store, bytes, copies, hooks, directory, path, port, versionNow });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
const sent = state => state.calls.filter(call => !/^(GET|service) |\/query$|\/v2\/pipeline$|\/auth\/generate$/.test(call));
const unchanged = async ({ bytes, read }, act) => {
  const [store, record] = [bytes(), read()];
  const result = await act();
  assert.deepEqual(bytes(), store, 'the store was changed');
  assert.deepEqual({ ...read(), keyMark: 0 }, { ...record, keyMark: 0 }, 'the record was changed');
  return result;
};
const digestsOf = db => tableDigests(sqliteDriver(db));

test('the digests of the older versions are those of the old schema files', async () => {
  for (const version of [2, 3]) {
    const db = new DatabaseSync(':memory:');
    try { db.exec(oldSchema(version)); assert.equal(await schemaDigest(sqliteDriver(db)), OLD_DIGESTS[version]); }
    finally { db.close(); }
  }
});

for (const host of HOSTS) {
  test(`${host}: without the right --confirm-store-version, upgrade prints the notice and changes nothing`, () =>
    fixture(host, 3, async at => {
      for (const args of [[], ['--confirm-store-version', '3'], ['--confirm-store-version', '5']]) {
        const done = await unchanged(at, () => at.run('upgrade', ...args));
        assert.equal(done.code, 2, done.text);
        assert.match(done.text, /from version 3 to version 4\. This cannot be undone by an older package/);
        assert.match(done.text, /A token that comes back can read at once, also with writes off/);
        assert.match(done.text, /^ {2}p sites\.write on t\/s$/m);
        assert.match(done.text, /Nothing was changed/);
        assert.deepEqual(at.copies(), []);
        assert.deepEqual(sent(at.state), []);
      }
    }, { seed: "INSERT INTO grants VALUES ('t', 'p', 's', 'sites.write');" }));

  for (const version of [2, 3]) {
    test(`${host}: upgrade makes the private copy, then moves a version ${version} store`, () =>
      fixture(host, version, async at => {
        const before = await at.live(digestsOf);
        const done = await at.run('upgrade', ...CONFIRM);
        assert.equal(done.code, 0, done.text);
        assert.equal(await at.versionNow(), '4');
        const [entry] = at.read().copies;
        const db = new DatabaseSync(entry.path);
        try { assert.deepEqual(await digestsOf(db), before); } finally { db.close(); }
        assert.match(done.text, new RegExp(`sha256: ${entry.sha256}`));
        assert.equal(Boolean(entry.bookmark), host === 'cloudflare');
        assert.doesNotMatch(done.text, new RegExp(TOKEN));
        assert.equal((await at.run('upgrade')).code, 0, 'a second upgrade needs no flag');
        assert.equal(at.read().copies.length, 1);
      }));

    test(`${host}: a version ${version} store of another install is refused and not copied`, () =>
      fixture(host, version, async at => {
        const done = await unchanged(at, () => at.run('upgrade', ...CONFIRM));
        assert.equal(done.code, 2, done.text);
        assert.match(done.text, /another install|not the store|other install/i);
        assert.deepEqual(at.copies(), []);
      }, { writer: { storeId: 'another-store', generation: 1 } }));
  }

  test(`${host}: reserved grants stop the move, and --drop-reserved-grants deletes only them`, () =>
    fixture(host, 3, async at => {
      const stop = await unchanged(at, () => at.run('upgrade', ...CONFIRM));
      assert.equal(stop.code, 2);
      assert.match(stop.text, /^ {2}p sites\.update on t\/s$/m);
      assert.match(stop.text, /words of another form: 1/);
      const done = await at.run('upgrade', ...CONFIRM, '--drop-reserved-grants');
      assert.equal(done.code, 0, done.text);
      for (const { text } of [stop, done]) assert.doesNotMatch(text, /evil/, 'a word of another form is only counted');
      assert.deepEqual(await at.live(db => db.prepare('SELECT action FROM grants').all().map(row => row.action)), ['sites.read']);
      const [list] = at.read().droppedGrants;
      assert.deepEqual([list.state, list.other, list.grants.map(row => row.action)], ['done', 1, ['sites.update']]);
      assert.doesNotMatch(readFileSync(at.path, 'utf8'), /evil/);
      const db = new DatabaseSync(at.read().copies[0].path);
      try { assert.equal(db.prepare('SELECT count(*) AS n FROM grants').get().n, 3); } finally { db.close(); }
    }, { seed: grants(3, 'sites.read', 'sites.update', 'evil\nword') }));

  test(`${host}: install and move-store on an older store change nothing`, () => fixture(host, 3, async at => {
    for (const verb of ['install', 'move-store']) {
      const done = await unchanged(at, () => at.run(verb));
      assert.equal(done.code, 2, `${verb}: ${done.text}`);
      assert.match(done.text, /older schema\. Run "upgrade"/);
      assert.doesNotMatch(done.text, /installed:/);
    }
    assert.deepEqual(sent(at.state), []);
  }));

  test(`${host}: an open move of an older package is not touched, forward or back (#4696)`, () => fixture(host, 3, async at => {
    const other = { storeId: 'c'.repeat(8) + '-0000-4000-8000-000000000000', generation: 1 };
    at.edit(record => {
      record.move = { state: 'started', destination: other, ...host === 'local' ? { path: join(at.directory, 'new.db') } : { key: 'database2', name: 'pfm2-x' } };
    });
    for (const args of [[], ['--cancel']]) {
      const done = await unchanged(at, () => at.run('move-store', ...args));
      assert.equal(done.code, 2, done.text);
      assert.match(done.text, /This move was started by an older package\. Finish or cancel it with that package\. Nothing was changed\./);
    }
    assert.deepEqual(sent(at.state), []);
  }));

  test(`${host}: remove keeps and names each copy, and --delete-store deletes them`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    const [entry] = at.read().copies, short = join(dirname(entry.path), 'short.db');
    writeFileSync(short, 'half', { mode: 0o600 });
    at.edit(record => { record.copies.push({ path: short, storeId: record.storeId, from: 1 }); });
    const kept = await at.run('remove');
    for (const path of [entry.path, short]) assert.ok(kept.text.includes(`kept: the store copy ${path}`), kept.text);
    assert.doesNotMatch(kept.text, /Everything in the record is gone/);
    assert.ok(existsSync(at.path) && existsSync(entry.path));
    const done = await at.run('remove', '--delete-store');
    assert.match(done.text, /Everything in the record is gone/);
    assert.deepEqual(at.copies(), []);
  }));

  test(`${host}: copies lists the copies and deletes one by its name`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    const [entry] = at.read().copies, name = entry.path.split('/').at(-1);
    assert.match((await at.run('copies')).text, new RegExp(`${name} version 3 sha256 ${entry.sha256}`));
    assert.equal((await at.run('copies', '--delete', 'm.db')).code, 2);
    assert.equal((await at.run('copies', '--delete', name)).code, 0);
    assert.deepEqual([at.copies(), at.read().copies], [[], []]);
  }));
}

test('local: upgrade and restore stop while a program answers on the port', () => fixture('local', 3, async at => {
  await whileOpen(at.port, async () => {
    const done = await unchanged(at, () => at.run('upgrade', ...CONFIRM));
    assert.equal(done.code, 2);
    assert.match(done.text, /Stop the local service first/);
    assert.deepEqual(at.copies(), []);
  });
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  await whileOpen(at.port, async () => {
    const done = await unchanged(at, () => at.run('restore', ...nameOf(at), '--from', 'file', '--confirm-lost-writes', '0'));
    assert.match(done.text, /Stop the local service first/);
  });
}));

for (const host of HOSTED) {
  test(`${host}: a version 1 store moves only when writes read back off`, () => fixture(host, 1, async at => {
    at.edit(record => { record.writes = true; });
    const script = () => [...at.state.scripts.values()][0];
    const turn = on => host === 'bunny' ? script().variables.set('PF_MANAGEMENT_WRITES', on ? 'test-change' : 'off')
      : script().bindings = [...script().bindings.filter(item => item.name !== 'PF_MANAGEMENT_WRITES'),
        ...on ? [{ type: 'plain_text', name: 'PF_MANAGEMENT_WRITES', text: 'test-change' }] : []];
    turn(true);
    const on = await unchanged(at, () => at.run('upgrade', ...CONFIRM));
    assert.equal(on.code, 2, on.text);
    assert.match(on.text, /takes no writes/);
    at.edit(record => { record.writes = false; });
    turn(false);
    // The settings say off, and the running service does not show it.
    at.hooks.answer = (url, init) => url.endsWith('/pf-check/operations') && init?.method === 'POST' ? new Response('{}', { status: 401 }) : null;
    assert.match((await unchanged(at, () => at.run('upgrade', ...CONFIRM))).text, /takes no writes/);
    assert.deepEqual(at.copies(), []);
    at.hooks.answer = null;
    const done = await at.run('upgrade', ...CONFIRM);
    assert.equal(done.code, 0, done.text);
    assert.equal(await at.versionNow(), '4');
  }));
}

test('cloudflare: the bookmark is read after the checked copy and saved in its entry before the move', () => fixture('cloudflare', 3, async at => {
  const seen = [];
  at.hooks.before = async (url, init) => {
    if (url.endsWith('/time_travel/bookmark')) seen.push(['bookmark', Boolean(at.read().copies[0].sha256), await at.versionNow()]);
    if (String(init?.body).includes('ALTER TABLE')) seen.push(['move', Boolean(at.read().copies[0].bookmark?.id)]);
  };
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  assert.deepEqual(seen, [['bookmark', true, '3'], ['move', true]]);
}));

test('cloudflare: with no bookmark the store does not move', () => fixture('cloudflare', 3, async at => {
  at.state.noTimeTravel = true;
  const before = at.bytes(), done = await at.run('upgrade', ...CONFIRM);
  assert.equal(done.code, 2, done.text);
  assert.match(done.text, /gave no bookmark/);
  assert.deepEqual(at.bytes(), before);
}));

test('cloudflare: a write between copy and bookmark stops the move, and a second try has a new copy and bookmark', () =>
  fixture('cloudflare', 3, async at => {
    let once = true;
    at.hooks.before = async url => {
      if (!url.endsWith('/time_travel/bookmark') || !once) return;
      once = false;
      await at.live(db => at.store(db).tenants.add({ claimId: newClaimId(), actor: 'late', tenant: 'late' }));
    };
    const stop = await at.run('upgrade', ...CONFIRM);
    assert.equal(stop.code, 2, stop.text);
    assert.match(stop.text, /late_write/);
    assert.equal(await at.versionNow(), '3');
    await nextSecond();
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    const { copies: [one, two] } = at.read();
    assert.ok(one.path !== two.path && one.bookmark.id !== two.bookmark.id && one.head !== two.head);
  }));

test('bunny: a move that the provider lost is seen after the wait, and nothing is deployed', () => fixture('bunny', 3, async at => {
  const old = at.bytes();
  at.hooks.sleep = async ms => { if (ms === 15000) await at.live(db => db.deserialize(old)); };
  const done = await at.run('upgrade', ...CONFIRM);
  assert.equal(done.code, 3, done.text);
  assert.match(done.text, /a new read of the store does not show it/);
  assert.deepEqual(sent(at.state), []);
}));

// The four causes of a refused move, from a new read of the store.
const base = { provider: 'local', options: { confirmStoreVersion: '4' }, folder: '/copies', stopped() {}, out() {} };
async function refusedMove(change, { after, fail, inBatch = false } = {}) {
  const db = new DatabaseSync(':memory:'), real = sqliteDriver(db);
  let broken = false;
  const driver = { ...real, read: one => broken ? Promise.reject(new Error('no read')) : real.read(one),
    atomic: async list => {
      if (!list.some(one => one.sql.includes('ALTER TABLE'))) return real.atomic(list);
      if (inBatch) change(db);
      try { if (fail) throw fail; return await real.atomic(list); } finally { after?.(db); broken = after === undefined ? broken : after(db) === 'broken'; }
    } };
  try {
    db.exec(oldSchema(3) + "INSERT INTO writer_authority VALUES (1, 'store-1', 1, 'active');");
    const head = await storeHead(driver);
    return await upgradeStore(driver, { ...base, copy: async () => { if (!inBatch) await change(db); return { entry: { path: '/x', sha256: 'a'.repeat(64), head }, unchanged: async () => true }; } })
      .then(() => 'moved', error => `${error.exitCode} ${error.message.split(':')[0]}`);
  } finally { db.close(); }
}
test('a refused move names one cause of a closed list, and a read that fails gives unknown', async () => {
  const row = "INSERT INTO audit (claim_id, event, subject, actor, at, digest, previous) VALUES ('x', 'e', 's', 'a', 1, 'd', 'p')";
  const failure = Object.assign(new Error('x'), { kind: 'unknown' });
  assert.equal(await refusedMove(() => {}), 'moved', 'control');
  assert.equal(await refusedMove(db => db.exec(row)), '2 late_write');
  assert.equal(await refusedMove(db => db.exec('CREATE TABLE extra (x)')), '2 store_altered');
  const moved = db => {
    db.exec('DROP TABLE audit; DROP TABLE writer_authority');
    for (const { type, name } of db.prepare("SELECT type, name FROM sqlite_master WHERE type = 'trigger'").all()) db.exec(`DROP ${type} ${name}`);
    db.exec('PRAGMA foreign_keys = OFF');
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) db.exec(`DROP TABLE ${name}`);
    db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  };
  for (const inBatch of [false, true]) assert.equal(await refusedMove(moved, { inBatch }), '2 already_moved', String(inBatch));
  assert.equal(await refusedMove(() => {}, { fail: failure }), '3 unknown');
  assert.equal(await refusedMove(() => {}, { fail: failure, after: () => 'broken' }), '3 unknown');
});

test('version 1: a write between the copy and the move stops it, and nothing is moved', async () => {
  const folder = join(await realpath(await mkdtemp(join(tmpdir(), 'pf-way-'))), 'copies'), db = new DatabaseSync(':memory:');
  try {
    db.exec(oldSchema(1));
    const driver = sqliteDriver(db);
    const copy = async from => { const made = await makeCopy(driver, { folder, storeId: 'store', from }); db.exec("INSERT INTO tenants VALUES ('late')"); return made; };
    await assert.rejects(upgradeStore(driver, { ...base, folder, copy }), error => error.exitCode === 2 && /^late_write/.test(error.message));
    assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 1);
  } finally { db.close(); await rm(dirname(folder), { recursive: true, force: true }); }
});

// ---- restore ----
const nameOf = at => ['--copy', at.read().copies[0].path.split('/').at(-1)];
const ways = [['local', 'file'], ['bunny', 'file'], ['cloudflare', 'file'], ['cloudflare', 'bookmark']];
const back = (at, from, count, ...more) => at.run('restore', ...nameOf(at), '--from', from, ...count === undefined ? [] : ['--confirm-lost-writes', String(count)], ...more);
const raw = (db, event, subject, site = 's') => {
  const { seq, digest } = db.prepare('SELECT seq, digest FROM audit ORDER BY seq DESC LIMIT 1').get();
  db.prepare("INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous) VALUES (?, 't', ?, ?, ?, 'a', 1, ?, ?)")
    .run('claim-' + (seq + 1), site, event, subject, 'digest-' + (seq + 1), digest);
};

for (const [host, from] of ways) {
  test(`${host}, ${from}: restore gives the rows of the copy with the next generation, writes off and the lost revoke as work`, () =>
    fixture(host, 3, async at => {
      const before = await at.live(digestsOf), oldRecord = at.read();
      assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
      await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
      for (const wrong of [undefined, 0, 2, 'unknown']) {
        const done = await unchanged(at, () => back(at, from, wrong));
        assert.equal(done.code, 2, done.text);
        assert.match(done.text, /that will be lost: 1\n {2}token\.revoke t\/- a{64}/);
        assert.match(done.text, /this cannot be undone/);
      }
      const done = await back(at, from, 1);
      assert.equal(done.code, 0, done.text);
      assert.ok(done.text.includes(`pagefeather manage revoke --tenant 't' --token-id '${TOKEN}' --provider ${host}`), done.text);
      assert.match(done.text, /before the service starts or is deployed\. A token that was revoked after the copy can read/);
      const record = at.read();
      assert.deepEqual([record.generation, record.writes, record.restore, record.restored.count], [2, false, undefined, 1]);
      await at.live(async db => {
        const now = await digestsOf(db);
        assert.notEqual(now.writer_authority, before.writer_authority);
        assert.deepEqual({ ...now, writer_authority: 0 }, { ...before, writer_authority: 0 });
        assert.deepEqual({ ...db.prepare('SELECT store_id, generation, phase FROM writer_authority').get() },
          { store_id: record.storeId, generation: 2, phase: 'active' });
      });
      if (host === 'local') {
        assert.match(done.text, /^start: /m);
        assert.ok(done.text.includes('PF_MANAGEMENT_GENERATION=2 ') && !done.text.includes('PF_MANAGEMENT_WRITES'));
        assert.notEqual(startCommand({ ...oldRecord, writes: true }), startCommand(record));
        assert.ok(!existsSync(record.storePath + '.restore') && !existsSync(record.storePath + '-wal'));
      }
      await nextSecond();
      assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0, 'a restored store can move again');
      await at.live(async db => {
        const as = generation => serviceStore({ storeId: record.storeId, generation })(sqliteDriver(db)).ready();
        await assert.rejects(as('1'), /wrong_store/, 'an earlier deploy or start command');
        await as('2');
      });
    }));

  test(`${host}, ${from}: a restore that stops leaves a store that the service refuses, and only the same command goes on`, () =>
    fixture(host, 3, async at => {
      const before = await at.live(digestsOf);
      assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
      await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
      const rename = at.directory + '/m.db.restore';
      if (host === 'local') at.edit(record => {
        // A stopped local run: the record is open, and the old file has no marker and no writer row.
        record.restore = { copy: nameOf(at)[1], from, count: 1, list: [{ event: 'token.revoke', tenant: 't', site: null, subject: TOKEN }],
          others: {}, generation: 2, phase: 'sent' };
        writeFileSync(rename, 'half', { mode: 0o600 });
        const db = new DatabaseSync(record.storePath);
        db.exec('DELETE FROM schema_version; DELETE FROM writer_authority');
        db.close();
      });
      else {
        const stops = from === 'bookmark' ? /time_travel\/restore/ : /INSERT INTO ."principals|INSERT INTO "principals|principals.*VALUES/;
        at.hooks.answer = (url, init) => stops.test(from === 'bookmark' ? url : String(init?.body)) && !String(init?.body).includes('CREATE TABLE')
          ? new Response('{}', { status: 500 }) : null;
        const stopped = await back(at, from, 1);
        assert.equal(stopped.code, 3, stopped.text);
        assert.match(stopped.text, /The service refuses the store until it ends/);
        at.hooks.answer = null;
      }
      await at.live(db => assert.ok(!db.prepare('SELECT * FROM schema_version').all().length && !db.prepare('SELECT * FROM writer_authority').all().length));
      for (const act of [...from === 'file' ? [() => back(at, 'bookmark', 1)] : [], () => at.run('restore', '--copy', 'x.db', '--from', from, '--confirm-lost-writes', '1'),
        () => at.run('upgrade', ...CONFIRM), () => at.run('install'), () => at.run('move-store')]) {
        const no = await unchanged(at, act);
        assert.equal(no.code, 2, no.text);
        assert.match(no.text, /A restore is not finished\. Run "restore --copy \S+ --from \S+ --confirm-lost-writes 1" again/);
      }
      const done = await back(at, from, 1);
      assert.equal(done.code, 0, done.text);
      assert.ok(done.text.includes(`--token-id '${TOKEN}'`), 'the saved list is used');
      assert.deepEqual({ ...await at.live(digestsOf), writer_authority: 0 }, { ...before, writer_authority: 0 });
      assert.equal(at.read().generation, 2);
    }));

  test(`${host}, ${from}: a changed copy file, another store id and a name that is not in the record are refused`, () =>
    fixture(host, 3, async at => {
      assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
      const [entry] = at.read().copies, good = readFileSync(entry.path);
      const refused = async pattern => {
        const done = await unchanged(at, () => back(at, from, 0));
        assert.equal(done.code, 2, done.text);
        assert.match(done.text, pattern);
      };
      const bad = Buffer.from(good);
      bad[bad.length - 1] ^= 1;
      writeFileSync(entry.path, bad);
      await refused(/is not the file that the record names/);
      writeFileSync(entry.path, good);
      at.edit(record => { record.copies[0].storeId = 'another'; });
      await refused(/another store/);
      at.edit(record => { record.copies[0].storeId = record.storeId; });
      // After a store move the record names another store than the copies of the old one.
      const { storeId } = at.read();
      at.edit(record => { record.storeId = 'moved'; });
      await refused(/of another store than the record names now/);
      at.edit(record => { record.storeId = storeId; });
      const name = await unchanged(at, () => at.run('restore', '--copy', '../m.db', '--from', from, '--confirm-lost-writes', '0'));
      assert.match(name.text, /names no such copy/);
    }));
}

// An open restore from the bookmark, whose Time Travel call gave no good reply. landed: the call worked.
async function stoppedBookmark(body, { landed = false, version = 3 } = {}) {
  await fixture('cloudflare', version, async at => {
    if (version === 1) at.edit(record => { record.writes = false; });
    const before = await at.live(digestsOf), up = await at.run('upgrade', ...CONFIRM);
    assert.equal(up.code, 0, up.text);
    if (version > 1) await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
    const count = version > 1 ? 1 : 'unknown';
    const lost = async url => url.includes('/time_travel/restore') ? new Response('{}', { status: 500 }) : null;
    at.hooks.answer = async (url, init) => {
      if (landed && url.includes('/time_travel/restore')) at.state.databases.get(at.read().steps.database.id).db.deserialize(at.state.bookmarks.get(at.read().copies[0].bookmark.id));
      return lost(url, init);
    };
    const stop = await back(at, 'bookmark', count);
    assert.equal(stop.code, 3, stop.text);
    assert.match(stop.text, /run the same command with --from file/);
    at.hooks.answer = null;
    const loads = [];
    at.hooks.before = (url, init) => { if (/DROP TABLE/.test(String(init?.body))) loads.push(url); };
    await body(at, { before, loads, count });
  });
}

test('restore: a bookmark that Cloudflare does not take, then the file of the same copy, ends well', () => stoppedBookmark(async (at, { before, loads }) => {
  assert.match((await unchanged(at, () => at.run('restore', '--copy', 'x.db', '--from', 'file', '--confirm-lost-writes', '1'))).text, /A restore is not finished/);
  const sleeps = [];
  at.hooks.sleep = ms => { sleeps.push(ms); };
  const done = await back(at, 'file', 1);
  assert.equal(done.code, 0, done.text);
  assert.ok(done.text.includes(`--token-id '${TOKEN}'`), 'the saved list is used');
  assert.ok(loads.length > 0 && sleeps.includes(15000));
  assert.deepEqual({ ...await at.live(digestsOf), writer_authority: 0 }, { ...before, writer_authority: 0 });
  assert.deepEqual([at.read().generation, at.read().writes, at.read().restore], [2, false, undefined]);
}));

for (const version of [1, 3]) {
  test(`restore: a version ${version} bookmark restore that landed with a lost reply loads no file`, () => stoppedBookmark(async (at, { before, loads, count }) => {
    const done = await back(at, 'file', count);
    assert.equal(done.code, 0, done.text);
    assert.match(done.text, /went back to the bookmark in an earlier run\. No file is loaded/);
    assert.deepEqual(loads, []);
    assert.deepEqual({ ...await at.live(digestsOf), writer_authority: 0 }, { ...before, writer_authority: 0 });
    assert.equal(at.read().generation, 2);
  }, { landed: true, version }));
}

test('restore: from bookmark to file, a store that is not read or is in another state is refused', () => stoppedBookmark(async at => {
  const closed = at.bytes();
  at.hooks.answer = url => url.endsWith('/query') ? new Response('{}', { status: 500 }) : null;
  const unread = await unchanged(at, () => back(at, 'file', 1));
  assert.deepEqual([unread.code, /not known if the bookmark restore ended/.test(unread.text)], [2, true], unread.text);
  at.hooks.answer = null;
  // A store that has only one of the two rows, and one with the version of the copy and another history.
  await at.live(db => db.exec('INSERT INTO schema_version VALUES (4)'));
  assert.match((await unchanged(at, () => back(at, 'file', 1))).text, /not as this restore left it/);
  await at.live(db => { db.deserialize(at.state.bookmarks.get(at.read().copies[0].bookmark.id)); raw(db, 'late', 'x'); });
  assert.match((await unchanged(at, () => back(at, 'file', 1))).text, /not as this restore left it/);
  await at.live(db => { db.deserialize(at.state.bookmarks.get(at.read().copies[0].bookmark.id)); db.exec("DROP TRIGGER audit_update; UPDATE audit SET digest = 'other'"); });
  assert.match((await unchanged(at, () => back(at, 'file', 1))).text, /not as this restore left it/, 'the same sequence with another digest');
  await at.live(db => db.deserialize(closed));
  assert.equal((await back(at, 'file', 1)).code, 0);
}));

test('restore: from bookmark to file is saved before the load and goes one way only', () => stoppedBookmark(async at => {
  const good = readFileSync(at.read().copies[0].path);
  writeFileSync(at.read().copies[0].path, 'changed');
  assert.match((await unchanged(at, () => back(at, 'file', 1))).text, /is not the file that the record names/);
  writeFileSync(at.read().copies[0].path, good);
  at.edit(record => { record.copies[0].head = record.copies[0].head.replace(/[0-9a-f]{8}/, 'ffffffff'); });
  assert.match((await unchanged(at, () => back(at, 'file', 1))).text, /not the one that its entry in the record describes/);
  const head = await (async () => { const db = new DatabaseSync(at.read().copies[0].path); try { return await storeHead(sqliteDriver(db)); } finally { db.close(); } })();
  at.edit(record => { record.copies[0].head = head; });
  let saved;
  at.hooks.answer = (url, init) => {
    if (!/DELETE FROM|DROP TABLE/.test(String(init?.body))) return null;
    saved ??= at.read().restore.from;
    return new Response('{}', { status: 500 });
  };
  assert.equal((await back(at, 'file', 1)).code, 3);
  assert.equal(saved, 'file');
  at.hooks.answer = null;
  const no = await unchanged(at, () => back(at, 'bookmark', 1));
  assert.deepEqual([no.code, /A restore is not finished/.test(no.text)], [2, true], no.text);
  assert.equal((await back(at, 'file', 1)).code, 0);
}));

test('restore: a Time Travel call that lands after the load is seen by the last read', () => stoppedBookmark(async at => {
  at.hooks.sleep = ms => ms === 15000 ? at.live(db => db.deserialize(at.state.bookmarks.get(at.read().copies[0].bookmark.id))) : undefined;
  const late = await back(at, 'file', 1);
  assert.equal(late.code, 3, late.text);
  assert.deepEqual([at.read().restore.from, at.read().writes], ['file', false]);
  at.hooks.sleep = null;
  assert.equal((await back(at, 'file', 1)).code, 0);
}));

test('restore: a bookmark that can be too old is refused before the first write, and the file is named', () => fixture('cloudflare', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  for (const time of [new Date(Date.now() - 7 * 86_400_000 - 1000).toISOString(), 'no time']) {
    at.edit(record => { record.copies[0].bookmark.at = time; });
    const done = await unchanged(at, () => back(at, 'bookmark', 0));
    assert.equal(done.code, 2);
    assert.match(done.text, /older than 7 days.*Use --from file/);
  }
  assert.equal((await back(at, 'file', 0)).code, 0);
}));

for (const host of HOSTED) {
  test(`${host}: restore needs writes off in the record, the settings and the running service`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    at.edit(record => { record.writes = true; });
    assert.match((await unchanged(at, () => back(at, 'file', 0))).text, /must all say that writes are off/);
    at.edit(record => { record.writes = false; });
    at.hooks.answer = (url, init) => url.endsWith('/pf-check/operations') && init?.method === 'POST' ? new Response('{}', { status: 401 }) : null;
    assert.match((await unchanged(at, () => back(at, 'file', 0))).text, /must all say that writes are off/);
  }));
  test(`${host}: the write switch does not change the writer row`, () => fixture(host, 0, async at => {
    const writer = () => at.live(db => ({ ...db.prepare('SELECT * FROM writer_authority').get() })), before = await writer();
    for (const value of ['on', 'off']) assert.equal((await at.run('install', '--writes', value)).code, 0);
    assert.deepEqual(await writer(), before);
  }));
}

test('bunny: a restore that the provider lost is seen after the wait', () => fixture('bunny', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  const now = at.bytes();
  at.hooks.sleep = async ms => { if (ms === 15000) await at.live(db => db.deserialize(now)); };
  const done = await back(at, 'file', 0);
  assert.equal(done.code, 3, done.text);
  assert.ok(at.read().restore);
}));

test('restore: a file for a host with no bookmark, or a copy with none', () => fixture('bunny', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  assert.match((await unchanged(at, () => back(at, 'bookmark', 0))).text, /has no D1 bookmark/);
}));

test('restore: each event that can give a right back is printed with its id, and each other word with a count', () =>
  fixture('local', 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    const events = { 'token.revoke': [TOKEN, 'revoke --tenant'], 'grant.remove': ['["p","s","sites.read"]', 'grant remove --tenant'],
      'passkey.disable': ['cred', 'passkey revoke --tenant'], 'policy.set': ['self_confirm=0', "--self-confirm no"],
      'enrollment.suspended': ['https://a.example', 'suspend --tenant'], 'enrollment.active': ['https://b.example'], 'enrollment.resumed': ['https://c.example'],
      'operation.claim': ['op-1'], 'operation.confirm': ['op-2'], 'operation.cancel': ['op-3'], 'operation.refuse': ['op-4'],
      'operation.expire': ['op-5'], 'site.add': ['s2'] };
    await at.live(db => {
      for (const [event, [subject]] of Object.entries(events)) raw(db, event, subject);
      raw(db, 'tenant.add', 'hidden-one'); raw(db, 'tenant.add', 'hidden-two'); raw(db, 'Bad\nword', 'x');
    });
    const ask = await unchanged(at, () => back(at, 'file'));
    for (const [event, [subject]] of Object.entries(events)) assert.ok(ask.text.includes(`  ${event} t/s ${subject}\n`), event);
    assert.match(ask.text, /^ {2}tenant\.add: 2$/m);
    assert.match(ask.text, /^ {2}\(a word of another form\): 1$/m);
    assert.doesNotMatch(ask.text, /hidden-|Bad/);
    const done = await back(at, 'file', 16);
    assert.equal(done.code, 0, done.text);
    for (const [event, [, command]] of Object.entries(events)) if (command) assert.match(done.text, new RegExp(`^ {2}${event.replace('.', '\\.')} .*pagefeather manage .*${command}`, 'm'));
  }));

test('restore: a site add that was sent as an operation is in the list', () => fixture('local', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  await at.live(db => {
    db.exec(`PRAGMA foreign_keys = OFF; INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated, request, required_action, requester_token)
      VALUES ('add-op', 't', 'p', 's9', 'k', 'd', 'queued', 1, 1, '{"action":"sites.add"}', 'sites.add', '${TOKEN}')`);
    raw(db, 'operation.submit', 'add-op', 's9');
  });
  assert.match((await back(at, 'file')).text, /^ {2}site\.add t\/s9 add-op$/m);
}));

test('restore: a live store without the head of the copy needs the word unknown', () => fixture('local', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  const good = at.bytes();
  await at.live(db => db.exec("DROP TRIGGER audit_update; UPDATE audit SET digest = 'other'"));
  assert.match((await unchanged(at, () => back(at, 'file', 0))).text, /It is not known which writes are lost/);
  writeFileSync(at.read().storePath, good);
  await writeFile(at.read().storePath, 'not a store');
  assert.match((await unchanged(at, () => back(at, 'file', 0))).text, /--confirm-lost-writes unknown/);
  const done = await back(at, 'file', 'unknown');
  assert.equal(done.code, 0, done.text);
  assert.match(done.text, /The lost writes are not known/);
  assert.equal(await at.versionNow(), '3');
}));

test('restore: a live store of another install is refused', () => fixture('local', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  await at.live(db => db.exec("UPDATE writer_authority SET store_id = 'another'"));
  assert.match((await unchanged(at, () => back(at, 'file', 'unknown'))).text, /belongs to another install/);
}));

for (const host of HOSTED) {
  test(`${host}: a write after the count stops the restore with nothing changed`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    let once = true;
    at.hooks.before = async (url, init) => {
      if (!once || !String(init?.body).includes('DELETE FROM')) return;
      once = false;
      await at.live(db => at.store(db).tenants.add({ claimId: newClaimId(), actor: 'late', tenant: 'late' }));
    };
    const done = await back(at, 'file', 0);
    assert.equal(done.code, 2, done.text);
    assert.match(done.text, /A write came after the count/);
    assert.equal(at.read().restore, undefined);
    assert.equal(await at.versionNow(), '4');
  }));
}

test('remove --delete-store also deletes what a stopped local restore left', () => fixture('local', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  at.edit(record => { record.restore = { copy: nameOf(at)[1], from: 'file', count: 0, list: [], others: {}, generation: 2 }; });
  writeFileSync(at.read().storePath + '.restore', 'half', { mode: 0o600 });
  await at.live(db => db.exec('DELETE FROM schema_version; DELETE FROM writer_authority'));
  const done = await at.run('remove', '--delete-store');
  assert.equal(done.code, 0, done.text);
  assert.deepEqual(readdirSync(at.directory), ['copies']);
}));

test('restore: a value that a shell or a terminal would read is quoted or gives no command', async () => {
  const item = { event: 'token.revoke', tenant: "a'; rm x", site: null, subject: TOKEN };
  assert.equal(againCommand(item), `revoke --tenant 'a'\\''; rm x' --token-id '${TOKEN}'`);
  assert.equal(againCommand({ ...item, tenant: 'a\u001b[2J' }), null);
  assert.equal(againCommand({ ...item, event: 'grant.remove', subject: 'not json' }), null);
});

test('restore: each table is made after the tables that it refers to', async () => {
  for (const version of [1, 2, 3]) {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(oldSchema(version));
      const names = parentsFirst(await storeObjects(sqliteDriver(db))).map(row => row.name);
      assert.ok(names.length > 5 && names.indexOf('tenants') < names.indexOf('principals'));
      for (const { name, sql } of parentsFirst(await storeObjects(sqliteDriver(db)))) {
        for (const [, parent] of sql.matchAll(/REFERENCES (\w+)/g)) assert.ok(names.indexOf(parent) < names.indexOf(name), `${parent} before ${name}`);
      }
    } finally { db.close(); }
  }
});

test('local: a store that another program holds open for a write is not replaced', () => fixture('local', 3, async at => {
  assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
  const db = new DatabaseSync(at.read().storePath), before = at.bytes();
  try {
    db.exec('BEGIN IMMEDIATE');
    const known = await back(at, 'file', 0);
    assert.ok([2, 3].includes(known.code), known.text);
    assert.deepEqual(at.bytes(), before);
    assert.ok(!existsSync(at.read().storePath + '.restore'));
  } finally { db.exec('ROLLBACK'); db.close(); }
  assert.equal((await back(at, 'file', 0)).code, 0);
}));

for (const host of HOSTS) {
  test(`restore: a version 1 store gets its writer row of the record generation in the next upgrade, ${host}`, () => fixture(host, 1, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    const back1 = await back(at, 'file', 'unknown');
    assert.equal(back1.code, 0, back1.text);
    assert.equal(await at.versionNow(), '1');
    await nextSecond();
    const done = await at.run('upgrade', ...CONFIRM);
    assert.equal(done.code, 0, done.text);
    assert.equal(at.read().generation, 2);
    await at.live(db => serviceStore({ storeId: at.read().storeId, generation: '2' })(sqliteDriver(db)).ready());
  }));
  test(`restore: an open store move is refused, ${host}`, () => fixture(host, 3, async at => {
    assert.equal((await at.run('upgrade', ...CONFIRM)).code, 0);
    at.edit(record => { record.move = { state: 'started', destination: { storeId: 'x', generation: 1 }, schema: 4 }; });
    const done = await unchanged(at, () => back(at, 'file', 0));
    assert.equal(done.code, 2);
    assert.match(done.text, /move/);
  }));
}

test('list does not print a stored action word that does not have the form', () => fixture('local', 0, async at => {
  await at.live(db => {
    db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p')");
    const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'grants'").all();
    for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
    db.exec("INSERT INTO grants VALUES ('t', 'p', NULL, 'evil' || char(27) || '[2J'), ('t', 'p', NULL, 'sites.read')");
    for (const { sql } of triggers) db.exec(sql);
  });
  const done = await at.run('list', '--tenant', 't', '--site', 's');
  assert.match(done.text, /grant p sites\.read: the tenant/);
  assert.match(done.text, /grant p \(a word of another form\): the tenant/);
  assert.doesNotMatch(done.text, /evil|\u001b/);
}));

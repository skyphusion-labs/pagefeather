// "manage upgrade" of an older store, "manage restore" and "manage copies" (#4692), and an open move of an older
// package (#4696), on each host. The providers are simulated. Plain node:test, so the mutation runner can run it.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fakeCloud, freshOf, pipeline } from './fixtures/fake-providers.mjs';
import { bytesOf, databaseOf } from './fixtures/sqlite-bytes.mjs';
import { bunnyDriver } from './bunny-driver.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { serviceStore, verifyWriter } from './hosts/store.mjs';
import { parseManage, runManage } from './install/command.mjs';
import { localTarget, startCommand } from './install/local.mjs';
import { moveStore } from './install/move-store.mjs';
import { makeCopy, openCopy, tableDigests } from './install/store-copy.mjs';
import { localRestore, parentsFirst } from './install/store-restore.mjs';
import { isBehind, keepSettled, lostRights, mergeRights, rightCommand, rightsOf } from './install/store-rights.mjs';
import { OLD_DIGESTS, upgradeStore } from './install/store-upgrade.mjs';
import { siteAddRequest } from './actions.mjs';
import { issueToken } from './auth.mjs';
import { SITE_ADD_SWITCH } from './site-add.mjs';
import { SCHEMA_VERSION, schemaDigest, storeHead, storeObjects } from './schema.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { auditDigest, managementStore, newClaimId } from './store.mjs';

const oldSchema = version => readFileSync(new URL(`./fixtures/schema-v${version}.sql`, import.meta.url), 'utf8');
const environments = { cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture-account-key', CLOUDFLARE_ACCOUNT_ID: 'fixture-account' },
  bunny: { BUNNYNET_API_KEY: 'fixture-account-key' }, local: {} };
const HOSTS = ['cloudflare', 'bunny', 'local'], HOSTED = ['cloudflare', 'bunny'];
const CONFIRM = ['--confirm-store-version', String(SCHEMA_VERSION)];
const TOKEN = 'a'.repeat(64);
const TOKEN_RIGHT = { kind: 'token', tenant: 't', site: null, id: TOKEN, principal: 'p', action: null, until: 9999999999999 };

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
  const exec = async (...words) => {
    let text = '';
    try {
      const code = await runManage(words, hooks.env ?? environments[host],
        { out: line => { text += line + '\n'; hooks.line?.(line); } },
        { store: cloud.storeWith({ cloudflare: true, bunny: true }, fetchImpl), fetchImpl, freshImpl: freshOf(fetchImpl),
          sleep: async ms => { await hooks.sleep?.(ms); }, ...hooks.options });
      return { code, text };
    } catch (error) { return { code: error.exitCode ?? 1, text: text + error.message }; }
  };
  const run = (verb, ...args) => exec(...verb.split(' '), '--provider', host, '--record', path, ...args);
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  const edit = change => { const record = read(); change(record); writeFileSync(path, JSON.stringify(record), { mode: 0o600 }); };
  const key = () => read().steps.database.id;
  const bytes = () => host === 'local' ? readFileSync(read().storePath) : bytesOf(cloud.state.databases.get(key()).db);
  // The live store, open for the time of one call.
  const live = async use => {
    if (host !== 'local') return use(cloud.state.databases.get(key()).db);
    const db = new DatabaseSync(read().storePath);
    try { return await use(db); } finally { db.close(); }
  };
  // The bytes become the whole live database.
  const setStore = (bytes, id = key()) => {
    const item = cloud.state.databases.get(id);
    item.db.close();
    item.db = databaseOf(bytes);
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
      if (host === 'local') writeFileSync(read().storePath, bytesOf(db));
      else setStore(bytesOf(db));
    } finally { db.close(); }
  };
  const store = db => managementStore(sqliteDriver(db), read());
  const copies = () => existsSync(join(directory, 'copies')) ? readdirSync(join(directory, 'copies')) : [];
  const versionNow = () => live(db => db.prepare('SELECT version FROM schema_version').all().map(row => row.version).join());
  try {
    assert.equal((await run('install', ...host === 'local' ? ['--port', String(port), '--store', join(directory, 'm.db')] : [])).code, 0);
    if (version) await put(version, seed, writer ?? read());
    cloud.state.calls.length = 0;
    await body({ state: cloud.state, run, exec, read, edit, live, put, store, bytes, copies, hooks, directory, path, port, versionNow, setStore,
      send: cloud.fetchImpl });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
const sent = state => state.calls.filter(call => !/^(GET|service) |\/query$|\/v2\/pipeline$|\/auth\/generate$/.test(call));
// Not deepEqual: when two stores differ, Node makes a text of the difference, and that took all the memory of a CI runner.
const sameBytes = (one, other, text = 'the bytes are not equal') => {
  const parts = [one, other].map(value => [value].flat());
  assert.ok(parts[0].length === parts[1].length && parts[0].every((part, i) => part.equals(parts[1][i])), text);
};
const unchanged = async ({ bytes, read }, act) => {
  const [store, record] = [bytes(), read()];
  const result = await act();
  sameBytes(bytes(), store, 'the store was changed');
  assert.deepEqual({ ...read(), keyMark: 0 }, { ...record, keyMark: 0 }, 'the record was changed');
  return result;
};
const upgraded = async at => { const done = await at.run('upgrade', ...CONFIRM); assert.equal(done.code, 0, done.text); return done; };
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
        assert.equal(/bookmark/.test(done.text), host === 'cloudflare');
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
    await upgraded(at);
    const [entry] = at.read().copies, short = join(dirname(entry.path), 'short.db');
    writeFileSync(short, 'half', { mode: 0o600 });
    at.edit(record => { record.copies.push({ path: short, storeId: record.storeId, from: 1 }); });
    const kept = await at.run('remove');
    for (const path of [entry.path, short]) assert.ok(kept.text.includes(`kept: the store copy ${path}`), kept.text);
    assert.doesNotMatch(kept.text, /Everything in the record is gone/);
    assert.ok(existsSync(at.path) && existsSync(entry.path));
    at.edit(record => { record.schemaMove = { copy: 'a.db' }; record.droppedGrants = [{ copy: 'a.db', state: 'sent', grants: [], other: 0 }]; record.settledRights = [TOKEN_RIGHT]; });
    const done = await at.run('remove', '--delete-store');
    assert.match(done.text, /Everything in the record is gone/);
    assert.deepEqual(at.copies(), []);
    if (host !== 'local') assert.deepEqual([at.read().schemaMove, at.read().droppedGrants, at.read().settledRights], [undefined, undefined, undefined]);
  }));

  test(`${host}: copies lists the copies and deletes one by its name`, () => fixture(host, 3, async at => {
    await upgraded(at);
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
  await upgraded(at);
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
  await upgraded(at);
  assert.deepEqual(seen, [['bookmark', true, '3'], ['move', true]]);
}));

test('cloudflare: with no bookmark the store does not move', () => fixture('cloudflare', 3, async at => {
  at.state.noTimeTravel = true;
  const before = at.bytes(), done = await at.run('upgrade', ...CONFIRM);
  assert.equal(done.code, 2, done.text);
  assert.match(done.text, /gave no bookmark/);
  sameBytes(at.bytes(), before);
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
    await upgraded(at);
    const { copies: [one, two] } = at.read();
    assert.ok(one.path !== two.path && one.bookmark.id !== two.bookmark.id && one.head !== two.head);
  }));

test('bunny: a move that the provider lost is seen after the wait, and nothing is deployed', () => fixture('bunny', 3, async at => {
  const old = at.bytes();
  at.hooks.sleep = async ms => { if (ms === 15000) at.setStore(old); };
  const done = await at.run('upgrade', ...CONFIRM);
  assert.equal(done.code, 3, done.text);
  assert.match(done.text, /a new read of the store does not show it/);
  assert.deepEqual(sent(at.state), []);
}));

// ---- the mark of a move (E, F) ----
const isMove = init => String(init?.body).includes('ALTER TABLE');
const loseReply = at => { at.hooks.after = async (url, init) => { if (isMove(init)) { at.hooks.after = null; throw new Error('lost'); } }; };
for (const host of HOSTED) {
  test(`${host}: a move whose reply was lost: a version 1 store has its writer row of the record generation at once`, () => fixture(host, 1, async at => {
    at.edit(record => { record.writes = false; record.generation = 3; });
    loseReply(at);
    const stop = await at.run('upgrade', ...CONFIRM);
    assert.equal(stop.code, 2, stop.text);
    await at.live(async db => {
      await serviceStore({ storeId: at.read().storeId, generation: '3' })(sqliteDriver(db)).ready();
      assert.deepEqual((await at.store(db).audit.verify()).ok, true);
      assert.deepEqual(db.prepare('SELECT event, actor FROM audit').all().map(row => ({ ...row })), [{ event: 'writer.initialize', actor: 'operator:upgrade' }]);
    });
    assert.equal((await at.run('upgrade')).code, 0);
  }));

  test(`${host}: a move whose reply was lost ends in the next upgrade, with the wait, the read and the deleted grants`, () => fixture(host, 3, async at => {
    // The first try does not reach the store, and nobody knows it.
    let states;
    at.hooks.answer = (url, init) => {
      if (!isMove(init)) return null;
      states ??= [at.read().schemaMove?.copy, at.read().droppedGrants?.[0].state];
      throw new Error('lost');
    };
    const move = [...CONFIRM, '--drop-reserved-grants'], first = await at.run('upgrade', ...move);
    assert.equal(first.code, 3, first.text);
    assert.deepEqual(states, [at.read().copies[0].path.split('/').at(-1), 'sent'], 'the mark and the list are in the record before the move');
    at.hooks.answer = null;
    await nextSecond();
    loseReply(at);
    assert.match((await at.run('upgrade', ...move)).text, /already_moved/);
    assert.ok(at.read().schemaMove);
    const install = await unchanged(at, () => at.run('install'));
    assert.deepEqual([install.code, /An "upgrade" did not end/.test(install.text)], [2, true], install.text);
    assert.deepEqual(sent(at.state), []);
    if (host === 'bunny') {
      // The provider loses the move in the wait.
      const [now, old] = [at.bytes(), readFileSync(at.read().copies[1].path)];
      at.hooks.sleep = ms => ms === 15000 ? at.setStore(old) : undefined;
      const lost = await at.run('upgrade');
      assert.deepEqual([lost.code, /does not show it/.test(lost.text)], [3, true], lost.text);
      assert.deepEqual(sent(at.state), []);
      assert.ok(at.read().schemaMove);
      at.hooks.sleep = null;
      at.setStore(now);
    }
    const done = await at.run('upgrade');
    assert.equal(done.code, 0, done.text);
    assert.deepEqual(done.text.split('\n').filter(line => line.startsWith('deleted grant')), ['deleted grant: p sites.update on t/s', 'deleted grants with a word of another form: 1']);
    assert.deepEqual(at.read().droppedGrants.map(item => item.state), ['not done', 'done']);
    assert.equal(at.read().schemaMove, undefined);
  }, { seed: grants(3, 'sites.update', 'evil\nword') }));
}

test('a move that is refused leaves no mark, and one that ends takes the list of an earlier try as not done', () => fixture('cloudflare', 3, async at => {
  let late = true;
  at.hooks.before = async (url, init) => {
    if (!late || !isMove(init)) return;
    late = false;
    await at.live(db => at.store(db).tenants.add({ claimId: newClaimId(), actor: 'late', tenant: 'late' }));
  };
  const move = [...CONFIRM, '--drop-reserved-grants'];
  assert.match((await at.run('upgrade', ...move)).text, /late_write/);
  assert.deepEqual([at.read().schemaMove, at.read().droppedGrants], [undefined, undefined]);
  await nextSecond();
  at.edit(record => { record.droppedGrants = [{ copy: 'earlier.db', state: 'sent', grants: [], other: 0 }]; });
  assert.equal((await at.run('upgrade', ...move)).code, 0);
  assert.deepEqual(at.read().droppedGrants.map(item => item.state), ['not done', 'done']);
}, { seed: grants(3, 'sites.update') }));

for (const host of HOSTED) {
  test(`${host}: a version 1 store that another command moved after the copy is named as moved`, () => fixture(host, 1, async at => {
    at.edit(record => { record.writes = false; });
    const other = new DatabaseSync(':memory:');
    let moved;
    try {
      other.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
      moved = bytesOf(other);
    } finally { other.close(); }
    // The move has read the old tables. The next request is the last compare with the copy.
    let read = false;
    at.hooks.before = (url, init) => {
      if (!at.read().schemaMove) return;
      if (/PRAGMA table_info|type = 'index'/.test(String(init?.body))) read = true;
      else if (read) { at.hooks.before = null; at.setStore(moved); }
    };
    const done = await at.run('upgrade', ...CONFIRM);
    assert.deepEqual([done.code, /already_moved/.test(done.text)], [2, true], done.text);
    assert.doesNotMatch(done.text, /A write came after the copy/);
    assert.equal(at.read().schemaMove, undefined, 'this command sent no move');
    sameBytes(at.bytes(), moved);
  }));
}

test('version 1: a write after the copy is named as that when the store cannot be read again', async () => {
  const folder = join(await realpath(await mkdtemp(join(tmpdir(), 'pf-way-'))), 'copies'), db = new DatabaseSync(':memory:');
  try {
    db.exec(oldSchema(1));
    const real = sqliteDriver(db);
    let broken = false;
    const driver = { ...real, read: one => broken ? Promise.reject(new Error('no read')) : real.read(one) };
    const copy = async () => ({ entry: { path: '/x', sha256: 'a'.repeat(64), head: null }, unchanged: async () => { broken = true; return false; } });
    await assert.rejects(upgradeStore(driver, { ...base, folder, copy }), error => error.exitCode === 2 && /^late_write/.test(error.message));
  } finally { db.close(); await rm(dirname(folder), { recursive: true, force: true }); }
});

test('a move that is refused keeps the mark of an earlier move whose end was not seen', () => fixture('cloudflare', 3, async at => {
  const mark = { copy: 'earlier.db', from: 3, at: '2026-12-01T00:00:00.000Z' };
  at.edit(record => { record.schemaMove = mark; });
  at.hooks.before = async (url, init) => {
    if (!isMove(init)) return;
    at.hooks.before = null;
    await at.live(db => at.store(db).tenants.add({ claimId: newClaimId(), actor: 'late', tenant: 'late' }));
  };
  assert.match((await at.run('upgrade', ...CONFIRM)).text, /late_write/);
  assert.deepEqual(at.read().schemaMove, mark);
}));

test('local: a set up store that is empty is not set up again by "upgrade" or "install", and "restore" puts the copy back', () => fixture('local', 3, async at => {
  await upgraded(at);
  writeFileSync(at.read().storePath, '');
  for (const [verb, ...args] of [['upgrade'], ['upgrade', ...CONFIRM], ['install']]) {
    const done = await unchanged(at, () => at.run(verb, ...args));
    assert.equal(done.code, 2, done.text);
    assert.match(done.text, /The store has no version marker.*"copies" lists the private copies, and "restore" puts one back\. Nothing was changed\./);
  }
  const done = await back(at, 'file', 'unknown');
  assert.equal(done.code, 0, done.text);
  assert.equal(await at.versionNow(), '3');
}));

test('local: upgrade does not follow a link to a store, and makes no copy of it', () => fixture('local', 3, async at => {
  const { storePath } = at.read(), real = join(at.directory, 'real.db');
  renameSync(storePath, real);
  symlinkSync(real, storePath);
  const done = await unchanged(at, () => at.run('upgrade', ...CONFIRM));
  assert.equal(done.code, 2, done.text);
  assert.match(done.text, /m\.db is not a regular file of this user\. Nothing was changed\./);
  assert.deepEqual(at.copies(), []);
}));

test('local: a version 1 store moves in one batch with its writer row', () => fixture('local', 1, async at => {
  const record = at.read(), db = new DatabaseSync(record.storePath), real = sqliteDriver(db), sizes = [];
  try {
    const driver = { ...real, atomic: list => { sizes.push(list.length); return real.atomic(list); } };
    await upgradeStore(driver, { ...base, owner: { record: { ...record, generation: 2 }, save() {} },
      copy: async () => ({ entry: { path: '/x', sha256: 'a'.repeat(64), head: null }, unchanged: async () => true }) });
    assert.equal(sizes.length, 1);
    await serviceStore({ storeId: record.storeId, generation: '2' })(real).ready();
  } finally { db.close(); }
}));

// The four causes of a refused move, from a new read of the store.
const base = { options: { confirmStoreVersion: '4' }, folder: '/copies', stopped() {}, out() {} };
async function refusedMove(change, { after, fail, inBatch = false, first = false } = {}) {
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
    if (first) change(db);
    return await upgradeStore(driver, { ...base, copy: async () => { if (!inBatch && !first) await change(db); return { entry: { path: '/x', sha256: 'a'.repeat(64), head }, unchanged: async () => true }; } })
      .then(() => 'moved', error => `${error.exitCode} ${error.message.split(':')[0]}`);
  } finally { db.close(); }
}
test('a refused move names one cause of a closed list, and a read that fails gives unknown', async () => {
  const row = "INSERT INTO audit (claim_id, event, subject, actor, at, digest, previous) VALUES ('x', 'e', 's', 'a', 1, 'd', 'p')";
  const failure = Object.assign(new Error('x'), { kind: 'unknown' });
  assert.equal(await refusedMove(() => {}), 'moved', 'control');
  assert.equal(await refusedMove(db => db.exec(row)), '2 late_write');
  for (const first of [false, true]) assert.equal(await refusedMove(db => db.exec('CREATE TABLE extra (x)'), { first }), '2 store_altered', `before the command: ${first}`);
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

// One running copy of the service of this package, for the whole test. It reads the live store at each request.
// read() is a request over HTTP with a token of its own, which revoke() takes away.
async function warmService(at) {
  const { token, digest } = issueToken(), { storeId, generation } = at.read();
  const driver = { read: one => at.live(db => sqliteDriver(db).read(one)), atomic: list => at.live(db => sqliteDriver(db).atomic(list)) };
  const service = cloudflareHost({ createDriver: () => driver }), adapters = serviceStore({ storeId, generation: String(generation) })(driver);
  const env = { PF_MANAGEMENT_STORE_ID: storeId, PF_MANAGEMENT_GENERATION: String(generation), PF_MANAGEMENT_ORIGIN: 'https://manage.example', DB: {} };
  await at.live(db => db.exec(`INSERT INTO grants VALUES ('t', 'p', 's', 'operations.read');
    INSERT INTO tokens (digest, tenant, principal, expires_at) VALUES ('${digest}', 't', 'p', 9999999999999)`));
  return { ready: adapters.ready, named: () => verifyWriter(driver, { storeId, generation }),
    read: async () => (await service.fetch(new Request('https://manage.example/api/v1/tenants/t/sites/s/operations',
      { headers: { authorization: 'Bearer ' + token } }), env)).status,
    revoke: () => at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest })) };
}
for (const host of HOSTS) {
  test(`${host}: a warm service does not serve a version 3 store that has its store id and generation`, () => fixture(host, 3, async at => {
    const service = await warmService(at), old = at.bytes(), put = bytes => host === 'local' ? writeFileSync(at.read().storePath, bytes) : at.setStore(bytes);
    await upgraded(at);
    assert.equal(await service.read(), 200);
    await service.ready();
    assert.equal((await service.revoke()).kind, 'won');
    assert.equal(await service.read(), 401);
    const now = at.bytes();
    put(old);
    for (const check of [service.ready, service.named, service.ready]) await assert.rejects(check, /unsupported_schema/);
    assert.deepEqual([await service.read(), await service.read()], [503, 503]);
    put(now);
    assert.equal(await service.read(), 401);
  }));
}
test('cloudflare, bookmark: a warm service gives no read to a revoked token after any call of a restore, also of one that stops', () => {
  const run = stops => fixture('cloudflare', 3, async at => {
    const service = await warmService(at);
    await upgraded(at);
    assert.equal(await service.read(), 200);
    await service.revoke();
    const seen = [];
    let landed = false;
    at.hooks.answer = (url, init) => {
      if (/time_travel\/restore/.test(url)) landed = true;
      return stops && landed && /UPDATE writer_authority|INSERT INTO writer_authority/.test(String(init?.body)) ? new Response('{}', { status: 500 }) : null;
    };
    at.hooks.after = async () => { seen.push(await service.read()); };
    const done = await back(at, 'bookmark', 1);
    seen.push(await service.read());
    assert.equal(done.code === 0, !stops, done.text);
    assert.ok(landed && seen.length > 5);
    assert.deepEqual([...new Set(seen)].sort(), [401, 503]);
  });
  return run(false).then(() => run(true));
});

for (const [host, from] of ways) {
  test(`${host}, ${from}: restore gives the rows of the copy with the next generation, writes off and the lost revoke as work`, () =>
    fixture(host, 3, async at => {
      const before = await at.live(digestsOf), oldRecord = at.read();
      await upgraded(at);
      await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
      for (const wrong of [undefined, 0, 2, 'unknown']) {
        const done = await unchanged(at, () => back(at, from, wrong));
        assert.equal(done.code, 2, done.text);
        assert.match(done.text, /that will be lost: 1\nRights that the store does not have now, .*\n {2}token a{64} of p in tenant t\n {2}token\.revoke: 1\n/);
        assert.match(done.text, /this cannot be undone/);
      }
      const done = await back(at, from, 1);
      assert.equal(done.code, 0, done.text);
      assert.ok(done.text.includes(`pagefeather manage revoke --tenant 't' --token-id '${TOKEN}' --provider ${host} --record '${at.path}'`), done.text);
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
        assert.match(done.text, /^start: .* '\/PATH\/OF\/OLDER\/PACKAGE\/management\/serve\.mjs'$/m);
        assert.ok(done.text.includes('PF_MANAGEMENT_GENERATION=2 ') && !done.text.includes('PF_MANAGEMENT_WRITES'));
        assert.notEqual(startCommand({ ...oldRecord, writes: true }), startCommand(record));
        assert.ok(!existsSync(record.storePath + '.restore') && !existsSync(record.storePath + '-wal'));
      }
      await nextSecond();
      await upgraded(at);
      await at.live(async db => {
        const as = generation => serviceStore({ storeId: record.storeId, generation })(sqliteDriver(db)).ready();
        await assert.rejects(as('1'), /wrong_store/, 'an earlier deploy or start command');
        await as('2');
      });
    }));

  test(`${host}, ${from}: a restore that stops leaves a store that the service refuses, and only the same command goes on`, () =>
    fixture(host, 3, async at => {
      const before = await at.live(digestsOf);
      await upgraded(at);
      await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
      const rename = at.directory + '/m.db.restore';
      if (host === 'local') at.edit(record => {
        // A stopped local run: the record is open, and the old file has no marker and no writer row.
        record.restore = { copy: nameOf(at)[1], from, count: 1, rights: [TOKEN_RIGHT], again: [],
          others: {}, generation: 2, phase: 'sent' };
        record.openRights = record.restore.rights;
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
        assert.match(stopped.text, /A new read shows that the store is closed/);
        at.hooks.answer = null;
      }
      await at.live(db => assert.ok(!db.prepare('SELECT * FROM schema_version').all().length && !db.prepare('SELECT * FROM writer_authority').all().length));
      for (const act of [...from === 'file' ? [() => back(at, 'bookmark', 1)] : [], () => at.run('restore', '--copy', 'x.db', '--from', from, '--confirm-lost-writes', '1'),
        () => at.run('upgrade', ...CONFIRM), () => at.run('install'), () => at.run('move-store'),
        () => at.run('revoke', '--tenant', 't', '--token-id', TOKEN), () => at.run('suspend', '--tenant', 't', '--site', 's')]) {
        const no = await unchanged(at, act);
        assert.equal(no.code, 2, no.text);
        assert.match(no.text, /A restore is not finished\. Run this command again: pagefeather manage restore --copy \S+ --from \S+ --confirm-lost-writes 1 --provider \S+ --record '/);
      }
      const copies = await at.run('copies');
      assert.match(copies.text, /A restore is not finished/);
      assert.ok(copies.text.includes(`--token-id '${TOKEN}'`), 'the list stays while the rows are gone');
      const done = await back(at, from, 1);
      assert.equal(done.code, 0, done.text);
      assert.ok(done.text.includes(`--token-id '${TOKEN}'`), 'the saved list is used');
      assert.deepEqual({ ...await at.live(digestsOf), writer_authority: 0 }, { ...before, writer_authority: 0 });
      assert.equal(at.read().generation, 2);
    }));

  test(`${host}, ${from}: a changed copy file, another store id and a name that is not in the record are refused`, () =>
    fixture(host, 3, async at => {
      await upgraded(at);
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

// An open restore from the bookmark, whose Time Travel call gave no good reply. landed: the call worked. This package
// starts none for a version 1 copy, so that one is made from a file restore that stopped after it closed the store.
async function stoppedBookmark(body, { landed = false, version = 3 } = {}) {
  await fixture('cloudflare', version, async at => {
    if (version === 1) at.edit(record => { record.writes = false; });
    const before = await at.live(digestsOf), up = await at.run('upgrade', ...CONFIRM);
    assert.equal(up.code, 0, up.text);
    if (version > 1) await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
    const count = version > 1 ? 1 : 'unknown';
    const lost = async url => url.includes('/time_travel/restore') ? new Response('{}', { status: 500 }) : null;
    at.hooks.answer = async (url, init) => {
      if (landed && url.includes('/time_travel/restore')) at.setStore(at.state.bookmarks.get(at.read().copies[0].bookmark.id));
      return lost(url, init);
    };
    if (version === 1) at.hooks.answer = (url, init) => String(init?.body).includes('DROP TABLE') ? new Response('{}', { status: 500 }) : null;
    const stop = await back(at, version === 1 ? 'file' : 'bookmark', count);
    assert.equal(stop.code, 3, stop.text);
    if (version > 1) assert.match(stop.text, /run the same command with --from file/);
    else {
      at.edit(record => { record.restore.from = 'bookmark'; });
      if (landed) at.setStore(at.state.bookmarks.get(at.read().copies[0].bookmark.id));
    }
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
  at.setStore(at.state.bookmarks.get(at.read().copies[0].bookmark.id));
  await at.live(db => { raw(db, 'late', 'x'); });
  assert.match((await unchanged(at, () => back(at, 'file', 1))).text, /not as this restore left it/);
  at.setStore(at.state.bookmarks.get(at.read().copies[0].bookmark.id));
  await at.live(db => { db.exec("DROP TRIGGER audit_update; UPDATE audit SET digest = 'other'"); });
  assert.match((await unchanged(at, () => back(at, 'file', 1))).text, /not as this restore left it/, 'the same sequence with another digest');
  at.setStore(closed);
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
  at.hooks.sleep = ms => ms === 15000 ? at.setStore(at.state.bookmarks.get(at.read().copies[0].bookmark.id)) : undefined;
  const late = await back(at, 'file', 1);
  assert.equal(late.code, 3, late.text);
  assert.deepEqual([at.read().restore.from, at.read().writes], ['file', false]);
  at.hooks.sleep = null;
  assert.equal((await back(at, 'file', 1)).code, 0);
}));

test('restore: a bookmark that can be too old is refused before the first write, and the file is named', () => fixture('cloudflare', 3, async at => {
  await upgraded(at);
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
    await upgraded(at);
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
  await upgraded(at);
  const now = at.bytes();
  at.hooks.sleep = async ms => { if (ms === 15000) at.setStore(now); };
  const done = await back(at, 'file', 0);
  assert.equal(done.code, 3, done.text);
  assert.ok(at.read().restore);
}));

test('restore: a file for a host with no bookmark, or a copy with none', () => fixture('bunny', 3, async at => {
  await upgraded(at);
  assert.match((await unchanged(at, () => back(at, 'bookmark', 0))).text, /has no D1 bookmark/);
}));

const OP = '11111111-1111-4111-8111-111111111111';
// Rights of the copy, for the tests of the list.
const RIGHTS = `INSERT INTO sites (tenant, id) VALUES ('t', 's2');
  INSERT INTO grants VALUES ('t', 'p', 's', 'sites.read'), ('t', 'p', 's2', 'sites.read'), ('t', 'p', NULL, 'sites.preflight');
  INSERT INTO enrollments VALUES ('t', 's', 'https://a.example', 1, 'active'), ('t', 's2', 'https://b.example', 1, 'active');
  INSERT INTO policies VALUES ('t', 's', 1, 1), ('t', 's2', 1, 1);
  INSERT INTO passkeys VALUES ('t', 's', 'Y3JlZA', 'p', 'k', 0, 0, 0, 1, 1), ('t', 's2', 'b3RoZXI', 'p', 'k', 0, 0, 0, 0, 1);
  INSERT INTO tokens (digest, tenant, principal, expires_at, revoked_at) VALUES ('${'b'.repeat(64)}', 't', 'p', 1, NULL),
    ('${'c'.repeat(64)}', 't', 'p', 9999999999999, 1), ('${'d'.repeat(64)}', 't', 'p', 9999999999999, NULL);`;
const S = ['--tenant', 't', '--site', 's'], S2 = ['--tenant', 't', '--site', 's2'], READ = ['--principal', 'p', '--action', 'sites.read'];
const LIST = [`token ${TOKEN} of p in tenant t`, 'grant p sites.read on t/s', 'grant p sites.preflight on the tenant t', 'passkey Y3JlZA of p on t/s',
  'active enrollment of t/s with admin origin https://a.example', 'policy of t/s: one person can confirm alone'];
const COMMANDS = [`revoke --tenant 't' --token-id '${TOKEN}'`, "grant remove --tenant 't' --site 's' --principal 'p' --action sites.read",
  "grant remove --tenant 't' --tenant-only --principal 'p' --action sites.preflight", "passkey revoke --tenant 't' --site 's' --credential 'Y3JlZA'",
  "suspend --tenant 't' --site 's'", "policy --tenant 't' --site 's' --self-confirm no"];
const takeAway = [['revoke', '--tenant', 't', '--token-id', TOKEN], ['grant remove', ...S, ...READ],
  ['grant remove', '--tenant', 't', '--tenant-only', '--principal', 'p', '--action', 'sites.preflight'],
  ['passkey revoke', ...S, '--credential', 'Y3JlZA'], ['suspend', ...S], ['policy', ...S, '--self-confirm', 'no']];
const all = async (at, commands) => { for (const command of commands) { const done = await at.run(...command); assert.equal(done.code, 0, done.text); } };
// The indented lines, and those of them after a mark in the text.
const items = (text, from = '') => text.slice(text.indexOf(from)).split('\n').filter(line => line.startsWith('  ')).map(line => line.slice(2));

for (const host of HOSTS) {
  test(`${host}: restore names each right that comes back by its last state, with its command, and work that can run again`, () =>
    fixture(host, 3, async at => {
      await upgraded(at);
      await all(at, [...takeAway, ['suspend', ...S2], ['resume', ...S2], ['grant remove', ...S2, ...READ], ['grant add', ...S2, ...READ], ['tenant add', '--tenant', 'hidden']]);
      await at.live(async db => assert.equal((await at.store(db).operations.expire({ claimId: newClaimId(), actor: 'test', operationId: OP, tenant: 't', site: 's' })).kind, 'won'));
      const ask = await unchanged(at, () => back(at, 'file'));
      assert.deepEqual(items(ask.text), [...LIST, `operation.expire t/s ${OP}`, 'token.revoke: 1', 'grant.remove: 3', 'passkey.disable: 1',
        'enrollment.suspended: 2', 'policy.set: 1', 'enrollment.resumed: 1', 'grant.add: 1', 'tenant.add: 1'], ask.text);
      const done = await back(at, 'file', 12);
      assert.equal(done.code, 0, done.text);
      const tail = ` --provider ${host} --record '${at.path}'${host === 'cloudflare' ? ' --account "$CLOUDFLARE_ACCOUNT_ID"' : ''}`;
      const wanted = LIST.map((name, i) => `${name}: pagefeather manage ${COMMANDS[i]}${tail}`);
      assert.deepEqual(items(done.text, 'restored: '), [...wanted, `operation.expire t/s ${OP}`], done.text);
      assert.doesNotMatch(done.text, NONE);
      const copies = await at.run('copies');
      assert.deepEqual(items(copies.text), [...wanted, `operation.expire t/s ${OP}`], copies.text);
    }, { seed: RIGHTS + `INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated, request, required_action, requester_token)
      VALUES ('${OP}', 't', 'p', 's', 'k', 'd', 'queued', 1, 1, '{}', 'sites.write', '${TOKEN}');` }));
}

test('restore: a passkey that waited in the copy waits again after a refuse, and the text names "passkey refuse"', () => fixture('local', 3, async at => {
  await upgraded(at);
  const refuse = () => at.run('passkey refuse', ...S, '--id', OP);
  assert.equal((await refuse()).code, 0);
  const done = await back(at, 'file', 1);
  assert.equal(done.code, 0, done.text);
  assert.match(done.text, /A passkey that waited then can be accepted again, also if it was refused after the copy\./);
  assert.match(done.text, /Passkeys that waited then wait again: "passkey pending" shows them, and "passkey refuse" ends one\./);
  assert.match(done.text, NONE);
  assert.match(done.text, /its "remove --delete-store" deletes the record and leaves the copies\. Before you run that, delete each copy with "copies --delete"/);
  assert.equal(await at.live(db => db.prepare('SELECT state FROM pending_registrations').get().state), 'pending');
}, { seed: `INSERT INTO registration_links VALUES ('${'e'.repeat(64)}', 't', 's', 'p', 1, 9999999999999, NULL);
  INSERT INTO pending_registrations VALUES ('${OP}', '${'e'.repeat(64)}', 't', 's', 'p', 'Y3JlZA', 'k', '123456', 0, 0, 0, 1, 9999999999999, 'pending');` }));

test('restore: a site add that was sent as an operation is in the list', () => fixture('local', 3, async at => {
  await upgraded(at);
  const claimId = newClaimId();
  const sent = await at.live(db => managementStore(sqliteDriver(db), { ...at.read(), commands: [SITE_ADD_SWITCH] }).operations.submit({ claimId,
    tenant: 't', site: 's9', key: 'k', request: siteAddRequest('s9'), action: 'sites.add', requesterDigest: TOKEN, ttl: 60000 }));
  assert.equal(sent.kind, 'won', JSON.stringify(sent));
  assert.deepEqual(items((await back(at, 'file')).text), [`site.add t/s9 ${claimId}`]);
}, { seed: "INSERT INTO grants VALUES ('t', 'p', NULL, 'sites.add');" }));

const NONE = /The compare of the tokens, grants, passkeys, enrollments and policies found no right that comes back\./, revokeLine = at => `token ${TOKEN} of p in tenant t: pagefeather manage revoke --tenant 't' --token-id '${TOKEN}' --provider local --record '${at.path}'`;
const revoke = at => all(at, [['revoke', '--tenant', 't', '--token-id', TOKEN]]);

test('restore: the text that no right comes back is only for a list that was compared and is empty', () => fixture('local', 3, async at => {
  await upgraded(at);
  await all(at, [['tenant add', '--tenant', 'new']]);
  const done = await back(at, 'file', 1);
  assert.equal(done.code, 0, done.text);
  assert.match(done.text, NONE);
}));

test('restore: a token that a cancelled store move ended is in the list', () => fixture('cloudflare', 3, async at => {
  await upgraded(at);
  at.hooks.answer = (url, init) => String(init?.body).includes('"writer.open"') ? new Response('{}', { status: 500 }) : null;
  assert.notEqual((await at.run('move-store')).code, 0);
  at.hooks.answer = null;
  await all(at, [['move-store', '--cancel']]);
  assert.ok(await at.live(db => db.prepare('SELECT revoked_at AS at FROM tokens').get().at), 'the move ended the token');
  const ask = await back(at, 'file');
  assert.match(ask.text, new RegExp(`^ {2}token ${TOKEN} of p in tenant t$`, 'm'));
}));

test('restore: a grant that the upgrade deleted comes back and is in the list, with no command for the older package', () => fixture('local', 3, async at => {
  await all(at, [['upgrade', ...CONFIRM, '--drop-reserved-grants']]);
  const done = await back(at, 'file', 0);
  assert.equal(done.code, 0, done.text);
  assert.deepEqual(items(done.text, 'restored: '), ['grant p sites.update on t/s: the older package cannot remove this grant. Remove it after the next upgrade']);
  assert.doesNotMatch(done.text, NONE);
}, { seed: grants(3, 'sites.update') }));

test('restore: with a broken audit chain after the copy the count is unknown, and each right of the copy is in the list', () => fixture('local', 3, async at => {
  await upgraded(at);
  await revoke(at);
  await all(at, [['tenant add', '--tenant', 'new']]);
  const good = at.bytes();
  for (const damage of ["DELETE FROM audit WHERE event = 'token.revoke'", "UPDATE audit SET event = 'tenant.add' WHERE event = 'token.revoke'"]) {
    writeFileSync(at.read().storePath, good);
    await at.live(db => {
      const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit'").all();
      db.exec(`${triggers.map(({ name }) => `DROP TRIGGER ${name};`).join('')} ${damage}; ${triggers.map(({ sql }) => sql + ';').join('')}`);
    });
    const ask = await unchanged(at, () => back(at, 'file', 1));
    assert.match(ask.text, /--confirm-lost-writes unknown\.$/);
    assert.deepEqual(items(ask.text), [`token ${TOKEN} of p in tenant t`]);
  }
  const done = await back(at, 'file', 'unknown');
  assert.match(done.text, /^Rights of a copy that may have been taken away after it:\n {2}token a/m);
  assert.doesNotMatch(done.text, NONE);
}));

test('restore: a second restore keeps the open list of the first, "copies" and "upgrade" print it, and only a read of the store ends it', () => fixture('local', 3, async at => {
  await upgraded(at);
  await revoke(at);
  assert.equal((await back(at, 'file', 1)).code, 0);
  const second = await back(at, 'file', 0);
  assert.equal(second.code, 0, second.text);
  assert.deepEqual(items(second.text, 'restored: '), [revokeLine(at)]);
  assert.doesNotMatch(second.text, NONE);
  assert.deepEqual(items((await at.run('copies')).text), [revokeLine(at)]);
  const good = at.bytes();
  writeFileSync(at.read().storePath, 'not a store');
  const unread = await at.run('copies');
  assert.match(unread.text, /The store was not read, so the next list is the one of the last read/);
  assert.deepEqual(items(unread.text), [revokeLine(at)]);
  writeFileSync(at.read().storePath, good);
  await nextSecond();
  assert.ok((await upgraded(at)).text.includes('  ' + revokeLine(at)));
  await revoke(at);
  assert.deepEqual(items((await at.run('copies')).text), []);
  assert.equal(at.read().openRights, undefined);
}));

test('restore: the list is in the record before the load, and is printed before the record says that the restore ended', () => fixture('cloudflare', 3, async at => {
  await upgraded(at);
  await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
  let saved;
  at.hooks.before = (url, init) => { if (String(init?.body).includes('DELETE FROM')) saved ??= at.read().openRights; };
  let printed;
  at.hooks.line = line => { if (line.includes('--token-id')) printed ??= at.read().restore?.count; };
  assert.equal((await back(at, 'file', 1)).code, 0);
  assert.deepEqual([saved, printed], [[TOKEN_RIGHT], 1]);
}));

test('restore: a lost event with a word of another form is not printed', () => fixture('local', 3, async at => {
  await upgraded(at);
  await at.live(async db => {
    const row = { claim_id: newClaimId(), event: 'x\u001b[2J', tenant: 't', site: null, subject: 's', actor: 'a' };
    db.prepare(`INSERT INTO audit (claim_id, event, tenant, site, subject, actor, at, digest, previous)
      SELECT ?, ?, ?, ?, ?, ?, 1, ?, (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)`).run(...Object.values(row), await auditDigest(row));
  });
  assert.deepEqual(items((await back(at, 'file')).text), ['(a word of another form): 1']);
}));

test('restore: a token that ended by its time is no right, and every page of the rights is read', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(oldSchema(3) + `INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p');
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1203)
      INSERT INTO tokens (digest, tenant, principal, expires_at) SELECT printf('%064x', i), 't', 'p', CASE i WHEN 7 THEN 1 ELSE 9999999999999 END FROM n`);
    const found = [...(await rightsOf(sqliteDriver(db))).values()];
    assert.equal(found.length, 1202);
    assert.ok(!found.some(({ id }) => id.endsWith('0007')));
  } finally { db.close(); }
});

test('restore: a right that is known to come back stays known, and a word that this package does not know gets no command', () => {
  const record = {}, other = { ...TOKEN_RIGHT, id: 'b' };
  mergeRights(record, [TOKEN_RIGHT, { ...other, maybe: true }]);
  mergeRights(record, [{ ...TOKEN_RIGHT, maybe: true }, other]);
  assert.deepEqual(record.openRights, [TOKEN_RIGHT, other]);
  const grant = (action, site) => rightCommand({ kind: 'grant', tenant: 't', site, principal: 'p', action }, true);
  assert.deepEqual([grant('old.word', 's'), grant('old.word', null), grant('sites.write', null)], [null, null, null]);
  assert.match(grant('sites.write', 's'), /^grant remove --tenant 't' --site 's' .* sites\.write$/);
  assert.match(rightCommand({ kind: 'grant', tenant: 't', site: 's', principal: 'p', action: 'old.word' }, false), /old\.word$/);
});

for (const host of HOSTED) test(`${host}: a restore that starts after the first look at the record still stops a command that writes`, () => fixture(host, 3, async at => {
  await upgraded(at);
  const start = () => at.edit(record => { record.restore = { copy: nameOf(at)[1], from: 'file', count: 0 }; });
  at.hooks.env = Object.defineProperties({}, Object.fromEntries(Object.entries(environments[host])
    .map(([key, value]) => [key, { enumerable: true, get() { start(); return value; } }])));
  const no = await at.run('revoke', '--tenant', 't', '--token-id', TOKEN);
  assert.deepEqual([no.code, /A restore is not finished/.test(no.text)], [2, true], no.text);
}));

// ---- the identity of a right, and the store that it is read from (G3 to G6) ----
const rightLines = text => items(text, 'Take away each right');
const mineOf = at => ` --provider local --record '${at.path}'`;

test('restore: an enrollment with another admin origin is another right, and its command is "suspend"', () => fixture('local', 3, async at => {
  await upgraded(at);
  await all(at, [['enroll', ...S, '--admin-origin', 'https://new.example']]);
  const ask = await unchanged(at, () => back(at, 'file')), had = /^At the count of 20\S+Z the store had admin origin https:\/\/new\.example for t\/s\.$/gm;
  assert.equal(ask.text.match(had)?.length, 1, ask.text);
  const done = await back(at, 'file', 1);
  assert.equal(done.code, 0, done.text);
  assert.equal(done.text.match(had)?.length, 1, done.text);
  assert.ok(!readFileSync(at.path, 'utf8').includes('new.example'), 'the origin is only told');
  const line = `active enrollment of t/s with admin origin https://a.example: pagefeather manage suspend --tenant 't' --site 's'${mineOf(at)}`;
  assert.match(done.text, STAY);
  assert.deepEqual(rightLines(done.text), [line]);
  assert.deepEqual(rightLines((await at.run('copies')).text), [line], 'the site is still active with the old origin');
  await nextSecond();
  assert.ok((await upgraded(at)).text.includes(line));
  await all(at, [['enroll', ...S, '--admin-origin', 'https://new.example']]);
  assert.deepEqual(rightLines((await at.run('copies')).text), []);
  assert.equal(at.read().openRights, undefined);
  assert.doesNotMatch((await at.run('copies')).text, STAY);
}, { seed: RIGHTS }));

test('restore: a right is in one of the two lists of the record, and a restore that changed nothing gives both lists back', () => fixture('local', 3, async at => {
  const record = { openRights: [{ ...TOKEN_RIGHT, maybe: true }], settledRights: [TOKEN_RIGHT, { ...TOKEN_RIGHT, id: 'b' }] };
  mergeRights(record, []);
  assert.deepEqual(record, { openRights: [{ ...TOKEN_RIGHT, maybe: true }], settledRights: [{ ...TOKEN_RIGHT, id: 'b' }] });
  await upgraded(at);
  at.edit(record => { record.settledRights = [TOKEN_RIGHT]; });
  await revoke(at);
  const before = at.read();
  // A write that lands after the count.
  at.hooks.line = line => {
    if (!line.startsWith('Writes after the copy')) return;
    const db = new DatabaseSync(at.read().storePath);
    try { raw(db, 'grant.add', 'p:sites.read'); } finally { db.close(); }
  };
  const no = await back(at, 'file', 1);
  at.hooks.line = null;
  assert.deepEqual([no.code, /A write came after the count/.test(no.text)], [2, true], no.text);
  assert.deepEqual([at.read().openRights, at.read().settledRights], [before.openRights, before.settledRights]);
  // A record that has a right in both lists: the open one stays as it is.
  at.edit(record => { Object.assign(record, { generation: 2, openRights: [{ ...TOKEN_RIGHT, maybe: true }], settledRights: [TOKEN_RIGHT] }); });
  await at.live(db => db.exec('UPDATE tokens SET revoked_at = NULL'));
  assert.match((await at.run('copies')).text, /The store went back/);
  assert.deepEqual([at.read().openRights, at.read().settledRights], [[{ ...TOKEN_RIGHT, maybe: true }], undefined]);
}));

test('restore: a store of the same generation that has the admin origin of the copy again gives no words of an origin', () => fixture('local', 3, async at => {
  await upgraded(at);
  await all(at, [enrollB]);
  assert.equal((await back(at, 'file', 1)).code, 0);
  const restored = at.bytes();
  await olderSet(at, 'active', B);
  await at.run('copies');
  putBack(at, restored);
  const done = await back(at, 'file', 0);
  assert.equal(done.code, 0, done.text);
  noOrigin(done.text);
  assert.doesNotMatch(done.text, /had admin origin/);
  assert.equal(rightLines(done.text).length, 1);
  await suspendAll(at);
}, { seed: ENROLLED }));

// Each command that a message prints is run as it is printed. The words are split by the rules of a shell for plain
// text, '...', \' and "$NAME". Text that a shell can read in another way is an error.
const shellWords = (line, env) => {
  const words = [''], parts = line.match(/ +|[\w.\/:=@%+,-]+|'[^']*'|\\'|"\$[A-Z_]+"/g) ?? [];
  assert.equal(parts.join(''), line, 'text that is not plain');
  for (const part of parts) {
    if (part[0] === ' ') words.push('');
    else words[words.length - 1] += part[0] === "'" ? part.slice(1, -1) : part === "\\'" ? "'" : part[0] === '"' ? env[part.slice(2, -1)] : part;
  }
  return words;
};
test('the words of a printed command are the words that a shell gives', () => {
  const line = `pagefeather manage a --x 'b c' --y 'd'\\''e  f' --z "$HOME" --w '$HOME \`g\` ; "h"'`;
  const words = execFileSync('sh', ['-c', `pagefeather() { printf '%s\\0' "$@"; }\n${line}`],
    { env: { HOME: '/i j' }, encoding: 'utf8' }).split('\0').slice(0, -1);
  assert.deepEqual(shellWords(line, { HOME: '/i j' }), ['pagefeather', ...words]);
  for (const bad of ['a $HOME', 'a;b', 'a `b`', 'a "b"', "a 'b", 'a*', 'a > b', 'a\nb']) assert.throws(() => shellWords(bad, {}), bad);
});
const STAY = /^If a site of the list must stay in use, do not suspend it: "enroll" it with the admin origin that is right now\./m;
const printedIn = text => text.match(/pagefeather manage .*? --record '[^']*'(?: --account "\$CLOUDFLARE_ACCOUNT_ID")?/g) ?? [];
const asPrinted = (at, command, more = '') => {
  const [program, verb, ...words] = shellWords(command + more, environments[at.read().provider]);
  assert.deepEqual([program, verb], ['pagefeather', 'manage']);
  return at.exec(...words);
};
const oneOf = (text, words) => {
  const found = printedIn(text).filter(line => line.startsWith('pagefeather manage ' + words));
  assert.equal(found.length, 1, text);
  return found[0];
};
// The restore that a text names: it asks for the count, and then goes on with the count that it prints.
const goBack = async (at, text) => {
  const command = oneOf(text, 'restore '), ask = await asPrinted(at, command);
  assert.equal(ask.code, 2, ask.text);
  const done = await asPrinted(at, command, / --confirm-lost-writes \S+(?=\.$)/.exec(ask.text)[0]);
  assert.equal(done.code, 0, done.text);
  return done.text;
};
const siteOf = at => at.live(db => { const row = db.prepare("SELECT state, admin_origin FROM enrollments WHERE tenant = 't' AND site = 's'").get(); return `${row.state} ${row.admin_origin}`; });
// A change with the older package, which works on the older store.
const olderSet = (at, state, adminOrigin) => at.live(async db => {
  const { enrollments } = at.store(db), { revision } = await enrollments.get('t', 's');
  assert.equal((await enrollments.set({ claimId: newClaimId(), actor: 'test', tenant: 't', site: 's', adminOrigin, state, expectedRevision: revision })).kind, 'won');
});
const noOrigin = text => {
  assert.equal(printedIn(text).some(line => /manage (enroll|resume) /.test(line)), false, text);
  assert.doesNotMatch(text, /had admin origin https:\/\/a\.example/);
};
const A = 'https://a.example', B = 'https://b.example', ENROLLED = `INSERT INTO enrollments VALUES ('t', 's', '${A}', 1, 'active');`;
const enrollB = ['enroll', ...S, '--admin-origin', B];
// The next upgrade, and then each printed "suspend".
async function suspendAll(at) {
  await nextSecond();
  const { text } = await upgraded(at);
  noOrigin(text);
  const commands = printedIn(text).filter(line => line.startsWith('pagefeather manage suspend '));
  assert.ok(commands.length, text);
  for (const command of commands) assert.equal((await asPrinted(at, command)).code, 0);
  assert.match(await siteOf(at), /^suspended /);
  const after = await at.run('copies');
  assert.doesNotMatch(after.text, /active enrollment/);
}

for (const host of HOSTS) {
  test(`${host}: no list after a store that went back names an old admin origin as the one to put back`, () => fixture(host, 3, async at => {
    const early = at.bytes();
    await upgraded(at);
    await all(at, [enrollB]);
    const first = await back(at, 'file', 1);
    assert.match(first.text, /the store had admin origin https:\/\/b\.example for t\/s\./);
    noOrigin(first.text);
    await olderSet(at, 'active', B);
    noOrigin((await at.run('copies')).text);
    assert.equal(at.read().openRights, undefined);
    await nextSecond();
    noOrigin((await upgraded(at)).text);
    putBack(at, early);
    const seen = await at.run('copies');
    noOrigin(seen.text);
    assert.match(rightLines(seen.text).join('\n'), /with admin origin https:\/\/a\.example: pagefeather manage suspend /);
    const done = await goBack(at, seen.text);
    noOrigin(done);
    assert.doesNotMatch(done, /had admin origin/, 'the store went back');
    assert.equal(await siteOf(at), `active ${B}`);
    // The site must stay in use: the operator gives the origin, after the upgrade.
    await nextSecond();
    assert.match((await upgraded(at)).text, STAY);
    await all(at, [enrollB]);
    assert.equal(await siteOf(at), `active ${B}`);
    await suspendAll(at);
  }, { seed: ENROLLED }));

  test(`${host}: a site that was suspended after its admin origin changed is suspended after the printed commands`, () => fixture(host, 3, async at => {
    const early = at.bytes();
    await upgraded(at);
    await all(at, [enrollB]);
    assert.equal((await back(at, 'file', 1)).code, 0);
    await olderSet(at, 'active', B);
    await at.run('copies');
    await nextSecond();
    await upgraded(at);
    await all(at, [['suspend', ...S]]);
    const again = await back(at, 'file', 'unknown'), count = /--confirm-lost-writes (\d+)\.$/.exec(again.text)?.[1];
    const done = await back(at, 'file', count);
    assert.equal(done.code, 0, done.text);
    noOrigin(done.text);
    assert.doesNotMatch(done.text, /had admin origin/, 'the store had no active enrollment');
    putBack(at, early);
    const seen = await at.run('copies');
    noOrigin(seen.text);
    assert.match(rightLines(seen.text).join('\n'), /: pagefeather manage suspend /);
    noOrigin(await goBack(at, seen.text));
    await suspendAll(at);
  }, { seed: ENROLLED }));

  for (const [name, change] of [['a later "suspend"', ['suspend', ...S]], ['a later admin origin', ['enroll', ...S, '--admin-origin', 'https://c.example']]]) {
    test(`${host}: a settled enrollment with ${name} gets "suspend" when the store goes back`, () => fixture(host, 3, async at => {
      const early = at.bytes();
      await upgraded(at);
      await all(at, [enrollB]);
      assert.equal((await back(at, 'file', 1)).code, 0);
      await olderSet(at, 'active', B);
      await at.run('copies');
      assert.equal(at.read().settledRights.length, 1);
      await nextSecond();
      await upgraded(at);
      await all(at, [change]);
      putBack(at, early);
      const seen = await at.run('copies');
      noOrigin(seen.text);
      assert.match(rightLines(seen.text).join('\n'), /: pagefeather manage suspend /);
      assert.equal(at.read().settledRights, undefined, 'an open right is not a settled one');
      noOrigin(await goBack(at, seen.text));
      await suspendAll(at);
    }, { seed: ENROLLED }));
  }

  test(`${host}: with an unknown count no admin origin is told, and the command is "suspend"`, () => fixture(host, 3, async at => {
    await upgraded(at);
    await all(at, [enrollB]);
    await at.live(db => {
      const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit'").all();
      db.exec(`${triggers.map(({ name }) => `DROP TRIGGER ${name};`).join('')} UPDATE audit SET subject = 'x' WHERE event = 'enrollment.active'; ${triggers.map(({ sql }) => sql + ';').join('')}`);
    });
    const done = await back(at, 'file', 'unknown');
    assert.equal(done.code, 0, done.text);
    noOrigin(done.text);
    assert.doesNotMatch(done.text, /had admin origin/);
    assert.match(rightLines(done.text).join('\n'), /with admin origin https:\/\/a\.example: pagefeather manage suspend /);
    await suspendAll(at);
  }, { seed: ENROLLED }));

  test(`${host}: "remove --delete-store" and "install" start again with a store that works and that no earlier service can use`, () => fixture(host, 3, async at => {
    const early = at.bytes();
    await upgraded(at);
    const services = [await warmService(at)];
    assert.equal(await services[0].read(), 200, 'control');
    const ask = await back(at, 'file');
    assert.equal((await back(at, 'file', /--confirm-lost-writes (\S+)\.$/.exec(ask.text)[1])).code, 0);
    assert.equal((await at.run('copies', '--delete', nameOf(at)[1])).code, 0);
    await nextSecond();
    await upgraded(at);
    services.push(await warmService(at));
    assert.equal(await services[1].read(), 200, 'control');
    assert.equal((await at.run('copies', '--delete', nameOf(at)[1])).code, 0);
    const { storeId, generation } = at.read();
    assert.equal(generation, 2);
    putBack(at, early);
    const { text } = await at.run('copies'), way = oneOf(text, 'remove --delete-store');
    assert.match(text, /After it, run "install"\./);
    const gone = await asPrinted(at, way);
    assert.equal(gone.code, 0, gone.text);
    const again = await at.run('install', ...host === 'local' ? ['--port', String(at.port)] : []);
    assert.equal(again.code, 0, again.text);
    assert.notEqual(at.read().storeId, storeId);
    assert.equal(at.read().generation, 1);
    if (host !== 'local') { const status = await at.run('status'); assert.equal(status.code, 0, status.text); }
    await all(at, [['tenant add', '--tenant', 'new']]);
    assert.deepEqual(await at.live(db => ({ ...db.prepare('SELECT store_id, generation, phase FROM writer_authority').get() })), { store_id: at.read().storeId, generation: 1, phase: 'active' });
    assert.equal(await at.live(db => db.prepare("SELECT count(*) AS n FROM tenants WHERE id = 'new'").get().n), 1);
    for (const service of services) {
      await assert.rejects(service.named);
      assert.notEqual(await service.read(), 200);
    }
    assert.doesNotMatch((await at.run('copies')).text, /went back|no writer row/);
  }));
}

for (const host of HOSTED) test(`${host}: a database whose delete was not proven keeps the generation, "install" says why it stops, and its way on works`, () => fixture(host, 3, async at => {
  await upgraded(at);
  assert.equal((await back(at, 'file', 0)).code, 0);
  assert.equal((await at.run('copies', '--delete', nameOf(at)[1])).code, 0);
  const { storeId, generation } = at.read();
  at.state.databases.clear();
  assert.equal((await at.run('remove', '--delete-store')).code, 3);
  const accepted = await at.run('remove', '--delete-store', '--accept-unproven-delete', 'database');
  assert.equal(accepted.code, 3, accepted.text);
  assert.deepEqual([at.read().storeId, at.read().generation], [storeId, generation]);
  for (let i = 0; i < 2; i++) {
    const no = await at.run('install');
    assert.equal(no.code, 2, no.text);
    assert.match(no.text, /The new store has no writer row: only a store of writer generation 1 gets one, and the record has 2\. .* Run "remove --delete-store", and then "install"\./);
    assert.equal(at.read().store.setUp, undefined);
  }
  const gone = await at.run('remove', '--delete-store');
  assert.match(gone.text, /^removed: database /m);
  assert.equal((await at.run('install')).code, 0);
  assert.equal((await at.run('status')).code, 0);
}));

for (const version of [2, 3]) test(`local: a version ${version} store with no writer row and no copy has a way on that works, also when the lists see it`, () => fixture('local', version, async at => {
  const { storePath } = at.read(), none = () => at.live(db => db.exec('DELETE FROM writer_authority'));
  await none();
  at.edit(record => { record.settledRights = [TOKEN_RIGHT]; });
  const record = at.read();
  for (const [verb, ...args] of [['copies'], ['upgrade', ...CONFIRM]]) {
    writeFileSync(at.path, JSON.stringify(record));
    const { code, text } = await at.run(verb, ...args);
    assert.equal(code, verb === 'copies' ? 0 : 2, text);
    assert.match(text, /The store has no writer row\. An older package leaves it so/);
    assert.doesNotMatch(text, /it goes on|manage remove --delete-store/);
    oneToken(text);
  }
  const { text } = await at.run('upgrade', ...CONFIRM);
  // The check of the owner stays.
  assert.match((await at.run('remove', '--delete-store')).text, /is not the store of this record/);
  const kept = await asPrinted(at, oneOf(text, 'remove'));
  assert.deepEqual([kept.code, kept.text.includes(`kept: the store database ${storePath}`)], [0, true], kept.text);
  const files = [.../ and all of these: (.*?) Then run "install"\./.exec(text)[1].matchAll(/'([^']*)'/g)].map(([, file]) => file);
  assert.deepEqual(files, [storePath, ...['-wal', '-shm', '-journal'].map(end => storePath + end), at.path]);
  for (const file of files) await rm(file, { force: true });
  assert.equal((await at.run('install', '--port', String(at.port))).code, 0);
  await all(at, [['tenant add', '--tenant', 'new']]);
}));

test('restore: a store that is not the one of the record takes no item out of the list', () => fixture('local', 3, async at => {
  await upgraded(at);
  await revoke(at);
  // Generation 1, and the token is revoked in it.
  const earlier = at.bytes(), { storePath } = at.read();
  assert.equal((await back(at, 'file', 1)).code, 0);
  const good = at.bytes(), kept = at.read().openRights;
  const empty = new DatabaseSync(':memory:'), old = new DatabaseSync(':memory:');
  try {
    empty.exec('CREATE TABLE x (y)');
    old.exec(oldSchema(1));
    for (const bytes of [null, bytesOf(empty), earlier, bytesOf(old)]) {
      if (bytes) writeFileSync(storePath, bytes); else unlinkSync(storePath);
      const { text } = await at.run('copies');
      assert.match(text, bytes === earlier ? /The store went back to an earlier state/ : /The store was not read, so the next list is the one of the last read/);
      assert.deepEqual(rightLines(text), [revokeLine(at)]);
      assert.deepEqual(at.read().openRights, kept);
      assert.equal(existsSync(storePath), bytes !== null, 'a missing store is not made');
      if (!bytes) writeFileSync(storePath, '', { mode: 0o600 });
    }
  } finally { empty.close(); old.close(); }
  writeFileSync(storePath, good);
  assert.doesNotMatch((await at.run('copies')).text, /was not read/, 'control');
}));

test('restore: an empty hosted database takes no item out of the list', () => fixture('bunny', 3, async at => {
  await upgraded(at);
  await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
  assert.equal((await back(at, 'file', 1)).code, 0);
  const empty = new DatabaseSync(':memory:');
  try { empty.exec('CREATE TABLE x (y)'); at.setStore(bytesOf(empty)); } finally { empty.close(); }
  assert.match((await at.run('copies')).text, /The store was not read, so the next list/);
  assert.equal(at.read().openRights.length, 1);
}));

test('bunny: the fake server ends a transaction that a refused read left open', () => fixture('bunny', 3, async at => {
  const driver = db => bunnyDriver({ endpoint: 'https://x.lite.bunnydb.net/v2/pipeline', token: 'x', fetcher: async (url, init) => Response.json(pipeline(db, JSON.parse(init.body))) });
  await at.live(async db => {
    await assert.rejects(driver(db).read({ sql: 'SELECT * FROM not_there', params: [] }));
    assert.equal((await driver(db).read({ sql: 'SELECT count(*) AS n FROM tenants', params: [] })).rows[0].n, 1);
  });
}));

test('restore: a list that cannot be read again at the end of a restore is kept, and the text says so', () => fixture('cloudflare', 3, async at => {
  await upgraded(at);
  await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
  // Only the read of the list asks for the version in this way.
  at.hooks.answer = (url, init) => String(init?.body).includes('SELECT 1 AS n FROM sqlite_master') ? new Response('{}', { status: 500 }) : null;
  const done = await back(at, 'file', 1);
  assert.equal(done.code, 0, done.text);
  assert.match(done.text, /^The store was not read, so the next list is the one of the last read\.$/m);
  assert.deepEqual(at.read().openRights, [TOKEN_RIGHT]);
}));

test('restore: a version 1 store ends an item only after a restore of a version 1 copy', () => fixture('local', 1, async at => {
  await upgraded(at);
  assert.equal((await back(at, 'file', 'unknown')).code, 0);
  assert.deepEqual(at.read().openRights, [{ ...TOKEN_RIGHT, maybe: true }]);
  await at.live(db => db.exec('UPDATE tokens SET revoked_at = 1'));
  const version = change => at.edit(record => { record.restored.version = change; });
  version(3);
  assert.match((await at.run('copies')).text, /The store was not read/);
  version(1);
  assert.doesNotMatch((await at.run('copies')).text, /The store was not read/);
  assert.equal(at.read().openRights, undefined);
}));

test('restore: the work that can run again stays when a later count cannot be made', () => fixture('cloudflare', 3, async at => {
  await upgraded(at);
  await at.live(db => { raw(db, 'operation.expire', OP); raw(db, 'tenant.add', 'x', null); });
  // A chain that counts: the digests of these rows are right.
  await at.live(async db => {
    db.exec('DROP TRIGGER audit_update');
    let previous = db.prepare('SELECT previous FROM audit WHERE claim_id LIKE ? ORDER BY seq LIMIT 1').get('claim-%').previous;
    for (const row of db.prepare('SELECT * FROM audit WHERE claim_id LIKE ? ORDER BY seq').all('claim-%')) {
      const digest = await auditDigest({ ...row, previous });
      db.prepare('UPDATE audit SET digest = ?, previous = ? WHERE seq = ?').run(digest, previous, row.seq);
      previous = digest;
    }
  });
  at.hooks.answer = (url, init) => String(init?.body).includes('DELETE FROM') ? new Response('{}', { status: 500 }) : null;
  const first = await back(at, 'file', 2);
  assert.equal(first.code, 3, first.text);
  at.hooks.answer = url => url.endsWith('/query') ? new Response('{}', { status: 500 }) : null;
  const ask = await back(at, 'file');
  assert.match(ask.text, /--confirm-lost-writes unknown/);
  assert.ok(items(ask.text).includes(`operation.expire t/s ${OP}`) && items(ask.text).includes('tenant.add: 1'), ask.text);
  at.hooks.answer = null;
}));

test('restore: the work of an earlier restore stays in the list of a later one', () => fixture('local', 3, async at => {
  await upgraded(at);
  const claimId = newClaimId(), work = `site.add t/s9 ${claimId}`;
  await at.live(db => managementStore(sqliteDriver(db), { ...at.read(), commands: [SITE_ADD_SWITCH] }).operations.submit({ claimId,
    tenant: 't', site: 's9', key: 'k', request: siteAddRequest('s9'), action: 'sites.add', requesterDigest: TOKEN, ttl: 60000 }));
  await all(at, [['policy', ...S, '--self-confirm', 'no']]);
  assert.equal((await back(at, 'file', 2)).code, 0);
  // Now a restore that cannot count. It says what the first one found.
  const good = at.bytes();
  writeFileSync(at.read().storePath, 'broken');
  const ask = await back(at, 'file');
  assert.match(ask.text, /--confirm-lost-writes unknown/);
  assert.match(ask.text, /^Other lost writes, from an earlier count:\n  policy\.set: 1$/m);
  assert.ok(items(ask.text).includes(work), ask.text);
  writeFileSync(at.read().storePath, good);
  await nextSecond();
  await upgraded(at);
  const second = await back(at, 'file', 0);
  assert.equal(second.code, 0, second.text);
  assert.deepEqual(items(second.text, 'restored: ').slice(1), [work]);
  assert.match(second.text, /in this restore or an earlier one/);
  assert.deepEqual(items((await at.run('copies')).text).slice(1), [work]);
  assert.equal(at.read().restored.again.length, 1, 'one time');
}, { seed: `${RIGHTS} INSERT INTO grants VALUES ('t', 'p', NULL, 'sites.add');` }));

test('restore: a passkey that is off stays in the list until it is revoked', () => fixture('local', 3, async at => {
  const name = 'passkey b3RoZXI of p on t/s2: ', revokeOff = ['passkey revoke', ...S2, '--credential', 'b3RoZXI'];
  await upgraded(at);
  await all(at, [revokeOff, ['passkey revoke', ...S, '--credential', 'Y3JlZA']]);
  const done = await back(at, 'file', 2);
  assert.equal(done.code, 0, done.text);
  const off = `${name}it is off, and the older package cannot revoke a passkey that is off. Do not turn it on. Revoke it after the next upgrade`;
  const on = `passkey Y3JlZA of p on t/s: pagefeather manage passkey revoke --tenant 't' --site 's' --credential 'Y3JlZA'${mineOf(at)}`;
  assert.deepEqual(rightLines(done.text), [on, off]);
  // Off with no audit row of a revoke, as a store move makes it: an operator can turn it on again.
  await at.live(db => db.exec("UPDATE passkeys SET enabled = 0 WHERE credential_id = 'Y3JlZA'"));
  assert.deepEqual(rightLines((await at.run('copies')).text), [off.replace(name, 'passkey Y3JlZA of p on t/s: '), off]);
  await nextSecond();
  assert.deepEqual(rightLines((await upgraded(at)).text), [on, `${name}pagefeather manage passkey revoke --tenant 't' --site 's2' --credential 'b3RoZXI'${mineOf(at)}`]);
  await all(at, [revokeOff]);
  assert.deepEqual(rightLines((await at.run('copies')).text), [on]);
  await at.live(db => db.exec("DELETE FROM passkeys WHERE credential_id = 'Y3JlZA'"));
  assert.deepEqual(rightLines((await at.run('copies')).text), []);
}, { seed: RIGHTS }));

// ---- a store that goes back to an earlier state after a restore (H2) ----
const putBack = (at, bytes) => at.read().provider === 'local' ? writeFileSync(at.read().storePath, bytes) : at.setStore(bytes);
const revokeRow = at => at.live(async db => assert.equal((await at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN })).kind, 'won'));
const tokenLine = new RegExp(`^token ${TOKEN} of p in tenant t: pagefeather manage revoke `);
const oneToken = text => { const lines = rightLines(text); assert.deepEqual([lines.length, tokenLine.test(lines[0])], [1, true], text); };
for (const [host, from] of ways) {
  test(`${host}, ${from}: a store of an earlier generation that comes back after the revokes gives an unknown count and the rights again`, () => fixture(host, 3, async at => {
    const early = at.bytes();
    await upgraded(at);
    await revokeRow(at);
    assert.equal((await back(at, from, 1)).code, 0);
    await revokeRow(at);
    assert.deepEqual(rightLines((await at.run('copies')).text), []);
    assert.deepEqual([at.read().openRights, at.read().settledRights], [undefined, [TOKEN_RIGHT]]);
    // A late Time Travel call, or a store file or a database that is put back.
    putBack(at, early);
    const line = `restore ${nameOf(at).join(' ')} --from file --provider ${host}`;
    const record = at.read();
    for (const verb of [['copies'], ['upgrade', ...CONFIRM]]) {
      writeFileSync(at.path, JSON.stringify(record));
      const { code, text } = await at.run(...verb);
      assert.equal(code, verb[0] === 'copies' ? 0 : 2, text);
      assert.match(text, /The store went back to an earlier state: it has writer generation 1, and the record has 2\./);
      assert.ok(text.includes(line), text);
      assert.doesNotMatch(text, /The store was not read/);
      oneToken(text);
      assert.deepEqual([at.read().openRights, at.read().settledRights], [[TOKEN_RIGHT], undefined]);
    }
    sameBytes(at.bytes(), early, 'the store was changed');
    const ask = await unchanged(at, () => back(at, from, 0));
    assert.match(ask.text, /does not match\. .*--confirm-lost-writes unknown\.$/);
    assert.match(ask.text, /its writer generation is not the one of the record/);
    assert.deepEqual(items(ask.text), [LIST[0]]);
    const done = await back(at, from, 'unknown');
    assert.equal(done.code, 0, done.text);
    oneToken(done.text);
    assert.doesNotMatch(done.text, NONE);
    await revokeRow(at);
    assert.deepEqual(rightLines((await at.run('copies')).text), []);
  }));

  test(`${host}, ${from}: a store of the same generation that comes back after the revokes gives the rights again`, () => fixture(host, 3, async at => {
    await upgraded(at);
    await revokeRow(at);
    assert.equal((await back(at, from, 1)).code, 0);
    const restored = at.bytes();
    await revokeRow(at);
    await at.run('copies');
    putBack(at, restored);
    const ask = await unchanged(at, () => back(at, from));
    assert.match(ask.text, /Writes after the copy that will be lost: 0$/m);
    assert.match(ask.text, /^Rights that an earlier restore gave back/m);
    assert.deepEqual(items(ask.text), [LIST[0]]);
    const done = await back(at, from, 0);
    assert.equal(done.code, 0, done.text);
    assert.doesNotMatch(done.text, NONE);
    oneToken(done.text);
    assert.deepEqual(at.read().openRights, [{ ...TOKEN_RIGHT, maybe: true }]);
    // The revoke is there again, and a new restore knows that the right comes back.
    await revokeRow(at);
    await at.run('copies');
    assert.equal((await back(at, from, 1)).code, 0);
    assert.deepEqual(at.read().openRights, [TOKEN_RIGHT]);
  }));
}

for (const [host, from] of ways.slice(1)) test(`${host}, ${from}: a restore that stopped keeps the count and the rights that it found first`, () => fixture(host, 3, async at => {
  await upgraded(at);
  await revokeRow(at);
  const part = from === 'file' ? 'ALTER TABLE|CREATE TRIGGER' : 'UPDATE writer_authority';
  at.hooks.answer = (url, init) => new RegExp(part).test(String(init?.body)) ? new Response('{}', { status: 500 }) : null;
  assert.equal((await back(at, from, 1)).code, 3);
  // One read that fails is no reason to lose the count.
  let once = true;
  at.hooks.answer = (url, init) => {
    if (!once || !/sqlite_master/.test(String(init?.body))) return null;
    once = false;
    return new Response('{}', { status: 500 });
  };
  const ask = await back(at, from);
  assert.equal(once, false);
  assert.match(ask.text, /--confirm-lost-writes 1\.$/);
  assert.deepEqual(items(ask.text).slice(0, 1), [LIST[0]]);
  assert.equal((await back(at, from, 1)).code, 0);
  assert.deepEqual(at.read().openRights, [TOKEN_RIGHT]);
}));

test('restore: the rights that are settled stay in the record without a copy, and a token leaves it when it ends', () => fixture('local', 3, async at => {
  const early = at.bytes();
  await upgraded(at);
  await revoke(at);
  assert.equal((await back(at, 'file', 1)).code, 0);
  await revokeRow(at);
  await at.run('copies');
  assert.deepEqual(at.read().settledRights, [TOKEN_RIGHT]);
  at.edit(record => { record.settledRights.push({ ...TOKEN_RIGHT, id: 'b', until: 1 }); });
  await at.run('copies');
  assert.deepEqual(at.read().settledRights, [TOKEN_RIGHT]);
  await nextSecond();
  await upgraded(at);
  const [one, two] = at.read().copies.map(entry => entry.path.split('/').at(-1));
  assert.equal((await at.run('copies', '--delete', two)).code, 0);
  assert.deepEqual(at.read().settledRights, [TOKEN_RIGHT]);
  assert.equal((await at.run('copies', '--delete', one)).code, 0);
  assert.equal((await at.run('copies')).code, 0);
  assert.deepEqual([at.read().copies, at.read().settledRights], [[], [TOKEN_RIGHT]]);
  // A store that is put back by hand has the right again, and the list names it with no copy too.
  putBack(at, early);
  for (const [verb, ...args] of [['copies'], ['upgrade', ...CONFIRM]]) {
    const { code, text } = await at.run(verb, ...args);
    assert.equal(code, verb === 'copies' ? 0 : 2, text);
    oneToken(text);
    assert.ok(text.includes(`"upgrade" refuses this store. The one way on that this package has deletes all management data: pagefeather manage remove --delete-store${mineOf(at)} After it, run "install".`), text);
  }
  const gone = await at.run('remove', '--delete-store');
  assert.equal(gone.code, 0, gone.text);
  assert.equal((await at.run('install', '--port', String(at.port))).code, 0, 'the way that the text names ends well');
}));

test('restore: a store that went back names the copy that was made after the restore, and says when there is no copy', () => fixture('local', 3, async at => {
  const early = at.bytes();
  await upgraded(at);
  assert.equal((await back(at, 'file', 0)).code, 0);
  await nextSecond();
  await upgraded(at);
  putBack(at, early);
  // An open restore that landed gives the same generation, and it is no store that went back.
  at.edit(record => { record.restore = { ...record.restored, phase: 'sent' }; });
  assert.doesNotMatch((await at.run('copies')).text, /went back/);
  at.edit(record => { delete record.restore; });
  const names = at.read().copies.map(entry => entry.path.split('/').at(-1));
  assert.ok((await at.run('copies')).text.includes(`restore --copy ${names[1]} --from file`));
  await at.run('copies', '--delete', names[1]);
  assert.ok((await at.run('copies')).text.includes(`restore --copy ${names[0]} --from file`));
  await at.run('copies', '--delete', names[0]);
  assert.match((await at.run('copies')).text, /The store went back .* The record names no copy to go back to/);
}));

test('restore: a store that went back names the newest copy that ended, and says that it can be older', () => fixture('local', 3, async at => {
  const early = at.bytes();
  await upgraded(at);
  assert.equal((await back(at, 'file', 0)).code, 0);
  const older = /That copy can be older than the lost state\./, named = async () => (await at.run('copies')).text;
  await nextSecond();
  await upgraded(at);
  const names = at.read().copies.map(entry => entry.path.split('/').at(-1));
  putBack(at, early);
  assert.doesNotMatch(await named(), older, 'a copy of the generation of the record');
  at.edit(record => { record.copies.reverse(); });
  assert.ok((await named()).includes(`restore --copy ${names[1]} --from file`), 'the generation comes before the place');
  at.edit(record => { record.copies.reverse(); });
  // A cancelled store move gives a later generation, and no copy of that generation is made.
  at.edit(record => { record.generation = 5; delete record.restored; record.copies.push({ path: join(at.directory, 'copies', 'half.db'), storeId: record.storeId, from: 3 },
    { ...record.copies[0], path: join(at.directory, 'copies', 'other.db'), storeId: 'other' }); });
  const text = await named();
  assert.ok(text.includes(`restore --copy ${names[1]} --from file`), text);
  assert.match(text, older);
  assert.match(text, /it has writer generation 1, and the record has 5\./);
  assert.doesNotMatch(text, /last restore/);
}));

for (const host of HOSTS) test(`${host}: a store from before a cancelled store move is seen by "copies", with no restore in the record`, () => fixture(host, 0, async at => {
  const early = at.bytes();
  at.hooks.answer = (url, init) => String(init?.body).includes('"writer.open"') ? new Response('{}', { status: 500 }) : null;
  if (host === 'local') at.edit(record => { record.generation = 2; });
  else {
    assert.notEqual((await at.run('move-store')).code, 0);
    at.hooks.answer = null;
    await all(at, [['move-store', '--cancel']]);
    assert.ok(at.read().generation > 1);
    assert.doesNotMatch((await at.run('copies')).text, /went back/, 'control');
    putBack(at, early);
  }
  const { text } = await at.run('copies');
  assert.match(text, /The store went back to an earlier state: it has writer generation 1/);
  assert.match(text, host === 'local' ? /An old start command, with writer generation 1, does not: do not use it\./
    : /One that still has writer generation 1 does not\./);
  // A read that fails is said, also when nothing is open.
  at.hooks.answer = url => url.endsWith('/query') || url.endsWith('/v2/pipeline') ? new Response('{}', { status: 500 }) : null;
  if (host === 'local') renameSync(at.read().storePath, at.read().storePath + '-away');
  assert.match((await at.run('copies')).text, /The store was not read, so it is not known if it went back/);
  if (host === 'local') renameSync(at.read().storePath + '-away', at.read().storePath);
  at.hooks.answer = null;
  // After the tokens of the service were ended, a read would make a new one.
  at.edit(record => { record.store.revoked = 'then'; });
  at.state.calls.length = 0;
  assert.doesNotMatch((await at.run('copies')).text, /went back/);
  assert.deepEqual([at.state.calls, at.read().store.revoked], [[], 'then']);
}));

for (const host of HOSTS) test(`${host}: a version 1 store that went back is not moved in silence, and a right that was given again does not stop the next "upgrade"`, () => fixture(host, 1, async at => {
  at.edit(record => { record.writes = false; });
  const early = at.bytes();
  await upgraded(at);
  assert.equal((await back(at, 'file', 'unknown')).code, 0);
  await at.live(db => db.exec('UPDATE tokens SET revoked_at = 1'));
  assert.deepEqual(rightLines((await at.run('copies')).text), []);
  assert.deepEqual(at.read().settledRights, [TOKEN_RIGHT]);
  putBack(at, early);
  const record = at.read(), [entry] = record.copies;
  for (const [verb, ...args] of [['copies'], ['upgrade', ...CONFIRM]]) {
    writeFileSync(at.path, JSON.stringify(record));
    const { code, text } = await at.run(verb, ...args);
    assert.equal(code, verb === 'copies' ? 0 : 2, text);
    assert.match(text, /no writer row to compare .* You gave them again, or the store went back to an earlier state\./);
    assert.ok(text.includes(`restore --copy ${entry.path.split('/').at(-1)} --from file --provider ${host}`), text);
    oneToken(text);
    assert.deepEqual(at.read().openRights, [{ ...TOKEN_RIGHT, maybe: true }]);
  }
  sameBytes(at.bytes(), early, 'the store was changed');
  assert.equal(at.read().copies.length, 1);
  // A settled right that the store does not have is no sign.
  at.edit(record => { record.settledRights = [{ ...TOKEN_RIGHT, id: 'b' }]; });
  await nextSecond();
  const done = await upgraded(at);
  oneToken(done.text);
  assert.equal(await at.versionNow(), '4');
}));

test('restore: a passkey that is off in a store that went back has no command of the older package', () => fixture('local', 3, async at => {
  const early = at.bytes(), revokeOff = ['passkey revoke', ...S2, '--credential', 'b3RoZXI'];
  await upgraded(at);
  await all(at, [revokeOff]);
  assert.equal((await back(at, 'file', 1)).code, 0);
  await nextSecond();
  await upgraded(at);
  await all(at, [revokeOff]);
  await at.run('copies');
  assert.equal(at.read().openRights, undefined);
  putBack(at, early);
  for (let i = 0; i < 2; i++) {
    const lines = rightLines((await at.run('copies')).text);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^passkey b3RoZXI of p on t\/s2: it is off, and the older package cannot revoke/);
    // The item of an earlier read is open and says that the passkey is on.
    at.edit(record => { delete record.openRights[0].off; });
  }
}, { seed: RIGHTS }));

test('restore: the list of rights that can come back, with those of an earlier restore', () => {
  const key = JSON.stringify(['token', 't', null, TOKEN, 'p', null, null]), copy = new Map([[key, TOKEN_RIGHT]]), empty = new Map();
  const maybe = [{ ...TOKEN_RIGHT, maybe: true }];
  assert.deepEqual([lostRights(copy, copy, true), lostRights(copy, copy, true, [TOKEN_RIGHT])], [[], maybe]);
  assert.deepEqual([lostRights(copy, empty, false), lostRights(copy, empty, false, [TOKEN_RIGHT])], [maybe, [TOKEN_RIGHT]]);
  assert.deepEqual(lostRights(copy, undefined, false, [TOKEN_RIGHT]), maybe, 'a store that was not read');
  assert.deepEqual(lostRights(empty, copy, true, [TOKEN_RIGHT]), [], 'the copy does not have it');
  const record = { copies: [] };
  keepSettled(record);
  assert.equal(record.settledRights, undefined);
  keepSettled(record, [{ ...TOKEN_RIGHT, maybe: true, off: true }]);
  assert.deepEqual(record.settledRights, [TOKEN_RIGHT]);
  const writer = generation => ({ storeId: 'a', generation });
  assert.deepEqual([1, 2, 3].map(generation => isBehind({ storeId: 'a', generation: 2 }, writer(generation))), [true, false, false]);
  assert.equal(isBehind({ storeId: 'b', generation: 2 }, writer(1)), false);
});

// ---- an open restore whose store is not closed (C) ----
for (const [host, from] of ways) {
  test(`${host}, ${from}: an open restore whose store is not closed counts again, and commands that write are refused`, () => fixture(host, 3, async at => {
    await upgraded(at);
    if (host === 'local') at.edit(record => {
      // A stop between the save and the first change of the store.
      record.restore = { copy: nameOf(at)[1], from, count: 0, rights: [], again: [], others: {}, generation: 2, phase: 'sent' };
    });
    else {
      at.hooks.answer = (url, init) => String(init?.body).includes('DELETE FROM') ? new Response('{}', { status: 500 }) : null;
      const stopped = await back(at, from, 0);
      assert.equal(stopped.code, 3, stopped.text);
      assert.match(stopped.text, /A new read shows that the store is not closed/);
      at.hooks.answer = null;
    }
    assert.equal(await at.versionNow(), '4');
    const no = await unchanged(at, () => at.run('revoke', '--tenant', 't', '--token-id', TOKEN));
    assert.deepEqual([no.code, /A restore is not finished/.test(no.text)], [2, true], no.text);
    assert.equal((await at.run('list', '--tenant', 't', '--site', 's')).code, 0, 'a command that reads');
    // A write from another place, such as an older record or a service.
    await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
    const again = await unchanged(at, () => back(at, from, 0));
    assert.equal(again.code, 2, again.text);
    assert.match(again.text, /does not match\. .*--confirm-lost-writes 1\.$/);
    if (host !== 'local') {
      // The store can be read, and it does not have the right. The restore can still bring it back.
      at.hooks.answer = (url, init) => String(init?.body).includes('DELETE FROM') ? new Response('{}', { status: 500 }) : null;
      assert.equal((await back(at, from, 1)).code, 3);
      at.hooks.answer = null;
      assert.equal(await at.versionNow(), '4');
      const copies = await at.run('copies');
      assert.ok(copies.text.includes(`--token-id '${TOKEN}'`), copies.text);
      let once = true;
      at.hooks.before = async (url, init) => {
        if (!once || !String(init?.body).includes('DELETE FROM')) return;
        once = false;
        await at.live(db => at.store(db).tenants.add({ claimId: newClaimId(), actor: 'late', tenant: 'late' }));
      };
      assert.match((await back(at, from, 1)).text, /A write came after the count/);
      at.hooks.before = null;
    }
    const done = await back(at, from, host === 'local' ? 1 : 2);
    assert.equal(done.code, 0, done.text);
    assert.ok(items(done.text, 'restored: ')[0].startsWith(`token ${TOKEN} of p in tenant t: pagefeather manage revoke`), done.text);
    assert.deepEqual([at.read().generation, at.read().restore], [2, undefined]);
  }));
}

test('restore: a live store without the head of the copy needs the word unknown', () => fixture('local', 3, async at => {
  await upgraded(at);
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
  await upgraded(at);
  await at.live(db => db.exec("UPDATE writer_authority SET store_id = 'another'"));
  assert.match((await unchanged(at, () => back(at, 'file', 'unknown'))).text, /belongs to another install/);
}));

for (const host of HOSTED) {
  test(`${host}: a write after the count stops the restore with nothing changed`, () => fixture(host, 3, async at => {
    await upgraded(at);
    await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
    let once = true;
    at.hooks.before = async (url, init) => {
      if (!once || !String(init?.body).includes('DELETE FROM')) return;
      once = false;
      await at.live(db => at.store(db).tenants.add({ claimId: newClaimId(), actor: 'late', tenant: 'late' }));
    };
    const done = await back(at, 'file', 1);
    assert.equal(done.code, 2, done.text);
    assert.match(done.text, /A write came after the count/);
    assert.deepEqual([at.read().restore, at.read().openRights], [undefined, undefined]);
    assert.equal(await at.versionNow(), '4');
  }));
}

// The bytes of a journal that SQLite plays back when it opens the store file beside it.
async function hotJournal(at) {
  const path = join(at.directory, 'hot'), copy = join(at.directory, 'hot-copy');
  writeFileSync(path, at.bytes(), { mode: 0o600 });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1; CREATE TABLE junk (x)");
    for (let i = 0; i < 200; i++) db.prepare('INSERT INTO junk VALUES (?)').run('x'.repeat(1000));
    // The first page comes first: the journal has a record only for what SQLite had to write before the end.
    db.exec("BEGIN IMMEDIATE; CREATE TABLE more (x); UPDATE junk SET x = 'y' || x");
    const journal = readFileSync(path + '-journal');
    // When all changed pages were in memory until now, SQLite did not write the start of the journal yet: its
    // magic, and a count of records. This count means "all of the file".
    if (journal[0] === 0) Buffer.from('d9d505f920a163d7ffffffff', 'hex').copy(journal);
    writeFileSync(copy, readFileSync(path));
    writeFileSync(copy + '-journal', journal);
    const other = new DatabaseSync(copy);
    try { assert.match(other.prepare('SELECT x FROM junk').get().x, /^x/, 'the journal is played back'); } finally { other.close(); }
    assert.ok(!existsSync(copy + '-journal'));
    unlinkSync(copy);
    db.exec('ROLLBACK');
    return journal;
  } finally { db.close(); unlinkSync(path); }
}
test('local: a journal that an older store file left is not played into the restored store', () => fixture('local', 3, async at => {
  const before = await at.live(digestsOf);
  await upgraded(at);
  const journal = await hotJournal(at), { storePath } = at.read();
  unlinkSync(storePath);
  for (const side of ['-journal', '.restore-journal']) writeFileSync(storePath + side, journal, { mode: 0o600 });
  writeFileSync(storePath + '-wal', 'old', { mode: 0o600 });
  const done = await back(at, 'file', 'unknown');
  assert.equal(done.code, 0, done.text);
  assert.deepEqual({ ...await at.live(digestsOf), writer_authority: 0 }, { ...before, writer_authority: 0 });
  assert.deepEqual(readdirSync(at.directory).sort(), ['copies', 'm.db', 'record.json']);
}));

test('local: the restored store is read again under its own name, and only the checked bytes are loaded', () => fixture('local', 3, async at => {
  await upgraded(at);
  const { storePath, copies: [entry] } = at.read(), copy = await openCopy(entry), old = at.bytes();
  const load = (more = {}) => localRestore(storePath).load({ entry, copy, restore: { generation: 2 }, head: null, ...more });
  try {
    await assert.rejects(load({ entry: { ...entry, sha256: '0'.repeat(64) } }), /the private file changed/);
    sameBytes(at.bytes(), old, 'the store is not closed before the bytes are checked');
    const driver = { ...copy.driver, read: async one => {
      const result = await copy.driver.read(one);
      if (/FROM "tenants"/.test(one.sql) && !existsSync(storePath + '.restore')) result.rows[0].id = 'other';
      return result;
    } };
    assert.equal(await load({ copy: { ...copy, driver } }), false);
    assert.equal(await load(), true);
  } finally { copy.close(); }
}));

test('local: a store that another program has open in WAL mode is not replaced', () => fixture('local', 3, async at => {
  await upgraded(at);
  const db = new DatabaseSync(at.read().storePath);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.prepare('SELECT count(*) FROM tenants').get();
    const done = await back(at, 'file', 0);
    assert.equal(done.code, 2, done.text);
    assert.match(done.text, /did not take the first change/);
    assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 4);
  } finally { db.close(); }
  assert.equal((await back(at, 'file', 0)).code, 0);
}));

test('restore: a second restore from the oldest copy has a generation that no earlier service has', () => fixture('local', 3, async at => {
  await upgraded(at);
  assert.equal((await back(at, 'file', 0)).code, 0);
  await nextSecond();
  await upgraded(at);
  // The live store has generation 2 now, and the copy has 1.
  const done = await back(at, 'file', 0);
  assert.equal(done.code, 0, done.text);
  assert.equal(at.read().generation, 3);
}));

// A first restore that gets no reply for one request, which can land later. late: that request. fails: a read
// that does not work in that run.
async function heldRequest(at, is, count, fails = () => false) {
  let late;
  at.hooks.answer = (url, init) => {
    if (fails(String(init?.body))) return new Response('{}', { status: 500 });
    if (late || !is(String(init?.body))) return null;
    late = [url, { ...init }];
    return new Response('{}', { status: 500 });
  };
  const first = await back(at, 'file', count);
  assert.deepEqual([first.code, Boolean(late)], [3, true], first.text);
  at.hooks.answer = null;
  return { late, first };
}

test('cloudflare: the writer row request of an earlier restore does not take the generation back', () => fixture('cloudflare', 3, async at => {
  await upgraded(at);
  let late;
  at.hooks.before = (url, init) => { if (/UPDATE writer_authority/.test(String(init?.body))) late = [url, { ...init }]; };
  assert.equal((await back(at, 'bookmark', 0)).code, 0);
  assert.ok(late);
  at.hooks.before = null;
  await nextSecond();
  await upgraded(at);
  assert.equal((await back(at, 'file', 0)).code, 0);
  const store = at.bytes();
  await at.send(...late);
  sameBytes(at.bytes(), store);
  assert.equal(await at.live(db => db.prepare('SELECT generation FROM writer_authority').get().generation), 3);
}));

test('local: each way to the end of a restore leaves the write switch off', () => fixture('local', 3, async at => {
  await upgraded(at);
  assert.equal((await back(at, 'file', 0)).code, 0);
  for (const closed of [false, true]) {
    if (closed) await at.live(db => db.exec('DELETE FROM schema_version; DELETE FROM writer_authority'));
    // An open restore in the record, and an older package that turned the switch on.
    at.edit(record => { record.restore = { ...record.restored, phase: 'sent' }; record.generation = 1; record.writes = true; });
    const file = () => statSync(at.read().storePath).ino, before = file();
    const done = await back(at, 'file', 0);
    assert.equal(done.code, 0, done.text);
    assert.deepEqual([/Nothing is loaded/.test(done.text), file() === before], [!closed, !closed]);
    assert.equal(at.read().writes, false);
    assert.match(done.text, /^start: /m);
    assert.doesNotMatch(done.text, /PF_MANAGEMENT_WRITES/);
    assert.equal(await at.versionNow(), '3');
  }
}));

test('restore: the mark of a move whose reply was lost ends, with the grants that came back', () => fixture('cloudflare', 3, async at => {
  loseReply(at);
  assert.match((await at.run('upgrade', ...CONFIRM, '--drop-reserved-grants')).text, /already_moved/);
  assert.ok(at.read().schemaMove);
  at.edit(record => { record.droppedGrants.unshift({ copy: 'earlier.db', state: 'sent', grants: [], other: 0 }, { copy: 'first.db', state: 'done', grants: [], other: 0 }); });
  const done = await back(at, 'file', 0);
  assert.equal(done.code, 0, done.text);
  assert.deepEqual(at.read().droppedGrants.map(item => item.state), ['not done', 'done', 'restored']);
  assert.equal(at.read().schemaMove, undefined);
  assert.equal(await at.live(db => db.prepare("SELECT count(*) AS n FROM grants WHERE action = 'sites.update'").get().n), 1);
}, { seed: grants(3, 'sites.update') }));

for (const host of HOSTED) {
  test(`${host}: a load that loses one row is not a restore that ended`, () => fixture(host, 3, async at => {
    await upgraded(at);
    at.hooks.after = async (url, init) => {
      const body = String(init?.body);
      if (!/INSERT INTO ."?"?writer_authority/.test(body) || /DROP TABLE/.test(body)) return;
      at.hooks.after = null;
      await at.live(db => { for (const table of ['sites', 'tokens']) assert.ok(db.prepare(`DELETE FROM ${table}`).run().changes > 0); });
    };
    const done = await back(at, 'file', 0);
    assert.equal(at.hooks.after, null, 'the last batch was seen');
    assert.equal(done.code, 3, done.text);
    assert.match(done.text, /a new read of the store does not show the copy/);
    assert.ok(at.read().restore);
    // The generation of that load is used. The next one has a later one, also when it stops at once.
    at.hooks.answer = (url, init) => String(init?.body).includes('DELETE FROM') ? new Response('{}', { status: 500 }) : null;
    assert.equal((await back(at, 'file', 0)).code, 3);
    at.hooks.answer = null;
    assert.deepEqual([at.read().restore.generation, at.read().generation], [3, 1]);
    const next = await back(at, 'file', 0);
    assert.equal(next.code, 0, next.text);
    // The rows that the load lost are not lost writes: that store is not counted.
    assert.match(next.text, NONE);
    assert.deepEqual([at.read().generation, await at.live(db => db.prepare('SELECT count(*) AS n FROM sites').get().n)], [3, 1]);
  }));

  test(`${host}: a request with only grants of an earlier run that lands after the restore ended changes nothing`, () => fixture(host, 3, async at => {
    await upgraded(at);
    const { late, first } = await heldRequest(at, body => /INSERT INTO ."?grants/.test(body) && !/INSERT INTO ."?(tokens|sites|audit|principals|tenants)/.test(body), 0);
    assert.match(first.text, /the store is closed/);
    const closes = [];
    at.hooks.before = (url, init) => { if (/DELETE FROM/.test(String(init?.body))) closes.push(url); };
    assert.equal((await back(at, 'file', 0)).code, 0);
    assert.deepEqual(closes, [], 'a closed store gets no second request to close it');
    const store = at.bytes(), reply = await at.send(...late);
    sameBytes(at.bytes(), store, await reply.text());
    // The control: while the store is closed, the same request is taken.
    const count = () => at.live(db => db.prepare('SELECT count(*) AS n FROM grants').get().n), grantsNow = await count();
    await at.live(db => db.exec('DELETE FROM schema_version; DELETE FROM writer_authority'));
    await at.send(...late);
    assert.ok(await count() > grantsNow);
  }, { seed: Array.from({ length: 60 }, (_, i) => `INSERT INTO sites (tenant, id) VALUES ('t', 'g${i}');
    INSERT INTO grants VALUES ('t', 'p', 'g${i}', 'sites.read'), ('t', 'p', 'g${i}', 'operations.read');`).join('') }));

  test(`${host}: a request to close the store, sent without a count, that lands after the restore ended changes nothing`, () => fixture(host, 3, async at => {
    await upgraded(at);
    // The head is not read, so the request has no head to compare.
    const open = at.bytes(), { late, first } = await heldRequest(at, body => /DELETE FROM/.test(body), 'unknown',
      body => !/DELETE FROM/.test(body) && /json_array\(store_id, generation, phase/.test(body));
    assert.equal(first.code, 3);
    assert.equal((await back(at, 'file', 0)).code, 0);
    const store = at.bytes(), reply = await at.send(...late);
    sameBytes(at.bytes(), store, await reply.text());
    // The control: the store of that run takes it.
    at.setStore(open);
    await at.send(...late);
    assert.equal(await at.live(db => db.prepare('SELECT count(*) AS n FROM schema_version').get().n), 0);
  }));

  for (const version of [1, 3]) {
    test(`${host}: a version ${version} restore whose last reply was lost loads nothing again`, () => fixture(host, version, async at => {
      at.edit(record => { record.writes = false; });
      await upgraded(at);
      const count = version === 1 ? 'unknown' : 1;
      await at.live(db => at.store(db).tokens.revoke({ claimId: newClaimId(), actor: 'test', tenant: 't', digest: TOKEN }));
      at.hooks.answer = async (url, init) => {
        const body = String(init?.body);
        if (!/INSERT INTO ."?schema_version/.test(body) || !/CREATE (UNIQUE )?INDEX/.test(body)) return null;
        await at.send(url, init);
        return new Response('{}', { status: 500 });
      };
      const stop = await back(at, 'file', count);
      assert.equal(stop.code, 3, stop.text);
      at.hooks.answer = null;
      const store = at.bytes(), changes = [];
      at.hooks.before = (url, init) => { if (/DELETE FROM|DROP TABLE|UPDATE /.test(String(init?.body))) changes.push(url); };
      const done = await back(at, 'file', count);
      assert.equal(done.code, 0, done.text);
      assert.match(done.text, /^The store is as the copy already\. Nothing is loaded\.$/m);
      assert.deepEqual(changes, []);
      sameBytes(at.bytes(), store);
      assert.deepEqual([at.read().generation, at.read().restore], [2, undefined]);
    }));
  }

  test(`${host}: a version 1 copy over a version 1 store: a request to close it that lands after the next upgrade changes nothing`, () => fixture(host, 1, async at => {
    at.edit(record => { record.writes = false; });
    await upgraded(at);
    assert.equal((await back(at, 'file', 'unknown')).code, 0);
    const { late, first } = await heldRequest(at, body => /DELETE FROM/.test(body), 'unknown');
    assert.match(first.text, /A new read shows that the store is not closed/);
    assert.equal((await back(at, 'file', 'unknown')).code, 0);
    const restored = at.bytes(), empty = () => at.live(db => db.prepare('SELECT count(*) AS n FROM schema_version').get().n === 0);
    await nextSecond();
    await upgraded(at);
    const store = at.bytes(), reply = await at.send(...late);
    sameBytes(at.bytes(), store, await reply.text());
    // Without that upgrade the store has no writer row to compare. The request closes it, and the same restore opens it.
    at.setStore(restored);
    await at.send(...late);
    assert.equal(await empty(), true);
    const done = await back(at, 'file', 'unknown');
    assert.equal(done.code, 0, done.text);
    assert.equal(await at.versionNow(), '1');
  }));

  test(`${host}: a version 1 copy over a version 1 store: a load that stops leaves a closed store, and the same command ends it`, () => fixture(host, 1, async at => {
    at.edit(record => { record.writes = false; });
    const before = await at.live(digestsOf);
    await upgraded(at);
    assert.equal((await back(at, 'file', 'unknown')).code, 0);
    at.hooks.answer = (url, init) => /DROP TABLE/.test(String(init?.body)) ? new Response('{}', { status: 500 }) : null;
    const stop = await back(at, 'file', 'unknown');
    assert.deepEqual([stop.code, /the store is closed/.test(stop.text)], [3, true], stop.text);
    at.hooks.answer = null;
    const done = await back(at, 'file', 'unknown');
    assert.equal(done.code, 0, done.text);
    assert.deepEqual(await at.live(digestsOf), before);
  }));

  test(`${host}: the first load request of an earlier run that lands after the restore ended changes nothing`, () => fixture(host, 3, async at => {
    await upgraded(at);
    let late;
    at.hooks.before = (url, init) => { if (/DROP TABLE/.test(String(init?.body))) late = [url, { ...init }]; };
    assert.equal((await back(at, 'file', 0)).code, 0);
    assert.ok(late);
    const store = at.bytes();
    const reply = await at.send(...late);
    sameBytes(at.bytes(), store, await reply.text());
    // The control: while the store is closed, the same request is taken.
    await at.live(db => db.exec('DELETE FROM schema_version; DELETE FROM writer_authority'));
    await at.send(...late);
    assert.equal(await at.live(db => db.prepare('SELECT count(*) AS n FROM tenants').get().n), 0);
  }));

  test(`${host}: a switch that is on in the settings stops a restore, also while the running service still shows off`, () => fixture(host, 3, async at => {
    await upgraded(at);
    const script = () => [...at.state.scripts.values()][0];
    const turn = on => host === 'bunny' ? script().variables.set('PF_MANAGEMENT_WRITES', on ? 'test-change' : 'off')
      : script().bindings = [...script().bindings.filter(item => item.name !== 'PF_MANAGEMENT_WRITES'),
        ...on ? [{ type: 'plain_text', name: 'PF_MANAGEMENT_WRITES', text: 'test-change' }] : []];
    turn(true);
    at.hooks.answer = async (url, init) => {
      if (!url.endsWith('/pf-check/operations') || init?.method !== 'POST') return null;
      turn(false);
      try { return await at.send(url, init); } finally { turn(true); }
    };
    const no = await unchanged(at, () => back(at, 'file', 0));
    assert.equal(no.code, 2, no.text);
    assert.match(no.text, /The record,/);
    turn(false);
    assert.equal((await back(at, 'file', 0)).code, 0, 'control');
  }));
}

// ---- remove: a copy can be the only good data (I) ----
test('local: remove checks the main store before it deletes a copy', () => fixture('local', 3, async at => {
  await upgraded(at);
  const { storePath, copies: [entry] } = at.read(), good = at.bytes();
  const other = () => { const db = new DatabaseSync(storePath); try { db.exec("UPDATE writer_authority SET store_id = 'another'"); } finally { db.close(); } };
  for (const [spoil, pattern] of [[() => writeFileSync(storePath, 'not a store'), /was not read/], [other, /not the store of this record/],
    [() => unlinkSync(storePath), /is not there/]]) {
    writeFileSync(storePath, good, { mode: 0o600 });
    spoil();
    const no = await at.run('remove', '--delete-store');
    assert.equal(no.code, 2, no.text);
    assert.match(no.text, pattern);
    assert.match(no.text, /Nothing was deleted/);
    assert.ok(existsSync(entry.path) && at.read().copies.length === 1);
  }
}));

// ---- a store move that an older package started (#4696) ----
// The rows of a store, in the schema of an older version.
function inVersion(bytes, version) {
  const now = databaseOf(bytes), old = new DatabaseSync(':memory:');
  try {
    old.exec(oldSchema(version) + 'PRAGMA foreign_keys = OFF; DELETE FROM schema_version');
    for (const { name } of old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
      const names = db => db.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name);
      const both = names(old).filter(column => names(now).includes(column));
      const insert = old.prepare(`INSERT OR IGNORE INTO ${name} (${both}) VALUES (${both.map(() => '?')})`);
      for (const row of now.prepare(`SELECT ${both} FROM ${name}`).all()) insert.run(...Object.values(row));
    }
    old.exec(`UPDATE schema_version SET version = ${version}`);
    return bytesOf(old);
  } finally { now.close(); old.close(); }
}
// A move that stopped before "writer.open": both stores are there and paused.
async function stoppedMove(host, versions, body) {
  await fixture(host, 0, async at => {
    await at.live(async db => {
      const store = at.store(db), by = { actor: 'test', tenant: 't' };
      await store.tenants.add({ ...by, claimId: newClaimId() });
      await store.principals.add({ ...by, claimId: newClaimId(), principal: 'p' });
      await store.sites.add({ ...by, claimId: newClaimId(), site: 's' });
    });
    const isOpen = text => /INSERT INTO audit/.test(text) && String(text).includes('"writer.open"');
    let stop;
    if (host === 'local') {
      const target = localTarget({ recordPath: at.path, out() {} });
      stop = await moveStore({ ...target, side: async (...of) => {
        const made = await target.side(...of);
        return { ...made, driver: { ...made.driver, atomic: list => {
          if (isOpen(JSON.stringify(list))) throw new Error('stopped');
          return made.driver.atomic(list);
        } } };
      } }, { recordPath: at.path, out() {}, actor: 'test', lossWindow: 0, options: { abandon: [], resolve: {} } }).then(() => null, error => error);
    } else {
      at.hooks.options = { lossWindow: 0 };
      at.hooks.answer = (url, init) => isOpen(init?.body) ? new Response('{}', { status: 500 }) : null;
      stop = (await at.run('move-store')).code;
      at.hooks.answer = null;
    }
    assert.ok(stop, 'the move stopped');
    const { move, storePath, steps } = at.read();
    assert.ok(move && !move.pointed);
    const files = host === 'local' ? [storePath, move.path] : [steps.database.id, steps[move.key].id];
    const get = one => host === 'local' ? readFileSync(one) : bytesOf(at.state.databases.get(one).db);
    for (const [i, one] of files.entries()) {
      if (versions[i] === SCHEMA_VERSION) continue;
      const bytes = inVersion(get(one), versions[i]);
      if (host === 'local') writeFileSync(one, bytes); else at.setStore(bytes, one);
    }
    const all = () => files.map(get);
    for (const bytes of all()) {
      const db = databaseOf(bytes);
      try { assert.equal(db.prepare('SELECT phase FROM writer_authority').get().phase, 'paused'); } finally { db.close(); }
    }
    at.state.calls.length = 0;
    await body({ ...at, files, all });
  });
}
for (const host of HOSTS) for (const versions of [[3, 3], [4, 3]]) {
  test(`${host}: a stopped store move with an old store of version ${versions[0]} and a new one of version 3 is not touched (#4696)`, () =>
    stoppedMove(host, versions, async at => {
      const before = at.all();
      for (const args of [[], ['--cancel']]) {
        const no = await unchanged(at, () => at.run('move-store', ...args));
        assert.equal(no.code, 2, no.text);
        assert.match(no.text, /This move was started by an older package\. Finish or cancel it with that package\. Nothing was changed\./);
        sameBytes(at.all(), before);
      }
      assert.deepEqual(sent(at.state), []);
    }));
}

const migrate = (...args) => new Promise(done => execFile('node', [fileURLToPath(new URL('./migrate.mjs', import.meta.url)), ...args],
  (error, stdout, stderr) => done({ code: error?.code ?? 0, text: stdout + stderr })));
const MOVING = /part of a store move that is not finished\. Finish or cancel the move with the package that started it\. Nothing was changed\./;
test('migrate: a paused store of a move that is not finished is refused, the old one and the new one', () => stoppedMove('local', [3, 3], async at => {
  const before = at.all();
  for (const file of at.files) {
    const no = await migrate(file, ...CONFIRM);
    assert.equal(no.code, 2, no.text);
    assert.match(no.text, MOVING);
    sameBytes(at.all(), before);
    assert.deepEqual(at.copies(), []);
  }
}));
test('a store that is paused while it is copied is not moved, and a move during the copy is named', async () => {
  const start = async copy => {
    const db = new DatabaseSync(':memory:'), real = sqliteDriver(db);
    let batches = 0;
    try {
      db.exec(oldSchema(3) + "INSERT INTO writer_authority VALUES (1, 'store-1', 1, 'active');");
      return await upgradeStore({ ...real, atomic: list => { batches++; return real.atomic(list); } }, { ...base, copy: () => copy(db, real) })
        .then(() => 'moved', error => `${batches} ${error.exitCode} ${error.message}`);
    } finally { db.close(); }
  };
  assert.match(await start(async (db, driver) => {
    db.exec("UPDATE writer_authority SET phase = 'paused'");
    return { entry: { path: '/x', sha256: 'a'.repeat(64), head: await storeHead(driver) }, unchanged: async () => true };
  }), new RegExp('^0 2 .*' + MOVING.source));
  assert.equal(await start(async db => { db.exec('UPDATE schema_version SET version = 4'); throw new Error('no such column'); }),
    '0 2 Another command changed the store during the copy. Run the command again.');
  assert.equal(await start(async () => { throw new Error('no such column'); }), '0 undefined no such column', 'control');
});
test('a move that reads back with another writer row is not confirmed', () => fixture('cloudflare', 3, async at => {
  at.hooks.after = async (url, init) => {
    if (!isMove(init)) return;
    at.hooks.after = null;
    await at.live(db => db.exec('UPDATE writer_authority SET generation = 7'));
  };
  const done = await at.run('upgrade', ...CONFIRM);
  assert.equal(done.code, 3, done.text);
  assert.match(done.text, /a new read of the store does not show it/);
}));

// ---- an install that an older package did not finish (F4), and the switch of a store that cannot be used (F31) ----
for (const host of HOSTS) {
  test(`${host}: an older install that stopped before its writer row gets one true way on`, () => fixture(host, 3, async at => {
    await at.live(db => db.exec('DELETE FROM writer_authority'));
    at.edit(record => { delete record.store.setUp; });
    for (const verb of ['install', ...host === 'local' ? ['upgrade'] : []]) {
      const no = await unchanged(at, () => at.run(verb));
      assert.equal(no.code, 2, no.text);
      assert.match(no.text, /An older package did not finish this install\. Finish "install" with that package/);
      assert.match(no.text, /Nothing was changed\.$/);
      assert.doesNotMatch(no.text, /Run "upgrade"/);
      assert.equal(/or delete the empty file/.test(no.text), false, 'the store has rows');
    }
    if (host !== 'local') return;
    // No row at all: the named file can go, and "install" then works.
    const db = new DatabaseSync(':memory:');
    try { db.exec(oldSchema(3)); writeFileSync(at.read().storePath, bytesOf(db)); } finally { db.close(); }
    const { storePath } = at.read(), no = await unchanged(at, () => at.run('install'));
    assert.ok(no.text.includes(`or delete the empty file ${storePath} and run "install" again`), no.text);
    unlinkSync(storePath);
    assert.equal((await at.run('install')).code, 0);
  }));
}
test('local: an older store with its writer row and an install that did not end moves with "upgrade"', () => fixture('local', 3, async at => {
  at.edit(record => { delete record.store.setUp; });
  const no = await unchanged(at, () => at.run('install'));
  assert.deepEqual([no.code, /older schema\. Run "upgrade"/.test(no.text)], [2, true], no.text);
  await upgraded(at);
  assert.equal((await at.run('install')).code, 0);
}));
test('local: "install --writes off" on an older store says what it changed', () => fixture('local', 3, async at => {
  at.edit(record => { record.writes = true; });
  const off = await at.run('install', '--writes', 'off');
  assert.deepEqual([off.code, at.read().writes], [0, false], off.text);
  assert.match(off.text, /^The switch in the record is off\. The store has an older schema\. Run "upgrade"\.$/m);
  assert.doesNotMatch(off.text, /Nothing was changed/);
  assert.match((await unchanged(at, () => at.run('install', '--writes', 'on'))).text, /Run "upgrade"\. Nothing was changed\.$/);
}));

for (const host of HOSTS) {
  test(`${host}: the notice gives a complete command for a grant of a word that no package knows`, () => fixture(host, 3, async at => {
    const { text } = await at.run('upgrade');
    assert.ok(text.includes(`    pagefeather manage grant remove --tenant 't' --site 's' --principal 'p' --action old.word --provider ${host} --record '${at.path}'`), text);
    assert.match(text, /A table that you added yourself with a name that starts with "_" is not in the copy/);
  }, { seed: grants(3, 'old.word') }));
}

test('without columns() in node:sqlite, a command that needs it makes nothing', () => fixture('local', 3, async at => {
  const own = Object.getOwnPropertyDescriptor(StatementSync.prototype, 'columns');
  delete StatementSync.prototype.columns;
  try {
    const no = await at.run('upgrade', ...CONFIRM);
    assert.equal(no.code, 2, no.text);
    assert.match(no.text, /needs Node 22\.16 or later\. Nothing was changed\./);
    assert.deepEqual([at.copies(), at.read().copies], [[], undefined]);
  } finally { Object.defineProperty(StatementSync.prototype, 'columns', own); }
}));

test('remove --delete-store also deletes what a stopped local restore left', () => fixture('local', 3, async at => {
  await upgraded(at);
  at.edit(record => { record.restore = { copy: nameOf(at)[1], from: 'file', count: 0, rights: [], again: [], others: {}, generation: 2 }; });
  await at.live(db => db.exec('DELETE FROM schema_version; DELETE FROM writer_authority'));
  for (const end of ['.restore', '.restore-journal', '-journal']) writeFileSync(at.read().storePath + end, end === '.restore' ? 'half' : '', { mode: 0o600 });
  const done = await at.run('remove', '--delete-store');
  assert.equal(done.code, 0, done.text);
  assert.deepEqual(readdirSync(at.directory), ['copies']);
}));

test('restore: a value that a shell or a terminal would read is quoted or gives no command', async () => {
  const item = { ...TOKEN_RIGHT, tenant: "a'; rm x" };
  assert.equal(rightCommand(item, true), `revoke --tenant 'a'\\''; rm x' --token-id '${TOKEN}'`);
  assert.equal(rightCommand({ ...item, tenant: 'a\u001b[2J' }, true), null);
  assert.equal(rightCommand({ ...item, kind: 'grant', site: 's', action: 'x; rm' }, true), null);
});

test('restore: a value that "pagefeather manage" reads as an option gives no command, and a passkey id gives one', () => {
  const passkey = { kind: 'passkey', tenant: 't', site: 's', id: '--AQIDBAUGBw', principal: 'p' };
  assert.equal(rightCommand(passkey), "passkey revoke --tenant 't' --site 's' --credential '--AQIDBAUGBw'");
  assert.equal(parseManage(['passkey', 'revoke', '--tenant', 't', '--site', 's', '--credential', passkey.id, '--provider', 'local']).credential, passkey.id);
  const none = [{ ...passkey, tenant: '--t' }, { ...passkey, site: '--s' }, { ...passkey, id: '--a b' }, { ...TOKEN_RIGHT, tenant: '--t' },
    { ...TOKEN_RIGHT, kind: 'grant', site: '--s', action: 'site.read' }, { ...TOKEN_RIGHT, kind: 'grant', site: null, principal: '--p', action: 'site.add' },
    { kind: 'policy', tenant: 't', site: '--s' }, { kind: 'enrollment', tenant: '--t', site: 's' }];
  for (const item of none) assert.equal(rightCommand(item, true), null, JSON.stringify(item));
});

const emptied = at => at.live(db => { db.exec('DELETE FROM schema_version; DELETE FROM writer_authority'); return bytesOf(db); });

for (const mode of [0o755, 0o500]) test(`restore: a folder of copies with mode ${mode.toString(8)} is refused, and the message has the command that ends that`, () => fixture('local', 3, async at => {
  await upgraded(at);
  const folder = dirname(at.read().copies[0].path);
  chmodSync(folder, mode);
  const done = await unchanged(at, () => back(at, 'file', 0));
  assert.equal(done.code, 2, done.text);
  assert.ok(done.text.includes(`The folder ${folder} must be a folder of this user with mode 700, and no part of its path can be a link. Nothing was changed. If it is yours, run: chmod 700 '${folder}'`), done.text);
  chmodSync(folder, 0o700);
  assert.equal((await back(at, 'file', 0)).code, 0);
}));

test('restore: a folder of copies with a link in its path is refused', () => fixture('local', 3, async at => {
  await upgraded(at);
  const above = dirname(dirname(at.read().copies[0].path));
  renameSync(above, above + '-real');
  symlinkSync(above + '-real', above);
  try {
    const done = await unchanged(at, () => back(at, 'file', 0));
    assert.deepEqual([done.code, /no part of its path can be a link/.test(done.text)], [2, true], done.text);
  } finally { unlinkSync(above); renameSync(above + '-real', above); }
}));

for (const host of HOSTED) test(`${host}: "upgrade" of a set up store that is empty with no copy in the record does not name "restore"`, () => fixture(host, 3, async at => {
  await upgraded(at);
  at.edit(record => { delete record.copies; });
  at.setStore(await emptied(at));
  const none = await unchanged(at, () => at.run('upgrade', ...CONFIRM));
  assert.deepEqual([none.code, /It is not set up again/.test(none.text), /"restore"/.test(none.text)], [2, true, false], none.text);
}));

for (const host of HOSTED) test(`${host}: "upgrade" of a set up store that is empty, with a copy in the record, says which commands put it back`, () => fixture(host, 3, async at => {
  await upgraded(at);
  at.setStore(await emptied(at));
  const done = await unchanged(at, () => at.run('upgrade', ...CONFIRM));
  assert.deepEqual([done.code, /"copies" lists the private copies, and "restore" puts one back/.test(done.text)], [2, true], done.text);
}));

test('restore: a folder of copies that is not there is named as that, with no chmod', () => fixture('local', 3, async at => {
  await upgraded(at);
  const folder = dirname(at.read().copies[0].path);
  renameSync(folder, folder + '-away');
  const done = await unchanged(at, () => back(at, 'file', 0));
  assert.equal(done.code, 2, done.text);
  assert.ok(done.text.includes(`The folder ${folder} is not there, so its copies cannot be read.`), done.text);
  assert.doesNotMatch(done.text, /chmod/);
}));

for (const host of HOSTS) for (const version of [2, 3]) test(`${host}: a version ${version} store with no writer row is named as that, with the way on`, () => fixture(host, version, async at => {
  const none = () => at.live(db => db.exec('DELETE FROM writer_authority'));
  await none();
  const no = await unchanged(at, () => at.run('upgrade', ...CONFIRM));
  assert.equal(no.code, 2, no.text);
  assert.match(no.text, /The store has no writer row\. An older package leaves it so when it moves a version 1 store\..*The record names no copy to go back to\..*manage remove .*Nothing was changed\./);
  assert.doesNotMatch(no.text, /another install/);
  if (host !== 'local') {
    // The way with no copy, as it is printed.
    const gone = await asPrinted(at, oneOf(no.text, 'remove --delete-store'));
    assert.equal(gone.code, 0, gone.text);
    for (const verb of ['install', 'status']) { const done = await at.run(verb); assert.equal(done.code, 0, done.text); }
  }
  await at.put(version);
  await upgraded(at);
  if (host !== 'local') {
    await none();
    const install = await unchanged(at, () => at.run('install'));
    assert.deepEqual([install.code, /The store has no writer row\./.test(install.text)], [2, true], install.text);
  }
  await at.put(version);
  await none();
  const way = await unchanged(at, () => at.run('upgrade', ...CONFIRM));
  assert.equal(way.code, 2, way.text);
  assert.ok(way.text.includes(`run: pagefeather manage restore ${nameOf(at).join(' ')} --from file --provider ${host}`), way.text);
  await goBack(at, way.text);
  await nextSecond();
  await upgraded(at);
}));

test('cloudflare: a version 1 copy is not put back from its bookmark, and the file is named', () => fixture('cloudflare', 1, async at => {
  at.edit(record => { record.writes = false; });
  await upgraded(at);
  at.state.calls.length = 0;
  const done = await unchanged(at, () => back(at, 'bookmark', 'unknown'));
  assert.equal(done.code, 2, done.text);
  assert.match(done.text, /A version 1 copy is not put back from its bookmark: .* Use --from file/);
  assert.deepEqual(sent(at.state), []);
  assert.equal((await back(at, 'file', 'unknown')).code, 0);
}));

test('cloudflare: while the service of an older package is deployed, a restore from the bookmark is refused, and the file is taken', () => fixture('cloudflare', 3, async at => {
  const [script] = at.state.scripts.values(), own = script.code;
  script.code = 'older';
  // The move is in the store, and the upload of the new code fails.
  at.hooks.answer = (url, init) => init?.method === 'PUT' && /\/scripts\/[^/]+$/.test(url) ? new Response('{}', { status: 500 }) : null;
  assert.notEqual((await at.run('upgrade', ...CONFIRM)).code, 0);
  at.hooks.answer = null;
  assert.equal(await at.versionNow(), '4');
  at.state.calls.length = 0;
  const no = await unchanged(at, () => back(at, 'bookmark', 0));
  assert.equal(no.code, 2, no.text);
  assert.match(no.text, /Cloudflare does not show that the deployed service is the one of this package\. .* Use --from file/);
  assert.deepEqual(sent(at.state), []);
  // The same for a read that fails. With the code of this package the bookmark is taken.
  script.code = own;
  at.hooks.answer = url => url.endsWith('/content/v2') ? new Response('{}', { status: 500 }) : null;
  assert.match((await unchanged(at, () => back(at, 'bookmark', 0))).text, /does not show that the deployed service/);
  at.hooks.answer = null;
  assert.match((await unchanged(at, () => back(at, 'bookmark'))).text, /To go back, run the command again/);
  script.code = 'older';
  assert.equal((await back(at, 'file', 0)).code, 0);
}));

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
  await upgraded(at);
  const db = new DatabaseSync(at.read().storePath), before = at.bytes();
  try {
    db.exec('BEGIN IMMEDIATE');
    const known = await back(at, 'file', 0);
    assert.ok([2, 3].includes(known.code), known.text);
    sameBytes(at.bytes(), before);
    assert.ok(!existsSync(at.read().storePath + '.restore'));
  } finally { db.exec('ROLLBACK'); db.close(); }
  assert.equal((await back(at, 'file', 0)).code, 0);
}));

for (const host of HOSTS) {
  test(`restore: a version 1 store gets its writer row of the record generation in the next upgrade, ${host}`, () => fixture(host, 1, async at => {
    await upgraded(at);
    const back1 = await back(at, 'file', 'unknown');
    assert.equal(back1.code, 0, back1.text);
    assert.equal(await at.versionNow(), '1');
    await nextSecond();
    const done = await at.run('upgrade', ...CONFIRM);
    assert.equal(done.code, 0, done.text);
    assert.equal(at.read().generation, 2);
    await at.live(db => serviceStore({ storeId: at.read().storeId, generation: '2' })(sqliteDriver(db)).ready());
  }));
  test(`${host}: a move that an older package started while a restore was open is named as that by each command`, () => fixture(host, 3, async at => {
    await upgraded(at);
    const { restored } = (assert.equal((await back(at, 'file', 0)).code, 0), at.read());
    at.edit(record => { record.restore = { ...restored, phase: 'sent' }; record.move = { state: 'started', destination: { storeId: 'x', generation: 1 } }; });
    for (const [verb, ...args] of [['install'], ['upgrade'], ['move-store'], ['move-store', '--cancel'], ['restore', ...nameOf(at), '--from', 'file']]) {
      const done = await unchanged(at, () => at.run(verb, ...args));
      assert.deepEqual([done.code, done.text], [2, 'This move was started by an older package. Finish or cancel it with that package. Nothing was changed.'], verb);
    }
  }));

  test(`${host}: a restore of the store before a finished move of an older package leaves the record`, () => fixture(host, 3, async at => {
    await upgraded(at);
    assert.equal((await back(at, 'file', 0)).code, 0);
    at.edit(record => { record.restore = { ...record.restored, phase: 'sent' }; record.storeId = 'the-new-store'; });
    const store = at.bytes(), done = await back(at, 'file', 0);
    assert.equal(done.code, 2, done.text);
    assert.match(done.text, /A store move ended after this restore began.*The store was not changed\./);
    sameBytes(at.bytes(), store);
    assert.equal(at.read().restore, undefined);
  }));

  test(`${host}: the advice for a store of another version is a whole command, and an open restore goes first`, () => fixture(host, 3, async at => {
    const account = host === 'cloudflare' ? ' --account "$CLOUDFLARE_ACCOUNT_ID"' : '';
    const old = await at.run('list', ...S);
    assert.equal(old.code, 2, old.text);
    assert.ok(old.text.endsWith(`Run this command: pagefeather manage upgrade --provider ${host} --record '${at.path}'${account}`), old.text);
    await upgraded(at);
    assert.equal((await back(at, 'file', 0)).code, 0);
    at.edit(record => { record.restore = { ...record.restored, phase: 'sent' }; });
    const open = await at.run('list', ...S);
    assert.equal(open.code, 2, open.text);
    assert.match(open.text, /A restore is not finished\. Run this command again: pagefeather manage restore --copy /);
    assert.doesNotMatch(open.text, /manage upgrade/);
  }));

  test(`restore: an open store move is refused, ${host}`, () => fixture(host, 3, async at => {
    await upgraded(at);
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

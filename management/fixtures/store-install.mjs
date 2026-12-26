// An install of this package with the fake providers or a local store file, for the tests of "upgrade", "restore"
// and "remove" (#4692).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fakeCloud, freshOf } from './fake-providers.mjs';
import { bytesOf, databaseOf } from './sqlite-bytes.mjs';
import { runManage } from '../install/command.mjs';
import { SCHEMA_VERSION } from '../schema.mjs';
import { sqliteDriver } from '../sqlite.mjs';
import { managementStore, newClaimId } from '../store.mjs';

export const oldSchema = version => readFileSync(new URL(`./schema-v${version}.sql`, import.meta.url), 'utf8');
export const environments = { cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture-account-key', CLOUDFLARE_ACCOUNT_ID: 'fixture-account' },
  bunny: { BUNNYNET_API_KEY: 'fixture-account-key' }, local: {} };
export const HOSTS = ['cloudflare', 'bunny', 'local'], HOSTED = ['cloudflare', 'bunny'];
export const CONFIRM = ['--confirm-store-version', String(SCHEMA_VERSION)];
export const TOKEN = 'a'.repeat(64);

async function freePort() {
  const server = createServer();
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise(done => server.close(done));
  return port;
}

// The name of a copy has the second in it, and a copy is never replaced.
export const nextSecond = () => new Promise(done => setTimeout(done, 1100));

// A complete install of this package, whose store is then replaced by one of an older version.
export async function fixture(host, version, body, { seed = '', writer, older = {} } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pf-way-'))), path = join(directory, 'record.json');
  const cloud = fakeCloud(), hooks = {}, port = await freePort();
  const fetchImpl = async (url, init) => {
    await hooks.before?.(String(url), init);
    const reply = await hooks.answer?.(String(url), init) ?? await cloud.fetchImpl(url, init);
    await hooks.after?.(String(url), init);
    return reply;
  };
  const execWith = (manage, storeOf, serves) => async (...words) => {
    let text = '';
    // The code that a command publishes knows one store version.
    cloud.state.serves = serves;
    try {
      const code = await manage(words, hooks.env ?? environments[host],
        { out: line => { text += line + '\n'; hooks.line?.(line); } },
        { store: storeOf(fetchImpl), fetchImpl, freshImpl: freshOf(fetchImpl),
          sleep: async ms => { await hooks.sleep?.(ms); }, ...hooks.options });
      return { code, text };
    } catch (error) { return { code: error.exitCode ?? 1, text: text + error.message }; }
  };
  const storeOf = fetchImpl => cloud.storeWith({ cloudflare: true, bunny: true }, fetchImpl), exec = execWith(runManage, storeOf);
  const olderExec = execWith(older.run ?? runManage, older.store ?? (fetchImpl => ({ ...storeOf(fetchImpl), version: 3 })), older.run ? 3 : undefined);
  const runWith = exec => (verb, ...args) => exec(...verb.split(' '), '--provider', host, '--record', path, ...args);
  const run = runWith(exec);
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
    await body({ state: cloud.state, run, exec, older: { run: runWith(olderExec) }, read, edit, live, put, store, bytes, copies, hooks, directory, path, port, versionNow, setStore,
      send: cloud.fetchImpl });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
export const isMove = init => String(init?.body).includes('ALTER TABLE');
export const nameOf = at => ['--copy', at.read().copies[0].path.split('/').at(-1)];

// Each command that a message prints is run as it is printed. The words are split by the rules of a shell for plain
// text, '...', \' and "$NAME". Text that a shell can read in another way is an error.
export const shellWords = (line, env) => {
  const words = [''], parts = line.match(/ +|[\w.\/:=@%+,-]+|'[^']*'|\\'|"\$[A-Z_]+"/g) ?? [];
  assert.equal(parts.join(''), line, 'text that is not plain');
  for (const part of parts) {
    if (part[0] === ' ') words.push('');
    else words[words.length - 1] += part[0] === "'" ? part.slice(1, -1) : part === "\\'" ? "'" : part[0] === '"' ? env[part.slice(2, -1)] : part;
  }
  return words;
};

// An install of this package with the fake providers or a local store file, for the tests of "upgrade", "restore"
// and "remove" (#4692).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fakeCloud, freshOf } from './fake-providers.mjs';
import { bytesOf, databaseOf } from './sqlite-bytes.mjs';
import { runManage } from '../install/command.mjs';
import { SCHEMA_VERSION } from '../schema.mjs';
import { sqliteDriver } from '../sqlite.mjs';
import { managementStore, newClaimId } from '../store.mjs';

// The tests run thousands of commands, and each command flushes its record and its copies to the disk (#5153).
// No test reads what is on the disk after a power loss, so a flush here does not wait for the disk. A file
// descriptor that is not open still gives an error. This has an effect in Node only: Deno does not see it.
fs.fsyncSync = fd => { fs.fstatSync(fd); };
syncBuiltinESMExports();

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

// The name of a copy has the second in it, and a copy is never replaced. The clock of the tests goes ahead, so
// that no test waits for the next second (#5153).
const RealDate = Date;
let ahead = 0;
globalThis.Date = class extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(RealDate.now() + ahead); }
  static now() { return RealDate.now() + ahead; }
};
export const nextSecond = async () => { ahead += 1100; };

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

// A store move that stopped. stop: the last thing that the move did.
export async function openMove(at, stop, by = at) {
  // Each call after this one is lost.
  const local = at.read().provider === 'local', cut = () => { at.hooks.before = () => { throw new Error('connection reset'); }; };
  at.hooks.options = { lossWindow: 0 };
  // A local store has no network: the text that names the state ends the command. For "retired", another program holds
  // the new store, so that its open is refused.
  let held;
  const halt = local ? () => { throw new Error('stopped'); } : cut;
  if (local && ['retired', 'cancelling'].includes(stop)) at.hooks.line = line => {
    if (!/^Keep .*move-snapshot/.test(line)) return;
    held = new DatabaseSync(at.read().move.path);
    held.exec('BEGIN IMMEDIATE');
  };
  if (stop === 'planned') at.hooks.before = (url, init) => { if (/writer\.paused/.test(String(init?.body))) { cut(); throw new Error('connection reset'); } };
  if (stop === 'staged') at.hooks.line = line => { if (/^Keep .*move-snapshot/.test(line)) halt(); };
  if (stop === 'paused') at.hooks.line = line => { if (/^The old store is paused/.test(line)) halt(); };
  const newest = () => at.live(db => db.prepare('SELECT event FROM audit ORDER BY seq DESC LIMIT 1').get().event);
  if (['retired', 'cancelling'].includes(stop)) at.hooks.after = async () => { if (await newest() === 'writer.moved') cut(); };
  if (stop === 'pointed') at.hooks.line = line => { if (/^The new store is active/.test(line)) halt(); };
  assert.notEqual((await by.run('move-store')).code, 0);
  held?.close();
  if (stop === 'cancelling' && local) at.edit(record => { record.move.cancelling = true; });
  else if (stop === 'cancelling') {
    at.hooks.before = null;
    at.hooks.after = async () => { if (at.read().move.cancelling) cut(); };
    assert.notEqual((await by.run('move-store', '--cancel')).code, 0);
    assert.equal(at.read().move.cancelling, true);
  }
  at.hooks.line = at.hooks.before = at.hooks.after = null;
  const { move, storeId } = at.read();
  assert.deepEqual([Boolean(move.pointed), storeId === move.source.storeId], [stop === 'pointed', stop !== 'pointed']);
  if (stop !== 'cancelling') assert.equal(await newest() === 'writer.moved', stop === 'retired', await newest());
}
export const takesWrites = async (at, tenant = 'after') => {
  const end = await at.run('status');
  assert.equal(end.code, 0, end.text);
  const made = await at.run('tenant add', '--tenant', tenant);
  assert.equal(made.code, 0, made.text);
};
// The code of v0.8.0. run is null where this clone does not have the tag.
export async function olderPackage() {
  const root = fileURLToPath(new URL('../..', import.meta.url)), to = await mkdtemp(join(tmpdir(), 'pf-older-'));
  process.once('exit', () => rmSync(to, { recursive: true, force: true }));
  try {
    execFileSync('git', ['-C', root, 'archive', '-o', join(to, 'older.tar'), 'v0.8.0', 'management', 'deploy', 'package.json'], { stdio: 'ignore' });
    execFileSync('tar', ['-xf', join(to, 'older.tar'), '-C', to]);
    const at = path => import(pathToFileURL(join(to, 'management', path)).href);
    const [{ runManage: run }, { hostedStore }] = await Promise.all(['install/command.mjs', 'install/store-ops.mjs'].map(at));
    return { name: 'the code of v0.8.0', run, store: fetchImpl => hostedStore({ fetchImpl, sleep: async () => {} }) };
  } catch (error) {
    // In CI the tests with the older package must run: the jobs there fetch the tag. The copy of a mutant has no .git.
    if (process.env.CI && existsSync(join(root, '.git'))) throw new Error('CI has no tag v0.8.0', { cause: error });
    return { name: 'this package with store version 3 (the tag v0.8.0 is not here)', run: null };
  }
}

// The create call of the service of each host. loseCreate: that call does not arrive, so its steps are "sent".
export const CREATES = { cloudflare: ['PUT', /\/workers\/scripts\/[^/]+$/], bunny: ['POST', /\/compute\/script$/] };
export async function loseCreate(at, host, ...words) {
  const [method, path] = CREATES[host];
  let lost = 0, request;
  at.hooks.before = (url, init) => {
    if (init?.method !== method || !path.test(new URL(url).pathname)) return;
    lost++;
    request = { url, init };
    throw new Error('connection reset');
  };
  const said = await at.run('install', ...words);
  at.hooks.before = null;
  assert.deepEqual([lost, said.code === 0], [1, false], said.text);
  // late(): the same call arrives now.
  return { ...said, late: () => at.send(request.url, request.init) };
}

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

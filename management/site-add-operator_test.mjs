// The operator commands of a site add (#4331; W8, W21 and SHOULD 3 of TM-MS1224). Real
// SQLite, the real command line, real processes for a child that still runs, and a fake
// account. No request leaves this machine.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstatSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodePath } from './fixtures/command-fixture.mjs';
import { actions, siteAddRequest } from './actions.mjs';
import { issueToken } from './auth.mjs';
import { runManage } from './install/command.mjs';
import { CLI_SENTENCES } from './install/site-add-ops.mjs';
import { childState, LIMIT_MARGIN_MS } from './install/site-add-child.mjs';
import { withLock } from '../deploy/provision/site-state.mjs';
import { addPaths } from './site-add-paths.mjs';
import { SITE_ADD_TIMEOUT, siteAddService } from './site-add.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore, newClaimId as id } from './store.mjs';

const node = await nodePath();
const here = dirname(fileURLToPath(import.meta.url));
const ACCOUNT = '1'.repeat(32), NONCE = 'a'.repeat(20), OTHER = 'b'.repeat(20);
const TOKEN = 'w'.repeat(40), SITE_TOKEN = 'canary-site-token-4331', PASSWORD = 'canary-password-4331';
const ATTEMPT = 'pagefeather-add-' + NONCE, MARK = 'pagefeather-standalone';
const BUCKET = 'pf-sa-blog-media-' + NONCE, TITLE = 'pf-sa-blog-oc-' + NONCE;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const until = async condition => {
  for (let i = 0; i < 1500; i++) { if (await condition()) return; await sleep(10); }
  throw new Error('the condition did not come');
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// An account in memory. "broken" names a part of a path that does not answer.
function account() {
  const state = { scripts: new Map(), reservations: [], kv: [], buckets: [], broken: null, calls: [], stuck: false, page: 200,
    // What wp-login.php answers. null: no answer. The default is an accepted login.
    login: { status: 302, cookie: 'wordpress_logged_in_x=1; path=/' }, subdomain: 'acct', sent: [] };
  const reply = (result, status = 200, info) => new Response(JSON.stringify(
    { success: status < 300, result, errors: [], ...(info ? { result_info: info } : {}) }), { status });
  state.fetch = (url, options = {}) => {
    const { hostname, pathname } = new URL(url), method = options.method ?? 'GET';
    state.calls.push(method + ' ' + pathname);
    if (hostname !== 'api.cloudflare.com') {
      state.sent.push({ url, ...options });
      if (pathname !== '/wp-login.php') return Promise.resolve(new Response('', { status: state.page }));
      if (state.login === null) return Promise.reject(new TypeError(`fetch failed ${options.body}`));
      const { status, cookie, location } = state.login;
      return Promise.resolve(new Response('', { status,
        headers: { ...(cookie ? { 'set-cookie': cookie } : {}), ...(location ? { location } : {}) } }));
    }
    const path = pathname.replace(`/client/v4/accounts/${ACCOUNT}`, '');
    if (state.broken && (method + ' ' + path).includes(state.broken)) return Promise.resolve(reply(null, 403));
    const [, first, second, third, fourth] = path.split('/');
    const without = (list, test) => { if (!state.stuck) list.splice(0, list.length, ...list.filter(item => !test(item))); };
    if (method === 'DELETE') {
      if (second === 'scripts' && !state.stuck) state.scripts.delete(third);
      if (second === 'workers') without(state.reservations, item => item.id === third);
      if (second === 'kv') without(state.kv, item => item.id === fourth);
      if (first === 'r2') without(state.buckets, name => name === third);
      return Promise.resolve(reply(null));
    }
    if (path === '/workers/scripts') return Promise.resolve(reply([...state.scripts.keys()].map(name => ({ id: name }))));
    if (path === '/workers/subdomain') {
      state.asked = options;
      if (state.lost) return Promise.reject(new TypeError(`bad header ${options.headers.authorization}`));
      return Promise.resolve(reply({ subdomain: state.subdomain }));
    }
    // A name that is not in the Worker list: the settings read answers 404, with code 10222 for a reserved name and
    // 10007 otherwise. state.reserved gives another answer for each such name, and null gives none.
    if (second === 'scripts' && !state.scripts.has(third)) {
      if (state.reserved === null) return Promise.reject(new TypeError('fetch failed'));
      const { status, code } = state.reserved ??
        { status: 404, code: state.reservations.some(item => item.name === third) ? 10222 : 10007 };
      return Promise.resolve(new Response(JSON.stringify({ success: status < 300, result: status < 300 ? { tags: [] } : null,
        errors: code ? [{ code, message: 'fixture' }] : [] }), { status }));
    }
    if (second === 'scripts') return Promise.resolve(reply({ tags: state.scripts.get(third) }));
    if (path === '/workers/workers') return Promise.resolve(reply(state.reservations));
    if (path === '/storage/kv/namespaces') return Promise.resolve(reply(state.kv));
    if (path === '/r2/buckets') return Promise.resolve(reply({ buckets: state.buckets.map(name => ({ name })) }));
    if (fourth === 'objects') return Promise.resolve(reply([]));
    return Promise.resolve(reply(null, 404));
  };
  // What a finished add of this nonce leaves.
  state.made = (tags = [MARK, ATTEMPT]) => {
    state.scripts.set('blog', tags);
    state.buckets.push(BUCKET);
    state.kv.push({ id: 'k1', title: TITLE });
  };
  return state;
}

// A store with one add that ran and was then set to "unknown", and its private folder.
async function setup(body, { recover = true, claim = true, folder = true } = {}) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-op-' }));
  const children = [];
  let open;
  try {
    const writeRoot = join(dir, 'root'), stateDir = join(dir, 'state'), workDir = join(dir, 'work');
    for (const path of [writeRoot, stateDir, workDir, join(dir, 'package/bin')]) await Deno.mkdir(path, { recursive: true, mode: 0o700 });
    const config = join(dir, 'config.json'), recordPath = join(dir, 'record.json');
    await Deno.writeTextFile(config, JSON.stringify({ packageRoot: join(dir, 'package'), version: '0.6.0', node, workDir,
      addProfiles: [{ tenant: 't', accountId: ACCOUNT, tokenEnv: 'WRITE', writeRoot, stateDir }] }));
    await Deno.writeTextFile(join(dir, 'package/package.json'), JSON.stringify({ name: 'pagefeather', version: '0.6.0', type: 'module' }));
    const provider = account();
    const f = { dir, writeRoot, stateDir, workDir, config, recordPath, provider, lines: [], waits: [], children };
    const env = { PF_MANAGEMENT_STATUS_CONFIG: config, WRITE: TOKEN };
    f.manage = async (argv, deps = {}) => {
      f.lines.length = 0;
      const [verb, ...rest] = argv;
      const code = await runManage([...verb.split(' '), '--provider', 'local', '--record', recordPath, ...rest], env,
        { out: line => f.lines.push(line) }, { fetchImpl: provider.fetch, sleep: async ms => { f.waits.push(ms); await deps.during?.(); },
          terminal: false, ...deps });
      return { code, text: f.lines.join('\n') };
    };
    await f.manage(['install']);
    const record = JSON.parse(await Deno.readTextFile(recordPath));
    open = new DatabaseSync(record.storePath);
    const store = managementStore(sqliteDriver(open), { storeId: record.storeId, generation: record.generation, commands: ['site-add'] });
    const won = async promise => assert.equal((await promise).kind, 'won');
    const dev = issueToken(), lead = issueToken();
    await won(store.tenants.add({ claimId: id(), actor: 'op', tenant: 't' }));
    for (const [principal, token, action] of [['dev', dev, actions.siteAdd], ['lead', lead, actions.siteAddApprove]]) {
      await won(store.principals.add({ claimId: id(), actor: 'op', tenant: 't', principal }));
      await won(store.tokens.issue({ claimId: id(), actor: 'op', tenant: 't', principal, digest: token.digest, ttl: 3600000 }));
      await won(store.grants.add({ claimId: id(), actor: 'op', tenant: 't', principal, action, site: null }));
    }
    const operationId = id();
    await won(store.operations.submit({ claimId: operationId, tenant: 't', site: 'blog', key: 'k', request: siteAddRequest('blog'),
      action: actions.siteAdd, requesterDigest: dev.digest, ttl: 600000 }));
    const approvalId = id(), digest = (await store.operations.get('t', 'blog', operationId)).digest;
    await won(store.approvals.issue({ claimId: approvalId, tenant: 't', site: 'blog', operationId, approverDigest: lead.digest,
      configRevision: 'c1', ttl: 60000, digest }));
    if (claim) {
      await won(store.operations.claim({ claimId: id(), tenant: 't', site: 'blog', operationId, approvalId, configRevision: 'c1' }));
    }
    if (recover) await won(store.operations.recover({ claimId: id(), actor: 'service', tenant: 't', site: 'blog', operationId }));

    const paths = addPaths(writeRoot, operationId);
    if (folder) await Deno.mkdir(paths.folder, { mode: 0o700 });
    const put = (path, text) => Deno.writeTextFile(path, text, { mode: 0o600 });
    if (folder) await put(paths.started, '');
    const flags = ['--tenant', 't', '--site', 'blog', '--operation', operationId];
    Object.assign(f, { db: open, store, paths, operationId, put, flags, lead: lead.digest, digest,
      row: () => store.operations.get('t', 'blog', operationId),
      siteRow: async () => (await store.sites.list('t'))[0]?.state ?? 'absent',
      audit: async () => store.audit.list('t'),
      // The add verbs with the flags of this add.
      add: (verb, more = [], deps) => f.manage(['add ' + verb, ...flags, ...more], deps),
      async records(files = ['', '.upload']) {
        await put(paths.retry, JSON.stringify({ account: ACCOUNT, name: 'blog', kind: 'wp', nonce: NONCE,
          adminFile: paths.admin, tokenFile: paths.token }));
        for (const suffix of files.filter(Boolean)) await put(paths.retry + suffix, JSON.stringify({ nonce: NONCE }));
      },
      async secrets() {
        await put(paths.token, SITE_TOKEN + '\n');
        await put(paths.admin, JSON.stringify({ user: 'admin', password: PASSWORD, site: 'blog' }));
      },
      // The start marker is older than the time limit of an add.
      async old() {
        const time = new Date(Date.now() - SITE_ADD_TIMEOUT - 120000);
        await Deno.utime(paths.started, time, time);
      } });
    await body(f);
  } finally {
    for (const child of children) { try { process.kill(-child, 'SIGKILL'); } catch { /* gone */ } }
    open?.close();
    await Deno.remove(dir, { recursive: true });
  }
}

// A real process that holds the real site lock of the CLI and the retry lock, as a CLI
// child does that outlived its service.
async function orphan(f, { locks = true } = {}) {
  const script = join(f.dir, 'orphan.mjs');
  await f.put(script, `
import { writeFileSync } from 'node:fs';
import { withLock } from ${JSON.stringify(join(here, '../deploy/provision/site-state.mjs'))};
const forever = () => new Promise(() => setInterval(() => {}, 1000));
const hold = async () => {
  if (${locks}) writeFileSync(${JSON.stringify(f.paths.retry + '.lock')}, JSON.stringify({ pid: process.pid }));
  writeFileSync(${JSON.stringify(join(f.dir, 'ready'))}, '');
  await forever();
};
await (${locks} ? withLock(${JSON.stringify(f.stateDir)}, 'blog', hold) : hold());
`);
  const child = spawn(node, [script], { detached: true, stdio: 'ignore' });
  const gone = new Promise(done => child.on('exit', done));
  f.children.push(child.pid);
  await until(() => existsSync(join(f.dir, 'ready')));
  return { pid: child.pid, kill: async () => { child.kill('SIGKILL'); await gone; } };
}

const refused = (promise, pattern) => assert.rejects(promise, error => {
  assert.equal(error.exitCode, 2, error.message);
  assert.match(error.message, pattern);
  return true;
});

const writers = paths => [['finish', ['--yes']], ['settle', ['--state', 'failed', '--evidence', 'left_as_named']],
  ['remove', ['--yes']], ['hand-over', ['--out', join(paths.folder, '../../out.json')]]];

Deno.test('W21 while a child of the add lives, no command changes anything, also after the time limit', () =>
  setup(async f => {
    await f.records();
    await f.secrets();
    f.provider.made();
    const child = await orphan(f);
    await f.old();
    const before = readdirSync(f.paths.folder).sort();
    for (const [verb, more] of writers(f.paths)) await refused(f.add(verb, more), /A child of this add can still run/);
    assert.deepEqual(readdirSync(f.paths.folder).sort(), before);
    assert.equal((await f.row()).state, 'unknown');
    assert.equal(f.provider.calls.length, 0);
    assert.match((await f.add('inspect')).text, /child: can still run: process \d+ holds the site lock/);
    // The control: the same add, after the child is gone.
    await child.kill();
    assert.match((await f.add('inspect')).text, /child: none runs/);
    assert.equal((await f.add('settle', ['--state', 'failed', '--evidence', 'left_as_named'])).code, 0);
  }));

Deno.test('W21 a child with no lock yet is shown gone only by the time limit', () =>
  setup(async f => {
    const child = await orphan(f, { locks: false });
    const settle = () => f.add('settle', ['--state', 'failed', '--evidence', 'left_as_named']);
    await refused(settle(), /nothing shows that it ended/);
    await child.kill();
    await refused(settle(), /nothing shows that it ended/);
    await f.old();
    assert.equal((await settle()).code, 0);
  }));

Deno.test('W21 what shows that a child is gone, and what does not', () =>
  setup(async f => {
    const lock = join(f.stateDir, 'sites/blog.lock'), retry = f.paths.retry + '.lock';
    await Deno.mkdir(dirname(lock), { mode: 0o700 });
    const state = extra => childState({ stateDir: f.stateDir, site: 'blog', folder: f.paths.folder, ...extra });
    const marker = statSync(f.paths.started).mtimeMs, iso = time => new Date(time).toISOString();
    const gone = 2 ** 22 + 12345;
    assert.equal(alive(gone), false);
    assert.equal((await state()).alive, true);
    // A dead holder of the site lock that started after the marker.
    await f.put(lock, `${gone}\n${iso(marker + 1000)}\nt\n`);
    assert.equal((await state()).alive, false);
    // A dead holder from before the marker is not the child of this start.
    await f.put(lock, `${gone}\n${iso(marker - 60000)}\nt\n`);
    assert.equal((await state()).alive, true);
    // A live pid that started at another time than the lock says is another process.
    await f.put(lock, `${process.pid}\n${iso(marker + 1000)}\nt\n`);
    assert.equal((await state({ startTime: () => marker + 1000 })).alive, true);
    assert.equal((await state({ startTime: () => marker + 100000 })).alive, false);
    // A start time that cannot be read, and a lock that cannot be read, count as held.
    assert.equal((await state({ startTime: () => NaN })).alive, true);
    await f.put(lock, 'x');
    await f.old();
    assert.equal((await state()).alive, true);
    assert.ok((await state()).why.includes(lock));
    await Deno.remove(lock);
    assert.equal((await state()).alive, false);
    // A live pid in the retry lock that started after the marker is a child.
    await f.put(retry, JSON.stringify({ pid: process.pid }));
    assert.equal((await state({ startTime: () => Date.now() })).alive, true);
    // A retry lock that names no process counts until the time limit of the add, not after.
    const limit = statSync(f.paths.started).mtimeMs + SITE_ADD_TIMEOUT + LIMIT_MARGIN_MS;
    for (const text of ['{', '']) {
      await f.put(retry, text);
      const early = await state({ now: limit });
      assert.equal(early.alive, true, text);
      assert.ok(early.why.includes(retry));
      assert.equal((await state({ now: limit + 1 })).alive, false, text);
    }
    // A saved reply shows that the supervisor saw its child close. An older reply does not.
    await Deno.remove(retry);
    await f.put(f.paths.started, '');
    await f.put(f.paths.envelope, '{}');
    assert.equal((await state()).alive, false);
    const before = new Date(statSync(f.paths.started).mtimeMs - 60000);
    await Deno.utime(f.paths.envelope, before, before);
    assert.equal((await state()).alive, true);
  }));

Deno.test('W21 an add that the store shows as running is not touched', () =>
  setup(async f => {
    await f.old();
    for (const [verb, more] of writers(f.paths)) await refused(f.add(verb, more), /shows this add as running.*write switch and the site add on/);
    assert.equal((await f.row()).state, 'running');
    assert.equal((await f.add('inspect')).code, 0);
  }, { recover: false }));

Deno.test('W21 one operator command at a time works on an add', () =>
  setup(async f => {
    await f.old();
    await Deno.writeTextFile(f.paths.folder + '.operator.lock', `${process.pid} ${(await import('node:os')).hostname()}`);
    await refused(f.add('settle', ['--state', 'failed', '--evidence', 'left_as_named']), /Another command/);
    await Deno.remove(f.paths.folder + '.operator.lock');
  }));

Deno.test('W8 settle needs an evidence word that permits the state', () =>
  setup(async f => {
    await f.old();
    await refused(f.add('settle', ['--state', 'failed']), /needs --evidence/);
    await refused(f.add('settle', ['--state', 'completed', '--evidence', 'left_as_named']), /needs --evidence/);
    await refused(f.add('settle', ['--state', 'failed', '--evidence', 'trust_me']), /needs --evidence/);
    assert.equal((await f.row()).state, 'unknown');
    // failed with left_as_named keeps the site row.
    f.provider.made();
    const done = await f.add('settle', ['--state', 'failed', '--evidence', 'left_as_named']);
    assert.equal(done.code, 0);
    assert.match(done.text, /worker blog/);
    assert.equal(await f.siteRow(), 'pending');
    assert.ok((await f.audit()).some(row => row.event === 'operation.settle.failed.left_as_named'));
    assert.match((await f.manage(['site list', '--tenant', 't'])).text, /^site blog \(pending\) not confirmed$/);
    // #4692: the list says only that the store holds a Worker, and shows no id of it.
    f.db.prepare("UPDATE sites SET account_id = ?, worker_name = 'blog', worker_id = ? WHERE id = 'blog'")
      .run('1'.repeat(32), '2'.repeat(32));
    // Only an active site shows confirmed.
    assert.match((await f.manage(['site list', '--tenant', 't'])).text, /^site blog \(pending\) not confirmed$/);
    f.db.prepare("UPDATE sites SET state = 'active' WHERE id = 'blog'").run();
    assert.match((await f.manage(['site list', '--tenant', 't'])).text, /^site blog confirmed$/);
  }));

Deno.test('an unknown add that owns its pending row follows the rule of every add', () =>
  setup(async f => {
    await f.old();
    const done = await f.add('settle', ['--state', 'partial', '--evidence', 'left_as_named']);
    assert.match(done.text, /The site row stays \(state pending\), so the name stays held\./);
    assert.equal(await f.siteRow(), 'pending');
    // It is not unknown any more, and it still owns the row: a later settle is permitted.
    assert.equal((await f.add('settle', ['--state', 'failed', '--evidence', 'nothing_left'])).code, 0);
    assert.equal(await f.siteRow(), 'absent');
  }));

Deno.test('an unknown add with no site row is ended with left_as_named, and no name is said to be held', () =>
  setup(async f => {
    await f.old();
    f.db.exec("DELETE FROM sites WHERE id = 'blog'");
    await refused(f.add('settle', ['--state', 'failed', '--evidence', 'nothing_left']), /This add is not open/);
    const done = await f.add('settle', ['--state', 'failed', '--evidence', 'left_as_named']);
    assert.equal(done.code, 0);
    assert.match(done.text, /No site row is there, so this add holds no name\./);
    assert.doesNotMatch(done.text, /stays held/);
    assert.equal((await f.row()).state, 'failed');
  }));

Deno.test('an unknown add whose site row is not its own is ended with left_as_named only', () =>
  setup(async f => {
    await f.old();
    f.db.exec("UPDATE sites SET state = 'active' WHERE id = 'blog'");
    await refused(f.add('settle', ['--state', 'failed', '--evidence', 'nothing_left']), /This add is not open/);
    const done = await f.add('settle', ['--state', 'failed', '--evidence', 'left_as_named']);
    assert.equal(done.code, 0);
    // The name is held by the active site, and the text does not say that this add holds it.
    assert.match(done.text, /The site row stays \(state active\), so the name stays held\./);
    assert.deepEqual([(await f.row()).state, await f.siteRow()], ['failed', 'active']);
    await refused(f.add('settle', ['--state', 'partial', '--evidence', 'left_as_named']), /This add is not open/);
  }));

Deno.test('W8 nothing_left needs two complete readings with nothing of the name or the nonce', () =>
  setup(async f => {
    await f.records();
    await f.old();
    const settle = deps => f.add('settle', ['--state', 'failed', '--evidence', 'nothing_left'], deps);
    const left = {
      worker: () => f.provider.scripts.set('blog', []),
      reservation: () => f.provider.reservations.push({ id: 'r1', name: 'blog', tags: [] }),
      bucket: () => f.provider.buckets.push(BUCKET),
      'bucket with no nonce': () => f.provider.buckets.push('pf-sa-blog-media'),
      namespace: () => f.provider.kv.push({ id: 'k1', title: TITLE }),
      probe: () => f.provider.scripts.set('pf-plancheck-' + NONCE, []),
    };
    for (const [name, make] of Object.entries(left)) {
      const clean = account();
      Object.assign(f.provider, { scripts: clean.scripts, reservations: [], kv: [], buckets: [] });
      make();
      await refused(settle(), /is left/, name);
    }
    Object.assign(f.provider, { scripts: new Map(), reservations: [], kv: [], buckets: [] });
    // Each read that fails.
    for (const part of ['GET /workers/scripts', 'GET /workers/workers', 'GET /storage/kv', 'GET /r2/buckets']) {
      f.provider.broken = part;
      await refused(settle(), /not read completely/);
    }
    f.provider.broken = null;
    // It comes back between the two readings.
    await refused(settle({ during: () => f.provider.buckets.push(BUCKET) }), /is left/);
    assert.equal(await f.siteRow(), 'pending');
    // Another site, and the probe of another add, are not of this add.
    f.provider.buckets.splice(0, 1, 'pf-sa-blog-2-media', 'pf-sa-blog-media-old');
    f.provider.scripts.set('pf-plancheck-' + OTHER, []);
    f.waits.length = 0;
    assert.equal((await settle()).code, 0);
    assert.deepEqual(f.waits, [120000]);
    assert.equal(await f.siteRow(), 'absent');
  }));

Deno.test('W8 with no record of the nonce, each probe of the account stops nothing_left', () =>
  setup(async f => {
    await f.old();
    f.provider.scripts.set('pf-plancheck-' + OTHER, []);
    await refused(f.add('settle', ['--state', 'failed', '--evidence', 'nothing_left']), /is left/);
  }));

Deno.test('W8 site_answers needs the Worker of this add and an answer of the site', () =>
  setup(async f => {
    await f.records();
    await f.old();
    const settle = () => f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']);
    await refused(settle(), /not shown to be of this add/);
    for (const tags of [[], [MARK], [MARK, 'pagefeather-add-' + OTHER], [ATTEMPT]]) {
      f.provider.scripts.set('blog', tags);
      await refused(settle(), /not shown to be of this add/);
    }
    f.provider.scripts.set('blog', [MARK, ATTEMPT]);
    await f.secrets();
    for (const status of [404, 500]) {
      f.provider.login = { status };
      await refused(settle(), /did not confirm the saved administrator login/);
    }
    f.provider.login = { status: 302, cookie: 'wordpress_logged_in_x=1; path=/' };
    assert.equal((await settle()).code, 0);
    assert.equal(await f.siteRow(), 'active');
  }));

const settled = f => f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']);
// A refusal of "settle" with this password: nothing changes, and the password is in no output.
const unsettled = async (f, pattern) => {
  await assert.rejects(settled(f), error => {
    assert.equal(error.exitCode, 2, error.message);
    assert.match(error.message, pattern);
    assert.match(error.message, /Nothing was changed/);
    assert.ok(!error.message.includes(PASSWORD));
    return true;
  });
  assert.ok(!f.lines.join('\n').includes(PASSWORD));
  assert.equal((await f.row()).state, 'unknown');
  assert.equal(await f.siteRow(), 'pending');
};
const ready = async f => {
  await f.records();
  await f.secrets();
  await f.old();
  f.provider.scripts.set('blog', [MARK, ATTEMPT]);
};

Deno.test('#4488 only an accepted login settles the add', () =>
  setup(async f => {
    await ready(f);
    const cookie = 'wordpress_logged_in_x=1; path=/';
    for (const [login, pattern] of [
      [{ status: 302, location: '/wp-admin/install.php' }, /did not confirm.*HTTP 302.*add finish --yes/],
      [{ status: 302, cookie: 'wordpress_logged_in_x=%20; path=/' }, /did not confirm/],
      [{ status: 302, cookie: 'wordpress_logged_in_x=1; Max-Age=0' }, /did not confirm/],
      [{ status: 200 }, /did not accept.*not finished, or the password was changed.*left_as_named/],
      [{ status: 200, cookie }, /did not accept/],
      [{ status: 404 }, /did not confirm.*HTTP 404/],
      [{ status: 500 }, /did not confirm.*HTTP 500/],
      [null, /did not confirm.*no answer/],
    ]) {
      f.provider.login = login;
      await unsettled(f, pattern);
    }
    // The home page is not part of the check.
    f.provider.login = { status: 302, cookie };
    f.provider.page = 500;
    f.provider.sent.length = 0;
    assert.equal((await settled(f)).code, 0);
    assert.equal(await f.siteRow(), 'active');
    assert.ok(!f.lines.join('\n').includes(PASSWORD));
    assert.deepEqual(f.provider.sent.map(call => [call.url, call.method, call.redirect]),
      [['https://blog.acct.workers.dev/wp-login.php', 'POST', 'manual']]);
  }));

Deno.test('#4488 a saved login that is not of this site is refused, and no request is sent', () =>
  setup(async f => {
    await ready(f);
    const good = { user: 'admin', password: PASSWORD, site: 'blog' };
    await Deno.remove(f.paths.admin);
    await unsettled(f, /is missing, or it is not the administrator login.*left_as_named/);
    for (const text of ['{', 'null', JSON.stringify({ ...good, site: 'other' }), JSON.stringify({ ...good, user: 'root' }),
      JSON.stringify({ ...good, password: 'short' }), JSON.stringify({ ...good, password: [PASSWORD] })]) {
      await f.put(f.paths.admin, text);
      await unsettled(f, /is missing, or it is not the administrator login/);
    }
    assert.deepEqual(f.provider.sent, []);
  }));

Deno.test('#4488 no password goes to a Worker that is not of this add', () =>
  setup(async f => {
    await ready(f);
    for (const tags of [[], [MARK], [MARK, 'pagefeather-add-' + OTHER], [ATTEMPT]]) {
      f.provider.scripts.set('blog', tags);
      await refused(settled(f), /not shown to be of this add/);
    }
    f.provider.scripts.clear();
    await refused(settled(f), /not shown to be of this add/);
    assert.deepEqual(f.provider.sent, []);
  }));

Deno.test('#4488 the subdomain read has a time limit, and only a checked name makes the address', () =>
  setup(async f => {
    await ready(f);
    for (const subdomain of [undefined, 'evil.example/#', 'a@evil', ['acct']]) {
      f.provider.subdomain = subdomain;
      await unsettled(f, /subdomain of the account was not read/);
    }
    assert.ok(f.provider.asked.signal instanceof AbortSignal);
    assert.equal(f.provider.asked.redirect, 'manual');
    assert.deepEqual(f.provider.sent, []);
  }));

Deno.test('#4488 a failed subdomain read shows no token', () =>
  setup(async f => {
    await ready(f);
    f.provider.lost = true;
    await unsettled(f, /subdomain of the account was not read/);
    await assert.rejects(settled(f), error => !error.message.includes(TOKEN) && !String(error.cause).includes(TOKEN));
    assert.ok(!f.lines.join('\n').includes(TOKEN));
    assert.deepEqual(f.provider.sent, []);
  }));

const ACCEPTED = { status: 302, cookie: 'wordpress_logged_in_x=1; path=/' };
for (const [kind, login] of [['a redirect to the installer', { status: 302, location: '/wp-admin/install.php' }],
  ['a 404', { status: 404 }], ['no answer', null]]) {
  Deno.test('#4488 an unconfirmed login names finish, and finish then settle work: ' + kind, () =>
    setup(async f => {
      await ready(f);
      f.provider.login = login;
      await unsettled(f, /did not confirm.*Run "add finish --yes".*add settle --state partial --evidence left_as_named/);
      // The CLI removes its records when the resume ends well.
      await f.put(join(f.dir, 'package/bin/pagefeather.mjs'), `
import { rmSync } from 'node:fs';
for (const suffix of ['', '.upload']) rmSync(${JSON.stringify(f.paths.retry)} + suffix);
process.stdout.write(${JSON.stringify(replyOf(0, STEPS))});
`);
      assert.equal((await f.add('finish', ['--yes'])).code, 0);
      f.provider.login = ACCEPTED;
      assert.equal((await settled(f)).code, 0);
      assert.equal(await f.siteRow(), 'active');
    }));
}

Deno.test('#4488 an unconfirmed login with no way to finish does not name it', () =>
  setup(async f => {
    await f.secrets();
    await f.old();
    f.provider.scripts.set('blog', [MARK, ATTEMPT]);
    f.provider.login = { status: 404 };
    const later = /did not confirm(?!.*add finish).*Try again later.*add settle --state partial --evidence left_as_named/;
    // No retry file, and a completed reply.
    await f.put(f.paths.envelope, replyOf(0, STEPS));
    await unsettled(f, later);
    // The records are there, and the reply says completed.
    await f.records();
    await unsettled(f, later);
    // The records are there, and "finish" is not for a failed add.
    await Deno.remove(f.paths.envelope);
    assert.equal((await f.add('settle', ['--state', 'failed', '--evidence', 'left_as_named'])).code, 0);
    await refused(settled(f), later);
    assert.equal((await f.add('settle', ['--state', 'partial', '--evidence', 'left_as_named'])).code, 0);
    await refused(settled(f), /Run "add finish --yes"/);
  }));

const STEPS = ['probe', 'reservation', 'bucket', 'kv', 'script', 'route', 'install'];
const replyOf = (code, made) => JSON.stringify({ command: 'site add', site: 'blog', code, made });

Deno.test('W8 with no record of the nonce, site_answers needs the completed reply and one attempt tag', () =>
  setup(async f => {
    await f.old();
    await f.secrets();
    const settle = () => f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']);
    const no = async tags => {
      f.provider.scripts.set('blog', tags);
      await refused(settle(), /not shown to be of this add/);
    };
    // No reply: the mark is on each Worker of the CLI.
    f.provider.made([MARK]);
    await no([MARK]);
    await no([MARK, ATTEMPT]);
    // A reply that does not say completed: partial, refused, failed or torn.
    for (const reply of [replyOf(3, STEPS), replyOf(2, []), replyOf(1, []), replyOf(0, STEPS).slice(0, 40)]) {
      await f.put(f.paths.envelope, reply);
      await no([MARK, ATTEMPT]);
    }
    // A completed reply of an earlier child.
    await f.put(f.paths.envelope, replyOf(0, STEPS));
    await Deno.utime(f.paths.envelope, new Date(1000), new Date(1000));
    await no([MARK, ATTEMPT]);
    // The reply is good: no attempt tag, two of them, and no mark.
    await f.put(f.paths.envelope, replyOf(0, STEPS));
    await no([MARK]);
    await no([MARK, ATTEMPT, 'pagefeather-add-' + OTHER]);
    await no([ATTEMPT]);
    // A nonce on disk that does not match is a refusal, whatever the reply says.
    await f.records();
    await no([MARK, 'pagefeather-add-' + OTHER]);
    assert.equal((await f.row()).state, 'unknown');
    assert.equal(await f.siteRow(), 'pending');
    for (const suffix of ['', '.upload']) await Deno.remove(f.paths.retry + suffix);
    f.provider.scripts.set('blog', [MARK, ATTEMPT]);
    assert.equal((await settle()).code, 0);
    assert.equal(await f.siteRow(), 'active');
  }));

// A "finish" whose CLI ends with code 2 and this reply.
const ends = async (f, reply) => {
  await f.put(join(f.dir, 'package/bin/pagefeather.mjs'),
    `process.stdout.write(${JSON.stringify(reply)});\nprocess.exitCode = 2;\n`);
  return f.add('finish', ['--yes']);
};
const failed = (error, more = {}) => JSON.stringify({ schema: 1, command: 'site add', site: 'blog', code: 2, made: STEPS, error, ...more });
const INSTALLED = 'error: WordPress is already installed. Resume could not verify the saved admin login, so the retry and credential files were kept.';
const why = text => text.split('\n').filter(row => row.startsWith('why:'));
const next = text => text.split('\n').filter(row => row.startsWith('Next:'));
const NO_DEPLOYMENT = 'error: Cloudflare reports no deployment for this reservation. Keep all files and retry --resume.';
const PRINTED = [
  'WordPress is already installed, and the run could not verify the saved administrator login. "add finish" ends the same way until the site takes that login.',
  'the Worker was made, and the WordPress install did not finish.',
  'Cloudflare reports no deployment for the reserved Worker.',
  'the uploaded Worker was not shown to be of this add.',
  'the bindings of the Worker are not the bindings of this add.',
  'the bucket and the KV namespace of this add were not verified.',
  'the token file or the administrator file of this add is missing or not valid.',
  'the version of the Worker changed during the run.',
  'the reservation of the Worker name was not verified as of this add.',
  'the record of the reserved Worker is missing.',
  'the site was added, and it failed the check against the static files of the release of the installed pagefeather.',
  'the site was added, and the check after the install failed.',
  'the site was added, and the check after the install could not reach it.',
  'the site was added, and its static files were not checked.',
  'the retry file is locked by another run.',
];

Deno.test('#4503 each known sentence prints its own line', () =>
  setup(async f => {
    await ready(f);
    assert.equal(CLI_SENTENCES.length, PRINTED.length);
    for (const [at, { said }] of CLI_SENTENCES.entries()) {
      await f.put(f.paths.envelope, failed({ kind: 'refused', message: 'error: ' + said }));
      assert.deepEqual(why((await f.add('inspect')).text), ['why: ' + PRINTED[at]], said);
    }
    await f.put(f.paths.envelope, failed({ kind: 'refused', message: INSTALLED }, { command: 'worker add' }));
    assert.match(why((await f.add('inspect')).text)[0], /no known reason/);
  }));

Deno.test('#4503 the next step of a reservation with no deployment follows the state of the add', () =>
  setup(async f => {
    await ready(f);
    const said = await ends(f, failed({ kind: 'refused', message: NO_DEPLOYMENT }));
    const stops = ' When a bucket or a KV namespace of this add is listed, that command says if a deployment is there and stops: use "add remove --delete-site --yes" only if it says that there is none and you do not need the data.';
    const again = ['Next: run "add finish --yes" one more time after 3 minutes. If it ends the same way, run "add remove --yes".' + stops];
    assert.deepEqual(next(said.text), again);
    assert.deepEqual(next((await f.add('inspect')).text), again);
    assert.equal((await f.add('settle', ['--state', 'failed', '--evidence', 'left_as_named'])).code, 0);
    await f.put(f.paths.envelope, failed({ kind: 'refused', message: NO_DEPLOYMENT }));
    const ended = (await f.add('inspect')).text;
    assert.deepEqual(next(ended), ['Next: run "add remove --yes".' + stops]);
    assert.doesNotMatch(why(ended)[0], /finish|3 minutes/);
    f.provider.scripts.clear();
    f.provider.buckets.length = f.provider.kv.length = 0;
    assert.equal((await f.add('settle', ['--state', 'failed', '--evidence', 'nothing_left'])).code, 0);
    // The row is one that "settle" takes, and the site is not pending: the add is closed.
    const closed = (await f.add('inspect')).text;
    assert.equal(why(closed).length, 1);
    assert.deepEqual(next(closed), []);
  }));

// The CLI prints the static file sentence and the FAILED sentence in one reply. The first match wins.
const STATIC_FAULT = 'site add blog: a resumed run compared the site with the static files of v0.8.0, the release of this CLI. To repair, run it.\nsite add blog: ADDED, but the post-install check FAILED (read it above).';
const UNCHECKED = 'site add blog: ADDED, but the static files were NOT checked, because the release bundle holds none.';
const settle = '"add settle --state completed --evidence site_answers"';
const update = 'Next: run "pagefeather site update <name>" with the installed pagefeather and the account token (for MySQL add --placement as in the add, none included). It updates the site to that release. Then ';
for (const [name, message, open, closed] of [
  ['#4537 a failed static file check names the update', STATIC_FAULT, update + 'run "add finish --yes".',
    update + 'open the site, see that it shows with its styles, and run ' + settle + '.'],
  ['#4537 unchecked static files are said', UNCHECKED, 'Next: run "add finish --yes" again. Or open the site, see that it shows with its styles, and run ' + settle + '.',
    'Next: open the site, see that it shows with its styles, and run ' + settle + '.'],
]) {
  Deno.test(name, () =>
    setup(async f => {
      await ready(f);
      const reply = failed({ kind: 'refused', message });
      const said = await ends(f, reply);
      assert.deepEqual(next(said.text), [open]);
      assert.deepEqual(next((await f.add('inspect')).text), [open]);
      // An add that "finish" does not take any more.
      assert.equal((await f.add('settle', ['--state', 'failed', '--evidence', 'left_as_named'])).code, 0);
      await f.put(f.paths.envelope, reply);
      assert.deepEqual(next((await f.add('inspect')).text), [closed]);
    }));
}

Deno.test('#4503 a running add gets no next step', () =>
  setup(async f => {
    await f.put(f.paths.envelope, failed({ kind: 'refused', message: NO_DEPLOYMENT }));
    const seen = (await f.add('inspect')).text;
    assert.equal(why(seen).length, 1);
    assert.deepEqual(next(seen), []);
  }, { recover: false }));

Deno.test('#4503 after the already installed reply, an unconfirmed login does not name finish', () =>
  setup(async f => {
    await ready(f);
    await ends(f, failed({ kind: 'refused', message: INSTALLED }));
    f.provider.login = { status: 503 };
    await assert.rejects(f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']), error => {
      assert.match(error.message, /did not confirm.*Try again later, or keep the add.*left_as_named/);
      assert.doesNotMatch(error.message, /add finish/);
      return true;
    });
  }));

Deno.test('#4503 a locked site names both lock files', () =>
  setup(async f => {
    await ready(f);
    const lock = join(f.stateDir, 'sites', 'blog.lock');
    const [line] = why((await ends(f, failed({ kind: 'locked', message: 'canary-4503' }))).text);
    for (const part of ['another command holds it, or a left-over guard file', `${lock} and ${lock}.steal`,
      'only when no pagefeather command runs']) assert.ok(line.includes(part), line);
    assert.ok(!line.includes('canary'));
  }));

Deno.test('#4503 finish and inspect say why, and the next step ends the add', () =>
  setup(async f => {
    await ready(f);
    f.provider.login = { status: 200 };
    const said = await ends(f, failed({ kind: 'refused', message: 'a line of the run\n' + INSTALLED }));
    assert.equal(said.code, 3);
    assert.match(said.text, /why: WordPress is already installed.*"add finish" ends the same way.*\nNext: "add settle --state completed --evidence site_answers"/);
    const seen = (await f.add('inspect')).text;
    assert.deepEqual(why(seen), why(said.text));
    assert.match(seen, /Next: "add settle/);
    // The next step, as printed.
    await unsettled(f, /did not accept.*left_as_named/);
    f.provider.login = ACCEPTED;
    assert.equal((await settled(f)).code, 0);
    // The add is not open any more: the reason stays, and no next step is named.
    const after = (await f.add('inspect')).text;
    assert.deepEqual(why(after), why(said.text));
    assert.doesNotMatch(after, /Next:/);
  }));

Deno.test('#4503 no text of the reply is printed or stored', () =>
  setup(async f => {
    await ready(f);
    const canary = 'canary-provider-4503';
    const unknown = `why: the CLI gave no known reason; see ${f.paths.envelope}`;
    for (const reply of [failed({ kind: 'provider', message: canary }), failed({ kind: canary, message: [canary] }),
      failed({ kind: 'toString', message: canary }), failed(null), failed({ message: INSTALLED }, { site: 'other' }), canary]) {
      const said = await ends(f, reply);
      assert.equal(said.code, 3);
      assert.deepEqual(why(said.text), [unknown], reply);
      for (const text of [said.text, (await f.add('inspect')).text]) assert.ok(!text.includes(canary), text);
    }
    // A known sentence with more text around it prints the fixed text only.
    const said = await ends(f, failed({ kind: 'refused', message: canary + ' ' + INSTALLED + ' ' + canary }));
    assert.ok(!said.text.includes(canary));
    for (const [kind, pattern] of [['locked', /could not take the lock/], ['auth', /no Cloudflare credential/]]) {
      assert.match((await ends(f, failed({ kind, message: canary }))).text, pattern);
    }
    // No reply at all.
    await f.put(join(f.dir, 'package/bin/pagefeather.mjs'), '');
    assert.deepEqual(why((await f.add('finish', ['--yes'])).text), ['why: the CLI saved no reply']);
    // The reason is not in the store.
    const stored = JSON.stringify([await f.row(), await f.siteRow(), await f.audit()]);
    for (const word of [canary, 'already installed']) assert.ok(!stored.includes(word), word);
  }));

Deno.test('#4503 each known sentence is a sentence of the CLI', () => {
  const cli = readFileSync(join(here, '../deploy/provision/standalone.mjs'), 'utf8');
  for (const { said } of CLI_SENTENCES) assert.ok(cli.includes(said), said);
});

// pagefeather#4419: a finished install removes the records that hold the nonce. The reading then cannot show the owner,
// and it must say so; settle says what it took as proof.
Deno.test('#4419 with no record of the nonce, inspect and settle say why the owner is not shown', () =>
  setup(async f => {
    const why = /no record of this add holds its nonce \(a finished install removes the retry records\)/;
    await f.old();
    await f.secrets();
    f.provider.made([MARK, ATTEMPT]);
    await f.put(f.paths.envelope, replyOf(0, STEPS));
    const seen = await f.add('inspect');
    assert.match(seen.text, why);
    const done = await f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']);
    assert.match(done.text, why);
    assert.match(done.text, /the Worker blog is taken as of this add: .*mark.*one attempt tag.*reply.*accepted the saved login/);
  }));

Deno.test('#4419 with the record of the nonce, no such line is printed', () =>
  setup(async f => {
    await f.old();
    await f.secrets();
    await f.records();
    f.provider.made([MARK, ATTEMPT]);
    const done = await f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']);
    assert.ok(!/holds its nonce|is taken as of this add/.test(done.text));
  }));

Deno.test('W21 remove deletes only what holds the nonce or the tag, and reads it back', () =>
  setup(async f => {
    await f.old();
    f.provider.made([MARK]);
    await refused(f.add('remove', ['--yes']), /holds its nonce/);
    await f.records();
    f.provider.buckets.splice(0, 1, 'pf-sa-blog-media');
    f.provider.kv.splice(0, 1, { id: 'k9', title: 'pf-sa-blog-oc-' + OTHER });
    // A Worker with no tag of this attempt, and data with another name.
    await refused(f.add('remove', ['--yes']), /Nothing that holds the nonce/);
    assert.deepEqual(f.provider.calls.filter(call => call.startsWith('DELETE')), []);

    f.provider.scripts.set('blog', [MARK, ATTEMPT]);
    f.provider.buckets.push(BUCKET);
    f.provider.kv.push({ id: 'k1', title: TITLE });
    f.provider.scripts.set('pf-plancheck-' + NONCE, []);
    await refused(f.add('remove', ['--delete-site']), /Add --yes/);
    assert.deepEqual(f.provider.calls.filter(call => call.startsWith('DELETE')), []);
    const done = await f.add('remove', ['--delete-site', '--yes']);
    assert.equal(done.code, 0);
    assert.deepEqual(f.provider.calls.filter(call => call.startsWith('DELETE')).map(call => call.split(ACCOUNT)[1]), [
      '/workers/scripts/blog', '/storage/kv/namespaces/k1', `/r2/buckets/${BUCKET}`, '/workers/scripts/pf-plancheck-' + NONCE]);
    assert.deepEqual([f.provider.buckets, f.provider.kv.map(item => item.id)], [['pf-sa-blog-media'], ['k9']]);
  }));

Deno.test('W21 remove: a reservation is deleted by its tag, and a delete that does not happen is not success', () =>
  setup(async f => {
    await f.old();
    await f.records();
    f.provider.reservations.push({ id: 'r1', name: 'blog', tags: [] });
    await refused(f.add('remove', ['--yes']), /Nothing that holds/);
    f.provider.reservations[0].tags = [ATTEMPT];
    f.provider.stuck = true;
    await assert.rejects(f.add('remove', ['--yes']), error => error.exitCode === 3 && /still there: reservation blog/.test(error.message));
    f.provider.stuck = false;
    assert.equal((await f.add('remove', ['--yes'])).code, 0);
    assert.deepEqual(f.provider.reservations, []);
  }));

const SETTINGS = 'GET /client/v4/accounts/' + ACCOUNT + '/workers/scripts/blog/settings';
const DEPLOYED = { status: 200 };
// An add with a reservation of its tag and no listed Worker.
const reservedOnly = async f => {
  await f.old();
  await f.records(['']);
  f.provider.reservations.push({ id: 'r1', name: 'blog', tags: [ATTEMPT] });
};

Deno.test('#4505 a reservation whose settings answer is 200 is kept as a Worker', () =>
  setup(async f => {
    await reservedOnly(f);
    f.provider.reserved = DEPLOYED;
    const said = new RegExp('Cloudflare answers that a Worker blog is deployed\\. ' + KEPT.source);
    for (const more of [[], ['--yes']]) await refused(f.add('remove', more), said);
    assert.deepEqual([deletes(f), f.waits], [[], []]);
    // The advice of the refusal ends the add.
    await f.secrets();
    await refused(f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']), /not shown to be of this add/);
    assert.equal((await f.add('settle', ['--state', 'partial', '--evidence', 'left_as_named'])).code, 0);
    // With the flag the operator decides: the settings are not read.
    f.provider.calls.length = 0;
    assert.equal((await f.add('remove', ['--delete-site', '--yes'])).code, 0);
    assert.deepEqual(deletes(f), ['/workers/workers/r1']);
    assert.ok(!f.provider.calls.includes(SETTINGS));
    assert.deepEqual(f.waits, []);
  }));

Deno.test('#4505 a reservation with no confirmed answer is kept, and the flag is not named', () =>
  setup(async f => {
    await reservedOnly(f);
    const tries = Deno.env.get('CF_RETRY_TRIES');
    Deno.env.set('CF_RETRY_TRIES', '1'); // no wait between the tries of one read
    try {
      const unsure = /did not confirm that the reserved Worker blog has no deployment.*again later.*add settle --state partial --evidence left_as_named.*Nothing was deleted/;
      for (const answer of [{ status: 403, code: 10000 }, { status: 429 }, { status: 500 }, { status: 404, code: 10007 },
        { status: 404 }, { status: 400, code: 10222 }, null]) {
        f.provider.reserved = answer;
        for (const more of [[], ['--yes']]) {
          await assert.rejects(f.add('remove', more), error => {
            assert.equal(error.exitCode, 2, error.message);
            assert.match(error.message, unsure);
            assert.doesNotMatch(error.message, /--delete-site/);
            return true;
          });
        }
      }
    } finally {
      tries === undefined ? Deno.env.delete('CF_RETRY_TRIES') : Deno.env.set('CF_RETRY_TRIES', tries);
    }
    assert.deepEqual([deletes(f), f.waits], [[], []]);
    assert.equal((await f.add('settle', ['--state', 'partial', '--evidence', 'left_as_named'])).code, 0);
  }));

Deno.test('#4505 an empty reservation goes after two answers, 120 seconds apart', () =>
  setup(async f => {
    await reservedOnly(f);
    await refused(f.add('remove'), /Add --yes/);
    assert.equal(f.provider.calls.filter(call => call === SETTINGS).length, 1);
    f.provider.calls.length = 0;
    const done = await f.add('remove', ['--yes']);
    assert.equal(done.code, 0);
    assert.match(done.text, /Waiting 120 seconds, then reading again/);
    assert.deepEqual(f.waits, [120000]);
    const at = f.provider.calls.findIndex(call => call.startsWith('DELETE'));
    assert.equal(f.provider.calls[at - 1], SETTINGS);
    assert.equal(f.provider.calls.slice(0, at).filter(call => call === SETTINGS).length, 2);
    assert.deepEqual(deletes(f), ['/workers/workers/r1']);
  }));

Deno.test('#4505 the second reading refuses what changed in the gap', () =>
  setup(async f => {
    await reservedOnly(f);
    for (const [change, undo, pattern] of [
      [() => f.provider.reserved = DEPLOYED, () => f.provider.reserved = undefined, KEPT],
      [() => f.provider.reserved = { status: 403 }, () => f.provider.reserved = undefined, /did not confirm/],
      [() => f.provider.scripts.set('blog', [MARK, ATTEMPT]), () => f.provider.scripts.clear(), KEPT],
      [() => f.provider.broken = 'GET /workers/workers', () => f.provider.broken = null, /not read completely/],
    ]) {
      await refused(f.add('remove', ['--yes'], { during: change }), pattern);
      undo();
    }
    assert.deepEqual(deletes(f), []);
  }));

const withData = async f => {
  await reservedOnly(f);
  f.provider.buckets.push(BUCKET);
  f.provider.kv.push({ id: 'k1', title: TITLE });
};

Deno.test('#4505 a reservation with its bucket and KV namespace is read as a reservation', () =>
  setup(async f => {
    await withData(f);
    f.provider.reserved = DEPLOYED;
    for (const more of [[], ['--yes']]) await refused(f.add('remove', more), KEPT);
    assert.deepEqual(deletes(f), []);
    f.provider.reserved = undefined;
    assert.equal((await f.add('remove', ['--yes'])).code, 0);
    assert.equal(f.waits[0], 120000);
  }));

Deno.test('#4505 an upload record made in the wait keeps the data', () =>
  setup(async f => {
    await withData(f);
    await refused(f.add('remove', ['--yes'], { during: () => f.put(f.paths.retry + '.upload', JSON.stringify({ nonce: NONCE })) }), KEPT);
    assert.deepEqual(deletes(f), []);
  }));

Deno.test('#4505 a run that starts in the wait stops the delete', () =>
  setup(async f => {
    await withData(f);
    let child;
    await refused(f.add('remove', ['--yes'], { during: async () => child = await orphan(f) }),
      /A child of this add can still run.*Nothing was deleted/);
    assert.deepEqual(deletes(f), []);
    await child.kill();
  }));

Deno.test('#4505 the site lock of the CLI is held while a delete is sent, and is free after it', () =>
  setup(async f => {
    await reservedOnly(f);
    const lock = join(f.stateDir, 'sites/blog.lock'), seen = [];
    const fetchImpl = (url, options) => {
      if (options?.method === 'DELETE') seen.push(existsSync(lock));
      return f.provider.fetch(url, options);
    };
    f.provider.stuck = true;
    await assert.rejects(f.add('remove', ['--yes'], { fetchImpl }), /still there/);
    assert.ok(!existsSync(lock));
    f.provider.stuck = false;
    assert.equal((await f.add('remove', ['--yes'], { fetchImpl })).code, 0);
    assert.deepEqual(seen, [true, true]);
    assert.ok(!existsSync(lock));
  }));

Deno.test('#4505 what is deleted is what the second reading found', () =>
  setup(async f => {
    await reservedOnly(f);
    const done = await f.add('remove', ['--yes'], { during: () => f.provider.reservations[0] &&
      (f.provider.reservations[0].id = 'r2') });
    assert.equal(done.code, 0);
    assert.deepEqual(deletes(f), ['/workers/workers/r2']);
  }));

Deno.test('#4505 data of this add stays when the site name answers and no list shows it', () =>
  setup(async f => {
    await f.old();
    await f.records(['']);
    f.provider.buckets.push(BUCKET);
    for (const [answer, pattern] of [[DEPLOYED, KEPT], [{ status: 403, code: 10000 }, /did not confirm that no Worker with the name blog is deployed/]]) {
      f.provider.reserved = answer;
      for (const more of [[], ['--yes']]) await refused(f.add('remove', more), pattern);
    }
    assert.deepEqual(deletes(f), []);
    for (const code of [10222, 10007]) {
      f.provider.reserved = { status: 404, code };
      await refused(f.add('remove'), /Add --yes/);
    }
    assert.equal((await f.add('remove', ['--yes'])).code, 0);
    assert.deepEqual(f.waits, []);
  }));

const CHANGED = /A run changed the records of this add.*Nothing was deleted.*add inspect/;
// What the printed line of "remove" says to run.
const SETTLE = ['--state', 'failed', '--evidence', 'nothing_left'];
const settleAsPrinted = async (f, text) => {
  assert.ok(text.split('\n').includes(`Next: "add settle ${SETTLE.join(' ')}".`), text);
  assert.equal((await f.add('settle', SETTLE)).code, 0);
};

Deno.test('#4505 a run that removed its records in the wait stops the delete', () =>
  setup(async f => {
    await withData(f);
    await refused(f.add('remove', ['--yes'], { during: () => Deno.remove(f.paths.retry) }), CHANGED);
    assert.deepEqual(deletes(f), []);
  }));

Deno.test('#4505 a records change at the first account request stops the delete of a bucket', () =>
  setup(async f => {
    await reservedOnly(f);
    f.provider.reservations.length = 0;
    f.provider.buckets.push(BUCKET);
    const fetchImpl = async (url, options) => {
      await f.put(f.paths.envelope, '{}');
      return f.provider.fetch(url, options);
    };
    await refused(f.add('remove', ['--yes'], { fetchImpl }), CHANGED);
    assert.deepEqual(deletes(f), []);
  }));

for (const [name, file, text] of [['a saved reply', paths => paths.envelope, '{}'],
  ['a claim record', paths => paths.retry + '.claim', JSON.stringify({ nonce: NONCE })]]) {
  Deno.test(`#4505 ${name} alone, made in the wait, stops the delete`, () =>
    setup(async f => {
      await reservedOnly(f);
      await refused(f.add('remove', ['--yes'], { during: () => f.put(file(f.paths), text) }), CHANGED);
      assert.deepEqual(deletes(f), []);
    }));
}

Deno.test('#4505 nothing_left reads the settings of the name too', () =>
  setup(async f => {
    await f.records();
    await f.old();
    const settle = deps => f.add('settle', SETTLE, deps);
    const keep = '.*add settle --state failed --evidence left_as_named.*Nothing was changed';
    const deployed = new RegExp('Cloudflare answers that a Worker blog is deployed, although the lists do not name it' + keep);
    const unsure = new RegExp('Cloudflare did not confirm that no Worker blog is deployed' + keep);
    for (const [answer, pattern] of [[DEPLOYED, deployed], [{ status: 403, code: 10000 }, unsure], [{ status: 404, code: 10000 }, unsure], [null, unsure]]) {
      f.provider.reserved = answer;
      await refused(settle(), pattern);
    }
    // The first answer is good and the second is not.
    f.provider.reserved = undefined;
    await refused(settle({ during: () => { f.provider.reserved = DEPLOYED; } }), deployed);
    assert.equal(await f.siteRow(), 'pending');
    f.provider.reserved = { status: 404, code: 10222 };
    assert.equal((await settle()).code, 0);
    assert.equal(await f.siteRow(), 'absent');
  }));

Deno.test('#4505 with a thing of the name that stays, remove prints a step that settle takes', () =>
  setup(async f => {
    await reservedOnly(f);
    f.provider.buckets.push('pf-sa-blog-media');
    const done = await f.add('remove', ['--yes']);
    assert.match(done.text, /not shown to be of this add, and still there: bucket pf-sa-blog-media/);
    const step = ['--state', 'failed', '--evidence', 'left_as_named'];
    assert.deepEqual(next(done.text), [`Next: "add settle ${step.join(' ')}".`]);
    assert.equal((await f.add('settle', step)).code, 0);
  }));

Deno.test('#4505 an upload record made in the wait stops the delete of a reservation', () =>
  setup(async f => {
    await reservedOnly(f);
    await refused(f.add('remove', ['--yes'], { during: () => f.put(f.paths.retry + '.upload', JSON.stringify({ nonce: NONCE })) }), CHANGED);
    assert.deepEqual(deletes(f), []);
  }));

// Runs "act" at the second settings read of "remove", which is after the last look for a run.
const lastRead = (f, act) => {
  let reads = 0;
  return async (url, options) => {
    if (new URL(url).pathname.endsWith('/scripts/blog/settings') && ++reads === 2) await act();
    return f.provider.fetch(url, options);
  };
};

Deno.test('#4505 a retry lock that comes after the last look for a run stops the delete', () =>
  setup(async f => {
    await reservedOnly(f);
    const lock = f.paths.retry + '.lock';
    for (const [text, pattern] of [[JSON.stringify({ pid: process.pid }), /Process \d+ of the retry lock .*retry\.json\.lock runs.*Nothing was deleted/],
      ['', /retry lock .*retry\.json\.lock came in this run.*Nothing was deleted/]]) {
      await refused(f.add('remove', ['--yes'], { fetchImpl: lastRead(f, () => f.put(lock, text)) }), pattern);
      await Deno.remove(lock);
    }
    assert.deepEqual(deletes(f), []);
    // A damaged lock from before, after the time limit of the add, is judged by the first look.
    await f.put(lock, '');
    assert.equal((await f.add('remove', ['--yes'])).code, 0);
  }));

Deno.test('#4505 with --delete-site too, a live process in the retry lock stops the delete', () =>
  setup(async f => {
    await reservedOnly(f);
    // This process started before the add: the look for a child does not take it as one.
    await f.put(f.paths.envelope, '');
    for (const [path, ahead] of [[f.paths.started, 100000], [f.paths.envelope, 200000]]) {
      const time = new Date(Date.now() + ahead);
      await Deno.utime(path, time, time);
    }
    const fetchImpl = async (url, options) => {
      await f.put(f.paths.retry + '.lock', JSON.stringify({ pid: process.pid }));
      return f.provider.fetch(url, options);
    };
    await refused(f.add('remove', ['--delete-site', '--yes'], { fetchImpl }), /of the retry lock .* runs.*Nothing was deleted/);
    assert.deepEqual(deletes(f), []);
  }));

const NONE = /Cloudflare reports no deployment for blog\. A site can be there/;

Deno.test('#4505 the refusal that keeps data says what the settings read answered', () =>
  setup(async f => {
    await withData(f);
    await f.put(f.paths.retry + '.upload', JSON.stringify({ nonce: NONCE }));
    for (const [answer, pattern] of [[undefined, NONE], [DEPLOYED, /Cloudflare answers that a Worker blog is deployed\. A site/],
      [{ status: 403, code: 10000 }, /Cloudflare did not confirm if a Worker blog is deployed\. A site/],
      [{ status: 404, code: 10007 }, /did not confirm if a Worker blog is deployed/]]) {
      f.provider.reserved = answer;
      await refused(f.add('remove', ['--yes']), pattern);
    }
    assert.deepEqual([deletes(f), f.waits], [[], []]);
  }));

Deno.test('#4505 the printed step after no deployment, run with an upload record, ends the add', () =>
  setup(async f => {
    await ready(f);
    f.provider.scripts.clear();
    f.provider.kv.length = 0;
    f.provider.reservations.push({ id: 'r1', name: 'blog', tags: [ATTEMPT] });
    f.provider.buckets.length = 0;
    f.provider.buckets.push(BUCKET);
    const said = await ends(f, failed({ kind: 'refused', message: NO_DEPLOYMENT }));
    assert.match(next(said.text)[0], /run "add remove --yes"\..*stops/);
    await refused(f.add('remove', ['--yes']), NONE);
    const done = await f.add('remove', ['--delete-site', '--yes']);
    assert.equal(done.code, 0);
    await settleAsPrinted(f, done.text);
  }));

Deno.test('#4505 the printed step of a finished install with a reservation and a bucket ends the add', () =>
  setup(async f => {
    await f.old();
    await f.put(f.paths.retry + '.claim', JSON.stringify({ nonce: NONCE }));
    f.provider.reservations.push({ id: 'r1', name: 'blog', tags: [ATTEMPT] });
    f.provider.buckets.push(BUCKET);
    await refused(f.add('finish', ['--yes']), /add remove --yes" without --delete-site.*says if a deployment is there and stops/);
    await refused(f.add('remove', ['--yes']), NONE);
    const done = await f.add('remove', ['--delete-site', '--yes']);
    assert.equal(done.code, 0);
    await settleAsPrinted(f, done.text);
  }));

Deno.test('#4505 the printed step after remove is one that settle takes', () =>
  setup(async f => {
    await reservedOnly(f);
    await settleAsPrinted(f, (await f.add('remove', ['--yes'])).text);
  }));

Deno.test('W21 remove deletes nothing when the account was not read completely', () =>
  setup(async f => {
    await f.old();
    await f.records();
    f.provider.made();
    // A list that fails, and the tags of the Worker that fail.
    for (const part of ['GET /r2/buckets', 'GET /workers/scripts/blog/settings']) {
      f.provider.broken = part;
      await refused(f.add('remove', ['--yes']), /not read completely. Nothing was deleted/);
    }
    assert.deepEqual(f.provider.calls.filter(call => call.startsWith('DELETE')), []);
  }));

Deno.test('SM-18 a retry record of another site or account names no nonce', () =>
  setup(async f => {
    await f.old();
    f.provider.made();
    for (const extra of [{ name: 'other' }, { account: '9'.repeat(32) }]) {
      await f.put(f.paths.retry, JSON.stringify({ account: ACCOUNT, name: 'blog', nonce: NONCE, ...extra }));
      await refused(f.add('remove', ['--yes']), /another site or another account/);
    }
  }));

Deno.test('W21 finish removes a retry lock only when its pid is gone and --yes is given', () =>
  setup(async f => {
    await f.old();
    const lock = f.paths.retry + '.lock';
    await refused(f.add('finish', ['--yes']), /cannot resume/);
    await f.records(['']);
    await refused(f.add('finish', ['--yes']), /cannot resume/);
    await f.records();
    // A live process that is older than the add is not its child. Its lock still stays.
    await f.put(lock, JSON.stringify({ pid: process.pid }));
    const later = new Date(Date.now() + 60000);
    await Deno.utime(f.paths.started, later, later);
    await f.put(f.paths.envelope, '{}');
    await Deno.utime(f.paths.envelope, later, later);
    await refused(f.add('finish', ['--yes']), new RegExp(`Process ${process.pid} of the retry lock .*retry\\.json\\.lock runs`));
    assert.ok(existsSync(lock));
    await f.put(lock, JSON.stringify({ pid: 2 ** 22 + 12345 }));
    await refused(f.add('finish'), /Add --yes/);
    assert.ok(existsSync(lock));
  }));

// pagefeather#4350: an empty lock of a CLI that was killed, and the temporary names that a kill between the link and the
// removal leaves.
Deno.test('#4350 finish gets past an empty retry lock, and inspect and finish accept a leftover temporary file', () =>
  setup(async f => {
    await f.old();
    await f.records(['', '.claim', '.upload']);
    for (const suffix of ['', '.claim', '.upload']) await f.put(`${f.paths.retry}${suffix}.pagefeather-new`, 'SECRET-TEXT');
    await f.put(f.paths.retry + '.lock', '');
    // A name that the child removed during the listing is skipped.
    const gone = async path => {
      if (path.endsWith('.claim.pagefeather-new')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return lstatSync(path);
    };
    const listed = await f.add('inspect', [], { stat: gone });
    assert.equal(listed.code, 0);
    assert.ok(!listed.text.includes('.claim.pagefeather-new'));
    const seen = await f.add('inspect');
    assert.match(seen.text, /retry\.json\.upload\.pagefeather-new 11 bytes/);
    assert.ok(!seen.text.includes('SECRET-TEXT'));
    await refused(f.add('finish'), /Add --yes/);
    assert.match(f.lines.join('\n'), /names no process/);
    assert.notEqual((await f.add('finish', ['--yes'])).code, 2);
    assert.ok(!existsSync(f.paths.retry + '.lock'));
  }));

// pagefeather#4459: a mark without the retry file is what a finished install leaves. "add remove" would delete that site.
Deno.test('#4459 finish with a mark and no retry file names settle, not remove', () =>
  setup(async f => {
    await f.old();
    await f.secrets();
    for (const marks of [['.claim'], ['.upload'], ['.claim', '.upload']]) {
      for (const suffix of marks) await f.put(f.paths.retry + suffix, JSON.stringify({ nonce: NONCE }));
      await refused(f.add('finish', ['--yes']), /shown as finished.*add settle --state completed --evidence site_answers" first.*Only when "add inspect" lists no Worker.*add remove --yes.*bucket or a KV namespace.*says if a deployment is there and stops.*--delete-site --yes" only if it says that there is none and you do not need the data.*the step that "remove" prints.*nothing_left/);
      for (const suffix of marks) await Deno.remove(f.paths.retry + suffix);
    }
    await f.put(f.paths.retry + '.claim', JSON.stringify({ nonce: NONCE }));
    f.provider.made();
    assert.equal((await f.add('settle', ['--state', 'completed', '--evidence', 'site_answers'])).code, 0);
    assert.equal((await f.row()).state, 'completed');
  }));

Deno.test('#4459 with a claim alone and no site, remove and then settle end the add', () =>
  setup(async f => {
    await f.old();
    await f.put(f.paths.retry + '.claim', JSON.stringify({ nonce: NONCE }));
    f.provider.reservations.push({ id: 'r1', name: 'blog', tags: [ATTEMPT] });
    assert.equal((await f.add('remove', ['--yes'])).code, 0);
    assert.equal((await f.add('settle', ['--state', 'failed', '--evidence', 'nothing_left'])).code, 0);
    assert.equal((await f.row()).state, 'failed');
    assert.equal(await f.siteRow(), 'absent');
  }));

// pagefeather#4485: "remove" keeps a finished site unless the operator asks for its removal.
const deletes = f => f.provider.calls.filter(call => call.startsWith('DELETE')).map(call => call.split(ACCOUNT)[1]);
const KEPT = /A site can be there.*add settle --state completed --evidence site_answers.*left_as_named.*add --delete-site --yes.*Nothing was deleted/;
const FINISHED_LINE = /the install is shown as finished, or its retry record was removed by hand/;

Deno.test('#4485 remove refuses a finished install for each set of marks, and settle then completes it', async () => {
  for (const marks of [['.claim'], ['.upload'], ['.claim', '.upload']]) {
    await setup(async f => {
      await f.old();
      await f.secrets();
      for (const suffix of marks) await f.put(f.paths.retry + suffix, JSON.stringify({ nonce: NONCE }));
      f.provider.made();
      assert.match((await f.add('inspect')).text, FINISHED_LINE);
      for (const more of [[], ['--yes']]) await refused(f.add('remove', more), KEPT);
      // The data alone stays too, when no answer shows a Worker of the site (#4505).
      f.provider.scripts.delete('blog');
      await refused(f.add('remove', ['--yes']), KEPT);
      f.provider.scripts.set('blog', [MARK, ATTEMPT]);
      assert.deepEqual(deletes(f), []);
      assert.ok(f.provider.scripts.has('blog') && f.provider.buckets.length === 1 && f.provider.kv.length === 1);
      assert.equal((await f.add('settle', ['--state', 'completed', '--evidence', 'site_answers'])).code, 0);
      assert.equal(await f.siteRow(), 'active');
    });
  }
});

Deno.test('#4485 a completed reply of any age keeps the data, also with no started file', () =>
  setup(async f => {
    await f.old();
    await f.records(['']);
    f.provider.buckets.push(BUCKET);
    assert.doesNotMatch((await f.add('inspect')).text, FINISHED_LINE);
    await f.put(f.paths.envelope, replyOf(0, STEPS));
    for (const spoil of [async () => {}, () => Deno.utime(f.paths.envelope, new Date(1000), new Date(1000)),
      () => Deno.remove(f.paths.started)]) {
      await spoil();
      assert.match((await f.add('inspect')).text, FINISHED_LINE);
      await refused(f.add('remove', ['--yes']), KEPT);
    }
    assert.deepEqual(deletes(f), []);
  }));

Deno.test('#4485 a deployed Worker always needs the flag', () =>
  setup(async f => {
    await f.old();
    await f.records(['']);
    f.provider.scripts.set('blog', [MARK, ATTEMPT]);
    await refused(f.add('remove', ['--yes']), KEPT);
    // A listed Worker is kept also when a later settings read says that no such name is there (#4505).
    let reads = 0;
    const fetchImpl = (url, options) => new URL(url).pathname.endsWith('/scripts/blog/settings') && reads++
      ? Promise.resolve(new Response(JSON.stringify({ success: false, errors: [{ code: 10007 }] }), { status: 404 }))
      : f.provider.fetch(url, options);
    await refused(f.add('remove', ['--yes'], { fetchImpl }), KEPT);
    assert.deepEqual(deletes(f), []);
    assert.equal((await f.add('remove', ['--delete-site', '--yes'])).code, 0);
    assert.deepEqual(deletes(f), ['/workers/scripts/blog']);
  }));

Deno.test('#4485 before any upload, data goes with --yes; after one, it stays', () =>
  setup(async f => {
    await f.old();
    await f.records(['']);
    f.provider.buckets.push(BUCKET);
    assert.equal((await f.add('remove', ['--yes'])).code, 0);
    assert.deepEqual(deletes(f), [`/r2/buckets/${BUCKET}`]);
    f.provider.calls.length = 0;
    await f.records();
    f.provider.buckets.push(BUCKET);
    f.provider.reservations.push({ id: 'r1', name: 'blog', tags: [ATTEMPT] });
    await refused(f.add('remove', ['--yes']), KEPT);
    assert.deepEqual(deletes(f), []);
  }));

Deno.test('#4485 a live site with its records and no completed reply is kept', () =>
  setup(async f => {
    await f.old();
    await f.records();
    f.provider.made();
    f.provider.scripts.set('pf-plancheck-' + NONCE, []);
    await refused(f.add('remove', ['--yes']), KEPT);
    // With no answer that shows the Worker, the data keeps the refusal, also beside a probe (#4505).
    f.provider.scripts.delete('blog');
    await refused(f.add('remove', ['--yes']), KEPT);
    f.provider.scripts.set('blog', [MARK, ATTEMPT]);
    // A --resume that ends with code 2 each time, as when the saved admin login is not verified.
    await f.put(join(f.dir, 'package/bin/pagefeather.mjs'), `
process.stdout.write(${JSON.stringify(replyOf(2, STEPS))});
process.exitCode = 2;
`);
    for (let i = 0; i < 2; i++) assert.equal((await f.add('finish', ['--yes'])).code, 3);
    assert.ok(existsSync(f.paths.retry) && existsSync(f.paths.retry + '.upload'));
    assert.match((await f.add('inspect')).text, /reply of the CLI: /);
    await refused(f.add('remove', ['--yes']), KEPT);
    assert.deepEqual(deletes(f), []);
  }));

Deno.test('#4485 with all records gone and a completed reply, finish names settle, and settle completes', () =>
  setup(async f => {
    await f.old();
    await f.secrets();
    await f.put(f.paths.envelope, replyOf(0, STEPS));
    f.provider.made();
    const seen = (await f.add('inspect')).text;
    assert.match(seen, FINISHED_LINE);
    assert.match(seen, /worker blog \(not shown to be of this add\)/);
    await refused(f.add('finish', ['--yes']), /shown as finished.*site_answers" first.*lists no Worker/);
    await refused(f.add('remove', ['--delete-site', '--yes']), /holds its nonce/);
    assert.deepEqual(deletes(f), []);
    assert.equal((await f.add('settle', ['--state', 'completed', '--evidence', 'site_answers'])).code, 0);
    assert.equal(await f.siteRow(), 'active');
  }));

Deno.test('#4485 a bucket or a KV namespace alone is kept, and a probe alone is removed', () =>
  setup(async f => {
    await f.old();
    await f.put(f.paths.retry + '.claim', JSON.stringify({ nonce: NONCE }));
    for (const leave of [() => f.provider.buckets.push(BUCKET), () => f.provider.kv.push({ id: 'k1', title: TITLE })]) {
      f.provider.buckets.length = 0;
      f.provider.kv.length = 0;
      leave();
      await refused(f.add('remove', ['--yes']), KEPT);
    }
    assert.deepEqual(deletes(f), []);
    f.provider.kv.length = 0;
    f.provider.scripts.set('pf-plancheck-' + NONCE, []);
    assert.equal((await f.add('remove', ['--yes'])).code, 0);
    assert.deepEqual(deletes(f), ['/workers/scripts/pf-plancheck-' + NONCE]);
  }));

Deno.test('#4485 the flag does not replace --yes or a complete reading, and deletes only what holds the nonce', () =>
  setup(async f => {
    await f.old();
    await f.put(f.paths.retry + '.claim', JSON.stringify({ nonce: NONCE }));
    f.provider.made();
    f.provider.buckets.push('pf-sa-blog-media');
    const flag = '--delete-site';
    await refused(f.add('remove', [flag]), /Add --yes/);
    f.provider.broken = 'GET /r2/buckets';
    await refused(f.add('remove', [flag, '--yes']), /not read completely. Nothing was deleted/);
    f.provider.broken = null;
    for (const [verb, more] of [['finish', []], ['settle', ['--state', 'failed', '--evidence', 'left_as_named']]]) {
      await refused(f.add(verb, [...more, flag]), /an argument that it does not take/);
    }
    assert.deepEqual(deletes(f), []);
    assert.equal((await f.add('remove', [flag, '--yes'])).code, 0);
    assert.deepEqual(deletes(f), ['/workers/scripts/blog', '/storage/kv/namespaces/k1', `/r2/buckets/${BUCKET}`]);
    assert.deepEqual(f.provider.buckets, ['pf-sa-blog-media']);
  }));

// The --resume child of "finish" ends the install, removes the retry file and dies before it removes the marks.
Deno.test('#4485 after a finish whose child was killed in the clean-up, remove refuses and finish names settle', () =>
  setup(async f => {
    await f.old();
    await f.records(['', '.claim', '.upload']);
    await f.put(join(f.dir, 'package/bin/pagefeather.mjs'), `
import { unlinkSync } from 'node:fs';
unlinkSync(${JSON.stringify(f.paths.retry)});
process.kill(process.pid, 'SIGKILL');
`);
    assert.equal((await f.add('finish', ['--yes'])).code, 3);
    assert.ok(!existsSync(f.paths.retry) && existsSync(f.paths.retry + '.upload'));
    await f.old(); // no reply shows that the child ended: the commands wait for its time limit
    f.provider.made();
    await refused(f.add('remove', ['--yes']), KEPT);
    assert.deepEqual(deletes(f), []);
    await refused(f.add('finish', ['--yes']), /shown as finished.*add settle --state completed/);
  }));

Deno.test('#4485 finish refuses on a completed reply of any age and keeps it', () =>
  setup(async f => {
    await f.old();
    await f.records();
    const ran = join(f.dir, 'ran');
    await f.put(join(f.dir, 'package/bin/pagefeather.mjs'), `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(ran)}, '');
`);
    await f.put(f.paths.envelope, replyOf(0, STEPS));
    for (const more of [[], ['--yes']]) {
      await refused(f.add('finish', more), /shown as finished.*add settle --state completed --evidence site_answers/);
    }
    await Deno.utime(f.paths.envelope, new Date(1000), new Date(1000));
    await refused(f.add('finish', ['--yes']), /shown as finished/);
    assert.equal(readFileSync(f.paths.envelope, 'utf8'), replyOf(0, STEPS));
    assert.ok(!existsSync(ran));
    // The control: a reply that does not say completed.
    await f.put(f.paths.envelope, replyOf(3, STEPS));
    await f.add('finish', ['--yes']);
    assert.ok(existsSync(ran));
  }));

Deno.test('SHOULD 3 and W21 hand over writes a new file, an audit row with no value, and removes the folder', () =>
  setup(async f => {
    await f.old();
    await f.secrets();
    const out = join(f.dir, 'secrets.json');
    await refused(f.add('hand-over', ['--out', out]), /completed add/);
    // The store has the same rule.
    assert.equal((await f.store.operations.handOver({ claimId: id(), actor: 'op', tenant: 't', site: 'blog',
      operationId: f.operationId })).kind, 'refused');
    f.provider.made();
    await f.records();
    await f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']);
    await refused(f.add('hand-over'), /Give --out/);
    await f.put(out, 'mine');
    await refused(f.add('hand-over', ['--out', out]), /new file/);
    assert.equal(readFileSync(out, 'utf8'), 'mine');
    await Deno.remove(out);
    await Deno.symlink(join(f.dir, 'elsewhere'), out);
    await refused(f.add('hand-over', ['--out', out]), /new file/);
    await Deno.remove(out);
    await refused(f.add('hand-over', ['--out', join(f.paths.folder, 'copy')]), /outside the write root/);
    await refused(f.add('hand-over', ['--out', '/dev/stdout']), /new file/);
    assert.ok(existsSync(f.paths.token));

    // The audit row fails: the folder stays, and no copy stays.
    const record = JSON.parse(await Deno.readTextFile(f.recordPath));
    const openDriver = () => {
      const db = new DatabaseSync(record.storePath), driver = sqliteDriver(db);
      return { close: () => db.close(), driver: { ...driver, work: driver.work, read: statement => driver.read(statement),
        atomic: list => JSON.stringify(list).includes('operation.handover') ? Promise.reject(new Error('lost')) : driver.atomic(list) } };
    };
    await assert.rejects(f.add('hand-over', ['--out', out], { openDriver }), /folder stays/);
    assert.ok(existsSync(f.paths.token) && !existsSync(out));

    // A record that cannot be written, and a site lock that another command holds: no copy
    // of a secret and no audit row.
    const unchanged = async () => {
      assert.ok(existsSync(f.paths.token) && !existsSync(out));
      assert.ok(!(await f.audit()).some(row => row.event === 'operation.handover'));
    };
    await Deno.mkdir(join(f.stateDir, 'sites'), { recursive: true, mode: 0o700 });
    const site = join(f.stateDir, 'sites/blog.json');
    const credentials = extra => f.put(site, JSON.stringify({ schema: 1, site: 'blog', edge: 'cloudflare',
      credentials: { a: 'env:CLOUDFLARE_API_TOKEN', b: 'file:' + f.paths.token, ...extra } }));
    await credentials({ c: 5 });
    await refused(f.add('hand-over', ['--out', out]), /credential c is not a reference.*Nothing was changed/);
    await unchanged();
    await credentials({});
    // The lock is taken after the check for a child, as by a command that starts just then.
    let release, held, reads = 0;
    const taken = () => {
      const db = new DatabaseSync(record.storePath), driver = sqliteDriver(db);
      return { close: () => db.close(), driver: { ...driver, work: driver.work, atomic: list => driver.atomic(list),
        read: statement => {
          if (/FROM sites/.test(JSON.stringify(statement)) && ++reads === 3) {
            held = withLock(f.stateDir, 'blog', () => new Promise(done => { release = done; }));
          }
          return driver.read(statement);
        } } };
    };
    await refused(f.add('hand-over', ['--out', out], { openDriver: taken }), /holds the lock for blog.*Nothing was changed/);
    await unchanged();
    release();
    await held;

    // A file that comes after the check. The site lock is one: it is made when the record is
    // taken. Only the exclusive create refuses it, and the text does not say nothing changed.
    await refused(f.add('hand-over', ['--out', join(f.stateDir, 'sites/blog.lock')]),
      /could not be made. The folder stays. The CLI record of the site no longer names its files/);
    await unchanged();

    // A record of the CLI that names a file in the folder loses that name only.
    const done = await f.add('hand-over', ['--out', out]);
    assert.equal(done.code, 0);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')),
      { site: 'blog', siteToken: SITE_TOKEN, admin: { user: 'admin', password: PASSWORD } });
    assert.equal(existsSync(f.paths.folder), false);
    assert.deepEqual(JSON.parse(readFileSync(site, 'utf8')).credentials, { a: 'env:CLOUDFLARE_API_TOKEN' });
    const audit = await f.audit();
    assert.ok(audit.some(row => row.event === 'operation.handover'));
    assert.doesNotMatch(JSON.stringify(audit) + done.text, /canary/);
  }));

Deno.test('W21 a refused hand over leaves the record of the CLI as it was', () =>
  setup(async f => {
    await f.old();
    await f.secrets();
    await f.records();
    f.provider.made();
    await f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']);
    await Deno.mkdir(join(f.stateDir, 'sites'), { recursive: true, mode: 0o700 });
    const site = join(f.stateDir, 'sites/blog.json'), taken = join(f.dir, 'taken');
    await f.put(site, JSON.stringify({ schema: 1, site: 'blog', edge: 'cloudflare',
      credentials: { b: 'file:' + f.paths.token } }));
    await f.put(taken, 'mine');
    const before = readFileSync(site, 'utf8');
    const no = async (more, pattern) => {
      await refused(f.add('hand-over', more), pattern);
      assert.equal(readFileSync(site, 'utf8'), before);
    };
    await no([], /Give --out/);
    await no(['--out', join(f.dir, 'none/copy')], /folder of --out is not there/);
    await no(['--out', join(f.paths.folder, 'copy')], /outside the write root/);
    await no(['--out', taken], /new file that can be made. Nothing was changed/);
    await f.put(f.paths.admin, '{');
    await no(['--out', join(f.dir, 'copy')], /is damaged/);
  }));

Deno.test('W21 hand over to a terminal prints the secrets there, and inspect never does', () =>
  setup(async f => {
    await f.old();
    await f.secrets();
    await f.records();
    await f.put(f.paths.envelope, JSON.stringify({ command: 'site add', site: 'blog', code: 1, made: ['script'],
      error: { message: PASSWORD } }));
    const seen = (await f.add('inspect')).text;
    assert.match(seen, /site\.token \d+ bytes/);
    assert.match(seen, /reply of the CLI: partial, made: script/);
    assert.doesNotMatch(seen, /canary/);
    await f.put(f.paths.envelope, PASSWORD);
    assert.doesNotMatch((await f.add('inspect')).text, /canary/);
    await refused(f.add('inspect', ['--verbose']), /does not take/);
    f.provider.made();
    await f.add('settle', ['--state', 'completed', '--evidence', 'site_answers']);
    await f.put(f.paths.admin, JSON.stringify({ user: 'ad\u001bmin', password: PASSWORD }));
    const shown = await f.add('hand-over', [], { terminal: true });
    // Each value on a line of its own, and no control character of a value reaches the terminal.
    assert.deepEqual(f.lines.slice(0, 4), ['site: blog', 'site token: ' + SITE_TOKEN, 'administrator user: ad?min',
      'administrator password: ' + PASSWORD]);
    assert.doesNotMatch(shown.text, /\u001b/);
    assert.equal(existsSync(f.paths.folder), false);
  }));

// The CLI of the guide test: the first run takes the locks, makes its files and stays, as a
// run does whose service is killed. A run with --resume finishes.
const guideCli = stateModule => `
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { withLock } from ${JSON.stringify(stateModule)};
const args = process.argv.slice(2), after = flag => args[args.indexOf(flag) + 1];
const retry = after('--retry-file'), mode = { mode: 0o600 };
const made = ['probe', 'reservation', 'bucket', 'kv', 'script', 'route', 'install'];
await withLock(after('--state'), args[2], async () => {
  if (existsSync(retry + '.lock')) throw new Error('locked');
  writeFileSync(retry + '.lock', JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
  if (!args.includes('--resume')) {
    if (existsSync(retry)) throw new Error('a second add with no --resume');
    writeFileSync(retry, JSON.stringify({ account: process.env.CLOUDFLARE_ACCOUNT_ID, name: args[2], nonce: '${NONCE}' }), mode);
    writeFileSync(retry + '.upload', JSON.stringify({ nonce: '${NONCE}' }), mode);
    writeFileSync(after('--token-file'), '${SITE_TOKEN}\\n', mode);
    writeFileSync(after('--admin-file'), JSON.stringify({ user: 'admin', password: '${PASSWORD}', site: args[2] }), mode);
    await new Promise(() => setInterval(() => {}, 1000));
  }
  // As the CLI does on success: the retry record, the upload record and the lock go.
  for (const file of [retry, retry + '.upload', retry + '.lock']) rmSync(file);
});
console.log(JSON.stringify({ schema: 1, command: 'site add', site: args[2], code: 0, ok: true, error: null, made }));
`;

Deno.test('the guide path of a killed add: inspect, finish, settle and hand over', () =>
  setup(async f => {
    await f.put(join(f.dir, 'package/bin/pagefeather.mjs'), guideCli(join(here, '../deploy/provision/site-state.mjs')));
    // The supervisor as the service starts it. Then the service is gone, and it goes on.
    const words = ['site', 'add', 'blog', '--edge', 'cloudflare', '--state', f.stateDir, '--db', 'sqlite', '--retry-file',
      f.paths.retry, '--token-file', f.paths.token, '--admin-file', f.paths.admin, '--json'];
    const runner = spawn(node, [join(here, 'node-runner.mjs'), '--keep', f.paths.envelope, String(SITE_ADD_TIMEOUT),
      join(f.dir, 'package/bin/pagefeather.mjs'), ...words],
    { cwd: f.workDir, env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, stdio: 'ignore' });
    const runnerGone = new Promise(done => runner.on('exit', done));
    await until(() => existsSync(f.paths.admin));
    const child = JSON.parse(readFileSync(f.paths.retry + '.lock', 'utf8')).pid;
    f.children.push(child);

    assert.match((await f.add('inspect')).text, /child: can still run/);
    await refused(f.add('finish', ['--yes']), /can still run/);
    // The machine loses the two processes: no reply is saved, and both locks stay.
    runner.kill('SIGKILL');
    process.kill(child, 'SIGKILL');
    await runnerGone;
    await until(() => !alive(child));

    assert.match((await f.add('inspect')).text, /child: none runs/);
    await refused(f.add('finish'), /Add --yes/);
    f.provider.made();
    const finished = await f.add('finish', ['--yes']);
    assert.equal(finished.code, 0, finished.text);
    assert.match(finished.text, /the CLI ended: completed/);
    assert.equal(existsSync(f.paths.retry), false);
    assert.equal((await f.row()).state, 'unknown');
    assert.equal((await f.add('settle', ['--state', 'completed', '--evidence', 'site_answers'])).code, 0);
    assert.equal(await f.siteRow(), 'active');
    const out = join(f.dir, 'secrets.json');
    assert.equal((await f.add('hand-over', ['--out', out])).code, 0);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).siteToken, SITE_TOKEN);
    assert.equal(existsSync(f.paths.folder), false);
  }));

Deno.test('W17 only the operator command and the path builder name the two secret files', () => {
  const found = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (!['dist', 'fixtures'].includes(entry.name)) walk(path); continue; }
      if (!entry.name.endsWith('.mjs') || entry.name.endsWith('_test.mjs')) continue;
      if (/paths\.(token|admin)\b|site\.token\b|admin\.json/.test(readFileSync(path, 'utf8'))) found.push(path.slice(here.length + 1));
    }
  };
  walk(here);
  // commands.mjs and site-add.mjs give the two paths to the CLI and do not read them.
  assert.deepEqual(found.sort(), ['install/site-add-ops.mjs', 'site-add-paths.mjs', 'site-add.mjs']);
});

Deno.test('#4393 settle works on an add whose lost claim was set to unknown, with no private folder', () =>
  setup(async f => {
    const profile = { tokenEnv: 'WRITE', accountId: ACCOUNT, writeRoot: f.writeRoot, stateDir: f.stateDir,
      real: f.stateDir };
    // The reply of the claim is lost.
    let lost;
    const service = siteAddService({ store: { ...f.store,
      resolve: async claimId => claimId === lost ? { kind: 'unknown', claimId } : f.store.resolve(claimId),
      operations: { ...f.store.operations, claim: async input => {
        await f.store.operations.claim(input);
        lost = input.claimId;
        return { kind: 'unknown', claimId: input.claimId };
      } } },
    launch: () => assert.fail('a start'), pool: { take: () => () => {} }, profiles: new Map([['t', profile]]),
    values: { WRITE: TOKEN }, log: () => {}, workFolder: async () => true, wait: () => sleep(0),
    // The claim takes the revision of the approval, so the service gives the same one each time.
    inputs: async () => ({ version: '0.6.0', tag: 'v0.6.0', bundle: 'b', command: 'site add', argv: [], writes: 'w',
      siteAdd: 's' }) });
    assert.deepEqual(await service.approve(f.lead, 't', f.operationId, f.digest), { kind: 'unknown' });
    await until(async () => (await f.row()).state !== 'running');
    await service.stop();
    assert.equal((await f.row()).state, 'unknown');
    assert.equal(existsSync(f.paths.folder), false);
    const done = await f.add('settle', ['--state', 'failed', '--evidence', 'nothing_left']);
    assert.equal(done.code, 0, done.text);
    assert.equal(await f.siteRow(), 'absent');
  }, { recover: false, claim: false, folder: false }));

// The operator sets the stop time of the service and waits after a lost run by these numbers.
Deno.test('#4539 the README gives the minutes of the time limit of an add', () => {
  const readme = readFileSync(join(here, 'README.md'), 'utf8').replace(/\s+/g, ' ');
  const limit = SITE_ADD_TIMEOUT / 60000, wait = (SITE_ADD_TIMEOUT + LIMIT_MARGIN_MS) / 60000;
  for (const [sentence, minutes] of [
    [/A run has a time limit of 3000000 ms \((\d+) minutes\)/, limit],
    [/A normal stop of the service can wait up to (\d+) minutes for a run/, limit],
    [/a stop time of at least (\d+) minutes/, wait],
    [/wait up to (\d+) minutes from the start of the run/, wait],
  ]) assert.equal(Number(readme.match(sentence)?.[1]), minutes, String(sentence));
  assert.ok(readme.includes(`time limit of ${SITE_ADD_TIMEOUT} ms`));
});

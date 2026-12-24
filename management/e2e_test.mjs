// The parts of the end-to-end run (tests/management/e2e.mjs) that need no provider.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir, userInfo, hostname } from 'node:os';
import process from 'node:process';
import { removeDeadLock } from './install/record.mjs';
import { fileURLToPath } from 'node:url';
import { build } from './bundle/build.mjs';
import { buildPackages } from '../tests/management/e2e-upgrade.mjs';
import { runManage } from './install/command.mjs';
import { STEPS, notApplicable, redact, revision, runE2e, startShipped, freePort, portCount, workerChange, workerHolds, endNow } from '../tests/management/e2e.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { askName, askSecondNames } from '../tests/management/e2e-hosts.mjs';
import { cloudflareProvider } from './install/cloudflare.mjs';
import { workerBindings } from './hosts/cloudflare-config.mjs';
import { freshOf } from './fixtures/fake-providers.mjs';

const dist = await Deno.makeTempDir({ prefix: 'pf-dist-' });
await build(dist);
globalThis.addEventListener('unload', () => Deno.removeSync(dist, { recursive: true }));
// The two npm packages of the upgrade steps, for the runs of the whole order.
const built = await Deno.makeTempDir({ prefix: 'pf-build-' });
const packages = buildPackages(built);
globalThis.addEventListener('unload', () => Deno.removeSync(built, { recursive: true }));

Deno.test('e2e: the revision is the commit, says that there are changes, or is not known', async () => {
  const folder = await Deno.makeTempDir();
  const git = (...args) => {
    const reply = new Deno.Command('git', { args: ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
      '-c', 'commit.gpgsign=false', ...args], cwd: folder, env: { GIT_CONFIG_GLOBAL: '/dev/null' },
      stdout: 'piped', stderr: 'piped' }).outputSync();
    assert.ok(reply.success, new TextDecoder().decode(reply.stderr));
    return new TextDecoder().decode(reply.stdout).trim();
  };
  try {
    assert.equal(revision(folder), 'not known');
    git('init', '-q');
    assert.equal(revision(folder), 'not known', 'no commit yet');
    await Deno.writeTextFile(folder + '/a', '1');
    git('add', 'a');
    git('commit', '-qm', 'one');
    const commit = git('rev-parse', 'HEAD');
    assert.equal(revision(folder), commit);
    await Deno.writeTextFile(folder + '/a', '2');
    assert.equal(revision(folder), commit + ' with uncommitted changes');
    await Deno.writeTextFile(folder + '/a', '1');
    await Deno.writeTextFile(folder + '/new', '');
    assert.equal(revision(folder), commit + ' with uncommitted changes', 'a new file');
    await Deno.remove(folder + '/new');
    // The control of the next line: the folder is clean again.
    assert.equal(revision(folder), commit);
    await Deno.mkdir(folder + '/inner');
    assert.equal(revision(folder + '/inner'), 'not known', 'a folder inside another repository');
  } finally { await Deno.remove(folder, { recursive: true }); }
});

const address = port => `http://127.0.0.1:${port}`;
const serve = port => Deno.serve({ hostname: '127.0.0.1', port, onListen() {} }, () => new Response('ok'));
const listener = port => `'${Deno.execPath()}' eval 'Deno.serve({hostname:"127.0.0.1",port:${port}},()=>new Response("ok"))'`;

Deno.test('e2e: only a number is a local port, and with none the count is not known', () => {
  assert.equal(portCount([5001, 5002, 5001]), 2);
  assert.equal(portCount([5001, undefined, null, '5002']), 1);
  assert.equal(portCount([undefined, undefined]), 'not known');
  assert.equal(portCount([]), 'not known');
});

Deno.test('e2e: the local start counts only the process that it started', async () => {
  // The control: a process that says that it listens, and answers.
  const port = freePort();
  const stop = await startShipped(listener(port), address(port));
  await stop();
  // Another service holds the port and answers health.
  const other = serve(port);
  await assert.rejects(startShipped('sleep 30', address(port), 20), /the port \d+ is in use/);
  await other.shutdown();
  // The other service comes after the check of the port. The started process never says that it listens.
  const waiting = startShipped('sleep 30', address(port), 20);
  const late = serve(port);
  await assert.rejects(waiting, /did not say that it listens/);
  await late.shutdown();
});

Deno.test('e2e: a service that ends fails the start at once, with its error line', async () => {
  const port = freePort(), started = Date.now();
  await assert.rejects(startShipped(`sh -c 'echo "error: the store is not here" >&2; exit 1'`, address(port), 600),
    /it ended: error: the store is not here/);
  assert.ok(Date.now() - started < 30_000);
});

Deno.test('simulated cloudflare: e2e reads that only the switch changed', async () => {
  const cloud = fakeCloud();
  const record = { name: 'pf-mgmt-aaaaaaaa', origin: 'https://pf-mgmt-aaaaaaaa.fake-team.workers.dev',
    storeId: 'store-1', generation: 1, steps: { database: { id: 'd1-1' }, script: { id: 'pf-mgmt-aaaaaaaa' } } };
  const code = 'export default {}';
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code)))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ main_module: 'service.mjs', compatibility_date: '2025-09-01',
    bindings: workerBindings({ origin: record.origin, databaseId: 'd1-1', storeId: record.storeId,
      generation: record.generation, writes: true }) })]));
  form.append('service.mjs', new Blob([code]), 'service.mjs');
  await cloud.fetchImpl(`https://api.cloudflare.com/client/v4/accounts/a/workers/scripts/${record.name}`,
    { method: 'PUT', body: form });
  const holds = () => workerHolds({ fetchImpl: cloud.fetchImpl, account: 'a', token: 't', name: record.name });
  const before = await holds();
  await cloudflareProvider({ token: 't', account: 'a', fetchImpl: cloud.fetchImpl, sleep: async () => {} })
    .writesOff(record);
  const after = await holds();
  workerChange(before, after, record, digest);
  // Each change that the read must see.
  const bindings = change => ({ ...after, bindings: change(structuredClone(after.bindings)) });
  for (const [broken, why] of [
    [before, /bindings by name and type/],
    [bindings(list => list.slice(1)), /bindings by name and type/],
    [bindings(list => { list[0].id = 'd1-2'; return list; }), /database binding changed/],
    [bindings(list => { list[3].text = 'store-2'; return list; }), /PF_MANAGEMENT_STORE_ID changed/],
    [{ ...after, code: 'other' }, /not the code of the bundle/],
    [{ ...after, route: '[true,true]' }, /preview setting changed/],
    [{ ...after, compatibility: '[]' }, /date or flags changed/],
    [{ ...after, served: before.served }, /does not serve all requests/],
  ]) assert.throws(() => workerChange(before, broken, record, digest), why);
  // The newest version serves a part of the requests only.
  const split = async (url, init) => !String(url).endsWith('/deployments') ? cloud.fetchImpl(url, init)
    : Response.json({ success: true, result: { deployments: [{ versions: [
      { version_id: 'version-2', percentage: 90 }, { version_id: 'version-1', percentage: 10 }] }] } });
  const parted = await workerHolds({ fetchImpl: split, account: 'a', token: 't', name: record.name });
  assert.equal(parted.newest, after.newest);
  assert.throws(() => workerChange(before, parted, record, digest), /does not serve all requests/);
});

// The whole order with the shipped commands and the shipped local service. Without the wait for the
// expiry, that one step is not run, so the run is not a pass (exit 3).
Deno.test('simulated local: e2e runs the whole order', async () => {
  const work = await Deno.makeTempDir(), lines = [];
  try {
    const code = await runE2e({ provider: 'local', work, env: {}, expiryWait: 0, packages, out: line => lines.push(line) });
    const report = lines.join('\n');
    assert.equal(code, 3, report);
    const expired = 'refused: an expired challenge', allowed = notApplicable('local');
    for (const step of STEPS) {
      const line = lines.find(text => text.slice(9) === step || text.slice(9).startsWith(step + ' ('));
      assert.equal(line?.slice(0, 7).trim(), step === expired || allowed[step] ? 'not run' : 'pass', step + '\n' + report);
    }
    assert.ok(lines.includes('revision ' + revision(fileURLToPath(new URL('../', import.meta.url)))), report);
    assert.match(report, /^pass {5}seeded failure is reported red \(reported red: /m);
    assert.match(report, /^pass {5}turn the write switch off while the service is on \(off at most /m);
    assert.match(report, /^0 failed, 1 not run that had to run$/m);
    assert.deepEqual([...Deno.readDirSync(work)].map(entry => entry.name), []);
  } finally { await Deno.remove(work, { recursive: true }); }
});

const providerEnv = {
  cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture', CLOUDFLARE_ACCOUNT_ID: 'fixture-account' },
  bunny: { BUNNYNET_API_KEY: 'fixture' },
};

// The whole order against a simulated provider whose service is the real host code. It says nothing
// about the real APIs.
const GONE_404 = '404 of the provider, which does not show that the name is the real one';
// What each run asks as a second host name (N17): with the provider name, and with an own name.
const SECOND = {
  cloudflare: { '': `version URL: ${GONE_404}`,
    'https://confirm.example.com': `version URL: ${GONE_404}; workers-dev name: ${GONE_404}` },
  bunny: { '': 'default name of the Edge Script: 421 wrong_origin',
    'https://confirm.example.com': 'default name of the Edge Script: 421 wrong_origin; b-cdn name: 421 wrong_origin' },
};
for (const [provider, origin] of ['cloudflare', 'bunny'].flatMap(name => Object.keys(SECOND[name]).map(own => [name, own]))) {
  Deno.test(`simulated ${provider}${origin && ', own origin'}: e2e runs the whole order`, async () => {
    const work = await Deno.makeTempDir(), lines = [], cloud = fakeCloud({ app: true });
    try {
      const code = await runE2e({ provider, work, origin: origin || undefined, env: providerEnv[provider], expiryWait: 0,
        waits: async () => {},
        // No bundleDirectory: each package deploys its own bundles.
        fetchImpl: cloud.fetchImpl, freshImpl: freshOf(cloud.fetchImpl), extra: { store: cloud.store, sleep: async () => {}, lossWindow: 0 },
        packages, out: line => lines.push(line) });
      const report = lines.join('\n');
      assert.equal(code, 3, report);
      assert.match(report, /^0 failed, 1 not run that had to run$/m);
      assert.ok(lines.includes(`pass     refused: a request to a second host name (${SECOND[provider][origin]})`), report);
      // Each read of a quiet wait is on a connection of its own, and the report says how many (#4045).
      const [, waits, reads, ports] = report.match(
        /^quiet waits that ended as good: (\d+), with (\d+) reads, each through a new socket by construction; different local ports: (\d+)$/m);
      assert.ok(Number(waits) > 0 && Number(reads) >= 20 * Number(waits) && ports === reads, report);
      assert.equal(cloud.state.databases.size + cloud.state.scripts.size + cloud.state.pullzones.size, 0, report);
      // A hosted "remove" keeps the record as the list of what was made. No lock stays.
      assert.deepEqual([...Deno.readDirSync(work)].map(entry => entry.name).sort(), ['e2e-run', 'record.json']);
    } finally { await Deno.remove(work, { recursive: true }); }
  });
}

// One answer of a second host name, and the verdict that it gets.
const reply = (status, body, marked) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: marked ? { 'x-content-type-options': 'nosniff' } : {} });
const refused = kind => ({ error: { kind } });

Deno.test('e2e: a second host name passes only when it is shown that the service did not answer', async () => {
  for (const [verdict, answer] of [
    ['pass', reply(421, refused('wrong_origin'), true)],
    ['pass', reply(404, '<p>There is nothing here yet</p>')],
    ['FAIL', reply(200, { version: '1', status: 'ok' }, true)],
    ['FAIL', reply(200, { version: '1', status: 'ok' })],
    ['FAIL', reply(503, refused('origin_not_configured'), true)],
    ['FAIL', reply(404, refused('not_found'), true)],
    // A 421 or a 404 that could be the service or not.
    ['not run', reply(421, refused('wrong_origin'))],
    ['not run', reply(404, '{}')],
    ['not run', reply(404, 'gone', true)],
    ['not run', reply(403, '<p>blocked</p>')],
    ['not run', reply(502, '<p>bad gateway</p>')],
    ['not run', reply(200, '<p>parked</p>')],
    ['not run', async () => { throw new TypeError('name not found'); }],
  ]) {
    const result = await askName('other.example.com', answer);
    assert.equal(result.verdict, verdict, result.what);
  }
});

Deno.test('e2e: a second host name that cannot be read or is not given is not run', async () => {
  const ask = (scripts, fetchImpl) => askSecondNames({ provider: 'bunny', env: {}, fetchImpl,
    record: { name: 'pf-mgmt-aaaaaaaa', origin: 'https://a.b-cdn.net', steps: { script: { id: '1' }, pullzone: { id: '2' } } },
    freshImpl: reply(421, refused('wrong_origin'), true), ...scripts });
  const api = script => async url => Response.json(String(url).includes('/compute/script/') ? script
    : { Hostnames: [{ Value: 'a.b-cdn.net', IsSystemHostname: true }] });
  assert.deepEqual(await ask({}, api({ DefaultHostname: 'a.bunny.run' })), { note: 'default name of the Edge Script: 421 wrong_origin' });
  assert.deepEqual(await ask({}, api({})), { notRun: 'default name of the Edge Script: the provider names no other host' });
  assert.deepEqual(await ask({}, async () => new Response('', { status: 401 })),
    { notRun: 'the names could not be read from the provider: status 401' });
});

// The provider answers the version URL in another way than the simulator does.
for (const [name, answer, code, line] of [
  ['a health reply on a second host name is red', reply(200, { version: '1', status: 'ok' }, true), 1,
    /^FAIL     refused: a request to a second host name \(version URL: a health reply\)$/m],
  ['no reply from a second host name is not run, never a pass', async () => { throw new TypeError('reset'); }, 3,
    /^not run  refused: a request to a second host name \(version URL: no reply\)\n[^]*^0 failed, 2 not run that had to run$/m],
]) {
  Deno.test(`simulated cloudflare: ${name}`, async () => {
    const work = await Deno.makeTempDir(), lines = [], cloud = fakeCloud({ app: true });
    const fetchImpl = async (url, init) => new URL(url).hostname.startsWith('version-') ? answer() : cloud.fetchImpl(url, init);
    try {
      const made = await runE2e({ provider: 'cloudflare', work, env: providerEnv.cloudflare, expiryWait: 0,
        waits: async () => {}, fetchImpl, freshImpl: freshOf(fetchImpl),
        extra: { store: cloud.store, sleep: async () => {}, bundleDirectory: dist }, out: text => lines.push(text) });
      assert.equal(made, code, lines.join('\n'));
      assert.match(lines.join('\n'), line);
    } finally { await Deno.remove(work, { recursive: true }); }
  });
}

// The read of the names fails with an error that holds the account id and the install name (S1 of #4261).
Deno.test('simulated cloudflare: the reason of a "not run" step is redacted', async () => {
  const work = await Deno.makeTempDir(), lines = [], cloud = fakeCloud({ app: true });
  let name = null;
  const fetchImpl = async (url, init) => {
    if (!name && String(url).endsWith('/versions')) {
      name = decodeURIComponent(String(url).split('/').at(-2));
      throw new Error(`no read of ${name} of account fixture-account`);
    }
    return cloud.fetchImpl(url, init);
  };
  try {
    await runE2e({ provider: 'cloudflare', work, env: providerEnv.cloudflare, expiryWait: 0, waits: async () => {},
      fetchImpl, freshImpl: freshOf(fetchImpl), extra: { store: cloud.store, sleep: async () => {}, bundleDirectory: dist },
      out: text => lines.push(text) });
    const report = lines.join('\n');
    assert.match(report, /^not run  refused: a request to a second host name \(the names could not be read from the provider: no read of <redacted> of account <redacted>\)$/m, report);
    assert.ok(name && !report.includes(name) && !report.includes('fixture-account'), report);
    // A hosted run keeps its record, and the mark that lets "--teardown" take it.
    assert.deepEqual([...Deno.readDirSync(work)].map(entry => entry.name).sort(), ['e2e-run', 'record.json']);
  } finally { await Deno.remove(work, { recursive: true }); }
});

// The harness as a command, with an npm of this test first on PATH (S5 of #4261).
async function command(shim, during) {
  const folder = await Deno.realPath(await Deno.makeTempDir()), work = folder + '/work';
  await Deno.mkdir(folder + '/temporary');
  await Deno.writeTextFile(folder + '/npm', '#!/bin/sh\n' + shim, { mode: 0o755 });
  try {
    const child = new Deno.Command(Deno.execPath(), {
      args: ['run', '-A', fileURLToPath(new URL('../tests/management/e2e.mjs', import.meta.url)), '--provider', 'local', '--work', work],
      env: { PATH: folder + ':' + Deno.env.get('PATH'), TMPDIR: folder + '/temporary' }, stdout: 'piped', stderr: 'piped' }).spawn();
    await during?.(child, folder);
    const done = await child.output();
    return { code: done.code, text: new TextDecoder().decode(done.stderr),
      left: [...Deno.readDirSync(folder + '/temporary')].map(entry => entry.name).filter(name => name.startsWith('pf-')) };
  } finally { await Deno.remove(folder, { recursive: true }); }
}

Deno.test('e2e: a package build that fails is printed redacted, and leaves no folder', async () => {
  const made = await command('echo "no package in $HOME/work of the user" >&2\nexit 1\n');
  assert.equal(made.code, 1, made.text);
  assert.match(made.text, /^the run stopped: npm pack failed: no package in <redacted>/m);
  assert.ok(!made.text.includes(homedir()), made.text);
  assert.deepEqual(made.left, []);
});

// The signal comes while the package is installed, so the build folder and the package folder are both there.
Deno.test('e2e: a signal removes the temporary folders of the run', async () => {
  const real = Deno.env.get('PATH').split(':').map(item => item + '/npm').find(item => existsSync(item));
  const made = await command(`exec "${real}" "$@"\n`, async (child, folder) => {
    const there = () => [...Deno.readDirSync(folder + '/temporary')].map(entry => entry.name.slice(0, -6)).join(' ');
    for (let left = 1200; left && !there().includes('pf-package-'); left--) await new Promise(done => setTimeout(done, 50));
    assert.match(there(), /pf-build-.*pf-package-|pf-package-.*pf-build-/, 'the control: both folders are there');
    child.kill('SIGTERM');
  });
  assert.equal(made.code, 143, made.text);
  assert.deepEqual(made.left, [], made.text);
});

// The holder says "held" from inside the lock, so that the test waits for that and not for a time.
const HOLD_LOCK = 'const { locked } = await import(Deno.args[0]); setInterval(() => {}, 1000); ' +
  'await locked(Deno.args[1], () => { console.log("held"); return new Promise(() => {}); });';

// A lock stays when a command is ended at once. "--teardown" removes it only when its process is gone (#4263).
Deno.test('e2e: --teardown takes the lock of a process that is gone, not of a live one', async () => {
  const work = await Deno.makeTempDir(), lines = [], record = work + '/record.json';
  const teardown = () => runE2e({ provider: 'local', work, env: {}, expiryWait: 0, teardownOnly: true, out: line => lines.push(line) });
  let holder = null;
  try {
    assert.equal(await runManage(['install', '--provider', 'local', '--record', record,
      '--store', work + '/management.db', '--port', String(freePort())], {}, { out() {}, terminal: false }), 0);
    await Deno.writeTextFile(work + '/e2e-run', '');
    const module = new URL('./install/record.mjs', import.meta.url).href;
    // The script is one fixed text. The paths are arguments of the child.
    holder = new Deno.Command(Deno.execPath(), { args: ['eval', HOLD_LOCK, module, record], stdout: 'piped' }).spawn();
    const said = holder.stdout.getReader();
    assert.equal(new TextDecoder().decode((await said.read()).value), 'held\n');
    await said.cancel();
    assert.equal(await teardown(), 1, lines.join('\n'));
    assert.equal(await Deno.readTextFile(record + '.lock'), holder.pid + ' ' + hostname());
    assert.equal(await found(work + '/management.db'), true);
    holder.kill('SIGKILL');
    await holder.status;
    holder = null;
    lines.length = 0;
    assert.equal(await teardown(), 0, lines.join('\n'));
    assert.ok(lines.includes('removed the lock of a command whose process is gone'), lines.join('\n'));
    assert.equal(await found(record + '.lock'), false);
    assert.equal(await found(work + '/management.db'), false);
  } finally {
    if (holder) { holder.kill('SIGKILL'); await holder.status; }
    await Deno.remove(work, { recursive: true });
  }
});

// The signal 0 to a process of another user gives EPERM: that process is there (U1 of #4276).
Deno.test('e2e: a lock of a process of another user stays', async () => {
  const work = await Deno.makeTempDir(), record = work + '/record.json', kill = process.kill;
  const failsWith = code => () => { throw Object.assign(new Error(code), { code }); };
  try {
    await Deno.writeTextFile(record + '.lock', '4321 ' + hostname());
    process.kill = failsWith('EPERM');
    assert.equal(removeDeadLock(record), false);
    assert.equal(await found(record + '.lock'), true);
    // The control: the same lock goes when the process is gone.
    process.kill = failsWith('ESRCH');
    assert.equal(removeDeadLock(record), true);
    assert.equal(await found(record + '.lock'), false);
  } finally {
    process.kill = kill;
    await Deno.remove(work, { recursive: true });
  }
});

// A process id is of one machine. A work folder that two machines share must keep the lock of the other one.
Deno.test('e2e: a lock of another machine stays', async () => {
  const work = await Deno.makeTempDir(), record = work + '/record.json', kill = process.kill;
  try {
    process.kill = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
    for (const text of ['4321 another-host.invalid', '4321']) {
      await Deno.writeTextFile(record + '.lock', text);
      assert.equal(removeDeadLock(record), false, text);
      assert.equal(await Deno.readTextFile(record + '.lock'), text);
    }
    // The control: the same process id with the name of this machine.
    await Deno.writeTextFile(record + '.lock', '4321 ' + hostname());
    assert.equal(removeDeadLock(record), true);
  } finally {
    process.kill = kill;
    await Deno.remove(work, { recursive: true });
  }
});

// Each step of a second "--teardown" can come between the read and the delete of the first one (U2 of #4276).
Deno.test('e2e: two --teardown runs on one lock do not cross', async () => {
  const work = await Deno.makeTempDir(), record = work + '/record.json', lock = record + '.lock', kill = process.kill;
  const gone = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
  try {
    // The other run takes the lock away first.
    await Deno.writeTextFile(lock, '4321 ' + hostname());
    process.kill = () => { Deno.removeSync(lock); gone(); };
    assert.equal(removeDeadLock(record), false);
    // The other run takes it away, and a command of that run takes a new lock. That process is live.
    const live = '5000 ' + hostname();
    await Deno.writeTextFile(lock, '4321 ' + hostname());
    process.kill = pid => {
      if (pid === 5000) return true;
      Deno.writeTextFileSync(lock, live);
      gone();
    };
    assert.equal(removeDeadLock(record), false);
    assert.equal(await Deno.readTextFile(lock), live);
    assert.deepEqual([...Deno.readDirSync(work)].map(entry => entry.name), ['record.json.lock']);
  } finally {
    process.kill = kill;
    await Deno.remove(work, { recursive: true });
  }
});

Deno.test('e2e: what a signal ends includes the local service', async () => {
  const port = freePort();
  const stop = await startShipped(`${Deno.execPath()} eval "Deno.serve({ hostname: '127.0.0.1', port: ${port} }, () => new Response('ok'))"`,
    address(port), 200);
  try {
    endNow();
    const free = () => { try { Deno.listen({ hostname: '127.0.0.1', port }).close(); return true; } catch { return false; } };
    for (let left = 100; left && !free(); left--) await new Promise(done => setTimeout(done, 50));
    assert.ok(free(), 'the service still listens');
  } finally { await stop(); }
});

// An edge of the provider answers in place of the service with its own 404 (#3958), for the reads that
// "when" picks by their number.
async function behindEdge(when, pick) {
  const work = await Deno.makeTempDir(), lines = [], cloud = fakeCloud({ app: true });
  let count = 0;
  const fetchImpl = async (url, init = {}) => pick(String(url), init) && when(++count)
    ? new Response('<p>There is nothing here yet</p>', { status: 404, headers: { 'content-type': 'text/html' } })
    : cloud.fetchImpl(url, init);
  try {
    const code = await runE2e({ provider: 'cloudflare', work, env: providerEnv.cloudflare, expiryWait: 0,
      waits: async () => {}, fetchImpl, freshImpl: freshOf(fetchImpl), extra: { store: cloud.store, sleep: async () => {}, bundleDirectory: dist },
      out: line => lines.push(line) });
    return { code, report: lines.join('\n'), count };
  } finally { await Deno.remove(work, { recursive: true }); }
}

Deno.test('simulated cloudflare: a 404 that the service did not send is never a pass', async () => {
  const { code, report } = await behindEdge(number => number === 1, url => url.endsWith('/cancel'));
  assert.equal(code, 1, report);
  assert.match(report, /^FAIL {5}write switch off: write routes answer 404 \(.*a reply that the service did not send: status 404, text\/html, not from the service, body: <p>There is nothing here yet<\/p>\)$/m);
  assert.doesNotMatch(report, /pf-mgmt-[a-z0-9]{8}|workers\.dev/);
});

// The 10th to the 14th read of an unknown path are of the wait after the first install: a short run of good
// replies does not end it.
Deno.test('simulated cloudflare: an edge 404 during the wait is read again and counted', async () => {
  const { code, report, count } = await behindEdge(number => number >= 10 && number <= 14,
    url => url.endsWith('/no-such-path'));
  assert.equal(code, 3, report);
  assert.match(report, /^0 failed, 1 not run that had to run$/m);
  assert.match(report, /^replies that the service did not send, during a wait: 5$/m);
  assert.ok(count > 30, String(count));
});

// The case that was measured (#4003): after five good replies, a copy from before answers once.
Deno.test('simulated cloudflare: a late reply of an old copy during the wait starts it again and is counted', async () => {
  const work = await Deno.makeTempDir(), lines = [], cloud = fakeCloud({ app: true });
  let wait = 0, slept = 0, old = false, ended = false, reads = 0;
  const fetchImpl = async (url, init = {}) => {
    // The first call to the provider after the old reply is of the repeat install: the first wait has ended.
    if (old && new URL(url).hostname === 'api.cloudflare.com') ended = true;
    if (init.headers?.['idempotency-key'] !== 'wait') return cloud.fetchImpl(url, init);
    if (!ended) reads++;
    if (++wait !== 6) return cloud.fetchImpl(url, init);
    old = true;
    return new Response('{"error":{"kind":"unauthorized"}}', { status: 401, headers: { 'x-content-type-options': 'nosniff' } });
  };
  try {
    const code = await runE2e({ provider: 'cloudflare', work, env: providerEnv.cloudflare, expiryWait: 0,
      waits: async ms => { if (old && !ended) slept += ms; }, fetchImpl, freshImpl: freshOf(fetchImpl),
      extra: { store: cloud.store, sleep: async () => {}, bundleDirectory: dist }, out: line => lines.push(line) });
    const report = lines.join('\n');
    assert.equal(code, 3, report);
    assert.match(report, /^0 failed, 1 not run that had to run$/m);
    assert.match(report, /^replies of the version from before a change, during a wait: 1$/m);
    assert.equal(reads, 6 + 61);
    assert.ok(slept > 2 * 14_100, String(slept));
  } finally { await Deno.remove(work, { recursive: true }); }
});

const found = path => Deno.lstat(path).then(() => true, () => false);

Deno.test('e2e: a record that is there stops the run, and nothing is touched', async () => {
  const work = await Deno.makeTempDir(), lines = [];
  const run = change => runE2e({ provider: 'local', work, env: {}, expiryWait: 0, out: line => lines.push(line), ...change });
  try {
    assert.equal(await runManage(['install', '--provider', 'local', '--record', work + '/record.json',
      '--store', work + '/management.db', '--port', String(freePort())], {}, { out() {}, terminal: false }), 0);
    const before = await Deno.readTextFile(work + '/record.json');
    assert.equal(await run({}), 2);
    assert.deepEqual(lines, ['A record is in the work directory. Run with --teardown first. Nothing was touched.']);
    assert.equal(await Deno.readTextFile(work + '/record.json'), before);
    assert.equal(await found(work + '/management.db'), true);
    // The record of an operator, which no run of the harness made: "--teardown" does not take it (S2 of #4261).
    lines.length = 0;
    assert.equal(await run({ teardownOnly: true }), 2);
    assert.deepEqual(lines, ['This harness did not make the record in the work directory. Nothing was removed.']);
    assert.equal(await Deno.readTextFile(work + '/record.json'), before);
    assert.equal(await found(work + '/management.db'), true);
    lines.length = 0;
    await Deno.writeTextFile(work + '/e2e-run', '');
    // The control: "--teardown" removes this install. A second one has nothing to remove, and says so.
    assert.equal(await run({ teardownOnly: true }), 0, lines.join('\n'));
    assert.equal(await found(work + '/management.db'), false);
    lines.length = 0;
    assert.equal(await run({ teardownOnly: true }), 2);
    assert.deepEqual(lines, ['There is no record in the work directory. Nothing was removed.']);
  } finally { await Deno.remove(work, { recursive: true }); }
});

Deno.test('simulated cloudflare: e2e names the hand command for a step with no id', async () => {
  const work = await Deno.makeTempDir(), lines = [];
  try {
    await Deno.writeTextFile(work + '/record.json', JSON.stringify({ record: 1, provider: 'cloudflare', account: 'a',
      name: 'pf-mgmt-aaaaaaaa', origin: null, storeId: 'store-1', generation: 1, store: {}, hostAccepted: null,
      release: null, steps: { database: { state: 'sent', name: 'pf-mgmt-aaaaaaaa' } } }), { mode: 0o600 });
    await Deno.writeTextFile(work + '/e2e-run', '');
    assert.equal(await runE2e({ provider: 'cloudflare', work, env: {}, teardownOnly: true, out: line => lines.push(line),
      fetchImpl: () => { throw new Error('no network in a test'); } }), 1);
    const report = lines.join('\n');
    assert.match(report, /^The step "database" was sent and has no id.*--record DIR\/record\.json --resolve-step database=ID .*--abandon-step database/m);
    assert.doesNotMatch(report, /pf-mgmt-aaaaaaaa/);
  } finally { await Deno.remove(work, { recursive: true }); }
});

Deno.test('e2e: the local service gets no variable of the run', async () => {
  const before = Deno.env.get('BUNNYNET_API_KEY');
  Deno.env.set('BUNNYNET_API_KEY', 'planted');
  try {
    await assert.rejects(startShipped(`sh -c 'echo "error: key=\${BUNNYNET_API_KEY:-absent} home=\${HOME:+set}" >&2; exit 1'`,
      address(freePort()), 600), /error: key=absent home=set$/);
  } finally {
    if (before === undefined) Deno.env.delete('BUNNYNET_API_KEY'); else Deno.env.set('BUNNYNET_API_KEY', before);
  }
});

Deno.test('e2e: the report keeps no home folder, user name or work folder, in any case of letters', () => {
  assert.equal(redact('at Some Person/pf/x, then SOME PERSON', ['Some Person']), 'at <redacted>/pf/x, then <redacted>');
  assert.equal(redact('open /users/some/x.db'), 'open <path>');
  assert.equal(redact('open /System/Volumes/Data/Users/some/x.db'), 'open <path>');
  assert.equal(redact('open /Library/some/x.db'), 'open <path>');
});

Deno.test('e2e: a failed step redacts the home folder, the user name and the work folder', async () => {
  // Directly in /tmp, with a short name: no other rule of the redaction hides this folder without its first
  // slash, so only the list of known values does (#4050). The temp folder of a run can be another one.
  const work = await Deno.makeTempDir({ dir: '/tmp' }), lines = [];
  const user = userInfo().username, home = homedir();
  try {
    // The start of the service fails with a text that holds each of them.
    await runE2e({ provider: 'local', work, env: {}, out: line => lines.push(line), serve: () => {
      throw new Error(`no ${user} in rel:${home.slice(1)} at ${work.slice(1)}`);
    } });
    const line = lines.find(text => text.startsWith('FAIL') && text.includes(' install ('));
    assert.ok(line, lines.join('\n'));
    for (const value of [user, home.slice(1), work.slice(1)]) assert.ok(!line.toLowerCase().includes(value.toLowerCase()), line);
  } finally { await Deno.remove(work, { recursive: true }); }
});

Deno.test('e2e: a relative work folder is redacted as it is', async () => {
  const folder = await Deno.makeTempDir(), lines = [], cwd = Deno.cwd();
  try {
    Deno.chdir(folder);
    await Deno.mkdir('work');
    await runE2e({ provider: 'local', work: 'work', env: {}, out: line => lines.push(line), serve: () => {
      throw new Error('a fork in work');
    } });
    const line = lines.find(text => text.startsWith('FAIL') && text.includes(' install ('));
    assert.ok(line?.includes('a fork in <redacted>'), lines.join('\n'));
  } finally {
    Deno.chdir(cwd);
    await Deno.remove(folder, { recursive: true });
  }
});

Deno.test('e2e: the report keeps no file path, so no name of a home folder', async () => {
  const error = await startShipped(
    `sh -c 'echo "error: cannot open /Users/Some Person/pf data/management.db: not permitted" >&2; exit 1'`,
    address(freePort()), 600).then(() => null, raised => raised);
  assert.equal(redact(error.message), 'the local service did not start: it ended: error: cannot open <path>: not permitted');
  for (const [text, said] of [
    ["open '/home/some person/x.db'", "open '<path>'"],
    ['at file:///home/some/x.mjs', 'at <path>'],
    ['open C:\\Users\\Some Person\\x.db', 'open <path>'],
    ['open ~/pf/x.db', 'open <path>'],
    ['open (/private/var/folders/aa/x)', 'open (<path>'],
  ]) assert.equal(redact(text), said);
  // The control: the path of a route is no file path.
  assert.equal(redact('/api/v1/health: expected 404, got 200'), '/api/v1/health: expected 404, got 200');
});

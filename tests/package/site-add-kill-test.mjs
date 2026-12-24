// pagefeather#4326 (TM-MS1224 W10): the packed `site add` is killed at each write step, then finished with the documented
// commands. The provider is tests/package/add-provider.cjs, preloaded, with its state in a file. No network, no account.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, chmodSync, symlinkSync, unlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
// The mutation run gives a changed copy of the package.
const source = process.env.PKG_ROOT ?? root;
const { writeStatic } = await import('../../deploy/provision/tests/static-fixture.mjs');
let scratch, entry, baseEnv, madeSteps;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'pf-add-kill-'));
  const home = join(scratch, 'home'), tools = join(scratch, 'tools'), install = join(scratch, 'install');
  const bundle = join(scratch, 'bundle'), packs = join(scratch, 'release');
  for (const dir of [home, tools, install, bundle, packs]) mkdirSync(dir);
  symlinkSync(process.execPath, join(tools, 'node'));
  const npmEnv = { HOME: home, PATH: process.env.PATH, npm_config_cache: join(scratch, 'cache'), npm_config_offline: 'true', npm_config_userconfig: join(home, '.npmrc') };
  const packed = JSON.parse(execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', scratch], { cwd: source, env: npmEnv, encoding: 'utf8' }))[0];
  execFileSync('npm', ['install', '--prefix', install, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(scratch, packed.filename)], { cwd: scratch, env: npmEnv, stdio: 'pipe' });
  const pkg = join(install, 'node_modules/pagefeather');
  entry = join(pkg, 'bin/pagefeather.mjs');
  const { assetContentHash } = await import(pathToFileURL(join(pkg, 'deploy/provision/cf.mjs')).href);
  ({ MADE_STEPS: madeSteps } = await import(pathToFileURL(join(pkg, 'deploy/provision/standalone.mjs')).href));
  const pack = Buffer.from('pack');
  writeFileSync(join(bundle, 'index.js'), 'const built = "b1"; // pagefeather#4472: as a real bundle, the build id of its packs\nexport default {}\n');
  writeFileSync(join(packs, 'oc-1.zip'), pack);
  writeStatic(packs, ''); // pagefeather#4489
  writeFileSync(join(packs, 'remote-packs-index.json'), JSON.stringify({ schema: 1, buildId: 'b1', opcache: {}, site: null,
    files: [{ asset: 'oc-1.zip', path: '/_pf/b1/oc-1.zip', size: pack.length, sha256: createHash('sha256').update(pack).digest('hex'), hash: await assetContentHash(pack, 'oc-1.zip'), kind: 'opcache' }] }));
  // /bin and /usr/bin: the site lock reads process start times with ps.
  baseEnv = { HOME: home, PATH: `${tools}:/bin:/usr/bin`, CI: 'true', TMPDIR: scratch, CF_RETRY_BASE_S: '0',
    CLOUDFLARE_API_TOKEN: 'tok_' + 'Q7x'.repeat(14), CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
    BDOSQL_BUNDLE_DIR: bundle, BDOSQL_PACKS_DIR: packs,
    NODE_OPTIONS: `--require=${join(root, 'tests/package/add-provider.cjs')}` };
});

after(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }); });

function attempt() {
  const dir = mkdtempSync(join(scratch, 'attempt-'));
  const file = (n) => join(dir, n);
  const c = { dir, state: file('state'), provider: file('provider.json'), retry: file('retry.json'), token: file('site.token'), admin: file('admin.json') };
  c.run = (extra = [], killAt, more = {}) => {
    const r = spawnSync(process.execPath, [entry, 'site', 'add', 'blog', '--edge', 'cloudflare', '--state', c.state, '--db', 'sqlite',
      '--retry-file', c.retry, '--token-file', c.token, '--admin-file', c.admin, ...extra, '--json'],
    { cwd: dir, env: { ...baseEnv, PF_FIXTURE_STATE: c.provider, ...more, ...(killAt ? { PF_KILL_AT: killAt } : {}) }, encoding: 'utf8', timeout: 30000 });
    assert.ifError(r.error);
    assert.equal(existsSync(c.provider + '.network'), false, 'a command attempted network access');
    return { ...r, envelope: r.stdout.trim() ? JSON.parse(r.stdout) : null };
  };
  c.cloud = () => JSON.parse(readFileSync(c.provider, 'utf8'));
  c.files = () => ['retry.json', 'retry.json.lock', 'retry.json.claim', 'retry.json.upload', 'site.token', 'admin.json'].filter((n) => existsSync(file(n)));
  return c;
}

// The words for what the provider holds.
const holds = (s) => [
  Object.keys(s.scripts).some((n) => n.startsWith('pf-plancheck-')) && 'probe',
  s.reservations.blog && !s.scripts.blog && 'reservation',
  s.buckets.length && 'bucket',
  s.assets.length && 'packs',
  s.scripts.blog && 'script',
  s.routes.length && 'route',
  s.installed && 'install',
].filter(Boolean);

// point: where the run dies. left: what the provider holds then. files: what is on disk. how: the command that finishes.
const POINTS = [
  { point: 'read', left: [], files: ['retry.json', 'retry.json.lock', 'admin.json'], how: 'same' },
  { point: 'probe', left: ['probe'], files: ['retry.json', 'retry.json.lock', 'admin.json'], how: 'same' },
  { point: 'probe-delete', left: [], files: ['retry.json', 'retry.json.lock', 'admin.json'], how: 'same' },
  { point: 'reservation', left: ['reservation'], files: ['retry.json', 'retry.json.lock', 'site.token', 'admin.json'], how: 'same' },
  { point: 'bucket', left: ['reservation', 'bucket'], files: ['retry.json', 'retry.json.lock', 'retry.json.claim', 'site.token', 'admin.json'], how: 'same' },
  { point: 'packs-session', left: ['reservation', 'bucket'], files: ['retry.json', 'retry.json.lock', 'retry.json.claim', 'site.token', 'admin.json'], how: 'same' },
  { point: 'packs-upload', left: ['reservation', 'bucket', 'packs'], files: ['retry.json', 'retry.json.lock', 'retry.json.claim', 'site.token', 'admin.json'], how: 'same' },
  { point: 'script-lost', left: ['reservation', 'bucket', 'packs'], files: ['retry.json', 'retry.json.lock', 'retry.json.claim', 'retry.json.upload', 'site.token', 'admin.json'], how: 'cancel' },
  { point: 'script', left: ['bucket', 'packs', 'script'], files: ['retry.json', 'retry.json.lock', 'retry.json.claim', 'retry.json.upload', 'site.token', 'admin.json'], how: 'resume' },
  { point: 'route', left: ['bucket', 'packs', 'script', 'route'], files: ['retry.json', 'retry.json.lock', 'retry.json.claim', 'retry.json.upload', 'site.token', 'admin.json'], how: 'resume' },
  { point: 'install', left: ['bucket', 'packs', 'script', 'route', 'install'], files: ['retry.json', 'retry.json.lock', 'retry.json.claim', 'retry.json.upload', 'site.token', 'admin.json'], how: 'resume' },
];

// The steps of the list of the CLI that these words of `site add` never send, with the reason.
// The words and the environment that the service gives the CLI are fixed by the test
// '#4328 an approved add starts the CLI one time' in management/site-add_test.mjs.
const NEVER_SENT = { database: '--db sqlite makes no database', kv: 'the object cache is off' };
const stepOfPoint = (point) => point.replace(/-(session|upload|delete|lost)$/, '');

test('each write step that the CLI can send has a kill case (#4421)', () => {
  const c = attempt(), log = join(c.dir, 'points');
  const done = c.run([], undefined, { PF_POINT_LOG: log });
  assert.equal(done.status, 0, done.stderr);
  const killed = POINTS.map((p) => p.point);
  const sent = [...new Set(readFileSync(log, 'utf8').trim().split('\n'))];
  assert.ok(sent.length > 0);
  assert.deepEqual(sent.filter((point) => !killed.includes(point)), [], 'a write request with no kill case');
  for (const word of madeSteps) {
    if (Object.hasOwn(NEVER_SENT, word)) assert.ok(!done.envelope.made.includes(word), `${word}: ${NEVER_SENT[word]}`);
    else assert.ok(killed.map(stepOfPoint).includes(word), `no kill case for the step ${word}`);
  }
});

const unlock = (c) => {
  const { pid } = JSON.parse(readFileSync(c.retry + '.lock', 'utf8'));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  unlinkSync(c.retry + '.lock');
};

test('a second kill, at the probe of the rerun, is in the list with what the first kill left (claim file)', () => {
  const c = attempt();
  assert.equal(c.run([], 'bucket').signal, 'SIGKILL');
  unlock(c);
  assert.equal(c.run([], 'probe').signal, 'SIGKILL');
  assert.deepEqual(holds(c.cloud()), ['probe', 'reservation', 'bucket']);
  const locked = c.run();
  assert.equal(locked.status, 2, locked.stderr);
  for (const word of holds(c.cloud())) assert.ok(locked.envelope.made.includes(word), `${word} is missing from made ${locked.envelope.made}`);
  unlock(c);
  const finish = c.run();
  assert.equal(finish.status, 0, finish.stderr);
  assert.equal(Object.keys(c.cloud().scripts).join(), 'blog', 'no probe Worker is left');
});

test('with an upload marker no rerun sends a probe, so the list does not name one', () => {
  const c = attempt();
  assert.equal(c.run([], 'script').signal, 'SIGKILL');
  unlock(c);
  const plain = c.run([], 'probe'); // the kill point is never reached
  assert.equal(plain.signal, null);
  assert.equal(plain.status, 2, plain.stderr);
  assert.equal(plain.envelope.made.includes('probe'), false, `${plain.envelope.made}`);
  const finish = c.run(['--resume'], 'probe');
  assert.equal(finish.signal, null);
  assert.equal(finish.status, 0, finish.stderr);
  assert.equal(finish.envelope.made.includes('probe'), false, `${finish.envelope.made}`);
});

for (const { point, left, files, how } of POINTS) {
  test(`killed at ${point}: ${how === 'cancel' ? 'the refusal names what is left' : `finished by the ${how} command`}`, () => {
    const c = attempt();
    const killed = c.run([], point);
    assert.equal(killed.signal, 'SIGKILL', killed.stderr);
    assert.equal(killed.stdout, '', 'a killed run prints no envelope');
    assert.deepEqual(holds(existsSync(c.provider) ? c.cloud() : { scripts: {}, reservations: {}, buckets: [], assets: [], routes: [] }), left);
    assert.deepEqual(c.files(), files);
    const record = join(c.state, 'sites', 'blog.json');
    assert.equal(existsSync(record), false, 'no site record');
    assert.equal(existsSync(join(c.state, 'sites', 'blog.lock')), true, 'the site lock of the dead run is there; the next command takes it');

    // The retry lock stays on purpose. The refusal says so, and still lists what can exist.
    const locked = c.run();
    assert.equal(locked.status, 2, locked.stderr);
    assert.match(locked.envelope.error.message, /is locked/);
    for (const word of left) assert.ok(locked.envelope.made.includes(word), `${word} is missing from made ${locked.envelope.made}`);
    const { pid } = JSON.parse(readFileSync(c.retry + '.lock', 'utf8'));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
    unlinkSync(c.retry + '.lock');

    let finish = c.run();
    if (how !== 'same') {
      assert.equal(finish.status, 2, finish.stderr);
      assert.match(finish.envelope.error.message, /--resume/);
      for (const word of left) assert.ok(finish.envelope.made.includes(word), `${word} is missing from made ${finish.envelope.made}`);
      finish = c.run(['--resume']);
    }
    if (how === 'cancel') {
      assert.equal(finish.status, 2, finish.stderr);
      assert.match(finish.envelope.error.message, /no deployment for this reservation.*cancel-an-empty-reservation/s);
      for (const word of left) assert.ok(finish.envelope.made.includes(word), word);
      assert.deepEqual(c.files(), files.filter((n) => n !== 'retry.json.lock'), 'every file is kept');
      return;
    }
    assert.equal(finish.status, 0, finish.stderr);
    const s = c.cloud();
    assert.equal(Object.keys(s.scripts).join(), 'blog', 'no probe Worker is left');
    assert.equal(s.buckets.length, 1);
    assert.deepEqual(s.routes, ['blog']);
    assert.equal(s.installed.password, JSON.parse(readFileSync(c.admin, 'utf8')).password, 'the admin file logs in');
    assert.equal(s.installed.token, readFileSync(c.token, 'utf8').trim(), 'the token file is the site token');
    assert.equal(s.scripts.blog.secrets.SPIKE_TOKEN, s.installed.token);
    assert.equal(existsSync(record), true, 'the site record is written');
    assert.deepEqual(c.files(), ['site.token', 'admin.json']);
    assert.deepEqual(readdirSync(join(c.state, 'sites')).filter((n) => n.startsWith('blog.')), ['blog.json']);
    for (const word of holds(s)) assert.ok(finish.envelope.made.includes(word), `${word} is missing from made ${finish.envelope.made}`);
  });
}

// pagefeather#4350: a record of an add is complete or absent, whatever file step the run dies at.
const DONE = ['admin.json', 'provider.json', 'site.token', 'state'];
const left = (c) => readdirSync(c.dir).sort();

for (const record of ['retry.json', 'retry.json.claim', 'retry.json.upload', 'retry.json.lock']) {
  for (const step of ['create', 'partial', 'full', 'link', 'unlink']) {
    test(`#4350 killed at the ${step} step of ${record}: the record is complete or absent, and the add goes on`, () => {
      const c = attempt(), final = join(c.dir, record);
      const killed = c.run([], undefined, { PF_FS_KILL: `${step} ${record}` });
      assert.equal(killed.signal, 'SIGKILL', killed.stderr || killed.stdout);
      const linked = step === 'link' || step === 'unlink';
      assert.equal(existsSync(final), linked, 'the final name is there only after the link');
      if (linked) JSON.parse(readFileSync(final, 'utf8'));
      if (existsSync(c.retry + '.lock')) unlock(c);
      let finish = c.run();
      if (record === 'retry.json.upload' && linked) {
        // The upload record is there and nothing was sent: the same outcome as a lost upload request.
        assert.equal(finish.status, 2, finish.stdout);
        assert.match(finish.envelope.error.message, /--resume/);
        finish = c.run(['--resume']);
        assert.equal(finish.status, 2, finish.stdout);
        assert.match(finish.envelope.error.message, /cancel-an-empty-reservation/);
        return;
      }
      assert.equal(finish.status, 0, finish.stdout);
      assert.deepEqual(left(c), DONE, 'no record and no temporary file is left');
      assert.equal(c.cloud().log.filter((line) => line.startsWith('POST ') && line.endsWith('/workers/workers')).length, 1, 'one reservation request in all');
    });
  }
}

// What an older version can leave: an empty record. The refusal names it, and the step of the guide finishes the add.
for (const [record, point, part] of [['retry.json', undefined, ''], ['retry.json.claim', 'bucket', '{"id":"'], ['retry.json.upload', 'packs-upload', '']]) {
  test(`#4350 an empty or partial ${record} is refused by name, and the add goes on when it is deleted`, () => {
    const c = attempt(), final = join(c.dir, record);
    if (point) { assert.equal(c.run([], point).signal, 'SIGKILL'); unlock(c); }
    writeFileSync(final, part, { mode: 0o600 });
    const refused = c.run();
    assert.equal(refused.status, 2, refused.stdout);
    const { message } = refused.envelope.error;
    assert.ok(message.includes(`${final} is empty or not valid JSON`) && message.includes('docs/guide/operator.md'), message);
    unlinkSync(final);
    const finish = c.run();
    assert.equal(finish.status, 0, finish.stdout);
    assert.deepEqual(left(c), DONE);
  });
}

test('#4350 an empty lock file is refused with the guide step, and the add goes on when it is deleted', () => {
  const c = attempt();
  writeFileSync(c.retry + '.lock', '', { mode: 0o600 });
  const refused = c.run();
  assert.equal(refused.status, 2, refused.stdout);
  assert.match(refused.envelope.error.message, /is locked.*For an empty lock file, see "Files of an add that stopped" in docs\/guide\/operator\.md/s);
  assert.equal(readFileSync(c.retry + '.lock', 'utf8'), '', 'nothing is written over');
  unlinkSync(c.retry + '.lock');
  assert.equal(c.run().status, 0);
});

test('#4350 a leftover temporary file is removed and never read', () => {
  const c = attempt();
  for (const name of ['', '.claim', '.upload']) writeFileSync(`${c.retry}${name}.pagefeather-new`, 'not json', { mode: 0o600 });
  writeFileSync(`${c.retry}.lock.1.0123456789ab.pagefeather-new`, '', { mode: 0o600 });
  const finish = c.run();
  assert.equal(finish.status, 0, finish.stdout);
  assert.deepEqual(left(c), DONE);
});

test('#4350 a temporary name that is a link or a folder is refused', () => {
  for (const [name, make] of [['', (temp, c) => symlinkSync(join(c.dir, 'other'), temp)], ['.claim', (temp) => mkdirSync(temp)]]) {
    const c = attempt(), temp = `${c.retry}${name}.pagefeather-new`;
    writeFileSync(join(c.dir, 'other'), 'kept');
    make(temp, c);
    const refused = c.run();
    assert.equal(refused.status, 2, refused.stdout);
    assert.ok(refused.envelope.error.message.includes(`${temp} is a name that the retry records use`), refused.stdout);
    assert.ok(left(c).includes(temp.slice(c.dir.length + 1)), 'it is kept');
    assert.equal(readFileSync(join(c.dir, 'other'), 'utf8'), 'kept');
  }
});

test('#4350 an admin or token path that the retry records use is refused before any removal and request', () => {
  const names = ['.claim.pagefeather-new', '.pagefeather-new', '.lock.1.0123456789ab.pagefeather-new', '.upload', '.lock', '.claim', ''];
  for (const [at, name] of names.map((n, i) => [i % 2 ? 'token' : 'admin', n])) {
    const c = attempt();
    c[at] = c.retry + name;
    writeFileSync(c[at], 'kept', { mode: 0o600 });
    const refused = c.run();
    assert.equal(refused.status, 2, `${at} ${name}: ${refused.stdout}`);
    assert.match(refused.envelope.error.message, /use separate paths/, `${at} ${name}`);
    assert.equal(existsSync(c[at]) && readFileSync(c[at], 'utf8'), 'kept', `${at} ${name}`);
    assert.equal(existsSync(c.provider), false, 'no request');
  }
});

test('#4350 an admin path that names a record through a linked folder or another letter case is refused', () => {
  const linked = (c) => { symlinkSync(c.dir, `${c.dir}-link`); return `${c.dir}-link`; };
  for (const change of [
    (c) => { c.admin = join(linked(c), 'retry.json.claim.pagefeather-new'); },
    (c) => { c.admin = join(c.dir, 'retry.json.pagefeather-new'); c.retry = join(linked(c), 'retry.json'); },
    (c) => { c.admin = join(c.dir, 'RETRY.JSON.pagefeather-new'); },
  ]) {
    const c = attempt();
    change(c);
    writeFileSync(c.admin, 'kept', { mode: 0o600 });
    const refused = c.run();
    assert.equal(refused.status, 2, `${c.admin}: ${refused.stdout}`);
    assert.match(refused.envelope.error.message, /use separate paths/, c.admin);
    assert.equal(readFileSync(c.admin, 'utf8'), 'kept', c.admin);
    assert.equal(existsSync(c.provider), false, 'no request');
  }
});

test('#4350 a damaged admin file is refused with no pointer to the record section of the guide', () => {
  const c = attempt();
  assert.equal(c.run([], 'script').signal, 'SIGKILL');
  unlock(c);
  writeFileSync(c.admin, '{');
  const refused = c.run(['--resume']);
  assert.equal(refused.status, 2, refused.stdout);
  const { message } = refused.envelope.error;
  assert.ok(message.includes(`${c.admin} is empty or not valid JSON`) && !message.includes('docs/guide'), message);
});

test('#4350 a write error leaves no empty lock and no temporary file', () => {
  for (const record of ['retry.json.lock', 'retry.json.upload']) {
    const c = attempt();
    const failed = c.run([], undefined, { PF_WRITE_ERROR: record });
    assert.notEqual(failed.status, 0, failed.stdout);
    assert.deepEqual(left(c).filter((n) => n.startsWith(record) || n.endsWith('.pagefeather-new')), [], record);
    const again = c.run();
    assert.equal(again.status, 0, again.stdout);
    assert.deepEqual(left(c), DONE);
  }
});

test('#4350 a temporary name that cannot be removed does not fail the add', () => {
  const c = attempt();
  const run = c.run([], undefined, { PF_UNLINK_ERROR: 'retry.json.upload.pagefeather-new' });
  assert.equal(run.status, 0, run.stdout);
  assert.ok(run.stderr.includes(`${c.retry}.upload.pagefeather-new`), run.stderr);
});

test('#4350 a folder with no hard link, and a long retry file name, keep the direct write', () => {
  for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR']) {
    const c = attempt();
    const run = c.run([], undefined, { PF_LINK_ERROR: `${code} retry.json.claim` });
    assert.equal(run.status, 0, `${code}: ${run.stdout}`);
    assert.deepEqual(left(c), DONE);
  }
  const long = attempt();
  long.retry = join(long.dir, 'r'.repeat(240));
  const two = long.run();
  assert.equal(two.status, 0, two.stdout);
  assert.deepEqual(left(long), DONE);
  assert.doesNotMatch(two.stderr, /by hand/);
});

test('#4350 another link error gives no direct write: EEXIST writes nothing, ENOENT and EIO refuse', () => {
  for (const [code, said] of [['EEXIST', /EEXIST/], ['ENOENT', /another run removed .*retry\.json\.claim\.pagefeather-new/], ['EIO', /EIO/]]) {
    const c = attempt();
    const run = c.run([], undefined, { PF_LINK_ERROR: `${code} retry.json.claim` });
    assert.notEqual(run.status, 0, `${code}: ${run.stdout}`);
    assert.match(run.stdout + run.stderr, said, code);
    assert.equal(existsSync(c.retry + '.claim'), false, `${code}: nothing is written`);
  }
});

test('#4350 a link does not write over a lock that is there', () => {
  const c = attempt();
  writeFileSync(c.retry + '.lock', '{"pid":1}', { mode: 0o600 });
  const refused = c.run();
  assert.equal(refused.status, 2, refused.stdout);
  assert.match(refused.envelope.error.message, /is locked/);
  assert.equal(readFileSync(c.retry + '.lock', 'utf8'), '{"pid":1}');
});

test('#4350 a folder that cannot be synced does not fail the add; another sync error refuses before the upload', () => {
  for (const [code, call] of [['EINVAL', 'sync'], ['ENOTSUP', 'sync'], ['EISDIR', 'open'], ['EPERM', 'open'], ['EACCES', 'open']]) {
    const c = attempt();
    const run = c.run([], undefined, { PF_SYNC_ERROR: `${code} ${call} retry.json.upload` });
    assert.equal(run.status, 0, `${code} ${call}: ${run.stdout}`);
  }
  const writeOnly = attempt(); // a real folder that can be written and not read
  chmodSync(writeOnly.dir, 0o300);
  try { const run = writeOnly.run(); assert.equal(run.status, 0, run.stdout); }
  finally { chmodSync(writeOnly.dir, 0o700); }
  assert.deepEqual(left(writeOnly), DONE);
  const stuck = attempt(), upload = stuck.retry + '.upload';
  const kept = stuck.run([], undefined, { PF_SYNC_ERROR: 'EIO sync retry.json.upload', PF_UNLINK_ERROR: 'retry.json.upload' });
  assert.equal(kept.status, 2, kept.stdout);
  assert.ok(kept.envelope.error.message.includes(`could not be synced (EIO), and the record could not be removed. Delete ${upload} before the next run.`), kept.envelope.error.message);
  unlinkSync(upload);
  const after = stuck.run();
  assert.equal(after.status, 0, after.stdout);
  const c = attempt();
  const run = c.run([], undefined, { PF_SYNC_ERROR: 'EIO sync retry.json.upload' });
  assert.equal(run.status, 2, run.stdout);
  assert.match(run.envelope.error.message, /could not be synced \(EIO\), so the record was removed/);
  assert.equal(existsSync(c.retry + '.upload'), false);
  assert.equal(c.cloud().log.some((line) => line.startsWith('PUT ') && line.endsWith('/workers/scripts/blog')), false, 'no upload');
  const again = c.run();
  assert.equal(again.status, 0, again.stdout);
  assert.deepEqual(left(c), DONE);
});

test('#4350 the message about files to remove by hand names the temporary files', () => {
  const c = attempt();
  const run = c.run([], undefined, { PF_UNLINK_ERROR: 'retry.json' });
  assert.equal(run.status, 0, run.stdout);
  assert.ok(run.stderr.includes(`${c.retry}.pagefeather-new`) && run.stderr.includes(`${c.retry}.claim.pagefeather-new`), run.stderr);
});

test('#4350 the folder of the upload record is synced before the upload request', () => {
  const c = attempt(), log = join(c.dir, 'order');
  assert.equal(c.run([], undefined, { PF_ORDER_LOG: log }).status, 0);
  const lines = readFileSync(log, 'utf8').split('\n');
  const linked = lines.indexOf('linked retry.json.upload');
  assert.ok(linked >= 0, `${lines}`);
  assert.ok(lines.slice(linked, lines.indexOf('script', linked)).includes('folder-synced'), `${lines}`);
});

// pagefeather#4459: the clean-up of a good add removes the retry file, the claim, then the upload record.
const REMOVED = ['retry.json', 'retry.json.claim', 'retry.json.upload'];
const FINISHED = ['reservation', 'bucket', 'kv', 'packs', 'script', 'route', 'install'];
const UNFINISHED = ['probe', ...FINISHED]; // no upload mark: the probe can be there too
const preview = (c) => {
  const r = spawnSync(process.execPath, [entry, 'worker', 'preview', 'add', '--kind', 'wp', 'blog', '--retry-file', c.retry,
    '--token-file', c.token, '--admin-file', c.admin, '--json'], { cwd: c.dir, env: { ...baseEnv, PF_FIXTURE_STATE: c.provider }, encoding: 'utf8', timeout: 30000 });
  assert.ifError(r.error);
  return r;
};
// Both runs of add and preview refuse, send nothing, write nothing, and name the marks that are there.
function refusesFinished(c, marks) {
  const made = marks.includes('retry.json.upload') ? FINISHED : UNFINISHED;
  const paths = marks.map((name) => join(c.dir, name));
  const requests = () => (existsSync(c.provider) ? c.cloud().log.length : 0); // no file: no request yet
  const sent = requests(), files = readdirSync(c.dir).sort();
  for (const extra of [[], ['--resume']]) {
    const run = c.run(extra);
    assert.equal(run.status, 2, `${extra}: ${run.stdout}`);
    const said = run.envelope.error.message;
    assert.ok(said.includes(`the retry file ${c.retry} is not there, and ${paths.join(' and ')} `), said);
    assert.ok(said.includes(`Check whether the site is there. If it is, remove ${paths.join(' and ')}. If there is no site, keep ${paths.join(' and ')} and follow "Cancel an empty reservation"`), said);
    assert.ok(said.endsWith('Nothing was changed.'), said);
    assert.deepEqual(run.envelope.made, made, said);
  }
  const seen = preview(c);
  assert.equal(seen.status, 2, seen.stdout);
  assert.ok((seen.stdout + seen.stderr).includes(`If it is, remove ${paths.join(' and ')}.`), seen.stdout + seen.stderr);
  assert.equal(requests(), sent, 'no request');
  assert.deepEqual(readdirSync(c.dir).sort(), files, 'no file is written or removed');
  return paths;
}
// The printed step: the site is checked and the marks are removed. An add after that changes nothing at the provider.
function afterTheStep(c, paths) {
  for (const path of paths) unlinkSync(path);
  const writes = () => c.cloud().log.filter((line) => !line.startsWith('GET '));
  const before = writes();
  const run = c.run();
  assert.equal(run.status, 2, run.stdout);
  assert.match(run.envelope.error.message, /admin\.json already exists/);
  assert.deepEqual(writes(), before);
}

test('#4459 killed after each removal of the clean-up: the next run sends nothing and names the marks', () => {
  for (const [index, name] of REMOVED.entries()) {
    const c = attempt(), marks = REMOVED.slice(index + 1);
    const cut = c.run([], undefined, { PF_FS_KILL: `removed ${name}` });
    assert.equal(cut.signal, 'SIGKILL', `${name}: ${cut.stdout}`);
    assert.deepEqual(c.files(), ['retry.json.lock', ...marks, 'site.token', 'admin.json'], name);
    const locked = c.run();
    assert.equal(locked.status, 2, locked.stdout);
    assert.match(locked.envelope.error.message, /is locked/);
    assert.equal(/No record file is beside the lock/.test(locked.envelope.error.message), marks.length === 0, locked.envelope.error.message);
    assert.deepEqual(locked.envelope.made, marks.includes('retry.json.upload') ? FINISHED : UNFINISHED, name);
    unlock(c);
    if (marks.length) afterTheStep(c, refusesFinished(c, marks));
    else afterTheStep(c, []); // no file shows the earlier run: the documented limit
  }
});

test('#4459 the claim alone, as an older release left it, and a mark that cannot be read: the same answer', () => {
  for (const [name, text] of [['retry.json.claim', '{"id":"' + 'a'.repeat(32) + '","nonce":"' + 'b'.repeat(20) + '"}\n'], ['retry.json.upload', 'not a record']]) {
    const c = attempt();
    assert.equal(c.run().status, 0);
    writeFileSync(join(c.dir, name), text, { mode: 0o600 });
    const before = readFileSync(join(c.dir, name), 'utf8');
    const paths = refusesFinished(c, [name]);
    assert.equal(readFileSync(join(c.dir, name), 'utf8'), before);
    afterTheStep(c, paths);
  }
});

test('#4459 a claim with no admin file and no token file: refused, and no retry file is written', () => {
  const c = attempt();
  writeFileSync(c.retry + '.claim', '{"id":"' + 'a'.repeat(32) + '","nonce":"' + 'b'.repeat(20) + '"}\n', { mode: 0o600 });
  const run = c.run();
  assert.equal(existsSync(c.retry), false, 'no retry file is written');
  assert.equal(run.status, 2, run.stdout);
  assert.deepEqual(run.envelope.made, UNFINISHED);
  refusesFinished(c, ['retry.json.claim']);
  assert.deepEqual([existsSync(c.retry), existsSync(c.admin), existsSync(c.token)], [false, false, false]);
});

// pagefeather#4460: the credential files are on disk before the upload record is.
const synced = (c) => `credential-synced admin.json\ncredential-synced site.token\nfolder-synced ${dirname(c.admin)}\nfolder-synced ${dirname(c.token)}\nlinked retry.json.upload\n`;
const uploaded = (c) => c.cloud().log.some((line) => line.startsWith('PUT ') && line.endsWith('/workers/scripts/blog'));
// A run that stopped before the upload, so that a later run takes over its files. empty: it left them empty.
function stopped(empty) {
  const c = attempt();
  c.run([], 'bucket');
  unlock(c);
  if (empty) for (const file of [c.admin, c.token]) writeFileSync(file, '', { mode: 0o600 });
  return c;
}

test('#4460 the admin file, the token file and their folders are synced before the upload record', () => {
  for (const [what, c] of [['new', attempt()], ['taken over', stopped(false)], ['empty, then filled', stopped(true)]]) {
    const log = join(c.dir, 'order');
    const run = c.run([], undefined, { PF_ORDER_LOG: log });
    assert.equal(run.status, 0, `${what}: ${run.stdout}`);
    const lines = readFileSync(log, 'utf8');
    assert.ok(lines.includes(synced(c)), `${what}: ${lines}`);
  }
});

test('#4460 the folder of each credential file is synced when they are two folders', () => {
  const c = attempt();
  for (const [key, folder, name] of [['admin', 'admins', 'admin.json'], ['token', 'tokens', 'site.token']]) {
    mkdirSync(join(c.dir, folder));
    c[key] = join(c.dir, folder, name);
  }
  const log = join(c.dir, 'order');
  const run = c.run([], undefined, { PF_ORDER_LOG: log });
  assert.equal(run.status, 0, run.stdout);
  const lines = readFileSync(log, 'utf8');
  assert.ok(lines.includes(synced(c)), lines);
});

for (const [which, error] of [['admin file', 'EIO fsync admin.json'], ['token file', 'EIO fsync site.token'], ['folder', 'EIO sync credentials']]) {
  test(`#4460 a failing sync of the ${which} stops the run before the upload, and the same command then works`, () => {
    for (const c of [attempt(), stopped(false)]) {
      const had = existsSync(c.admin);
      const run = c.run([], undefined, { PF_SYNC_ERROR: error });
      assert.equal(run.status, 2, run.stdout);
      const named = { 'admin file': c.admin, 'token file': c.token, folder: `the folder of ${c.admin}` }[which];
      assert.ok(run.envelope.error.message.includes(`${named} could not be synced to disk (EIO), so no upload was sent.`), run.envelope.error.message);
      assert.equal(existsSync(c.retry + '.upload'), false);
      assert.equal(uploaded(c), false, 'no upload');
      assert.deepEqual([existsSync(c.admin), existsSync(c.token)], [had, had], 'a file of this run goes, an earlier file stays');
      const again = c.run();
      assert.equal(again.status, 0, again.stdout);
      assert.deepEqual(left(c), DONE);
    }
  });
}

// pagefeather#4464: which name was there, and a lock that its holder took.
test('#4464 a temporary file that is there is named with its step', () => {
  for (const temp of ['retry.json.pagefeather-new', 'retry.json.claim.pagefeather-new', 'retry.json.lock.pagefeather-new']) {
    const c = attempt();
    const run = c.run([], undefined, { PF_RACE_CREATE: temp });
    assert.equal(run.status, 2, `${temp}: ${run.stdout}`);
    const said = run.envelope.error.message;
    assert.match(said, /the temporary file \S+pagefeather-new is already there, so \S+ was not written/, temp);
    assert.match(said, /Make sure that no other command uses this retry file, delete \S+pagefeather-new, then run again/, temp);
    assert.doesNotMatch(said, /is locked/);
  }
});

test('#4464 a record that is there at its final name is named, on the link and on each direct write', () => {
  const long = (c) => { c.retry = join(c.dir, 'r'.repeat(240)); return { PF_RACE_CREATE: `${'r'.repeat(240)}.claim` }; };
  for (const [what, hooks] of [
    ['link', () => ({ PF_RACE_LINK: 'retry.json.claim' })],
    ['no hard link', () => ({ PF_LINK_ERROR: 'EPERM retry.json.claim', PF_RACE_CREATE: 'retry.json.claim' })],
    ['long name', long],
  ]) {
    const c = attempt();
    const run = c.run([], undefined, hooks(c));
    assert.equal(run.status, 2, `${what}: ${run.stdout}`);
    assert.match(run.envelope.error.message, /the record \S+\.claim is already there \(EEXIST\), so it was not written over/, what);
    assert.equal(readFileSync(c.retry + '.claim', 'utf8'), 'another command\n', what);
  }
  for (const more of [{ PF_RACE_LINK: 'retry.json.lock' }, { PF_LINK_ERROR: 'EPERM retry.json.lock', PF_RACE_CREATE: 'retry.json.lock' }]) {
    const c = attempt();
    const run = c.run([], undefined, more);
    assert.match(run.envelope.error.message, /is locked/, JSON.stringify(more));
  }
});

test('#4464 the temporary lock that the holder removed: locked, or run again', () => {
  const held = attempt();
  writeFileSync(held.retry + '.lock', '{"pid":1}', { mode: 0o600 });
  const locked = held.run([], undefined, { PF_LINK_ERROR: 'ENOENT retry.json.lock' });
  assert.equal(locked.status, 2, locked.stdout);
  assert.match(locked.envelope.error.message, /is locked/);
  const c = attempt();
  const gone = c.run([], undefined, { PF_LINK_ERROR: 'ENOENT retry.json.lock' });
  assert.equal(gone.status, 2, gone.stdout);
  assert.match(gone.envelope.error.message, /another run used the lock \S+ while this run made it, and that lock is gone\. Run the same command again\./);
  assert.equal(c.run().status, 0);
});

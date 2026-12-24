// pagefeather#4326 (TM-MS1224 W10): the packed `site add` is killed at each write step, then finished with the documented
// commands. The provider is tests/package/add-provider.cjs, preloaded, with its state in a file. No network, no account.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
// The mutation run gives a changed copy of the package.
const source = process.env.PKG_ROOT ?? root;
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

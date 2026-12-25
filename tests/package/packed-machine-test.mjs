// Independent checks of the installed archive. No provider credentials or network.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// tests/package/mutations-test.mjs points PACK_ROOT at its changed copy.
const root = process.env.PACK_ROOT || fileURLToPath(new URL('../../', import.meta.url));
let scratch, entry, grammar, stateApi, shell, env, networkLog, archive, packed;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'pf-packed-machine-'));
  const home = join(scratch, 'home');
  const tools = join(scratch, 'tools');
  const install = join(scratch, 'install');
  mkdirSync(home);
  mkdirSync(tools);
  mkdirSync(install);
  symlinkSync(process.execPath, join(tools, 'node'));
  const preload = join(scratch, 'offline.cjs');
  networkLog = join(scratch, 'network.log');
  writeFileSync(preload, `
const deny = () => {
  require('node:fs').appendFileSync(process.env.PF_NETWORK_LOG, 'attempt\\n');
  throw new Error('Network is disabled in the packed contract test');
};
require('node:net').Socket.prototype.connect = deny;
globalThis.fetch = deny;
`);
  const npmEnv = { HOME: home, PATH: process.env.PATH, npm_config_cache: join(scratch, 'cache'),
    npm_config_offline: 'true', npm_config_userconfig: join(home, '.npmrc') };
  packed = JSON.parse(execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--json',
    '--pack-destination', scratch], { cwd: root, env: npmEnv, encoding: 'utf8' }))[0];
  archive = join(scratch, packed.filename);
  execFileSync('npm', ['install', '--prefix', install, '--offline', '--ignore-scripts', '--no-audit',
    '--no-fund', join(scratch, packed.filename)], { cwd: scratch, env: npmEnv, stdio: 'pipe' });
  const pkg = join(install, 'node_modules/pagefeather');
  entry = join(pkg, 'bin/pagefeather.mjs');
  assert.ok(existsSync(entry), 'packed entry is missing');
  grammar = await import(pathToFileURL(join(pkg, 'deploy/provision/grammar.mjs')).href);
  shell = await import(pathToFileURL(join(pkg, 'bin/shell.mjs')).href);
  stateApi = await import(pathToFileURL(join(pkg, 'deploy/provision/site-state.mjs')).href);
  env = { HOME: home, PATH: tools, CI: 'true', TMPDIR: scratch,
    NODE_OPTIONS: '--require=' + preload, PF_NETWORK_LOG: networkLog };
});

after(() => {
  try {
    if (networkLog) assert.equal(existsSync(networkLog), false, 'a command attempted network access');
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
});

function run(args, extraEnv = {}, cwd = scratch) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], {
    cwd, env: { ...env, ...extraEnv }, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, args.join(' '));
  let envelope;
  try { envelope = JSON.parse(result.stdout); } catch {
    assert.fail(args.join(' ') + ': stdout is not one JSON object: ' + result.stdout.slice(0, 200));
  }
  assert.equal(result.stdout.trim().split('\n').length, 1, args.join(' '));
  // pagefeather#4326: a real `site add` on cloudflare also carries `made`.
  const edge = args.includes('--edge') ? args[args.indexOf('--edge') + 1] : 'cloudflare';
  const made = envelope.command === 'site add' && edge === 'cloudflare' && !args.includes('--preflight') ? ['made'] : [];
  assert.deepEqual(Object.keys(envelope).sort(), ['schema', 'ok', 'code', 'command', 'site', 'result', 'error', ...made].sort());
  if (made.length) assert.deepEqual(envelope.made, []);
  assert.equal(envelope.schema, 1);
  assert.ok([0, 1, 2, 3].includes(envelope.code));
  assert.equal(result.status, envelope.code, args.join(' '));
  assert.equal(envelope.ok, envelope.code === 0);
  assert.ok(envelope.command === null || typeof envelope.command === 'string');
  assert.ok(envelope.site === null || typeof envelope.site === 'string');
  assert.equal(typeof envelope.result, 'object');
  if (envelope.code === 0) assert.equal(envelope.error, null);
  else {
    assert.equal(typeof envelope.error?.kind, 'string');
    assert.ok(envelope.error.kind.length > 0);
    assert.ok(typeof envelope.error.message === 'string' && envelope.error.message.length > 0);
  }
  return { ...result, envelope };
}

test('packed worker preview add honors --site-token-out and refuses existing files', () => {
  const path = join(scratch, 'chosen.token');
  const args = ['worker', 'preview', 'add', 'my-blog', '--site-token-out', path];
  const fresh = run(args);
  assert.equal(fresh.status, 2);
  assert.match(fresh.envelope.error.message, /no Cloudflare credential/);
  assert.equal(existsSync(path), false);

  const alias = run(['worker', 'preview', 'add', 'my-blog', '--token-file', path]);
  assert.match(alias.stderr, /--token-file is now --site-token-out/);
  assert.match(run([...args, '--token-file', path]).envelope.error.message, /give the new site token file once/);
  for (const verb of ['update', 'remove']) {
    const unsupported = run(['worker', 'preview', verb, 'my-blog', '--site-token-out', path]);
    assert.equal(unsupported.status, 2);
    assert.match(unsupported.stderr, /argument is not understood/);
  }

  writeFileSync(path, 'unchanged', { mode: 0o600 });
  const fixture = { CLOUDFLARE_API_TOKEN: 'tok_' + 'Q7x'.repeat(14), CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) };
  for (const command of [args, ['worker', ...args.slice(2)]]) {
    const existing = run(command, fixture);
    assert.equal(existing.status, 2);
    assert.match(existing.envelope.error.message, /--site-token-out .*already exists/);
    assert.equal(readFileSync(path, 'utf8'), 'unchanged');
  }
});

test('packed command families return one machine envelope without a TTY', () => {
  const cases = [
    ...grammar.SITE_VERBS.filter(v => v !== 'jobs' && v !== 'list')
      .map(v => ['site', v, 'fixture-site-723', '--edge', 'cloudflare', '--state', join(scratch, 'state')]),
    ['site', 'list', '--edge', 'cloudflare', '--state', join(scratch, 'state')],
    ...grammar.JOB_VERBS.map(v => ['site', 'jobs', v, 'fixture-site-723', '--edge', 'cloudflare']),
    ...Object.entries(grammar.DB_VERBS).flatMap(([verb, providers]) => providers.map(p => ['db', verb, p])),
    ['edge', 'setup'], ['edge', 'teardown'], ['auth', 'cloudflare', 'status'],
    ['auth', 'cloudflare', 'login'], ['preflight'], ['not-a-command'],
  ];
  assert.ok(cases.length > 20);
  for (const args of cases) {
    const { envelope } = run(args);
    assert.ok(envelope.code === 1 || envelope.code === 2, args.join(' ') + ' must stop without credentials');
  }
  const unknown = run(['not-a-command']).envelope;
  assert.equal(unknown.command, null);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.error.kind, 'refused');
  const login = run(['auth', 'cloudflare', 'login']).envelope;
  assert.equal(login.code, 2);
  assert.match(login.error.message, /interactive terminal/);
});

test('packed exit and confirmation controls', () => {
  const listed = run(['site', 'list', '--edge', 'bunny']).envelope;
  assert.equal(listed.code, 0);
  const failed = run(['db', 'create', 'planetscale', '--name', 'fixture']).envelope;
  assert.equal(failed.code, 1);
  assert.equal(failed.error.kind, 'provider');
  const refused = run(['site', 'remove', 'fixture-site-723', '--edge', 'cloudflare', '--delete-data'],
    { CLOUDFLARE_API_TOKEN: 'fixture-only-not-a-real-credential' }).envelope;
  assert.equal(refused.code, 2);
  assert.match(refused.error.message, /--confirm/);
});

test('packed held lock and synthetic secret refusal', () => {
  const state = join(scratch, 'locked-state');
  mkdirSync(join(state, 'sites'), { recursive: true, mode: 0o700 });
  writeFileSync(join(state, 'sites/fixture-site-723.lock'), process.pid + '\n\nfixture', { mode: 0o600 });
  const locked = run(['site', 'update', 'fixture-site-723', '--edge', 'cloudflare', '--state', state]).envelope;
  assert.equal(locked.code, 2);
  assert.equal(locked.error.kind, 'locked');
  const sentinel = 'fixture-only-not-a-real-credential';
  const result = run(['not-a-command', sentinel], { CLOUDFLARE_API_TOKEN: sentinel });
  assert.equal(result.envelope.code, 2);
  assert.equal(result.envelope.error.kind, 'refused');
  assert.ok(!(result.stdout + result.stderr).includes(sentinel));
});

test('help and version remain text by the #3304 contract', () => {
  for (const args of [['--help'], ['site', '--help'], ['--version']]) {
    const r = spawnSync(process.execPath, [entry, ...args, '--json'], {
      cwd: scratch, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
    });
    assert.ifError(r.error);
    assert.equal(r.status, 0);
    assert.ok(r.stdout.trim().length > 0);
    assert.throws(() => JSON.parse(r.stdout));
  }
});
test('packed worker preview keeps the refusal before long usage in JSON', () => {
  for (const verb of ['update', 'remove']) {
    const r = run(['worker', 'preview', verb, 'my-blog', '--site-token-out', 'chosen.token']);
    assert.equal(r.status, 2);
    assert.equal(r.envelope.error.kind, 'refused');
    assert.ok(r.stderr.length > 2000);
    assert.match(r.stderr, /\nusage: pagefeather worker/);
    assert.match(r.envelope.error.message, /argument is not understood/);
    assert.equal(r.envelope.error.message, r.stderr.split('\n')[0]);
  }
});

test('packed worker JSON keeps short reasons and bounds scrubbed diagnostics', async () => {
  const secret = 'fixture-only-sensitive-value-723';
  // pagefeather#4683: text with no error line and no usage text is bounded at 8000 characters, every other case at 2000.
  async function message(lines, bound = 2000) {
    const output = [], errors = [];
    const worker = { about: 'fixture', run: async (_args, _env, io) => {
      for (const line of lines) io.err(line);
      return 2;
    } };
    const code = await shell.run(['worker', 'preview', '--json'], { ...env, CLOUDFLARE_API_TOKEN: secret }, {
      out: line => output.push(line), err: line => errors.push(line), subcommands: { worker },
    });
    assert.equal(code, 2);
    assert.equal(output.length, 1);
    assert.ok(![...output, ...errors].join('').includes(secret));
    const reason = JSON.parse(output[0]).error.message;
    assert.ok(reason.length > 0 && reason.length <= bound);
    return reason;
  }
  const long = 'x'.repeat(2500);
  assert.equal(await message(['short reason']), 'short reason');
  const brief = 'error: missing site\nusage: pagefeather site add <name>';
  assert.equal(await message([brief]), brief);
  const diagnostic = await message([long, 'refused: missing site', 'usage: pagefeather ' + long]);
  assert.equal(diagnostic.length, 2000);
  assert.ok(diagnostic.endsWith('\nrefused: missing site'));
  assert.equal(await message(['error: invalid ' + secret, 'usage: pagefeather ' + long]), 'error: invalid [hidden]');
  assert.equal(await message([long, 'error: invalid option', 'usage: pagefeather ' + long]), 'error: invalid option');
  assert.match(await message(['usage: pagefeather ' + long, 'error: final failure']), /error: final failure$/);
  assert.equal(await message([long], 8000), long);
  // The secret sits where the line is cut: it is hidden before the cut, so no part of it can be left.
  const cut = await message(['a'.repeat(7890) + secret + 'b'.repeat(3000)], 8000);
  assert.ok(cut.startsWith('a'.repeat(7890) + '[hidden]'));
  assert.match(cut, /\n\[the line is cut here: \d+ characters left out\]$/);
  assert.ok(!cut.includes('fixture-'));
  assert.match(await message(['usage: pagefeather ' + long]), /^usage: pagefeather/);
  assert.match(await message([]), /wrote no reason/);
});

test('packed shell preserves a partial provider outcome with an offline adapter', async () => {
  const output = [];
  const errors = [];
  const worker = { about: 'offline fixture', run: async () => {
    throw Object.assign(new Error('fixture stopped after one step'), { exitCode: 3 });
  } };
  const code = await shell.run(['worker', 'update', 'fixture', '--json'], env, {
    out: (line) => output.push(line), err: (line) => errors.push(line), subcommands: { worker },
  });
  assert.equal(code, 3);
  assert.equal(output.length, 1);
  const envelope = JSON.parse(output[0]);
  assert.equal(envelope.code, 3);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.kind, 'partial');
  assert.ok(errors.length > 0);
});
test('run-directory edges retain the project record under the ruled design', () => {
  const project = join(scratch, '.pagefeather');
  const separate = join(scratch, 'separate-run-dir');
  stateApi.writeRecord(project, { schema: 1, site: 'local-fixture', edge: 'bunny',
    runDir: separate, db: { engine: 'sqlite' }, credentials: {} });
  try {
    const listed = run(['site', 'list', '--edge', 'bunny', '--state', separate]);
    assert.equal(listed.envelope.code, 0);
    assert.match(listed.stdout, /local-fixture/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('packed shell scrubs synthetic secrets from JSON and stderr', async () => {
  const sentinel = 'fixture-only-sensitive-value-723';
  const output = [];
  const errors = [];
  const worker = { about: 'offline fixture', run: async (_args, _env, io) => {
    io.out('report ' + sentinel);
    io.err('diagnostic ' + sentinel);
    throw new Error('failure ' + sentinel);
  } };
  const code = await shell.run(['worker', 'update', 'fixture', '--json'],
    { ...env, CLOUDFLARE_API_TOKEN: sentinel }, {
      out: (line) => output.push(line), err: (line) => errors.push(line), subcommands: { worker },
    });
  assert.equal(code, 1);
  assert.equal(output.length, 1);
  const envelope = JSON.parse(output[0]);
  assert.equal(envelope.error.kind, 'provider');
  assert.ok(errors.length > 0);
  assert.ok(!(output.join('\n') + errors.join('\n')).includes(sentinel));
  assert.match(output[0], /\[hidden\]/);
  assert.match(errors.join('\n'), /\[hidden\]/);
});

test('packed credential file accepts private input and refuses unsafe input', async () => {
  const { readTokenFile } = await import(pathToFileURL(join(scratch, 'install/node_modules/pagefeather/deploy/provision/site-command.mjs')).href);
  const token = join(scratch, 'fixture-token');
  const sentinel = 'fixture-only-sensitive-value-723';
  writeFileSync(token, sentinel + '\n', { mode: 0o600 });
  assert.equal(readTokenFile(token), sentinel);
  const { chmodSync } = await import('node:fs');
  chmodSync(token, 0o644);
  const refused = run(['site', 'list', '--edge', 'cloudflare', '--cloudflare-token-file', token]);
  assert.equal(refused.envelope.code, 2);
  assert.equal(refused.envelope.error.kind, 'auth');
  assert.ok(!(refused.stdout + refused.stderr).includes(sentinel));
  assert.throws(() => readTokenFile(token), { kind: 'auth' });
});

test('every published site capability has a noninteractive packed outcome', async () => {
  const pkg = join(scratch, 'install/node_modules/pagefeather');
  const capabilities = await import(pathToFileURL(join(pkg, 'deploy/provision/capabilities.mjs')).href);
  const rows = capabilities.capabilityRows();
  assert.equal(rows.length, capabilities.CAPABILITY_EDGES.length * capabilities.CAPABILITY_DBS.length * capabilities.CAPABILITY_VERBS.length);
  assert.ok(rows.some(row => row.status === 'no'));
  assert.ok(rows.some(row => row.status === 'supported'));
  const runDir = join(scratch, 'matrix-run');
  const explicitState = join(scratch, 'matrix-state');
  const project = join(scratch, '.pagefeather');
  mkdirSync(runDir);
  for (const [index, row] of rows.entries()) {
    const { edge, db, verb, status } = row;
    const label = [edge, db, verb, status].join('/');
    assert.ok(['supported', 'preview', 'research', 'no'].includes(status), label);
    const name = 'fixture-' + index;
    const runDirectoryEdge = stateApi.RUN_DIR_EDGES.includes(edge);
    const state = runDirectoryEdge ? runDir : explicitState;
    if (!['add', 'list'].includes(verb)) {
      stateApi.writeRecord(runDirectoryEdge ? project : explicitState, {
        schema: 1, site: name, edge, db: { engine: db }, credentials: {},
        ...(runDirectoryEdge ? { runDir } : {}),
      });
    }
    const args = ['site', verb];
    if (verb === 'jobs') args.push('check', name);
    else if (verb === 'hostname') args.push(name, 'status');
    else if (verb !== 'list') args.push(name);
    args.push('--edge', edge, '--state', state);
    if (verb === 'add' && db === 'mysql') args.push('--db', 'mysql', '--attach', 'a'.repeat(32));
    const { envelope } = run(args);
    assert.equal(envelope.command, 'site ' + verb + (verb === 'jobs' ? ' check' : ''), label);
    assert.equal(envelope.site, verb === 'list' ? null : name, label);
    if (status === 'no') {
      assert.equal(envelope.code, 2, label);
      assert.equal(envelope.error?.kind, 'unsupported', label);
    } else {
      assert.notEqual(envelope.error?.kind, 'unsupported', label);
    }
  }
});

test('an explicit state miss cannot use a Cloudflare record from the project', () => {
  const project = join(scratch, '.pagefeather');
  stateApi.writeRecord(project, { schema: 1, site: 'other-tenant', edge: 'cloudflare-wfp',
    db: { engine: 'sqlite' }, credentials: {} });
  try {
    const result = run(['site', 'hostname', 'other-tenant', 'status', '--state', join(scratch, 'other-state')]);
    assert.equal(result.envelope.code, 2);
    assert.equal(result.envelope.error.kind, 'unsupported');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('both hostname argument orders lock and report the actual site', () => {
  const state = join(scratch, 'hostname-state');
  mkdirSync(join(state, 'sites'), { recursive: true, mode: 0o700 });
  writeFileSync(join(state, 'sites/fixture-site.lock'), process.pid + '\n\nfixture', { mode: 0o600 });
  for (const words of [['fixture-site', 'status'], ['status', 'fixture-site']]) {
    const { envelope } = run(['site', 'hostname', ...words, '--edge', 'cloudflare-wfp', '--state', state]);
    assert.equal(envelope.site, 'fixture-site', words.join(' '));
    assert.equal(envelope.code, 2, words.join(' '));
    assert.equal(envelope.error.kind, 'locked', words.join(' '));
  }
});

test('installed discovery agrees with the packed capability table and fails closed', async () => {
  const pkg = join(scratch, 'install/node_modules/pagefeather');
  const capabilities = await import(pathToFileURL(join(pkg, 'deploy/provision/capabilities.mjs')).href);
  const result = spawnSync(process.execPath, [join(pkg, 'bin/command-metadata.mjs'), '--json'], {
    cwd: scratch, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.metadataVersion, 2);
  assert.equal(new Set(doc.commands.map(command => command.id)).size, doc.commands.length);
  for (const row of capabilities.capabilityRows()) {
    const command = doc.commands.find(c => c.id === 'site ' + row.verb);
    assert.ok(command, row.verb);
    const variants = command.capability.variants.filter(v => v.edge === row.edge && v.db === row.db);
    assert.equal(variants.length, 1, [row.edge, row.db, row.verb].join('/'));
    const variant = variants[0];
    assert.equal(variant.status, row.status);
    assert.equal(variant.reason, row.reason);
    if (variant.exposure === 'remote') {
      assert.equal(row.status, 'supported');
      assert.equal(row.edge, 'cloudflare');
      assert.equal(row.verb, 'status');
      assert.equal(variant.inputSchema, 'declared');
    }
    if (row.status === 'no') assert.equal(variant.exposure, 'local');
  }
  assert.equal(doc.commands.find(c => c.id === 'auth').exposure, 'local');
  const invalid = spawnSync(process.execPath, [join(pkg, 'bin/command-metadata.mjs'), '--unknown'], {
    cwd: scratch, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
  });
  assert.ifError(invalid.error);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
});

test('packed Azure help, missing CLI, profile refusal and terminal requirement', () => {
  const help = execFileSync(process.execPath, [entry, 'auth', 'azure', '--help'], { env, cwd: scratch, encoding: 'utf8' });
  assert.match(help, /auth azure <login\|status>/);
  assert.match(help, /az logout/);
  assert.match(help, /status --live/);
  assert.equal(run(['auth', 'azure', 'status', '--live']).envelope.code, 2);
  const missing = run(['auth', 'azure', 'status']).envelope;
  assert.equal(missing.code, 2);
  assert.match(missing.error.message, /Install.*Azure CLI/);
  const interactive = run(['auth', 'azure', 'login']).envelope;
  assert.equal(interactive.code, 2);
  assert.match(interactive.error.message, /interactive terminal/);
});

test('packed Azure login and cached status use only fixed arguments and validated metadata', () => {
  const home = join(scratch, 'azure-home');
  mkdirSync(home);
  const calls = join(home, 'calls');
  const mode = join(home, 'mode');
  const tty = join(home, 'tty.cjs');
  writeFileSync(tty, "for (const s of [process.stdin, process.stderr]) Object.defineProperty(s, 'isTTY', {value:true});");
  const subscriptionId = '11111111-1111-4111-8111-111111111111';
  const tenantId = '22222222-2222-4222-8222-222222222222';
  const sentinel = 'fixture-private-value';
  // Only the fixture az and node exist on PATH. No browser, network or provider cache.
  symlinkSync(process.execPath, join(home, 'node'));
  writeFileSync(join(home, 'az'), `#!/usr/bin/env node
const fs = require('node:fs');
const mode = fs.readFileSync(__dirname + '/mode', 'utf8');
const args = process.argv.slice(2);
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n');
if (fs.realpathSync(process.env.HOME) !== __dirname || process.env.CLOUDFLARE_API_TOKEN || process.env.AZURE_CLIENT_SECRET ||
    process.env.NODE_OPTIONS || process.env.AZURE_CORE_LOGIN_EXPERIENCE_V2 !== 'off') process.exit(8);
console.error('${sentinel}');
if (mode === 'fail') { console.log('${sentinel}'); process.exit(7); }
if (args[0] === 'login') { console.log('${sentinel}'); process.exit(0); }
if (args[1] === 'get-access-token') {
  const future = Math.floor(Date.now() / 1000) + 1200;
  const results = { ok: future, expired: 1234567890, empty: '', bad: '${sentinel}',
    full: JSON.stringify({accessToken:'${sentinel}', expires_on:future}), multiple: future + '\\n' + future,
    oversized: '9'.repeat(9000), millis: Date.now() };
  console.log(results[mode]);
  process.exit(0);
}
const account = {subscriptionId:'${subscriptionId}', tenantId:'${tenantId}', extra:'${sentinel}'};
if (mode === 'bad') account.tenantId = '${sentinel}';
console.log(JSON.stringify(mode === 'empty' ? [] : mode === 'multiple' ? [account, account] : [account]));
`, { mode: 0o700 });
  const fixture = { HOME: home, PATH: home, CI: 'false', NODE_OPTIONS: env.NODE_OPTIONS + ' --require=' + tty,
    CLOUDFLARE_API_TOKEN: sentinel, AZURE_CLIENT_SECRET: sentinel };
  const invoke = (words, scenario = 'ok') => {
    writeFileSync(mode, scenario);
    const result = run(['auth', 'azure', ...words], fixture);
    assert.ok(!(result.stdout + result.stderr).includes(sentinel));
    return result.envelope;
  };
  assert.equal(invoke(['--profile', 'private-name']).command, 'auth azure');
  assert.equal(invoke(['private-name']).command, 'auth azure');
  for (const verb of ['login', 'status']) {
    for (const args of [['--profile', 'dev'], ['--profile=dev'], ['--tenant', 'other'], ['extra'], [sentinel]]) {
      const bad = invoke([verb, ...args]);
      assert.equal(bad.code, 2);
      if (args[0].startsWith('--profile')) assert.match(bad.error.message, /--profile/);
      if (args[0] === sentinel) assert.equal(bad.command, null);
    }
  }
  for (const args of [['login', '--live'], ['status', '--live', '--live'], ['status', '--live', '--query', 'accessToken'],
    ['status', '--live', '--profile', 'example'], ['status', '--live=true']]) assert.equal(invoke(args).code, 2);
  assert.equal(existsSync(calls), false);
  const status = ['account', 'list', '--query', '[?isDefault].{subscriptionId:id,tenantId:tenantId}', '--output', 'json', '--only-show-errors'];
  const login = ['login', '--output', 'none', '--only-show-errors'];
  const history = () => readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const verb of ['status', 'login']) {
    const result = invoke([verb]);
    assert.equal(result.command, 'auth azure ' + verb);
    assert.equal(result.code, 0);
    assert.deepEqual(result.result.report, { provider: 'azure', source: 'cache', subscriptionId, tenantId });
  }
  assert.deepEqual(history(), [status, login, status]);
  const empty = invoke(['status'], 'empty');
  assert.equal(empty.code, 2);
  assert.match(empty.error.message, /pagefeather auth azure login/);
  for (const scenario of ['bad', 'multiple', 'fail']) assert.equal(invoke(['status'], scenario).code, 1);
  assert.equal(invoke(['login'], 'fail').code, 1);
  assert.deepEqual(history(), [status, login, status, status, status, status, status, login]);
  const live = ['account', 'get-access-token', '--query', 'expires_on', '--output', 'tsv', '--only-show-errors'];
  const checked = invoke(['status', '--live']);
  assert.equal(checked.code, 0);
  assert.deepEqual(Object.keys(checked.result.report), ['expires_on']);
  assert.ok(checked.result.report.expires_on > Date.now() / 1000);
  for (const mode of ['expired', 'empty', 'bad', 'full', 'multiple', 'oversized', 'millis', 'fail']) {
    const failed = invoke(['status', '--live'], mode);
    assert.notEqual(failed.code, 0);
    assert.equal(failed.ok, false);
  }
  assert.deepEqual(history().slice(8), Array(9).fill(live));
});

test('packed Azure onboarding refuses an empty or malformed HYPERDRIVE_ID before creation or upgrade', () => {
  const id = 'fedcba9876543210fedcba9876543210';
  for (const entrypoint of [['db', 'create'], ['onboard']]) {
    const args = [...entrypoint, 'azure', '--name', 'wp-x', '--host', 'myserver.mysql.database.azure.com',
      '--placement', 'azure:eastus'];
    for (const options of [['--dry-run'], [], ['--dry-run', '--tls-upgrade'], ['--tls-upgrade']]) {
      const refused = run([...args, ...options], { HYPERDRIVE_ID: '' }).envelope;
      assert.equal(refused.code, 2);
      assert.match(refused.error.message, /HYPERDRIVE_ID is set but empty/);
      assert.equal(refused.result.report, undefined);
    }
    for (const value of [' ', '\t', '\n', id + '\n', 'invalid-fixture-id']) {
      const refused = run([...args, '--dry-run'], { HYPERDRIVE_ID: value }).envelope;
      assert.equal(refused.code, 2);
      assert.match(refused.error.message, /HYPERDRIVE_ID must be 32 lowercase hexadecimal characters/);
      assert.equal(refused.result.report, undefined);
    }
    const create = run([...args, '--dry-run']).envelope;
    assert.equal(create.code, 0);
    assert.equal(create.result.report.database, 'wpx');
    const reuse = run([...args, '--dry-run'], { HYPERDRIVE_ID: id }).envelope;
    assert.equal(reuse.code, 0);
    assert.equal(reuse.result.report.reuse_hyperdrive_id, id);
    assert.equal(reuse.result.report.database, undefined);
  }
});

// pagefeather#3829: the database routes of `site add`. These names are written here and not read from the package, so a
// changed resolver is seen.
const ROUTE_EDGES = ['azion', 'bunny', 'cloudflare', 'cloudflare-wfp', 'fastedge', 'wasmer'];
const PROVIDERS = ['planetscale', 'wasmer', 'no-such-provider'];
const ALLOWED_ROUTES = [
  'bunny --attach',
  'cloudflare --attach',
  'cloudflare --create planetscale',
  'cloudflare-wfp --attach',
  'fastedge --attach',
  'wasmer --attach',
  'wasmer --create wasmer',
];
const REF = 'a'.repeat(32);
const routeFlags = (mode, provider) => (mode === 'attach' ? ['--attach', REF] : ['--create', provider]);

// One `site add` in folders of its own. left lists what is there afterwards, apart from the three folders it began with.
function addInBox(edge, flags) {
  const box = mkdtempSync(join(scratch, 'route-'));
  for (const name of ['cwd', 'home', 'tmp']) mkdirSync(join(box, name));
  const { envelope } = run(['site', 'add', 'fixture-route', '--edge', edge, ...flags, '--state', join(box, 'state')],
    { HOME: join(box, 'home'), TMPDIR: join(box, 'tmp') }, join(box, 'cwd'));
  const left = readdirSync(box, { recursive: true }).filter(path => !['cwd', 'home', 'tmp'].includes(path));
  rmSync(box, { recursive: true, force: true });
  return { envelope, left };
}

function refusedWithNothingWritten(edge, flags, kind, reason) {
  const label = [edge, ...flags].join(' ');
  const { envelope, left } = addInBox(edge, flags);
  assert.equal(envelope.code, 2, label);
  assert.equal(envelope.error?.kind, kind, label + ': ' + envelope.error?.message);
  assert.match(envelope.error.message, reason, label);
  assert.deepEqual(left, [], label + ' left files behind');
}

test('packed database route decisions are the pinned allowed routes and no other', async () => {
  const capabilities = await import(pathToFileURL(join(scratch,
    'install/node_modules/pagefeather/deploy/provision/capabilities.mjs')).href);
  assert.deepEqual([...capabilities.CAPABILITY_EDGES].sort(), ROUTE_EDGES);
  for (const edge of ROUTE_EDGES) {
    for (const choice of capabilities.databaseChoicesFor(edge)) {
      for (const provider of choice.create) assert.ok(PROVIDERS.includes(provider), edge + ' offers ' + provider);
    }
  }
  const allowed = [];
  let decisions = 0;
  for (const edge of ROUTE_EDGES) {
    for (const db of ['sqlite', 'mysql']) {
      for (const [mode, provider] of [['attach'], ...PROVIDERS.map(p => ['create', p])]) {
        const decision = capabilities.databaseRouteFor(edge, db, mode, provider);
        decisions += 1;
        if (!decision.allowed) assert.ok(decision.reason, [edge, db, mode, provider].join(' '));
        else allowed.push([db === 'mysql' ? '' : db + ' ', edge, ' --' + mode, provider ? ' ' + provider : ''].join(''));
      }
    }
  }
  assert.equal(decisions, 48);
  assert.deepEqual(allowed.sort(), ALLOWED_ROUTES);
});

test('packed database route commands follow the pinned routes, and a refused route writes nothing', () => {
  for (const edge of ROUTE_EDGES) {
    for (const [mode, provider] of [['attach'], ...PROVIDERS.map(p => ['create', p])]) {
      const flags = ['--db', 'mysql', ...routeFlags(mode, provider)];
      const route = [edge, ' --' + mode, provider ? ' ' + provider : ''].join('');
      if (!ALLOWED_ROUTES.includes(route)) {
        // A provider that the edge does not have is a refused --create too.
        refusedWithNothingWritten(edge, flags, 'unsupported', /does not support/);
        continue;
      }
      // With no credential an allowed route stops later. It must not stop as a route that is not there.
      const { envelope } = addInBox(edge, flags);
      assert.notEqual(envelope.code, 0, route);
      assert.ok(!['unsupported', 'usage'].includes(envelope.error.kind), route + ': ' + envelope.error.message);
    }
  }
});

test('packed database route words: both flags, neither flag and SQLite with a flag write nothing', () => {
  const both = ['--attach', REF, '--create', 'planetscale'];
  for (const edge of ROUTE_EDGES) {
    refusedWithNothingWritten(edge, ['--db', 'mysql', ...both], 'usage', /exactly one of --attach/);
    refusedWithNothingWritten(edge, ['--db', 'mysql'], 'usage', /exactly one of --attach/);
    for (const flags of [['--attach', REF], ['--create', 'planetscale'], ['--create', 'no-such-provider']]) {
      refusedWithNothingWritten(edge, ['--db', 'sqlite', ...flags], 'usage', /belong to --db mysql/);
      refusedWithNothingWritten(edge, flags, 'usage', /belong to --db mysql/); // sqlite is the default
    }
  }
});

test('packed archive SHA-256 is printed with its version and commit', () => {
  const bytes = readFileSync(archive);
  // npm states the integrity of what it packed: the file that is hashed here is that file.
  assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), packed.integrity);
  let commit = 'unknown';
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    commit = git('rev-parse', 'HEAD') + (git('status', '--porcelain', '--untracked-files=no') ? ' with local changes' : '');
  } catch { /* a copy with no git folder */ }
  console.log(`packed archive ${packed.filename} version ${packed.version} commit ${commit} sha256 ${createHash('sha256').update(bytes).digest('hex')}`);
});

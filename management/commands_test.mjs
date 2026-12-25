// The command table (#3232). The names start with the MUST of TM-MS1223 that they test.
import assert from 'node:assert/strict';
import process from 'node:process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS, PREFLIGHT_COMMAND, ADD_COMMAND, STATUS_COMMAND, checkArgv, commandService, liveCommands } from './commands.mjs';
import { execute, spawnCount } from './execution.mjs';
import { SITE_NAME_RE } from '../deploy/provision/shared.mjs';
import { fixturePackage, metadata, nodePath } from './fixtures/command-fixture.mjs';
import { localCommands, localStatusService } from './hosts/local.mjs';
import { exactFolder } from './tenant-profile.mjs';

const node = await nodePath();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const account = letter => letter.repeat(32);

// Tenants a, b, c and d, each with its own account, token name and state folder.
async function setup(body, { document, profiles, sites, workFolder, ...more } = {}) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-commands-' }));
  // The work folder is apart from the package, which here is `dir`.
  const apart = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-commands-work-' }));
  try {
    await fixturePackage(dir, document);
    const all = [];
    for (const [tenant, letter] of [['a', '1'], ['b', '2'], ['c', '3'], ['d', '4']]) {
      const stateDir = join(dir, 'state-' + tenant);
      await Deno.mkdir(stateDir, { mode: 0o700 });
      all.push({ tenant, accountId: account(letter), tokenEnv: 'TOKEN_' + tenant.toUpperCase(), stateDir });
    }
    const chosen = profiles ? await profiles(all, dir) : all;
    const work = workFolder ? await workFolder(all, dir, apart) : apart;
    const logged = [];
    let time = 1000000;
    const service = await commandService({
      packageRoot: dir, version: '0.6.0', node, workDir: work, preflight: true, profiles: chosen,
      sites: sites ? sites(all) : all.flatMap(({ tenant, ...profile }) => ['s', 's2'].map(id => ({ tenant, id, name: 'blog', edge: 'cloudflare', ...profile }))),
      environment: { TOKEN_A: 'token-a', TOKEN_B: 'token-b', TOKEN_C: 'token-c', TOKEN_D: 'token-d',
        HOME: '/nowhere', NODE_OPTIONS: '--trace-warnings', CF_RETRY_TRIES: '9', WFP_KV_ID: 'x' },
      now: () => time, log: line => logged.push(line), ...more,
    });
    const starts = () => { try { return readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
    const preflight = (tenant = 'a', name = 'blog', options) => service.run(PREFLIGHT_COMMAND, tenant, { name }, options);
    const until = async condition => {
      for (const end = Date.now() + 5000; Date.now() < end; await sleep(10)) if (condition()) return;
      assert.fail('timed out');
    };
    await body({ dir, work, service, preflight, starts, until, logged, profiles: all,
      hold: () => Deno.writeTextFile(join(dir, 'hold'), ''), release: () => Deno.remove(join(dir, 'hold')),
      reply: value => Deno.writeTextFile(join(dir, 'reply.json'), JSON.stringify(value)),
      advance: ms => { time += ms; } });
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(apart, { recursive: true });
  }
}
// An allowed request starts one process. Each refusal test uses it as its control.
async function oneStart(f, tenant = 'a') {
  const before = spawnCount();
  assert.equal((await f.preflight(tenant)).result.state, 'ready');
  assert.equal(spawnCount() - before, 1);
}
async function noStart(call, expected) {
  const before = spawnCount();
  assert.deepEqual(await call(), expected);
  assert.equal(spawnCount() - before, 0);
}

Deno.test('P1 an id that is not in the table starts no process', () => setup(async f => {
  assert.deepEqual(Object.keys(COMMANDS), [STATUS_COMMAND, PREFLIGHT_COMMAND, ADD_COMMAND]);
  for (const id of ['site add', 'site remove', 'site list', '__proto__', 'constructor', 'toString', '']) {
    await noStart(() => f.service.run(id, 'a', { name: 'blog' }), { kind: 'unknown_command' });
  }
  await oneStart(f);
}));

Deno.test('P1 the table cannot be changed', () => {
  for (const row of Object.values(COMMANDS)) {
    assert.ok(Object.isFrozen(row) && Object.isFrozen(row.argv) && Object.isFrozen(row.environment) && Object.isFrozen(row.values));
    assert.throws(() => { row.timeout = 3600000; }, TypeError);
    assert.throws(() => { row.maxBytes = 1 << 24; }, TypeError);
  }
  assert.throws(() => { COMMANDS['site remove'] = {}; }, TypeError);
});

Deno.test('P1 only the command table imports the executor', () => {
  const root = fileURLToPath(new URL('./', import.meta.url));
  const importers = readdirSync(root, { recursive: true })
    .filter(file => file.endsWith('.mjs') && !file.endsWith('_test.mjs') && !/^(fixtures|bundle)\//.test(file))
    .filter(file => /['"][^'"\n]*\/execution\.mjs['"]/.test(readFileSync(join(root, file), 'utf8')));
  assert.deepEqual(importers, ['commands.mjs']);
});

Deno.test('P2 preflight is unavailable when the metadata says that add is local only', () => setup(async f => {
  assert.equal(f.service.available(PREFLIGHT_COMMAND, 'a'), false);
  await noStart(() => f.preflight(), { kind: 'unavailable' });
  assert.deepEqual(f.logged, ['pagefeather management: preflight_cli_unavailable']);
  const before = spawnCount();
  assert.equal((await f.service.run(STATUS_COMMAND, 'a', { site: 's' })).outcome, 'completed');
  assert.equal(spawnCount() - before, 1);
}, { document: metadata({}) }));

Deno.test('P2 the class of the preflight makes no write live', () => {
  assert.deepEqual([...liveCommands(metadata())], [STATUS_COMMAND, PREFLIGHT_COMMAND]);
  assert.deepEqual([...liveCommands(metadata({ preflightExposure: 'remote' }))], [STATUS_COMMAND]);
  assert.deepEqual([...liveCommands(metadata({ exposure: 'remote' }))], [STATUS_COMMAND]);
  assert.ok(Object.values(COMMANDS).every(row => row === COMMANDS[ADD_COMMAND] || row.argv[1] !== 'add' || row.argv.includes('--preflight')));
});

Deno.test('P3 the argument list of a preflight is the one shape', () => setup(async f => {
  await oneStart(f);
  assert.equal(f.starts()[0].replace(/^\d+ /, ''),
    'site add blog --edge cloudflare --state ' + f.profiles[0].stateDir + ' --preflight --json');
}));

const badNames = ['--', '--preflight=0', '--help', '-h', '--profile', '-x', 'a b', 'blog\n', 'a'.repeat(64), '', 'Blog', 'blog-'];
Deno.test('P3 a name that is not a site name starts no process', () => setup(async f => {
  for (const name of badNames) await noStart(() => f.preflight('a', name), { kind: 'invalid_input' });
  await oneStart(f);
}));

Deno.test('P3 the name pattern is the pattern of the CLI', () => {
  assert.equal(COMMANDS[PREFLIGHT_COMMAND].values.name.source, SITE_NAME_RE.source);
});

Deno.test('P3 the second check refuses a changed argument list', () => {
  const good = ['site', 'add', 'blog', '--edge', 'cloudflare', '--state', '/srv/state', '--preflight', '--json'];
  assert.equal(checkArgv(PREFLIGHT_COMMAND, good), true);
  const changed = (index, word) => good.map((old, at) => at === index ? word : old);
  for (const name of badNames) assert.equal(checkArgv(PREFLIGHT_COMMAND, changed(2, name)), false, name);
  for (const word of ['--preflight', '--profile=x', '--attach', '--confirm', 'state', '-/srv']) {
    assert.equal(checkArgv(PREFLIGHT_COMMAND, changed(6, word)), false, word);
    assert.equal(checkArgv(PREFLIGHT_COMMAND, [...good, word]), false, word);
  }
  assert.equal(checkArgv(PREFLIGHT_COMMAND, good.filter(word => word !== '--preflight')), false);
  assert.equal(checkArgv(PREFLIGHT_COMMAND, changed(7, '--preflight=0')), false);
  assert.equal(checkArgv('site add', good), false);
});

// The start check refuses a control character, so this entry changes its value after it:
// the third read is the copy that the service keeps.
const changing = () => {
  let reads = 0;
  const sites = all => [{ tenant: 'a', id: 's', name: 'blog', edge: 'cloudflare', tokenEnv: all[0].tokenEnv,
    accountId: all[0].accountId, get stateDir() { return ++reads > 2 ? all[0].stateDir + '\nx' : all[0].stateDir; } }];
  return { sites, preflight: false };
};
Deno.test('P3 the second check also reads a value of the server', () => setup(async f => {
  await noStart(() => f.service.run(STATUS_COMMAND, 'a', { site: 's' }), { kind: 'unknown' });
}, changing()));

Deno.test('P4 an input with one more key is refused', () => setup(async f => {
  for (const extra of ['state', 'env', 'args', 'edge', 'timeout', 'attach']) {
    await noStart(() => f.service.run(PREFLIGHT_COMMAND, 'a', { name: 'blog', [extra]: 'x' }), { kind: 'invalid_input' });
  }
  await noStart(() => f.service.run(PREFLIGHT_COMMAND, 'a', { name: ['blog'] }), { kind: 'invalid_input' });
  await noStart(() => f.service.run(PREFLIGHT_COMMAND, 'a', {}), { kind: 'invalid_input' });
  await oneStart(f);
}));

Deno.test('P5 the child gets the two provider names only, in an empty folder', () => setup(async f => {
  for (const call of [() => f.preflight(), () => f.service.run(STATUS_COMMAND, 'a', { site: 's' })]) {
    await call();
    const seen = JSON.parse(readFileSync(join(f.dir, 'env'), 'utf8'));
    // macOS adds one name of its own to each new process.
    assert.deepEqual(seen.names.filter(name => name !== '__CF_USER_TEXT_ENCODING'), ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN']);
    assert.equal(seen.cwd, f.work);
  }
}));

Deno.test('P5 the executor takes no third environment name', async () => {
  const entry = fileURLToPath(new URL('./execution-fixture.mjs', import.meta.url));
  const two = { CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a' };
  for (const extra of ['HOME', 'PATH', 'NODE_OPTIONS', 'WFP_KV_ID', 'CF_RETRY_TRIES']) {
    const before = spawnCount();
    assert.deepEqual(await execute({ node, entry, args: ['0'], cwd: Deno.cwd(), env: { ...two, [extra]: 'x' } }),
      { kind: 'invalid_configuration' });
    assert.equal(spawnCount() - before, 0);
  }
});

Deno.test('P6 a provider id from a caller starts no process', () => setup(async f => {
  await noStart(() => f.preflight('a', 'f'.repeat(32)), { kind: 'invalid_input' });
  await noStart(() => f.service.run(PREFLIGHT_COMMAND, 'a', { attach: 'f'.repeat(32) }), { kind: 'invalid_input' });
  await oneStart(f);
}));

const report = { state: 'read-checks-passed', scope: 'worker', operation: 'add', writes: 'unverified',
  checks: [{ check: 'workers.dev subdomain', state: 'verified' }] };
const envelope = (changes = {}, reportChanges = {}) => ({ schema: 1, command: 'site add', site: 'blog', code: 0, ok: true,
  error: null, result: { output: [], report: { ...report, ...reportChanges } }, ...changes });
const unknown = { kind: 'preflight', result: { site: 'blog', state: 'unknown', checks: [] } };
const refused = { error: { kind: 'refused' }, ok: false, code: 2 };

Deno.test('P7 the result is ready only when the report says that nothing was written', () => setup(async f => {
  for (const writes of ['changed', 'writes', undefined, '']) {
    await f.reply(envelope({}, { writes }));
    assert.deepEqual(await f.preflight(), unknown);
  }
  await f.reply(envelope({}, { writes: 'none' }));
  assert.equal((await f.preflight()).result.state, 'ready');
}));

Deno.test('P8 an envelope for another site, command or state is unknown', () => setup(async f => {
  const bad = [envelope({ site: 'other' }), envelope({ command: 'site status' }), envelope({}, { scope: 'wfp' }),
    envelope({}, { operation: 'remove' }), envelope({ ...refused }), envelope({}, { state: 'permission-denied' }),
    envelope({}, { state: 'present' }), envelope({ result: { output: [] } })];
  for (const value of bad) {
    await f.reply(value);
    assert.deepEqual(await f.preflight(), unknown);
  }
  await f.reply(envelope(refused, { state: 'permission-denied', checks: [{ check: 'workers.dev subdomain', state: 'permission-denied' }] }));
  assert.deepEqual((await f.preflight()).result, { site: 'blog', state: 'permission-denied',
    checks: [{ id: 'workers-subdomain', state: 'permission-denied' }] });
}));

Deno.test('P9 the limits of a preflight are the written numbers', () => {
  const row = COMMANDS[PREFLIGHT_COMMAND];
  // 4 processes of at most 30 seconds, each with at most 64 KiB on each of its two outputs.
  assert.deepEqual([4, 4 * row.timeout / 1000, 4 * 2 * row.maxBytes], [4, 120, 524288]);
  assert.deepEqual([row.timeout, row.maxBytes, COMMANDS[STATUS_COMMAND].timeout], [30000, 65536, 10000]);
});

Deno.test('P9 one pool of 2 for a tenant and 4 for the host, with no queue', () => setup(async f => {
  await f.hold();
  const before = spawnCount();
  const held = [f.preflight('a', 'one'), f.preflight('a', 'two')];
  await f.until(() => f.starts().length === 2);
  assert.deepEqual(await f.preflight('a', 'three'), { kind: 'busy' });
  assert.deepEqual(await f.service.run(STATUS_COMMAND, 'a', { site: 's' }), { kind: 'busy' });
  assert.equal(spawnCount() - before, 2);
  held.push(f.service.run(STATUS_COMMAND, 'b', { site: 's' }), f.preflight('c'));
  await f.until(() => f.starts().length === 4);
  assert.deepEqual(await f.preflight('d'), { kind: 'busy' });
  assert.deepEqual(await f.service.run(STATUS_COMMAND, 'd', { site: 's' }), { kind: 'busy' });
  assert.equal(spawnCount() - before, 4);
  await f.release();
  await Promise.all(held);
  await oneStart(f);
}));

Deno.test('P9 a caller that leaves stops the child and then frees the slot', () => setup(async f => {
  await f.hold();
  const leaving = new AbortController();
  const first = f.preflight('a', 'one', { signal: leaving.signal }), second = f.preflight('a', 'two');
  await f.until(() => f.starts().length === 2);
  const pid = Number(f.starts().find(line => line.includes(' one ')).split(' ')[0]);
  leaving.abort();
  assert.equal((await first).result.state, 'unknown');
  await f.until(() => { try { Deno.kill(pid, 'SIGCONT'); return false; } catch { return true; } });
  await f.release();
  await second;
  await oneStart(f);
}));

Deno.test('P10 the eleventh preflight of a tenant in one window starts no process', () => setup(async f => {
  const before = spawnCount();
  for (let i = 0; i < 10; i++) assert.equal((await f.preflight()).result.state, 'ready');
  assert.deepEqual(await f.preflight(), { kind: 'limited' });
  assert.equal(spawnCount() - before, 10);
  f.advance(59999);
  await noStart(() => f.preflight(), { kind: 'limited' });
  // The status read has no rate.
  assert.equal((await f.service.run(STATUS_COMMAND, 'a', { site: 's' })).outcome, 'completed');
  f.advance(1);
  await oneStart(f);
}));

Deno.test('#4259 two preflights at one time do not pass the limit', () => setup(async f => {
  for (let i = 0; i < 9; i++) await oneStart(f);
  const before = spawnCount();
  const both = await Promise.all([f.preflight(), f.preflight()]);
  assert.deepEqual(both.map(reply => reply.kind).sort(), ['limited', 'preflight']);
  assert.equal(spawnCount() - before, 1);
}));

Deno.test('#4259 a refused state folder counts against the limit', () => {
  let folder;
  return setup(async f => {
    await Deno.chmod(folder, 0o755);
    for (let i = 0; i < 10; i++) await noStart(() => f.preflight(), { kind: 'unavailable' });
    assert.equal(f.logged.length, 10);
    // A read of this folder writes a line, so the same count of lines shows that there is no read.
    await noStart(() => f.preflight(), { kind: 'limited' });
    assert.equal(f.logged.length, 10);
  }, { profiles: all => { folder = all[0].stateDir; return all; } });
});

Deno.test('#4260 two reads of a folder that cannot be read are not equal', async () => {
  const missing = '/pagefeather-no-such-folder';
  assert.notEqual(await exactFolder(missing), await exactFolder(missing));
});

Deno.test('P10 the thirty-first preflight of the host in one window starts no process', () => setup(async f => {
  for (const tenant of ['a', 'b', 'c']) {
    for (let i = 0; i < 10; i++) assert.equal((await f.preflight(tenant)).result.state, 'ready');
  }
  await noStart(() => f.preflight('d'), { kind: 'limited' });
  f.advance(60000);
  await oneStart(f, 'd');
}));

Deno.test('P11 the hosted entry files reach neither the table nor the executor', () => {
  const reach = (file, seen = new Set()) => {
    if (seen.has(file.href)) return seen;
    seen.add(file.href);
    for (const [, next] of readFileSync(file, 'utf8').matchAll(/\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) reach(new URL(next, file), seen);
    return seen;
  };
  for (const host of ['cloudflare.mjs', 'bunny.mjs', 'bunny-main.mjs']) {
    const files = [...reach(new URL('./hosts/' + host, import.meta.url))].map(href => href.split('/').pop());
    assert.ok(files.includes('edge.mjs'), host);
    for (const name of ['commands.mjs', 'execution.mjs', 'site-status.mjs']) assert.ok(!files.includes(name), host + ' ' + name);
  }
});

// One rule of the profiles each. The status read stays in each case.
const profileCases = {
  'the same state folder': (all) => [all[0], { ...all[1], stateDir: all[0].stateDir }],
  'a state folder inside another': async (all) => {
    const stateDir = join(all[0].stateDir, 'inner');
    await Deno.mkdir(stateDir, { mode: 0o700 });
    return [all[0], { ...all[1], stateDir }];
  },
  'the same account': (all) => [all[0], { ...all[1], accountId: all[0].accountId }],
  'the same token name': (all) => [all[0], { ...all[1], tokenEnv: all[0].tokenEnv }],
  'a link as the state folder': async (all, dir) => {
    await Deno.symlink(all[0].stateDir, join(dir, 'link'));
    return [{ ...all[0], stateDir: join(dir, 'link') }];
  },
  'a state folder open to the group': async (all) => {
    await Deno.chmod(all[0].stateDir, 0o750);
    return [all[0]];
  },
  'a state folder that is not absolute': (all) => [{ ...all[0], stateDir: 'state-a' }],
  'two profiles of one tenant': (all) => [all[0], { ...all[1], tenant: 'a' }],
};
for (const [label, change] of Object.entries(profileCases)) {
  Deno.test('P14 no preflight with ' + label, () => setup(async f => {
    assert.equal(f.service.available(PREFLIGHT_COMMAND, 'a'), false);
    await noStart(() => f.preflight(), { kind: 'unavailable' });
    assert.ok(f.logged.length && f.logged.every(line => /^pagefeather management: preflight_[a-z_]+$/.test(line)), f.logged.join());
    const before = spawnCount();
    assert.equal((await f.service.run(STATUS_COMMAND, 'b', { site: 's' })).outcome, 'completed');
    assert.equal(spawnCount() - before, 1);
  }, { profiles: change, sites: all => [{ tenant: 'b', id: 's', name: 'blog', edge: 'cloudflare', stateDir: all[1].stateDir,
    tokenEnv: all[1].tokenEnv, accountId: all[1].accountId }] }));
}

Deno.test('P14 a site entry that disagrees with its profile stops the preflight of that tenant', () => setup(async f => {
  await noStart(() => f.preflight(), { kind: 'unavailable' });
  assert.deepEqual(f.logged, ['pagefeather management: preflight_site_disagrees']);
  await oneStart(f, 'b');
}, { sites: all => [{ tenant: 'a', id: 's', name: 'blog', edge: 'cloudflare', stateDir: all[0].stateDir,
  tokenEnv: all[0].tokenEnv, accountId: 'e'.repeat(32) }] }));

// The values that a config file can hold and that are not true, and no value at all.
for (const preflight of [undefined, null, false, 'true', 'false', 1]) {
  Deno.test('P14 preflight is off unless the host turns it on: ' + JSON.stringify(preflight), () => setup(async f => {
    await noStart(() => f.preflight(), { kind: 'unavailable' });
  }, { preflight }));
}

Deno.test('P16 no text of the CLI is in the result or in the log', () => setup(async f => {
  const canary = 'canary-7f3a';
  const secret = ['token-a', btoa('token-a')];
  const fields = [canary, ...secret];
  await Deno.writeTextFile(join(f.dir, 'noise'), fields.join(' '));
  const full = { ...report, account: fields, credential: canary, target: { hostname: canary, subdomain: canary },
    checks: [{ check: 'workers.dev subdomain', state: 'verified', httpStatus: canary, detail: fields }] };
  await f.reply({ ...envelope(), result: { output: fields, report: full }, extra: fields });
  const good = await f.preflight();
  assert.deepEqual(good.result, { site: 'blog', state: 'ready', checks: [{ id: 'workers-subdomain', state: 'verified' }] });
  const replies = [good];
  for (const value of [envelope({ ...refused, error: { kind: canary, message: fields.join(' ') } }),
    envelope({}, { checks: [{ check: canary, state: 'verified' }] }), envelope({}, { state: canary }),
    envelope({}, { checks: [{ check: 'workers.dev subdomain', state: canary }] })]) {
    await f.reply(value);
    const result = await f.preflight();
    assert.deepEqual(result, unknown);
    replies.push(result);
  }
  // A report that did not pass goes into the reply with its checks, so a check state is read there too.
  for (const state of ['missing-credential', 'malformed-credential', 'account-mismatch', 'account-unverified',
    'read-checks-failed', 'authentication-rejected', 'permission-denied']) {
    await f.reply(envelope(refused, { state, checks: [{ check: 'workers.dev subdomain', state: canary }] }));
    const result = await f.preflight();
    assert.deepEqual(result, unknown, state);
    replies.push(result);
    f.advance(60000); // Keep clear of the limit of starts.
  }
  const text = JSON.stringify([replies, f.logged]);
  for (const word of fields) assert.ok(!text.includes(word), word);
}));

Deno.test('P16 an output over the cap is unknown', () => setup(async f => {
  await f.reply(envelope({ extra: 'x'.repeat(70000) }));
  assert.deepEqual(await f.preflight(), unknown);
}));

Deno.test('P17 two preflights at one time are two processes, each with its own name', () => setup(async f => {
  await f.hold();
  const before = spawnCount();
  const both = [f.preflight('a', 'one'), f.preflight('a', 'two')];
  await f.until(() => f.starts().length === 2);
  await f.release();
  assert.deepEqual((await Promise.all(both)).map(item => item.result.site), ['one', 'two']);
  assert.equal(spawnCount() - before, 2);
}));

Deno.test('P14 a state folder with a control character is refused at the start', async () => {
  const bad = all => ({ ...all[0], stateDir: all[0].stateDir + '\nx' });
  await assert.rejects(setup(() => {}, { sites: all => [{ ...bad(all), id: 's', name: 'blog', edge: 'cloudflare' }] }),
    /Invalid site configuration/);
  await setup(async f => {
    assert.equal(f.service.available(PREFLIGHT_COMMAND, 'a'), false);
    assert.ok(f.logged.includes('pagefeather management: preflight_profile_invalid'));
  }, { sites: () => [], profiles: all => [bad(all), all[1]] });
});

// Tenant b has a status entry only, and its state folder cannot be resolved.
const unresolved = {
  'a link through a folder that cannot be read': async (all, dir) => {
    await Deno.mkdir(join(dir, 'locked'), { mode: 0o700 });
    await Deno.symlink(all[0].stateDir, join(dir, 'locked/link'));
    await Deno.chmod(join(dir, 'locked'), 0o000);
    return join(dir, 'locked/link');
  },
  'a link to a target that is not there': async (all, dir) => {
    await Deno.symlink(join(dir, 'gone'), join(dir, 'dangling'));
    return join(dir, 'dangling');
  },
  'a link loop': async (all, dir) => {
    await Deno.symlink(join(dir, 'loop'), join(dir, 'loop'));
    return join(dir, 'loop');
  },
  'a part that is a file': async (all, dir) => join(dir, 'package.json', 'state'),
};
for (const [label, make] of Object.entries(unresolved)) {
  Deno.test('P14 no preflight when a state folder is not known: ' + label, async () => {
    let path, dir;
    await setup(async f => {
      try {
        for (const tenant of ['a', 'c']) assert.equal(f.service.available(PREFLIGHT_COMMAND, tenant), false, tenant);
        assert.ok(f.logged.length && f.logged.every(line => line === 'pagefeather management: preflight_state_folder_unknown'), f.logged.join());
        const before = spawnCount();
        assert.equal((await f.service.run(STATUS_COMMAND, 'b', { site: 's' })).outcome, 'completed');
        assert.equal(spawnCount() - before, 1);
      } finally { if (label.includes('cannot be read')) await Deno.chmod(join(dir, 'locked'), 0o700); }
    }, {
      profiles: async (all, root) => { dir = root; path = await make(all, root); return [all[0], all[2]]; },
      sites: all => [{ tenant: 'b', id: 's', name: 'blog', edge: 'cloudflare', tokenEnv: all[1].tokenEnv,
        accountId: all[1].accountId, get stateDir() { return path; } }],
    });
  });
}

Deno.test('P14 a state folder that is only not there yet is known', () => setup(async f => {
  assert.equal(f.service.available(PREFLIGHT_COMMAND, 'a'), true);
}, { sites: all => [{ tenant: 'b', id: 's', name: 'blog', edge: 'cloudflare', stateDir: all[1].stateDir + '/later',
  tokenEnv: all[1].tokenEnv, accountId: all[1].accountId }] }));

// The documented local host runs with a list in --allow-read.
Deno.test('P14 a state folder outside the read list of Deno refuses the preflight', async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-read-list-' }));
  try {
    const own = join(dir, 'state-a'), link = join(dir, 'link-b'), script = join(dir, 'probe.mjs');
    await Deno.mkdir(join(own, 'inner'), { recursive: true, mode: 0o700 });
    await Deno.symlink(join(own, 'inner'), link);
    const profile = { tenant: 'a', accountId: account('1'), tokenEnv: 'TOKEN_A', stateDir: own };
    const site = { tenant: 'b', accountId: account('2'), tokenEnv: 'TOKEN_B', stateDir: link };
    await Deno.writeTextFile(script, `import { tenantProfiles } from ${JSON.stringify(new URL('./tenant-profile.mjs', import.meta.url).href)};
const logged = [];
const offered = await tenantProfiles([${JSON.stringify(profile)}], [${JSON.stringify(site)}], code => logged.push(code));
console.log(JSON.stringify([[...offered.keys()], logged]));
`);
    const probe = async read => {
      const out = await new Deno.Command(Deno.execPath(), { args: ['run', '--no-prompt', '--allow-read=' + read, script] }).output();
      assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
      return JSON.parse(new TextDecoder().decode(out.stdout));
    };
    assert.deepEqual(await probe(dir), [[], ['preflight_profile_shared']]);
    assert.deepEqual(await probe(own), [[], ['preflight_state_folder_unknown']]);
  } finally { await Deno.remove(dir, { recursive: true }); }
});

// #4249: tenant a is offered at the start. Then the disk changes.
const nested = async (all, dir) => {
  await Deno.mkdir(join(dir, 'held'), { mode: 0o700 });
  await Deno.mkdir(join(dir, 'held', 'state-a'), { mode: 0o700 });
  return [{ ...all[0], stateDir: join(dir, 'held', 'state-a') }];
};
const diskChanges = {
  'the folder is a link': async (state, dir) => {
    await Deno.rename(state, join(dir, 'moved'));
    await Deno.symlink(join(dir, 'moved'), state);
  },
  'the mode is open to the group': state => Deno.chmod(state, 0o750),
  'the parent is a link to another tree': async (state, dir) => {
    await Deno.mkdir(join(dir, 'other'), { mode: 0o700 });
    await Deno.mkdir(join(dir, 'other', 'state-a'), { mode: 0o700 });
    await Deno.rename(join(dir, 'held'), join(dir, 'kept'));
    await Deno.symlink(join(dir, 'other'), join(dir, 'held'));
  },
  'the parent has another case': async (state, dir) => {
    await Deno.rename(join(dir, 'held'), join(dir, 'Held'));
    // On a file system with case the old path is gone: a link gives it back.
    try { await Deno.symlink(join(dir, 'Held'), join(dir, 'held')); }
    catch (error) { if (!(error instanceof Deno.errors.AlreadyExists)) throw error; }
  },
  'a folder of another tenant is now a link to it': (state, dir) => Deno.symlink(state, join(dir, 'later')),
};
for (const [label, change] of Object.entries(diskChanges)) {
  Deno.test('#4249 the state folder is read again before a preflight: ' + label, () => {
    let folder;
    return setup(async f => {
      await oneStart(f);
      await change(folder, f.dir);
      await noStart(() => f.preflight(), { kind: 'unavailable' });
      assert.deepEqual(f.logged, ['pagefeather management: preflight_state_folder_changed']);
    }, {
      profiles: async (all, dir) => {
        const chosen = await nested(all, dir);
        folder = chosen[0].stateDir;
        return chosen;
      },
      sites: all => [{ ...all[1], id: 's', name: 'blog', edge: 'cloudflare',
        stateDir: all[1].stateDir.replace(/state-b$/, 'later') }],
    });
  });
}

const overlapping = {
  'equal to a state folder': all => all[0].stateDir,
  'inside a state folder': async all => {
    await Deno.mkdir(join(all[0].stateDir, 'work'), { mode: 0o700 });
    return join(all[0].stateDir, 'work');
  },
  'inside the package': async (all, dir) => {
    await Deno.mkdir(join(dir, 'work'), { mode: 0o700 });
    return join(dir, 'work');
  },
};
for (const [label, workFolder] of Object.entries(overlapping)) {
  Deno.test('#4243 a work folder ' + label + ' is refused at the start', async () => {
    await assert.rejects(setup(() => {}, { workFolder }), /apart from the package and each state folder/);
  });
}

Deno.test('#4243 a work folder around a state folder is refused at the start', async () => {
  let work;
  await assert.rejects(setup(() => {}, {
    workFolder: (all, dir, apart) => { work = apart; return apart; },
    sites: all => [{ ...all[0], id: 's', name: 'blog', edge: 'cloudflare', get stateDir() { return work + '/later'; } }],
  }), /apart from the package and each state folder/);
});

async function asAnotherUser(body) {
  const real = process.getuid;
  process.getuid = () => real() + 1;
  try { return await body(); } finally { process.getuid = real; }
}

Deno.test('#4243 a work folder of another user is refused at the start', async () => {
  await asAnotherUser(() => assert.rejects(setup(() => {}), /empty private folder of the service user/));
});

const changes = {
  'a file in it': work => Deno.writeTextFile(join(work, 'left'), 'x'),
  'a mode open to the group': work => Deno.chmod(work, 0o750),
  'another owner': null,
};
for (const [label, change] of Object.entries(changes)) {
  Deno.test('#4243 the work folder is read again before each start: ' + label, () => setup(async f => {
    await oneStart(f);
    const both = async () => {
      await noStart(() => f.preflight(), unknown);
      await noStart(() => f.service.run(STATUS_COMMAND, 'a', { site: 's' }), { kind: 'unavailable' });
    };
    if (change) { await change(f.work); await both(); } else await asAnotherUser(both);
    assert.deepEqual(f.logged, Array(2).fill('pagefeather management: work_folder_refused'));
  }));
}

Deno.test('#4244 the local host gives named keys only to the command table', () => setup(async f => {
  const { tenant, ...profile } = f.profiles[0];
  const file = { packageRoot: f.dir, version: '0.6.0', node,
    sites: [{ tenant, id: 's', name: 'blog', edge: 'cloudflare', ...profile }],
    preflight: true, profiles: f.profiles, workDir: f.work, now: 'x', log: 1, environment: {}, extra: true };
  const read = name => 'value of ' + name;
  const status = await localStatusService(file, read);
  const before = spawnCount();
  assert.equal((await status(tenant, 's')).outcome, 'completed');
  assert.equal(spawnCount() - before, 1);
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'env'), 'utf8')).cwd, f.work);
  // A preflight reads the clock. The clock of the file is not a function, so it must not arrive.
  const commands = await localCommands(file, read);
  assert.equal((await commands.run(PREFLIGHT_COMMAND, tenant, { name: 'blog' })).result.state, 'ready');
}));

// The operator writes the entry of a site that the API added from these words (#4539).
Deno.test('#4539 an entry with the keys that the README names starts the service', async () => {
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const step = readme.match(/1\. Add an entry to `sites`\.(.*?)2\. Give the caller/)[1];
  const keys = [...step.matchAll(/`(\w+)`/g)].map(found => found[1]).filter(word => word !== 'cloudflare');
  await setup(() => {}, { sites: ([{ tenant, ...profile }]) => {
    const values = { tenant, id: 'blog', name: 'blog', edge: 'cloudflare', ...profile };
    return [Object.fromEntries(keys.map(key => [key, values[key]]))];
  } });
});

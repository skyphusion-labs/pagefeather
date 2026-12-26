// The site add of the local management service (#4328): the executor side of the MUSTs
// of the threat model. The CLI is a fixture. No test calls a provider.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { issueToken } from './auth.mjs';
import { actions } from './actions.mjs';
import { ADD_COMMAND, COMMANDS, PREFLIGHT_COMMAND, checkAddArgv, commandService, liveCommands } from './commands.mjs';
import { execute, spawnCount } from './execution.mjs';
import { fixturePackage, metadata, nodePath } from './fixtures/command-fixture.mjs';
import { SITE_ADD_VAR, holdStore, localCommands, openSiteAdds, startLocal, stopService } from './hosts/local.mjs';
import { addResult } from './public-result.mjs';
import { migrateStore } from './schema.mjs';
import { addPaths } from './site-add-paths.mjs';
import { BUNDLE_FILES, MOST_RECHECKS, SITE_ADD_TIMEOUT, addOutcome, bundlePin, cliCache, configRevision, pause,
  siteAddService } from './site-add.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore, newClaimId } from './store.mjs';
import { privateRoot } from './tenant-profile.mjs';
import { schemaText } from './store-contract.mjs';
import { NOW } from './store-driver.mjs';
import { LIMITS } from '../deploy/provision/bundle-fetch.mjs';
import { metadataDocument } from '../deploy/provision/discovery.mjs';
import { INSTALL_HTTP_BUDGET_MS } from '../deploy/provision/ops.mjs';
import { MADE_STEPS, READBACK_BOUND_MS } from '../deploy/provision/standalone.mjs';

const node = await nodePath();
const sleep = ms => new Promise(done => setTimeout(done, ms));
const account = letter => letter.repeat(32);
const addMetadata = metadata({ preflightExposure: 'remote-preflight', addExposure: 'remote-add' });
const switches = { writes: 'test-change', siteAdd: 'site-add' };
const CANARY = 'canary-probe-nonce-4328';
const id = newClaimId;

const until = async condition => {
  for (const end = Date.now() + 10000; Date.now() < end; await sleep(10)) if (await condition()) return;
  assert.fail('timed out');
};
const envelope = (site, code, made, extra = {}) => ({ schema: 1, command: 'site add', site, code, ok: code === 0,
  error: code === 0 ? null : { kind: 'failed', message: 'probe ' + CANARY }, result: { output: [] }, made, ...extra });

// A store clock that a test can move. The store reads the time in SQL only.
function clock(driver) {
  const time = { offset: 0 };
  const moved = statement => ({ ...statement,
    sql: statement.sql.replaceAll(NOW.sql, '(' + NOW.sql + ' + ' + time.offset + ')') });
  return { time, driver: { ...driver, work: driver.work, atomic: list => driver.atomic(list.map(moved)),
    read: statement => driver.read(moved(statement)) } };
}

// A service with real SQLite, the real command table and a fixture CLI. Tenants a, b and
// c each have a requester, an approver, a preflight profile and a write profile.
async function setup(body, { document = addMetadata, add = switches, change, wrap, extra, build = commandService } = {}) {
  const temp = async prefix => Deno.realPath(await Deno.makeTempDir({ prefix }));
  const dir = await temp('pf-add-'), work = await temp('pf-add-work-'), data = await temp('pf-add-data-');
  const roots = await temp('pf-add-roots-');
  const databases = [];
  try {
    await fixturePackage(dir, document);
    const profiles = [], addProfiles = [], values = {};
    for (const [tenant, letter] of [['a', '1'], ['b', '2'], ['c', '3']]) {
      const upper = tenant.toUpperCase();
      const stateDir = join(data, 'state-' + tenant), writeRoot = join(roots, tenant);
      await Deno.mkdir(stateDir, { mode: 0o700 });
      await Deno.mkdir(writeRoot, { mode: 0o700 });
      const base = { tenant, accountId: account(letter), stateDir };
      profiles.push({ ...base, tokenEnv: 'READ_' + upper });
      addProfiles.push({ ...base, tokenEnv: 'WRITE_' + upper, writeRoot });
      values['READ_' + upper] = 'read-token-' + tenant;
      values['WRITE_' + upper] = 'write-token-' + tenant;
    }
    const parts = { dir, work, data, roots, profiles, addProfiles, values };
    await change?.(parts);
    const logged = [];
    const path = join(data, 'store.sqlite');
    const db = new DatabaseSync(path);
    databases.push(db);
    const options = { packageRoot: dir, version: '0.6.0', node, workDir: work, preflight: true, sites: [], profiles,
      environment: values, log: line => logged.push(line), add: add ? { database: path, ...add, profiles: addProfiles } : undefined, ...extra };
    const commands = await build(options);

    await migrateStore(sqliteDriver(db), schemaText);
    const { time, driver } = clock(sqliteDriver(db));
    const identity = { storeId: 'store-1', generation: 1, commands: ['site-add'] };
    const store = managementStore(driver, identity);
    const won = async promise => {
      const result = await promise;
      assert.equal(result.kind, 'won');
      return result;
    };
    await won(store.writers.initialize({ claimId: id(), actor: 'op' }));
    const people = {};
    for (const tenant of ['a', 'b', 'c']) {
      await won(store.tenants.add({ claimId: id(), actor: 'op', tenant }));
      people[tenant] = {};
      for (const [principal, action] of [['dev', actions.siteAdd], ['lead', actions.siteAddApprove]]) {
        const token = issueToken();
        people[tenant][principal] = token.digest;
        await won(store.principals.add({ claimId: id(), actor: 'op', tenant, principal }));
        await won(store.tokens.issue({ claimId: id(), actor: 'op', tenant, principal, digest: token.digest, ttl: 3600000 }));
        await won(store.grants.add({ claimId: id(), actor: 'op', tenant, principal, action, site: null }));
      }
    }
    const used = wrap ? wrap(store, parts) : store;
    const service = commands.siteAdd(used);
    const starts = () => { try { return readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
    const f = { ...parts, commands, store, db, path, identity, people, service, logged, time, starts, options,
      hold: () => Deno.writeTextFile(join(dir, 'hold'), ''),
      release: () => Deno.remove(join(dir, 'hold')).catch(() => {}),
      reply: value => Deno.writeTextFile(join(dir, 'reply.json'), JSON.stringify(value)),
      async submit(tenant = 'a', name = 'blog') {
        const sent = await service.submit(people[tenant].dev, tenant, name, 'key-' + name);
        assert.equal(sent.kind, 'submitted');
        return sent;
      },
      approve: (sent, tenant = 'a') => service.approve(people[tenant].lead, tenant, sent.operationId, sent.digest),
      look: (sent, tenant = 'a') => service.lookup(people[tenant].dev, tenant, sent.operationId),
      async ended(sent, tenant = 'a') {
        await until(async () => !['queued', 'running'].includes((await f.look(sent, tenant)).state));
        return f.look(sent, tenant);
      },
      // Submit, approve and wait for the end of one add whose CLI gives this reply.
      async run(code, made, name = 'blog', tenant = 'a') {
        await f.reply(envelope(name, code, made));
        const sent = await f.submit(tenant, name);
        assert.equal((await f.approve(sent, tenant)).kind, 'started');
        return { ...await f.ended(sent, tenant), sent };
      },
      rows: table => db.prepare('SELECT * FROM ' + table).all(),
    };
    try { await body(f); } finally {
      await f.release();
      await service?.stop();
    }
  } finally {
    for (const db of databases) db.close();
    for (const path of [dir, work, data, roots]) await Deno.remove(path, { recursive: true });
  }
}

// A run starts after the answer. With `service`, the check first waits for each run to end.
const noStart = async (body, service) => {
  const before = spawnCount();
  const result = await body();
  await service?.stop();
  assert.equal(spawnCount(), before, 'a process started');
  return result;
};
const nothingStored = f => assert.deepEqual([f.rows('operations'), f.rows('sites')], [[], []]);

Deno.test('#4328 an approved add starts the CLI one time with the words of the server, and completes', () =>
  setup(async f => {
    await f.reply(envelope('blog', 0, ['script', 'route', 'install']));
    const sent = await f.submit();
    const before = spawnCount();
    assert.deepEqual(await f.approve(sent), { kind: 'started', operationId: sent.operationId });
    const end = await f.ended(sent);
    assert.equal(spawnCount() - before, 1);
    assert.equal(end.state, 'completed');
    assert.deepEqual(end.steps, ['script', 'route', 'install']);
    const paths = addPaths(f.addProfiles[0].writeRoot, sent.operationId);
    assert.equal(f.starts().length, 1);
    // NEVER_SENT in tests/package/site-add-kill-test.mjs rests on these words and on the
    // environment below. A change of either needs a look there.
    assert.equal(f.starts()[0].split(' ').slice(1).join(' '), ['site', 'add', 'blog', '--edge', 'cloudflare', '--state',
      f.profiles[0].stateDir, '--db', 'sqlite', '--retry-file', paths.retry, '--token-file', paths.token, '--admin-file',
      paths.admin, '--json'].join(' '));
    // The child has the write value, and the two names only.
    assert.equal(readFileSync(join(f.dir, 'token'), 'utf8'), 'write-token-a');
    const env = JSON.parse(readFileSync(join(f.dir, 'env'), 'utf8'));
    assert.deepEqual(env.names.filter(name => !name.startsWith('__')), ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN']);
    assert.equal(env.cwd, f.work);
    // The service makes the folder and the start marker. The supervisor keeps the reply.
    assert.equal(statSync(paths.folder).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(paths.folder).sort(), ['envelope.json', 'started']);
    for (const file of [paths.started, paths.envelope]) assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(f.rows('sites')[0].state, 'active');
    // A preflight of the same tenant never has the write value.
    await f.commands.run(PREFLIGHT_COMMAND, 'a', { name: 'blog' });
    assert.equal(readFileSync(join(f.dir, 'token'), 'utf8'), 'read-token-a');
  }));

Deno.test('W9 the preflight class alone starts no add, and run() never does', () =>
  setup(async f => {
    assert.equal(f.service.available('a'), false);
    assert.deepEqual(await noStart(() => f.service.submit(f.people.a.dev, 'a', 'blog', 'k')), { kind: 'unavailable' });
    nothingStored(f);
    assert.deepEqual(await noStart(() => f.commands.run(ADD_COMMAND, 'a', { name: 'blog' })), { kind: 'unknown_command' });
    assert.ok(f.logged.includes('pagefeather management: add_cli_unavailable'), f.logged.join());
    // Status and preflight stay on.
    assert.equal((await f.commands.run(PREFLIGHT_COMMAND, 'a', { name: 'blog' })).kind, 'preflight');
  }, { document: metadata() }));

Deno.test('W9 the installed CLI gives the add class to site add only', async () => {
  const document = await metadataDocument();
  const classed = document.commands.filter(command =>
    command.capability?.variants?.some(variant => variant.addExposure !== undefined));
  assert.deepEqual(classed.map(command => command.id), ['site add']);
  assert.ok(liveCommands(document).has(ADD_COMMAND));
});

Deno.test('W11 a site name that is a flag or a word of the CLI is refused, and nothing starts', () =>
  setup(async f => {
    for (const name of ['--resume', '-h', '--', '--help', '--preflight', '--profile', 'a=b', '--state=/x', 'A',
      'a b', '../a', '']) {
      assert.deepEqual(await noStart(() => f.service.submit(f.people.a.dev, 'a', name, 'k')), { kind: 'invalid_input' }, name);
    }
    nothingStored(f);
  }));

Deno.test('W11 the second check refuses a changed row', () => {
  const words = { name: 'blog', stateDir: '/s', retryFile: '/w/retry.json', tokenFile: '/w/site.token',
    adminFile: '/w/admin.json' };
  const argv = COMMANDS[ADD_COMMAND].argv.map(part => typeof part === 'string' ? part : words[part.value]);
  assert.equal(checkAddArgv(argv, words), true);
  for (const extra of [['--resume'], ['--token-file', '/w/other'], ['--preflight'], ['--create', 'x'], ['--'],
    ['--db=mysql']]) {
    assert.equal(checkAddArgv([...argv, ...extra], words), false, extra.join(' '));
  }
  assert.equal(checkAddArgv(argv.map(word => word === '/w/site.token' ? '/w/other' : word), words), false);
});

const badRoots = {
  'open to the group': ({ addProfiles }) => chmodSync(addProfiles[0].writeRoot, 0o750),
  'a link': async ({ addProfiles, roots }) => {
    await Deno.symlink(addProfiles[0].writeRoot, join(roots, 'link'));
    addProfiles[0].writeRoot = join(roots, 'link');
  },
  'inside a state folder': async ({ addProfiles }) => {
    addProfiles[0].writeRoot = join(addProfiles[1].stateDir, 'root');
    await Deno.mkdir(addProfiles[0].writeRoot, { mode: 0o700 });
  },
  'around a state folder': ({ addProfiles, data }) => { addProfiles[0].writeRoot = data; },
  'inside the folder of the database': async ({ addProfiles, data }) => {
    addProfiles[0].writeRoot = join(data, 'beside');
    await Deno.mkdir(addProfiles[0].writeRoot, { mode: 0o700 });
  },
  'under a link': async ({ addProfiles, roots }) => {
    await Deno.symlink(roots, join(roots, 'link'));
    addProfiles[0].writeRoot = join(roots, 'link', 'a');
  },
  // A root inside the work folder also makes that folder not empty, so the start refuses it.
  'the work folder': ({ addProfiles, work }) => { addProfiles[0].writeRoot = work; },
  'inside the package': async ({ addProfiles, dir }) => {
    addProfiles[0].writeRoot = join(dir, 'root');
    await Deno.mkdir(addProfiles[0].writeRoot, { mode: 0o700 });
  },
};
for (const [label, change] of Object.entries(badRoots)) {
  Deno.test('W12 a write root that is ' + label + ' makes the add unavailable', async () => {
    await setup(async f => {
      assert.equal(f.service.available('a'), false, f.logged.join());
      assert.ok(f.logged.includes('pagefeather management: add_write_root_refused'), f.logged.join());
    }, { change });
  });
}

const badProfiles = {
  'add_token_shared: the name of a preflight token': ({ addProfiles }) => { addProfiles[0].tokenEnv = 'READ_B'; },
  // With no value, only the name shows that the write profile takes a preflight token.
  'add_token_shared: the name of a preflight token with no value': ({ addProfiles, values }) => {
    delete values.READ_B;
    addProfiles[0].tokenEnv = 'READ_B';
  },
  'add_token_shared: the value of a preflight token': ({ values }) => { values.WRITE_A = values.READ_A; },
  'add_token_shared: the value of another write token': ({ values }) => { values.WRITE_A = values.WRITE_B; },
  'add_token_missing: no value': ({ values }) => { delete values.WRITE_A; },
  'add_profile_disagrees: another account': ({ addProfiles }) => { addProfiles[0].accountId = account('9'); },
  'add_profile_disagrees: another state folder': ({ addProfiles }) => { addProfiles[0].stateDir = addProfiles[1].stateDir; },
  'add_write_root_shared: one root for two tenants': ({ addProfiles }) => { addProfiles[0].writeRoot = addProfiles[1].writeRoot; },
  'add_preflight_profile_missing: no preflight profile': ({ profiles }) => { profiles.shift(); },
  'add_profile_invalid: another field': ({ addProfiles }) => { addProfiles[0].token = 'x'; },
  'add_profile_invalid: two entries of one tenant': ({ addProfiles, values, roots }) => {
    mkdirSync(join(roots, 'a2'), { mode: 0o700 });
    values.WRITE_A2 = 'write-token-a2';
    addProfiles.push({ ...addProfiles[0], tokenEnv: 'WRITE_A2', writeRoot: join(roots, 'a2') });
  },
};
for (const [label, change] of Object.entries(badProfiles)) {
  Deno.test('W13 ' + label, () => setup(async f => {
    assert.equal(f.service.available('a'), false);
    assert.ok(f.logged.includes('pagefeather management: ' + label.split(':')[0]), f.logged.join());
    assert.ok(!f.logged.join().includes('token-'), 'a value in the log');
    assert.deepEqual(await noStart(() => f.service.submit(f.people.a.dev, 'a', 'blog', 'k')), { kind: 'unavailable' });
    nothingStored(f);
  }, { change }));
}

Deno.test('W18 one switch off gives no add service', async () => {
  for (const add of [undefined, { writes: 'test-change' }, { siteAdd: 'site-add' }, { writes: 'on', siteAdd: 'site-add' },
    { writes: 'test-change', siteAdd: 'on' }]) {
    await setup(f => {
      assert.equal(f.service, undefined, JSON.stringify(add));
    }, { add: add ?? null });
  }
});

Deno.test('W18 the local host reads the write values only with both switches', () =>
  setup(async f => {
    const file = { packageRoot: f.dir, version: '0.6.0', node, sites: [], preflight: false, profiles: f.profiles,
      addProfiles: f.addProfiles, workDir: f.work };
    for (const [set, expected] of [[undefined, []], [{ writes: 'test-change' }, []],
      [switches, ['READ_A', 'READ_B', 'READ_C', 'WRITE_A', 'WRITE_B', 'WRITE_C']]]) {
      const read = [];
      await localCommands(file, name => { read.push(name); return f.values[name]; }, set);
      assert.deepEqual(read, expected);
    }
    assert.equal(SITE_ADD_VAR, 'PF_MANAGEMENT_SITE_ADD');
  }));

Deno.test('W5 a pin that names no bundle of this version makes the add unavailable', () =>
  setup(async f => {
    const write = pin => Deno.writeTextFile(join(f.dir, 'deploy/provision/bundle-pin.json'), pin);
    for (const pin of [{ tag: 'PLACEHOLDER', sha256: 'PLACEHOLDER' }, { tag: 'v0.6.0', sha256: 'a'.repeat(64) },
      { tag: 'v0.5.0', sha256Wp: 'b'.repeat(64) }, { tag: 'v0.6.0', sha256Wp: 'PLACEHOLDER' }]) {
      await write(JSON.stringify(pin));
      assert.equal(await bundlePin(f.dir, '0.6.0'), null, JSON.stringify(pin));
      assert.deepEqual(await f.service.submit(f.people.a.dev, 'a', 'blog', 'k'), { kind: 'unavailable' });
    }
    await Deno.remove(join(f.dir, 'deploy/provision/bundle-pin.json'));
    assert.equal(await bundlePin(f.dir, '0.6.0'), null);
    nothingStored(f);
  }));

Deno.test('W5 each input changes the configuration revision', () => {
  const inputs = { version: '1', tag: 'v1', bundle: 'b', command: 'site add', argv: ['a'], writes: 'w', siteAdd: 's' };
  const profile = { accountId: 'i', tokenEnv: 'T', writeRoot: '/w', stateDir: '/s' };
  const first = configRevision(inputs, profile);
  assert.ok(first.length <= 256);
  for (const key of Object.keys(inputs)) {
    assert.notEqual(configRevision({ ...inputs, [key]: 'other' }, profile), first, key);
  }
  for (const key of Object.keys(profile)) {
    assert.notEqual(configRevision(inputs, { ...profile, [key]: 'other' }), first, key);
  }
});

// Change something after the approval is stored and before the claim.
const afterApproval = change => (store, parts) => ({ ...store, approvals: { ...store.approvals,
  issue: async input => {
    const result = await store.approvals.issue(input);
    await change(parts);
    return result;
  } } });

for (const [label, change] of Object.entries({
  'the bundle pin': ({ dir }) => Deno.writeTextFile(join(dir, 'deploy/provision/bundle-pin.json'),
    JSON.stringify({ tag: 'v0.6.0', sha256Wp: 'c'.repeat(64) })),
  'the CLI version': ({ dir }) => Deno.writeTextFile(join(dir, 'package.json'), JSON.stringify({ version: '0.6.1' })),
  'the write token': ({ values }) => { delete values.WRITE_A; },
  'the write root': ({ addProfiles }) => chmodSync(addProfiles[0].writeRoot, 0o750),
})) {
  Deno.test('W5 a change of ' + label + ' between approval and claim starts nothing', () => setup(async f => {
    const sent = await f.submit();
    const result = await noStart(() => f.approve(sent), f.service);
    assert.ok(['refused', 'unavailable'].includes(result.kind), result.kind);
    assert.equal(f.rows('operations')[0].state, 'queued');
  }, { wrap: afterApproval(change) }));
}

const claims = {
  refused: async () => ({ kind: 'refused' }),
  unavailable: async () => ({ kind: 'unavailable' }),
  'an unknown that stays unknown': async input => ({ kind: 'unknown', claimId: input.claimId }),
};
for (const [label, claim] of Object.entries(claims)) {
  Deno.test('W6 a claim that is ' + label + ' starts nothing', () => setup(async f => {
    const sent = await f.submit();
    await noStart(() => f.approve(sent), f.service);
    assert.deepEqual(readdirSync(f.addProfiles[0].writeRoot), []);
  }, { wrap: store => ({ ...store, operations: { ...store.operations, claim } }) }));
}

Deno.test('W6 a claim whose reply was lost starts the run when the store has it', () => setup(async f => {
  await f.reply(envelope('blog', 0, ['install']));
  const sent = await f.submit();
  assert.equal((await f.approve(sent)).kind, 'started');
  assert.equal((await f.ended(sent)).state, 'completed');
}, { wrap: store => ({ ...store, operations: { ...store.operations, claim: async input => {
  await store.operations.claim(input);
  return { kind: 'unknown', claimId: input.claimId };
} } }) }));

Deno.test('W6 a private folder that is already there starts nothing', () => setup(async f => {
  const sent = await f.submit();
  await Deno.mkdir(addPaths(f.addProfiles[0].writeRoot, sent.operationId).folder, { mode: 0o700 });
  const end = await noStart(async () => {
    assert.equal((await f.approve(sent)).kind, 'started');
    return f.ended(sent);
  }, f.service);
  assert.equal(end.state, 'unknown');
}));

Deno.test('SM-15 a path comes from a root and an operation ID only', () => {
  const good = '01234567-89ab-cdef-0123-456789abcdef';
  assert.equal(addPaths('/w', good).token, '/w/' + good + '/site.token');
  for (const [root, name] of [['/w', '..'], ['/w', good + '/x'], ['/w', good + '\n'], ['/w', good.toUpperCase()],
    ['w', good], ['/w', undefined]]) assert.equal(addPaths(root, name), null, String(name));
});

// W15: each cell of the outcome table.
const cells = [
  [0, ['install'], 'completed'], [0, [], 'unknown'], [3, ['bucket'], 'partial'], [3, [], 'unknown'],
  [2, [], 'refused'], [2, ['bucket'], 'partial'], [1, [], 'failed'], [1, ['bucket'], 'partial'],
];
for (const [code, made, state] of cells) {
  Deno.test('W15 exit ' + code + ' with ' + JSON.stringify(made) + ' is ' + state, () => setup(async f => {
    // The store refuses a state that contradicts its steps, so the run alone does not show this cell.
    assert.deepEqual(addOutcome({ kind: 'result', result: envelope('blog', code, made) }, 'blog'),
      { state, result: { steps: made } });
    const end = await f.run(code, made);
    assert.equal(end.state, state);
    assert.deepEqual(end.steps, made);
    assert.equal(f.rows('sites')[0].state, state === 'completed' ? 'active' : 'pending');
  }));
}

Deno.test('W15 an envelope that is not of this add, or has no made list, is unknown', () => {
  const of = result => addOutcome({ kind: 'result', result }, 'blog').state;
  assert.equal(of(envelope('blog', 0, ['install'])), 'completed');
  for (const [label, result] of Object.entries({
    'another command': envelope('blog', 0, ['install'], { command: 'site status' }),
    'another site': envelope('other', 0, ['install']),
    'no made list': envelope('blog', 1, undefined),
    'made that is no list': envelope('blog', 1, 'script'),
    'a word that is not a step': envelope('blog', 1, ['worker']),
    'the same step twice': envelope('blog', 1, ['kv', 'kv']),
  })) assert.equal(of(result), 'unknown', label);
  assert.deepEqual(addOutcome({ kind: 'unknown' }, 'blog'), { state: 'unknown', result: null });
  assert.equal(addOutcome({ kind: 'spawn_failed' }, 'blog').state, 'unknown');
});

Deno.test('#4328 the step list of the store is the list of the CLI', () => {
  assert.deepEqual(addResult('blog', 'unknown', { steps: [...MADE_STEPS].reverse() }).steps, [...MADE_STEPS]);
});

Deno.test('W16 no reply, row, audit row or log holds a text of the CLI', () => setup(async f => {
  await f.reply(envelope('blog', 1, ['probe'], { result: { output: [CANARY] } }));
  await Deno.writeTextFile(join(f.dir, 'noise'), CANARY);
  const sent = await f.submit();
  const replies = [sent, await f.approve(sent), await f.ended(sent)];
  const tables = f.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
  assert.ok(tables.includes('audit') && tables.includes('operations'));
  const seen = JSON.stringify([replies, tables.map(table => f.rows(table)), f.logged]);
  assert.ok(!seen.includes(CANARY));
  // The control: the same check finds the canary in the one place where it goes.
  const paths = addPaths(f.addProfiles[0].writeRoot, sent.operationId);
  assert.ok(readFileSync(paths.envelope, 'utf8').includes(CANARY));
}));

Deno.test('#4503 no reply, row or log holds why a run did not complete', () => setup(async f => {
  const reason = 'WordPress is already installed. Resume could not verify the saved admin login';
  await f.reply(envelope('blog', 2, ['probe'], { error: { kind: 'refused', message: reason } }));
  const sent = await f.submit();
  const replies = [sent, await f.approve(sent), await f.ended(sent)];
  const tables = f.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
  const seen = JSON.stringify([replies, tables.map(table => f.rows(table)), f.logged]);
  assert.ok(!seen.includes('already installed'));
}));

Deno.test('W17 only the path builder names a secret file of a site', () => {
  const management = fileURLToPath(new URL('./', import.meta.url));
  const found = [];
  const walk = folder => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (['fixtures', 'bundle'].includes(entry.name)) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('_test.mjs') &&
          /site\.token\b|admin\.json|\.(token|admin)\b.*readFile|readFile.*\.(token|admin)\b/.test(readFileSync(path, 'utf8'))) {
        found.push(entry.name);
      }
    }
  };
  walk(management);
  assert.deepEqual(found, ['site-add-paths.mjs']);
});

Deno.test('W19 one add of a tenant and two of the host run at a time', () => setup(async f => {
  await f.hold();
  await f.reply(envelope('blog', 1, []));
  const sent = [await f.submit('a'), await f.submit('b'), await f.submit('c')];
  const second = await f.submit('a', 'shop');
  const before = spawnCount();
  assert.equal((await f.approve(sent[0], 'a')).kind, 'started');
  assert.deepEqual(await f.approve(second, 'a'), { kind: 'busy' });
  assert.equal((await f.approve(sent[1], 'b')).kind, 'started');
  assert.deepEqual(await f.approve(sent[2], 'c'), { kind: 'busy' });
  await until(() => f.starts().length === 2);
  assert.equal(spawnCount() - before, 2);
  // Status and preflight keep their places.
  assert.notEqual((await f.commands.run(PREFLIGHT_COMMAND, 'c', { name: 'blog' })).kind, 'busy');
}));

Deno.test('W14 the answer comes before the run ends, and the run goes on', () => setup(async f => {
  await f.hold();
  await f.reply(envelope('blog', 0, ['install']));
  const sent = await f.submit();
  assert.equal((await f.approve(sent)).kind, 'started');
  assert.equal((await f.look(sent)).state, 'running');
  await f.release();
  assert.equal((await f.ended(sent)).state, 'completed');
}));

Deno.test('W14 a run longer than each token and approval lifetime is still recorded', () => setup(async f => {
  await f.hold();
  await f.reply(envelope('blog', 0, ['install']));
  const sent = await f.submit();
  assert.equal((await f.approve(sent)).kind, 'started');
  await until(() => f.starts().length === 1);
  // Past the approval (300000), the operation (86400000) and the token of this test.
  f.time.offset = 2 * 86400000;
  assert.deepEqual(await f.look(sent), { kind: 'not_found' }, 'the token is past its end');
  await f.release();
  await until(() => f.rows('operations')[0].state !== 'running');
  assert.equal(f.rows('operations')[0].state, 'completed');
  assert.equal(f.rows('sites')[0].state, 'active');
}));

Deno.test('W14 the time limit is above each declared wait of the CLI, with 600000 ms for requests', () => {
  // The download of the bundle, then the read-back of the probe delete, the three read-backs
  // of the script mark and the install budget.
  const declared = BUNDLE_FILES * LIMITS.fileMs + LIMITS.staticMs + 4 * READBACK_BOUND_MS + INSTALL_HTTP_BUDGET_MS;
  assert.equal(declared, 2400000);
  assert.ok(SITE_ADD_TIMEOUT >= declared + 600000, String(SITE_ADD_TIMEOUT));
  assert.equal(COMMANDS[ADD_COMMAND].timeout, SITE_ADD_TIMEOUT);
});

Deno.test('W14 a stop waits for each run, sends no signal and takes no new one', () => setup(async f => {
  await f.hold();
  await f.reply(envelope('blog', 0, ['install']));
  const sent = await f.submit('a'), later = await f.submit('b');
  assert.equal((await f.approve(sent)).kind, 'started');
  await until(() => f.starts().length === 1);
  const events = [];
  const stop = stopService({ service: f.service, server: { shutdown: async () => { events.push('server'); } },
    lock: { close: () => events.push('lock') }, exit: () => events.push('exit') });
  const stopped = Promise.all([stop(), stop()]);
  await sleep(200);
  assert.deepEqual(events, ['server']);
  assert.deepEqual(await noStart(() => f.approve(later, 'b')), { kind: 'unavailable' });
  await f.release();
  await stopped;
  assert.deepEqual(events, ['server', 'lock', 'exit']);
  assert.equal(f.rows('operations').find(row => row.id === sent.operationId).state, 'completed');
}));

// The supervisor, started as the service starts it, with a CLI that answers after a wait.
async function supervised(body) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-runner-' }));
  try {
    const entry = join(dir, 'cli.mjs'), keep = join(dir, 'envelope.json');
    await Deno.writeTextFile(entry, "import { writeFileSync } from 'node:fs';\n" +
      "writeFileSync(new URL('./started', import.meta.url), '');\n" +
      "setTimeout(() => { process.stderr.write('x'.repeat(200000)); console.log('reply'); }, 500);\n");
    const runner = fileURLToPath(new URL('./node-runner.mjs', import.meta.url));
    const child = new Deno.Command(node, { args: [runner, '--keep', keep, '20000', entry], clearEnv: true,
      stdin: 'null', stdout: 'piped', stderr: 'piped' }).spawn();
    await until(() => existsSync(join(dir, 'started')));
    await body(child);
    // The supervisor creates the file and then writes it (#4417): read it only after the supervisor ended.
    assert.equal((await child.status).code, 0);
    assert.equal(readFileSync(keep, 'utf8'), 'reply\n');
    assert.equal(statSync(keep).mode & 0o777, 0o600);
  } finally { await Deno.remove(dir, { recursive: true }); }
}

Deno.test('W14 SIGINT and SIGHUP do not end the supervisor of an add', () => supervised(async child => {
  child.kill('SIGINT');
  child.kill('SIGHUP');
  await Promise.all([child.stdout.cancel(), child.stderr.cancel()]);
}));

Deno.test('W14 a supervisor with no parent to read it goes on and keeps the reply', () => supervised(async child => {
  await Promise.all([child.stdout.cancel(), child.stderr.cancel()]);
}));

// A row that an earlier service left running: claimed with no process.
async function leftRunning(f, tenant, name) {
  const sent = await f.submit(tenant, name);
  const approvalId = id();
  const op = { tenant, site: name, operationId: sent.operationId };
  assert.equal((await f.store.approvals.issue({ claimId: approvalId, ...op, approverDigest: f.people[tenant].lead,
    configRevision: 'c1', ttl: 300000, digest: sent.digest })).kind, 'won');
  assert.equal((await f.store.operations.claim({ claimId: id(), ...op, approvalId, configRevision: 'c1' })).kind, 'won');
  return sent;
}

Deno.test('W7 at a start, a running add becomes unknown and nothing starts again', () => setup(async f => {
  const sent = await leftRunning(f, 'a', 'blog');
  const next = await f.submit('a', 'shop');
  const opened = await noStart(() => openSiteAdds({ path: f.path, db: f.db, identity: f.identity, commands: f.commands }));
  try {
    assert.equal((await f.look(sent)).state, 'unknown');
    // A child of the earlier service can still run, so its tenant gets no second add (#4373).
    assert.deepEqual(await noStart(() => opened.service.approve(f.people.a.lead, 'a', next.operationId, next.digest)),
      { kind: 'refused' });
  } finally { opened.lock.close(); }
}));

Deno.test('W7 a second service on one store is refused and changes no row', () => setup(async f => {
  const first = await holdStore(f.path);
  try {
    await leftRunning(f, 'a', 'blog');
    const before = [f.rows('operations'), f.rows('audit')];
    await assert.rejects(openSiteAdds({ path: f.path, db: f.db, identity: f.identity, commands: f.commands }),
      /Another management service holds this store/);
    assert.deepEqual([f.rows('operations'), f.rows('audit')], before);
  } finally { first.close(); }
  (await holdStore(f.path)).close();
}));

Deno.test('W14 a stop that begins while the claim is in the store waits for that run', () => {
  let entered, gate;
  const inClaim = new Promise(done => { entered = done; });
  const open = new Promise(done => { gate = done; });
  return setup(async f => {
    await f.hold();
    await f.reply(envelope('blog', 0, ['install']));
    const sent = await f.submit();
    const approving = f.approve(sent);
    await inClaim;
    const events = [];
    // The server waits for the request that is open, as Deno.serve does.
    const stopped = stopService({ service: f.service, server: { shutdown: async () => { await approving; events.push('server'); } },
      lock: { close: () => events.push('lock') }, exit: () => events.push('exit') })();
    gate();
    assert.equal((await approving).kind, 'started');
    await until(() => f.starts().length === 1);
    await sleep(100);
    assert.deepEqual(events, ['server']);
    await f.release();
    await stopped;
    assert.deepEqual(events, ['server', 'lock', 'exit']);
    assert.equal(f.rows('operations')[0].state, 'completed');
  }, { wrap: store => ({ ...store, operations: { ...store.operations, claim: async input => {
    entered();
    await open;
    return store.operations.claim(input);
  } } }) });
});

// The supervisor with `--keep`, as the service starts it, with a CLI of this source.
async function runner(source, body, duration = 20000) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-runner-' }));
  try {
    const entry = join(dir, 'cli.mjs'), keep = join(dir, 'envelope.json');
    await Deno.writeTextFile(entry, "import { writeFileSync } from 'node:fs';\n" +
      "const late = () => writeFileSync(new URL('./late', import.meta.url), '');\n" +
      "writeFileSync(new URL('./started', import.meta.url), '');\n" + source);
    const script = fileURLToPath(new URL('./node-runner.mjs', import.meta.url));
    const command = new Deno.Command(node, { args: [script, '--keep', keep, String(duration), entry], clearEnv: true,
      stdin: 'null', stdout: 'piped', stderr: 'piped' });
    await body({ dir, keep, command, started: () => until(() => existsSync(join(dir, 'started'))),
      late: () => existsSync(join(dir, 'late')) });
  } finally { await Deno.remove(dir, { recursive: true }); }
}
const slow = 'setTimeout(late, 2500);\n';

Deno.test('W14 the supervisor ends a run at its limit when the service is gone', () => runner(slow,
  async ({ command, started, late, keep }) => {
    const child = command.spawn();
    await started();
    await Promise.all([child.stdout.cancel(), child.stderr.cancel()]);
    assert.equal((await child.status).code, 124);
    await sleep(3000);
    assert.equal(late(), false, 'the CLI went on');
    assert.equal(existsSync(keep), false);
  }, 800));

Deno.test('W14 SIGTERM ends the supervisor of an add and its CLI', () => runner(slow, async ({ command, started, late }) => {
  const child = command.spawn();
  await started();
  child.kill('SIGTERM');
  await Promise.all([child.stdout.cancel(), child.stderr.cancel()]);
  assert.equal((await child.status).code, 124);
  await sleep(3000);
  assert.equal(late(), false, 'the CLI went on');
}));

Deno.test('W14 SIGQUIT does not end the supervisor of an add', () => supervised(async child => {
  child.kill('SIGQUIT');
  await Promise.all([child.stdout.cancel(), child.stderr.cancel()]);
}));

for (const [label, source] of Object.entries({
  'no reply': '',
  'a reply above the limit': "process.stdout.write('x'.repeat(1100000));\n",
})) {
  Deno.test('SHOULD-1 the supervisor keeps no file for ' + label, () => runner(source, async ({ command, keep }) => {
    assert.equal((await command.output()).code, 0);
    assert.equal(existsSync(keep), false);
  }));
}

Deno.test('SHOULD-1 the supervisor does not replace a file that is there', () => runner("console.log('new');\n",
  async ({ command, keep }) => {
    writeFileSync(keep, 'old', { mode: 0o600 });
    assert.equal((await command.output()).code, 0);
    assert.equal(readFileSync(keep, 'utf8'), 'old');
  }));

Deno.test('W14 standard error above the limit is dropped and does not end a run that writes', async () => {
  const noisy = "process.stderr.write('x'.repeat(1200000));\nsetTimeout(() => { late(); " +
    "console.log(JSON.stringify({ schema: 1, command: 'site add', code: 0, ok: true })); }, 700);\n";
  await runner(noisy, async ({ command, dir, keep, late }) => {
    assert.equal((await command.output()).stderr.length, 1048576);
    await Promise.all([Deno.remove(keep), Deno.remove(join(dir, 'late'))]);
    const result = await execute({ node, entry: join(dir, 'cli.mjs'), args: [], cwd: dir, timeout: 20000, maxBytes: 1048576,
      env: { CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a' }, keep });
    assert.equal(result.kind, 'result');
    assert.ok(late() && existsSync(keep));
  });
});

// A store that gives this site name to the service, and keeps the real one in the database.
const named = name => store => ({ ...store,
  operations: { ...store.operations,
    getAdd: async input => { const row = await store.operations.getAdd(input); return row && { ...row, site: name }; },
    claim: input => store.operations.claim({ ...input, site: 'blog' }),
    finish: input => store.operations.finish({ ...input, site: 'blog' }) },
  approvals: { ...store.approvals, issue: input => store.approvals.issue({ ...input, site: 'blog' }) } });

async function refusedAtTheCall(f) {
  const sent = await f.submit();
  const end = await noStart(async () => {
    assert.equal((await f.approve(sent)).kind, 'started');
    await until(() => f.rows('operations')[0].state !== 'running');
    return f.rows('operations')[0].state;
  }, f.service);
  assert.equal(end, 'unknown');
  assert.deepEqual(f.starts(), []);
}

Deno.test('W11 a value that does not match its pattern starts nothing', () =>
  setup(refusedAtTheCall, { wrap: named('Blog') }));

Deno.test('W11 a changed row of the command table starts nothing', async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-row-' }));
  try {
    const source = readFileSync(new URL('./commands.mjs', import.meta.url), 'utf8');
    const flag = "'--retry-file', { value: 'retryFile' }";
    assert.ok(source.includes(flag));
    const copy = join(dir, 'commands.mjs');
    await Deno.writeTextFile(copy, source.replace(flag, "'--resume', " + flag)
      .replaceAll("from './", "from '" + new URL('./', import.meta.url).href));
    const changed = await import(pathToFileURL(copy).href);
    assert.ok(changed.COMMANDS[ADD_COMMAND].argv.includes('--resume'));
    await setup(refusedAtTheCall, { build: changed.commandService });
  } finally { await Deno.remove(dir, { recursive: true }); }
});

Deno.test('W12 a file in the work folder before the claim leaves the add queued', () => setup(async f => {
  const sent = await f.submit();
  await Deno.writeTextFile(join(f.work, 'stray'), '');
  assert.deepEqual(await noStart(() => f.approve(sent), f.service), { kind: 'unavailable' });
  assert.equal(f.rows('operations')[0].state, 'queued');
  assert.ok(f.logged.includes('pagefeather management: work_folder_refused'), f.logged.join());
  await Deno.remove(join(f.work, 'stray'));
}));

Deno.test('W12 a file in the work folder after the claim starts nothing', () => setup(async f => {
  const sent = await f.submit();
  const end = await noStart(async () => {
    assert.equal((await f.approve(sent)).kind, 'started');
    return f.ended(sent);
  }, f.service);
  assert.equal(end.state, 'unknown');
}, { wrap: (store, { work }) => ({ ...store, operations: { ...store.operations, claim: async input => {
  const result = await store.operations.claim(input);
  await Deno.writeTextFile(join(work, 'stray'), '');
  return result;
} } }) }));

Deno.test('W15 a finish that throws is tried one more time, as unknown with no result', () => {
  let calls = 0;
  return setup(async f => {
    const end = await f.run(0, ['install']);
    assert.equal(end.state, 'unknown');
    assert.deepEqual([end.steps, f.rows('operations')[0].result, calls], [[], 'null', 2]);
  }, { wrap: store => ({ ...store, operations: { ...store.operations, finish: async input => {
    if (++calls === 1) throw new Error('Invalid store input: result');
    return store.operations.finish(input);
  } } }) });
});

Deno.test('a completed finish that the store refuses is stored as unknown', () => {
  const states = [];
  return setup(async f => {
    const end = await f.run(0, ['install']);
    assert.deepEqual([end.state, end.steps, states], ['unknown', [], ['completed', 'unknown']]);
  }, { wrap: store => ({ ...store, operations: { ...store.operations, finish: async input => {
    states.push(input.state);
    return input.state === 'completed' ? { kind: 'refused' } : store.operations.finish(input);
  } } }) });
});

Deno.test('W15 a second finish does not replace a state that is stored', () => {
  let calls = 0;
  return setup(async f => {
    await f.reply(envelope('blog', 0, ['install']));
    const sent = await f.submit();
    await f.approve(sent);
    await f.service.stop();
    assert.deepEqual([(await f.look(sent)).state, calls], ['completed', 2]);
    assert.ok(f.logged.includes('pagefeather management: add_finish_not_stored'), f.logged.join());
  }, { wrap: store => ({ ...store, operations: { ...store.operations, finish: async input => {
    const result = await store.operations.finish(input);
    if (++calls === 1) throw new Error('lost');
    return result;
  } } }) });
});

Deno.test('W18 the add needs a work folder', () => setup(async f => {
  assert.equal(f.service.available('a'), false);
  assert.ok(f.logged.includes('pagefeather management: add_work_folder_missing'), f.logged.join());
}, { extra: { workDir: undefined } }));

Deno.test('W12 a write root in the cache folder of the CLI makes the add unavailable', async () => {
  let home;
  await setup(async f => {
    assert.equal(f.service.available('a'), false, f.logged.join());
    assert.ok(f.logged.includes('pagefeather management: add_write_root_refused'), f.logged.join());
  }, { add: { ...switches, home: () => home }, change: async ({ addProfiles, roots }) => {
    home = join(roots, 'home');
    addProfiles[0].writeRoot = join(home, '.cache', 'pagefeather', 'a');
    await Deno.mkdir(addProfiles[0].writeRoot, { recursive: true, mode: 0o700 });
  } });
});

Deno.test('W18 a service user with no home gives no add, and preflight stays on', () => setup(async f => {
  assert.equal(f.service.available('a'), false);
  assert.ok(f.logged.includes('pagefeather management: add_home_unavailable'), f.logged.join());
  assert.equal((await f.commands.run(PREFLIGHT_COMMAND, 'a', { name: 'blog' })).kind, 'preflight');
}, { add: { ...switches, home: () => { throw new Error('no passwd entry'); } } }));

Deno.test('W12 the cache folder comes from the passwd entry and not from HOME', () => {
  const before = Deno.env.get('HOME');
  Deno.env.set('HOME', '/nonexistent-home');
  try { assert.equal(cliCache(), join(userInfo().homedir, '.cache', 'pagefeather')); } finally { Deno.env.set('HOME', before); }
});

Deno.test('W12 a write root of another user is refused', () => setup(async f => {
  const root = f.addProfiles[0].writeRoot, real = process.getuid;
  assert.equal(await privateRoot(root), true);
  process.getuid = () => real() + 1;
  try { assert.equal(await privateRoot(root), false); } finally { process.getuid = real; }
}));

Deno.test('W7 a recovery that does not succeed stops the start and frees the lock', () => setup(async f => {
  await leftRunning(f, 'a', 'blog');
  const unreadable = { exec: text => f.db.exec(text), prepare: text => {
    if (text.includes("state = 'running'")) throw new Error('busy');
    return f.db.prepare(text);
  } };
  for (const [db, identity] of [[unreadable, f.identity], [f.db, { ...f.identity, generation: 2 }]]) {
    await assert.rejects(openSiteAdds({ path: f.path, db, identity, commands: f.commands }),
      /left running could not be set to unknown/);
    (await holdStore(f.path)).close();
  }
}));

// startLocal with the add on. The listener, the signals and the exit are recorded.
async function started(f, body) {
  const config = join(f.data, 'status.json');
  await Deno.writeTextFile(config, JSON.stringify({ packageRoot: f.dir, version: '0.6.0', node, sites: [], preflight: true,
    profiles: f.profiles, addProfiles: f.addProfiles, workDir: f.work }));
  const env = { ...f.values, PF_MANAGEMENT_SQLITE: f.path, PF_MANAGEMENT_STATUS_CONFIG: config,
    PF_MANAGEMENT_WRITES: 'test-change', PF_MANAGEMENT_SITE_ADD: 'site-add', PF_MANAGEMENT_STORE_ID: 'store-1',
    PF_MANAGEMENT_GENERATION: '1' };
  const before = Object.keys(env).map(name => [name, Deno.env.get(name)]);
  const real = { serve: Deno.serve, listen: Deno.addSignalListener, exit: Deno.exit, error: console.error };
  const seen = { serve: 0, rows: null, held: null, signals: new Map(), errors: [], exits: [] };
  Object.entries(env).forEach(([name, value]) => Deno.env.set(name, value));
  Deno.serve = () => {
    seen.serve++;
    seen.rows = f.rows('operations').map(row => row.state);
    seen.held = holdStore(f.path).then(lock => (lock.close(), false), () => true);
    return { shutdown: async () => {} };
  };
  Deno.addSignalListener = (signal, listener) => seen.signals.set(signal, listener);
  Deno.exit = code => seen.exits.push(code);
  console.error = line => seen.errors.push(line);
  try { await body(seen); } finally {
    await seen.signals.get('SIGTERM')?.();
    Object.assign(Deno, { serve: real.serve, addSignalListener: real.listen, exit: real.exit });
    console.error = real.error;
    for (const [name, value] of before) value === undefined ? Deno.env.delete(name) : Deno.env.set(name, value);
  }
}

Deno.test('W7 the service takes the store and recovers before it listens, and stops on a signal', () => setup(async f => {
  await leftRunning(f, 'a', 'blog');
  await started(f, async seen => {
    await startLocal();
    assert.equal(seen.serve, 1);
    assert.deepEqual(seen.rows, ['unknown']);
    assert.equal(await seen.held, true, 'no lock at the listen');
    assert.deepEqual([...seen.signals.keys()], ['SIGINT', 'SIGTERM', 'SIGHUP']);
    await seen.signals.get('SIGHUP')();
    assert.deepEqual(seen.exits, [0]);
    (await holdStore(f.path)).close();
  });
}));

Deno.test('W7 a service that cannot take the store does not listen', () => setup(async f => {
  const first = await holdStore(f.path);
  try {
    await started(f, async seen => {
      await assert.rejects(startLocal(), /Another management service holds this store/);
      assert.equal(seen.serve, 0);
    });
  } finally { first.close(); }
}));

Deno.test('W12 the local host gives the folder of its database to the write root check', () => setup(async f => {
  await started(f, async seen => {
    await startLocal();
    assert.ok(seen.errors.includes('pagefeather management: add_write_root_refused'), seen.errors.join());
  });
}, { change: async ({ addProfiles, data }) => {
  addProfiles[0].writeRoot = join(data, 'beside');
  await Deno.mkdir(addProfiles[0].writeRoot, { mode: 0o700 });
} }));

Deno.test('W14 no new run is accepted while the server drains', () => setup(async f => {
  const sent = await f.submit();
  let drained;
  const draining = new Promise(done => { drained = done; });
  const stopped = stopService({ service: f.service, server: { shutdown: () => draining }, lock: { close: () => {} },
    exit: () => {} })();
  try {
    assert.deepEqual(await noStart(() => f.approve(sent)), { kind: 'unavailable' });
    assert.equal(f.rows('operations')[0].state, 'queued');
  } finally {
    drained();
    await stopped;
  }
}));

Deno.test('W14 the executor refuses a reply file that is not an absolute path', async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-keep-' }));
  try {
    const entry = join(dir, 'cli.mjs');
    await Deno.writeTextFile(entry, '');
    const before = spawnCount();
    for (const keep of ['envelope.json', join(dir, 'a\0b'), 1]) {
      assert.deepEqual(await execute({ node, entry, args: [], cwd: dir, env: {}, keep }), { kind: 'invalid_configuration' });
    }
    assert.equal(spawnCount(), before);
  } finally { await Deno.remove(dir, { recursive: true }); }
});

Deno.test('W9 available() never gives the add, with the add on or off', async () => {
  for (const add of [switches, null]) {
    await setup(f => {
      assert.equal(f.commands.available(ADD_COMMAND, 'a'), false, JSON.stringify(add));
      assert.equal(f.commands.available(PREFLIGHT_COMMAND, 'a'), true);
    }, { add });
  }
});

// #4421: red runs for the guards that the record of the epic could not show.
for (const [name, second] of [['W3 parallel submissions of one name from two tokens of one person give one start', 'dev'],
  ['W3 parallel submissions of one name from two persons give one start', 'other']]) {
  Deno.test(name, () =>
    setup(async f => {
      const token = issueToken(), claim = () => ({ claimId: id(), actor: 'op', tenant: 'a' });
      // A setup that fails must not leave a second caller that is refused for that reason.
      const stored = async change => assert.equal((await change).kind, 'won');
      if (second === 'other') {
        await stored(f.store.principals.add({ ...claim(), principal: second }));
        await stored(f.store.grants.add({ ...claim(), principal: second, action: actions.siteAdd, site: null }));
      }
      await stored(f.store.tokens.issue({ ...claim(), principal: second, digest: token.digest, ttl: 3600000 }));
      const sent = await Promise.all([[f.people.a.dev, 'k1'], [token.digest, 'k2']]
        .map(([digest, key]) => f.service.submit(digest, 'a', 'blog', key)));
      assert.deepEqual(sent.map(result => result.kind).sort(), ['refused', 'submitted']);
      assert.deepEqual([f.rows('sites').length, f.rows('operations').length], [1, 1]);
      await f.reply(envelope('blog', 0, ['install']));
      const won = sent.find(result => result.kind === 'submitted'), before = spawnCount();
      assert.equal((await f.approve(won)).kind, 'started');
      await f.service.stop();
      assert.equal(spawnCount() - before, 1);
    }));
}

// Each case changes the store after the approval and before the claim. Beside each, the same
// steps with no change start the CLI one time.
const unusable = {
  'W2 with no stored approval the count of starts is 0': { issue: () => ({ kind: 'won', claimId: id() }) },
  'W2 with a used approval the count of starts is 0': { sql: 'UPDATE approvals SET consumed_at = 1' },
  'W2 with a revoked token of the requester the count of starts is 0': { sql: 'UPDATE tokens SET revoked_at = 1 WHERE digest = ?', who: 'dev' },
  'W2 with a revoked token of the approver the count of starts is 0': { sql: 'UPDATE tokens SET revoked_at = 1 WHERE digest = ?', who: 'lead' },
};
for (const [name, { issue, sql, who }] of Object.entries(unusable)) {
  Deno.test(name, async () => {
    // With `on` false nothing is changed: the control.
    for (const on of [true, false]) {
      let f;
      await setup(async fixture => {
        f = fixture;
        await f.reply(envelope('blog', 0, ['install']));
        const sent = await f.submit();
        const before = spawnCount();
        const result = await f.approve(sent);
        await f.service.stop();
        assert.equal(spawnCount() - before, on ? 0 : 1);
        assert.deepEqual([result.kind, f.rows('operations')[0].state], on ? ['refused', 'queued'] : ['started', 'completed']);
      }, { wrap: store => ({ ...store, approvals: { ...store.approvals, issue: async input => {
        if (on && issue) return issue();
        const stored = await store.approvals.issue(input);
        if (on) f.db.prepare(sql).run(...who ? [f.people.a[who]] : []);
        return stored;
      } } }) });
    }
  });
}

Deno.test('W13 no variable of a preflight child holds a write token', () => setup(async f => {
  const writes = ['write-token-a', 'write-token-b', 'write-token-c'];
  const held = () => JSON.parse(readFileSync(join(f.dir, 'env'), 'utf8')).values;
  const found = () => writes.filter(token => held().some(value => value.includes(token)));
  for (const tenant of ['a', 'b', 'c']) {
    assert.equal(f.service.available(tenant), true);
    assert.equal((await f.commands.run(PREFLIGHT_COMMAND, tenant, { name: 'blog' })).kind, 'preflight');
    assert.deepEqual(found(), []);
    assert.ok(held().includes('read-token-' + tenant), 'the child of this preflight');
  }
  // The control: the same check finds the write token in the child of an add.
  await f.run(0, ['install']);
  assert.deepEqual(found(), ['write-token-a']);
}));

Deno.test('W16 no secret and no provider fact leaves the reply of the CLI', () => setup(async f => {
  const sent = await f.submit();
  const paths = addPaths(f.addProfiles[0].writeRoot, sent.operationId);
  const canaries = { 'provider token': 'write-token-a', 'site token': 'canary-site-token-4421',
    'admin password': 'canary-admin-password-4421', 'account id': account('1'), subdomain: 'canary-subdomain-4421',
    nonce: 'canary-nonce-4421', 'Worker id': 'canary-worker-id-4421', 'token file': paths.token,
    'admin file': paths.admin, 'state folder': f.profiles[0].stateDir };
  const text = JSON.stringify(canaries);
  const found = seen => Object.keys(canaries).filter(name => seen.includes(canaries[name]));
  await f.reply(envelope('blog', 1, ['probe'], { error: { kind: 'failed', message: text },
    result: { output: [text], report: canaries }, account: canaries }));
  await Deno.writeTextFile(join(f.dir, 'noise'), text);
  const replies = [sent, await f.approve(sent), await f.ended(sent)];
  replies.push(await f.service.lookup(f.people.a.lead, 'a', sent.operationId));
  const tables = f.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
  assert.ok(tables.includes('audit') && tables.includes('operations'));
  assert.deepEqual(found(JSON.stringify(replies)), [], 'a reply');
  assert.deepEqual(found(JSON.stringify(tables.map(table => f.rows(table)))), [], 'a row');
  assert.deepEqual(found(JSON.stringify(f.logged)), [], 'a log line');
  // The control: before the projector, in the reply of the CLI, the same check finds each one.
  assert.deepEqual(found(readFileSync(paths.envelope, 'utf8')), Object.keys(canaries));
}));

// #4393: a row that can be running with no process. No test waits for a real time.
const turn = () => new Promise(done => setTimeout(done, 0));
const WAITS = [1000, 5000, 30000, 120000, 600000];

// The first claim gives no result to the service, and the store cannot say what became of
// it. `stored`: the store has it. `other`: the store has the claim of another caller.
// `late`: the store gets it after that many waits. `each`: each claim is lost. `finish`
// answers each finish in place of the store.
function lostClaim({ stored = true, other = false, throws = false, late = 0, each = false, finish, get,
  hold = false } = {}) {
  const seen = { claims: 0, finishes: [], waits: [], signal: null, sent: null, ids: new Set() };
  let real;
  const wrap = store => { real = store; return { ...store,
    resolve: async claimId => seen.ids.has(claimId) ? { kind: 'unknown', claimId } : store.resolve(claimId),
    operations: { ...store.operations,
      claim: async input => {
        if (seen.claims++ && !each) return store.operations.claim(input);
        seen.sent = input;
        seen.ids.add(input.claimId);
        const made = other ? { ...input, claimId: id() } : stored && !late ? input : null;
        if (made) assert.equal((await store.operations.claim(made)).kind, 'won');
        if (throws) throw new Error('lost');
        return { kind: 'unknown', claimId: input.claimId };
      },
      get: (...args) => get && seen.finishes.length ? get() : store.operations.get(...args),
      finish: async input => {
        seen.finishes.push(input);
        return finish ? finish(store, input, seen.finishes.length) : store.operations.finish(input);
      },
    },
  }; };
  const wait = async (ms, signal) => {
    seen.waits.push(ms);
    seen.signal = signal;
    if (hold) return new Promise(done => signal.addEventListener('abort', done));
    if (seen.waits.length === late) assert.equal((await real.operations.claim(seen.sent)).kind, 'won');
    return turn();
  };
  return { seen, wrap, wait };
}

// Approve that add: the answer is unknown, and no process starts, then or later.
function recheck(options, body) {
  const { seen, wrap, wait } = lostClaim(options);
  return setup(async f => {
    await f.reply(envelope('blog', 0, ['install']));
    const sent = await f.submit();
    const before = spawnCount();
    assert.deepEqual(await f.approve(sent), { kind: 'unknown' });
    await body(f, sent, seen);
    await f.service.stop();
    assert.equal(spawnCount(), before, 'a process started');
  }, { wrap, add: { ...switches, wait } });
}
const state = f => f.rows('operations')[0].state;
const said = (f, word) => f.logged.filter(line => line === 'pagefeather management: ' + word).length;
// Stuck rows, and claims that are not stored.
const words = f => [said(f, 'add_row_left_running'), said(f, 'add_claim_not_stored')];
const lostReply = input => ({ kind: 'unknown', claimId: input.claimId });
// The helper made its tries, or the state changed. Then give it time for one more step.
async function after(done) {
  await until(done);
  await sleep(50);
}

for (const [name, options] of [['#4393 a lost claim that the store has ends as unknown with no start', {}],
  ['#4393 a claim that throws after the store has it ends as unknown with no start', { throws: true }]]) {
  Deno.test(name, () => recheck(options, async (f, sent, seen) => {
    await after(() => state(f) === 'unknown');
    assert.equal((await f.look(sent)).state, 'unknown');
    assert.deepEqual([seen.waits, seen.finishes.length, words(f)], [[1000], 1, [0, 0]]);
  }));
}

Deno.test('#4393 the control of the lost claim cases: a claim with its reply starts one time', () => setup(async f => {
  await f.reply(envelope('blog', 0, ['install']));
  const sent = await f.submit();
  const before = spawnCount();
  assert.equal((await f.approve(sent)).kind, 'started');
  assert.equal((await f.ended(sent)).state, 'completed');
  assert.equal(spawnCount() - before, 1);
}));

Deno.test('#4393 a wait that throws ends the looks with no log word and no unhandled error', () => {
  const { seen, wrap } = lostClaim();
  let waits = 0;
  return setup(async f => {
    const sent = await f.submit();
    assert.deepEqual(await f.approve(sent), { kind: 'unknown' });
    await after(() => waits === 1);
    assert.deepEqual([state(f), seen.finishes.length, words(f)], ['running', 0, [0, 0]]);
    await f.service.stop();
  }, { wrap, add: { ...switches, wait: () => { waits++; return Promise.reject(new Error('wait')); } } });
});

Deno.test('#4393 a claim that the store does not have changes nothing', () =>
  recheck({ stored: false }, async (f, sent, seen) => {
    await after(() => words(f).some(Boolean) || state(f) !== 'queued');
    assert.deepEqual([state(f), seen.waits, words(f)], ['queued', WAITS, [0, 1]]);
  }));

Deno.test('#4393 a row that runs by another claim stays running', () =>
  recheck({ other: true }, async (f, sent, seen) => {
    await after(() => seen.finishes.length);
    assert.deepEqual([state(f), seen.waits, words(f)], ['running', [1000], [0, 0]]);
  }));

Deno.test('#4393 a claim that the store gets late is still ended', () =>
  recheck({ late: 3 }, async (f, sent, seen) => {
    await after(() => words(f).some(Boolean) || state(f) === 'unknown');
    assert.deepEqual([state(f), seen.waits, words(f)], ['unknown', WAITS.slice(0, 3), [0, 0]]);
  }));

Deno.test('#4393 a finish that fails some times is sent again with the same claim', () =>
  recheck({ finish: (store, input, call) => {
    if (call === 1) throw new Error('lost');
    if (call === 2) return { kind: 'unavailable' };
    return call === 3 ? lostReply(input) : store.operations.finish(input);
  } }, async (f, sent, seen) => {
    await after(() => words(f).some(Boolean) || state(f) !== 'running');
    assert.deepEqual([state(f), seen.waits, words(f)], ['unknown', WAITS.slice(0, 4), [0, 0]]);
    assert.equal(new Set(seen.finishes.map(input => input.claimId)).size, 1);
  }));

Deno.test('#4393 a finish that is stored with a lost reply is found and ends the tries', () =>
  recheck({ finish: async (store, input) => {
    await store.operations.finish(input);
    return lostReply(input);
  } }, async (f, sent, seen) => {
    await after(() => state(f) === 'unknown');
    assert.deepEqual([seen.waits, seen.finishes.length, words(f)], [[1000], 1, [0, 0]]);
  }));

for (const [name, options] of [['#4393 after the last try there is one log word and the row stays running',
  { finish: (store, input) => lostReply(input) }],
['#4393 a row that cannot be read after a refusal is tried again', { finish: () => ({ kind: 'refused' }),
  get: () => Promise.reject(new Error('no read')) }]]) {
  Deno.test(name, () => recheck(options, async (f, sent, seen) => {
    await after(() => words(f).some(Boolean) || seen.waits.length > WAITS.length);
    assert.deepEqual([seen.waits, seen.finishes.length, state(f), words(f)], [WAITS, 5, 'running', [1, 0]]);
  }));
}

Deno.test('#4393 the same finish sent again gives unknown, then won by resolve, with one audit row', () => setup(async f => {
  await f.reply(envelope('blog', 0, ['install']));
  await f.approve(await f.submit());
  const [row] = f.rows('operations');
  const sent = { claimId: id(), actor: 'site-add', tenant: row.tenant, site: row.site, operationId: row.id,
    runClaimId: row.run_claim, state: 'unknown', result: null };
  assert.equal((await f.store.operations.finish(sent)).kind, 'won');
  assert.equal((await f.store.operations.finish(sent)).kind, 'unknown');
  assert.equal((await f.store.resolve(sent.claimId)).kind, 'won');
  assert.equal(f.rows('audit').filter(entry => entry.claim_id === sent.claimId).length, 1);
}, { wrap: lostClaim().wrap, add: { ...switches, wait: (ms, signal) => new Promise(done =>
  signal.addEventListener('abort', done)) } }));

Deno.test('#4393 a lost claim holds no place', () =>
  recheck({ finish: (store, input) => lostReply(input) }, async f => {
    const second = await f.submit('a', 'shop');
    // The store refuses it, as the first add of the tenant runs. A held place gives busy.
    assert.deepEqual(await f.approve(second), { kind: 'refused' });
  }));

Deno.test('#4393 above the limit a lost claim gets its log word and no tries', () =>
  recheck({ stored: false, each: true, hold: true }, async (f, sent, seen) => {
    assert.equal(MOST_RECHECKS, 16);
    for (let n = 1; n < MOST_RECHECKS; n++) assert.deepEqual(await f.approve(sent), { kind: 'unknown' });
    await sleep(50);
    assert.deepEqual([seen.waits.length, words(f)], [16, [0, 0]]);
    assert.deepEqual(await f.approve(sent), { kind: 'unknown' });
    await after(() => words(f).some(Boolean));
    assert.deepEqual([seen.waits.length, seen.finishes.length, words(f)], [16, 0, [0, 1]]);
  }));

Deno.test('#4393 a row that is done frees its room in the limit', () =>
  recheck({ stored: false, each: true }, async (f, sent, seen) => {
    for (let n = 1; n <= MOST_RECHECKS + 1; n++) {
      if (n > 1) assert.deepEqual(await f.approve(sent), { kind: 'unknown' });
      await until(() => said(f, 'add_claim_not_stored') === n);
    }
    assert.equal(seen.waits.length, (MOST_RECHECKS + 1) * WAITS.length);
  }));

Deno.test('#4393 a stop ends the wait and no write follows', () =>
  recheck({ hold: true }, async (f, sent, seen) => {
    assert.deepEqual([seen.waits, seen.signal.aborted], [[1000], false]);
    await f.service.stop();
    assert.equal(seen.signal.aborted, true);
    await sleep(50);
    assert.deepEqual([seen.finishes.length, state(f), words(f)], [0, 'running', [0, 0]]);
  }));

{
  let answer;
  Deno.test('#4393 a stop does not wait for an open write, and that write says nothing after it', () =>
    recheck({ finish: (store, input, call) => call < 5 ? lostReply(input) : new Promise(done => answer = done) },
      async (f, sent, seen) => {
        await until(() => answer);
        let stopped = false;
        const stop = f.service.stop().then(() => stopped = true);
        await sleep(50);
        const free = stopped;
        answer({ kind: 'unavailable' });
        await stop;
        await sleep(50);
        assert.deepEqual([free, seen.finishes.length, words(f)], [true, 5, [0, 0]]);
      }));
}

Deno.test('#4393 the default wait ends at the signal and leaves no timer', async () => {
  const controller = new AbortController();
  let ended = 0;
  const count = () => ended++;
  // Records the timers of the wait, to see that each one is cleared.
  const { setTimeout: start, clearTimeout: clear } = globalThis;
  const made = [], cleared = [];
  globalThis.setTimeout = (...args) => { const timer = start(...args); made.push(timer); return timer; };
  globalThis.clearTimeout = timer => { cleared.push(timer); clear(timer); };
  try {
    pause(600000, controller.signal).then(count);
    assert.deepEqual([made.length, cleared], [1, []]);
    controller.abort();
    assert.deepEqual(cleared, made);
  } finally {
    globalThis.setTimeout = start;
    globalThis.clearTimeout = clear;
    made.forEach(clear);
  }
  pause(600000, controller.signal).then(count);
  await turn();
  assert.equal(ended, 2);
});

Deno.test('#4393 the default wait ends when its time passes', async () => {
  let limit;
  const first = await Promise.race([pause(5, new AbortController().signal).then(() => 'ended'),
    new Promise(done => { limit = setTimeout(done, 2000, 'not ended'); })]);
  clearTimeout(limit);
  assert.equal(first, 'ended');
});

// The finish of a run is not stored. The run ran one time. `finish` answers the calls of
// the store, `kept` is the state that must be stored in the end, and the first `lost`
// reads of the claim of a finish fail.
function lostFinish(finish, kept, body, lost = 0) {
  const seen = { waits: [], sent: [], finishes: new Set(), lost };
  return setup(async f => {
    await f.reply(envelope('blog', 0, ['install']));
    const sent = await f.submit();
    const before = spawnCount();
    assert.equal((await f.approve(sent)).kind, 'started');
    await after(() => words(f).some(Boolean) || state(f) === kept);
    assert.deepEqual([state(f), spawnCount() - before, words(f)], [kept, 1, [0, 0]]);
    assert.equal(said(f, 'add_finish_not_stored'), 1);
    await body(f, seen, seen.sent.map(input => input.claimId));
  }, { wrap: store => ({ ...store,
    resolve: async claimId => seen.finishes.has(claimId) && seen.lost-- > 0 ? { kind: 'unknown', claimId }
      : store.resolve(claimId),
    operations: { ...store.operations, finish: async input => {
      seen.sent.push(input);
      seen.finishes.add(input.claimId);
      return finish(store, input, seen.sent.length);
    } } }),
  add: { ...switches, wait: ms => { seen.waits.push(ms); return turn(); } } });
}

Deno.test('#4393 a store that is busy some times gets the real outcome later', () =>
  lostFinish((store, input, call) => call < 4 ? { kind: 'unavailable' } : store.operations.finish(input), 'completed',
    (f, seen, ids) => {
      assert.deepEqual([seen.waits, f.rows('sites')[0].state], [WAITS.slice(0, 3), 'active']);
      assert.equal(new Set(ids).size, 1);
    }));

Deno.test('#4393 a finish that throws two times is sent again with the real outcome', () =>
  lostFinish((store, input, call) => {
    if (call < 3) throw new Error('lost');
    return store.operations.finish(input);
  }, 'completed', (f, seen, ids) => {
    assert.deepEqual([seen.waits, ids.length, ids[0] === ids[2], ids[0] === ids[1]], [[1000], 3, true, false]);
  }));

Deno.test('#4393 a stored finish that could not be read is found by the same claim', () =>
  lostFinish(async (store, input, call) => {
    const result = await store.operations.finish(input);
    return call === 1 ? lostReply(input) : result;
  }, 'completed', (f, seen, ids) => {
    assert.deepEqual([seen.waits, ids.length, new Set(ids).size], [[1000], 2, 1]);
  }, 1));

Deno.test('#4393 another error in a later look does not change the outcome to unknown', () =>
  lostFinish((store, input, call) => {
    if (call === 1) return { kind: 'unavailable' };
    if (call === 2) throw new Error('busy');
    return store.operations.finish(input);
  }, 'completed', (f, seen, ids) => {
    assert.deepEqual([seen.waits, ids.length, new Set(ids).size], [WAITS.slice(0, 2), 3, 1]);
  }));

Deno.test('#4393 a lost finish holds no place, and a stop does not wait for its looks', () => {
  const waits = [];
  let lose = true;
  return setup(async f => {
    await f.reply(envelope('blog', 0, ['install']));
    const first = await f.submit();
    assert.equal((await f.approve(first)).kind, 'started');
    try {
      await until(() => waits.length === 1);
      // The row is still `running`, so the store refuses a second add of the tenant. `busy`
      // would mean that the service still holds the place of the first one.
      const second = await f.submit('a', 'news'), other = await f.submit('b');
      assert.deepEqual(await f.approve(second), { kind: 'refused' });
      assert.equal((await f.approve(other, 'b')).kind, 'started');
      await f.ended(other, 'b');
      let stopped = false;
      const stop = f.service.stop().then(() => { stopped = true; });
      await sleep(50);
      const free = stopped;
      waits.forEach(end => end());
      await stop;
      assert.equal(free, true, 'the stop waited for the looks');
    } finally {
      waits.forEach(end => end());
    }
  }, { wrap: store => ({ ...store, operations: { ...store.operations, finish: async input => {
    if (!lose) return store.operations.finish(input);
    lose = false;
    return { kind: 'unavailable' };
  } } }),
  // This wait does not end at the stop. Only the test ends it.
  add: { ...switches, wait: () => new Promise(done => waits.push(done)) } });
});

Deno.test('#4393 an outcome that the store refuses while the row runs is stored as unknown', () =>
  lostFinish((store, input, call) => {
    if (call === 1) return lostReply(input);
    return input.state === 'unknown' ? store.operations.finish(input) : { kind: 'refused' };
  }, 'unknown', (f, seen, ids) => {
    assert.deepEqual([seen.waits, ids.length], [[1000, 5000], 3]);
  }));

Deno.test('#4393 an outcome that the store does not take is stored as unknown', () =>
  lostFinish((store, input, call) => {
    if (input.state !== 'unknown') throw new Error('Invalid store input: result');
    return call === 2 ? lostReply(input) : store.operations.finish(input);
  }, 'unknown', (f, seen, ids) => {
    assert.deepEqual([seen.waits, ids.length, ids[1] === ids[3]], [[1000, 5000], 4, true]);
  }));

// pagefeather#4692: the identity of the Worker of a site. The account is the one of the
// run, the name is the site, and the CLI gives two members only.
const WORKER = '9'.repeat(32), NONCE = '8'.repeat(20);
const identity = { workerId: WORKER, nonce: NONCE };
const site = (f, name = 'blog', tenant = 'a') => ({ ...f.db.prepare(
  'SELECT state, account_id, worker_name, worker_id, nonce FROM sites WHERE tenant = ? AND id = ?').get(tenant, name) });
const bare = { state: 'active', account_id: null, worker_name: null, worker_id: null, nonce: null };
const rowNamed = (account, name = 'blog') => ({ state: 'active', account_id: account, worker_name: name, worker_id: WORKER, nonce: NONCE });
const line = code => 'pagefeather management: identity_dropped_' + code;
// One add whose CLI says `found`. Gives the operation and the lines that name an identity.
async function addOf(f, found, { code = 0, name = 'blog', tenant = 'a', before } = {}) {
  await f.reply(envelope(name, code, ['install'], found === undefined ? {} : { identity: found }));
  await f.hold();
  const sent = await f.submit(tenant, name);
  assert.equal((await f.approve(sent, tenant)).kind, 'started');
  await until(() => f.starts().length);
  await before?.();
  await f.release();
  const end = await f.ended(sent, tenant);
  return { sent, end };
}
const drops = f => f.logged.filter(text => text.includes('identity'));
const upper = { change: parts => { for (const list of [parts.profiles, parts.addProfiles]) list[0].accountId = 'AB'.repeat(16); } };

Deno.test('#4692 a completed add stores its Worker, with the account of the run in lower case', () => setup(async f => {
  const { sent, end } = await addOf(f, identity);
  assert.equal(end.state, 'completed');
  assert.deepEqual(site(f), rowNamed('ab'.repeat(16)));
  assert.deepEqual(drops(f), []);
  // No public reply, result or audit row holds it, or the add ID of the row.
  const told = JSON.stringify([sent, end, f.rows('operations').map(row => row.result), f.rows('audit')]);
  for (const value of [WORKER, NONCE, 'ab'.repeat(16), 'add_id', 'worker']) assert.ok(!told.includes(value), value);
}, upper));

Deno.test('#4692 a reply with no identity is not a drop, and an add that did not complete writes none', () => setup(async f => {
  const none = await addOf(f, undefined);
  assert.equal(none.end.state, 'completed');
  assert.deepEqual(site(f), bare);
  const partial = await addOf(f, identity, { code: 1, name: 'shop' });
  assert.equal(partial.end.state, 'partial');
  assert.deepEqual(site(f, 'shop'), { ...bare, state: 'pending' });
  assert.deepEqual(drops(f), []);
}));

for (const [label, code, found] of [
  ['another member', 'member', { ...identity, accountId: 'canary' }],
  ['a missing member', 'member', { workerId: WORKER }],
  ['a Worker id of another form', 'form', { ...identity, workerId: 'canary' }],
  ['a nonce of another form', 'form', { ...identity, nonce: 'canary' }],
  ['a nonce in capitals', 'form', { ...identity, nonce: 'A'.repeat(20) }],
  ['a Worker id in a list', 'form', { ...identity, workerId: [WORKER] }],
  ['no object', 'form', 'canary'],
  ['a null', 'form', null],
]) {
  Deno.test('#4692 ' + label + ' gives no identity, the add completes and one fixed word is logged', () => setup(async f => {
    const { end } = await addOf(f, found);
    assert.equal(end.state, 'completed');
    assert.deepEqual(site(f), bare);
    assert.deepEqual(drops(f), [line(code)]);
    assert.ok(!JSON.stringify(f.logged).includes('canary'));
  }));
}

const give = (f, tenant, name, worker) => () => f.db.prepare(
  'UPDATE sites SET account_id = ?, worker_name = ?, worker_id = ? WHERE tenant = ? AND id = ?')
  .run('1'.repeat(32), name, worker, tenant, tenant === 'a' ? name : 'other');

Deno.test('#4692 a Worker that another live site has is dropped as in use', () => setup(async f => {
  await f.store.sites.add({ claimId: id(), actor: 'op', tenant: 'b', site: 'other' });
  give(f, 'b', 'elsewhere', WORKER)();
  const { end } = await addOf(f, identity);
  assert.equal(end.state, 'completed');
  assert.deepEqual(site(f), bare);
  assert.deepEqual(drops(f), [line('in_use')]);
}));

Deno.test('#4692 a row that has another identity is dropped as not first', () => setup(async f => {
  const { end } = await addOf(f, identity, { before: give(f, 'a', 'blog', '7'.repeat(32)) });
  assert.equal(end.state, 'completed');
  assert.equal(site(f).worker_id, '7'.repeat(32));
  assert.deepEqual(drops(f), [line('not_first')]);
}));

// A store with one method of one part changed.
const changed = (part, method, make) => store => ({ ...store, [part]: { ...store[part], [method]: make(store[part][method], store) } });

Deno.test('#4692 a row that cannot be read back is dropped as not read', () => setup(async f => {
  const { end } = await addOf(f, identity);
  assert.equal(end.state, 'completed');
  assert.deepEqual(drops(f), [line('not_read')]);
}, { wrap: changed('sites', 'identity', () => () => Promise.reject(new Error('canary read'))) }));

// The first `count` finishes that carry an identity find the store unavailable.
const away = (count, seen) => changed('operations', 'finish', finish => send => {
  seen.push('identity' in send);
  return 'identity' in send && seen.filter(Boolean).length <= count ? Promise.resolve({ kind: 'unavailable' }) : finish(send);
});

for (const [count, sends, left, words] of [
  [1, [true, true], rowNamed('1'.repeat(32)), []],
  [2, [true, true, false], bare, [line('not_read')]],
]) {
  const seen = [];
  Deno.test('#4692 a finish that is unavailable ' + count + ' times with the identity is sent ' + sends.length + ' times', () => setup(async f => {
    const { end } = await addOf(f, identity);
    assert.equal(end.state, 'completed');
    assert.deepEqual(seen, sends);
    assert.deepEqual(site(f), left);
    assert.deepEqual(drops(f), words);
  }, { wrap: away(count, seen) }));
}

// The store says unavailable two times. It commits the second copy before the next call.
const late = changed('operations', 'finish', finish => {
  let count = 0;
  return async send => {
    if (!('identity' in send) || count >= 2) return finish(send);
    if (++count === 2) await finish(send);
    return { kind: 'unavailable' };
  };
});

Deno.test('#4692 an identity that an unavailable copy stored is not logged as dropped', () => setup(async f => {
  const { end } = await addOf(f, identity);
  assert.equal(end.state, 'completed');
  // The row shows completed before the run has sent its last finish.
  await f.service.stop();
  assert.deepEqual(site(f), rowNamed('1'.repeat(32)));
  assert.deepEqual(drops(f), []);
}, { wrap: late }));

Deno.test('#4692 a constraint error in the identity write never cancels the add', () => setup(async f => {
  f.db.exec("CREATE TRIGGER pf_forced BEFORE UPDATE OF worker_id ON sites BEGIN SELECT RAISE(ABORT, 'constraint forced'); END");
  const { end } = await addOf(f, identity);
  assert.equal(end.state, 'completed');
  assert.deepEqual(site(f), bare);
  assert.deepEqual(drops(f), [line('not_read')]);
}));

// A late finish: the run ended, and the outcome is stored by a later look (follow).
const atOnce = { add: { ...switches, wait: async () => {} } };
// The store gives no result for the first finish. With `stores`, it did store it.
const lost = stores => {
  let first = true;
  return changed('operations', 'finish', finish => async send => {
    if (!first) return finish(send);
    first = false;
    if (stores) await finish(send);
    return { kind: 'unknown' };
  });
};
for (const [label, stores] of [['that a later look stores', false], ['that was stored with a lost reply', true]]) {
  Deno.test('#4692 a finish ' + label + ' checks its identity too', () => setup(async f => {
    await f.store.sites.add({ claimId: id(), actor: 'op', tenant: 'b', site: 'other' });
    give(f, 'b', 'elsewhere', WORKER)();
    const { end } = await addOf(f, identity);
    assert.equal(end.state, 'completed');
    await until(() => drops(f).length);
    assert.deepEqual(drops(f), [line('in_use')]);
    assert.ok(f.logged.includes('pagefeather management: add_finish_not_stored'));
  }, { ...atOnce, wrap: lost(stores) }));
}

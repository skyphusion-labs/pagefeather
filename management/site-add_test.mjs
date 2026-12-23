// The site add of the local management service (#4328): the executor side of the MUSTs
// of the threat model. The CLI is a fixture. No test calls a provider.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { issueToken } from './auth.mjs';
import { actions } from './actions.mjs';
import { ADD_COMMAND, COMMANDS, PREFLIGHT_COMMAND, checkAddArgv, commandService, liveCommands } from './commands.mjs';
import { spawnCount } from './execution.mjs';
import { fixturePackage, metadata, nodePath } from './fixtures/command-fixture.mjs';
import { SITE_ADD_VAR, holdStore, localCommands, openSiteAdds, stopService } from './hosts/local.mjs';
import { addResult } from './public-result.mjs';
import { migrateStore } from './schema.mjs';
import { addPaths } from './site-add-paths.mjs';
import { BUNDLE_FILES, SITE_ADD_TIMEOUT, addOutcome, bundlePin, configRevision, siteAddService } from './site-add.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore, newClaimId } from './store.mjs';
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
async function setup(body, { document = addMetadata, add = switches, change, wrap } = {}) {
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
    const options = { packageRoot: dir, version: '0.6.0', node, workDir: work, preflight: true, sites: [], profiles,
      environment: values, log: line => logged.push(line), add: add ? { ...add, profiles: addProfiles } : undefined };
    const commands = await commandService(options);

    const path = join(data, 'store.sqlite');
    const db = new DatabaseSync(path);
    databases.push(db);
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
  'add_token_shared: the value of a preflight token': ({ values }) => { values.WRITE_A = values.READ_A; },
  'add_token_shared: the value of another write token': ({ values }) => { values.WRITE_A = values.WRITE_B; },
  'add_token_missing: no value': ({ values }) => { delete values.WRITE_A; },
  'add_profile_disagrees: another account': ({ addProfiles }) => { addProfiles[0].accountId = account('9'); },
  'add_profile_disagrees: another state folder': ({ addProfiles }) => { addProfiles[0].stateDir = addProfiles[1].stateDir; },
  'add_write_root_shared: one root for two tenants': ({ addProfiles }) => { addProfiles[0].writeRoot = addProfiles[1].writeRoot; },
  'add_preflight_profile_missing: no preflight profile': ({ profiles }) => { profiles.shift(); },
  'add_profile_invalid: another field': ({ addProfiles }) => { addProfiles[0].token = 'x'; },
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
  const declared = BUNDLE_FILES * LIMITS.fileMs + 4 * READBACK_BOUND_MS + INSTALL_HTTP_BUDGET_MS;
  assert.equal(declared, 1800000);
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
    await until(() => existsSync(keep));
    assert.equal(readFileSync(keep, 'utf8'), 'reply\n');
    assert.equal(statSync(keep).mode & 0o777, 0o600);
    assert.equal((await child.status).code, 0);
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

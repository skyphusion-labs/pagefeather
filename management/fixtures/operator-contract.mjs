// The operator command suite (#3867): one list of cases for local SQLite, D1 and Bunny Database.
// Each command goes through "pagefeather manage" (runManage) and the shipped store driver of its
// store. ../operator-suite_test.mjs runs it offline, and
// ../race/operator.mjs runs it live.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actions, siteAddRequest, tenantActions } from '../actions.mjs';
import { tokenDigest } from '../auth.mjs';
import { runManage } from '../install/command.mjs';
import { LOSS_WINDOW_MS } from '../install/operator.mjs';
import { loadRecord, newRecord, saveRecord } from '../install/record.mjs';
import { hostedStore } from '../install/store-ops.mjs';
import { managementStore, newClaimId } from '../store.mjs';

// Each table of the schema, so that a new table cannot be left out. The names come from schema.sql and not
// from the store: D1 has tables of its own that refuse a read.
export const TABLES = Object.freeze([...readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
  .matchAll(/^CREATE TABLE IF NOT EXISTS (\w+)/gm)].map(match => match[1]));
const ADMIN = 'https://wp.example.com';
// The check of this table refuses the value, so the database must undo the whole transaction.
const BROKEN = Object.freeze({ sql: 'INSERT INTO write_guard (ok) VALUES (?)', params: Object.freeze([0]) });
const SUITE_HOST = 'operator-suite.invalid';

// One injected fault at a time. 'lose': the reply says done and nothing is sent. 'fail': the batch
// gets a last statement that the database refuses. 'watch': nothing. Each batch is recorded.
function tap(driver, state) {
  return {
    work: driver.work,
    read: statement => driver.read(statement),
    async atomic(statements) {
      state.batches.push(statements.map(({ sql }) => sql));
      if (state.mode === 'lose') { state.mode = null; return statements.map(() => ({ changes: 1 })); }
      return driver.atomic(state.mode === 'fail' ? [...statements, BROKEN] : statements);
    },
  };
}

// A local store file, made by "manage install". The caller gives an empty directory and the driver opener.
export async function localTarget({ directory, sqlite, port = 8799 }) {
  const record = directory + '/record.json', state = { mode: null, batches: [] };
  const lines = [];
  const code = await runManage(['install', '--port', String(port), '--accept-host-name', 'localhost', '--provider', 'local',
    '--record', record], {}, { out: line => lines.push(line) }, { terminal: true });
  assert.equal(code, 0, 'local install');
  const db = sqlite.open(loadRecord(record).storePath);
  const open = async () => tap(sqlite.driver(db), state);
  return { provider: 'local', record, env: {}, state, open, close: () => db.close(),
    // The command opens the store file itself. Only an injected fault needs the other way in.
    deps: () => state.mode ? { openDriver: async () => ({ driver: await open() }) } : {} };
}

// A hosted database that exists and is empty. The record is the one that "manage install" leaves, with
// the database step only: the operator commands need no deployed service. wrap: what the caller puts
// around each shipped driver.
export async function hostedTarget({ provider, directory, databaseId, account, key, fetchImpl, wrap = driver => driver, now }) {
  const record = directory + '/record.json', state = { mode: null, batches: [] };
  const through = shipped => ({ ...shipped, open: options => tap(wrap(shipped.open(options)), state) });
  const { d1Driver, D1_WRITES_ENABLED } = await import('../d1-driver.mjs');
  const { bunnyDriver, BUNNY_WRITES_ENABLED } = await import('../bunny-driver.mjs');
  const store = hostedStore({ fetchImpl, ...(now && { now }), drivers: {
    cloudflare: through({ open: d1Driver, writes: D1_WRITES_ENABLED }),
    bunny: through({ open: bunnyDriver, writes: BUNNY_WRITES_ENABLED }) } });
  const access = provider === 'cloudflare' ? { provider, account, databaseId, token: key }
    : { provider, databaseId, key, issuing: () => {} };
  const made = { ...newRecord({ provider, account: provider === 'cloudflare' ? account : null, origin: 'https://' + SUITE_HOST }),
    hostAccepted: SUITE_HOST };
  made.steps.database = { state: 'created', id: databaseId, name: made.name };
  await store.setup(access, { storeId: made.storeId, generation: made.generation });
  made.store.setUp = true;
  saveRecord(record, made);
  const env = provider === 'cloudflare' ? { CLOUDFLARE_API_TOKEN: key, CLOUDFLARE_ACCOUNT_ID: account } : { BUNNYNET_API_KEY: key };
  return { provider, record, env, state, open: async () => (await store.open(access)).driver, close: () => {},
    deps: () => ({ store, fetchImpl }) };
}

// pause: what a wait of the command does. The waits are recorded, so a case can read them.
function world(target, pause) {
  const { record, state, provider } = target;
  const manageProvider = provider;
  async function run(args, { mode = null } = {}) {
    const lines = [], waits = [];
    let code, message = '';
    state.mode = mode;
    state.batches.length = 0;
    try {
      code = await runManage([...args, '--provider', manageProvider, '--record', record], target.env, { out: line => lines.push(line) },
        { terminal: true, actor: 'suite', sleep: async ms => { waits.push(ms); await pause(ms); }, ...target.deps() });
    } catch (error) { code = error.exitCode ?? 1; message = error.message; }
    finally { state.mode = null; }
    return { code, message, waits, text: lines.join('\n'), batches: [...state.batches] };
  }
  const read = async (sql, params = []) => (await (await target.open()).read({ sql, params })).rows;
  const rows = async () => {
    // The names of the tables too, so that a table that appears or goes is a change. Not the provider's own.
    const all = [await read("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '!_cf!_%' ESCAPE '!' ORDER BY name")];
    for (const table of TABLES) all.push(await read(`SELECT * FROM ${table} ORDER BY rowid`));
    return JSON.stringify(all);
  };
  const store = async () => {
    const { storeId, generation } = loadRecord(record);
    return managementStore(await target.open(), { storeId, generation });
  };
  return { provider, record, run, read, rows, store, driver: target.open };
}

// No message of a failed case holds the output of a command: it can hold a token or a link.
const want = (condition, message) => assert.ok(condition, message);
async function done(w, args, options) {
  const result = await w.run(args, options);
  want(result.code === 0, `${args.slice(0, 2).join(' ')}: exit ${result.code} ${result.message}`);
  return result;
}
async function refused(w, args, pattern) {
  const result = await w.run(args);
  want(result.code === 2 && pattern.test(result.message), `${args.slice(0, 2).join(' ')}: not the refusal, exit ${result.code}`);
}
const at = site => ['--tenant', 't', '--site', site];
const grantOf = action => ['--principal', 'p', '--action', action];
const listed = async (w, site, pattern) => pattern.test((await done(w, ['list', ...at(site)])).text);
// A removal waits for the loss window and reads back on Bunny Database, and only there (N9).
const waited = (w, result) => assert.deepEqual(result.waits, w.provider === 'bunny' ? [LOSS_WINDOW_MS] : []);

async function enrolled(w, site) {
  await done(w, ['site', 'add', ...at(site)]);
  await done(w, ['enroll', ...at(site), '--admin-origin', ADMIN]);
  return site;
}
async function token(w, extra = []) {
  const { text } = await done(w, ['rotate', '--tenant', 't', '--principal', 'p', ...extra]);
  const id = /token id: ([0-9a-f]{64})/.exec(text)?.[1], secret = /valid 30 days\): (\S+)/.exec(text)?.[1];
  want(id && secret && tokenDigest(secret) === id, 'rotate: no token and id in the output');
  return { id, secret };
}
// A pending passkey, as the registration route makes it, on a link that the command printed.
async function pending(w, site) {
  const { text } = await done(w, ['passkey', 'link', ...at(site), '--principal', 'p']);
  const secret = text.split('#')[1];
  want(secret, 'passkey link: no link in the output');
  const linkDigest = tokenDigest(secret), challengeDigest = tokenDigest('challenge' + secret);
  const store = await w.store();
  want((await store.challenges.issue({ claimId: newClaimId(), actor: 'host', tenant: 't', site, purpose: 'register',
    digest: challengeDigest, linkDigest, ttl: 60000 })).kind === 'won', 'host: no registration challenge');
  const credential = 'credential-' + site;
  want((await store.passkeys.register({ claimId: newClaimId(), tenant: 't', site, linkDigest, challengeDigest,
    credentialId: credential, publicKey: 'public-key-' + site, signCount: 0, backupEligible: false, backupState: false,
    ttl: 600000 })).kind === 'won', 'host: the registration was not stored');
  const [row] = await w.read('SELECT id, short_code FROM pending_registrations WHERE credential_id = ?', [credential]);
  want(row, 'host: no pending row');
  return { id: row.id, code: row.short_code, credential, secret };
}
const accept = (site, { id, code }) => ['passkey', 'accept', ...at(site), '--id', id, '--code', code];

// The check of "grant add". The seeded failure runs this same check on a store that loses the write.
async function grantAdded(w, site, mode) {
  await done(w, ['grant', 'add', ...at(site), ...grantOf('sites.write')], { mode });
  want(await listed(w, site, /grant p sites\.write: this site/), 'grant add: list does not show the grant');
}

export const CASES = Object.freeze([
  ['tenant, principal and site add', async w => {
    await done(w, ['tenant', 'add', '--tenant', 't']);
    await done(w, ['principal', 'add', '--tenant', 't', '--principal', 'p']);
    await done(w, ['site', 'add', ...at('base')]);
    await refused(w, ['tenant', 'add', '--tenant', 't'], /there already/);
  }],
  ['site list', async w => {
    await done(w, ['site', 'add', ...at('listed')]);
    const lines = (await done(w, ['site', 'list', '--tenant', 't'])).text.split('\n');
    assert.deepEqual(lines, ['site base not confirmed', 'site listed not confirmed']);
  }],
  ['enroll', async w => {
    await enrolled(w, 'enroll');
    want(await listed(w, 'enroll', /enrollment: active, https:\/\/wp\.example\.com, revision 1/), 'enroll: list does not show it');
  }],
  ['policy', async w => {
    await done(w, ['site', 'add', ...at('policy')]);
    await done(w, ['policy', ...at('policy'), '--self-confirm', 'yes']);
    want(/self_confirm = 1 \(revision 1\)/.test((await done(w, ['policy', ...at('policy')])).text), 'policy: yes was not read back');
    want(/WARNING/.test((await done(w, ['policy', ...at('policy'), '--self-confirm', 'no'])).text), 'policy: no warning for "no"');
    want(/self_confirm = 0 \(revision 2\)/.test((await done(w, ['policy', ...at('policy')])).text), 'policy: no was not read back');
  }],
  ['suspend', async w => {
    await enrolled(w, 'suspend');
    waited(w, await done(w, ['suspend', ...at('suspend')]));
    want(await listed(w, 'suspend', /enrollment: suspended, .*revision 2/), 'suspend: list does not show it');
  }],
  ['resume', async w => {
    await enrolled(w, 'resume');
    await refused(w, ['resume', ...at('resume')], /not suspended/);
    await done(w, ['suspend', ...at('resume')]);
    await done(w, ['resume', ...at('resume')]);
    want(await listed(w, 'resume', /enrollment: active, .*revision 3/), 'resume: list does not show it');
  }],
  ['grant add', async w => {
    await done(w, ['site', 'add', ...at('grant')]);
    await grantAdded(w, 'grant', null);
    await refused(w, ['grant', 'add', ...at('grant'), ...grantOf('sites.write')], /there already/);
  }],
  ['grant remove', async w => {
    await done(w, ['site', 'add', ...at('ungrant')]);
    await grantAdded(w, 'ungrant', null);
    waited(w, await done(w, ['grant', 'remove', ...at('ungrant'), ...grantOf('sites.write')]));
    want(!await listed(w, 'ungrant', /grant p sites\.write: this site/), 'grant remove: the grant is still listed');
  }],
  // One person holds one action on a site and on the tenant: two grants (#4246, #4252).
  ['grant for the tenant only', async w => {
    await done(w, ['site', 'add', ...at('both')]);
    const onTenant = ['--tenant', 't', '--tenant-only', ...grantOf(actions.siteRead)];
    const onSite = [...at('both'), ...grantOf(actions.siteRead)];
    const ofTenant = /grant p sites\.read: the tenant/, ofSite = /grant p sites\.read: this site/;
    await done(w, ['grant', 'add', ...onSite]);
    await done(w, ['grant', 'add', ...onTenant]);
    want(await listed(w, 'both', ofTenant), 'grant for the tenant: list does not show it as the tenant');
    want(await listed(w, 'both', ofSite), 'grant for the tenant: list does not show the grant of the site');
    waited(w, await done(w, ['grant', 'remove', ...onTenant]));
    want(!await listed(w, 'both', ofTenant), 'grant for the tenant: it is still listed after its removal');
    want(await listed(w, 'both', ofSite), 'grant for the tenant: its removal took the grant of the site');
    // The other direction.
    await done(w, ['grant', 'add', ...onTenant]);
    waited(w, await done(w, ['grant', 'remove', ...onSite]));
    want(!await listed(w, 'both', ofSite), 'grant of the site: it is still listed after its removal');
    want(await listed(w, 'both', ofTenant), 'grant of the site: its removal took the grant for the tenant');
  }],
  // The two actions of a site add (#4410): given by the command, for the tenant only, and then
  // one person submits an add and another one approves it. These are the store calls of the routes.
  ['grant for a site add', async w => {
    await done(w, ['principal', 'add', '--tenant', 't', '--principal', 'lead']);
    const tokens = {};
    for (const principal of ['p', 'lead']) {
      const { text } = await done(w, ['rotate', '--tenant', 't', '--principal', principal]);
      tokens[principal] = tokenDigest(/valid 30 days\): (\S+)/.exec(text)[1]);
    }
    for (const action of tenantActions) {
      await refused(w, ['grant', 'add', ...at('base'), ...grantOf(action)], /Use --tenant-only/);
    }
    const give = (principal, action, change = 'add') =>
      done(w, ['grant', change, '--tenant', 't', '--tenant-only', '--principal', principal, '--action', action]);
    await give('p', actions.siteAdd);
    await give('p', actions.siteAddApprove);
    await give('lead', actions.siteAddApprove);
    for (const [principal, action] of [['p', actions.siteAdd], ['p', actions.siteAddApprove], ['lead', actions.siteAddApprove]]) {
      want(await listed(w, 'base', new RegExp(`grant ${principal} ${action.replaceAll('.', '\\.')}: the tenant`)),
        'grant for a site add: list does not show ' + action);
    }
    const { storeId, generation } = loadRecord(w.record);
    const store = managementStore(await w.driver(), { storeId, generation, commands: ['site-add'] });
    const operationId = newClaimId();
    const { kind } = await store.operations.submit({ claimId: operationId, tenant: 't', site: 'added', key: 'suite-add',
      request: siteAddRequest('added'), action: actions.siteAdd, requesterDigest: tokens.p, ttl: 600000 });
    // The Bunny Database driver permits the test change only, so it takes no add.
    if (w.provider === 'bunny') want(kind === 'unsupported', 'grant for a site add: Bunny Database took an add');
    else {
      want(kind === 'won', 'grant for a site add: the add was not stored');
      const { digest } = await store.operations.getAdd({ tenant: 't', operationId, callerDigest: tokens.p });
      const approve = async principal => (await store.approvals.issue({ claimId: newClaimId(), tenant: 't', site: 'added',
        operationId, approverDigest: tokens[principal], configRevision: 'suite', ttl: 60000, digest })).kind;
      want(await approve('p') === 'refused', 'grant for a site add: a person approved its own add');
      want(await approve('lead') === 'won', 'grant for a site add: the second person could not approve');
    }
    await give('p', actions.siteAdd, 'remove');
  }],
  ['token issue', async w => {
    const { id, secret } = await token(w);
    want(await listed(w, 'base', new RegExp(`token ${id}: p, not revoked`)), 'token issue: list does not show it');
    want(!(await w.rows()).includes(secret), 'token issue: the store holds the secret');
  }],
  ['token rotate', async w => {
    const old = await token(w);
    const next = await token(w, ['--token-id', old.id]);
    want(await listed(w, 'base', new RegExp(`token ${old.id}: p, revoked`)), 'token rotate: the old token is not revoked');
    want(await listed(w, 'base', new RegExp(`token ${next.id}: p, not revoked`)), 'token rotate: the new token is not live');
  }],
  ['token revoke', async w => {
    const { id } = await token(w);
    const revoke = ['revoke', '--tenant', 't', '--token-id', id];
    waited(w, await done(w, revoke));
    want(await listed(w, 'base', new RegExp(`token ${id}: p, revoked`)), 'token revoke: list does not show it');
    await refused(w, revoke, /no live token/);
  }],
  ['passkey link', async w => {
    await enrolled(w, 'link');
    const count = async () => (await w.read('SELECT count(*) AS n FROM registration_links'))[0].n;
    const before = await count();
    const [heading, link] = (await done(w, ['passkey', 'link', ...at('link'), '--principal', 'p'])).text.split('\n');
    want(heading === 'registration link (shown once, 10 minutes, one use):' && /#[\w-]{43}$/.test(link), 'passkey link: not the output');
    want(await count() === before + 1, 'passkey link: no link was stored');
    want(!(await w.rows()).includes(link.split('#')[1]), 'passkey link: the store holds the secret');
  }],
  ['passkey pending', async w => {
    await enrolled(w, 'pend');
    const made = await pending(w, 'pend');
    const { text } = await done(w, ['passkey', 'pending', ...at('pend')]);
    want(text.startsWith(`pending ${made.id}: p, `), 'passkey pending: the row is not shown');
    want(!text.includes(made.code), 'passkey pending: the short code was printed');
  }],
  ['passkey accept', async w => {
    await enrolled(w, 'accept');
    const made = await pending(w, 'accept');
    const wrong = { ...made, code: (made.code[0] === '0' ? '1' : '0') + made.code.slice(1) };
    await refused(w, accept('accept', wrong), /Refused/);
    waited(w, await done(w, accept('accept', made)));
    want(await listed(w, 'accept', /passkey credential-accept: p, enabled/), 'passkey accept: list does not show it');
  }],
  ['passkey revoke', async w => {
    await enrolled(w, 'unkey');
    const made = await pending(w, 'unkey');
    await done(w, accept('unkey', made));
    const revoke = ['passkey', 'revoke', ...at('unkey'), '--credential', made.credential];
    waited(w, await done(w, revoke));
    want(await listed(w, 'unkey', /passkey credential-unkey: p, revoked/), 'passkey revoke: list does not show it');
    await refused(w, revoke, /no passkey with this id, or it was revoked/);
  }],
  ['suspension stops a queued change', async w => {
    for (const suspend of [false, true]) {
      const site = suspend ? 'stopped' : 'runs';
      await enrolled(w, site);
      await done(w, ['policy', ...at(site), '--self-confirm', 'yes']);
      await done(w, ['grant', 'add', ...at(site), ...grantOf(actions.testChange)]);
      const { secret } = await token(w);
      const made = await pending(w, site);
      await done(w, accept(site, made));
      const store = await w.store();
      const where = { tenant: 't', site };
      const operationId = newClaimId(), challengeDigest = tokenDigest('confirm-' + operationId);
      const enrollment = await store.enrollments.get('t', site), policy = await store.policies.get('t', site);
      want((await store.operations.submit({ claimId: operationId, ...where, key: 'key-' + site,
        request: JSON.stringify({ command: 'test-change' }), action: actions.testChange, requesterDigest: tokenDigest(secret),
        ttl: 600000, changeId: 'change-' + site, enrollmentRevision: enrollment.revision,
        policyRevision: policy.revision })).kind === 'won', 'host: the change was not queued');
      want((await store.challenges.issue({ claimId: newClaimId(), actor: 'host', ...where, purpose: 'confirm',
        digest: challengeDigest, operationId, ttl: 120000 })).kind === 'won', 'host: no confirm challenge');
      if (suspend) await done(w, ['suspend', ...at(site)]);
      const { kind } = await (await w.store()).challenges.confirm({ claimId: newClaimId(), ...where, operationId,
        challengeDigest, credentialId: made.credential, signCount: 1, backupState: false });
      want(kind === (suspend ? 'refused' : 'won'), `confirm after ${suspend ? '' : 'no '}suspension: ${kind}`);
      const { state } = await (await w.store()).operations.get('t', site, operationId);
      want(state === (suspend ? 'queued' : 'running'), `the change is ${state}`);
    }
  }],
  ['a refusal writes nothing', async w => {
    await done(w, ['site', 'add', ...at('refuse')]);
    const before = await w.rows();
    await refused(w, ['enroll', ...at('absent'), '--admin-origin', ADMIN], /no such tenant and site/);
    await refused(w, ['suspend', ...at('refuse')], /no enrollment/);
    await refused(w, ['grant', 'remove', ...at('refuse'), ...grantOf('sites.write')], /no such grant/);
    await refused(w, ['principal', 'add', '--tenant', 'absent', '--principal', 'p'], /does not exist/);
    await refused(w, ['rotate', '--tenant', 't', '--principal', 'absent'], /does not exist/);
    await refused(w, ['revoke', '--tenant', 't', '--token-id', '0'.repeat(64)], /no live token/);
    await refused(w, ['passkey', 'link', ...at('refuse'), '--principal', 'p'], /no active enrollment/);
    want(await w.rows() === before, 'a refused command changed the store');
  }],
  // N12. The database refuses the last statement of the batch, so it must undo the audit row and the change.
  ['the audit row is in the same transaction as the change', async w => {
    await enrolled(w, 'audit');
    const audits = async () => (await w.read('SELECT count(*) AS n FROM audit'))[0].n;
    for (const args of [['suspend', ...at('audit')], ['policy', ...at('audit'), '--self-confirm', 'yes'],
      ['grant', 'add', ...at('audit'), ...grantOf('sites.write')], ['rotate', '--tenant', 't', '--principal', 'p']]) {
      const name = args.slice(0, 2).join(' ').replace(/ --.*/, '');
      const before = await w.rows(), count = await audits();
      const broken = await w.run(args, { mode: 'fail' });
      want(broken.code !== 0, `${name}: exit 0 although the transaction failed`);
      want(await w.rows() === before, `${name}: a failed transaction left a change`);
      // 'watch' injects nothing. It only records the batches, also on a local store.
      const kept = await done(w, args, { mode: 'watch' });
      want(kept.batches.length === 1 && kept.batches[0][0].startsWith('INSERT INTO audit') && kept.batches[0].length > 2,
        `${name}: not one batch with the audit row first`);
      want(await audits() === count + 1 && await w.rows() !== before, `${name}: the control stored no change and audit row`);
    }
  }],
  // N9. Only Bunny Database can lose a write that it reported, so only there does a removal read back.
  ['a removal that the store lost is "not confirmed" on Bunny Database', async w => {
    await enrolled(w, 'lost');
    await done(w, ['grant', 'add', ...at('lost'), ...grantOf('sites.write')]);
    const { id } = await token(w);
    const made = await pending(w, 'lost');
    for (const args of [accept('lost', made), ['passkey', 'revoke', ...at('lost'), '--credential', made.credential],
      ['revoke', '--tenant', 't', '--token-id', id], ['grant', 'remove', ...at('lost'), ...grantOf('sites.write')],
      ['suspend', ...at('lost')]]) {
      const name = args.slice(0, 2).join(' ').replace(/ --.*/, '');
      if (w.provider === 'bunny') {
        const lost = await w.run(args, { mode: 'lose' });
        want(lost.code === 3 && /not confirmed/.test(lost.text), `${name}: a lost write gave exit ${lost.code}`);
        waited(w, lost);
      }
      const kept = await done(w, args);
      want(!/not confirmed/.test(kept.text), `${name}: a kept write is not confirmed`);
      waited(w, kept);
    }
  }],
]);
export const CASE_NAMES = Object.freeze(CASES.map(([name]) => name));

// A store that loses a grant after it said that it stored it. The check of "grant add" must be red.
export const SEEDED = Object.freeze(['seeded: the store loses a grant', async w => {
  await done(w, ['site', 'add', ...at('seeded')]);
  await grantAdded(w, 'seeded', 'lose');
}]);
const SEEDED_RED = 'grant add: list does not show the grant';

const why = error => error instanceof assert.AssertionError ? error.message.split('\n')[0] : error.name;

// scrub: what each cause of a failed case goes through before it is printed or kept.
export async function runSuite(target, { cases = CASES, seeded = SEEDED, log = () => {}, scrub = text => text,
  pause = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  const w = world(target, pause), results = [];
  for (const [name, body] of cases) {
    try { await body(w); results.push({ name, result: 'pass' }); }
    catch (error) { results.push({ name, result: 'fail', why: scrub(why(error)) }); }
    const { result, why: cause } = results.at(-1);
    log(`${result} ${name}${cause ? ': ' + cause : ''}`);
  }
  let red = false;
  try { await seeded[1](w); }
  catch (error) { red = why(error) === SEEDED_RED; }
  log(`${seeded[0]}: ${red ? 'red, as expected' : 'NOT RED. The run is not valid'}`);
  // The run is complete only with each case of the list, by name and in order.
  const complete = results.map(row => row.name).join('\n') === CASE_NAMES.join('\n');
  log(`cases executed: ${results.length} of ${CASE_NAMES.length}`);
  const verdict = !red ? 'not valid' : complete && results.every(row => row.result === 'pass') ? 'pass' : 'fail';
  return { verdict, store: target.provider, executed: results.length, listed: CASE_NAMES.length, cases: results,
    control: { verdict: red ? 'red, as expected' : 'not red' }, cause: null };
}

// The contract suite. Each adapter runs these same cases with no change:
//   contractCases[name](await open())
// open() resolves to { driver, reopen, close } on a new, empty database that has
// schema.sql. reopen() gives a second driver on the same database, or the same
// driver if the provider has no connection. The cases use only the driver.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { actions, requiredAction, siteAddRequest, testChangeRequest as testRequest, tenantActions } from './actions.mjs';
import { issueToken } from './auth.mjs';
import { authorize } from './authorize.mjs';
import { authStore } from './sql-store.mjs';
import { StoreError, WORK } from './store-driver.mjs';
import { EXPIRED_BATCH, MAX_LIVE_CHALLENGES, MAX_QUEUED_OPERATIONS, MAX_QUEUED_PER_PERSON, MAX_SUBMISSIONS,
  MAX_SUBMISSIONS_PER_PERSON, SUBMISSION_WINDOW, managementStore, newClaimId, shortCode, ADD_EVIDENCE } from './store.mjs';

export const schemaText = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
export const digestOf = seed => issueToken(seed).digest;
export const id = newClaimId;
export const TTL = 60000;
export const site = { tenant: 't', site: 's' };
export const writeRequest = JSON.stringify({ command: 'write', value: 1 });

// Change stored rows directly, for example to move an expiry time.
export const raw = (f, sql, ...params) => f.driver.atomic([{ sql, params }]);
export const rows = async (f, sql, ...params) => (await f.driver.read({ sql, params })).rows;
const PAST = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - 1000";
export const kind = async (promise, expected, message = 'expected ' + expected) => {
  const result = await promise;
  assert.equal(result.kind, expected, message);
  return result;
};

// A driver that runs fn once, just before the next write reaches the database.
export function beforeNextWrite(driver, fn) {
  let pending = true;
  return { ...driver, async atomic(statements) {
    if (pending) { pending = false; await fn(); }
    return driver.atomic(statements);
  } };
}

// The same database with no limit on the work. Many cases check SQL rules for
// work that a limited driver refuses. The cases of N9 check the limit.
const lifted = driver => ({ ...driver, work: WORK.any });
const unlimited = f => ({ ...f, store: f.using(lifted(f.driver)) });
const testChangeOnly = f => ({ ...f, store: f.using({ ...f.driver, work: WORK.testChange }) });
const anyWork = host => ({ ...host, driver: lifted(host.driver), reopen: async () => lifted(await host.reopen()) });

export async function setup(host, create = managementStore) {
  const { driver } = host;
  const identity = { storeId: 'store-1', generation: 1, commands: ['site-add'] };
  const store = create(driver, identity);
  await kind(store.writers.initialize({ claimId: id(), actor: 'op' }), 'won');
  for (const [tenant, sites] of [['t', ['s', 's2']], ['u', ['s']]]) {
    await kind(store.tenants.add({ claimId: id(), actor: 'op', tenant }), 'won');
    for (const principal of ['dev', 'lead']) {
      await kind(store.principals.add({ claimId: id(), actor: 'op', tenant, principal }), 'won');
    }
    for (const site of sites) await kind(store.sites.add({ claimId: id(), actor: 'op', tenant, site }), 'won');
  }
  const f = { ...host, store, create, identity, dev: issueToken(), lead: issueToken(), stranger: issueToken() };
  for (const [tenant, principal, token] of [['t', 'dev', f.dev], ['t', 'lead', f.lead], ['u', 'lead', f.stranger]]) {
    await kind(store.tokens.issue({ claimId: id(), actor: 'op', tenant, principal, digest: token.digest, ttl: 3600000 }), 'won');
  }
  f.grant = (principal, action, where = site) => ({ claimId: id(), actor: 'op', principal, action, ...where });
  for (const grant of [f.grant('dev', actions.write), f.grant('dev', actions.testChange),
    f.grant('dev', actions.operationsRead), f.grant('lead', actions.approve),
    f.grant('lead', actions.approve, { tenant: 'u', site: 's' })]) {
    await kind(store.grants.add(grant), 'won');
  }
  await kind(store.enrollments.set({ claimId: id(), actor: 'op', ...site, adminOrigin: 'https://wp.example',
    state: 'active', expectedRevision: 0 }), 'won');
  await kind(store.policies.set({ claimId: id(), actor: 'op', ...site, selfConfirm: true, expectedRevision: 0 }), 'won');
  f.using = (driver, generation = 1) => create(driver, { ...identity, generation });
  return f;
}

export async function submitWrite(f, key = 'k', extra = {}) {
  const claimId = id();
  await kind(f.store.operations.submit({ claimId, ...site, key, request: writeRequest, action: actions.write,
    requesterDigest: f.dev.digest, ttl: TTL, ...extra }), 'won');
  return claimId;
}
// One more person of the tenant who can submit "write" on this site.
async function writer(f, principal, where = site) {
  const token = issueToken();
  await kind(f.store.principals.add({ claimId: id(), actor: 'op', tenant: where.tenant, principal }), 'won');
  await kind(f.store.tokens.issue({ claimId: id(), actor: 'op', tenant: where.tenant, principal, digest: token.digest, ttl: 3600000 }), 'won');
  await kind(f.store.grants.add(f.grant(principal, actions.write, where)), 'won');
  return token;
}
export async function approved(f, key, extra) {
  const operationId = await submitWrite(f, key, extra);
  const approvalId = id();
  await kind(f.store.approvals.issue({ claimId: approvalId, ...site, operationId, approverDigest: f.lead.digest,
    configRevision: 'c1', ttl: TTL }), 'won');
  return { ...site, operationId, approvalId, configRevision: 'c1' };
}
const testChange = (f, changeId, extra = {}) => ({ claimId: id(), ...site, key: 'key-' + changeId, request: testRequest,
  action: actions.testChange, requesterDigest: f.dev.digest, ttl: TTL, changeId, enrollmentRevision: 1,
  policyRevision: 1, ...extra });

// A site add (#4327). The request names the site of the operation.
const siteAdd = (f, name, extra = {}) => ({ claimId: id(), tenant: 't', site: name, key: 'add-' + name,
  request: siteAddRequest(name), action: actions.siteAdd, requesterDigest: f.dev.digest, ttl: TTL, ...extra });
// dev can submit an add and lead can approve it, each with a grant for the tenant only.
async function adders(host, create) {
  const f = await setup(anyWork(host), create);
  for (const [principal, action] of [['dev', actions.siteAdd], ['lead', actions.siteAddApprove]]) {
    await kind(f.store.grants.add(f.grant(principal, action, { tenant: 't', site: null })), 'won');
  }
  return f;
}
const addRow = async (f, operationId) => (await rows(f, 'SELECT * FROM operations WHERE id = ?', operationId))[0];
const siteState = async (f, name, tenant = 't') =>
  (await f.store.sites.list(tenant)).find(row => row.id === name)?.state ?? 'absent';
async function submitAdd(f, name, extra) {
  const submission = siteAdd(f, name, extra);
  await kind(f.store.operations.submit(submission), 'won', 'submit ' + name);
  return submission.claimId;
}
// The input of approvals.issue for one add, with the digest that the approver saw.
async function approveInput(f, operationId, extra = {}) {
  const row = await addRow(f, operationId);
  return { claimId: id(), tenant: row.tenant, site: row.site, operationId, approverDigest: f.lead.digest,
    configRevision: 'c1', ttl: TTL, digest: row.digest, ...extra };
}
async function approvedAdd(f, name, extra) {
  const input = await approveInput(f, await submitAdd(f, name, extra));
  await kind(f.store.approvals.issue(input), 'won', 'approve ' + name);
  return { tenant: input.tenant, site: name, operationId: input.operationId, approvalId: input.claimId, configRevision: 'c1' };
}
async function runningAdd(f, name, extra) {
  const input = await approvedAdd(f, name, extra);
  const { claimId: runClaimId } = await kind(f.store.operations.claim({ ...input, claimId: id() }), 'won', 'claim ' + name);
  return { actor: 'op', tenant: input.tenant, site: name, operationId: input.operationId, runClaimId };
}
const finishAdd = (f, run, state, steps, identity) => f.store.operations.finish({ ...run, claimId: id(), state,
  result: steps === null ? null : { steps }, ...(identity && { identity }) });
// The identity of a Worker that a completed add proved (#4692).
const ACCOUNT = 'a'.repeat(32), WORKER = 'b'.repeat(32), NONCE = 'c'.repeat(20);
const proven = { accountId: ACCOUNT, workerId: WORKER, nonce: NONCE };
const identityOf = async (f, name, tenant = 't') => (await rows(f,
  'SELECT account_id, worker_name, worker_id, nonce FROM sites WHERE tenant = ? AND id = ?', tenant, name))[0];
const written = name => ({ account_id: ACCOUNT, worker_name: name, worker_id: WORKER, nonce: NONCE });
const none = { account_id: null, worker_name: null, worker_id: null, nonce: null };
const confirmed = async (f, name) => (await f.store.sites.list('t')).find(row => row.id === name).confirmed;
const giveIdentity = (f, tenant, site, account, name, worker) => raw(f,
  'UPDATE sites SET account_id = ?, worker_name = ?, worker_id = ? WHERE tenant = ? AND id = ?', account, name, worker, tenant, site);
// A completed add of a new name, with an identity. Gives the identity of its row.
async function addWith(f, name, identity = proven) {
  const run = await runningAdd(f, name);
  await kind(finishAdd(f, run, 'completed', ['database'], identity), 'won', name);
  assert.equal(await siteState(f, name), 'active', 'the identity never cancels the add of ' + name);
  return identityOf(f, name);
}
const settleAdd = (f, { tenant, site, operationId }, state, evidence) =>
  f.store.operations.settle({ claimId: id(), actor: 'op', tenant, site, operationId, state, evidence });
// Each row of the store that a refused or unsupported call must leave as it is.
const unchanged = async (f, send, expected, message) => {
  const before = await everything(f);
  await kind(send(), expected, message);
  assert.equal(await everything(f), before, message);
};

export async function registerPasskey(f, principal, credentialId, publicKey = 'key_' + credentialId) {
  const linkDigest = digestOf(), challengeDigest = digestOf(), pendingId = id();
  await kind(f.store.passkeys.issueLink({ claimId: id(), actor: 'op', ...site, principal, digest: linkDigest, ttl: TTL }), 'won');
  await kind(f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'register', digest: challengeDigest,
    linkDigest, ttl: TTL }), 'won');
  const input = { claimId: pendingId, ...site, linkDigest, challengeDigest, credentialId, publicKey, signCount: 0,
    backupEligible: true, backupState: false, ttl: TTL };
  await kind(f.store.passkeys.register(input), 'won');
  return { input, pendingId, code: await shortCode(publicKey) };
}
async function enabledPasskey(f, principal, credentialId) {
  const { pendingId, code } = await registerPasskey(f, principal, credentialId);
  await kind(f.store.passkeys.accept({ claimId: id(), actor: 'op', ...site, pendingId, code }), 'won');
  return credentialId;
}
// A queued test change with a passkey and a challenge that can confirm it.
export async function confirmable(f, changeId = 'c1', purpose = 'confirm', principal = 'dev') {
  const credentialId = 'cred_' + changeId;
  await enabledPasskey(f, principal, credentialId);
  const submission = testChange(f, changeId);
  await kind(f.store.operations.submit(submission), 'won');
  const challengeDigest = digestOf();
  await kind(f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose, digest: challengeDigest,
    operationId: submission.claimId, ttl: TTL }), 'won');
  return { ...site, operationId: submission.claimId, challengeDigest, credentialId, signCount: 1, backupState: true };
}
const stateOf = async (f, operationId) => (await f.store.operations.get('t', 's', operationId)).state;
const usedBy = async (f, digest) => (await rows(f, 'SELECT used_claim FROM challenges WHERE digest = ?', digest))[0].used_claim;

// Every change of authority that must stop a claim, as one direct statement.
const withdrawals = {
  'requester token revoked': "UPDATE tokens SET revoked_at = 1 WHERE principal = 'dev'",
  'requester token expired': 'UPDATE tokens SET expires_at = ' + PAST + " WHERE principal = 'dev'",
  'requester grant removed': "DELETE FROM grants WHERE principal = 'dev'",
  'writer paused': "UPDATE writer_authority SET phase = 'paused'",
  'writer generation raised': 'UPDATE writer_authority SET generation = 2',
  'operation expired': 'UPDATE operations SET expires_at = ' + PAST,
  'operation cancelled': "UPDATE operations SET state = 'cancelled'",
};
const approvalWithdrawals = {
  ...withdrawals,
  'approver token revoked': "UPDATE tokens SET revoked_at = 1 WHERE principal = 'lead'",
  'approver token expired': 'UPDATE tokens SET expires_at = ' + PAST + " WHERE principal = 'lead'",
  'approver grant removed': "DELETE FROM grants WHERE principal = 'lead'",
  'approval expired': 'UPDATE approvals SET expires_at = ' + PAST,
  'approval used': 'UPDATE approvals SET consumed_at = 1',
};
const passkeyWithdrawals = {
  ...withdrawals,
  'enrollment suspended': "UPDATE enrollments SET state = 'suspended', revision = 2",
  'enrollment revision moved': 'UPDATE enrollments SET revision = 2',
  'policy revision moved': 'UPDATE policies SET revision = 2',
  'policy needs a second person': 'UPDATE policies SET self_confirm = 0',
  'passkey grant removed': "DELETE FROM grants WHERE principal = 'lead'",
  'passkey disabled': 'UPDATE passkeys SET enabled = 0',
  'challenge expired': 'UPDATE challenges SET expires_at = ' + PAST,
  'challenge used': "UPDATE challenges SET used_claim = 'other' WHERE purpose = 'confirm'",
  'challenge for another purpose': "UPDATE challenges SET purpose = 'refuse' WHERE purpose = 'confirm'",
  'challenge for another change': "UPDATE challenges SET change_digest = 'other' WHERE purpose = 'confirm'",
};
// The withdrawal commits after the caller starts and before its write arrives.
async function withdrawnBeforeWrite(host, create, cases, prepare, send) {
  const f = await setup(host, create);
  const input = await prepare(f);
  const tables = ['tokens', 'grants', 'writer_authority', 'operations', 'approvals', 'enrollments', 'policies', 'passkeys', 'challenges'];
  for (const [name, sql] of Object.entries(cases)) {
    const saved = [];
    for (const table of tables) saved.push([table, await rows(f, 'SELECT * FROM ' + table)]);
    const audits = (await rows(f, 'SELECT count(*) AS n FROM audit'))[0].n;
    const late = f.using(beforeNextWrite(f.driver, () => raw(f, sql)));
    await kind(send(late, { ...input, claimId: id() }), 'refused', name);
    assert.equal((await rows(f, "SELECT count(*) AS n FROM operations WHERE state = 'running'"))[0].n, 0, name);
    assert.equal((await rows(f, 'SELECT count(*) AS n FROM audit'))[0].n, audits, name + ': a refusal wrote an audit row');
    // Put the changed rows back so that the next case starts from valid state.
    const restore = [];
    for (const [table, before] of saved) {
      const key = { tokens: 'digest', operations: 'id', approvals: 'id', challenges: 'digest' }[table];
      if (table === 'grants') {
        restore.push({ sql: 'DELETE FROM grants', params: [] });
        for (const row of before) restore.push({ sql: 'INSERT INTO grants VALUES (?, ?, ?, ?)', params: Object.values(row) });
        continue;
      }
      for (const row of before) {
        const columns = Object.keys(row);
        restore.push({ sql: 'UPDATE ' + table + ' SET ' + columns.map(c => c + ' = ?').join(', ') +
          (key ? ' WHERE ' + key + ' = ?' : table === 'writer_authority' ? '' : ' WHERE tenant = ? AND site = ?') +
          (table === 'passkeys' ? ' AND credential_id = ?' : ''),
        params: [...Object.values(row), ...(key ? [row[key]] : table === 'writer_authority' ? [] : [row.tenant, row.site]),
          ...(table === 'passkeys' ? [row.credential_id] : [])] });
      }
    }
    await f.driver.atomic(restore);
  }
  // The control: with every authority present, the same input wins.
  await kind(send(f.store, { ...input, claimId: id() }), 'won', 'control');
}

// Each kind of write once, in an order in which each one is valid.
export async function everyWrite(f, run, { together = false } = {}) {
  const s = f.store, op = 'op';
  const write = (name, send) => run(name, send);
  const people = async () => {
    await write('tenant.add', c => s.tenants.add({ ...c, actor: op, tenant: 'v' }));
    await write('principal.add', c => s.principals.add({ ...c, actor: op, tenant: 'v', principal: 'p' }));
    await write('site.add', c => s.sites.add({ ...c, actor: op, tenant: 'v', site: 's' }));
  };
  const tokens = async () => {
    const token = digestOf();
    await write('token.issue', c => s.tokens.issue({ ...c, actor: op, tenant: 't', principal: 'dev', digest: token, ttl: TTL }));
    await write('token.revoke', c => s.tokens.revoke({ ...c, actor: op, tenant: 't', digest: token }));
  };
  const grants = async () => {
    await write('grant.add', c => s.grants.add({ ...f.grant('lead', actions.siteRead), ...c }));
    await write('grant.remove', c => s.grants.remove({ ...f.grant('lead', actions.siteRead), ...c }));
  };
  const secondSite = async () => {
    const other = { tenant: 't', site: 's2' };
    await write('enrollment.active', c => s.enrollments.set({ ...c, actor: op, ...other, adminOrigin: 'https://two.example', state: 'active', expectedRevision: 0 }));
    await write('enrollment.suspended', c => s.enrollments.set({ ...c, actor: op, ...other, adminOrigin: 'https://two.example', state: 'suspended', expectedRevision: 1 }));
    await write('enrollment.resumed', c => s.enrollments.set({ ...c, actor: op, ...other, adminOrigin: 'https://two.example', state: 'active', expectedRevision: 2, resume: true }));
    await write('policy.set', c => s.policies.set({ ...c, actor: op, ...other, selfConfirm: false, expectedRevision: 0 }));
  };

  const submit = async key => {
    let operationId;
    await write('operation.submit', c => { operationId = c.claimId; return s.operations.submit({ ...c, ...site, key,
      request: writeRequest, action: actions.write, requesterDigest: f.dev.digest, ttl: TTL }); });
    return operationId;
  };
  const start = async (key, extra = {}) => {
    const operationId = await submit(key);
    let approvalId, runClaimId;
    await write('approval.issue', c => { approvalId = c.claimId; return s.approvals.issue({ ...c, ...site, operationId,
      approverDigest: f.lead.digest, configRevision: 'c1', ttl: TTL }); });
    await write('operation.claim', c => { runClaimId = c.claimId; return s.operations.claim({ ...c, ...site, operationId,
      approvalId, configRevision: 'c1' }); });
    return { actor: op, ...site, operationId, runClaimId, ...extra };
  };
  const cancel = async () => {
    const cancelled = await submit('cancel');
    await write('operation.cancel', c => s.operations.cancel({ ...c, ...site, operationId: cancelled, requesterDigest: f.dev.digest }));
  };
  const expire = async () => {
    const expired = await submit('expire');
    await raw(f, 'UPDATE operations SET expires_at = ' + PAST + ' WHERE id = ?', expired);
    await write('operation.expire', c => s.operations.expire({ ...c, actor: op, ...site, operationId: expired }));
  };
  const runs = async () => {
    const finished = await start('finish');
    await write('operation.completed', c => s.operations.finish({ ...finished, ...c, state: 'completed', result: { code: 0, ok: true } }));
    const lost = await start('recover');
    await write('operation.recover', c => s.operations.recover({ ...lost, ...c }));
    await write('operation.settle', c => s.operations.settle({ ...lost, ...c, state: 'failed' }));
  };

  const register = async credentialId => {
    const linkDigest = digestOf(), challengeDigest = digestOf();
    let pendingId;
    await write('passkey.link', c => s.passkeys.issueLink({ ...c, actor: op, ...site, principal: 'dev', digest: linkDigest, ttl: TTL }));
    await write('challenge.register', c => s.challenges.issue({ ...c, actor: 'host', ...site, purpose: 'register',
      digest: challengeDigest, linkDigest, ttl: TTL }));
    await write('passkey.register', c => { pendingId = c.claimId; return s.passkeys.register({ ...c, ...site, linkDigest,
      challengeDigest, credentialId, publicKey: 'pk', signCount: 0, backupEligible: false, backupState: false, ttl: TTL }); });
    return pendingId;
  };
  const code = await shortCode('pk');
  const refusedKey = async () => {
    const pendingId = await register('one');
    await write('passkey.refuse', c => s.passkeys.refuse({ ...c, actor: op, ...site, pendingId }));
  };
  const acceptedKey = async () => {
    const pendingId = await register('two');
    await write('passkey.accept', c => s.passkeys.accept({ ...c, actor: op, ...site, pendingId, code }));
  };
  const add = async () => {
    for (const [principal, action] of [['dev', actions.siteAdd], ['lead', actions.siteAddApprove]]) {
      await write('grant.add', c => s.grants.add({ ...f.grant(principal, action, { tenant: 't', site: null }), ...c }));
    }
    let operationId, approvalId;
    await write('operation.submit', c => { operationId = c.claimId; return s.operations.submit(siteAdd(f, 'new1', c)); });
    // No row when the store refused the submit, as for an old writer.
    const [row] = await rows(f, 'SELECT digest FROM operations WHERE id = ?', operationId);
    const made = { tenant: 't', site: 'new1', operationId };
    await write('approval.issue', c => { approvalId = c.claimId; return s.approvals.issue({ ...c, ...made,
      approverDigest: f.lead.digest, configRevision: 'c1', ttl: TTL, digest: row?.digest ?? null }); });
    await write('operation.claim', c => s.operations.claim({ ...c, ...made, approvalId, configRevision: 'c1' }));
    await write('operation.recover', c => s.operations.recover({ ...made, actor: op, ...c }));
    await write('operation.settle.failed.nothing_left', c => s.operations.settle({ ...made, actor: op, ...c,
      state: 'failed', evidence: 'nothing_left' }));
  };
  // No lane needs a row of another lane. The confirmations below need the
  // passkey, and a site where nothing runs.
  const lanes = [people, tokens, grants, secondSite, cancel, expire, runs, add, refusedKey, acceptedKey];
  if (together) {
    const failed = (await Promise.allSettled(lanes.map(lane => lane()))).find(({ status }) => status === 'rejected');
    if (failed) throw failed.reason;
  } else for (const lane of lanes) await lane();
  let signCount = 0;
  for (const purpose of ['confirm', 'refuse']) {
    let operationId;
    await write('operation.submit', c => { operationId = c.claimId; return s.operations.submit(testChange(f, purpose, c)); });
    const challengeDigest = digestOf();
    await write('challenge.' + purpose, c => s.challenges.issue({ ...c, actor: 'host', ...site, purpose,
      digest: challengeDigest, operationId, ttl: TTL }));
    signCount++;
    let runClaimId;
    await write('operation.' + purpose, c => { runClaimId = c.claimId; return s.challenges[purpose]({ ...c, ...site,
      operationId, challengeDigest, credentialId: 'two', signCount, backupState: false }); });
    if (purpose === 'confirm') {
      await write('operation.completed', c => s.operations.completeTest({ ...c, ...site, operationId, runClaimId }));
    }
  }
  await write('passkey.disable', c => s.passkeys.disable({ ...c, actor: op, ...site, credentialId: 'two' }));
}
export const everything = async f => {
  const state = {};
  const tables = await rows(f, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name NOT LIKE '!_%' ESCAPE '!' ORDER BY name");
  const all = await Promise.all(tables.map(({ name }) => rows(f, 'SELECT * FROM ' + name)));
  tables.forEach(({ name }, i) => { state[name] = all[i]; });
  return JSON.stringify(state);
};

export const contractCases = {
  async 'driver: a transaction is whole, reports counts and refuses bad input'(host) {
    const { driver } = host;
    const results = await driver.atomic([
      { sql: 'INSERT INTO tenants SELECT ? WHERE 1 = ?', params: ['a', 1] },
      { sql: 'INSERT INTO tenants SELECT ? WHERE 1 = ?', params: ['b', 2] },
      { sql: 'SELECT id, ? AS n, ? AS z FROM tenants', params: [7, null] },
    ]);
    assert.deepEqual(results.map(r => r.changes).slice(0, 2), [1, 0]);
    assert.deepEqual({ ...results[2].rows[0] }, { id: 'a', n: 7, z: null });
    await assert.rejects(driver.atomic([
      { sql: 'INSERT INTO tenants VALUES (?)', params: ['c'] },
      { sql: 'INSERT INTO tenants VALUES (?)', params: ['a'] },
    ]), error => error instanceof StoreError && error.kind === 'unavailable');
    assert.deepEqual((await driver.read({ sql: 'SELECT id FROM tenants', params: [] })).rows.map(r => r.id), ['a']);
    for (const params of [[1.5], [true], [undefined], [{}]]) {
      await assert.rejects(driver.atomic([{ sql: 'INSERT INTO tenants VALUES (?)', params }]), StoreError);
    }
  },

  async 'N1: a withdrawal that commits first gives no winner for an approval claim'(host, create) {
    await withdrawnBeforeWrite(anyWork(host), create, approvalWithdrawals, f => approved(f, 'k'),
      (store, input) => store.operations.claim(input));
  },

  async 'N1 N23: a withdrawal that commits first gives no winner for a passkey claim'(host, create) {
    // The passkey belongs to another principal than the requester, so each grant is tested alone.
    await withdrawnBeforeWrite(host, create, passkeyWithdrawals, async f => {
      await kind(f.store.grants.add(f.grant('lead', actions.testChange)), 'won');
      return confirmable(f, 'c1', 'confirm', 'lead');
    }, (store, input) => store.challenges.confirm(input));
  },

  async 'N1: many claims at the same time give one winner'(host, create) {
    const f = await setup(anyWork(host), create);
    const input = await approved(f, 'k');
    const second = f.using(await f.reopen());
    const claims = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      (i % 2 ? f.store : second).operations.claim({ ...input, claimId: id() })));
    assert.equal(claims.filter(claim => claim.kind === 'won').length, 1);
    assert.equal(claims.filter(claim => claim.kind === 'refused').length, 9);
    const winner = claims.find(claim => claim.kind === 'won').claimId;
    assert.equal((await f.store.operations.get('t', 's', input.operationId)).run_claim, winner);
    assert.equal((await rows(f, "SELECT count(*) AS n FROM audit WHERE event = 'operation.claim'"))[0].n, 1);
  },

  async 'N1: an approval binds the site, operation, approver and configuration'(host, create) {
    const f = await setup(anyWork(host), create);
    const input = await approved(f, 'k');
    const other = await submitWrite(f, 'other');
    for (const change of [{ tenant: 'u' }, { site: 's2' }, { operationId: other }, { approvalId: id() }, { configRevision: 'c2' }]) {
      await kind(f.store.operations.claim({ ...input, ...change, claimId: id() }), 'refused', JSON.stringify(change));
    }
    const issue = approverDigest => f.store.approvals.issue({ claimId: id(), ...site, operationId: other, approverDigest,
      configRevision: 'c1', ttl: TTL });
    await kind(f.store.grants.add(f.grant('dev', actions.approve)), 'won');
    await kind(issue(f.dev.digest), 'refused', 'a requester approved its own work');
    await kind(issue(f.stranger.digest), 'refused', 'an approver of another tenant');
    await kind(issue(f.lead.digest), 'won');
    await kind(f.store.operations.claim({ ...input, claimId: id() }), 'won');
  },

  // The site add looks at a lost claim later (#4393). No second run of a row can start,
  // because only a queued row becomes running.
  async 'only a queued row becomes running, by a claim or by a passkey confirm'(host, create) {
    const f = await setup(anyWork(host), create);
    const claim = await approved(f, 'k'), confirm = await confirmable(f);
    const starts = [[claim, () => f.store.operations.claim({ ...claim, claimId: id() })],
      [confirm, () => f.store.challenges.confirm({ ...confirm, claimId: id() })]];
    const set = (input, state) => raw(f, 'UPDATE operations SET state = ? WHERE id = ?', state, input.operationId);
    for (const [input, start] of starts) {
      for (const state of ['running', 'completed', 'refused', 'failed', 'partial', 'unknown', 'cancelled', 'expired']) {
        await set(input, state);
        await unchanged(f, start, 'refused', state);
      }
      await set(input, 'queued');
      await kind(start(), 'won', 'control');
      await set(input, 'completed');
    }
  },

  async 'N2: if the second statement fails, the first is not visible'(host, create) {
    const f = await setup(host, create);
    const input = await confirmable(f);
    const { input: registration, pendingId, code } = await registerPasskey(f, 'dev', 'new');
    const accept = () => f.store.passkeys.accept({ claimId: id(), actor: 'op', ...site, pendingId, code });
    // One trigger raises an error. The other makes the update match no row.
    for (const [failure, expected] of [["RAISE(ABORT, 'test')", 'unavailable'], ['RAISE(IGNORE)', 'unavailable']]) {
      await raw(f, 'CREATE TRIGGER fail_run BEFORE UPDATE OF state ON operations BEGIN SELECT ' + failure + '; END');
      await raw(f, 'CREATE TRIGGER fail_key BEFORE INSERT ON passkeys BEGIN SELECT ' + failure + '; END');
      const before = await everything(f);
      await kind(f.store.challenges.confirm({ ...input, claimId: id() }), expected, failure);
      await kind(accept(), expected, failure);
      assert.equal(await everything(f), before, failure);
      await raw(f, 'DROP TRIGGER fail_run');
      await raw(f, 'DROP TRIGGER fail_key');
    }
    assert.equal(await usedBy(f, input.challengeDigest), null);
    const won = await kind(f.store.challenges.confirm({ ...input, claimId: id() }), 'won');
    assert.equal(await usedBy(f, input.challengeDigest), won.claimId);
    assert.equal(await stateOf(f, input.operationId), 'running');
    await kind(accept(), 'won');
    assert.equal((await f.store.passkeys.get('t', 's', registration.credentialId)).enabled, 1);
  },

  async 'N3: a lost reply is unknown, and a read by claim ID resolves it'(host, create) {
    const f = await setup(anyWork(host), create);
    const input = await approved(f, 'k');
    const lost = commit => f.using({ ...f.driver, async atomic(statements) {
      if (commit) await f.driver.atomic(statements);
      throw new StoreError('unknown');
    } });
    const never = await kind(lost(false).operations.claim({ ...input, claimId: id() }), 'unknown');
    assert.deepEqual(await f.store.resolve(never.claimId), { kind: 'unknown', claimId: never.claimId });
    const claim = await kind(lost(true).operations.claim({ ...input, claimId: id() }), 'unknown');
    assert.deepEqual(await f.store.resolve(claim.claimId),
      { kind: 'won', claimId: claim.claimId, event: 'operation.claim', subject: input.operationId });
    // The same claim ID cannot do the work a second time.
    const again = await f.store.operations.claim({ ...input, claimId: claim.claimId });
    assert.notEqual(again.kind, 'won');
    assert.equal((await rows(f, "SELECT count(*) AS n FROM audit WHERE event = 'operation.claim'"))[0].n, 1);
    for (const reply of [undefined, [], [{}]]) {
      await kind(f.using({ ...f.driver, atomic: async () => reply }).operations.claim({ ...input, claimId: id() }),
        'unknown', 'an unreadable reply');
    }
    await kind(f.using({ ...f.driver, async atomic() { throw new Error('socket'); } })
      .operations.claim({ ...input, claimId: id() }), 'unknown', 'an error of no known kind');
  },

  async 'N3: a second copy of one request changes nothing, and the caller can find the stored change'(host, create) {
    const f = await setup(anyWork(host), create);
    let double = false, copies = 0;
    // The network delivers each request two times. The caller gets the second reply.
    const twice = f.using({ ...f.driver, async atomic(statements) {
      if (!double) return f.driver.atomic(statements);
      await f.driver.atomic(statements);
      copies++;
      const before = await everything(f);
      try { return await f.driver.atomic(statements); } finally {
        assert.equal(await everything(f), before, 'the second copy changed something');
      }
    } });
    let sent = 0;
    const each = async (name, send) => {
      sent++;
      double = true;
      const claimId = id(), result = await send({ claimId });
      double = false;
      // The store finds the operation of a submission itself.
      if (name === 'operation.submit') assert.deepEqual([result.kind, result.operation?.id], ['existing', claimId]);
      else assert.deepEqual(result, { kind: 'unknown', claimId }, name);
      const stored = await f.store.resolve(claimId);
      assert.deepEqual([stored.kind, stored.event], ['won', name]);
      assert.equal((await rows(f, 'SELECT count(*) AS n FROM audit WHERE claim_id = ?', claimId))[0].n, 1, name);
    };
    await everyWrite({ ...f, store: twice }, each);
    await each('writer.paused', c => twice.writers.advance({ ...c, actor: 'op', phase: 'paused' }));
    await raw(f, 'DELETE FROM writer_authority');
    await each('writer.initialize', c => twice.writers.initialize({ ...c, actor: 'op' }));
    assert.equal(copies, sent);
  },

  async 'N3: a used claim ID with other input leaves the first change as it is'(host, create) {
    // The audit digest does not cover a lifetime or the principal of a token.
    const f = await setup(host, create);
    const claimId = id(), digest = digestOf();
    const issue = change => f.store.tokens.issue({ claimId, actor: 'op', tenant: 't', principal: 'dev', digest, ttl: TTL, ...change });
    await kind(issue(), 'won');
    const before = await everything(f);
    for (const change of [{}, { ttl: TTL * 2 }, { principal: 'lead' }]) {
      assert.deepEqual(await issue(change), { kind: 'unknown', claimId }, JSON.stringify(change));
      assert.deepEqual(await f.store.resolve(claimId), { kind: 'won', claimId, event: 'token.issue', subject: digest });
    }
    assert.equal(await everything(f), before);
    assert.equal((await rows(f, 'SELECT principal FROM tokens WHERE digest = ?', digest))[0].principal, 'dev');
  },

  async 'N3: a repeat with the same claim ID after an unknown result runs one time'(host, create) {
    const f = await setup(host, create);
    const input = { claimId: id(), actor: 'op', tenant: 't', principal: 'dev', digest: digestOf(), ttl: TTL };
    const lost = f.using({ ...f.driver, async atomic() { throw new StoreError('unknown'); } });
    await kind(lost.tokens.issue(input), 'unknown');
    await kind(f.store.resolve(input.claimId), 'unknown');
    await kind(f.store.tokens.issue(input), 'won');
    await kind(f.store.tokens.issue(input), 'unknown');
    assert.equal((await rows(f, 'SELECT count(*) AS n FROM audit WHERE claim_id = ?', input.claimId))[0].n, 1);
  },

  async 'N3: if the store cannot say that a change is stored, the result is unknown'(host, create) {
    const f = await setup(host, create);
    const submission = testChange(f, 'a'), claimId = submission.claimId;
    await kind(f.store.operations.submit(submission), 'won');
    const blind = f.using({ ...f.driver, async read() { throw new StoreError('unavailable'); } });
    await kind(blind.operations.submit(submission), 'unknown');
    // Each read answers, except the read of the operation by its key. The case
    // finds that read by its text, so another read in the store cannot move it.
    let failed = 0;
    const half = f.using({ ...f.driver, async read(s) {
      if (!/^SELECT \* FROM operations WHERE [^]*\bkey = /.test(s.sql)) return f.driver.read(s);
      failed++;
      throw new StoreError('unavailable');
    } });
    assert.deepEqual(await half.operations.submit(submission), { kind: 'unknown', claimId });
    assert.equal(failed, 1, 'the read of the operation did not fail one time');
    // The requester lost its authority, so the operation is not shown.
    await raw(f, 'UPDATE tokens SET revoked_at = 1 WHERE digest = ?', f.dev.digest);
    assert.deepEqual(await f.store.operations.submit(submission), { kind: 'unknown', claimId });
  },

  async 'N3: a used claim ID cannot do other work'(host, create) {
    const f = await setup(host, create);
    const mine = testChange(f, 'mine'), other = { ...testChange(f, 'other'), requesterDigest: f.lead.digest };
    await kind(f.store.grants.add(f.grant('lead', actions.testChange)), 'won');
    for (const submission of [mine, other]) await kind(f.store.operations.submit(submission), 'won');
    const claimId = id();
    const cancel = operationId => f.store.operations.cancel({ claimId, ...site, operationId, requesterDigest: f.dev.digest });
    await kind(cancel(mine.claimId), 'won');
    const before = await everything(f);
    await kind(cancel(other.claimId), 'unavailable', 'the operation of another person');
    await kind(cancel(mine.claimId), 'unknown', 'the same work again');
    // This change is valid, so the claim row itself fails and not the guard after it.
    await kind(f.store.tenants.add({ claimId, actor: 'op', tenant: 'new' }), 'unavailable', 'other valid work');
    assert.equal(await everything(f), before);
  },

  async 'N4: after the generation moves, each kind of write from the old writer changes nothing'(host, create) {
    const f = await setup(anyWork(host), create);
    const raise = generation => raw(f, 'UPDATE writer_authority SET generation = ?', generation);
    const seen = new Set();
    await everyWrite(f, async (name, send) => {
      seen.add(name);
      await raise(2);
      const before = await everything(f);
      await kind(send({ claimId: id() }), 'refused', name);
      assert.equal(await everything(f), before, name);
      await raise(1);
      await kind(send({ claimId: id() }), 'won', name + ' control');
    });
    assert.equal(seen.size, 30, [...seen].join(' '));
    await kind(f.store.writers.advance({ claimId: id(), actor: 'op', phase: 'paused' }), 'won');
    const next = f.using(f.driver, 2);
    const grant = f.grant('lead', actions.siteRead);
    await kind(f.store.grants.add({ ...grant, claimId: id() }), 'refused', 'old generation');
    await kind(next.grants.add({ ...grant, claimId: id() }), 'refused', 'paused');
    await kind(f.store.writers.advance({ claimId: id(), actor: 'op', phase: 'active' }), 'refused', 'old writer took over');
    await kind(next.writers.advance({ claimId: id(), actor: 'op', phase: 'active' }), 'won');
    await kind(f.using(f.driver, 3).grants.add({ ...grant, claimId: id() }), 'won');
    const other = create(f.driver, { storeId: 'store-2', generation: 3 });
    await kind(other.grants.remove({ ...grant, claimId: id() }), 'refused', 'another store');
  },

  async 'N6: the database clock decides expiry, not the clock of the host'(host, create) {
    const f = await setup(host, create);
    const input = await confirmable(f);
    const link = digestOf();
    await kind(f.store.passkeys.issueLink({ claimId: id(), actor: 'op', ...site, principal: 'dev', digest: link, ttl: TTL }), 'won');
    const registerWith = () => f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'register',
      digest: digestOf(), linkDigest: link, ttl: TTL });
    const read = () => authorize(f.store.auth, f.dev.token, { ...site, action: actions.operationsRead });
    const now = Date.now;
    const realNow = now();
    try {
      Date.now = () => realNow - 600000;
      const [{ expires_at: challenge }] = await rows(f, 'SELECT expires_at FROM challenges WHERE digest = ?', input.challengeDigest);
      await raw(f, 'UPDATE challenges SET expires_at = ' + PAST + ' WHERE digest = ?', input.challengeDigest);
      await kind(f.store.challenges.confirm({ ...input, claimId: id() }), 'refused', 'expired challenge');
      await raw(f, 'UPDATE challenges SET expires_at = ? WHERE digest = ?', challenge, input.challengeDigest);
      await raw(f, 'UPDATE registration_links SET expires_at = ' + PAST + ' WHERE digest = ?', link);
      await kind(registerWith(), 'refused', 'expired link');
      assert.equal((await read()).allowed, true);
      await raw(f, 'UPDATE tokens SET expires_at = ' + PAST + ' WHERE digest = ?', f.dev.digest);
      assert.equal((await read()).kind, 'unauthenticated');
      await kind(f.store.challenges.confirm({ ...input, claimId: id() }), 'refused', 'expired token');
      await raw(f, 'UPDATE tokens SET expires_at = ? WHERE digest = ?', realNow + 600000, f.dev.digest);
      await kind(f.store.challenges.confirm({ ...input, claimId: id() }), 'won', 'control');
    } finally { Date.now = now; }
  },

  async 'N7: constraints refuse a second active operation, a second change and a second use'(host, create) {
    const f = await setup(anyWork(host), create);
    const first = await approved(f, 'one'), second = await approved(f, 'two');
    const run = await kind(f.store.operations.claim({ ...first, claimId: id() }), 'won');
    await kind(f.store.operations.claim({ ...second, claimId: id() }), 'refused', 'running');
    const constraint = sql => assert.rejects(raw(f, sql), StoreError, sql);
    await constraint("UPDATE operations SET state = 'running' WHERE state = 'queued'");
    await kind(f.store.operations.recover({ claimId: id(), actor: 'op', ...site, operationId: first.operationId }), 'won');
    await kind(f.store.operations.claim({ ...second, claimId: id() }), 'refused', 'unknown');
    const finish = { actor: 'op', ...site, operationId: first.operationId, runClaimId: run.claimId, state: 'completed', result: null };
    await kind(f.store.operations.finish({ ...finish, claimId: id() }), 'refused', 'unknown work finished');
    await kind(f.store.operations.settle({ claimId: id(), actor: 'op', ...site, operationId: first.operationId, state: 'failed' }), 'won');
    await kind(f.store.operations.claim({ ...second, claimId: id() }), 'won');

    await kind(f.store.operations.submit(testChange(f, 'c1')), 'won');
    await kind(f.store.operations.submit(testChange(f, 'c1', { key: 'other' })), 'refused', 'one operation for each change');
    await kind(f.store.operations.submit(testChange(f, 'c2')), 'won');
    await constraint("UPDATE operations SET change_id = 'c1' WHERE change_id = 'c2'");
    await constraint("INSERT INTO grants VALUES ('t', 'dev', 's', 'sites.raed')");
    await constraint("UPDATE audit SET actor = 'other'");
    await constraint('DELETE FROM audit');
    await constraint("INSERT INTO writer_authority VALUES (2, 'x', 1, 'active')");
  },

  async 'N11: a dump of the store holds no secret in any form'(host, create) {
    const f = await setup(host, create);
    const link = issueToken(), challenge = issueToken();
    await kind(f.store.passkeys.issueLink({ claimId: id(), actor: 'op', ...site, principal: 'dev', digest: link.digest, ttl: TTL }), 'won');
    await kind(f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'register', digest: challenge.digest,
      linkDigest: link.digest, ttl: TTL }), 'won');
    await confirmable(f);
    const dump = await everything(f);
    const forms = token => [token, Buffer.from(token, 'base64url').toString('hex'), Buffer.from(token, 'base64url').toString('base64'),
      Buffer.from(token).toString('hex'), Buffer.from(token).toString('base64')];
    for (const { token, digest } of [f.dev, f.lead, link, challenge]) {
      assert.ok(dump.includes(digest), 'the dump must cover this record');
      for (const form of forms(token)) assert.ok(!dump.includes(form));
    }
    assert.notEqual(await shortCode('key_a'), await shortCode('key_b'));
    assert.throws(() => f.store.tokens.issue({ claimId: id(), actor: 'op', tenant: 't', principal: 'dev', digest: f.dev.token, ttl: TTL }));
  },

  async 'N12: each kind of write has one audit row, and without it nothing changes'(host, create) {
    const f = await setup(anyWork(host), create);
    const events = new Set();
    await everyWrite(f, async (name, send) => {
      await raw(f, "CREATE TRIGGER fail_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'test'); END");
      const before = await everything(f);
      await kind(send({ claimId: id() }), 'unavailable', name);
      await raw(f, 'DROP TRIGGER fail_audit');
      assert.equal(await everything(f), before, name);
      const { claimId } = await kind(send({ claimId: id() }), 'won', name);
      const [row] = await rows(f, 'SELECT * FROM audit WHERE claim_id = ?', claimId);
      assert.equal(row.event, name);
      assert.ok(row.actor, name);
      events.add(name);
    });
    assert.equal(events.size, 30);
    const chain = await rows(f, 'SELECT digest, previous FROM audit ORDER BY seq');
    chain.forEach((row, i) => assert.equal(row.previous, i ? chain[i - 1].digest : null));
    const { full, ...checked } = await f.store.audit.verify();
    assert.deepEqual(checked, { ok: true, count: chain.length, last: chain.at(-1).digest });
  },

  async 'site add: a host that does not list the command stores nothing'(host, create) {
    const f = await adders(host, create);
    const none = create(f.driver, { storeId: 'store-1', generation: 1 });
    await unchanged(f, () => none.operations.submit(siteAdd(f, 'n')), 'refused', 'no command list');
    // A driver that takes the test change only refuses before any request.
    await unchanged(f, () => testChangeOnly(f).store.operations.submit(siteAdd(f, 'n')), 'unsupported', 'limited driver');
    // Stored work of another host is not approved and not started by a host with no executor.
    const operationId = await submitAdd(f, 'n');
    const issue = await approveInput(f, operationId);
    await unchanged(f, () => none.approvals.issue(issue), 'refused', 'approve on a host with no executor');
    await kind(f.store.approvals.issue(issue), 'won');
    const claim = { tenant: 't', site: 'n', operationId, approvalId: issue.claimId, configRevision: 'c1' };
    await unchanged(f, () => none.operations.claim({ ...claim, claimId: id() }), 'refused', 'claim on a host with no executor');
    await kind(f.store.operations.claim({ ...claim, claimId: id() }), 'won', 'control');
    for (const commands of [['write'], ['site-add', 'x'], 'site-add', null]) {
      assert.throws(() => create(f.driver, { storeId: 'store-1', generation: 1, commands }), /Invalid store input: commands/);
    }
  },

  async 'site add: only the two tenant actions give it, and they give nothing else'(host, create) {
    const f = await setup(anyWork(host), create);
    const tenantOnly = tenantActions;
    const tenant = { tenant: 't', site: null };
    const person = async (principal, grants) => {
      const token = issueToken();
      await kind(f.store.principals.add({ claimId: id(), actor: 'op', tenant: 't', principal }), 'won');
      await kind(f.store.tokens.issue({ claimId: id(), actor: 'op', tenant: 't', principal, digest: token.digest, ttl: 3600000 }), 'won');
      // Raw, so that a grant which grants.add refuses is tested too.
      for (const [where, action] of grants) await raw(f, 'INSERT INTO grants VALUES (?, ?, ?, ?)', 't', principal, where, action);
      return token;
    };
    const held = await person('adder', [[null, actions.siteAdd]]);
    const target = await submitAdd(f, 'target', { requesterDigest: held.digest });
    let n = 0;
    for (const action of Object.values(actions)) {
      for (const where of [null, 's']) {
        const name = action + ' ' + (where ?? 'tenant');
        const token = await person('p' + n, [[where, action]]);
        const expected = (word) => where === null && action === word ? 'won' : 'refused';
        await kind(f.store.operations.submit(siteAdd(f, 'site' + n, { requesterDigest: token.digest })),
          expected(actions.siteAdd), 'submit with ' + name);
        const issue = await approveInput(f, target, { approverDigest: token.digest });
        await kind(f.store.approvals.issue(issue), expected(actions.siteAddApprove), 'approve with ' + name);
        n++;
      }
    }
    // operations.approve on each site of the tenant does not approve an add.
    const every = await person('all', [['s', actions.approve], ['s2', actions.approve], [null, actions.approve]]);
    await kind(f.store.approvals.issue(await approveInput(f, target, { approverDigest: every.digest })), 'refused');
    // Neither new action gives another action: a tenant grant and a site grant of it submit no write.
    const wide = await person('wide', tenantOnly.flatMap(action => [[null, action], ['s', action]]));
    await kind(f.store.operations.submit({ claimId: id(), ...site, key: 'w', request: writeRequest, action: actions.write,
      requesterDigest: wide.digest, ttl: TTL }), 'refused');
    const [mine] = await Promise.all([submitWrite(f, 'w')]);
    await kind(f.store.approvals.issue({ claimId: id(), ...site, operationId: mine, approverDigest: wide.digest,
      configRevision: 'c1', ttl: TTL }), 'refused', 'approve a write');
    // grants.add makes them for the tenant only, and none for a site.
    for (const action of tenantOnly) {
      await unchanged(f, () => f.store.grants.add(f.grant('lead', action)), 'refused', 'a site grant of ' + action);
      await kind(f.store.grants.add(f.grant('lead', action, tenant)), 'won', action);
    }
    assert.equal(requiredAction(siteAddRequest('x')), actions.siteAdd);
    for (const action of [actions.siteAddApprove, actions.write]) {
      await assert.rejects(async () => f.store.operations.submit(siteAdd(f, 'bad', { action })), /Invalid store input/);
    }
    for (const request of [siteAddRequest('other'), '{"command":"site-add"}',
      '{"command":"site-add","name":"bad","x":1}', '{"name":"bad","command":"site-add"}']) {
      await assert.rejects(async () => f.store.operations.submit(siteAdd(f, 'bad', { request })), /Invalid store input/, request);
    }
  },

  async 'site add: the submission makes a pending site, and one name is taken one time'(host, create) {
    const f = await adders(host, create);
    for (const name of ['s', 's2']) await unchanged(f, () => f.store.operations.submit(siteAdd(f, name)), 'refused', name);
    const submissions = [siteAdd(f, 'n'), siteAdd(f, 'n')];
    const results = await Promise.all(submissions.map(input => f.store.operations.submit(input)));
    assert.deepEqual(results.map(result => result.kind).sort(), ['existing', 'won']);
    assert.equal((await rows(f, "SELECT count(*) AS n FROM sites WHERE id = 'n'"))[0].n, 1);
    assert.equal((await rows(f, "SELECT count(*) AS n FROM operations WHERE site = 'n'"))[0].n, 1);
    assert.equal(await siteState(f, 'n'), 'pending');
    assert.equal(await siteState(f, 's'), 'active');
    assert.equal(await siteState(f, 'n', 'u'), 'absent');
    await unchanged(f, () => f.store.operations.submit(siteAdd(f, 'n', { key: 'other' })), 'refused', 'another key');
    await unchanged(f, () => f.store.sites.add({ claimId: id(), actor: 'op', tenant: 't', site: 'n' }), 'refused', 'operator');
    // Nothing can be added to a site that is not active.
    const pending = { tenant: 't', site: 'n' };
    await unchanged(f, () => f.store.grants.add(f.grant('dev', actions.write, pending)), 'refused', 'grant');
    await unchanged(f, () => f.store.enrollments.set({ claimId: id(), actor: 'op', ...pending,
      adminOrigin: 'https://n.example', state: 'active', expectedRevision: 0 }), 'refused', 'enrollment');
    await unchanged(f, () => f.store.policies.set({ claimId: id(), actor: 'op', ...pending, selfConfirm: true,
      expectedRevision: 0 }), 'refused', 'policy');
    // No other work of a site that is not active is submitted or started, also with a grant that is there.
    const work = await approved(f, 'held');
    await raw(f, "UPDATE sites SET state = 'pending' WHERE tenant = 't' AND id = 's'");
    await unchanged(f, () => f.store.operations.submit({ claimId: id(), ...site, key: 'late', request: writeRequest,
      action: actions.write, requesterDigest: f.dev.digest, ttl: TTL }), 'refused', 'submit');
    await unchanged(f, () => f.store.operations.claim({ ...work, claimId: id() }), 'refused', 'claim');
  },

  async 'site state: a removed site takes no work, and keeps only the read of its history'(host, create) {
    const f = await setup(anyWork(host), create);
    const open = state => raw(f, "UPDATE sites SET state = ? WHERE tenant = 't' AND id = 's'", state);
    // Refused while the site is removed, with no changed row. The control is the same call on the active site.
    const only = async (name, send) => {
      await open('removed');
      await unchanged(f, () => send(id()), 'refused', name);
      await open('active');
      await kind(send(id()), 'won', name + ' control');
    };
    const confirm = await confirmable(f);
    const write = await submitWrite(f, 'w');
    let approval, pending;
    const person = { actor: 'op', ...site, principal: 'dev' };
    await only('submit', claimId => f.store.operations.submit({ claimId, ...site, key: 'late', request: writeRequest,
      action: actions.write, requesterDigest: f.dev.digest, ttl: TTL }));
    await only('grant', claimId => f.store.grants.add({ ...f.grant('dev', actions.siteRead), claimId }));
    const link = digestOf(), challenge = digestOf();
    await only('link', claimId => f.store.passkeys.issueLink({ claimId, ...person, digest: link, ttl: TTL }));
    await only('register challenge', claimId => f.store.challenges.issue({ claimId, actor: 'host', ...site, purpose: 'register',
      digest: challenge, linkDigest: link, ttl: TTL }));
    await only('register', claimId => { pending = claimId; return f.store.passkeys.register({ claimId, ...site, linkDigest: link,
      challengeDigest: challenge, credentialId: 'late', publicKey: 'key_late', signCount: 0, backupEligible: true, backupState: false, ttl: TTL }); });
    const code = await shortCode('key_late');
    await only('accept', claimId => f.store.passkeys.accept({ claimId, actor: 'op', ...site, pendingId: pending, code }));
    await only('approve', claimId => { approval = claimId; return f.store.approvals.issue({ claimId, ...site, operationId: write,
      approverDigest: f.lead.digest, configRevision: 'c1', ttl: TTL }); });
    await only('confirm challenge', claimId => f.store.challenges.issue({ claimId, actor: 'host', ...site, purpose: 'confirm',
      digest: digestOf(), operationId: confirm.operationId, ttl: TTL }));
    // A person can still end a waiting operation of a removed site.
    await open('removed');
    await kind(f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'refuse', digest: digestOf(),
      operationId: confirm.operationId, ttl: TTL }), 'won', 'refuse challenge');
    await unchanged(f, () => f.store.challenges.confirm({ claimId: id(), ...confirm }), 'refused', 'confirm');
    await unchanged(f, () => f.store.operations.claim({ claimId: id(), ...site, operationId: write, approvalId: approval,
      configRevision: 'c1' }), 'refused', 'claim');
    // The lookup keeps the read of the operations and the grants of other sites and of the tenant.
    await kind(f.store.grants.add(f.grant('dev', actions.siteRead, { tenant: 't', site: 's2' })), 'won');
    await kind(f.store.grants.add(f.grant('dev', actions.preflight, { tenant: 't', site: null })), 'won');
    const words = async () => (await authStore(async (text, params) => rows(f, text, ...params)).lookup(f.dev.digest)).grants.map(row => row.site + ' ' + row.action).sort();
    assert.deepEqual(await words(), ['null sites.preflight', 's operations.read', 's2 sites.read']);
    const auth = authStore(async (text, params) => rows(f, text, ...params));
    assert.deepEqual((await auth.sites('t')).map(row => row.id), ['s2']);
    assert.equal(await siteState(f, 's'), 'removed', 'the operator sees it');
    assert.equal((await f.store.tenants.list()).find(row => row.id === 't').sites, 1);
    await open('active');
    assert.ok((await words()).includes('s sites.write'), 'control');
    await kind(f.store.challenges.confirm({ claimId: id(), ...confirm }), 'won', 'confirm control');
  },

  async 'grants: a removal takes only a word of the action form'(host, create) {
    const f = await adders(host, create);
    for (const word of ['legacy\nmarker', 'legacy\u001b[31mmarker', 'Legacy.marker', 'legacy-marker', '.marker',
      'marker\n', 'marker' + 'x'.repeat(60)]) {
      await assert.rejects(async () => f.store.grants.remove(f.grant('dev', word, { tenant: 't', site: null })),
        { message: 'Invalid store input: action' }, JSON.stringify(word));
    }
    // A word of the form that no grant has is refused by the store, not as input.
    await unchanged(f, () => f.store.grants.remove(f.grant('dev', 'legacy.word_2', { tenant: 't', site: null })), 'refused', 'no such grant');
  },

  // TM-V4 R4: the one new case of a settle is an unknown add that does not own a pending row.
  async 'site add: an unknown add with its own pending row settles by the rule of every add'(host, create) {
    const f = await adders(host, create);
    const lost = async (name, extra) => {
      const run = await runningAdd(f, name, extra);
      await kind(finishAdd(f, run, 'unknown', ['database']), 'won');
      return run;
    };
    const named = await lost('n');
    await kind(settleAdd(f, named, 'failed', 'left_as_named'), 'won');
    assert.equal(await siteState(f, 'n'), 'pending');
    const gone = await lost('g');
    await kind(settleAdd(f, gone, 'failed', 'nothing_left'), 'won');
    assert.equal(await siteState(f, 'g'), 'absent');
    const up = await lost('u');
    await kind(settleAdd(f, up, 'completed', 'site_answers'), 'won');
    assert.equal(await siteState(f, 'u'), 'active');
    // With no row, only left_as_named ends the add.
    const rowless = await lost('x');
    await raw(f, "DELETE FROM sites WHERE id = 'x'");
    for (const [state, evidence] of [['completed', 'site_answers'], ['failed', 'nothing_left']]) {
      await unchanged(f, () => settleAdd(f, rowless, state, evidence), 'refused', 'no row, ' + evidence);
    }
    await kind(settleAdd(f, rowless, 'failed', 'left_as_named'), 'won');
    assert.equal(await siteState(f, 'x'), 'absent');
  },

  // TM-V4 R9: freeName keeps the row of a queued add that has a run claim. No method makes one.
  async 'site add: a queued add never has a run claim'(host, create) {
    const f = await adders(host, create);
    const held = async step => assert.deepEqual(
      await rows(f, "SELECT id FROM operations WHERE state = 'queued' AND run_claim IS NOT NULL"), [], step);
    const first = await approvedAdd(f, 'n');
    await held('after the approval');
    const { claimId: runClaimId } = await kind(f.store.operations.claim({ claimId: id(), ...first }), 'won');
    const [row] = await rows(f, 'SELECT state, run_claim FROM operations WHERE id = ?', first.operationId);
    assert.deepEqual([row.state, row.run_claim], ['running', runClaimId]);
    await kind(f.store.operations.claim({ claimId: id(), ...first }), 'refused', 'a second claim');
    await held('after a second claim');
    await kind(f.store.operations.recover({ claimId: id(), actor: 'op', tenant: 't', site: 'n', operationId: first.operationId }), 'won');
    await held('after the recovery');
    await kind(settleAdd(f, first, 'failed', 'nothing_left'), 'won');
    // The same key again gives the stored operation, and does not queue it again.
    await f.store.operations.submit(siteAdd(f, 'n', { key: 'n' }));
    await held('after the same request again');
  },

  async 'site add: an add changes only the site row that it made'(host, create) {
    const f = await adders(host, create);
    const owner = async name => (await rows(f, 'SELECT add_id FROM sites WHERE id = ?', name))[0].add_id;
    const give = (name, value) => raw(f, 'UPDATE sites SET add_id = ? WHERE id = ?', value, name);
    const steps = ['database'];
    const run = await runningAdd(f, 'n');
    assert.equal(await owner('n'), run.operationId);
    // Another add has the row now. This one cannot open the site, and can only end as unknown.
    await give('n', id());
    await unchanged(f, () => finishAdd(f, run, 'completed', steps), 'refused', 'finish of another add');
    await kind(finishAdd(f, run, 'unknown', steps), 'won');
    for (const [state, evidence] of [['completed', 'site_answers'], ['failed', 'nothing_left']]) {
      await unchanged(f, () => settleAdd(f, run, state, evidence), 'refused', 'settle ' + evidence);
    }
    // The tenant waits until the operator ends it. That changes no site row.
    const next = await approvedAdd(f, 'm');
    const start = () => f.store.operations.claim({ claimId: id(), ...next });
    await unchanged(f, start, 'refused', 'an unknown add of the tenant');
    const site = await rows(f, "SELECT * FROM sites WHERE id = 'n'");
    await kind(settleAdd(f, run, 'failed', 'left_as_named'), 'won');
    assert.deepEqual(await rows(f, "SELECT * FROM sites WHERE id = 'n'"), site);
    await unchanged(f, () => settleAdd(f, run, 'partial', 'left_as_named'), 'refused', 'it is ended');
    const { claimId: runClaimId } = await kind(start(), 'won', 'the next add');
    // A row from before version 4 names no add. It works as before.
    await give('m', null);
    await kind(finishAdd(f, { actor: 'op', tenant: 't', site: 'm', operationId: next.operationId, runClaimId }, 'completed', steps), 'won');
    assert.equal(await siteState(f, 'm'), 'active');
    const old = await runningAdd(f, 'o');
    await give('o', null);
    await kind(finishAdd(f, old, 'unknown', steps), 'won');
    await kind(settleAdd(f, old, 'failed', 'nothing_left'), 'won');
    assert.equal(await siteState(f, 'o'), 'absent');
  },

  async 'site add: a late finish does not complete an add of a removed site'(host, create) {
    const f = await adders(host, create);
    const run = await runningAdd(f, 'n');
    // The row still names this add. Only the state of the site is different.
    await raw(f, "UPDATE sites SET state = 'removed' WHERE id = 'n'");
    await unchanged(f, () => finishAdd(f, run, 'completed', ['database']), 'refused', 'late finish');
    await kind(finishAdd(f, run, 'unknown', ['database']), 'won');
    assert.equal(await siteState(f, 'n'), 'removed');
  },

  async 'site identity: a completed add writes it, and no other row or reply holds it'(host, create) {
    const f = await adders(host, create);
    assert.deepEqual(await addWith(f, 'n'), written('n'));
    assert.deepEqual(await f.store.sites.identity('t', 'n'), written('n'));
    assert.equal(await confirmed(f, 'n'), 1);
    assert.deepEqual(Object.keys((await f.store.sites.list('t'))[0]).sort(), ['confirmed', 'id', 'state', 'tenant']);
    const told = JSON.stringify([await rows(f, 'SELECT * FROM operations'), await rows(f, 'SELECT * FROM audit')]);
    for (const value of [WORKER, NONCE]) assert.ok(!told.includes(value), 'operations and audit');
    // Without an identity the site stays with NULLs. A site that an operator added has none.
    const run = await runningAdd(f, 'm');
    await kind(finishAdd(f, run, 'completed', ['database']), 'won');
    assert.deepEqual(await identityOf(f, 'm'), none);
    assert.equal(await confirmed(f, 'm'), 0);
    assert.equal(await confirmed(f, 's'), 0);
    // A partial row is not confirmed.
    await raw(f, 'UPDATE sites SET account_id = ?, worker_name = ? WHERE tenant = ? AND id = ?', ACCOUNT, 'm', 't', 'm');
    assert.equal(await confirmed(f, 'm'), 0);
  },

  async 'site identity: a Worker in use keeps the row without one'(host, create) {
    const f = await adders(host, create);
    // Another tenant has this Worker id, and a second site has this name in the account.
    await giveIdentity(f, 'u', 's', ACCOUNT, 'x', WORKER);
    assert.deepEqual(await addWith(f, 'n'), none, 'the Worker id is in use');
    await giveIdentity(f, 'u', 's', ACCOUNT, 'm', 'd'.repeat(32));
    assert.deepEqual(await addWith(f, 'm'), none, 'the name is in use');
    // The same Worker id and name in another account are another Worker.
    await giveIdentity(f, 'u', 's', 'e'.repeat(32), 'o', WORKER);
    assert.deepEqual(await addWith(f, 'o'), written('o'));
  },

  async 'site identity: a Worker of a removed site is free again'(host, create) {
    const f = await adders(host, create);
    assert.deepEqual(await addWith(f, 'n'), written('n'));
    await raw(f, "UPDATE sites SET state = 'removed' WHERE id = 'n'");
    assert.deepEqual(await addWith(f, 'm'), written('m'));
  },

  async 'site identity: a second write does not change the first'(host, create) {
    const f = await adders(host, create);
    const run = await runningAdd(f, 'n');
    await giveIdentity(f, 't', 'n', 'f'.repeat(32), 'n', 'd'.repeat(32));
    await kind(finishAdd(f, run, 'completed', ['database'], proven), 'won');
    assert.deepEqual(await identityOf(f, 'n'), { account_id: 'f'.repeat(32), worker_name: 'n', worker_id: 'd'.repeat(32), nonce: null });
    await unchanged(f, () => finishAdd(f, run, 'completed', ['database'], proven), 'refused', 'the add has ended');
    // A refused finish writes no identity, also into a row that has none.
    const later = await runningAdd(f, 'm');
    await kind(finishAdd(f, later, 'completed', ['database']), 'won');
    await unchanged(f, () => finishAdd(f, later, 'completed', ['database'], proven), 'refused', 'no second outcome');
  },

  async 'site identity: a constraint error in its write stores nothing'(host, create) {
    const f = await adders(host, create);
    const run = await runningAdd(f, 'n');
    await raw(f, "CREATE TRIGGER pf_forced BEFORE UPDATE OF worker_id ON sites BEGIN SELECT RAISE(ABORT, 'constraint forced'); END");
    await unchanged(f, () => finishAdd(f, run, 'completed', ['database'], proven), 'unavailable', 'the whole batch');
    // Without the identity the same outcome is stored.
    await kind(finishAdd(f, run, 'completed', ['database']), 'won');
    assert.deepEqual(await identityOf(f, 'n'), none);
  },

  // "remove --delete-store" gives the record a new store id. A service of one id
  // writes no identity into a store of another id, and the values do not depend on it.
  async 'site identity: a service of another store id writes none'(host, create) {
    const f = await adders(host, create);
    const run = await runningAdd(f, 'n');
    await raw(f, "UPDATE writer_authority SET store_id = 'store-2' WHERE singleton = 1");
    await kind(finishAdd(f, run, 'completed', ['database'], proven), 'refused', 'the old id');
    assert.deepEqual(await identityOf(f, 'n'), none);
    const next = create(f.driver, { storeId: 'store-2', generation: 1, commands: ['site-add'] });
    await kind(finishAdd({ ...f, store: next }, run, 'completed', ['database'], proven), 'won', 'the new id');
    assert.deepEqual(await identityOf(f, 'n'), written('n'));
  },

  async 'site identity: only a completed add takes it, and only in its forms'(host, create) {
    const f = await adders(host, create);
    const run = await runningAdd(f, 'n');
    for (const [state, steps] of [['partial', ['database']], ['failed', []], ['unknown', null]]) {
      assert.throws(() => finishAdd(f, run, state, steps, proven), /Invalid store input: identity/, state);
    }
    for (const [name, value] of [['accountId', 'A'.repeat(32)], ['accountId', undefined], ['workerId', 'b'.repeat(31)],
      ['workerId', null], ['nonce', 'c'.repeat(21)], ['nonce', 1]]) {
      assert.throws(() => finishAdd(f, run, 'completed', ['database'], { ...proven, [name]: value }),
        new RegExp('Invalid store input: ' + name), name);
    }
    assert.throws(() => f.store.operations.finish({ ...run, claimId: id(), state: 'completed',
      result: { code: 0, ok: true }, identity: proven }), /Invalid store input: identity/, 'not an add');
  },

  async 'grants: an old word that is not an action can be removed and not given'(host, create) {
    const f = await setup(host, create);
    const input = f.grant('dev', 'legacy.word');
    await f.driver.atomic([{ sql: "INSERT INTO grant_actions VALUES ('legacy.word')", params: [] },
      { sql: "INSERT INTO grants VALUES ('t', 'dev', 's', 'legacy.word')", params: [] },
      { sql: "DELETE FROM grant_actions WHERE action = 'legacy.word'", params: [] }]);
    assert.throws(() => f.store.grants.add(input), /Invalid store input: action/);
    await kind(f.store.grants.remove(input), 'won');
    assert.deepEqual(await rows(f, "SELECT * FROM grants WHERE action = 'legacy.word'"), []);
  },

  async 'site add: a cancelled or expired add that never ran frees its name'(host, create) {
    const f = await adders(host, create);
    const cancel = (operationId, name) => f.store.operations.cancel({ claimId: id(), tenant: 't', site: name, operationId,
      requesterDigest: f.dev.digest });
    const expire = (operationId, name) => f.store.operations.expire({ claimId: id(), actor: 'op', tenant: 't', site: name, operationId });
    const first = await submitAdd(f, 'n');
    await kind(cancel(first, 'n'), 'won');
    assert.equal(await siteState(f, 'n'), 'absent');
    const second = await submitAdd(f, 'n', { key: 'again' });
    await raw(f, 'UPDATE operations SET expires_at = ' + PAST + ' WHERE id = ?', second);
    await kind(expire(second, 'n'), 'won');
    assert.equal(await siteState(f, 'n'), 'absent');
    // An add that waited too long does not hold its name from the next submission.
    const left = await submitAdd(f, 'n', { key: 'third' });
    await raw(f, 'UPDATE operations SET expires_at = ' + PAST + ' WHERE id = ?', left);
    await submitAdd(f, 'n', { key: 'fourth' });
    assert.equal((await addRow(f, left)).state, 'expired');
    assert.equal(await siteState(f, 'n'), 'pending');
    // A row with a run claim was started: a cancel cannot remove its site.
    const run = await runningAdd(f, 'r', { key: 'r' });
    await unchanged(f, () => cancel(run.operationId, 'r'), 'refused', 'running');
    // The end of another operation removes no site.
    const other = await submitWrite(f, 'w');
    await raw(f, "UPDATE sites SET state = 'pending' WHERE tenant = 't' AND id = 's'");
    await kind(f.store.operations.cancel({ claimId: id(), ...site, operationId: other, requesterDigest: f.dev.digest }), 'won');
    assert.equal(await siteState(f, 's'), 'pending');
  },

  async 'site add: an approval binds the digest, two persons and one use'(host, create) {
    const f = await adders(host, create);
    const operationId = await submitAdd(f, 'n');
    const good = await approveInput(f, operationId);
    const refused = async (message, change = {}) =>
      unchanged(f, () => f.store.approvals.issue({ ...good, claimId: id(), ...change }), 'refused', message);
    await refused('wrong digest', { digest: 'f'.repeat(64) });
    await refused('no digest', { digest: null });
    // The same person with a second token and each grant.
    const second = digestOf();
    await kind(f.store.tokens.issue({ claimId: id(), actor: 'op', tenant: 't', principal: 'dev', digest: second, ttl: TTL }), 'won');
    await kind(f.store.grants.add(f.grant('dev', actions.siteAddApprove, { tenant: 't', site: null })), 'won');
    await refused('the requester approves with another token', { approverDigest: second });
    for (const [message, sql] of [['requester token', "UPDATE tokens SET revoked_at = 1 WHERE principal = 'dev'"],
      ['requester grant', "DELETE FROM grants WHERE action = 'sites.add'"],
      ['approver token', "UPDATE tokens SET revoked_at = 1 WHERE principal = 'lead'"],
      ['approver grant', "DELETE FROM grants WHERE action = 'sites.add.approve' AND principal = 'lead'"]]) {
      const tokens = await rows(f, 'SELECT digest, revoked_at FROM tokens');
      const grants = await rows(f, 'SELECT * FROM grants');
      await raw(f, sql);
      await refused(message);
      await f.driver.atomic([{ sql: 'DELETE FROM grants', params: [] },
        ...grants.map(row => ({ sql: 'INSERT INTO grants VALUES (?, ?, ?, ?)', params: Object.values(row) })),
        ...tokens.map(row => ({ sql: 'UPDATE tokens SET revoked_at = ? WHERE digest = ?', params: [row.revoked_at, row.digest] }))]);
    }
    await assert.rejects(async () => f.store.approvals.issue({ ...good, ttl: 300001 }), /Invalid store input: ttl/);
    await kind(f.store.approvals.issue(good), 'won', 'control');
    const claim = { tenant: 't', site: 'n', operationId, approvalId: good.claimId, configRevision: 'c1' };
    const held = async (message, sql, change = {}) => {
      const approvals = await rows(f, 'SELECT expires_at, consumed_at FROM approvals');
      if (sql) await raw(f, sql);
      await unchanged(f, () => f.store.operations.claim({ ...claim, claimId: id(), ...change }), 'refused', message);
      await raw(f, 'UPDATE approvals SET expires_at = ?, consumed_at = ?', approvals[0].expires_at, approvals[0].consumed_at);
    };
    await held('expired approval', 'UPDATE approvals SET expires_at = ' + PAST);
    await held('used approval', 'UPDATE approvals SET consumed_at = 1');
    await held('another configuration', null, { configRevision: 'c2' });
    const results = await Promise.all([1, 2].map(() => f.store.operations.claim({ ...claim, claimId: id() })));
    assert.deepEqual(results.map(result => result.kind).sort(), ['refused', 'won'], 'two claims give one winner');
    // The digest of another command is compared too, when it is given.
    const write = await submitWrite(f, 'w');
    await unchanged(f, () => f.store.approvals.issue({ claimId: id(), ...site, operationId: write,
      approverDigest: f.lead.digest, configRevision: 'c1', ttl: TTL, digest: 'f'.repeat(64) }), 'refused', 'wrong digest of a write');
  },

  async 'site add: one add runs for a tenant and two for the store'(host, create) {
    const f = await adders(host, create);
    const tenants = ['t', 'u', 'v'];
    await kind(f.store.tenants.add({ claimId: id(), actor: 'op', tenant: 'v' }), 'won');
    for (const principal of ['dev', 'lead']) {
      await kind(f.store.principals.add({ claimId: id(), actor: 'op', tenant: 'v', principal }), 'won');
    }
    const people = { t: { dev: f.dev.digest, lead: f.lead.digest } };
    for (const tenant of ['u', 'v']) {
      people[tenant] = {};
      for (const [principal, action] of [['dev', actions.siteAdd], ['lead', actions.siteAddApprove]]) {
        people[tenant][principal] = digestOf();
        await kind(f.store.tokens.issue({ claimId: id(), actor: 'op', tenant, principal, digest: people[tenant][principal], ttl: TTL }), 'won');
        await kind(f.store.grants.add(f.grant(principal, action, { tenant, site: null })), 'won');
      }
    }
    const approvedFor = async (tenant, name) => {
      const operationId = await submitAdd(f, name, { tenant, requesterDigest: people[tenant].dev });
      const input = await approveInput(f, operationId, { approverDigest: people[tenant].lead });
      await kind(f.store.approvals.issue(input), 'won');
      return { tenant, site: name, operationId, approvalId: input.claimId, configRevision: 'c1' };
    };
    const claim = input => f.store.operations.claim({ ...input, claimId: id() });
    const [first, second] = [await approvedFor('t', 'a'), await approvedFor('t', 'b')];
    const [other, third] = [await approvedFor('u', 'a'), await approvedFor(tenants[2], 'a')];
    await kind(claim(first), 'won');
    await kind(claim(second), 'refused', 'the second add of a tenant');
    await kind(claim(other), 'won', 'another tenant');
    await kind(claim(third), 'refused', 'the third add of the store');
    await kind(f.store.operations.recover({ claimId: id(), actor: 'op', tenant: 'u', site: 'a', operationId: other.operationId }), 'won');
    await kind(claim(third), 'won', 'an add that is not running takes no place');
  },

  async 'site add: an unknown add holds the place of its tenant only'(host, create) {
    const f = await adders(host, create);
    const tenants = ['t', 'u'];
    const person = async principal => {
      const digest = digestOf();
      await kind(f.store.tokens.issue({ claimId: id(), actor: 'op', tenant: 'u', principal, digest, ttl: 3600000 }), 'won');
      await kind(f.store.grants.add(f.grant(principal, principal === 'dev' ? actions.siteAdd : actions.siteAddApprove,
        { tenant: 'u', site: null })), 'won');
      return digest;
    };
    const dev = await person('dev'), lead = await person('lead');
    const approvedFor = async (tenant, name) => {
      if (tenant === tenants[0]) return approvedAdd(f, name);
      const operationId = await submitAdd(f, name, { tenant, requesterDigest: dev, key: name });
      const input = await approveInput(f, operationId, { approverDigest: lead });
      await kind(f.store.approvals.issue(input), 'won');
      return { tenant, site: name, operationId, approvalId: input.claimId, configRevision: 'c1' };
    };
    const claim = input => f.store.operations.claim({ ...input, claimId: id() });
    const [first, second, other] = [await approvedFor('t', 'a'), await approvedFor('t', 'b'), await approvedFor('u', 'a')];
    const { claimId: runClaimId } = await kind(claim(first), 'won');
    await kind(f.store.operations.finish({ claimId: id(), actor: 'op', tenant: 't', site: 'a',
      operationId: first.operationId, runClaimId, state: 'unknown', result: null }), 'won');
    await unchanged(f, () => claim(second), 'refused', 'the tenant of the unknown add');
    await kind(claim(other), 'won', 'another tenant');
    await kind(settleAdd(f, first, 'failed', 'left_as_named'), 'won');
    await kind(claim(second), 'won', 'after the settle');
  },

  async 'site add: only completed makes the site active, and the result is closed words'(host, create) {
    const f = await adders(host, create);
    for (const [state, expected] of [['completed', 'active'], ['refused', 'pending'], ['failed', 'pending'],
      ['partial', 'pending'], ['unknown', 'pending']]) {
      const run = await runningAdd(f, state);
      for (const result of [{ steps: ['bucket', 'bucket'] }, { steps: ['worker'] }, { steps: ['route'], url: 'x' },
        { steps: 'route' }]) {
        await assert.rejects(async () => f.store.operations.finish({ ...run, claimId: id(), state, result }),
          /Invalid store input: result/, JSON.stringify(result));
      }
      await unchanged(f, () => f.store.operations.finish({ ...run, claimId: id(), state, result: { code: 0, ok: true } }),
        'refused', 'the result of another command');
      if (state !== 'unknown') await unchanged(f, () => finishAdd(f, run, state, null), 'refused', 'no result');
      // #4374: a state and its steps must agree. refused and failed name none.
      const empty = state === 'refused' || state === 'failed';
      const steps = empty ? [] : ['script', 'probe', 'database', 'kv'];
      if (state !== 'unknown') {
        await assert.rejects(async () => finishAdd(f, run, state, empty ? ['bucket'] : []),
          /Invalid store input: result/, 'contradiction ' + state);
      }
      await kind(finishAdd(f, run, state, steps), 'won', state);
      assert.equal(await siteState(f, state), expected, state);
      assert.equal((await addRow(f, run.operationId)).result,
        JSON.stringify({ site: state, state, steps: empty ? [] : ['probe', 'database', 'kv', 'script'] }));
      // The name is held until the operator settles.
      await unchanged(f, () => f.store.operations.submit(siteAdd(f, state, { key: 'again-' + state })), 'refused', 'held ' + state);
    }
    // A lost run can end with nothing known. The adds above used the limit of the person.
    await raw(f, 'UPDATE operations SET created = created - ' + SUBMISSION_WINDOW);
    await raw(f, "UPDATE operations SET state = 'failed' WHERE state = 'unknown'");
    const run = await runningAdd(f, 'lost');
    await kind(finishAdd(f, run, 'unknown', null), 'won');
    assert.equal((await addRow(f, run.operationId)).result, 'null');
    // The result of an add is for an add only.
    const write = await approved(f, 'w');
    const { claimId: runClaimId } = await kind(f.store.operations.claim({ ...write, claimId: id() }), 'won');
    await unchanged(f, () => f.store.operations.finish({ claimId: id(), actor: 'op', ...site, operationId: write.operationId,
      runClaimId, state: 'completed', result: { steps: ['bucket'] } }), 'refused', 'a write with the result of an add');
  },

  async 'site add: the operator settles with evidence, and a name is freed only when nothing is left'(host, create) {
    const f = await adders(host, create);
    const lost = async (name, extra) => {
      const run = await runningAdd(f, name, extra);
      await kind(f.store.operations.recover({ claimId: id(), ...run }), 'won');
      return run;
    };
    // W8, #4372: no evidence word closes an add that still runs.
    const running = await runningAdd(f, 'r');
    for (const [evidence, states] of Object.entries(ADD_EVIDENCE)) {
      for (const state of states) {
        await unchanged(f, () => settleAdd(f, running, state, evidence), 'refused', 'running ' + state + ' ' + evidence);
      }
    }
    await kind(finishAdd(f, running, 'refused', []), 'won');
    const run = await lost('n');
    const refused = (state, evidence, message) => unchanged(f, () => settleAdd(f, run, state, evidence), 'refused', message);
    await unchanged(f, () => f.store.operations.settle({ claimId: id(), actor: 'op', tenant: 't', site: 'n',
      operationId: run.operationId, state: 'failed' }), 'refused', 'no evidence');
    for (const [state, evidence] of [['completed', 'nothing_left'], ['completed', 'left_as_named'], ['partial', 'nothing_left'],
      ['failed', 'site_answers'], ['failed', 'looks_fine']]) {
      await assert.rejects(async () => settleAdd(f, run, state, evidence), /Invalid store input: evidence/, state + ' ' + evidence);
    }
    await kind(settleAdd(f, run, 'failed', 'left_as_named'), 'won');
    assert.equal(await siteState(f, 'n'), 'pending');
    await unchanged(f, () => f.store.operations.submit(siteAdd(f, 'n', { key: 'again' })), 'refused', 'the name is held');
    // Later the operator removed what was left.
    await kind(settleAdd(f, run, 'failed', 'nothing_left'), 'won');
    assert.equal(await siteState(f, 'n'), 'absent');
    assert.equal((await rows(f, "SELECT count(*) AS n FROM audit WHERE event = 'operation.settle.failed.nothing_left'"))[0].n, 1);
    // A new add of the name is not touched by a settle of the old one.
    const next = await lost('n', { key: 'next' });
    await refused('failed', 'nothing_left', 'the old add');
    await refused('completed', 'site_answers', 'the old add');
    await kind(settleAdd(f, next, 'completed', 'site_answers'), 'won');
    assert.equal(await siteState(f, 'n'), 'active');
    await unchanged(f, () => settleAdd(f, next, 'failed', 'nothing_left'), 'refused', 'an active site');
    // A settle also ends an add that the run ended as partial, and writes the new state in its result.
    const partial = await runningAdd(f, 'p');
    await kind(finishAdd(f, partial, 'partial', ['bucket']), 'won');
    await kind(settleAdd(f, partial, 'completed', 'site_answers'), 'won');
    assert.equal((await addRow(f, partial.operationId)).result, JSON.stringify({ site: 'p', state: 'completed', steps: ['bucket'] }));
    assert.equal(await siteState(f, 'p'), 'active');
    // Another command takes no evidence word.
    const write = await approved(f, 'w');
    await kind(f.store.operations.claim({ ...write, claimId: id() }), 'won');
    await kind(f.store.operations.recover({ claimId: id(), actor: 'op', ...site, operationId: write.operationId }), 'won');
    await unchanged(f, () => settleAdd(f, { ...site, operationId: write.operationId }, 'failed', 'nothing_left'),
      'refused', 'a write');
  },

  async 'site add: at a start each running add becomes unknown, and nothing else changes'(host, create) {
    const f = await adders(host, create);
    const write = await approved(f, 'w');
    await kind(f.store.operations.claim({ ...write, claimId: id() }), 'won');
    const run = await runningAdd(f, 'n');
    const queued = await submitAdd(f, 'q', { key: 'q' });
    assert.deepEqual(await f.store.operations.recoverAdds({ actor: 'service' }),
      { kind: 'done', recovered: [run.operationId], left: [] });
    assert.equal((await addRow(f, run.operationId)).state, 'unknown');
    assert.equal((await addRow(f, queued)).state, 'queued');
    assert.equal((await addRow(f, write.operationId)).state, 'running');
    assert.deepEqual(await f.store.operations.recoverAdds({ actor: 'service' }), { kind: 'done', recovered: [], left: [] });
    const blind = f.using({ ...f.driver, async read() { throw new StoreError('unavailable'); } });
    assert.deepEqual(await blind.operations.recoverAdds({ actor: 'service' }), { kind: 'unavailable' });
  },

  async 'site add: the requester and a holder of a grant can look it up, and no other'(host, create) {
    const f = await adders(host, create);
    const operationId = await submitAdd(f, 'n');
    const look = (callerDigest, tenant = 't') => f.store.operations.getAdd({ tenant, operationId, callerDigest });
    const row = await addRow(f, operationId);
    for (const [digest, message] of [[f.dev.digest, 'requester'], [f.lead.digest, 'approver']]) {
      const found = await look(digest);
      assert.deepEqual([found.id, found.site, found.state, found.digest, found.request],
        [operationId, 'n', 'queued', row.digest, siteAddRequest('n')], message);
      assert.deepEqual(Object.keys(found), ['id', 'tenant', 'site', 'state', 'digest', 'request', 'result',
        'created', 'updated', 'expires_at']);
    }
    assert.equal(await look(f.stranger.digest), null, 'another tenant');
    assert.equal(await look(f.stranger.digest, 'u'), null, 'another tenant, its own name');
    const write = await submitWrite(f, 'w');
    assert.equal(await f.store.operations.getAdd({ tenant: 't', operationId: write, callerDigest: f.dev.digest }), null,
      'not an add');
    await raw(f, "DELETE FROM grants WHERE action = 'sites.add.approve'");
    assert.equal(await look(f.lead.digest), null, 'no grant');
    await raw(f, "UPDATE tokens SET revoked_at = 1 WHERE principal = 'dev'");
    assert.equal(await look(f.dev.digest), null, 'revoked requester');
    assert.equal(await f.store.operations.getAdd({ tenant: 't', operationId: id(), callerDigest: f.lead.digest }), null);
  },

  async 'site add: a tenant and a person have their own submit limit'(host, create) {
    const f = await adders(host, create);
    const people = [f.dev.digest];
    for (const principal of ['more', 'last']) {
      const digest = digestOf();
      await kind(f.store.principals.add({ claimId: id(), actor: 'op', tenant: 't', principal }), 'won');
      await kind(f.store.tokens.issue({ claimId: id(), actor: 'op', tenant: 't', principal, digest, ttl: 3600000 }), 'won');
      await kind(f.store.grants.add(f.grant(principal, actions.siteAdd, { tenant: 't', site: null })), 'won');
      people.push(digest);
    }
    let n = 0;
    const send = requesterDigest => f.store.operations.submit(siteAdd(f, 'n' + ++n, { requesterDigest }));
    // A cancelled add counts too, so the queue limits are not the cause.
    const fill = async (requesterDigest, count) => {
      for (let i = 0; i < count; i++) {
        const submission = siteAdd(f, 'n' + ++n, { requesterDigest });
        await kind(f.store.operations.submit(submission), 'won', 'add ' + n);
        await kind(f.store.operations.cancel({ claimId: id(), tenant: 't', site: submission.site,
          operationId: submission.claimId, requesterDigest }), 'won');
      }
    };
    await fill(people[0], 5);
    const own = await kind(send(people[0]), 'limited', 'a person');
    assert.ok(own.retryAfter > 0 && own.retryAfter <= SUBMISSION_WINDOW);
    await submitWrite(f, 'a write is not limited by adds');
    await fill(people[1], 5);
    await kind(send(people[2]), 'limited', 'the tenant');
    await raw(f, 'UPDATE operations SET created = created - ' + SUBMISSION_WINDOW);
    await kind(send(people[2]), 'won', 'after the window');
  },

  async 'operator: a resume needs a suspended site and its admin origin'(host, create) {
    const f = await setup(host, create);
    const set = change => f.store.enrollments.set({ claimId: id(), actor: 'op', ...site, adminOrigin: 'https://wp.example',
      state: 'active', expectedRevision: 1, resume: true, ...change });
    await kind(set(), 'refused', 'the site is active');
    await kind(set({ state: 'suspended', resume: false }), 'won');
    await kind(set({ expectedRevision: 2, adminOrigin: 'https://other.example' }), 'refused', 'another origin');
    await kind(set({ expectedRevision: 2, site: 's2' }), 'refused', 'a site with no enrollment');
    await kind(set({ expectedRevision: 2 }), 'won', 'control');
    assert.equal((await f.store.enrollments.get('t', 's')).state, 'active');
  },

  async 'operator: the tenant list counts what each tenant has'(host, create) {
    const f = await setup(host, create);
    const counts = async () => (await f.store.tenants.list()).map(row =>
      [row.id, row.sites, row.enrolled, row.principals, row.passkeys, row.tokens].join());
    assert.deepEqual(await counts(), ['t,2,1,2,0,2', 'u,1,0,2,0,1']);
    await enabledPasskey(f, 'lead', 'listed');
    await raw(f, 'UPDATE tokens SET expires_at = ' + PAST + " WHERE tenant = 'u'");
    await raw(f, 'UPDATE tokens SET revoked_at = 1 WHERE digest = ?', f.dev.digest);
    assert.deepEqual(await counts(), ['t,2,1,2,1,1', 'u,1,0,2,0,0']);
  },

  async 'operations: retry, cancel, expiry and scope'(host, create) {
    const f = await setup(anyWork(host), create);
    const input = { ...site, key: 'k', request: writeRequest, action: actions.write, requesterDigest: f.dev.digest, ttl: TTL };
    const submit = change => f.store.operations.submit({ ...input, claimId: id(), ...change });
    const { claimId: operationId } = await kind(submit(), 'won');
    assert.equal((await kind(submit(), 'existing')).operation.id, operationId);
    await kind(submit({ request: JSON.stringify({ command: 'write', value: 2 }) }), 'conflict');
    const secondToken = digestOf();
    await kind(f.store.tokens.issue({ claimId: id(), actor: 'op', tenant: 't', principal: 'dev', digest: secondToken, ttl: TTL }), 'won');
    await kind(submit({ requesterDigest: secondToken }), 'conflict', 'a retry with another token');
    await kind(submit({ key: 'k2', requesterDigest: f.lead.digest }), 'refused', 'no grant');
    await kind(submit({ key: 'k2', request: JSON.stringify({ command: 'restore' }), action: actions.restore }), 'refused',
      'a write grant is not a restore grant');
    await kind(submit({ key: 'k2', site: 's2' }), 'refused', 'another site');
    await kind(submit({ key: 'k2', tenant: 'u' }), 'refused', 'another tenant');
    for (const change of [{ action: actions.packagesWrite }, { action: actions.restore }, { action: actions.siteRead },
      { request: '{ "command": "write" }' }, { request: '{"command":"remove","command":"write"}' },
      { request: '{"command":"\\u0077rite"}' }, { ttl: 0 }, { ttl: 86400001 }, { changeId: 'c' }]) {
      await assert.rejects(async () => submit({ key: 'k3', ...change }), /Invalid store input/, JSON.stringify(change));
    }
    await assert.rejects(async () => f.store.operations.submit(testChange(f, 'x', { request: writeRequest })), /Invalid store input/);
    await kind(f.store.operations.submit(testChange(f, 'x', { action: actions.packagesWrite })), 'refused', 'the test grant is separate');
    await kind(f.store.operations.submit(testChange(f, 'x', { enrollmentRevision: 2 })), 'refused');
    await kind(f.store.operations.submit(testChange(f, 'x', { policyRevision: 2 })), 'refused');
    const cancel = requesterDigest => f.store.operations.cancel({ claimId: id(), ...site, operationId, requesterDigest });
    await kind(cancel(f.lead.digest), 'refused', 'another person');
    await kind(cancel(f.dev.digest), 'won');
    await kind(cancel(f.dev.digest), 'refused', 'already cancelled');
    assert.equal(await stateOf(f, operationId), 'cancelled');
    const late = await submitWrite(f, 'late');
    const expire = () => f.store.operations.expire({ claimId: id(), actor: 'op', ...site, operationId: late });
    await kind(expire(), 'refused', 'not expired yet');
    await raw(f, 'UPDATE operations SET expires_at = NULL WHERE id = ?', late);
    await kind(f.store.approvals.issue({ claimId: id(), ...site, operationId: late, approverDigest: f.lead.digest,
      configRevision: 'c1', ttl: TTL }), 'refused', 'version 1 work has no expiry');
    await kind(expire(), 'won');
    const page = await f.store.operations.historyPage('t', 's', { limit: 1 });
    assert.equal(page.operations.length, 1);
    assert.equal((await f.store.operations.historyPage('t', 's', { cursor: page.nextCursor })).operations.length, 1);
    assert.equal(await f.store.operations.get('u', 's', late), null);
  },

  async 'operations: a suspended site stops its queued work for good'(host, create) {
    const f = await setup(host, create);
    const [stopped, control] = [await confirmable(f, 'c1'), await confirmable(f, 'c2')];
    const enrollment = (state, expectedRevision) => f.store.enrollments.set({ claimId: id(), actor: 'op', ...site,
      adminOrigin: 'https://wp.example', state, expectedRevision });
    const confirm = input => f.store.challenges.confirm({ ...input, claimId: id() });
    const challenge = operationId => f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'confirm',
      digest: digestOf(), operationId, ttl: TTL });
    await kind(confirm(control), 'won', 'an active site');
    await kind(f.store.operations.completeTest({ claimId: id(), ...site, operationId: control.operationId,
      runClaimId: (await f.store.operations.get('t', 's', control.operationId)).run_claim }), 'won');
    for (const [state, revision] of [['suspended', 1], ['active', 2]]) {
      await kind(enrollment(state, revision), 'won');
      await kind(confirm(stopped), 'refused', state);
      await kind(challenge(stopped.operationId), 'refused', state);
    }
    assert.equal(await stateOf(f, stopped.operationId), 'queued');
    // New work of the active site is not stopped.
    const fresh = testChange(f, 'c3', { enrollmentRevision: 3 });
    await kind(f.store.operations.submit(fresh), 'won');
    await kind(challenge(fresh.claimId), 'won');
  },

  async 'operations: the action of a row decides, also when another parser reads a different command'(host, create) {
    const f = await setup(host, create);
    await kind(f.store.grants.add(f.grant('dev', actions.remove)), 'won');
    // Go decodes this text into a struct as "remove" (#3446). JavaScript reads "write".
    const request = '{"command":"write","Command":"remove"}';
    const input = { ...site, key: 'k', request, requesterDigest: f.dev.digest, ttl: TTL };
    await assert.rejects(async () => f.store.operations.submit({ ...input, claimId: id(), action: actions.remove }), /Invalid store input: action/);
    // Under the limit of Bunny Database neither reading of a text starts work.
    const limited = testChangeOnly(f).store;
    await kind(limited.operations.submit({ ...input, claimId: id(), action: actions.write }), 'unsupported');
    await kind(limited.operations.submit(testChange(f, 'c1', { request: '{"command":"test-change","Command":"remove"}' })), 'unsupported');
    const full = unlimited(f), operation = await approved(full, 'k', { request });
    await kind(full.store.operations.claim({ ...operation, claimId: id() }), 'won');
    // An executor uses one of these two values, and they are equal.
    const row = await f.store.operations.get('t', 's', operation.operationId);
    assert.deepEqual([row.state, row.required_action, requiredAction(row.request)], ['running', actions.write, actions.write]);
  },

  async 'passkeys: a link and challenge work once, and the code must match'(host, create) {
    const f = await setup(host, create);
    const { input, pendingId, code } = await registerPasskey(f, 'dev', 'cred');
    await kind(f.store.passkeys.register({ ...input, claimId: id() }), 'refused', 'link and challenge used again');
    assert.equal((await f.store.passkeys.pending('t', 's'))[0].short_code, code);
    const accept = change => f.store.passkeys.accept({ claimId: id(), actor: 'op', ...site, pendingId, code, ...change });
    await kind(accept({ code: '0000-0000-0000-0000' }), 'refused');
    await kind(accept({ site: 's2' }), 'refused');
    assert.equal(await f.store.passkeys.get('t', 's', 'cred'), null);
    await kind(accept(), 'won');
    await kind(accept(), 'refused');
    const old = await registerPasskey(f, 'dev', 'old');
    await kind(f.store.enrollments.set({ claimId: id(), actor: 'op', ...site, adminOrigin: 'https://wp.example',
      state: 'suspended', expectedRevision: 1 }), 'won');
    await kind(f.store.passkeys.accept({ claimId: id(), actor: 'op', ...site, pendingId: old.pendingId, code: old.code }), 'refused', 'suspended');
    await kind(f.store.enrollments.set({ claimId: id(), actor: 'op', ...site, adminOrigin: 'https://wp.example',
      state: 'active', expectedRevision: 1 }), 'refused', 'old revision');
  },

  async 'passkeys: policy, counter and purpose limit a confirmation'(host, create) {
    const f = await setup(host, create);
    const input = await confirmable(f);
    await enabledPasskey(f, 'lead', 'lead_key');
    const confirm = change => f.store.challenges.confirm({ ...input, claimId: id(), ...change });
    await raw(f, "UPDATE passkeys SET sign_count = 5 WHERE credential_id = 'cred_c1'");
    await kind(confirm({ signCount: 5 }), 'refused', 'the counter did not grow');
    await kind(confirm({ signCount: 0 }), 'refused', 'the counter went back');
    await kind(confirm({ credentialId: 'none', signCount: 6 }), 'refused');
    await kind(f.store.challenges.refuse({ ...input, claimId: id(), signCount: 6 }), 'refused', 'a confirm challenge refused work');
    const challengeDigest = digestOf(), submission = testChange(f, 'c2');
    await kind(f.store.operations.submit(submission), 'won');
    await kind(f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'refuse', digest: challengeDigest,
      operationId: submission.claimId, ttl: TTL }), 'won');
    const refusal = { ...input, operationId: submission.claimId, challengeDigest, signCount: 6 };
    await kind(f.store.challenges.confirm({ ...refusal, claimId: id() }), 'refused', 'a refuse challenge confirmed work');
    await kind(f.store.challenges.refuse({ ...refusal, claimId: id() }), 'won');
    assert.equal(await stateOf(f, submission.claimId), 'refused');
    assert.equal((await f.store.passkeys.get('t', 's', 'cred_c1')).sign_count, 6);
    await kind(confirm({ signCount: 7 }), 'won', 'control');
  },

  async 'N23: without a policy for one person, no passkey confirms'(host, create) {
    const f = await setup(host, create);
    const input = await confirmable(f);
    await enabledPasskey(f, 'lead', 'lead_key');
    await kind(f.store.grants.add(f.grant('lead', actions.testChange)), 'won');
    const refused = async reason => {
      // The first passkey belongs to the requester, the second to another person.
      for (const credentialId of [input.credentialId, 'lead_key']) {
        await kind(f.store.challenges.confirm({ ...input, credentialId, claimId: id() }), 'refused', reason + ': ' + credentialId);
      }
      assert.equal(await stateOf(f, input.operationId), 'queued');
    };
    await raw(f, 'UPDATE policies SET self_confirm = 0');
    await refused('the policy needs a second person');
    const challengeDigest = digestOf(), submission = testChange(f, 'c2');
    await kind(f.store.operations.submit(submission), 'won');
    await kind(f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'refuse', digest: challengeDigest,
      operationId: submission.claimId, ttl: TTL }), 'won');
    await kind(f.store.challenges.refuse({ ...input, claimId: id(), operationId: submission.claimId, challengeDigest }), 'won',
      'one person can always refuse');
    const [policy] = await rows(f, "SELECT * FROM policies WHERE site = 's'");
    await raw(f, "DELETE FROM policies WHERE site = 's'");
    await refused('no policy');
    const names = Object.keys(policy);
    await raw(f, `INSERT INTO policies (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, ...Object.values(policy));
    await refused('the policy needs a second person');
    await raw(f, 'UPDATE policies SET self_confirm = 1');
    await kind(f.store.challenges.confirm({ ...input, credentialId: 'lead_key', claimId: id() }), 'won', 'control');
  },

  async 'N23: a passkey confirms only with a current grant of its principal'(host, create) {
    const f = await setup(host, create);
    const right = () => f.grant('lead', actions.testChange);
    await kind(f.store.grants.add(right()), 'won');
    const input = await confirmable(f, 'c1', 'confirm', 'lead');
    const confirm = () => f.store.challenges.confirm({ ...input, claimId: id() });
    await kind(f.store.grants.remove(right()), 'won');
    await kind(confirm(), 'refused', 'the grant was removed after the challenge');
    await raw(f, "DELETE FROM grants WHERE principal = 'lead'");
    await kind(confirm(), 'refused', 'no grant');
    for (const [name, grant] of [['another site', f.grant('lead', actions.testChange, { tenant: 't', site: 's2' })],
      ['another tenant', f.grant('lead', actions.testChange, { tenant: 'u', site: 's' })],
      ['another action', f.grant('lead', actions.packagesWrite)]]) {
      await kind(f.store.grants.add(grant), 'won');
      await kind(confirm(), 'refused', 'a grant for ' + name);
    }
    assert.equal(await stateOf(f, input.operationId), 'queued');
    await kind(f.store.grants.add(right()), 'won');
    await kind(confirm(), 'won', 'control');
    // A refusal only stops work, so it needs no grant.
    await kind(f.store.operations.recover({ claimId: id(), actor: 'op', ...site, operationId: input.operationId }), 'won');
    await raw(f, "DELETE FROM grants WHERE principal = 'lead'");
    const refusal = await confirmable(f, 'c2', 'refuse', 'lead');
    await kind(f.store.challenges.refuse({ ...refusal, claimId: id() }), 'won', 'a refusal with no grant');
  },

  async 'N9: a driver with a limit takes only the test change, and a driver that does not say takes nothing'(host, create) {
    const f = await setup(host, create);
    const full = f.using(lifted(f.driver));
    for (const action of [actions.packagesWrite, actions.restore]) await kind(f.store.grants.add(f.grant('dev', action)), 'won');
    await kind(f.store.grants.add(f.grant('lead', actions.testChange)), 'won');
    let requests = 0;
    const limited = work => f.using({ work, read(s) { requests++; return f.driver.read(s); }, atomic(s) { requests++; return f.driver.atomic(s); } });
    const work = (key, action, command, extra = {}) => ({ claimId: id(), ...site, key, request: JSON.stringify({ command, ...extra }), action,
      requesterDigest: f.dev.digest, ttl: TTL });
    const change = (key, action, command, extra) => ({ ...work(key, action, command, extra), changeId: key, enrollmentRevision: 1, policyRevision: 1 });
    const others = [work('write', actions.write, 'write'), work('restore', actions.restore, 'restore'),
      change('install', actions.packagesWrite, 'install'), change('name', actions.packagesWrite, 'test-change'),
      change('text', actions.testChange, 'install'),
      // Another person, because one person can have only 5 queued operations.
      { ...change('more', actions.testChange, 'test-change', { value: 1 }), requesterDigest: f.lead.digest }];
    const before = await everything(f);
    for (const input of others) await kind(limited(WORK.testChange).operations.submit(input), 'unsupported', input.key);
    // The input cannot give a wider limit.
    await kind(limited(WORK.testChange).operations.submit({ ...others[0], work: WORK.any }), 'unsupported');
    for (const value of [undefined, null, '', true, 'ANY', [WORK.any], { any: true }]) {
      for (const input of [others[0], testChange(f, 'none')]) await kind(limited(value).operations.submit(input), 'unsupported', String(value));
    }
    assert.equal(requests, 0, 'a refusal sent a request');
    assert.equal(await everything(f), before);
    // The controls: the same input wins with no limit, so the rows below are valid work.
    for (const input of others) await kind(full.operations.submit(input), 'won', input.key);

    // Other work that is in the store already never starts.
    const approval = { ...site, operationId: others[0].claimId, approverDigest: f.lead.digest, configRevision: 'c1', ttl: TTL };
    const store = limited(WORK.testChange);
    await kind(store.approvals.issue({ claimId: id(), ...approval }), 'refused');
    const { claimId: approvalId } = await kind(full.approvals.issue({ claimId: id(), ...approval }), 'won');
    const claim = { ...site, operationId: others[0].claimId, approvalId, configRevision: 'c1' };
    await kind(store.operations.claim({ claimId: id(), ...claim }), 'refused');
    const credentialId = await enabledPasskey({ ...f, store }, 'dev', 'cred');
    let signCount = 0;
    const confirmation = async operationId => {
      const challengeDigest = digestOf();
      await kind(store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'confirm', digest: challengeDigest, operationId, ttl: TTL }), 'won');
      return { ...site, operationId, challengeDigest, credentialId, signCount: ++signCount, backupState: false };
    };
    const finish = async (operationId, runClaimId) => kind(store.operations.finish({ claimId: id(), actor: 'op', ...site, operationId, runClaimId,
      state: 'completed', result: { code: 0, ok: true } }), 'won');
    for (const { key, claimId } of others.slice(2)) {
      const input = await confirmation(claimId);
      for (const value of [WORK.testChange, undefined]) await kind(limited(value).challenges.confirm({ claimId: id(), ...input }), 'refused', key);
      assert.equal(await stateOf(f, claimId), 'queued', key);
      const run = await kind(full.challenges.confirm({ claimId: id(), ...input }), 'won', key);
      await finish(claimId, run.claimId);
    }
    await finish(claim.operationId, (await kind(full.operations.claim({ claimId: id(), ...claim }), 'won')).claimId);

    // The control: the test change goes from its request to its result under the limit.
    const submission = testChange(f, 'test');
    await kind(store.operations.submit(submission), 'won');
    await kind(store.operations.submit({ ...submission, claimId: id() }), 'existing');
    const input = await confirmation(submission.claimId);
    const run = await kind(store.challenges.confirm({ claimId: id(), ...input }), 'won');
    await finish(submission.claimId, run.claimId);
    assert.equal(await stateOf(f, submission.claimId), 'completed');
    const cancelled = testChange(f, 'cancel');
    await kind(store.operations.submit(cancelled), 'won');
    await kind(store.operations.cancel({ claimId: id(), ...site, operationId: cancelled.claimId, requesterDigest: f.dev.digest }), 'won');
  },

  async 'N23: two bearer tokens never start package work'(host, create) {
    const f = await setup(anyWork(host), create);
    await kind(f.store.grants.add(f.grant('dev', actions.packagesWrite)), 'won');
    const issue = operationId => f.store.approvals.issue({ claimId: id(), ...site, operationId,
      approverDigest: f.lead.digest, configRevision: 'c1', ttl: TTL });
    // An approval that no method can make. It is valid in every other way.
    const forge = async operationId => {
      const approvalId = id();
      await raw(f, `INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
          digest, config_revision, action, requester_token, approver_token)
        SELECT ?, 'lead', principal, tenant, site, id, expires_at, digest, 'c1', required_action, requester_token, ?
        FROM operations WHERE id = ?`, approvalId, f.lead.digest, operationId);
      return f.store.operations.claim({ claimId: id(), ...site, operationId, approvalId, configRevision: 'c1' });
    };
    for (const action of [actions.testChange, actions.packagesWrite]) {
      const submission = testChange(f, action, { action });
      await kind(f.store.operations.submit(submission), 'won');
      await kind(issue(submission.claimId), 'refused', 'approval of ' + action);
      await kind(forge(submission.claimId), 'refused', 'claim of ' + action);
      assert.equal(await stateOf(f, submission.claimId), 'queued');
    }
    const control = await submitWrite(f);
    await kind(issue(control), 'won', 'control');
    await kind(forge(control), 'won', 'control');
  },

  async 'operations: a finish keeps only the public result, and ended work never starts again'(host, create) {
    const f = await setup(anyWork(host), create);
    const input = await approved(f, 'k');
    const { claimId: runClaimId } = await kind(f.store.operations.claim({ ...input, claimId: id() }), 'won');
    const finish = { actor: 'op', ...site, operationId: input.operationId, runClaimId, state: 'partial',
      result: { code: 1, ok: false, extra: 'private-extra', error: { kind: 'provider', message: 'private-message' } } };
    await kind(f.store.operations.finish({ ...finish, claimId: id(), runClaimId: id() }), 'refused', 'another run');
    await kind(f.store.operations.finish({ ...finish, claimId: id() }), 'won');
    const row = await f.store.operations.get('t', 's', input.operationId);
    assert.equal(row.state, 'partial');
    assert.equal(JSON.parse(row.result).code, 1);
    assert.doesNotMatch(row.result, /private/);
    await raw(f, 'UPDATE approvals SET consumed_at = NULL, consumed_claim = NULL');
    for (const state of ['partial', 'completed', 'failed', 'refused', 'cancelled', 'expired', 'unknown']) {
      await raw(f, 'UPDATE operations SET state = ? WHERE id = ?', state, input.operationId);
      await kind(f.store.operations.claim({ ...input, claimId: id() }), 'refused', state);
    }
    await raw(f, "UPDATE operations SET state = 'queued' WHERE id = ?", input.operationId);
    await kind(f.store.operations.claim({ ...input, claimId: id() }), 'won', 'control');
  },

  async 'approvals: an approval needs queued work and current authority of two people'(host, create) {
    const f = await setup(anyWork(host), create);
    const operationId = await submitWrite(f);
    const issue = (change = {}) => f.store.approvals.issue({ claimId: id(), ...site, operationId,
      approverDigest: f.lead.digest, configRevision: 'c1', ttl: 300000, ...change });
    assert.throws(() => issue({ ttl: 300001 }), /Invalid store input: ttl/);
    const grant = where => f.grant('lead', actions.approve, where);
    await kind(f.store.grants.remove(grant()), 'won');
    await kind(f.store.grants.add(grant({ tenant: 't', site: null })), 'won');
    await kind(issue(), 'refused', 'a grant for the tenant only');
    await kind(f.store.grants.add(grant()), 'won');
    const change = async (name, sql, undo) => {
      await raw(f, sql);
      await kind(issue(), 'refused', name);
      await raw(f, undo);
    };
    await change('approver token revoked', "UPDATE tokens SET revoked_at = 1 WHERE principal = 'lead'",
      "UPDATE tokens SET revoked_at = NULL WHERE principal = 'lead'");
    await change('approver token expired', 'UPDATE tokens SET expires_at = expires_at - 7200000 WHERE digest = \'' + f.lead.digest + "'",
      'UPDATE tokens SET expires_at = expires_at + 7200000 WHERE digest = \'' + f.lead.digest + "'");
    await change('requester grant removed', "UPDATE grants SET site = 's2' WHERE action = 'sites.write'",
      "UPDATE grants SET site = 's' WHERE action = 'sites.write'");
    await change('requester token of another person', "UPDATE operations SET requester_token = '" + f.lead.digest + "'",
      "UPDATE operations SET requester_token = '" + f.dev.digest + "'");
    await change('work is not queued', "UPDATE operations SET state = 'cancelled'", "UPDATE operations SET state = 'queued'");
    await kind(issue(), 'won', 'control');
    await raw(f, "UPDATE operations SET request = ''");
    await kind(issue(), 'refused', 'the request was removed');
  },

  async 'approvals: a changed approval or a changed request never starts work'(host, create) {
    const f = await setup(anyWork(host), create);
    const input = await approved(f, 'k');
    const claim = () => f.store.operations.claim({ ...input, claimId: id() });
    const [approval] = await rows(f, 'SELECT * FROM approvals');
    for (const [column, value] of [['requester', 'lead'], ['approver', 'dev'], ['tenant', 'u'], ['site', 's2'],
      ['operation_id', id()], ['digest', digestOf()], ['config_revision', 'c2'], ['action', actions.remove],
      ['requester_token', f.lead.digest], ['approver_token', f.dev.digest]]) {
      await raw(f, 'UPDATE approvals SET ' + column + ' = ?', value);
      await kind(claim(), 'refused', column);
      assert.equal((await rows(f, 'SELECT consumed_at FROM approvals'))[0].consumed_at, null, column);
      assert.equal(await stateOf(f, input.operationId), 'queued', column);
      await raw(f, 'UPDATE approvals SET ' + column + ' = ?', approval[column]);
    }
    // The approval and the challenge bind the digest, and the store keeps the
    // request of that digest.
    for (const [column, value] of [['request', '{"command":"remove"}'], ['digest', digestOf()], ['required_action', actions.remove]]) {
      await assert.rejects(raw(f, 'UPDATE operations SET ' + column + ' = ?', value), StoreError, column);
    }
    await raw(f, "UPDATE operations SET request = ''");
    await kind(claim(), 'refused', 'the request was removed');
    const second = await approved(f, 'control');
    await kind(f.store.operations.claim({ ...second, claimId: id() }), 'won', 'control');
  },

  async 'tenants: a tenant, a principal and a site are added once, and read by scope'(host, create) {
    const f = await setup(host, create);
    const add = (kindName, change) => f.store[kindName].add({ claimId: id(), actor: 'op', ...change });
    await kind(add('tenants', { tenant: 't' }), 'refused', 'the tenant exists');
    await kind(add('principals', { tenant: 't', principal: 'dev' }), 'refused', 'the principal exists');
    await kind(add('sites', { tenant: 't', site: 's' }), 'refused', 'the site exists');
    await kind(add('principals', { tenant: 'none', principal: 'dev' }), 'refused', 'a principal of no tenant');
    await kind(add('sites', { tenant: 'none', site: 's' }), 'refused', 'a site of no tenant');
    assert.throws(() => add('tenants', { tenant: '' }), /Invalid store input: tenant/);
    assert.throws(() => add('sites', { tenant: 't', site: 'x'.repeat(257) }), /Invalid store input: site/);
    await kind(add('sites', { tenant: 'u', site: 's0' }), 'won', 'control');
    const list = async tenant => (await f.store.sites.list(tenant)).map(row => row.tenant + '/' + row.id);
    assert.deepEqual(await list('t'), ['t/s', 't/s2']);
    assert.deepEqual(await list('u'), ['u/s', 'u/s0']);
    assert.deepEqual(await list('none'), []);
    await kind(f.store.grants.add(f.grant('lead', actions.siteRead, { tenant: 't', site: null })), 'won');
    await kind(f.store.grants.add(f.grant('lead', actions.siteRead, { tenant: 't', site: 's2' })), 'won');
    const grants = async (tenant, site) => (await f.store.grants.list(tenant, site))
      .map(row => [row.tenant, row.principal, row.site, row.action].join(' '));
    assert.deepEqual(await grants('t', 's'), ['t dev s operations.read', 't dev s packages.test_change',
      't dev s sites.write', 't lead s operations.approve']);
    assert.deepEqual(await grants('t', 's2'), ['t lead s2 sites.read']);
    assert.deepEqual(await grants('t', null), ['t lead  sites.read']);
    assert.deepEqual(await grants('u', 's'), ['u lead s operations.approve']);
  },

  async 'audit: verify reports the first row that changed'(host, create) {
    const f = await setup(host, create);
    await kind(f.store.challenges.confirm({ ...await confirmable(f), claimId: id() }), 'won');
    const before = await rows(f, 'SELECT * FROM audit ORDER BY seq');
    const { full } = await f.store.audit.verify();
    assert.match(full, /^[a-f0-9]{64}$/);
    const clean = { ok: true, count: before.length, last: before.at(-1).digest, full };
    assert.deepEqual(await f.store.audit.verify(), clean);
    assert.deepEqual(await f.store.audit.verify({ pageSize: 3 }), clean);
    await raw(f, 'DROP TRIGGER audit_update');
    await raw(f, 'DROP TRIGGER audit_delete');
    // The last row is the confirmation. Its actor holds the credential ID.
    for (const row of [before[0], before[7], before.at(-1)]) {
      for (const column of ['actor', 'subject', 'previous', 'event', 'tenant', 'site', 'claim_id', 'digest']) {
        await raw(f, 'UPDATE audit SET ' + column + " = 'changed' WHERE seq = ?", row.seq);
        const claimId = column === 'claim_id' ? 'changed' : row.claim_id;
        const found = { ok: false, seq: row.seq, claimId, reason: column === 'previous' ? 'previous' : 'digest' };
        assert.deepEqual(await f.store.audit.verify(), found, column);
        assert.deepEqual(await f.store.audit.verify({ pageSize: 3 }), found, column);
        await raw(f, 'UPDATE audit SET ' + column + ' = ? WHERE seq = ?', row[column], row.seq);
        assert.deepEqual(await f.store.audit.verify(), clean, column);
      }
    }
    await raw(f, 'DELETE FROM audit WHERE seq = ?', before[4].seq);
    assert.deepEqual(await f.store.audit.verify(),
      { ok: false, seq: before[5].seq, claimId: before[5].claim_id, reason: 'previous' });
  },

  async 'audit: a digest kept outside the store shows each change'(host, create) {
    const f = await setup(host, create);
    const kept = await f.store.audit.verify();
    const list = await rows(f, 'SELECT * FROM audit ORDER BY seq');
    await raw(f, 'DROP TRIGGER audit_update');
    await raw(f, 'DROP TRIGGER audit_delete');
    // A party who can write to the database changes a row and repairs the chain.
    // The rule for the digest of a row is public, so take it from a real row.
    const other = (await rows(f, 'SELECT * FROM audit WHERE seq = ?', list[3].seq))[0];
    const digest = createHash('sha256').update(JSON.stringify([1, other.claim_id, other.event, other.tenant, other.site,
      other.subject, 'operator:other'])).digest('hex');
    await raw(f, "UPDATE audit SET actor = 'operator:other', digest = ? WHERE seq = ?", digest, list[3].seq);
    await raw(f, 'UPDATE audit SET previous = ? WHERE seq = ?', digest, list[4].seq);
    const repaired = await f.store.audit.verify();
    assert.deepEqual({ ...repaired, full: kept.full }, kept, 'verify alone does not show it');
    assert.notEqual(repaired.full, kept.full);
    await raw(f, 'UPDATE audit SET actor = ?, digest = ? WHERE seq = ?', other.actor, other.digest, other.seq);
    await raw(f, 'UPDATE audit SET previous = ? WHERE seq = ?', other.digest, list[4].seq);
    assert.deepEqual(await f.store.audit.verify(), kept, 'control');
    await raw(f, 'UPDATE audit SET at = at + 1 WHERE seq = ?', other.seq);
    const moved = await f.store.audit.verify();
    assert.deepEqual({ ...moved, full: kept.full }, kept);
    assert.notEqual(moved.full, kept.full, 'at');
    await raw(f, 'UPDATE audit SET at = at - 1 WHERE seq = ?', other.seq);
    // More rows later do not stop a check of the old part.
    await kind(f.store.tenants.add({ claimId: id(), actor: 'op', tenant: 'later' }), 'won');
    assert.notEqual((await f.store.audit.verify()).full, kept.full);
    for (const pageSize of [2, kept.count, 500]) {
      assert.deepEqual(await f.store.audit.verify({ count: kept.count, pageSize }), kept);
    }
    await raw(f, 'DELETE FROM audit WHERE seq >= ?', list.at(-1).seq);
    assert.equal((await f.store.audit.verify()).ok, true, 'control: lost last rows look good');
    assert.deepEqual(await f.store.audit.verify({ count: kept.count }), { ok: false, seq: null, claimId: null, reason: 'count' });
    await assert.rejects(f.store.audit.verify({ count: 0 }), /Invalid store input: count/);
  },

  async 'audit: each row names who acted, and a page is not an operator'(host, create) {
    const f = await setup(anyWork(host), create);
    const input = await confirmable(f);
    await enabledPasskey(f, 'dev', 'second');
    await kind(f.store.challenges.confirm({ ...input, claimId: id(), credentialId: 'second' }), 'won');
    await kind(f.store.operations.recover({ claimId: id(), actor: 'op', ...site, operationId: input.operationId }), 'won');
    await kind(f.store.operations.settle({ claimId: id(), actor: 'op', ...site, operationId: input.operationId, state: 'failed' }), 'won');
    const work = await approved(f, 'k');
    await kind(f.store.operations.claim({ ...work, claimId: id() }), 'won');
    const [{ link_digest: link }] = await rows(f, "SELECT link_digest FROM pending_registrations WHERE credential_id = 'second'");
    const list = await f.store.audit.list('t');
    const last = event => { const row = list.findLast(row => row.event === event); return [row.actor, row.principal]; };
    assert.deepEqual(last('operation.submit'), ['token:' + f.dev.digest, 'dev']);
    assert.deepEqual(last('approval.issue'), ['token:' + f.lead.digest, 'lead']);
    assert.deepEqual(last('operation.claim'), ['approval:' + work.approvalId, 'lead']);
    assert.deepEqual(last('passkey.register'), ['link:' + link, 'dev']);
    // Two passkeys of one person are not the same actor.
    assert.deepEqual(last('operation.confirm'), ['passkey:second', 'dev']);
    assert.deepEqual(last('challenge.register'), ['page:host', null]);
    assert.deepEqual(last('challenge.confirm'), ['page:host', null]);
    assert.deepEqual(last('grant.add'), ['operator:op', null], 'control');
    assert.ok(!(await f.store.audit.list('u')).some(row => row.tenant !== 'u'));
  },

  async 'challenges: the wait at the limit is the time until the oldest live challenge expires'(host, create) {
    const f = await setup(host, create);
    const linkDigest = digestOf(), submission = testChange(f, 'a');
    await kind(f.store.passkeys.issueLink({ claimId: id(), actor: 'op', ...site, principal: 'dev', digest: linkDigest, ttl: TTL }), 'won');
    await kind(f.store.operations.submit(submission), 'won');
    const audits = async () => (await rows(f, 'SELECT count(*) AS n FROM audit'))[0].n;
    for (const [target, purpose, unknown] of [[{ operationId: submission.claimId }, 'confirm', { operationId: id() }],
      [{ linkDigest }, 'register', { linkDigest: digestOf() }]]) {
      const wait = (where = target, tenant = 't', at = 's') => f.store.challenges.retryAfter(tenant, at, where);
      const issue = async ttl => {
        const digest = digestOf();
        await kind(f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose, digest, ttl, ...target }), 'won', purpose);
        return digest;
      };
      const oldest = await issue(TTL / 2);
      for (let i = 1; i < MAX_LIVE_CHALLENGES - 1; i++) await issue(TTL);
      assert.equal(await wait(), null, purpose + ': one below the limit');
      await issue(TTL);
      const before = await audits(), first = await wait();
      assert.ok(first > TTL / 4 && first <= TTL / 2, purpose + ': ' + first);
      assert.equal(await wait(unknown), null, purpose + ': an unknown target');
      assert.equal(await wait(target, 'u'), null, purpose + ': another tenant');
      assert.equal(await wait(target, 't', 's2'), null, purpose + ': another site');
      assert.equal(await audits(), before);
      await raw(f, 'UPDATE challenges SET expires_at = ' + PAST + ' WHERE digest = ?', oldest);
      assert.equal(await wait(), null, purpose + ': after the oldest expired');
      await issue(TTL);
      const next = await wait();
      assert.ok(next > TTL / 2 && next <= TTL, purpose + ': an expired challenge is not the oldest: ' + next);
    }
    for (const where of [{}, { operationId: id(), linkDigest }, { operationId: 'x' }, { linkDigest: 'x' }]) {
      await assert.rejects(async () => f.store.challenges.retryAfter('t', 's', where), /Invalid store input/);
    }
  },

  async 'submissions: the number of queued operations and of new operations for one tenant is fixed'(host, create) {
    const f = await setup(anyWork(host), create);
    await kind(f.store.grants.add(f.grant('lead', actions.write, { tenant: 'u', site: 's' })), 'won');
    // Enough people to reach a limit of the tenant, and one more.
    const people = [f.dev];
    while (people.length <= MAX_QUEUED_OPERATIONS / MAX_QUEUED_PER_PERSON) people.push(await writer(f, 'p' + people.length));
    const last = people.at(-1), second = f.using(await f.reopen());
    const input = (key, person) => ({ claimId: id(), ...site, key, request: writeRequest, action: actions.write,
      requesterDigest: person.digest, ttl: TTL });
    const submit = (key, person = last, change = {}, store = f.store) => store.operations.submit({ ...input(key, person), ...change });
    const total = async () => (await rows(f, "SELECT count(*) AS n FROM operations WHERE tenant = 't'"))[0].n;
    const audits = async () => (await rows(f, 'SELECT count(*) AS n FROM audit'))[0].n;
    const first = input('first', f.dev), turn = i => people[i % (people.length - 1)];
    await kind(f.store.operations.submit(first), 'won');
    for (let i = 1; i < MAX_QUEUED_OPERATIONS - 1; i++) await kind(submit('q' + i, turn(i)), 'won');
    // One place is left. Two service instances at the same time get only that one.
    const race = await Promise.all(Array.from({ length: 6 }, (_, i) => submit('r' + i, last, {}, i % 2 ? f.store : second)));
    assert.deepEqual(race.map(result => result.kind).sort(), [...Array(5).fill('limited'), 'won']);
    assert.equal(await total(), MAX_QUEUED_OPERATIONS);
    const before = await audits();
    assert.equal((await kind(f.store.operations.submit(first), 'existing', 'the same claim')).operation.id, first.claimId);
    assert.equal((await kind(submit('first', f.dev), 'existing', 'the same key')).operation.id, first.claimId);
    await kind(submit('first', f.dev, { request: JSON.stringify({ command: 'write', value: 2 }) }), 'conflict');
    await kind(submit('x', f.lead), 'refused', 'a stranger does not learn of the limit');
    assert.equal(await audits(), before);
    await kind(submit('x', f.stranger, { tenant: 'u' }), 'won', 'another tenant has its own limit');
    // Each of these gives its place back.
    await kind(f.store.operations.cancel({ claimId: id(), ...site, operationId: first.claimId, requesterDigest: f.dev.digest }), 'won');
    await kind(submit('after-cancel'), 'won');
    await kind(submit('x'), 'limited', 'full again');
    const one = "id = (SELECT min(id) FROM operations WHERE tenant = 't' AND state = 'queued' AND expires_at > " + PAST + ')';
    for (const change of ["state = 'refused'", "state = 'expired'", 'expires_at = ' + PAST + ' - 1000']) {
      await raw(f, 'UPDATE operations SET ' + change + ' WHERE ' + one);
      await kind(submit('after ' + change), 'won', change);
      const { retryAfter } = await kind(submit('x'), 'limited', change + ': full again');
      assert.ok(retryAfter > 0 && retryAfter <= TTL, String(retryAfter));
    }
    // The second limit counts each new operation, whatever became of it.
    const cancelAll = () => raw(f, "UPDATE operations SET state = 'cancelled' WHERE tenant = 't' AND state = 'queued'");
    await cancelAll();
    // Give each row to a person in turn, so that only the limit of the tenant is reached.
    for (let i = await total(); i < MAX_SUBMISSIONS; i++) {
      await raw(f, "UPDATE operations SET principal = 'gone' WHERE tenant = 't'");
      await kind(submit('s' + i), 'won');
      await cancelAll();
    }
    await raw(f, "UPDATE operations SET principal = 'gone' WHERE tenant = 't'");
    const { retryAfter } = await kind(submit('x'), 'limited', 'the submissions of the window are used');
    assert.ok(retryAfter > SUBMISSION_WINDOW - TTL && retryAfter <= SUBMISSION_WINDOW, String(retryAfter));
    await raw(f, 'UPDATE operations SET created = created - ? WHERE id = ?', SUBMISSION_WINDOW, first.claimId);
    await kind(submit('x'), 'won', 'the window moved');
    await cancelAll();
    await kind(submit('y'), 'limited');
  },

  // Bunny Database takes only the test change, so this case shows its answers.
  async 'submissions: a driver that takes only the test change has the same limits for a tenant and a person'(host, create) {
    const f = testChangeOnly(await setup(host, create));
    await kind(f.store.grants.add(f.grant('lead', actions.testChange)), 'won');
    let n = 0;
    const submit = (person = f.dev) => f.store.operations.submit(testChange(f, 'c' + n++, { requesterDigest: person.digest }));
    const change = sql => raw(f, "UPDATE operations SET " + sql + " WHERE tenant = 't'");
    const limited = async (person, longest) => {
      const { retryAfter } = await kind(submit(person), 'limited');
      assert.ok(retryAfter > longest - TTL / 2 && retryAfter <= longest, retryAfter + ' is not near ' + longest);
    };
    // The two shares of one person.
    for (let i = 0; i < MAX_QUEUED_PER_PERSON; i++) await kind(submit(), 'won');
    await limited(f.dev, TTL);
    await kind(submit(f.lead), 'won', 'another person');
    await change("state = 'cancelled'");
    while (n < MAX_SUBMISSIONS_PER_PERSON + 2) { await kind(submit(), 'won'); await change("state = 'cancelled'"); }
    await limited(f.dev, SUBMISSION_WINDOW);
    await kind(submit(f.lead), 'won', 'another person after the window');
    // The two limits of the tenant. The rows belong to other people.
    const total = async where => (await rows(f, "SELECT count(*) AS n FROM operations WHERE tenant = 't' AND " + where))[0].n;
    await change("principal = 'gone'");
    while (await total("state = 'queued'") < MAX_QUEUED_OPERATIONS) { await kind(submit(), 'won'); await change("principal = 'gone'"); }
    await limited(f.dev, TTL);
    await change("state = 'cancelled'");
    while (await total('1 = 1') < MAX_SUBMISSIONS) { await kind(submit(), 'won'); await change("principal = 'gone', state = 'cancelled'"); }
    await limited(f.dev, SUBMISSION_WINDOW);
    // Other work gets the answer of the driver, not of a limit.
    await kind(f.store.operations.submit({ claimId: id(), ...site, key: 'w', request: writeRequest, action: actions.write,
      requesterDigest: f.dev.digest, ttl: TTL }), 'unsupported');
  },

  async 'submissions: one person has a share of each limit, over all their tokens and sites'(host, create) {
    const f = await setup(anyWork(host), create);
    const elsewhere = { tenant: 't', site: 's2' }, token = issueToken();
    await kind(f.store.grants.add(f.grant('dev', actions.write, elsewhere)), 'won');
    await kind(f.store.tokens.issue({ claimId: id(), actor: 'op', tenant: 't', principal: 'dev', digest: token.digest, ttl: 3600000 }), 'won');
    const other = await writer(f, 'other', elsewhere), second = f.using(await f.reopen());
    let keys = 0;
    const submit = (change = {}, store = f.store) => { const claimId = id(); return store.operations.submit({ claimId, ...site,
      key: 'k' + ++keys, request: writeRequest, action: actions.write, requesterDigest: f.dev.digest, ttl: TTL, ...change }); };
    const cancel = ({ claimId }) => kind(f.store.operations.cancel({ claimId: id(), ...site, operationId: claimId, requesterDigest: f.dev.digest }), 'won');
    const otherPerson = () => submit({ ...elsewhere, requesterDigest: other.digest });
    const near = (value, expected) => assert.ok(value > expected - TTL / 4 && value <= expected, value + ' is not near ' + expected);

    const mine = [await kind(submit({ ttl: TTL / 2 }), 'won')];
    while (mine.length < MAX_QUEUED_PER_PERSON - 1) mine.push(await kind(submit(), 'won'));
    const race = await Promise.all(Array.from({ length: 4 }, (_, i) => submit({}, i % 2 ? f.store : second)));
    assert.deepEqual(race.map(result => result.kind).sort(), [...Array(3).fill('limited'), 'won']);
    mine.push(race.find(result => result.kind === 'won'));
    near((await kind(submit(), 'limited')).retryAfter, TTL / 2);
    await kind(submit({ ...elsewhere, requesterDigest: token.digest }), 'limited', 'another token and another site');
    await kind(otherPerson(), 'won', 'another person of the tenant');

    // Pairs of submit and cancel leave the queue empty, and still use the second share.
    for (const item of mine) await cancel(item);
    for (let i = mine.length; i < MAX_SUBMISSIONS_PER_PERSON; i++) await cancel(await kind(submit(), 'won', 'pair ' + i));
    near((await kind(submit(), 'limited', 'no submission is left')).retryAfter, SUBMISSION_WINDOW);
    await kind(otherPerson(), 'won', 'another person after the pairs');

    // If both shares are used, the longer wait is the right one.
    const age = ms => raw(f, "UPDATE operations SET created = created - ? WHERE principal = 'dev'", ms);
    await raw(f, "UPDATE operations SET state = 'queued', expires_at = expires_at + ? WHERE principal = 'dev'", SUBMISSION_WINDOW * 2);
    const both = (await kind(submit(), 'limited')).retryAfter;
    assert.ok(both > SUBMISSION_WINDOW, 'the queue has the longer wait: ' + both);
    await age(SUBMISSION_WINDOW);
    await kind(submit(), 'limited', 'the queue alone');
    await raw(f, "UPDATE operations SET state = 'cancelled' WHERE principal = 'dev'");
    await kind(submit(), 'won', 'the window moved');
  },

  async 'test change: the service ends only a confirmed test change, one time'(host, create) {
    const f = await setup(host, create);
    // Work that a bearer approval started is not a test change. A driver with a
    // limit cannot start it, but a store that was moved can hold it.
    const full = unlimited(f), other = await approved(full, 'k');
    const run = await kind(full.store.operations.claim({ ...other, claimId: id() }), 'won');
    const input = await confirmable(f);
    const complete = (change = {}, store = f.store) => store.operations.completeTest({ claimId: id(), ...site,
      operationId: input.operationId, runClaimId: id(), ...change });
    // Even with a row that says that a passkey confirmed it.
    const confirmed = async subject => { const claim = id(); await raw(f, `INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest)
      VALUES (?, 't', 's', 'operation.confirm', ?, 'passkey:x', 0, 'x')`, claim, subject); return claim; };
    const started = (operationId, claim) => raw(f, 'UPDATE operations SET run_claim = ? WHERE id = ?', claim, operationId);
    const forged = await confirmed(other.operationId);
    for (const claim of [run.claimId, forged]) {
      await started(other.operationId, claim);
      await kind(complete({ operationId: other.operationId, runClaimId: claim }), 'refused', 'real work');
    }
    await started(other.operationId, run.claimId);
    await kind(f.store.operations.finish({ claimId: id(), actor: 'op', ...site, operationId: other.operationId,
      runClaimId: run.claimId, state: 'completed', result: null }), 'won');
    await kind(complete(), 'refused', 'still queued');
    const { claimId: runClaimId } = await kind(f.store.challenges.confirm({ ...input, claimId: id() }), 'won');
    await kind(complete(), 'refused', 'another run');
    await kind(complete({ runClaimId, site: 's2' }), 'refused', 'another site');
    await kind(complete({ runClaimId }, f.using(f.driver, 2)), 'refused', 'another generation');
    // The run claim must be a confirmation by passkey, of this operation.
    for (const claim of [input.operationId, forged, id()]) {
      await started(input.operationId, claim);
      await kind(complete({ runClaimId: claim }), 'refused', 'not a confirmation');
    }
    await started(input.operationId, runClaimId);
    const ended = await Promise.all([complete({ runClaimId }), complete({ runClaimId }, f.using(await f.reopen()))]);
    assert.deepEqual(ended.map(result => result.kind).sort(), ['refused', 'won']);
    const row = await f.store.operations.get('t', 's', input.operationId);
    assert.deepEqual([row.state, row.result], ['completed', '{"code":0,"ok":true}']);
    const { claimId } = ended.find(result => result.kind === 'won');
    const entry = (await f.store.audit.list('t')).find(item => item.claim_id === claimId);
    assert.deepEqual([entry.actor, entry.principal], ['service:test-change', null]);
  },

  async 'challenges: only the challenge and the passkey that started an operation match it'(host, create) {
    const f = await setup(host, create);
    const input = await confirmable(f), other = await confirmable(f, 'c2');
    const started = (change = {}) => f.store.challenges.startedWith({ ...site, operationId: input.operationId,
      challengeDigest: input.challengeDigest, credentialId: input.credentialId, ...change });
    const unused = digestOf();
    await kind(f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'confirm', digest: unused,
      operationId: input.operationId, ttl: TTL }), 'won');
    assert.equal(await started(), false, 'not confirmed yet');
    await kind(f.store.challenges.confirm({ ...input, claimId: id() }), 'won');
    assert.equal(await started(), true);
    await raw(f, 'UPDATE challenges SET expires_at = ' + PAST);
    assert.equal(await started(), true, 'an expired challenge');
    for (const [name, change] of Object.entries({
      'a challenge that was never issued': { challengeDigest: digestOf() },
      'a challenge that was not used': { challengeDigest: unused },
      'another passkey': { credentialId: other.credentialId },
      'another operation': { operationId: other.operationId },
      'another site': { site: 's2' },
      'another tenant': { tenant: 'u' },
    })) assert.equal(await started(change), false, name);
  },

  async 'test change: one that was left running ends with the next submission, and nothing else does'(host, create) {
    const f = await setup(host, create);
    const audits = async () => (await rows(f, 'SELECT count(*) AS n FROM audit'))[0].n;
    const left = (where = site, store = f.store) => store.operations.completeLeftTest(where);
    // Real work that runs is not a test change. A submission leaves it as it is.
    const full = unlimited(f), real = await approved(full, 'k');
    const run = await kind(full.store.operations.claim({ ...real, claimId: id() }), 'won');
    const before = await audits();
    await kind(left(), 'none');
    assert.equal(await audits(), before);
    const [first, next] = [await confirmable(f, 'c1'), await confirmable(f, 'c2')];
    assert.equal(await stateOf(f, real.operationId), 'running');
    await kind(f.store.operations.finish({ claimId: id(), actor: 'op', ...site, operationId: real.operationId,
      runClaimId: run.claimId, state: 'completed', result: null }), 'won');

    // The service stops after the confirmation, so the site is not free.
    const confirm = input => f.store.challenges.confirm({ ...input, claimId: id() });
    await kind(confirm(first), 'won');
    await kind(confirm(next), 'refused', 'the site is not free');
    const stopped = await audits();
    await f.store.operations.get('t', 's', first.operationId);
    await f.store.operations.historyPage('t', 's', { limit: 10, cursor: null });
    assert.deepEqual([await stateOf(f, first.operationId), await audits()], ['running', stopped], 'a read writes nothing');
    for (const where of [{ tenant: 't', site: 's2' }, { tenant: 'u', site: 's' }]) await kind(left(where), 'none');
    await kind(left(site, f.using(f.driver, 2)), 'refused', 'another generation');
    const silent = f.using({ ...f.driver, async read() { throw new StoreError('unavailable'); } });
    await kind(left(site, silent), 'unavailable');
    await kind(silent.operations.submit(testChange(f, 'c3')), 'won', 'a submission does not need this step');
    assert.equal(await stateOf(f, first.operationId), 'running');
    await kind(f.store.operations.submit(testChange(f, 'c4')), 'won');
    assert.equal(await stateOf(f, first.operationId), 'completed');
    await kind(left(), 'none', 'again');
    // The next operation can start, and two service instances end it one time.
    await kind(confirm(next), 'won');
    await Promise.all([left(), left(site, f.using(await f.reopen()))]);
    assert.equal(await stateOf(f, next.operationId), 'completed');
    const ends = (await f.store.audit.list('t')).filter(row => row.actor === 'service:test-change').map(row => row.subject);
    assert.deepEqual(ends.sort(), [first.operationId, next.operationId].sort());
  },

  async 'challenges: the number of live challenges for one operation and one link is fixed'(host, create) {
    const f = await setup(host, create);
    const count = async (where = '1 = 1') => (await rows(f, 'SELECT count(*) AS n FROM challenges WHERE ' + where))[0].n;
    const audits = async () => (await rows(f, 'SELECT count(*) AS n FROM audit'))[0].n;
    const operation = async changeId => {
      const submission = testChange(f, changeId);
      await kind(f.store.operations.submit(submission), 'won');
      return { operationId: submission.claimId };
    };
    const link = async () => {
      const linkDigest = digestOf();
      await kind(f.store.passkeys.issueLink({ claimId: id(), actor: 'op', ...site, principal: 'dev', digest: linkDigest, ttl: TTL }), 'won');
      return { linkDigest };
    };
    const second = f.using(await f.reopen());
    for (const [target, other, purposes] of [[await operation('a'), await operation('b'), ['confirm', 'refuse']],
      [await link(), await link(), ['register']]]) {
      const issue = (i, where = target, store = f.store) => store.challenges.issue({ claimId: id(), actor: 'host', ...site,
        purpose: purposes[i % purposes.length], digest: digestOf(), ttl: TTL, ...where });
      const name = purposes[0];
      const [before, start] = [await count(), await audits()];
      for (let i = 0; i < MAX_LIVE_CHALLENGES - 1; i++) await kind(issue(i), 'won', name + ' ' + i);
      // One place is left. Requests at the same time get only that one.
      const race = await Promise.all(Array.from({ length: 6 }, (_, i) => issue(i, target, i % 2 ? f.store : second)));
      assert.deepEqual(race.map(result => result.kind).sort(), [...Array(5).fill('refused'), 'won'], name);
      assert.equal(await count(), before + MAX_LIVE_CHALLENGES, name);
      assert.equal(await audits(), start + MAX_LIVE_CHALLENGES, name);
      await kind(issue(0, other), 'won', name + ': another target has its own limit');
      const one = 'digest = (SELECT min(digest) FROM challenges WHERE used_claim IS NULL AND ' +
        (target.linkDigest ? 'link_digest' : 'operation_id') + " = '" + (target.linkDigest ?? target.operationId) + "')";
      await raw(f, 'UPDATE challenges SET expires_at = ' + PAST + ' WHERE ' + one);
      await kind(issue(0), 'won', name + ': an expired challenge does not count');
      await kind(issue(0), 'refused', name + ': full again');
      await raw(f, "UPDATE challenges SET used_claim = digest WHERE " + one);
      await kind(issue(0), 'won', name + ': a used challenge does not count');
    }
  },

  async 'challenges: a new challenge removes a fixed number of expired unused challenges'(host, create) {
    const f = await setup(host, create);
    const targets = [];
    for (const changeId of ['a', 'b', 'c', 'd']) {
      const submission = testChange(f, changeId);
      await kind(f.store.operations.submit(submission), 'won');
      targets.push(submission.claimId);
    }
    const issue = operationId => f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'confirm',
      digest: digestOf(), operationId, ttl: TTL });
    for (const operationId of targets.slice(0, 3)) {
      for (let i = 0; i < MAX_LIVE_CHALLENGES; i++) await kind(issue(operationId), 'won');
    }
    const [used] = await rows(f, 'SELECT digest FROM challenges WHERE operation_id = ? LIMIT 1', targets[0]);
    await raw(f, "UPDATE challenges SET used_claim = 'done' WHERE digest = ?", used.digest);
    await raw(f, 'UPDATE challenges SET expires_at = ' + PAST + ' WHERE operation_id IN (?, ?)', targets[0], targets[1]);
    const left = async () => (await rows(f, `SELECT count(*) AS n FROM challenges WHERE used_claim IS NULL
      AND operation_id IN (?, ?)`, targets[0], targets[1]))[0].n;
    const expired = 2 * MAX_LIVE_CHALLENGES - 1;
    // Make more expired rows than one request can remove.
    for (let i = 0; i < 3; i++) {
      await raw(f, `INSERT INTO challenges SELECT ?, tenant, site, purpose, link_digest, operation_id, change_digest,
        enrollment_revision, policy_revision, expires_at, NULL FROM challenges WHERE digest = ?`, digestOf(), used.digest);
    }
    assert.ok(expired + 3 > EXPIRED_BATCH);
    await kind(issue(targets[2]), 'refused', 'at the limit');
    assert.equal(await left(), expired + 3, 'a refused request removed rows');
    await kind(issue(targets[3]), 'won');
    assert.equal(await left(), expired + 3 - EXPIRED_BATCH);
    await kind(issue(targets[3]), 'won');
    assert.equal(await left(), 0);
    const live = (await rows(f, 'SELECT count(*) AS n FROM challenges WHERE operation_id IN (?, ?)', targets[2], targets[3]))[0].n;
    assert.equal(live, MAX_LIVE_CHALLENGES + 2, 'a live challenge was removed');
    assert.equal((await rows(f, 'SELECT count(*) AS n FROM challenges WHERE digest = ?', used.digest))[0].n, 1, 'a used challenge was removed');
  },
};

// A wrong store on purpose: it reads the authority, then writes without it. The
// suite must report it red, or the suite proves nothing.
export function brokenStore(driver, identity) {
  const store = managementStore(driver, identity);
  return { ...store, operations: { ...store.operations, async claim(input) {
    const { rows: found } = await driver.read({ sql: `SELECT 1 AS n FROM operations o
      JOIN approvals a ON a.operation_id = o.id JOIN tokens t ON t.digest = a.approver_token
      JOIN tokens r ON r.digest = o.requester_token
      WHERE o.id = ? AND o.state = 'queued' AND a.id = ? AND a.consumed_at IS NULL
        AND t.revoked_at IS NULL AND r.revoked_at IS NULL`, params: [input.operationId, input.approvalId] });
    if (!found.length) return { kind: 'refused' };
    await driver.atomic([
      { sql: "UPDATE operations SET state = 'running', run_claim = ? WHERE id = ?", params: [input.claimId, input.operationId] },
      { sql: 'UPDATE approvals SET consumed_at = 1 WHERE id = ?', params: [input.approvalId] }]);
    return { kind: 'won', claimId: input.claimId };
  } } };
}

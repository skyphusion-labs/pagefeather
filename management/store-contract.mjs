// The contract suite. Each adapter runs these same cases with no change:
//   contractCases[name](await open())
// open() resolves to { driver, reopen, close } on a new, empty database that has
// schema.sql. reopen() gives a second driver on the same database, or the same
// driver if the provider has no connection. The cases use only the driver.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { actions, requiredAction } from './actions.mjs';
import { issueToken } from './auth.mjs';
import { authorize } from './authorize.mjs';
import { StoreError } from './store-driver.mjs';
import { EXPIRED_BATCH, MAX_LIVE_CHALLENGES, MAX_QUEUED_OPERATIONS, MAX_QUEUED_PER_PERSON, MAX_SUBMISSIONS,
  MAX_SUBMISSIONS_PER_PERSON, SUBMISSION_WINDOW, managementStore, newClaimId, shortCode } from './store.mjs';

export const schemaText = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const digestOf = seed => issueToken(seed).digest;
const id = newClaimId;
const TTL = 60000;
const site = { tenant: 't', site: 's' };
const writeRequest = JSON.stringify({ command: 'write', value: 1 });
const testRequest = JSON.stringify({ command: 'test-change' });

// Change stored rows directly, for example to move an expiry time.
const raw = (f, sql, ...params) => f.driver.atomic([{ sql, params }]);
const rows = async (f, sql, ...params) => (await f.driver.read({ sql, params })).rows;
const PAST = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - 1000";
const kind = async (promise, expected, message = 'expected ' + expected) => {
  const result = await promise;
  assert.equal(result.kind, expected, message);
  return result;
};

// A driver that runs fn once, just before the next write reaches the database.
export function beforeNextWrite(driver, fn) {
  let pending = true;
  return { read: statement => driver.read(statement), async atomic(statements) {
    if (pending) { pending = false; await fn(); }
    return driver.atomic(statements);
  } };
}

export async function setup(host, create = managementStore) {
  const { driver } = host;
  const identity = { storeId: 'store-1', generation: 1 };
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

async function submitWrite(f, key = 'k', extra = {}) {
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
async function approved(f, key, extra) {
  const operationId = await submitWrite(f, key, extra);
  const approvalId = id();
  await kind(f.store.approvals.issue({ claimId: approvalId, ...site, operationId, approverDigest: f.lead.digest,
    configRevision: 'c1', ttl: TTL }), 'won');
  return { ...site, operationId, approvalId, configRevision: 'c1' };
}
const testChange = (f, changeId, extra = {}) => ({ claimId: id(), ...site, key: 'key-' + changeId, request: testRequest,
  action: actions.testChange, requesterDigest: f.dev.digest, ttl: TTL, changeId, enrollmentRevision: 1,
  policyRevision: 1, ...extra });

async function registerPasskey(f, principal, credentialId, publicKey = 'key_' + credentialId) {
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
async function confirmable(f, changeId = 'c1', purpose = 'confirm', principal = 'dev') {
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
async function everyWrite(f, run) {
  const s = f.store, op = 'op';
  const write = (name, send) => run(name, send);
  await write('tenant.add', c => s.tenants.add({ ...c, actor: op, tenant: 'v' }));
  await write('principal.add', c => s.principals.add({ ...c, actor: op, tenant: 'v', principal: 'p' }));
  await write('site.add', c => s.sites.add({ ...c, actor: op, tenant: 'v', site: 's' }));
  const token = digestOf();
  await write('token.issue', c => s.tokens.issue({ ...c, actor: op, tenant: 't', principal: 'dev', digest: token, ttl: TTL }));
  await write('token.revoke', c => s.tokens.revoke({ ...c, actor: op, tenant: 't', digest: token }));
  await write('grant.add', c => s.grants.add({ ...f.grant('lead', actions.siteRead), ...c }));
  await write('grant.remove', c => s.grants.remove({ ...f.grant('lead', actions.siteRead), ...c }));
  const other = { tenant: 't', site: 's2' };
  await write('enrollment.active', c => s.enrollments.set({ ...c, actor: op, ...other, adminOrigin: 'https://two.example', state: 'active', expectedRevision: 0 }));
  await write('enrollment.suspended', c => s.enrollments.set({ ...c, actor: op, ...other, adminOrigin: 'https://two.example', state: 'suspended', expectedRevision: 1 }));
  await write('enrollment.resumed', c => s.enrollments.set({ ...c, actor: op, ...other, adminOrigin: 'https://two.example', state: 'active', expectedRevision: 2, resume: true }));
  await write('policy.set', c => s.policies.set({ ...c, actor: op, ...other, selfConfirm: false, expectedRevision: 0 }));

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
  const cancelled = await submit('cancel');
  await write('operation.cancel', c => s.operations.cancel({ ...c, ...site, operationId: cancelled, requesterDigest: f.dev.digest }));
  const expired = await submit('expire');
  await raw(f, 'UPDATE operations SET expires_at = ' + PAST + ' WHERE id = ?', expired);
  await write('operation.expire', c => s.operations.expire({ ...c, actor: op, ...site, operationId: expired }));
  const finished = await start('finish');
  await write('operation.completed', c => s.operations.finish({ ...finished, ...c, state: 'completed', result: { code: 0, ok: true } }));
  const lost = await start('recover');
  await write('operation.recover', c => s.operations.recover({ ...lost, ...c }));
  await write('operation.settle', c => s.operations.settle({ ...lost, ...c, state: 'failed' }));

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
  const refusedKey = await register('one');
  await write('passkey.refuse', c => s.passkeys.refuse({ ...c, actor: op, ...site, pendingId: refusedKey }));
  const acceptedKey = await register('two');
  await write('passkey.accept', c => s.passkeys.accept({ ...c, actor: op, ...site, pendingId: acceptedKey, code }));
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
const everything = async f => {
  const state = {};
  const tables = await rows(f, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name NOT LIKE '!_%' ESCAPE '!' ORDER BY name");
  for (const { name } of tables) state[name] = await rows(f, 'SELECT * FROM ' + name);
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
    await withdrawnBeforeWrite(host, create, approvalWithdrawals, f => approved(f, 'k'),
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
    const f = await setup(host, create);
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
    const f = await setup(host, create);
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
    const f = await setup(host, create);
    const input = await approved(f, 'k');
    const lost = commit => f.using({ read: s => f.driver.read(s), async atomic(statements) {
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
      await kind(f.using({ read: s => f.driver.read(s), atomic: async () => reply }).operations.claim({ ...input, claimId: id() }),
        'unknown', 'an unreadable reply');
    }
    await kind(f.using({ read: s => f.driver.read(s), async atomic() { throw new Error('socket'); } })
      .operations.claim({ ...input, claimId: id() }), 'unknown', 'an error of no known kind');
  },

  async 'N3: a second copy of one request changes nothing, and the caller can find the stored change'(host, create) {
    const f = await setup(host, create);
    let double = false, copies = 0;
    // The network delivers each request two times. The caller gets the second reply.
    const twice = f.using({ read: s => f.driver.read(s), async atomic(statements) {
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
    const lost = f.using({ read: s => f.driver.read(s), async atomic() { throw new StoreError('unknown'); } });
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
    const blind = f.using({ atomic: s => f.driver.atomic(s), async read() { throw new StoreError('unavailable'); } });
    await kind(blind.operations.submit(submission), 'unknown');
    // The first read answers, and the read of the operation does not.
    let reads = 0;
    const half = f.using({ atomic: s => f.driver.atomic(s), async read(s) {
      if (reads++) throw new StoreError('unavailable');
      return f.driver.read(s);
    } });
    assert.deepEqual(await half.operations.submit(submission), { kind: 'unknown', claimId });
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
    const f = await setup(host, create);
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
    assert.equal(seen.size, 29, [...seen].join(' '));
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
    const f = await setup(host, create);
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
    const f = await setup(host, create);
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
    assert.equal(events.size, 29);
    const chain = await rows(f, 'SELECT digest, previous FROM audit ORDER BY seq');
    chain.forEach((row, i) => assert.equal(row.previous, i ? chain[i - 1].digest : null));
    const { full, ...checked } = await f.store.audit.verify();
    assert.deepEqual(checked, { ok: true, count: chain.length, last: chain.at(-1).digest });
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
    const f = await setup(host, create);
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
    const operation = await approved(f, 'k', { request });
    await kind(f.store.operations.claim({ ...operation, claimId: id() }), 'won');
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

  async 'N23: two bearer tokens never start package work'(host, create) {
    const f = await setup(host, create);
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
    const f = await setup(host, create);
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
    const f = await setup(host, create);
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
    const f = await setup(host, create);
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
    const f = await setup(host, create);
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
    const f = await setup(host, create);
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

  async 'submissions: one person has a share of each limit, over all their tokens and sites'(host, create) {
    const f = await setup(host, create);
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
    // Work that a bearer approval started is not a test change.
    const other = await approved(f, 'k');
    const run = await kind(f.store.operations.claim({ ...other, claimId: id() }), 'won');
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
    const real = await approved(f, 'k');
    const run = await kind(f.store.operations.claim({ ...real, claimId: id() }), 'won');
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
    const silent = f.using({ async read() { throw new StoreError('unavailable'); }, atomic: s => f.driver.atomic(s) });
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

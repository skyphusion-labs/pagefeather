// The contract suite. Each adapter runs these same cases with no change:
//   contractCases[name](await open())
// open() resolves to { driver, reopen, close } on a new, empty database that has
// schema.sql. reopen() gives a second driver on the same database, or the same
// driver if the provider has no connection. The cases use only the driver.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actions } from './actions.mjs';
import { issueToken } from './auth.mjs';
import { authorize } from './authorize.mjs';
import { StoreError } from './store-driver.mjs';
import { managementStore, newClaimId, shortCode } from './store.mjs';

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
  await driver.atomic([
    "INSERT INTO tenants VALUES ('t'), ('u')",
    "INSERT INTO principals VALUES ('t', 'dev'), ('t', 'lead'), ('u', 'dev'), ('u', 'lead')",
    "INSERT INTO sites VALUES ('t', 's'), ('t', 's2'), ('u', 's')",
  ].map(sql => ({ sql, params: [] })));
  const identity = { storeId: 'store-1', generation: 1 };
  const store = create(driver, identity);
  await kind(store.writers.initialize({ claimId: id(), actor: 'op' }), 'won');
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
async function approved(f, key) {
  const operationId = await submitWrite(f, key);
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
  const token = digestOf();
  await write('token.issue', c => s.tokens.issue({ ...c, actor: op, tenant: 't', principal: 'dev', digest: token, ttl: TTL }));
  await write('token.revoke', c => s.tokens.revoke({ ...c, actor: op, tenant: 't', digest: token }));
  await write('grant.add', c => s.grants.add({ ...f.grant('lead', actions.siteRead), ...c }));
  await write('grant.remove', c => s.grants.remove({ ...f.grant('lead', actions.siteRead), ...c }));
  const other = { tenant: 't', site: 's2' };
  await write('enrollment.active', c => s.enrollments.set({ ...c, actor: op, ...other, adminOrigin: 'https://two.example', state: 'active', expectedRevision: 0 }));
  await write('enrollment.suspended', c => s.enrollments.set({ ...c, actor: op, ...other, adminOrigin: 'https://two.example', state: 'suspended', expectedRevision: 1 }));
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
    await write('operation.' + purpose, c => s.challenges[purpose]({ ...c, ...site, operationId, challengeDigest,
      credentialId: 'two', signCount, backupState: false }));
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
    assert.equal(seen.size, 25, [...seen].join(' '));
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
    assert.equal(events.size, 25);
    const chain = await rows(f, 'SELECT digest, previous FROM audit ORDER BY seq');
    chain.forEach((row, i) => assert.equal(row.previous, i ? chain[i - 1].digest : null));
  },

  async 'operations: retry, cancel, expiry and scope'(host, create) {
    const f = await setup(host, create);
    const input = { ...site, key: 'k', request: writeRequest, action: actions.write, requesterDigest: f.dev.digest, ttl: TTL };
    const submit = change => f.store.operations.submit({ ...input, claimId: id(), ...change });
    const { claimId: operationId } = await kind(submit(), 'won');
    assert.equal((await kind(submit(), 'existing')).operation.id, operationId);
    await kind(submit({ request: JSON.stringify({ command: 'write', value: 2 }) }), 'conflict');
    await kind(submit({ key: 'k2', requesterDigest: f.lead.digest }), 'refused', 'no grant');
    await kind(submit({ key: 'k2', site: 's2' }), 'refused', 'another site');
    await kind(submit({ key: 'k2', tenant: 'u' }), 'refused', 'another tenant');
    for (const change of [{ action: actions.packagesWrite }, { action: actions.restore }, { action: actions.siteRead },
      { request: '{ "command": "write" }' }, { ttl: 0 }, { ttl: 86400001 }, { changeId: 'c' }]) {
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

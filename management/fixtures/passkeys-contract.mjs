// The passkey cases. Each store adapter runs these same cases with no change:
//   passkeyCases[name](await open())
// open() is the one of store-contract.mjs. Each refusal is beside a valid control.
import assert from 'node:assert/strict';
import { actions, testChangeRequest } from '../actions.mjs';
import { issueToken } from '../auth.mjs';
import { AT, BE, BS, UP, UV, authenticator } from './authenticator.mjs';
import { deriveChallenge, passkeyFlow, passkeyRoutes } from '../passkeys.mjs';
import { beforeNextWrite, setup } from '../store-contract.mjs';
import { newClaimId as id } from '../store.mjs';
import { StoreError } from '../store-driver.mjs';

// A slow provider must not end a change in the middle of a case.
const TTL = 600000, site = { tenant: 't', site: 's' };
export const origin = 'https://manage.example', rpId = 'manage.example';
const raw = (f, sql, ...params) => f.driver.atomic([{ sql, params }]);
const rows = async (f, sql, ...params) => (await f.driver.read({ sql, params })).rows;
const PAST = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - 1000";

async function kind(promise, expected, message) {
  const result = await promise;
  assert.equal(result.kind, expected, (message ?? 'result') + ': ' + (result.reason ?? result.error ?? result.kind));
  return result;
}
async function refused(promise, reason, message = reason) {
  assert.equal((await kind(promise, 'refused', message)).reason, reason, message);
}

// 'dev' asks for the change, as an intake key does. 'lead' is the person.
async function world(host) {
  const f = await setup(host);
  f.flow = passkeyFlow({ store: f.store, origin, rpId });
  await kind(f.store.grants.add(f.grant('lead', actions.testChange)), 'won');
  f.device = options => authenticator({ rpId, origin, ...options });
  f.link = async (principal = 'lead', where = site) => {
    const { token, digest } = issueToken();
    await kind(f.store.passkeys.issueLink({ claimId: id(), actor: 'op', ...where, principal, digest, ttl: TTL }), 'won');
    return token;
  };
  f.register = async (device, principal) => {
    const link = await f.link(principal), begun = await kind(f.flow.beginRegistration({ ...site, link }), 'ok');
    return kind(f.flow.finishRegistration({ ...site, link, nonce: begun.nonce, ...await device.create(begun.options) }), 'ok');
  };
  f.accept = ({ pendingId, shortCode }) =>
    kind(f.store.passkeys.accept({ claimId: id(), actor: 'op', ...site, pendingId, code: shortCode }), 'won');
  f.enabled = async (options, principal) => {
    const device = await f.device(options);
    await f.accept(await f.register(device, principal));
    return device;
  };
  let changes = 0;
  f.change = async (extra = {}) => {
    const operationId = id(), changeId = 'change-' + ++changes;
    await kind(f.store.operations.submit({ claimId: operationId, ...site, key: changeId, changeId,
      request: testChangeRequest, action: actions.testChange,
      requesterDigest: f.dev.digest, ttl: TTL, enrollmentRevision: 1, policyRevision: 1, ...extra }), 'won');
    return { ...site, operationId };
  };
  f.sign = async (device, target, purpose = 'confirm', spoil) => {
    const begun = await kind(f.flow.beginDecision({ ...target, purpose }), 'ok');
    return { ...target, purpose, nonce: begun.nonce, ...await device.get(begun.options, spoil) };
  };
  // A new assertion for the same stored challenge, as the counter only grows.
  f.resign = async (device, signed, spoil) => {
    const { challenge } = JSON.parse(atob(signed.clientDataJSON.replaceAll('-', '+').replaceAll('_', '/')));
    return { ...signed, ...await device.get({ challenge }, spoil) };
  };
  f.state = async ({ operationId }) => (await f.store.operations.get('t', 's', operationId)).state;
  f.confirms = async ({ operationId }) => (await f.store.audit.list('t'))
    .filter(row => row.event === 'operation.confirm' && row.subject === operationId).length;
  return f;
}

const labelled = JSON.stringify({ command: 'test-change', label: '<b>x</b>' });

export const passkeyCases = {
  async 'a passkey registers from a link, waits for the operator, and confirms one change'(host) {
    const f = await world(host);
    for (const alg of [-7, -257]) {
      const device = await f.device({ alg }), link = await f.link();
      const begun = await kind(f.flow.beginRegistration({ ...site, link }), 'ok');
      assert.equal(begun.options.rp.id, rpId);
      assert.equal(begun.options.authenticatorSelection.userVerification, 'required');
      assert.equal(begun.options.authenticatorSelection.residentKey, 'required');
      const made = await kind(f.flow.finishRegistration({ ...site, link, nonce: begun.nonce, ...await device.create(begun.options) }), 'ok');
      assert.match(made.shortCode, /^([0-9a-f]{4}-){3}[0-9a-f]{4}$/);
      const target = await f.change();
      // Before the operator accepts it, the passkey does nothing.
      await refused(f.flow.finishDecision(await f.sign(device, target)), 'passkey');
      await refused(f.flow.finishDecision(await f.sign(device, target, 'refuse')), 'passkey');
      const [pending] = await f.store.passkeys.pending('t', 's');
      assert.deepEqual([pending.id, pending.short_code, pending.principal], [made.pendingId, made.shortCode, 'lead']);
      await f.accept(made);

      const view = await kind(f.flow.beginDecision({ ...target, purpose: 'confirm' }), 'ok');
      assert.deepEqual(view.options.allowCredentials, []);
      assert.equal(view.options.userVerification, 'required');
      assert.deepEqual(Object.keys(view.change), ['operationId', 'changeId', 'action', 'request', 'digest', 'created',
        'expiresAt', 'adminOrigin', 'onePersonConfirms']);
      assert.equal(view.change.adminOrigin, 'https://wp.example');
      assert.deepEqual(view.change.request, { command: 'test-change' });
      const result = await kind(f.flow.finishDecision({ ...target, purpose: 'confirm', nonce: view.nonce,
        ...await device.get(view.options, { flags: UP | UV | BE | BS }) }), 'ok');
      assert.deepEqual({ ...result }, { kind: 'ok', operationId: target.operationId, changeId: view.change.changeId,
        state: 'completed', final: true, adminOrigin: 'https://wp.example' });
      assert.equal(await f.state(target), 'completed');
      const stored = await f.store.passkeys.get('t', 's', device.credentialId);
      assert.deepEqual([stored.principal, stored.sign_count, stored.backup_eligible, stored.backup_state], ['lead', 3, 1, 1]);
      const { actor, principal } = (await f.store.audit.list('t')).findLast(row => row.event === 'operation.confirm');
      assert.deepEqual([actor, principal], ['passkey:' + device.credentialId, 'lead']);
    }
  },

  async 'registration: a link and its challenge are refused unless each part matches'(host) {
    const f = await world(host);
    const device = await f.device(), link = await f.link(), other = await f.link();
    const begun = await kind(f.flow.beginRegistration({ ...site, link }), 'ok');
    const foreign = await kind(f.flow.beginRegistration({ ...site, link: other }), 'ok');
    const finish = async (change, spoil) => f.flow.finishRegistration({ ...site, link, nonce: begun.nonce,
      ...await device.create(begun.options, spoil), ...change });
    const unknown = issueToken().token;
    await refused(f.flow.beginRegistration({ ...site, link: unknown }), 'store', 'unknown link');
    await refused(f.flow.beginRegistration({ ...site, link: 'x' }), 'input');
    await refused(f.flow.beginRegistration({ ...site, site: 's2', link }), 'enrollment', 'other site');
    await refused(f.flow.beginRegistration({ tenant: 'u', site: 's', link }), 'enrollment', 'other tenant');
    await refused(finish({ link: other }), 'challenge', 'the challenge of a different link');
    await refused(finish({ link: unknown }), 'challenge', 'unknown link');
    await refused(finish({ nonce: foreign.nonce }), 'challenge');
    await refused(finish({ nonce: 'x' }), 'input');
    await refused(finish({}, { clientData: { origin: 'https://evil.example' } }), 'origin');
    await refused(finish({}, { clientData: { crossOrigin: true } }), 'cross_origin');
    await refused(finish({}, { clientData: { type: 'webauthn.get' } }), 'type');
    await refused(finish({}, { rpId: 'example' }), 'rp_id');
    await refused(finish({}, { flags: UP | BE | AT }), 'user_verification');
    // A challenge that this service did not store is refused by the store.
    const forged = await f.device();
    const nonce = issueToken().token;
    const [stored] = await rows(f, 'SELECT digest, link_digest FROM challenges ORDER BY rowid LIMIT 1');
    const challenge = await deriveChallenge(nonce, 'register', 't', 's', stored.link_digest);
    await refused(f.flow.finishRegistration({ ...site, link, nonce, ...await forged.create({ challenge }) }), 'store', 'challenge not stored');

    const { digest } = stored;
    await raw(f, 'UPDATE challenges SET expires_at = expires_at - 86400000 WHERE digest = ?', digest);
    await refused(finish(), 'store', 'expired challenge');
    await raw(f, 'UPDATE challenges SET expires_at = expires_at + 86400000 WHERE digest = ?', digest);
    await raw(f, 'UPDATE registration_links SET expires_at = expires_at - 86400000');
    await refused(finish(), 'store', 'expired link');
    await refused(f.flow.beginRegistration({ ...site, link }), 'store', 'expired link');
    await raw(f, 'UPDATE registration_links SET expires_at = expires_at + 86400000');
    assert.deepEqual(await f.store.passkeys.pending('t', 's'), []);

    await kind(finish(), 'ok');
    await refused(finish(), 'store', 'the same reply again');
    await refused(f.flow.beginRegistration({ ...site, link }), 'store', 'a used link');
    assert.equal((await f.store.passkeys.pending('t', 's')).length, 1);
    // A new enrollment revision ends the links of the old one.
    await kind(f.store.enrollments.set({ claimId: id(), actor: 'op', ...site, adminOrigin: 'https://wp.example',
      state: 'active', expectedRevision: 1 }), 'won');
    await refused(f.flow.beginRegistration({ ...site, link: other }), 'store', 'link of an old enrollment');
    await kind(f.flow.beginRegistration({ ...site, link: await f.link() }), 'ok');
  },

  async 'N23: a confirmation is for one record, and each changed field is refused'(host) {
    const f = await world(host);
    const device = await f.enabled(), target = await f.change(), second = await f.change();
    const refusals = [
      ['challenge', { purpose: 'refuse' }, 'purpose'],
      ['purpose', { purpose: 'register' }, 'a purpose of a different flow'],
      ['purpose', { purpose: 'login' }, 'an unknown purpose'],
      ['challenge', { operationId: second.operationId }, 'operation'],
      ['operation', { operationId: id() }, 'unknown operation'],
      ['input', { operationId: 'x' }, 'malformed operation'],
      ['enrollment', { tenant: 'u' }, 'tenant'],
      ['enrollment', { site: 's2' }, 'site'],
      ['passkey', { credentialId: 'other' }, 'credential'],
    ];
    const signed = await f.sign(device, target);
    for (const [reason, change, message] of refusals) {
      await refused(f.flow.finishDecision({ ...signed, ...change }), reason, message);
    }
    for (const [reason, spoil] of [['origin', { clientData: { origin: 'https://evil.example' } }],
      ['cross_origin', { clientData: { crossOrigin: true } }], ['type', { clientData: { type: 'webauthn.create' } }],
      ['rp_id', { rpId: 'example' }], ['user_verification', { flags: UP | BE }], ['backup_flags', { flags: UP | UV }],
      ['signature', { signature: wire => wire.map((byte, i) => i === 10 ? byte ^ 1 : byte) }]]) {
      await refused(f.flow.finishDecision(await f.resign(device, signed, spoil)), reason);
    }
    // The store keeps these fields permanent, so a changed read stands for a moved row.
    for (const column of ['digest', 'enrollment_revision', 'policy_revision']) {
      const get = async (...where) => {
        const row = await f.store.operations.get(...where);
        return { ...row, [column]: typeof row[column] === 'number' ? row[column] + 1 : 'f'.repeat(64) };
      };
      const moved = passkeyFlow({ store: { ...f.store, operations: { ...f.store.operations, get } }, origin, rpId });
      await refused(moved.finishDecision(await f.resign(device, signed)), 'challenge', column);
    }
    assert.equal(await f.state(target), 'queued');
    await kind(f.flow.finishDecision(await f.resign(device, signed)), 'ok');
    assert.equal(await f.state(target), 'completed');
    assert.equal(await f.state(second), 'queued');
  },

  async 'a challenge works once and only for its lifetime'(host) {
    const f = await world(host);
    const device = await f.enabled(), target = await f.change(), second = await f.change();
    const signed = await f.sign(device, target);
    await raw(f, 'UPDATE challenges SET expires_at = ' + PAST + ' WHERE used_claim IS NULL');
    await refused(f.flow.finishDecision(signed), 'store', 'expired');
    const fresh = await f.sign(device, target);
    // Two clicks at the same time start the work once.
    const results = await Promise.all([1, 2, 3].map(() => f.flow.finishDecision(fresh)));
    assert.ok(results.some(result => result.kind === 'ok'));
    assert.equal(await f.confirms(target), 1);
    // The used challenge cannot decide a change that is queued again.
    await raw(f, "UPDATE operations SET state = 'queued' WHERE id = ?", target.operationId);
    await refused(f.flow.finishDecision(fresh), 'counter', 'replay');
    await raw(f, "UPDATE operations SET state = 'completed' WHERE id = ?", target.operationId);
    // Without a counter, the used challenge alone stops the replay.
    const plain = await f.enabled();
    const zero = await f.sign(plain, second, 'refuse', { signCount: 0 });
    await kind(f.flow.finishDecision(zero), 'ok');
    await raw(f, "UPDATE operations SET state = 'queued' WHERE id = ?", second.operationId);
    await refused(f.flow.finishDecision(zero), 'store', 'replay with no counter');
    await kind(f.flow.finishDecision(await f.sign(plain, second, 'refuse', { signCount: 0 })), 'ok');
  },

  // The limit on live challenges bounds the request rate only if no caller can
  // make the lifetime shorter.
  async 'the challenge lifetime is fixed and no caller input changes it'(host) {
    const f = await world(host), ttls = [];
    const store = { ...f.store, challenges: { ...f.store.challenges,
      issue: input => { ttls.push(input.ttl); return f.store.challenges.issue(input); } } };
    const flow = passkeyFlow({ store, origin, rpId });
    const link = await f.link(), confirm = await f.change(), refuse = await f.change();
    const steps = [['beginRegistration', 'registration/begin', { link }],
      ['beginDecision', 'decision/begin', { operationId: confirm.operationId, purpose: 'confirm' }],
      ['beginDecision', 'decision/begin', { operationId: refuse.operationId, purpose: 'refuse' }]];
    for (const [step, path, input] of steps) {
      for (const extra of [{}, { ttl: 1, timeout: 1, lifetime: 1, expiresAt: 1 }]) {
        const begun = await kind(flow[step]({ ...site, ...input, ...extra }), 'ok');
        assert.equal(begun.options.timeout, 300000);
      }
      assert.equal((await post(flow, path, input)).status, 200);
      assert.deepEqual(ttls.splice(0), [300000, 300000, 300000], step);
      for (const ttl of [1, '1']) assert.equal((await post(flow, path, { ...input, ttl })).status, 400);
      assert.equal((await post(flow, path, input, { search: '?ttl=1' })).status, 400);
      assert.deepEqual(ttls, [], 'a refused request makes no challenge');
    }
  },

  async 'a passkey, grant or policy that ends before the last write stops the work'(host) {
    const f = await world(host);
    const cases = {
      'passkey disabled': device => f.store.passkeys.disable({ claimId: id(), actor: 'op', ...site, credentialId: device.credentialId }),
      'person has no grant': () => f.store.grants.remove(f.grant('lead', actions.testChange)),
      'requester has no grant': () => f.store.grants.remove(f.grant('dev', actions.testChange)),
      'site suspended': () => f.store.enrollments.set({ claimId: id(), actor: 'op', ...site, adminOrigin: 'https://wp.example',
        state: 'suspended', expectedRevision: 1 }),
    };
    const device = await f.enabled();
    const control = await f.change();
    await kind(f.flow.finishDecision(await f.sign(device, control)), 'ok');
    for (const [message, end] of Object.entries(cases)) {
      const passkey = await f.enabled(), target = await f.change();
      const signed = await f.sign(passkey, target);
      const late = passkeyFlow({ store: f.using(beforeNextWrite(f.driver, async () => { await kind(end(passkey), 'won'); })), origin, rpId });
      await refused(late.finishDecision(signed), 'store', message);
      assert.equal(await f.state(target), 'queued', message);
      if (message.startsWith('person')) {
        await kind(f.flow.finishDecision(await f.sign(passkey, target, 'refuse')), 'ok', 'a refusal needs no grant');
        await kind(f.store.grants.add(f.grant('lead', actions.testChange)), 'won');
      }
      if (message.startsWith('requester')) await kind(f.store.grants.add(f.grant('dev', actions.testChange)), 'won');
    }
    const target = { ...site, operationId: id() };
    await refused(f.flow.beginDecision({ ...target, purpose: 'confirm' }), 'enrollment', 'suspended site');
  },

  async 'a passkey confirms only for a person with the grant on this site'(host) {
    const f = await world(host);
    for (const [principal, elsewhere] of [['guest', null], ['away', { tenant: 't', site: 's2' }]]) {
      await kind(f.store.principals.add({ claimId: id(), actor: 'op', tenant: 't', principal }), 'won');
      if (elsewhere) await kind(f.store.grants.add(f.grant(principal, actions.testChange, elsewhere)), 'won');
      const device = await f.enabled({}, principal), target = await f.change();
      await refused(f.flow.finishDecision(await f.sign(device, target)), 'store', principal);
      assert.equal(await f.state(target), 'queued', principal);
      // Only the grant on this site was missing.
      await kind(f.store.grants.add(f.grant(principal, actions.testChange)), 'won');
      await kind(f.flow.finishDecision(await f.sign(device, target)), 'ok', principal);
      assert.equal(await f.state(target), 'completed', principal);
    }
  },

  async 'a policy for two people refuses a confirmation and permits a refusal'(host) {
    const f = await world(host);
    const device = await f.enabled();
    await kind(f.store.policies.set({ claimId: id(), actor: 'op', ...site, selfConfirm: false, expectedRevision: 1 }), 'won');
    const target = await f.change({ policyRevision: 2 });
    const view = await kind(f.flow.beginDecision({ ...target, purpose: 'confirm' }), 'ok');
    assert.equal(view.change.onePersonConfirms, false);
    await refused(f.flow.finishDecision(await f.sign(device, target)), 'store');
    const result = await kind(f.flow.finishDecision(await f.sign(device, target, 'refuse')), 'ok');
    assert.equal(result.state, 'refused');
    assert.equal(await f.state(target), 'refused');
    await refused(f.flow.beginDecision({ ...target, purpose: 'confirm' }), 'store', 'decided change');
    // The policy refused it, not the new revision: one person confirms again at revision 3.
    await kind(f.store.policies.set({ claimId: id(), actor: 'op', ...site, selfConfirm: true, expectedRevision: 2 }), 'won');
    const alone = await f.change({ policyRevision: 3 });
    await kind(f.flow.finishDecision(await f.sign(device, alone)), 'ok');
    assert.equal(await f.state(alone), 'completed');
  },

  async 'the admin address of a registration comes from the store'(host) {
    const f = await world(host);
    const link = await f.link(), ask = () =>
      kind(f.flow.beginRegistration({ ...site, link, adminOrigin: 'https://evil.example' }), 'ok');
    assert.equal((await ask()).adminOrigin, 'https://wp.example');
    await raw(f, 'UPDATE enrollments SET admin_origin = ?', 'https://moved.example');
    assert.equal((await ask()).adminOrigin, 'https://moved.example');
  },

  async 'a full limit of challenges tells how long to wait'(host) {
    const f = await world(host);
    const device = await f.enabled(), target = await f.change(), other = await f.change(), link = await f.link();
    const { operationId } = target, open = await f.sign(device, target);
    for (let i = 1; i < 5; i++) await kind(f.flow.beginDecision({ ...target, purpose: 'refuse' }), 'ok');
    for (let i = 0; i < 5; i++) await kind(f.flow.beginRegistration({ ...site, link }), 'ok');
    const count = async () => (await rows(f, 'SELECT count(*) AS n FROM challenges'))[0].n;
    const before = await count();
    for (const [path, body] of [['decision/begin', { operationId, purpose: 'confirm' }],
      ['decision/begin', { operationId, purpose: 'refuse' }], ['registration/begin', { link }]]) {
      const response = await post(f.flow, path, body), { error, ...rest } = await response.json();
      assert.deepEqual([response.status, error.kind, Object.keys(error), rest], [429, 'limited', ['kind', 'retryAfter'], {}]);
      assert.ok(Number.isSafeInteger(error.retryAfter) && error.retryAfter > 0 && error.retryAfter <= 300000);
    }
    assert.equal(await count(), before);
    // A refusal for a different cause stays the plain one.
    await refused(f.flow.beginDecision({ ...site, operationId: id(), purpose: 'confirm' }), 'operation');
    await refused(f.flow.beginRegistration({ ...site, link: issueToken().token }), 'store');
    await kind(f.flow.beginDecision({ ...other, purpose: 'confirm' }), 'ok', 'a different change has its own count');
    // A challenge that is open already still confirms.
    await kind(f.flow.finishDecision(open), 'ok');
  },

  async 'a test change ends after its confirmation, and a repeat stores a lost end'(host) {
    const f = await world(host);
    const device = await f.enabled(), stranger = await f.device();
    for (const [error, commit] of [['unavailable', false], ['unknown', false], ['unknown', true]]) {
      const target = await f.change(), refusal = await f.sign(device, target, 'refuse');
      const signed = await f.sign(device, target);
      let writes = 0;
      const flow = passkeyFlow({ origin, rpId, store: f.using({ ...f.driver,
        async atomic(statements) {
          if (++writes === 1) return f.driver.atomic(statements);
          if (commit) await f.driver.atomic(statements);
          throw new StoreError(error);
        } }) });
      const result = await kind(flow.finishDecision(signed), 'ok', 'the confirmation counts');
      assert.deepEqual([result.state, result.final], commit ? ['completed', true] : ['running', false]);
      assert.equal(await f.state(target), commit ? 'completed' : 'running');
      // A read does not write, and a wrong reply stores no end.
      await refused(f.flow.beginDecision({ ...target, purpose: 'confirm' }), 'store');
      await refused(f.flow.finishDecision({ ...signed, signature: (await stranger.get({ challenge: 'x' })).signature }), 'signature');
      // Only a confirmation can skip the counter.
      await refused(f.flow.finishDecision(refusal), 'counter', 'a refusal after the confirmation');
      await refused(f.flow.finishDecision(await f.resign(device, refusal)), 'store', 'a refusal with a new counter');
      assert.equal(await f.state(target), commit ? 'completed' : 'running');
      for (let i = 0; i < 2; i++) {
        const again = await kind(f.flow.finishDecision(signed), 'ok', 'repeat');
        assert.deepEqual([again.state, again.final], ['completed', true]);
      }
      assert.equal(await f.state(target), 'completed');
      assert.equal(await f.confirms(target), 1);
    }
  },

  async 'a repeat must be the confirmation that the store has'(host) {
    const f = await world(host);
    const device = await f.enabled(), second = await f.enabled();
    const target = await f.change(), other = await f.change();
    const signed = await f.sign(device, target), unused = await f.sign(device, target);
    let writes = 0;
    const stops = passkeyFlow({ origin, rpId, store: f.using({ ...f.driver,
      async atomic(statements) {
        if (++writes > 1) throw new StoreError('unavailable');
        return f.driver.atomic(statements);
      } }) });
    assert.equal((await kind(stops.finishDecision(signed), 'ok')).final, false);

    // A caller can make a nonce and sign the right challenge for it.
    const own = async key => {
      const nonce = issueToken().token, row = await f.store.operations.get('t', 's', target.operationId);
      const challenge = await deriveChallenge(nonce, 'confirm', 't', 's', row.id, row.digest, row.enrollment_revision, row.policy_revision);
      return { ...target, purpose: 'confirm', nonce, ...await key.get({ challenge }) };
    };
    const wrong = async when => {
      await refused(f.flow.finishDecision(await own(device)), 'store', 'own nonce ' + when);
      await refused(f.flow.finishDecision(await f.resign(device, unused)), 'store', 'unused challenge ' + when);
      await refused(f.flow.finishDecision(await f.resign(second, signed)), 'store', 'another passkey ' + when);
      await refused(f.flow.finishDecision(await own(second)), 'store', 'another passkey with its own nonce ' + when);
    };
    await wrong('while it runs');
    assert.equal(await f.state(target), 'running');
    // The challenge expires, and a new one removes the expired ones that were not used.
    await raw(f, 'UPDATE challenges SET expires_at = ' + PAST);
    await kind(f.flow.beginDecision({ ...other, purpose: 'confirm' }), 'ok');
    await raw(f, "DELETE FROM grants WHERE principal = 'lead'");
    await wrong('without a grant');
    assert.equal(await f.state(target), 'running');
    for (let i = 0; i < 2; i++) {
      const again = await kind(f.flow.finishDecision(signed), 'ok', 'the true repeat');
      assert.deepEqual([again.state, again.final], ['completed', true]);
    }
    await wrong('after the end');
    assert.equal(await f.confirms(target), 1);
  },

  async 'a confirmation first ends a test change that was left running, and ends nothing else'(host) {
    const f = await world(host);
    const device = await f.enabled(), stranger = await f.device();
    // Submit them all first, because a submission also ends a left test change.
    const [first, next, third, last] = [await f.change(), await f.change(), await f.change(), await f.change()];
    // The service stops after this many writes.
    const stopping = most => {
      let writes = 0;
      return passkeyFlow({ origin, rpId, store: f.using({ ...f.driver,
        async atomic(statements) {
          if (++writes > most) throw new StoreError('unavailable');
          return f.driver.atomic(statements);
        } }) });
    };
    const left = await kind(stopping(1).finishDecision(await f.sign(device, first)), 'ok');
    assert.deepEqual([left.state, left.final], ['running', false]);

    // Only a verified confirmation ends it.
    const signed = await f.sign(device, next);
    const bad = (await stranger.get({ challenge: 'x' })).signature;
    await refused(f.flow.finishDecision({ ...signed, signature: bad }), 'signature');
    await refused(f.flow.finishDecision({ ...signed, credentialId: stranger.credentialId }), 'passkey');
    await kind(f.flow.finishDecision(await f.sign(device, third, 'refuse')), 'ok');
    for (const step of ['begin', 'finish']) {
      assert.equal((await post(f.flow, 'decision/' + step, null, { method: 'GET' })).status, 405);
    }
    assert.equal(await f.state(first), 'running');
    // If the end is not stored, the site is not free and nothing starts.
    const again = await f.resign(device, signed);
    await kind(stopping(0).finishDecision(again), 'unavailable');
    assert.deepEqual([await f.state(first), await f.state(next)], ['running', 'queued']);

    const result = await kind(f.flow.finishDecision(again), 'ok', 'the second operation');
    assert.deepEqual([result.state, result.final], ['completed', true]);
    assert.deepEqual([await f.state(first), await f.state(next)], ['completed', 'completed']);
    assert.deepEqual([await f.confirms(first), await f.confirms(next)], [1, 1]);

    // Real work keeps its site, even with a row that says that a passkey confirmed it.
    const operationId = id(), claim = id();
    await kind(f.store.operations.submit({ claimId: operationId, ...site, key: 'w', action: actions.write,
      request: JSON.stringify({ command: 'write', value: 1 }), requesterDigest: f.dev.digest, ttl: TTL }), 'won');
    await raw(f, `INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest)
      VALUES (?, 't', 's', 'operation.confirm', ?, 'passkey:x', 0, 'x')`, claim, operationId);
    const move = state => raw(f, 'UPDATE operations SET state = ?, run_claim = ? WHERE id = ?', state, claim, operationId);
    await move('running');
    const blocked = await f.sign(device, last);
    await refused(f.flow.finishDecision(blocked), 'store', 'the site is not free');
    assert.deepEqual([await f.state({ operationId }), await f.state(last)], ['running', 'queued']);
    await move('completed');
    await kind(f.flow.finishDecision(await f.resign(device, blocked)), 'ok', 'control');
  },

  async 'a passkey does not decide site work, and an admin host below the RP ID is refused'(host) {
    const f = await world(host);
    const operationId = id();
    await kind(f.store.operations.submit({ claimId: operationId, ...site, key: 'w', action: actions.write,
      request: JSON.stringify({ command: 'write', value: 1 }), requesterDigest: f.dev.digest, ttl: TTL }), 'won');
    await refused(f.flow.beginDecision({ ...site, operationId, purpose: 'confirm' }), 'operation');
    const link = await f.link();
    await kind(f.flow.beginRegistration({ ...site, link }), 'ok');
    for (const adminOrigin of [origin, origin + ':8443', 'https://wp.manage.example']) {
      await raw(f, 'UPDATE enrollments SET admin_origin = ?', adminOrigin);
      await refused(f.flow.beginRegistration({ ...site, link }), 'admin_host', adminOrigin);
    }
  },

  async 'a lost reply is read back one time and is never sent again'(host) {
    const f = await world(host);
    const device = await f.enabled(), first = await f.change(), second = await f.change();
    let writes = 0;
    const lossy = commit => passkeyFlow({ origin, rpId, store: f.using({ ...f.driver,
      async atomic(statements) {
        writes++;
        if (commit) await f.driver.atomic(statements);
        throw new StoreError('unknown');
      } }) });
    await kind(lossy(true).finishDecision(await f.sign(device, first)), 'ok');
    assert.equal(await f.state(first), 'completed');
    assert.equal(writes, 2);
    const signed = await f.sign(device, second);
    await kind(lossy(false).finishDecision(signed), 'unknown');
    assert.equal(writes, 3);
    assert.equal(await f.state(second), 'queued');
    const down = { async read() { throw new StoreError('unavailable'); }, async atomic() { throw new StoreError('unavailable'); } };
    const broken = passkeyFlow({ origin, rpId, store: f.using(down) });
    for (const step of ['beginDecision', 'finishDecision']) await kind(broken[step](signed), 'unavailable');
    await kind(broken.beginRegistration({ ...site, link: issueToken().token }), 'unavailable');
  },

  async 'N11: a dump of the store holds no link, challenge or signature'(host) {
    const f = await world(host);
    const device = await f.device(), link = await f.link(), target = await f.change(), secrets = [link];
    const begun = await kind(f.flow.beginRegistration({ ...site, link }), 'ok');
    const made = await kind(f.flow.finishRegistration({ ...site, link, nonce: begun.nonce, ...await device.create(begun.options) }), 'ok');
    await f.accept(made);
    const view = await kind(f.flow.beginDecision({ ...target, purpose: 'confirm' }), 'ok');
    const signed = await device.get(view.options);
    await kind(f.flow.finishDecision({ ...target, purpose: 'confirm', nonce: view.nonce, ...signed }), 'ok');
    secrets.push(begun.nonce, begun.options.challenge, view.nonce, view.options.challenge, signed.signature);
    let dump = '';
    // D1 does not permit a read of its own tables. Their names begin with _cf_.
    const all = (await rows(f, "SELECT name FROM sqlite_master WHERE type = 'table'")).map(row => row.name);
    const closed = name => name.startsWith('_cf_');
    f.leftOut?.(all.filter(closed));
    for (const name of all.filter(name => !closed(name))) {
      dump += JSON.stringify(await rows(f, 'SELECT * FROM "' + name + '"'));
    }
    assert.ok(dump.includes(device.credentialId), 'the dump can find a stored value');
    for (const value of secrets) {
      const bytes = Buffer.from(value, 'base64url');
      for (const form of [value, bytes.toString('hex'), bytes.toString('base64').replace(/=+$/, '')]) {
        assert.ok(!dump.includes(form), 'a secret is in the store');
      }
    }
  },

  async 'the page gets the request of a change as it was stored'(host) {
    const f = await world(host), target = await f.change({ request: labelled });
    const view = await kind(f.flow.beginDecision({ ...target, purpose: 'confirm' }), 'ok');
    assert.deepEqual(view.change.request, JSON.parse(labelled));
  },

  async 'routes: the four handlers complete both flows and send no cookie or CORS header'(host) {
    const f = await world(host);
    const device = await f.device(), link = await f.link(), target = await f.change();
    const call = async (path, body, change) => {
      const response = await post(f.flow, path, body, change);
      for (const name of ['set-cookie', 'access-control-allow-origin', 'access-control-allow-credentials']) {
        assert.equal(response.headers.get(name), null, name);
      }
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return { status: response.status, body: await response.json() };
    };
    const begun = await call('registration/begin', { link });
    assert.equal(begun.status, 200);
    const made = await call('registration/finish', { link, nonce: begun.body.nonce, ...await device.create(begun.body.options) });
    assert.deepEqual(Object.keys(made.body), ['pendingId', 'shortCode']);
    // Every refusal of the flow gives one reply, so it does not say why.
    const { operationId } = target, refusal = { status: 403, body: { error: { kind: 'refused' } } };
    assert.deepEqual(await call('registration/begin', { link }), refusal);
    assert.deepEqual(await call('decision/begin', { operationId: id(), purpose: 'confirm' }), refusal);
    assert.deepEqual(await call('decision/begin', { operationId, purpose: 'login' }), refusal);
    const view = await call('decision/begin', { operationId, purpose: 'confirm' });
    const reply = { operationId, purpose: 'confirm', nonce: view.body.nonce, ...await device.get(view.body.options) };
    assert.deepEqual(await call('decision/finish', reply), refusal);
    await f.accept(made.body);
    assert.deepEqual(await call('decision/finish', reply, { headers: { authorization: 'Bearer ' + f.lead.token } }),
      { status: 400, body: { error: { kind: 'invalid_request' } } });
    assert.equal(await f.state(target), 'queued');
    const result = await call('decision/finish', reply);
    assert.deepEqual([result.status, result.body.state, result.body.final], [200, 'completed', true]);
  },
};

// These cases have work that a driver with a limit refuses. For them only, a test
// lifts the limit. A host cannot.
export const liftedCases = Object.freeze([
  'a confirmation first ends a test change that was left running, and ends nothing else',
  'a passkey does not decide site work, and an admin host below the RP ID is refused',
  'the page gets the request of a change as it was stored',
]);

// For a driver that takes only the test change.
export const limitCases = {
  async 'the limit of the driver refuses a change with a label, and permits the exact test change'(host) {
    const f = await world(host), device = await f.enabled();
    const count = async () => (await rows(f, 'SELECT (SELECT count(*) FROM operations) + (SELECT count(*) FROM audit) AS n'))[0].n;
    const before = await count(), claimId = id();
    await kind(f.store.operations.submit({ claimId, ...site, key: 'l', changeId: 'l', request: labelled,
      action: actions.testChange, requesterDigest: f.dev.digest, ttl: TTL, enrollmentRevision: 1, policyRevision: 1 }), 'unsupported');
    assert.equal(await count(), before, 'a refused change is stored');
    await refused(f.flow.beginDecision({ ...site, operationId: claimId, purpose: 'confirm' }), 'operation');
    const target = await f.change();
    await kind(f.flow.finishDecision(await f.sign(device, target)), 'ok', 'control');
    assert.equal(await f.state(target), 'completed');
  },
};

// A request to one route, as a browser sends it from a page of this origin.
export function post(flow, path, body, { method = 'POST', headers = {}, search = '' } = {}) {
  const item = passkeyRoutes.find(route => route.path.endsWith('/passkeys/' + path));
  const all = new Headers({ origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' });
  for (const [name, value] of Object.entries(headers)) value === null ? all.delete(name) : all.set(name, value);
  const text = typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body);
  const request = new Request(origin + item.path.replace('{tenant}', 't').replace('{site}', 's') + search,
    { method, headers: all, body: method === 'POST' ? text : undefined });
  return item.handle(request, { flow, params: site });
}

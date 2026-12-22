// Register a passkey from a one-time link, and confirm or refuse one stored
// change with it (#3865). The rules are in
// docs/engineering/management-authorization.md, section "Passkeys".
//
// Off by default. The shared handler serves the routes only when the switch of the
// host is on (#3926). This file reads no clock: the store decides expiry. It holds
// no session. Each assertion is for one stored record.
import { actions } from './actions.mjs';
import { MAX_TTL, newClaimId, shortCode } from './store.mjs';
import { completeTestChange } from './test-change.mjs';
import { WebAuthnError, encodeBase64url, verifyAssertion, verifyRegistration } from './webauthn.mjs';

// Every purpose that a challenge can have (N25). There is no login.
export const passkeyPurposes = Object.freeze(['register', 'confirm', 'refuse']);
const decisions = passkeyPurposes.slice(1);

const random = () => encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async text => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const digestOf = async text => Array.from(await sha256(text), byte => byte.toString(16).padStart(2, '0')).join('');
const secret = /^[A-Za-z0-9_-]{43}$/;
const name = /^[A-Za-z0-9_-]{1,256}$/;
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// The passkey signs this value, so it signs the record and the purpose. nonce is
// 256 random bits. The service does not keep it: the page sends it back, and the
// service makes the challenge again from the stored record.
export async function deriveChallenge(nonce, purpose, ...record) {
  return encodeBase64url(await sha256(JSON.stringify(['pagefeather-passkey-1', nonce, purpose, ...record])));
}

// A browser lets a page at or below the RP ID use its passkeys. Thus the host of
// a WordPress admin must not be there. The enroll command uses this too.
export function adminHostAllowed(adminOrigin, rpId) {
  const { hostname } = new URL(adminOrigin);
  return hostname !== rpId && !hostname.endsWith('.' + rpId);
}

class Refused extends Error {}
const need = (condition, reason) => { if (!condition) throw new Refused(reason); };
// reason and error are for tests and operators. The routes never send them.
const outcome = run => async input => {
  try { return await run(input); }
  catch (error) {
    if (error instanceof Refused) return { kind: 'refused', reason: error.message };
    if (error instanceof WebAuthnError) return { kind: 'refused', reason: error.code };
    return { kind: 'unavailable', error };
  }
};

// origin and rpId are the configured values of the host, never request values.
// accepts is the list of actions that a passkey can decide. It is the test change
// only, as the switch of the hosts says. No host file gives another list.
// Each function resolves to one of:
//   { kind: 'ok', ... }        done
//   { kind: 'refused', reason }  nothing changed
//   { kind: 'limited', retryAfter }  too many live challenges. Milliseconds to wait
//   { kind: 'unavailable', error }  the store did not answer; nothing changed
//   { kind: 'unknown' }        the reply of the store was lost. Do not repeat it.
export function passkeyFlow({ store, origin, rpId, accepts = [actions.testChange] }) {
  const url = new URL(origin);
  if (url.origin !== origin || url.hostname !== rpId || (url.protocol !== 'https:' && rpId !== 'localhost')) {
    throw new Error('The RP ID must be the full host of the management origin');
  }

  async function settled(write) {
    let result = await write;
    // Read a lost result one time. Never send the write again.
    if (result.kind === 'unknown') result = await store.resolve(result.claimId);
    return result.kind;
  }
  // Gives null when the challenge is stored, and if not, the result to return.
  async function notIssued(write, tenant, site, target) {
    const kind = await settled(write);
    if (kind === 'won') return null;
    if (kind !== 'refused') return { kind };
    const retryAfter = await store.challenges.retryAfter(tenant, site, target);
    need(retryAfter !== null, 'store');
    return { kind: 'limited', retryAfter };
  }
  async function enrollment(tenant, site) {
    need(name.test(tenant) && name.test(site), 'input');
    const row = await store.enrollments.get(tenant, site);
    need(row?.state === 'active', 'enrollment');
    need(adminHostAllowed(row.admin_origin, rpId), 'admin_host');
    return row;
  }
  // One stored package operation. Site work is approved in a different way.
  async function change(tenant, site, operationId, purpose) {
    need(decisions.includes(purpose), 'purpose');
    need(uuid.test(operationId), 'input');
    const row = await store.operations.get(tenant, site, operationId);
    need(row && accepts.includes(row.required_action), 'operation');
    return row;
  }
  const decisionChallenge = (nonce, purpose, row) => deriveChallenge(nonce, purpose, row.tenant, row.site, row.id,
    row.digest, row.enrollment_revision, row.policy_revision);

  return Object.freeze({
    origin,

    // link is the secret of the one-time link that the operator made.
    beginRegistration: outcome(async ({ tenant, site, link }) => {
      need(secret.test(link), 'input');
      const enrolled = await enrollment(tenant, site);
      const nonce = random(), linkDigest = await digestOf(link);
      const challenge = await deriveChallenge(nonce, 'register', tenant, site, linkDigest);
      const failed = await notIssued(store.challenges.issue({ claimId: newClaimId(), actor: 'passkey-page', tenant, site,
        purpose: 'register', digest: await digestOf(challenge), linkDigest, ttl: MAX_TTL.challenge }), tenant, site, { linkDigest });
      if (failed) return failed;
      // The admin address comes from the stored enrollment, never from the request.
      return { kind: 'ok', nonce, adminOrigin: enrolled.admin_origin, options: {
        challenge,
        rp: { id: rpId, name: 'Pagefeather management at ' + url.host },
        // A new user ID each time, so a second passkey does not replace the first.
        user: { id: random(), name: site, displayName: site },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        attestation: 'none', timeout: MAX_TTL.challenge,
      } };
    }),

    // The passkey stays pending until the operator accepts the short code.
    finishRegistration: outcome(async ({ tenant, site, link, nonce, credentialId, clientDataJSON, attestationObject }) => {
      need(secret.test(link) && secret.test(nonce), 'input');
      await enrollment(tenant, site);
      const linkDigest = await digestOf(link);
      const challenge = await deriveChallenge(nonce, 'register', tenant, site, linkDigest);
      const passkey = await verifyRegistration({ credentialId, clientDataJSON, attestationObject, challenge, origin, rpId });
      const pendingId = newClaimId();
      const kind = await settled(store.passkeys.register({ claimId: pendingId, tenant, site, linkDigest,
        challengeDigest: await digestOf(challenge), ...passkey, ttl: MAX_TTL.registration }));
      need(kind !== 'refused', 'store');
      if (kind !== 'won') return { kind };
      return { kind: 'ok', pendingId, shortCode: await shortCode(passkey.publicKey) };
    }),

    // Read the stored change and make a challenge for one decision on it.
    beginDecision: outcome(async ({ tenant, site, operationId, purpose }) => {
      const enrolled = await enrollment(tenant, site);
      const row = await change(tenant, site, operationId, purpose);
      const policy = await store.policies.get(tenant, site);
      const nonce = random(), challenge = await decisionChallenge(nonce, purpose, row);
      const failed = await notIssued(store.challenges.issue({ claimId: newClaimId(), actor: 'passkey-page', tenant, site,
        purpose, digest: await digestOf(challenge), operationId, ttl: MAX_TTL.challenge }), tenant, site, { operationId });
      if (failed) return failed;
      return { kind: 'ok', nonce,
        // The list is empty, so the reply names no credential.
        options: { challenge, rpId, allowCredentials: [], userVerification: 'required', timeout: MAX_TTL.challenge },
        // Stored text can be hostile. Show it as text only (N24).
        change: { operationId, changeId: row.change_id, action: row.required_action, request: JSON.parse(row.request),
          digest: row.digest, created: row.created, expiresAt: row.expires_at, adminOrigin: enrolled.admin_origin,
          onePersonConfirms: policy?.self_confirm === 1 } };
    }),

    // Verify the assertion, then let one statement of the store decide. A test
    // change then ends at once. If its end is not stored, the confirmation still
    // counts, final is false, and the same reply sent again stores the end.
    finishDecision: outcome(async ({ tenant, site, operationId, purpose, nonce, credentialId, clientDataJSON,
      authenticatorData, signature }) => {
      need(secret.test(nonce), 'input');
      const enrolled = await enrollment(tenant, site);
      const row = await change(tenant, site, operationId, purpose);
      const passkey = await store.passkeys.get(tenant, site, credentialId);
      need(passkey?.enabled === 1, 'passkey');
      const challenge = await decisionChallenge(nonce, purpose, row);
      // The counter has moved, so a repeat skips that check. It starts nothing, and
      // the store must have the same confirmation: this challenge, used by this passkey.
      const repeat = purpose === 'confirm' && row.required_action === actions.testChange &&
        ['running', 'completed'].includes(row.state);
      const { signCount, backupState } = await verifyAssertion({ credentialId, clientDataJSON, authenticatorData, signature,
        challenge, origin, rpId, passkey: { credentialId: passkey.credential_id, publicKey: passkey.public_key,
          signCount: repeat ? 0 : passkey.sign_count, backupEligible: passkey.backup_eligible === 1 } });
      if (repeat) {
        need(await store.challenges.startedWith({ tenant, site, operationId, challengeDigest: await digestOf(challenge),
          credentialId }), 'store');
      } else {
        // A stopped service can leave a test change that blocks this site. The reply
        // is verified, so end that one now. If this fails, the store refuses below.
        if (purpose === 'confirm') await store.operations.completeLeftTest({ tenant, site });
        const kind = await settled(store.challenges[purpose]({ claimId: newClaimId(), tenant, site, operationId,
          challengeDigest: await digestOf(challenge), credentialId, signCount, backupState }));
        need(kind !== 'refused', 'store');
        if (kind !== 'won') return { kind };
      }
      let state = 'refused';
      if (purpose === 'confirm') {
        const end = await completeTestChange(store, { tenant, site, operationId });
        state = end.kind === 'completed' ? 'completed' : 'running';
      }
      return { kind: 'ok', operationId, changeId: row.change_id, state, final: state !== 'running',
        adminOrigin: enrolled.admin_origin };
    }),
  });
}

// A reply holds a fixed code and no detail. Every refusal of the flow is the same.
const statuses = { invalid_request: 400, refused: 403, wrong_origin: 403, method_not_allowed: 405, too_large: 413,
  unsupported_media_type: 415, limited: 429, unavailable: 503, unknown: 503 };
const reply = (status, body) => Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
// retryAfter is absent unless the kind is limited.
const failure = (kind, retryAfter) => reply(statuses[kind], { error: { kind, retryAfter } });
export const unavailable = () => failure('unavailable');

const MAX_BODY = 16384;
async function readBody(request) {
  const reader = request.body?.getReader(), parts = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY) {
      reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

// context is { flow, params: { tenant, site } }. The host matches the path.
const route = (path, step, fields) => Object.freeze({
  method: 'POST', path: '/api/v1/tenants/{tenant}/sites/{site}/passkeys/' + path,
  async handle(request, { flow, params: { tenant, site } }) {
    if (request.method !== 'POST') return failure('method_not_allowed');
    // A bearer token gives nothing here, and a request that has one is refused (N23).
    if (request.headers.has('authorization') || new URL(request.url).search) return failure('invalid_request');
    if (request.headers.get('sec-fetch-site') !== 'same-origin' ||
        request.headers.get('origin') !== flow.origin) return failure('wrong_origin');
    if (request.headers.get('content-type') !== 'application/json') return failure('unsupported_media_type');
    let input;
    try {
      const text = await readBody(request);
      if (text === null) return failure('too_large');
      input = JSON.parse(text);
      // Exactly these members, each one a string, and each one only once.
      if (JSON.stringify(input) !== text || Object.keys(input).sort().join() !== [...fields].sort().join() ||
          !Object.values(input).every(value => typeof value === 'string')) return failure('invalid_request');
    } catch { return failure('invalid_request'); }
    const result = await flow[step]({ ...input, tenant, site });
    if (result.kind !== 'ok') return failure(result.kind, result.retryAfter);
    const { kind, ...body } = result;
    return reply(200, body);
  },
});

// pages.mjs matches these paths. It is the only file that serves them.
export const passkeyRoutes = Object.freeze([
  route('registration/begin', 'beginRegistration', ['link']),
  route('registration/finish', 'finishRegistration', ['link', 'nonce', 'credentialId', 'clientDataJSON', 'attestationObject']),
  route('decision/begin', 'beginDecision', ['operationId', 'purpose']),
  route('decision/finish', 'finishDecision', ['operationId', 'purpose', 'nonce', 'credentialId', 'clientDataJSON',
    'authenticatorData', 'signature']),
]);

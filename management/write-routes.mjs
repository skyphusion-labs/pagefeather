// The write routes: submit and cancel one test change (#3234). http.mjs checks
// the token and the grant first, and calls this file only when the switch is on.
// No route here confirms or runs work, and this file must not import an executor.
import { actions, testChangeRequest } from './actions.mjs';
import { newClaimId } from './store.mjs';

// Every request text that a write route accepts, compared as text. Thus a
// duplicate key, another letter case, a space or an extra member is refused.
export const acceptedCommands = Object.freeze([testChangeRequest]);
export const MAX_COMMAND_BYTES = 1024;
export const TEST_CHANGE_TTL = 3600000;

const refuse = (status, kind) => [status, { error: { kind } }];

// The body as text, or null if it is too large. It never reads past the limit.
export async function readText(request) {
  const reader = request.body?.getReader(), bytes = new Uint8Array(MAX_COMMAND_BYTES);
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > MAX_COMMAND_BYTES) {
      reader.cancel().catch(() => {});
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
}
// Gives a refusal, or null if the body is one of the accepted texts.
async function refuseBody(request, accepted) {
  if (new URL(request.url).search) return refuse(400, 'invalid_query');
  let text;
  try { text = await readText(request); } catch { return refuse(400, 'invalid_request'); }
  if (text === null) return refuse(413, 'too_large');
  return accepted.includes(text) ? null : refuse(400, 'invalid_request');
}

// One key of one principal is one change. A retry thus names the same change.
async function changeOf(principal, key) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([principal, key])));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
// Read a lost result one time. Never send the write again.
async function settled(store, write) {
  const result = await write;
  return result.kind === 'unknown' ? store.resolve(result.claimId) : result;
}

// caller is the result of authorize for the test action on this site.
export const isOwnTestChange = (row, caller) =>
  row?.required_action === actions.testChange && row.principal === caller.principal;

export async function submitTestChange(store, { tenant, site, caller, request }) {
  if (request.headers.get('content-type') !== 'application/json') return refuse(415, 'unsupported_media_type');
  const refused = await refuseBody(request, acceptedCommands);
  if (refused) return refused;
  const key = request.headers.get('idempotency-key') ?? '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(key)) return refuse(400, 'invalid_idempotency_key');
  const enrollment = await store.enrollments.get(tenant, site), policy = await store.policies.get(tenant, site);
  // The store refuses a site without an active enrollment or a policy. No rule is
  // here, so a retry still finds its operation after a suspension.
  const result = await settled(store, store.operations.submit({ claimId: newClaimId(), tenant, site, key,
    request: acceptedCommands[0], action: actions.testChange, requesterDigest: caller.digest, ttl: TEST_CHANGE_TTL,
    changeId: await changeOf(caller.principal, key), enrollmentRevision: enrollment?.revision ?? 1,
    policyRevision: policy?.revision ?? 1 }));
  if (result.kind === 'won') return [201, { operationId: result.claimId, state: 'queued' }];
  if (result.kind === 'existing') return [200, { operationId: result.operation.id, state: result.operation.state }];
  if (result.kind === 'limited') {
    return [...refuse(429, 'limited'), { 'retry-after': String(Math.ceil(result.retryAfter / 1000)) }];
  }
  // unsupported: this store does not take the change at all, so a retry cannot help.
  const status = { conflict: 409, refused: 409, unsupported: 409 }[result.kind];
  return status ? refuse(status, result.kind) : refuse(503, 'store_unavailable');
}

// Another person's operation and a missing one give the same reply.
export async function cancelTestChange(store, { tenant, site, id, caller, request }) {
  const refused = await refuseBody(request, ['']);
  if (refused) return refused;
  const row = await store.operations.get(tenant, site, id);
  if (!isOwnTestChange(row, caller)) return refuse(404, 'not_found');
  const cancelled = [200, { operationId: id, state: 'cancelled' }];
  if (row.state === 'cancelled') return cancelled;
  const { kind } = await settled(store, store.operations.cancel({ claimId: newClaimId(), tenant, site,
    operationId: id, requesterDigest: caller.digest }));
  if (kind === 'won') return cancelled;
  return kind === 'refused' ? refuse(409, 'refused') : refuse(503, 'store_unavailable');
}

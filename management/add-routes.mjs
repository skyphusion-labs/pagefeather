// The routes of a site add (#4330): submit, look up, approve and cancel. http.mjs calls
// here. This module imports no executor and no table: a host that can run an add gives
// the service, and without it each route gives one fixed refusal after authorization.
import { actions } from './actions.mjs';
import { authorize, callerGrants } from './authorize.mjs';
import { oneName } from './client-routes.mjs';
import { addSteps } from './public-result.mjs';
import { MAX_COMMAND_BYTES, readText } from './write-routes.mjs';

const path = /^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/site-adds(?:\/([a-zA-Z0-9_-]+)(?:\/(approve|cancel))?)?$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const oneDigest = /^\s*\{\s*"digest"\s*:\s*"[0-9a-f]{64}"\s*\}\s*$/;
const idempotencyKey = /^[A-Za-z0-9_-]{1,128}$/;
// The reply names no URL, path, account or secret. The operator gives those.
const CREDENTIALS = 'from_operator';

// Give undefined for a path that is not one of these routes.
export function addRoute(request) {
  const match = path.exec(new URL(request.url).pathname);
  if (!match) return undefined;
  const [, tenant, id, verb] = match;
  const name = id === undefined ? 'submit' : verb ?? 'lookup';
  return request.method === (name === 'lookup' ? 'GET' : 'POST') ? { tenant, id, name } : undefined;
}

const bearer = request => /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
const refuse = (status, kind) => [status, { error: { kind } }];
const unavailableStore = () => refuse(503, 'store_unavailable');
const notFound = () => refuse(404, 'not_found');

// Submit is refused as each other tenant route is. A route with an operation ID gives no
// grant, another tenant and an operation that is not there one reply.
async function authorized(route, request, auth) {
  const { tenant, name } = route, token = bearer(request);
  if (name === 'submit' || name === 'approve') {
    const action = name === 'submit' ? actions.siteAdd : actions.siteAddApprove;
    const decision = await authorize(auth, token, { tenant, site: null, action });
    if (decision.allowed) return { digest: decision.digest, holds: true };
    if (decision.kind === 'store_unavailable') return { reply: unavailableStore() };
    return { reply: name === 'submit' ? refuse(403, 'forbidden') : notFound() };
  }
  const caller = await callerGrants(auth, token, tenant);
  if (!caller.allowed) return { reply: caller.kind === 'store_unavailable' ? unavailableStore() : notFound() };
  // The store lets the requester of an operation and a holder of an add action see it.
  return { digest: caller.digest, holds: caller.grants.some(grant =>
    grant.site === null && (grant.action === actions.siteAdd || grant.action === actions.siteAddApprove)) };
}

// The one key of a closed body, or the refusal.
async function bodyOf(request, shape) {
  if (request.headers.get('content-type') !== 'application/json') return { reply: refuse(415, 'unsupported_media_type') };
  let text;
  try { text = await readText(request); } catch { return { reply: refuse(400, 'invalid_input') }; }
  if (text === null) return { reply: [413, { error: { kind: 'too_large', limit: MAX_COMMAND_BYTES } }] };
  if (!shape.test(text)) return { reply: refuse(400, 'invalid_input') };
  try { return { body: JSON.parse(text) }; } catch { return { reply: refuse(400, 'invalid_input') }; }
}

// A result that is not a success. No text of the service leaves.
function failure(kind) {
  if (kind === 'invalid_input') return refuse(400, 'invalid_input');
  if (kind === 'not_found') return notFound();
  if (['refused', 'conflict', 'unsupported'].includes(kind)) return refuse(409, kind === 'conflict' ? 'conflict' : 'refused');
  return refuse(503, kind === 'busy' || kind === 'unknown' ? kind : 'unavailable');
}

const replies = {
  async submit({ tenant }, request, siteAdd, digest) {
    if (!siteAdd.available(tenant)) return refuse(501, 'capability_unavailable');
    const { body, reply } = await bodyOf(request, oneName);
    if (reply) return reply;
    const key = request.headers.get('idempotency-key') ?? '';
    if (!idempotencyKey.test(key)) return refuse(400, 'invalid_idempotency_key');
    const result = await siteAdd.submit(digest, tenant, body.name, key);
    if (result.kind === 'limited') {
      return [429, { error: { kind: 'limited' } }, { 'retry-after': String(Math.ceil(result.retryAfter / 1000)) }];
    }
    if (result.kind !== 'submitted' && result.kind !== 'existing') return failure(result.kind);
    return [result.kind === 'submitted' ? 201 : 200,
      { kind: result.kind, operationId: result.operationId, state: result.state, digest: result.digest }];
  },

  async approve({ tenant, id }, request, siteAdd, digest) {
    if (!siteAdd.available(tenant)) return refuse(501, 'capability_unavailable');
    if (!uuid.test(id)) return notFound();
    const { body, reply } = await bodyOf(request, oneDigest);
    if (reply) return reply;
    const result = await siteAdd.approve(digest, tenant, id, body.digest);
    if (result.kind !== 'started') return failure(result.kind);
    return [202, { kind: 'started', operationId: result.operationId, credentials: CREDENTIALS }];
  },

  async lookup({ tenant, id }, request, siteAdd, digest) {
    const result = await siteAdd.lookup(digest, tenant, id);
    if (result.kind !== 'add') return notFound();
    const { operationId, site, state, steps, created, updated, expiresAt } = result;
    return [200, { kind: 'add', operationId, site, state, digest: result.digest, steps, created, updated, expiresAt,
      credentials: CREDENTIALS }];
  },

  // Queued work only. No signal goes to a run.
  async cancel({ tenant, id }, request, siteAdd, digest) {
    let text;
    try { text = await readText(request); } catch { return refuse(400, 'invalid_input'); }
    if (text !== '') return refuse(400, 'invalid_input');
    const result = await siteAdd.cancel(digest, tenant, id);
    return result.kind === 'cancelled' ? [200, { operationId: result.operationId, state: 'cancelled' }]
      : failure(result.kind);
  },
};

// The order is: ready, token, grant, query, capability, body, limits, start. Gives
// [status, body, headers].
export async function addReply(route, request, { auth, siteAdd, ready }) {
  try { await ready(); } catch { return unavailableStore(); }
  const caller = await authorized(route, request, auth);
  if (caller.reply) return caller.reply;
  if (new URL(request.url).search) return refuse(400, 'invalid_query');
  if (!siteAdd) return caller.holds ? refuse(501, 'capability_unavailable') : notFound();
  try {
    return await replies[route.name](route, request, siteAdd, caller.digest);
  } catch {
    // A write route can throw after the store took the write, so it does not say that
    // nothing happened.
    return refuse(503, route.name === 'lookup' ? 'unavailable' : 'unknown');
  }
}

const text = { type: 'string' };
const digestSchema = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const object = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const json = (description, schema) => ({ description, content: { 'application/json': { schema } } });
const parameter = name => ({ name, in: 'path', required: true, schema: text });
const body = schema => ({ required: true, content: { 'application/json': { schema } } });
const failures = { '400': { description: 'Unexpected query or input' }, '501': { description: 'This service cannot run an add' },
  '503': { description: 'Service or store unavailable, busy, or the result is not known. After unknown, look up the ' +
    'operation or send the same key again' } };
const hidden = { description: 'No such operation, no grant for it, or another tenant. One reply for all' };
const tooLarge = { '413': { description: 'Body above ' + MAX_COMMAND_BYTES + ' bytes' },
  '415': { description: 'Content type is not application/json' } };
const credentials = { const: CREDENTIALS, description: 'The operator gives the site URL and the credentials' };

// The paths of these routes, listed only when the add is live.
export function addRoutePaths() {
  const base = '/api/v1/tenants/{tenant}/site-adds';
  const route = (operationId, parameters, responses, rest) => ({ operationId,
    parameters: [parameter('tenant'), ...parameters], security: [{ bearer: [] }], responses, ...rest });
  const id = parameter('operationId');
  const submitted = kind => object({ kind: { const: kind }, operationId: text, state: text, digest: digestSchema });
  return {
    [base]: { post: route('submitSiteAdd', [{ name: 'Idempotency-Key', in: 'header', required: true,
      schema: { type: 'string', pattern: idempotencyKey.source } }], {
      '201': json('Queued. Another person must approve it', submitted('submitted')),
      '200': json('The operation of an earlier request with this key', submitted('existing')),
      ...failures, '403': { description: 'Refused' }, ...tooLarge,
      '409': { description: 'The name is taken or not allowed, or another request has this key' },
      '429': { description: 'The person or the tenant is at a limit',
        headers: { 'Retry-After': { description: 'Seconds until a place is free', schema: { type: 'integer' } } } } },
    { requestBody: body(object({ name: { type: 'string', pattern: '^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$' } })) }) },
    [base + '/{operationId}']: { get: route('getSiteAdd', [id], {
      '200': json('The state of the add', object({ kind: { const: 'add' }, operationId: text, site: text,
        state: { enum: ['queued', 'running', 'completed', 'refused', 'failed', 'partial', 'unknown', 'cancelled', 'expired'] },
        digest: digestSchema, steps: { type: 'array', items: { enum: addSteps },
          description: 'What the run can have made at the provider' },
        created: { type: 'integer' }, updated: { type: 'integer' }, expiresAt: { type: ['integer', 'null'] }, credentials })),
      ...failures, '404': hidden }) },
    [base + '/{operationId}/approve']: { post: route('approveSiteAdd', [id], {
      '202': json('The run started. Look up its state', object({ kind: { const: 'started' }, operationId: text, credentials })),
      ...failures, '404': hidden, ...tooLarge,
      '409': { description: 'Refused: the requester, a wrong digest, or not queued' } },
    { summary: 'A second person approves the change with this digest',
      requestBody: body(object({ digest: digestSchema })) }) },
    [base + '/{operationId}/cancel']: { post: route('cancelSiteAdd', [id], {
      '200': json('Cancelled. Nothing was started', object({ operationId: text, state: { const: 'cancelled' } })),
      ...failures, '404': hidden,
      '409': { description: 'Refused: not queued, or not the requester. No signal goes to a run' } },
    { summary: 'The requester stops a queued add. The body is empty' }) },
  };
}

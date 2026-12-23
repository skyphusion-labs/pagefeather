import { actions } from './actions.mjs';
import { addReply, addRoute, addRoutePaths } from './add-routes.mjs';
import { publicResult } from './public-result.mjs';
import { authorize } from './authorize.mjs';
import { clientPaths, clientReply, clientRoute } from './client-routes.mjs';
import { passkeyPages } from './pages.mjs';
import { passkeyFlow } from './passkeys.mjs';
import { MAX_COMMAND_BYTES, acceptedCommands, cancelTestChange, isOwnTestChange, submitTestChange } from './write-routes.mjs';

const routes = [
  { method: 'GET', path: '/api/v1/health', public: true, operationId: 'getHealth' },
  { method: 'GET', path: '/api/v1/openapi.json', public: true, operationId: 'getOpenapi' },
  { method: 'GET', path: '/api/v1/tenants/{tenant}/sites/{site}/status', action: actions.siteRead, operationId: 'getSiteStatus' },
  { method: 'GET', path: '/api/v1/tenants/{tenant}/sites/{site}/operations', action: actions.operationsRead, operationId: 'listOperations' },
  { method: 'GET', path: '/api/v1/tenants/{tenant}/sites/{site}/operations/{id}', action: actions.operationsRead, operationId: 'getOperation' },
];

// Absent unless the host turns them on. Each one takes the test change only.
const operation = { operationId: { type: 'string' }, state: { type: 'string' } };
const writeResponses = {
  '400': { description: 'Unexpected query, body or key' }, '401': { description: 'Invalid token' },
  '403': { description: 'Permission denied' }, '413': { description: 'Body above ' + MAX_COMMAND_BYTES + ' bytes' },
  '503': { description: 'Store unavailable, or the result is not known. Send the same request again' },
};
const accepted = description => ({ description,
  content: { 'application/json': { schema: { type: 'object', properties: operation } } } });
const writeRoutes = [
  { operationId: 'submitOperation', path: '/api/v1/tenants/{tenant}/sites/{site}/operations', parameters: [{ name: 'Idempotency-Key', in: 'header',
    required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' } }],
  requestBody: { required: true, content: { 'application/json': { schema: {
    description: 'The exact text, with no space: ' + acceptedCommands.join(' or '),
    enum: acceptedCommands.map(text => JSON.parse(text)) } } } },
  responses: { ...writeResponses, '200': accepted('The operation of an earlier request with this key'),
    '201': accepted('Queued. A passkey must confirm it'), '409': { description: 'Refused, not supported by this store, or another request has this key' },
    '415': { description: 'Content type is not application/json' }, '429': { description: 'The person or the tenant is at a limit',
      headers: { 'Retry-After': { description: 'Seconds until a place is free', schema: { type: 'integer' } } } } } },
  { operationId: 'cancelOperation', path: '/api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel', parameters: [],
    responses: { ...writeResponses, '200': accepted('Cancelled'), '404': { description: 'No such operation of this person' },
      '409': { description: 'The operation is not queued' } } },
];

// preflight is the schemas of the command table, given only when the host switch is on.
// adds is true only when the site add is live.
export function openapi({ writes = false, preflight, adds = false } = {}) {
  const paths = {};
  for (const route of routes) {
    const parameters = [...route.path.matchAll(/\{(\w+)\}/g)].map(match => ({
      name: match[1], in: 'path', required: true, schema: { type: 'string' },
    }));
    if (route.path.endsWith('/operations')) {
      parameters.push(
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
        { name: 'cursor', in: 'query', schema: { type: 'string', maxLength: 256 } },
      );
    }
    paths[route.path] = { [route.method.toLowerCase()]: {
      operationId: route.operationId, parameters, security: route.public ? [] : [{ bearer: [] }],
      responses: { '200': { description: 'Success' }, '401': { description: 'Invalid token' },
        '403': { description: 'Permission denied' }, '503': { description: 'Store unavailable' } },
    } };
  }
  paths['/api/v1/tenants/{tenant}/sites/{site}/status'].get.responses = {
    '200': { description: 'CLI result, including refusals and failures',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/SiteStatus' } } } },
    '400': { description: 'Unexpected query or request body' },
    '401': { description: 'Invalid token' }, '403': { description: 'Permission denied' },
    '404': { description: 'Site unavailable' }, '503': { description: 'Execution outcome unknown, service unavailable, or busy' },
  };
  Object.assign(paths, clientPaths(preflight), adds ? addRoutePaths() : {});
  for (const { path, parameters, ...route } of writes ? writeRoutes : []) {
    const names = [...path.matchAll(/\{(\w+)\}/g)].map(match => ({
      name: match[1], in: 'path', required: true, schema: { type: 'string' },
    }));
    paths[path] = { ...paths[path], post: { parameters: [...names, ...parameters], security: [{ bearer: [] }], ...route } };
  }
  return { openapi: '3.1.0', info: { title: 'Pagefeather management API', version: '1.0.0' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      schemas: { SiteStatus: {
        type: 'object', required: ['kind', 'siteId', 'outcome', 'cli'],
        properties: {
          kind: { const: 'status' }, siteId: { type: 'string' },
          outcome: { enum: ['completed', 'failed', 'refused', 'partial'] },
          cli: { type: 'object', required: ['schema', 'command', 'code', 'ok', 'error'], properties: {
            schema: { const: 1 }, command: { type: ['string', 'null'] }, code: { enum: [0, 1, 2, 3] },
            ok: { type: 'boolean' }, state: { enum: ['present', 'absent', 'unowned', 'unreadable'] },
            error: { type: ['object', 'null'], properties: { kind: { type: 'string' } } },
          } },
        },
      } },
    }, paths };
}

function publicOperation(row, includeResult = false) {
  const view = { operationId: row.id, state: row.state, created: row.created, updated: row.updated };
  if (includeResult) view.result = row.result ? publicResult(JSON.parse(row.result)) : null;
  return view;
}

function json(status, body, headers = {}) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

// writeStore is the store contract of store.mjs. A host gives it only when its
// switch is on (#3926). Without it the write routes, the passkey routes and the
// pages do not exist. origin is the result of parseOrigin of the host. An origin
// with an IP address has no RP ID, so it has no passkey routes and no pages.
// ready throws when the store is not, or is no longer, the store of this service. Each protected route calls it
// once, before all other work, so a copy of an old service refuses with 503 and never with 401 or 403 (#4076).
export function managementHandler({ auth, operations, siteStatus, preflight, writeStore, siteAdd, versions, origin, ready = async () => {} }) {
  const pages = writeStore && origin?.rpId
    ? passkeyPages({ flow: passkeyFlow({ store: writeStore, origin: origin.origin, rpId: origin.rpId }), ready }) : undefined;
  const permitted = async (request, tenant, site, action) => {
    const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    return authorize(auth, token, { tenant, site, action });
  };
  const authorized = async (...input) => {
    try { await ready(); } catch { return { allowed: false, kind: 'store_unavailable' }; }
    return permitted(...input);
  };
  const denied = ({ kind }) => json({ unauthenticated: 401, forbidden: 403, store_unavailable: 503 }[kind] ?? 503, { error: { kind } });
  return async request => {
    const page = await pages?.(request);
    if (page) return page;
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/api/v1/health') {
      return json(200, { version: '1', status: 'ok' });
    }
    if (request.method === 'GET' && path === '/api/v1/openapi.json') return json(200, openapi({ writes: Boolean(writeStore), preflight: preflight?.schema,
      adds: Boolean(siteAdd?.live) }));
    const client = clientRoute(request);
    if (client) return json(...await clientReply(client, request, { auth, siteStatus, writeStore, preflight, siteAdd, versions, ready }));
    const add = addRoute(request);
    if (add) return json(...await addReply(add, request, { auth, siteAdd, ready }));
    const statusMatch = /^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(path);
    if (request.method === 'GET' && statusMatch) {
      const [, tenant, site] = statusMatch;
      const route = routes.find(item => item.path.endsWith('/status'));
      const decision = await authorized(request, tenant, site, route.action);
      if (!decision.allowed) return denied(decision);
      if (new URL(request.url).search || request.body) return json(400, { error: { kind: 'invalid_query' } });
      if (!siteStatus) return json(503, { error: { kind: 'unavailable' } });
      try {
        const result = await siteStatus(tenant, site, {
          signal: request.signal, principal: decision.principal, digest: decision.digest,
        });
        if (result.kind === 'not_found') return json(404, { error: { kind: 'not_found' } });
        if (result.kind !== 'status') return json(503, { error: { kind: result.kind } });
        return json(200, result);
      } catch {
        return json(503, { error: { kind: 'unavailable' } });
      }
    }
    const write = writeStore && request.method === 'POST' &&
      /^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+)\/cancel)?$/.exec(path);
    if (write) {
      const [, tenant, site, id] = write;
      const caller = await authorized(request, tenant, site, actions.testChange);
      if (!caller.allowed) return denied(caller);
      try {
        return json(...await (id ? cancelTestChange : submitTestChange)(writeStore, { tenant, site, id, caller, request }));
      } catch {
        return json(503, { error: { kind: 'store_unavailable' } });
      }
    }
    const match = /^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(path);
    if (request.method !== 'GET' || !match) return json(404, { error: { kind: 'not_found' } });
    const [, tenant, site, id] = match;
    const decision = await authorized(request, tenant, site, actions.operationsRead);
    // A person who can submit the test change can read their own, without the
    // grant to read all operations of the site.
    const requester = writeStore && id && decision.kind === 'forbidden'
      ? await permitted(request, tenant, site, actions.testChange) : decision;
    if (!requester.allowed) return denied(requester);
    try {
      if (id) {
        const operation = await operations.get(tenant, site, id);
        return operation && (decision.allowed || isOwnTestChange(operation, requester)) ? json(200, publicOperation(operation, true)) : json(404, { error: { kind: 'not_found' } });
      }
      const query = new URL(request.url).searchParams;
      const rawLimit = query.get('limit');
      if ([...query.keys()].some(key => !['limit', 'cursor'].includes(key)) ||
          (rawLimit !== null && !/^[0-9]{1,3}$/.test(rawLimit))) {
        return json(400, { error: { kind: 'invalid_query' } });
      }
      let page;
      try {
        page = await operations.historyPage(tenant, site, {
          limit: rawLimit === null ? 50 : Number(rawLimit), cursor: query.get('cursor'),
        });
      } catch (error) {
        if (['Invalid limit', 'Invalid cursor'].includes(error.message)) {
          return json(400, { error: { kind: 'invalid_query' } });
        }
        throw error;
      }
      return json(200, { operations: page.operations.map(row => publicOperation(row)), nextCursor: page.nextCursor });
    } catch {
      return json(503, { error: { kind: 'store_unavailable' } });
    }
  };
}

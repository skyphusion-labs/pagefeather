import { actions } from './actions.mjs';
import { publicResult } from './public-result.mjs';
import { authorize } from './authorize.mjs';

const routes = [
  { method: 'GET', path: '/api/v1/health', public: true },
  { method: 'GET', path: '/api/v1/openapi.json', public: true },
  { method: 'GET', path: '/api/v1/tenants/{tenant}/sites/{site}/status', action: actions.siteRead },
  { method: 'GET', path: '/api/v1/tenants/{tenant}/sites/{site}/operations', action: actions.operationsRead },
  { method: 'GET', path: '/api/v1/tenants/{tenant}/sites/{site}/operations/{id}', action: actions.operationsRead },
];

export function openapi() {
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
      parameters, security: route.public ? [] : [{ bearer: [] }],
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

function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

export function managementHandler({ auth, operations, siteStatus }) {
  return async request => {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/api/v1/health') {
      return json(200, { version: '1', status: 'ok' });
    }
    if (request.method === 'GET' && path === '/api/v1/openapi.json') return json(200, openapi());
    const statusMatch = /^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/status$/.exec(path);
    if (request.method === 'GET' && statusMatch) {
      const [, tenant, site] = statusMatch;
      const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
      const route = routes.find(item => item.path.endsWith('/status'));
      const decision = await authorize(auth, token, { tenant, site, action: route.action });
      if (!decision.allowed) {
        return json({ unauthenticated: 401, forbidden: 403, store_unavailable: 503 }[decision.kind] ?? 503,
          { error: { kind: decision.kind } });
      }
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
    const match = /^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/sites\/([a-zA-Z0-9_-]+)\/operations(?:\/([a-zA-Z0-9_-]+))?$/.exec(path);
    if (request.method !== 'GET' || !match) return json(404, { error: { kind: 'not_found' } });
    const [, tenant, site, id] = match;
    const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    const decision = await authorize(auth, token, { tenant, site, action: actions.operationsRead });
    if (!decision.allowed) {
      const status = { unauthenticated: 401, forbidden: 403, store_unavailable: 503 }[decision.kind];
      return json(status ?? 503, { error: { kind: decision.kind } });
    }
    try {
      if (id) {
        const operation = await operations.get(tenant, site, id);
        return operation ? json(200, publicOperation(operation, true)) : json(404, { error: { kind: 'not_found' } });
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

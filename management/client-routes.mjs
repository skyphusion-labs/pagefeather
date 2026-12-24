// The routes for a client of one tenant (#3234): its capabilities, its sites and the
// preflight of a new site. http.mjs calls here. This module imports no executor and no
// table: a host that can start a process gives the preflight adapter.
import { actions } from './actions.mjs';
import { authorize, callerGrants } from './authorize.mjs';
import { MAX_COMMAND_BYTES, readText } from './write-routes.mjs';

const prefix = /^\/api\/v1\/tenants\/([a-zA-Z0-9_-]+)\/(capabilities|sites|preflights\/site-add)$/;
const methods = { capabilities: 'GET', sites: 'GET', 'preflights/site-add': 'POST' };
// One object with the one key "name". A second key, also a second "name", is refused.
export const oneName = /^\s*\{\s*"name"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/;

// Give undefined for a path that is not one of these routes.
export function clientRoute(request) {
  const match = prefix.exec(new URL(request.url).pathname);
  if (!match || request.method !== methods[match[2]]) return undefined;
  return { tenant: match[1], name: match[2] };
}

const bearer = request => /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
// No token, a bad token, no grant, another tenant and an unknown tenant get one reply.
const refusal = ({ kind }) => kind === 'store_unavailable'
  ? [503, { error: { kind } }] : [403, { error: { kind: 'forbidden' } }];
const refuse = (status, kind) => [status, { error: { kind } }];

const grantsOf = (grants, action) => {
  const own = grants.filter(grant => grant.action === action);
  return { tenantWide: own.some(grant => grant.site === null),
    sites: [...new Set(own.map(grant => grant.site).filter(site => site !== null))].sort() };
};

// Only the actions that this token holds, each with what this service can do with it.
function capabilities(grants, tenant, { auth, siteStatus, writeStore, preflight, siteAdd, versions }) {
  const served = {
    [actions.siteRead]: [['sites.list', typeof auth?.sites === 'function'], ['site.status', Boolean(siteStatus), 'site']],
    [actions.preflight]: [['site.add.preflight', Boolean(preflight?.available(tenant)), 'tenant']],
    [actions.operationsRead]: [['operations.read', true, 'site']],
    [actions.testChange]: [['operations.test_change', Boolean(writeStore), 'site']],
    [actions.siteAdd]: [['site.add', Boolean(siteAdd?.available(tenant)), 'tenant']],
    [actions.siteAddApprove]: [['site.add.approve', Boolean(siteAdd?.available(tenant)), 'tenant']],
  };
  const list = [];
  for (const action of [...new Set(grants.map(grant => grant.action))].sort()) {
    const held = grantsOf(grants, action);
    for (const [capability, here, needs] of served[action] ?? [[action, false]]) {
      const reason = !here ? 'not_served'
        : needs === 'tenant' && !held.tenantWide ? 'tenant_grant_needed'
          : needs === 'site' && !held.sites.length ? 'site_grant_needed' : undefined;
      list.push({ capability, action, ...held, support: reason ? 'unavailable' : 'available', ...(reason && { reason }) });
    }
  }
  // Only a host that runs the CLI gives versions (#4248). They hold no path.
  return { capabilities: list, ...(versions && { versions }) };
}

async function preflightReply(request, tenant, preflight) {
  if (new URL(request.url).search) return refuse(400, 'invalid_query');
  if (!preflight?.available(tenant)) return refuse(501, 'capability_unavailable');
  if (request.headers.get('content-type') !== 'application/json') return refuse(415, 'unsupported_media_type');
  let text, body;
  try { text = await readText(request); } catch { return refuse(400, 'invalid_input'); }
  if (text === null) return [413, { error: { kind: 'too_large', limit: MAX_COMMAND_BYTES } }];
  if (!oneName.test(text)) return refuse(400, 'invalid_input');
  try { body = JSON.parse(text); } catch { return refuse(400, 'invalid_input'); }
  const result = await preflight.run(tenant, { name: body.name }, { signal: request.signal });
  if (result.kind === 'preflight') return [200, { kind: 'preflight', ...result.result }];
  if (result.kind === 'invalid_input') return refuse(400, 'invalid_input');
  if (result.kind === 'limited') return refuse(429, 'limited');
  return refuse(503, result.kind === 'busy' ? 'busy' : 'unavailable');
}

// The order is: ready, token, grant, body, limits, start. Gives [status, body].
export async function clientReply(route, request, services) {
  const { auth, preflight, ready } = services, { tenant, name } = route;
  try { await ready(); } catch { return refuse(503, 'store_unavailable'); }
  if (name === 'preflights/site-add') {
    const decision = await authorize(auth, bearer(request), { tenant, site: null, action: actions.preflight });
    if (!decision.allowed) return refusal(decision);
    try { return await preflightReply(request, tenant, preflight); }
    catch { return refuse(503, 'unavailable'); }
  }
  const caller = await callerGrants(auth, bearer(request), tenant);
  if (!caller.allowed) return refusal(caller);
  const held = grantsOf(caller.grants, actions.siteRead);
  if (name === 'sites' && !held.tenantWide && !held.sites.length) return refusal({ kind: 'forbidden' });
  if (new URL(request.url).search || request.body) return refuse(400, 'invalid_query');
  if (name === 'capabilities') return [200, capabilities(caller.grants, tenant, services)];
  if (typeof auth.sites !== 'function') return refuse(501, 'capability_unavailable');
  // The list comes from the records of the service. It starts no process.
  try {
    const records = await auth.sites(tenant);
    // A pending site is a name that an add holds. Its state word says so (#4375).
    return [200, { sites: records.filter(({ id }) => held.tenantWide || held.sites.includes(id))
      .map(({ id, state }) => ({ siteId: id, state })) }];
  } catch { return refuse(503, 'store_unavailable'); }
}

const text = { type: 'string' };
const object = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const json = (description, schema) => ({ description, content: { 'application/json': { schema } } });
const failures = { '403': { description: 'Refused' }, '503': { description: 'Store unavailable' } };
const tenantParameter = { name: 'tenant', in: 'path', required: true, schema: text };

// The paths of these routes. preflight is the schemas that the command table made,
// and is absent when the host switch is off.
export function clientPaths(preflight) {
  const base = '/api/v1/tenants/{tenant}/';
  const versions = { type: 'object', additionalProperties: false, required: ['cli'],
    properties: { cli: text, nodejs: text },
    description: 'The pinned CLI version and the Node version. Only a host that runs the CLI gives them' };
  const get = (operationId, schema) => ({ get: { operationId, parameters: [tenantParameter], security: [{ bearer: [] }],
    responses: { '200': json('Success', schema), '400': { description: 'Unexpected query or request body' }, ...failures } } });
  const paths = {
    [base + 'capabilities']: get('listCapabilities', { type: 'object', additionalProperties: false, required: ['capabilities'],
      properties: { versions, capabilities: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['capability', 'action', 'tenantWide', 'sites', 'support'],
      properties: { capability: text, action: text, tenantWide: { type: 'boolean' }, sites: { type: 'array', items: text },
        support: { enum: ['available', 'unavailable'] },
        reason: { enum: ['not_served', 'tenant_grant_needed', 'site_grant_needed'] } } } } } }),
    [base + 'sites']: get('listSites', object({ sites: { type: 'array', items: object({ siteId: text,
      state: { enum: ['pending', 'active'],
        description: 'pending: an add holds this name, and the site is not ready' } }) } })),
  };
  if (preflight) {
    paths[base + 'preflights/site-add'] = { post: { operationId: 'preflightSiteAdd', summary: preflight.summary,
      parameters: [tenantParameter], security: [{ bearer: [] }],
      requestBody: { required: true, content: { 'application/json': { schema: preflight.request } } },
      responses: { '200': json('The checks of the preflight. Nothing was written', preflight.response),
        '400': { description: 'Unexpected query or input' }, ...failures,
        '413': { description: 'Body above ' + MAX_COMMAND_BYTES + ' bytes' },
        '415': { description: 'Content type is not application/json' },
        '429': { description: 'Too many preflight starts. Try again later' },
        '501': { description: 'This service cannot run a preflight for this tenant' },
        '503': { description: 'Service or store unavailable, or busy' } } } };
  }
  return paths;
}

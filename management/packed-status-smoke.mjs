import { siteStatusService } from './site-status.mjs';
import { localHandler, localOrigin } from './hosts/local.mjs';
import { statusExecutor } from './edge.mjs';
import worker from './hosts/cloudflare.mjs';
import { serveBunny } from './hosts/bunny.mjs';
import { sqliteStore } from './sqlite.mjs';
import { operationStore } from './operations.mjs';
import { issueToken } from './auth.mjs';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const root = Deno.args[0], node = Deno.args[1];
const scratch = await Deno.makeTempDir({ dir: root, prefix: 'status-' });
const shim = scratch + '/shim.mjs';
await Deno.writeTextFile(shim, `
import { appendFileSync } from 'node:fs';
process.env.NODE_OPTIONS = '--import=' + ${JSON.stringify(pathToFileURL(shim).href)};
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  const method = options.method ?? 'GET';
  appendFileSync(${JSON.stringify(scratch + '/provider.log')}, method + ' ' + url.pathname + '\\n');
  if (method !== 'GET') throw Error('Unexpected write');
  const p = url.pathname;
  let result;
  if (url.hostname === 'blogalpha.example.workers.dev') return new Response('ok', { status: 200 });
  if (url.hostname !== 'api.cloudflare.com') throw Error('Unexpected origin');
  if (p.endsWith('/workers/scripts')) result = [{ id: 'blogalpha' }];
  else if (p.endsWith('/scripts/blogalpha/settings')) result = { tags: ['pagefeather-standalone'] };
  else if (p.endsWith('/scripts/missing/settings')) return Response.json({ success: false, errors: [{code:10007}] }, { status: 404 });
  else if (p.endsWith('/scripts/blogalpha/deployments')) result = { deployments: [{ id: 'dep', created_on: '2026-01-01T00:00:00Z', versions: [{ percentage: 100, version_id: 'v1' }] }] };
  else if (p.endsWith('/scripts/blogalpha/versions/v1')) result = { resources: { bindings: [{ type: 'durable_object_namespace', class_name: 'PhpRuntime', namespace_id: 'ns' }] } };
  else if (p.endsWith('/workers/subdomain')) result = { subdomain: 'example' };
  else throw Error('Unexpected endpoint ' + p);
  return Response.json({ success: true, result, errors: [] });
};
`);
const wrapper = scratch + '/node-wrapper.mjs';
await Deno.writeTextFile(wrapper, '#!' + node + '\nimport { appendFileSync } from "node:fs";\nimport { pathToFileURL } from "node:url";\nappendFileSync(' + JSON.stringify(scratch + '/process.log') + ', "started\\n");\nawait import(' + JSON.stringify(pathToFileURL(shim).href) + ');\nprocess.argv.splice(1,1);\nawait import(pathToFileURL(process.argv[1]).href);\n');
await Deno.chmod(wrapper, 0o700);
const auth = sqliteStore(':memory:');
auth.db.exec(await Deno.readTextFile(new URL('./schema.sql', import.meta.url)));
auth.db.exec("INSERT INTO tenants VALUES ('tenant'); INSERT INTO principals VALUES ('tenant','operator'); INSERT INTO sites (tenant, id) VALUES ('tenant','blogalpha'), ('tenant','missing'), ('tenant','denied'); INSERT INTO grants VALUES ('tenant','operator','blogalpha','sites.read'), ('tenant','operator','missing','sites.read')");
const token = issueToken();
auth.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)').run(token.digest, 'tenant', 'operator', Date.now() + 60000);
const packageRoot = root + '/install/node_modules/pagefeather';
const config = { packageRoot, version: (await Deno.readTextFile(new URL('../VERSION', import.meta.url))).trim(), node: wrapper, environment: { TOKEN: 'offline-test-token' },
  sites: ['blogalpha','missing','denied'].map(id => ({ tenant: 'tenant', id, name: id, edge: 'cloudflare', stateDir: scratch + '/state',
    tokenEnv: 'TOKEN', accountId: 'a'.repeat(32) })) };
const siteStatus = await siteStatusService(config);
const operations = operationStore(auth.db);
const revision = 'a'.repeat(40); // Offline binding fixture only.
const executor = statusExecutor({ auth, revision, siteStatus });
const controller = { auth, operations, executor, revision, ready: 'self-checked' };
const runtime = Deno.args[2] ?? 'local';
assert.ok(['local', 'worker', 'bunny'].includes(runtime));
// The hosted adapters accept one https origin. The loopback listener presents each request under it.
const origin = 'https://management.example';
const hosted = handle => request => {
  const url = new URL(request.url);
  return handle(new Request(origin + url.pathname + url.search, request));
};
// The local host accepts only its own loopback origin, so build it once the port is known.
let handler;
const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, request => handler(request));
handler = runtime === 'worker'
  ? hosted(request => worker.fetch(request, { CONTROLLER: controller, PF_MANAGEMENT_ORIGIN: origin }))
  : runtime === 'bunny' ? hosted(serveBunny({ net: { http: { serve: handle => handle } } }, { ...controller, origin, environmentNames: [] }))
  : localHandler({ origin: localOrigin(undefined, server.addr.port), auth, operations, siteStatus });
try {
  const port = server.addr.port;
  const call = site => fetch('http://127.0.0.1:' + port + '/api/v1/tenants/tenant/sites/' + site + '/status',
    { headers: { authorization: 'Bearer ' + token.token } });
  const denied = await call('denied');
  assert.equal(denied.status, 403);
  let logExists = true;
  try { await Deno.stat(scratch + '/provider.log'); } catch { logExists = false; }
  assert.equal(logExists, false);
  let processLogExists = true;
  try { await Deno.stat(scratch + '/process.log'); } catch { processLogExists = false; }
  assert.equal(processLogExists, false);
  const success = await call('blogalpha');
  const successBody = await success.json();
  console.log('success', success.status, JSON.stringify(successBody));
  assert.equal(successBody.cli.code, 0);
  assert.equal(successBody.cli.state, 'present');
  const refusal = await call('missing');
  const refusalBody = await refusal.json();
  console.log('refusal', refusal.status, JSON.stringify(refusalBody));
  assert.equal(refusalBody.cli.code, 2);
  assert.equal(refusalBody.outcome, 'refused');
  const spec = await (await fetch('http://127.0.0.1:' + port + '/api/v1/openapi.json')).json();
  assert.ok(spec.paths['/api/v1/tenants/{tenant}/sites/{site}/status'].get.responses['200'].content);
  const calls = (await Deno.readTextFile(scratch + '/provider.log')).trim().split('\n');
  assert.ok(calls.length > 0 && calls.every(call => call.startsWith('GET ')));
  assert.equal((await Deno.readTextFile(scratch + '/process.log')).trim().split('\n').length, 2);
  console.log('denied', denied.status, 'no process started; GET-only provider calls', calls.length, 'openapi verified');
} finally { await server.shutdown(); auth.close(); }

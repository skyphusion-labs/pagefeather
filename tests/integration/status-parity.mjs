import { siteStatusService } from '../../management/site-status.mjs';
import { localHandler, localOrigin } from '../../management/hosts/local.mjs';
import { statusExecutor } from '../../management/edge.mjs';
import worker from '../../management/hosts/cloudflare.mjs';
import { serveBunny } from '../../management/hosts/bunny.mjs';
import { sqliteStore } from '../../management/sqlite.mjs';
import { operationStore } from '../../management/operations.mjs';
import { issueToken } from '../../management/auth.mjs';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
// Run against the clean install created by run-packed.sh.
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
auth.db.exec(await Deno.readTextFile(new URL('../../management/schema.sql', import.meta.url)));
auth.db.exec("INSERT INTO tenants VALUES ('tenant'); INSERT INTO principals VALUES ('tenant','operator'); INSERT INTO sites (tenant, id) VALUES ('tenant','blogalpha'), ('tenant','missing'), ('tenant','denied'); INSERT INTO grants VALUES ('tenant','operator','blogalpha','sites.read'), ('tenant','operator','missing','sites.read')");
const token = issueToken();
auth.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)').run(token.digest, 'tenant', 'operator', Date.now() + 60000);
const packageRoot = root + '/install/node_modules/pagefeather';
const packed = JSON.parse(await Deno.readTextFile(packageRoot + '/package.json'));
const config = { packageRoot, version: packed.version, node: wrapper, environment: { TOKEN: 'offline-test-token' },
  sites: ['blogalpha','missing','denied'].map(id => ({ tenant: 'tenant', id, name: id, edge: 'cloudflare', stateDir: scratch + '/state',
    tokenEnv: 'TOKEN', accountId: 'a'.repeat(32) })) };
const siteStatus = await siteStatusService(config);
const operations = operationStore(auth.db);
const revision = 'a'.repeat(40); // Synthetic pinned revision for the offline executor.
const executor = statusExecutor({ auth, revision, siteStatus });
const controller = { auth, operations, executor, revision, ready: 'self-checked' };
const host = Deno.args[2] ?? 'local';
// The hosted adapters accept one https origin. The loopback listener presents each request under it.
const origin = 'https://management.example';
const hosted = handle => request => {
  const url = new URL(request.url);
  return handle(new Request(origin + url.pathname + url.search, request));
};
// The local host accepts only its own loopback origin, so build it once the port is known.
let handler;
const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, request => handler(request));
const local = () => localHandler({ origin: localOrigin(undefined, server.addr.port), auth, operations, siteStatus });
const handlers = {
  local,
  container: local,
  worker: () => hosted(request => worker.fetch(request, { CONTROLLER: controller, PF_MANAGEMENT_ORIGIN: origin })),
  bunny: () => hosted(serveBunny({ net: { http: { serve: handle => handle } } }, { ...controller, origin, environmentNames: [] })),
};
if (!Object.hasOwn(handlers, host)) throw new Error('Unknown controller fixture host');
handler = handlers[host]();
try {
  const port = server.addr.port;
  const call = site => fetch('http://127.0.0.1:' + port + '/api/v1/tenants/tenant/sites/' + site + '/status',
    { headers: { authorization: 'Bearer ' + token.token } });
  const crossTenant = await fetch('http://127.0.0.1:' + port + '/api/v1/tenants/other/sites/blogalpha/status',
    { headers: { authorization: 'Bearer ' + token.token } });
  assert.equal(crossTenant.status, 403);
  const unauthorized = await fetch('http://127.0.0.1:' + port + '/api/v1/tenants/tenant/sites/blogalpha/status');
  assert.equal(unauthorized.status, 401);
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
  assert.equal(success.status, 200);
  assert.equal(successBody.outcome, 'completed');
  assert.equal(successBody.cli.schema, 1);
  assert.equal(successBody.cli.command, 'site status');
  assert.equal(successBody.cli.code, 0);
  assert.equal(successBody.cli.ok, true);
  assert.equal(successBody.cli.error, null);
  assert.equal(successBody.cli.state, 'present');
  const refusal = await call('missing');
  const refusalBody = await refusal.json();
  assert.equal(refusal.status, 200);
  assert.equal(refusalBody.cli.schema, 1);
  assert.equal(refusalBody.cli.command, 'site status');
  assert.equal(refusalBody.cli.code, 2);
  assert.equal(refusalBody.cli.ok, false);
  assert.equal(refusalBody.cli.error.kind, 'refused');
  assert.equal(refusalBody.cli.state, 'absent');
  assert.equal(refusalBody.outcome, 'refused');
  // Compare the public projection to the same installed CLI. The API omits
  // raw output and messages by contract.
  for (const [site, body, state] of [['blogalpha', successBody, 'present'], ['missing', refusalBody, 'absent']]) {
    const direct = await new Deno.Command(wrapper, {
      args: [packageRoot + '/bin/pagefeather.mjs', 'site', 'status', site,
        '--edge', 'cloudflare', '--state', scratch + '/state', '--json'],
      cwd: packageRoot, clearEnv: true,
      env: { CLOUDFLARE_API_TOKEN: 'offline-test-token', CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) },
    }).output();
    const cli = JSON.parse(new TextDecoder().decode(direct.stdout));
    assert.equal(direct.code, cli.code);
    // pagefeather#3304: the real bin puts the status report in result.report; no report line is left in result.output.
    assert.equal(cli.result.report.state, state);
    assert.deepEqual(cli.result.output, []);
    assert.equal(body.kind, 'status');
    assert.equal(body.siteId, site);
    assert.deepEqual(body.cli, { schema: cli.schema, command: cli.command, code: cli.code,
      ok: cli.ok, error: cli.error ? { kind: cli.error.kind } : null, state });
  }
  const spec = await (await fetch('http://127.0.0.1:' + port + '/api/v1/openapi.json')).json();
  const route = spec.paths['/api/v1/tenants/{tenant}/sites/{site}/status'].get;
  assert.deepEqual(route.security, [{ bearer: [] }]);
  assert.equal(route.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/SiteStatus');
  assert.equal(spec.components.schemas.SiteStatus.properties.cli.properties.schema.const, 1);
  const calls = (await Deno.readTextFile(scratch + '/provider.log')).trim().split('\n');
  assert.ok(calls.length > 0 && calls.every(call => call.startsWith('GET ')));
  assert.equal((await Deno.readTextFile(scratch + '/process.log')).trim().split('\n').length, 4);
  console.log(JSON.stringify({ host, parity: 'passed', deniedProcesses: 0, simulatedGetCalls: calls.length }));
} finally { await server.shutdown(); auth.close(); }
